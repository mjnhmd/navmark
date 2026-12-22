/**
 * Table-Driven Multi-Agent Adapter Registry (`src/hooks/agentAdapters.ts`).
 *
 * Single source of truth for all supported AI coding agents:
 * `claude-code`, `codex`, `gemini-cli`, `antigravity`, `cursor`, `windsurf`.
 *
 * Derives `SUPPORTED_AGENTS`, `CONNECTABLE_AGENTS`, surface doctor specs,
 * config paths, and real native-plugin health detection (never reports PASS
 * unless the native plugin is registered, enabled, AND its executable entrypoints
 * exist on disk).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ValidationError } from '../domain/errors.js';
import type { LocalizedText } from '../shared/types.js';
import { readJsoncObjectSafe } from './jsonc.js';

export const AGENT_ADAPTER_IDS = [
  'claude-code',
  'codex',
  'gemini-cli',
  'antigravity',
  'cursor',
  'windsurf',
] as const;

export type AgentAdapterId = (typeof AGENT_ADAPTER_IDS)[number];

export const SUPPORTED_AGENTS = AGENT_ADAPTER_IDS;
export type SupportedAgent = AgentAdapterId;

export const CONNECTABLE_AGENTS = AGENT_ADAPTER_IDS;
export type ConnectableAgent = AgentAdapterId;

export type InstallChannel = 'native_plugin' | 'direct_config' | 'both' | 'none';

export interface NativePluginDetection {
  installed: boolean;
  healthy: boolean;
  installPath: string | null;
  reason?: string;
}

export interface AgentAdapterSpec {
  id: AgentAdapterId;
  label: string;
  hooksSupported: boolean;
  nativePluginSupported: boolean;
  alwaysOnMaxChars: number;
  hardTruncateBytes: number | null;
  hooksPathRel: string | null;
  hookEvents: ReadonlySet<string>;
  mechanism: LocalizedText;
  detectPaths: (agentHome: string) => string[];
  isDetected: (agentHome: string) => boolean;
  agentsInstructionPath: (agentHome: string) => string;
  skillPath: (agentHome: string) => string | null;
  mcpConfigPath: (agentHome: string) => string;
  hooksConfigPath: (agentHome: string) => string | null;
  detectNativePlugin: (agentHome: string) => NativePluginDetection;
}

export const CODEX_HOOK_EVENTS = new Set<string>([
  'PreModelRequest',
  'PostModelRequest',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PreCompact',
  'PostCompact',
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'Interrupt',
]);

export const CLAUDE_HOOK_EVENTS = new Set<string>([
  ...CODEX_HOOK_EVENTS,
  'PostToolUseFailure',
  'Notification',
]);

export const GEMINI_HOOK_EVENTS = new Set<string>([
  'SessionStart',
  'SessionEnd',
  'BeforeAgent',
  'AfterAgent',
  'BeforeModel',
  'AfterModel',
  'BeforeToolSelection',
  'BeforeTool',
  'AfterTool',
  'PreCompress',
  'Notification',
]);

export const ANTIGRAVITY_HOOK_EVENTS = new Set<string>([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]);

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  return readJsoncObjectSafe(filePath);
}

function normalizeDirPath(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return norm || '/';
}

function matchesGeminiOverridePattern(pattern: string, targetPath: string, baseCwd: string): boolean {
  const raw = pattern.trim().replace(/\\/g, '/');
  if (!raw) return false;
  if (raw === '*' || raw === '/*' || raw === '**') return true;

  const isWin = process.platform === 'win32';
  const eqPath = (a: string, b: string) =>
    isWin ? a.toLowerCase() === b.toLowerCase() : a === b;
  const isSameOrUnder = (child: string, parentDir: string) => {
    const p = normalizeDirPath(parentDir);
    if (p === '/') return true;
    const c = normalizeDirPath(child);
    if (eqPath(c, p)) return true;
    return isWin
      ? c.toLowerCase().startsWith(`${p.toLowerCase()}/`)
      : c.startsWith(`${p}/`);
  };

  // Directory wildcard suffix `dir/*` or `dir/**`
  if (raw.endsWith('/*') || raw.endsWith('/**')) {
    const prefix = raw.replace(/\/\*+$/, '');
    const resolvedPrefix =
      prefix.startsWith('/') || /^[A-Za-z]:\//.test(prefix)
        ? normalizeDirPath(prefix)
        : normalizeDirPath(resolve(baseCwd, prefix));
    return isSameOrUnder(targetPath, resolvedPrefix);
  }

  // Literal directory or trailing-slash path (no glob `*`): handle both absolute & relative paths
  if (!raw.includes('*')) {
    const resolvedPat =
      raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)
        ? normalizeDirPath(resolve(raw))
        : normalizeDirPath(resolve(baseCwd, raw));
    return isSameOrUnder(targetPath, resolvedPat);
  }

  // General glob pattern: normalize trailing slash before regex match
  const trimmed = raw.replace(/\/+$/, '');
  const escaped = trimmed
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  try {
    const rx = new RegExp(`^${escaped}$`, isWin ? 'i' : '');
    return rx.test(targetPath);
  } catch {
    return false;
  }
}

function isGeminiExtensionDisabledByOverrides(
  overrides: readonly unknown[],
  cwd: string = process.cwd(),
): boolean {
  const targetPath = normalizeDirPath(resolve(cwd));
  let enabled = true;
  for (const item of overrides) {
    if (typeof item !== 'string') continue;
    const rule = item.trim();
    if (!rule) continue;
    const isNeg = rule.startsWith('!');
    const pattern = isNeg ? rule.slice(1).trim() : rule;
    if (matchesGeminiOverridePattern(pattern, targetPath, cwd)) {
      enabled = !isNeg;
    }
  }
  return !enabled;
}

function checkBundledEntrypoints(baseDir: string): { ok: boolean; missing: string[] } {
  const candidates = [
    join(baseDir, 'dist'),
    join(baseDir, 'plugins', 'navmark', 'dist'),
  ];
  for (const distDir of candidates) {
    const hookFile = join(distDir, 'hook-entry.mjs');
    const mcpFile = join(distDir, 'mcp-server.mjs');
    if (existsSync(hookFile) && existsSync(mcpFile)) {
      return { ok: true, missing: [] };
    }
  }
  return { ok: false, missing: ['dist/hook-entry.mjs', 'dist/mcp-server.mjs'] };
}

function extractInstallPath(entry: unknown): string | null {
  if (!entry) return null;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const found = extractInstallPath(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    for (const key of ['installPath', 'install_path', 'path', 'root']) {
      if (typeof obj[key] === 'string' && obj[key]!.trim()) {
        return resolve(obj[key]!.trim());
      }
    }
  }
  return null;
}

function detectClaudeNativePlugin(agentHome: string): NativePluginDetection {
  const settings = readJsonRecordSafe(join(agentHome, '.claude', 'settings.json'));
  const enabledMap =
    settings?.enabledPlugins &&
    typeof settings.enabledPlugins === 'object' &&
    !Array.isArray(settings.enabledPlugins)
      ? (settings.enabledPlugins as Record<string, unknown>)
      : null;

  if (enabledMap) {
    for (const [k, v] of Object.entries(enabledMap)) {
      if (/^navmark(@|$)/i.test(k) && v === false) {
        return {
          installed: false,
          healthy: false,
          installPath: null,
          reason: `Native plugin '${k}' is disabled in ~/.claude/settings.json`,
        };
      }
    }
  }

  const installedDoc = readJsonRecordSafe(
    join(agentHome, '.claude', 'plugins', 'installed_plugins.json'),
  );
  const pluginsContainer =
    installedDoc?.plugins &&
    typeof installedDoc.plugins === 'object' &&
    !Array.isArray(installedDoc.plugins)
      ? (installedDoc.plugins as Record<string, unknown>)
      : installedDoc;

  let installPath: string | null = null;
  let foundKey: string | null = null;
  if (pluginsContainer) {
    for (const [key, val] of Object.entries(pluginsContainer)) {
      if (/^navmark(@|$)/i.test(key)) {
        foundKey = key;
        installPath = extractInstallPath(val);
        break;
      }
    }
  }

  if (!foundKey) {
    return { installed: false, healthy: false, installPath: null };
  }

  if (!installPath || !existsSync(installPath)) {
    return {
      installed: true,
      healthy: false,
      installPath,
      reason: `Claude Code plugin '${foundKey}' installPath does not exist on disk`,
    };
  }

  const check = checkBundledEntrypoints(installPath);
  if (!check.ok) {
    return {
      installed: true,
      healthy: false,
      installPath,
      reason: `Claude Code plugin '${foundKey}' is missing prebuilt entrypoints (${check.missing.join(', ')})`,
    };
  }

  return { installed: true, healthy: true, installPath };
}

function detectCodexNativePlugin(agentHome: string): NativePluginDetection {
  const tomlPath = join(agentHome, '.codex', 'config.toml');
  if (existsSync(tomlPath)) {
    try {
      const toml = readFileSync(tomlPath, 'utf8');
      const secMatch = /\[plugins\.navmark\]([\s\S]*?)(?:\n\[|$)/.exec(toml);
      if (secMatch?.[1] && /^\s*enabled\s*=\s*false\b/m.test(secMatch[1])) {
        return {
          installed: false,
          healthy: false,
          installPath: null,
          reason: 'Codex plugin navmark is disabled in ~/.codex/config.toml',
        };
      }
    } catch {
      // ignore
    }
  }

  const installedDoc = readJsonRecordSafe(
    join(agentHome, '.codex', 'plugins', 'installed_plugins.json'),
  );
  const pluginsContainer =
    installedDoc?.plugins &&
    typeof installedDoc.plugins === 'object' &&
    !Array.isArray(installedDoc.plugins)
      ? (installedDoc.plugins as Record<string, unknown>)
      : installedDoc;

  let installPath: string | null = null;
  if (pluginsContainer) {
    for (const [key, val] of Object.entries(pluginsContainer)) {
      if (/^navmark(@|$)/i.test(key)) {
        installPath = extractInstallPath(val);
        break;
      }
    }
  }

  const defaultPluginDir = join(agentHome, '.codex', 'plugins', 'navmark');
  if (!installPath && existsSync(join(defaultPluginDir, '.codex-plugin', 'plugin.json'))) {
    installPath = defaultPluginDir;
  } else if (!installPath && existsSync(join(defaultPluginDir, 'plugin.json'))) {
    installPath = defaultPluginDir;
  }

  if (!installPath) {
    return { installed: false, healthy: false, installPath: null };
  }

  if (!existsSync(installPath)) {
    return {
      installed: true,
      healthy: false,
      installPath,
      reason: 'Codex plugin installPath does not exist on disk',
    };
  }

  const check = checkBundledEntrypoints(installPath);
  if (!check.ok) {
    return {
      installed: true,
      healthy: false,
      installPath,
      reason: `Codex plugin is missing prebuilt entrypoints (${check.missing.join(', ')})`,
    };
  }

  return { installed: true, healthy: true, installPath };
}

function detectGeminiNativePlugin(agentHome: string): NativePluginDetection {
  const extDir = join(agentHome, '.gemini', 'extensions', 'navmark');
  const manifestPath = join(extDir, 'gemini-extension.json');
  if (!existsSync(manifestPath)) {
    return { installed: false, healthy: false, installPath: null };
  }

  const enablement = readJsonRecordSafe(
    join(agentHome, '.gemini', 'extensions', 'extension-enablement.json'),
  );
  if (enablement) {
    const entry = enablement.navmark;
    if (entry === false) {
      return {
        installed: false,
        healthy: false,
        installPath: extDir,
        reason: 'Gemini extension navmark is disabled in extension-enablement.json',
      };
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as { enabled?: unknown; overrides?: unknown };
      if (obj.enabled === false) {
        return {
          installed: false,
          healthy: false,
          installPath: extDir,
          reason: 'Gemini extension navmark is disabled in extension-enablement.json',
        };
      }
      if (Array.isArray(obj.overrides) && isGeminiExtensionDisabledByOverrides(obj.overrides)) {
        return {
          installed: false,
          healthy: false,
          installPath: extDir,
          reason: 'Gemini extension navmark is disabled via overrides in extension-enablement.json',
        };
      }
    }
  }

  const check = checkBundledEntrypoints(extDir);
  if (!check.ok) {
    return {
      installed: true,
      healthy: false,
      installPath: extDir,
      reason: `Gemini extension is missing prebuilt entrypoints (${check.missing.join(', ')})`,
    };
  }

  return { installed: true, healthy: true, installPath: extDir };
}

export const AGENT_ADAPTER_REGISTRY: Readonly<Record<AgentAdapterId, AgentAdapterSpec>> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    hooksSupported: true,
    nativePluginSupported: true,
    alwaysOnMaxChars: 12_000,
    hardTruncateBytes: null,
    hooksPathRel: null,
    hookEvents: CLAUDE_HOOK_EVENTS,
    mechanism: {
      en: 'Stdio MCP + <50ms Hook · 0 lines in CLAUDE.md',
      'zh-CN': 'Stdio MCP + <50ms 被动钩子 · CLAUDE.md 零注入',
    },
    detectPaths: (h) => [join(h, '.claude'), join(h, '.claude.json')],
    isDetected: (h) => existsSync(join(h, '.claude')) || existsSync(join(h, '.claude.json')),
    agentsInstructionPath: (h) => join(h, '.claude', 'CLAUDE.md'),
    skillPath: (h) => join(h, '.claude', 'skills', 'navmark', 'SKILL.md'),
    mcpConfigPath: (h) => join(h, '.claude.json'),
    hooksConfigPath: (h) => join(h, '.claude', 'settings.json'),
    detectNativePlugin: detectClaudeNativePlugin,
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    hooksSupported: true,
    nativePluginSupported: true,
    alwaysOnMaxChars: 8_000,
    hardTruncateBytes: 32_768,
    hooksPathRel: '.codex/hooks.json',
    hookEvents: CODEX_HOOK_EVENTS,
    mechanism: {
      en: 'Stdio MCP + <50ms Hook · 0 lines in AGENTS.md',
      'zh-CN': 'Stdio MCP + <50ms 被动钩子 · AGENTS.md 零注入',
    },
    detectPaths: (h) => [join(h, '.codex')],
    isDetected: (h) => existsSync(join(h, '.codex')),
    agentsInstructionPath: (h) => join(h, '.codex', 'AGENTS.md'),
    skillPath: (h) => join(h, '.codex', 'skills', 'navmark', 'SKILL.md'),
    mcpConfigPath: (h) => join(h, '.codex', 'config.toml'),
    hooksConfigPath: (h) => join(h, '.codex', 'hooks.json'),
    detectNativePlugin: detectCodexNativePlugin,
  },
  'gemini-cli': {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    hooksSupported: true,
    nativePluginSupported: true,
    alwaysOnMaxChars: 12_000,
    hardTruncateBytes: null,
    hooksPathRel: null,
    hookEvents: GEMINI_HOOK_EVENTS,
    mechanism: {
      en: 'Stdio MCP + <50ms Hook (`settings.json` / Extension) · 0 lines in GEMINI.md',
      'zh-CN': 'Stdio MCP + <50ms 被动钩子（`settings.json` / 扩展）· GEMINI.md 零注入',
    },
    detectPaths: (h) => [join(h, '.gemini')],
    isDetected: (h) => existsSync(join(h, '.gemini')),
    agentsInstructionPath: (h) => join(h, '.gemini', 'GEMINI.md'),
    skillPath: () => null,
    mcpConfigPath: (h) => join(h, '.gemini', 'settings.json'),
    hooksConfigPath: (h) => join(h, '.gemini', 'settings.json'),
    detectNativePlugin: detectGeminiNativePlugin,
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    hooksSupported: true,
    nativePluginSupported: false,
    alwaysOnMaxChars: 12_000,
    hardTruncateBytes: null,
    hooksPathRel: null,
    hookEvents: ANTIGRAVITY_HOOK_EVENTS,
    mechanism: {
      en: 'Stdio MCP (`~/.gemini/config/mcp_config.json`) + <50ms Hook (`hooks.json`) · 0 lines in GEMINI.md',
      'zh-CN': 'Stdio MCP（`~/.gemini/config/mcp_config.json`）+ <50ms 被动钩子（`hooks.json`）· GEMINI.md 零注入',
    },
    detectPaths: (h) => [
      join(h, '.gemini', 'config'),
      join(h, '.gemini', 'antigravity-cli'),
      join(h, '.gemini', 'antigravity'),
    ],
    isDetected: (h) =>
      existsSync(join(h, '.gemini', 'config')) ||
      existsSync(join(h, '.gemini', 'antigravity-cli')) ||
      existsSync(join(h, '.gemini', 'antigravity')),
    agentsInstructionPath: (h) => join(h, '.gemini', 'GEMINI.md'),
    skillPath: () => null,
    mcpConfigPath: (h) => join(h, '.gemini', 'config', 'mcp_config.json'),
    hooksConfigPath: (h) => join(h, '.gemini', 'config', 'hooks.json'),
    detectNativePlugin: () => ({ installed: false, healthy: false, installPath: null }),
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    hooksSupported: false,
    nativePluginSupported: false,
    alwaysOnMaxChars: 12_000,
    hardTruncateBytes: null,
    hooksPathRel: null,
    hookEvents: CLAUDE_HOOK_EVENTS,
    mechanism: {
      en: 'Stdio MCP (`mcp.json`) · 0 global rule pollution',
      'zh-CN': 'Stdio MCP (`mcp.json`) · 全局规则零污染',
    },
    detectPaths: (h) => [join(h, '.cursor')],
    isDetected: (h) => existsSync(join(h, '.cursor')),
    agentsInstructionPath: (h) => join(h, '.cursor', 'rules', 'navmark.mdc'),
    skillPath: () => null,
    mcpConfigPath: (h) => join(h, '.cursor', 'mcp.json'),
    hooksConfigPath: () => null,
    detectNativePlugin: () => ({ installed: false, healthy: false, installPath: null }),
  },
  windsurf: {
    id: 'windsurf',
    label: 'Windsurf',
    hooksSupported: false,
    nativePluginSupported: false,
    alwaysOnMaxChars: 12_000,
    hardTruncateBytes: null,
    hooksPathRel: null,
    hookEvents: CLAUDE_HOOK_EVENTS,
    mechanism: {
      en: 'Stdio MCP (`mcp_config.json`) · 0 memory pollution',
      'zh-CN': 'Stdio MCP (`mcp_config.json`) · 全局记忆零污染',
    },
    detectPaths: (h) => [join(h, '.codeium', 'windsurf')],
    isDetected: (h) => existsSync(join(h, '.codeium', 'windsurf')),
    agentsInstructionPath: (h) => join(h, '.codeium', 'windsurf', 'memories', 'global_rules.md'),
    skillPath: () => null,
    mcpConfigPath: (h) => join(h, '.codeium', 'windsurf', 'mcp_config.json'),
    hooksConfigPath: () => null,
    detectNativePlugin: () => ({ installed: false, healthy: false, installPath: null }),
  },
};

export function isAgentAdapterId(value: string): value is AgentAdapterId {
  return (AGENT_ADAPTER_IDS as readonly string[]).includes(value);
}

/**
 * Strictly validate user-supplied `--agents` values. Throws `ValidationError` on any unknown ID
 * instead of silently filtering to empty and falling back to configuring all hosts.
 */
export function parseRequestedAgents(raw: readonly string[]): AgentAdapterId[] {
  const normalized = raw.map((s) => s.trim()).filter(Boolean);
  const invalid = normalized.filter((item) => !isAgentAdapterId(item));
  if (invalid.length > 0) {
    throw new ValidationError(
      `Unknown agent target(s): ${invalid.join(', ')} (supported: ${AGENT_ADAPTER_IDS.join(', ')})`,
    );
  }
  return [...new Set(normalized as AgentAdapterId[])];
}
