/**
 * Background maintenance, hook-spool drainer, and plugin inbox poller (`src/server/scheduler.ts`).
 *
 * Disabled automatically in `NODE_ENV === 'test'` / `VITEST` so tests remain deterministic and leak-free.
 */

import type { Db } from '../db/index.js';
import { runCodeSurvivalPatrol } from '../domain/codeSurvival.js';
import {
  drainPendingEvalEscalations,
  ensureEvalAutoEscalateCutover,
  reconcileEscalationVerdicts,
} from '../domain/evalEscalation.js';
import { ensureInboxAutoDispatchCutoverMs } from '../domain/inbox.js';
import {
  DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT,
  defaultEvalConfig,
  readInstallation,
} from '../domain/installation.js';
import {
  claimScheduledRun,
  defaultMaintenanceRunner,
  executeMaintenanceRun,
  type MaintenanceRunner,
} from '../domain/maintenance.js';
import { pruneExpiredRunContexts } from '../domain/runContext.js';
import { drainPendingBlindEvaluations } from '../domain/sessionEval.js';
import {
  createPluginContext,
  dispatchAgentSession,
  distillExperienceWithPlugins,
  drainAndDeliverOutboxWithPlugins,
  drainHookSpoolSafe,
  evolveBoardWithPlugins,
  getActivePluginSurface,
  pollPluginInboxSources,
  runSelfHealWithPlugins,
  syncExternalRuntimeSessions,
  syncTrackerCommentsBatchViaPlugins,
  triageInboxWithPlugins,
} from './wave2Bridge.js';

export interface MaintenanceScheduler {
  stop(): void;
  tick(): Promise<void>;
}

const DEFAULT_TRACKER_COMMENT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_BOARD_EVOLVE_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_HOURLY_PATROL_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_EXPERIENCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

function readLastAutomationRunMs(
  db: Db,
  modules: readonly string[],
  fallbackMs: number,
  stepActionLike?: string,
): number {
  let latestMs: number | null = null;
  try {
    if (modules.length > 0) {
      const placeholders = modules.map(() => '?').join(', ');
      const row = db
        .prepare<{ ts: string | null }>(
          `SELECT MAX(COALESCE(finished_at, started_at)) AS ts
             FROM automation_run
            WHERE module IN (${placeholders})`,
        )
        .get(...modules);
      if (row?.ts) {
        const parsed = Date.parse(row.ts);
        if (Number.isFinite(parsed) && parsed > 0) latestMs = parsed;
      }
    }
    if (stepActionLike) {
      const stepRow = db
        .prepare<{ ts: string | null }>(
          `SELECT MAX(created_at) AS ts
             FROM automation_step
            WHERE action LIKE ?`,
        )
        .get(stepActionLike);
      if (stepRow?.ts) {
        const parsed = Date.parse(stepRow.ts);
        if (Number.isFinite(parsed) && parsed > 0 && (latestMs === null || parsed > latestMs)) {
          latestMs = parsed;
        }
      }
    }
  } catch {
    // ignore minimal DB test fixtures without automation_run / automation_step
  }
  return latestMs ?? fallbackMs;
}

export function startMaintenanceScheduler(
  db: Db,
  options: {
    runner?: MaintenanceRunner;
    intervalMs?: number;
    hookDrainIntervalMs?: number;
    inboxPollIntervalMs?: number;
    boardEvolveIntervalMs?: number;
    trackerCommentIntervalMs?: number;
    hourlyPatrolIntervalMs?: number;
    experienceIntervalMs?: number;
  } = {},
): MaintenanceScheduler {
  const runner = options.runner ?? defaultMaintenanceRunner;
  const boardEvolveIntervalMs = options.boardEvolveIntervalMs ?? DEFAULT_BOARD_EVOLVE_INTERVAL_MS;
  const trackerCommentIntervalMs =
    options.trackerCommentIntervalMs ?? DEFAULT_TRACKER_COMMENT_INTERVAL_MS;
  const hourlyPatrolIntervalMs =
    options.hourlyPatrolIntervalMs ?? DEFAULT_HOURLY_PATROL_INTERVAL_MS;
  const experienceIntervalMs = options.experienceIntervalMs ?? DEFAULT_EXPERIENCE_INTERVAL_MS;

  let stopped = false;
  let active = false;
  let draining = false;
  let polling = false;

  const bootMs = Date.now();
  let lastBoardEvolveMs = readLastAutomationRunMs(
    db,
    ['board_lifecycle', 'board_intelligence'],
    bootMs - Math.max(0, boardEvolveIntervalMs - 2 * 60 * 1000),
  );
  let lastTrackerCommentMs = readLastAutomationRunMs(
    db,
    ['tracker_comment', 'issue_tracker'],
    bootMs - Math.max(0, trackerCommentIntervalMs - 2 * 60 * 1000),
    '%comment%',
  );
  let lastHourlyPatrolMs = readLastAutomationRunMs(
    db,
    ['self_heal'],
    bootMs - Math.max(0, hourlyPatrolIntervalMs - 2 * 60 * 1000),
  );
  let lastExperienceMs = readLastAutomationRunMs(
    db,
    ['experience'],
    bootMs - Math.max(0, experienceIntervalMs - 2 * 60 * 1000),
  );

  try {
    ensureInboxAutoDispatchCutoverMs(db);
  } catch {
    // ignore minimal DB test fixtures without schema_meta
  }

  const tick = async (): Promise<void> => {
    if (stopped || active) return;
    const schedule = readInstallation().config?.schedule;
    if (!schedule?.enabled) return;
    active = true;
    try {
      const run = claimScheduledRun(db, schedule);
      if (!run) return;
      await executeMaintenanceRun(db, run.id, runner, { trigger: 'schedule', schedule });
    } catch (err) {
      // `void tick()` has no caller to await it: an uncaught throw here becomes an unhandled
      // rejection and takes down the whole server process. Log and let the next interval retry.
      console.error(
        `[navmark] scheduler tick failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      active = false;
    }
  };

  const drainHooks = async (): Promise<void> => {
    if (stopped || draining) return;
    draining = true;
    try {
      await drainHookSpoolSafe(db);
    } catch (err) {
      // Same `void`-called-without-await hazard as `tick`: never let this kill the process.
      console.error(
        `[navmark] hook spool drain failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      draining = false;
    }
  };

  const runPollPhase = async (
    phase: string,
    fn: () => Promise<void> | void,
  ): Promise<boolean> => {
    if (stopped) return false;
    try {
      await fn();
      return true;
    } catch (err) {
      console.error(
        `[navmark] poll phase '${phase}' failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  };

  const pollPlugins = async (): Promise<void> => {
    if (stopped || polling) return;
    polling = true;
    try {
      await runPollPhase('inbox_poll', async () => {
        await pollPluginInboxSources(db);
      });
      await runPollPhase('inbox_triage', async () => {
        await triageInboxWithPlugins(db, {
          triggerSource: 'poll',
          limit: 25,
        });
      });
      await runPollPhase('external_session_sync', async () => {
        await syncExternalRuntimeSessions(db);
      });

      const evalCfg = readInstallation().config?.eval ?? defaultEvalConfig();
      if (!stopped && evalCfg.enabled) {
        // Write verification verdicts back to the ledger BEFORE dispatching anything new, so a
        // confirmed false positive cannot be re-escalated in the same tick.
        const reconcileOk = await runPollPhase('eval_reconcile', () => {
          reconcileEscalationVerdicts(db, { shouldStop: () => stopped });
        });
        await runPollPhase('eval_blind_judge', async () => {
          const surface = await getActivePluginSurface().catch(() => null);
          await drainPendingBlindEvaluations(db, {
            batchLimit: 3,
            pluginEvaluators: surface?.sessionEvaluators ?? [],
            pluginContextFactory: (pid, sig) => createPluginContext(db, pid, sig),
            securityPolicy: surface?.securityPolicy,
            shouldStop: () => stopped,
          });
        });
        if (
          reconcileOk &&
          !stopped &&
          evalCfg.autoEscalateMustFix !== false &&
          (evalCfg.autoEscalateDailyLimit ?? DEFAULT_EVAL_AUTO_ESCALATE_DAILY_LIMIT) > 0
        ) {
          await runPollPhase('eval_escalations', async () => {
            ensureEvalAutoEscalateCutover(db);
            const todayPrefix = new Date().toISOString().slice(0, 10);
            const autoCountRow = db
              .prepare<{ cnt: number }>(
                "SELECT COUNT(*) AS cnt FROM agent_session WHERE origin = 'navmark_auto' AND session_role = 'main' AND created_at >= ?",
              )
              .get(`${todayPrefix}T00:00:00.000Z`);
            if (Number(autoCountRow?.cnt ?? 0) < 8) {
              await drainPendingEvalEscalations(db, {
                shouldStop: () => stopped,
                dispatchSession: async (escInput) => {
                  const launched = await dispatchAgentSession(db, {
                    itemId: escInput.itemId,
                    projectKey: escInput.projectKey,
                    cwd: escInput.cwd,
                    baseBranch: escInput.baseBranch,
                    title: escInput.title,
                    prompt: escInput.prompt,
                    triageReason: escInput.triageReason,
                    triageConfidence: escInput.triageConfidence,
                    origin: escInput.origin,
                    runId: escInput.runId ?? null,
                  });
                  if (launched.dedupSkipped) {
                    return null;
                  }
                  return {
                    sessionId: launched.session.sessionId,
                    runtimeId: launched.runtimeId,
                    downgradedReadOnly: launched.downgradedReadOnly,
                  };
                },
              });
            }
          });
        }
      }

      const aiEnabled = readInstallation().config?.ai.mode === 'openai-compatible';

      if (!stopped && Date.now() - lastBoardEvolveMs >= boardEvolveIntervalMs) {
        lastBoardEvolveMs = Date.now();
        await runPollPhase('board_evolve', async () => {
          await evolveBoardWithPlugins(db, { triggerSource: 'poll' });
        });
      }

      if (!stopped && aiEnabled && Date.now() - lastTrackerCommentMs >= trackerCommentIntervalMs) {
        lastTrackerCommentMs = Date.now();
        await runPollPhase('tracker_comments', async () => {
          await syncTrackerCommentsBatchViaPlugins(db, {
            trigger: 'poll',
            limit: 15,
          });
        });
      }

      if (!stopped && Date.now() - lastHourlyPatrolMs >= hourlyPatrolIntervalMs) {
        lastHourlyPatrolMs = Date.now();
        await runPollPhase('prune_run_contexts', () => {
          pruneExpiredRunContexts(db);
        });
        await runPollPhase('self_heal', async () => {
          await runSelfHealWithPlugins(db, {
            trigger: 'schedule',
            allowEscalate: true,
          });
        });
        await runPollPhase('code_survival_patrol', () => {
          runCodeSurvivalPatrol(db);
        });
      }

      if (!stopped && aiEnabled && Date.now() - lastExperienceMs >= experienceIntervalMs) {
        lastExperienceMs = Date.now();
        await runPollPhase('experience_distill', async () => {
          await distillExperienceWithPlugins(db, {
            triggerSource: 'poll',
            limit: 15,
          });
        });
      }

      await runPollPhase('outbox_dispatch', async () => {
        await drainAndDeliverOutboxWithPlugins(db);
      });
    } finally {
      polling = false;
    }
  };

  const initial = setTimeout(() => {
    void drainHooks();
    void tick();
    void pollPlugins();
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
