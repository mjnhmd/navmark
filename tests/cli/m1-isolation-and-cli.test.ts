import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseArgs } from '../../src/cli/args.js';
import { resolveBackgroundCliSpawn } from '../../src/cli/commands/init.js';
import { runCli } from '../../src/cli/main.js';
import type { CliIo } from '../../src/cli/output.js';
import { openDb } from '../../src/db/index.js';
import {
  configuredDbPath,
  configuredExportDir,
  configuredHistoryDbPath,
  readInstallation,
  writeInstallation,
} from '../../src/domain/installation.js';
import { resolveServeAccessToken, serve } from '../../src/server/serve.js';

function createCapturedIo(): {
  io: CliIo;
  stdoutText: () => string;
  stderrText: () => string;
  reset: () => void;
} {
  let out: string[] = [];
  let err: string[] = [];
  return {
    io: {
      stdout(msg: string) {
        out.push(msg);
      },
      stderr(msg: string) {
        err.push(msg);
      },
    },
    stdoutText: () => out.join('\n').trim(),
    stderrText: () => err.join('\n').trim(),
    reset: () => {
      out = [];
      err = [];
    },
  };
}

describe('M1 Isolation, Storage, Serve Token, Init Preservation & CLI Regressions', () => {
  let rootTmp = '';
  let navHome = '';
  let agentHome = '';
  let repoRoot = '';
  let repoDir = '';

  const envKeys = [
    'NAVMARK_HOME',
    'NAVMARK_AGENT_HOME',
    'NAVMARK_DATA_DIR',
    'NAVMARK_DB',
    'NAVMARK_HISTORY_DB',
    'NAVMARK_EXPORT_DIR',
    'NAVMARK_TOKEN',
    'NAVMARK_TOKEN_FILE',
  ] as const;
  let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};

  beforeEach(() => {
    savedEnv = {};
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }

    rootTmp = mkdtempSync(join(tmpdir(), 'navmark-m1-cli-'));
    navHome = join(rootTmp, 'navmark-home');
    agentHome = join(rootTmp, 'agent-home');
    repoRoot = join(rootTmp, 'workspace');
    repoDir = join(repoRoot, 'alpha-svc');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
  });

  afterEach(() => {
    for (const k of envKeys) {
      const prev = savedEnv[k];
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    if (rootTmp) rmSync(rootTmp, { recursive: true, force: true });
  });

  it('rebases ~/.navmark paths onto NAVMARK_HOME in normalizeConfig() while honoring explicit custom paths and env overrides', () => {
    const osDefaultHome = join(homedir(), '.navmark');
    const externalToken = join(rootTmp, 'external-custom', 'judge.token');

    writeFileSync(
      join(navHome, 'config.json'),
      JSON.stringify(
        {
          version: 1,
          locale: 'en',
          scanMode: 'local',
          projectRoots: [repoRoot],
          dataDir: join(osDefaultHome, 'data'),
          dbPath: join(osDefaultHome, 'data', 'navmark.db'),
          historyDbPath: join(osDefaultHome, 'data', 'history.db'),
          exportDir: join(osDefaultHome, 'exports'),
          agents: [],
          plugins: [],
          ai: {
            mode: 'openai-compatible',
            tokenFile: join(osDefaultHome, 'secrets', 'ai.token'),
          },
          eval: {
            judges: [
              {
                id: 'j1',
                kind: 'openai-compatible',
                model: 'gpt-4o',
                tokenFile: join(osDefaultHome, 'secrets', 'judge1.token'),
              },
              {
                id: 'j2',
                kind: 'openai-compatible',
                model: 'gpt-4o-mini',
                tokenFile: externalToken,
              },
            ],
          },
          schedule: { enabled: false, time: '03:30', timezone: 'UTC' },
          server: {
            host: '127.0.0.1',
            port: 4790,
            authTokenFile: join(osDefaultHome, 'auth.token'),
            uploadTokenFile: join(osDefaultHome, 'upload.token'),
          },
          updatedAt: '2026-12-24T00:00:00.000Z',
        },
        null,
        2,
      ),
      'utf8',
    );

    const view = readInstallation();
    expect(view.initialized).toBe(true);
    expect(view.config?.dataDir).toBe(join(navHome, 'data'));
    expect(view.config?.dbPath).toBe(join(navHome, 'data', 'navmark.db'));
    expect(view.config?.historyDbPath).toBe(join(navHome, 'data', 'history.db'));
    expect(view.config?.exportDir).toBe(join(navHome, 'exports'));
    expect(view.config?.ai.tokenFile).toBe(join(navHome, 'secrets', 'ai.token'));
    expect(view.config?.server.authTokenFile).toBe(join(navHome, 'auth.token'));
    expect(view.config?.server.uploadTokenFile).toBe(join(navHome, 'upload.token'));
    expect(view.config?.eval?.judges?.[0]?.tokenFile).toBe(
      join(navHome, 'secrets', 'judge1.token'),
    );
    // Explicit non-~/.navmark path is preserved
    expect(view.config?.eval?.judges?.[1]?.tokenFile).toBe(resolve(externalToken));

    // NAVMARK_DATA_DIR & NAVMARK_EXPORT_DIR override config.json
    const customDataDir = join(rootTmp, 'override-data');
    const customExportDir = join(rootTmp, 'override-exports');
    process.env.NAVMARK_DATA_DIR = customDataDir;
    process.env.NAVMARK_EXPORT_DIR = customExportDir;

    const overridden = readInstallation().config!;
    expect(overridden.dataDir).toBe(resolve(customDataDir));
    expect(overridden.dbPath).toBe(join(resolve(customDataDir), 'navmark.db'));
    expect(overridden.historyDbPath).toBe(join(resolve(customDataDir), 'history.db'));
    expect(overridden.exportDir).toBe(resolve(customExportDir));
    expect(configuredDbPath()).toBe(join(resolve(customDataDir), 'navmark.db'));
    expect(configuredHistoryDbPath()).toBe(join(resolve(customDataDir), 'history.db'));
    expect(configuredExportDir()).toBe(resolve(customExportDir));

    // NAVMARK_DB & NAVMARK_HISTORY_DB take highest priority over NAVMARK_DATA_DIR
    const customDb = join(rootTmp, 'explicit.db');
    const customHist = join(rootTmp, 'explicit-hist.db');
    process.env.NAVMARK_DB = customDb;
    process.env.NAVMARK_HISTORY_DB = customHist;
    expect(configuredDbPath()).toBe(resolve(customDb));
    expect(configuredHistoryDbPath()).toBe(resolve(customHist));
    expect(readInstallation().config?.dbPath).toBe(resolve(customDb));
    expect(readInstallation().config?.historyDbPath).toBe(resolve(customHist));
  });

  it('resolves serve access token with exact precedence and ignores unconfigured <home>/auth.token', async () => {
    // Even if <home>/auth.token exists on disk, unconfigured authTokenFile must NOT auto-read it
    const orphanHomeToken = join(navHome, 'auth.token');
    writeFileSync(orphanHomeToken, 'orphan-token-must-not-be-auto-read-123456', 'utf8');
    writeInstallation({ server: { host: '127.0.0.1', port: 4795 } });

    expect(resolveServeAccessToken()).toBeUndefined();

    // Missing/unreadable configured authTokenFile resolves safely to undefined
    const missingTokenFile = join(navHome, 'missing.token');
    writeInstallation({
      server: { host: '127.0.0.1', port: 4795, authTokenFile: missingTokenFile },
    });
    expect(resolveServeAccessToken()).toBeUndefined();

    // Configured & readable authTokenFile is honored
    const configuredTokenFile = join(navHome, 'configured-auth.token');
    const configToken = 'config-file-token-at-least-24-chars';
    writeFileSync(configuredTokenFile, `${configToken}\n`, 'utf8');
    writeInstallation({
      server: { host: '127.0.0.1', port: 4795, authTokenFile: configuredTokenFile },
    });
    expect(resolveServeAccessToken()).toBe(configToken);

    // Verify serve() uses configured authTokenFile to guard HTTP mutations
    const db = openDb(configuredDbPath());
    const srv = serve(db, { host: '127.0.0.1', port: 0, silent: true, scheduler: false });
    await new Promise<void>((r) => srv.once('listening', () => r()));
    try {
      const unauth = await fetch(`${srv.url}/api/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'm1-unauth' },
        body: JSON.stringify({ kind: 'requirement', title: 'Blocked without token' }),
      });
      expect(unauth.status).toBe(401);

      const authed = await fetch(`${srv.url}/api/items`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'm1-authed',
          authorization: `Bearer ${configToken}`,
        },
        body: JSON.stringify({ kind: 'requirement', title: 'Allowed with authTokenFile' }),
      });
      expect(authed.status).toBe(201);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      db.close();
    }

    // Precedence: opts.accessToken -> NAVMARK_TOKEN -> NAVMARK_TOKEN_FILE -> config.server.authTokenFile
    const envTokenFile = join(rootTmp, 'env.token');
    writeFileSync(envTokenFile, 'env-file-token-at-least-24-chars\n', 'utf8');
    process.env.NAVMARK_TOKEN_FILE = envTokenFile;
    expect(resolveServeAccessToken()).toBe('env-file-token-at-least-24-chars');

    process.env.NAVMARK_TOKEN = 'env-var-token-at-least-24-chars';
    expect(resolveServeAccessToken()).toBe('env-var-token-at-least-24-chars');

    expect(resolveServeAccessToken('explicit-opt-token-24-chars')).toBe(
      'explicit-opt-token-24-chars',
    );
  });

  it('preserves locale, server host/port, and tokenFile fields across re-init and resolves TS/JS background spawn', async () => {
    const authTokenFile = join(navHome, 'custom-auth.token');
    const uploadTokenFile = join(navHome, 'custom-upload.token');
    writeInstallation({
      locale: 'zh-CN',
      server: {
        host: '127.0.0.2',
        port: 4812,
        authTokenFile,
        uploadTokenFile,
      },
    });

    const cap = createCapturedIo();
    const code = await runCli(
      ['init', repoRoot, '--no-connect', '--no-serve', '--no-open', '--json'],
      cap.io,
    );
    expect(code).toBe(0);

    const afterReinit = readInstallation().config!;
    expect(afterReinit.locale).toBe('zh-CN');
    expect(afterReinit.server.host).toBe('127.0.0.2');
    expect(afterReinit.server.port).toBe(4812);
    expect(afterReinit.server.authTokenFile).toBe(resolve(authTokenFile));
    expect(afterReinit.server.uploadTokenFile).toBe(resolve(uploadTokenFile));

    // Explicit flags override host/port/locale while still preserving token files
    cap.reset();
    expect(
      await runCli(
        [
          'init',
          repoRoot,
          '--locale',
          'en',
          '--host',
          '127.0.0.1',
          '--port',
          '4820',
          '--no-connect',
          '--no-serve',
          '--no-open',
          '--json',
        ],
        cap.io,
      ),
    ).toBe(0);
    const overridden = readInstallation().config!;
    expect(overridden.locale).toBe('en');
    expect(overridden.server.host).toBe('127.0.0.1');
    expect(overridden.server.port).toBe(4820);
    expect(overridden.server.authTokenFile).toBe(resolve(authTokenFile));
    expect(overridden.server.uploadTokenFile).toBe(resolve(uploadTokenFile));

    // Background spawn resolution under TS source (vitest/tsx) preserves loader flags & strips --inspect
    const tsSpawn = resolveBackgroundCliSpawn(
      new URL('../../src/cli/commands/init.ts', import.meta.url).href,
      undefined,
      ['--inspect=9229', '--import', 'tsx'],
    );
    expect(tsSpawn).not.toBeNull();
    expect(tsSpawn?.argsPrefix).toEqual([
      '--import',
      'tsx',
      resolve('src/cli/main.ts'),
    ]);

    // Compiled JS resolution prefers ../main.js when running from .js
    const fakeDistDir = join(rootTmp, 'dist', 'cli', 'commands');
    mkdirSync(fakeDistDir, { recursive: true });
    writeFileSync(join(rootTmp, 'dist', 'cli', 'main.js'), '// compiled\n', 'utf8');
    const jsSpawn = resolveBackgroundCliSpawn(
      `file://${join(fakeDistDir, 'init.js')}`,
      undefined,
      [],
    );
    expect(jsSpawn?.argsPrefix).toEqual([join(rootTmp, 'dist', 'cli', 'main.js')]);
  });

  it('fixes mcp --help exit, boolean flags (--only-detected, --adopt-probed), doctor fix hint, and connect/project wiring', async () => {
    // 1. `navmark mcp --help` returns 0 immediately without blocking on stdin
    const cap = createCapturedIo();
    const mcpHelpCode = await runCli(['mcp', '--help'], cap.io);
    expect(mcpHelpCode).toBe(0);
    expect(cap.stdoutText()).toContain('Usage:');
    expect(cap.stdoutText()).toContain('mcp');

    // 2. Boolean flags do not swallow positional arguments
    const parsedOnlyDetected = parseArgs(['connect', '--only-detected', 'extra-pos']);
    expect(parsedOnlyDetected.flags.get('only-detected')).toBe(true);
    expect(parsedOnlyDetected.positionals).toEqual(['connect', 'extra-pos']);

    const parsedAdoptProbed = parseArgs(['project', 'commands', 'probe', 'p-key', '--adopt-probed']);
    expect(parsedAdoptProbed.flags.get('adopt-probed')).toBe(true);
    expect(parsedAdoptProbed.positionals).toEqual(['project', 'commands', 'probe', 'p-key']);

    // 3. `navmark doctor --json` recommends `navmark sync` (never `navmark scan`)
    cap.reset();
    await runCli(['doctor', '--json'], cap.io);
    const doctorPayload = JSON.parse(cap.stdoutText()) as {
      checks: Array<{ id: string; fix?: string }>;
    };
    const fastCacheCheck = doctorPayload.checks.find((c) => c.id === 'fast_cache');
    expect(fastCacheCheck?.fix).toBe('navmark sync');
    expect(cap.stdoutText()).not.toContain('navmark scan');

    // 4. `navmark connect --only-detected --json` configures only detected agents
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    cap.reset();
    expect(await runCli(['connect', '--only-detected', '--json'], cap.io)).toBe(0);
    const connectPayload = JSON.parse(cap.stdoutText()) as {
      hooks: { agents: Array<{ target: string; detected: boolean; action: string }> };
    };
    const claudeEntry = connectPayload.hooks.agents.find((a) => a.target === 'claude-code');
    const codexEntry = connectPayload.hooks.agents.find((a) => a.target === 'codex');
    expect(claudeEntry?.action).toBe('configured');
    expect(codexEntry?.detected).toBe(false);
    expect(codexEntry?.action).toBe('skipped');

    // 5. `navmark project commands probe <key> --adopt-probed` saves candidate commands
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev Tester'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['remote', 'add', 'origin', 'https://github.com/acme/alpha-svc.git'],
      { cwd: repoDir, stdio: 'ignore' },
    );
    writeFileSync(
      join(repoDir, 'package.json'),
      JSON.stringify({ name: 'alpha-svc', scripts: { test: 'vitest run' } }),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    cap.reset();
    expect(await runCli(['sync', repoRoot, '--json'], cap.io)).toBe(0);

    cap.reset();
    const probeCode = await runCli(
      ['project', 'commands', 'probe', 'github.com/acme/alpha-svc', '--adopt-probed', '--json'],
      cap.io,
    );
    expect(probeCode).toBe(0);
    const probeRes = JSON.parse(cap.stdoutText()) as {
      projectKey: string;
      trustedCommands: Array<{ executable: string; args: string[] }>;
    };
    expect(probeRes.projectKey).toBe('github.com/acme/alpha-svc');
    expect(probeRes.trustedCommands.length).toBeGreaterThanOrEqual(1);

    cap.reset();
    expect(
      await runCli(['project', 'commands', 'list', 'github.com/acme/alpha-svc', '--json'], cap.io),
    ).toBe(0);
    const listCmds = JSON.parse(cap.stdoutText()) as {
      trustedCommands: Array<{ executable: string; args: string[] }>;
    };
    expect(listCmds.trustedCommands.length).toBeGreaterThanOrEqual(1);
  });
});
