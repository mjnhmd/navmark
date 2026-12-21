/**
 * WP-P2.1 & WP-P2.3 Integration Tests:
 * - Pre-built native plugin manifests & version sync (`Claude Code`, `Codex`, `Gemini CLI`)
 * - Zero-`node_modules` standalone execution of `plugins/navmark/dist/mcp-server.mjs` & `hook-entry.mjs`
 * - Gemini CLI hook normalization, `mcp__context-mode__ctx_execute` extraction, and `navmark hook` CLI
 * - Table-driven `parseRequestedAgents` rejecting unknown agents (never falling back to all hosts)
 * - `context-mode` third-party hook coexistence on connect & uninstall
 * - Real `detectNativePlugin` health states: healthy (`native_plugin`), broken (`error`), dual (`both` `warning`)
 * - `navmark stats` (`computeNavmarkStats`, CLI `--json` & human ASCII bar output, global token ledger note)
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli/main.js';
import { openDb, openHistoryDb } from '../../src/db/index.js';
import { recordAgentRuntimeUsage } from '../../src/domain/automationAudit.js';
import { ValidationError } from '../../src/domain/errors.js';
import { createItem } from '../../src/domain/items.js';
import { recordMetricEvent } from '../../src/domain/metrics.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import { computeNavmarkStats, renderStatsHuman } from '../../src/domain/statsSummary.js';
import { runAgentSurfaceDoctor } from '../../src/domain/surfaceDoctor.js';
import { inspectAgentConnectors } from '../../src/domain/systemSettings.js';
import {
  invalidateStaleVerificationsOnEdit,
  recordAttestedVerification,
} from '../../src/domain/worklinks.js';
import {
  connectAgentHooks,
  disconnectAgentHooks,
  parseRequestedAgents,
} from '../../src/hooks/index.js';
import { processHookEvent } from '../../src/hooks/hookEntry.js';
import { foldHotSessionState } from '../../src/hooks/sessionHotState.js';
import { NAVMARK_MCP_TOOLS } from '../../src/mcp/toolCatalog.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
    out,
    err,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Native Plugins, Gemini Normalization, Coexistence & Stats (WP-P2.1 & WP-P2.3)', () => {
  it('validates all native plugin manifests, version parity, Zero-Prompt, and context-mode compatibility', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };

    // Version parity script must exit 0 cleanly in --check mode
    execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'sync-manifest-versions.mjs'), '--check'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    // Check every native manifest parses cleanly and satisfies Zero-Prompt / Zero-PreToolUse
    const claudePlugin = JSON.parse(
      readFileSync(join(REPO_ROOT, 'plugins/navmark/.claude-plugin/plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    const marketplace = JSON.parse(
      readFileSync(join(REPO_ROOT, '.claude-plugin/marketplace.json'), 'utf8'),
    ) as Record<string, unknown>;
    const codexPlugin = JSON.parse(
      readFileSync(join(REPO_ROOT, '.codex-plugin/plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    const geminiExt = JSON.parse(
      readFileSync(join(REPO_ROOT, 'gemini-extension.json'), 'utf8'),
    ) as Record<string, unknown>;
    const claudeHooks = JSON.parse(
      readFileSync(join(REPO_ROOT, 'plugins/navmark/hooks/hooks.json'), 'utf8'),
    ) as { hooks: Record<string, Array<{ matcher?: string }>> };
    const geminiHooks = JSON.parse(
      readFileSync(join(REPO_ROOT, 'hooks/hooks.json'), 'utf8'),
    ) as { hooks: Record<string, Array<{ matcher?: string }>> };

    expect(claudePlugin.version).toBe(pkg.version);
    expect(codexPlugin.version).toBe(pkg.version);
    expect(geminiExt.version).toBe(pkg.version);
    expect(Array.isArray(marketplace.plugins)).toBe(true);

    // Zero-Prompt invariants: Gemini extension must NEVER inject a contextFileName
    expect(geminiExt.contextFileName).toBeUndefined();

    // Zero PreToolUse / BeforeTool hooks (never compete with context-mode)
    expect(claudeHooks.hooks.PreToolUse).toBeUndefined();
    expect(geminiHooks.hooks.BeforeTool).toBeUndefined();
    expect(geminiHooks.hooks.PreToolUse).toBeUndefined();

    // PostToolUse / AfterTool include ctx_execute alongside native shell/edit matchers
    const claudePostMatcher = claudeHooks.hooks.PostToolUse?.[0]?.matcher ?? '';
    expect(claudePostMatcher).toContain('mcp__context-mode__ctx_execute');
    const geminiAfterMatcher = geminiHooks.hooks.AfterTool?.[0]?.matcher ?? '';
    expect(geminiAfterMatcher).toContain('mcp__context-mode__ctx_execute');
    expect(geminiAfterMatcher).toContain('run_shell_command');

    // Pure command skills are mirrored to plugins/navmark/skills (no routing SKILL.md)
    expect(existsSync(join(REPO_ROOT, 'plugins/navmark/skills/navmark-doctor/SKILL.md'))).toBe(true);
    expect(existsSync(join(REPO_ROOT, 'plugins/navmark/skills/navmark-stats/SKILL.md'))).toBe(true);
  });

  it('runs pre-built plugins/navmark/dist/mcp-server.mjs and hook-entry.mjs standalone outside node_modules', async () => {
    const hookBundle = join(REPO_ROOT, 'plugins/navmark/dist/hook-entry.mjs');
    const mcpBundle = join(REPO_ROOT, 'plugins/navmark/dist/mcp-server.mjs');
    expect(existsSync(hookBundle)).toBe(true);
    expect(existsSync(mcpBundle)).toBe(true);

    // Strictly zero SQLite / Hono in hook-entry bundle
    const hookSource = readFileSync(hookBundle, 'utf8');
    expect(hookSource).not.toMatch(/better-sqlite3|node:sqlite|hono/);

    // Copy both bundles to a clean temp dir with ZERO node_modules ancestors
    const isolatedDir = makeTempDir('navmark-standalone-plugin-');
    const navHome = join(isolatedDir, 'navmark-home');
    const agentHome = join(isolatedDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });

    const standaloneHook = join(isolatedDir, 'hook-entry.mjs');
    const standaloneMcp = join(isolatedDir, 'mcp-server.mjs');
    copyFileSync(hookBundle, standaloneHook);
    copyFileSync(mcpBundle, standaloneMcp);

    const gitRepo = join(isolatedDir, 'repo');
    mkdirSync(gitRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: gitRepo });

    // 1. Run standalone hook-entry.mjs directly
    const hookPayload = JSON.stringify({
      session_id: 'standalone-sess-1',
      cwd: gitRepo,
      hook_event_name: 'AfterTool',
      tool_name: 'run_shell_command',
      tool_input: { command: 'npm test' },
      tool_response: { llmContent: 'All 12 tests passed', exitCode: 0 },
    });
    execFileSync(process.execPath, [standaloneHook, 'AfterTool'], {
      cwd: gitRepo,
      input: hookPayload,
      encoding: 'utf8',
      env: {
        ...process.env,
        NAVMARK_HOME: navHome,
        NAVMARK_AGENT_HOME: agentHome,
        NAVMARK_ACTIVE_PIPELINE: '0',
      },
    });
    const spoolDir = join(navHome, 'spool', 'events');
    expect(existsSync(spoolDir)).toBe(true);

    // 2. Run standalone mcp-server.mjs under node:sqlite (zero node_modules!)
    const dbPath = join(navHome, 'data', 'navmark.db');
    mkdirSync(join(navHome, 'data'), { recursive: true });
    const seedDb = openDb(dbPath);
    seedDb.close();

    const child = spawn(process.execPath, [standaloneMcp], {
      cwd: isolatedDir,
      env: {
        ...process.env,
        NAVMARK_HOME: navHome,
        NAVMARK_AGENT_HOME: agentHome,
        NAVMARK_DB: dbPath,
        NAVMARK_SQLITE_DRIVER: 'node',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    let buffer = '';
    const waitForCount = (count: number) =>
      new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(
          () => rejectWait(new Error(`Timed out waiting for ${count} MCP responses; got ${responses.length}`)),
          10_000,
        );
        const onData = (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              responses.push(JSON.parse(trimmed) as Record<string, unknown>);
              if (responses.length >= count) {
                clearTimeout(timer);
                child.stdout.off('data', onData);
                resolveWait();
              }
            } catch {
              // ignore non-json
            }
          }
        };
        child.stdout.on('data', onData);
      });

    const p1 = waitForCount(3);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`,
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'navmark_drilldown', arguments: { ref: 'doctor' } } })}\n`,
    );
    await p1;
    child.stdin.end();
    await new Promise<void>((r) => child.once('exit', () => r()));

    const initResp = responses.find((r) => r.id === 1) as { result?: { serverInfo?: { name: string } } };
    expect(initResp?.result?.serverInfo?.name).toBe('navmark');

    const listResp = responses.find((r) => r.id === 2) as { result?: { tools?: Array<{ name: string }> } };
    expect(listResp?.result?.tools?.map((t) => t.name)).toEqual(NAVMARK_MCP_TOOLS.map((t) => t.name));
    expect(JSON.stringify(listResp?.result?.tools ?? []).length).toBeLessThan(7000);

    const doctorResp = responses.find((r) => r.id === 3) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const doctorText = doctorResp?.result?.content?.[0]?.text ?? '';
    expect(doctorText).toContain('sqliteDriver');
    expect(doctorText).toContain('schemaVersion');
  });

  it('normalizes Gemini CLI hooks and extracts mcp__context-mode__ctx_execute command summaries', () => {
    const navHome = makeTempDir('navmark-gemini-hook-');
    const workDir = makeTempDir('navmark-gemini-repo-');
    execFileSync('git', ['init', '-q'], { cwd: workDir });

    // 1. Gemini AfterTool with run_shell_command + llmContent/error
    const failCmd = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-1',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'run_shell_command',
        tool_input: { command: 'npm run test' },
        tool_response: {
          llmContent: 'FAIL src/auth.test.ts: expected 200',
          error: 'Process exited with code 1',
        },
      }),
      { navmarkHome: navHome },
    );
    expect(failCmd.event?.harness).toBe('gemini-cli');
    expect(failCmd.event?.kind).toBe('command_exec');
    expect(failCmd.event?.isFailureEvent).toBe(true);
    expect(failCmd.event?.command).toBe('npm run test');

    // 2. Gemini AfterTool with replace / write_file
    const editRes = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-1',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'replace',
        tool_input: { file_path: join(workDir, 'src/auth.ts') },
        tool_response: { returnDisplay: 'Updated src/auth.ts' },
      }),
      { navmarkHome: navHome },
    );
    expect(editRes.event?.harness).toBe('gemini-cli');
    expect(editRes.event?.kind).toBe('file_edit');

    // 2b. Gemini AfterTool replace FAILURE -> edit_failure (I1 regression: never record as successful file_edit)
    const editFailRes = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-1',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'replace',
        tool_input: { file_path: join(workDir, 'src/broken.ts') },
        tool_response: { error: { message: 'No match found for target string' } },
      }),
      { navmarkHome: navHome },
    );
    expect(editFailRes.event?.harness).toBe('gemini-cli');
    expect(editFailRes.event?.kind).toBe('edit_failure');
    expect(editFailRes.event?.isFailureEvent).toBe(true);

    // 3. context-mode ctx_execute lightweight command extraction (BOTH Claude double-underscore AND Gemini single-underscore I2!)
    const ctxExec = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-1',
        cwd: workDir,
        hook_event_name: 'PostToolUse',
        tool_name: 'mcp__context-mode__ctx_execute',
        tool_input: { language: 'shell', code: 'pnpm test --filter api' },
        tool_response: { output: '15 passed (0 failed)', exit_code: 0 },
      }),
      { navmarkHome: navHome },
    );
    expect(ctxExec.event?.kind).toBe('command_exec');
    expect(ctxExec.event?.command).toContain('pnpm test --filter api');
    expect(ctxExec.event?.exitCode).toBe(0);

    const geminiCtxExec = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-1',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'mcp_context-mode_ctx_execute',
        tool_input: { language: 'shell', code: 'vitest run' },
        tool_response: { llmContent: '4 passed', exitCode: 0 },
      }),
      { navmarkHome: navHome },
    );
    expect(geminiCtxExec.event?.harness).toBe('gemini-cli');
    expect(geminiCtxExec.event?.kind).toBe('command_exec');
    expect(geminiCtxExec.event?.command).toContain('vitest run');

    // 4. Gemini PreCompress -> PreCompact writes snapshot & cursor cleanly
    const preCompress = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-1',
        cwd: workDir,
        hook_event_name: 'PreCompress',
      }),
      { navmarkHome: navHome },
    );
    expect(preCompress.event?.kind).toBe('pre_compact');
    expect(preCompress.event?.harness).toBe('gemini-cli');
    expect(preCompress.spoolFile).toBeTruthy();

    // 5. Gemini BeforeAgent after PreCompress -> emits post-compaction recall with replyEventName 'BeforeAgent'
    const beforeAgent = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-1',
        cwd: workDir,
        hook_event_name: 'BeforeAgent',
        prompt: 'continue fixing auth tests',
      }),
      { navmarkHome: navHome },
    );
    expect(beforeAgent.stdoutJson).toBeTruthy();
    const beforeOut = JSON.parse(beforeAgent.stdoutJson!) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(beforeOut.hookSpecificOutput?.hookEventName).toBe('BeforeAgent');
    expect(beforeOut.hookSpecificOutput?.additionalContext).toContain('<navmark_compaction_state');
    expect(beforeOut.hookSpecificOutput?.additionalContext).toContain('npm run test');
    expect(beforeOut.hookSpecificOutput?.additionalContext).toContain('src/auth.ts');

    // I3 regression: Gemini shell non-zero exit reported only in textual llmContent AND top-level payload.error
    const textualFail = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-i3',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'run_shell_command',
        tool_input: { command: 'false' },
        tool_response: { llmContent: 'Command exited with code: 1' },
      }),
      { navmarkHome: navHome },
    );
    expect(textualFail.event?.exitCode).toBe(1);
    expect(textualFail.event?.isFailureEvent).toBe(true);

    const topLevelErr = processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-i3',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'run_shell_command',
        tool_input: { command: 'echo hi' },
        error: 'Tool timed out',
      }),
      { navmarkHome: navHome },
    );
    expect(topLevelErr.event?.isFailureEvent).toBe(true);

    // I4 regression: Gemini `dir_path` keeps cross-directory identical commands (`npm test`) separate
    processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-i4',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'run_shell_command',
        tool_input: { command: 'npm test', dir_path: 'src' },
        tool_response: { llmContent: '1 failed', exitCode: 1 },
      }),
      { navmarkHome: navHome },
    );
    processHookEvent(
      JSON.stringify({
        session_id: 'gem-sess-i4',
        cwd: workDir,
        hook_event_name: 'AfterTool',
        tool_name: 'run_shell_command',
        tool_input: { command: 'npm test', dir_path: 'web' },
        tool_response: { llmContent: '1 passed', exitCode: 0 },
      }),
      { navmarkHome: navHome },
    );
    const i4Fold = foldHotSessionState(navHome, 'gemini-cli', 'gem-sess-i4');
    expect(Object.keys(i4Fold.snapshot.openErrors).length).toBe(1);
  });

  it('rejects unknown agents in parseRequestedAgents and CLI connect instead of falling back to all hosts', async () => {
    expect(() => parseRequestedAgents(['nonexistent-agent'])).toThrow(ValidationError);
    expect(parseRequestedAgents(['gemini-cli', 'claude-code'])).toEqual([
      'gemini-cli',
      'claude-code',
    ]);

    const agentHome = makeTempDir('navmark-unknown-agent-');
    const prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    try {
      const { io, err } = captureIo();
      const code = await runCli(['connect', '--agents', 'bogus-host'], io);
      expect(code).toBe(1);
      expect(err.join('\n')).toContain('Unknown agent target');
      // Must NOT have silently created ~/.claude or ~/.codex files
      expect(existsSync(join(agentHome, '.claude'))).toBe(false);
      expect(existsSync(join(agentHome, '.codex'))).toBe(false);
    } finally {
      if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
      else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    }
  });

  it('preserves context-mode hooks during connect/disconnect and detects healthy, broken, and dual native plugins', () => {
    const agentHome = makeTempDir('navmark-coexist-');

    // Seed pre-existing context-mode hooks across Claude Code, Codex, and Gemini CLI
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    writeFileSync(
      join(agentHome, '.claude', 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'context-mode-hook PreToolUse' }],
              },
            ],
            PostToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'context-mode-hook PostToolUse' }],
              },
            ],
          },
        },
        null,
        2,
      ),
    );
    mkdirSync(join(agentHome, '.gemini'), { recursive: true });
    writeFileSync(
      join(agentHome, '.gemini', 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            BeforeTool: [
              {
                matcher: 'run_shell_command',
                hooks: [{ type: 'command', command: 'context-mode-gemini BeforeTool' }],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    // 1. Direct connect Claude Code + Gemini CLI preserves context-mode hooks
    const res = connectAgentHooks({
      agentHome,
      targets: ['claude-code', 'gemini-cli'],
    });
    expect(res.agents.every((a) => a.action === 'configured')).toBe(true);

    const claudeAfterConnect = JSON.parse(
      readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>> };
    expect(claudeAfterConnect.hooks.PreToolUse?.[0]?.hooks?.[0]?.command).toBe(
      'context-mode-hook PreToolUse',
    );
    expect(
      claudeAfterConnect.hooks.PostToolUse?.some((g) =>
        g.hooks.some((h) => h.command === 'context-mode-hook PostToolUse'),
      ),
    ).toBe(true);
    expect(
      claudeAfterConnect.hooks.PostToolUse?.some((g) =>
        (g.matcher ?? '').includes('mcp__context-mode__ctx_execute'),
      ),
    ).toBe(true);

    const geminiAfterConnect = JSON.parse(
      readFileSync(join(agentHome, '.gemini', 'settings.json'), 'utf8'),
    ) as {
      mcpServers?: Record<string, unknown>;
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(geminiAfterConnect.mcpServers?.navmark).toBeTruthy();
    expect(geminiAfterConnect.hooks.BeforeTool?.[0]?.hooks?.[0]?.command).toBe(
      'context-mode-gemini BeforeTool',
    );
    expect(geminiAfterConnect.hooks.PreCompress?.length).toBeGreaterThan(0);

    // 2. Register a HEALTHY native plugin alongside direct config -> installChannel === 'both' + doctor WARN
    const pluginDir = join(agentHome, 'installed-navmark-plugin');
    mkdirSync(join(pluginDir, 'dist'), { recursive: true });
    writeFileSync(join(pluginDir, 'dist', 'hook-entry.mjs'), '// ok');
    writeFileSync(join(pluginDir, 'dist', 'mcp-server.mjs'), '// ok');
    mkdirSync(join(agentHome, '.claude', 'plugins'), { recursive: true });
    writeFileSync(
      join(agentHome, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        plugins: { 'navmark@navmark': [{ installPath: pluginDir }] },
      }),
    );

    const bothInspect = inspectAgentConnectors(agentHome).find((c) => c.id === 'claude-code')!;
    expect(bothInspect.installChannel).toBe('both');
    expect(bothInspect.nativePluginHealthy).toBe(true);
    const bothDoctor = runAgentSurfaceDoctor({ db: null, home: agentHome, agents: ['claude-code'] });
    expect(
      bothDoctor.issues.some(
        (i) => i.severity === 'warning' && i.message.includes('both native plugin and direct config'),
      ),
    ).toBe(true);

    // 3. Disconnect direct config -> leaves context-mode intact AND transitions to pure 'native_plugin'
    disconnectAgentHooks({ agentHome, targets: ['claude-code', 'gemini-cli'] });
    const claudeAfterDisconnect = JSON.parse(
      readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    expect(claudeAfterDisconnect.hooks.PreToolUse?.[0]?.hooks?.[0]?.command).toBe(
      'context-mode-hook PreToolUse',
    );
    expect(claudeAfterDisconnect.hooks.PostToolUse?.[0]?.hooks?.[0]?.command).toBe(
      'context-mode-hook PostToolUse',
    );

    const nativeOnlyInspect = inspectAgentConnectors(agentHome).find((c) => c.id === 'claude-code')!;
    expect(nativeOnlyInspect.installChannel).toBe('native_plugin');
    expect(nativeOnlyInspect.nativePluginHealthy).toBe(true);

    // connectAgentHooks skips direct write when healthy native plugin is present
    const skippedRes = connectAgentHooks({ agentHome, targets: ['claude-code'] });
    expect(skippedRes.agents[0]?.action).toBe('skipped');
    expect(skippedRes.agents[0]?.installChannel).toBe('native_plugin');
    expect(skippedRes.agents[0]?.nativePluginHealthy).toBe(true);

    // 4. Break the native plugin (delete dist/mcp-server.mjs) -> doctor reports FAIL & connect does NOT skip
    rmSync(join(pluginDir, 'dist', 'mcp-server.mjs'));
    const brokenInspect = inspectAgentConnectors(agentHome).find((c) => c.id === 'claude-code')!;
    expect(brokenInspect.nativePluginHealthy).toBe(false);
    const brokenDoctor = runAgentSurfaceDoctor({
      db: null,
      home: agentHome,
      agents: ['claude-code'],
    });
    expect(brokenDoctor.ok).toBe(false);
    expect(
      brokenDoctor.issues.some(
        (i) => i.severity === 'error' && i.message.includes('native plugin is broken'),
      ),
    ).toBe(true);

    const fallbackConnect = connectAgentHooks({ agentHome, targets: ['claude-code'] });
    expect(fallbackConnect.agents[0]?.action).toBe('configured');

    // I4 regression: broken native plugin + active direct fallback must NEVER recommend `--uninstall`
    const brokenWithFallbackDoc = runAgentSurfaceDoctor({
      db: null,
      home: agentHome,
      agents: ['claude-code'],
    });
    expect(
      brokenWithFallbackDoc.issues.some(
        (i) => i.severity === 'warning' && i.message.includes('falling back to direct config'),
      ),
    ).toBe(true);
    expect(
      brokenWithFallbackDoc.issues.some((i) => i.message.includes('--uninstall')),
    ).toBe(false);

    // B3 regression: Gemini JSONC settings with comments are preserved on connect & disconnect,
    // and malformed JSON refuses overwrite with ValidationError!
    const jsoncHome = makeTempDir('navmark-jsonc-');
    mkdirSync(join(jsoncHome, '.gemini'), { recursive: true });
    writeFileSync(
      join(jsoncHome, '.gemini', 'settings.json'),
      `{\n  // user comment\n  "theme": "GitHub",\n  /* block comment */\n  "mcpServers": { "other": { "command": "other-mcp", }, },\n}\n`,
    );
    connectAgentHooks({ agentHome: jsoncHome, targets: ['gemini-cli'] });
    const gemAfterJsoncConnect = JSON.parse(
      readFileSync(join(jsoncHome, '.gemini', 'settings.json'), 'utf8'),
    ) as { theme?: string; mcpServers?: Record<string, unknown> };
    expect(gemAfterJsoncConnect.theme).toBe('GitHub');
    expect(gemAfterJsoncConnect.mcpServers?.other).toBeTruthy();
    expect(gemAfterJsoncConnect.mcpServers?.navmark).toBeTruthy();

    disconnectAgentHooks({ agentHome: jsoncHome, targets: ['gemini-cli'] });
    const gemAfterJsoncDisconnect = JSON.parse(
      readFileSync(join(jsoncHome, '.gemini', 'settings.json'), 'utf8'),
    ) as { theme?: string; mcpServers?: Record<string, unknown> };
    expect(gemAfterJsoncDisconnect.theme).toBe('GitHub');
    expect(gemAfterJsoncDisconnect.mcpServers?.other).toBeTruthy();
    expect(gemAfterJsoncDisconnect.mcpServers?.navmark).toBeUndefined();

    // Malformed settings.json (including I2: unterminated block comment & comment-glued numbers)
    // MUST throw ValidationError and leave file intact
    for (const badRaw of [
      '{ "theme": "GitHub", invalid_json',
      '{"theme":"A"} /* unfinished',
      '{"threshold":1/*notes*/2}',
    ]) {
      writeFileSync(join(jsoncHome, '.gemini', 'settings.json'), badRaw);
      expect(() => connectAgentHooks({ agentHome: jsoncHome, targets: ['gemini-cli'] })).toThrow(
        ValidationError,
      );
      expect(readFileSync(join(jsoncHome, '.gemini', 'settings.json'), 'utf8')).toBe(badRaw);
    }

    // I3 & I5 regression: Gemini extension `overrides` trailing slash, ordered re-enable,
    // sibling prefix boundary, and relative directory rules
    const gemExtDir = join(jsoncHome, '.gemini', 'extensions', 'navmark');
    mkdirSync(join(gemExtDir, 'dist'), { recursive: true });
    writeFileSync(join(gemExtDir, 'gemini-extension.json'), '{"name":"navmark"}');
    writeFileSync(join(gemExtDir, 'dist', 'hook-entry.mjs'), '// ok');
    writeFileSync(join(gemExtDir, 'dist', 'mcp-server.mjs'), '// ok');
    const enablePath = join(jsoncHome, '.gemini', 'extensions', 'extension-enablement.json');
    const curDir = process.cwd();

    writeFileSync(enablePath, JSON.stringify({ navmark: { overrides: ['!/*'] } }));
    expect(inspectAgentConnectors(jsoncHome).find((c) => c.id === 'gemini-cli')?.nativePluginHealthy).toBe(false);

    // Trailing slash `!P/` disables P
    writeFileSync(enablePath, JSON.stringify({ navmark: { overrides: [`!${curDir}/`] } }));
    expect(inspectAgentConnectors(jsoncHome).find((c) => c.id === 'gemini-cli')?.nativePluginHealthy).toBe(false);

    // Ordered re-enable `["!/*", "P/"]` enables P
    writeFileSync(enablePath, JSON.stringify({ navmark: { overrides: ['!/*', `${curDir}/`] } }));
    expect(inspectAgentConnectors(jsoncHome).find((c) => c.id === 'gemini-cli')?.nativePluginHealthy).toBe(true);

    // Sibling prefix `!P-other/` does NOT disable P
    writeFileSync(enablePath, JSON.stringify({ navmark: { overrides: [`!${curDir}-other/`] } }));
    expect(inspectAgentConnectors(jsoncHome).find((c) => c.id === 'gemini-cli')?.nativePluginHealthy).toBe(true);

    // Relative rule `["!."]` disables current workspace
    writeFileSync(enablePath, JSON.stringify({ navmark: { overrides: ['!.'] } }));
    expect(inspectAgentConnectors(jsoncHome).find((c) => c.id === 'gemini-cli')?.nativePluginHealthy).toBe(false);
  });

  it('computes accurate local navmark stats and prints global scope note for token ledger when filtered by --project', async () => {
    const dir = makeTempDir('navmark-stats-');
    const dbPath = join(dir, 'navmark.db');
    const historyDbPath = join(dir, 'history.db');
    const db = openDb(dbPath);
    const hdb = openHistoryDb(historyDbPath);

    try {
      const p1 = addProjectByRemote(db, 'github.com/acme/api');
      const p2 = addProjectByRemote(db, 'github.com/acme/web');
      const item1 = createItem(db, {
        kind: 'bug',
        title: 'Race in token refresh',
        projects: [p1.projectKey],
      }).item;
      const item2 = createItem(db, {
        kind: 'requirement',
        title: 'Dark theme chart',
        projects: [p2.projectKey],
      }).item;

      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO item_verification
           (item_id, check_name, environment, round, result, attestation_tier, actor, created_at, updated_at)
         VALUES
           (?, 'unit', 'local', 'r1', 'passed', 'host_attested', 'cli', ?, ?),
           (?, 'lint', 'local', 'r1', 'stale', 'hook_attested', 'hook', ?, ?),
           (?, 'e2e', 'local', 'r1', 'passed', 'unattested', 'agent', ?, ?)`,
      ).run(item1.id, now, now, item1.id, now, now, item2.id, now, now);

      recordMetricEvent(db, {
        kind: 'stale_intercept',
        projectKey: p1.projectKey,
        valueInt: 3,
        dedupKey: 'stale-1',
      });
      recordMetricEvent(db, {
        kind: 'compaction',
        projectKey: p1.projectKey,
        sessionId: 's1',
        valueInt: 1,
        meta: { stateBytes: 1120 },
        dedupKey: 'comp-1',
      });
      recordMetricEvent(db, {
        kind: 'recall',
        projectKey: p1.projectKey,
        sessionId: 's1',
        valueInt: 1,
        dedupKey: 'rec-1',
      });
      recordMetricEvent(db, {
        kind: 'history_query',
        projectKey: p1.projectKey,
        valueInt: 1,
        meta: { hitCount: 4, durationMs: 12 },
        dedupKey: 'hq-1',
      });
      recordMetricEvent(db, {
        kind: 'history_query',
        projectKey: p1.projectKey,
        valueInt: 1,
        meta: { hitCount: 0, durationMs: 38 },
        dedupKey: 'hq-2',
      });

      db.prepare(
        `INSERT INTO knowledge_query
           (query, project_key, hit_count, empty, rerank, actor, duration_ms, created_at)
         VALUES ('token refresh', ?, 3, 0, 'none', 'cli', 9, ?)`,
      ).run(p1.projectKey, now);

      db.prepare(
        `INSERT INTO rule
           (project_key, dimension, title, cue, mechanism, action, confidence, status, helped_count, hurt_count, created_at, updated_at)
         VALUES (?, 'dom', 'Guard refresh lock', 'token', 'race', 'Use mutex', 'high', 'active', 7, 1, ?, ?)`,
      ).run(p1.projectKey, now, now);

      recordAgentRuntimeUsage(db, {
        sessionId: 's1',
        turnNumber: 1,
        runtimePlugin: 'claude-code',
        promptTokens: 800,
        completionTokens: 200,
      });

      hdb
        .prepare(
          `INSERT INTO history_session (harness, session_id, project_key, title, message_count)
           VALUES ('claude-code', 'hs-1', ?, 'Fix auth lock', 2)`,
        )
        .run(p1.projectKey);
      hdb
        .prepare(
          `INSERT INTO history_message (harness, session_id, ordinal, role, kind, content_redacted)
           VALUES ('claude-code', 'hs-1', 1, 'user', 'message', 'investigate refresh lock')`,
        )
        .run();

      const projectStats = computeNavmarkStats(db, hdb, {
        days: 30,
        projectKey: p1.projectKey,
      });
      expect(projectStats.verification.total).toBe(2);
      expect(projectStats.verification.hostAttested).toBe(1);
      expect(projectStats.verification.hookAttested).toBe(1);
      expect(projectStats.verification.staleInterceptsInWindow).toBe(3);
      expect(projectStats.search.indexScale.historySessions).toBe(1);
      expect(projectStats.search.indexScale.historyMessages).toBe(1);
      expect(projectStats.search.knowledge.totalQueries).toBe(1);
      expect(projectStats.search.knowledge.nonEmptyRate).toBe(1);
      expect(projectStats.search.history.totalQueries).toBe(2);
      expect(projectStats.search.history.nonEmptyRate).toBe(0.5);
      expect(projectStats.compaction.compactionEvents).toBe(1);
      expect(projectStats.compaction.recallEvents).toBe(1);
      expect(projectStats.compaction.avgSnapshotBytes).toBe(1120);
      expect(projectStats.rules.activeCount).toBe(1);
      expect(projectStats.rules.netWinRate).toBeCloseTo(0.875, 4);
      expect(projectStats.tokenLedger.scope).toBe('global');
      expect(projectStats.tokenLedger.scopeNote).toBe(
        'Token ledger: global scope (not per-project)',
      );
      expect(projectStats.tokenLedger.window.agentRuntimeTokens).toBe(1000);

      const human = renderStatsHuman(projectStats);
      expect(human).toContain('Token ledger: global scope (not per-project)');
      expect(human).toContain('[################################] 100.0%');
    } finally {
      hdb.close();
      db.close();
    }

    // Verify CLI `navmark stats --project ... --json`
    const prevDb = process.env.NAVMARK_DB;
    const prevHome = process.env.NAVMARK_HOME;
    process.env.NAVMARK_DB = dbPath;
    process.env.NAVMARK_HOME = dir;
    try {
      const { io, out } = captureIo();
      const code = await runCli(
        ['stats', '--days', '30', '--project', 'github.com/acme/api', '--json'],
        io,
      );
      expect(code).toBe(0);
      const parsed = JSON.parse(out.join('\n')) as {
        projectKey: string;
        tokenLedger: { scopeNote: string | null };
      };
      expect(parsed.projectKey).toBe('github.com/acme/api');
      expect(parsed.tokenLedger.scopeNote).toBe('Token ledger: global scope (not per-project)');

      // I7 regression: `navmark history search` CLI records history_query metric into writable main DB
      const histSearchIo = captureIo();
      const histCode = await runCli(['history', 'search', 'refresh', '--json'], histSearchIo.io);
      expect(histCode).toBe(0);
      const verifyDb = openDb(dbPath, { readonly: true });
      try {
        const hqCount = verifyDb
          .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM metric_event WHERE kind = 'history_query'")
          .get()?.c;
        expect(hqCount).toBe(3); // 2 seeded + 1 from CLI `navmark history search`
      } finally {
        verifyDb.close();
      }
    } finally {
      if (prevDb === undefined) delete process.env.NAVMARK_DB;
      else process.env.NAVMARK_DB = prevDb;
      if (prevHome === undefined) delete process.env.NAVMARK_HOME;
      else process.env.NAVMARK_HOME = prevHome;
    }

    // I6 regression: multi-repo item single verification invalidation increments global stale_intercept by 1 (not 2!)
    const multiDir = makeTempDir('navmark-i6-');
    const apiRepo = join(multiDir, 'api');
    mkdirSync(apiRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: apiRepo });
    execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: apiRepo });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: apiRepo });
    writeFileSync(join(apiRepo, 'a.js'), 'console.log(1);\n');
    execFileSync('git', ['add', '.'], { cwd: apiRepo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: apiRepo });

    const mDb = openDb(join(multiDir, 'navmark.db'));
    try {
      const mp1 = addProjectByRemote(mDb, 'github.com/acme/multi-api');
      const mp2 = addProjectByRemote(mDb, 'github.com/acme/multi-web');
      setProjectTrustedCommands(
        mDb,
        mp1.projectKey,
        [{ label: 'unit', kind: 'test', executable: 'node', args: ['a.js'] }],
        { actor: 'human' },
      );
      const multiItem = createItem(mDb, {
        kind: 'bug',
        title: 'Cross-repo bug',
        projects: [mp1.projectKey, mp2.projectKey],
      }).item;
      recordAttestedVerification(mDb, {
        itemId: multiItem.id,
        projectKey: mp1.projectKey,
        attestationTier: 'host_attested',
        executedCommand: 'node a.js',
        executedCwd: apiRepo,
        exitCode: 0,
        outputExcerpt: '1',
        allowedCheckoutRoots: [apiRepo],
      });
      writeFileSync(join(apiRepo, 'a.js'), 'console.log(2);\n');
      const changed = invalidateStaleVerificationsOnEdit(mDb, {
        itemId: multiItem.id,
        workspaceDir: apiRepo,
        projectKey: mp1.projectKey,
      });
      expect(changed).toBe(1);
      const globalStats = computeNavmarkStats(mDb, null, { days: 30 });
      expect(globalStats.verification.staleInterceptsInWindow).toBe(1);
      const apiStats = computeNavmarkStats(mDb, null, { days: 30, projectKey: mp1.projectKey });
      expect(apiStats.verification.staleInterceptsInWindow).toBe(1);
      const webStats = computeNavmarkStats(mDb, null, { days: 30, projectKey: mp2.projectKey });
      expect(webStats.verification.staleInterceptsInWindow).toBe(0);
    } finally {
      mDb.close();
    }
  });
});
