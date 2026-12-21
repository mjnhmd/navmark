import { Hono, type Context } from 'hono';

import type { Db } from '../../db/index.js';
import { suggestedQuickTagsForModule } from '../../domain/correctionLoop.js';
import { NotFoundError, ValidationError } from '../../domain/errors.js';
import {
  getInboxEvent,
  ingestInboxBatch,
  linkInboxEventToItem,
  listInboxEvents,
  promoteInboxEventToItem,
  queryRecentSignals,
  updateInboxEventStatus,
} from '../../domain/inbox.js';
import { readInstallation } from '../../domain/installation.js';
import { getItem } from '../../domain/items.js';
import {
  INBOX_EVENT_KINDS,
  INBOX_HANDLING_STATUSES,
  ITEM_KINDS,
  type InboxEventKind,
  type InboxHandlingStatus,
  type ItemKind,
  type LocaleCode,
} from '../../domain/types.js';
import { isOwnMachineRequest } from '../access.js';
import {
  createPluginContext,
  dispatchAgentSession,
  getActivePluginSurface,
  getLastInboxPollAt,
  pollPluginInboxSources,
  triageInboxWithPlugins,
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
      message: 'This operation accesses local workspaces or credentials and is restricted to local requests.',
    },
    403,
  );
}

function computeInboxCounts(db: Db, sourcePlugin?: string): {
  pending: number;
  processed: number;
  ignored: number;
  total: number;
} {
  const row = sourcePlugin
    ? db
        .prepare<{
          pending: number;
          processed: number;
          ignored: number;
          total: number;
        }>(
          `SELECT COALESCE(SUM(CASE WHEN handling_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
                  COALESCE(SUM(CASE WHEN handling_status = 'processed' THEN 1 ELSE 0 END), 0) AS processed,
                  COALESCE(SUM(CASE WHEN handling_status = 'ignored' THEN 1 ELSE 0 END), 0) AS ignored,
                  COUNT(*) AS total
             FROM inbox_event
            WHERE source_plugin = ?`,
        )
        .get(sourcePlugin)
    : db
        .prepare<{
          pending: number;
          processed: number;
          ignored: number;
          total: number;
        }>(
          `SELECT COALESCE(SUM(CASE WHEN handling_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
                  COALESCE(SUM(CASE WHEN handling_status = 'processed' THEN 1 ELSE 0 END), 0) AS processed,
                  COALESCE(SUM(CASE WHEN handling_status = 'ignored' THEN 1 ELSE 0 END), 0) AS ignored,
                  COUNT(*) AS total
             FROM inbox_event`,
        )
        .get();

  return {
    pending: Number(row?.pending ?? 0),
    processed: Number(row?.processed ?? 0),
    ignored: Number(row?.ignored ?? 0),
    total: Number(row?.total ?? 0),
  };
}

export function createInboxRoutes(db: Db): Hono {
  const api = new Hono();

  api.get('/inbox/counts', (c) => {
    const source = c.req.query('sourcePlugin') || c.req.query('source') || undefined;
    return c.json(computeInboxCounts(db, source));
  });

  api.get('/inbox/sources', async (c) => {
    const surface = await getActivePluginSurface();
    const sources = surface.inboxSources.map(({ pluginId, adapter }) => {
      let lastSignalAt: string | null = null;
      let cursorUpdatedAt: string | null = null;
      try {
        const sigRow = db
          .prepare<{ ts: number | null }>(
            'SELECT MAX(ts_ms) AS ts FROM inbox_signal WHERE source_plugin = ?',
          )
          .get(adapter.id);
        if (sigRow?.ts && Number.isFinite(sigRow.ts) && sigRow.ts > 0) {
          lastSignalAt = new Date(sigRow.ts).toISOString();
        }
        const curRow = db
          .prepare<{ ts: string | null }>(
            'SELECT MAX(updated_at) AS ts FROM inbox_source_cursor WHERE source_plugin = ?',
          )
          .get(adapter.id);
        if (curRow?.ts) cursorUpdatedAt = curRow.ts;
      } catch {
        // ignore minimal DB test fixtures
      }
      return {
        id: adapter.id,
        pluginId,
        label: adapter.label,
        supportsWebhook: Boolean(adapter.handleWebhook),
        supportsPoll: Boolean(adapter.pollEvents),
        supportsAssetProxy: Boolean(adapter.proxyAsset),
        lastPolledAt: getLastInboxPollAt(adapter.id) ?? cursorUpdatedAt,
        lastSignalAt,
        counts: computeInboxCounts(db, adapter.id),
      };
    });
    return c.json({
      sources,
      totals: computeInboxCounts(db),
    });
  });

  api.get('/inbox/events', (c) => {
    const rawStatus = c.req.query('status') || 'all';
    const status: InboxHandlingStatus | 'all' =
      rawStatus === 'all' || (INBOX_HANDLING_STATUSES as readonly string[]).includes(rawStatus)
        ? (rawStatus as InboxHandlingStatus | 'all')
        : 'all';
    const rawKind = c.req.query('kind') || '';
    const kind: InboxEventKind | undefined = (INBOX_EVENT_KINDS as readonly string[]).includes(rawKind)
      ? (rawKind as InboxEventKind)
      : undefined;
    const sourcePlugin = c.req.query('sourcePlugin') || c.req.query('source') || undefined;
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 80) || 80, 1), 300);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();

    let events = listInboxEvents(db, {
      status,
      ...(sourcePlugin ? { sourcePlugin } : {}),
      ...(kind ? { kind } : {}),
      limit: q ? 300 : limit,
    });

    if (q) {
      events = events
        .filter(
          (ev) =>
            ev.title.toLowerCase().includes(q) ||
            ev.sender.toLowerCase().includes(q) ||
            ev.channelName.toLowerCase().includes(q) ||
            (ev.trackerKey && ev.trackerKey.toLowerCase().includes(q)) ||
            (ev.linkedItemId && ev.linkedItemId.toLowerCase().includes(q)),
        )
        .slice(0, limit);
    }

    return c.json({
      events,
      counts: computeInboxCounts(db, sourcePlugin),
    });
  });

  api.get('/inbox/signals', (c) => {
    const sourcePlugin = c.req.query('sourcePlugin') || undefined;
    const channelId = c.req.query('channelId') || undefined;
    const keyword = c.req.query('q') || undefined;
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 60) || 60, 1), 300);
    return c.json({
      signals: queryRecentSignals(db, {
        ...(sourcePlugin ? { sourcePlugin } : {}),
        ...(channelId ? { channelId } : {}),
        ...(keyword ? { keyword } : {}),
        limit,
      }),
    });
  });

  api.get('/inbox/events/:id', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const event = getInboxEvent(db, id);
    if (!event) throw new NotFoundError(`Inbox event not found: ${id}`);
    let linkedItem = null;
    if (event.linkedItemId) {
      try {
        linkedItem = getItem(db, event.linkedItemId);
      } catch {
        linkedItem = null;
      }
    }
    return c.json({ event, linkedItem });
  });

  api.post('/inbox/events/:id/status', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c);
    const handlingStatus = String(body.handlingStatus ?? body.status ?? '').trim();
    if (!(INBOX_HANDLING_STATUSES as readonly string[]).includes(handlingStatus)) {
      throw new ValidationError(
        `handlingStatus must be one of: ${INBOX_HANDLING_STATUSES.join(', ')}`,
      );
    }
    const reason = typeof body.reason === 'string' ? body.reason : null;
    const event = updateInboxEventStatus(db, id, {
      handlingStatus: handlingStatus as InboxHandlingStatus,
      handlingSource: 'human',
      handlingReason: reason,
    });
    const negativeSampleId = event.negativeSampleId ?? null;
    if (negativeSampleId !== null) {
      const surface = await getActivePluginSurface();
      const locale: LocaleCode = readInstallation().config?.locale ?? 'en';
      return c.json({
        event,
        counts: computeInboxCounts(db),
        negativeSampleId,
        suggestedQuickTags: suggestedQuickTagsForModule('inbox', {
          locale,
          pluginTags: surface.quickTags,
        }),
      });
    }
    return c.json({
      event,
      counts: computeInboxCounts(db),
      negativeSampleId: null,
    });
  });

  api.post('/inbox/events/:id/promote', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c).catch(() => ({} as Body));
    const kind: ItemKind | undefined =
      typeof body.kind === 'string' && (ITEM_KINDS as readonly string[]).includes(body.kind)
        ? (body.kind as ItemKind)
        : undefined;
    const projectKeys = Array.isArray(body.projectKeys)
      ? body.projectKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : typeof body.projectKey === 'string' && body.projectKey.trim()
        ? [body.projectKey.trim()]
        : undefined;
    const promoted = promoteInboxEventToItem(db, id, {
      ...(kind ? { kind } : {}),
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(typeof body.description === 'string' ? { description: body.description } : {}),
      ...(projectKeys ? { projectKeys } : {}),
      ...(typeof body.priority === 'number' ? { priority: body.priority } : {}),
      actor: 'human',
    });
    return c.json(
      {
        ...promoted,
        counts: computeInboxCounts(db),
      },
      promoted.created ? 201 : 200,
    );
  });

  api.post('/inbox/events/:id/link', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c);
    const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
    if (!itemId) throw new ValidationError('itemId is required');
    const event = linkInboxEventToItem(db, id, itemId, 'human');
    return c.json({ event, counts: computeInboxCounts(db) });
  });

  api.post('/inbox/events/:id/dispatch', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readBody(c).catch(() => ({} as Body));
    const useWorktree =
      body.useWorktree === 'always' || body.useWorktree === 'never' || body.useWorktree === 'auto'
        ? body.useWorktree
        : 'auto';
    const dispatched = await dispatchAgentSession(db, {
      inboxEventId: id,
      runtimeId: typeof body.runtimeId === 'string' ? body.runtimeId : undefined,
      itemId: typeof body.itemId === 'string' ? body.itemId : null,
      projectKey: typeof body.projectKey === 'string' ? body.projectKey : null,
      cwd: typeof body.cwd === 'string' ? body.cwd : null,
      baseBranch: typeof body.baseBranch === 'string' && body.baseBranch.trim() ? body.baseBranch.trim() : null,
      title: typeof body.title === 'string' ? body.title : null,
      prompt: typeof body.prompt === 'string' ? body.prompt : null,
      useWorktree,
      focusApp: body.focusApp === true,
      origin: 'navmark_manual',
    });
    return c.json({
      ...dispatched,
      event: getInboxEvent(db, id),
      counts: computeInboxCounts(db),
    });
  });

  api.post('/inbox/triage', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c).catch(() => ({} as Body));
    const shouldPoll = body.poll !== false && body.pollFirst !== false;
    const polled = shouldPoll
      ? await pollPluginInboxSources(db)
      : { polled: 0, upsertedEvents: 0, insertedSignals: 0 };
    const limit =
      typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : undefined;
    const sourcePlugin =
      typeof body.sourcePlugin === 'string' && body.sourcePlugin.trim()
        ? body.sourcePlugin.trim()
        : undefined;
    const triage = await triageInboxWithPlugins(db, {
      ...(limit !== undefined ? { limit } : {}),
      ...(sourcePlugin ? { sourcePlugin } : {}),
      triggerSource: 'manual',
      autoPromote: body.autoPromote !== false,
      autoDispatch: body.autoDispatch === true,
    });
    return c.json({
      ...triage,
      polled,
      polledCount: polled.upsertedEvents,
      triage,
      counts: computeInboxCounts(db, sourcePlugin),
    });
  });

  api.post('/inbox/webhooks/:sourceId', async (c) => {
    const sourceId = decodeURIComponent(c.req.param('sourceId'));
    const surface = await getActivePluginSurface();
    const matched =
      surface.inboxSources.find(
        (s) => s.adapter.id === sourceId || s.pluginId === sourceId,
      ) ??
      (sourceId === 'default'
        ? surface.inboxSources.find((s) => s.adapter.id === 'webhook')
        : undefined);

    if (!matched?.adapter.handleWebhook) {
      throw new NotFoundError(`No webhook-capable inbox source registered for '${sourceId}'`);
    }

    const rawBody = await c.req.text();
    const headers: Record<string, string | undefined> = {};
    c.req.raw.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const ctx = createPluginContext(db, matched.pluginId);
    const batch = await matched.adapter.handleWebhook(ctx, {
      headers,
      rawBody,
    });
    const ingested = ingestInboxBatch(db, matched.adapter.id, batch);
    return c.json({
      ok: true,
      sourceId: matched.adapter.id,
      ...ingested,
    });
  });

  api.get('/plugins/:pluginId/assets/*', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const pluginId = decodeURIComponent(c.req.param('pluginId'));
    const prefix = `/api/plugins/${c.req.param('pluginId')}/assets/`;
    const pathname = new URL(c.req.url).pathname;
    const assetPath = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
    if (!assetPath) throw new ValidationError('Asset path cannot be empty');

    const surface = await getActivePluginSurface();
    const entry = surface.inboxSources.find(
      (s) =>
        (s.pluginId === pluginId || s.adapter.id === pluginId) &&
        typeof s.adapter.proxyAsset === 'function',
    );
    if (!entry?.adapter.proxyAsset) {
      throw new NotFoundError(`Plugin '${pluginId}' does not expose an asset proxy`);
    }

    const proxied = await withPluginBoundary<Response | null>(
      db,
      {
        pluginId: entry.pluginId,
        hookName: `inbox.${entry.adapter.id}.proxyAsset`,
        timeoutMs: 12_000,
        fallback: null,
      },
      (signal) =>
        entry.adapter.proxyAsset!(createPluginContext(db, entry.pluginId, signal), assetPath),
    );
    if (!proxied) throw new NotFoundError(`Asset unavailable: ${assetPath}`);

    const buf = await proxied.arrayBuffer();
    const contentType = proxied.headers.get('content-type') || 'application/octet-stream';
    return c.body(new Uint8Array(buf), proxied.status as 200, {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=300',
    });
  });

  return api;
}
