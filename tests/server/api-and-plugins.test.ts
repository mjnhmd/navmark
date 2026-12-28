import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { SCHEMA_VERSION } from '../../src/db/schema.js';
import { upsertAgentSession } from '../../src/domain/agentSessions.js';
import { recordAutomationStep } from '../../src/domain/automationAudit.js';
import {
  getInboxEvent,
  ingestInboxBatch,
  promoteInboxEventToItem,
  triagePendingInboxEvents,
} from '../../src/domain/inbox.js';
import { readInstallation, writeInstallation } from '../../src/domain/installation.js';
import { createItem, getItemDetail } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
import { createRule } from '../../src/domain/rules.js';
import { DEFAULT_PORT } from '../../src/domain/types.js';
import {
  createApp,
  registerInMemoryPlugins,
  serve,
} from '../../src/server/index.js';
import type { EventDispatchedPayload, NavMarkPlugin } from '../../src/shared/pluginSdk.js';

describe('src/server HTTP API, plugin boundary fault-isolation & SPA serving', () => {
  let navHome = '';
  let agentHome = '';
  let prevNavHome: string | undefined;
  let prevAgentHome: string | undefined;
  let db: Db | null = null;

  beforeEach(() => {
    prevNavHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    navHome = mkdtempSync(join(tmpdir(), 'navmark-srv-home-'));
    agentHome = mkdtempSync(join(tmpdir(), 'navmark-srv-agent-'));
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    registerInMemoryPlugins([]);

    const cfg = writeInstallation({
      locale: 'en',
      projectRoots: [],
      agents: [],
    });
    db = openDb(cfg.dbPath);
  });

  afterEach(() => {
    registerInMemoryPlugins([]);
    try {
      db?.close();
    } catch {
      // ignore
    }
    db = null;
    if (prevNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevNavHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (navHome) rmSync(navHome, { recursive: true, force: true });
    if (agentHome) rmSync(agentHome, { recursive: true, force: true });
  });

  it('reports port 4790 default, serves /api/health & /api/bootstrap, and binds ephemeral port 0 cleanly', async () => {
    expect(DEFAULT_PORT).toBe(4790);

    const webDist = join(navHome, 'fake-web-dist');
    mkdirSync(webDist, { recursive: true });
    writeFileSync(
      join(webDist, 'index.html'),
      '<!doctype html><html><head><title>NavMark</title></head><body><div id="root"></div></body></html>',
      'utf8',
    );

    const server = serve(db!, {
      host: '127.0.0.1',
      port: 0,
      webDir: webDist,
      scheduler: false,
      silent: true,
      writeRuntimeFile: false,
    });

    try {
      await new Promise<void>((resolveReady) => {
        if (server.listening) resolveReady();
        else server.once('listening', () => resolveReady());
      });
      const addr = server.address() as AddressInfo;
      expect(addr.port).toBeGreaterThan(0);

      const base = `http://127.0.0.1:${addr.port}`;
      const healthRes = await fetch(`${base}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; schemaVersion: number };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.schemaVersion).toBe(SCHEMA_VERSION);

      const bootRes = await fetch(`${base}/api/bootstrap`);
      expect(bootRes.status).toBe(200);
      const bootJson = (await bootRes.json()) as {
        brand: string;
        defaultPort: number;
        locale: string;
      };
      expect(bootJson.brand).toBe('navmark');
      expect(bootJson.defaultPort).toBe(4790);
      expect(bootJson.locale).toBe('en');

      // SPA fallback for client routes
      const spaRes = await fetch(`${base}/workbench`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('<title>NavMark</title>');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('ingests webhooks, promotes items, fires onEventDispatched, and previews tracker comments via NavMarkPlugin', async () => {
    const dispatchedPayloads: EventDispatchedPayload[] = [];
    const customPlugin: NavMarkPlugin = {
      id: 'acme-plugin',
      version: '1.0.0',
      displayName: { en: 'Acme Test Plugin', 'zh-CN': 'Acme 测试插件' },
      inboxSources: [
        {
          id: 'acme-hook',
          label: 'Acme Signal Hook',
          async handleWebhook(_ctx, req) {
            const parsed = JSON.parse(req.rawBody) as { id: string; title: string; ticket: string };
            const now = Date.now();
            return {
              events: [
                {
                  externalEventId: parsed.id,
                  channelType: 'webhook',
                  channelName: 'acme-alerts',
                  sender: 'ci-bot',
                  title: parsed.title,
                  kind: 'bug',
                  trackerKey: parsed.ticket,
                  firstTsMs: now,
                  lastTsMs: now,
                  messageCount: 1,
                  inputFingerprint: `fp-${parsed.id}`,
                },
              ],
            };
          },
          async onEventDispatched(_ctx, payload) {
            dispatchedPayloads.push(payload);
          },
          async proxyAsset(_ctx, assetPath) {
            return new Response(`asset:${assetPath}`, {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            });
          },
        },
      ],
      issueTrackers: [
        {
          id: 'acme-tracker',
          label: 'Acme Tracker',
          extractKeys: (texts) =>
            texts.flatMap((t) => [...t.matchAll(/\b(ACME-\d+)\b/g)].map((m) => m[1]!)),
          resolveLinks: (item) =>
            item.trackerKey
              ? [
                  {
                    trackerId: 'acme-tracker',
                    label: 'Acme Tracker',
                    key: item.trackerKey,
                    url: `https://tracker.example.com/issues/${item.trackerKey}`,
                  },
                ]
              : [],
          async syncItemComment(_ctx, opts) {
            return {
              itemId: opts.item.id,
              trackerKey: opts.item.trackerKey ?? 'ACME-42',
              attempted: true,
              posted: !opts.dryRun,
              dryRun: Boolean(opts.dryRun),
              milestone: opts.manualMilestone ?? 'progress',
              commentBody: opts.manualBody ?? `[NavMark] ${opts.item.id}: ${opts.item.title}`,
              commentId: opts.dryRun ? null : 'cmt-101',
              commentUrl: opts.dryRun ? null : 'https://tracker.example.com/issues/ACME-42#cmt-101',
            };
          },
        },
      ],
    };

    registerInMemoryPlugins([customPlugin]);
    const app = createApp(db!);
    const localHeaders = {
      'content-type': 'application/json',
      host: '127.0.0.1:4790',
      origin: 'http://127.0.0.1:4790',
    };

    // 1. Inbound webhook (external callers hit /api/inbox/webhooks/:sourceId without browser Origin)
    const hookRes = await app.request('http://127.0.0.1:4790/api/inbox/webhooks/acme-hook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: '127.0.0.1:4790' },
      body: JSON.stringify({
        id: 'evt-900',
        title: 'Crash when token cache rotates',
        ticket: 'ACME-42',
      }),
    });
    expect(hookRes.status).toBe(200);
    const hookJson = (await hookRes.json()) as { upsertedEvents: number };
    expect(hookJson.upsertedEvents).toBe(1);

    // 2. List inbox events and dispatch manual session -> verifies post-commit onEventDispatched fires!
    const listRes = await app.request('http://127.0.0.1:4790/api/inbox/events');
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { events: Array<{ id: string; title: string }> };
    expect(listJson.events.length).toBe(1);
    const eventId = listJson.events[0]!.id;

    const dispatchRes = await app.request(
      `http://127.0.0.1:4790/api/inbox/events/${encodeURIComponent(eventId)}/dispatch`,
      {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ cwd: navHome }),
      },
    );
    expect(dispatchRes.status).toBe(200);
    const dispatchJson = (await dispatchRes.json()) as {
      session: { sessionId: string };
      itemId: string | null;
    };
    expect(dispatchJson.session.sessionId).toBeTruthy();
    expect(dispatchJson.itemId).toMatch(/^BUG-/);
    expect(dispatchedPayloads.length).toBe(1);
    expect(dispatchedPayloads[0]!.event.id).toBe(eventId);
    expect(dispatchedPayloads[0]!.origin).toBe('navmark_manual');

    // 3. Tracker comment preview & post
    const itemId = dispatchJson.itemId!;
    const previewRes = await app.request(
      `http://127.0.0.1:4790/api/items/${encodeURIComponent(itemId)}/tracker-comments/preview`,
      {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      dryRun: boolean;
      posted: boolean;
      commentBody: string;
    };
    expect(previewJson.dryRun).toBe(true);
    expect(previewJson.posted).toBe(false);
    expect(previewJson.commentBody).toContain(itemId);

    // 4. Plugin asset proxy
    const assetRes = await app.request(
      'http://127.0.0.1:4790/api/plugins/acme-hook/assets/screenshots/err.png',
    );
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe('asset:screenshots/err.png');
  });

  it('fault-isolates a throwing plugin inside withPluginBoundary without breaking core item/inbox mutations', async () => {
    const brokenPlugin: NavMarkPlugin = {
      id: 'broken-plugin',
      version: '0.1.0',
      displayName: 'Broken Plugin',
      inboxSources: [
        {
          id: 'broken-hook',
          label: 'Broken Hook',
          async handleWebhook(_ctx, _req) {
            const now = Date.now();
            return {
              events: [
                {
                  externalEventId: 'evt-broken-1',
                  title: 'Signal with throwing post-dispatch callback',
                  kind: 'bug',
                  firstTsMs: now,
                  lastTsMs: now,
                  inputFingerprint: 'fp-broken-1',
                },
              ],
            };
          },
          async onEventDispatched() {
            throw new Error('Simulated external chat ack outage');
          },
          async collectItemOrigins() {
            throw new Error('Simulated external origin fetch failure');
          },
        },
      ],
    };

    registerInMemoryPlugins([brokenPlugin]);
    const app = createApp(db!);
    const localHeaders = {
      'content-type': 'application/json',
      host: '127.0.0.1:4790',
      origin: 'http://127.0.0.1:4790',
    };

    await app.request('http://127.0.0.1:4790/api/inbox/webhooks/broken-hook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: '127.0.0.1:4790' },
      body: '{}',
    });

    const listJson = (await (
      await app.request('http://127.0.0.1:4790/api/inbox/events')
    ).json()) as { events: Array<{ id: string }> };
    const eventId = listJson.events[0]!.id;

    // Dispatch succeeds AND records an automation_step(status='warning') instead of rolling back!
    const dispatchRes = await app.request(
      `http://127.0.0.1:4790/api/inbox/events/${encodeURIComponent(eventId)}/dispatch`,
      {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ cwd: navHome }),
      },
    );
    expect(dispatchRes.status).toBe(200);

    const warnRow = db!
      .prepare<{ status: string; module: string }>(
        `SELECT status, module FROM automation_step WHERE module = 'plugin:broken-plugin' AND status = 'warning' LIMIT 1`,
      )
      .get();
    expect(warnRow?.status).toBe('warning');

    // External origins endpoint also returns [] gracefully instead of HTTP 500
    const created = createItem(db!, { kind: 'bug', title: 'Test origin fault isolation' });
    const originsRes = await app.request(
      `http://127.0.0.1:4790/api/items/${encodeURIComponent(created.item.id)}/external-origins`,
    );
    expect(originsRes.status).toBe(200);
    const originsJson = (await originsRes.json()) as { threads: unknown[] };
    expect(originsJson.threads).toEqual([]);
  });

  it('probes candidate trusted verification commands via POST /api/projects/:key/commands/probe', async () => {
    const repoDir = join(navHome, 'sample-probe-repo');
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, 'package.json'),
      JSON.stringify(
        {
          name: 'sample-probe-repo',
          version: '1.0.0',
          scripts: {
            test: 'vitest run',
            typecheck: 'tsc --noEmit',
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const project = addProjectByRemote(db!, 'https://github.com/acme/sample-probe-repo.git');
    const now = new Date().toISOString();
    db!
      .prepare(
        `INSERT INTO checkout (project_id, path, kind, default_branch, state, created_at, updated_at)
         VALUES (?, ?, 'clone', 'main', 'ok', ?, ?)`,
      )
      .run(project.id, repoDir, now, now);

    const app = createApp(db!);
    const probeRes = await app.request(
      `http://127.0.0.1:4790/api/projects/${encodeURIComponent(project.projectKey)}/commands/probe`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: '127.0.0.1:4790',
          origin: 'http://127.0.0.1:4790',
        },
        body: '{}',
      },
    );
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as {
      projectKey: string;
      candidates: Array<{ kind: string; executable: string; args: string[] }>;
    };
    expect(probeJson.projectKey).toBe('github.com/acme/sample-probe-repo');
    expect(probeJson.candidates.length).toBeGreaterThanOrEqual(2);
    expect(
      probeJson.candidates.some((c) => c.kind === 'test' && c.executable === 'npm'),
    ).toBe(true);
  });

  it('triages inbox events with channel reply context, closed-issue fast path, auto-dispatch, and 0-token poll cache', async () => {
    const repoDir = join(navHome, 'checkout-repo');
    mkdirSync(repoDir, { recursive: true });
    const project = addProjectByRemote(db!, 'https://github.com/acme/checkout-repo.git');
    const nowIso = new Date().toISOString();
    db!
      .prepare(
        `INSERT INTO checkout (project_id, path, kind, default_branch, state, created_at, updated_at)
         VALUES (?, ?, 'clone', 'main', 'ok', ?, ?)`,
      )
      .run(project.id, repoDir, nowIso, nowIso);

    const baseTs = 1_797_500_000_000;
    ingestInboxBatch(db!, 'chat-im', {
      events: [
        {
          externalEventId: 'ev-answered',
          channelId: 'chan-1',
          channelType: 'group_chat',
          channelName: 'eng-room',
          sender: 'alice',
          title: 'Can we change the app logo in today build?',
          kind: 'question',
          firstTsMs: baseTs,
          lastTsMs: baseTs,
          inputFingerprint: 'fp-answered',
        },
        {
          externalEventId: 'ev-meeting',
          channelId: 'chan-2',
          channelType: 'group_chat',
          channelName: 'planning',
          sender: 'bob',
          title: 'Is 4pm ok in room B5M5?',
          kind: 'progress',
          firstTsMs: baseTs + 1000,
          lastTsMs: baseTs + 1000,
          inputFingerprint: 'fp-meeting',
        },
        {
          externalEventId: 'ev-closed-ticket',
          channelId: 'chan-3',
          channelType: 'group_chat',
          channelName: 'triage',
          sender: 'carol',
          title: 'Please check ACME-100',
          kind: 'bug',
          trackerKey: 'ACME-100',
          firstTsMs: baseTs + 2000,
          lastTsMs: baseTs + 2000,
          inputFingerprint: 'fp-closed',
        },
        {
          externalEventId: 'ev-open-bug',
          channelId: 'chan-4',
          channelType: 'group_chat',
          channelName: 'triage',
          sender: 'dave',
          title: 'NullPointerException on login submit (ACME-200)',
          kind: 'bug',
          trackerKey: 'ACME-200',
          firstTsMs: baseTs + 5000,
          lastTsMs: baseTs + 5000,
          inputFingerprint: 'fp-bug',
        },
        {
          externalEventId: 'ev-ambiguous',
          channelId: 'chan-5',
          channelType: 'direct_chat',
          channelName: 'eve',
          sender: 'eve',
          title: 'Something felt odd earlier',
          kind: 'question',
          firstTsMs: baseTs + 6000,
          lastTsMs: baseTs + 6000,
          inputFingerprint: 'fp-ambig',
        },
      ],
      signals: [
        {
          signalId: 'sig-1',
          channelId: 'chan-1',
          channelType: 'group_chat',
          channelName: 'eng-room',
          sender: 'alice',
          isSelf: false,
          tsMs: baseTs,
          contentText: 'Can we change the app logo in today build?',
        },
        {
          signalId: 'sig-2',
          channelId: 'chan-1',
          channelType: 'group_chat',
          channelName: 'eng-room',
          sender: 'self',
          isSelf: true,
          tsMs: baseTs + 60_000,
          contentText: 'Yes, safe to replace.',
        },
      ],
    });

    const promptsSeen: string[] = [];
    const autoDispatched: string[] = [];

    const firstPoll = await triagePendingInboxEvents(db!, {
      triggerSource: 'poll',
      autoDispatch: true,
      autoDispatchCutoverMs: baseTs,
      issueLookup: async (key) => {
        if (key === 'ACME-100') {
          return {
            trackerId: 'acme',
            key: 'ACME-100',
            url: null,
            title: 'Old fixed issue',
            status: 'Closed',
            isClosed: true,
            assignedToSelf: true,
          };
        }
        if (key === 'ACME-200') {
          return {
            trackerId: 'acme',
            key: 'ACME-200',
            url: null,
            title: 'Login NPE',
            status: 'Open',
            isClosed: false,
            assignedToSelf: true,
          };
        }
        return null;
      },
      dispatchEvent: async ({ item, projectKey }) => {
        autoDispatched.push(`${item.id}:${projectKey}`);
        return { sessionId: 'ext-sess-200' };
      },
      transport: async (req) => {
        const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
        promptsSeen.push(userMsg);
        const idOf = (titleSub: string) => {
          const block = userMsg
            .split('#### Event ')
            .slice(1)
            .find((b) => b.includes(titleSub));
          return block?.split('\n')[0]?.trim() ?? '';
        };
        return {
          text: JSON.stringify({
            decisions: [
              {
                eventId: idOf('Can we change the app logo'),
                action: 'resolve',
                confidence: 'high',
                reason: 'Answered in channel by [SELF]: Yes, safe to replace.',
              },
              {
                eventId: idOf('Is 4pm ok'),
                action: 'ignore',
                confidence: 'high',
                reason: 'Meeting schedule coordination',
              },
              {
                eventId: idOf('NullPointerException on login'),
                action: 'promote_bug',
                confidence: 'high',
                projectKey: project.projectKey,
                shouldAutoDispatch: true,
                reason: 'Open bug ACME-200 assigned to user',
              },
              {
                eventId: idOf('Something felt odd'),
                action: 'keep_pending',
                confidence: 'low',
                reason: 'Needs concrete reproduction details',
              },
            ],
          }),
          model: 'test-brain',
        };
      },
    });

    expect(promptsSeen).toHaveLength(1);
    expect(promptsSeen[0]).toContain('[AFTER] [SELF]: Yes, safe to replace.');
    expect(promptsSeen[0]).not.toContain('ACME-100'); // closed issue resolved deterministically before LLM
    expect(firstPoll.resolved).toBe(2); // ACME-100 deterministic + ev-answered AI resolve
    expect(firstPoll.ignored).toBe(1);
    expect(firstPoll.promoted).toHaveLength(1);
    expect(firstPoll.dispatched).toBe(1);
    expect(autoDispatched).toEqual([`${firstPoll.promoted[0]!.id}:${project.projectKey}`]);

    // keep_pending event persists AI triage note without leaving pending state
    const keptPending = db!
      .prepare<{ handling_status: string; handling_source: string | null; handling_reason: string | null }>(
        "SELECT handling_status, handling_source, handling_reason FROM inbox_event WHERE title LIKE '%Something felt odd%'",
      )
      .get();
    expect(keptPending?.handling_status).toBe('pending');
    expect(keptPending?.handling_source).toBeNull();
    expect(keptPending?.handling_reason).toBe('Needs concrete reproduction details');

    // Second poll with unchanged context skips cached low-confidence pending event with 0 LLM calls & 0 runs
    const secondPoll = await triagePendingInboxEvents(db!, {
      triggerSource: 'poll',
      transport: async () => {
        promptsSeen.push('unexpected');
        return { text: '{"decisions":[]}', model: 'test-brain' };
      },
    });
    expect(secondPoll.runId).toBe('');
    expect(secondPoll.scanned).toBe(0);
    expect(promptsSeen).toHaveLength(1);

    // HTTP POST /api/inbox/triage spreads top-level InboxTriageBatchResult fields for Web UI
    const app = createApp(db!);
    const httpRes = await app.request('http://127.0.0.1:4790/api/inbox/triage', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: '127.0.0.1:4790',
        origin: 'http://127.0.0.1:4790',
      },
      body: JSON.stringify({ poll: false }),
    });
    expect(httpRes.status).toBe(200);
    const httpJson = (await httpRes.json()) as {
      scanned: number;
      promoted: unknown[];
      counts: { pending: number };
    };
    expect(typeof httpJson.scanned).toBe('number');
    expect(Array.isArray(httpJson.promoted)).toBe(true);
    expect(httpJson.counts.pending).toBe(1); // only ev-ambiguous remains pending

    const ambigRow = db!
      .prepare<{ id: string }>("SELECT id FROM inbox_event WHERE external_event_id = 'ev-ambiguous'")
      .get();
    expect(getInboxEvent(db!, ambigRow!.id)?.handlingStatus).toBe('pending');
  });

  it('passes mentionsUser/[MENTIONS_USER] to triage LLM and auto-dispatches unassigned open tracker bugs', async () => {
    const repoDir = join(navHome, 'repo-unassigned');
    mkdirSync(repoDir, { recursive: true });
    const project = addProjectByRemote(db!, 'https://github.com/acme/desktop-app.git');
    const nowIso = new Date().toISOString();
    db!
      .prepare(
        `INSERT INTO checkout (project_id, path, kind, default_branch, state, created_at, updated_at)
         VALUES (?, ?, 'clone', 'main', 'ok', ?, ?)`,
      )
      .run(project.id, repoDir, nowIso, nowIso);

    const baseTs = Date.now() - 30_000;
    ingestInboxBatch(db!, 'chat-plugin', {
      events: [
        {
          externalEventId: 'ev-unassigned-atme',
          channelId: 'group-1',
          channelType: 'group_chat',
          channelName: 'support-group',
          sender: 'qa-bot',
          title: 'Desktop client crashes during live session',
          kind: 'bug',
          trackerKey: 'ACME-301',
          firstTsMs: baseTs,
          lastTsMs: baseTs,
          inputFingerprint: 'fp-unassigned-301',
          payload: {
            messages: [
              {
                msg_id: 'm-301',
                sender: 'qa-bot',
                ts_ms: baseTs,
                content: 'ACME-301 Desktop client crashes frequently @OwnerHandle please check',
                at_me: true,
              },
            ],
          },
        },
      ],
    });

    const seenPrompts: string[] = [];
    const dispatchedItems: string[] = [];

    const res = await triagePendingInboxEvents(db!, {
      triggerSource: 'poll',
      autoDispatch: true,
      autoDispatchCutoverMs: baseTs - 1_000,
      issueLookup: async () => ({
        trackerId: 'acme',
        key: 'ACME-301',
        url: null,
        title: 'Desktop client crashes frequently',
        status: 'Open',
        isClosed: false,
        assignee: null,
        assignedToSelf: null,
      }),
      dispatchEvent: async ({ item, projectKey }) => {
        dispatchedItems.push(`${item.id}:${projectKey}`);
        return { sessionId: 'ext-sess-301' };
      },
      transport: async (req) => {
        const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
        seenPrompts.push(userMsg);
        const block = userMsg.split('#### Event ').slice(1)[0] ?? '';
        const eventId = block.split('\n')[0]?.trim() ?? '';
        return {
          text: JSON.stringify({
            decisions: [
              {
                eventId,
                action: 'promote_bug',
                confidence: 'high',
                projectKey: project.projectKey,
                shouldAutoDispatch: true,
                reason: 'Unassigned open bug explicitly mentioning user',
              },
            ],
          }),
          model: 'test-brain',
        };
      },
    });

    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain('mentionsUser=true');
    expect(seenPrompts[0]).toContain('[MENTIONS_USER]');
    expect(seenPrompts[0]).toContain('"assignedToSelf":null');
    expect(res.promoted).toHaveLength(1);
    expect(res.dispatched).toBe(1);
    expect(dispatchedItems).toEqual([`${res.promoted[0]!.id}:${project.projectKey}`]);
  });

  it('preserves plugin options on setup, scopes external sessions to projectRoots, stops live runtime sessions, catches 2h status rollbacks, and launches plugin targets', async () => {
    const workRoot = join(navHome, 'work-projects');
    const repoDir = join(workRoot, 'core-app');
    const scratchDir = join(navHome, 'personal-scratch-novel');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(scratchDir, { recursive: true });

    writeInstallation({
      locale: 'zh-CN',
      projectRoots: [workRoot],
      agents: [],
      plugins: [
        {
          package: '/opt/acme-plugin',
          options: { shadowMode: false, customKey: 'keep-me' },
        },
      ],
    });

    const project = addProjectByRemote(db!, 'https://github.com/acme/core-app.git');
    const nowIso = new Date().toISOString();
    db!
      .prepare(
        `INSERT INTO checkout (project_id, path, kind, default_branch, state, created_at, updated_at)
         VALUES (?, ?, 'clone', 'main', 'ok', ?, ?)`,
      )
      .run(project.id, repoDir, nowIso, nowIso);

    const stoppedIds: string[] = [];
    const launchedTargets: string[] = [];

    const seamPlugin: NavMarkPlugin = {
      id: 'seam-pack',
      version: '0.1.0',
      displayName: 'Seam Pack',
      agentRuntimes: [
        {
          id: 'seam-rt',
          displayName: 'Seam Runtime',
          capabilities: {
            structuredOutput: 'history_schema_validated',
            supportsResume: true,
            enforcesReadOnlySandbox: false,
            openDesktopApp: false,
            archiveQuotaRelease: true,
            subSessionRoles: true,
            externalSessionSync: true,
          },
          async probeStatus() {
            return { installed: true, reachable: true };
          },
          async executeStage() {
            throw new Error('not called in sync test');
          },
          async stopSession(sessionId) {
            stoppedIds.push(sessionId);
          },
          async syncExternalSessions(ctx) {
            // 1) In-scope work session with missing projectKey -> should map to project.projectKey
            ctx.upsertExternalSession({
              sessionId: 'ext-work-1',
              origin: 'external',
              projectKey: null,
              cwd: repoDir,
              title: 'Fix core-app login',
              status: 'running',
              settled: false,
            });
            // 2) Out-of-scope personal scratch chat -> MUST be filtered out!
            ctx.upsertExternalSession({
              sessionId: 'ext-novel-scratch-1',
              origin: 'external',
              projectKey: null,
              cwd: scratchDir,
              title: 'Novel chapter draft',
              status: 'idle',
              settled: true,
            });
            return { seen: 2, updated: 2, warnings: [] };
          },
        },
      ],
      launchTargets: [
        {
          id: 'seam-desktop',
          label: { en: 'Seam Desktop', 'zh-CN': 'Seam 桌面端' },
          hint: { en: 'Open in Seam Desktop', 'zh-CN': '在 Seam 桌面端打开' },
          async launch(params) {
            launchedTargets.push(`${params.subject}:${params.projectKey}:${params.cwd}`);
            return {
              target: 'seam-desktop',
              subject: params.subject,
              projectKey: params.projectKey,
              cwd: params.cwd,
              branch: params.branch,
              prompt: params.prompt,
              command: null,
              opened: 'seam-desktop://open',
              clipboardCopied: false,
              message: 'Opened Seam Desktop',
            };
          },
        },
        {
          id: 'seam-app',
          label: { en: 'Seam App', 'zh-CN': 'Seam 应用' },
          hint: { en: 'Bring Seam App to front', 'zh-CN': '唤起 Seam 应用' },
          requiresCheckout: false,
          async launch(params) {
            launchedTargets.push(`app:${params.subject}:${params.projectKey}:${params.cwd}`);
            return {
              target: 'seam-app',
              subject: params.subject,
              projectKey: params.projectKey || null,
              cwd: params.cwd || null,
              branch: params.branch,
              prompt: params.prompt,
              command: null,
              opened: 'SeamApp',
              clipboardCopied: false,
              message: 'Opened SeamApp',
            };
          },
        },
      ],
    };

    registerInMemoryPlugins([seamPlugin]);
    const app = createApp(db!);
    const localHeaders = {
      'content-type': 'application/json',
      host: '127.0.0.1:4790',
      origin: 'http://127.0.0.1:4790',
    };

    // 1. PUT /api/system/setup without `options` MUST preserve existing plugin options (`shadowMode: false`)
    const setupRes = await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'PUT',
      headers: localHeaders,
      body: JSON.stringify({
        plugins: [{ package: '/opt/acme-plugin' }],
      }),
    });
    expect(setupRes.status).toBe(200);
    const savedCfg = readInstallation().config!;
    expect(savedCfg.plugins[0]?.options).toEqual({ shadowMode: false, customKey: 'keep-me' });

    // 2. POST /api/sessions/sync maps work session projectKey, skips out-of-scope scratch chat, returns syncedCount
    const syncRes = await app.request('http://127.0.0.1:4790/api/sessions/sync', {
      method: 'POST',
      headers: localHeaders,
      body: '{}',
    });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as { syncedCount: number; drainedHooks: number };
    expect(typeof syncJson.syncedCount).toBe('number');

    const workSess = db!
      .prepare<{ project_key: string | null }>(
        "SELECT project_key FROM agent_session WHERE session_id = 'ext-work-1'",
      )
      .get();
    expect(workSess?.project_key).toBe(project.projectKey);
    const scratchSess = db!
      .prepare<{ session_id: string }>(
        "SELECT session_id FROM agent_session WHERE session_id = 'ext-novel-scratch-1'",
      )
      .get();
    expect(scratchSess).toBeUndefined();

    // 3. POST /api/sessions/:id/stop invokes runtime.stopSession; /app/open returns runtimeId even when opened=false
    const stopRes = await app.request('http://127.0.0.1:4790/api/sessions/ext-work-1/stop', {
      method: 'POST',
      headers: localHeaders,
      body: '{}',
    });
    expect(stopRes.status).toBe(200);
    expect(stoppedIds).toEqual(['ext-work-1']);

    const openAppRes = await app.request('http://127.0.0.1:4790/api/sessions/app/open', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ runtimeId: 'seam-rt' }),
    });
    expect(openAppRes.status).toBe(200);
    const openAppJson = (await openAppRes.json()) as { opened: boolean; runtimeId: string };
    expect(openAppJson.opened).toBe(false);
    expect(openAppJson.runtimeId).toBe('seam-rt');

    // 4. Manual inbox ignore returns negativeSampleId > 0 for QuickTagBar
    ingestInboxBatch(db!, 'chat-im', {
      events: [
        {
          externalEventId: 'ev-manual-ign',
          title: 'Noisy manual ignore test',
          kind: 'question',
          firstTsMs: Date.now(),
          lastTsMs: Date.now(),
          inputFingerprint: 'fp-man-ign',
        },
      ],
    });
    const ignRow = db!
      .prepare<{ id: string }>("SELECT id FROM inbox_event WHERE external_event_id = 'ev-manual-ign'")
      .get()!;
    const ignRes = await app.request(
      `http://127.0.0.1:4790/api/inbox/events/${encodeURIComponent(ignRow.id)}/status`,
      {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ handlingStatus: 'ignored' }),
      },
    );
    expect(ignRes.status).toBe(200);
    const ignJson = (await ignRes.json()) as { negativeSampleId: number | null; suggestedQuickTags: unknown[] };
    expect(typeof ignJson.negativeSampleId).toBe('number');
    expect(ignJson.negativeSampleId!).toBeGreaterThan(0);

    // 5. 2-hour human status rollback catches `auto_advance_status` & records `manual_status_rollback`
    const item = createItem(db!, {
      kind: 'requirement',
      title: 'Test rollback detection',
      status: 'released',
      projects: [project.projectKey],
    }).item;
    recordAutomationStep(db!, {
      stage: 'decide',
      module: 'board_lifecycle',
      action: 'auto_advance_status',
      targetKind: 'item',
      targetId: item.id,
      title: `Auto-advanced ${item.id} to released`,
      status: 'ok',
    });
    const patchRes = await app.request(
      `http://127.0.0.1:4790/api/items/${encodeURIComponent(item.id)}`,
      {
        method: 'PATCH',
        headers: localHeaders,
        body: JSON.stringify({ status: 'pending_test', version: item.version }),
      },
    );
    expect(patchRes.status).toBe(200);
    const negRow = db!
      .prepare<{ source_kind: string }>(
        "SELECT source_kind FROM negative_sample WHERE target_id = ? AND source_kind = 'manual_status_rollback'",
      )
      .get(item.id);
    expect(negRow?.source_kind).toBe('manual_status_rollback');

    // 6. Query filters (`steps?q=`) & UI TuningCategory + POST /api/launch
    const stepsRes = await app.request(
      `http://127.0.0.1:4790/api/automation/steps?q=${encodeURIComponent(item.id)}`,
    );
    expect(stepsRes.status).toBe(200);
    const stepsJson = (await stepsRes.json()) as { steps: Array<{ targetId: string }> };
    expect(stepsJson.steps.some((s) => s.targetId === item.id)).toBe(true);

    const tuningCreate = await app.request('http://127.0.0.1:4790/api/automation/tuning', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        category: 'triage_rule',
        priority: 'medium',
        module: 'inbox',
        title: 'Ignore B5M5 room booking chatter',
        question: 'Should room bookings be auto-ignored?',
      }),
    });
    expect(tuningCreate.status).toBe(201);
    const createdNote = ((await tuningCreate.json()) as { note: { id: number } }).note;
    const tuningAns = await app.request(
      `http://127.0.0.1:4790/api/automation/tuning/${createdNote.id}/answer`,
      {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ answer: 'Yes, ignore meeting room coordination', status: 'applied', injectToAi: true }),
      },
    );
    expect(tuningAns.status).toBe(200);
    expect(((await tuningAns.json()) as { note: { status: string } }).note.status).toBe('applied');

    const launchRes = await app.request('http://127.0.0.1:4790/api/launch', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        target: 'seam-desktop',
        subject: 'project',
        projectKey: project.projectKey,
      }),
    });
    expect(launchRes.status).toBe(200);
    expect(launchedTargets).toEqual([`project:${project.projectKey}:${repoDir}`]);

    const unlinkedItem = createItem(db!, {
      kind: 'bug',
      title: 'Unlinked POPO question without repository',
      actor: 'human',
    }).item;
    const strictLaunchRes = await app.request('http://127.0.0.1:4790/api/launch', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        target: 'seam-desktop',
        subject: 'item',
        itemId: unlinkedItem.id,
      }),
    });
    expect(strictLaunchRes.status).toBe(400);
    expect(((await strictLaunchRes.json()) as { message: string }).message).toContain(
      'has no linked project',
    );

    const flexibleLaunchRes = await app.request('http://127.0.0.1:4790/api/launch', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        target: 'seam-app',
        subject: 'item',
        itemId: unlinkedItem.id,
      }),
    });
    expect(flexibleLaunchRes.status).toBe(200);
    const flexibleBody = (await flexibleLaunchRes.json()) as {
      launched: boolean;
      projectKey: string | null;
      cwd: string | null;
      prompt: string | null;
      opened: string | null;
    };
    expect(flexibleBody.launched).toBe(true);
    expect(flexibleBody.projectKey).toBeNull();
    expect(flexibleBody.cwd).toBeNull();
    expect(flexibleBody.opened).toBe('SeamApp');
    expect(flexibleBody.prompt).toContain(unlinkedItem.id);
    expect(launchedTargets).toEqual([
      `project:${project.projectKey}:${repoDir}`,
      'app:item::',
    ]);

    // 7. PATCH /api/automation/budget accepts 2_000_000_000 (2B) and records warning step on dispatch failure
    const budgetRes = await app.request('http://127.0.0.1:4790/api/automation/budget', {
      method: 'PATCH',
      headers: localHeaders,
      body: JSON.stringify({ dailyTokenLimit: 2_000_000_000 }),
    });
    expect(budgetRes.status).toBe(200);
    expect(((await budgetRes.json()) as { dailyTokenLimit: number }).dailyTokenLimit).toBe(2_000_000_000);

    const failTs = Date.now();
    ingestInboxBatch(db!, 'chat-im', {
      events: [
        {
          externalEventId: 'ev-dispatch-fail',
          title: 'Desktop crash on preview close',
          kind: 'bug',
          firstTsMs: failTs,
          lastTsMs: failTs,
          inputFingerprint: 'fp-disp-fail',
        },
      ],
    });
    const suffixPrompt: string[] = [];
    const failTriage = await triagePendingInboxEvents(db!, {
      triggerSource: 'poll',
      autoDispatch: true,
      autoDispatchCutoverMs: failTs - 1_000,
      formatProjectLabel: () => 'Core Desktop App',
      dispatchEvent: async () => {
        throw new Error('Runtime bridge unavailable');
      },
      transport: async (req) => {
        const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
        suffixPrompt.push(userMsg);
        const evId = userMsg
          .split('#### Event ')
          .slice(1)
          .find((b) => b.includes('Desktop crash on preview close'))
          ?.split('\n')[0]
          ?.trim();
        return {
          text: JSON.stringify({
            decisions: [
              {
                eventId: evId,
                action: 'promote_bug',
                confidence: 'high',
                projectKey: 'acme/core-app', // suffix-only key should resolve to github.com/acme/core-app
                shouldAutoDispatch: true,
                reason: 'Concrete desktop crash',
              },
            ],
          }),
          model: 'test-brain',
        };
      },
    });
    expect(suffixPrompt[0]).toContain('(Core Desktop App) [local-checkout]');
    expect(failTriage.promoted).toHaveLength(1);
    expect(failTriage.dispatched).toBe(0);
    const failStep = db!
      .prepare<{ action: string; status: string; reason: string }>(
        "SELECT action, status, reason FROM automation_step WHERE action = 'auto_dispatch_failed' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(failStep?.status).toBe('warning');
    expect(failStep?.reason).toContain('Runtime bridge unavailable');

    // 8. Inbox & Workbench APIs surface lastDispatchFailure until a newer agent_session succeeds
    const promotedItemId = failTriage.promoted[0]!.id;
    const inboxFailRes = await app.request('http://127.0.0.1:4790/api/inbox/events?status=processed');
    expect(inboxFailRes.status).toBe(200);
    const inboxFailJson = (await inboxFailRes.json()) as {
      events: Array<{
        id: string;
        linkedItemId: string | null;
        lastDispatchFailure?: { error: string; at: string } | null;
      }>;
    };
    const failedEv = inboxFailJson.events.find((e) => e.linkedItemId === promotedItemId);
    expect(failedEv?.lastDispatchFailure?.error).toContain('Runtime bridge unavailable');

    const wbFailRes = await app.request(
      `http://127.0.0.1:4790/api/workbench/items/${encodeURIComponent(promotedItemId)}`,
    );
    expect(wbFailRes.status).toBe(200);
    const wbFailJson = (await wbFailRes.json()) as {
      lastDispatchFailure?: { error: string; at: string } | null;
    };
    expect(wbFailJson.lastDispatchFailure?.error).toContain('Runtime bridge unavailable');

    // Once a retry creates a live agent_session after the failure timestamp, failure warning clears
    const futureIso = new Date(Date.now() + 5_000).toISOString();
    upsertAgentSession(db!, {
      sessionId: 'sess-retry-ok',
      runtimePlugin: 'acme-runtime',
      origin: 'navmark_manual',
      projectKey: project.projectKey,
      cwd: repoDir,
      itemId: promotedItemId,
      inboxEventRef: failedEv!.id,
      title: 'Retry session',
      status: 'running',
      settled: false,
    });
    db!.prepare('UPDATE agent_session SET created_at = ? WHERE session_id = ?').run(
      futureIso,
      'sess-retry-ok',
    );

    const inboxClearedRes = await app.request('http://127.0.0.1:4790/api/inbox/events?status=processed');
    const inboxClearedJson = (await inboxClearedRes.json()) as {
      events: Array<{
        linkedItemId: string | null;
        lastDispatchFailure?: { error: string } | null;
      }>;
    };
    expect(
      inboxClearedJson.events.find((e) => e.linkedItemId === promotedItemId)?.lastDispatchFailure ?? null,
    ).toBeNull();

    const wbClearedRes = await app.request(
      `http://127.0.0.1:4790/api/workbench/items/${encodeURIComponent(promotedItemId)}`,
    );
    const wbClearedJson = (await wbClearedRes.json()) as {
      lastDispatchFailure?: { error: string } | null;
    };
    expect(wbClearedJson.lastDispatchFailure ?? null).toBeNull();
  });

  it('marks reopened linked inbox events back to processed with updated triage reason on promote', async () => {
    const existing = createItem(db!, {
      kind: 'bug',
      title: 'Report page Flutter init failure',
      actor: 'human',
    }).item;

    const t1 = Date.now() - 120_000;
    ingestInboxBatch(db!, 'chat-im', {
      events: [
        {
          externalEventId: 'ev-reopen-linked',
          channelId: 'group-ai',
          channelType: 'group_chat',
          channelName: 'AI Homework 1.2',
          sender: 'qa-user',
          title: 'Cannot view report on new build',
          kind: 'question',
          firstTsMs: t1,
          lastTsMs: t1,
          messageCount: 1,
          inputFingerprint: 'fp-reopen-1',
        },
      ],
    });

    const eventRow = db!
      .prepare<{ id: string }>(
        "SELECT id FROM inbox_event WHERE external_event_id = 'ev-reopen-linked'",
      )
      .get();
    const eventId = eventRow!.id;

    let llmCalls = 0;

    // 1. Initial AI triage merges event into existing item
    const first = await triagePendingInboxEvents(db!, {
      triggerSource: 'poll',
      transport: async () => {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            decisions: [
              {
                eventId,
                action: 'duplicate',
                confidence: 'high',
                duplicateItemId: existing.id,
                reason: 'Initial duplicate merge into existing bug',
              },
            ],
          }),
          model: 'test-brain',
        };
      },
    });
    expect(first.linkedDuplicates).toBe(1);
    expect(getInboxEvent(db!, eventId)?.handlingStatus).toBe('processed');
    expect(getInboxEvent(db!, eventId)?.linkedItemId).toBe(existing.id);

    // 2. Follow-up message reopens the AI-handled event back to pending while keeping linkedItemId
    const t2 = t1 + 60_000;
    ingestInboxBatch(db!, 'chat-im', {
      events: [
        {
          externalEventId: 'ev-reopen-linked',
          channelId: 'group-ai',
          channelType: 'group_chat',
          channelName: 'AI Homework 1.2',
          sender: 'qa-user',
          title: 'Cannot view report on new build',
          kind: 'question',
          firstTsMs: t1,
          lastTsMs: t2,
          messageCount: 2,
          inputFingerprint: 'fp-reopen-2',
        },
      ],
    });
    expect(getInboxEvent(db!, eventId)?.handlingStatus).toBe('pending');
    expect(getInboxEvent(db!, eventId)?.linkedItemId).toBe(existing.id);

    // 3. Re-triage returns promote_bug (medium confidence) -> must close back to processed & update reason
    const second = await triagePendingInboxEvents(db!, {
      triggerSource: 'poll',
      transport: async () => {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            decisions: [
              {
                eventId,
                action: 'promote_bug',
                confidence: 'medium',
                reason: 'Follow-up adds account info; still tracked under existing bug',
              },
            ],
          }),
          model: 'test-brain',
        };
      },
    });
    expect(second.promoted).toHaveLength(0);
    expect(second.linkedDuplicates).toBe(1);

    const afterSecond = getInboxEvent(db!, eventId);
    expect(afterSecond?.handlingStatus).toBe('processed');
    expect(afterSecond?.linkedItemId).toBe(existing.id);
    expect(afterSecond?.handlingReason).toBe(
      'Follow-up adds account info; still tracked under existing bug',
    );

    // 4. Subsequent poll must not loop LLM calls
    const third = await triagePendingInboxEvents(db!, {
      triggerSource: 'poll',
      transport: async () => {
        llmCalls += 1;
        return { text: '{"decisions":[]}', model: 'test-brain' };
      },
    });
    expect(third.scanned).toBe(0);
    expect(llmCalls).toBe(2);

    // 5. Idempotent promote on already-processed linked event preserves existing handlingReason
    const idempotent = promoteInboxEventToItem(db!, eventId, { actor: 'human' });
    expect(idempotent.created).toBe(false);
    expect(idempotent.event.handlingStatus).toBe('processed');
    expect(idempotent.event.handlingReason).toBe(
      'Follow-up adds account info; still tracked under existing bug',
    );

    // 6. Reopen again -> explicit human promote marks back to processed
    ingestInboxBatch(db!, 'chat-im', {
      events: [
        {
          externalEventId: 'ev-reopen-linked',
          channelId: 'group-ai',
          channelType: 'group_chat',
          channelName: 'AI Homework 1.2',
          sender: 'qa-user',
          title: 'Cannot view report on new build',
          kind: 'question',
          firstTsMs: t1,
          lastTsMs: t2 + 60_000,
          messageCount: 3,
          inputFingerprint: 'fp-reopen-3',
        },
      ],
    });
    expect(getInboxEvent(db!, eventId)?.handlingStatus).toBe('pending');
    const humanPromoted = promoteInboxEventToItem(db!, eventId, { actor: 'human' });
    expect(humanPromoted.created).toBe(false);
    expect(humanPromoted.event.handlingStatus).toBe('processed');
    expect(humanPromoted.event.handlingReason).toBe(`Promoted to ${existing.id}`);
  });

  it('rejects cross-origin webhook writes while keeping non-browser (curl/CI) ingestion working', async () => {
    const hookPlugin: NavMarkPlugin = {
      id: 'origin-guard-plugin',
      version: '1.0.0',
      displayName: { en: 'Origin Guard Plugin', 'zh-CN': '来源校验插件' },
      inboxSources: [
        {
          id: 'guard-hook',
          label: 'Guard Hook',
          async handleWebhook(_ctx, req) {
            const parsed = JSON.parse(req.rawBody) as { id: string; title: string };
            const now = Date.now();
            return {
              events: [
                {
                  externalEventId: parsed.id,
                  channelType: 'webhook',
                  channelName: 'guard-alerts',
                  sender: 'browser',
                  title: parsed.title,
                  kind: 'bug',
                  firstTsMs: now,
                  lastTsMs: now,
                  messageCount: 1,
                  inputFingerprint: `fp-${parsed.id}`,
                },
              ],
            };
          },
        },
      ],
    };

    registerInMemoryPlugins([hookPlugin]);
    const app = createApp(db!);
    const url = 'http://127.0.0.1:4790/api/inbox/webhooks/guard-hook';

    // A browser page can POST `text/plain` with no CORS preflight: cross-origin Origin MUST be rejected.
    const crossOrigin = await app.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        host: '127.0.0.1:4790',
        origin: 'http://evil.example',
      },
      body: JSON.stringify({ id: 'evt-cross-origin', title: 'injected from a web page' }),
    });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({ code: 'forbidden_origin' });

    // Same-site fetch metadata must also be rejected.
    const crossSiteFetch = await app.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        host: '127.0.0.1:4790',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ id: 'evt-cross-site', title: 'injected via Sec-Fetch-Site' }),
    });
    expect(crossSiteFetch.status).toBe(403);

    // Non-browser callers send neither header and must keep working without NAVMARK_TOKEN.
    const curlStyle = await app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: '127.0.0.1:4790' },
      body: JSON.stringify({ id: 'evt-curl', title: 'legitimate CI webhook' }),
    });
    expect(curlStyle.status).toBe(200);
    expect(await curlStyle.json()).toMatchObject({ upsertedEvents: 1 });

    const listJson = (await (
      await app.request('http://127.0.0.1:4790/api/inbox/events')
    ).json()) as { events: Array<{ title: string }> };
    expect(listJson.events.map((e) => e.title)).toEqual(['legitimate CI webhook']);
  });

  it('rejects external runtime dispatch without a linked project or local checkout, and auto-links selected project on start', async () => {
    const repoDir = join(navHome, 'repos', 'pc-client');
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'config.cpp'), 'int timeoutMs = 3000;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const project = addProjectByRemote(db!, 'https://gitlab.example.com/team/pc-client.git');
    const now = new Date().toISOString();
    db!.prepare(
      `INSERT INTO checkout (project_id, kind, path, local_path, state, created_at, updated_at)
       VALUES (?, 'clone', ?, ?, 'ok', ?, ?)`,
    ).run(project.id, repoDir, repoDir, now, now);

    const noCheckoutProject = addProjectByRemote(
      db!,
      'https://gitlab.example.com/team/no-checkout-repo.git',
    );

    const seenCwds: string[] = [];
    const extPlugin: NavMarkPlugin = {
      id: 'ext-kettu-test',
      version: '0.1.0',
      displayName: 'Ext Kettu Test',
      agentRuntimes: [
        {
          id: 'kettu',
          displayName: 'Kettu',
          capabilities: {
            structuredOutput: 'cli_json_schema',
            supportsResume: true,
            enforcesReadOnlySandbox: false,
            externalSessionSync: true,
            archiveQuotaRelease: true,
            subSessionRoles: false,
            openDesktopApp: false,
          },
          async probeStatus() {
            return { installed: true, reachable: true };
          },
          async executeStage<T>(req: { cwd: string }) {
            seenCwds.push(req.cwd);
            return {
              externalSessionId: 'kettu-real-session-1',
              structured: {
                summary: 'Investigated timeout fallback',
                rootCauseMechanism: '',
                touchedFiles: [],
                openedRuleIds: [],
                detours: [],
                wrongRepository: { detected: false, suggestedProjectKey: null, reason: '' },
              } as unknown as T,
              rawLastMessage: 'done',
              usage: { promptTokens: 5, completionTokens: 5, cachedTokens: 0, estimated: false },
            };
          },
        },
      ],
    };

    registerInMemoryPlugins([extPlugin]);
    const app = createApp(db!);
    const localHeaders = {
      'content-type': 'application/json',
      host: '127.0.0.1:4790',
      origin: 'http://127.0.0.1:4790',
    };

    // 1. Unlinked item + no projectKey -> 400 validation_error, zero zombie queued rows
    const unlinked = createItem(db!, { kind: 'bug', title: 'config.cpp timeout fallback' }).item;
    const res1 = await app.request('http://127.0.0.1:4790/api/sessions/start', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ runtimeId: 'kettu', itemId: unlinked.id, useWorktree: 'never' }),
    });
    expect(res1.status).toBe(400);
    expect(await res1.json()).toMatchObject({ code: 'validation_error' });

    // 2. Inbox event dispatch without projectKey -> 400 validation_error, must NOT promote or mark processed
    ingestInboxBatch(db!, 'popo', {
      events: [
        {
          externalEventId: 'evt-no-proj',
          title: 'Unbound inbox bug',
          kind: 'bug',
          firstTsMs: Date.now(),
          lastTsMs: Date.now(),
          inputFingerprint: 'fp-no-proj',
        },
      ],
    });
    const evRow = db!
      .prepare<{ id: string }>(
        "SELECT id FROM inbox_event WHERE external_event_id = 'evt-no-proj' LIMIT 1",
      )
      .get();
    const evId = evRow!.id;
    const res2 = await app.request(
      `http://127.0.0.1:4790/api/inbox/events/${encodeURIComponent(evId)}/dispatch`,
      {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ runtimeId: 'kettu', useWorktree: 'never' }),
      },
    );
    expect(res2.status).toBe(400);
    const evAfter = getInboxEvent(db!, evId);
    expect(evAfter?.handlingStatus).toBe('pending');
    expect(evAfter?.linkedItemId).toBeNull();

    // 3. Project with no local checkout -> 400 validation_error (never silently falls back to process.cwd())
    const res3 = await app.request('http://127.0.0.1:4790/api/sessions/start', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        runtimeId: 'kettu',
        itemId: unlinked.id,
        projectKey: noCheckoutProject.projectKey,
        useWorktree: 'never',
      }),
    });
    expect(res3.status).toBe(400);
    const sessionCountAfterErrors =
      db!.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM agent_session').get()?.cnt ?? 0;
    expect(sessionCountAfterErrors).toBe(0);

    // 4. Selecting a valid project on an unlinked item auto-links the project and launches cleanly
    const res4 = await app.request('http://127.0.0.1:4790/api/sessions/start', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        runtimeId: 'kettu',
        itemId: unlinked.id,
        projectKey: project.projectKey,
        useWorktree: 'never',
      }),
    });
    expect(res4.status).toBe(201);
    const res4Json = (await res4.json()) as { session: { sessionId: string; status: string } };
    expect(res4Json.session.sessionId).toBe('kettu-real-session-1');
    expect(res4Json.session.status).not.toBe('queued');
    expect(realpathSync(seenCwds[0]!)).toBe(realpathSync(repoDir));
    const updatedDetail = getItemDetail(db!, unlinked.id);
    expect(updatedDetail.projects.map((p) => p.projectKey)).toContain(project.projectKey);
  });

  it('forwards enriched external diagnostic context into triage + promoted items and records missed-promotion negative samples when humans promote AI keep_pending events', async () => {
    const now = Date.now();
    ingestInboxBatch(db!, 'chat-im', {
      events: [
        {
          externalEventId: 'ev-enriched-diag',
          channelId: 'dm-qa-1',
          channelType: 'direct_chat',
          channelName: 'QA Reporter',
          sender: 'qa-user',
          title: 'Room ID: 9876543210',
          kind: 'bug',
          firstTsMs: now,
          lastTsMs: now,
          inputFingerprint: 'fp-enriched-diag',
          payload: {
            description: '[qa-user] Room ID: 9876543210\nlog: https://cdn.example.org/trace.zip',
            enrichedContext:
              '[Diagnostic Report] Voice scoring returned errorCode 304 (STREAM_CAPT_SERVER_CLOSE) on tablet devices',
            messages: [
              {
                sender: 'qa-user',
                ts_ms: now,
                content: 'Room ID: 9876543210\nlog: https://cdn.example.org/trace.zip',
              },
            ],
          },
        },
        {
          externalEventId: 'ev-fresh-untriaged',
          channelId: 'dm-qa-2',
          channelType: 'direct_chat',
          channelName: 'QA Reporter 2',
          sender: 'qa-user-2',
          title: 'Fresh untriaged bug',
          kind: 'bug',
          firstTsMs: now + 1000,
          lastTsMs: now + 1000,
          inputFingerprint: 'fp-fresh-untriaged',
        },
      ],
    });

    const diagEv = db!
      .prepare<{ id: string }>(
        "SELECT id FROM inbox_event WHERE external_event_id = 'ev-enriched-diag'",
      )
      .get()!;
    const freshEv = db!
      .prepare<{ id: string }>(
        "SELECT id FROM inbox_event WHERE external_event_id = 'ev-fresh-untriaged'",
      )
      .get()!;

    const capturedPrompts: string[] = [];
    const capturedSystem: string[] = [];
    await triagePendingInboxEvents(db!, {
      triggerSource: 'manual',
      transport: async (req) => {
        capturedSystem.push(req.messages.find((m) => m.role === 'system')?.content ?? '');
        capturedPrompts.push(req.messages.find((m) => m.role === 'user')?.content ?? '');
        return {
          text: JSON.stringify({
            decisions: [
              {
                eventId: diagEv.id,
                action: 'keep_pending',
                confidence: 'low',
                reason: 'Uncertain repository ownership',
              },
            ],
          }),
          model: 'test-brain',
        };
      },
    });

    expect(capturedSystem[0]).toContain('Diagnostic handoff packet rule');
    expect(capturedPrompts[0]).toContain('[Enriched External Diagnostic Context]');
    expect(capturedPrompts[0]).toContain('STREAM_CAPT_SERVER_CLOSE');

    // Promoting an event AI left as keep_pending with a note records a negative sample AND preserves enriched context
    const promotedDiag = promoteInboxEventToItem(db!, diagEv.id, { actor: 'human' });
    expect(promotedDiag.item.description).toContain('STREAM_CAPT_SERVER_CLOSE');

    const missedSample = db!
      .prepare<{ ai_wrong_action: string; human_right_action: string; counter_example: string }>(
        'SELECT ai_wrong_action, human_right_action, counter_example FROM negative_sample WHERE target_id = ?',
      )
      .get(diagEv.id);
    expect(missedSample?.ai_wrong_action).toBe('triage_keep_pending');
    expect(missedSample?.human_right_action).toBe('manual_promote');
    expect(missedSample?.counter_example).toContain('Uncertain repository ownership');

    // Promoting an untriaged fresh event (handling_reason === null) must NOT record a false negative sample
    promoteInboxEventToItem(db!, freshEv.id, { actor: 'human' });
    const freshSample = db!
      .prepare<{ id: number }>('SELECT id FROM negative_sample WHERE target_id = ?')
      .get(freshEv.id);
    expect(freshSample).toBeUndefined();
  });

  it('returns all active project rules without 8-item truncation and toggles rule propagation via PATCH /api/rules/:id/propagation', async () => {
    const project = addProjectByRemote(db!, 'https://github.com/acme/classroom.git');
    const createdIds: number[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const rule = createRule(db!, {
        projectKey: project.projectKey,
        dimension: i % 2 === 0 ? 'inv' : 'dom',
        propagation: i <= 3 ? 'cross_repo' : 'local',
        title: `Rule ${i} title`,
        cue: `module_${i} boundary trigger`,
        cueGlobs: [`src/mod_${i}.ts`],
        mechanism: `Mechanism ${i}`,
        action: `Action ${i}`,
        sourceBugs: [`BUG-00${String(i).padStart(2, '0')}`],
        status: 'active',
        actor: 'human',
      });
      createdIds.push(rule.id);
    }

    const app = createApp(db!);
    const projRes = await app.request(
      `/api/projects/${encodeURIComponent(project.projectKey)}`,
    );
    expect(projRes.status).toBe(200);
    const projJson = (await projRes.json()) as {
      activeRuleCount: number;
      activeRules: Array<{
        id: number;
        propagation?: string;
        cue?: string;
        mechanism?: string;
        sourceBugs?: string[];
      }>;
    };
    expect(projJson.activeRuleCount).toBe(10);
    expect(projJson.activeRules).toHaveLength(10);
    const crossRules = projJson.activeRules.filter((r) => r.propagation === 'cross_repo');
    const localRules = projJson.activeRules.filter((r) => r.propagation === 'local');
    expect(crossRules).toHaveLength(3);
    expect(localRules).toHaveLength(7);
    expect(projJson.activeRules[0]?.cue).toContain('boundary trigger');
    expect(projJson.activeRules[0]?.mechanism).toContain('Mechanism');

    const targetId = localRules[0]!.id;
    const patchOk = await app.request(`/api/rules/${targetId}/propagation`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ propagation: 'cross_repo' }),
    });
    expect(patchOk.status).toBe(200);
    const patchJson = (await patchOk.json()) as { rule: { id: number; propagation: string } };
    expect(patchJson.rule.id).toBe(targetId);
    expect(patchJson.rule.propagation).toBe('cross_repo');

    const projResAfter = await app.request(
      `/api/projects/${encodeURIComponent(project.projectKey)}`,
    );
    const projJsonAfter = (await projResAfter.json()) as {
      activeRules: Array<{ id: number; propagation?: string }>;
    };
    expect(projJsonAfter.activeRules.find((r) => r.id === targetId)?.propagation).toBe('cross_repo');

    const patchBad = await app.request(`/api/rules/${targetId}/propagation`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ propagation: 'global' }),
    });
    expect(patchBad.status).toBe(400);
  });
});
