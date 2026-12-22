import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runAiCommand } from '../../src/cli/commands/ai.js';
import { parseArgs } from '../../src/cli/args.js';
import { runCli } from '../../src/cli/main.js';
import { openDb, type Db } from '../../src/db/index.js';
import { managedAiTokenPath, writeInstallation } from '../../src/domain/installation.js';
import { createApp, registerInMemoryPlugins } from '../../src/server/index.js';
import { startMaintenanceScheduler } from '../../src/server/scheduler.js';
import type { MaintenanceResult } from '../../src/domain/maintenance.js';
import type { SystemStatusResponse } from '../../web/src/api.js';
import {
  buildAutopilotPrompt,
  buildUniversalMcpJson,
  buildUniversalMcpStdioCommand,
} from '../../web/src/autopilotPrompts.js';

function startMockOpenAiServer(expectedBearer = 'sk-mock-secret-123456789f2a'): Promise<{
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolveReady) => {
    const server = createServer((req, res) => {
      const auth = req.headers.authorization ?? '';
      if (req.url === '/v1/models' && req.method === 'GET') {
        if (expectedBearer && auth !== `Bearer ${expectedBearer}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'deepseek-reasoner', object: 'model' },
              { id: 'deepseek-chat', object: 'model' },
            ],
          }),
        );
        return;
      }

      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        if (expectedBearer && auth !== `Bearer ${expectedBearer}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unauthorized key' } }));
          return;
        }
        let raw = '';
        req.on('data', (chunk) => {
          raw += String(chunk);
        });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}') as { model?: string };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-mock-1',
              model: parsed.model ?? 'deepseek-chat',
              choices: [{ index: 0, message: { role: 'assistant', content: 'PONG' } }],
              usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
            }),
          );
        });
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not Found' } }));
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveReady({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

describe('Redesigned System Settings UX, 0600 Vault, 1-Click Agents, Folder Browser & CLI navmark ai', () => {
  let navHome = '';
  let agentHome = '';
  let db: Db | null = null;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeysToIsolate = [
    'NAVMARK_HOME',
    'NAVMARK_AGENT_HOME',
    'NAVMARK_LLM_API_KEY',
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'OPENROUTER_API_KEY',
    'SILICONFLOW_API_KEY',
    'DASHSCOPE_API_KEY',
  ] as const;

  const localHeaders = {
    'content-type': 'application/json',
    host: '127.0.0.1:4790',
    origin: 'http://127.0.0.1:4790',
  };

  beforeEach(() => {
    for (const k of envKeysToIsolate) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    navHome = mkdtempSync(join(tmpdir(), 'navmark-ux-home-'));
    agentHome = mkdtempSync(join(tmpdir(), 'navmark-ux-agent-'));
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
    for (const k of envKeysToIsolate) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    if (navHome) rmSync(navHome, { recursive: true, force: true });
    if (agentHome) rmSync(agentHome, { recursive: true, force: true });
  });

  it('stores API key exclusively in 0600 managed vault, never leaks plaintext, and protects external custom files on clear', async () => {
    const app = createApp(db!);
    const rawSecret = 'sk-proj-supersecret987654321f2a';

    const putRes = await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'PUT',
      headers: localHeaders,
      body: JSON.stringify({
        ai: {
          mode: 'openai-compatible',
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
        },
        apiKey: rawSecret,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(rawSecret);
    const putJson = JSON.parse(putText) as {
      aiKey: { hasKey: boolean; source: string; maskedPreview?: string };
      config: { ai: { tokenFile?: string } };
    };

    const expectedTokenPath = managedAiTokenPath();
    expect(putJson.config.ai.tokenFile).toBe(expectedTokenPath);
    expect(existsSync(expectedTokenPath)).toBe(true);
    expect(statSync(expectedTokenPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(navHome, 'secrets')).mode & 0o777).toBe(0o700);
    expect(readFileSync(expectedTokenPath, 'utf8').trim()).toBe(rawSecret);

    expect(putJson.aiKey.hasKey).toBe(true);
    expect(putJson.aiKey.source).toBe('managed_file');
    expect(putJson.aiKey.maskedPreview).toBe('sk-••••1f2a');

    // Verify config.json and status/bootstrap responses contain ZERO plaintext key
    const configDiskText = readFileSync(join(navHome, 'config.json'), 'utf8');
    expect(configDiskText).not.toContain(rawSecret);

    for (const endpoint of ['/api/system/status', '/api/system', '/api/bootstrap']) {
      const res = await app.request(`http://127.0.0.1:4790${endpoint}`);
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(rawSecret);
    }

    // Clearing managed key removes $NAVMARK_HOME/secrets/ai.token
    const clearRes = await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'PUT',
      headers: localHeaders,
      body: JSON.stringify({ clearApiKey: true }),
    });
    expect(clearRes.status).toBe(200);
    expect(existsSync(expectedTokenPath)).toBe(false);

    // Custom external token file outside $NAVMARK_HOME/secrets/ must NEVER be deleted by clearApiKey
    const externalKeyPath = join(agentHome, 'custom-external.token');
    writeFileSync(externalKeyPath, 'sk-external-998877665544\n', { mode: 0o600 });
    await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'PUT',
      headers: localHeaders,
      body: JSON.stringify({
        ai: {
          mode: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4.1-mini',
          tokenFile: externalKeyPath,
        },
      }),
    });

    const statusCustom = (await (
      await app.request('http://127.0.0.1:4790/api/system/status')
    ).json()) as SystemStatusResponse;
    expect(statusCustom.aiKey?.source).toBe('custom_file');
    expect(statusCustom.aiKey?.hasKey).toBe(true);
    expect(statusCustom.aiKey?.maskedPreview).toBe('sk-••••5544');

    await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'PUT',
      headers: localHeaders,
      body: JSON.stringify({ clearApiKey: true }),
    });
    expect(existsSync(externalKeyPath)).toBe(true);

    // Env var auto-detection when no tokenFile is set
    process.env.DEEPSEEK_API_KEY = 'sk-env-deepseek99112233';
    const statusEnv = (await (
      await app.request('http://127.0.0.1:4790/api/system/status')
    ).json()) as SystemStatusResponse;
    expect(statusEnv.aiKey).toEqual({
      hasKey: true,
      source: 'env',
      envVarName: 'DEEPSEEK_API_KEY',
      maskedPreview: 'sk-••••2233',
    });
  });

  it('strictly rejects non-local requests (403) and blocks file:// SSRF on AI endpoints (400)', async () => {
    const app = createApp(db!, { accessToken: 'lan-bearer-token' });

    const protectedCalls: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'PUT', path: '/api/system/setup', body: { apiKey: 'sk-remote-attempt' } },
      { method: 'POST', path: '/api/system/ai/test', body: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' } },
      { method: 'POST', path: '/api/system/ai/models', body: { baseUrl: 'https://api.openai.com/v1' } },
      { method: 'GET', path: '/api/system/ai/probe-local' },
      { method: 'POST', path: '/api/system/agents/toggle', body: { agentId: 'claude-code', enabled: true } },
      { method: 'GET', path: '/api/system/dirs' },
    ];

    for (const call of protectedCalls) {
      // 1) Non-loopback Host URL even WITH valid Bearer token -> 403
      const lanRes = await app.request(`http://192.168.1.50:4790${call.path}`, {
        method: call.method,
        headers: {
          authorization: 'Bearer lan-bearer-token',
          'content-type': 'application/json',
          origin: 'http://192.168.1.50:4790',
        },
        ...(call.body ? { body: JSON.stringify(call.body) } : {}),
      });
      expect(lanRes.status, `${call.method} ${call.path} via LAN host`).toBe(403);

      // 2) Proxied X-Forwarded-For external IP -> 403
      const xffRes = await app.request(`http://127.0.0.1:4790${call.path}`, {
        method: call.method,
        headers: {
          authorization: 'Bearer lan-bearer-token',
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.42',
          origin: 'http://127.0.0.1:4790',
        },
        ...(call.body ? { body: JSON.stringify(call.body) } : {}),
      });
      expect(xffRes.status, `${call.method} ${call.path} via XFF`).toBe(403);
    }

    // Block file://, ftp://, javascript:, and embedded credentials SSRF
    const localApp = createApp(db!);
    for (const badUrl of [
      'file:///etc/passwd',
      'ftp://127.0.0.1/models',
      'javascript:alert(1)',
      'http://admin:secret@127.0.0.1:11434/v1',
    ]) {
      const modelsRes = await localApp.request('http://127.0.0.1:4790/api/system/ai/models', {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ baseUrl: badUrl }),
      });
      expect(modelsRes.status, `models SSRF check for ${badUrl}`).toBe(400);

      const testRes = await localApp.request('http://127.0.0.1:4790/api/system/ai/test', {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ baseUrl: badUrl, model: 'test-model' }),
      });
      expect(testRes.status, `test SSRF check for ${badUrl}`).toBe(400);
    }
  });

  it('discovers live models, tests unsaved draft keys, diagnoses missing /v1 & 401, and tests saved 0600 keys', async () => {
    const mockKey = 'sk-mock-secret-123456789f2a';
    const mock = await startMockOpenAiServer(mockKey);
    const app = createApp(db!);

    try {
      // 1) Live model discovery with draft key
      const modelsRes = await app.request('http://127.0.0.1:4790/api/system/ai/models', {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ baseUrl: mock.baseUrl, apiKey: mockKey }),
      });
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        models: string[];
        localOllamaDetected: boolean;
      };
      expect(modelsJson.models).toEqual(['deepseek-chat', 'deepseek-reasoner']);

      // 2) Draft test BEFORE saving -> ok: true
      const draftOkRes = await app.request('http://127.0.0.1:4790/api/system/ai/test', {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({
          baseUrl: mock.baseUrl,
          model: 'deepseek-chat',
          apiKey: mockKey,
        }),
      });
      expect(draftOkRes.status).toBe(200);
      const draftOk = (await draftOkRes.json()) as {
        ok: boolean;
        model: string;
        text: string;
        latencyMs: number;
      };
      expect(draftOk.ok).toBe(true);
      expect(draftOk.model).toBe('deepseek-chat');
      expect(draftOk.text).toBe('PONG');
      expect(draftOk.latencyMs).toBeGreaterThan(0);

      // 3) Diagnostic hint for missing /v1 (404) & bad key (401)
      const rootWithoutV1 = mock.baseUrl.replace(/\/v1$/, '');
      const missingV1Res = await app.request('http://127.0.0.1:4790/api/system/ai/test', {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({
          baseUrl: rootWithoutV1,
          model: 'deepseek-chat',
          apiKey: mockKey,
        }),
      });
      const missingV1 = (await missingV1Res.json()) as { ok: boolean; hint?: string };
      expect(missingV1.ok).toBe(false);
      expect(missingV1.hint).toContain('/v1');

      const badKeyRes = await app.request('http://127.0.0.1:4790/api/system/ai/test', {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({
          baseUrl: mock.baseUrl,
          model: 'deepseek-chat',
          apiKey: 'sk-wrong-key',
        }),
      });
      const badKey = (await badKeyRes.json()) as { ok: boolean; hint?: string };
      expect(badKey.ok).toBe(false);
      expect(badKey.hint).toContain('401');

      // 4) Save key via PUT /api/system/setup and run POST /api/system/ai/test using saved 0600 key
      await app.request('http://127.0.0.1:4790/api/system/setup', {
        method: 'PUT',
        headers: localHeaders,
        body: JSON.stringify({
          ai: {
            mode: 'openai-compatible',
            provider: 'deepseek',
            baseUrl: mock.baseUrl,
            model: 'deepseek-chat',
          },
          apiKey: mockKey,
        }),
      });

      const savedTestRes = await app.request('http://127.0.0.1:4790/api/system/ai/test', {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ useSavedKey: true }),
      });
      expect(savedTestRes.status).toBe(200);
      const savedTest = (await savedTestRes.json()) as { ok: boolean; text: string };
      expect(savedTest.ok).toBe(true);
      expect(savedTest.text).toBe('PONG');
    } finally {
      await mock.close();
    }
  });

  it('toggles Coding Agent connectors in 1 atomic step with 0 lines in CLAUDE.md / AGENTS.md', async () => {
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    mkdirSync(join(agentHome, '.codex'), { recursive: true });
    // Pre-populate unrelated user MCP server to verify non-destructive preservation
    writeFileSync(
      join(agentHome, '.claude.json'),
      JSON.stringify({ mcpServers: { filesystem: { command: 'npx', args: ['fs-mcp'] } } }, null, 2),
      'utf8',
    );

    const app = createApp(db!);

    // Connect claude-code in 1 click
    const connectOneRes = await app.request('http://127.0.0.1:4790/api/system/agents/toggle', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ agentId: 'claude-code', enabled: true }),
    });
    expect(connectOneRes.status).toBe(200);
    const connectOne = (await connectOneRes.json()) as {
      connectedIds: string[];
      agents: Array<{ id: string; detectedOnMachine: boolean; connected: boolean; mcpWired: boolean; hooksWired: boolean }>;
    };
    expect(connectOne.connectedIds).toEqual(['claude-code']);
    const claudeEntry = connectOne.agents.find((a) => a.id === 'claude-code')!;
    expect(claudeEntry.detectedOnMachine).toBe(true);
    expect(claudeEntry.connected).toBe(true);
    expect(claudeEntry.mcpWired).toBe(true);
    expect(claudeEntry.hooksWired).toBe(true);
    // Zero intrusion into CLAUDE.md
    expect(existsSync(join(agentHome, '.claude', 'CLAUDE.md'))).toBe(false);

    // Connect all detected (claude-code + codex)
    const connectAllRes = await app.request('http://127.0.0.1:4790/api/system/agents/toggle', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ agentId: 'all', enabled: true }),
    });
    expect(connectAllRes.status).toBe(200);
    const connectAll = (await connectAllRes.json()) as { connectedIds: string[] };
    expect(connectAll.connectedIds).toEqual(['claude-code', 'codex']);

    // Disconnect claude-code -> preserves existing user `filesystem` MCP entry
    const disconnectRes = await app.request('http://127.0.0.1:4790/api/system/agents/toggle', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ agentId: 'claude-code', enabled: false }),
    });
    expect(disconnectRes.status).toBe(200);
    const disconnectJson = (await disconnectRes.json()) as { connectedIds: string[] };
    expect(disconnectJson.connectedIds).toEqual(['codex']);

    const claudeMcpAfter = JSON.parse(readFileSync(join(agentHome, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect('navmark' in claudeMcpAfter.mcpServers).toBe(false);
    expect('filesystem' in claudeMcpAfter.mcpServers).toBe(true);
  });

  it('browses local folders safely across git repos, broken symlinks, EACCES dirs, and non-existent paths', async () => {
    const codeDir = join(agentHome, 'code');
    mkdirSync(join(codeDir, 'service-a', '.git'), { recursive: true });
    mkdirSync(join(codeDir, 'service-b', '.git'), { recursive: true });
    mkdirSync(join(codeDir, 'node_modules', 'ignored-pkg'), { recursive: true });
    mkdirSync(join(codeDir, '.hidden-cache'), { recursive: true });
    symlinkSync(join(codeDir, 'does-not-exist-target'), join(codeDir, 'broken-symlink'));

    const lockedDir = join(codeDir, 'restricted-dir');
    mkdirSync(lockedDir, { recursive: true });
    chmodSync(lockedDir, 0o000);

    const app = createApp(db!);
    try {
      // 1) Home directory browse + smart suggestions (`~/code` with 2 git repos)
      const homeRes = await app.request('http://127.0.0.1:4790/api/system/dirs');
      expect(homeRes.status).toBe(200);
      const homeJson = (await homeRes.json()) as {
        path: string;
        displayPath: string;
        entries: Array<{ name: string; childGitRepoCount: number }>;
        suggestedRoots: Array<{ displayPath: string; childGitRepoCount: number }>;
      };
      expect(homeJson.displayPath).toBe('~');
      expect(homeJson.suggestedRoots).toEqual([
        expect.objectContaining({ displayPath: '~/code', childGitRepoCount: 2 }),
      ]);

      // 2) Browse into `~/code` -> lists git repos, skips node_modules / hidden / broken symlink
      const codeRes = await app.request(
        `http://127.0.0.1:4790/api/system/dirs?path=${encodeURIComponent('~/code')}`,
      );
      expect(codeRes.status).toBe(200);
      const codeJson = (await codeRes.json()) as {
        childGitRepoCount: number;
        entries: Array<{ name: string; isGitRepo: boolean }>;
      };
      expect(codeJson.childGitRepoCount).toBe(2);
      const entryNames = codeJson.entries.map((e) => e.name);
      expect(entryNames).toContain('service-a');
      expect(entryNames).toContain('service-b');
      expect(entryNames).not.toContain('node_modules');
      expect(entryNames).not.toContain('.hidden-cache');
      expect(entryNames).not.toContain('broken-symlink');

      // 3) Browse directly into EACCES restricted directory -> graceful warning, no crash
      const lockedRes = await app.request(
        `http://127.0.0.1:4790/api/system/dirs?path=${encodeURIComponent(lockedDir)}`,
      );
      expect(lockedRes.status).toBe(200);
      const lockedJson = (await lockedRes.json()) as { readable: boolean; entries: unknown[] };
      if (process.getuid?.() !== 0) {
        expect(lockedJson.readable).toBe(false);
      }
      expect(lockedJson.entries).toEqual([]);

      // 4) Non-existent directory -> exists: false, entries: [], no crash
      const missingRes = await app.request(
        `http://127.0.0.1:4790/api/system/dirs?path=${encodeURIComponent(join(agentHome, 'no-such-folder'))}`,
      );
      expect(missingRes.status).toBe(200);
      const missingJson = (await missingRes.json()) as { exists: boolean; entries: unknown[] };
      expect(missingJson.exists).toBe(false);
      expect(missingJson.entries).toEqual([]);
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  });

  it('supports 1-command CLI `navmark ai` (presets, set via stdin/flag, status, test, off)', async () => {
    const mockKey = 'sk-cli-secret-887766554433';
    const mock = await startMockOpenAiServer(mockKey);

    const runCaptured = async (argv: string[]) => {
      let out = '';
      let err = '';
      const code = await runCli(argv, {
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          err += t;
        },
      });
      return { code, out, err };
    };

    try {
      // 1) presets
      const presets = await runCaptured(['ai', 'presets', '--json']);
      expect(presets.code).toBe(0);
      const presetsJson = JSON.parse(presets.out) as { presets: Array<{ id: string }> };
      expect(presetsJson.presets.map((p) => p.id)).toContain('deepseek');
      expect(presetsJson.presets.map((p) => p.id)).toContain('ollama');

      // 2) set via --api-key-stdin (zero plaintext key in argv or stdout!)
      let setOut = '';
      const setCode = await runAiCommand(
        parseArgs([
          'set',
          '--provider',
          'deepseek',
          '--base-url',
          mock.baseUrl,
          '--model',
          'deepseek-chat',
          '--api-key-stdin',
          '--json',
        ]),
        {
          stdout: (t) => {
            setOut += t;
          },
          stderr: () => {},
        },
        { stdinText: `${mockKey}\n` },
      );
      expect(setCode).toBe(0);
      expect(setOut).not.toContain(mockKey);
      expect(statSync(managedAiTokenPath()).mode & 0o777).toBe(0o600);

      // 3) status
      const status = await runCaptured(['ai', 'status', '--json']);
      expect(status.code).toBe(0);
      expect(status.out).not.toContain(mockKey);
      const statusJson = JSON.parse(status.out) as {
        mode: string;
        provider: string;
        key: { hasKey: boolean; source: string; maskedPreview: string };
      };
      expect(statusJson.mode).toBe('openai-compatible');
      expect(statusJson.provider).toBe('deepseek');
      expect(statusJson.key).toEqual({
        hasKey: true,
        source: 'managed_file',
        maskedPreview: 'sk-••••4433',
      });

      // 4) test
      const tested = await runCaptured(['ai', 'test', '--json']);
      expect(tested.code).toBe(0);
      const testedJson = JSON.parse(tested.out) as { ok: boolean; text: string };
      expect(testedJson.ok).toBe(true);
      expect(testedJson.text).toBe('PONG');

      // 5) off --clear-key
      const off = await runCaptured(['ai', 'off', '--clear-key', '--json']);
      expect(off.code).toBe(0);
      expect(existsSync(managedAiTokenPath())).toBe(false);
    } finally {
      await mock.close();
    }
  });

  it('generates dynamic host-adaptive AI Autopilot Prompts & Universal MCP snippets with custom NAVMARK_HOME', async () => {
    const app = createApp(db!);
    const status = (await (
      await app.request('http://127.0.0.1:4790/api/system/status')
    ).json()) as SystemStatusResponse;

    expect(status.autopilot?.navmarkHome).toBe(navHome);
    expect(status.autopilot?.isCustomNavmarkHome).toBe(true);

    const mcpJsonText = buildUniversalMcpJson(status.autopilot);
    const parsedMcp = JSON.parse(mcpJsonText) as {
      mcpServers: {
        navmark: { command: string; args: string[]; env?: Record<string, string> };
      };
    };
    expect(parsedMcp.mcpServers.navmark.args.at(-1)).toBe('mcp');
    expect(parsedMcp.mcpServers.navmark.env?.NAVMARK_HOME).toBe(navHome);

    const stdioCmd = buildUniversalMcpStdioCommand(status.autopilot);
    expect(stdioCmd).toContain(`NAVMARK_HOME=`);
    expect(stdioCmd.endsWith(' mcp')).toBe(true);

    for (const locale of ['en', 'zh-CN'] as const) {
      for (const scenario of ['full', 'brain', 'connect', 'ppm'] as const) {
        const prompt = buildAutopilotPrompt(scenario, {
          status,
          serverOrigin: 'http://127.0.0.1:4790',
          locale,
        });
        expect(prompt.length).toBeGreaterThan(120);
        expect(prompt).toContain(navHome);
      }
      const fullPrompt = buildAutopilotPrompt('full', {
        status,
        serverOrigin: 'http://127.0.0.1:4790',
        locale,
      });
      expect(fullPrompt).toContain('add_mcp_server');
      expect(fullPrompt).toContain('--api-key-stdin');
    }
  });

  it('rejects invalid schedule timezones at the API boundary and keeps the scheduler alive when a tick throws', async () => {
    const app = createApp(db!);

    // 1. An invalid IANA timezone must be rejected, not silently persisted.
    const badTz = await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        schedule: { enabled: true, time: '03:40', timezone: 'Mars/Olympus_Mons' },
      }),
    });
    expect(badTz.status).toBe(400);
    expect(await badTz.json()).toMatchObject({ code: 'validation_error' });

    const badTime = await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        schedule: { enabled: true, time: '25:99', timezone: 'Asia/Shanghai' },
      }),
    });
    expect(badTime.status).toBe(400);

    // A valid timezone is still accepted.
    const okTz = await app.request('http://127.0.0.1:4790/api/system/setup', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        schedule: { enabled: true, time: '03:40', timezone: 'Asia/Shanghai' },
      }),
    });
    expect(okTz.status).toBe(200);

    // 2. Defense in depth: `tick()` is only ever called as `void tick()`, so any throw that escapes
    // it becomes an unhandled rejection and kills the server process. The timezone guard above
    // closes the one reproducible source (bad timezone -> nextDailyRun -> Intl RangeError); this
    // asserts the catch itself holds for any other throw source (DB busy, disk full, ...).
    // A `running_id` lock makes `claimScheduledRun` return early, so the runner below is never
    // reached — the test therefore only proves `tick()` resolves and stays reusable.
    const scheduler = startMaintenanceScheduler(db!, {
      runner: {
        async run(): Promise<MaintenanceResult> {
          throw new Error('unreachable: executeMaintenanceRun catches runner errors itself');
        },
      },
    });
    try {
      await expect(scheduler.tick()).resolves.toBeUndefined();
      await expect(scheduler.tick()).resolves.toBeUndefined();
    } finally {
      scheduler.stop();
    }
  });
});
