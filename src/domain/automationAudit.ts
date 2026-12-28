/**
 * Automation audit log, reversible step undo engine, dual-ledger token accounting,
 * and human tuning policy notes (`automation_run`, `automation_step`, `ai_usage_log`, `tuning_note`).
 */

import { randomUUID } from 'node:crypto';

import { readMeta, withTx, writeMeta, type Db } from '../db/index.js';
import {
  upstreamCooldownKey,
  type AiBudgetCheck,
  type AiTelemetryRecord,
  type AiTelemetrySink,
  type AiUpstreamCooldownHit,
  type AiUsageSource,
} from './aiProvider.js';
import { recordImplicitNegativeSample } from './correctionLoop.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { DEFAULT_EVAL_DAILY_TOKEN_LIMIT, readInstallation } from './installation.js';
import { enqueueOutboxSafe } from './outbox.js';
import { redactText } from './projectKey.js';
import type { AutomationEvidence, DualTokenSummary, ItemStatus } from './types.js';

export const DEFAULT_DAILY_TOKEN_LIMIT = 2_000_000;
export const DAILY_TOKEN_LIMIT_META_KEY = 'daily_token_limit';
export const DEFAULT_DAILY_AGENT_TOKEN_LIMIT = 10_000_000;
export const DAILY_AGENT_TOKEN_LIMIT_META_KEY = 'daily_agent_token_limit';
export const EVAL_DAILY_TOKEN_LIMIT_META_KEY = 'eval_daily_token_limit';
export const SESSION_EVAL_FEATURE = 'session_eval';

export const AUTOMATION_STEP_STAGES = [
  'fetch',
  'analyze',
  'decide',
  'dispatch',
  'undo',
  'guard',
] as const;
export type AutomationStepStage = (typeof AUTOMATION_STEP_STAGES)[number];
export type AutomationStepStageFilter = AutomationStepStage | 'all';

import { TUNING_CATEGORIES, type TuningCategory } from './types.js';
export { TUNING_CATEGORIES, type TuningCategory };

export const TUNING_PRIORITIES = ['high', 'normal', 'low'] as const;
export type TuningPriority = (typeof TUNING_PRIORITIES)[number];
export type TuningPriorityInput = TuningPriority | 'medium';

export function isValidTuningPriority(raw: unknown): raw is TuningPriorityInput {
  return (
    raw === 'medium' ||
    (typeof raw === 'string' && (TUNING_PRIORITIES as readonly string[]).includes(raw))
  );
}

export function normalizeTuningPriority(raw: unknown): TuningPriority {
  if (raw === 'medium') return 'normal';
  if (typeof raw === 'string' && (TUNING_PRIORITIES as readonly string[]).includes(raw)) {
    return raw as TuningPriority;
  }
  return 'normal';
}

export const TUNING_STATUSES = ['open', 'answered', 'applied', 'dismissed'] as const;
export type TuningStatus = (typeof TUNING_STATUSES)[number];

export interface AutomationRunRecord {
  id: string;
  module: string;
  triggerSource: string;
  title: string;
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'circuit_broken';
  summary: string | null;
  fetchedCount: number;
  decidedCount: number;
  dispatchedCount: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  errorText: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface AutomationStepRecord {
  id: number;
  runId: string | null;
  stage: AutomationStepStage;
  module: string;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  title: string;
  reason: string | null;
  inputSummary: string | null;
  outputJson: unknown;
  evidence: AutomationEvidence[];
  canUndo: boolean;
  undoneAt: string | null;
  undoneReason: string | null;
  model: string | null;
  totalTokens: number;
  durationMs: number | null;
  status: 'ok' | 'skipped' | 'warning' | 'failed';
  createdAt: string;
}

export interface TuningNoteRecord {
  id: number;
  slug: string | null;
  category: TuningCategory;
  module: string;
  priority: TuningPriority;
  title: string;
  contextText: string;
  question: string;
  suggestedOptions: string[];
  evidence: AutomationEvidence[];
  status: TuningStatus;
  userAnswer: string | null;
  injectToAi: boolean;
  answeredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function startOfLocalDayIso(now = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function getDailyTokenLimit(db: Db): number {
  const raw =
    readMeta(db, DAILY_TOKEN_LIMIT_META_KEY) ?? readMeta(db, 'automation_daily_token_limit');
  if (raw === null) return DEFAULT_DAILY_TOKEN_LIMIT;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return DEFAULT_DAILY_TOKEN_LIMIT;
  return parsed;
}

export function setDailyTokenLimit(db: Db, limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new ValidationError('Daily token limit must be a non-negative integer');
  }
  writeMeta(db, DAILY_TOKEN_LIMIT_META_KEY, String(limit));
  return limit;
}

export function todayBrainTokensUsed(db: Db, now = new Date()): number {
  const since = startOfLocalDayIso(now);
  const row = db
    .prepare<{ used: number }>(
      `SELECT COALESCE(SUM(total_tokens), 0) AS used
         FROM ai_usage_log
        WHERE source IN ('navmark_brain', 'plugin')
          AND feature <> 'session_eval'
          AND status = 'ok'
          AND created_at >= ?`,
    )
    .get(since);
  return Number(row?.used ?? 0);
}

export function getEvalDailyTokenLimit(db: Db): number {
  const raw = readMeta(db, EVAL_DAILY_TOKEN_LIMIT_META_KEY);
  if (raw !== null) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  const fromConfig = readInstallation().config?.eval?.dailyTokenLimit;
  if (typeof fromConfig === 'number' && Number.isSafeInteger(fromConfig) && fromConfig >= 0) {
    return fromConfig;
  }
  return DEFAULT_EVAL_DAILY_TOKEN_LIMIT;
}

export function setEvalDailyTokenLimit(db: Db, limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new ValidationError('Daily session_eval token limit must be a non-negative integer');
  }
  writeMeta(db, EVAL_DAILY_TOKEN_LIMIT_META_KEY, String(limit));
  return limit;
}

export function todayEvalTokensUsed(db: Db, now = new Date()): number {
  const since = startOfLocalDayIso(now);
  const row = db
    .prepare<{ used: number }>(
      `SELECT COALESCE(SUM(total_tokens), 0) AS used
         FROM ai_usage_log
        WHERE feature = 'session_eval'
          AND status = 'ok'
          AND created_at >= ?`,
    )
    .get(since);
  return Number(row?.used ?? 0);
}

export function getDailyAgentTokenLimit(db: Db): number {
  const raw =
    readMeta(db, DAILY_AGENT_TOKEN_LIMIT_META_KEY) ??
    readMeta(db, 'agent_runtime_daily_token_limit');
  if (raw === null) return DEFAULT_DAILY_AGENT_TOKEN_LIMIT;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return DEFAULT_DAILY_AGENT_TOKEN_LIMIT;
  return parsed;
}

export function setDailyAgentTokenLimit(db: Db, limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new ValidationError('Daily agent token limit must be a non-negative integer');
  }
  writeMeta(db, DAILY_AGENT_TOKEN_LIMIT_META_KEY, String(limit));
  return limit;
}

export function todayAgentTokensUsed(db: Db, now = new Date()): { used: number; estimated: boolean } {
  const since = startOfLocalDayIso(now);
  const row = db
    .prepare<{ used: number; est: number }>(
      `SELECT COALESCE(SUM(total_tokens), 0) AS used, COALESCE(MAX(estimated), 0) AS est
         FROM ai_usage_log
        WHERE source = 'agent_runtime' AND status = 'ok' AND created_at >= ?`,
    )
    .get(since);
  return {
    used: Number(row?.used ?? 0),
    estimated: Number(row?.est ?? 0) === 1,
  };
}

export function isDailyTokenBudgetExceeded(
  db: Db,
  source: AiUsageSource = 'navmark_brain',
  now = new Date(),
): boolean {
  if (source === 'agent_runtime') {
    const limit = getDailyAgentTokenLimit(db);
    return limit > 0 && todayAgentTokensUsed(db, now).used >= limit;
  }
  const limit = getDailyTokenLimit(db);
  return limit > 0 && todayBrainTokensUsed(db, now) >= limit;
}

export function getDualTokenSummary(db: Db, now = new Date()): DualTokenSummary {
  const brainLimit = getDailyTokenLimit(db);
  const brainUsed = todayBrainTokensUsed(db, now);
  const agentLimit = getDailyAgentTokenLimit(db);
  const agent = todayAgentTokensUsed(db, now);
  const evalLimit = getEvalDailyTokenLimit(db);
  const evalUsed = todayEvalTokensUsed(db, now);
  return {
    brain: {
      todayUsed: brainUsed,
      dailyLimit: brainLimit,
      pct: brainLimit > 0 ? Number(((brainUsed / brainLimit) * 100).toFixed(1)) : null,
      circuitBroken: brainLimit > 0 && brainUsed >= brainLimit,
    },
    agentRuntime: {
      todayUsed: agent.used,
      dailyAutoLimit: agentLimit,
      pct: agentLimit > 0 ? Number(((agent.used / agentLimit) * 100).toFixed(1)) : null,
      estimated: agent.estimated,
      autoCircuitBroken: agentLimit > 0 && agent.used >= agentLimit,
    },
    sessionEval: {
      todayUsed: evalUsed,
      dailyLimit: evalLimit,
      pct: evalLimit > 0 ? Number(((evalUsed / evalLimit) * 100).toFixed(1)) : null,
      circuitBroken: evalLimit > 0 && evalUsed >= evalLimit,
    },
  };
}

export function recordAgentRuntimeUsage(
  db: Db,
  input: {
    sessionId: string;
    turnNumber: number;
    runtimePlugin: string;
    model?: string | null;
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    totalTokens?: number;
    estimated?: boolean;
    runId?: string | null;
  },
): boolean {
  const dedupKey = `runtime:${input.runtimePlugin}:${input.sessionId}:turn:${input.turnNumber}`;
  const prompt = Math.max(0, Math.round(input.promptTokens));
  const completion = Math.max(0, Math.round(input.completionTokens));
  const cached = Math.max(0, Math.round(input.cachedTokens ?? 0));
  const total = Math.max(prompt + completion, Math.round(input.totalTokens ?? prompt + completion));
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO ai_usage_log (
         run_id, step_id, source, feature, model,
         prompt_tokens, completion_tokens, cached_tokens, total_tokens,
         estimated, latency_ms, status, error_text, target_ref, dedup_key, created_at
       ) VALUES (?, NULL, 'agent_runtime', ?, ?, ?, ?, ?, ?, ?, NULL, 'ok', NULL, ?, ?, ?)`,
    )
    .run(
      input.runId ?? null,
      `runtime:${input.runtimePlugin}`,
      input.model ?? 'agent-runtime',
      prompt,
      completion,
      cached,
      total,
      input.estimated ? 1 : 0,
      input.sessionId,
      dedupKey,
      nowIso(),
    );
  return info.changes > 0;
}

export function recoverStaleAutomationRuns(db: Db): number {
  const now = nowIso();
  const info = db
    .prepare(
      `UPDATE automation_run
          SET status = 'partial',
              summary = COALESCE(summary, 'Recovered after server restart'),
              finished_at = ?
        WHERE status = 'running'`,
    )
    .run(now);
  return info.changes;
}

export function compactNoisyAutomationLogs(db: Db, retainDays = 30): number {
  const cutoff = new Date(Date.now() - retainDays * 24 * 60 * 60 * 1000).toISOString();
  const info = db
    .prepare(
      `DELETE FROM automation_run
        WHERE status = 'succeeded'
          AND decided_count = 0
          AND dispatched_count = 0
          AND started_at < ?`,
    )
    .run(cutoff);
  return info.changes;
}

const LOW_PRIORITY_BACKGROUND_FEATURES = new Set([
  'knowledge_topic',
  'knowledge_digest',
  'knowledge_summary',
  'board_lifecycle',
  'board_workstream',
  'experience_distill',
  'experience_rules',
]);

const UPSTREAM_QUOTA_COOLDOWNS_META_KEY = 'upstream_quota_cooldowns_json';

interface StoredUpstreamCooldownEntry {
  untilIso: string;
  reason: string;
}

function readStoredUpstreamCooldowns(
  db: Db,
  nowMs = Date.now(),
): Record<string, StoredUpstreamCooldownEntry> {
  const raw = readMeta(db, UPSTREAM_QUOTA_COOLDOWNS_META_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const active: Record<string, StoredUpstreamCooldownEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const rec = v as { untilIso?: unknown; reason?: unknown };
      if (typeof rec.untilIso !== 'string') continue;
      const ts = Date.parse(rec.untilIso);
      if (Number.isFinite(ts) && ts > nowMs) {
        active[k] = {
          untilIso: rec.untilIso,
          reason: typeof rec.reason === 'string' ? rec.reason : 'Upstream quota exhausted',
        };
      }
    }
    return active;
  } catch {
    return {};
  }
}

export function getActiveUpstreamQuotaCooldown(
  db: Db,
  baseUrl: string,
  model: string,
  nowMs = Date.now(),
): AiUpstreamCooldownHit | null {
  const map = readStoredUpstreamCooldowns(db, nowMs);
  const hit = map[upstreamCooldownKey(baseUrl, model)];
  if (!hit) return null;
  return { blocked: true, untilIso: hit.untilIso, reason: hit.reason };
}

export function isUpstreamQuotaTripped(
  db: Db,
  params: { baseUrl?: string; model?: string; nowMs?: number } = {},
): boolean {
  const map = readStoredUpstreamCooldowns(db, params.nowMs ?? Date.now());
  if (params.baseUrl && params.model) {
    return Boolean(map[upstreamCooldownKey(params.baseUrl, params.model)]);
  }
  if (params.baseUrl) {
    const prefix = `${params.baseUrl.trim().replace(/\/+$/, '').toLowerCase()}::`;
    return Object.keys(map).some((k) => k.startsWith(prefix));
  }
  return Object.keys(map).length > 0;
}

export function tripStoredUpstreamQuotaCooldown(
  db: Db,
  input: { baseUrl: string; model: string; untilIso: string; reason: string },
): void {
  const nowMs = Date.now();
  const untilMs = Date.parse(input.untilIso);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return;
  const active = readStoredUpstreamCooldowns(db, nowMs);
  const key = upstreamCooldownKey(input.baseUrl, input.model);
  const alreadyTripped = Boolean(active[key]);
  const cleanReason = redactText(input.reason).slice(0, 240);
  active[key] = {
    untilIso: input.untilIso,
    reason: cleanReason,
  };
  writeMeta(db, UPSTREAM_QUOTA_COOLDOWNS_META_KEY, JSON.stringify(active));
  if (!alreadyTripped) {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    enqueueOutboxSafe(db, {
      dedupKey: `upstream_quota:${key}:${day}`,
      tier: 'L2',
      category: 'patrol_alert',
      title: `AI 网关配额已触发熔断 (${input.model})`,
      body: `后台 AI 请求命中上游配额上限，已自动休眠至 ${input.untilIso}。原因：${cleanReason}`,
      drilldownRef: 'system',
      topicFingerprint: `upstream_quota:${key}`,
    });
  }
}

export function clearUpstreamQuotaCooldowns(db: Db): void {
  writeMeta(db, UPSTREAM_QUOTA_COOLDOWNS_META_KEY, '{}');
}

export function createDatabaseTelemetrySink(db: Db): AiTelemetrySink {
  return {
    checkUpstreamCooldown(baseUrl: string, model: string): AiUpstreamCooldownHit | null {
      try {
        return getActiveUpstreamQuotaCooldown(db, baseUrl, model);
      } catch {
        return null;
      }
    },
    tripUpstreamCooldown(input): void {
      try {
        tripStoredUpstreamQuotaCooldown(db, input);
      } catch {
        // ignore minimal test schemas without schema_meta
      }
    },
    checkBudget(feature: string, source: AiUsageSource): AiBudgetCheck {
      // Physically isolated daily token budget bucket for blind session evaluation
      if (feature === SESSION_EVAL_FEATURE) {
        const evalLimit = getEvalDailyTokenLimit(db);
        const evalUsed = todayEvalTokensUsed(db);
        if (evalLimit === 0) {
          return { allowed: true, used: evalUsed, limit: 0 };
        }
        return { allowed: evalUsed < evalLimit, used: evalUsed, limit: evalLimit };
      }
      if (source !== 'navmark_brain' && source !== 'plugin') {
        return { allowed: true, used: 0, limit: 0 };
      }
      const limit = getDailyTokenLimit(db);
      const used = todayBrainTokensUsed(db);
      if (limit === 0) {
        return { allowed: true, used, limit: 0 };
      }
      // Reserve 20% of daily Brain budget so low-priority background patrols/compilation
      // never starve real-time inbox triage or foreground user requests.
      const effectiveLimit = LOW_PRIORITY_BACKGROUND_FEATURES.has(feature)
        ? Math.max(1, Math.floor(limit * 0.8))
        : limit;
      return { allowed: used < effectiveLimit, used, limit: effectiveLimit };
    },
    record(entry: AiTelemetryRecord): void {
      db.prepare(
        `INSERT INTO ai_usage_log (
           run_id, step_id, source, feature, model,
           prompt_tokens, completion_tokens, cached_tokens, total_tokens,
           estimated, latency_ms, status, error_text, target_ref, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.runId,
        entry.stepId,
        entry.source,
        entry.feature,
        entry.model,
        entry.promptTokens,
        entry.completionTokens,
        entry.cachedTokens,
        entry.totalTokens,
        entry.estimated ? 1 : 0,
        entry.latencyMs,
        entry.status,
        entry.errorText,
        entry.targetRef,
        nowIso(),
      );
    },
  };
}

export const createDbAiTelemetrySink = createDatabaseTelemetrySink;

export function startAutomationRun(
  db: Db,
  input: { module: string; triggerSource: string; title: string; id?: string },
): string {
  const id = input.id ?? `run_${Date.now()}_${randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO automation_run (id, module, trigger_source, title, status, started_at)
     VALUES (?, ?, ?, ?, 'running', ?)`,
  ).run(id, input.module, input.triggerSource, redactText(input.title).slice(0, 200), nowIso());
  return id;
}

export function finishAutomationRun(
  db: Db,
  runId: string,
  patch: {
    status: AutomationRunRecord['status'];
    summary?: string | null;
    fetchedCount?: number;
    decidedCount?: number;
    dispatchedCount?: number;
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
    totalTokens?: number;
    errorText?: string | null;
  },
): void {
  db.prepare(
    `UPDATE automation_run
        SET status = ?,
            summary = ?,
            fetched_count = COALESCE(?, fetched_count),
            decided_count = COALESCE(?, decided_count),
            dispatched_count = COALESCE(?, dispatched_count),
            prompt_tokens = COALESCE(?, prompt_tokens),
            completion_tokens = COALESCE(?, completion_tokens),
            cached_tokens = COALESCE(?, cached_tokens),
            total_tokens = COALESCE(?, total_tokens),
            error_text = ?,
            finished_at = ?
      WHERE id = ?`,
  ).run(
    patch.status,
    patch.summary ? redactText(patch.summary).slice(0, 1000) : null,
    patch.fetchedCount ?? null,
    patch.decidedCount ?? null,
    patch.dispatchedCount ?? null,
    patch.promptTokens ?? null,
    patch.completionTokens ?? null,
    patch.cachedTokens ?? null,
    patch.totalTokens ?? null,
    patch.errorText ? redactText(patch.errorText).slice(0, 1000) : null,
    nowIso(),
    runId,
  );
}

export function recordAutomationStep(
  db: Db,
  input: {
    runId?: string | null;
    stage: AutomationStepStage;
    module: string;
    action: string;
    targetKind?: string | null;
    targetId?: string | null;
    title: string;
    reason?: string | null;
    inputSummary?: string | null;
    outputJson?: unknown;
    evidence?: AutomationEvidence[];
    undoPayload?: Record<string, unknown> | null;
    model?: string | null;
    totalTokens?: number;
    durationMs?: number | null;
    status?: 'ok' | 'skipped' | 'warning' | 'failed';
  },
): { id: number } {
  const res = db
    .prepare(
      `INSERT INTO automation_step (
         run_id, stage, module, action, target_kind, target_id,
         title, reason, input_summary, output_json, evidence_json, undo_payload_json,
         model, total_tokens, duration_ms, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.runId ?? null,
      input.stage,
      input.module,
      input.action,
      input.targetKind ?? null,
      input.targetId ?? null,
      redactText(input.title).slice(0, 240),
      input.reason ? redactText(input.reason).slice(0, 1000) : null,
      input.inputSummary ? redactText(input.inputSummary).slice(0, 1000) : null,
      input.outputJson !== undefined ? JSON.stringify(input.outputJson) : null,
      JSON.stringify(input.evidence ?? []),
      input.undoPayload ? JSON.stringify(input.undoPayload) : null,
      input.model ?? null,
      input.totalTokens ?? 0,
      input.durationMs ?? null,
      input.status ?? 'ok',
      nowIso(),
    );
  return { id: Number(res.lastInsertRowid) };
}

export function hasAutomationStepForTarget(
  db: Db,
  params: { module?: string; action: string; targetId: string },
): boolean {
  const row = params.module
    ? db
        .prepare<{ ok: number }>(
          `SELECT 1 AS ok FROM automation_step
            WHERE module = ? AND action = ? AND target_id = ? AND status = 'ok' AND undone_at IS NULL
            LIMIT 1`,
        )
        .get(params.module, params.action, params.targetId)
    : db
        .prepare<{ ok: number }>(
          `SELECT 1 AS ok FROM automation_step
            WHERE action = ? AND target_id = ? AND status = 'ok' AND undone_at IS NULL
            LIMIT 1`,
        )
        .get(params.action, params.targetId);
  return Boolean(row);
}

function parseJsonOr<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function listAutomationRuns(
  db: Db,
  opts: { module?: string; limit?: number } = {},
): AutomationRunRecord[] {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
  const rows = opts.module
    ? db
        .prepare<Record<string, unknown>>(
          'SELECT * FROM automation_run WHERE module = ? ORDER BY started_at DESC, id DESC LIMIT ?',
        )
        .all(opts.module, limit)
    : db
        .prepare<Record<string, unknown>>(
          'SELECT * FROM automation_run ORDER BY started_at DESC, id DESC LIMIT ?',
        )
        .all(limit);

  return rows.map((r) => ({
    id: String(r.id),
    module: String(r.module),
    triggerSource: String(r.trigger_source),
    title: String(r.title),
    status: r.status as AutomationRunRecord['status'],
    summary: r.summary === null ? null : String(r.summary),
    fetchedCount: Number(r.fetched_count ?? 0),
    decidedCount: Number(r.decided_count ?? 0),
    dispatchedCount: Number(r.dispatched_count ?? 0),
    promptTokens: Number(r.prompt_tokens ?? 0),
    completionTokens: Number(r.completion_tokens ?? 0),
    cachedTokens: Number(r.cached_tokens ?? 0),
    totalTokens: Number(r.total_tokens ?? 0),
    errorText: r.error_text === null ? null : String(r.error_text),
    startedAt: String(r.started_at),
    finishedAt: r.finished_at === null ? null : String(r.finished_at),
  }));
}

export function listAutomationSteps(
  db: Db,
  opts: {
    module?: string;
    stage?: AutomationStepStageFilter;
    runId?: string;
    q?: string;
    days?: number;
    limit?: number;
  } = {},
): AutomationStepRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.module && opts.module !== 'all') {
    clauses.push('module = ?');
    params.push(opts.module);
  }
  if (opts.stage && opts.stage !== 'all') {
    clauses.push('stage = ?');
    params.push(opts.stage);
  }
  if (opts.runId) {
    clauses.push('run_id = ?');
    params.push(opts.runId);
  }
  if (opts.q?.trim()) {
    const escaped = `%${opts.q.trim().toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    clauses.push(
      "(lower(title) LIKE ? ESCAPE '\\' OR lower(COALESCE(reason, '')) LIKE ? ESCAPE '\\' OR lower(action) LIKE ? ESCAPE '\\' OR lower(module) LIKE ? ESCAPE '\\' OR lower(COALESCE(target_id, '')) LIKE ? ESCAPE '\\')",
    );
    params.push(escaped, escaped, escaped, escaped, escaped);
  }
  if (opts.days) {
    const since = new Date(Date.now() - opts.days * 24 * 60 * 60 * 1000).toISOString();
    clauses.push('created_at >= ?');
    params.push(since);
  }
  const limit = Math.min(Math.max(opts.limit ?? 60, 1), 500);
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM automation_step ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit);

  return rows.map((r) => ({
    id: Number(r.id),
    runId: r.run_id === null ? null : String(r.run_id),
    stage: r.stage as AutomationStepStage,
    module: String(r.module),
    action: String(r.action),
    targetKind: r.target_kind === null ? null : String(r.target_kind),
    targetId: r.target_id === null ? null : String(r.target_id),
    title: String(r.title),
    reason: r.reason === null ? null : String(r.reason),
    inputSummary: r.input_summary === null ? null : String(r.input_summary),
    outputJson: parseJsonOr<unknown>(r.output_json as string | null, null),
    evidence: parseJsonOr<AutomationEvidence[]>(r.evidence_json as string | null, []),
    canUndo: Boolean(r.undo_payload_json) && r.undone_at === null && r.status === 'ok',
    undoneAt: r.undone_at === null ? null : String(r.undone_at),
    undoneReason: r.undone_reason === null ? null : String(r.undone_reason),
    model: r.model === null ? null : String(r.model),
    totalTokens: Number(r.total_tokens ?? 0),
    durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
    status: r.status as AutomationStepRecord['status'],
    createdAt: String(r.created_at),
  }));
}

export function undoAutomationStep(
  db: Db,
  stepId: number,
  options: { reason?: string } = {},
): { step: AutomationStepRecord; negativeSampleId: number | null } {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM automation_step WHERE id = ?')
    .get(stepId);
  if (!row) throw new NotFoundError(`Automation step #${stepId} does not exist`);
  if (row.undone_at !== null) throw new ValidationError(`Automation step #${stepId} was already undone`);
  if (!row.undo_payload_json) throw new ValidationError(`Automation step #${stepId} is not reversible`);

  const payload = parseJsonOr<Record<string, unknown>>(row.undo_payload_json as string, {});
  const now = nowIso();
  const reason = options.reason?.trim()
    ? redactText(options.reason.trim()).slice(0, 300)
    : 'Manually undone by user';

  let negId: number | null = null;

  withTx(db, () => {
    const kind = String(payload.kind ?? '');
    if (kind === 'item_status' && typeof payload.itemId === 'string' && typeof payload.previousStatus === 'string') {
      const prevStatus = payload.previousStatus as ItemStatus;
      db.prepare('UPDATE item SET status = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
        prevStatus,
        now,
        payload.itemId,
      );
      db.prepare(
        `UPDATE lifecycle_proposal SET state = 'dismissed', resolved_at = ? WHERE step_id = ?`,
      ).run(now, stepId);
    } else if (kind === 'inbox_status' && typeof payload.eventId === 'string') {
      const prevHandling = typeof payload.previousStatus === 'string' ? payload.previousStatus : 'pending';
      db.prepare(
        'UPDATE inbox_event SET handling_status = ?, handling_reason = ?, updated_at = ? WHERE id = ?',
      ).run(prevHandling, `Undone: ${reason}`, now, payload.eventId);
    } else if (kind === 'rule_status' && typeof payload.ruleId === 'number') {
      const prevRuleStatus = typeof payload.previousRuleStatus === 'string' ? payload.previousRuleStatus : 'candidate';
      db.prepare('UPDATE rule SET status = ?, negative_fingerprint = NULL, updated_at = ? WHERE id = ?').run(
        prevRuleStatus,
        now,
        payload.ruleId,
      );
    } else if (kind === 'workstream_group' && typeof payload.workstreamId === 'string') {
      db.prepare(`UPDATE workstream SET status = 'archived', updated_at = ? WHERE id = ?`).run(
        now,
        payload.workstreamId,
      );
    }

    db.prepare('UPDATE automation_step SET undone_at = ?, undone_reason = ? WHERE id = ?').run(
      now,
      reason,
      stepId,
    );

    recordAutomationStep(db, {
      runId: row.run_id === null ? null : String(row.run_id),
      stage: 'undo',
      module: String(row.module),
      action: `undo:${String(row.action)}`,
      targetKind: row.target_kind === null ? null : String(row.target_kind),
      targetId: row.target_id === null ? null : String(row.target_id),
      title: `Undid step #${stepId}: ${String(row.title).slice(0, 120)}`,
      reason,
      status: 'ok',
    });

    const modRaw = String(row.module);
    const negModule =
      modRaw === 'inbox_triage' || modRaw === 'inbox'
        ? 'inbox'
        : modRaw === 'board_lifecycle'
          ? 'board_lifecycle'
          : modRaw === 'board_workstream'
            ? 'board_workstream'
            : modRaw === 'experience'
              ? 'experience'
              : 'agent_execution';

    const sample = recordImplicitNegativeSample(db, {
      module: negModule,
      projectKey: typeof payload.projectKey === 'string' ? payload.projectKey : null,
      sourceKind: 'step_undo',
      sourceRef: `step:${stepId}`,
      targetKind: String(row.target_kind ?? 'unknown'),
      targetId: String(row.target_id ?? stepId),
      aiWrongAction: String(row.action),
      humanRightAction: `undo:${reason}`,
      signalDigest: typeof payload.signalDigest === 'string' ? payload.signalDigest : null,
      contextSnapshot: payload,
      counterExample: `Undid ${String(row.action)} on ${String(row.target_id ?? '')}: ${reason}`,
    });
    negId = sample.id;
  });

  const updated = listAutomationSteps(db, { limit: 200 }).find((s) => s.id === stepId)!;
  return { step: updated, negativeSampleId: negId };
}

export function getAutomationOverview(
  db: Db,
  nowOrOpts: Date | { days?: number; now?: Date } = new Date(),
): {
  windowDays: number;
  dailyTokenLimit: number;
  todayTokensUsed: number;
  circuitBroken: boolean;
  runsToday: number;
  openTuningNotes: number;
  byFeature: Array<{ feature: string; source: string; calls: number; tokens: number }>;
} {
  const isDate = nowOrOpts instanceof Date;
  const now = isDate ? nowOrOpts : (nowOrOpts.now ?? new Date());
  const rawDays =
    !isDate && typeof nowOrOpts.days === 'number' && Number.isFinite(nowOrOpts.days)
      ? Math.round(nowOrOpts.days)
      : 1;
  const windowDays = Math.min(Math.max(rawDays, 1), 90);
  const todaySince = startOfLocalDayIso(now);
  const featureSince =
    windowDays <= 1
      ? todaySince
      : new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const dailyTokenLimit = getDailyTokenLimit(db);
  const todayTokensUsed = todayBrainTokensUsed(db, now);
  const runsToday =
    db
      .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM automation_run WHERE started_at >= ?')
      .get(todaySince)?.n ?? 0;
  const openTuningNotes =
    db
      .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM tuning_note WHERE status = 'open'")
      .get()?.n ?? 0;
  const byFeature = db
    .prepare<{ feature: string; source: string; calls: number; tokens: number }>(
      `SELECT feature, source, COUNT(*) AS calls, COALESCE(SUM(total_tokens), 0) AS tokens
         FROM ai_usage_log
        WHERE created_at >= ?
        GROUP BY feature, source
        ORDER BY tokens DESC`,
    )
    .all(featureSince);

  return {
    windowDays,
    dailyTokenLimit,
    todayTokensUsed,
    circuitBroken: dailyTokenLimit > 0 && todayTokensUsed >= dailyTokenLimit,
    runsToday,
    openTuningNotes,
    byFeature,
  };
}

function mapTuningRow(row: Record<string, unknown>): TuningNoteRecord {
  return {
    id: Number(row.id),
    slug: row.slug === null ? null : String(row.slug),
    category: row.category as TuningCategory,
    module: String(row.module),
    priority: row.priority as TuningPriority,
    title: String(row.title),
    contextText: String(row.context_text),
    question: String(row.question),
    suggestedOptions: parseJsonOr<string[]>(row.suggested_options_json as string | null, []),
    evidence: parseJsonOr<AutomationEvidence[]>(row.evidence_json as string | null, []),
    status: row.status as TuningStatus,
    userAnswer: row.user_answer === null ? null : String(row.user_answer),
    injectToAi: Number(row.inject_to_ai ?? 1) === 1,
    answeredAt: row.answered_at === null ? null : String(row.answered_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listTuningNotes(
  db: Db,
  opts: {
    status?: TuningStatus | 'all';
    category?: TuningCategory | 'all';
    module?: string;
    limit?: number;
  } = {},
): TuningNoteRecord[] {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.status && opts.status !== 'all') {
    clauses.push('status = ?');
    params.push(opts.status);
  }
  if (opts.category && opts.category !== 'all') {
    clauses.push('category = ?');
    params.push(opts.category);
  }
  if (opts.module && opts.module !== 'all') {
    clauses.push('module = ?');
    params.push(opts.module);
  }
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const orderClause =
    !opts.status || opts.status === 'all'
      ? "ORDER BY status = 'open' DESC, updated_at DESC, id DESC"
      : 'ORDER BY updated_at DESC, id DESC';
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM tuning_note ${whereClause} ${orderClause} LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapTuningRow);
}

export function createTuningNote(
  db: Db,
  input: {
    slug?: string | null;
    category: TuningCategory;
    module: string;
    priority?: TuningPriorityInput;
    title: string;
    contextText: string;
    question: string;
    suggestedOptions?: string[];
    evidence?: AutomationEvidence[];
    injectToAi?: boolean;
  },
): TuningNoteRecord {
  if (!(TUNING_CATEGORIES as readonly string[]).includes(input.category)) {
    throw new ValidationError(`Invalid tuning category: ${input.category}`);
  }
  if (input.priority !== undefined && !isValidTuningPriority(input.priority)) {
    throw new ValidationError(`Invalid tuning priority: ${String(input.priority)}`);
  }
  const priority: TuningPriority = normalizeTuningPriority(input.priority);
  const now = nowIso();

  if (input.slug) {
    const existing = db
      .prepare<Record<string, unknown>>('SELECT * FROM tuning_note WHERE slug = ?')
      .get(input.slug);
    if (existing) return mapTuningRow(existing);
  }

  const res = db
    .prepare(
      `INSERT INTO tuning_note (
         slug, category, module, priority, title, context_text, question,
         suggested_options_json, evidence_json, status, inject_to_ai, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    )
    .run(
      input.slug ?? null,
      input.category,
      input.module.trim() || 'general',
      priority,
      redactText(input.title.trim()).slice(0, 200),
      redactText(input.contextText.trim()).slice(0, 2000),
      redactText(input.question.trim()).slice(0, 1000),
      JSON.stringify(input.suggestedOptions ?? []),
      JSON.stringify(input.evidence ?? []),
      input.injectToAi === false ? 0 : 1,
      now,
      now,
    );
  const created = db
    .prepare<Record<string, unknown>>('SELECT * FROM tuning_note WHERE id = ?')
    .get(Number(res.lastInsertRowid))!;
  return mapTuningRow(created);
}

export function answerTuningNote(
  db: Db,
  id: number,
  answer: string,
  opts: { injectToAi?: boolean; status?: 'answered' | 'applied' } = {},
): TuningNoteRecord {
  const row = db.prepare<Record<string, unknown>>('SELECT * FROM tuning_note WHERE id = ?').get(id);
  if (!row) throw new NotFoundError(`Tuning note #${id} does not exist`);
  const clean = redactText(answer.trim()).slice(0, 2000);
  if (!clean) throw new ValidationError('Answer cannot be empty');
  const nextStatus: TuningStatus = opts.status === 'applied' ? 'applied' : 'answered';
  const now = nowIso();
  db.prepare(
    `UPDATE tuning_note
        SET user_answer = ?,
            status = ?,
            inject_to_ai = COALESCE(?, inject_to_ai),
            answered_at = ?,
            updated_at = ?
      WHERE id = ?`,
  ).run(
    clean,
    nextStatus,
    opts.injectToAi === undefined ? null : opts.injectToAi ? 1 : 0,
    now,
    now,
    id,
  );
  return mapTuningRow(
    db.prepare<Record<string, unknown>>('SELECT * FROM tuning_note WHERE id = ?').get(id)!,
  );
}

export function updateTuningNote(
  db: Db,
  id: number,
  patch: { status?: TuningStatus; injectToAi?: boolean; userAnswer?: string | null },
): TuningNoteRecord {
  const row = db.prepare<Record<string, unknown>>('SELECT * FROM tuning_note WHERE id = ?').get(id);
  if (!row) throw new NotFoundError(`Tuning note #${id} does not exist`);
  if (patch.status && !(TUNING_STATUSES as readonly string[]).includes(patch.status)) {
    throw new ValidationError(`Invalid tuning status: ${patch.status}`);
  }
  const now = nowIso();
  const hasManualAnswerEdit =
    typeof patch.userAnswer === 'string' && patch.userAnswer.trim().length > 0;
  const effectiveStatus =
    patch.status ?? (hasManualAnswerEdit && String(row.status) === 'applied' ? 'answered' : null);
  db.prepare(
    `UPDATE tuning_note
        SET status = COALESCE(?, status),
            inject_to_ai = COALESCE(?, inject_to_ai),
            user_answer = CASE WHEN ? THEN ? ELSE user_answer END,
            answered_at = CASE WHEN ? THEN ? ELSE answered_at END,
            updated_at = ?
      WHERE id = ?`,
  ).run(
    effectiveStatus,
    patch.injectToAi === undefined ? null : patch.injectToAi ? 1 : 0,
    patch.userAnswer !== undefined ? 1 : 0,
    patch.userAnswer ? redactText(patch.userAnswer).slice(0, 2000) : null,
    hasManualAnswerEdit ? 1 : 0,
    now,
    now,
    id,
  );
  return mapTuningRow(
    db.prepare<Record<string, unknown>>('SELECT * FROM tuning_note WHERE id = ?').get(id)!,
  );
}

export function seedInitialTuningNotes(_db: Db): number {
  return 0;
}

function resolveTuningPromptModules(module: string): string[] {
  const trimmed = module.trim();
  if (trimmed === 'board' || trimmed === 'board_lifecycle') {
    return ['board', 'board_lifecycle'];
  }
  return [trimmed];
}

export function activeTuningPoliciesPromptBlock(db: Db, module?: string): string {
  const targetModules = module ? resolveTuningPromptModules(module) : [];
  const moduleClause =
    targetModules.length > 0
      ? `AND (module IN (${targetModules.map(() => '?').join(', ')}) OR module = 'general')`
      : '';
  const rows = db
    .prepare<{ title: string; user_answer: string; module: string }>(
      `SELECT title, user_answer, module FROM tuning_note
        WHERE status IN ('answered', 'applied') AND inject_to_ai = 1 AND user_answer IS NOT NULL
          ${moduleClause}
        ORDER BY updated_at DESC LIMIT 8`,
    )
    .all(...targetModules);
  if (rows.length === 0) return '';
  return [
    '## User Tuning Policies',
    ...rows.map((r) => `- [${r.module}] ${r.title}: ${r.user_answer}`),
  ].join('\n');
}
