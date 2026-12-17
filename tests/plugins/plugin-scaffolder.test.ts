import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli/main.js';
import { openDb, type SqliteDriverKind } from '../../src/db/index.js';
import { getItemDetail, createItem } from '../../src/domain/items.js';
import { readInstallation } from '../../src/domain/installation.js';
import { buildAutopilotRuntimeMeta } from '../../src/domain/systemSettings.js';
import {
  checkPluginTarget,
  createPluginContext,
  loadPluginRegistry,
  scaffoldPlugin,
  type PluginCheckReport,
  type ScaffoldPluginResult,
} from '../../src/plugins/index.js';
import { registerInMemoryPlugins } from '../../src/server/wave2Bridge.js';
import type { SystemStatusResponse } from '../../web/src/api.js';
import {
  buildAutopilotPrompt,
  buildPluginBuilderPrompt,
} from '../../web/src/autopilotPrompts.js';

function createBufferCliIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    },
  };
}

describe('3rd-Party Plugin Developer Suite (init, check, dual-driver execution & AI Plugin Builder Prompt)', () => {
  let tempDir = '';
  let userHome = '';
  let prevNavmarkHome: string | undefined;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-plugin-dx-test-'));
    userHome = join(tempDir, 'user-home');
    mkdirSync(userHome, { recursive: true });
    prevNavmarkHome = process.env.NAVMARK_HOME;
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_HOME = join(tempDir, 'navmark-home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent-home');
    registerInMemoryPlugins([]);
  });

  afterEach(() => {
    registerInMemoryPlugins([]);
    if (prevNavmarkHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevNavmarkHome;
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('scaffolds a zero-build ESM plugin via CLI `plugins init`, runs generated `test.mjs`, registers idempotently, and passes `plugins check`', async () => {
    const pluginDir = join(tempDir, 'plugins', 'acme-ops');

    // 1. Scaffold with multiple slots + --register
    const initIo = createBufferCliIo();
    const initCode = await runCli(
      [
        'plugins',
        'init',
        pluginDir,
        '--slots',
        'brief,inbox,tracker,lifecycle,runtime',
        '--register',
        '--json',
      ],
      initIo.io,
    );
    expect(initCode).toBe(0);
    const initPayload = JSON.parse(initIo.out.join('')) as ScaffoldPluginResult;
    expect(initPayload.ok).toBe(true);
    expect(initPayload.pluginId).toBe('acme-ops');
    expect(initPayload.packageName).toBe('navmark-plugin-acme-ops');
    expect(initPayload.registered).toBe(true);
    expect(initPayload.slots).toEqual(['brief', 'inbox', 'tracker', 'lifecycle', 'runtime']);

    for (const rel of ['package.json', 'index.mjs', 'test.mjs', 'README.md']) {
      expect(existsSync(join(pluginDir, rel))).toBe(true);
    }
    const pkgJson = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')) as {
      type: string;
      main: string;
    };
    expect(pkgJson.type).toBe('module');
    expect(pkgJson.main).toBe('./index.mjs');

    // 2. Refuse to overwrite non-empty directory unless --force is passed
    const dupIo = createBufferCliIo();
    const dupCode = await runCli(['plugins', 'init', pluginDir, '--json'], dupIo.io);
    expect(dupCode).toBe(1);
    expect(dupIo.out.join('')).toContain('--force');

    // 3. Re-running with --force --register overwrites cleanly and keeps config.json plugins deduplicated
    const forceIo = createBufferCliIo();
    const forceCode = await runCli(
      [
        'plugins',
        'init',
        pluginDir,
        '--slots',
        'brief,inbox,tracker,lifecycle,runtime',
        '--force',
        '--register',
        '--json',
      ],
      forceIo.io,
    );
    expect(forceCode).toBe(0);
    const configured = readInstallation().config?.plugins ?? [];
    expect(configured).toEqual([{ package: pluginDir }]);

    // 4. Execute the generated standalone `test.mjs` smoke test (zero node_modules required)
    const smokeStdout = execFileSync(process.execPath, [join(pluginDir, 'test.mjs')], {
      cwd: pluginDir,
      encoding: 'utf8',
    });
    expect(smokeStdout).toContain('NavMark plugin smoke test passed: acme-ops@0.1.0');

    // 5. Standalone `navmark plugins check <dir> --json` validates manifest, methods & dry-run probes
    const standaloneCheckIo = createBufferCliIo();
    const standaloneCheckCode = await runCli(
      ['plugins', 'check', pluginDir, '--json'],
      standaloneCheckIo.io,
    );
    expect(standaloneCheckCode).toBe(0);
    const report = JSON.parse(standaloneCheckIo.out.join('')) as PluginCheckReport;
    expect(report.ok).toBe(true);
    expect(report.pluginId).toBe('acme-ops');
    expect(report.slots.briefExtractor).toBe('acme-ops-brief');
    expect(report.slots.inboxSources).toEqual(['acme-ops-inbox']);
    expect(report.slots.issueTrackers).toEqual(['acme-ops-tracker']);
    expect(report.slots.lifecyclePolicy).toBe('acme-ops-lifecycle');
    expect(report.slots.agentRuntimes).toEqual(['acme-ops-runtime']);
    expect(report.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(report.probes.length).toBeGreaterThanOrEqual(6);
    expect(report.probes.every((p) => p.ok)).toBe(true);

    // 6. Configured `navmark plugins check --json` (no positional target) validates registered plugins
    const configuredCheckIo = createBufferCliIo();
    const configuredCheckCode = await runCli(['plugins', 'check', '--json'], configuredCheckIo.io);
    expect(configuredCheckCode).toBe(0);
    const configuredCheckPayload = JSON.parse(configuredCheckIo.out.join('')) as {
      ok: boolean;
      plugins: Array<{ id: string; status: string }>;
      checks: PluginCheckReport[];
    };
    expect(configuredCheckPayload.ok).toBe(true);
    expect(configuredCheckPayload.plugins.some((p) => p.id === 'acme-ops' && p.status === 'loaded')).toBe(
      true,
    );
    expect(configuredCheckPayload.checks).toHaveLength(1);
    expect(configuredCheckPayload.checks[0]?.ok).toBe(true);
  });

  it.each<SqliteDriverKind>(['better-sqlite3', 'node:sqlite'])(
    'loads scaffolded plugin into PluginRegistry and executes briefExtractor & ctx.kv on %s',
    async (driverKind) => {
      const pluginDir = join(tempDir, `scaffold-${driverKind.replace(':', '-')}`);
      scaffoldPlugin({
        target: pluginDir,
        slots: ['brief', 'inbox', 'tracker'],
        userHome,
      });

      const db = openDb(join(tempDir, `db-${driverKind.replace(':', '-')}.sqlite`), {
        driver: driverKind,
      });
      try {
        expect(db.driverKind).toBe(driverKind);

        const registry = await loadPluginRegistry({
          db,
          userHome,
          entries: [{ package: pluginDir }],
        });
        expect(registry.getLoadErrors()).toEqual([]);

        // Execute briefExtractor against real ItemDetail in DB
        const created = createItem(db, {
          kind: 'bug',
          title: 'Payment gateway 504 on ORD-90210',
          description: 'Customer checkout stalled under trace_a1b2c3d4e5f6 and ENG-707.',
          actor: 'human',
        });
        const detail = getItemDetail(db, created.item.id)!;
        const briefAdapter = registry.getBriefExtractor();
        expect(briefAdapter).not.toBeNull();

        const facts = briefAdapter!.adapter.extractKeyFacts!({
          item: detail,
          projectLabels: ['payments-service'],
          untrustedFiles: [{ name: 'alert.log', content: 'Extra Order ORD-90211' }],
          progressHistory: [],
          forensicHypothesis: null,
          rootCauses: [],
        });
        expect(facts.map((f) => f.value)).toEqual([
          'ORD-90210',
          'ORD-90211',
          'trace_a1b2c3d4e5f6',
        ]);

        // Execute pollAllInboxSources -> verifies ctx.kv write & namespace isolation on this SQLite driver
        const pollRes = await registry.pollAllInboxSources(db, { userHome });
        expect(pollRes.polledSources).toBeGreaterThanOrEqual(2);

        const pluginId = briefAdapter!.pluginId;
        const ctx = createPluginContext(db, pluginId, { userHome });
        const otherCtx = createPluginContext(db, 'other-isolated-plugin', { userHome });

        expect(typeof ctx.kv.get<string>('last_poll_at')).toBe('string');
        ctx.kv.set('sync_state', { cursor: 'c-42', processed: 12 });
        expect(ctx.kv.get<{ cursor: string; processed: number }>('sync_state')).toEqual({
          cursor: 'c-42',
          processed: 12,
        });
        expect(otherCtx.kv.get('sync_state')).toBeNull();
        expect(ctx.kv.list('sync_')).toHaveLength(1);
        ctx.kv.delete('sync_state');
        expect(ctx.kv.get('sync_state')).toBeNull();
      } finally {
        db.close();
      }
    },
  );

  it('reports detailed conformance & dry-run probe errors on malformed plugins with non-zero exit code', async () => {
    // Case A: Invalid plugin id, singular slot typo, and missing required adapter methods
    const malformedDir = join(tempDir, 'malformed-plugin');
    mkdirSync(malformedDir, { recursive: true });
    writeFileSync(
      join(malformedDir, 'package.json'),
      JSON.stringify({ name: 'bad-plugin', type: 'module', main: './index.mjs' }),
      'utf8',
    );
    writeFileSync(
      join(malformedDir, 'index.mjs'),
      `export default {
        id: 'Invalid Uppercase ID!',
        version: '',
        displayName: '',
        inboxSource: [],
        issueTrackers: [
          {
            id: 'broken-tracker',
            label: 'Broken Tracker',
            // missing extractKeys and resolveLinks!
          },
        ],
        agentRuntimes: [
          {
            id: 'broken-runtime',
            displayName: 'Broken Runtime',
            // missing capabilities, probeStatus, executeStage!
          },
        ],
      };\n`,
      'utf8',
    );

    const checkIo = createBufferCliIo();
    const code = await runCli(['plugins', 'check', malformedDir, '--json'], checkIo.io);
    expect(code).toBe(1);
    const report = JSON.parse(checkIo.out.join('')) as PluginCheckReport;
    expect(report.ok).toBe(false);
    const errorPaths = report.issues.filter((i) => i.severity === 'error').map((i) => i.path);
    expect(errorPaths).toEqual(
      expect.arrayContaining([
        'id',
        'version',
        'displayName',
        'inboxSource',
        'issueTrackers[0].extractKeys',
        'issueTrackers[0].resolveLinks',
        'agentRuntimes[0].capabilities',
        'agentRuntimes[0].probeStatus',
        'agentRuntimes[0].executeStage',
      ]),
    );

    // Case B: Structurally valid manifest whose dry-run probe throws at runtime
    const throwingProbeDir = join(tempDir, 'throwing-probe-plugin');
    mkdirSync(throwingProbeDir, { recursive: true });
    writeFileSync(
      join(throwingProbeDir, 'index.mjs'),
      `export default {
        id: 'throwing-probe',
        version: '0.1.0',
        displayName: { en: 'Throwing Probe', 'zh-CN': '探针报错测试' },
        briefExtractor: {
          id: 'throwing-brief',
          extractKeyFacts() {
            throw new Error('Unexpected null pointer in regex extractor');
          },
        },
      };\n`,
      'utf8',
    );

    const probeReport = await checkPluginTarget(throwingProbeDir, { userHome });
    expect(probeReport.ok).toBe(false);
    expect(probeReport.probes[0]?.ok).toBe(false);
    expect(probeReport.issues.some((i) => i.message.includes('Unexpected null pointer'))).toBe(
      true,
    );
  });

  it('builds bilingual AI Plugin Builder Prompts with runtime CLI paths, slot flags, local spec refs & security rules', () => {
    const runtimeMeta = buildAutopilotRuntimeMeta(userHome);
    expect(runtimeMeta.pluginSdkPath).toBeTruthy();
    expect(runtimeMeta.pluginSpecPath).toContain('docs/PLUGIN_SPEC.md');
    expect(runtimeMeta.pluginSpecZhPath).toContain('docs/PLUGIN_SPEC.zh-CN.md');

    const mockStatus: SystemStatusResponse = {
      installation: {
        initialized: true,
        home: process.env.NAVMARK_HOME!,
        configPath: join(process.env.NAVMARK_HOME!, 'config.json'),
        config: null,
      },
      database: {
        path: join(process.env.NAVMARK_HOME!, 'data', 'navmark.db'),
        driver: 'better-sqlite3',
        exists: true,
        schemaVersion: 1,
        projects: 2,
        items: 5,
        sources: 10,
        lastIndexAt: null,
      },
      capabilities: {
        collect: { state: 'ready', label: 'Collect', detail: 'ok' },
        knowledge: { state: 'ready', label: 'Knowledge', detail: 'ok' },
        history: { state: 'ready', label: 'History', detail: 'ok' },
        ai: { state: 'disabled', label: 'AI', detail: 'off' },
        scheduler: { state: 'disabled', label: 'Sched', detail: 'off' },
        agents: { state: 'ready', label: 'Agents', detail: 'ok' },
      },
      counts: {
        summariesPending: 0,
        summariesFailed: 0,
        digestsPending: 0,
        digestsFailed: 0,
        topicsNeedingCompile: 0,
      },
      warnings: [],
      autopilot: runtimeMeta,
    };

    const promptEn = buildPluginBuilderPrompt({
      status: mockStatus,
      serverOrigin: 'http://127.0.0.1:4790',
      locale: 'en',
      pluginSlots: ['inbox', 'tracker', 'brief'],
    });
    expect(promptEn).toContain(`NAVMARK_HOME=${runtimeMeta.navmarkHome}`);
    expect(promptEn).toContain('plugins init');
    expect(promptEn).toContain('--slots inbox,tracker,brief');
    expect(promptEn).toContain('plugins check');
    expect(promptEn).toContain(runtimeMeta.pluginSdkPath!);
    expect(promptEn).toContain(runtimeMeta.pluginSpecPath!);
    expect(promptEn).toContain('NEVER hardcode API keys');
    expect(promptEn).toContain('ctx.abortSignal');

    const promptZh = buildAutopilotPrompt('plugin', {
      status: mockStatus,
      serverOrigin: 'http://127.0.0.1:4790',
      locale: 'zh-CN',
      pluginSlots: ['lifecycle', 'runtime'],
    });
    expect(promptZh).toContain('plugins init');
    expect(promptZh).toContain('--slots lifecycle,runtime');
    expect(promptZh).toContain('plugins check');
    expect(promptZh).toContain(runtimeMeta.pluginSpecZhPath!);
    expect(promptZh).toContain('严禁硬编码任何明文 API Key');
    expect(promptZh).toContain('ctx.abortSignal');
  });
});
