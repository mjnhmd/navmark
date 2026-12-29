/**
 * NavMark MCP Tool & Resource Surface (6 Core Tools + 4 Resources, `<1,800 tokens` total schema).
 *
 * Tools:
 * 1. `navmark_context`: Token-budgeted unified retrieval (items + topics + rules + local history + Runmark freshness)
 * 2. `navmark_drilldown`: Deep ref reader (`item:<id>`, `topic:<id>`, `doc:<id>`, `rule:<id>`, `session:<harness>:<id>`)
 *    — deterministically records `on_demand_read` rule evaluations without regex chat scraping
 * 3. `navmark_item_claim`: Dedup-first item creation or session binding (retroactively attaches PreRunmark & checks)
 * 4. `navmark_item_checkpoint`: Optimistic-locked progress, status, root cause, and auto-captured Git Runmark update
 * 5. `navmark_verify_run`: Tamper-proof host-executed `trusted_commands` runner (`shell: false` -> `host_attested`)
 * 6. `navmark_feedback`: Explicit rule / topic / detour self-evolution feedback signal
 */

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { readMeta, type Db } from '../db/index.js';
import { HISTORY_SCHEMA_VERSION, SCHEMA_VERSION } from '../db/schema.js';
import { agentHome } from '../domain/agentIntegration.js';
import { listAgentSessions } from '../domain/agentSessions.js';
import {
  computeItemArchContractDigest,
  evaluateItemArchitectureGate,
  getProjectArchitecture,
  hasCachedProjectArchSnapshot,
  listActiveArchitectureRules,
  renderArchitectureDrilldownMarkdown,
  renderProjectArchitectureDrilldownMarkdown,
} from '../domain/architecture.js';
import { recordImplicitNegativeSample } from '../domain/correctionLoop.js';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { inspectWorkspaceGuardrailTampering } from '../domain/evalSnapshot.js';
import { graphItemDetail } from '../domain/graph.js';
import { nowIso } from '../domain/ids.js';
import { navmarkHome } from '../domain/installation.js';
import {
  addBranchLink,
  addProjectLink,
  createItem,
  findItem,
  getItem,
  listItems,
  updateItem,
} from '../domain/items.js';
import { readKnowledgeSource, searchKnowledge } from '../domain/knowledge.js';
import { recordKnowledgeQuery, recordKnowledgeRead } from '../domain/knowledgeMetrics.js';
import {
  formatTrustedCommandLine,
  getProjectTrustedCommands,
  listCheckouts,
  resolveProject,
  resolveTrustedExecutable,
  syncFastProjectCache,
} from '../domain/projects.js';
import {
  assembleRelatedContext,
  inferGitDirtyTargetPaths,
} from '../domain/relatedContext.js';
import {
  applyRuleVerdict,
  recordRuleInjections,
  renderRuleDetailMarkdown,
  renderRulesIndexMarkdown,
  selectRulesForRunContext,
} from '../domain/ruleAttribution.js';
import { listRules } from '../domain/rules.js';
import { searchAll } from '../domain/search.js';
import { getLatestItemHarvest } from '../domain/sessionHarvest.js';
import { searchTopicKnowledge } from '../domain/topicSearch.js';
import { listTopics, showTopic, synthesizeDeterministicTopicOutline } from '../domain/topics.js';
import { runAgentSurfaceDoctor } from '../domain/surfaceDoctor.js';
import {
  changeItemLinks,
  recordAttestedVerification,
} from '../domain/worklinks.js';
import {
  captureWorkspaceRunmark,
  computeInputsFingerprint,
  explainRunmarkStaleness,
} from '../domain/workspaceRunmark.js';
import { readHistory, searchHistory } from '../history/index.js';
import { resolveGitWorkspaceFast } from '../hooks/gitFast.js';
import { summarizeHookErrors } from '../hooks/hookErrorLog.js';
import {
  attachPassiveSessionEvidenceToItem,
  drainSpoolEvents,
  syncSessionBindingProjection,
} from '../hooks/spoolDrainer.js';
import { redactText } from '../shared/redactor.js';
import {
  ITEM_STATUSES,
  TRUSTED_COMMAND_KINDS,
  type ItemKind,
  type ItemStatus,
  type TrustedCommandKind,
  type TrustedCommandSpec,
} from '../shared/types.js';
import {
  NAVMARK_MCP_INSTRUCTIONS,
  NAVMARK_MCP_RESOURCE_TEMPLATES,
  NAVMARK_MCP_TOOLS,
  type McpResourceEntry,
  type McpResourceTemplate,
  type McpToolSchema,
} from './toolCatalog.js';
import type { McpObservationWindowManager } from './window.js';

export {
  NAVMARK_MCP_INSTRUCTIONS,
  NAVMARK_MCP_RESOURCE_TEMPLATES,
  NAVMARK_MCP_TOOLS,
  type McpResourceEntry,
  type McpResourceTemplate,
  type McpToolSchema,
};

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function inferProjectFromCwd(
  db: Db,
  cwd: string | undefined,
): { projectKey: string; checkoutRoot: string; checkoutId: number } | null {
  if (!cwd || !existsSync(cwd)) return null;
  const ws = resolveGitWorkspaceFast(cwd);
  const coReal = safeRealpath(ws?.checkoutRoot ?? cwd);
  const mainReal = safeRealpath(ws?.mainRepoRoot ?? cwd);

  const rows = db
    .prepare<{ id: number; path: string; project_key: string }>(
      `SELECT c.id, c.path, p.project_key
         FROM checkout c
         JOIN project p ON p.id = c.project_id
        WHERE c.device_id IS NULL AND c.path NOT LIKE 'navmark-device://%'
        ORDER BY length(c.path) DESC`,
    )
    .all();

  for (const row of rows) {
    const cand = safeRealpath(row.path);
    if (
      coReal === cand ||
      coReal.startsWith(`${cand}${sep}`) ||
      mainReal === cand ||
      mainReal.startsWith(`${cand}${sep}`)
    ) {
      return {
        projectKey: row.project_key,
        checkoutRoot: ws?.checkoutRoot ?? row.path,
        checkoutId: row.id,
      };
    }
  }
  return null;
}

function execTrustedCommandSpec(
  spec: TrustedCommandSpec,
  checkoutRoot: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number; executedCwd: string }> {
  const executedCwd = spec.cwdRel ? resolve(checkoutRoot, spec.cwdRel) : resolve(checkoutRoot);
  const started = Date.now();
  const resolved = resolveTrustedExecutable(spec.executable, executedCwd);
  if (resolved.missing) {
    return Promise.resolve({
      exitCode: 127,
      stdout: '',
      stderr: `Trusted executable not found at ${resolved.resolvedPath} (cwd=${executedCwd}); check project checkout or cwdRel`,
      durationMs: Date.now() - started,
      executedCwd,
    });
  }
  return new Promise((done) => {
    execFile(
      resolved.resolvedPath,
      spec.args,
      {
        cwd: executedCwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        shell: false,
        env: {
          ...process.env,
          CI: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (error, stdout, stderr) => {
        const extraErr = error as unknown as { code?: unknown; status?: unknown } | null;
        const exitCode = error
          ? typeof extraErr?.code === 'number'
            ? Number(extraErr.code)
            : typeof extraErr?.status === 'number'
              ? Number(extraErr.status)
              : 1
          : 0;
        done({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? (error && !stderr ? error.message : '')),
          durationMs: Date.now() - started,
          executedCwd,
        });
      },
    );
  });
}

export interface McpExecutionEnv {
  db: Db;
  historyDb: Db;
  defaultCwd: string;
  navmarkHome?: string;
  userHome?: string;
  windowManager: McpObservationWindowManager;
  execCommandOverride?: typeof execTrustedCommandSpec;
}

/**
 * Strictly read-only, redacted NavMark health diagnostics report exposed via
 * `navmark_drilldown(ref: "doctor")` and static MCP resource `navmark://doctor`.
 */
export function buildRedactedDoctorReport(env: McpExecutionEnv): Record<string, unknown> {
  const effectiveHome = env.navmarkHome ?? navmarkHome(env.userHome);
  const cacheDir = join(effectiveHome, 'cache', 'projects');
  let fastProjectCaches = 0;
  try {
    if (existsSync(cacheDir)) {
      fastProjectCaches = readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length;
    }
  } catch {
    fastProjectCaches = 0;
  }

  let schemaVersion = SCHEMA_VERSION;
  try {
    const raw = readMeta(env.db, 'schema_version');
    if (raw) schemaVersion = Number(raw);
  } catch {
    // keep default
  }

  let historySchemaVersion = HISTORY_SCHEMA_VERSION;
  try {
    const row = env.historyDb
      .prepare<{ value: string }>("SELECT value FROM history_meta WHERE key = 'schema_version'")
      .get();
    if (row?.value) historySchemaVersion = Number(row.value);
  } catch {
    // keep default
  }

  const safeCount = (db: Db, sql: string): number => {
    try {
      return Number(db.prepare<{ n: number }>(sql).get()?.n ?? 0);
    } catch {
      return 0;
    }
  };

  const counts = {
    projects: safeCount(env.db, 'SELECT COUNT(*) AS n FROM project WHERE archived = 0'),
    openItems: safeCount(env.db, "SELECT COUNT(*) AS n FROM item WHERE status <> 'released'"),
    activeRules: safeCount(env.db, "SELECT COUNT(*) AS n FROM rule WHERE status = 'active'"),
    docChunks: safeCount(env.db, 'SELECT COUNT(*) AS n FROM doc_chunk'),
    historySessions: safeCount(env.historyDb, 'SELECT COUNT(*) AS n FROM history_session'),
  };

  const surfaceReport = runAgentSurfaceDoctor({
    db: env.db,
    home: env.userHome ?? agentHome(),
  });
  const hookErrors = summarizeHookErrors(effectiveHome);

  const checks = [
    {
      id: 'sqlite_driver',
      status: 'PASS' as const,
      detail: `${env.db.driverKind} · navmark.db v${schemaVersion} · history.db v${historySchemaVersion}`,
    },
    {
      id: 'fast_cache',
      status: fastProjectCaches > 0 ? ('PASS' as const) : ('WARN' as const),
      detail: `${fastProjectCaches} checkout fast-cache file(s)`,
    },
    {
      id: 'agent_surface',
      status: surfaceReport.redlineClean ? ('PASS' as const) : ('FAIL' as const),
      detail: redactText(surfaceReport.summary),
    },
    {
      id: 'hook_errors_24h',
      status: hookErrors.recent24hCount === 0 ? ('PASS' as const) : ('WARN' as const),
      detail:
        hookErrors.recent24hCount === 0
          ? '0 errors in last 24h'
          : `${hookErrors.recent24hCount} hook error(s) in last 24h`,
    },
  ];

  return {
    readOnly: true,
    ok: surfaceReport.redlineClean,
    sqliteDriver: env.db.driverKind,
    schemaVersion,
    historySchemaVersion,
    fastProjectCaches,
    counts,
    agentSurface: {
      redlineClean: surfaceReport.redlineClean,
      summary: redactText(surfaceReport.summary),
      issues: surfaceReport.issues.slice(0, 10).map((i) => ({
        agent: i.agent,
        severity: i.severity,
        message: redactText(i.message),
      })),
    },
    hookErrors: {
      recent24hCount: hookErrors.recent24hCount,
      totalEntries: hookErrors.totalEntries,
      latest: hookErrors.latest.map((e) => ({
        ts: e.ts,
        ...(e.event ? { event: e.event } : {}),
        stage: e.stage,
        message: redactText(e.message),
      })),
    },
    checks,
  };
}

function truncatePayloadToBudget(
  data: Record<string, unknown>,
  maxChars: number,
): { payload: Record<string, unknown>; truncated: boolean } {
  const raw = JSON.stringify(data, null, 2);
  if (raw.length <= maxChars) {
    return { payload: { ...data, budget: { maxChars, usedChars: raw.length, truncated: false } }, truncated: false };
  }

  // Priority-first trimming: trim lower-signal sections (`history`, `knowledge.chunks`,
  // on-demand indices) BEFORE shrinking high-signal `handoff`, primary `rules.inlineHighMatch`,
  // and `relatedContext.rules.inlineHighMatch`.
  const priorityTrimmed: Record<string, unknown> = structuredClone(data);
  const fits = (obj: Record<string, unknown>) => JSON.stringify(obj, null, 2).length + 120 <= maxChars;
  const finishTrimmed = (obj: Record<string, unknown>) => {
    const serialized = JSON.stringify(obj, null, 2);
    return {
      payload: {
        ...obj,
        budget: { maxChars, usedChars: serialized.length, truncated: true },
      },
      truncated: true,
    };
  };

  if (Array.isArray(priorityTrimmed.history) && priorityTrimmed.history.length > 2) {
    priorityTrimmed.history = priorityTrimmed.history.slice(0, 2);
    if (fits(priorityTrimmed)) return finishTrimmed(priorityTrimmed);
  }
  if (priorityTrimmed.knowledge && typeof priorityTrimmed.knowledge === 'object' && !Array.isArray(priorityTrimmed.knowledge)) {
    const know = priorityTrimmed.knowledge as { chunks?: unknown[] };
    if (Array.isArray(know.chunks) && know.chunks.length > 2) {
      know.chunks = know.chunks.slice(0, 2);
      if (fits(priorityTrimmed)) return finishTrimmed(priorityTrimmed);
    }
  }
  if (priorityTrimmed.rules && typeof priorityTrimmed.rules === 'object' && !Array.isArray(priorityTrimmed.rules)) {
    const rulesObj = priorityTrimmed.rules as { onDemandIndex?: unknown[] };
    if (Array.isArray(rulesObj.onDemandIndex) && rulesObj.onDemandIndex.length > 6) {
      rulesObj.onDemandIndex = rulesObj.onDemandIndex.slice(0, 6);
      if (fits(priorityTrimmed)) return finishTrimmed(priorityTrimmed);
    }
  }
  if (Array.isArray(priorityTrimmed.history) && priorityTrimmed.history.length > 0) {
    priorityTrimmed.history = [];
    if (fits(priorityTrimmed)) return finishTrimmed(priorityTrimmed);
  }
  if (priorityTrimmed.knowledge && typeof priorityTrimmed.knowledge === 'object' && !Array.isArray(priorityTrimmed.knowledge)) {
    const know = priorityTrimmed.knowledge as { chunks?: unknown[] };
    if (Array.isArray(know.chunks) && know.chunks.length > 0) {
      know.chunks = [];
      if (fits(priorityTrimmed)) return finishTrimmed(priorityTrimmed);
    }
  }
  if (
    priorityTrimmed.relatedContext &&
    typeof priorityTrimmed.relatedContext === 'object' &&
    !Array.isArray(priorityTrimmed.relatedContext)
  ) {
    const rc = priorityTrimmed.relatedContext as { rules?: { onDemandIndex?: unknown[] } };
    if (Array.isArray(rc.rules?.onDemandIndex) && rc.rules.onDemandIndex.length > 0) {
      rc.rules.onDemandIndex = [];
      if (fits(priorityTrimmed)) return finishTrimmed(priorityTrimmed);
    }
  }

  const tiers = [
    { listCap: 5, strCap: 500 },
    { listCap: 3, strCap: 240 },
    { listCap: 2, strCap: 120 },
    { listCap: 1, strCap: 60 },
  ];
  const preserveKeys = new Set([
    'id',
    'itemId',
    'projectKey',
    'ref',
    'drilldownRef',
    'status',
    'attestationTier',
    'mode',
    'rev',
    'freshness',
  ]);

  const shrink = (val: unknown, keyName: string, listCap: number, strCap: number): unknown => {
    if (typeof val === 'string') {
      if (preserveKeys.has(keyName) || val.length <= strCap) return val;
      return `${val.slice(0, strCap)}…`;
    }
    if (Array.isArray(val)) {
      return val.slice(0, listCap).map((v) => shrink(v, keyName, listCap, strCap));
    }
    if (val && typeof val === 'object') {
      return Object.fromEntries(
        Object.entries(val as Record<string, unknown>).map(([k, v]) => [
          k,
          shrink(v, k, listCap, strCap),
        ]),
      );
    }
    return val;
  };

  for (const tier of tiers) {
    const candidate = shrink(priorityTrimmed, '', tier.listCap, tier.strCap) as Record<string, unknown>;
    const serialized = JSON.stringify(candidate, null, 2);
    if (serialized.length + 120 <= maxChars) {
      return {
        payload: {
          ...candidate,
          budget: { maxChars, usedChars: serialized.length, truncated: true },
        },
        truncated: true,
      };
    }
  }

  const primaryInline =
    data.rules && typeof data.rules === 'object' && !Array.isArray(data.rules)
      ? (data.rules as { inlineHighMatch?: unknown[] }).inlineHighMatch
      : undefined;
  const relatedInline =
    data.relatedContext && typeof data.relatedContext === 'object' && !Array.isArray(data.relatedContext)
      ? (data.relatedContext as { rules?: { inlineHighMatch?: unknown[] } }).rules?.inlineHighMatch
      : undefined;

  const fallback: Record<string, unknown> = {
    query: data.query,
    projectKey: data.projectKey ?? null,
    handoff: data.handoff ? shrink(data.handoff, '', 1, 80) : null,
    ...(data.archGate ? { archGate: data.archGate } : {}),
    ...(Array.isArray(primaryInline) && primaryInline.length > 0
      ? { rules: { inlineHighMatch: shrink(primaryInline, '', 2, 100), onDemandIndex: [] } }
      : {}),
    ...(Array.isArray(relatedInline) && relatedInline.length > 0
      ? { relatedContext: { rules: { inlineHighMatch: shrink(relatedInline, '', 2, 100), onDemandIndex: [] }, topics: [] } }
      : {}),
    budget: { maxChars, truncated: true, note: 'Use navmark_drilldown on specific refs for full content.' },
  };
  if (JSON.stringify(fallback, null, 2).length <= maxChars) {
    return { payload: fallback, truncated: true };
  }

  return {
    payload: {
      query: data.query,
      projectKey: data.projectKey ?? null,
      handoff: data.handoff ? shrink(data.handoff, '', 1, 80) : null,
      ...(data.archGate ? { archGate: data.archGate } : {}),
      budget: { maxChars, truncated: true, note: 'Use navmark_drilldown on specific refs for full content.' },
    },
    truncated: true,
  };
}

/**
 * Page an over-budget drilldown payload without destroying its shape.
 *
 * `truncatePayloadToBudget` drops fields to fit a budget, which is wrong for `navmark_drilldown`:
 * the tool exists to fetch full text, so a caller asking for a ref must still get a usable object.
 * Instead, long string fields are sliced by `page` and the response says how much remains.
 */
function pageDrilldownPayload(
  payload: Record<string, unknown>,
  maxChars: number,
  page: number,
): Record<string, unknown> {
  const raw = JSON.stringify(payload, null, 2);
  if (raw.length <= maxChars) return payload;

  const budgetPerPage = Math.max(maxChars - 400, 500);
  const pageStart = (page - 1) * budgetPerPage;
  let offset = 0;
  let hasMore = false;

  // Walk nested objects/arrays and slice every long string field, preserving the shape: drilldown
  // callers need the structure (item.id, item.status, ...) even when text fields are paged.
  const walk = (val: unknown): unknown => {
    if (typeof val === 'string') {
      const start = Math.max(0, pageStart - offset);
      const slice = val.slice(start, start + budgetPerPage);
      offset += val.length;
      if (start + budgetPerPage < val.length) hasMore = true;
      return slice;
    }
    if (Array.isArray(val)) return val.map(walk);
    if (val && typeof val === 'object') {
      return Object.fromEntries(
        Object.entries(val as Record<string, unknown>).map(([k, v]) => [k, walk(v)]),
      );
    }
    return val;
  };

  const sliced = walk(payload) as Record<string, unknown>;
  return {
    ...sliced,
    page,
    hasMore,
    budget: {
      maxChars,
      truncated: true,
      note: 'Payload exceeded maxChars; long text fields are paged. Re-call with page+1 for more, or raise maxChars (max 32000).',
    },
  };
}

export async function executeMcpTool(
  env: McpExecutionEnv,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // Always drain pending hook spool events before reading or mutating ledger state
  await drainSpoolEvents(env.db, {
    navmarkHome: env.navmarkHome,
    userHome: env.userHome,
  });

  const argCwd = typeof rawArgs.cwd === 'string' && rawArgs.cwd.trim() ? resolve(rawArgs.cwd.trim()) : env.defaultCwd;
  const itemHint = typeof rawArgs.itemId === 'string' && rawArgs.itemId.trim() ? rawArgs.itemId.trim() : null;

  const isDoctorDrilldown =
    toolName === 'navmark_drilldown' &&
    typeof rawArgs.ref === 'string' &&
    rawArgs.ref.trim() === 'doctor';

  let resolvedItemHintId: string | null = null;
  if (itemHint && toolName !== 'navmark_item_claim' && !isDoctorDrilldown) {
    const foundHint =
      findItem(env.db, itemHint) ??
      (toolName === 'navmark_context'
        ? (() => {
            const row = env.db
              .prepare<{ id: string }>('SELECT id FROM item WHERE lower(tracker_key) = lower(?) LIMIT 1')
              .get(itemHint);
            return row ? getItem(env.db, row.id) : null;
          })()
        : null);
    if (!foundHint && (toolName === 'navmark_verify_run' || toolName === 'navmark_item_checkpoint' || toolName === 'navmark_context')) {
      throw new NotFoundError(`Item not found: ${itemHint}`);
    }
    resolvedItemHintId = foundHint?.id ?? null;
  }

  const activeWin =
    toolName !== 'navmark_item_claim' && !isDoctorDrilldown
      ? await env.windowManager.touchToolActivity({
          toolName,
          cwd: argCwd,
          itemIdHint: resolvedItemHintId,
        })
      : env.windowManager.getActiveWindow();

  if (toolName === 'navmark_context') {
    const contextStartedAt = Date.now();
    const query = typeof rawArgs.query === 'string' ? rawArgs.query.trim() : '';
    if (!query || query.length > 2000) {
      throw new ValidationError('query must be a non-empty string up to 2000 characters');
    }
    const maxChars =
      typeof rawArgs.maxChars === 'number' && Number.isInteger(rawArgs.maxChars)
        ? Math.min(Math.max(rawArgs.maxChars, 4000), 40000)
        : 12000;
    const relatedMode = rawArgs.relatedProjects === 'off' ? 'off' : 'auto';

    const inferred = inferProjectFromCwd(env.db, argCwd);
    const workspaceRoot = inferred?.checkoutRoot ?? argCwd;
    const inferredTargetPaths = inferGitDirtyTargetPaths(workspaceRoot);
    const explicitProject =
      typeof rawArgs.projectKey === 'string' && rawArgs.projectKey.trim()
        ? resolveProject(env.db, rawArgs.projectKey.trim())?.projectKey ?? rawArgs.projectKey.trim()
        : null;

    let detail = null;
    if (itemHint) {
      const found =
        findItem(env.db, itemHint) ??
        (() => {
          const row = env.db
            .prepare<{ id: string }>('SELECT id FROM item WHERE lower(tracker_key) = lower(?) LIMIT 1')
            .get(itemHint);
          return row ? getItem(env.db, row.id) : null;
        })();
      if (!found) throw new NotFoundError(`Item not found: ${itemHint}`);
      detail = graphItemDetail(env.db, found.id);
    }

    const projectKey =
      explicitProject ??
      inferred?.projectKey ??
      detail?.projects[0]?.projectKey ??
      null;

    // Fallback item resolution when caller omitted `itemId`:
    // 1) Active MCP session window bound itemId
    // 2) Unique open item linked to the current non-main feature branch in this repository
    if (!detail) {
      const winItemId = activeWin?.itemId ?? env.windowManager.getActiveWindow()?.itemId ?? null;
      if (winItemId) {
        try {
          detail = graphItemDetail(env.db, winItemId);
        } catch {
          detail = null;
        }
      }
    }
    if (!detail && projectKey && existsSync(workspaceRoot)) {
      const fastWs = resolveGitWorkspaceFast(workspaceRoot);
      const curBranch = fastWs?.branch?.trim() ?? '';
      if (
        curBranch &&
        !['main', 'master', 'develop', 'dev', 'trunk', 'HEAD'].includes(curBranch)
      ) {
        try {
          const branchItems = env.db
            .prepare<{ item_id: string }>(
              `SELECT DISTINCT ib.item_id
                 FROM item_branch ib
                 JOIN item i ON i.id = ib.item_id
                 LEFT JOIN project p ON p.id = ib.project_id
                WHERE ib.branch_name = ?
                  AND i.status <> 'released'
                  AND (p.project_key = ? OR ib.project_id IS NULL)
                LIMIT 2`,
            )
            .all(curBranch, projectKey);
          if (branchItems.length === 1 && branchItems[0]?.item_id) {
            detail = graphItemDetail(env.db, branchItems[0].item_id);
          }
        } catch {
          // ignore minimal fixtures without item_branch
        }
      }
    }

    const sources = Array.isArray(rawArgs.sources) && rawArgs.sources.length > 0
      ? new Set(rawArgs.sources.map((s) => String(s)))
      : new Set(['ledger', 'knowledge', 'rules', 'history']);

    const out: Record<string, unknown> = {
      trust: 'reference_only',
      query: redactText(query),
      projectKey,
      workspaceCwd: inferred?.checkoutRoot ?? argCwd,
    };

    let deliveredHandoffSessionId: string | null = null;
    if (detail) {
      const latestHarvest = getLatestItemHarvest(env.db, detail.id);
      const hasSubstantiveHarvestHandoff = Boolean(
        latestHarvest &&
          (latestHarvest.finalChangedFiles.length > 0 || latestHarvest.forensicBrief !== null),
      );
      deliveredHandoffSessionId = hasSubstantiveHarvestHandoff ? latestHarvest!.sessionId : null;
      const trusted = projectKey ? getProjectTrustedCommands(env.db, projectKey) : [];
      const archContractDigest = projectKey
        ? computeItemArchContractDigest(env.db, detail.id, projectKey)
        : null;
      const shouldProbeZeroConfigArch =
        Boolean(projectKey) &&
        !archContractDigest &&
        hasCachedProjectArchSnapshot(env.db, projectKey!);
      const archEval =
        projectKey && (archContractDigest || shouldProbeZeroConfigArch)
          ? evaluateItemArchitectureGate(env.db, detail.id, {
              projectKey,
              workspaceDir: inferred?.checkoutRoot ?? argCwd,
            })
          : null;
      if (archEval && (archContractDigest || archEval.overallStatus !== 'pass')) {
        out.archGate = archEval.compact;
      }
      const currentInputsFp = computeInputsFingerprint({
        title: detail.title,
        description: detail.description,
        acceptance: detail.acceptance,
        reproductionSteps: detail.reproductionSteps,
        trackerKey: detail.trackerKey,
        trustedCommands: trusted,
        archContractDigest,
      });
      const currentRunmark = captureWorkspaceRunmark(inferred?.checkoutRoot ?? argCwd, {
        inputsFingerprint: currentInputsFp,
      });
      const staleness = explainRunmarkStaleness(
        latestHarvest?.postRunmark ?? null,
        currentRunmark,
      );

      out.handoff = {
        itemId: detail.id,
        drilldownRef: `item:${detail.id}`,
        kind: detail.kind,
        title: redactText(detail.title),
        status: detail.status,
        version: detail.version,
        trackerKey: detail.trackerKey,
        goal: redactText(detail.description),
        acceptance: detail.acceptance ? redactText(detail.acceptance) : null,
        progress: detail.latestProgress ? redactText(detail.latestProgress) : null,
        nextStep: detail.nextStep ? redactText(detail.nextStep) : null,
        blockedReason: detail.blockedReason ? redactText(detail.blockedReason) : null,
        branches: detail.branches.slice(0, 6).map((b) => ({
          projectKey: b.projectKey,
          branchName: b.branchName,
          commitSha: b.commitSha,
        })),
        verifications: (detail.verificationChecks ?? []).slice(0, 12).map((v) => ({
          checkName: v.checkName,
          result: v.result,
          attestationTier: v.attestationTier,
          invalidatedReason: v.invalidatedReason ?? null,
          evidence: v.evidence ? redactText(v.evidence) : null,
        })),
        ...(hasSubstantiveHarvestHandoff && latestHarvest
          ? {
              latestSessionHandoff: {
                sessionId: latestHarvest.sessionId,
                humanOutcome: latestHarvest.humanOutcome,
                changedFiles: latestHarvest.finalChangedFiles.slice(0, 10),
                ...(latestHarvest.forensicBrief?.hypothesis
                  ? { hypothesis: redactText(latestHarvest.forensicBrief.hypothesis).slice(0, 300) }
                  : {}),
              },
            }
          : {}),
        runmarkFreshness: staleness,
      };
    }

    if (sources.has('ledger')) {
      const hits = searchAll(env.db, query, {
        limit: 6,
        ...(projectKey ? { projectKey } : {}),
        types: ['item'],
      });
      out.ledger = hits.map((h) => ({
        itemId: h.id,
        drilldownRef: `item:${h.id}`,
        title: redactText(h.title),
        status: h.status,
        projects: h.projects,
        snippet: h.snippet ? redactText(h.snippet) : null,
      }));
    }

    if (sources.has('knowledge')) {
      const topics = searchTopicKnowledge(env.db, {
        query,
        ...(projectKey ? { projectKey } : {}),
        limit: 4,
        maxChars: 4000,
      }).hits;
      const chunks = searchKnowledge(env.db, {
        query,
        limit: 5,
        ...(projectKey ? { projectKey } : {}),
      }).hits;
      out.knowledge = {
        ...(projectKey
          ? {
              architectureRef: `arch:project:${projectKey}`,
              activeArchGuardrails: listActiveArchitectureRules(env.db, projectKey).length,
            }
          : {}),
        topics: topics.map((t) => ({
          topicId: t.topicId,
          drilldownRef: `topic:${t.topicId}`,
          title: redactText(t.title),
          freshness: t.freshness,
          verification: t.verification,
          codeReferences: t.codeReferences.slice(0, 5),
          snippet: redactText(t.snippet),
        })),
        chunks: chunks.map((c) => ({
          sourceId: c.sourceId,
          drilldownRef: `doc:${c.sourceId}`,
          projectKey: c.projectKey,
          path: c.path,
          heading: c.heading,
          snippet: redactText(c.snippet),
        })),
      };
    }

    let selectedRuleCueScores: Record<number, number> = {};
    const primaryRuleIds = new Set<number>();
    if (sources.has('rules') && projectKey) {
      const selected = selectRulesForRunContext(env.db, {
        projectKey,
        itemId: detail?.id ?? null,
        queryText: query,
        targetPaths: inferredTargetPaths,
      });
      selectedRuleCueScores = selected.cueScores;
      for (const r of selected.allProjectRules) primaryRuleIds.add(r.id);
      out.rules = {
        inlineHighMatch: selected.inlineRules.map((r) => ({
          ruleId: r.id,
          drilldownRef: `rule:${r.id}`,
          title: redactText(r.title),
          cue: redactText(r.cue ?? ''),
          action: redactText(r.action),
          cueScore: selected.cueScores[r.id] ?? 2,
        })),
        onDemandIndex: selected.indexRules.slice(0, 15).map((r) => ({
          ruleId: r.id,
          drilldownRef: `rule:${r.id}`,
          title: redactText(r.title),
          cue: redactText(r.cue ?? ''),
        })),
      };
    }

    let crossRepoCueScores: Record<number, number> = {};
    if (
      relatedMode !== 'off' &&
      projectKey &&
      (sources.has('rules') || sources.has('knowledge'))
    ) {
      const relatedRes = assembleRelatedContext(env.db, {
        projectKey,
        query,
        targetPaths: inferredTargetPaths,
        targetPathsSource: 'git_dirty',
        maxChars,
        excludeRuleIds: primaryRuleIds,
        includeRules: sources.has('rules'),
        includeTopics: sources.has('knowledge'),
      });
      crossRepoCueScores = relatedRes.cueScores;
      if (relatedRes.relatedContext) {
        out.relatedContext = relatedRes.relatedContext;
      }
    }

    if (sources.has('history')) {
      const hist = await searchHistory(env.db, env.historyDb, {
        query,
        projectKey,
        cwd: inferred?.checkoutRoot ?? argCwd,
        limit: 5,
        contextTurns: 1,
        homeDir: env.userHome ?? homedir(),
        autoSync: false,
      });
      out.history = hist.hits.map((h) => ({
        drilldownRef: `session:${h.session.harness}:${h.session.id}`,
        harness: h.session.harness,
        sessionId: h.session.id,
        title: redactText(h.session.title),
        gitBranch: h.session.gitBranch,
        updated: h.session.updated,
        snippet: redactText(h.snippets.join(' … ')),
        ...(h.surroundingTurns?.length
          ? {
              surroundingTurns: h.surroundingTurns.map((t) => ({
                ordinal: t.ordinal,
                role: t.role,
                isMatch: t.isMatch,
                excerpt: redactText(t.excerpt).slice(0, 180),
              })),
            }
          : {}),
      }));
    }

    const { payload } = truncatePayloadToBudget(out, maxChars);

    // Post-budget-truncation delivery accounting: record ONLY assets actually delivered to the model
    const winForLog = activeWin ?? env.windowManager.getActiveWindow();
    const deliveredHandoffObj =
      payload.handoff && typeof payload.handoff === 'object' && !Array.isArray(payload.handoff)
        ? (payload.handoff as { latestSessionHandoff?: { sessionId?: unknown } })
        : null;
    if (
      deliveredHandoffObj?.latestSessionHandoff?.sessionId === deliveredHandoffSessionId &&
      deliveredHandoffSessionId &&
      deliveredHandoffSessionId !== winForLog?.sessionId
    ) {
      env.windowManager.recordKnowledgeDelivered({
        handoffSessionIds: [deliveredHandoffSessionId],
      });
    }
    const deliveredKnowledge =
      payload.knowledge && typeof payload.knowledge === 'object' && !Array.isArray(payload.knowledge)
        ? (payload.knowledge as {
            topics?: Array<{ topicId?: unknown }>;
            chunks?: Array<{ sourceId?: unknown }>;
          })
        : null;
    const deliveredRelated =
      payload.relatedContext &&
      typeof payload.relatedContext === 'object' &&
      !Array.isArray(payload.relatedContext)
        ? (payload.relatedContext as {
            rules?: { inlineHighMatch?: Array<{ ruleId?: unknown }> };
            topics?: Array<{ topicId?: unknown }>;
          })
        : null;

    if (sources.has('knowledge')) {
      const deliveredTopicIds = [
        ...(deliveredKnowledge?.topics ?? []),
        ...(deliveredRelated?.topics ?? []),
      ]
        .map((t) => Number(t?.topicId))
        .filter((id) => Number.isInteger(id) && id > 0);
      const deliveredSourceIds = (deliveredKnowledge?.chunks ?? [])
        .map((c) => Number(c?.sourceId))
        .filter((id) => Number.isInteger(id) && id > 0);
      try {
        recordKnowledgeQuery(env.db, {
          query,
          projectKey,
          sessionId: winForLog?.sessionId ?? null,
          hitCount: deliveredTopicIds.length + deliveredSourceIds.length,
          topTopicId: deliveredTopicIds[0] ?? null,
          topSourceId: deliveredSourceIds[0] ?? null,
          rerank: 'off',
          actor: 'mcp',
          durationMs: Date.now() - contextStartedAt,
        });
      } catch {
        // non-fatal metrics failure
      }
      if (deliveredTopicIds.length > 0 || deliveredSourceIds.length > 0) {
        env.windowManager.recordKnowledgeDelivered({
          topicIds: deliveredTopicIds,
          sourceIds: deliveredSourceIds,
        });
      }
    }

    const deliveredRules =
      payload.rules && typeof payload.rules === 'object' && !Array.isArray(payload.rules)
        ? (payload.rules as { inlineHighMatch?: Array<{ ruleId?: unknown }> })
        : null;
    if (winForLog) {
      const deliveredPrimaryRuleIds = (deliveredRules?.inlineHighMatch ?? [])
        .map((r) => Number(r?.ruleId))
        .filter((id) => Number.isInteger(id) && id > 0);
      const deliveredCrossRuleIds = (deliveredRelated?.rules?.inlineHighMatch ?? [])
        .map((r) => Number(r?.ruleId))
        .filter((id) => Number.isInteger(id) && id > 0);
      const allDeliveredRuleIds = [...new Set([...deliveredPrimaryRuleIds, ...deliveredCrossRuleIds])];
      if (allDeliveredRuleIds.length > 0) {
        recordRuleInjections(env.db, {
          sessionId: winForLog.sessionId,
          itemId: detail?.id ?? winForLog.itemId,
          inlineRules: allDeliveredRuleIds,
          cueScores: { ...selectedRuleCueScores, ...crossRepoCueScores },
          crossRepoRuleIds: deliveredCrossRuleIds,
        });
      }
    }

    return payload;
  }

  if (toolName === 'navmark_drilldown') {
    const ref = typeof rawArgs.ref === 'string' ? rawArgs.ref.trim() : '';
    if (!ref) throw new ValidationError('ref cannot be empty');
    const page =
      typeof rawArgs.page === 'number' && Number.isInteger(rawArgs.page) && rawArgs.page >= 1
        ? rawArgs.page
        : 1;
    const maxChars =
      typeof rawArgs.maxChars === 'number' && Number.isInteger(rawArgs.maxChars)
        ? Math.min(Math.max(rawArgs.maxChars, 1000), 32000)
        : 12000;

    if (ref === 'doctor') {
      return pageDrilldownPayload(
        {
          ref: 'doctor',
          ...buildRedactedDoctorReport(env),
        },
        maxChars,
        page,
      );
    }

    if (ref.startsWith('arch:project:')) {
      const targetProjKey = ref.slice('arch:project:'.length).trim();
      if (!targetProjKey) throw new ValidationError(`Invalid project architecture ref: ${ref}`);
      const inferred = inferProjectFromCwd(env.db, argCwd);
      const snap = getProjectArchitecture(env.db, targetProjKey, {
        ...(inferred && inferred.projectKey === targetProjKey
          ? { workspaceDir: inferred.checkoutRoot }
          : {}),
      });
      return pageDrilldownPayload(
        {
          ref: `arch:project:${snap.projectKey}`,
          projectKey: snap.projectKey,
          branch: snap.branch,
          headSha: snap.headSha,
          fileCount: snap.fileCount,
          moduleCount: snap.modules.length,
          edgeCount: snap.moduleEdges.length,
          activeGuardrails: snap.activeGuardrailRules.map((r) => ({
            ruleId: r.id,
            title: redactText(r.title),
            checkSpec: r.checkSpec,
          })),
          markdown: renderProjectArchitectureDrilldownMarkdown(snap),
        },
        maxChars,
        page,
      );
    }

    if (ref.startsWith('arch:')) {
      const targetItemId = ref.slice('arch:'.length).trim();
      if (!targetItemId) throw new ValidationError(`Invalid architecture ref: ${ref}`);
      const inferred = inferProjectFromCwd(env.db, argCwd);
      const evalRes = evaluateItemArchitectureGate(env.db, targetItemId, {
        ...(inferred ? { workspaceDir: inferred.checkoutRoot } : {}),
      });
      return pageDrilldownPayload(
        {
          ref: `arch:${evalRes.itemId}`,
          itemId: evalRes.itemId,
          projectKey: evalRes.projectKey,
          mode: evalRes.mode,
          revision: evalRes.revision,
          overallStatus: evalRes.overallStatus,
          freshness: evalRes.freshness,
          canReleaseGate: evalRes.canReleaseGate,
          evaluations: evalRes.evaluations,
          undeclaredAddedEdges: evalRes.undeclaredAddedEdges,
          undeclaredRemovedEdges: evalRes.undeclaredRemovedEdges,
          rejectedNotes: evalRes.rejectedNotes,
          markdown: renderArchitectureDrilldownMarkdown(evalRes),
        },
        maxChars,
        page,
      );
    }

    if (ref.startsWith('rule:')) {
      const ruleId = Number(ref.slice('rule:'.length));
      if (!Number.isInteger(ruleId) || ruleId <= 0) {
        throw new ValidationError(`Invalid rule ref: ${ref}`);
      }
      const rule = listRules(env.db, { status: 'all' }).find((r) => r.id === ruleId);
      if (!rule) throw new NotFoundError(`Rule #${ruleId} not found`);

      env.windowManager.recordRuleDrilldown(rule.id);
      const activeWin = env.windowManager.getActiveWindow();
      if (activeWin) {
        const ownsActiveProject =
          !activeWin.projectKey ||
          rule.projectKey === 'GLOBAL' ||
          rule.projectKey === activeWin.projectKey ||
          (rule.projectKeys ?? []).includes(activeWin.projectKey);
        recordRuleInjections(env.db, {
          sessionId: activeWin.sessionId,
          itemId: activeWin.itemId,
          onDemandReadRuleIds: [rule.id],
          ...(!ownsActiveProject ? { crossRepoRuleIds: [rule.id] } : {}),
        });
      }
      return pageDrilldownPayload(
        {
          ref,
          ruleId: rule.id,
          status: rule.status,
          markdown: renderRuleDetailMarkdown(rule),
        },
        maxChars,
        page,
      );
    }

    if (ref.startsWith('topic:')) {
      const topicId = Number(ref.slice('topic:'.length));
      if (!Number.isInteger(topicId) || topicId <= 0) {
        throw new ValidationError(`Invalid topic ref: ${ref}`);
      }
      const full = showTopic(env.db, topicId);
      const rawSummary =
        full.summary && full.summary.trim()
          ? full.summary
          : synthesizeDeterministicTopicOutline(env.db, full.id) ?? '';
      const body = redactText(rawSummary);
      const offset = (page - 1) * maxChars;
      const slice = body.slice(offset, offset + maxChars);
      const winForTopic = activeWin ?? env.windowManager.getActiveWindow();
      recordKnowledgeRead(env.db, {
        kind: 'topic',
        subjectId: full.id,
        actor: 'mcp',
        sessionId: winForTopic?.sessionId ?? null,
      });
      env.windowManager.recordKnowledgeDelivered({ topicIds: [full.id] });
      return {
        ref,
        topicId: full.id,
        projectKey: full.projectKey,
        title: redactText(full.title),
        verification: full.verification,
        page,
        hasMore: offset + maxChars < body.length,
        content: slice,
      };
    }

    if (ref.startsWith('doc:')) {
      const sourceId = Number(ref.slice('doc:'.length));
      if (!Number.isInteger(sourceId) || sourceId <= 0) {
        throw new ValidationError(`Invalid doc ref: ${ref}`);
      }
      const offset = (page - 1) * maxChars;
      const doc = readKnowledgeSource(env.db, sourceId, { offset, maxChars });
      const winForDoc = activeWin ?? env.windowManager.getActiveWindow();
      recordKnowledgeRead(env.db, {
        kind: 'source',
        subjectId: sourceId,
        actor: 'mcp',
        sessionId: winForDoc?.sessionId ?? null,
      });
      env.windowManager.recordKnowledgeDelivered({ sourceIds: [sourceId] });
      return {
        ref,
        sourceId,
        projectKey: doc.projectKey,
        path: doc.path,
        page,
        hasMore: doc.nextOffset !== null,
        content: redactText(doc.text),
      };
    }

    if (ref.startsWith('item:')) {
      const itemId = ref.slice('item:'.length).trim();
      const detail = graphItemDetail(env.db, itemId);
      const rcIds = detail.rootCauses
        .map((rc) => rc.id)
        .filter((id) => Number.isInteger(id) && id > 0);
      if (rcIds.length > 0) {
        env.windowManager.recordKnowledgeDelivered({ rootCauseIds: rcIds });
      }
      return pageDrilldownPayload(
        {
          ref: `item:${detail.id}`,
          item: {
            id: detail.id,
            kind: detail.kind,
            title: redactText(detail.title),
            status: detail.status,
            version: detail.version,
            trackerKey: detail.trackerKey,
            description: redactText(detail.description),
            acceptance: detail.acceptance ? redactText(detail.acceptance) : null,
            reproductionSteps: detail.reproductionSteps ? redactText(detail.reproductionSteps) : null,
            latestProgress: detail.latestProgress ? redactText(detail.latestProgress) : null,
            nextStep: detail.nextStep ? redactText(detail.nextStep) : null,
            blockedReason: detail.blockedReason ? redactText(detail.blockedReason) : null,
            projects: detail.projects.map((p) => p.projectKey),
            branches: detail.branches,
            verifications: detail.verificationChecks ?? [],
            rootCauses: detail.rootCauses,
          },
        },
        maxChars,
        page,
      );
    }

    if (ref.startsWith('session:')) {
      const rest = ref.slice('session:'.length);
      const colonIdx = rest.indexOf(':');
      if (colonIdx <= 0) {
        throw new ValidationError(`Session ref must be 'session:<harness>:<sessionId>': ${ref}`);
      }
      const harness = rest.slice(0, colonIdx);
      const sessionId = rest.slice(colonIdx + 1);
      const msgLimit = 25;
      const histRead = await readHistory(env.db, env.historyDb, {
        harness,
        sessionId,
        offset: (page - 1) * msgLimit,
        limit: msgLimit,
        homeDir: env.userHome ?? homedir(),
      });
      if (!histRead) {
        throw new NotFoundError(`History session not found: ${harness}:${sessionId}`);
      }
      const hasHarvestForSession = Boolean(
        env.db
          .prepare('SELECT 1 FROM session_harvest WHERE session_id = ? LIMIT 1')
          .get(sessionId),
      );
      if (hasHarvestForSession) {
        env.windowManager.recordKnowledgeDelivered({ handoffSessionIds: [sessionId] });
      }
      return pageDrilldownPayload(
        {
          ref,
          session: histRead.session,
          page,
          totalMessages: histRead.window.total,
          hasMore: histRead.window.hasMore,
          messages: histRead.messages,
        },
        maxChars,
        page,
      );
    }

    throw new ValidationError(
      `Unsupported drilldown ref '${ref}' (expected item:*, topic:*, doc:*, rule:*, session:*:*, or doctor)`,
    );
  }

  if (toolName === 'navmark_item_claim') {
    const mode = rawArgs.mode;
    if (mode !== 'bind_existing' && mode !== 'create_if_no_dup') {
      throw new ValidationError(`mode must be 'bind_existing' or 'create_if_no_dup'`);
    }

    const inferred = inferProjectFromCwd(env.db, argCwd);
    const ws = resolveGitWorkspaceFast(argCwd);

    let claimedItem;
    let created = false;

    if (mode === 'bind_existing') {
      if (!itemHint) throw new ValidationError('itemId is required when mode is bind_existing');
      claimedItem = getItem(env.db, itemHint);
    } else {
      const title = typeof rawArgs.title === 'string' ? rawArgs.title.trim() : '';
      if (!title) throw new ValidationError('title is required when mode is create_if_no_dup');
      const trackerKey =
        typeof rawArgs.trackerKey === 'string' && rawArgs.trackerKey.trim()
          ? rawArgs.trackerKey.trim()
          : undefined;

      if (trackerKey) {
        const byTracker = env.db
          .prepare<{ id: string }>('SELECT id FROM item WHERE lower(tracker_key) = lower(?) LIMIT 1')
          .get(trackerKey);
        if (byTracker) {
          claimedItem = getItem(env.db, byTracker.id);
        }
      }

      if (!claimedItem && rawArgs.forceCreate !== true) {
        const candidates = searchAll(env.db, title, {
          limit: 5,
          ...(inferred?.projectKey ? { projectKey: inferred.projectKey } : {}),
          types: ['item'],
        }).filter((h) => h.status !== 'released');

        if (candidates.length > 0) {
          return {
            claimed: false,
            created: false,
            requiresConfirmation: true,
            message:
              'Found existing open item(s) matching title; call bind_existing to reuse or pass forceCreate=true to create a separate item.',
            dedupCandidates: candidates.map((c) => ({
              itemId: c.id,
              title: redactText(c.title),
              status: c.status,
              projects: c.projects,
            })),
          };
        }
      }

      if (!claimedItem) {
        const kind: ItemKind = rawArgs.kind === 'requirement' ? 'requirement' : 'bug';
        const res = createItem(env.db, {
          kind,
          title,
          description: typeof rawArgs.description === 'string' ? rawArgs.description : '',
          acceptance: typeof rawArgs.acceptance === 'string' ? rawArgs.acceptance : undefined,
          reproductionSteps:
            typeof rawArgs.reproductionSteps === 'string' ? rawArgs.reproductionSteps : undefined,
          trackerKey,
          projects: inferred?.projectKey ? [inferred.projectKey] : undefined,
          actor: 'ai',
          source: 'mcp:item_claim',
        });
        claimedItem = res.item;
        created = true;
      }
    }

    if (inferred?.projectKey) {
      addProjectLink(env.db, claimedItem.id, { projectKey: inferred.projectKey });
      if (ws?.branch && ws.branch !== 'main' && ws.branch !== 'master') {
        try {
          addBranchLink(env.db, claimedItem.id, {
            projectKey: inferred.projectKey,
            branchName: ws.branch,
            commitSha: ws.headSha ?? undefined,
            checkoutId: inferred.checkoutId,
          });
        } catch {
          // ignore branch link conflict
        }
      }
      syncFastProjectCache(env.db, inferred.projectKey);
    }

    const win = await env.windowManager.bindOrRotateItem(claimedItem.id, argCwd);

    // Also attach any recent unbound passive hook session on the same checkout/branch
    let retroactiveVerifications = 0;
    if (inferred?.projectKey) {
      const recentHookSessions = listAgentSessions(env.db, {
        projectKey: inferred.projectKey,
        limit: 5,
      }).filter(
        (s) =>
          s.origin === 'hook_passive' &&
          !s.itemId &&
          (!ws?.branch || s.branch === ws.branch),
      );
      for (const hs of recentHookSessions) {
        const attached = attachPassiveSessionEvidenceToItem(env.db, hs.sessionId, claimedItem.id, {
          navmarkHome: env.navmarkHome,
        });
        retroactiveVerifications += attached.attachedVerifications;
      }
      // Also refresh binding.json for already-bound passive hook sessions on this item
      for (const bound of listAgentSessions(env.db, { itemId: claimedItem.id, limit: 5 })) {
        if (bound.origin === 'hook_passive') {
          syncSessionBindingProjection(
            env.db,
            env.navmarkHome,
            bound.runtimePlugin,
            bound.sessionId,
            claimedItem.id,
          );
        }
      }
    }

    return {
      claimed: true,
      created,
      itemId: claimedItem.id,
      version: claimedItem.version,
      status: claimedItem.status,
      sessionId: win?.sessionId ?? null,
      projectKey: inferred?.projectKey ?? null,
      branch: ws?.branch ?? null,
      retroactiveVerificationsAttached: retroactiveVerifications,
    };
  }

  if (toolName === 'navmark_item_checkpoint') {
    if (!itemHint) throw new ValidationError('itemId is required');
    const current = getItem(env.db, itemHint);

    const statusRaw = rawArgs.status;
    if (statusRaw !== undefined && !(ITEM_STATUSES as readonly string[]).includes(String(statusRaw))) {
      throw new ValidationError(`Invalid item status: ${String(statusRaw)}`);
    }
    const nextStatus = statusRaw as ItemStatus | undefined;
    if (
      nextStatus !== undefined &&
      nextStatus !== current.status &&
      rawArgs.expectVersion !== undefined &&
      Number(rawArgs.expectVersion) !== current.version
    ) {
      throw new ValidationError(
        `Version mismatch on ${current.id}: expected ${String(rawArgs.expectVersion)}, current is ${current.version}`,
      );
    }

    const expectVersion =
      typeof rawArgs.expectVersion === 'number' && Number.isInteger(rawArgs.expectVersion)
        ? rawArgs.expectVersion
        : current.version;

    const inferred = inferProjectFromCwd(env.db, argCwd);
    const runmark = existsSync(argCwd) ? captureWorkspaceRunmark(argCwd) : null;
    const progressSuffix = runmark?.headSha
      ? ` [branch=${runmark.branch ?? 'detached'}, head=${runmark.headSha.slice(0, 12)}, dirty=${Object.keys(runmark.dirtyFileHashes).length}]`
      : '';

    const updated = updateItem(
      env.db,
      current.id,
      {
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(typeof rawArgs.progress === 'string'
          ? { latestProgress: `${rawArgs.progress.trim()}${progressSuffix}` }
          : {}),
        ...(typeof rawArgs.nextStep === 'string' ? { nextStep: rawArgs.nextStep.trim() } : {}),
        ...(rawArgs.blockedReason === null || typeof rawArgs.blockedReason === 'string'
          ? {
              blockedReason:
                typeof rawArgs.blockedReason === 'string'
                  ? rawArgs.blockedReason.trim() || null
                  : null,
            }
          : {}),
        ...(typeof rawArgs.impact === 'string' ? { impact: rawArgs.impact.trim() } : {}),
        ...(typeof rawArgs.testFocus === 'string' ? { testFocus: rawArgs.testFocus.trim() } : {}),
      },
      {
        expectVersion,
        actor: 'ai',
        source: 'mcp:item_checkpoint',
      },
    );

    if (inferred?.projectKey) {
      addProjectLink(env.db, updated.id, { projectKey: inferred.projectKey });
      if (runmark?.branch && runmark.branch !== 'main' && runmark.branch !== 'master') {
        try {
          addBranchLink(env.db, updated.id, {
            projectKey: inferred.projectKey,
            branchName: runmark.branch,
            commitSha: runmark.headSha ?? undefined,
            checkoutId: inferred.checkoutId,
          });
        } catch {
          // ignore
        }
      }
      syncFastProjectCache(env.db, inferred.projectKey);
    }

    if (rawArgs.rootCause && typeof rawArgs.rootCause === 'object' && updated.kind === 'bug') {
      const rc = rawArgs.rootCause as Record<string, unknown>;
      const category = typeof rc.category === 'string' ? rc.category.trim() : '';
      const mechanism = typeof rc.mechanism === 'string' ? rc.mechanism.trim() : '';
      if (category && mechanism) {
        const freshItem = getItem(env.db, updated.id);
        const desiredState =
          rc.state === 'confirmed' && typeof rc.verification === 'string' ? 'confirmed' : 'draft';
        try {
          changeItemLinks(
            env.db,
            updated.id,
            {
              action: 'rootCause.save',
              category,
              mechanism,
              avoidance: typeof rc.avoidance === 'string' ? rc.avoidance : undefined,
              verification: typeof rc.verification === 'string' ? rc.verification : undefined,
              state: desiredState,
            },
            freshItem.version,
            `mcp-rc:${updated.id}:${Date.now()}`,
            { actor: 'ai', source: 'mcp:item_checkpoint' },
          );
        } catch {
          if (desiredState === 'confirmed') {
            const retryItem = getItem(env.db, updated.id);
            changeItemLinks(
              env.db,
              updated.id,
              {
                action: 'rootCause.save',
                category,
                mechanism,
                avoidance: typeof rc.avoidance === 'string' ? rc.avoidance : undefined,
                verification: typeof rc.verification === 'string' ? rc.verification : undefined,
                state: 'draft',
              },
              retryItem.version,
              `mcp-rc-draft:${updated.id}:${Date.now()}`,
              { actor: 'ai', source: 'mcp:item_checkpoint' },
            );
          }
        }
      }
    }

    const finalItem = getItem(env.db, updated.id);
    for (const bound of listAgentSessions(env.db, { itemId: finalItem.id, limit: 8 })) {
      if (bound.origin === 'hook_passive') {
        syncSessionBindingProjection(
          env.db,
          env.navmarkHome,
          bound.runtimePlugin,
          bound.sessionId,
          finalItem.id,
        );
      }
    }
    return {
      itemId: finalItem.id,
      version: finalItem.version,
      status: finalItem.status,
      runmark: runmark
        ? {
            branch: runmark.branch,
            headSha: runmark.headSha,
            dirtyCount: Object.keys(runmark.dirtyFileHashes).length,
            dirtyFiles: Object.keys(runmark.dirtyFileHashes),
            codeFingerprint: runmark.codeFingerprint,
          }
        : null,
    };
  }

  if (toolName === 'navmark_verify_run') {
    const inferred = inferProjectFromCwd(env.db, argCwd);
    const projectKey =
      (typeof rawArgs.projectKey === 'string' && rawArgs.projectKey.trim()
        ? resolveProject(env.db, rawArgs.projectKey.trim())?.projectKey ?? rawArgs.projectKey.trim()
        : null) ?? inferred?.projectKey ?? null;

    if (!projectKey) {
      throw new ValidationError(
        'Could not resolve a registered NavMark project from projectKey or cwd',
      );
    }

    const proj = resolveProject(env.db, projectKey);
    if (!proj) throw new NotFoundError(`Project not found: ${projectKey}`);

    const checkoutRoot =
      inferred?.checkoutRoot ??
      listCheckouts(env.db, proj.id).find((c) => !c.deviceId && c.exists)?.path ??
      null;
    if (!checkoutRoot) {
      throw new ValidationError(`No local checkout directory found for project ${proj.projectKey}`);
    }

    const wantedKinds: Set<TrustedCommandKind> =
      Array.isArray(rawArgs.kinds) && rawArgs.kinds.length > 0
        ? new Set(
            rawArgs.kinds
              .map((k) => String(k) as TrustedCommandKind)
              .filter((k) => (TRUSTED_COMMAND_KINDS as readonly string[]).includes(k)),
          )
        : new Set<TrustedCommandKind>(['check', 'test']);

    const wantedLabels =
      Array.isArray(rawArgs.labels) && rawArgs.labels.length > 0
        ? new Set(rawArgs.labels.map((l) => String(l).trim()))
        : null;

    const verifyWin = env.windowManager.getActiveWindow();
    const rawTargetItemId = itemHint ?? verifyWin?.itemId ?? null;
    const targetItemId =
      rawTargetItemId !== null ? getItem(env.db, rawTargetItemId).id : null;

    const allSpecs = getProjectTrustedCommands(env.db, proj.projectKey);
    const specs = allSpecs.filter(
      (s) => wantedKinds.has(s.kind) && (!wantedLabels || wantedLabels.has(s.label)),
    );
    if (specs.length === 0) {
      return {
        projectKey: proj.projectKey,
        ran: 0,
        allPassed: false,
        message:
          'No human-configured trusted_commands matched on this project. Configure trusted commands in the NavMark Workbench or CLI first.',
        results: [],
      };
    }

    const timeoutMs =
      typeof rawArgs.timeoutMs === 'number' && Number.isInteger(rawArgs.timeoutMs)
        ? Math.min(Math.max(rawArgs.timeoutMs, 1000), 600_000)
        : 120_000;
    const runner = env.execCommandOverride ?? execTrustedCommandSpec;

    const results: Array<Record<string, unknown>> = [];
    let allPassed = true;

    for (const spec of specs) {
      const execRes = await runner(spec, checkoutRoot, timeoutMs);
      const passed = execRes.exitCode === 0;
      if (!passed) allPassed = false;

      const combined = `${execRes.stdout}\n${execRes.stderr}`.trim();
      const tailLine =
        combined
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-4)
          .join(' | ') || `exit=${execRes.exitCode}`;
      const excerpt = redactText(tailLine).slice(0, 300);

      env.windowManager.recordCommandRun(
        {
          cmd: formatTrustedCommandLine(spec),
          matchedContract: spec.kind,
          outputExcerpt: excerpt,
          corroborated: true,
          passed,
          exitCode: execRes.exitCode,
        },
        !passed
          ? {
              kind: 'failed_cmd',
              detail: `${formatTrustedCommandLine(spec)} failed (exit ${execRes.exitCode}): ${excerpt}`,
            }
          : undefined,
      );

      let recordedVerificationId: number | null = null;
      const recordable = spec.kind === 'check' || spec.kind === 'test';
      if (targetItemId && recordable) {
        const check = recordAttestedVerification(env.db, {
          itemId: targetItemId,
          projectKey: proj.projectKey,
          attestationTier: 'host_attested',
          executedCommand: { executable: spec.executable, args: spec.args },
          executedCwd: execRes.executedCwd,
          exitCode: execRes.exitCode,
          outputExcerpt: excerpt,
          environment: 'mcp:host_attested',
          actor: 'cli',
          allowedCheckoutRoots: [checkoutRoot, safeRealpath(checkoutRoot)],
        });
        recordedVerificationId = check.id;
      }

      results.push({
        label: spec.label,
        kind: spec.kind,
        command: formatTrustedCommandLine(spec),
        exitCode: execRes.exitCode,
        passed,
        durationMs: execRes.durationMs,
        // Never claim `host_attested` for a run that produced no verification row: the whole
        // point of the tier is that the ledger holds a tamper-proof record. Without a target item
        // (or for non-check/test kinds) nothing is recorded, so report that honestly instead.
        attestationTier: recordedVerificationId !== null ? 'host_attested' : null,
        recorded: recordedVerificationId !== null,
        verificationId: recordedVerificationId,
        outputExcerpt: excerpt,
      });
    }

    const postRm = captureWorkspaceRunmark(checkoutRoot);
    const guardrailWarnings = inspectWorkspaceGuardrailTampering(
      checkoutRoot,
      Object.keys(postRm.dirtyFileHashes),
    );
    const recordedCount = results.filter((r) => r.recorded === true).length;
    return {
      projectKey: proj.projectKey,
      itemId: targetItemId,
      ran: results.length,
      allPassed,
      codeFingerprint: postRm.codeFingerprint,
      headSha: postRm.headSha,
      ...(guardrailWarnings.length > 0 ? { guardrailWarnings } : {}),
      ...(recordedCount === 0
        ? {
            attestationWarning:
              'No host_attested verification was recorded: no target item was resolved (pass itemId, or claim the item first). Commands ran, but the results are NOT in the verification ledger and must not be reported as host-attested.',
          }
        : {}),
      results,
    };
  }

  if (toolName === 'navmark_feedback') {
    const targetRef = typeof rawArgs.targetRef === 'string' ? rawArgs.targetRef.trim() : '';
    const signal = typeof rawArgs.signal === 'string' ? rawArgs.signal.trim() : '';
    const note = typeof rawArgs.note === 'string' ? redactText(rawArgs.note.trim()).slice(0, 500) : '';
    if (!targetRef || !note) {
      throw new ValidationError('targetRef and non-empty note are required');
    }

    const activeWin = env.windowManager.getActiveWindow();
    const sessionId = activeWin?.sessionId ?? `feedback:${Date.now()}`;
    const now = nowIso();

    if (targetRef.startsWith('rule:')) {
      const ruleId = Number(targetRef.slice('rule:'.length));
      if (!Number.isInteger(ruleId) || ruleId <= 0) {
        throw new ValidationError(`Invalid rule targetRef: ${targetRef}`);
      }
      const ruleVerdict =
        signal === 'helped'
          ? 'helped'
          : signal === 'hurt'
            ? 'hurt'
            : signal === 'false_trigger'
              ? 'no_effect'
              : signal === 'confounded'
                ? 'confounded'
                : null;
      if (!ruleVerdict) {
        throw new ValidationError(
          `Unsupported signal '${signal}' for a rule target; expected helped | hurt | false_trigger | confounded`,
        );
      }

      const res = applyRuleVerdict(env.db, {
        ruleId,
        sessionId,
        verdict: ruleVerdict,
        evidence: note,
        itemId: activeWin?.itemId ?? null,
        isFalseTrigger: signal === 'false_trigger',
      });
      if (!res.ruleExists) {
        throw new NotFoundError(`Rule not found: ${ruleId}`);
      }
      return {
        recorded: true,
        applied: res.applied,
        targetRef,
        signal,
        ...(res.applied ? {} : { note: 'Verdict already recorded for this session; no counters changed.' }),
      };
    }

    if (targetRef.startsWith('topic:')) {
      const topicId = Number(targetRef.slice('topic:'.length));
      if (!Number.isInteger(topicId) || topicId <= 0) {
        throw new ValidationError(`Invalid topic targetRef: ${targetRef}`);
      }
      if (!['helped', 'hurt', 'false_trigger', 'topic_stale', 'detour'].includes(signal)) {
        throw new ValidationError(
          `Unsupported signal '${signal}' for a topic target; expected helped | hurt | false_trigger | topic_stale | detour`,
        );
      }
      const topic = showTopic(env.db, topicId);
      const helpful = signal === 'helped' ? 1 : 0;
      env.db
        .prepare(
          'INSERT INTO knowledge_topic_feedback (topic_id, helpful, note, actor, created_at) VALUES (?, ?, ?, \'ai\', ?)',
        )
        .run(topic.id, helpful, note, now);
      if (signal === 'topic_stale') {
        recordImplicitNegativeSample(env.db, {
          module: 'knowledge',
          projectKey: activeWin?.projectKey ?? topic.projectKey ?? null,
          sourceKind: 'topic_thumbs_down',
          sourceRef: `mcp-topic:${topic.id}:${Date.now()}`,
          targetKind: 'knowledge_topic',
          targetId: String(topic.id),
          aiWrongAction: 'Served stale or mismatched knowledge topic',
          humanRightAction: note,
          counterExample: `Topic #${topic.id} reported stale: ${note}`,
        });
      } else if (signal === 'detour') {
        env.windowManager.recordCommandRun(
          {
            cmd: 'feedback:detour',
            matchedContract: null,
            outputExcerpt: note,
            corroborated: false,
            passed: null,
          },
          { kind: 'wrong_hypothesis', detail: note },
        );
      }
      return { recorded: true, targetRef, signal };
    }

    if (targetRef.startsWith('item:')) {
      const rawItemId = targetRef.slice('item:'.length).trim();
      if (!rawItemId) {
        throw new ValidationError(`Invalid item targetRef: ${targetRef}`);
      }
      getItem(env.db, rawItemId);
      if (signal === 'helped') {
        env.windowManager.recordCommandRun({
          cmd: 'feedback:helped',
          matchedContract: null,
          outputExcerpt: note,
          corroborated: true,
          passed: true,
        });
        return { recorded: true, targetRef, signal };
      }
      if (signal === 'hurt' || signal === 'false_trigger' || signal === 'detour') {
        env.windowManager.recordCommandRun(
          {
            cmd: `feedback:${signal}`,
            matchedContract: null,
            outputExcerpt: note,
            corroborated: false,
            passed: null,
          },
          { kind: 'wrong_hypothesis', detail: note },
        );
        return { recorded: true, targetRef, signal };
      }
      throw new ValidationError(
        `Unsupported signal '${signal}' for an item target; expected helped | hurt | false_trigger | detour`,
      );
    }

    throw new ValidationError(`Unsupported targetRef '${targetRef}'`);
  }

  throw new NotFoundError(`Unknown MCP tool: ${toolName}`);
}

export function listMcpStaticResources(env: McpExecutionEnv): McpResourceEntry[] {
  const inferred = inferProjectFromCwd(env.db, env.defaultCwd);
  const resources: McpResourceEntry[] = [
    {
      uri: 'navmark://workspace/current',
      name: 'Current Workspace Ledger & Guardrails',
      description: 'Active items, branch bindings, trusted commands, and Runmark status for the current repo.',
      mimeType: 'application/json',
    },
    {
      uri: 'navmark://doctor',
      name: 'NavMark Health Diagnostics',
      description: 'Read-only redacted NavMark health diagnostics (SQLite driver, schema versions, agent surface, hook errors).',
      mimeType: 'application/json',
    },
  ];
  if (inferred?.projectKey) {
    resources.push({
      uri: `navmark://rules/${encodeURIComponent(inferred.projectKey)}`,
      name: `Guardrail Rules (${inferred.projectKey})`,
      description: 'Active narrow-cue guardrail rules for the current repository.',
      mimeType: 'text/markdown',
    });
    for (const item of listItems(env.db, { projectKey: inferred.projectKey, limit: 5 }).filter(
      (i) => i.status !== 'released',
    )) {
      resources.push({
        uri: `navmark://items/${item.id}`,
        name: `${item.id}: ${redactText(item.title).slice(0, 60)}`,
        description: `Handoff ledger for ${item.id} (${item.status})`,
        mimeType: 'text/markdown',
      });
    }
    for (const topic of listTopics(env.db, inferred.projectKey).slice(0, 5)) {
      resources.push({
        uri: `navmark://topics/${topic.id}`,
        name: `Topic #${topic.id}: ${redactText(topic.title).slice(0, 60)}`,
        description: `Knowledge topic (${topic.verification})`,
        mimeType: 'text/markdown',
      });
    }
  }
  return resources;
}

export async function readMcpResource(
  env: McpExecutionEnv,
  uri: string,
): Promise<{ uri: string; mimeType: string; text: string }> {
  await drainSpoolEvents(env.db, {
    navmarkHome: env.navmarkHome,
    userHome: env.userHome,
  });

  if (uri === 'navmark://doctor') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(buildRedactedDoctorReport(env), null, 2),
    };
  }

  if (uri === 'navmark://workspace/current') {
    const inferred = inferProjectFromCwd(env.db, env.defaultCwd);
    const ws = resolveGitWorkspaceFast(env.defaultCwd);
    const openItems = inferred?.projectKey
      ? listItems(env.db, { projectKey: inferred.projectKey, limit: 10 }).filter(
          (i) => i.status !== 'released',
        )
      : [];
    const trusted = inferred?.projectKey
      ? getProjectTrustedCommands(env.db, inferred.projectKey)
      : [];
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(
        {
          projectKey: inferred?.projectKey ?? null,
          cwd: inferred?.checkoutRoot ?? env.defaultCwd,
          branch: ws?.branch ?? null,
          headSha: ws?.headSha ?? null,
          trustedCommands: trusted,
          openItems: openItems.map((i) => ({
            id: i.id,
            kind: i.kind,
            title: redactText(i.title),
            status: i.status,
            nextStep: i.nextStep ? redactText(i.nextStep) : null,
          })),
        },
        null,
        2,
      ),
    };
  }

  if (uri.startsWith('navmark://items/')) {
    const itemId = decodeURIComponent(uri.slice('navmark://items/'.length));
    const detail = graphItemDetail(env.db, itemId);
    const lines = [
      `# ${detail.id}: ${redactText(detail.title)}`,
      '',
      `- Status: \`${detail.status}\` (v${detail.version})`,
      ...(detail.trackerKey ? [`- Tracker: \`${redactText(detail.trackerKey)}\``] : []),
      `- Projects: ${detail.projects.map((p) => `\`${p.projectKey}\``).join(', ') || '(none)'}`,
      '',
      '## Description',
      redactText(detail.description) || '(empty)',
      ...(detail.acceptance ? ['', '## Acceptance', redactText(detail.acceptance)] : []),
      ...(detail.latestProgress ? ['', '## Latest Progress', redactText(detail.latestProgress)] : []),
      ...(detail.nextStep ? ['', '## Next Step', redactText(detail.nextStep)] : []),
      '',
      '## Verification Checks',
      ...((detail.verificationChecks ?? []).map(
        (v) =>
          `- [${v.result}] (${v.attestationTier}) ${redactText(v.checkName)}: ${redactText(v.evidence ?? '')}`,
      ) || ['_(none)_']),
    ];
    return { uri, mimeType: 'text/markdown', text: lines.join('\n') };
  }

  if (uri.startsWith('navmark://rules/')) {
    const projectKey = decodeURIComponent(uri.slice('navmark://rules/'.length));
    const rules = listRules(env.db, { status: 'active' }).filter(
      (r) => r.projectKey === projectKey || r.projectKey === 'GLOBAL',
    );
    return {
      uri,
      mimeType: 'text/markdown',
      text: renderRulesIndexMarkdown(projectKey, rules),
    };
  }

  if (uri.startsWith('navmark://topics/')) {
    const topicId = Number(decodeURIComponent(uri.slice('navmark://topics/'.length)));
    if (!Number.isInteger(topicId) || topicId <= 0) {
      throw new ValidationError(`Invalid topic resource URI: ${uri}`);
    }
    const topic = showTopic(env.db, topicId);
    return {
      uri,
      mimeType: 'text/markdown',
      text: `# ${redactText(topic.title)}\n\n${redactText(topic.summary ?? '')}`,
    };
  }

  throw new NotFoundError(`Unknown MCP resource URI: ${uri}`);
}
