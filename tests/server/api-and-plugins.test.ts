import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { writeInstallation } from '../../src/domain/installation.js';
import { createItem } from '../../src/domain/items.js';
import { addProjectByRemote } from '../../src/domain/projects.js';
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
      expect(healthJson.schemaVersion).toBe(1);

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
});
