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
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';

import type { Db } from '../db/index.js';
import { listAgentSessions } from '../domain/agentSessions.js';
import { recordImplicitNegativeSample } from '../domain/correctionLoop.js';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { graphItemDetail } from '../domain/graph.js';
import { nowIso } from '../domain/ids.js';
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
  syncFastProjectCache,
} from '../domain/projects.js';
import {
  recordRuleInjections,
  renderRuleDetailMarkdown,
  renderRulesIndexMarkdown,
  selectRulesForRunContext,
} from '../domain/ruleAttribution.js';
import { listRules } from '../domain/rules.js';
import { searchAll } from '../domain/search.js';
import { getLatestItemHarvest } from '../domain/sessionHarvest.js';
import { searchTopicKnowledge } from '../domain/topicSearch.js';
import { listTopics, showTopic } from '../domain/topics.js';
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
import {
  attachPassiveSessionEvidenceToItem,
  drainSpoolEvents,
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
import type { McpObservationWindowManager } from './window.js';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceEntry {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export const NAVMARK_MCP_INSTRUCTIONS =
  'NavMark provides local-first multi-repo engineering memory and verified handoff ledgers. ' +
  'Call navmark_context before non-trivial tasks, navmark_drilldown to inspect cited rules/topics/sessions, ' +
  'navmark_item_claim + navmark_item_checkpoint to track work, and navmark_verify_run to execute attested checks.';

export const NAVMARK_MCP_TOOLS: readonly McpToolSchema[] = [
  {
    name: 'navmark_context',
    description:
      'Retrieve token-budgeted project context: active items & handoff state, verified architecture topics, narrow-cue guardrail rules, and local coding session history.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Goal, bug symptom, module path, or question (1-2000 chars).' },
        itemId: { type: 'string', description: 'Optional known item ID (e.g. BUG-0001) or external tracker key.' },
        projectKey: { type: 'string', description: 'Optional host/owner/repo or alias; inferred from cwd if omitted.' },
        cwd: { type: 'string', description: 'Current workspace path for project resolution and Runmark freshness.' },
        sources: {
          type: 'array',
          items: { type: 'string', enum: ['ledger', 'knowledge', 'rules', 'history'] },
          description: 'Subset of context sources to query (defaults to all four).',
        },
        maxChars: {
          type: 'integer',
          minimum: 4000,
          maximum: 40000,
          description: 'Character budget (default 12000).',
        },
      },
    },
  },
  {
    name: 'navmark_drilldown',
    description:
      'Read full paginated content for a referenced item ("item:BUG-0001"), topic ("topic:12"), doc ("doc:45"), guardrail rule ("rule:7"), or local history session ("session:claude-code:abc").',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: { type: 'string', description: 'Reference URI e.g. rule:7, topic:12, doc:45, item:BUG-0001, session:codex:id.' },
        page: { type: 'integer', minimum: 1, description: '1-based page number (default 1).' },
        maxChars: { type: 'integer', minimum: 1000, maximum: 32000, description: 'Page size budget (default 12000).' },
      },
    },
  },
  {
    name: 'navmark_item_claim',
    description:
      'Bind the current coding session and Git branch to an existing item, or create a deduplicated bug/requirement item.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['bind_existing', 'create_if_no_dup'] },
        itemId: { type: 'string', description: 'Existing item ID when mode is bind_existing.' },
        kind: { type: 'string', enum: ['bug', 'requirement'] },
        title: { type: 'string' },
        description: { type: 'string' },
        acceptance: { type: 'string' },
        reproductionSteps: { type: 'string' },
        trackerKey: { type: 'string', description: 'External issue key (e.g. owner/repo#42 or GH-42).' },
        cwd: { type: 'string' },
        forceCreate: { type: 'boolean', description: 'Create even when similar open items are found.' },
      },
    },
  },
  {
    name: 'navmark_item_checkpoint',
    description:
      'Update item progress, next step, status, or root cause while automatically attaching the real Git branch, HEAD SHA, and WorkspaceRunmark diff.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['itemId'],
      properties: {
        itemId: { type: 'string' },
        expectVersion: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['developing', 'pending_test', 'testing', 'pending_release', 'released'] },
        progress: { type: 'string' },
        nextStep: { type: 'string' },
        blockedReason: { type: ['string', 'null'] },
        impact: { type: 'string' },
        testFocus: { type: 'string' },
        rootCause: {
          type: 'object',
          additionalProperties: false,
          required: ['category', 'mechanism'],
          properties: {
            category: { type: 'string' },
            mechanism: { type: 'string' },
            avoidance: { type: 'string' },
            verification: { type: 'string' },
            state: { type: 'string', enum: ['draft', 'confirmed'] },
          },
        },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'navmark_verify_run',
    description:
      'Execute human-configured repository trusted_commands (check/test) directly inside NavMark (shell:false) and record tamper-proof host_attested verification results.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        itemId: { type: 'string', description: 'Optional item ID to record host_attested verification checks on.' },
        projectKey: { type: 'string' },
        cwd: { type: 'string' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['setup', 'check', 'test'] },
          description: 'Command kinds to execute (defaults to ["check", "test"]).',
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of trusted command labels to run.',
        },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
      },
    },
  },
  {
    name: 'navmark_feedback',
    description:
      'Record self-evolution feedback on a guardrail rule, knowledge topic, or debugging detour.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['targetRef', 'signal', 'note'],
      properties: {
        targetRef: { type: 'string', description: 'Target reference: rule:<id>, topic:<id>, or item:<id>.' },
        signal: { type: 'string', enum: ['helped', 'hurt', 'false_trigger', 'topic_stale', 'detour'] },
        note: { type: 'string', description: 'Concrete factual note (1-500 chars).' },
      },
    },
  },
];

export const NAVMARK_MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplate[] = [
  {
    uriTemplate: 'navmark://items/{itemId}',
    name: 'NavMark Item Handoff',
    description: 'Complete item handoff specification, verification checks, and root causes.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'navmark://rules/{projectKey}',
    name: 'NavMark Project Guardrail Rules',
    description: 'Two-tier narrow-cue experience rules index for a project.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'navmark://topics/{topicId}',
    name: 'NavMark Architecture Topic',
    description: 'Compiled or deterministic outline for a repository knowledge topic.',
    mimeType: 'text/markdown',
  },
];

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
  return new Promise((done) => {
    execFile(
      spec.executable,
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

function truncatePayloadToBudget(
  data: Record<string, unknown>,
  maxChars: number,
): { payload: Record<string, unknown>; truncated: boolean } {
  const raw = JSON.stringify(data, null, 2);
  if (raw.length <= maxChars) {
    return { payload: { ...data, budget: { maxChars, usedChars: raw.length, truncated: false } }, truncated: false };
  }

  const tiers = [
    { listCap: 5, strCap: 500 },
    { listCap: 3, strCap: 240 },
    { listCap: 2, strCap: 120 },
    { listCap: 1, strCap: 60 },
  ];
  const preserveKeys = new Set(['id', 'itemId', 'projectKey', 'ref', 'drilldownRef', 'status', 'attestationTier']);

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
    const candidate = shrink(data, '', tier.listCap, tier.strCap) as Record<string, unknown>;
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

  return {
    payload: {
      query: data.query,
      projectKey: data.projectKey ?? null,
      handoff: data.handoff ? shrink(data.handoff, '', 1, 80) : null,
      budget: { maxChars, truncated: true, note: 'Use navmark_drilldown on specific refs for full content.' },
    },
    truncated: true,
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

  const activeWin =
    toolName !== 'navmark_item_claim'
      ? await env.windowManager.touchToolActivity({
          toolName,
          cwd: argCwd,
          itemIdHint: itemHint,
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

    const inferred = inferProjectFromCwd(env.db, argCwd);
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
      const currentInputsFp = computeInputsFingerprint({
        title: detail.title,
        description: detail.description,
        acceptance: detail.acceptance,
        reproductionSteps: detail.reproductionSteps,
        trackerKey: detail.trackerKey,
        trustedCommands: trusted,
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
      const topics = projectKey
        ? searchTopicKnowledge(env.db, { query, projectKey, limit: 4, maxChars: 4000 }).hits
        : [];
      const chunks = searchKnowledge(env.db, {
        query,
        limit: 5,
        ...(projectKey ? { projectKey } : {}),
      }).hits;
      out.knowledge = {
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
    if (sources.has('rules') && projectKey) {
      const selected = selectRulesForRunContext(env.db, {
        projectKey,
        itemId: detail?.id ?? null,
        queryText: query,
      });
      selectedRuleCueScores = selected.cueScores;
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

    if (sources.has('history')) {
      const hist = await searchHistory(env.db, env.historyDb, {
        query,
        projectKey,
        cwd: inferred?.checkoutRoot ?? argCwd,
        limit: 5,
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
    if (sources.has('knowledge')) {
      const deliveredTopicIds = (deliveredKnowledge?.topics ?? [])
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
    if (winForLog && deliveredRules?.inlineHighMatch?.length) {
      const deliveredRuleIds = deliveredRules.inlineHighMatch
        .map((r) => Number(r?.ruleId))
        .filter((id) => Number.isInteger(id) && id > 0);
      if (deliveredRuleIds.length > 0) {
        recordRuleInjections(env.db, {
          sessionId: winForLog.sessionId,
          itemId: detail?.id ?? winForLog.itemId,
          inlineRules: deliveredRuleIds,
          cueScores: selectedRuleCueScores,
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
        recordRuleInjections(env.db, {
          sessionId: activeWin.sessionId,
          itemId: activeWin.itemId,
          onDemandReadRuleIds: [rule.id],
        });
      }
      return {
        ref,
        ruleId: rule.id,
        status: rule.status,
        markdown: renderRuleDetailMarkdown(rule),
      };
    }

    if (ref.startsWith('topic:')) {
      const topicId = Number(ref.slice('topic:'.length));
      if (!Number.isInteger(topicId) || topicId <= 0) {
        throw new ValidationError(`Invalid topic ref: ${ref}`);
      }
      const full = showTopic(env.db, topicId);
      const body = redactText(full.summary ?? '');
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
      return {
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
      };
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
      return {
        ref,
        session: histRead.session,
        page,
        totalMessages: histRead.window.total,
        hasMore: histRead.window.hasMore,
        messages: histRead.messages,
      };
    }

    throw new ValidationError(
      `Unsupported drilldown ref '${ref}' (expected item:*, topic:*, doc:*, rule:*, or session:*:*)`,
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
        const attached = attachPassiveSessionEvidenceToItem(env.db, hs.sessionId, claimedItem.id);
        retroactiveVerifications += attached.attachedVerifications;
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
          ? { blockedReason: rawArgs.blockedReason }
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

    const activeWin = env.windowManager.getActiveWindow();
    const targetItemId = itemHint ?? activeWin?.itemId ?? null;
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
      if (targetItemId && (spec.kind === 'check' || spec.kind === 'test')) {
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
        attestationTier: 'host_attested',
        verificationId: recordedVerificationId,
        outputExcerpt: excerpt,
      });
    }

    const postRm = captureWorkspaceRunmark(checkoutRoot);
    return {
      projectKey: proj.projectKey,
      itemId: targetItemId,
      ran: results.length,
      allPassed,
      codeFingerprint: postRm.codeFingerprint,
      headSha: postRm.headSha,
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
      if (signal === 'helped' || signal === 'hurt') {
        env.db
          .prepare(
            `INSERT INTO rule_evaluation (rule_id, session_id, item_id, mount_tier, cue_score, actually_read, verdict, evidence, evaluated_at, created_at)
             VALUES (?, ?, ?, 'on_demand_read', 2, 1, ?, ?, ?, ?)
             ON CONFLICT(rule_id, session_id) DO UPDATE SET
               verdict = excluded.verdict,
               evidence = excluded.evidence,
               evaluated_at = excluded.evaluated_at`,
          )
          .run(ruleId, sessionId, activeWin?.itemId ?? null, signal, note, now, now);

        const col = signal === 'helped' ? 'helped_count' : 'hurt_count';
        env.db
          .prepare(
            `UPDATE rule SET ${col} = ${col} + 1, ${signal === 'helped' ? 'last_helped_at = ?,' : ''} updated_at = ? WHERE id = ?`,
          )
          .run(...(signal === 'helped' ? [now, now, ruleId] : [now, ruleId]));
      } else if (signal === 'false_trigger') {
        env.db
          .prepare('UPDATE rule SET false_trigger_count = false_trigger_count + 1, updated_at = ? WHERE id = ?')
          .run(now, ruleId);
      }
      return { recorded: true, targetRef, signal };
    }

    if (targetRef.startsWith('topic:')) {
      const topicId = Number(targetRef.slice('topic:'.length));
      if (!Number.isInteger(topicId) || topicId <= 0) {
        throw new ValidationError(`Invalid topic targetRef: ${targetRef}`);
      }
      const helpful = signal === 'helped' ? 1 : 0;
      env.db
        .prepare(
          'INSERT INTO knowledge_topic_feedback (topic_id, helpful, note, actor, created_at) VALUES (?, ?, ?, \'ai\', ?)',
        )
        .run(topicId, helpful, note, now);
      if (signal === 'topic_stale') {
        recordImplicitNegativeSample(env.db, {
          module: 'knowledge',
          projectKey: activeWin?.projectKey ?? null,
          sourceKind: 'topic_thumbs_down',
          sourceRef: `mcp-topic:${topicId}:${Date.now()}`,
          targetKind: 'knowledge_topic',
          targetId: String(topicId),
          aiWrongAction: 'Served stale or mismatched knowledge topic',
          humanRightAction: note,
          counterExample: `Topic #${topicId} reported stale: ${note}`,
        });
      }
      return { recorded: true, targetRef, signal };
    }

    if (targetRef.startsWith('item:') || signal === 'detour') {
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
      return { recorded: true, targetRef, signal };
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
