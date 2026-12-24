/**
 * `navmark connect`: install, inspect, or cleanly uninstall NavMark user-level agent instructions,
 * skills, MCP registrations, and `<50ms` lifecycle hooks (`src/cli/commands/connect.ts`).
 *
 * Strictly honors `NAVMARK_AGENT_HOME` and never modifies files inside managed user repositories.
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { openDb } from '../../db/index.js';
import {
  agentHome,
  agentTargets,
  connectAgents,
  SUPPORTED_AGENTS,
  type SupportedAgent,
} from '../../domain/agentIntegration.js';
import { removeAgentBlock } from '../../domain/agentInstructions.js';
import { configuredDbPath, readInstallation, writeInstallation } from '../../domain/installation.js';
import { runAgentSurfaceDoctor } from '../../domain/surfaceDoctor.js';
import {
  CONNECTABLE_AGENTS,
  connectAgentHooks,
  disconnectAgentHooks,
  parseRequestedAgents,
  type ConnectableAgent,
} from '../../hooks/index.js';
import { getListFlag, getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

export async function runConnectCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const dryRun = hasFlag(parsed, 'dry-run');
  const uninstall =
    hasFlag(parsed, 'uninstall') ||
    hasFlag(parsed, 'disconnect') ||
    parsed.positionals[0] === 'uninstall' ||
    parsed.positionals[0] === 'disconnect';
  const doctorOnly = hasFlag(parsed, 'doctor') || parsed.positionals[0] === 'doctor';
  const withInstructions = hasFlag(parsed, 'with-instructions');
  const onlyDetected = hasFlag(parsed, 'only-detected');
  const installGitHooks = hasFlag(parsed, 'git');
  const strictPrePush = hasFlag(parsed, 'strict');
  const gitRepoDir = installGitHooks
    ? (getStringFlag(parsed, 'repo') ?? process.cwd())
    : undefined;
  const home = agentHome();

  const requested: SupportedAgent[] = parseRequestedAgents(
    getListFlag(parsed, 'agents', 'agent'),
  );

  if (doctorOnly) {
    const dbPath = configuredDbPath();
    const db = existsSync(dbPath) ? openDb(dbPath, { readonly: true }) : null;
    try {
      const report = runAgentSurfaceDoctor({
        db,
        home,
        ...(requested.length > 0 ? { agents: requested } : {}),
      });
      emitOutput(io, jsonMode, report, () =>
        [
          `Agent Surface Doctor: ${report.ok ? 'OK' : 'ATTENTION'}`,
          `  Summary: ${report.summary}`,
          ...(report.issues.length > 0
            ? report.issues.map((i) => `  - [${i.severity}] ${i.agent}: ${i.message}`)
            : ['  - Zero surface or repository-redline issues detected.']),
        ].join('\n'),
      );
      return report.ok ? 0 : 1;
    } finally {
      db?.close();
    }
  }

  const allTargets = agentTargets(
    home,
    requested.length > 0 ? requested : SUPPORTED_AGENTS,
  );

  if (uninstall) {
    const removed: Array<{ name: SupportedAgent; agentsRemoved: boolean; skillRemoved: boolean }> =
      [];
    for (const target of allTargets) {
      let agentsRemoved = false;
      let skillRemoved = false;
      if (existsSync(target.agentsPath)) {
        const before = readFileSync(target.agentsPath, 'utf8');
        const stripped = removeAgentBlock(before);
        if (stripped.removed) {
          agentsRemoved = true;
          if (!dryRun) {
            const tmp = `${target.agentsPath}.${process.pid}.tmp`;
            writeFileSync(tmp, stripped.text, { mode: 0o600 });
            renameSync(tmp, target.agentsPath);
          }
        }
      }
      if (target.skillPath && existsSync(target.skillPath)) {
        skillRemoved = true;
        if (!dryRun) {
          rmSync(target.skillPath, { force: true });
        }
      }
      removed.push({ name: target.name, agentsRemoved, skillRemoved });
    }

    const requestedHooks = requested.filter((a): a is ConnectableAgent =>
      (CONNECTABLE_AGENTS as readonly string[]).includes(a),
    );
    const hookUninstall = disconnectAgentHooks({
      agentHome: home,
      ...(requestedHooks.length > 0 ? { targets: requestedHooks } : {}),
      ...(gitRepoDir ? { gitRepoDir } : {}),
      dryRun,
    });

    emitOutput(
      io,
      jsonMode,
      { dryRun, uninstalled: removed, hooks: hookUninstall },
      () =>
        formatTable(
          ['Agent', 'MCP & Hooks', 'Instructions Block', 'Skill File'],
          hookUninstall.agents.map((h) => {
            const legacy = removed.find((r) => r.name === h.target);
            return [
              h.target,
              h.action,
              legacy?.agentsRemoved ? (dryRun ? 'would-remove' : 'removed') : 'absent',
              legacy?.skillRemoved ? (dryRun ? 'would-remove' : 'removed') : 'absent',
            ];
          }),
        ),
    );
    return 0;
  }

  const requestedHooks = requested.filter((a): a is ConnectableAgent =>
    (CONNECTABLE_AGENTS as readonly string[]).includes(a),
  );
  const hookSummary = connectAgentHooks({
    agentHome: home,
    ...(requestedHooks.length > 0 ? { targets: requestedHooks, onlyDetected } : { onlyDetected }),
    ...(gitRepoDir ? { gitRepoDir, strictPrePush } : {}),
    dryRun,
  });

  // Zero-Prompt default: only touch CLAUDE.md / AGENTS.md when `--with-instructions` is explicitly requested
  const detected = allTargets.filter((t) => t.installed);
  const targetsToConnect =
    requested.length > 0
      ? allTargets
      : detected.length > 0 || onlyDetected
        ? detected
        : agentTargets(home, ['claude-code', 'codex']);
  const results = withInstructions ? connectAgents(targetsToConnect, { dryRun }) : [];

  if (!dryRun && readInstallation().initialized) {
    const activeNames = hookSummary.agents
      .filter((a) => a.action === 'configured' || a.action === 'unchanged')
      .map((a) => a.target);
    writeInstallation({ agents: activeNames });
  }

  emitOutput(
    io,
    jsonMode,
    { dryRun, home, hooks: hookSummary, ...(withInstructions ? { instructions: results } : {}) },
    () =>
      formatTable(
        ['Agent', 'Detected', 'MCP & Hooks Action', 'MCP Config'],
        hookSummary.agents.map((a) => [
          a.target,
          a.detected ? 'yes' : 'no',
          a.action,
          a.mcpConfigPath,
        ]),
      ),
  );
  return 0;
}
