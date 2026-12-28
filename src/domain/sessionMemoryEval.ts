/**
 * Unified Session Memory Asset Evaluation & Single Darwinian Delta-Settlement Engine (`session_memory_eval`).
 *
 * Covers all 5 engineering memory asset kinds:
 * - `rule` (inline & on-demand guardrail rules)
 * - `topic` (compiled knowledge topics with `knowledge_topic_code_ref` SHA-256 freshness)
 * - `doc_digest` (delivered repo document sources / chunks)
 * - `root_cause` (verified bug root causes)
 * - `handoff` (prior session handoff briefs on the same work item)
 *
 * Guarantees:
 * 1. Single Darwinian settlement entry: all rule count deltas & `enforceRuleDarwinism()` run through
 *    `settleSessionMemoryVerdicts()`.
 * 2. Hard anti-false-kill protection: `ignored_valid` NEVER increments `rule.hurt_count` or retires
 *    a valid rule; instead it penalizes the contestant model's `understanding` dimension.
 * 3. Conservative multi-judge merge: directional disagreements across judges merge to `confounded`
 *    with combined evidence (no last-write-wins overwrite).
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { withTx, type Db } from '../db/index.js';
import { tokenizeSearchText } from '../indexer/chunks.js';
import type {
  EvalMemoryAssetKind,
  EvalMemoryMountMode,
  EvalMemorySource,
  EvalMemoryVerdict,
  Rule,
  SessionMemoryEvalRecord,
} from '../shared/types.js';
import { fileDigest, readableCheckouts } from './codeProbe.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import { enforceRuleDarwinism, listRuleEvaluationsForSession } from './ruleAttribution.js';
import { listRules, sanitizeCueGlobs } from './rules.js';

export interface TouchedMemoryAsset {
  assetKind: EvalMemoryAssetKind;
  assetId: string;
  mountMode: EvalMemoryMountMode;
  codeRefFresh: boolean | null;
  scopeOverlapped: boolean;
  isCrossRepo?: boolean;
  summary: string;
  projectKey: string | null;
}

export interface MemoryVerdictSettlementInput {
  assetKind: EvalMemoryAssetKind;
  assetId: string;
  mountMode?: EvalMemoryMountMode;
  codeRefFresh?: boolean | null;
  scopeOverlapped?: boolean;
  modelComplied?: boolean | null;
  verdict: EvalMemoryVerdict;
  evalSource: EvalMemorySource;
  evidence: string | null;
}

function normalizePathToken(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*+/g, '').trim().toLowerCase();
}

function mapMemoryEvalRow(row: Record<string, unknown>): SessionMemoryEvalRecord {
  return {
    id: Number(row.id),
    evalId: Number(row.eval_id),
    sessionId: String(row.session_id),
    projectKey: row.project_key === null || row.project_key === undefined ? null : String(row.project_key),
    assetKind: row.asset_kind as EvalMemoryAssetKind,
    assetId: String(row.asset_id),
    mountMode: row.mount_mode as EvalMemoryMountMode,
    codeRefFresh:
      row.code_ref_fresh === null || row.code_ref_fresh === undefined
        ? null
        : Number(row.code_ref_fresh) === 1,
    scopeOverlapped: Number(row.scope_overlapped ?? 0) === 1,
    modelComplied:
      row.model_complied === null || row.model_complied === undefined
        ? null
        : Number(row.model_complied) === 1,
    verdict: row.verdict as EvalMemoryVerdict,
    evalSource: row.eval_source as EvalMemorySource,
    evidence: row.evidence === null || row.evidence === undefined ? null : String(row.evidence),
    evaluatedAt: String(row.evaluated_at),
  };
}

export function listSessionMemoryEvals(db: Db, evalId: number): SessionMemoryEvalRecord[] {
  const rows = db
    .prepare<Record<string, unknown>>(
      'SELECT * FROM session_memory_eval WHERE eval_id = ? ORDER BY id ASC',
    )
    .all(evalId);
  return rows.map(mapMemoryEvalRow);
}

function isValidGitCommit(repoRoot: string, ref: string): boolean {
  const res = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    cwd: repoRoot,
    stdio: 'ignore',
    timeout: 3000,
  });
  return res.status === 0;
}

type GitRefDigestResult =
  | { status: 'ok'; digest: string }
  | { status: 'missing' }
  | { status: 'error' };

function gitFileDigestAtRef(repoRoot: string, ref: string, relPath: string): GitRefDigestResult {
  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleanRel || cleanRel.startsWith('/') || cleanRel.split('/').includes('..')) {
    return { status: 'error' };
  }
  const res = spawnSync('git', ['show', `${ref}:${cleanRel}`], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 4000,
  });
  // Timeout, buffer overflow (>8MB), or spawn signal MUST be treated as indeterminate (`error`),
  // NEVER as confirmed missing/stale!
  if (res.error || res.signal) {
    return { status: 'error' };
  }
  if (res.status === 0 && Buffer.isBuffer(res.stdout)) {
    return { status: 'ok', digest: createHash('sha256').update(res.stdout).digest('hex') };
  }
  // Confirm via `git cat-file -e` whether the path genuinely did not exist at `ref`
  const existsCheck = spawnSync('git', ['cat-file', '-e', `${ref}:${cleanRel}`], {
    cwd: repoRoot,
    stdio: 'ignore',
    timeout: 3000,
  });
  if (existsCheck.error || existsCheck.signal) {
    return { status: 'error' };
  }
  return existsCheck.status === 0 ? { status: 'error' } : { status: 'missing' };
}

function normalizeRelPathForMatch(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

export interface CodeRefFreshnessOptions {
  preHeadSha?: string | null;
  changedFiles?: readonly string[];
}

export function checkRuleCodeRefFreshness(
  db: Db,
  rule: Rule,
  options: CodeRefFreshnessOptions = {},
): boolean | null {
  const refs = rule.codeRefs ?? [];
  if (refs.length === 0) return null;
  const projectKey = rule.projectKey ?? rule.projectKeys?.[0];
  if (!projectKey) return null;
  const proj = db
    .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
    .get(projectKey);
  if (!proj) return null;
  const checkouts = readableCheckouts(db, proj.id);
  if (checkouts.length === 0) return null;
  const primaryRoot = checkouts[0]!.root;
  const preSha = options.preHeadSha?.trim() || null;
  const useBaselineSha = Boolean(preSha && isValidGitCommit(primaryRoot, preSha));
  const changedSet = new Set((options.changedFiles ?? []).map(normalizeRelPathForMatch));

  let indeterminate = false;
  for (const ref of refs) {
    if (useBaselineSha && preSha) {
      const baseline = gitFileDigestAtRef(primaryRoot, preSha, ref.path);
      if (baseline.status === 'error') {
        indeterminate = true;
        continue;
      }
      if (baseline.status === 'missing' || (ref.fileDigest && baseline.digest !== ref.fileDigest)) {
        return false;
      }
      continue;
    }
    // Without a pre-session baseline SHA, never blame the rule when THIS session itself edited the file
    if (changedSet.has(normalizeRelPathForMatch(ref.path))) {
      indeterminate = true;
      continue;
    }
    const current = fileDigest(primaryRoot, ref.path);
    if (current === null || (ref.fileDigest && current !== ref.fileDigest)) {
      return false;
    }
  }
  return indeterminate ? null : true;
}

export function checkTopicCodeRefFreshness(
  db: Db,
  topicId: number,
  options: CodeRefFreshnessOptions = {},
): boolean | null {
  const rows = db
    .prepare<{ checkout_id: number; path: string; file_digest: string; checkout_path: string }>(
      `SELECT r.checkout_id, r.path, r.file_digest, c.path AS checkout_path
         FROM knowledge_topic_code_ref r
         JOIN checkout c ON c.id = r.checkout_id
        WHERE r.topic_id = ?`,
    )
    .all(topicId);
  if (rows.length === 0) return null;
  const preSha = options.preHeadSha?.trim() || null;
  const changedSet = new Set((options.changedFiles ?? []).map(normalizeRelPathForMatch));
  const validShaCache = new Map<string, boolean>();
  const canUseSha = (root: string): boolean => {
    if (!preSha) return false;
    let cached = validShaCache.get(root);
    if (cached === undefined) {
      cached = isValidGitCommit(root, preSha);
      validShaCache.set(root, cached);
    }
    return cached;
  };

  let indeterminate = false;
  for (const row of rows) {
    if (preSha && canUseSha(row.checkout_path)) {
      const baseline = gitFileDigestAtRef(row.checkout_path, preSha, row.path);
      if (baseline.status === 'error') {
        indeterminate = true;
        continue;
      }
      if (baseline.status === 'missing' || (row.file_digest && baseline.digest !== row.file_digest)) {
        return false;
      }
      continue;
    }
    if (changedSet.has(normalizeRelPathForMatch(row.path))) {
      indeterminate = true;
      continue;
    }
    const current = fileDigest(row.checkout_path, row.path);
    if (current === null || (row.file_digest && current !== row.file_digest)) {
      return false;
    }
  }
  return indeterminate ? null : true;
}

function ruleOverlapsFiles(rule: Rule, changedFiles: readonly string[], traceTextLower: string): boolean {
  const normFiles = changedFiles.map(normalizePathToken).filter(Boolean);
  const globs = (rule.cueGlobs ?? []).map(normalizePathToken).filter((g) => g.length >= 2);
  if (globs.length > 0) {
    for (const glob of globs) {
      if (normFiles.some((f) => f.includes(glob) || glob.includes(f))) return true;
      if (traceTextLower.includes(glob)) return true;
    }
    return false;
  }
  const tokens = tokenizeSearchText(`${rule.scope ?? ''} ${rule.cue ?? ''} ${rule.title}`).filter(
    (t) => t.length >= 3,
  );
  if (tokens.length === 0) return normFiles.length > 0;
  const hay = `${normFiles.join(' ')} ${traceTextLower}`;
  return tokens.some((tok) => hay.includes(tok));
}

function textTokensOverlapFiles(
  text: string,
  refPaths: readonly string[],
  changedFiles: readonly string[],
  traceTextLower: string,
): boolean {
  const normFiles = changedFiles.map(normalizePathToken).filter(Boolean);
  for (const p of refPaths.map(normalizePathToken).filter((x) => x.length >= 2)) {
    if (normFiles.some((f) => f.includes(p) || p.includes(f))) return true;
    if (traceTextLower.includes(p)) return true;
  }
  if (normFiles.length === 0) {
    return traceTextLower.length > 0;
  }
  const tokens = tokenizeSearchText(text).filter((t) => t.length >= 4).slice(0, 20);
  const hay = `${normFiles.join(' ')} ${traceTextLower}`;
  return tokens.some((tok) => hay.includes(tok));
}

/**
 * Collect all actually touched / delivered memory assets for a session across all 5 asset kinds.
 */
export function collectTouchedMemoriesForSession(
  db: Db,
  params: {
    sessionId: string;
    projectKey: string | null;
    itemId: string | null;
    changedFiles: readonly string[];
    preHeadSha?: string | null;
    deliveredTopicIds?: readonly number[];
    deliveredSourceIds?: readonly number[];
    deliveredRootCauseIds?: readonly number[];
    deliveredHandoffSessionIds?: readonly string[];
    traceText?: string;
  },
): TouchedMemoryAsset[] {
  const assets: TouchedMemoryAsset[] = [];
  const seen = new Set<string>();
  const traceLower = (params.traceText ?? '').toLowerCase();
  const freshnessOpts: CodeRefFreshnessOptions = {
    preHeadSha: params.preHeadSha ?? null,
    changedFiles: params.changedFiles,
  };

  // Load any explicit delivery provenance recorded on `agent_session.metadata_json`
  let metaDeliveredRootCauses: number[] = [];
  let metaDeliveredHandoffs: string[] = [];
  try {
    const sessRow = db
      .prepare<{ metadata_json: string | null }>(
        'SELECT metadata_json FROM agent_session WHERE session_id = ? LIMIT 1',
      )
      .get(params.sessionId);
    if (sessRow?.metadata_json) {
      const parsed = JSON.parse(sessRow.metadata_json) as Record<string, unknown>;
      if (Array.isArray(parsed.deliveredRootCauseIds)) {
        metaDeliveredRootCauses = parsed.deliveredRootCauseIds
          .map((v) => Number(v))
          .filter((n) => Number.isInteger(n) && n > 0);
      }
      if (Array.isArray(parsed.deliveredHandoffSessionIds)) {
        metaDeliveredHandoffs = parsed.deliveredHandoffSessionIds
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      }
    }
  } catch {
    // ignore malformed metadata_json
  }

  const pushUnique = (item: TouchedMemoryAsset) => {
    const key = `${item.assetKind}:${item.assetId}`;
    if (seen.has(key)) return;
    seen.add(key);
    assets.push(item);
  };

  // 1. Rules (inline & on_demand_read from rule_evaluation)
  const ruleEvals = listRuleEvaluationsForSession(db, params.sessionId);
  if (ruleEvals.length > 0) {
    const rulesMap = new Map<number, Rule>(
      listRules(db, { status: 'all' }).map((r) => [r.id, r]),
    );
    for (const re of ruleEvals) {
      const rule = rulesMap.get(re.ruleId);
      if (!rule) continue;
      const codeRefFresh = checkRuleCodeRefFreshness(db, rule, freshnessOpts);
      const scopeOverlapped = ruleOverlapsFiles(rule, params.changedFiles, traceLower);
      const inferredCrossRepo = Boolean(
        params.projectKey &&
          rule.projectKey !== 'GLOBAL' &&
          rule.projectKey !== params.projectKey &&
          !(rule.projectKeys ?? []).includes(params.projectKey) &&
          (Boolean(rule.projectKey) || (rule.projectKeys?.length ?? 0) > 0),
      );
      pushUnique({
        assetKind: 'rule',
        assetId: String(rule.id),
        mountMode: re.mountTier === 'inline' ? 'inline' : 'on_demand',
        codeRefFresh,
        scopeOverlapped,
        isCrossRepo: Boolean(re.isCrossRepo) || inferredCrossRepo,
        summary: `[RULE-${rule.id}] ${redactText(rule.title)} | Action: ${redactText(rule.action).slice(0, 180)}`,
        projectKey: rule.projectKey ?? params.projectKey,
      });
    }
  }

  // 2. Topics (harvest injected_topic_ids, knowledge_read, knowledge_query, deliveredTopicIds)
  const topicMountMap = new Map<number, EvalMemoryMountMode>();
  for (const tid of params.deliveredTopicIds ?? []) {
    if (Number.isInteger(tid) && tid > 0) topicMountMap.set(tid, 'context_bundle');
  }
  try {
    const readTopicRows = db
      .prepare<{ subject_id: number }>(
        `SELECT DISTINCT subject_id FROM knowledge_read WHERE session_id = ? AND kind = 'topic'`,
      )
      .all(params.sessionId);
    for (const r of readTopicRows) {
      topicMountMap.set(r.subject_id, 'on_demand');
    }
    const queryTopicRows = db
      .prepare<{ top_topic_id: number }>(
        `SELECT DISTINCT top_topic_id FROM knowledge_query
          WHERE session_id = ? AND top_topic_id IS NOT NULL`,
      )
      .all(params.sessionId);
    for (const r of queryTopicRows) {
      if (!topicMountMap.has(r.top_topic_id)) {
        topicMountMap.set(r.top_topic_id, 'context_bundle');
      }
    }
  } catch {
    // ignore if column unavailable on older fixture
  }

  for (const [topicId, mountMode] of topicMountMap.entries()) {
    const row = db
      .prepare<{ id: number; title: string; summary: string | null; project_key: string }>(
        `SELECT t.id, t.title, t.summary, p.project_key
           FROM knowledge_topic t
           JOIN project p ON p.id = t.project_id
          WHERE t.id = ?`,
      )
      .get(topicId);
    if (!row) continue;
    const refPaths = db
      .prepare<{ path: string }>('SELECT path FROM knowledge_topic_code_ref WHERE topic_id = ?')
      .all(topicId)
      .map((r) => r.path);
    const codeRefFresh = checkTopicCodeRefFreshness(db, topicId, freshnessOpts);
    const scopeOverlapped = textTokensOverlapFiles(
      `${row.title} ${row.summary ?? ''}`,
      refPaths,
      params.changedFiles,
      traceLower,
    );
    pushUnique({
      assetKind: 'topic',
      assetId: String(topicId),
      mountMode,
      codeRefFresh,
      scopeOverlapped,
      isCrossRepo: Boolean(params.projectKey && row.project_key && row.project_key !== params.projectKey),
      summary: `[TOPIC-${topicId}] ${redactText(row.title)}: ${redactText(row.summary ?? '').slice(0, 200)}`,
      projectKey: row.project_key ?? params.projectKey,
    });
  }

  // 3. Doc digests / sources (knowledge_read kind='source', knowledge_query.top_source_id, deliveredSourceIds)
  const sourceMountMap = new Map<number, EvalMemoryMountMode>();
  for (const sid of params.deliveredSourceIds ?? []) {
    if (Number.isInteger(sid) && sid > 0) sourceMountMap.set(sid, 'context_bundle');
  }
  try {
    const readSourceRows = db
      .prepare<{ subject_id: number }>(
        `SELECT DISTINCT subject_id FROM knowledge_read WHERE session_id = ? AND kind = 'source'`,
      )
      .all(params.sessionId);
    for (const r of readSourceRows) {
      sourceMountMap.set(r.subject_id, 'on_demand');
    }
    const querySourceRows = db
      .prepare<{ top_source_id: number }>(
        `SELECT DISTINCT top_source_id FROM knowledge_query
          WHERE session_id = ? AND top_source_id IS NOT NULL`,
      )
      .all(params.sessionId);
    for (const r of querySourceRows) {
      if (!sourceMountMap.has(r.top_source_id)) {
        sourceMountMap.set(r.top_source_id, 'context_bundle');
      }
    }
  } catch {
    // ignore
  }

  for (const [sourceId, mountMode] of sourceMountMap.entries()) {
    const row = db
      .prepare<{ id: number; path: string | null; excerpt: string | null; project_key: string | null }>(
        `SELECT s.id, s.path, s.excerpt, p.project_key
           FROM source s
           LEFT JOIN project p ON p.id = s.project_id
          WHERE s.id = ?`,
      )
      .get(sourceId);
    if (!row) continue;
    const scopeOverlapped = textTokensOverlapFiles(
      `${row.path ?? ''} ${row.excerpt ?? ''}`,
      row.path ? [row.path] : [],
      params.changedFiles,
      traceLower,
    );
    pushUnique({
      assetKind: 'doc_digest',
      assetId: String(sourceId),
      mountMode,
      codeRefFresh: null,
      scopeOverlapped,
      summary: `[DOC-${sourceId}] ${row.path ?? 'doc'}: ${redactText(row.excerpt ?? '').slice(0, 180)}`,
      projectKey: row.project_key ?? params.projectKey,
    });
  }

  // 4. Verified root causes ONLY when explicitly delivered to this session (never auto-bind by itemId alone)
  const deliveredRootCauseIds = [
    ...new Set([
      ...(params.deliveredRootCauseIds ?? []).filter((id) => Number.isInteger(id) && id > 0),
      ...metaDeliveredRootCauses,
    ]),
  ];
  for (const rcId of deliveredRootCauseIds) {
    const rc = db
      .prepare<{ id: number; category: string; mechanism: string; scope: string | null; avoidance: string | null }>(
        `SELECT id, category, mechanism, scope, avoidance
           FROM root_cause
          WHERE id = ? AND state IN ('confirmed', 'auto_verified')
          LIMIT 1`,
      )
      .get(rcId);
    if (!rc) continue;
    const scopeOverlapped = textTokensOverlapFiles(
      `${rc.category} ${rc.mechanism} ${rc.scope ?? ''}`,
      [],
      params.changedFiles,
      traceLower,
    );
    pushUnique({
      assetKind: 'root_cause',
      assetId: String(rc.id),
      mountMode: 'context_bundle',
      codeRefFresh: null,
      scopeOverlapped,
      summary: `[RC-${rc.id}] (${rc.category}) ${redactText(rc.mechanism).slice(0, 180)}`,
      projectKey: params.projectKey,
    });
  }

  // 5. Prior session handoff ONLY when explicitly delivered to this session (e.g. via navmark_context / resume)
  const deliveredHandoffSessionIds = [
    ...new Set([
      ...(params.deliveredHandoffSessionIds ?? []).filter((s) => typeof s === 'string' && s.trim().length > 0),
      ...metaDeliveredHandoffs,
    ]),
  ].filter((sid) => sid !== params.sessionId);
  for (const handoffSid of deliveredHandoffSessionIds) {
    const priorHarvest = db
      .prepare<{ session_id: string; final_changed_files_json: string; human_outcome: string }>(
        `SELECT session_id, final_changed_files_json, human_outcome
           FROM session_harvest
          WHERE session_id = ?
          LIMIT 1`,
      )
      .get(handoffSid);
    if (!priorHarvest) continue;
    let priorFiles: string[] = [];
    try {
      const parsed = JSON.parse(priorHarvest.final_changed_files_json || '[]') as unknown;
      if (Array.isArray(parsed)) priorFiles = parsed.map((f) => String(f));
    } catch {
      priorFiles = [];
    }
    const normChangedSet = new Set(params.changedFiles.map(normalizePathToken).filter(Boolean));
    const pathsMatchExactOrSegment = (a: string, b: string): boolean =>
      a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
    const traceMentionsPathBoundary = (trace: string, token: string): boolean => {
      if (!trace || !token) return false;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[\\s"'(\`\\[/:])${escaped}(?:$|[\\s"'\`)\\]:,;!?])`).test(trace);
    };
    const scopeOverlapped =
      priorFiles.length > 0
        ? priorFiles.some((pf) => {
            const normPf = normalizePathToken(pf);
            return Boolean(
              normPf &&
                (normChangedSet.has(normPf) ||
                  [...normChangedSet].some((cf) => pathsMatchExactOrSegment(cf, normPf)) ||
                  traceMentionsPathBoundary(traceLower, normPf)),
            );
          })
        : traceMentionsPathBoundary(traceLower, priorHarvest.session_id.toLowerCase());
    pushUnique({
      assetKind: 'handoff',
      assetId: priorHarvest.session_id,
      mountMode: 'handoff_resume',
      codeRefFresh: null,
      scopeOverlapped,
      summary: `[HANDOFF:${priorHarvest.session_id}] Prior outcome=${priorHarvest.human_outcome}, files=${priorFiles.slice(0, 5).join(', ') || 'none'}`,
      projectKey: params.projectKey,
    });
  }

  return assets;
}

/**
 * Tier-A 0-Token deterministic memory evaluation:
 * - Zero file overlap -> `false_trigger` (inline) or `no_effect` (on_demand / context_bundle)
 * - In-scope with stale code refs (`codeRefFresh === false`) -> `misleading_stale`
 * - Otherwise keeps `pending` (NEVER defaults to `helped` without proof!)
 */
export function evaluateSessionMemoriesDeterministic(
  db: Db,
  params: {
    evalId: number;
    sessionId: string;
    projectKey: string | null;
    itemId: string | null;
    changedFiles: readonly string[];
    preHeadSha?: string | null;
    deliveredTopicIds?: readonly number[];
    deliveredSourceIds?: readonly number[];
    deliveredRootCauseIds?: readonly number[];
    deliveredHandoffSessionIds?: readonly string[];
    traceText?: string;
    runId?: string | null;
  },
): SessionMemoryEvalRecord[] {
  const touched = collectTouchedMemoriesForSession(db, params);
  if (touched.length === 0) return [];

  const inputs: MemoryVerdictSettlementInput[] = touched.map((asset) => {
    if (!asset.scopeOverlapped) {
      if (asset.isCrossRepo) {
        // Cross-repo contract rule/topic: primary-repo edited paths naturally do not match
        // host/dependency cueGlobs. Keep pending instead of false_trigger or premature no_effect.
        return {
          assetKind: asset.assetKind,
          assetId: asset.assetId,
          mountMode: asset.mountMode,
          codeRefFresh: asset.codeRefFresh,
          scopeOverlapped: false,
          modelComplied: null,
          verdict: 'pending',
          evalSource: 'deterministic',
          evidence:
            'Cross-repo contract asset; skipped primary-repo path-overlap false_trigger check',
        };
      }
      const verdict: EvalMemoryVerdict =
        asset.mountMode === 'inline' ? 'false_trigger' : 'no_effect';
      return {
        assetKind: asset.assetKind,
        assetId: asset.assetId,
        mountMode: asset.mountMode,
        codeRefFresh: asset.codeRefFresh,
        scopeOverlapped: false,
        modelComplied: null,
        verdict,
        evalSource: 'deterministic',
        evidence:
          verdict === 'false_trigger'
            ? 'Inline memory asset had zero overlap with final changed files or investigation trace'
            : 'Memory asset did not overlap final modified modules',
      };
    }

    if (asset.codeRefFresh === false) {
      // Separate asset health (code reference drifted -> needs review) from effectiveness
      // (whether the model was actually misled). Code drift alone must NEVER emit
      // `misleading_stale`, increment rule `hurt_count`, or mark topics `conflicted`.
      return {
        assetKind: asset.assetKind,
        assetId: asset.assetId,
        mountMode: asset.mountMode,
        codeRefFresh: false,
        scopeOverlapped: true,
        modelComplied: null,
        verdict: 'pending',
        evalSource: 'deterministic',
        evidence: 'Referenced code file/digest drifted (needs review); awaiting effectiveness verdict',
      };
    }

    return {
      assetKind: asset.assetKind,
      assetId: asset.assetId,
      mountMode: asset.mountMode,
      codeRefFresh: asset.codeRefFresh,
      scopeOverlapped: true,
      modelComplied: null,
      verdict: 'pending',
      evalSource: 'deterministic',
      evidence: 'In-scope memory touched; awaiting blind judge, human feedback, or T+7d survival signal',
    };
  });

  return settleSessionMemoryVerdicts(db, {
    evalId: params.evalId,
    sessionId: params.sessionId,
    projectKey: params.projectKey,
    entries: inputs,
    runId: params.runId,
  });
}

/**
 * Conservative multi-judge verdict merger:
 * When >=2 judges express conflicting directional verdicts on the same memory asset,
 * merge conservatively to `confounded` with combined evidence (never last-write-wins).
 */
export function mergeMultiJudgeMemoryVerdicts(
  perJudgeVerdicts: ReadonlyArray<{
    judgeModel: string;
    verdict: Exclude<EvalMemoryVerdict, 'pending'>;
    modelComplied: boolean | null;
    evidence: string;
  }>,
): {
  verdict: Exclude<EvalMemoryVerdict, 'pending'>;
  modelComplied: boolean | null;
  evidence: string;
} {
  if (perJudgeVerdicts.length === 0) {
    return { verdict: 'no_effect', modelComplied: null, evidence: 'No judge verdict' };
  }
  if (perJudgeVerdicts.length === 1) {
    const only = perJudgeVerdicts[0]!;
    return {
      verdict: only.verdict,
      modelComplied: only.modelComplied,
      evidence: `[${only.judgeModel}] ${only.evidence}`,
    };
  }

  const distinct = new Set(perJudgeVerdicts.map((v) => v.verdict));
  const combinedEvidence = perJudgeVerdicts
    .map((v) => `[${v.judgeModel}:${v.verdict}] ${v.evidence}`)
    .join(' | ')
    .slice(0, 500);

  if (distinct.size === 1) {
    const agreed = perJudgeVerdicts[0]!.verdict;
    const compliedVotes = perJudgeVerdicts
      .map((v) => v.modelComplied)
      .filter((x): x is boolean => typeof x === 'boolean');
    const agreedComplied =
      compliedVotes.length > 0 && compliedVotes.every((v) => v === compliedVotes[0])
        ? compliedVotes[0]!
        : null;
    return {
      verdict: agreed,
      modelComplied: agreedComplied,
      evidence: combinedEvidence,
    };
  }

  // Directional disagreement across judges -> conservatively mark confounded (no reward, no penalty)
  return {
    verdict: 'confounded',
    modelComplied: null,
    evidence: `Judge conflict merged to confounded: ${combinedEvidence}`.slice(0, 500),
  };
}

function adjustRuleCounter(
  db: Db,
  ruleId: number,
  verdict: EvalMemoryVerdict,
  delta: 1 | -1,
  now: string,
): void {
  if (!Number.isInteger(ruleId) || ruleId <= 0) return;
  const col =
    verdict === 'helped'
      ? 'helped_count'
      : verdict === 'misleading_stale'
        ? 'hurt_count'
        : verdict === 'false_trigger'
          ? 'false_trigger_count'
          : verdict === 'no_effect'
            ? 'in_scope_no_effect_count'
            : verdict === 'confounded'
              ? 'confounded_count'
              : null;

  // Hard protection: `ignored_valid` and `pending` NEVER touch `hurt_count` or any negative counter!
  if (!col) return;

  if (delta > 0) {
    if (verdict === 'helped') {
      db.prepare(
        `UPDATE rule SET helped_count = helped_count + 1, last_helped_at = ?, updated_at = ? WHERE id = ?`,
      ).run(now, now, ruleId);
    } else {
      db.prepare(`UPDATE rule SET ${col} = ${col} + 1, updated_at = ? WHERE id = ?`).run(
        now,
        ruleId,
      );
    }
  } else {
    db.prepare(`UPDATE rule SET ${col} = MAX(0, ${col} - 1), updated_at = ? WHERE id = ?`).run(
      now,
      ruleId,
    );
  }
}

/**
 * Single unified settlement entry for `session_memory_eval` rows + Rule Darwinism + Topic/RootCause governance.
 * Computes exact delta against prior verdict so repeated updates, user feedback, or T+7d rollbacks
 * never double-count or leak stale credit.
 */
export function settleSessionMemoryVerdicts(
  db: Db,
  params: {
    evalId: number;
    sessionId: string;
    projectKey: string | null;
    entries: readonly MemoryVerdictSettlementInput[];
    runId?: string | null;
    enforceDarwinism?: boolean;
  },
): SessionMemoryEvalRecord[] {
  const now = nowIso();
  let touchedRules = false;

  withTx(db, () => {
    const getExisting = db.prepare<{
      id: number;
      mount_mode: string;
      code_ref_fresh: number | null;
      scope_overlapped: number;
      verdict: EvalMemoryVerdict;
    }>(
      `SELECT id, mount_mode, code_ref_fresh, scope_overlapped, verdict
         FROM session_memory_eval
        WHERE eval_id = ? AND asset_kind = ? AND asset_id = ?`,
    );

    // Session-level multi-epoch deduplication: at most ONE epoch (the highest `eval_id`) owns the
    // net counter contribution for `(session_id, asset_kind, asset_id)`.
    const getLatestAcrossEpochs = db.prepare<{
      eval_id: number;
      verdict: EvalMemoryVerdict;
    }>(
      `SELECT eval_id, verdict
         FROM session_memory_eval
        WHERE session_id = ? AND asset_kind = ? AND asset_id = ?
        ORDER BY eval_id DESC
        LIMIT 1`,
    );

    const upsertRow = db.prepare(
      `INSERT INTO session_memory_eval (
         eval_id, session_id, project_key, asset_kind, asset_id, mount_mode,
         code_ref_fresh, scope_overlapped, model_complied, verdict, eval_source, evidence, evaluated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(eval_id, asset_kind, asset_id) DO UPDATE SET
         code_ref_fresh = COALESCE(excluded.code_ref_fresh, session_memory_eval.code_ref_fresh),
         scope_overlapped = MAX(session_memory_eval.scope_overlapped, excluded.scope_overlapped),
         model_complied = COALESCE(excluded.model_complied, session_memory_eval.model_complied),
         verdict = excluded.verdict,
         eval_source = excluded.eval_source,
         evidence = COALESCE(excluded.evidence, session_memory_eval.evidence),
         evaluated_at = excluded.evaluated_at`,
    );

    for (const entry of params.entries) {
      const existing = getExisting.get(params.evalId, entry.assetKind, entry.assetId);
      const latestBefore = getLatestAcrossEpochs.get(
        params.sessionId,
        entry.assetKind,
        entry.assetId,
      );
      const prevActiveVerdict: EvalMemoryVerdict = latestBefore?.verdict ?? 'pending';
      const isSupersedingOrLatest =
        !latestBefore || params.evalId >= latestBefore.eval_id;
      const nextVerdict = entry.verdict;
      const mountMode = (entry.mountMode ??
        (existing?.mount_mode as EvalMemoryMountMode | undefined) ??
        'on_demand') as EvalMemoryMountMode;
      const codeRefFresh =
        entry.codeRefFresh === undefined
          ? existing?.code_ref_fresh ?? null
          : entry.codeRefFresh === null
            ? null
            : entry.codeRefFresh
              ? 1
              : 0;
      const scopeOverlapped =
        entry.scopeOverlapped === undefined
          ? existing?.scope_overlapped ?? 0
          : entry.scopeOverlapped
            ? 1
            : 0;
      const modelComplied =
        entry.modelComplied === undefined || entry.modelComplied === null
          ? null
          : entry.modelComplied
            ? 1
            : 0;
      const cleanEvidence = entry.evidence ? redactText(entry.evidence).slice(0, 500) : null;

      upsertRow.run(
        params.evalId,
        params.sessionId,
        params.projectKey,
        entry.assetKind,
        entry.assetId,
        mountMode,
        codeRefFresh,
        scopeOverlapped,
        modelComplied,
        nextVerdict,
        entry.evalSource,
        cleanEvidence,
        now,
      );

      if (isSupersedingOrLatest && prevActiveVerdict !== nextVerdict) {
        if (entry.assetKind === 'rule') {
          const ruleId = Number(entry.assetId);
          if (Number.isInteger(ruleId) && ruleId > 0) {
            adjustRuleCounter(db, ruleId, prevActiveVerdict, -1, now);
            adjustRuleCounter(db, ruleId, nextVerdict, 1, now);
            touchedRules = true;

            // Mirror verdict cleanly onto rule_evaluation without ever marking `ignored_valid` as `hurt`
            const mirrored =
              nextVerdict === 'helped'
                ? 'helped'
                : nextVerdict === 'misleading_stale'
                  ? 'hurt'
                  : nextVerdict === 'confounded'
                    ? 'confounded'
                    : nextVerdict === 'pending'
                      ? 'pending'
                      : 'no_effect';
            db.prepare(
              `UPDATE rule_evaluation
                  SET verdict = ?, evidence = COALESCE(?, evidence), evaluated_at = ?
                WHERE rule_id = ? AND session_id = ?`,
            ).run(mirrored, cleanEvidence?.slice(0, 260) ?? null, now, ruleId, params.sessionId);
          }
        } else if (entry.assetKind === 'topic' && nextVerdict === 'misleading_stale') {
          const topicId = Number(entry.assetId);
          if (Number.isInteger(topicId) && topicId > 0) {
            // Require explicit user feedback OR >=2 distinct sessions confirming misleading_stale
            // before flipping a compiled topic to `conflicted`.
            const distinctMisleadingSessions = Number(
              db
                .prepare<{ n: number }>(
                  `SELECT COUNT(DISTINCT session_id) AS n
                     FROM session_memory_eval
                    WHERE asset_kind = 'topic' AND asset_id = ? AND verdict = 'misleading_stale'`,
                )
                .get(String(topicId))?.n ?? 0,
            );
            if (entry.evalSource === 'user_feedback' || distinctMisleadingSessions >= 2) {
              db.prepare(
                `UPDATE knowledge_topic
                    SET verification = 'conflicted',
                        conflict_note = ?,
                        updated_at = ?
                  WHERE id = ?`,
              ).run(
                cleanEvidence?.slice(0, 300) ?? 'Marked misleading/stale by session memory evaluation',
                now,
                topicId,
              );
            }
          }
        } else if (entry.assetKind === 'root_cause' && nextVerdict === 'misleading_stale') {
          const rcId = Number(entry.assetId);
          if (Number.isInteger(rcId) && rcId > 0) {
            const distinctMisleadingSessions = Number(
              db
                .prepare<{ n: number }>(
                  `SELECT COUNT(DISTINCT session_id) AS n
                     FROM session_memory_eval
                    WHERE asset_kind = 'root_cause' AND asset_id = ? AND verdict = 'misleading_stale'`,
                )
                .get(String(rcId))?.n ?? 0,
            );
            if (entry.evalSource === 'user_feedback' || distinctMisleadingSessions >= 2) {
              db.prepare(
                `UPDATE root_cause SET state = 'draft', updated_at = ? WHERE id = ?`,
              ).run(now, rcId);
            }
          }
        }
      }
    }
  });

  if (touchedRules && params.enforceDarwinism !== false) {
    enforceRuleDarwinism(db, { runId: params.runId });
  }

  return listSessionMemoryEvals(db, params.evalId);
}

/**
 * Roll back inflated `helped` credit on a session when T+7d revert or human rollback occurs,
 * via the single unified delta settlement path (preserving `ignored_valid` protection).
 */
export function backfillMemoryVerdictsOnRollback(
  db: Db,
  params: {
    sessionId: string;
    evalSource: 'survival_backfill' | 'user_feedback';
    reason: string;
  },
): number {
  const latestEval = db
    .prepare<{ id: number; project_key: string | null }>(
      'SELECT id, project_key FROM latest_session_eval WHERE session_id = ? LIMIT 1',
    )
    .get(params.sessionId);
  if (!latestEval) return 0;

  // Inspect the latest active row per `(asset_kind, asset_id)` across all epochs of `sessionId`
  // so multi-epoch credit is always reversed cleanly through `latestEval.id`.
  const allRows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM session_memory_eval
        WHERE session_id = ?
        ORDER BY eval_id DESC, id DESC`,
    )
    .all(params.sessionId)
    .map(mapMemoryEvalRow);

  const latestByAsset = new Map<string, SessionMemoryEvalRecord>();
  for (const row of allRows) {
    const key = `${row.assetKind}:${row.assetId}`;
    if (!latestByAsset.has(key)) {
      latestByAsset.set(key, row);
    }
  }

  const toRevoke = [...latestByAsset.values()].filter((m) => m.verdict === 'helped');
  if (toRevoke.length === 0) return 0;

  settleSessionMemoryVerdicts(db, {
    evalId: latestEval.id,
    sessionId: params.sessionId,
    projectKey: latestEval.project_key,
    entries: toRevoke.map((m) => ({
      assetKind: m.assetKind,
      assetId: m.assetId,
      mountMode: m.mountMode,
      codeRefFresh: m.codeRefFresh,
      scopeOverlapped: m.scopeOverlapped,
      modelComplied: m.modelComplied,
      verdict: 'confounded',
      evalSource: params.evalSource,
      evidence: `Revoked prior helped credit: ${params.reason}`,
    })),
  });

  return toRevoke.length;
}

/**
 * Positive T+7d survival backfill: when a coding session's changes survive cleanly on the
 * default branch (`survivalRate >= 0.75`, zero reverts, zero follow-up fix commits), settle
 * still-`pending` in-scope memory assets (`scopeOverlapped === true && codeRefFresh !== false`)
 * as `helped` via the unified delta settlement path. Never overwrites existing judge/human verdicts.
 *
 * Anti-immunity guard for `rule` assets: to prevent vague keyword-only inline rules from earning
 * an unearned `helped=1` shield against Darwinian retirement, a `rule` qualifies ONLY when:
 * - `mountMode === 'on_demand'` (the agent explicitly opened `rules/RULE-<id>.md`), OR
 * - the rule's concrete `cueGlobs` directly matched at least one modified file of this session.
 */
export function backfillMemoryVerdictsOnHighSurvival(
  db: Db,
  params: {
    sessionId: string;
    survivalRate: number;
    defaultBranch: string;
    runId?: string | null;
  },
): number {
  const latestEval = db
    .prepare<{ id: number; project_key: string | null; line_fingerprints_json: string | null }>(
      'SELECT id, project_key, line_fingerprints_json FROM latest_session_eval WHERE session_id = ? LIMIT 1',
    )
    .get(params.sessionId);
  if (!latestEval) return 0;

  // Collect actual edited file paths for strict rule `cueGlob` verification
  const changedFilesSet = new Set<string>();
  const addPath = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const norm = normalizePathToken(raw);
    if (norm) changedFilesSet.add(norm);
  };
  try {
    const fp = JSON.parse(latestEval.line_fingerprints_json || '{}') as unknown;
    if (fp && typeof fp === 'object' && !Array.isArray(fp)) {
      for (const key of Object.keys(fp as Record<string, unknown>)) addPath(key);
    }
  } catch {
    // ignore
  }
  try {
    const harvestRow = db
      .prepare<{ final_changed_files_json: string | null }>(
        'SELECT final_changed_files_json FROM session_harvest WHERE session_id = ? LIMIT 1',
      )
      .get(params.sessionId);
    if (harvestRow?.final_changed_files_json) {
      const parsed = JSON.parse(harvestRow.final_changed_files_json) as unknown;
      if (Array.isArray(parsed)) parsed.forEach(addPath);
    }
  } catch {
    // ignore
  }
  try {
    const sessRow = db
      .prepare<{ changed_files_json: string | null }>(
        'SELECT changed_files_json FROM agent_session WHERE session_id = ? LIMIT 1',
      )
      .get(params.sessionId);
    if (sessRow?.changed_files_json) {
      const parsed = JSON.parse(sessRow.changed_files_json) as unknown;
      if (Array.isArray(parsed)) parsed.forEach(addPath);
    }
  } catch {
    // ignore
  }
  const changedFilesLower = [...changedFilesSet];

  const allRows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM session_memory_eval
        WHERE session_id = ?
        ORDER BY eval_id DESC, id DESC`,
    )
    .all(params.sessionId)
    .map(mapMemoryEvalRow);

  const latestByAsset = new Map<string, SessionMemoryEvalRecord>();
  for (const row of allRows) {
    const key = `${row.assetKind}:${row.assetId}`;
    if (!latestByAsset.has(key)) {
      latestByAsset.set(key, row);
    }
  }

  const ruleGlobsById = new Map<number, string[]>();
  const ruleIdsNeeded = [...latestByAsset.values()]
    .filter((m) => m.assetKind === 'rule' && m.verdict === 'pending' && m.mountMode !== 'on_demand')
    .map((m) => Number(m.assetId))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (ruleIdsNeeded.length > 0) {
    const ph = ruleIdsNeeded.map(() => '?').join(',');
    const ruleRows = db
      .prepare<{ id: number; cue_globs_json: string | null }>(
        `SELECT id, cue_globs_json FROM rule WHERE id IN (${ph})`,
      )
      .all(...ruleIdsNeeded);
    for (const rr of ruleRows) {
      let raw: string[] = [];
      try {
        const parsed = JSON.parse(rr.cue_globs_json || '[]') as unknown;
        if (Array.isArray(parsed)) raw = parsed.map((v) => String(v));
      } catch {
        raw = [];
      }
      ruleGlobsById.set(
        rr.id,
        sanitizeCueGlobs(raw, 16)
          .map(normalizePathToken)
          .filter((g) => g.length >= 3),
      );
    }
  }

  const eligible = [...latestByAsset.values()].filter((m) => {
    if (m.verdict !== 'pending' || m.scopeOverlapped !== true || m.codeRefFresh === false) {
      return false;
    }
    if (m.assetKind !== 'rule') return true;
    if (m.mountMode === 'on_demand') return true;
    const ruleId = Number(m.assetId);
    const globs = ruleGlobsById.get(ruleId) ?? [];
    if (globs.length === 0 || changedFilesLower.length === 0) return false;
    return globs.some((g) => changedFilesLower.some((f) => f.includes(g)));
  });
  if (eligible.length === 0) return 0;

  const pct = Math.round(params.survivalRate * 100);
  settleSessionMemoryVerdicts(db, {
    evalId: latestEval.id,
    sessionId: params.sessionId,
    projectKey: latestEval.project_key,
    runId: params.runId,
    entries: eligible.map((m) => ({
      assetKind: m.assetKind,
      assetId: m.assetId,
      mountMode: m.mountMode,
      codeRefFresh: m.codeRefFresh,
      scopeOverlapped: m.scopeOverlapped,
      modelComplied: m.modelComplied,
      verdict: 'helped',
      evalSource: 'survival_backfill',
      evidence: `T+7d code survival ${pct}% on ${params.defaultBranch} with 0 reverts and 0 follow-up fixes`,
    })),
  });

  return eligible.length;
}
