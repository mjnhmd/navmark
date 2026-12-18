/**
 * System-wide health & capability report (`getSystemStatus`, `publicSystemStatus`).
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

import { defaultHistoryDbPath, readMeta, type Db } from '../db/index.js';
import {
  agentTargets,
  connectAgents,
  type SupportedAgent,
} from './agentIntegration.js';
import { inspectAiKeyMetadata, type AiKeyMetadata } from './aiProvider.js';
import {
  agentHomeDir,
  readInstallation,
  type InstallationConfig,
  type InstallationView,
} from './installation.js';
import { getStatusReport } from './status.js';
import {
  buildAutopilotRuntimeMeta,
  computeSuggestedWorkspaceRoots,
  inspectAgentConnectors,
  inspectWorkspaceRoots,
  type AgentConnectorStatus,
  type AutopilotRuntimeMeta,
  type SuggestedWorkspaceRoot,
  type WorkspaceRootSummary,
} from './systemSettings.js';
import { listTopics } from './topics.js';

export interface SystemCapability {
  state: 'ready' | 'attention' | 'disabled' | 'unknown';
  label: string;
  detail: string;
}

export interface SystemStatus {
  installation: InstallationView;
  database: {
    path: string | null;
    driver?: 'better-sqlite3' | 'node:sqlite';
    exists: boolean;
    schemaVersion: number;
    projects: number;
    items: number;
    sources: number;
    lastIndexAt: string | null;
  };
  capabilities: {
    collect: SystemCapability;
    knowledge: SystemCapability;
    history: SystemCapability;
    ai: SystemCapability;
    scheduler: SystemCapability;
    agents: SystemCapability;
  };
  counts: {
    summariesPending: number;
    summariesFailed: number;
    digestsPending: number;
    digestsFailed: number;
    topicsNeedingCompile: number;
  };
  warnings: string[];
  aiKey?: AiKeyMetadata;
  agentConnectors?: AgentConnectorStatus[];
  workspaceRoots?: WorkspaceRootSummary[];
  suggestedRoots?: SuggestedWorkspaceRoot[];
  autopilot?: AutopilotRuntimeMeta;
}

export function publicSystemStatus(status: SystemStatus): SystemStatus {
  const redacted: SystemStatus = {
    ...status,
    installation: {
      ...status.installation,
      home: '',
      configPath: '',
      config: null,
    },
    database: { ...status.database, path: null },
    capabilities: {
      ...status.capabilities,
      ai:
        status.capabilities.ai.state === 'disabled'
          ? status.capabilities.ai
          : {
              ...status.capabilities.ai,
              detail: 'Configured; inspect model endpoint and credentials locally',
            },
    },
    aiKey: { hasKey: false, source: 'none' },
    agentConnectors: [],
    workspaceRoots: [],
    suggestedRoots: [],
  };
  delete redacted.autopilot;
  return redacted;
}

function count(db: Db, sql: string, ...args: unknown[]): number {
  return db.prepare<{ n: number }>(sql).get(...args)?.n ?? 0;
}

function aiCapability(config: InstallationConfig | null): SystemCapability {
  if (!config || config.ai.mode === 'disabled') {
    return {
      state: 'disabled',
      label: 'Zero-LLM Mode',
      detail: 'Deterministic indexing, FTS5 search, history, and verification active without remote LLM',
    };
  }
  const tokenOk = !config.ai.tokenFile || existsSync(config.ai.tokenFile);
  if (!config.ai.baseUrl || !config.ai.model || !tokenOk) {
    return {
      state: 'attention',
      label: 'Incomplete Config',
      detail: 'Verify baseUrl, model name, and API key / tokenFile',
    };
  }
  return {
    state: 'ready',
    label: 'Configured',
    detail: `${config.ai.model} · ${config.ai.baseUrl}`,
  };
}

function schedulerCapability(db: Db, config: InstallationConfig | null): SystemCapability {
  if (!config?.schedule.enabled) {
    return {
      state: 'disabled',
      label: 'Disabled',
      detail: 'Manual sync available; scheduled maintenance is disabled',
    };
  }
  try {
    const row = db
      .prepare<{ next_run_at: string; running_id: string | null; failure_count: number }>(
        'SELECT next_run_at, running_id, failure_count FROM scheduler_state WHERE id = 1',
      )
      .get();
    if (!row) {
      return {
        state: 'attention',
        label: `Scheduled ${config.schedule.time}`,
        detail: 'Scheduler state will initialize on server start',
      };
    }
    return {
      state: row.running_id ? 'ready' : row.failure_count > 0 ? 'attention' : 'ready',
      label: row.running_id ? 'Running' : `Next ${row.next_run_at}`,
      detail: `Daily ${config.schedule.time} (${config.schedule.timezone}) · consecutive failures: ${row.failure_count}`,
    };
  } catch {
    return {
      state: 'attention',
      label: `Scheduled ${config.schedule.time}`,
      detail: 'Scheduler table unavailable; restart NavMark server',
    };
  }
}

function agentsCapability(
  config: InstallationConfig | null,
  connectors: readonly AgentConnectorStatus[],
  home: string,
): SystemCapability {
  const connectedMcp = connectors.filter((c) => c.connected);
  if (connectedMcp.length > 0) {
    return {
      state: 'ready',
      label: connectedMcp.map((c) => c.label).join(' / '),
      detail: 'Stdio MCP & <50ms passive hooks active',
    };
  }
  if (!config?.agents.length) {
    return {
      state: 'disabled',
      label: 'None Connected',
      detail: 'Connect Claude Code, Codex, Cursor, or Windsurf in 1 click',
    };
  }
  const targets = agentTargets(home, config.agents as SupportedAgent[]);
  const detected = targets.filter((target) => target.installed);
  if (detected.length === 0) {
    return {
      state: 'attention',
      label: config.agents.join(' / '),
      detail: 'Agent home directories not detected yet',
    };
  }
  const results = connectAgents(detected, { dryRun: true });
  const stale = results.filter((row) => !row.current);
  return stale.length
    ? {
        state: 'attention',
        label: `${detected.length - stale.length}/${detected.length} up-to-date`,
        detail: `Click Connect to wire MCP & hooks: ${stale.map((row) => row.name).join(' / ')}`,
      }
    : {
        state: 'ready',
        label: detected.map((row) => row.name).join(' / '),
        detail: 'Agent protocol block and skill are current',
      };
}

const TOPICS_NEEDING_COMPILE_TTL_MS = 15_000;
const topicsNeedingCompileCache = new Map<
  string,
  { watermark: string; atMs: number; count: number }
>();

function countTopicsNeedingCompileCached(db: Db, dbPath: string | null): number {
  const isTest = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  const cacheKey = dbPath ?? ':memory:';
  const watermarkRow = db
    .prepare<{ w: string }>(
      `SELECT COALESCE((SELECT MAX(updated_at) FROM knowledge_topic), '') || '|' ||
              COALESCE((SELECT COUNT(*) FROM knowledge_topic), 0) || '|' ||
              COALESCE((SELECT MAX(observed_at) FROM source), '') AS w`,
    )
    .get();
  const watermark = watermarkRow?.w ?? '';
  const now = Date.now();
  if (!isTest) {
    const cached = topicsNeedingCompileCache.get(cacheKey);
    if (
      cached &&
      cached.watermark === watermark &&
      now - cached.atMs < TOPICS_NEEDING_COMPILE_TTL_MS
    ) {
      return cached.count;
    }
  }
  const topicProjects = db
    .prepare<{ project_key: string }>(
      'SELECT DISTINCT p.project_key FROM knowledge_topic t JOIN project p ON p.id = t.project_id',
    )
    .all();
  const count = topicProjects.reduce(
    (total, project) =>
      total +
      listTopics(db, project.project_key).filter((topic) => topic.needsCompile).length,
    0,
  );
  if (!isTest) {
    topicsNeedingCompileCache.set(cacheKey, { watermark, atMs: now, count });
  }
  return count;
}

export function getSystemStatus(db: Db, home = homedir()): SystemStatus {
  const report = getStatusReport(db);
  const installation = readInstallation(home);
  const config = installation.config;
  const dbPath = report.dbPath;
  const dbExists = Boolean(dbPath && dbPath !== ':memory:' && existsSync(dbPath));
  const pendingSummaries = count(
    db,
    "SELECT COUNT(*) AS n FROM summary_job WHERE state = 'pending'",
  );
  const failedSummaries = count(
    db,
    "SELECT COUNT(*) AS n FROM summary_job WHERE state = 'failed'",
  );
  const pendingDigests = count(
    db,
    "SELECT COUNT(*) AS n FROM doc_digest WHERE state = 'pending'",
  );
  const failedDigests = count(
    db,
    "SELECT COUNT(*) AS n FROM doc_digest WHERE state = 'failed'",
  );
  const topicsNeedingCompile = countTopicsNeedingCompileCached(db, dbPath);
  const failedCollects = report.collect.filter((entry) => entry.state === 'failed').length;
  const historyDbExists = existsSync(defaultHistoryDbPath());

  const resolvedAgentHome = agentHomeDir(home);
  const agentConnectors = inspectAgentConnectors(home);
  const aiKey = inspectAiKeyMetadata(config?.ai, home);
  const configuredRoots = config?.projectRoots ?? [];
  const workspaceRoots = inspectWorkspaceRoots(db, configuredRoots, home);
  const suggestedRoots = computeSuggestedWorkspaceRoots(configuredRoots, resolvedAgentHome);
  const autopilot = buildAutopilotRuntimeMeta(home);

  const capabilities: SystemStatus['capabilities'] = {
    collect:
      failedCollects > 0
        ? {
            state: 'attention',
            label: `${failedCollects} failed`,
            detail: 'Inspect project list or sync report for failing checkouts',
          }
        : report.lastIndexAt
          ? { state: 'ready', label: 'Indexed', detail: report.lastIndexAt }
          : {
              state: 'attention',
              label: 'Not Indexed',
              detail: 'Run `navmark sync` to scan configured project roots',
            },
    knowledge:
      pendingSummaries + pendingDigests + topicsNeedingCompile > 0
        ? {
            state: 'attention',
            label: 'Queued',
            detail: `${pendingSummaries} summaries / ${pendingDigests} digests / ${topicsNeedingCompile} topics`,
          }
        : failedSummaries + failedDigests > 0
          ? {
              state: 'attention',
              label: 'Idle with Past Failures',
              detail: `${failedSummaries} summaries / ${failedDigests} digests failed previously`,
            }
          : {
              state: 'ready',
              label: 'Up-to-Date',
              detail: 'Deterministic FTS5 chunks and topic outlines ready',
            },
    history: {
      state: 'ready',
      label: 'Built-in FTS5 Engine',
      detail: historyDbExists
        ? 'Local transcript index initialized (`history.db`)'
        : 'Ready (indexes `~/.claude` & `~/.codex` incrementally on first query or `navmark history refresh`)',
    },
    ai: aiCapability(config),
    scheduler: schedulerCapability(db, config),
    agents: agentsCapability(config, agentConnectors, resolvedAgentHome),
  };

  const warnings: string[] = [];
  if (!installation.initialized) {
    warnings.push('NavMark setup has not been saved yet; run `navmark setup` to configure project roots');
  }
  if (
    config &&
    config.projectRoots.length > 0 &&
    !config.projectRoots.some((root) => existsSync(root))
  ) {
    warnings.push('None of the configured projectRoots currently exist on disk');
  }
  if (!dbExists && dbPath !== ':memory:') {
    warnings.push('Database file has not been materialized on disk yet');
  }
  if (report.collect.some((entry) => entry.error)) {
    warnings.push('One or more repository collection targets reported errors');
  }

  return {
    installation,
    database: {
      path: dbPath,
      driver: db.driverKind,
      exists: dbExists,
      schemaVersion: Number(readMeta(db, 'schema_version') ?? report.schemaVersion),
      projects: report.projects,
      items: report.items,
      sources: count(db, 'SELECT COUNT(*) AS n FROM source'),
      lastIndexAt: report.lastIndexAt,
    },
    capabilities,
    counts: {
      summariesPending: pendingSummaries,
      summariesFailed: failedSummaries,
      digestsPending: pendingDigests,
      digestsFailed: failedDigests,
      topicsNeedingCompile,
    },
    warnings,
    aiKey,
    agentConnectors,
    workspaceRoots,
    suggestedRoots,
    autopilot,
  };
}
