import { Hono, type Context } from 'hono';

import type { Db } from '../../db/index.js';
import {
  cleanupManagedWorktree,
  getAgentSession,
  getWorktreePolicy,
  getWorktreeQuotaSummary,
  linkAgentSessionToItem,
  listAgentSessions,
  listManagedWorktrees,
  setWorktreePolicy,
  updateAgentSessionStatus,
  type WorktreeMode,
} from '../../domain/agentSessions.js';
import { runCodeSurvivalPatrol } from '../../domain/codeSurvival.js';
import { suggestedQuickTagsForModule } from '../../domain/correctionLoop.js';
import { NotFoundError, ValidationError } from '../../domain/errors.js';
import { escalateEvalFindingsToBug } from '../../domain/evalEscalation.js';
import { computeEvalLeaderboard } from '../../domain/evalLeaderboard.js';
import { nowIso } from '../../domain/ids.js';
import { readInstallation } from '../../domain/installation.js';
import {
  getSessionEvalDetail,
  isEvalReviewLocalizationInFlight,
  listEvalSessionSummaries,
  listLatestSessionEvals,
  localizeSessionEvalReviews,
  needsEvalReviewLocalization,
  runSessionEvaluation,
  submitFindingFeedback,
  toTransportEvalDetail,
} from '../../domain/sessionEval.js';
import {
  getSessionHarvest,
  updateSessionHumanOutcome,
} from '../../domain/sessionHarvest.js';
import type {
  EvalJudgeRunSummary,
  HumanOutcome,
  LocaleCode,
  ManagedWorktreeStatus,
} from '../../shared/types.js';
import {
  commitCleanSessionChanges,
  getCleanWorkspaceDiff,
  revertSessionChanges,
} from '../../domain/workspaceGitReview.js';
import { abortManagedRuntimeSession } from '../../runtime/pipelineRunner.js';
import { mergeManagedWorktree } from '../../runtime/worktreeManager.js';
import { isOwnMachineRequest } from '../access.js';
import {
  createPluginContext,
  dispatchAgentSession,
  drainHookSpoolSafe,
  getActivePluginSurface,
  getPrimaryRuntimeQuota,
  syncExternalRuntimeSessions,
  withPluginBoundary,
} from '../wave2Bridge.js';

type Body = Record<string, unknown>;

async function readBody(c: Context): Promise<Body> {
  try {
    const raw = await c.req.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('not object');
    }
    return raw as Body;
  } catch {
    throw new ValidationError('Request body must be a JSON object');
  }
}

function localOnly(c: Context) {
  return c.json(
    {
      code: 'local_only',
      message:
        'Agent runtime control and workspace git operations are restricted to local requests.',
    },
    403,
  );
}

export function createSessionRoutes(db: Db): Hono {
  const api = new Hono();

  api.get('/runtimes', async (c) => {
    const surface = await getActivePluginSurface();
    const configuredDefault = readInstallation().config?.defaultRuntime;
    const defaultRuntime =
      surface.agentRuntimes.find((r) => r.adapter.id === configuredDefault)?.adapter.id ??
      surface.agentRuntimes[0]?.adapter.id ??
      'claude-cli';
    const runtimes = surface.agentRuntimes.map(({ pluginId, adapter }) => ({
      id: adapter.id,
      pluginId,
      displayName: adapter.displayName,
      capabilities: adapter.capabilities,
    }));
    return c.json({ defaultRuntime, runtimes });
  });

  api.get('/sessions/status', async (c) => {
    const surface = await getActivePluginSurface();
    const runtimeQuota = await getPrimaryRuntimeQuota(db, surface);
    const worktreeQuota = getWorktreeQuotaSummary(db);
    const worktreePolicy = getWorktreePolicy(db);
    const counts = db
      .prepare<{ total: number; active: number }>(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN settled = 0 AND status NOT IN ('stopped', 'archived', 'failed') THEN 1 ELSE 0 END), 0) AS active
           FROM agent_session`,
      )
      .get();
    const configuredDefault = readInstallation().config?.defaultRuntime;
    const defaultRuntime =
      surface.agentRuntimes.find((r) => r.adapter.id === configuredDefault)?.adapter.id ??
      surface.agentRuntimes[0]?.adapter.id ??
      'claude-cli';

    return c.json({
      defaultRuntime,
      runtimeQuota,
      worktreeQuota,
      worktreePolicy,
      activeCount: Number(counts?.active ?? 0),
      totalCount: Number(counts?.total ?? 0),
    });
  });

  api.get('/sessions', async (c) => {
    const itemId = c.req.query('itemId') || undefined;
    const projectKey = c.req.query('projectKey') || undefined;
    const runtimePlugin = c.req.query('runtimePlugin') || undefined;
    const includeChildren = c.req.query('includeChildren') !== '0';
    const includeEphemeral = c.req.query('includeEphemeral') !== '0';
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 60) || 60, 1), 300);

    const surface = await getActivePluginSurface();
    const cleaner = surface.projectClassifier?.adapter.cleanAssistantSnippet;
    const rawSessions = listAgentSessions(db, {
      ...(itemId ? { itemId } : {}),
      ...(projectKey ? { projectKey } : {}),
      ...(runtimePlugin ? { runtimePlugin } : {}),
      includeChildren,
      includeEphemeral,
      limit,
    });
    const sessions = cleaner
      ? rawSessions.map((s) => {
          if (!s.lastAssistantMessage) return s;
          try {
            return { ...s, lastAssistantMessage: cleaner(s.lastAssistantMessage) };
          } catch {
            return s;
          }
        })
      : rawSessions;

    return c.json({ sessions });
  });

  api.get('/sessions/:id', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = getAgentSession(db, id);
    if (!session) throw new NotFoundError(`Agent session not found: ${id}`);
    return c.json({ session });
  });

  api.post('/sessions/sync', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const drainedHooks = await drainHookSpoolSafe(db);
    const ext = await syncExternalRuntimeSessions(db);
    return c.json({
      drainedHooks,
      ...ext,
      syncedCount: ext.updated,
      harvestedCount: ext.harvestedCount ?? 0,
    });
  });

  api.post('/sessions/start', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c).catch(() => ({} as Body));
    const useWorktree: WorktreeMode =
      body.useWorktree === 'always' || body.useWorktree === 'never' || body.useWorktree === 'auto'
        ? body.useWorktree
        : 'auto';
    const result = await dispatchAgentSession(db, {
      runtimeId: typeof body.runtimeId === 'string' ? body.runtimeId : undefined,
      itemId: typeof body.itemId === 'string' ? body.itemId : null,
      inboxEventId: typeof body.inboxEventId === 'string' ? body.inboxEventId : null,
      projectKey: typeof body.projectKey === 'string' ? body.projectKey : null,
      cwd: typeof body.cwd === 'string' ? body.cwd : null,
      baseBranch: typeof body.baseBranch === 'string' && body.baseBranch.trim() ? body.baseBranch.trim() : null,
      title: typeof body.title === 'string' ? body.title : null,
      prompt: typeof body.prompt === 'string' ? body.prompt : null,
      useWorktree,
      focusApp: body.focusApp === true,
      origin: 'navmark_manual',
    });
    return c.json(result, 201);
  });

  api.post('/sessions/:id/stop', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const existing = getAgentSession(db, id);
    if (!existing) throw new NotFoundError(`Agent session not found: ${id}`);

    // Actually cancel the spawned child process for sessions launched by this NavMark instance.
    // Without this, `claude`/`codex` keeps editing the workspace, still commits at stage 5, and
    // overwrites `stopped` with `completed`. External sessions are stopped via their plugin below.
    const abortedInProcess = abortManagedRuntimeSession(id);

    const surface = await getActivePluginSurface();
    const rt = surface.agentRuntimes.find((r) => r.adapter.id === existing.runtimePlugin);
    if (rt?.adapter.stopSession) {
      await withPluginBoundary(
        db,
        {
          pluginId: rt.pluginId,
          hookName: `runtime.${rt.adapter.id}.stopSession`,
          timeoutMs: 15_000,
          fallback: undefined,
          targetKind: 'agent_session',
          targetId: id,
          recordWarningOnFail: true,
        },
        (signal) =>
          rt.adapter.stopSession!(id, createPluginContext(db, rt.pluginId, signal)),
      );
    }

    const session = updateAgentSessionStatus(db, id, {
      status: 'stopped',
      settled: true,
    });
    return c.json({ session, abortedInProcess });
  });

  api.post('/sessions/:id/message', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const existing = getAgentSession(db, id);
    if (!existing) throw new NotFoundError(`Agent session not found: ${id}`);

    const body = await readBody(c);
    const text =
      typeof body.text === 'string'
        ? body.text.trim()
        : typeof body.message === 'string'
          ? body.message.trim()
          : '';
    if (!text) {
      throw new ValidationError('text is required');
    }

    const surface = await getActivePluginSurface();
    const rt = surface.agentRuntimes.find((r) => r.adapter.id === existing.runtimePlugin);
    if (!rt?.adapter.sendMessage) {
      throw new ValidationError(
        `Runtime '${existing.runtimePlugin}' does not support interactive sendMessage.`,
      );
    }

    const sent = await withPluginBoundary(
      db,
      {
        pluginId: rt.pluginId,
        hookName: `runtime.${rt.adapter.id}.sendMessage`,
        timeoutMs: 15_000,
        fallback: false,
        targetKind: 'agent_session',
        targetId: id,
        recordWarningOnFail: true,
      },
      async (signal) => {
        await rt.adapter.sendMessage!(id, text, createPluginContext(db, rt.pluginId, signal));
        return true;
      },
    );

    if (sent) {
      db.prepare(
        `UPDATE agent_session
            SET status = 'running',
                settled = 0,
                last_user_message = ?,
                turn_count = turn_count + 1,
                updated_at = ?
          WHERE session_id = ?`,
      ).run(text.slice(0, 4_000), nowIso(), id);
    }

    return c.json({
      ok: sent,
      sent,
      session: getAgentSession(db, id),
    });
  });

  api.post('/sessions/:id/archive', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const existing = getAgentSession(db, id);
    if (!existing) throw new NotFoundError(`Agent session not found: ${id}`);
    if (existing.archiveBlocked) {
      throw new ValidationError(
        `Session ${id} is flagged archiveBlocked (uncommitted or unharvested delta) and cannot be archived.`,
      );
    }

    const surface = await getActivePluginSurface();
    const rt = surface.agentRuntimes.find((r) => r.adapter.id === existing.runtimePlugin);
    if (rt?.adapter.capabilities.archiveQuotaRelease && rt.adapter.archiveSession) {
      await withPluginBoundary(
        db,
        {
          pluginId: rt.pluginId,
          hookName: `runtime.${rt.adapter.id}.archiveSession`,
          timeoutMs: 10_000,
          fallback: undefined,
        },
        (signal) =>
          rt.adapter.archiveSession!(id, createPluginContext(db, rt.pluginId, signal)),
      );
    }

    const session = updateAgentSessionStatus(db, id, {
      status: 'archived',
      settled: true,
    });
    return c.json({ session });
  });

  api.post('/sessions/:id/link', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c);
    const itemId =
      body.itemId === null
        ? null
        : typeof body.itemId === 'string' && body.itemId.trim()
          ? body.itemId.trim()
          : null;
    const session = linkAgentSessionToItem(db, id, itemId);
    return c.json({ session });
  });

  api.post('/sessions/:id/outcome', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c);
    const outcome = typeof body.outcome === 'string' ? (body.outcome.trim() as HumanOutcome) : '';
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const harvest = await updateSessionHumanOutcome(db, id, outcome as HumanOutcome, {
      ...(reason ? { reason } : {}),
    });
    return c.json({ harvest });
  });

  api.get('/sessions/:id/harvest', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const harvest = getSessionHarvest(db, id);
    if (!harvest) throw new NotFoundError(`Session harvest not found: ${id}`);
    return c.json({ harvest });
  });

  api.get('/sessions/:id/eval', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const session = getAgentSession(db, id);
    if (!session) throw new NotFoundError(`Agent session not found: ${id}`);
    const evalDetail = getSessionEvalDetail(db, id);
    const harvest = getSessionHarvest(db, id);
    const stagedCandidate =
      !evalDetail && harvest?.metadata?.evalCandidate ? harvest.metadata.evalCandidate : null;

    const reqLocaleRaw = c.req.query('locale');
    const install = readInstallation().config;
    const effectiveLocale: LocaleCode =
      reqLocaleRaw === 'zh-CN' || reqLocaleRaw === 'en'
        ? reqLocaleRaw
        : (install?.locale ?? 'en');

    const localizing = isEvalReviewLocalizationInFlight(id);
    // Keep GET strictly read-only (#13): never invoke Brain LLM or write to DB inside a GET handler.
    // Callers that want translation invoke explicit `POST /sessions/:id/eval/localize`.
    const needsLocalization = Boolean(
      evalDetail &&
        !localizing &&
        install?.ai?.mode === 'openai-compatible' &&
        install.ai.baseUrl &&
        needsEvalReviewLocalization(evalDetail, effectiveLocale),
    );

    return c.json({
      status: evalDetail ? 'evaluated' : stagedCandidate ? 'staged' : 'none',
      // Drop the multi-MB blind-packet / survival fields: one MCP cutover stored 26MB of
      // fingerprints, which made this endpoint return a 26MB body that no UI field reads.
      evalDetail: evalDetail ? toTransportEvalDetail(evalDetail) : null,
      stagedCandidate: stagedCandidate
        ? { ...stagedCandidate, frozenDiffText: '', lineFingerprints: {}, patchIds: [] }
        : null,
      canMarkOutcome: Boolean(harvest),
      ...(localizing ? { localizing: true } : {}),
      ...(needsLocalization ? { needsLocalization: true } : {}),
    });
  });

  api.post('/sessions/:id/eval/localize', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c).catch(() => ({} as Body));
    const locale: LocaleCode =
      body.locale === 'zh-CN' || body.locale === 'en'
        ? body.locale
        : (readInstallation().config?.locale ?? 'zh-CN');
    const res = await localizeSessionEvalReviews(db, id, {
      locale,
      force: body.force === true,
    });
    if (!res.detail) {
      throw new NotFoundError(`Session eval not found: ${id}`);
    }
    return c.json({
      localized: res.localized,
      evalDetail: toTransportEvalDetail(res.detail),
      canMarkOutcome: Boolean(getSessionHarvest(db, id)),
    });
  });

  api.post('/sessions/:id/eval/escalate', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c).catch(() => ({} as Body));
    const reviewId =
      typeof body.reviewId === 'number' && Number.isInteger(body.reviewId) && body.reviewId > 0
        ? body.reviewId
        : undefined;
    const findingId =
      typeof body.findingId === 'string' && body.findingId.trim()
        ? body.findingId.trim()
        : undefined;
    const findingRefs =
      reviewId !== undefined && findingId ? [{ reviewId, findingId }] : undefined;
    const locale: LocaleCode =
      body.locale === 'zh-CN' || body.locale === 'en'
        ? body.locale
        : (readInstallation().config?.locale ?? 'zh-CN');
    const focusApp = body.focusApp === true;

    const result = await escalateEvalFindingsToBug(db, {
      sessionId: id,
      mode: 'manual',
      ...(findingRefs ? { findingRefs } : {}),
      focusApp,
      locale,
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
          focusApp: escInput.focusApp,
          runId: escInput.runId ?? null,
        });
        return {
          sessionId: launched.session.sessionId,
          runtimeId: launched.runtimeId,
          downgradedReadOnly: launched.downgradedReadOnly,
        };
      },
    });
    return c.json({
      escalated: result.escalated,
      alreadyEscalated: result.alreadyEscalated,
      item: result.item,
      dispatchedSessionId: result.dispatchedSessionId,
      runtimeId: result.runtimeId,
      evalDetail: result.evalDetail ? toTransportEvalDetail(result.evalDetail) : null,
    });
  });

  api.post('/sessions/:id/eval', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c).catch(() => ({} as Body));
    const surface = await getActivePluginSurface();
    const reqLocale: LocaleCode | undefined =
      body.locale === 'zh-CN' || body.locale === 'en' ? body.locale : undefined;
    let judgeRun: EvalJudgeRunSummary | undefined;
    const evalDetail = await runSessionEvaluation(db, id, {
      endReason: 'manual',
      runJudges: body.runJudges !== false,
      forceJudges: body.forceJudges !== false,
      ...(reqLocale ? { locale: reqLocale } : {}),
      pluginEvaluators: surface.sessionEvaluators,
      pluginContextFactory: (pluginId, signal) => createPluginContext(db, pluginId, signal),
      securityPolicy: surface.securityPolicy,
      onRunSummary: (summary) => {
        judgeRun = summary;
      },
    });
    return c.json({
      evalDetail: toTransportEvalDetail(evalDetail),
      canMarkOutcome: Boolean(getSessionHarvest(db, id)),
      ...(judgeRun ? { judgeRun } : {}),
    });
  });

  api.post('/sessions/:id/eval/findings/:reviewId/:findingId/verdict', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const sessionId = decodeURIComponent(c.req.param('id'));
    const reviewId = Number(c.req.param('reviewId'));
    if (!Number.isInteger(reviewId) || reviewId <= 0) {
      throw new ValidationError('reviewId must be a positive integer');
    }
    const findingId = decodeURIComponent(c.req.param('findingId'));
    const body = await readBody(c);
    const verdict = body.verdict === 'confirmed' || body.verdict === 'false_positive'
      ? body.verdict
      : null;
    if (!verdict) {
      throw new ValidationError("verdict must be 'confirmed' or 'false_positive'");
    }
    const evalDetail = submitFindingFeedback(db, { sessionId, reviewId, findingId, verdict });
    return c.json({ evalDetail: toTransportEvalDetail(evalDetail) });
  });

  api.get('/eval/sessions', (c) => {
    const projectKey = c.req.query('projectKey') || undefined;
    const modelId = c.req.query('modelId') || undefined;
    if (c.req.query('view') === 'summary') {
      const windowDays = Math.min(Math.max(Number(c.req.query('windowDays') ?? 30) || 30, 1), 365);
      const rawFilter = c.req.query('filter');
      const filter =
        rawFilter === 'issues' ||
        rawFilter === 'escalated' ||
        rawFilter === 'reviewed' ||
        rawFilter === 'pending_findings' ||
        rawFilter === 'pending_outcome' ||
        rawFilter === 'all'
          ? rawFilter
          : 'reviewed';
      const rawGroup = c.req.query('difficultyGroup');
      const difficultyGroup =
        rawGroup === 'routine' || rawGroup === 'hard' || rawGroup === 'all' ? rawGroup : 'all';
      const rawTier = c.req.query('difficultyTier');
      const difficultyTier =
        rawTier === 'L1' || rawTier === 'L2' || rawTier === 'L3' || rawTier === 'L4'
          ? rawTier
          : undefined;
      const judgeModel = c.req.query('judgeModel') || undefined;
      const crossFamilyOnly =
        c.req.query('crossFamilyOnly') === '1' || c.req.query('crossFamilyOnly') === 'true';
      const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 10) || 10, 1), 100);
      const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0);
      return c.json(
        listEvalSessionSummaries(db, {
          windowDays,
          filter,
          difficultyGroup,
          limit,
          offset,
          ...(difficultyTier ? { difficultyTier } : {}),
          ...(projectKey ? { projectKey } : {}),
          ...(modelId ? { modelId } : {}),
          ...(judgeModel ? { judgeModel } : {}),
          ...(crossFamilyOnly ? { crossFamilyOnly: true } : {}),
        }),
      );
    }
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    const evals = listLatestSessionEvals(db, {
      ...(projectKey ? { projectKey } : {}),
      ...(modelId ? { modelId } : {}),
      limit,
    });
    return c.json({ evals });
  });

  api.get('/eval/leaderboard', (c) => {
    const windowDays = Math.min(Math.max(Number(c.req.query('windowDays') ?? 30) || 30, 1), 365);
    const projectKey = c.req.query('projectKey') || undefined;
    return c.json(computeEvalLeaderboard(db, { windowDays, ...(projectKey ? { projectKey } : {}) }));
  });

  api.post('/eval/survival/patrol', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c).catch(() => ({} as Body));
    const res = runCodeSurvivalPatrol(db, {
      ignoreAgeGate: body.ignoreAgeGate === true,
    });
    return c.json(res);
  });

  api.get('/sessions/:id/diff', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const surface = await getActivePluginSurface();
    const diffInfo = getCleanWorkspaceDiff(db, id, {
      securityPolicy: surface.securityPolicy,
    });
    return c.json({
      ...diffInfo,
      diff: diffInfo.diffText,
      cwd: diffInfo.effectiveDir,
      files: diffInfo.changedFiles,
      uncommittedFiles: diffInfo.sessionDirtyFiles,
      preDirtyFilesExcluded: diffInfo.preDirtyProtectedFiles,
      canCommit: diffInfo.tripwireClean && diffInfo.sessionDirtyFiles.length > 0,
      canRollback:
        diffInfo.isManagedWorktree ||
        diffInfo.commitShas.length > 0 ||
        diffInfo.sessionDirtyFiles.length > 0,
    });
  });

  api.post('/sessions/:id/commit', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c);
    const message = typeof body.message === 'string' ? body.message : '';
    const surface = await getActivePluginSurface();
    return c.json(
      commitCleanSessionChanges(db, id, {
        message,
        securityPolicy: surface.securityPolicy,
      }),
    );
  });

  api.post('/sessions/:id/rollback', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c).catch(() => ({} as Body));
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const userTag = typeof body.userTag === 'string' ? body.userTag : undefined;
    const reverted = revertSessionChanges(db, id, {
      ...(reason ? { reason } : {}),
      ...(userTag ? { userTag } : {}),
    });
    const surface = await getActivePluginSurface();
    const locale: LocaleCode = readInstallation().config?.locale ?? 'en';
    return c.json({
      ...reverted,
      negativeSampleId: reverted.negativeSampleId ?? null,
      suggestedQuickTags: suggestedQuickTagsForModule('agent_execution', {
        locale,
        pluginTags: surface.quickTags,
      }),
    });
  });

  api.post('/sessions/app/open', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c).catch(() => ({} as Body));
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
    const existing = sessionId ? getAgentSession(db, sessionId) : null;
    const cwd =
      (typeof body.cwd === 'string' && body.cwd.trim()) ||
      existing?.worktreePath ||
      existing?.cwd ||
      undefined;

    const surface = await getActivePluginSurface();
    const explicitRuntimeId =
      (typeof body.runtimeId === 'string' && body.runtimeId.trim()) ||
      existing?.runtimePlugin ||
      null;
    const targetRuntimeId =
      explicitRuntimeId ?? readInstallation().config?.defaultRuntime;
    const entry = explicitRuntimeId
      ? surface.agentRuntimes.find(
          (r) => r.adapter.id === explicitRuntimeId && r.adapter.capabilities.openDesktopApp,
        )
      : (surface.agentRuntimes.find(
          (r) => r.adapter.id === targetRuntimeId && r.adapter.capabilities.openDesktopApp,
        ) ?? surface.agentRuntimes.find((r) => r.adapter.capabilities.openDesktopApp));
    const resolvedRuntimeId =
      entry?.adapter.id ??
      targetRuntimeId ??
      surface.agentRuntimes[0]?.adapter.id ??
      'claude-cli';

    if (!entry?.adapter.openDesktopApp) {
      return c.json({
        opened: false,
        runtimeId: resolvedRuntimeId,
        reason: 'Active runtime does not expose a native desktop app opener.',
      });
    }

    const opened = await withPluginBoundary(
      db,
      {
        pluginId: entry.pluginId,
        hookName: `runtime.${entry.adapter.id}.openDesktopApp`,
        timeoutMs: 5_000,
        fallback: false,
      },
      (signal) =>
        entry.adapter.openDesktopApp!(
          {
            ...(cwd ? { cwd } : {}),
            ...(sessionId ? { sessionId } : {}),
          },
          createPluginContext(db, entry.pluginId, signal),
        ),
    );
    return c.json({ opened, runtimeId: entry.adapter.id });
  });

  api.get('/worktrees', (c) => {
    const projectKey = c.req.query('projectKey') || undefined;
    const status = (c.req.query('status') || 'all') as ManagedWorktreeStatus | 'all';
    const includeCleaned = c.req.query('includeCleaned');
    const showCleaned = includeCleaned === '1' || includeCleaned === 'true';
    let worktrees = listManagedWorktrees(db, {
      ...(projectKey ? { projectKey } : {}),
      status,
    });
    if (status === 'all' && !showCleaned) {
      worktrees = worktrees.filter((w) => w.status !== 'cleaned' && w.status !== 'missing');
    }
    return c.json({
      worktrees,
      policy: getWorktreePolicy(db),
      quota: getWorktreeQuotaSummary(db),
    });
  });

  api.patch('/worktrees/policy', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c);
    const policy = setWorktreePolicy(db, {
      ...(typeof body.maxPerRepo === 'number' ? { maxPerRepo: body.maxPerRepo } : {}),
      ...(typeof body.maxGlobal === 'number' ? { maxGlobal: body.maxGlobal } : {}),
      ...(typeof body.staleDays === 'number' ? { staleDays: body.staleDays } : {}),
      ...(typeof body.autoCleanCleanFinished === 'boolean'
        ? { autoCleanCleanFinished: body.autoCleanCleanFinished }
        : {}),
    });
    return c.json({ policy, quota: getWorktreeQuotaSummary(db) });
  });

  api.post('/worktrees/:id/cleanup', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError('Worktree ID must be a positive integer');
    }
    const body = await readBody(c).catch(() => ({} as Body));
    const worktree = await cleanupManagedWorktree(db, id, {
      force: body.force === true,
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    });
    return c.json({ worktree, quota: getWorktreeQuotaSummary(db) });
  });

  api.post('/worktrees/:id/merge', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError('Worktree ID must be a positive integer');
    }
    const body = await readBody(c).catch(() => ({} as Body));
    const result = await mergeManagedWorktree(db, id, {
      ...(typeof body.targetBranch === 'string' && body.targetBranch.trim()
        ? { targetBranch: body.targetBranch.trim() }
        : {}),
      ...(typeof body.cleanupAfterMerge === 'boolean'
        ? { cleanupAfterMerge: body.cleanupAfterMerge }
        : {}),
    });
    return c.json({ ...result, quota: getWorktreeQuotaSummary(db) });
  });

  return api;
}
