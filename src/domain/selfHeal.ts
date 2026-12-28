/**
 * Self-Healing Patrol (`runSelfHealPatrol`, `getLastSelfHealReport`).
 *
 * Tier 1 (0-Token deterministic repairs):
 * - SQLite `PRAGMA quick_check` integrity verification
 * - Expired `summary_job`, `doc_digest`, `automation_run`, and `scheduler_state` lease recovery
 * - Missing / out-of-sync `item_fts` row repair
 * - Stale `collect_status` cleanup for removed local directories
 * - `agent_session.project_key` reconciliation against registered `checkout` paths
 * - Darwinian rule lifecycle (`enforceRuleDarwinism`) & noisy automation log compaction
 *
 * Tier 2 (Escalation with 24h cooldown):
 * - Persistent integrity or repeated failure clusters emit a deduplicated `tuning_note`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { readMeta, rebuildAllDocChunkFts, withTx, writeMeta, type Db } from '../db/index.js';
import { sessionHotStateBaseDir } from '../hooks/sessionHotState.js';
import { recoverRunningSummaryJobs } from '../indexer/summarize.js';
import type {
  LearningPatrolFinding,
  LearningPolicyAdapter,
  PluginContext,
} from '../shared/pluginSdk.js';
import {
  compactNoisyAutomationLogs,
  createTuningNote,
  finishAutomationRun,
  isUpstreamQuotaTripped,
  recordAutomationStep,
  recoverStaleAutomationRuns,
  startAutomationRun,
} from './automationAudit.js';
import {
  consolidateNegativeSamples,
  persistPluginLearningDrafts,
  reconcilePendingWrongRepoSamples,
  type RegisteredConsolidationRule,
} from './correctionLoop.js';
import { recoverRunningDocDigests } from './docDigest.js';
import { fileDigest, parseCodeCitations, readableCheckouts } from './codeProbe.js';
import { refreshHistory, type HistoryRefreshResult } from './history.js';
import { redactText } from './projectKey.js';
import { enqueueOutboxSafe } from './outbox.js';
import { enforceRuleDarwinism } from './ruleAttribution.js';
import { extractNarrowTokensFromScope, sanitizeCueGlobs } from './rules.js';

export type SelfHealTrigger = 'schedule' | 'maintenance' | 'manual' | 'startup';
export type SelfHealIssueSeverity = 'info' | 'warning' | 'critical';
export type SelfHealIssueAction =
  | 'auto_fixed'
  | 'escalated_cooldown'
  | 'escalated_fallback_note'
  | 'detected_only';

export interface SelfHealIssueReport {
  code: string;
  tier: 1 | 2;
  severity: SelfHealIssueSeverity;
  title: string;
  detail: string;
  action: SelfHealIssueAction;
  fixedCount?: number;
  signature?: string;
  noteId?: number | null;
}

export interface SelfHealReport {
  runId: string;
  trigger: SelfHealTrigger;
  startedAt: string;
  finishedAt: string;
  status: 'healthy' | 'repaired' | 'escalated' | 'partial';
  summary: string;
  detectedCount: number;
  autoFixedCount: number;
  escalatedCount: number;
  cooldownSkippedCount: number;
  issues: SelfHealIssueReport[];
}

export interface SelfHealEffects {
  now?: () => Date;
  exists?: (path: string) => boolean;
  refreshHistory?: () => Promise<HistoryRefreshResult>;
}

export interface SelfHealOptions {
  trigger?: SelfHealTrigger;
  allowEscalate?: boolean;
  escalateCooldownMs?: number;
  dryRun?: boolean;
  refreshLocalHistory?: boolean;
  learningPolicies?: ReadonlyArray<{
    pluginId: string;
    adapter: LearningPolicyAdapter;
    createContext?: (signal: AbortSignal) => PluginContext;
  }>;
}

const META_LAST_REPORT = 'self_heal_last_report_json';
const META_ESCALATION_HISTORY = 'self_heal_escalation_history_json';
const DEFAULT_ESCALATE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const STALE_LOCK_TTL_MS = 2 * 60 * 60 * 1000;

interface CooldownRecord {
  signature: string;
  at: string;
  noteId?: number | null;
}

function readCooldowns(db: Db): CooldownRecord[] {
  const raw = readMeta(db, META_ESCALATION_HISTORY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CooldownRecord[]) : [];
  } catch {
    return [];
  }
}

function writeCooldowns(db: Db, records: CooldownRecord[]): void {
  writeMeta(db, META_ESCALATION_HISTORY, JSON.stringify(records.slice(-40)));
}

export function getLastSelfHealReport(db: Db): SelfHealReport | null {
  const raw = readMeta(db, META_LAST_REPORT);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SelfHealReport;
  } catch {
    return null;
  }
}

function checkSqliteIntegrity(db: Db): { ok: boolean; messages: string[] } {
  try {
    const rows = db.pragma('quick_check') as Array<Record<string, unknown>>;
    const messages = rows
      .map((row) => String(Object.values(row)[0] ?? '').trim())
      .filter((msg) => msg && msg.toLowerCase() !== 'ok');
    return { ok: messages.length === 0, messages: messages.slice(0, 8) };
  } catch (err) {
    return {
      ok: false,
      messages: [err instanceof Error ? redactText(err.message) : 'PRAGMA quick_check failed'],
    };
  }
}

function healStuckJobsAndLocks(
  db: Db,
  nowMs: number,
  dryRun: boolean,
): SelfHealIssueReport | null {
  const cutoffIso = new Date(nowMs - STALE_LOCK_TTL_MS).toISOString();
  const stuckSummary =
    db
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM summary_job WHERE state = 'running' AND (started_at IS NULL OR started_at < ?)",
      )
      .get(cutoffIso)?.n ?? 0;
  const stuckDigest =
    db
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM doc_digest WHERE state = 'running' AND (started_at IS NULL OR started_at < ?)",
      )
      .get(cutoffIso)?.n ?? 0;

  let stuckMaintId: string | null = null;
  const schedRow = db
    .prepare<{ running_id: string | null; lock_at: string | null; heartbeat_at: string | null }>(
      'SELECT running_id, lock_at, heartbeat_at FROM scheduler_state WHERE id = 1',
    )
    .get();
  if (schedRow?.running_id && (schedRow.heartbeat_at || schedRow.lock_at)) {
    const lastSeen = Date.parse(schedRow.heartbeat_at ?? schedRow.lock_at!);
    if (Number.isFinite(lastSeen) && nowMs - lastSeen >= STALE_LOCK_TTL_MS) {
      stuckMaintId = schedRow.running_id;
    }
  }

  const total = stuckSummary + stuckDigest + (stuckMaintId ? 1 : 0);
  if (total === 0) return null;

  if (!dryRun) {
    if (stuckSummary > 0) recoverRunningSummaryJobs(db, nowMs, STALE_LOCK_TTL_MS);
    if (stuckDigest > 0) recoverRunningDocDigests(db, nowMs, STALE_LOCK_TTL_MS);
    if (stuckMaintId) {
      const finishedAt = new Date(nowMs).toISOString();
      withTx(db, () => {
        db.prepare(
          `UPDATE maintenance_run
              SET status = 'failed', phase = 'interrupted', finished_at = ?, error = 'Recovered expired maintenance lease'
            WHERE id = ? AND status = 'running'`,
        ).run(finishedAt, stuckMaintId);
        db.prepare(
          `UPDATE scheduler_state
              SET running_id = NULL, lock_at = NULL, lease_owner = NULL, heartbeat_at = NULL, updated_at = ?
            WHERE id = 1 AND running_id = ?`,
        ).run(finishedAt, stuckMaintId);
      });
    }
  }

  return {
    code: 'stuck_running_jobs',
    tier: 1,
    severity: 'warning',
    title: dryRun
      ? `Detected ${total} expired running job(s)/lease(s)`
      : `Recovered ${total} expired running job(s)/lease(s)`,
    detail: `summaries=${stuckSummary}, digests=${stuckDigest}, maintenance=${stuckMaintId ?? 'none'}`,
    action: dryRun ? 'detected_only' : 'auto_fixed',
    fixedCount: dryRun ? 0 : total,
  };
}

export function rebuildItemFtsIndex(db: Db): number {
  const items = db
    .prepare<{
      id: string;
      title: string;
      description: string;
      acceptance: string | null;
      latest_progress: string | null;
      reproduction_steps: string | null;
    }>(
      'SELECT id, title, description, acceptance, latest_progress, reproduction_steps FROM item',
    )
    .all();

  const populate = () => {
    const ins = db.prepare('INSERT INTO item_fts (item_id, title, body) VALUES (?, ?, ?)');
    for (const it of items) {
      const body = [
        it.description,
        it.acceptance ?? '',
        it.latest_progress ?? '',
        it.reproduction_steps ?? '',
      ]
        .filter(Boolean)
        .join('\n');
      ins.run(it.id, it.title, body);
    }
  };

  try {
    withTx(db, () => {
      db.prepare('DELETE FROM item_fts').run();
      populate();
    });
  } catch {
    // Corrupted FTS5 shadow tables (e.g. checksum mismatch) can fail DELETE; recreate cleanly.
    withTx(db, () => {
      db.exec(`
        DROP TABLE IF EXISTS item_fts;
        CREATE VIRTUAL TABLE item_fts USING fts5 (
          item_id UNINDEXED,
          title,
          body,
          tokenize = 'trigram'
        );
      `);
      populate();
    });
  }
  return items.length;
}

function tryRepairFtsIntegrity(
  db: Db,
  messages: readonly string[],
  dryRun: boolean,
): { repairedTables: string[]; stillOk: boolean; remainingMessages: string[] } {
  const wantsItemFts = messages.some((m) => /fts5:.*item_fts\b/i.test(m));
  const wantsDocFts = messages.some((m) => /fts5:.*doc_chunk_fts(?:_trigram)?\b/i.test(m));
  if (!wantsItemFts && !wantsDocFts) {
    return { repairedTables: [], stillOk: false, remainingMessages: [...messages] };
  }
  if (dryRun) {
    const targets = [
      ...(wantsItemFts ? ['item_fts'] : []),
      ...(wantsDocFts ? ['doc_chunk_fts'] : []),
    ];
    return { repairedTables: targets, stillOk: false, remainingMessages: [...messages] };
  }

  const repairedTables: string[] = [];
  if (wantsItemFts) {
    try {
      rebuildItemFtsIndex(db);
      repairedTables.push('item_fts');
    } catch {
      // fall through to integrity recheck
    }
  }
  if (wantsDocFts) {
    try {
      rebuildAllDocChunkFts(db);
      repairedTables.push('doc_chunk_fts');
    } catch {
      // fall through to integrity recheck
    }
  }

  const recheck = checkSqliteIntegrity(db);
  return {
    repairedTables,
    stillOk: recheck.ok,
    remainingMessages: recheck.messages,
  };
}

function autoResolveIntegrityTuningNotes(db: Db, resolvedAt: string): void {
  try {
    db.prepare(
      `UPDATE tuning_note
          SET status = 'applied',
              user_answer = COALESCE(user_answer, 'Auto-repaired corrupted FTS5 index; PRAGMA quick_check now ok'),
              answered_at = COALESCE(answered_at, ?),
              updated_at = ?
        WHERE module = 'self_heal'
          AND category = 'workbench_issue'
          AND status = 'open'
          AND title LIKE '%quick_check%'`,
    ).run(resolvedAt, resolvedAt);
  } catch {
    // ignore minimal fixtures without tuning_note
  }
}

function healItemFtsParity(db: Db, dryRun: boolean): SelfHealIssueReport | null {
  const itemCount = db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM item').get()?.n ?? 0;
  const ftsCount = db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM item_fts').get()?.n ?? 0;
  if (itemCount === ftsCount) return null;

  const diff = Math.abs(itemCount - ftsCount);
  if (!dryRun) {
    rebuildItemFtsIndex(db);
  }

  return {
    code: 'item_fts_drift',
    tier: 1,
    severity: 'warning',
    title: dryRun ? `Detected item_fts row drift (${diff})` : `Rebuilt item_fts index (${itemCount} rows)`,
    detail: `item=${itemCount}, item_fts=${ftsCount}`,
    action: dryRun ? 'detected_only' : 'auto_fixed',
    fixedCount: dryRun ? 0 : diff,
  };
}

const DEFAULT_EVAL_DIFF_RETAIN_DAYS = 30;
const HARD_EVAL_DIFF_RETAIN_DAYS = 45;

export function pruneAgedEvalPayloads(
  db: Db,
  nowMs: number,
  dryRun: boolean,
  retainDays = DEFAULT_EVAL_DIFF_RETAIN_DAYS,
): SelfHealIssueReport | null {
  try {
    const softCutoff = new Date(nowMs - Math.max(7, retainDays) * 86400_000).toISOString();
    const hardCutoff = new Date(
      nowMs - Math.max(retainDays + 15, HARD_EVAL_DIFF_RETAIN_DAYS) * 86400_000,
    ).toISOString();
    const row = db
      .prepare<{ cnt: number; bytes: number }>(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(LENGTH(frozen_diff_text) + LENGTH(line_fingerprints_json)), 0) AS bytes
           FROM session_eval
          WHERE (LENGTH(frozen_diff_text) > 0 OR LENGTH(line_fingerprints_json) > 2)
            AND (
              (survival_checked_at IS NOT NULL AND evaluated_at < ?)
              OR evaluated_at < ?
            )`,
      )
      .get(softCutoff, hardCutoff);
    const cnt = Number(row?.cnt ?? 0);
    if (cnt === 0) return null;
    const bytesKb = Math.round(Number(row?.bytes ?? 0) / 1024);

    if (!dryRun) {
      db.prepare(
        `UPDATE session_eval
            SET frozen_diff_text = '',
                line_fingerprints_json = '{}'
          WHERE (LENGTH(frozen_diff_text) > 0 OR LENGTH(line_fingerprints_json) > 2)
            AND (
              (survival_checked_at IS NOT NULL AND evaluated_at < ?)
              OR evaluated_at < ?
            )`,
      ).run(softCutoff, hardCutoff);
    }

    return {
      code: 'aged_eval_payloads_pruned',
      tier: 1,
      severity: 'info',
      title: dryRun
        ? `${cnt} aged session_eval diff payload(s) (~${bytesKb} KB) eligible for pruning`
        : `Pruned ${cnt} aged session_eval diff payload(s) (~${bytesKb} KB reclaimed)`,
      detail: `Retains scores/findings/survival metrics while clearing raw diffs older than ${retainDays}d`,
      action: dryRun ? 'detected_only' : 'auto_fixed',
      fixedCount: dryRun ? 0 : cnt,
    };
  } catch {
    // ignore minimal fixtures without session_eval
    return null;
  }
}

export function healDirtyRuleCues(
  db: Db,
  dryRun: boolean,
): SelfHealIssueReport | null {
  let rows: Array<{
    id: number;
    project_key: string | null;
    cue: string;
    cue_globs_json: string;
    scope: string | null;
    source_bugs: string;
    false_trigger_count: number;
  }> = [];
  try {
    rows = db
      .prepare<{
        id: number;
        project_key: string | null;
        cue: string;
        cue_globs_json: string;
        scope: string | null;
        source_bugs: string;
        false_trigger_count: number;
      }>(
        `SELECT id, project_key, cue, cue_globs_json, scope, source_bugs, false_trigger_count
           FROM rule
          WHERE status IN ('active', 'candidate')`,
      )
      .all();
  } catch {
    return null;
  }
  if (rows.length === 0) return null;

  const projects = db
    .prepare<{ project_key: string; repo: string }>('SELECT project_key, repo FROM project')
    .all();
  const repoToKey = new Map<string, string>();
  for (const p of projects) {
    if (p.repo) repoToKey.set(p.repo.toLowerCase(), p.project_key);
  }

  let fixed = 0;
  const now = new Date().toISOString();

  for (const r of rows) {
    let rawGlobs: string[] = [];
    try {
      const parsed = JSON.parse(r.cue_globs_json || '[]') as unknown;
      if (Array.isArray(parsed)) rawGlobs = parsed.map((v) => String(v));
    } catch {
      rawGlobs = [];
    }
    const cleanGlobs = sanitizeCueGlobs(rawGlobs, 16);
    const hadNoiseGlobs = cleanGlobs.length < rawGlobs.length;

    let nextProjectKey = r.project_key?.trim() || null;
    let inferredProject = false;
    if (!nextProjectKey) {
      // 1. Prefer explicit registered repo name at the start of `scope` (e.g. `xiaobanke-pc · ...` or `xhsrpa ...`)
      const scopeRepoMatch = /^([a-z0-9_.-]+)(?:\s*[·/:]|\s+)/i.exec((r.scope ?? '').trim());
      if (scopeRepoMatch?.[1]) {
        const hit = repoToKey.get(scopeRepoMatch[1].toLowerCase());
        if (hit) {
          nextProjectKey = hit;
          inferredProject = true;
        }
      }
      // 2. Fallback to unique project linked by `source_bugs`
      if (!nextProjectKey) {
        let bugIds: string[] = [];
        try {
          const parsed = JSON.parse(r.source_bugs || '[]') as unknown;
          if (Array.isArray(parsed)) bugIds = parsed.map((b) => String(b)).filter(Boolean);
        } catch {
          bugIds = [];
        }
        if (bugIds.length > 0) {
          const ph = bugIds.map(() => '?').join(',');
          const bugProjs = db
            .prepare<{ project_key: string }>(
              `SELECT DISTINCT p.project_key
                 FROM item_project ip
                 JOIN project p ON p.id = ip.project_id
                WHERE ip.item_id IN (${ph})`,
            )
            .all(...bugIds)
            .map((x) => x.project_key);
          if (bugProjs.length === 1) {
            nextProjectKey = bugProjs[0]!;
            inferredProject = true;
          }
        }
      }
    }

    const nextGlobs =
      cleanGlobs.length > 0 ? cleanGlobs : extractNarrowTokensFromScope(r.scope, 6);
    const globsChanged =
      hadNoiseGlobs || (cleanGlobs.length === 0 && nextGlobs.length > 0);
    const curCue = (r.cue ?? '').trim();
    const nextCue =
      curCue.length > 0
        ? curCue
        : r.scope?.trim()
          ? r.scope.trim().slice(0, 140)
          : '';
    const cueChanged = nextCue !== curCue;

    if (!hadNoiseGlobs && !inferredProject && !globsChanged && !cueChanged) {
      continue;
    }

    fixed += 1;
    if (!dryRun) {
      // When dirty OS/lockfile globs (e.g. .DS_Store) polluted false_trigger_count, reset the
      // spurious penalty so the cleaned rule can participate fairly again.
      const nextFalseTrigger = hadNoiseGlobs ? 0 : r.false_trigger_count;
      db.prepare(
        `UPDATE rule
            SET project_key = ?,
                cue = ?,
                cue_globs_json = ?,
                false_trigger_count = ?,
                updated_at = ?
          WHERE id = ?`,
      ).run(
        nextProjectKey,
        nextCue,
        JSON.stringify(nextGlobs),
        nextFalseTrigger,
        now,
        r.id,
      );
    }
  }

  if (fixed === 0) return null;
  return {
    code: 'dirty_rule_cues_healed',
    tier: 1,
    severity: 'info',
    title: dryRun
      ? `${fixed} rule(s) have noise globs, empty cue, or unbound project_key`
      : `Cleaned noise globs / backfilled scope cues & project keys on ${fixed} rule(s)`,
    detail: 'Removed OS/lockfile globs, extracted narrow scope symbols, and bound project_key',
    action: dryRun ? 'detected_only' : 'auto_fixed',
    fixedCount: dryRun ? 0 : fixed,
  };
}

export function backfillRuleCodeRefs(
  db: Db,
  dryRun: boolean,
): SelfHealIssueReport | null {
  let rows: Array<{
    id: number;
    project_key: string;
    mechanism: string;
    action: string;
    evidence: string | null;
  }> = [];
  try {
    rows = db
      .prepare<{
        id: number;
        project_key: string;
        mechanism: string;
        action: string;
        evidence: string | null;
      }>(
        `SELECT id, project_key, mechanism, action, evidence
           FROM rule
          WHERE status IN ('active', 'candidate')
            AND project_key IS NOT NULL
            AND (code_refs_json IS NULL OR code_refs_json = '[]')
            AND (
              mechanism LIKE '%[code:%'
              OR action LIKE '%[code:%'
              OR evidence LIKE '%[code:%'
              OR mechanism LIKE '%[test:%'
              OR action LIKE '%[test:%'
            )`,
      )
      .all();
  } catch {
    return null;
  }
  if (rows.length === 0) return null;

  const trackedFilesCache = new Map<string, string[]>();
  const getTrackedFiles = (root: string): string[] => {
    const cached = trackedFilesCache.get(root);
    if (cached) return cached;
    const res = spawnSync('git', ['ls-files'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const list =
      !res.error && res.status === 0
        ? String(res.stdout ?? '')
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    trackedFilesCache.set(root, list);
    return list;
  };

  let fixed = 0;
  const now = new Date().toISOString();

  for (const r of rows) {
    const citations = parseCodeCitations(`${r.mechanism}\n${r.action}\n${r.evidence ?? ''}`);
    if (citations.length === 0) continue;

    const proj = db
      .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
      .get(r.project_key);
    if (!proj) continue;
    const checkouts = readableCheckouts(db, proj.id);
    if (checkouts.length === 0) continue;

    const resolvedRefs: Array<{
      projectKey: string;
      path: string;
      line: number;
      fileDigest: string;
    }> = [];

    for (const cit of citations) {
      const targetKey = cit.projectKey ?? r.project_key;
      const targetProj =
        targetKey === r.project_key
          ? proj
          : db
              .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
              .get(targetKey);
      if (!targetProj) continue;
      const targetCheckouts =
        targetKey === r.project_key ? checkouts : readableCheckouts(db, targetProj.id);

      let resolvedPath: string | null = null;
      let digest: string | null = null;
      for (const co of targetCheckouts) {
        const direct = fileDigest(co.root, cit.path);
        if (direct) {
          resolvedPath = cit.path;
          digest = direct;
          break;
        }
        // Fallback: unique suffix match via local git index (resolves basename citations like `video_renderer.dart`)
        const suffix = `/${cit.path.toLowerCase()}`;
        const exactLower = cit.path.toLowerCase();
        const matches = getTrackedFiles(co.root).filter((f) => {
          const fl = f.toLowerCase();
          return fl === exactLower || fl.endsWith(suffix);
        });
        if (matches.length === 1) {
          const hitDigest = fileDigest(co.root, matches[0]!);
          if (hitDigest) {
            resolvedPath = matches[0]!;
            digest = hitDigest;
            break;
          }
        }
      }

      if (resolvedPath && digest) {
        if (!resolvedRefs.some((x) => x.projectKey === targetKey && x.path === resolvedPath)) {
          resolvedRefs.push({
            projectKey: targetKey,
            path: resolvedPath,
            line: cit.line,
            fileDigest: digest,
          });
        }
      }
    }

    if (resolvedRefs.length === 0) continue;
    fixed += 1;
    if (!dryRun) {
      db.prepare('UPDATE rule SET code_refs_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(resolvedRefs.slice(0, 16)),
        now,
        r.id,
      );
    }
  }

  if (fixed === 0) return null;
  return {
    code: 'rule_code_refs_backfilled',
    tier: 1,
    severity: 'info',
    title: dryRun
      ? `${fixed} rule(s) have resolvable [code:...] citations eligible for code_refs backfill`
      : `Backfilled verified code_refs on ${fixed} rule(s)`,
    detail: 'Parsed relaxed [code:path:~line] citations and anchored file digests for stale-code retirement',
    action: dryRun ? 'detected_only' : 'auto_fixed',
    fixedCount: dryRun ? 0 : fixed,
  };
}

/**
 * Releases historical `eval_judge_dispatched(status='failed')` deadlocks that failed SOLELY
 * because of upstream quota errors (HTTP 403/402 daily quota) and still have 0 persisted reviews,
 * so they can be re-evaluated cleanly once quota recovers.
 */
export function requeueQuotaFailedEvalDispatches(
  db: Db,
  dryRun = false,
): { eligibleEvalIds: number[]; releasedSteps: number } {
  const rows = db
    .prepare<{ eval_id: number; target_id: string }>(
      `SELECT DISTINCT se.id AS eval_id, 'eval:' || se.id AS target_id
         FROM latest_session_eval se
         JOIN automation_step disp
           ON disp.module = 'session_eval'
          AND disp.action = 'eval_judge_dispatched'
          AND disp.status = 'failed'
          AND disp.target_id = 'eval:' || se.id
        WHERE se.task_kind = 'coding'
          AND se.difficulty_tier IN ('L2', 'L3', 'L4')
          AND NOT EXISTS (
                SELECT 1 FROM session_eval_review r WHERE r.eval_id = se.id
              )
          AND EXISTS (
                SELECT 1 FROM automation_step jf
                 WHERE jf.module = 'session_eval'
                   AND jf.action = 'judge_failed'
                   AND jf.target_id = se.session_id
                   AND (
                     lower(COALESCE(jf.reason, '')) LIKE '%quota_exceeded%'
                     OR lower(COALESCE(jf.reason, '')) LIKE '%aigw_group_daily_quota_exceeded%'
                     OR lower(COALESCE(jf.reason, '')) LIKE '%http 402%'
                     OR lower(COALESCE(jf.reason, '')) LIKE '%insufficient_quota%'
                   )
              )`,
    )
    .all();

  if (rows.length === 0) return { eligibleEvalIds: [], releasedSteps: 0 };
  const targetIds = rows.map((r) => r.target_id);
  const evalIds = rows.map((r) => r.eval_id);

  if (dryRun) {
    return { eligibleEvalIds: evalIds, releasedSteps: 0 };
  }

  const ph = targetIds.map(() => '?').join(',');
  let releasedSteps = 0;
  withTx(db, () => {
    const res = db
      .prepare(
        `DELETE FROM automation_step
          WHERE module = 'session_eval'
            AND action IN ('eval_judge_dispatched', 'eval_judge_attempt_failed')
            AND status IN ('failed', 'warning')
            AND target_id IN (${ph})`,
      )
      .run(...targetIds);
    releasedSteps = Number(res.changes ?? 0);
  });

  return { eligibleEvalIds: evalIds, releasedSteps };
}

function healSessionProjectKeys(db: Db, dryRun: boolean): SelfHealIssueReport | null {
  const unbound = db
    .prepare<{ session_id: string; cwd: string }>(
      'SELECT session_id, cwd FROM agent_session WHERE project_key IS NULL LIMIT 100',
    )
    .all();
  if (unbound.length === 0) return null;

  const checkouts = db
    .prepare<{ path: string; project_key: string }>(
      `SELECT COALESCE(c.local_path, c.path) AS path, p.project_key
         FROM checkout c JOIN project p ON p.id = c.project_id
        WHERE c.state = 'ok' AND c.path NOT LIKE 'navmark-device://%'`,
    )
    .all()
    .map((c) => ({ path: resolve(c.path), projectKey: c.project_key }))
    .sort((a, b) => b.path.length - a.path.length);

  const matches: Array<{ sessionId: string; projectKey: string }> = [];
  for (const s of unbound) {
    const norm = resolve(s.cwd);
    const hit = checkouts.find((c) => norm === c.path || norm.startsWith(`${c.path}${sep}`));
    if (hit) matches.push({ sessionId: s.session_id, projectKey: hit.projectKey });
  }
  if (matches.length === 0) return null;

  if (!dryRun) {
    const upd = db.prepare('UPDATE agent_session SET project_key = ? WHERE session_id = ?');
    withTx(db, () => {
      for (const m of matches) upd.run(m.projectKey, m.sessionId);
    });
  }

  return {
    code: 'unbound_session_projects',
    tier: 1,
    severity: 'info',
    title: dryRun
      ? `${matches.length} session(s) can be bound to registered projects`
      : `Bound ${matches.length} session(s) to registered project keys`,
    detail: `Matched via local checkout paths`,
    action: dryRun ? 'detected_only' : 'auto_fixed',
    fixedCount: dryRun ? 0 : matches.length,
  };
}

export async function runSelfHealPatrol(
  db: Db,
  options: SelfHealOptions = {},
  effects: SelfHealEffects = {},
): Promise<SelfHealReport> {
  const trigger = options.trigger ?? 'manual';
  const dryRun = options.dryRun === true;
  const nowFn = effects.now ?? (() => new Date());
  const started = nowFn();
  const startedAt = started.toISOString();

  const runId = dryRun
    ? 'dry_run'
    : startAutomationRun(db, {
        module: 'self_heal',
        triggerSource: trigger,
        title: `Self-heal patrol (${trigger})`,
      });

  const issues: SelfHealIssueReport[] = [];
  let autoFixedCount = 0;
  let escalatedCount = 0;
  let cooldownSkippedCount = 0;

  if (!dryRun) {
    recoverStaleAutomationRuns(db);
    compactNoisyAutomationLogs(db);
  }

  // 1. SQLite Integrity (with Tier-1 auto-rebuild for corrupted FTS5 virtual tables)
  let integrity = checkSqliteIntegrity(db);
  if (!integrity.ok) {
    const ftsRepair = tryRepairFtsIntegrity(db, integrity.messages, dryRun);
    if (ftsRepair.repairedTables.length > 0 && !dryRun && ftsRepair.stillOk) {
      autoFixedCount += ftsRepair.repairedTables.length;
      autoResolveIntegrityTuningNotes(db, startedAt);
      issues.push({
        code: 'sqlite_fts_integrity_repaired',
        tier: 1,
        severity: 'warning',
        title: `Auto-rebuilt corrupted FTS5 table(s): ${ftsRepair.repairedTables.join(', ')}`,
        detail: `Recovered from: ${integrity.messages.join('; ')}`,
        action: 'auto_fixed',
        fixedCount: ftsRepair.repairedTables.length,
      });
      integrity = { ok: true, messages: [] };
    } else if (!dryRun && ftsRepair.repairedTables.length > 0) {
      integrity = { ok: false, messages: ftsRepair.remainingMessages };
    }
  } else if (!dryRun) {
    autoResolveIntegrityTuningNotes(db, startedAt);
  }

  if (!integrity.ok) {
    const sig = createHash('sha256')
      .update(`sqlite_integrity:${integrity.messages.join('|')}`)
      .digest('hex')
      .slice(0, 16);
    const cooldownMs = options.escalateCooldownMs ?? DEFAULT_ESCALATE_COOLDOWN_MS;
    const cooldowns = readCooldowns(db);
    const recent = cooldowns.find(
      (c) => c.signature === sig && started.getTime() - Date.parse(c.at) < cooldownMs,
    );

    if (dryRun || options.allowEscalate === false) {
      issues.push({
        code: 'sqlite_integrity',
        tier: 2,
        severity: 'critical',
        title: 'SQLite quick_check reported integrity issues',
        detail: integrity.messages.join('; '),
        action: 'detected_only',
        signature: sig,
      });
    } else if (recent) {
      cooldownSkippedCount += 1;
      issues.push({
        code: 'sqlite_integrity',
        tier: 2,
        severity: 'critical',
        title: 'SQLite integrity issue within escalation cooldown',
        detail: integrity.messages.join('; '),
        action: 'escalated_cooldown',
        signature: sig,
        noteId: recent.noteId ?? null,
      });
    } else {
      const note = createTuningNote(db, {
        slug: `self_heal_${sig}`,
        category: 'workbench_issue',
        module: 'self_heal',
        priority: 'high',
        title: 'SQLite quick_check reported database integrity warnings',
        contextText: integrity.messages.join('\n'),
        question: 'Run `navmark backup` / `navmark export` and inspect database integrity.',
        injectToAi: false,
      });
      enqueueOutboxSafe(db, {
        dedupKey: `self_heal:sqlite_integrity:${sig}`,
        tier: 'L2',
        category: 'patrol_alert',
        title: 'SQLite integrity check requires attention',
        body: `${integrity.messages[0] ?? 'PRAGMA quick_check failed'}. Run navmark backup/doctor to inspect.`,
        drilldownRef: 'doctor',
        topicFingerprint: `self_heal:sqlite_integrity:${sig}`,
      });
      writeCooldowns(db, [...cooldowns, { signature: sig, at: startedAt, noteId: note.id }]);
      escalatedCount += 1;
      issues.push({
        code: 'sqlite_integrity',
        tier: 2,
        severity: 'critical',
        title: 'Escalated SQLite integrity alert to tuning notes',
        detail: integrity.messages.join('; '),
        action: 'escalated_fallback_note',
        signature: sig,
        noteId: note.id,
      });
    }
  }

  // 2. Tier-1 Stuck Jobs & Locks
  const stuckIssue = healStuckJobsAndLocks(db, started.getTime(), dryRun);
  if (stuckIssue) {
    issues.push(stuckIssue);
    autoFixedCount += stuckIssue.fixedCount ?? 0;
  }

  // 3. Tier-1 FTS5 Parity
  const ftsIssue = healItemFtsParity(db, dryRun);
  if (ftsIssue) {
    issues.push(ftsIssue);
    autoFixedCount += ftsIssue.fixedCount ?? 0;
  }

  // 4. Tier-1 Unbound Session Project Keys
  const sessionIssue = healSessionProjectKeys(db, dryRun);
  if (sessionIssue) {
    issues.push(sessionIssue);
    autoFixedCount += sessionIssue.fixedCount ?? 0;
  }

  // 4b. Tier-1 Aged Eval Diff Payload Pruning (bounds DB growth without losing scores/findings)
  const pruneIssue = pruneAgedEvalPayloads(db, started.getTime(), dryRun);
  if (pruneIssue) {
    issues.push(pruneIssue);
    autoFixedCount += pruneIssue.fixedCount ?? 0;
  }

  // 4c. Tier-1 Dirty Rule Cue / Unbound Project Key Cleanup
  const dirtyRuleIssue = healDirtyRuleCues(db, dryRun);
  if (dirtyRuleIssue) {
    issues.push(dirtyRuleIssue);
    autoFixedCount += dirtyRuleIssue.fixedCount ?? 0;
  }

  // 4d. Tier-1 Rule Code-Ref Citation Backfill (activates stale-code auto-retirement)
  const codeRefIssue = backfillRuleCodeRefs(db, dryRun);
  if (codeRefIssue) {
    issues.push(codeRefIssue);
    autoFixedCount += codeRefIssue.fixedCount ?? 0;
  }

  // 4e. Tier-1 Unfreeze historical 403/402 quota-deadlocked blind evals once quota recovers
  if (!isUpstreamQuotaTripped(db)) {
    try {
      const requeue = requeueQuotaFailedEvalDispatches(db, dryRun);
      if (requeue.eligibleEvalIds.length > 0) {
        const count = requeue.eligibleEvalIds.length;
        issues.push({
          code: 'quota_failed_evals_requeued',
          tier: 1,
          severity: 'info',
          title: dryRun
            ? `${count} quota-deadlocked blind eval(s) eligible for requeue`
            : `Released ${count} quota-deadlocked blind eval(s) for retry`,
          detail: 'Upstream quota cooldown is clear; cleared failed dispatch lockouts on 0-review coding evals',
          action: dryRun ? 'detected_only' : 'auto_fixed',
          fixedCount: dryRun ? 0 : count,
        });
        if (!dryRun) autoFixedCount += count;
      }
    } catch {
      // ignore minimal fixtures without session_eval / automation_step
    }
  }

  // 5. Tier-1 Stale Collect Status for Deleted Paths
  const existsFn = effects.exists ?? existsSync;
  const failedCollects = db
    .prepare<{ id: number; target_ref: string }>(
      "SELECT id, target_ref FROM collect_status WHERE state = 'failed' AND target_ref NOT LIKE 'navmark-device://%'",
    )
    .all();
  const missingCollectIds = failedCollects
    .filter((c) => c.target_ref.startsWith('/') && !existsFn(c.target_ref))
    .map((c) => c.id);
  if (missingCollectIds.length > 0) {
    if (!dryRun) {
      const placeholders = missingCollectIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM collect_status WHERE id IN (${placeholders})`).run(
        ...missingCollectIds,
      );
    }
    issues.push({
      code: 'stale_collect_targets',
      tier: 1,
      severity: 'info',
      title: dryRun
        ? `${missingCollectIds.length} failed collect target(s) point to deleted directories`
        : `Cleaned ${missingCollectIds.length} failed collect record(s) for deleted directories`,
      detail: 'Removed obsolete path failure noise',
      action: dryRun ? 'detected_only' : 'auto_fixed',
      fixedCount: dryRun ? 0 : missingCollectIds.length,
    });
    if (!dryRun) autoFixedCount += missingCollectIds.length;
  }

  // 5b. Tier-1 Stale Session Hot-State Cache Cleanup (>7 days mtime)
  const sessionsCacheDir = sessionHotStateBaseDir();
  if (existsSync(sessionsCacheDir)) {
    const staleCutoffMs = started.getTime() - 7 * 24 * 60 * 60 * 1000;
    const staleDirs: string[] = [];
    try {
      for (const entry of readdirSync(sessionsCacheDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dirPath = join(sessionsCacheDir, entry.name);
        try {
          let latestMtimeMs = statSync(dirPath).mtimeMs;
          for (const child of readdirSync(dirPath)) {
            try {
              const childMtime = statSync(join(dirPath, child)).mtimeMs;
              if (childMtime > latestMtimeMs) latestMtimeMs = childMtime;
            } catch {
              // ignore
            }
          }
          if (latestMtimeMs < staleCutoffMs) {
            staleDirs.push(dirPath);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    if (staleDirs.length > 0) {
      if (!dryRun) {
        for (const dirPath of staleDirs) {
          try {
            rmSync(dirPath, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      }
      issues.push({
        code: 'stale_session_hot_state',
        tier: 1,
        severity: 'info',
        title: dryRun
          ? `${staleDirs.length} expired session hot-state cache director${staleDirs.length === 1 ? 'y' : 'ies'} (>7d)`
          : `Pruned ${staleDirs.length} expired session hot-state cache director${staleDirs.length === 1 ? 'y' : 'ies'} (>7d)`,
        detail: `Threshold: 7d under ${sessionsCacheDir}`,
        action: dryRun ? 'detected_only' : 'auto_fixed',
        fixedCount: dryRun ? 0 : staleDirs.length,
      });
      if (!dryRun) autoFixedCount += staleDirs.length;
    }
  }

  // 6. Darwinian Rule Patrol & Learning Policy Consolidation
  if (!dryRun) {
    const darwin = enforceRuleDarwinism(db, { runId });
    const changed = darwin.autoRetired.length + darwin.autoNarrowed.length;
    if (changed > 0) {
      autoFixedCount += changed;
      issues.push({
        code: 'rule_darwinism',
        tier: 1,
        severity: 'info',
        title: `Darwinian rule patrol adjusted ${changed} rule(s)`,
        detail: `retired=${darwin.autoRetired.length}, narrowed=${darwin.autoNarrowed.length}`,
        action: 'auto_fixed',
        fixedCount: changed,
      });
    }

    const pluginConsolidationRules: RegisteredConsolidationRule[] = (
      options.learningPolicies ?? []
    ).flatMap(({ pluginId, adapter }) =>
      (adapter.consolidationRules ?? []).map((rule) => ({
        pluginId,
        adapterId: adapter.id,
        rule,
      })),
    );
    try {
      const reconciled = reconcilePendingWrongRepoSamples(db);
      const reconciledTotal = reconciled.confirmed + reconciled.disputed;
      if (reconciledTotal > 0) {
        autoFixedCount += reconciledTotal;
        issues.push({
          code: 'pending_reroute_reconciled',
          tier: 1,
          severity: 'info',
          title: `Reconciled ${reconciledTotal} orphaned pending-reroute sample(s)`,
          detail: `confirmed=${reconciled.confirmed}, disputed=${reconciled.disputed}`,
          action: 'auto_fixed',
          fixedCount: reconciledTotal,
        });
      }
    } catch {
      // non-fatal on minimal fixtures
    }

    try {
      const consolidatedCount = consolidateNegativeSamples(db, 3, pluginConsolidationRules);
      if (consolidatedCount > 0) {
        autoFixedCount += consolidatedCount;
        issues.push({
          code: 'learning_policy_consolidation',
          tier: 1,
          severity: 'info',
          title: `Consolidated ${consolidatedCount} learned tuning polic${consolidatedCount === 1 ? 'y' : 'ies'}`,
          detail: `Evaluated built-in + ${pluginConsolidationRules.length} plugin learning rule(s)`,
          action: 'auto_fixed',
          fixedCount: consolidatedCount,
        });
      }
    } catch {
      // non-fatal on minimal fixtures
    }
  }

  // 6b. Optional Plugin Self-Heal & Learning Patrol Hooks
  if (options.learningPolicies?.length) {
    const pluginConsolidationRules: RegisteredConsolidationRule[] = options.learningPolicies.flatMap(
      ({ pluginId, adapter }) =>
        (adapter.consolidationRules ?? []).map((rule) => ({
          pluginId,
          adapterId: adapter.id,
          rule,
        })),
    );
    for (const entry of options.learningPolicies) {
      if (!entry.adapter.runPatrol || !entry.createContext) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      timer.unref?.();
      try {
        const findings = await Promise.race<LearningPatrolFinding[]>([
          Promise.resolve(
            entry.adapter.runPatrol(entry.createContext(controller.signal), { dryRun }),
          ),
          new Promise<LearningPatrolFinding[]>((_, reject) => {
            controller.signal.addEventListener(
              'abort',
              () => reject(new Error(`Learning patrol ${entry.adapter.id} timed out`)),
              { once: true },
            );
          }),
        ]);
        for (const f of Array.isArray(findings) ? findings : []) {
          let persisted = 0;
          if (!dryRun && (f.samples?.length || f.policies?.length)) {
            const saved = persistPluginLearningDrafts(db, {
              pluginId: entry.pluginId,
              adapterId: entry.adapter.id,
              ruleId: f.code,
              samples: f.samples,
              policies: f.policies,
              consolidationRules: pluginConsolidationRules,
            });
            persisted = saved.sampleIds.length + saved.policyNoteIds.length;
          }
          issues.push({
            code: `plugin_${entry.adapter.id}_${f.code}`,
            tier: 1,
            severity: f.severity,
            title: redactText(f.title).slice(0, 160),
            detail: redactText(f.detail).slice(0, 260),
            action: !dryRun && persisted > 0 ? 'auto_fixed' : 'detected_only',
            fixedCount: !dryRun ? persisted : 0,
          });
          if (!dryRun && persisted > 0) autoFixedCount += persisted;
        }
      } catch {
        // plugin patrol failures are strictly isolated from core self-heal
      } finally {
        clearTimeout(timer);
      }
    }
  }

  // 7. Optional Built-in History Refresh
  if (options.refreshLocalHistory && !dryRun) {
    try {
      await (effects.refreshHistory ?? (() => refreshHistory({ options: { mainDb: db } })))();
    } catch {
      // non-fatal
    }
  }

  if (!dryRun) {
    for (const iss of issues) {
      if (iss.action === 'auto_fixed') {
        recordAutomationStep(db, {
          runId,
          stage: 'decide',
          module: 'self_heal',
          action: `heal_${iss.code}`,
          title: iss.title,
          reason: iss.detail,
          status: 'ok',
        });
      }
    }
  }

  const finishedAt = nowFn().toISOString();
  const status: SelfHealReport['status'] =
    escalatedCount > 0
      ? 'escalated'
      : autoFixedCount > 0
        ? 'repaired'
        : issues.length > 0
          ? 'partial'
          : 'healthy';
  const summary =
    issues.length === 0
      ? 'All self-heal checks healthy'
      : `Detected ${issues.length} issue(s): auto-fixed ${autoFixedCount}, escalated ${escalatedCount}`;

  const report: SelfHealReport = {
    runId,
    trigger,
    startedAt,
    finishedAt,
    status,
    summary,
    detectedCount: issues.length,
    autoFixedCount,
    escalatedCount,
    cooldownSkippedCount,
    issues,
  };

  if (!dryRun) {
    writeMeta(db, META_LAST_REPORT, JSON.stringify(report));
    finishAutomationRun(db, runId, {
      status: status === 'partial' ? 'partial' : 'succeeded',
      decidedCount: autoFixedCount + escalatedCount,
      summary,
    });
  }

  return report;
}
