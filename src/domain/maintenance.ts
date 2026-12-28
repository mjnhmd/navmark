/**
 * Scheduled & Manual Background Maintenance Engine (`scheduler_state`, `maintenance_run`).
 *
 * Fencing-token protected leases prevent split-brain writes across concurrent runs.
 * Works cleanly in Zero-LLM mode (repo scan + incremental history sync + deterministic topic outlines + self-heal)
 * and executes queued summaries/digests when optional Brain LLM is configured.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

import { withTx, type Db } from '../db/index.js';
import { fullScan } from '../indexer/fullScan.js';
import {
  enqueueSummaryJobs,
  recoverRunningSummaryJobs,
  runSummaryJobs,
  type LlmTransport,
} from '../indexer/summarize.js';
import {
  aiConfigOf,
  createAiTransport,
  TokenBudgetExceededError,
  UpstreamQuotaExceededError,
} from './aiProvider.js';
import { isUpstreamQuotaTripped } from './automationAudit.js';
import {
  queueDocDigests,
  recoverRunningDocDigests,
  runDocDigests,
} from './docDigest.js';
import { refreshHistory, type HistoryRefreshResult } from './history.js';
import { readInstallation, type InstallationSchedule } from './installation.js';
import { redactText } from './projectKey.js';
import { listActiveOrPinnedProjectKeys } from './projects.js';
import { runSelfHealPatrol } from './selfHeal.js';
import { autoProposeTopics, runTopicRecompiles } from './topics.js';

export type MaintenanceStatus = 'running' | 'succeeded' | 'partial' | 'failed';

export interface MaintenancePhase {
  name: string;
  status: 'succeeded' | 'skipped' | 'partial' | 'failed';
  summary: string;
  counts?: Record<string, number>;
}

export interface MaintenanceResult {
  status: Exclude<MaintenanceStatus, 'running'>;
  summary: string;
  phases: MaintenancePhase[];
}

export interface MaintenanceControl {
  assertActive(): void;
  assertFenced?(): void;
}

export interface MaintenanceRunner {
  run(db: Db, runId: string, control?: MaintenanceControl): Promise<MaintenanceResult>;
}

export function maintenanceLeaseActive(db: Db, runId: string): boolean {
  const state = db
    .prepare<{ running_id: string | null; lease_owner: string | null; fencing_token: number }>(
      'SELECT running_id, lease_owner, fencing_token FROM scheduler_state WHERE id = 1',
    )
    .get();
  const run = db
    .prepare<{ lease_owner: string | null; fencing_token: number | null }>(
      'SELECT lease_owner, fencing_token FROM maintenance_run WHERE id = ?',
    )
    .get(runId);
  if (!state || !run || !run.lease_owner || run.fencing_token === null) return false;
  return (
    state.running_id === runId &&
    state.lease_owner === run.lease_owner &&
    state.fencing_token === run.fencing_token
  );
}

export interface MaintenanceRun {
  id: string;
  trigger: 'schedule' | 'manual';
  status: MaintenanceStatus;
  phase: string;
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
  counts: Record<string, number>;
  leaseOwner: string | null;
  fencingToken: number | null;
}

export interface MaintenanceState {
  time: string;
  timezone: string;
  nextRunAt: string;
  runningId: string | null;
  lockAt: string | null;
  leaseOwner: string | null;
  heartbeatAt: string | null;
  fencingToken: number;
  failureCount: number;
}

interface StateRow {
  time: string;
  timezone: string;
  next_run_at: string;
  running_id: string | null;
  lock_at: string | null;
  lease_owner: string | null;
  heartbeat_at: string | null;
  fencing_token: number;
  failure_count: number;
}

interface RunRow {
  id: string;
  trigger: 'schedule' | 'manual';
  status: MaintenanceStatus;
  phase: string;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  error: string | null;
  counts: string;
  lease_owner: string | null;
  fencing_token: number | null;
}

function localParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
  };
}

function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  let guess = desired;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = localParts(new Date(guess), timeZone);
    const actual = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    guess -= actual - desired;
    if (actual === desired) break;
  }
  return new Date(guess);
}

export function nextDailyRun(now: Date, time: string, timeZone: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error('Schedule time must match HH:mm');
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const local = localParts(now, timeZone);
  let candidate = zonedTimeToUtc(local.year, local.month, local.day, hour, minute, timeZone);
  if (candidate.getTime() <= now.getTime()) {
    const nextDay = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
    candidate = zonedTimeToUtc(
      nextDay.getUTCFullYear(),
      nextDay.getUTCMonth() + 1,
      nextDay.getUTCDate(),
      hour,
      minute,
      timeZone,
    );
  }
  return candidate.toISOString();
}

export function ensureSchedulerState(
  db: Db,
  schedule: InstallationSchedule,
  now = new Date(),
): MaintenanceState {
  const row = db.prepare<StateRow>('SELECT * FROM scheduler_state WHERE id = 1').get();
  const next = nextDailyRun(now, schedule.time, schedule.timezone);
  if (!row) {
    db.prepare(
      `INSERT INTO scheduler_state
         (id, time, timezone, next_run_at, running_id, lock_at, lease_owner, heartbeat_at, fencing_token, failure_count, updated_at)
       VALUES (1, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 0, ?)`,
    ).run(schedule.time, schedule.timezone, next, now.toISOString());
  } else if (row.time !== schedule.time || row.timezone !== schedule.timezone) {
    db.prepare(
      `UPDATE scheduler_state
          SET time = ?, timezone = ?, next_run_at = ?, failure_count = 0, updated_at = ?
        WHERE id = 1`,
    ).run(schedule.time, schedule.timezone, next, now.toISOString());
  }
  return schedulerState(db);
}

export function schedulerState(db: Db): MaintenanceState {
  const row = db.prepare<StateRow>('SELECT * FROM scheduler_state WHERE id = 1').get();
  if (!row) throw new Error('Scheduler state has not been initialized');
  return {
    time: row.time,
    timezone: row.timezone,
    nextRunAt: row.next_run_at,
    runningId: row.running_id,
    lockAt: row.lock_at,
    leaseOwner: row.lease_owner,
    heartbeatAt: row.heartbeat_at,
    fencingToken: row.fencing_token,
    failureCount: row.failure_count,
  };
}

function mapRun(row: RunRow): MaintenanceRun {
  let counts: Record<string, number> = {};
  try {
    const parsed = JSON.parse(row.counts) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      counts = Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, number] => typeof entry[1] === 'number',
        ),
      );
    }
  } catch {
    counts = {};
  }
  return {
    id: row.id,
    trigger: row.trigger,
    status: row.status,
    phase: row.phase,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    summary: row.summary,
    error: row.error,
    counts,
    leaseOwner: row.lease_owner,
    fencingToken: row.fencing_token,
  };
}

export function listMaintenanceRuns(db: Db, limit = 10): MaintenanceRun[] {
  return db
    .prepare<RunRow>('SELECT * FROM maintenance_run ORDER BY started_at DESC LIMIT ?')
    .all(Math.min(Math.max(limit, 1), 100))
    .map(mapRun);
}

export function getMaintenanceRun(db: Db, id: string): MaintenanceRun | null {
  const row = db.prepare<RunRow>('SELECT * FROM maintenance_run WHERE id = ?').get(id);
  return row ? mapRun(row) : null;
}

function clearStaleLock(db: Db, now: Date, lockTtlMs: number): void {
  const row = db
    .prepare<{
      running_id: string | null;
      lock_at: string | null;
      heartbeat_at: string | null;
    }>('SELECT running_id, lock_at, heartbeat_at FROM scheduler_state WHERE id = 1')
    .get();
  if (!row?.running_id || (!row.lock_at && !row.heartbeat_at)) return;
  const lastSeen = Date.parse(row.heartbeat_at ?? row.lock_at!);
  if (now.getTime() - lastSeen < lockTtlMs) return;
  db.prepare(
    `UPDATE maintenance_run
        SET status = 'failed', phase = 'interrupted', finished_at = ?,
            error = 'Process interrupted before completion; lease reclaimed'
      WHERE id = ? AND status = 'running'`,
  ).run(now.toISOString(), row.running_id);
  db.prepare(
    `UPDATE scheduler_state
        SET running_id = NULL, lock_at = NULL, lease_owner = NULL, heartbeat_at = NULL,
            failure_count = failure_count + 1, updated_at = ?
      WHERE id = 1`,
  ).run(now.toISOString());
}

export function claimScheduledRun(
  db: Db,
  schedule: InstallationSchedule,
  now = new Date(),
  options: { lockTtlMs?: number } = {},
): MaintenanceRun | null {
  if (!schedule.enabled) return null;
  let claimed: MaintenanceRun | null = null;
  withTx(db, () => {
    ensureSchedulerState(db, schedule, now);
    clearStaleLock(db, now, options.lockTtlMs ?? 2 * 60 * 60_000);
    const state = schedulerState(db);
    if (state.runningId || Date.parse(state.nextRunAt) > now.getTime()) return;
    const id = `maint-${now.toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const owner = randomUUID();
    const fencingToken = state.fencingToken + 1;
    db.prepare(
      `INSERT INTO maintenance_run
         (id, trigger, status, phase, started_at, finished_at, summary, error, counts, lease_owner, fencing_token)
       VALUES (?, 'schedule', 'running', 'starting', ?, NULL, NULL, NULL, '{}', ?, ?)`,
    ).run(id, now.toISOString(), owner, fencingToken);
    const next = nextDailyRun(now, schedule.time, schedule.timezone);
    db.prepare(
      `UPDATE scheduler_state
          SET running_id = ?, lock_at = ?, lease_owner = ?, heartbeat_at = ?,
              fencing_token = ?, next_run_at = ?, updated_at = ?
        WHERE id = 1`,
    ).run(id, now.toISOString(), owner, now.toISOString(), fencingToken, next, now.toISOString());
    claimed = getMaintenanceRun(db, id);
  });
  return claimed;
}

export function heartbeatMaintenanceRun(db: Db, runId: string, now = new Date()): boolean {
  const run = db
    .prepare<Pick<RunRow, 'lease_owner' | 'fencing_token'>>(
      'SELECT lease_owner, fencing_token FROM maintenance_run WHERE id = ?',
    )
    .get(runId);
  if (!run?.lease_owner || run.fencing_token === null) return false;
  const result = db
    .prepare(
      `UPDATE scheduler_state
          SET lock_at = ?, heartbeat_at = ?, updated_at = ?
        WHERE id = 1 AND running_id = ? AND lease_owner = ? AND fencing_token = ?`,
    )
    .run(
      now.toISOString(),
      now.toISOString(),
      now.toISOString(),
      runId,
      run.lease_owner,
      run.fencing_token,
    );
  return result.changes === 1;
}

export function finishMaintenanceRun(
  db: Db,
  runId: string,
  result: MaintenanceResult,
  schedule: InstallationSchedule,
  now = new Date(),
): void {
  withTx(db, () => {
    const state = schedulerState(db);
    const run = db
      .prepare<Pick<RunRow, 'lease_owner' | 'fencing_token'>>(
        'SELECT lease_owner, fencing_token FROM maintenance_run WHERE id = ?',
      )
      .get(runId);
    if (!run) throw new Error(`Maintenance run not found: ${runId}`);
    const ownsLease =
      state.runningId === runId &&
      state.leaseOwner === run.lease_owner &&
      state.fencingToken === run.fencing_token;
    if (!ownsLease) {
      db.prepare(
        `UPDATE maintenance_run
            SET status = 'failed', phase = 'lease_lost', finished_at = ?, error = ?
          WHERE id = ? AND status = 'running'`,
      ).run(
        now.toISOString(),
        'Completed after lease expiration; scheduler state untouched',
        runId,
      );
      return;
    }
    const counts = Object.fromEntries(
      result.phases.flatMap((phase) =>
        Object.entries(phase.counts ?? {}).map(([key, value]) => [`${phase.name}.${key}`, value]),
      ),
    );
    db.prepare(
      `UPDATE maintenance_run
          SET status = ?, phase = 'finished', finished_at = ?, summary = ?, error = ?, counts = ?
        WHERE id = ?`,
    ).run(
      result.status,
      now.toISOString(),
      redactText(result.summary).slice(0, 2000),
      result.status === 'failed' ? redactText(result.summary).slice(0, 1000) : null,
      JSON.stringify(counts),
      runId,
    );
    const daily = nextDailyRun(now, schedule.time, schedule.timezone);
    const failures = result.status === 'failed' ? state.failureCount + 1 : 0;
    const retry =
      result.status === 'failed' && failures < 3
        ? new Date(now.getTime() + 15 * 60_000).toISOString()
        : daily;
    db.prepare(
      `UPDATE scheduler_state
          SET running_id = NULL, lock_at = NULL, lease_owner = NULL, heartbeat_at = NULL,
              next_run_at = ?, failure_count = ?, updated_at = ?
        WHERE id = 1`,
    ).run(retry, failures, now.toISOString());
  });
}

export function beginMaintenanceRun(
  db: Db,
  _runner: MaintenanceRunner,
  options: { trigger: 'manual'; schedule: InstallationSchedule; now?: Date },
): MaintenanceRun {
  const now = options.now ?? new Date();
  const runId = withTx(db, () => {
    ensureSchedulerState(db, options.schedule, now);
    clearStaleLock(db, now, 2 * 60 * 60_000);
    const state = schedulerState(db);
    if (state.runningId) {
      throw new Error(`Maintenance run already active: ${state.runningId}`);
    }
    const id = `maint-${now.toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const owner = randomUUID();
    const fencingToken = state.fencingToken + 1;
    db.prepare(
      `INSERT INTO maintenance_run
         (id, trigger, status, phase, started_at, finished_at, summary, error, counts, lease_owner, fencing_token)
       VALUES (?, 'manual', 'running', 'starting', ?, NULL, NULL, NULL, '{}', ?, ?)`,
    ).run(id, now.toISOString(), owner, fencingToken);
    db.prepare(
      `UPDATE scheduler_state
          SET running_id = ?, lock_at = ?, lease_owner = ?, heartbeat_at = ?,
              fencing_token = ?, updated_at = ?
        WHERE id = 1`,
    ).run(id, now.toISOString(), owner, now.toISOString(), fencingToken, now.toISOString());
    return id;
  });
  return getMaintenanceRun(db, runId)!;
}

export async function executeMaintenanceRun(
  db: Db,
  runId: string,
  runner: MaintenanceRunner,
  options: {
    trigger: 'manual' | 'schedule';
    schedule: InstallationSchedule;
    now?: Date;
    heartbeatMs?: number;
  },
): Promise<MaintenanceRun> {
  const control: MaintenanceControl = {
    assertActive() {
      if (!heartbeatMaintenanceRun(db, runId, options.now ?? new Date())) {
        throw new Error('Maintenance lease expired; aborting remaining writes');
      }
    },
    assertFenced() {
      if (!maintenanceLeaseActive(db, runId)) {
        throw new Error('Maintenance lease expired; aborting remaining writes');
      }
    },
  };
  const heartbeat = setInterval(() => {
    try {
      heartbeatMaintenanceRun(db, runId);
    } catch {
      // checked on next phase boundary
    }
  }, options.heartbeatMs ?? 60_000);
  heartbeat.unref();
  try {
    const result = await runner.run(db, runId, control);
    finishMaintenanceRun(db, runId, result, options.schedule, options.now ?? new Date());
  } catch (error) {
    finishMaintenanceRun(
      db,
      runId,
      {
        status: 'failed',
        summary: error instanceof Error ? error.message : String(error),
        phases: [
          {
            name: 'maintenance',
            status: 'failed',
            summary: error instanceof Error ? error.message : String(error),
          },
        ],
      },
      options.schedule,
      options.now ?? new Date(),
    );
  } finally {
    clearInterval(heartbeat);
  }
  return getMaintenanceRun(db, runId)!;
}

export async function runMaintenanceWithLock(
  db: Db,
  runner: MaintenanceRunner,
  options: { trigger: 'manual'; schedule: InstallationSchedule; now?: Date },
): Promise<MaintenanceRun> {
  const run = beginMaintenanceRun(db, runner, options);
  return executeMaintenanceRun(db, run.id, runner, options);
}

export async function runDefaultMaintenance(
  db: Db,
  options: {
    control?: MaintenanceControl;
    queueBatch?: { summaries?: number; digests?: number };
    aiBatch?: { summaries?: number; digests?: number; topics?: number };
    aiTransports?: {
      summary?: LlmTransport;
      digest?: LlmTransport;
      topic?: LlmTransport;
    };
    refreshHistory?: () => Promise<HistoryRefreshResult>;
    selfHeal?: boolean;
  } = {},
): Promise<MaintenanceResult> {
  const phases: MaintenancePhase[] = [];
  options.control?.assertActive();
  const config = readInstallation().config;
  const roots = config ? config.projectRoots.filter((root) => existsSync(root)) : [];
  let projectKeys: string[] = [];

  if (config?.scanMode === 'upload-only') {
    phases.push({
      name: 'scan',
      status: 'skipped',
      summary: 'Instance configured as upload-only; local project roots not scanned',
    });
  } else if (roots.length === 0) {
    phases.push({
      name: 'scan',
      status: 'skipped',
      summary: 'No existing local projectRoots configured',
    });
  } else {
    const report = await fullScan(db, { roots, docs: true, activities: true });
    projectKeys = [...new Set(report.roots.flatMap((root) => root.projectKeys))];
    phases.push({
      name: 'scan',
      status: report.failures.length > 0 ? 'partial' : 'succeeded',
      summary: `${report.scanned} repo(s), ${report.sources} source(s), ${report.failures.length} failure(s)`,
      counts: {
        repos: report.scanned,
        sources: report.sources,
        failed: report.failures.length,
      },
    });
  }

  options.control?.assertActive();
  if (config?.scanMode === 'upload-only') {
    phases.push({
      name: 'history',
      status: 'skipped',
      summary: 'Instance configured as upload-only; local history index skipped',
    });
  } else {
    try {
      const refreshed = await (
        options.refreshHistory ?? (() => refreshHistory({ options: { mainDb: db } }))
      )();
      phases.push({
        name: 'history',
        status: refreshed.status === 'partial' ? 'partial' : 'succeeded',
        summary: `Discovered ${refreshed.filesDiscovered} transcript(s), updated ${refreshed.filesUpdated}`,
        counts: {
          discovered: refreshed.filesDiscovered,
          updated: refreshed.filesUpdated,
          sessions: refreshed.sessionsIndexed,
        },
      });
    } catch (error) {
      phases.push({
        name: 'history',
        status: 'partial',
        summary:
          error instanceof Error
            ? `History refresh warning: ${redactText(error.message)}`
            : 'History refresh warning',
      });
    }
  }

  options.control?.assertActive();
  const totalNonArchivedProjects =
    db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM project WHERE archived = 0').get()?.n ?? 0;
  // On multi-repo installations (>5 projects), restrict background AI digest/topic compilation
  // to pinned or recently active projects so cold repos don't burn millions of unused tokens.
  const activeKnowledgeKeys =
    totalNonArchivedProjects > 5 ? listActiveOrPinnedProjectKeys(db, 30) : undefined;
  const summaryBatch = Math.max(options.queueBatch?.summaries ?? 5000, 1);
  const digestBatch = Math.min(Math.max(options.queueBatch?.digests ?? 2000, 1), 2000);
  let summaries = 0;
  while (true) {
    const added = enqueueSummaryJobs(db, { limit: summaryBatch });
    summaries += added;
    if (added < summaryBatch) break;
    options.control?.assertActive();
  }
  let digests = 0;
  while (true) {
    const added = queueDocDigests(db, {
      limit: digestBatch,
      ...(activeKnowledgeKeys !== undefined ? { projectKeys: activeKnowledgeKeys } : {}),
    });
    digests += added;
    if (added < digestBatch) break;
    options.control?.assertActive();
  }
  const topicProposeKeys =
    activeKnowledgeKeys !== undefined
      ? projectKeys.filter((k) => activeKnowledgeKeys.includes(k))
      : projectKeys;
  const topics = topicProposeKeys.length
    ? autoProposeTopics(db, topicProposeKeys)
    : { projects: 0, topics: 0, created: 0, errors: [] };
  phases.push({
    name: 'queue',
    status: topics.errors.length ? 'partial' : 'succeeded',
    summary: `Queued ${summaries} summary job(s), ${digests} digest(s), ${topics.topics} topic(s)`,
    counts: {
      summaries,
      digests,
      topics: topics.topics,
      topicErrors: topics.errors.length,
    },
  });

  if (config?.ai.mode === 'openai-compatible' && !isUpstreamQuotaTripped(db)) {
    try {
      options.control?.assertActive();
      const ai = aiConfigOf(config.ai);
      if (!ai) throw new Error('Incomplete OpenAI-compatible AI configuration');
      recoverRunningSummaryJobs(db);
      recoverRunningDocDigests(db);
      const summaryTransport =
        options.aiTransports?.summary ??
        createAiTransport({
          ...ai,
          telemetry: { source: 'navmark_brain', feature: 'knowledge_summary' },
        });
      const digestTransport =
        options.aiTransports?.digest ??
        createAiTransport({
          ...ai,
          telemetry: { source: 'navmark_brain', feature: 'knowledge_digest' },
        });
      const topicTransport =
        options.aiTransports?.topic ??
        createAiTransport({
          ...ai,
          timeoutMs: 60_000,
          telemetry: { source: 'navmark_brain', feature: 'knowledge_topic' },
        });
      const summariesLimit = Math.max(options.aiBatch?.summaries ?? 20, 0);
      const digestsLimit = Math.max(options.aiBatch?.digests ?? 10, 0);
      const topicsLimit = Math.max(options.aiBatch?.topics ?? 15, 0);
      const sBatch =
        summariesLimit > 0
          ? await runSummaryJobs(db, {
              transport: summaryTransport,
              limit: summariesLimit,
              model: ai.model,
              ...(options.control?.assertFenced ? { assertFence: () => options.control!.assertFenced!() } : {}),
            })
          : { attempted: 0, succeeded: 0, failed: 0, results: [] };
      const dBatch =
        digestsLimit > 0
          ? await runDocDigests(db, {
              transport: digestTransport,
              limit: digestsLimit,
              model: ai.model,
              ...(options.control?.assertFenced ? { assertFence: () => options.control!.assertFenced!() } : {}),
            })
          : { attempted: 0, succeeded: 0, failed: 0, results: [] };
      options.control?.assertActive();
      const tBatch = await runTopicRecompiles(db, {
        transport: topicTransport,
        limit: topicsLimit,
        model: ai.model,
        ...(activeKnowledgeKeys !== undefined ? { projectKeys: activeKnowledgeKeys } : {}),
        ...(options.control?.assertFenced ? { assertFence: () => options.control!.assertFenced!() } : {}),
      });
      const failed = sBatch.failed + dBatch.failed + tBatch.failed;
      phases.push({
        name: 'ai',
        status: failed > 0 ? 'partial' : 'succeeded',
        summary: `Summaries ${sBatch.succeeded}/${sBatch.attempted}, digests ${dBatch.succeeded}/${dBatch.attempted}, topics ${tBatch.succeeded}/${tBatch.attempted}${tBatch.budgetExceeded ? ' (budget reached)' : ''}`,
        counts: {
          summarySucceeded: sBatch.succeeded,
          digestSucceeded: dBatch.succeeded,
          topicSucceeded: tBatch.succeeded,
          failed,
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('lease expired')) throw error;
      if (!(error instanceof TokenBudgetExceededError || error instanceof UpstreamQuotaExceededError)) {
        phases.push({
          name: 'ai',
          status: 'failed',
          summary: error instanceof Error ? redactText(error.message) : 'AI phase failed',
        });
      }
    }
  } else {
    phases.push({
      name: 'ai',
      status: 'skipped',
      summary: 'Zero-LLM mode active; deterministic FTS5 and topic outlines ready',
    });
  }

  if (options.selfHeal !== false) {
    try {
      options.control?.assertActive();
      const heal = await runSelfHealPatrol(
        db,
        { trigger: 'maintenance', allowEscalate: true },
        options.refreshHistory ? { refreshHistory: options.refreshHistory } : {},
      );
      phases.push({
        name: 'self_heal',
        status: heal.status === 'partial' ? 'partial' : 'succeeded',
        summary: heal.summary,
        counts: {
          detected: heal.detectedCount,
          autoFixed: heal.autoFixedCount,
          escalated: heal.escalatedCount,
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('lease expired')) throw error;
      phases.push({
        name: 'self_heal',
        status: 'partial',
        summary: error instanceof Error ? redactText(error.message) : 'Self-heal warning',
      });
    }
  }

  const failed = phases.filter((phase) => phase.status === 'failed').length;
  const partial = phases.some((phase) => phase.status === 'partial');
  return {
    status: failed ? 'failed' : partial ? 'partial' : 'succeeded',
    summary: phases.map((phase) => `${phase.name}:${phase.summary}`).join('; '),
    phases,
  };
}

export const defaultMaintenanceRunner: MaintenanceRunner = {
  run(db, _runId, control) {
    return runDefaultMaintenance(db, { ...(control ? { control } : {}) });
  },
};
