import { createHmac } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, type Db } from '../../src/db/index.js';
import { listAutomationSteps } from '../../src/domain/automationAudit.js';
import {
  assertNoCredentialLeak,
  redactCredentialsPreserveSignedMedia,
} from '../../src/domain/credentialTripwire.js';
import { listInboxEvents, promoteInboxEventToItem } from '../../src/domain/inbox.js';
import { createItem } from '../../src/domain/items.js';
import {
  createPluginContext,
  extractGitHubIssueKeys,
  loadPluginRegistry,
  withPluginBoundary,
} from '../../src/plugins/index.js';

describe('Plugin SDK, Dynamic Registry, Built-in OSS Connectors & Fault-Isolated Boundary', () => {
  let tempDir = '';
  let userHome = '';
  let db: Db;
  let prevHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-plugins-test-'));
    userHome = join(tempDir, 'user-home');
    mkdirSync(userHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'navmark-home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent-home');
    db = openDb(join(tempDir, 'navmark.db'));
  });

  afterEach(() => {
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('registers built-in OSS connectors and dynamically loads external ~/ factory ESM plugins', async () => {
    const extPluginDir = join(userHome, 'plugins', 'ext-suite');
    mkdirSync(extPluginDir, { recursive: true });
    writeFileSync(
      join(extPluginDir, 'package.json'),
      JSON.stringify({ name: 'navmark-plugin-ext-suite', type: 'module', main: './index.mjs' }),
      'utf8',
    );
    writeFileSync(
      join(extPluginDir, 'index.mjs'),
      `export default (opts = {}) => ({
        id: 'ext-suite',
        version: '1.2.0',
        displayName: { en: 'External Suite', 'zh-CN': '外部扩展套件' },
        securityPolicy: {
          preserveSignedMediaHost: (host) => host === 'cdn.assets.example.org',
          collectLiveSecrets: () => [
            { label: 'ext_cookie', literal: opts.secretToken || 'LIVE_SECRET_TOKEN_99887766' },
          ],
        },
        inboxSources: [
          {
            id: 'ext-chat',
            label: { en: 'Ext Chat', 'zh-CN': '外部会话' },
            async pollEvents(ctx) {
              const prev = ctx.kv.get('poll_count') || 0;
              ctx.kv.set('poll_count', prev + 1);
              return {
                events: [
                  {
                    externalEventId: 'msg-100',
                    channelId: 'ch-1',
                    channelType: 'group_chat',
                    channelName: 'ops-alerts',
                    sender: 'alice',
                    title: ' Crash on login screen ',
                    kind: 'bug',
                    firstTsMs: 1700000000000,
                    lastTsMs: 1700000005000,
                    inputFingerprint: 'fp-msg-100',
                    payload: { body: 'Null pointer when tapping continue' },
                  },
                ],
              };
            },
          },
        ],
      });\n`,
      'utf8',
    );

    const registry = await loadPluginRegistry({
      db,
      userHome,
      entries: [
        {
          package: '~/plugins/ext-suite',
          options: { secretToken: 'SUPER_SECRET_SESSION_COOKIE_123456' },
        },
      ],
    });

    expect(registry.getLoadErrors()).toEqual([]);
    expect(registry.listPlugins().map((p) => p.id)).toEqual(['builtin-oss', 'ext-suite']);
    expect(registry.getAgentRuntimes().map((r) => r.adapter.id)).toEqual([
      'claude-cli',
      'codex-cli',
      'orca',
    ]);

    const pollRes = await registry.pollAllInboxSources(db, { userHome });
    expect(pollRes.polledSources).toBe(2); // github-issues + ext-chat
    expect(pollRes.upsertedEvents).toBe(1);

    const ctx = createPluginContext(db, 'ext-suite', { userHome });
    expect(ctx.kv.get<number>('poll_count')).toBe(1);

    // Combined security policy preserves approved signed media URLs, redacts other query tokens, and tripwires live plugin secrets
    const policy = registry.getCombinedSecurityPolicy({ db });
    const rawSample =
      'other=https://api.other.org/cb?token=abcd1234567890ef media=https://cdn.assets.example.org/snap.png?token=abcd1234567890ef';
    const scrubbed = redactCredentialsPreserveSignedMedia(rawSample, policy);
    expect(scrubbed).not.toContain('https://api.other.org/cb?token=abcd1234567890ef');
    expect(scrubbed).toContain(
      'https://cdn.assets.example.org/snap.png?token=abcd1234567890ef',
    );
    expect(() =>
      assertNoCredentialLeak('Payload containing SUPER_SECRET_SESSION_COOKIE_123456', {
        db,
        policy,
      }),
    ).toThrow();
  });

  it('isolates plugin timeouts and errors via withPluginBoundary without aborting ledger mutations', async () => {
    const created = createItem(db, {
      kind: 'bug',
      title: 'Core transaction item survives plugin timeout',
      actor: 'human',
    });

    const fallbackVal = await withPluginBoundary<string>({
      pluginId: 'flaky-plugin',
      hookName: 'slowHook',
      timeoutMs: 35,
      fallback: 'degraded-ok',
      db,
      targetKind: 'item',
      targetId: created.item.id,
      fn: () =>
        new Promise<string>((resolve) => {
          const t = setTimeout(() => resolve('too-late'), 500);
          t.unref?.();
        }),
    });

    expect(fallbackVal).toBe('degraded-ok');
    const warningSteps = listAutomationSteps(db, { module: 'plugins' });
    expect(warningSteps.length).toBe(1);
    expect(warningSteps[0]?.action).toBe('plugin_hook_timeout');
    expect(warningSteps[0]?.status).toBe('warning');
    expect(warningSteps[0]?.targetId).toBe(created.item.id);
  });

  it('verifies GenericWebhookInbox HMAC-SHA256 signatures and GitHub Issues webhook + origin threads', async () => {
    const registry = await loadPluginRegistry({ db, userHome, entries: [] });

    // Configure HMAC secret in plugin_kv for builtin-oss webhook source
    const builtinCtx = createPluginContext(db, 'builtin-oss', { userHome });
    builtinCtx.kv.set('webhook_hmac_secret', 'my-webhook-signing-secret');

    const payload = JSON.stringify({
      id: 'alert-77',
      title: 'High error rate on /api/checkout',
      kind: 'bug',
      channelName: 'prod-monitors',
      sender: 'grafana',
      body: 'HTTP 502 spike above 5% threshold',
    });

    // Reject invalid signature
    await expect(
      registry.receiveWebhook(
        db,
        'webhook',
        {
          headers: { 'x-navmark-signature': 'sha256=0000000000000000' },
          rawBody: payload,
        },
        { userHome },
      ),
    ).rejects.toThrow(/HMAC-SHA256 signature/i);

    // Accept valid HMAC-SHA256 signature
    const validHmac = createHmac('sha256', 'my-webhook-signing-secret')
      .update(payload, 'utf8')
      .digest('hex');
    const webhookRes = await registry.receiveWebhook(
      db,
      'webhook',
      {
        headers: { 'x-navmark-signature': `sha256=${validHmac}` },
        rawBody: payload,
      },
      { userHome },
    );
    expect(webhookRes.upsertedEvents).toBe(1);

    // GitHub Issues webhook + IssueTrackerAdapter key extraction
    const extractedKeys = extractGitHubIssueKeys([
      'Fixes acme-corp/core#128 and https://github.com/acme-corp/core/issues/256',
    ]);
    expect(extractedKeys).toHaveLength(2);
    expect(extractedKeys).toEqual(
      expect.arrayContaining(['acme-corp/core#128', 'acme-corp/core#256']),
    );

    const ghPayload = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme-corp/core' },
      issue: {
        number: 128,
        title: 'Race condition in stream parser',
        body: 'Reproducible under chunked UTF-8 boundaries.',
        html_url: 'https://github.com/acme-corp/core/issues/128',
        state: 'open',
        created_at: '2026-12-16T01:00:00Z',
        updated_at: '2026-12-16T01:05:00Z',
        user: { login: 'octocat' },
        labels: [{ name: 'bug' }],
      },
    });
    const ghRes = await registry.receiveWebhook(
      db,
      'github-issues',
      {
        headers: { 'x-github-event': 'issues' },
        rawBody: ghPayload,
      },
      { userHome },
    );
    expect(ghRes.upsertedEvents).toBe(1);

    const events = listInboxEvents(db, { sourcePlugin: 'github-issues' });
    expect(events.length).toBe(1);
    expect(events[0]?.trackerKey).toBe('acme-corp/core#128');

    const promoted = promoteInboxEventToItem(db, events[0]!.id, { actor: 'human' });
    const origins = await registry.collectAllItemOrigins(db, promoted.item, { userHome });
    expect(origins.length).toBe(1);
    expect(origins[0]?.providerId).toBe('github');
    expect(origins[0]?.messages[0]?.markdownText).toContain('chunked UTF-8 boundaries');

    const ghTracker = registry.findIssueTracker('github')!.adapter;
    const links = ghTracker.resolveLinks({
      trackerType: 'github',
      trackerKey: 'acme-corp/core#128',
      description: '',
    });
    expect(links[0]?.url).toBe('https://github.com/acme-corp/core/issues/128');
  });

  it('fires onEventDispatched outside transactions for both manual and auto origins and survives errors', async () => {
    const dispatchedCalls: Array<{ origin: string; sessionId: string }> = [];
    const registry = await loadPluginRegistry({
      db,
      userHome,
      entries: [],
      extraPlugins: [
        {
          id: 'ack-test',
          version: '0.1.0',
          displayName: { en: 'Ack Test', 'zh-CN': '回执测试' },
          inboxSources: [
            {
              id: 'ack-source',
              label: { en: 'Ack Source', 'zh-CN': '回执源' },
              async handleWebhook(_ctx, req) {
                const body = JSON.parse(req.rawBody) as { id: string; title: string };
                return {
                  events: [
                    {
                      externalEventId: body.id,
                      title: body.title,
                      kind: 'bug',
                      firstTsMs: 1000,
                      lastTsMs: 1000,
                      inputFingerprint: `fp-${body.id}`,
                    },
                  ],
                };
              },
              async onEventDispatched(_ctx, payload) {
                dispatchedCalls.push({ origin: payload.origin, sessionId: payload.sessionId });
                if (payload.origin === 'navmark_manual') {
                  throw new Error('Simulated transient IM gateway 503');
                }
              },
            },
          ],
        },
      ],
    });

    await registry.receiveWebhook(
      db,
      'ack-source',
      { headers: {}, rawBody: JSON.stringify({ id: 'e1', title: 'Manual dispatch event' }) },
      { userHome },
    );
    const ev = listInboxEvents(db, { sourcePlugin: 'ack-source' })[0]!;

    // Manual dispatch throws inside plugin callback -> caught by boundary, warning logged, does not throw!
    await expect(
      registry.notifyInboxEventDispatched(
        db,
        {
          event: ev,
          itemId: 'BUG-0001',
          sessionId: 'sess-manual-1',
          origin: 'navmark_manual',
          isBug: true,
        },
        { userHome },
      ),
    ).resolves.toBeUndefined();

    // Auto dispatch succeeds
    await registry.notifyInboxEventDispatched(
      db,
      {
        event: ev,
        itemId: 'BUG-0001',
        sessionId: 'sess-auto-2',
        origin: 'navmark_auto',
        isBug: true,
      },
      { userHome },
    );

    expect(dispatchedCalls).toEqual([
      { origin: 'navmark_manual', sessionId: 'sess-manual-1' },
      { origin: 'navmark_auto', sessionId: 'sess-auto-2' },
    ]);
    const steps = listAutomationSteps(db, { module: 'plugins' });
    expect(steps.some((s) => s.action === 'plugin_hook_error' && s.status === 'warning')).toBe(
      true,
    );
  });
});
