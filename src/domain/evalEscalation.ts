/**
 * High-Severity Eval Finding Escalation (`src/domain/evalEscalation.ts`).
 *
 * Turns the Session Evaluation panel from a passive scorecard into a proactive safety net:
 * when cross-family blind judges catch a high-confidence `must_fix` defect on real local code,
 * NavMark automatically (or manually on user click) promotes it to a P1 Bug item and dispatches
 * an isolated verification-first agent session:
 *   Step 1: Independently inspect current branch source code to verify if the defect is real
 *           (if false positive, touch 0 files and record explanation).
 *   Step 2: If confirmed real, apply minimal fix + run local verification + local git commit
 *           (NEVER git push).
 *
 * Hard Safety Guards:
 * 1. Recursion Cap (`depth = 1`): sessions or items produced by `eval_escalation` NEVER trigger
 *    another automatic escalation.
 * 2. Cutover Watermark (`eval_auto_escalate_cutover_at`): automatic escalation only considers
 *    reviews created AFTER activation, preventing historical backlog bursts.
 * 3. Daily Cap (`autoEscalateDailyLimit`, default 2) + shared `agent_runtime` daily token budget.
 * 4. Idempotent Deduplication: same eval or same open `(projectKey, file:lineBucket)` fingerprint
 *    never creates duplicate Bug items or duplicate sessions.
 */

import { createHash } from 'node:crypto';

import { readMeta, writeMeta, type Db } from '../db/index.js';
import type {
  AgentSessionOrigin,
  EvalReviewFindingItem,
  InstallationEvalConfig,
  Item,
  LocaleCode,
  SessionEvalDetail,
  SessionEvalReviewRecord,
} from '../shared/types.js';
import { getAgentSession } from './agentSessions.js';
import {
  isDailyTokenBudgetExceeded,
  recordAutomationStep,
} from './automationAudit.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import {
  DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT,
  defaultEvalConfig,
  readInstallation,
} from './installation.js';
import { saveItemRelation } from './itemRelations.js';
import { createItem, findItem, updateItem } from './items.js';
import { parseUnifiedDiffAddedLines } from './evalSnapshot.js';
import { enqueueOutboxSafe } from './outbox.js';
import { redactText } from './projectKey.js';
import { computeFindingIdentityKey, getSessionEvalDetail, submitFindingFeedback } from './sessionEval.js';
import { getSessionEvalById } from './sessionHarvest.js';

export const EVAL_AUTO_ESCALATE_CUTOVER_META_KEY = 'eval_auto_escalate_cutover_at';

export interface EvalEscalationFindingEntry {
  reviewId: number;
  judgeId: string;
  judgeModel: string;
  sameFamily: boolean;
  reviewCreatedAt: string;
  finding: EvalReviewFindingItem;
  highConfidence: boolean;
}

export interface EvalEscalationDispatchInput {
  itemId: string;
  projectKey: string;
  cwd: string;
  baseBranch: string | null;
  title: string;
  prompt: string;
  triageReason: string;
  triageConfidence: 'high' | 'medium';
  origin: AgentSessionOrigin;
  focusApp?: boolean;
  runId?: string | null;
}

export interface EvalEscalationDispatchResult {
  sessionId: string;
  runtimeId: string;
  downgradedReadOnly?: boolean;
}

export type EvalEscalationDispatcher = (
  input: EvalEscalationDispatchInput,
) => Promise<EvalEscalationDispatchResult | null>;

export interface EscalateEvalFindingsResult {
  escalated: boolean;
  alreadyEscalated: boolean;
  skippedReason?: string;
  item: Item | null;
  dispatchedSessionId: string | null;
  runtimeId: string | null;
  fingerprint: string | null;
  evalDetail: SessionEvalDetail | null;
}

function startOfLocalDayIso(now = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function ensureEvalAutoEscalateCutover(db: Db, now = new Date()): string {
  const existing = readMeta(db, EVAL_AUTO_ESCALATE_CUTOVER_META_KEY);
  if (existing && existing.trim()) return existing.trim();
  const cutover = now.toISOString();
  writeMeta(db, EVAL_AUTO_ESCALATE_CUTOVER_META_KEY, cutover);
  return cutover;
}

function resolveLocalCheckoutPath(db: Db, projectKey: string | null): string | null {
  if (!projectKey) return null;
  const row = db
    .prepare<{ path: string }>(
      `SELECT c.path
         FROM checkout c
         JOIN project p ON p.id = c.project_id
        WHERE p.project_key = ?
          AND c.device_id IS NULL
          AND c.path NOT LIKE 'navmark-device://%'
        ORDER BY CASE c.state WHEN 'ok' THEN 0 ELSE 1 END, c.updated_at DESC
        LIMIT 1`,
    )
    .get(projectKey);
  return row?.path ?? null;
}

/**
 * Depth-1 anti-recursion guard: returns true if the session or its linked item was itself
 * created by an eval escalation, so its subsequent evaluation can NEVER auto-escalate again.
 */
export function isEvalEscalationDescendant(
  db: Db,
  sessionId: string,
  itemId: string | null,
): boolean {
  const session = getAgentSession(db, sessionId);
  if (session?.metadata) {
    const m = session.metadata;
    if (
      m.evalEscalation === true ||
      typeof m.evalEscalationSourceEvalId === 'number' ||
      typeof m.evalEscalationDepth === 'number'
    ) {
      return true;
    }
  }

  if (itemId) {
    const item = findItem(db, itemId);
    if (item?.metadata) {
      const m = item.metadata;
      if (
        m.evalEscalation === true ||
        typeof m.evalEscalationSourceEvalId === 'number' ||
        typeof m.evalEscalationDepth === 'number'
      ) {
        return true;
      }
    }
  }

  try {
    const steps = db
      .prepare<{ output_json: string | null }>(
        `SELECT output_json
           FROM automation_step
          WHERE module = 'session_eval'
            AND action = 'eval_escalate_dispatched'
          ORDER BY id DESC
          LIMIT 200`,
      )
      .all();
    for (const s of steps) {
      if (!s.output_json) continue;
      try {
        const parsed = JSON.parse(s.output_json) as Record<string, unknown>;
        if (parsed.dispatchedSessionId === sessionId) return true;
        if (itemId && parsed.itemId === itemId) return true;
      } catch {
        // ignore malformed step payload
      }
    }
  } catch {
    // ignore minimal test schemas without automation_step
  }

  return false;
}

function isFindingHighConfidence(
  rev: SessionEvalReviewRecord,
  finding: EvalReviewFindingItem,
): boolean {
  // Prefer explicit per-finding confidence emitted by the blind judge (#3).
  if (finding.confidence) {
    return finding.confidence === 'high';
  }
  // Legacy reviews without per-finding confidence: only check dimensions explicitly linked to
  // THIS findingId (never fall back to unrelated `problem_solving` / `reasoning` confidence).
  const linked = rev.dimensions.filter((d) => d.penalizedByFindingIds.includes(finding.findingId));
  return linked.some((d) => d.confidence === 'high');
}

interface EscalationFindingRef {
  reviewId: number;
  findingId: string;
  defectKey: string;
}

/**
 * Deduplicates findings pointing at overlapping code ranges in the same file (<=15 lines apart),
 * preserving all underlying `(reviewId, findingId, defectKey)` references so every duplicate card gets linked.
 */
function deduplicateFindingEntries(entries: readonly EvalEscalationFindingEntry[]): {
  primaryEntries: EvalEscalationFindingEntry[];
  allRefs: EscalationFindingRef[];
  fingerprintParts: string[];
} {
  const allRefs: EscalationFindingRef[] = entries.map((e) => ({
    reviewId: e.reviewId,
    findingId: e.finding.findingId,
    defectKey: computeFindingIdentityKey(e.finding),
  }));
  const primaryEntries: EvalEscalationFindingEntry[] = [];
  const buckets = new Set<string>();

  for (const entry of entries) {
    const lineBucket = Math.floor(entry.finding.lineStart / 20);
    buckets.add(`${entry.finding.filePath}:${lineBucket}`);
    const existingIdx = primaryEntries.findIndex(
      (p) =>
        p.finding.filePath === entry.finding.filePath &&
        Math.abs(p.finding.lineStart - entry.finding.lineStart) <= 15,
    );
    if (existingIdx < 0) {
      primaryEntries.push(entry);
    } else {
      // Prefer an entry with an explicit plain-language title or must_fix severity
      const cur = primaryEntries[existingIdx]!;
      const curRank =
        (cur.finding.severity === 'must_fix' ? 2 : 0) + (cur.finding.title?.trim() ? 1 : 0);
      const nextRank =
        (entry.finding.severity === 'must_fix' ? 2 : 0) + (entry.finding.title?.trim() ? 1 : 0);
      if (nextRank > curRank) {
        primaryEntries[existingIdx] = entry;
      }
    }
  }

  return {
    primaryEntries,
    allRefs,
    fingerprintParts: [...buckets].sort(),
  };
}

export function computeEscalationFingerprint(
  projectKey: string,
  fingerprintParts: readonly string[],
): string {
  return createHash('sha256')
    .update(`${projectKey}|${fingerprintParts.join('|')}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Selects high-confidence `must_fix` findings eligible for automatic Bug escalation on a coding session.
 */
export function selectAutoEscalationFindings(
  db: Db,
  detail: SessionEvalDetail,
  options: { cutoverAt?: string; ignoreCutover?: boolean } = {},
): {
  eligible: boolean;
  reason?: string;
  entries: EvalEscalationFindingEntry[];
} {
  const evalRec = detail.eval;
  if (evalRec.taskKind !== 'coding') {
    return { eligible: false, reason: 'not_coding_session', entries: [] };
  }
  if (evalRec.reverted) {
    return { eligible: false, reason: 'already_reverted', entries: [] };
  }
  if (evalRec.diffFilesCount <= 0) {
    return { eligible: false, reason: 'no_code_changes', entries: [] };
  }
  if (detail.humanOutcome === 'rolled_back' || detail.humanOutcome === 'abandoned') {
    return { eligible: false, reason: `outcome_${detail.humanOutcome}`, entries: [] };
  }
  if (!evalRec.projectKey || !resolveLocalCheckoutPath(db, evalRec.projectKey)) {
    return { eligible: false, reason: 'no_local_checkout', entries: [] };
  }
  if (isEvalEscalationDescendant(db, evalRec.sessionId, evalRec.itemId)) {
    return { eligible: false, reason: 'recursion_depth_guard', entries: [] };
  }

  const cutoverAt = options.ignoreCutover
    ? null
    : (options.cutoverAt ?? ensureEvalAutoEscalateCutover(db));

  // Only findings anchored in THIS session's own attributable diff may be auto-escalated. A judge
  // running in `live_workspace` can read the whole repo and cite pre-existing code; if all changed
  // files were excluded (pre-dirty / unattributable / sensitive) or produced no parseable hunks,
  // fail closed rather than allowing arbitrary workspace findings to escalate.
  const inDiffFiles = new Set(
    [
      ...Object.keys(evalRec.lineFingerprints ?? {}),
      ...parseUnifiedDiffAddedLines(evalRec.frozenDiffText).hunksByFile.keys(),
    ]
      .map((p) => p.trim())
      .filter(Boolean),
  );
  if (inDiffFiles.size === 0) {
    return { eligible: false, reason: 'no_attributable_diff', entries: [] };
  }

  const crossMustFix: EvalEscalationFindingEntry[] = [];
  for (const rev of detail.reviews) {
    if (rev.sameFamily) continue;
    if (cutoverAt && rev.createdAt < cutoverAt) continue;
    for (const finding of rev.findings) {
      if (finding.severity !== 'must_fix') continue;
      if (finding.userVerdict === 'false_positive') continue;
      if (finding.escalatedItemId) continue;
      if (!inDiffFiles.has(finding.filePath.trim())) continue;
      crossMustFix.push({
        reviewId: rev.id,
        judgeId: rev.judgeId,
        judgeModel: rev.judgeModel,
        sameFamily: rev.sameFamily,
        reviewCreatedAt: rev.createdAt,
        finding,
        highConfidence: isFindingHighConfidence(rev, finding),
      });
    }
  }

  if (crossMustFix.length === 0) {
    return { eligible: false, reason: 'no_cross_family_must_fix', entries: [] };
  }

  // Auto-escalation REQUIRES two independent cross-family judges to agree on the same defect
  // location. The previous fallback accepted a single judge's `must_fix` whenever its
  // `problem_solving` dimension confidence was `high` — a dimension-level signal that says
  // nothing about the finding — which is how one judge's misread became an auto-dispatched P1
  // bug that verified as a false positive.
  const byLocation = new Map<string, EvalEscalationFindingEntry[]>();
  for (const entry of crossMustFix) {
    const key = `${entry.finding.filePath.trim()}:${Math.floor(entry.finding.lineStart / 20)}`;
    const bucket = byLocation.get(key);
    if (bucket) bucket.push(entry);
    else byLocation.set(key, [entry]);
  }

  const corroborated = [...byLocation.values()].filter(
    (bucket) => new Set(bucket.map((e) => e.judgeId)).size >= 2,
  );
  if (corroborated.length === 0) {
    return { eligible: false, reason: 'needs_two_judge_consensus', entries: [] };
  }

  return { eligible: true, entries: corroborated.flat() };
}

/** Fixed prefixes the dispatched verification session must put at the start of `progress`. */
export const EVAL_VERDICT_FALSE_POSITIVE_PREFIX = 'EVAL_FALSE_POSITIVE: ';
export const EVAL_VERDICT_CONFIRMED_FIXED_PREFIX = 'EVAL_CONFIRMED_FIXED: ';

/**
 * Write a dispatched verification session's verdict back into the evaluation ledger.
 *
 * Before this existed, an escalated finding that verified as a judge false positive left the Bug
 * `developing` forever and the finding's `userVerdict` empty, so the same defect could be
 * re-escalated and the judge board never learned the judge was wrong.
 */
export function reconcileEscalationVerdicts(
  db: Db,
  options: { now?: Date; shouldStop?: () => boolean } = {},
): { reconciled: number; falsePositives: number; confirmedFixed: number; itemIds: string[] } {
  const rows = db
    .prepare<{
      session_id: string;
      metadata_json: string;
    }>(
      `SELECT s.session_id, s.metadata_json
         FROM agent_session s
        WHERE s.session_role = 'main'
          AND json_extract(s.metadata_json, '$.evalEscalation') = 1
          AND json_extract(s.metadata_json, '$.evalEscalationVerdictReconciled') IS NULL
        ORDER BY s.updated_at DESC
        LIMIT 50`,
    )
    .all();

  let falsePositives = 0;
  let confirmedFixed = 0;
  const itemIds: string[] = [];

  for (const row of rows) {
    if (options.shouldStop?.()) break;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(row.metadata_json || '{}') as Record<string, unknown>;
    } catch {
      continue;
    }
    const itemId = typeof meta.evalEscalationItemId === 'string' ? meta.evalEscalationItemId : null;
    const sourceEvalId =
      typeof meta.evalEscalationSourceEvalId === 'number' ? meta.evalEscalationSourceEvalId : null;
    if (!itemId || sourceEvalId === null) continue;

    // The verification session reports its verdict through `navmark_item_checkpoint` progress
    // (either with the structured prefix or natural-language confirmation of false positive).
    const progressEntries = db
      .prepare<{ new_value: string | null }>(
        `SELECT new_value
           FROM item_revision
          WHERE item_id = ? AND field IN ('latestProgress', 'latest_progress', 'progress') AND new_value IS NOT NULL
          ORDER BY at DESC, id DESC
          LIMIT 20`,
      )
      .all(itemId)
      .map((r) => r.new_value ?? '');

    const FALSE_POSITIVE_NL_RE =
      /(?<!不|非|并非|不是)(?:证实为|确认为|判定为|属于)[^。\n]{0,24}误报|不构成真实(?:代码)?(?:缺陷|Bug)|评委(?:漏看上下文|误判)[^。\n]{0,24}误报/i;
    const NEGATED_FALSE_POSITIVE_RE =
      /(?:不属于|并非|不是|不构成)[^。\n]{0,16}误报|(?:确为|确认为|证实为|属于)[^。\n]{0,16}真实(?:代码)?(?:缺陷|Bug)/i;
    const NO_CODE_CHANGE_RE = /未修改任何代码|无代码改动|零编辑|未改动(?:业务)?代码|touch(?:ed)?\s+0\s+files/i;
    const isNlFalsePositive = (text: string): boolean =>
      FALSE_POSITIVE_NL_RE.test(text) &&
      !NEGATED_FALSE_POSITIVE_RE.test(text) &&
      NO_CODE_CHANGE_RE.test(text);

    let isFalsePositive: boolean | null = null;
    let evidence = '';

    const prefixed = progressEntries.find(
      (v) =>
        v.startsWith(EVAL_VERDICT_FALSE_POSITIVE_PREFIX) ||
        v.startsWith(EVAL_VERDICT_CONFIRMED_FIXED_PREFIX),
    );
    if (prefixed) {
      isFalsePositive = prefixed.startsWith(EVAL_VERDICT_FALSE_POSITIVE_PREFIX);
      evidence = prefixed.slice(
        isFalsePositive
          ? EVAL_VERDICT_FALSE_POSITIVE_PREFIX.length
          : EVAL_VERDICT_CONFIRMED_FIXED_PREFIX.length,
      );
    } else {
      const nlMatch = progressEntries.find(isNlFalsePositive);
      if (nlMatch) {
        isFalsePositive = true;
        evidence = nlMatch.trim();
      } else {
        const sessReply = db
          .prepare<{ last_assistant_message: string | null }>(
            'SELECT last_assistant_message FROM agent_session WHERE session_id = ?',
          )
          .get(row.session_id)?.last_assistant_message;
        if (sessReply && isNlFalsePositive(sessReply)) {
          isFalsePositive = true;
          evidence = sessReply.trim().slice(0, 400);
        }
      }
    }
    if (isFalsePositive === null) continue;

    // Mark reconciled first so a partial failure cannot loop forever on the same session.
    const nextMeta = { ...meta, evalEscalationVerdictReconciled: new Date().toISOString() };
    db.prepare('UPDATE agent_session SET metadata_json = ?, updated_at = ? WHERE session_id = ?').run(
      JSON.stringify(nextMeta),
      new Date().toISOString(),
      row.session_id,
    );

    // Write the verdict onto every finding this escalation was built from.
    const evalRec = getSessionEvalById(db, sourceEvalId);
    const escalations =
      evalRec?.difficultyBasis &&
      typeof evalRec.difficultyBasis === 'object' &&
      (evalRec.difficultyBasis as Record<string, unknown>).escalations &&
      typeof (evalRec.difficultyBasis as Record<string, unknown>).escalations === 'object'
        ? ((evalRec.difficultyBasis as Record<string, unknown>).escalations as Record<string, unknown>)
        : {};
    let wrote = false;
    for (const [key, entry] of Object.entries(escalations)) {
      if (!entry || typeof entry !== 'object') continue;
      if ((entry as { itemId?: unknown }).itemId !== itemId) continue;
      const [reviewIdRaw, findingId] = key.split(':');
      const reviewId = Number(reviewIdRaw);
      if (!Number.isInteger(reviewId) || !findingId) continue;
      try {
        submitFindingFeedback(db, {
          reviewId,
          findingId,
          verdict: isFalsePositive ? 'false_positive' : 'confirmed',
        });
        wrote = true;
      } catch {
        // finding no longer present on that review (re-run replaced it); skip
      }
    }

    if (isFalsePositive) {
      falsePositives += 1;
      enqueueOutboxSafe(db, {
        dedupKey: `eval_fp_reconcile:${sourceEvalId}:${itemId}`,
        tier: 'L0',
        category: 'internal',
        title: `Reconciled false-positive escalation ${itemId}`,
        body: evidence.slice(0, 200),
        itemId,
        sessionId: row.session_id,
      });
      // Close the Bug: a verified false positive must not stay open forever.
      const item = findItem(db, itemId);
      if (item && item.status !== 'released') {
        try {
          updateItem(
            db,
            itemId,
            {
              status: 'released',
              latestProgress: `Judge false positive confirmed by verification session ${row.session_id}. ${evidence}`.slice(0, 2000),
            },
            { actor: 'ai', source: 'eval_verdict_reconcile' },
          );
        } catch {
          // non-fatal
        }
      }
    } else {
      confirmedFixed += 1;
    }
    if (wrote) itemIds.push(itemId);

    recordAutomationStep(db, {
      stage: 'guard',
      module: 'session_eval',
      action: 'eval_escalation_verdict_reconciled',
      targetKind: 'session_eval',
      targetId: `eval:${sourceEvalId}`,
      title: isFalsePositive
        ? `核实会话判定评委误报，已回灌并关闭 ${itemId}`
        : `核实会话确认真实缺陷并已修复：${itemId}`,
      reason: evidence.slice(0, 300),
      outputJson: { itemId, sourceEvalId, sessionId: row.session_id, falsePositive: isFalsePositive, wrote },
      status: 'ok',
    });
  }

  return {
    reconciled: falsePositives + confirmedFixed,
    falsePositives,
    confirmedFixed,
    itemIds,
  };
}

export function countTodayAutoEscalations(db: Db, now = new Date()): number {
  const since = startOfLocalDayIso(now);
  const row = db
    .prepare<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
         FROM automation_step
        WHERE module = 'session_eval'
          AND action = 'eval_escalate_dispatched'
          AND status = 'ok'
          AND created_at >= ?
          AND output_json LIKE '%"mode":"auto"%'`,
    )
    .get(since);
  return Number(row?.cnt ?? 0);
}

function findExistingOpenEscalatedItem(
  db: Db,
  evalId: number,
  fingerprint: string,
  requestedRefs: ReadonlyArray<EscalationFindingRef>,
): { itemId: string; sessionId: string | null } | null {
  const evalRec = getSessionEvalById(db, evalId);
  const escalations =
    evalRec?.difficultyBasis &&
    typeof evalRec.difficultyBasis === 'object' &&
    evalRec.difficultyBasis.escalations &&
    typeof evalRec.difficultyBasis.escalations === 'object' &&
    !Array.isArray(evalRec.difficultyBasis.escalations)
      ? (evalRec.difficultyBasis.escalations as Record<string, unknown>)
      : null;
  const escalationsByKey =
    evalRec?.difficultyBasis &&
    typeof evalRec.difficultyBasis === 'object' &&
    evalRec.difficultyBasis.escalationsByKey &&
    typeof evalRec.difficultyBasis.escalationsByKey === 'object' &&
    !Array.isArray(evalRec.difficultyBasis.escalationsByKey)
      ? (evalRec.difficultyBasis.escalationsByKey as Record<string, unknown>)
      : null;

  for (const ref of requestedRefs) {
    let entry: unknown = escalationsByKey?.[ref.defectKey];
    if (!entry && escalations) {
      const legacy = escalations[`${ref.reviewId}:${ref.findingId}`];
      if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
        const legacyKey = (legacy as Record<string, unknown>).defectKey;
        if (typeof legacyKey !== 'string' || legacyKey === ref.defectKey) {
          entry = legacy;
        }
      }
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const itemId = typeof rec.itemId === 'string' ? rec.itemId : null;
    if (itemId && findItem(db, itemId)) {
      return {
        itemId,
        sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : null,
      };
    }
  }

  // Check recent open Bug items with the same defect fingerprint (avoid duplicates across epochs)
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare<{ id: string; status: string; metadata_json: string }>(
      `SELECT id, status, metadata_json
         FROM item
        WHERE kind = 'bug'
          AND status <> 'released'
          AND created_at >= ?
          AND metadata_json LIKE '%"evalEscalation":true%'
        ORDER BY created_at DESC
        LIMIT 50`,
    )
    .all(sevenDaysAgo);
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      if (meta.fingerprint === fingerprint) {
        return {
          itemId: row.id,
          sessionId:
            typeof meta.dispatchedSessionId === 'string' ? meta.dispatchedSessionId : null,
        };
      }
    } catch {
      // ignore
    }
  }

  return null;
}

function buildEscalationBugFields(params: {
  detail: SessionEvalDetail;
  primaryEntries: readonly EvalEscalationFindingEntry[];
  mode: 'auto' | 'manual';
  locale: LocaleCode;
}): {
  title: string;
  description: string;
  reproductionSteps: string;
  acceptance: string;
  prompt: string;
} {
  const { detail, primaryEntries, mode, locale } = params;
  const first = primaryEntries[0]!;
  const firstHeadline =
    first.finding.title?.trim() ||
    redactText(first.finding.consequence).slice(0, 56);
  const extraCount = primaryEntries.length - 1;
  const prefix =
    locale === 'zh-CN'
      ? mode === 'auto'
        ? '[评审高危] '
        : '[评审缺陷] '
      : mode === 'auto'
        ? '[Review Must-Fix] '
        : '[Review Finding] ';
  const suffix =
    extraCount > 0
      ? locale === 'zh-CN'
        ? ` 等 ${primaryEntries.length} 项`
        : ` (+${extraCount} more)`
      : '';
  const title = `${prefix}${firstHeadline}${suffix}`.slice(0, 110);

  const branch = detail.sessionContext?.branch ?? null;
  const findingsMd = primaryEntries
    .map((entry, idx) => {
      const loc = `${entry.finding.filePath}:${entry.finding.lineStart}${
        entry.finding.lineEnd && entry.finding.lineEnd !== entry.finding.lineStart
          ? `-${entry.finding.lineEnd}`
          : ''
      }`;
      const headline = entry.finding.title?.trim() || loc;
      if (locale === 'zh-CN') {
        return [
          `### ${idx + 1}. [${entry.finding.severity === 'must_fix' ? '必须修复' : entry.finding.severity === 'should_fix' ? '建议修复' : '建议'}] ${headline}`,
          `- 代码位置：\`${loc}\``,
          `- 触发条件：${entry.finding.trigger}`,
          `- 可能后果：${entry.finding.consequence}`,
          `- 提出评委：${entry.judgeModel}`,
        ].join('\n');
      }
      return [
        `### ${idx + 1}. [${entry.finding.severity}] ${headline}`,
        `- Location: \`${loc}\``,
        `- Trigger: ${entry.finding.trigger}`,
        `- Consequence: ${entry.finding.consequence}`,
        `- Judge: ${entry.judgeModel}`,
      ].join('\n');
    })
    .join('\n\n');

  const description =
    locale === 'zh-CN'
      ? [
          `由 NavMark 代码评审${mode === 'auto' ? '自动升级' : '手动转单'}的高危待核实缺陷。`,
          `来源会话：${detail.eval.sessionId}${branch ? `（分支：${branch}）` : ''}`,
          '',
          findingsMd,
        ].join('\n')
      : [
          `High-severity defect ${mode === 'auto' ? 'auto-escalated' : 'promoted'} from NavMark session review.`,
          `Source session: ${detail.eval.sessionId}${branch ? ` (branch: ${branch})` : ''}`,
          '',
          findingsMd,
        ].join('\n');

  const reproductionSteps = primaryEntries
    .map((e, idx) => `${idx + 1}. [${e.finding.filePath}:${e.finding.lineStart}] ${e.finding.trigger}`)
    .join('\n');

  const acceptance =
    locale === 'zh-CN'
      ? '1. 先读当前分支真实源码独立核实缺陷是否成立（若为评委误报则不动代码并说明理由）；2. 若确认是真 Bug，做最小改动修复并跑本地构建/单测验证，本地 git commit（严禁 git push）。'
      : '1. Independently verify against actual source code first (if false positive, make zero code changes and explain why); 2. If confirmed real, apply minimal fix, run local verification, and commit locally (NEVER git push).';

  const prompt =
    locale === 'zh-CN'
      ? [
          `请像处理真实高优 Bug 一样处理这份由代码评审发现的待核实缺陷（来源分支：${branch ?? '当前分支'}）：`,
          '',
          findingsMd,
          '',
          '执行要求（严格按两步走）：',
          '1. 【第一步：独立源码审核】先读取上述精确文件行号及上下游调用链，判断评审模型指出的问题在当前代码里是否真实成立。如果证实是评委漏看上下文导致的误报，请**不要修改任何代码**，直接说明误报依据并记录检查点。',
          '2. 【第二步：确认真 Bug 后修复验证】如果确认问题真实成立，按最小侵入原则定位根因并修复，运行项目可信构建/单测验证通过后做本地 `git commit`（严禁 `git push`），并给出简洁结论。',
          '',
          '【结论回执（必须执行）】完成核实后，调用 `navmark_item_checkpoint` 记录结论，`progress` 字段以固定前缀开头，宿主据此回灌评测台账：',
          '- 判定为评委误报：`progress` 以 `EVAL_FALSE_POSITIVE: ` 开头，后接误报依据；此时**不要**修改代码。',
          '- 判定为真实缺陷并已修复：`progress` 以 `EVAL_CONFIRMED_FIXED: ` 开头，后接修复与验证结论。',
        ].join('\n')
      : [
          `Please verify and resolve this defect raised during code review (source branch: ${branch ?? 'current branch'}):`,
          '',
          findingsMd,
          '',
          'Execution protocol (strict two-step workflow):',
          '1. [Step 1: Independent Source Verification] Read the exact cited lines and callers to verify whether this defect truly exists in the current branch. If it is a judge false positive, make ZERO code edits and explain why.',
          '2. [Step 2: Fix & Verify if Confirmed] If confirmed real, apply a minimal root-cause fix, run local build/tests to verify, create a local git commit (NEVER git push), and report a concise summary.',
          '',
          '[Mandatory verdict receipt] When done, call `navmark_item_checkpoint` with a `progress` value that starts with a fixed prefix so the host can write the verdict back to the evaluation ledger:',
          '- Judge false positive: prefix `EVAL_FALSE_POSITIVE: ` followed by the evidence; make NO code changes.',
          '- Confirmed and fixed: prefix `EVAL_CONFIRMED_FIXED: ` followed by the fix and verification summary.',
        ].join('\n');

  return { title, description, reproductionSteps, acceptance, prompt };
}

function recordEscalationLinksOnEval(
  db: Db,
  evalId: number,
  refs: ReadonlyArray<EscalationFindingRef>,
  payload: { itemId: string; sessionId: string | null; mode: 'auto' | 'manual'; fingerprint: string; at: string },
): void {
  const evalRec = getSessionEvalById(db, evalId);
  if (!evalRec) return;
  const basisObj = { ...(evalRec.difficultyBasis ?? {}) } as Record<string, unknown>;
  const existing =
    basisObj.escalations &&
    typeof basisObj.escalations === 'object' &&
    !Array.isArray(basisObj.escalations)
      ? { ...(basisObj.escalations as Record<string, unknown>) }
      : {};
  const existingByKey =
    basisObj.escalationsByKey &&
    typeof basisObj.escalationsByKey === 'object' &&
    !Array.isArray(basisObj.escalationsByKey)
      ? { ...(basisObj.escalationsByKey as Record<string, unknown>) }
      : {};
  for (const ref of refs) {
    const entryWithKey = { ...payload, defectKey: ref.defectKey };
    existing[`${ref.reviewId}:${ref.findingId}`] = entryWithKey;
    existingByKey[ref.defectKey] = entryWithKey;
  }
  basisObj.escalations = existing;
  basisObj.escalationsByKey = existingByKey;
  db.prepare('UPDATE session_eval SET difficulty_basis_json = ? WHERE id = ?').run(
    JSON.stringify(basisObj),
    evalId,
  );
}

function markAutoEscalateCheckedOnEval(
  db: Db,
  evalId: number,
  state: { reviewCount: number; maxReviewUpdatedAt: string; reason: string; checkedAt: string },
): void {
  const evalRec = getSessionEvalById(db, evalId);
  if (!evalRec) return;
  const basisObj = { ...(evalRec.difficultyBasis ?? {}) } as Record<string, unknown>;
  basisObj.autoEscalateChecked = state;
  db.prepare('UPDATE session_eval SET difficulty_basis_json = ? WHERE id = ?').run(
    JSON.stringify(basisObj),
    evalId,
  );
}

function markDispatchedSessionAsEvalEscalation(
  db: Db,
  dispatchedSessionId: string,
  metaPatch: {
    sourceEvalId: number;
    sourceSessionId: string;
    itemId: string;
    fingerprint: string;
    mode: 'auto' | 'manual';
  },
): void {
  const sess = getAgentSession(db, dispatchedSessionId);
  if (!sess) return;
  const nextMeta = {
    ...(sess.metadata ?? {}),
    evalEscalation: true,
    evalEscalationDepth: 1,
    evalEscalationSourceEvalId: metaPatch.sourceEvalId,
    evalEscalationSourceSessionId: metaPatch.sourceSessionId,
    evalEscalationItemId: metaPatch.itemId,
    evalEscalationFingerprint: metaPatch.fingerprint,
    evalEscalationMode: metaPatch.mode,
  };
  db.prepare('UPDATE agent_session SET metadata_json = ?, updated_at = ? WHERE session_id = ?').run(
    JSON.stringify(nextMeta),
    nowIso(),
    dispatchedSessionId,
  );
}

/**
 * Unified escalation entrypoint for BOTH automatic background high-severity escalation
 * and manual one-click "Turn into Bug & Fix" from the Web UI.
 */
export async function escalateEvalFindingsToBug(
  db: Db,
  options: {
    sessionId: string;
    mode: 'auto' | 'manual';
    findingRefs?: Array<{ reviewId: number; findingId: string }>;
    dispatchSession?: EvalEscalationDispatcher;
    focusApp?: boolean;
    locale?: LocaleCode;
    dailyLimit?: number;
    cutoverAt?: string;
    ignoreCutover?: boolean;
    runId?: string | null;
    now?: Date;
  },
): Promise<EscalateEvalFindingsResult> {
  const detail = getSessionEvalDetail(db, options.sessionId);
  if (!detail) {
    if (options.mode === 'manual') {
      throw new NotFoundError(`Session evaluation not found: ${options.sessionId}`);
    }
    return {
      escalated: false,
      alreadyEscalated: false,
      skippedReason: 'eval_not_found',
      item: null,
      dispatchedSessionId: null,
      runtimeId: null,
      fingerprint: null,
      evalDetail: null,
    };
  }

  const evalRec = detail.eval;
  const projectKey = evalRec.projectKey;
  const checkoutPath = resolveLocalCheckoutPath(db, projectKey);
  if (!projectKey || !checkoutPath) {
    if (options.mode === 'manual') {
      throw new ValidationError(
        'Cannot promote finding to Bug: session has no local registered project checkout.',
      );
    }
    return {
      escalated: false,
      alreadyEscalated: false,
      skippedReason: 'no_local_checkout',
      item: null,
      dispatchedSessionId: null,
      runtimeId: null,
      fingerprint: null,
      evalDetail: detail,
    };
  }

  let selectedEntries: EvalEscalationFindingEntry[] = [];
  if (options.mode === 'auto') {
    const dailyLimit = options.dailyLimit ?? DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT;
    if (dailyLimit <= 0) {
      return {
        escalated: false,
        alreadyEscalated: false,
        skippedReason: 'daily_limit_disabled',
        item: null,
        dispatchedSessionId: null,
        runtimeId: null,
        fingerprint: null,
        evalDetail: detail,
      };
    }
    const todayUsed = countTodayAutoEscalations(db, options.now);
    if (todayUsed >= dailyLimit) {
      return {
        escalated: false,
        alreadyEscalated: false,
        skippedReason: 'daily_limit_reached',
        item: null,
        dispatchedSessionId: null,
        runtimeId: null,
        fingerprint: null,
        evalDetail: detail,
      };
    }
    if (isDailyTokenBudgetExceeded(db, 'agent_runtime', options.now)) {
      return {
        escalated: false,
        alreadyEscalated: false,
        skippedReason: 'agent_token_budget_exceeded',
        item: null,
        dispatchedSessionId: null,
        runtimeId: null,
        fingerprint: null,
        evalDetail: detail,
      };
    }

    const picked = selectAutoEscalationFindings(db, detail, {
      cutoverAt: options.cutoverAt,
      ignoreCutover: options.ignoreCutover,
    });
    if (!picked.eligible) {
      return {
        escalated: false,
        alreadyEscalated: false,
        skippedReason: picked.reason,
        item: null,
        dispatchedSessionId: null,
        runtimeId: null,
        fingerprint: null,
        evalDetail: detail,
      };
    }
    selectedEntries = picked.entries;
  } else {
    const requested = options.findingRefs ?? [];
    for (const rev of detail.reviews) {
      for (const finding of rev.findings) {
        if (finding.userVerdict === 'false_positive') continue;
        if (requested.length > 0) {
          const hit = requested.some(
            (r) => r.reviewId === rev.id && r.findingId === finding.findingId,
          );
          if (!hit) continue;
        }
        selectedEntries.push({
          reviewId: rev.id,
          judgeId: rev.judgeId,
          judgeModel: rev.judgeModel,
          sameFamily: rev.sameFamily,
          reviewCreatedAt: rev.createdAt,
          finding,
          highConfidence: isFindingHighConfidence(rev, finding),
        });
      }
    }
    if (selectedEntries.length === 0) {
      throw new ValidationError('No valid review finding found to escalate.');
    }
  }

  const { primaryEntries, allRefs, fingerprintParts } = deduplicateFindingEntries(selectedEntries);
  const fingerprint = computeEscalationFingerprint(projectKey, fingerprintParts);

  const existing = findExistingOpenEscalatedItem(db, evalRec.id, fingerprint, allRefs);
  if (existing) {
    const existingItem = findItem(db, existing.itemId);
    recordEscalationLinksOnEval(db, evalRec.id, allRefs, {
      itemId: existing.itemId,
      sessionId: existing.sessionId,
      mode: options.mode,
      fingerprint,
      at: nowIso(),
    });
    return {
      escalated: false,
      alreadyEscalated: true,
      skippedReason: 'already_escalated',
      item: existingItem,
      dispatchedSessionId: existing.sessionId,
      runtimeId: null,
      fingerprint,
      evalDetail: getSessionEvalDetail(db, options.sessionId),
    };
  }

  const locale: LocaleCode = options.locale ?? readInstallation().config?.locale ?? 'zh-CN';
  const bugFields = buildEscalationBugFields({
    detail,
    primaryEntries,
    mode: options.mode,
    locale,
  });

  const branch = detail.sessionContext?.branch ?? null;
  const created = createItem(db, {
    kind: 'bug',
    title: bugFields.title,
    description: bugFields.description,
    status: 'developing',
    priority: 1,
    reproductionSteps: bugFields.reproductionSteps,
    acceptance: bugFields.acceptance,
    projects: [{ projectKey, ...(branch ? { branch } : {}) }],
    actor: options.mode === 'auto' ? 'ai' : 'human',
    source: options.mode === 'auto' ? 'eval_escalation' : 'eval_manual_escalation',
    idempotencyKey: `eval-esc:${evalRec.id}:${fingerprint}`,
    metadata: {
      evalEscalation: true,
      evalEscalationDepth: 1,
      evalEscalationMode: options.mode,
      sourceSessionId: options.sessionId,
      sourceEvalId: evalRec.id,
      fingerprint,
      escalatedFindings: allRefs,
    },
  });
  const bugItem = created.item;

  // Link back to the original item if the reviewed session belonged to a tracked item
  if (evalRec.itemId && evalRec.itemId !== bugItem.id && findItem(db, evalRec.itemId)) {
    try {
      saveItemRelation(db, {
        sourceItemId: bugItem.id,
        targetItemId: evalRec.itemId,
        kind: 'affects',
        blocking: true,
        basis:
          locale === 'zh-CN'
            ? `代码评审在会话 ${options.sessionId.slice(0, 12)} 中发现高危缺陷`
            : `High-severity defect caught during review of session ${options.sessionId.slice(0, 12)}`,
      });
    } catch {
      // non-fatal relation link failure
    }
  }

  let dispatchedSessionId: string | null = null;
  let runtimeId: string | null = null;
  if (options.dispatchSession) {
    const dispatched = await options.dispatchSession({
      itemId: bugItem.id,
      projectKey,
      cwd: checkoutPath,
      baseBranch: branch,
      title: bugItem.title,
      prompt: bugFields.prompt,
      triageReason: bugFields.title,
      triageConfidence: primaryEntries.some((e) => e.highConfidence) ? 'high' : 'medium',
      origin: options.mode === 'auto' ? 'navmark_auto' : 'navmark_manual',
      focusApp: options.focusApp,
      runId: options.runId ?? null,
    });
    if (dispatched?.sessionId) {
      dispatchedSessionId = dispatched.sessionId;
      runtimeId = dispatched.runtimeId;
      markDispatchedSessionAsEvalEscalation(db, dispatched.sessionId, {
        sourceEvalId: evalRec.id,
        sourceSessionId: options.sessionId,
        itemId: bugItem.id,
        fingerprint,
        mode: options.mode,
      });
      // Persist dispatchedSessionId onto item metadata for fast dedup lookup
      const nextItemMeta = {
        ...(bugItem.metadata ?? {}),
        dispatchedSessionId: dispatched.sessionId,
      };
      db.prepare('UPDATE item SET metadata_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(nextItemMeta),
        nowIso(),
        bugItem.id,
      );
    }
  }

  const now = nowIso();
  recordEscalationLinksOnEval(db, evalRec.id, allRefs, {
    itemId: bugItem.id,
    sessionId: dispatchedSessionId,
    mode: options.mode,
    fingerprint,
    at: now,
  });

  recordAutomationStep(db, {
    runId: options.runId ?? null,
    stage: 'dispatch',
    module: 'session_eval',
    action: 'eval_escalate_dispatched',
    targetKind: 'session_eval',
    targetId: `eval:${evalRec.id}`,
    title: `${options.mode === 'auto' ? '自动' : '手动'}将高危评审问题转为 ${bugItem.id}${dispatchedSessionId ? ' 并派单核实修复' : ''}`,
    reason: bugFields.title,
    outputJson: {
      mode: options.mode,
      evalId: evalRec.id,
      sourceSessionId: options.sessionId,
      itemId: bugItem.id,
      dispatchedSessionId,
      runtimeId,
      fingerprint,
      findings: allRefs,
    },
    status: 'ok',
  });
  enqueueOutboxSafe(db, {
    dedupKey: `eval_escalate:${evalRec.id}:${bugItem.id}`,
    tier: 'L1',
    category: 'progress_card',
    title: `Eval finding tracked as ${bugItem.id}`,
    body: `${bugFields.title}${dispatchedSessionId ? ' (verification session dispatched)' : ''}`,
    drilldownRef: `item:${bugItem.id}`,
    itemId: bugItem.id,
    sessionId: dispatchedSessionId,
    projectKey,
  });

  return {
    escalated: true,
    alreadyEscalated: false,
    item: findItem(db, bugItem.id) ?? bugItem,
    dispatchedSessionId,
    runtimeId,
    fingerprint,
    evalDetail: getSessionEvalDetail(db, options.sessionId),
  };
}

/**
 * Background scheduler worker: scans recent reviewed coding sessions after the cutover watermark
 * and automatically escalates high-confidence cross-family `must_fix` findings up to `dailyLimit`.
 */
export async function drainPendingEvalEscalations(
  db: Db,
  options: {
    evalConfigOverride?: Partial<InstallationEvalConfig>;
    dispatchSession?: EvalEscalationDispatcher;
    cutoverAt?: string;
    ignoreCutover?: boolean;
    shouldStop?: () => boolean;
    now?: Date;
  } = {},
): Promise<{
  scanned: number;
  escalatedCount: number;
  escalatedItemIds: string[];
}> {
  const baseEvalCfg = readInstallation().config?.eval ?? defaultEvalConfig();
  const evalCfg: InstallationEvalConfig = {
    ...baseEvalCfg,
    ...(options.evalConfigOverride ?? {}),
  };
  const dailyLimit = evalCfg.autoEscalateDailyLimit ?? DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT;
  if (!evalCfg.enabled || evalCfg.autoEscalateMustFix === false || dailyLimit <= 0) {
    return { scanned: 0, escalatedCount: 0, escalatedItemIds: [] };
  }

  const now = options.now ?? new Date();
  const cutoverAt = options.ignoreCutover
    ? undefined
    : (options.cutoverAt ?? ensureEvalAutoEscalateCutover(db, now));

  if (countTodayAutoEscalations(db, now) >= dailyLimit) {
    return { scanned: 0, escalatedCount: 0, escalatedItemIds: [] };
  }
  if (isDailyTokenBudgetExceeded(db, 'agent_runtime', now)) {
    return { scanned: 0, escalatedCount: 0, escalatedItemIds: [] };
  }

  const rows = db
    .prepare<{ id: number; session_id: string; review_count: number; max_review_updated_at: string }>(
      `SELECT se.id,
              se.session_id,
              COUNT(r.id) AS review_count,
              MAX(r.updated_at) AS max_review_updated_at
         FROM latest_session_eval se
         JOIN session_eval_review r ON r.eval_id = se.id
        WHERE se.task_kind = 'coding'
          AND se.reverted = 0
          AND se.diff_files_count > 0
          AND r.same_family = 0
          AND r.findings_json LIKE '%"must_fix"%'
          ${cutoverAt ? 'AND r.created_at >= ?' : ''}
          AND NOT EXISTS (
                SELECT 1 FROM automation_step s
                 WHERE s.module = 'session_eval'
                   AND s.action = 'eval_escalate_dispatched'
                   AND s.target_id = 'eval:' || se.id
              )
        GROUP BY se.id, se.session_id
       HAVING NOT (
                CAST(COALESCE(json_extract(se.difficulty_basis_json, '$.autoEscalateChecked.reviewCount'), -1) AS INTEGER) = COUNT(r.id)
                AND COALESCE(json_extract(se.difficulty_basis_json, '$.autoEscalateChecked.maxReviewUpdatedAt'), '') = MAX(r.updated_at)
              )
        ORDER BY se.evaluated_at DESC, se.id DESC
        LIMIT 20`,
    )
    .all(...(cutoverAt ? [cutoverAt] : []));

  const escalatedItemIds: string[] = [];
  for (const row of rows) {
    if (options.shouldStop?.()) break;
    if (countTodayAutoEscalations(db, now) >= dailyLimit) break;
    if (isDailyTokenBudgetExceeded(db, 'agent_runtime', now)) break;

    try {
      const res = await escalateEvalFindingsToBug(db, {
        sessionId: row.session_id,
        mode: 'auto',
        dispatchSession: options.dispatchSession,
        dailyLimit,
        cutoverAt,
        ignoreCutover: options.ignoreCutover,
        now,
      });
      if (res.escalated && res.item) {
        escalatedItemIds.push(res.item.id);
      } else if (
        res.skippedReason &&
        res.skippedReason !== 'daily_limit_reached' &&
        res.skippedReason !== 'daily_limit_disabled' &&
        res.skippedReason !== 'agent_budget_exceeded'
      ) {
        // Persist terminal evaluation state for this exact review snapshot so permanently ineligible
        // candidates do not starve newer evals out of the top-20 queue (#12). Any new judge review
        // or finding verdict update changes `(review_count, max_review_updated_at)` and re-admits it.
        markAutoEscalateCheckedOnEval(db, row.id, {
          reviewCount: Number(row.review_count),
          maxReviewUpdatedAt: String(row.max_review_updated_at),
          reason: res.skippedReason,
          checkedAt: now.toISOString(),
        });
      }
    } catch (err) {
      recordAutomationStep(db, {
        stage: 'guard',
        module: 'session_eval',
        action: 'eval_escalate_failed',
        targetKind: 'session_eval',
        targetId: `eval:${row.id}`,
        title: `Auto-escalation failed for session ${row.session_id}`,
        reason: redactText(err instanceof Error ? err.message : String(err)).slice(0, 300),
        status: 'warning',
      });
    }
  }

  return {
    scanned: rows.length,
    escalatedCount: escalatedItemIds.length,
    escalatedItemIds,
  };
}
