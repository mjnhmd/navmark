/**
 * Background maintenance, hook-spool drainer, and plugin inbox poller (`src/server/scheduler.ts`).
 *
 * Disabled automatically in `NODE_ENV === 'test'` / `VITEST` so tests remain deterministic and leak-free.
 */

import type { Db } from '../db/index.js';
import { readInstallation } from '../domain/installation.js';
import {
  claimScheduledRun,
  defaultMaintenanceRunner,
  executeMaintenanceRun,
  type MaintenanceRunner,
} from '../domain/maintenance.js';
import {
  drainHookSpoolSafe,
  pollPluginInboxSources,
  syncExternalRuntimeSessions,
} from './wave2Bridge.js';

export interface MaintenanceScheduler {
  stop(): void;
  tick(): Promise<void>;
}

export function startMaintenanceScheduler(
  db: Db,
  options: {
    runner?: MaintenanceRunner;
    intervalMs?: number;
    hookDrainIntervalMs?: number;
    inboxPollIntervalMs?: number;
  } = {},
): MaintenanceScheduler {
  const runner = options.runner ?? defaultMaintenanceRunner;
  let stopped = false;
  let active = false;
  let draining = false;
  let polling = false;

  const tick = async (): Promise<void> => {
    if (stopped || active) return;
    const schedule = readInstallation().config?.schedule;
    if (!schedule?.enabled) return;
    const run = claimScheduledRun(db, schedule);
    if (!run) return;
    active = true;
    try {
      await executeMaintenanceRun(db, run.id, runner, { trigger: 'schedule', schedule });
    } finally {
      active = false;
    }
  };

  const drainHooks = async (): Promise<void> => {
    if (stopped || draining) return;
    draining = true;
    try {
      await drainHookSpoolSafe(db);
    } finally {
      draining = false;
    }
  };

  const pollPlugins = async (): Promise<void> => {
    if (stopped || polling) return;
    polling = true;
    try {
      await pollPluginInboxSources(db);
      await syncExternalRuntimeSessions(db);
    } catch {
      // plugin boundary isolates individual adapter errors
    } finally {
      polling = false;
    }
  };

  const initial = setTimeout(() => {
    void drainHooks();
    void tick();
  }, 1_500);
  initial.unref();

  const timer = setInterval(() => {
    void tick();
  }, options.intervalMs ?? 30_000);
  timer.unref();

  const hookTimer = setInterval(() => {
    void drainHooks();
  }, options.hookDrainIntervalMs ?? 5_000);
  hookTimer.unref();

  const pluginTimer = setInterval(() => {
    void pollPlugins();
  }, options.inboxPollIntervalMs ?? 60_000);
  pluginTimer.unref();

  return {
    stop() {
      stopped = true;
      clearTimeout(initial);
      clearInterval(timer);
      clearInterval(hookTimer);
      clearInterval(pluginTimer);
    },
    tick,
  };
}
