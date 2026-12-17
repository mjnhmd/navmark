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
import { suggestedQuickTagsForModule } from '../../domain/correctionLoop.js';
import { NotFoundError, ValidationError } from '../../domain/errors.js';
import { readInstallation } from '../../domain/installation.js';
import type { LocaleCode, ManagedWorktreeStatus } from '../../domain/types.js';
import {
  commitCleanSessionChanges,
  getCleanWorkspaceDiff,
  revertSessionChanges,
} from '../../domain/workspaceGitReview.js';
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

  api.get('/sessions', (c) => {
    const itemId = c.req.query('itemId') || undefined;
    const projectKey = c.req.query('projectKey') || undefined;
    const runtimePlugin = c.req.query('runtimePlugin') || undefined;
    const includeChildren = c.req.query('includeChildren') !== '0';
    const includeEphemeral = c.req.query('includeEphemeral') !== '0';
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 60) || 60, 1), 300);

    return c.json({
      sessions: listAgentSessions(db, {
        ...(itemId ? { itemId } : {}),
        ...(projectKey ? { projectKey } : {}),
        ...(runtimePlugin ? { runtimePlugin } : {}),
        includeChildren,
        includeEphemeral,
        limit,
      }),
    });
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

    const session = updateAgentSessionStatus(db, id, {
      status: 'stopped',
      settled: true,
    });
    return c.json({ session });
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

  api.get('/sessions/:id/diff', (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    return c.json(getCleanWorkspaceDiff(db, id));
  });

  api.post('/sessions/:id/commit', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c);
    const message = typeof body.message === 'string' ? body.message : '';
    return c.json(commitCleanSessionChanges(db, id, { message }));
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
    const targetRuntimeId =
      (typeof body.runtimeId === 'string' && body.runtimeId.trim()) ||
      existing?.runtimePlugin ||
      readInstallation().config?.defaultRuntime;
    const entry =
      surface.agentRuntimes.find(
        (r) => r.adapter.id === targetRuntimeId && r.adapter.capabilities.openDesktopApp,
      ) ?? surface.agentRuntimes.find((r) => r.adapter.capabilities.openDesktopApp);

    if (!entry?.adapter.openDesktopApp) {
      return c.json({
        opened: false,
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
    return c.json({
      worktrees: listManagedWorktrees(db, {
        ...(projectKey ? { projectKey } : {}),
        status,
      }),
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

  return api;
}
