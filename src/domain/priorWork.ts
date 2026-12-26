/**
 * Prior-work & cross-branch fix discovery (`src/domain/priorWork.ts`).
 *
 * Strictly read-only, zero-LLM retrieval shared by `runContext.ts`, `itemContext.ts`, and `inbox.ts`.
 * Surfaces:
 * 1. Related historical & in-flight items in the same project (including `released`), matching across
 *    title, description, latestProgress, `root_cause` (mechanism/avoidance), linked branches, and
 *    matched guardrail rules' `sourceBugs`.
 * 2. Recent commits across ALL local/remote-tracking Git branches (`git log --all`, `GIT_OPTIONAL_LOCKS=0`),
 *    annotated with whether each commit is reachable from the current target base branch and which
 *    branches contain it.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import type { Db } from '../db/index.js';
import { tokenizeSearchText } from '../indexer/chunks.js';
import type { PluginSecurityPolicy } from '../shared/pluginSdk.js';
import { redactCredentialsPreserveSignedMedia } from './credentialTripwire.js';
import { redactText, stripPromptControlChars, wrapUntrustedSource } from './projectKey.js';
import { resolveProject } from './projects.js';
import { ITEM_STATUS_LABELS, type ItemKind, type ItemStatus } from './types.js';

export const PRIOR_WORK_INLINE_MAX_CHARS = 1500;
export const PRIOR_WORK_DEFAULT_ITEM_LIMIT = 5;
export const PRIOR_WORK_DEFAULT_COMMIT_LIMIT = 8;
export const PRIOR_WORK_DEFAULT_COMMIT_SINCE_DAYS = 90;

export interface PriorItemBranchRef {
  branchName: string;
  commitSha: string | null;
  projectKey: string | null;
}

export interface PriorItemRootCauseRef {
  category: string;
  mechanism: string;
  avoidance: string | null;
  state: string;
}

export interface PriorRelatedItem {
  itemId: string;
  kind: ItemKind;
  status: ItemStatus;
  trackerKey: string | null;
  title: string;
  latestProgress: string | null;
  branches: PriorItemBranchRef[];
  rootCauses: PriorItemRootCauseRef[];
  matchedSignals: string[];
  score: number;
  updatedAt: string;
}

export interface CrossBranchCommitHit {
  sha: string;
  shortSha: string;
  committedAt: string;
  subject: string;
  branches: string[];
  reachableFromBase: boolean | null;
  matchedSignals: string[];
  score: number;
}

export interface PriorWorkSnapshot {
  baseBranch: string | null;
  priorItems: PriorRelatedItem[];
  crossBranchCommits: CrossBranchCommitHit[];
}

export interface ItemTriageSummary {
  latestProgress: string | null;
  branches: string[];
  rootCauseSummary: string | null;
}

const TICKET_KEY_RE = /\b([A-Z][A-Z0-9_]{1,15}-\d{2,7})\b/g;

const GENERIC_BOILERPLATE_TOKENS = new Set([
  'bug',
  'fix',
  'fixed',
  'feat',
  'chore',
  'docs',
  'merge',
  'branch',
  'remote',
  'tracking',
  'into',
  'issue',
  'error',
  'fail',
  'failed',
  'failure',
  'null',
  'true',
  'false',
  'item',
  'task',
  'test',
  'tests',
  'code',
  'user',
  'client',
  'version',
  'update',
  'updated',
  'check',
  'checkup',
  'report',
  'log',
  'logs',
  'http',
  'https',
  'com',
  'org',
  'net',
  '问题',
  '异常',
  '处理',
  '排查',
  '反馈',
  '用户',
  '导致',
  '出现',
  '无法',
  '失败',
  '帮忙',
  '一下',
  '目前',
  '已经',
  '修复',
  '修改',
  '原因',
  '情况',
  '现象',
  '时间',
  '型号',
  '版本',
  '确认',
  '定位',
  '看看',
  '日志',
  '链接',
  '进行',
  '相关',
  '没有',
  '一个',
  '不能',
  '可能',
  '影响',
  '结果',
  '正常',
  '初步',
  '具体',
  '疑似',
  '描述',
  '设备',
  '发生',
  '客户端',
]);

function stripUrls(raw: string): string {
  return raw.replace(/https?:\/\/\S+/gi, ' ');
}

function extractTicketKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const m of stripUrls(text).matchAll(TICKET_KEY_RE)) {
    const token = (m[1] ?? '').trim().toUpperCase();
    if (!token) continue;
    const prefix = token.split('-')[0] ?? '';
    if (
      prefix === 'UTF' ||
      prefix === 'SHA' ||
      prefix === 'HTTP' ||
      prefix === 'HTTPS' ||
      prefix === 'ISO' ||
      prefix === 'RFC'
    ) {
      continue;
    }
    keys.add(token);
  }
  return keys;
}

function extractDistinctiveQueryTokens(queryText: string): string[] {
  const cleaned = stripUrls(queryText);
  const rawTokens = tokenizeSearchText(cleaned);
  const seen = new Set<string>();
  const out: string[] = [];
  const pushToken = (tok: string) => {
    if (!tok || seen.has(tok) || GENERIC_BOILERPLATE_TOKENS.has(tok)) return;
    // Drop 1-2 char pure ASCII noise
    if (/^[a-z]{1,2}$/.test(tok)) return;
    // Drop pure year/date/long-ID numbers (>= 6 digits like timestamps, room IDs, lesson IDs)
    if (/^\d{6,}$/.test(tok)) return;
    if (/^20\d{2}$/.test(tok)) return;
    seen.add(tok);
    out.push(tok);
  };

  for (const tok of rawTokens) {
    pushToken(tok);
    if (tok.includes('_')) {
      for (const part of tok.split('_')) {
        if (part.length >= 3) pushToken(part);
      }
    }
    if (out.length >= 64) break;
  }
  return out.slice(0, 64);
}

function baseTokenWeight(token: string): number {
  // 3-5 digit codes (e.g. 304, 403, 502, 7287) or snake_case / long identifiers carry high signal
  if (/^\d{3,5}$/.test(token)) return 3.0;
  if (token.includes('_') || token.length >= 7) return 3.0;
  if (/^[a-z0-9]+$/.test(token) && token.length >= 4) return 2.2;
  // CJK bigram
  return 1.8;
}

function hasWordOrSubstr(haystackLower: string, token: string): boolean {
  if (!haystackLower || !token) return false;
  if (/^\d{3,5}$/.test(token)) {
    // Require numeric boundary so "304" doesn't match "13049" or "2026-03-04"
    const rx = new RegExp(`(?<![0-9])${token}(?![0-9])`);
    return rx.test(haystackLower);
  }
  return haystackLower.includes(token);
}

/**
 * Batch-load concise triage summaries (`latestProgress`, linked branches, top root cause) for
 * a set of items — shared by `inbox.ts` so triage LLM sees what each existing item actually fixed.
 */
export function loadItemTriageSummaries(
  db: Db,
  itemIds: readonly string[],
): Map<string, ItemTriageSummary> {
  const out = new Map<string, ItemTriageSummary>();
  const uniqueIds = [...new Set(itemIds.filter(Boolean))];
  if (uniqueIds.length === 0) return out;

  const ph = uniqueIds.map(() => '?').join(', ');

  try {
    const items = db
      .prepare<{ id: string; latest_progress: string | null }>(
        `SELECT id, latest_progress FROM item WHERE id IN (${ph})`,
      )
      .all(...uniqueIds);
    for (const row of items) {
      out.set(row.id, {
        latestProgress: row.latest_progress?.trim() || null,
        branches: [],
        rootCauseSummary: null,
      });
    }
  } catch {
    return out;
  }

  try {
    const branchRows = db
      .prepare<{ item_id: string; branch_name: string }>(
        `SELECT item_id, branch_name
           FROM item_branch
          WHERE item_id IN (${ph})
          ORDER BY observed_at DESC, id DESC`,
      )
      .all(...uniqueIds);
    for (const row of branchRows) {
      const entry = out.get(row.item_id);
      const name = row.branch_name?.trim();
      if (entry && name && !entry.branches.includes(name) && entry.branches.length < 3) {
        entry.branches.push(name);
      }
    }
  } catch {
    // ignore minimal schemas without item_branch
  }

  try {
    const rcRows = db
      .prepare<{
        bug_item_id: string;
        category: string;
        mechanism: string;
        avoidance: string | null;
        state: string;
      }>(
        `SELECT bug_item_id, category, mechanism, avoidance, state
           FROM root_cause
          WHERE bug_item_id IN (${ph})
          ORDER BY CASE state WHEN 'confirmed' THEN 0 WHEN 'auto_verified' THEN 1 ELSE 2 END,
                   updated_at DESC, id DESC`,
      )
      .all(...uniqueIds);
    for (const row of rcRows) {
      const entry = out.get(row.bug_item_id);
      if (entry && !entry.rootCauseSummary) {
        const parts = [row.category, row.mechanism].filter(Boolean).join(': ');
        if (parts) entry.rootCauseSummary = parts;
      }
    }
  } catch {
    // ignore minimal schemas without root_cause
  }

  return out;
}

/**
 * Search same-project historical & in-flight items (including `released`) across title, description,
 * latestProgress, linked branches, root causes, and matched guardrail rules' `sourceBugs`.
 */
export function findPriorRelatedItems(
  db: Db,
  options: {
    projectKey?: string | null;
    queryText: string;
    excludeItemId?: string | null;
    ruleSourceBugIds?: readonly string[];
    includeReleased?: boolean;
    releasedOnly?: boolean;
    limit?: number;
  },
): PriorRelatedItem[] {
  const queryText = options.queryText.trim();
  const ruleBugSet = new Set(
    (options.ruleSourceBugIds ?? [])
      .map((id) => id.trim().toUpperCase())
      .filter((id) => Boolean(id) && id !== options.excludeItemId?.trim().toUpperCase()),
  );
  if (!queryText && ruleBugSet.size === 0) return [];

  const limit = Math.min(Math.max(options.limit ?? PRIOR_WORK_DEFAULT_ITEM_LIMIT, 1), 20);
  const excludeId = options.excludeItemId?.trim().toUpperCase() || null;

  let projectId: number | null = null;
  if (options.projectKey?.trim()) {
    try {
      const proj = resolveProject(db, options.projectKey.trim());
      projectId = proj?.id ?? null;
    } catch {
      projectId = null;
    }
  }

  const statusFilter = options.releasedOnly
    ? "AND i.status = 'released'"
    : options.includeReleased === false
      ? "AND i.status <> 'released'"
      : '';

  interface RawItemRow {
    id: string;
    kind: ItemKind;
    status: ItemStatus;
    tracker_key: string | null;
    title: string;
    description: string;
    latest_progress: string | null;
    next_step: string | null;
    updated_at: string;
  }

  const candidatesById = new Map<string, RawItemRow>();
  try {
    const rows =
      projectId !== null
        ? db
            .prepare<RawItemRow>(
              `SELECT i.id, i.kind, i.status, i.tracker_key, i.title, i.description,
                      i.latest_progress, i.next_step, i.updated_at
                 FROM item i
                 JOIN item_project ip ON ip.item_id = i.id
                WHERE ip.project_id = ? ${statusFilter}
                ORDER BY i.updated_at DESC
                LIMIT 200`,
            )
            .all(projectId)
        : db
            .prepare<RawItemRow>(
              `SELECT i.id, i.kind, i.status, i.tracker_key, i.title, i.description,
                      i.latest_progress, i.next_step, i.updated_at
                 FROM item i
                WHERE 1 = 1 ${statusFilter}
                ORDER BY i.updated_at DESC
                LIMIT 200`,
            )
            .all();
    for (const r of rows) {
      if (excludeId && r.id.toUpperCase() === excludeId) continue;
      candidatesById.set(r.id, r);
    }
  } catch {
    return [];
  }

  // Ensure items referenced by matched guardrail rules are included even if older than LIMIT 200
  const missingRuleBugs = [...ruleBugSet].filter((id) => !candidatesById.has(id));
  if (missingRuleBugs.length > 0) {
    try {
      const ph = missingRuleBugs.map(() => '?').join(', ');
      const extraRows = db
        .prepare<RawItemRow>(
          `SELECT i.id, i.kind, i.status, i.tracker_key, i.title, i.description,
                  i.latest_progress, i.next_step, i.updated_at
             FROM item i
            WHERE i.id IN (${ph}) ${statusFilter}`,
        )
        .all(...missingRuleBugs);
      for (const r of extraRows) {
        if (excludeId && r.id.toUpperCase() === excludeId) continue;
        candidatesById.set(r.id, r);
      }
    } catch {
      // ignore
    }
  }

  const allCandidates = [...candidatesById.values()];
  if (allCandidates.length === 0) return [];

  const candIds = allCandidates.map((c) => c.id);
  const ph = candIds.map(() => '?').join(', ');

  const branchesByItem = new Map<string, PriorItemBranchRef[]>();
  try {
    const branchRows =
      projectId !== null
        ? db
            .prepare<{
              item_id: string;
              branch_name: string;
              commit_sha: string | null;
              project_key: string | null;
            }>(
              `SELECT ib.item_id, ib.branch_name, ib.commit_sha, p.project_key
                 FROM item_branch ib
                 LEFT JOIN checkout c ON c.id = ib.checkout_id
                 LEFT JOIN project p ON p.id = COALESCE(ib.project_id, c.project_id)
                WHERE ib.item_id IN (${ph})
                ORDER BY CASE WHEN COALESCE(ib.project_id, c.project_id) = ? THEN 0 ELSE 1 END,
                         ib.observed_at DESC, ib.id DESC`,
            )
            .all(...candIds, projectId)
        : db
            .prepare<{
              item_id: string;
              branch_name: string;
              commit_sha: string | null;
              project_key: string | null;
            }>(
              `SELECT ib.item_id, ib.branch_name, ib.commit_sha, p.project_key
                 FROM item_branch ib
                 LEFT JOIN checkout c ON c.id = ib.checkout_id
                 LEFT JOIN project p ON p.id = COALESCE(ib.project_id, c.project_id)
                WHERE ib.item_id IN (${ph})
                ORDER BY ib.observed_at DESC, ib.id DESC`,
            )
            .all(...candIds);
    for (const r of branchRows) {
      const name = r.branch_name?.trim();
      if (!name) continue;
      const list = branchesByItem.get(r.item_id) ?? [];
      if (!list.some((b) => b.branchName === name) && list.length < 4) {
        list.push({
          branchName: name,
          commitSha: r.commit_sha?.trim() || null,
          projectKey: r.project_key?.trim() || null,
        });
        branchesByItem.set(r.item_id, list);
      }
    }
  } catch {
    // ignore minimal schemas without item_branch
  }

  const rootCausesByItem = new Map<string, PriorItemRootCauseRef[]>();
  try {
    const rcRows = db
      .prepare<{
        bug_item_id: string;
        category: string;
        mechanism: string;
        avoidance: string | null;
        state: string;
      }>(
        `SELECT bug_item_id, category, mechanism, avoidance, state
           FROM root_cause
          WHERE bug_item_id IN (${ph})
          ORDER BY CASE state WHEN 'confirmed' THEN 0 WHEN 'auto_verified' THEN 1 ELSE 2 END,
                   updated_at DESC, id DESC`,
      )
      .all(...candIds);
    for (const r of rcRows) {
      const list = rootCausesByItem.get(r.bug_item_id) ?? [];
      if (list.length < 2) {
        list.push({
          category: r.category,
          mechanism: r.mechanism,
          avoidance: r.avoidance?.trim() || null,
          state: r.state,
        });
        rootCausesByItem.set(r.bug_item_id, list);
      }
    }
  } catch {
    // ignore minimal schemas without root_cause
  }

  const queryTickets = extractTicketKeys(queryText);
  const queryTokens = extractDistinctiveQueryTokens(queryText);

  // Build searchable corpus per candidate and compute project-local document frequency
  // so repo-wide boilerplate tokens automatically receive low IDF weight.
  const prepared = allCandidates.map((item) => {
    const branches = branchesByItem.get(item.id) ?? [];
    const rootCauses = rootCausesByItem.get(item.id) ?? [];
    const primaryLower = [
      item.title,
      item.tracker_key ?? '',
      ...branches.map((b) => b.branchName),
      ...rootCauses.flatMap((rc) => [rc.category, rc.mechanism, rc.avoidance ?? '']),
    ]
      .join('\n')
      .toLowerCase();
    const secondaryLower = [item.latest_progress ?? '', item.next_step ?? '', item.description]
      .join('\n')
      .toLowerCase();
    const combinedLower = `${primaryLower}\n${secondaryLower}`;
    return { item, branches, rootCauses, primaryLower, secondaryLower, combinedLower };
  });

  const docCount = prepared.length;
  const tokenDocFreq = new Map<string, number>();
  if (docCount >= 4) {
    for (const tok of queryTokens) {
      let df = 0;
      for (const p of prepared) {
        if (hasWordOrSubstr(p.combinedLower, tok)) df += 1;
      }
      tokenDocFreq.set(tok, df);
    }
  }

  const results: PriorRelatedItem[] = [];
  for (const entry of prepared) {
    let score = 0;
    const matchedSignals: string[] = [];

    const isRuleSource = ruleBugSet.has(entry.item.id.toUpperCase());
    if (isRuleSource) {
      score += 12;
      matchedSignals.push(`rule-source:${entry.item.id}`);
    }

    for (const tk of queryTickets) {
      const tkLower = tk.toLowerCase();
      if (
        entry.item.id.toUpperCase() === tk ||
        entry.item.tracker_key?.toUpperCase() === tk ||
        entry.combinedLower.includes(tkLower)
      ) {
        score += 20;
        if (!matchedSignals.includes(tk)) matchedSignals.push(tk);
      }
    }

    let tokenHits = 0;
    for (const tok of queryTokens) {
      const inPrimary = hasWordOrSubstr(entry.primaryLower, tok);
      const inSecondary = !inPrimary && hasWordOrSubstr(entry.secondaryLower, tok);
      if (!inPrimary && !inSecondary) continue;

      const df = tokenDocFreq.get(tok) ?? 1;
      const dfRatio = docCount >= 4 ? df / docCount : 0;
      // Downweight repo-wide boilerplate tokens appearing in >45% of project items
      const idfFactor =
        dfRatio > 0.6 ? 0.2 : dfRatio > 0.45 ? 0.4 : dfRatio > 0.25 ? 0.75 : 1.0;
      const fieldFactor = inPrimary ? 1.0 : 0.65;
      score += baseTokenWeight(tok) * idfFactor * fieldFactor;
      tokenHits += 1;
      if (matchedSignals.length < 6 && idfFactor >= 0.4) {
        matchedSignals.push(tok);
      }
    }

    // Require either a rule/ticket strong signal OR meaningful multi-token semantic overlap
    const qualifies =
      isRuleSource ||
      score >= 20 ||
      (tokenHits >= 2 && score >= 4.5) ||
      (tokenHits === 1 && score >= 3.0 && queryTokens.length <= 2);
    if (!qualifies) continue;

    results.push({
      itemId: entry.item.id,
      kind: entry.item.kind,
      status: entry.item.status,
      trackerKey: entry.item.tracker_key,
      title: entry.item.title,
      latestProgress: entry.item.latest_progress?.trim() || null,
      branches: entry.branches,
      rootCauses: entry.rootCauses,
      matchedSignals: matchedSignals.slice(0, 6),
      score: Math.round(score * 10) / 10,
      updatedAt: entry.item.updated_at,
    });
  }

  results.sort(
    (a, b) =>
      b.score - a.score ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.itemId.localeCompare(b.itemId),
  );
  return results.slice(0, limit);
}

function runGitReadOnly(repoDir: string, args: string[], timeoutMs = 4_000): string | null {
  const res = spawnSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout ?? '';
}

function resolveBaseCommitSha(repoDir: string, targetBaseRef?: string | null): string | null {
  const ref = targetBaseRef?.trim();
  const candidates = [
    ...(ref ? (ref.startsWith('origin/') ? [ref] : [ref, `origin/${ref}`]) : []),
    'HEAD',
  ];
  for (const cand of candidates) {
    const out = runGitReadOnly(repoDir, ['rev-parse', '--verify', `${cand}^{commit}`], 2_500);
    if (out?.trim()) return out.trim();
  }
  return null;
}

function parseDecorationBranches(rawDec: string): string[] {
  if (!rawDec.trim()) return [];
  const out: string[] = [];
  for (const part of rawDec.split(',')) {
    const cleaned = part
      .trim()
      .replace(/^HEAD\s*->\s*/, '')
      .replace(/^tag:\s*/, '')
      .trim();
    if (!cleaned || cleaned === 'HEAD' || cleaned.endsWith('/HEAD')) continue;
    if (!out.includes(cleaned)) out.push(cleaned);
  }
  return out;
}

function findBranchesContainingCommit(repoDir: string, sha: string, decorationRaw: string): string[] {
  const rawList = [...parseDecorationBranches(decorationRaw)];
  const branchOut = runGitReadOnly(repoDir, ['branch', '-a', '--contains', sha], 2_500);
  if (branchOut) {
    for (const line of branchOut.split('\n')) {
      const cleaned = line
        .replace(/^[*+]\s+/, '')
        .trim()
        .replace(/^remotes\//, '');
      if (!cleaned || cleaned.includes(' -> ') || cleaned.startsWith('(HEAD detached')) continue;
      if (!rawList.includes(cleaned)) rawList.push(cleaned);
    }
  }
  // Prefer short local branch name when both `foo` and `origin/foo` exist
  const localSet = new Set(rawList.filter((b) => !b.startsWith('origin/')));
  const deduped = rawList.filter((b) => {
    if (b.startsWith('origin/')) {
      const short = b.slice('origin/'.length);
      if (localSet.has(short)) return false;
    }
    return true;
  });
  return deduped.slice(0, 5);
}

/**
 * Scan recent commits across ALL Git branches (`git log --all`, strictly read-only) and annotate
 * whether each matching commit is reachable from the target base branch.
 */
export function scanCrossBranchRelatedCommits(
  repoDir: string,
  options: {
    queryText: string;
    targetBaseRef?: string | null;
    relatedItemIds?: readonly string[];
    relatedTrackerKeys?: readonly string[];
    sinceDays?: number;
    maxScan?: number;
    limit?: number;
  },
): CrossBranchCommitHit[] {
  if (!repoDir?.trim() || !existsSync(repoDir)) return [];

  const queryTokens = extractDistinctiveQueryTokens(options.queryText);
  const queryTickets = extractTicketKeys(options.queryText);
  const explicitIds = new Set<string>([
    ...queryTickets,
    ...(options.relatedItemIds ?? []).map((x) => x.trim().toUpperCase()).filter(Boolean),
    ...(options.relatedTrackerKeys ?? []).map((x) => x.trim().toUpperCase()).filter(Boolean),
  ]);
  if (queryTokens.length === 0 && explicitIds.size === 0) return [];

  const sinceDays = Math.min(Math.max(options.sinceDays ?? PRIOR_WORK_DEFAULT_COMMIT_SINCE_DAYS, 1), 365);
  const maxScan = Math.min(Math.max(options.maxScan ?? 200, 10), 500);
  const limit = Math.min(Math.max(options.limit ?? PRIOR_WORK_DEFAULT_COMMIT_LIMIT, 1), 20);

  const rawLog = runGitReadOnly(
    repoDir,
    [
      'log',
      '--all',
      '--no-merges',
      `--since=${sinceDays} days ago`,
      `--max-count=${maxScan}`,
      '--format=%H%x1f%cI%x1f%D%x1f%s',
    ],
    4_000,
  );
  if (!rawLog || !rawLog.trim()) return [];

  interface ParsedCommit {
    sha: string;
    committedAt: string;
    decoration: string;
    subject: string;
    subjectLower: string;
  }

  const parsed: ParsedCommit[] = [];
  for (const line of rawLog.split('\n')) {
    if (!line.trim()) continue;
    const [sha = '', committedAt = '', decoration = '', ...rest] = line.split('\x1f');
    const subject = rest.join('\x1f').trim();
    if (!sha || !subject) continue;
    parsed.push({
      sha: sha.trim(),
      committedAt: committedAt.trim(),
      decoration: decoration.trim(),
      subject,
      subjectLower: subject.toLowerCase(),
    });
  }
  if (parsed.length === 0) return [];

  const scored: Array<ParsedCommit & { score: number; matchedSignals: string[] }> = [];
  for (const c of parsed) {
    let score = 0;
    const matchedSignals: string[] = [];

    for (const id of explicitIds) {
      if (c.subjectLower.includes(id.toLowerCase())) {
        score += 20;
        if (!matchedSignals.includes(id)) matchedSignals.push(id);
      }
    }

    let tokenHits = 0;
    for (const tok of queryTokens) {
      if (!hasWordOrSubstr(c.subjectLower, tok)) continue;
      score += baseTokenWeight(tok);
      tokenHits += 1;
      if (matchedSignals.length < 6) matchedSignals.push(tok);
    }

    const qualifies = score >= 20 || (tokenHits >= 2 && score >= 4.5);
    if (!qualifies) continue;

    scored.push({ ...c, score: Math.round(score * 10) / 10, matchedSignals: matchedSignals.slice(0, 6) });
  }

  if (scored.length === 0) return [];

  scored.sort((a, b) => b.score - a.score || b.committedAt.localeCompare(a.committedAt));
  const top = scored.slice(0, limit);
  const baseSha = resolveBaseCommitSha(repoDir, options.targetBaseRef);

  const hits: CrossBranchCommitHit[] = top.map((c) => {
    let reachableFromBase: boolean | null = null;
    if (baseSha) {
      const anc = spawnSync('git', ['merge-base', '--is-ancestor', c.sha, baseSha], {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: 2_000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      });
      if (!anc.error && (anc.status === 0 || anc.status === 1)) {
        reachableFromBase = anc.status === 0;
      }
    }
    const branches = findBranchesContainingCommit(repoDir, c.sha, c.decoration);
    return {
      sha: c.sha,
      shortSha: c.sha.slice(0, 8),
      committedAt: c.committedAt.slice(0, 10),
      subject: c.subject,
      branches,
      reachableFromBase,
      matchedSignals: c.matchedSignals,
      score: c.score,
    };
  });

  // Surface commits missing from current base branch ahead of equally-scored already-merged commits
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aMissing = a.reachableFromBase === false ? 1 : 0;
    const bMissing = b.reachableFromBase === false ? 1 : 0;
    if (bMissing !== aMissing) return bMissing - aMissing;
    return b.committedAt.localeCompare(a.committedAt);
  });

  return hits;
}

export function collectPriorWorkSnapshot(
  db: Db,
  options: {
    projectKey?: string | null;
    repoDir?: string | null;
    targetBaseBranch?: string | null;
    queryText: string;
    excludeItemId?: string | null;
    ruleSourceBugIds?: readonly string[];
    itemLimit?: number;
    commitLimit?: number;
    commitSinceDays?: number;
  },
): PriorWorkSnapshot {
  const priorItems = findPriorRelatedItems(db, {
    projectKey: options.projectKey,
    queryText: options.queryText,
    excludeItemId: options.excludeItemId,
    ruleSourceBugIds: options.ruleSourceBugIds,
    includeReleased: true,
    limit: options.itemLimit ?? PRIOR_WORK_DEFAULT_ITEM_LIMIT,
  });

  const relatedItemIds = priorItems.map((i) => i.itemId);
  const relatedTrackerKeys = priorItems
    .map((i) => i.trackerKey)
    .filter((k): k is string => Boolean(k));

  const crossBranchCommits = options.repoDir
    ? scanCrossBranchRelatedCommits(options.repoDir, {
        queryText: options.queryText,
        targetBaseRef: options.targetBaseBranch ?? null,
        relatedItemIds,
        relatedTrackerKeys,
        sinceDays: options.commitSinceDays,
        limit: options.commitLimit ?? PRIOR_WORK_DEFAULT_COMMIT_LIMIT,
      })
    : [];

  return {
    baseBranch: options.targetBaseBranch?.trim() || null,
    priorItems,
    crossBranchCommits,
  };
}

function cleanField(raw: string | null | undefined, policy?: PluginSecurityPolicy): string {
  return redactCredentialsPreserveSignedMedia(
    stripPromptControlChars(raw?.trim() ?? '').replace(/\s*\n\s*/g, ' '),
    policy,
  );
}

/**
 * Render `PRIOR_WORK.md` for `runContextDir`. All dynamic titles, progress notes, root causes,
 * and commit subjects are redacted and fenced inside `<untrusted-source>` so historical external
 * text can never inject instructions or violate B1-1 isolation.
 */
export function renderPriorWorkMarkdown(
  snapshot: PriorWorkSnapshot,
  policy?: PluginSecurityPolicy,
): string {
  const header = [
    '# Prior Related Work & Cross-Branch Fixes',
    '',
    'Inspect this file BEFORE modifying any code. Check whether the reported bug is already fixed in the current branch or another branch, or whether prerequisite fixes exist on an unmerged branch.',
    ...(snapshot.baseBranch ? [`- Target base branch: \`${cleanField(snapshot.baseBranch, policy)}\``] : []),
    '',
  ];

  if (snapshot.priorItems.length === 0 && snapshot.crossBranchCommits.length === 0) {
    return [...header, '_(No matching prior items or cross-branch commits found.)_', ''].join('\n');
  }

  const bodyLines: string[] = [];

  if (snapshot.priorItems.length > 0) {
    bodyLines.push('## Related Historical & In-Flight Items', '');
    for (const item of snapshot.priorItems) {
      const statusLabel = ITEM_STATUS_LABELS[item.status] ?? item.status;
      const trackerTag = item.trackerKey ? ` (${cleanField(item.trackerKey, policy)})` : '';
      bodyLines.push(
        `- ${item.itemId} [${item.kind}/${statusLabel}]${trackerTag}: ${cleanField(item.title, policy).slice(0, 180)}`,
      );
      if (item.branches.length > 0) {
        const brList = item.branches
          .map((b) => `${cleanField(b.branchName, policy)}${b.commitSha ? `@${b.commitSha.slice(0, 8)}` : ''}`)
          .join(', ');
        bodyLines.push(`  - Branches: ${brList}`);
      }
      if (item.latestProgress) {
        bodyLines.push(`  - Progress: ${cleanField(item.latestProgress, policy).slice(0, 260)}`);
      }
      for (const rc of item.rootCauses.slice(0, 1)) {
        bodyLines.push(
          `  - Root cause [${cleanField(rc.category, policy)}]: ${cleanField(rc.mechanism, policy).slice(0, 240)}`,
        );
        if (rc.avoidance) {
          bodyLines.push(`  - Prior fix / avoidance: ${cleanField(rc.avoidance, policy).slice(0, 240)}`);
        }
      }
    }
    bodyLines.push('');
  }

  if (snapshot.crossBranchCommits.length > 0) {
    bodyLines.push('## Recent Related Commits Across All Git Branches', '');
    const baseLabel = snapshot.baseBranch || 'HEAD';
    for (const c of snapshot.crossBranchCommits) {
      const reachTag =
        c.reachableFromBase === false
          ? `[NOT in base ${cleanField(baseLabel, policy)}]`
          : c.reachableFromBase === true
            ? `[in base ${cleanField(baseLabel, policy)}]`
            : '[reachability unknown]';
      const brTag =
        c.branches.length > 0
          ? ` | branches: ${c.branches.map((b) => cleanField(b, policy)).join(', ')}`
          : '';
      bodyLines.push(
        `- ${c.shortSha} (${c.committedAt}) ${reachTag}${brTag}: ${cleanField(c.subject, policy).slice(0, 180)}`,
      );
    }
    bodyLines.push('');
  }

  return [
    ...header,
    wrapUntrustedSource('navmark:prior-work', bodyLines.join('\n').trim()),
    '',
  ].join('\n');
}

/**
 * Compact inline summary embedded directly in stage prompts (`inlineContextBlock`) so agents
 * immediately spot prior fixes without requiring a separate file read.
 */
export function renderPriorWorkInlineSummary(
  snapshot: PriorWorkSnapshot,
  policy?: PluginSecurityPolicy,
  maxChars = PRIOR_WORK_INLINE_MAX_CHARS,
): string | null {
  if (snapshot.priorItems.length === 0 && snapshot.crossBranchCommits.length === 0) {
    return null;
  }

  const lines: string[] = [];
  const baseLabel = snapshot.baseBranch || 'HEAD';

  if (snapshot.priorItems.length > 0) {
    lines.push('Related Items:');
    for (const item of snapshot.priorItems.slice(0, 4)) {
      const trackerTag = item.trackerKey ? ` (${cleanField(item.trackerKey, policy)})` : '';
      const brTag =
        item.branches.length > 0
          ? ` | branch: ${item.branches
              .slice(0, 2)
              .map((b) => `${cleanField(b.branchName, policy)}${b.commitSha ? `@${b.commitSha.slice(0, 8)}` : ''}`)
              .join(', ')}`
          : '';
      const detailText = item.latestProgress
        ? ` | progress: ${cleanField(item.latestProgress, policy).slice(0, 110)}`
        : item.rootCauses[0]
          ? ` | cause: ${cleanField(item.rootCauses[0].mechanism, policy).slice(0, 110)}`
          : '';
      lines.push(
        `- ${item.itemId} [${item.status}]${trackerTag}: ${cleanField(item.title, policy).slice(0, 100)}${brTag}${detailText}`,
      );
    }
  }

  if (snapshot.crossBranchCommits.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('Cross-Branch Commits:');
    for (const c of snapshot.crossBranchCommits.slice(0, 5)) {
      const reachTag =
        c.reachableFromBase === false
          ? `[NOT in ${cleanField(baseLabel, policy)}]`
          : c.reachableFromBase === true
            ? `[in ${cleanField(baseLabel, policy)}]`
            : '';
      const brTag =
        c.branches.length > 0
          ? ` (${c.branches.slice(0, 3).map((b) => cleanField(b, policy)).join(', ')})`
          : '';
      lines.push(
        `- ${c.shortSha} ${reachTag}${brTag}: ${cleanField(c.subject, policy).slice(0, 110)}`,
      );
    }
  }

  let body = lines.join('\n').trim();
  const budget = Math.max(240, maxChars - 120);
  if (body.length > budget) {
    body = `${body.slice(0, budget - 42).trimEnd()}\n...(truncated; full list in PRIOR_WORK.md)`;
  }

  return [
    '## Prior Related Fixes & Cross-Branch Commits (Check Before Editing — Full List in PRIOR_WORK.md)',
    '',
    wrapUntrustedSource('navmark:prior-work', body),
  ].join('\n');
}

/**
 * Compact plain-text section for manual copy-context / one-click launch (`itemContext.ts`).
 */
export function renderPriorWorkCompactBlock(
  snapshot: PriorWorkSnapshot,
  maxChars = 900,
): string | null {
  if (snapshot.priorItems.length === 0 && snapshot.crossBranchCommits.length === 0) {
    return null;
  }
  const baseLabel = snapshot.baseBranch || 'HEAD';
  const lines: string[] = [
    '## Prior Related Fixes (Check Before Editing)',
    '',
    'Verify whether this issue is already fixed in current or other branches (and check reported client version vs fixed version) before writing code.',
  ];
  for (const item of snapshot.priorItems.slice(0, 3)) {
    const br = item.branches[0] ? ` [${redactText(item.branches[0].branchName)}]` : '';
    const prog = item.latestProgress ? ` — ${redactText(item.latestProgress).slice(0, 90)}` : '';
    lines.push(`- ${item.itemId} (${item.status})${br}: ${redactText(item.title).slice(0, 90)}${prog}`);
  }
  for (const c of snapshot.crossBranchCommits.slice(0, 4)) {
    const tag = c.reachableFromBase === false ? `[NOT in ${redactText(baseLabel)}]` : '';
    const br = c.branches[0] ? ` (${redactText(c.branches.slice(0, 2).join(', '))})` : '';
    lines.push(`- commit ${c.shortSha} ${tag}${br}: ${redactText(c.subject).slice(0, 90)}`);
  }
  const joined = lines.join('\n');
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
}
