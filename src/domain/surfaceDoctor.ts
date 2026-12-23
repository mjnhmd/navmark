/**
 * Static diagnostics for local AI coding-agent integration surfaces (`surfaceDoctor.ts`).
 *
 * Verifies:
 * 1. Paired `<!-- navmark:agent:begin/end -->` markers and byte/char budgets on always-on files.
 * 2. Skill YAML frontmatter (`name: navmark`, non-empty `description:`) and trigger mention.
 * 3. Optional user-level `hooks.json` schema validity.
 * 4. Managed repository zero-intrusion invariant (0 managed repos polluted with NavMark blocks).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Db } from '../db/index.js';
import {
  AGENT_ADAPTER_REGISTRY,
  ANTIGRAVITY_HOOK_EVENTS,
  CODEX_HOOK_EVENTS,
} from '../hooks/agentAdapters.js';
import { stripJsoncCommentsAndTrailingCommas } from '../hooks/jsonc.js';
import { AGENT_BLOCK_BEGIN, AGENT_BLOCK_END } from './agentInstructions.js';
import {
  agentHome,
  agentTargets,
  connectAgents,
  SUPPORTED_AGENTS,
  type SupportedAgent,
} from './agentIntegration.js';
import { inspectAgentConnectors } from './systemSettings.js';

export interface SurfaceDoctorSpec {
  name: SupportedAgent;
  alwaysOnMaxChars: number;
  hardTruncateBytes: number | null;
  hooksPathRel: string | null;
  hookEvents: ReadonlySet<string>;
}

export const SURFACE_SPECS: Record<SupportedAgent, SurfaceDoctorSpec> = Object.fromEntries(
  SUPPORTED_AGENTS.map((id) => {
    const adapter = AGENT_ADAPTER_REGISTRY[id];
    return [
      id,
      {
        name: id,
        alwaysOnMaxChars: adapter.alwaysOnMaxChars,
        hardTruncateBytes: adapter.hardTruncateBytes,
        hooksPathRel: adapter.hooksPathRel,
        hookEvents: adapter.hookEvents,
      },
    ];
  }),
) as Record<SupportedAgent, SurfaceDoctorSpec>;

export interface SurfaceCheckIssue {
  agent: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface SurfaceDoctorReport {
  ok: boolean;
  checkedAgents: string[];
  currentAgents: string[];
  issues: SurfaceCheckIssue[];
  redlineClean: boolean;
  summary: string;
}

export function validateHooksJsonContent(
  fileLabel: string,
  rawJson: string,
  validEvents: ReadonlySet<string> = CODEX_HOOK_EVENTS,
): string[] {
  const errs: string[] = [];
  let doc: unknown;
  try {
    doc = JSON.parse(rawJson);
  } catch (exc) {
    errs.push(
      `${fileLabel} is not valid JSON: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return errs;
  }
  const hooks =
    doc && typeof doc === 'object' && !Array.isArray(doc)
      ? (doc as Record<string, unknown>).hooks
      : null;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    errs.push(`${fileLabel} is missing top-level {"hooks": {"<Event>": [...]}} object`);
    return errs;
  }
  for (const [event, entries] of Object.entries(hooks as Record<string, unknown>)) {
    if (!validEvents.has(event)) {
      errs.push(`${fileLabel}: unknown hook event "${event}"`);
      continue;
    }
    if (!Array.isArray(entries)) {
      errs.push(`${fileLabel}: ${event} must map to an array of matchers`);
      continue;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i] as Record<string, unknown> | null;
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) {
        errs.push(`${fileLabel}: ${event}[${i}] is missing hooks array`);
        continue;
      }
      for (const h of entry.hooks as Array<Record<string, unknown>>) {
        if (!h || typeof h !== 'object' || h.type !== 'command') {
          errs.push(`${fileLabel}: ${event}[${i}] hook type must be "command"`);
        } else if (!String(h.command ?? '').trim()) {
          errs.push(`${fileLabel}: ${event}[${i}] hook command cannot be empty`);
        }
      }
    }
  }
  return errs;
}

/**
 * Validate a shared host settings file (`~/.claude/settings.json`, `~/.gemini/settings.json`)
 * that may contain JSONC comments and may legitimately omit the optional `hooks` key.
 */
export function validateOptionalSettingsHooksJsonContent(
  fileLabel: string,
  rawJson: string,
  validEvents: ReadonlySet<string>,
): string[] {
  if (!rawJson.trim()) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(stripJsoncCommentsAndTrailingCommas(rawJson));
  } catch (exc) {
    return [
      `${fileLabel} is not valid JSON/JSONC: ${exc instanceof Error ? exc.message : String(exc)}`,
    ];
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return [`${fileLabel} root must be a JSON object`];
  }
  const obj = doc as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, 'hooks') || obj.hooks === undefined) {
    return [];
  }
  return validateHooksJsonContent(fileLabel, JSON.stringify({ hooks: obj.hooks }), validEvents);
}

export function validateAntigravityHooksJsonContent(
  fileLabel: string,
  rawJson: string,
  validEvents: ReadonlySet<string> = ANTIGRAVITY_HOOK_EVENTS,
): string[] {
  const errs: string[] = [];
  if (!rawJson.trim()) return errs;
  let doc: unknown;
  try {
    doc = JSON.parse(rawJson);
  } catch (exc) {
    errs.push(
      `${fileLabel} is not valid JSON: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return errs;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    errs.push(`${fileLabel} root must be a JSON object mapping hook names to event configs`);
    return errs;
  }
  const flatEvents = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
  const groupedEvents = new Set(['PreToolUse', 'PostToolUse']);
  for (const [hookName, cfg] of Object.entries(doc as Record<string, unknown>)) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      errs.push(`${fileLabel}: hook "${hookName}" must map to an object`);
      continue;
    }
    for (const [event, entries] of Object.entries(cfg as Record<string, unknown>)) {
      if (event === 'enabled') continue;
      if (!validEvents.has(event)) {
        errs.push(`${fileLabel}: "${hookName}" has unknown Antigravity hook event "${event}"`);
        continue;
      }
      if (!Array.isArray(entries)) {
        errs.push(`${fileLabel}: "${hookName}".${event} must be an array`);
        continue;
      }
      if (flatEvents.has(event)) {
        for (let i = 0; i < entries.length; i += 1) {
          const h = entries[i] as Record<string, unknown> | null;
          if (!h || typeof h !== 'object' || !String(h.command ?? '').trim()) {
            errs.push(`${fileLabel}: "${hookName}".${event}[${i}] command cannot be empty`);
          }
        }
      } else if (groupedEvents.has(event)) {
        for (let i = 0; i < entries.length; i += 1) {
          const g = entries[i] as Record<string, unknown> | null;
          if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) {
            errs.push(`${fileLabel}: "${hookName}".${event}[${i}] is missing hooks array`);
            continue;
          }
          for (const h of g.hooks as Array<Record<string, unknown>>) {
            if (!h || typeof h !== 'object' || !String(h.command ?? '').trim()) {
              errs.push(`${fileLabel}: "${hookName}".${event}[${i}] hook command cannot be empty`);
            }
          }
        }
      }
    }
  }
  return errs;
}

export function validateSkillFrontmatterAndTrigger(params: {
  skillPathLabel: string;
  expectedDirName: string;
  skillContent: string;
  alwaysOnContent: string;
}): string[] {
  const errs: string[] = [];
  const head = params.skillContent.slice(0, 800);
  if (!head.startsWith('---\n') && !head.startsWith('---\r\n')) {
    errs.push(`${params.skillPathLabel} is missing YAML frontmatter`);
    return errs;
  }
  if (!/^description:\s*\S/m.test(head)) {
    errs.push(`${params.skillPathLabel} frontmatter is missing non-empty description:`);
  }
  const mName = /^name:\s*(\S+)\s*$/m.exec(head);
  if (mName && mName[1] !== params.expectedDirName) {
    errs.push(
      `${params.skillPathLabel} frontmatter name "${mName[1]}" does not match directory "${params.expectedDirName}"`,
    );
  }
  if (!new RegExp(`\\b${params.expectedDirName}\\b`, 'i').test(params.alwaysOnContent)) {
    errs.push(
      `Skill "${params.expectedDirName}" is not referenced in always-on instructions`,
    );
  }
  return errs;
}

export function runAgentSurfaceDoctor(
  options: {
    db?: Db | null;
    home?: string;
    homeDir?: string;
    agents?: SupportedAgent[];
  } = {},
): SurfaceDoctorReport {
  const home = options.home ?? options.homeDir ?? agentHome();
  const names: readonly SupportedAgent[] = options.agents?.length
    ? options.agents
    : SUPPORTED_AGENTS;
  const installedTargets = agentTargets(home, names).filter((t) => t.installed);
  const dryConnections = connectAgents(installedTargets, { dryRun: true });
  const connectorByAgent = new Map(
    inspectAgentConnectors(home, { resolveEnv: false }).map((entry) => [entry.id, entry]),
  );

  const issues: SurfaceCheckIssue[] = [];
  const checkedAgents: string[] = [];
  const currentAgents: string[] = [];

  for (const conn of dryConnections) {
    const spec = SURFACE_SPECS[conn.name];
    const alwaysOnText = existsSync(conn.agentsPath) ? readFileSync(conn.agentsPath, 'utf8') : '';
    const hasBegin = alwaysOnText.includes(AGENT_BLOCK_BEGIN);
    const hasEnd = alwaysOnText.includes(AGENT_BLOCK_END);
    const connector = connectorByAgent.get(conn.name);
    const zeroPromptConnected = connector?.connected === true;

    checkedAgents.push(conn.name);
    if (connector?.installChannel === 'both' && connector.nativePluginHealthy) {
      issues.push({
        agent: conn.name,
        severity: 'warning',
        message: `${conn.name} has both native plugin and direct config installed (duplicate hook risk); run \`navmark connect --uninstall --agents ${conn.name}\` to clean direct config`,
      });
    } else if (connector?.installChannel === 'both' && !connector.nativePluginHealthy) {
      issues.push({
        agent: conn.name,
        severity: 'warning',
        message: `${conn.name} native plugin is broken (${connector.nativePluginReason ?? 'missing prebuilt entrypoints'}), currently falling back to direct config; repair or remove the broken native plugin (keep direct config active until native plugin is healthy)`,
      });
    } else if (connector?.installChannel === 'native_plugin' && !connector.nativePluginHealthy) {
      issues.push({
        agent: conn.name,
        severity: 'error',
        message: `${conn.name} native plugin is broken (${connector.nativePluginReason ?? 'missing prebuilt entrypoints'}); reinstall the plugin or run \`navmark connect --agents ${conn.name}\``,
      });
    }

    if (
      (conn.current || (zeroPromptConnected && !hasBegin && !hasEnd)) &&
      !(connector?.installChannel === 'native_plugin' && !connector.nativePluginHealthy)
    ) {
      currentAgents.push(conn.name);
    } else if (hasBegin || hasEnd) {
      issues.push({
        agent: conn.name,
        severity: 'warning',
        message: `${conn.name} NavMark protocol block is outdated (run \`navmark connect --with-instructions\` or \`navmark connect --uninstall\`)`,
      });
    } else if (!(connector?.installChannel === 'native_plugin' && !connector.nativePluginHealthy)) {
      issues.push({
        agent: conn.name,
        severity: 'warning',
        message: `${conn.name} is not connected to NavMark MCP/hooks (run \`navmark connect --agents ${conn.name}\`)`,
      });
    }

    if (hasBegin !== hasEnd) {
      issues.push({
        agent: conn.name,
        severity: 'error',
        message: `${conn.agentsPath} has unpaired NavMark block markers`,
      });
    }
    if (spec) {
      const byteLen = Buffer.byteLength(alwaysOnText, 'utf8');
      if (spec.hardTruncateBytes !== null && byteLen > spec.hardTruncateBytes) {
        issues.push({
          agent: conn.name,
          severity: 'error',
          message: `${conn.agentsPath} is ${byteLen} bytes, exceeding ${spec.hardTruncateBytes} byte truncation limit`,
        });
      } else if (alwaysOnText.length > spec.alwaysOnMaxChars) {
        issues.push({
          agent: conn.name,
          severity: 'warning',
          message: `${conn.agentsPath} is ${alwaysOnText.length} chars (recommended <= ${spec.alwaysOnMaxChars})`,
        });
      }

      if (spec.hooksPathRel) {
        const hooksPath = join(home, spec.hooksPathRel);
        if (existsSync(hooksPath)) {
          for (const err of validateHooksJsonContent(
            hooksPath,
            readFileSync(hooksPath, 'utf8'),
            spec.hookEvents,
          )) {
            issues.push({ agent: conn.name, severity: 'error', message: err });
          }
        }
      } else if (conn.name === 'antigravity') {
        const agyHooksPath = AGENT_ADAPTER_REGISTRY.antigravity.hooksConfigPath(home);
        if (agyHooksPath && existsSync(agyHooksPath)) {
          for (const err of validateAntigravityHooksJsonContent(
            agyHooksPath,
            readFileSync(agyHooksPath, 'utf8'),
            spec.hookEvents,
          )) {
            issues.push({ agent: conn.name, severity: 'error', message: err });
          }
        }
      } else if (conn.name === 'claude-code' || conn.name === 'gemini-cli') {
        const settingsHooksPath = AGENT_ADAPTER_REGISTRY[conn.name].hooksConfigPath(home);
        if (settingsHooksPath && existsSync(settingsHooksPath)) {
          for (const err of validateOptionalSettingsHooksJsonContent(
            settingsHooksPath,
            readFileSync(settingsHooksPath, 'utf8'),
            spec.hookEvents,
          )) {
            issues.push({ agent: conn.name, severity: 'error', message: err });
          }
        }
      }
    }

    if (conn.skillPath && existsSync(conn.skillPath)) {
      for (const err of validateSkillFrontmatterAndTrigger({
        skillPathLabel: conn.skillPath,
        expectedDirName: 'navmark',
        skillContent: readFileSync(conn.skillPath, 'utf8'),
        alwaysOnContent: alwaysOnText,
      })) {
        issues.push({ agent: conn.name, severity: 'error', message: err });
      }
    }
  }

  let redlineClean = true;
  if (options.db) {
    try {
      const checkouts = options.db
        .prepare<{ path: string }>(
          "SELECT COALESCE(local_path, path) AS path FROM checkout WHERE device_id IS NULL AND kind = 'clone' LIMIT 120",
        )
        .all();
      for (const row of checkouts) {
        if (!row.path || !existsSync(row.path)) continue;
        for (const candidate of ['CLAUDE.md', 'AGENTS.md']) {
          const f = join(row.path, candidate);
          if (!existsSync(f)) continue;
          try {
            const txt = readFileSync(f, 'utf8');
            if (txt.includes(AGENT_BLOCK_BEGIN)) {
              redlineClean = false;
              issues.push({
                agent: 'redline',
                severity: 'error',
                message: `Managed repository file contains NavMark block (violates zero-intrusion boundary): ${f}`,
              });
            }
          } catch {
            // ignore unreadable
          }
        }
      }
    } catch {
      // ignore minimal test db
    }
  }

  const hasError = issues.some((i) => i.severity === 'error');
  const ok =
    !hasError &&
    redlineClean &&
    (checkedAgents.length === 0 || currentAgents.length === checkedAgents.length);
  const summary =
    checkedAgents.length === 0
      ? 'No local agent directories detected'
      : [
          checkedAgents
            .map((n) => `${n}:${currentAgents.includes(n) ? 'current' : 'outdated'}`)
            .join(' · '),
          redlineClean ? 'repo-redline:clean' : 'repo-redline:violated',
          issues.length > 0 ? `${issues.length} issue(s)` : 'all-checks-green',
        ].join(' | ');

  return {
    ok,
    checkedAgents,
    currentAgents,
    issues,
    redlineClean,
    summary,
  };
}
