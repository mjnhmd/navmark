/**
 * Non-destructive MCP + Native Lifecycle Hook Connector (`navmark connect` / `disconnect`).
 *
 * Strictly respects `NAVMARK_AGENT_HOME` (`agentHomeDir()`) so test suites and sandboxed runs
 * NEVER touch the developer's real `~/.claude`, `~/.codex`, `~/.cursor`, or `~/.codeium`.
 *
 * Zero-Prompt Design:
 * - Installs zero lines into `CLAUDE.md` or `AGENTS.md` by default!
 * - Configures native MCP servers + `dist/hook-entry.mjs` lifecycle hooks:
 *   1) Claude Code: `~/.claude/settings.json` (`SessionStart`, `UserPromptSubmit`, `PostToolUse`,
 *      `PostToolUseFailure`, `Stop`) + `~/.claude.json` (`mcpServers.navmark`).
 *   2) Codex CLI: `~/.codex/config.toml` (`[features] hooks = true` + `[mcp_servers.navmark]`) +
 *      `~/.codex/hooks.json` (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`; Codex does
 *      not support `PostToolUseFailure`).
 *   3) Cursor & Windsurf: `~/.cursor/mcp.json` & `~/.codeium/windsurf/mcp_config.json`.
 *   4) Optional Chained Git Hooks (`--git`): idempotently appends `# navmark:hook:begin...end`
 *      in `post-commit` & `pre-push`, preserving existing Husky/Lefthook scripts.
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { PROJECT_ROOT } from '../db/index.js';
import { agentHomeDir, installationHome } from '../domain/installation.js';
import {
  AGENT_ADAPTER_REGISTRY,
  CONNECTABLE_AGENTS,
  type ConnectableAgent,
  type InstallChannel,
} from './agentAdapters.js';
import { readJsoncObjectStrict } from './jsonc.js';

export { CONNECTABLE_AGENTS, type ConnectableAgent, type InstallChannel };

export const GIT_HOOK_BEGIN = '# navmark:hook:begin';
export const GIT_HOOK_END = '# navmark:hook:end';
const NAVMARK_HOOK_MARKER = 'hook-entry.mjs';

export interface AgentHookInstallEntry {
  target: ConnectableAgent;
  detected: boolean;
  mcpConfigPath: string;
  hooksConfigPath: string | null;
  action: 'configured' | 'unchanged' | 'removed' | 'would-configure' | 'would-remove' | 'skipped';
  installChannel?: InstallChannel;
  nativePluginHealthy?: boolean;
  notice?: string;
}

export interface GitHookInstallEntry {
  hookName: 'post-commit' | 'pre-push';
  path: string;
  action: 'configured' | 'unchanged' | 'removed' | 'would-configure' | 'would-remove';
}

export interface ConnectAgentsOptions {
  targets?: readonly ConnectableAgent[];
  onlyDetected?: boolean;
  agentHome?: string;
  navmarkHome?: string;
  hookScriptPath?: string;
  cliEntryPath?: string;
  nodeExecutable?: string;
  gitRepoDir?: string;
  strictPrePush?: boolean;
  dryRun?: boolean;
}

export interface ConnectAgentsSummary {
  agentHome: string;
  hookScriptPath: string;
  cliEntryPath: string;
  agents: AgentHookInstallEntry[];
  gitHooks: GitHookInstallEntry[];
}

function shellSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

export function defaultHookScriptPath(): string {
  return resolve(PROJECT_ROOT, 'dist', 'hook-entry.mjs');
}

export function defaultCliEntryPath(): string {
  return resolve(PROJECT_ROOT, 'dist', 'cli', 'main.js');
}

function readJsonObject(filePath: string): Record<string, unknown> {
  return readJsoncObjectStrict(filePath);
}

function writeFileAtomic(filePath: string, content: string, mode = 0o600): boolean {
  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
  if (existing === content) return false;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    chmodSync(tmp, mode);
  } catch {
    // ignore Windows chmod differences
  }
  renameSync(tmp, filePath);
  return true;
}

function isNavmarkHookGroup(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const hooks = (entry as { hooks?: unknown }).hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some(
    (h) =>
      h &&
      typeof h === 'object' &&
      typeof (h as { command?: unknown }).command === 'string' &&
      String((h as { command: string }).command).includes(NAVMARK_HOOK_MARKER),
  );
}

function buildHookCommand(nodeExec: string, hookScript: string, eventName: string, navHome?: string): string {
  const envPrefix = navHome ? `NAVMARK_HOME=${shellSingleQuote(navHome)} ` : '';
  return `${envPrefix}${shellSingleQuote(nodeExec)} ${shellSingleQuote(hookScript)} ${eventName}`;
}

function mergeEventHookGroups(
  existingHooksObj: Record<string, unknown>,
  spec: Record<string, { matcher?: string; command: string }>,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [eventName, list] of Object.entries(existingHooksObj)) {
    if (!Array.isArray(list)) {
      next[eventName] = list;
      continue;
    }
    const filtered = list.filter((item) => !isNavmarkHookGroup(item));
    // Preserve pre-existing user entries (including user-created empty arrays),
    // but drop event keys that only existed for obsolete NavMark hooks.
    if (filtered.length > 0 || list.length === 0) {
      next[eventName] = filtered;
    }
  }
  for (const [eventName, def] of Object.entries(spec)) {
    const prevList = Array.isArray(next[eventName]) ? (next[eventName] as unknown[]) : [];
    const cleaned = prevList.filter((item) => !isNavmarkHookGroup(item));
    cleaned.push({
      ...(def.matcher !== undefined ? { matcher: def.matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: def.command,
        },
      ],
    });
    next[eventName] = cleaned;
  }
  return next;
}

function stripEventHookGroups(existingHooksObj: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [eventName, list] of Object.entries(existingHooksObj)) {
    if (!Array.isArray(list)) {
      next[eventName] = list;
      continue;
    }
    const filtered = list.filter((item) => !isNavmarkHookGroup(item));
    if (filtered.length > 0) {
      next[eventName] = filtered;
    }
  }
  return next;
}

function isAntigravityNavmarkHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const obj = entry as Record<string, unknown>;
  for (const ev of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
    const handlers = obj[ev];
    if (!Array.isArray(handlers)) continue;
    for (const h of handlers) {
      if (
        h &&
        typeof h === 'object' &&
        typeof (h as { command?: unknown }).command === 'string' &&
        String((h as { command: string }).command).includes(NAVMARK_HOOK_MARKER)
      ) {
        return true;
      }
    }
  }
  for (const ev of ['PreToolUse', 'PostToolUse']) {
    const groups = obj[ev];
    if (!Array.isArray(groups)) continue;
    if (groups.some((g) => isNavmarkHookGroup(g))) return true;
  }
  return false;
}

function buildAntigravityNavmarkHookBlock(
  nodeExec: string,
  hookScript: string,
  navHome?: string,
): Record<string, unknown> {
  return {
    SessionStart: [
      {
        type: 'command',
        command: buildHookCommand(nodeExec, hookScript, 'AntigravitySessionStart', navHome),
        timeout: 10,
      },
    ],
    PreInvocation: [
      {
        type: 'command',
        command: buildHookCommand(nodeExec, hookScript, 'AntigravityPreInvocation', navHome),
        timeout: 10,
      },
    ],
    PostToolUse: [
      {
        matcher:
          'run_command|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|read_file|view_file|grep_search|find_by_name|list_dir',
        hooks: [
          {
            type: 'command',
            command: buildHookCommand(nodeExec, hookScript, 'AntigravityPostToolUse', navHome),
            timeout: 10,
          },
        ],
      },
    ],
    Stop: [
      {
        type: 'command',
        command: buildHookCommand(nodeExec, hookScript, 'AntigravityStop', navHome),
        timeout: 10,
      },
    ],
  };
}

function buildMcpServerRecord(nodeExec: string, cliEntry: string, navHome?: string): Record<string, unknown> {
  return {
    command: nodeExec,
    args: [cliEntry, 'mcp'],
    ...(navHome ? { env: { NAVMARK_HOME: navHome } } : {}),
  };
}

const CODEX_TOML_BEGIN = '# --- navmark:begin ---';
const CODEX_TOML_END = '# --- navmark:end ---';

function upsertCodexToml(
  existingToml: string,
  nodeExec: string,
  cliEntry: string,
  navHome?: string,
): string {
  const stripped = removeCodexTomlBlock(existingToml).replace(/\r\n/g, '\n');
  const trimmedStripped = stripped.trimEnd();
  const lines = trimmedStripped ? trimmedStripped.split('\n') : [];
  let inFeatures = false;
  let hasFeaturesTable = false;
  let hasHooksTrueInFeatures = false;
  let featuresHeaderIdx = -1;
  let hooksLineIdxInFeatures = -1;

  let bracketDepth = 0;
  let braceDepth = 0;
  let multilineDelim: '"""' | "'''" | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const atTopLevel = multilineDelim === null && bracketDepth === 0 && braceDepth === 0;

    if (atTopLevel) {
      if (/^\s*\[features\]\s*(?:#.*)?$/.test(line)) {
        inFeatures = true;
        hasFeaturesTable = true;
        if (featuresHeaderIdx === -1) featuresHeaderIdx = i;
      } else if (/^\s*\[\[?[^\]\n]+\]\]?\s*(?:#.*)?$/.test(line)) {
        inFeatures = false;
      } else if (inFeatures) {
        const m = /^\s*hooks\s*=\s*(true|false)\b\s*(?:#.*)?$/.exec(line);
        if (m) {
          if (m[1] === 'true') {
            hasHooksTrueInFeatures = true;
          } else if (hooksLineIdxInFeatures === -1) {
            hooksLineIdxInFeatures = i;
          }
        }
      }
    }

    // Advance TOML string / bracket / brace state across the line
    let inBasic = false;
    let inLiteral = false;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j]!;
      if (multilineDelim === '"""') {
        if (line.startsWith('"""', j)) {
          multilineDelim = null;
          j += 2;
        } else if (ch === '\\') {
          j += 1;
        }
        continue;
      }
      if (multilineDelim === "'''") {
        if (line.startsWith("'''", j)) {
          multilineDelim = null;
          j += 2;
        }
        continue;
      }
      if (inBasic) {
        if (ch === '\\') {
          j += 1;
        } else if (ch === '"') {
          inBasic = false;
        }
        continue;
      }
      if (inLiteral) {
        if (ch === "'") {
          inLiteral = false;
        }
        continue;
      }
      if (ch === '#') break;
      if (line.startsWith('"""', j)) {
        multilineDelim = '"""';
        j += 2;
      } else if (line.startsWith("'''", j)) {
        multilineDelim = "'''";
        j += 2;
      } else if (ch === '"') {
        inBasic = true;
      } else if (ch === "'") {
        inLiteral = true;
      } else if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
  }

  if (hasFeaturesTable && !hasHooksTrueInFeatures) {
    if (hooksLineIdxInFeatures !== -1) {
      lines[hooksLineIdxInFeatures] = 'hooks = true';
    } else if (featuresHeaderIdx !== -1) {
      lines.splice(featuresHeaderIdx + 1, 0, 'hooks = true');
    }
  }

  const updated = trimmedStripped ? lines.join('\n') : '';

  const blockLines = [
    CODEX_TOML_BEGIN,
    ...(!hasFeaturesTable ? ['[features]', 'hooks = true', ''] : []),
    '[mcp_servers.navmark]',
    `command = ${JSON.stringify(nodeExec)}`,
    `args = [${JSON.stringify(cliEntry)}, "mcp"]`,
    ...(navHome
      ? ['', '[mcp_servers.navmark.env]', `NAVMARK_HOME = ${JSON.stringify(navHome)}`]
      : []),
    CODEX_TOML_END,
  ];

  const sep = updated.length > 0 ? '\n\n' : '';
  return `${updated}${sep}${blockLines.join('\n')}\n`;
}

function removeCodexTomlBlock(existingToml: string): string {
  const begin = existingToml.indexOf(CODEX_TOML_BEGIN);
  const end = existingToml.indexOf(CODEX_TOML_END);
  if (begin === -1 || end === -1 || end < begin) return existingToml;
  const before = existingToml.slice(0, begin).trimEnd();
  const after = existingToml.slice(end + CODEX_TOML_END.length).trimStart();
  if (!before && !after) return '';
  if (!after) return `${before}\n`;
  if (!before) return after;
  return `${before}\n\n${after}`;
}

function resolveGitHooksDir(repoDir: string): string {
  try {
    const out = execFileSync(
      'git',
      ['-C', repoDir, '--no-optional-locks', 'rev-parse', '--git-path', 'hooks'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 },
    ).trim();
    if (out) return resolve(repoDir, out);
  } catch {
    // fallback below
  }
  return join(resolve(repoDir), '.git', 'hooks');
}

function applyGitHookBlock(existing: string, blockBody: string): string {
  const wrapped = `${GIT_HOOK_BEGIN}\n${blockBody.trim()}\n${GIT_HOOK_END}\n`;
  if (!existing.trim()) {
    return `#!/bin/sh\n${wrapped}`;
  }
  const b = existing.indexOf(GIT_HOOK_BEGIN);
  const e = existing.indexOf(GIT_HOOK_END);
  if (b !== -1 && e !== -1 && e > b) {
    return `${existing.slice(0, b)}${wrapped.trimEnd()}${existing.slice(e + GIT_HOOK_END.length)}`;
  }
  return `${existing.trimEnd()}\n\n${wrapped}`;
}

function stripGitHookBlock(existing: string): string {
  const b = existing.indexOf(GIT_HOOK_BEGIN);
  const e = existing.indexOf(GIT_HOOK_END);
  if (b === -1 || e === -1 || e < b) return existing;
  const next = `${existing.slice(0, b).trimEnd()}\n${existing.slice(e + GIT_HOOK_END.length).trimStart()}`.trim();
  if (next === '#!/bin/sh' || next === '#!/usr/bin/env sh') return '';
  return `${next}\n`;
}

export function connectAgentHooks(options: ConnectAgentsOptions = {}): ConnectAgentsSummary {
  const aHome = options.agentHome ? resolve(options.agentHome) : agentHomeDir();
  const navHome = options.navmarkHome
    ? resolve(options.navmarkHome)
    : process.env.NAVMARK_HOME?.trim()
      ? installationHome()
      : undefined;
  const hookScriptPath = options.hookScriptPath ? resolve(options.hookScriptPath) : defaultHookScriptPath();
  const cliEntryPath = options.cliEntryPath ? resolve(options.cliEntryPath) : defaultCliEntryPath();
  const nodeExec = options.nodeExecutable ?? process.execPath;
  const dryRun = options.dryRun === true;
  const targets = options.targets?.length ? [...options.targets] : [...CONNECTABLE_AGENTS];

  const agents: AgentHookInstallEntry[] = [];

  for (const target of targets) {
    const adapter = AGENT_ADAPTER_REGISTRY[target];
    const nativeDetection = adapter.detectNativePlugin(aHome);

    if (target === 'claude-code') {
      const settingsPath = adapter.hooksConfigPath(aHome)!;
      const claudeMcpPath = adapter.mcpConfigPath(aHome);
      const detected = adapter.isDetected(aHome);
      if (nativeDetection.healthy) {
        agents.push({
          target,
          detected,
          mcpConfigPath: claudeMcpPath,
          hooksConfigPath: settingsPath,
          action: 'skipped',
          installChannel: 'native_plugin',
          nativePluginHealthy: true,
          notice: 'Managed by healthy native NavMark plugin; skipping direct config writes.',
        });
        continue;
      }
      if (options.onlyDetected && !detected) {
        agents.push({
          target,
          detected,
          mcpConfigPath: claudeMcpPath,
          hooksConfigPath: settingsPath,
          action: 'skipped',
          installChannel: nativeDetection.installed ? 'native_plugin' : 'none',
          nativePluginHealthy: false,
        });
        continue;
      }

      const prevSettings = readJsonObject(settingsPath);
      const prevHooks =
        prevSettings.hooks && typeof prevSettings.hooks === 'object' && !Array.isArray(prevSettings.hooks)
          ? (prevSettings.hooks as Record<string, unknown>)
          : {};
      const nextHooks = mergeEventHookGroups(prevHooks, {
        SessionStart: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'SessionStart', navHome),
        },
        UserPromptSubmit: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'UserPromptSubmit', navHome),
        },
        PostToolUse: {
          matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|LS|mcp__context-mode__ctx_execute',
          command: buildHookCommand(nodeExec, hookScriptPath, 'PostToolUse', navHome),
        },
        PostToolUseFailure: {
          matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit',
          command: buildHookCommand(nodeExec, hookScriptPath, 'PostToolUseFailure', navHome),
        },
        PreCompact: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'PreCompact', navHome),
        },
        Stop: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'Stop', navHome),
        },
        SessionEnd: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'SessionEnd', navHome),
        },
      });
      const nextSettingsText = `${JSON.stringify({ ...prevSettings, hooks: nextHooks }, null, 2)}\n`;

      const prevMcpRoot = readJsonObject(claudeMcpPath);
      const prevServers =
        prevMcpRoot.mcpServers && typeof prevMcpRoot.mcpServers === 'object' && !Array.isArray(prevMcpRoot.mcpServers)
          ? (prevMcpRoot.mcpServers as Record<string, unknown>)
          : {};
      const nextMcpText = `${JSON.stringify(
        {
          ...prevMcpRoot,
          mcpServers: {
            ...prevServers,
            navmark: buildMcpServerRecord(nodeExec, cliEntryPath, navHome),
          },
        },
        null,
        2,
      )}\n`;

      const settingsDiff = (existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null) !== nextSettingsText;
      const mcpDiff = (existsSync(claudeMcpPath) ? readFileSync(claudeMcpPath, 'utf8') : null) !== nextMcpText;
      const changed = settingsDiff || mcpDiff;

      if (!dryRun && changed) {
        writeFileAtomic(settingsPath, nextSettingsText, 0o600);
        writeFileAtomic(claudeMcpPath, nextMcpText, 0o600);
      }
      agents.push({
        target,
        detected,
        mcpConfigPath: claudeMcpPath,
        hooksConfigPath: settingsPath,
        action: changed ? (dryRun ? 'would-configure' : 'configured') : 'unchanged',
        installChannel: nativeDetection.installed ? 'both' : 'direct_config',
        nativePluginHealthy: nativeDetection.healthy,
        ...(nativeDetection.installed && !nativeDetection.healthy && nativeDetection.reason
          ? { notice: nativeDetection.reason }
          : {}),
      });
    } else if (target === 'codex') {
      const tomlPath = adapter.mcpConfigPath(aHome);
      const hooksJsonPath = adapter.hooksConfigPath(aHome)!;
      const detected = adapter.isDetected(aHome);
      if (nativeDetection.healthy) {
        agents.push({
          target,
          detected,
          mcpConfigPath: tomlPath,
          hooksConfigPath: hooksJsonPath,
          action: 'skipped',
          installChannel: 'native_plugin',
          nativePluginHealthy: true,
          notice:
            'Managed by healthy native Codex plugin; skipping direct config writes. Run `/hooks` once inside Codex CLI to approve local hook execution.',
        });
        continue;
      }
      if (options.onlyDetected && !detected) {
        agents.push({
          target,
          detected,
          mcpConfigPath: tomlPath,
          hooksConfigPath: hooksJsonPath,
          action: 'skipped',
          installChannel: nativeDetection.installed ? 'native_plugin' : 'none',
          nativePluginHealthy: false,
        });
        continue;
      }

      const prevToml = existsSync(tomlPath) ? readFileSync(tomlPath, 'utf8') : '';
      const nextToml = upsertCodexToml(prevToml, nodeExec, cliEntryPath, navHome);

      const prevHooksDoc = readJsonObject(hooksJsonPath);
      const prevHooks =
        prevHooksDoc.hooks && typeof prevHooksDoc.hooks === 'object' && !Array.isArray(prevHooksDoc.hooks)
          ? (prevHooksDoc.hooks as Record<string, unknown>)
          : {};
      const nextHooks = mergeEventHookGroups(prevHooks, {
        SessionStart: {
          matcher: 'startup|resume|clear|compact',
          command: buildHookCommand(nodeExec, hookScriptPath, 'SessionStart', navHome),
        },
        UserPromptSubmit: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'UserPromptSubmit', navHome),
        },
        PostToolUse: {
          matcher: 'Bash|Edit|Write|apply_patch|exec_command|Read|Grep|Glob|LS|mcp__context-mode__ctx_execute',
          command: buildHookCommand(nodeExec, hookScriptPath, 'PostToolUse', navHome),
        },
        PreCompact: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'PreCompact', navHome),
        },
        Stop: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'Stop', navHome),
        },
        SessionEnd: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'SessionEnd', navHome),
        },
      });
      const nextHooksText = `${JSON.stringify({ ...prevHooksDoc, hooks: nextHooks }, null, 2)}\n`;

      const tomlDiff = prevToml !== nextToml;
      const hooksDiff = (existsSync(hooksJsonPath) ? readFileSync(hooksJsonPath, 'utf8') : null) !== nextHooksText;
      const changed = tomlDiff || hooksDiff;

      if (!dryRun && changed) {
        writeFileAtomic(tomlPath, nextToml, 0o600);
        writeFileAtomic(hooksJsonPath, nextHooksText, 0o600);
      }
      agents.push({
        target,
        detected,
        mcpConfigPath: tomlPath,
        hooksConfigPath: hooksJsonPath,
        action: changed ? (dryRun ? 'would-configure' : 'configured') : 'unchanged',
        installChannel: nativeDetection.installed ? 'both' : 'direct_config',
        nativePluginHealthy: nativeDetection.healthy,
        notice: 'Run `/hooks` once inside interactive Codex CLI to approve local hook execution.',
      });
    } else if (target === 'gemini-cli') {
      const settingsPath = adapter.mcpConfigPath(aHome);
      const detected = adapter.isDetected(aHome);
      if (nativeDetection.healthy) {
        agents.push({
          target,
          detected,
          mcpConfigPath: settingsPath,
          hooksConfigPath: settingsPath,
          action: 'skipped',
          installChannel: 'native_plugin',
          nativePluginHealthy: true,
          notice: 'Managed by healthy native Gemini CLI extension; skipping direct config writes.',
        });
        continue;
      }
      if (options.onlyDetected && !detected) {
        agents.push({
          target,
          detected,
          mcpConfigPath: settingsPath,
          hooksConfigPath: settingsPath,
          action: 'skipped',
          installChannel: nativeDetection.installed ? 'native_plugin' : 'none',
          nativePluginHealthy: false,
        });
        continue;
      }

      const prevDoc = readJsonObject(settingsPath);
      const prevServers =
        prevDoc.mcpServers && typeof prevDoc.mcpServers === 'object' && !Array.isArray(prevDoc.mcpServers)
          ? (prevDoc.mcpServers as Record<string, unknown>)
          : {};
      const prevHooks =
        prevDoc.hooks && typeof prevDoc.hooks === 'object' && !Array.isArray(prevDoc.hooks)
          ? (prevDoc.hooks as Record<string, unknown>)
          : {};
      const nextHooks = mergeEventHookGroups(prevHooks, {
        SessionStart: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'SessionStart', navHome),
        },
        BeforeAgent: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'BeforeAgent', navHome),
        },
        AfterTool: {
          matcher:
            'run_shell_command|write_file|replace|read_file|grep_search|glob|list_directory|mcp_context-mode_ctx_execute|mcp__context-mode__ctx_execute',
          command: buildHookCommand(nodeExec, hookScriptPath, 'AfterTool', navHome),
        },
        PreCompress: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'PreCompress', navHome),
        },
        AfterAgent: {
          command: buildHookCommand(nodeExec, hookScriptPath, 'AfterAgent', navHome),
        },
      });
      const nextText = `${JSON.stringify(
        {
          ...prevDoc,
          mcpServers: {
            ...prevServers,
            navmark: buildMcpServerRecord(nodeExec, cliEntryPath, navHome),
          },
          hooks: nextHooks,
        },
        null,
        2,
      )}\n`;
      const changed = (existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null) !== nextText;
      if (!dryRun && changed) {
        writeFileAtomic(settingsPath, nextText, 0o600);
      }
      agents.push({
        target,
        detected,
        mcpConfigPath: settingsPath,
        hooksConfigPath: settingsPath,
        action: changed ? (dryRun ? 'would-configure' : 'configured') : 'unchanged',
        installChannel: nativeDetection.installed ? 'both' : 'direct_config',
        nativePluginHealthy: nativeDetection.healthy,
        ...(nativeDetection.installed && !nativeDetection.healthy && nativeDetection.reason
          ? { notice: nativeDetection.reason }
          : {}),
      });
    } else if (target === 'antigravity') {
      const mcpPath = adapter.mcpConfigPath(aHome);
      const hooksPath = adapter.hooksConfigPath(aHome)!;
      const detected = adapter.isDetected(aHome);
      if (options.onlyDetected && !detected) {
        agents.push({
          target,
          detected,
          mcpConfigPath: mcpPath,
          hooksConfigPath: hooksPath,
          action: 'skipped',
          installChannel: 'none',
          nativePluginHealthy: false,
        });
        continue;
      }

      const prevMcpDoc = readJsonObject(mcpPath);
      const prevServers =
        prevMcpDoc.mcpServers &&
        typeof prevMcpDoc.mcpServers === 'object' &&
        !Array.isArray(prevMcpDoc.mcpServers)
          ? (prevMcpDoc.mcpServers as Record<string, unknown>)
          : {};
      const nextMcpText = `${JSON.stringify(
        {
          ...prevMcpDoc,
          mcpServers: {
            ...prevServers,
            navmark: buildMcpServerRecord(nodeExec, cliEntryPath, navHome),
          },
        },
        null,
        2,
      )}\n`;

      const prevHooksDoc = readJsonObject(hooksPath);
      const nextHooksDoc: Record<string, unknown> = {
        ...prevHooksDoc,
        navmark: buildAntigravityNavmarkHookBlock(nodeExec, hookScriptPath, navHome),
      };
      const nextHooksText = `${JSON.stringify(nextHooksDoc, null, 2)}\n`;

      const mcpDiff = (existsSync(mcpPath) ? readFileSync(mcpPath, 'utf8') : null) !== nextMcpText;
      const hooksDiff = (existsSync(hooksPath) ? readFileSync(hooksPath, 'utf8') : null) !== nextHooksText;
      const changed = mcpDiff || hooksDiff;
      if (!dryRun && changed) {
        if (mcpDiff) writeFileAtomic(mcpPath, nextMcpText, 0o600);
        if (hooksDiff) writeFileAtomic(hooksPath, nextHooksText, 0o600);
      }
      agents.push({
        target,
        detected,
        mcpConfigPath: mcpPath,
        hooksConfigPath: hooksPath,
        action: changed ? (dryRun ? 'would-configure' : 'configured') : 'unchanged',
        installChannel: 'direct_config',
        nativePluginHealthy: false,
      });
    } else if (target === 'cursor' || target === 'windsurf') {
      const mcpPath = adapter.mcpConfigPath(aHome);
      const detected = adapter.isDetected(aHome);
      if (options.onlyDetected && !detected) {
        agents.push({
          target,
          detected,
          mcpConfigPath: mcpPath,
          hooksConfigPath: null,
          action: 'skipped',
          installChannel: 'none',
          nativePluginHealthy: false,
        });
        continue;
      }

      const prevDoc = readJsonObject(mcpPath);
      const prevServers =
        prevDoc.mcpServers && typeof prevDoc.mcpServers === 'object' && !Array.isArray(prevDoc.mcpServers)
          ? (prevDoc.mcpServers as Record<string, unknown>)
          : {};
      const nextText = `${JSON.stringify(
        {
          ...prevDoc,
          mcpServers: {
            ...prevServers,
            navmark: buildMcpServerRecord(nodeExec, cliEntryPath, navHome),
          },
        },
        null,
        2,
      )}\n`;
      const changed = (existsSync(mcpPath) ? readFileSync(mcpPath, 'utf8') : null) !== nextText;
      if (!dryRun && changed) {
        writeFileAtomic(mcpPath, nextText, 0o600);
      }
      agents.push({
        target,
        detected,
        mcpConfigPath: mcpPath,
        hooksConfigPath: null,
        action: changed ? (dryRun ? 'would-configure' : 'configured') : 'unchanged',
        installChannel: 'direct_config',
        nativePluginHealthy: false,
      });
    }
  }

  const gitHooks: GitHookInstallEntry[] = [];
  if (options.gitRepoDir) {
    const hooksDir = resolveGitHooksDir(options.gitRepoDir);
    const postCommitPath = join(hooksDir, 'post-commit');
    const prePushPath = join(hooksDir, 'pre-push');

    const postCommitCmd = `${buildHookCommand(nodeExec, hookScriptPath, 'GitPostCommit', navHome)} </dev/null >/dev/null 2>&1 || true`;
    const prevPost = existsSync(postCommitPath) ? readFileSync(postCommitPath, 'utf8') : '';
    const nextPost = applyGitHookBlock(prevPost, postCommitCmd);
    const postChanged = prevPost !== nextPost;
    if (!dryRun && postChanged) {
      writeFileAtomic(postCommitPath, nextPost, 0o755);
    }
    gitHooks.push({
      hookName: 'post-commit',
      path: postCommitPath,
      action: postChanged ? (dryRun ? 'would-configure' : 'configured') : 'unchanged',
    });

    const strictFlag = options.strictPrePush ? '--strict' : '--advisory';
    const prePushBody = options.strictPrePush
      ? `${shellSingleQuote(nodeExec)} ${shellSingleQuote(cliEntryPath)} doctor --check-stale-push ${strictFlag}`
      : `${shellSingleQuote(nodeExec)} ${shellSingleQuote(cliEntryPath)} doctor --check-stale-push ${strictFlag} || true`;
    const prevPrePush = existsSync(prePushPath) ? readFileSync(prePushPath, 'utf8') : '';
    const nextPrePush = applyGitHookBlock(prevPrePush, prePushBody);
    const prePushChanged = prevPrePush !== nextPrePush;
    if (!dryRun && prePushChanged) {
      writeFileAtomic(prePushPath, nextPrePush, 0o755);
    }
    gitHooks.push({
      hookName: 'pre-push',
      path: prePushPath,
      action: prePushChanged ? (dryRun ? 'would-configure' : 'configured') : 'unchanged',
    });
  }

  return {
    agentHome: aHome,
    hookScriptPath,
    cliEntryPath,
    agents,
    gitHooks,
  };
}

export function disconnectAgentHooks(
  options: Omit<ConnectAgentsOptions, 'onlyDetected' | 'strictPrePush'> = {},
): ConnectAgentsSummary {
  const aHome = options.agentHome ? resolve(options.agentHome) : agentHomeDir();
  const hookScriptPath = options.hookScriptPath ? resolve(options.hookScriptPath) : defaultHookScriptPath();
  const cliEntryPath = options.cliEntryPath ? resolve(options.cliEntryPath) : defaultCliEntryPath();
  const dryRun = options.dryRun === true;
  const targets = options.targets?.length ? [...options.targets] : [...CONNECTABLE_AGENTS];

  const agents: AgentHookInstallEntry[] = [];

  for (const target of targets) {
    if (target === 'claude-code') {
      const settingsPath = join(aHome, '.claude', 'settings.json');
      const claudeMcpPath = join(aHome, '.claude.json');
      let changed = false;

      if (existsSync(settingsPath)) {
        const doc = readJsonObject(settingsPath);
        if (doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks)) {
          const stripped = stripEventHookGroups(doc.hooks as Record<string, unknown>);
          const nextDoc = { ...doc };
          if (Object.keys(stripped).length > 0) nextDoc.hooks = stripped;
          else delete nextDoc.hooks;
          const nextText = `${JSON.stringify(nextDoc, null, 2)}\n`;
          if (readFileSync(settingsPath, 'utf8') !== nextText) {
            changed = true;
            if (!dryRun) writeFileAtomic(settingsPath, nextText, 0o600);
          }
        }
      }

      if (existsSync(claudeMcpPath)) {
        const doc = readJsonObject(claudeMcpPath);
        if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) {
          const servers = { ...(doc.mcpServers as Record<string, unknown>) };
          if ('navmark' in servers) {
            delete servers.navmark;
            changed = true;
            if (!dryRun) {
              writeFileAtomic(claudeMcpPath, `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`, 0o600);
            }
          }
        }
      }

      agents.push({
        target,
        detected: existsSync(join(aHome, '.claude')),
        mcpConfigPath: claudeMcpPath,
        hooksConfigPath: settingsPath,
        action: changed ? (dryRun ? 'would-remove' : 'removed') : 'unchanged',
      });
    } else if (target === 'codex') {
      const tomlPath = join(aHome, '.codex', 'config.toml');
      const hooksJsonPath = join(aHome, '.codex', 'hooks.json');
      let changed = false;

      if (existsSync(tomlPath)) {
        const prev = readFileSync(tomlPath, 'utf8');
        const next = removeCodexTomlBlock(prev);
        if (prev !== next) {
          changed = true;
          if (!dryRun) writeFileAtomic(tomlPath, next, 0o600);
        }
      }
      if (existsSync(hooksJsonPath)) {
        const doc = readJsonObject(hooksJsonPath);
        if (doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks)) {
          const stripped = stripEventHookGroups(doc.hooks as Record<string, unknown>);
          const nextText = `${JSON.stringify({ ...doc, hooks: stripped }, null, 2)}\n`;
          if (readFileSync(hooksJsonPath, 'utf8') !== nextText) {
            changed = true;
            if (!dryRun) writeFileAtomic(hooksJsonPath, nextText, 0o600);
          }
        }
      }

      agents.push({
        target,
        detected: existsSync(join(aHome, '.codex')),
        mcpConfigPath: tomlPath,
        hooksConfigPath: hooksJsonPath,
        action: changed ? (dryRun ? 'would-remove' : 'removed') : 'unchanged',
      });
    } else if (target === 'gemini-cli') {
      const settingsPath = join(aHome, '.gemini', 'settings.json');
      let changed = false;
      if (existsSync(settingsPath)) {
        const doc = readJsonObject(settingsPath);
        const nextDoc: Record<string, unknown> = { ...doc };
        if (doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks)) {
          const stripped = stripEventHookGroups(doc.hooks as Record<string, unknown>);
          if (Object.keys(stripped).length > 0) nextDoc.hooks = stripped;
          else delete nextDoc.hooks;
        }
        if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) {
          const servers = { ...(doc.mcpServers as Record<string, unknown>) };
          if ('navmark' in servers) {
            delete servers.navmark;
            nextDoc.mcpServers = servers;
          }
        }
        const nextText = `${JSON.stringify(nextDoc, null, 2)}\n`;
        if (readFileSync(settingsPath, 'utf8') !== nextText) {
          changed = true;
          if (!dryRun) writeFileAtomic(settingsPath, nextText, 0o600);
        }
      }
      agents.push({
        target,
        detected: existsSync(join(aHome, '.gemini')),
        mcpConfigPath: settingsPath,
        hooksConfigPath: settingsPath,
        action: changed ? (dryRun ? 'would-remove' : 'removed') : 'unchanged',
      });
    } else if (target === 'antigravity') {
      const adapter = AGENT_ADAPTER_REGISTRY.antigravity;
      const mcpPath = adapter.mcpConfigPath(aHome);
      const hooksPath = adapter.hooksConfigPath(aHome)!;
      let changed = false;

      if (existsSync(mcpPath)) {
        const doc = readJsonObject(mcpPath);
        if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) {
          const servers = { ...(doc.mcpServers as Record<string, unknown>) };
          if ('navmark' in servers) {
            delete servers.navmark;
            changed = true;
            if (!dryRun) {
              writeFileAtomic(mcpPath, `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`, 0o600);
            }
          }
        }
      }

      if (existsSync(hooksPath)) {
        const doc = readJsonObject(hooksPath);
        const nextDoc: Record<string, unknown> = { ...doc };
        let hooksChanged = false;
        for (const [key, val] of Object.entries(doc)) {
          if (key === 'navmark' || isAntigravityNavmarkHookEntry(val)) {
            delete nextDoc[key];
            hooksChanged = true;
          }
        }
        if (hooksChanged) {
          changed = true;
          if (!dryRun) {
            writeFileAtomic(hooksPath, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
          }
        }
      }

      agents.push({
        target,
        detected: adapter.isDetected(aHome),
        mcpConfigPath: mcpPath,
        hooksConfigPath: hooksPath,
        action: changed ? (dryRun ? 'would-remove' : 'removed') : 'unchanged',
      });
    } else if (target === 'cursor' || target === 'windsurf') {
      const mcpPath =
        target === 'cursor'
          ? join(aHome, '.cursor', 'mcp.json')
          : join(aHome, '.codeium', 'windsurf', 'mcp_config.json');
      let changed = false;
      if (existsSync(mcpPath)) {
        const doc = readJsonObject(mcpPath);
        if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) {
          const servers = { ...(doc.mcpServers as Record<string, unknown>) };
          if ('navmark' in servers) {
            delete servers.navmark;
            changed = true;
            if (!dryRun) {
              writeFileAtomic(mcpPath, `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`, 0o600);
            }
          }
        }
      }
      agents.push({
        target,
        detected: existsSync(dirname(mcpPath)),
        mcpConfigPath: mcpPath,
        hooksConfigPath: null,
        action: changed ? (dryRun ? 'would-remove' : 'removed') : 'unchanged',
      });
    }
  }

  const gitHooks: GitHookInstallEntry[] = [];
  if (options.gitRepoDir) {
    const hooksDir = resolveGitHooksDir(options.gitRepoDir);
    for (const hookName of ['post-commit', 'pre-push'] as const) {
      const hookPath = join(hooksDir, hookName);
      let changed = false;
      if (existsSync(hookPath)) {
        const prev = readFileSync(hookPath, 'utf8');
        const next = stripGitHookBlock(prev);
        if (prev !== next) {
          changed = true;
          if (!dryRun) {
            if (!next) unlinkSync(hookPath);
            else writeFileAtomic(hookPath, next, 0o755);
          }
        }
      }
      gitHooks.push({
        hookName,
        path: hookPath,
        action: changed ? (dryRun ? 'would-remove' : 'removed') : 'unchanged',
      });
    }
  }

  return {
    agentHome: aHome,
    hookScriptPath,
    cliEntryPath,
    agents,
    gitHooks,
  };
}

export function inspectAgentHooks(
  options: Omit<ConnectAgentsOptions, 'dryRun'> = {},
): ConnectAgentsSummary {
  return connectAgentHooks({ ...options, dryRun: true });
}
