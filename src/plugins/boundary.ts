/**
 * Fault-isolated execution boundary (`withPluginBoundary`) for NavMark plugins.
 *
 * Invariants:
 * 1. Never run plugin side-effects inside a core SQLite write transaction.
 * 2. Enforce hard wall-clock timeouts (`AbortController`) per hook category.
 * 3. Any timeout or exception degrades gracefully to `fallback`, updates plugin health telemetry,
 *    and optionally records a non-fatal `automation_step(status = 'warning')` without rolling back
 *    core ledger mutations.
 */

import type { Db } from '../db/index.js';
import { recordAutomationStep } from '../domain/automationAudit.js';
import { nowIso } from '../domain/ids.js';
import { redactText } from '../shared/redactor.js';

export const PLUGIN_TIMEOUT_DEFAULTS = {
  rerank: 2_500,
  collectItemOrigins: 1_800,
  extractKeyFacts: 500,
  collectLiveSecrets: 300,
  onEventDispatched: 15_000,
  syncItemComment: 45_000,
  onSyncCheckpoint: 45_000,
  pollEvents: 30_000,
  handleWebhook: 10_000,
  fetchIssue: 10_000,
  probeStatus: 5_000,
  listRecentSessions: 6_000,
  executeStage: 1_200_000,
  archiveSession: 10_000,
  syncExternalSessions: 30_000,
  outboxDeliver: 15_000,
  default: 10_000,
} as const;

export type PluginHealthStatus = 'healthy' | 'degraded' | 'failed';

export interface PluginHealthRecord {
  pluginId: string;
  totalCalls: number;
  successCount: number;
  failureCount: number;
  timeoutCount: number;
  consecutiveFailures: number;
  lastHook: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  status: PluginHealthStatus;
}

export class PluginHealthTracker {
  private readonly records = new Map<string, PluginHealthRecord>();

  ensure(pluginId: string): PluginHealthRecord {
    let rec = this.records.get(pluginId);
    if (!rec) {
      rec = {
        pluginId,
        totalCalls: 0,
        successCount: 0,
        failureCount: 0,
        timeoutCount: 0,
        consecutiveFailures: 0,
        lastHook: null,
        lastError: null,
        lastErrorAt: null,
        lastSuccessAt: null,
        status: 'healthy',
      };
      this.records.set(pluginId, rec);
    }
    return rec;
  }

  recordSuccess(pluginId: string, hookName: string): void {
    const rec = this.ensure(pluginId);
    rec.totalCalls += 1;
    rec.successCount += 1;
    rec.consecutiveFailures = 0;
    rec.lastHook = hookName;
    rec.lastSuccessAt = nowIso();
    rec.status = 'healthy';
  }

  recordFailure(pluginId: string, hookName: string, errorMsg: string, timedOut: boolean): void {
    const rec = this.ensure(pluginId);
    rec.totalCalls += 1;
    rec.failureCount += 1;
    if (timedOut) rec.timeoutCount += 1;
    rec.consecutiveFailures += 1;
    rec.lastHook = hookName;
    rec.lastError = redactText(errorMsg).slice(0, 400);
    rec.lastErrorAt = nowIso();
    rec.status = rec.consecutiveFailures >= 3 ? 'failed' : 'degraded';
  }

  list(): PluginHealthRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  get(pluginId: string): PluginHealthRecord | null {
    const rec = this.records.get(pluginId);
    return rec ? { ...rec } : null;
  }
}

export const globalPluginHealth = new PluginHealthTracker();

export interface PluginBoundaryOptions<T> {
  pluginId: string;
  hookName: string;
  timeoutMs?: number;
  fallback: T | (() => T);
  db?: Db | null;
  runId?: string | null;
  targetKind?: string | null;
  targetId?: string | null;
  recordWarningStep?: boolean;
  healthTracker?: PluginHealthTracker;
  fn: (abortSignal: AbortSignal) => Promise<T> | T;
}

function resolveFallback<T>(fb: T | (() => T)): T {
  return typeof fb === 'function' ? (fb as () => T)() : fb;
}

class PluginTimeoutError extends Error {
  constructor(pluginId: string, hookName: string, timeoutMs: number) {
    super(`Plugin '${pluginId}' hook '${hookName}' timed out after ${timeoutMs}ms`);
    this.name = 'PluginTimeoutError';
  }
}

export async function withPluginBoundary<T>(opts: PluginBoundaryOptions<T>): Promise<T> {
  const timeoutMs = Math.max(opts.timeoutMs ?? PLUGIN_TIMEOUT_DEFAULTS.default, 20);
  const tracker = opts.healthTracker ?? globalPluginHealth;
  const controller = new AbortController();
  const startedMs = Date.now();
  let timer: NodeJS.Timeout | null = null;

  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new PluginTimeoutError(opts.pluginId, opts.hookName, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
    });

    const value = await Promise.race([
      Promise.resolve().then(() => opts.fn(controller.signal)),
      timeoutPromise,
    ]);
    tracker.recordSuccess(opts.pluginId, opts.hookName);
    return value;
  } catch (err) {
    const timedOut = err instanceof PluginTimeoutError || controller.signal.aborted;
    const rawMessage = err instanceof Error ? err.message : String(err);
    const cleanError = redactText(rawMessage).slice(0, 360);
    tracker.recordFailure(opts.pluginId, opts.hookName, cleanError, timedOut);

    if (opts.db && opts.recordWarningStep !== false) {
      try {
        recordAutomationStep(opts.db, {
          runId: opts.runId ?? null,
          stage: 'guard',
          module: 'plugins',
          action: timedOut ? 'plugin_hook_timeout' : 'plugin_hook_error',
          targetKind: opts.targetKind ?? 'plugin',
          targetId: opts.targetId ?? opts.pluginId,
          title: `Plugin ${opts.pluginId}.${opts.hookName} degraded to fallback`,
          reason: cleanError,
          durationMs: Date.now() - startedMs,
          status: 'warning',
        });
      } catch {
        // Never allow warning logging failure to surface to caller
      }
    }
    return resolveFallback(opts.fallback);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function withPluginBoundarySync<T>(opts: {
  pluginId: string;
  hookName: string;
  fallback: T | (() => T);
  db?: Db | null;
  recordWarningStep?: boolean;
  healthTracker?: PluginHealthTracker;
  fn: () => T;
}): T {
  const tracker = opts.healthTracker ?? globalPluginHealth;
  const startedMs = Date.now();
  try {
    const val = opts.fn();
    tracker.recordSuccess(opts.pluginId, opts.hookName);
    return val;
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const cleanError = redactText(rawMessage).slice(0, 360);
    tracker.recordFailure(opts.pluginId, opts.hookName, cleanError, false);
    if (opts.db && opts.recordWarningStep === true) {
      try {
        recordAutomationStep(opts.db, {
          stage: 'guard',
          module: 'plugins',
          action: 'plugin_hook_error',
          targetKind: 'plugin',
          targetId: opts.pluginId,
          title: `Plugin ${opts.pluginId}.${opts.hookName} degraded to fallback`,
          reason: cleanError,
          durationMs: Date.now() - startedMs,
          status: 'warning',
        });
      } catch {
        // ignore
      }
    }
    return resolveFallback(opts.fallback);
  }
}
