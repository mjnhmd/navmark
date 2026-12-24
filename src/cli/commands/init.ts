/**
 * `navmark init`: `<10s` 4-step Zero-LLM cold-start onboarding (`src/cli/commands/init.ts`).
 *
 * Steps:
 * 1. Configure `~/.navmark/config.json` (`NAVMARK_HOME` respected) & scan local Git repositories +
 *    6-ecosystem cross-repo dependency edges (`fullScan` + `syncProjectDependencies`).
 * 2. Auto-propose deterministic knowledge topics & outlines, cluster workstreams, and populate
 *    `<10ms` fast hook caches (`~/.navmark/cache/projects/*.json`).
 * 3. Stage-A `<2.5s` local session history header scan (`refreshHistory({ fastOnly: true })`,
 *    respecting `NAVMARK_AGENT_HOME`) + FTS5 index of recent transcripts.
 * 4. Connect detected coding agents (`--no-connect` to skip) and optionally verify/launch the
 *    local Web Workbench 2.0 on port `4790` (`--no-serve` / `--no-open` to skip).
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../db/index.js';
import {
  agentHome,
  agentTargets,
  SUPPORTED_AGENTS,
  type SupportedAgent,
} from '../../domain/agentIntegration.js';
import {
  CONNECTABLE_AGENTS,
  connectAgentHooks,
  parseRequestedAgents,
  type ConnectableAgent,
} from '../../hooks/index.js';
import { syncDeterministicWorkstreams } from '../../domain/boardIntelligence.js';
import { refreshHistory } from '../../domain/history.js';
import {
  detectDefaultProjectRoots,
  detectSystemLocale,
  expandTilde,
  readInstallation,
  writeInstallation,
} from '../../domain/installation.js';
import { listProjects, syncFastProjectCache } from '../../domain/projects.js';
import {
  autoProposeTopics,
  listTopics,
  synthesizeDeterministicTopicOutline,
} from '../../domain/topics.js';
import { DEFAULT_HOST, DEFAULT_PORT } from '../../domain/types.js';
import { syncProjectDependencies } from '../../indexer/dependencies.js';
import { fullScan } from '../../indexer/fullScan.js';
import { normalizeLocale } from '../../shared/i18n/index.js';
import {
  flagIsFalse,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  hasFlag,
  type ParsedArgs,
} from '../args.js';
import { emitOutput, type CliIo } from '../output.js';

async function probeServerHealth(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 600);
  try {
    const res = await fetch(`${url}/api/health`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function resolveBackgroundCliSpawn(
  metaUrl: string = import.meta.url,
  argv1: string | undefined = process.argv[1],
  execArgv: readonly string[] = process.execArgv,
): { command: string; argsPrefix: string[] } | null {
  const cleanExecArgv = execArgv.filter((arg) => !arg.startsWith('--inspect'));
  const cleanUrl = metaUrl.split('?')[0] ?? metaUrl;
  const jsPath = resolve(fileURLToPath(new URL('../main.js', metaUrl)));
  if (cleanUrl.endsWith('.js') && existsSync(jsPath)) {
    return { command: process.execPath, argsPrefix: [...cleanExecArgv, jsPath] };
  }
  const tsPath = resolve(fileURLToPath(new URL('../main.ts', metaUrl)));
  if (existsSync(tsPath)) {
    return { command: process.execPath, argsPrefix: [...cleanExecArgv, tsPath] };
  }
  if (existsSync(jsPath)) {
    return { command: process.execPath, argsPrefix: [...cleanExecArgv, jsPath] };
  }
  if (argv1 && existsSync(argv1)) {
    return { command: process.execPath, argsPrefix: [...cleanExecArgv, resolve(argv1)] };
  }
  return null;
}

export async function runInitCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const startedMs = Date.now();
  const jsonMode = hasFlag(parsed, 'json');
  const noConnect = flagIsFalse(parsed, 'connect');
  const noServe = flagIsFalse(parsed, 'serve');
  const noOpen = flagIsFalse(parsed, 'open');
  const existing = readInstallation().config;

  const rawRoots = [
    ...parsed.positionals,
    ...getListFlag(parsed, 'roots', 'root'),
  ];
  const candidateRoots =
    rawRoots.length > 0
      ? rawRoots.map((r) => expandTilde(r))
      : existing?.projectRoots ?? detectDefaultProjectRoots();
  const existingRoots = candidateRoots.filter((r) => existsSync(r));
  const rootsToStore = existingRoots.length > 0 ? existingRoots : candidateRoots;

  const rawLocale = getStringFlag(parsed, 'locale');
  const locale = rawLocale
    ? normalizeLocale(rawLocale)
    : existing?.locale ?? detectSystemLocale();
  const port = getNumberFlag(parsed, 'port') ?? existing?.server.port ?? DEFAULT_PORT;
  const rawHost = getStringFlag(parsed, 'host')?.trim();
  const host = rawHost || existing?.server.host || DEFAULT_HOST;

  const requestedAgents: SupportedAgent[] = parseRequestedAgents(
    getListFlag(parsed, 'agents', 'agent'),
  );
  const detectedTargets = agentTargets(
    agentHome(),
    requestedAgents.length > 0 ? requestedAgents : SUPPORTED_AGENTS,
  );
  const activeAgentNames =
    requestedAgents.length > 0
      ? requestedAgents
      : detectedTargets.filter((t) => t.installed).map((t) => t.name);

  // Step 1: Write installation config & scan Git repositories + cross-repo dependency edges
  const config = writeInstallation({
    locale,
    projectRoots: rootsToStore,
    agents: activeAgentNames,
    server: {
      ...(existing?.server ?? {}),
      host,
      port,
    },
  });

  const db = openDb(config.dbPath);
  try {
    const scanReport =
      existingRoots.length > 0
        ? await fullScan(db, { roots: existingRoots, docs: true, activities: true })
        : { scanned: 0, sources: 0, failures: [], roots: [] };
    const depReport = syncProjectDependencies(db);

    // Step 2: Deterministic knowledge topic outlines, workstreams & <10ms fast hook caches
    const projects = listProjects(db);
    const projectKeys = projects.map((p) => p.projectKey);
    const topicsProposed =
      projectKeys.length > 0
        ? autoProposeTopics(db, projectKeys)
        : { projects: 0, topics: 0, created: 0, errors: [] };

    let outlinesSynthesized = 0;
    for (const pk of projectKeys) {
      for (const topic of listTopics(db, pk)) {
        if (topic.summary) {
          outlinesSynthesized += 1;
        } else if (synthesizeDeterministicTopicOutline(db, topic.id)) {
          outlinesSynthesized += 1;
        }
      }
      syncFastProjectCache(db, pk);
    }
    const workstreams = syncDeterministicWorkstreams(db);

    // Step 3: <2.5s Stage-A local AI session history scan (`history.db` FTS5)
    const historyStats = await refreshHistory({
      fastOnly: true,
      budgetMs: 2_500,
      options: { mainDb: db, historyDbPath: config.historyDbPath, homeDir: agentHome() },
    });

    // Step 4: Connect coding agents (Zero-Prompt MCP + <50ms native hooks) + optional local Web Workbench 2.0 server
    let connectedAgents: string[] = [];
    if (!noConnect) {
      const hookTargets = activeAgentNames.filter((a): a is ConnectableAgent =>
        (CONNECTABLE_AGENTS as readonly string[]).includes(a),
      );
      const hookSummary = connectAgentHooks({
        agentHome: agentHome(),
        ...(hookTargets.length > 0
          ? { targets: hookTargets }
          : { targets: ['claude-code', 'codex'] }),
      });
      connectedAgents = hookSummary.agents
        .filter((a) => a.action === 'configured' || a.action === 'unchanged')
        .map((a) => a.target);
    }

    const probeHost =
      host === '0.0.0.0' || host === '::' || host === '::0' ? DEFAULT_HOST : host;
    const formattedHost =
      probeHost.includes(':') && !probeHost.startsWith('[') ? `[${probeHost}]` : probeHost;
    const serverUrl = `http://${formattedHost}:${port}`;
    let serverRunning = false;
    if (!noServe) {
      serverRunning = await probeServerHealth(serverUrl);
      if (
        !serverRunning &&
        !jsonMode &&
        process.env.NODE_ENV !== 'test' &&
        !process.env.VITEST
      ) {
        try {
          const spawnSpec = resolveBackgroundCliSpawn();
          if (spawnSpec) {
            const child = spawn(
              spawnSpec.command,
              [...spawnSpec.argsPrefix, 'serve', '--host', host, '--port', String(port)],
              {
                detached: true,
                stdio: 'ignore',
                env: { ...process.env },
              },
            );
            child.unref();
            await new Promise((r) => setTimeout(r, 350));
            serverRunning = await probeServerHealth(serverUrl);
          }
        } catch {
          serverRunning = false;
        }
      }

      if (
        serverRunning &&
        !noOpen &&
        !jsonMode &&
        Boolean(process.stdout.isTTY) &&
        process.env.NODE_ENV !== 'test' &&
        !process.env.VITEST
      ) {
        const opener =
          process.platform === 'darwin'
            ? 'open'
            : process.platform === 'win32'
              ? 'cmd'
              : 'xdg-open';
        const args = process.platform === 'win32' ? ['/c', 'start', serverUrl] : [serverUrl];
        try {
          const openProc = spawn(opener, args, { detached: true, stdio: 'ignore' });
          openProc.unref();
        } catch {
          // ignore headless environment
        }
      }
    }

    const elapsedMs = Date.now() - startedMs;
    const summary = {
      ok: true,
      elapsedMs,
      home: readInstallation().home,
      configPath: readInstallation().configPath,
      dbPath: config.dbPath,
      historyDbPath: config.historyDbPath,
      locale: config.locale,
      roots: rootsToStore,
      projectsIndexed: projects.length,
      sourcesIndexed: scanReport.sources,
      dependencyEdges: depReport.applied,
      knowledgeTopics: topicsProposed.topics,
      outlinesSynthesized,
      workstreams: workstreams.length,
      historySessionsIndexed: historyStats.sessionsIndexed,
      historyFilesDiscovered: historyStats.filesDiscovered,
      connectedAgents,
      serverUrl,
      serverRunning,
    };

    emitOutput(io, jsonMode, summary, () =>
      [
        `NavMark initialized in ${(elapsedMs / 1000).toFixed(2)}s (Zero-LLM deterministic cold-start)`,
        `  Home           : ${summary.home}`,
        `  Repositories   : ${summary.projectsIndexed} indexed (${summary.dependencyEdges} cross-repo edges, ${summary.sourcesIndexed} docs/commits)`,
        `  Knowledge      : ${summary.knowledgeTopics} topics (${summary.outlinesSynthesized} deterministic outlines ready)`,
        `  Session History: ${summary.historySessionsIndexed} local transcripts indexed (${summary.historyFilesDiscovered} discovered)`,
        `  Agents         : ${connectedAgents.length > 0 ? connectedAgents.join(', ') : noConnect ? 'skipped (--no-connect)' : 'none detected'}`,
        `  Web Workbench  : ${serverUrl}${serverRunning ? ' (listening)' : noServe ? ' (skipped --no-serve)' : ' (run `navmark serve` to start)'}`,
      ].join('\n'),
    );
    return 0;
  } finally {
    db.close();
  }
}
