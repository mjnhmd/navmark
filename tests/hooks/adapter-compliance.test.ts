import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../../src/db/index.js';
import {
  runAgentSurfaceDoctor,
  SURFACE_SPECS,
  validateHooksJsonContent,
  validateOptionalSettingsHooksJsonContent,
} from '../../src/domain/surfaceDoctor.js';
import {
  AGENT_ADAPTER_IDS,
  AGENT_ADAPTER_REGISTRY,
  CLAUDE_HOOK_EVENTS,
  CODEX_HOOK_EVENTS,
  CONNECTABLE_AGENTS,
  connectAgentHooks,
  disconnectAgentHooks,
  GEMINI_HOOK_EVENTS,
} from '../../src/hooks/index.js';

describe('Multi-Harness Adapter Compliance & Surface Doctor Validation', () => {
  let tempDir = '';
  let agentHome = '';
  let navHome = '';
  let prevAgentHome: string | undefined;
  let prevNavHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-adapter-compliance-'));
    agentHome = join(tempDir, 'agent-home');
    navHome = join(tempDir, 'navmark-home');
    mkdirSync(agentHome, { recursive: true });
    mkdirSync(navHome, { recursive: true });
    prevAgentHome = process.env.NAVMARK_AGENT_HOME;
    prevNavHome = process.env.NAVMARK_HOME;
    process.env.NAVMARK_AGENT_HOME = agentHome;
    process.env.NAVMARK_HOME = navHome;
  });

  afterEach(() => {
    if (prevAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = prevAgentHome;
    if (prevNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevNavHome;
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps AGENT_ADAPTER_REGISTRY, CONNECTABLE_AGENTS, and SURFACE_SPECS in exact 1:1 parity', () => {
    expect([...CONNECTABLE_AGENTS]).toEqual([...AGENT_ADAPTER_IDS]);
    expect(Object.keys(AGENT_ADAPTER_REGISTRY).sort()).toEqual([...AGENT_ADAPTER_IDS].sort());
    expect(Object.keys(SURFACE_SPECS).sort()).toEqual([...AGENT_ADAPTER_IDS].sort());
    for (const id of AGENT_ADAPTER_IDS) {
      expect(AGENT_ADAPTER_REGISTRY[id].id).toBe(id);
      expect(SURFACE_SPECS[id].name).toBe(id);
      expect(SURFACE_SPECS[id].hookEvents).toBe(AGENT_ADAPTER_REGISTRY[id].hookEvents);
    }
  });

  it('validates all shipped native plugin hook manifests: valid events only, zero PreToolUse/BeforeTool, and SessionEnd parity', () => {
    // 1. Claude Code native plugin hooks
    const claudeHooksRaw = readFileSync(
      join(PROJECT_ROOT, 'plugins', 'navmark', 'hooks', 'hooks.json'),
      'utf8',
    );
    expect(validateHooksJsonContent('plugins/navmark/hooks/hooks.json', claudeHooksRaw, CLAUDE_HOOK_EVENTS)).toEqual(
      [],
    );
    const claudeDoc = JSON.parse(claudeHooksRaw) as { hooks: Record<string, unknown> };
    expect(claudeDoc.hooks.PreToolUse).toBeUndefined();
    expect(claudeDoc.hooks.SessionEnd).toBeDefined();

    // 2. Codex native plugin manifest hooks
    const codexManifestRaw = readFileSync(
      join(PROJECT_ROOT, '.codex-plugin', 'plugin.json'),
      'utf8',
    );
    expect(validateHooksJsonContent('.codex-plugin/plugin.json', codexManifestRaw, CODEX_HOOK_EVENTS)).toEqual([]);
    const codexDoc = JSON.parse(codexManifestRaw) as { hooks: Record<string, unknown> };
    expect(codexDoc.hooks.PreToolUse).toBeUndefined();
    expect(codexDoc.hooks.PostToolUseFailure).toBeUndefined();
    expect(codexDoc.hooks.SessionEnd).toBeDefined();

    // 3. Gemini CLI extension hooks
    const geminiHooksRaw = readFileSync(join(PROJECT_ROOT, 'hooks', 'hooks.json'), 'utf8');
    expect(validateHooksJsonContent('hooks/hooks.json', geminiHooksRaw, GEMINI_HOOK_EVENTS)).toEqual([]);
    const geminiDoc = JSON.parse(geminiHooksRaw) as { hooks: Record<string, unknown> };
    expect(geminiDoc.hooks.BeforeTool).toBeUndefined();
    expect(geminiDoc.hooks.PreToolUse).toBeUndefined();
  });

  it('validates optional hooks inside Claude Code and Gemini CLI settings.json (including JSONC) and catches invalid events', () => {
    // Missing `hooks` key in settings.json is valid (general settings file)
    expect(
      validateOptionalSettingsHooksJsonContent(
        '~/.claude/settings.json',
        '{ /* comment */ "theme": "dark", }',
        CLAUDE_HOOK_EVENTS,
      ),
    ).toEqual([]);

    // Invalid event name inside ~/.claude/settings.json is caught by Surface Doctor
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    writeFileSync(
      join(agentHome, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          AfterTool: [{ hooks: [{ type: 'command', command: 'echo bad' }] }],
        },
      }),
      'utf8',
    );
    const claudeReport = runAgentSurfaceDoctor({ home: agentHome, agents: ['claude-code'] });
    expect(claudeReport.ok).toBe(false);
    expect(
      claudeReport.issues.some(
        (i) => i.agent === 'claude-code' && i.severity === 'error' && i.message.includes('AfterTool'),
      ),
    ).toBe(true);

    // Invalid event name inside ~/.gemini/settings.json is caught by Surface Doctor
    mkdirSync(join(agentHome, '.gemini'), { recursive: true });
    writeFileSync(
      join(agentHome, '.gemini', 'settings.json'),
      JSON.stringify({
        hooks: {
          PostToolUseFailure: [{ hooks: [{ type: 'command', command: 'echo bad' }] }],
        },
      }),
      'utf8',
    );
    const geminiReport = runAgentSurfaceDoctor({ home: agentHome, agents: ['gemini-cli'] });
    expect(geminiReport.ok).toBe(false);
    expect(
      geminiReport.issues.some(
        (i) => i.agent === 'gemini-cli' && i.severity === 'error' && i.message.includes('PostToolUseFailure'),
      ),
    ).toBe(true);
  });

  it('connect -> idempotent reconnect -> disconnect preserves pre-existing user hooks & MCP servers across all 6 agents', () => {
    // Seed pre-existing user configs for every connectable agent
    mkdirSync(join(agentHome, '.claude'), { recursive: true });
    writeFileSync(
      join(agentHome, '.claude', 'settings.json'),
      JSON.stringify({
        theme: 'dark',
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }],
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(agentHome, '.claude.json'),
      JSON.stringify({ mcpServers: { userMcp: { command: 'node', args: ['user.js'] } } }),
      'utf8',
    );

    mkdirSync(join(agentHome, '.codex'), { recursive: true });
    writeFileSync(join(agentHome, '.codex', 'config.toml'), 'model = "gpt-5"\n', 'utf8');
    writeFileSync(
      join(agentHome, '.codex', 'hooks.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo codex-user-stop' }] }],
        },
      }),
      'utf8',
    );

    mkdirSync(join(agentHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      join(agentHome, '.gemini', 'settings.json'),
      JSON.stringify({
        mcpServers: { userGemini: { command: 'node', args: ['g.js'] } },
      }),
      'utf8',
    );
    writeFileSync(
      join(agentHome, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { userAgy: { command: 'node', args: ['a.js'] } } }),
      'utf8',
    );
    writeFileSync(
      join(agentHome, '.gemini', 'config', 'hooks.json'),
      JSON.stringify({ customHook: { Stop: [{ command: 'echo agy-user-stop' }] } }),
      'utf8',
    );

    mkdirSync(join(agentHome, '.cursor'), { recursive: true });
    writeFileSync(
      join(agentHome, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { userCursor: { command: 'node', args: ['c.js'] } } }),
      'utf8',
    );

    mkdirSync(join(agentHome, '.codeium', 'windsurf'), { recursive: true });
    writeFileSync(
      join(agentHome, '.codeium', 'windsurf', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { userWs: { command: 'node', args: ['w.js'] } } }),
      'utf8',
    );

    // 1. Connect all 6
    const first = connectAgentHooks({ agentHome, navmarkHome: navHome });
    expect(first.agents.every((a) => a.action === 'configured')).toBe(true);

    // Surface Doctor must be 100% clean after connect
    const docAfter = runAgentSurfaceDoctor({ home: agentHome });
    expect(docAfter.ok).toBe(true);
    expect(docAfter.issues).toEqual([]);

    // 2. Second connect must be completely idempotent
    const second = connectAgentHooks({ agentHome, navmarkHome: navHome });
    expect(second.agents.every((a) => a.action === 'unchanged')).toBe(true);

    // 3. Disconnect all 6 -> user entries must remain intact
    const removed = disconnectAgentHooks({ agentHome, navmarkHome: navHome });
    expect(removed.agents.every((a) => a.action === 'removed')).toBe(true);

    const claudeSettings = JSON.parse(
      readFileSync(join(agentHome, '.claude', 'settings.json'), 'utf8'),
    ) as { theme: string; hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } };
    expect(claudeSettings.theme).toBe('dark');
    expect(claudeSettings.hooks.Stop).toHaveLength(1);
    expect(claudeSettings.hooks.Stop[0]?.hooks[0]?.command).toBe('echo user-stop');

    const claudeMcp = JSON.parse(readFileSync(join(agentHome, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(claudeMcp.mcpServers.userMcp).toBeDefined();
    expect(claudeMcp.mcpServers.navmark).toBeUndefined();

    const agyHooks = JSON.parse(
      readFileSync(join(agentHome, '.gemini', 'config', 'hooks.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(agyHooks.customHook).toBeDefined();
    expect(agyHooks.navmark).toBeUndefined();

    const codexToml = readFileSync(join(agentHome, '.codex', 'config.toml'), 'utf8');
    expect(codexToml).toContain('model = "gpt-5"');
    expect(codexToml).not.toContain('navmark');
  });
});
