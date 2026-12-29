/**
 * Primary `/api` router for NavMark (`src/server/routes/api.ts`).
 *
 * All responses are JSON (except `/export` file downloads and `/plugins/:pluginId/assets/*` streams).
 * Every error bubbles up to `createApp`'s `onError` handler for centralized redaction and status mapping.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { Hono, type Context } from 'hono';

import type { Db } from '../../db/index.js';
import { SCHEMA_VERSION } from '../../db/schema.js';
import {
  createItemFromActivity,
  ignoreActivity,
  linkActivity,
  listActivities,
} from '../../domain/activity.js';
import {
  SUPPORTED_AGENTS,
} from '../../domain/agentIntegration.js';
import {
  aiConfigOf,
  createAiTransport,
  diagnoseAiConnectivityError,
  discoverAiModels,
  inspectAiKeyMetadata,
  probeLocalAiEndpoints,
  testAiDraftConnection,
  validateAiBaseUrl,
} from '../../domain/aiProvider.js';
import {
  evaluateItemArchitectureGate,
  getProjectArchitecture,
  promoteClauseToProjectRule,
  saveItemArchContract,
  saveItemArchWaiver,
} from '../../domain/architecture.js';
import {
  getDualTokenSummary,
  setEvalDailyTokenLimit,
} from '../../domain/automationAudit.js';
import {
  evolveBoardIntelligence,
  listLifecycleProposals,
  listWorkstreams,
  resolveLifecycleProposal,
  ungroupWorkstream,
} from '../../domain/boardIntelligence.js';
import { suggestedQuickTagsForModule } from '../../domain/correctionLoop.js';
import { deleteItem } from '../../domain/deleteItem.js';
import { enrichItemDetailMeta, enrichProjectDetailMeta } from '../../domain/detailEnrichment.js';
import {
  listDocDigests,
  queueDocDigests,
  recordDocDigestText,
  type DigestState,
} from '../../domain/docDigest.js';
import { AppError, ConflictError, ValidationError } from '../../domain/errors.js';
import { listExecutions } from '../../domain/executions.js';
import {
  EXPERIENCE_PROMPT_MAX_CHARS,
  EXPERIENCE_PROMPT_MAX_RULES,
} from '../../domain/experienceDistill.js';
import { exportJson, exportMarkdown } from '../../domain/export.js';
import {
  applyKnownRelations,
  getUniverse,
  graphItemDetail,
  listRelations,
  projectHistory,
  projectOverview,
  saveRelation,
} from '../../domain/graph.js';
import {
  historyInsight,
  readHistory,
  refreshHistory,
  searchHistory,
  type HistoryInsightMode,
} from '../../domain/history.js';
import { nowIso } from '../../domain/ids.js';
import {
  agentHomeDir,
  clearManagedAiKey,
  configuredProjectRoots,
  DEFAULT_LAUNCH_TARGETS,
  defaultEvalConfig,
  defaultInstallationConfig,
  expandTilde,
  initializeInstallation,
  isValidTimeZone,
  normalizeEvalConfig,
  readInstallation,
  resolveServerLocalDeviceId,
  writeInstallation,
  writeManagedAiKey,
  type InstallationAi,
  type InstallationPluginEntry,
  type InstallationSchedule,
} from '../../domain/installation.js';
import { itemWorkdir } from '../../domain/itemContext.js';
import { copyItemContext } from '../../domain/itemCopy.js';
import {
  removeItemRelation,
  saveItemRelation,
  setBugOrigin,
} from '../../domain/itemRelations.js';
import {
  addBranchLink,
  addProjectLink,
  createItem,
  getItemDetail,
  listItems,
  reassignItemProject,
  setDelivery,
  updateItem,
  type UpdateItemInput,
} from '../../domain/items.js';
import {
  listProjectKnowledge,
  readKnowledgeSource,
  reindexKnowledge,
} from '../../domain/knowledge.js';
import {
  knowledgeMetrics,
  recordKnowledgeRead,
  recordTopicFeedback,
} from '../../domain/knowledgeMetrics.js';
import { searchProjectKnowledge } from '../../domain/knowledgeSearch.js';
import {
  beginMaintenanceRun,
  defaultMaintenanceRunner,
  ensureSchedulerState,
  executeMaintenanceRun,
  listMaintenanceRuns,
  schedulerState,
} from '../../domain/maintenance.js';
import {
  OBSERVATION_KINDS,
  listObservations,
  type ObservationKind,
  type ObservationState,
} from '../../domain/observations.js';
import {
  ackOutboxMessage,
  ackOutboxUpToCursor,
  dispatchPendingOutbox,
  enqueueOutboxMessage,
  getOutboxUnreadSummary,
  listOutboxMessages,
  listRecentPastMessages,
} from '../../domain/outbox.js';
import {
  getItemPlainBrief,
  refreshItemPlainBrief,
} from '../../domain/plainBrief.js';
import { redactText } from '../../domain/projectKey.js';
import {
  getProjectTrustedCommands,
  listProjects,
  probeProjectCandidateCommands,
  projectRepoUrl,
  projectSummary,
  requireProject,
  setProjectFlags,
  setProjectTrustedCommands,
  syncFastProjectCache,
} from '../../domain/projects.js';
import { applyRuleVerdict } from '../../domain/ruleAttribution.js';
import {
  clearDraftRootCauses,
  confirmRootCause,
  confirmRule,
  createRule,
  deleteDraftRootCause,
  listRootCauses,
  listRules,
  retireCandidateRules,
  retireRule,
  ruleCandidates,
  updateRuleCheckSpec,
  updateRulePropagation,
  validateArchCheckSpec,
} from '../../domain/rules.js';
import { ingestScanSnapshot } from '../../domain/scanIngestion.js';
import { searchAll } from '../../domain/search.js';
import { probeCliCrossJudges } from '../../domain/sessionEval.js';
import { getStatusReport, publicStatusReport } from '../../domain/status.js';
import { getSystemStatus, publicSystemStatus } from '../../domain/systemStatus.js';
import {
  browseLocalDirectories,
  inspectAgentConnectors,
  toggleAgentConnector,
} from '../../domain/systemSettings.js';
import {
  autoProposeTopics,
  listTopics,
  projectKnowledgeNav,
  proposeTopics,
  recompileTopicWithAi,
  recordTopicSummary,
  showTopic,
  synthesizeDeterministicTopicOutline,
  type TopicVerification,
} from '../../domain/topics.js';
import {
  BUG_ORIGIN_KINDS,
  DEFAULT_PORT,
  ITEM_KINDS,
  ITEM_RELATION_KINDS,
  ITEM_STATUSES,
  type Actor,
  type BugOriginKind,
  type DeliveryEntry,
  type ItemKind,
  type ItemRelationKind,
  type ItemStatus,
  type LaunchTarget,
  type LocaleCode,
} from '../../domain/types.js';
import { getWorkbench } from '../../domain/workbench.js';
import {
  getItemWorkbenchDetail,
  getWorkflowSummaryAsync,
} from '../../domain/workflow.js';
import { idempotentMutation } from '../../domain/worklinks.js';
import {
  CONNECTABLE_AGENTS,
  connectAgentHooks,
  type ConnectableAgent,
} from '../../hooks/index.js';
import { syncProjectDependencies } from '../../indexer/dependencies.js';
import { fullScan } from '../../indexer/fullScan.js';
import { findAiPreset } from '../../shared/aiPresets.js';
import { normalizeLocale } from '../../shared/i18n/index.js';
import { LAUNCH_TARGET_HINTS, LAUNCH_TARGET_LABELS } from '../../shared/launchLinks.js';
import { isLocalRequest, isOwnMachineRequest } from '../access.js';
import {
  collectItemExternalOrigins,
  createPluginContext,
  distillExperienceWithPlugins,
  drainAndDeliverOutboxWithPlugins,
  getActivePluginSurface,
  getPrimaryRuntimeQuota,
  launchWithPlugins,
  listTrackerCommentHistoryViaPlugins,
  scheduleItemTrackerCommentSync,
  syncItemTrackerCommentViaPlugins,
  type LoadedPluginSummary,
} from '../wave2Bridge.js';
import { createAutomationRoutes } from './automation.js';
import { createInboxRoutes } from './inbox.js';
import { createSessionRoutes } from './sessions.js';
import { createWorkRoutes } from './work.js';

type Body = Record<string, unknown>;

const UPDATE_FIELDS = [
  'title',
  'description',
  'status',
  'priority',
  'acceptance',
  'latestProgress',
  'nextStep',
  'blockedReason',
  'impact',
  'testFocus',
  'reproductionSteps',
  'trackerType',
  'trackerKey',
  'trackerUrl',
] as const;

async function readJson(c: Context): Promise<Body> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ValidationError('Request body must be valid JSON (object expected)');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('Request body must be a JSON object');
  }
  return raw as Body;
}

function optionalString(body: Body, key: string): string | null | undefined {
  if (!(key in body)) return undefined;
  const value = body[key];
  if (value === null) return null;
  if (typeof value === 'string') return value;
  throw new ValidationError(`Field '${key}' must be a string or null`);
}

function requiredString(body: Body, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`Field '${key}' cannot be empty`);
  }
  return value;
}

function mutationKey(c: Context, body?: Body): string {
  const key = c.req.header('Idempotency-Key') ?? optionalString(body ?? {}, 'idempotencyKey');
  if (typeof key !== 'string' || !key.trim()) {
    throw new ValidationError('This write operation requires an Idempotency-Key header');
  }
  return key.trim();
}

function optionalBoolean(body: Body, key: string): boolean | undefined {
  if (!(key in body)) return undefined;
  const value = body[key];
  if (typeof value !== 'boolean') {
    throw new ValidationError(`Field '${key}' must be a boolean`);
  }
  return value;
}

function optionalNumber(body: Body, key: string): number | undefined {
  if (!(key in body)) return undefined;
  const value = body[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`Field '${key}' must be a finite number`);
  }
  return value;
}

function parseActor(value: unknown): Actor | undefined {
  if (value === undefined) return undefined;
  if (
    value === 'human' ||
    value === 'ai' ||
    value === 'cli' ||
    value === 'scanner' ||
    value === 'hook' ||
    value === 'mcp' ||
    (typeof value === 'string' && value.startsWith('ai:'))
  ) {
    return value as Actor;
  }
  throw new ValidationError('Invalid actor identifier');
}

function parseStatusList(value: string | undefined): ItemStatus[] | undefined {
  if (!value) return undefined;
  const parts = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) return undefined;
  for (const part of parts) {
    if (!(ITEM_STATUSES as readonly string[]).includes(part)) {
      throw new ValidationError(`Invalid item status '${part}' (valid: ${ITEM_STATUSES.join(', ')})`);
    }
  }
  return parts as ItemStatus[];
}

function parseKindList(value: string | undefined): ItemKind[] | undefined {
  if (!value) return undefined;
  const parts = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) return undefined;
  for (const part of parts) {
    if (!(ITEM_KINDS as readonly string[]).includes(part)) {
      throw new ValidationError(`Invalid item kind '${part}' (valid: ${ITEM_KINDS.join(', ')})`);
    }
  }
  return parts as ItemKind[];
}

function parseLimit(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new ValidationError('limit must be a non-negative integer');
  return Math.floor(n);
}

function parseDelivery(body: Body): DeliveryEntry[] | undefined {
  if (!('delivery' in body) || body.delivery === undefined) return undefined;
  const raw = body.delivery;
  if (!Array.isArray(raw)) throw new ValidationError('delivery must be an array');
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ValidationError(`delivery[${index}] must be a { text, done } object`);
    }
    const record = entry as Body;
    if (typeof record.text !== 'string' || record.text.trim().length === 0) {
      throw new ValidationError(`delivery[${index}].text cannot be empty`);
    }
    return { text: record.text, done: record.done === true };
  });
}

function parseExpectVersion(c: Context, body: Body): number | undefined {
  const fromBody = optionalNumber(body, 'expectVersion');
  const header = c.req.header('If-Match');
  const fromHeader =
    header === undefined
      ? undefined
      : Number.parseInt(header.replace(/^W\//i, '').replace(/"/g, '').trim(), 10);
  if (header !== undefined && (fromHeader === undefined || !Number.isFinite(fromHeader))) {
    throw new ValidationError('If-Match header must be a numeric version');
  }
  if (fromBody !== undefined && fromHeader !== undefined && fromBody !== fromHeader) {
    throw new ValidationError('If-Match header does not match body expectVersion');
  }
  return fromBody ?? fromHeader;
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  return `${JSON.stringify(value, null, 2)}\n`;
}

function localOnlyError(c: Context) {
  return c.json(
    {
      code: 'local_only',
      message:
        'This action touches local workspaces or local coding agents and is only allowed from the host machine.',
    },
    403,
  );
}

function parseIntegerParam(raw: string | undefined, label: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ValidationError(`${label} must be a positive integer`);
  }
  return n;
}

function toPluginSummaryViews(summaries: readonly LoadedPluginSummary[]) {
  return summaries.map((s) => ({
    ...s,
    name: s.displayName,
    source: 'config' as const,
    status: s.status === 'loaded' ? ('active' as const) : ('error' as const),
  }));
}

export function createApiRoutes(db: Db): Hono {
  const api = new Hono();

  api.route('/', createWorkRoutes(db));
  api.route('/', createInboxRoutes(db));
  api.route('/', createSessionRoutes(db));
  api.route('/', createAutomationRoutes(db));

  api.get('/health', (c) =>
    c.json({
      ok: true,
      service: 'navmark',
      schemaVersion: SCHEMA_VERSION,
      protocolVersion: 1,
      defaultPort: DEFAULT_PORT,
    }),
  );

  api.get('/bootstrap', async (c) => {
    const surface = await getActivePluginSurface();
    const install = readInstallation();
    const locale: LocaleCode = install.config?.locale ?? 'en';
    const configuredDefault = install.config?.defaultRuntime;
    const defaultRuntime =
      surface.agentRuntimes.find((r) => r.adapter.id === configuredDefault)?.adapter.id ??
      surface.agentRuntimes[0]?.adapter.id ??
      'claude-cli';

    const builtinLaunchTargets = DEFAULT_LAUNCH_TARGETS.map((id) => ({
      id,
      label: LAUNCH_TARGET_LABELS[id],
      hint: LAUNCH_TARGET_HINTS[id],
      source: 'builtin' as const,
    }));
    const pluginLaunchTargets = surface.launchTargets.map((lt) => ({
      id: lt.id,
      label: lt.label,
      hint: lt.hint ?? lt.label,
      source: 'plugin' as const,
    }));

    const configuredPort = install.config?.server.port ?? DEFAULT_PORT;

    return c.json({
      brand: 'navmark',
      defaultPort: configuredPort,
      locale,
      local: isOwnMachineRequest(c),
      defaultRuntime,
      plugins: toPluginSummaryViews(surface.summaries),
      runtimes: surface.agentRuntimes.map(({ pluginId, adapter }) => ({
        id: adapter.id,
        pluginId,
        displayName: adapter.displayName,
        capabilities: adapter.capabilities,
      })),
      inboxSources: surface.inboxSources.map(({ pluginId, adapter }) => ({
        id: adapter.id,
        pluginId,
        label: adapter.label,
        supportsWebhook: Boolean(adapter.handleWebhook),
        supportsPoll: Boolean(adapter.pollEvents),
      })),
      issueTrackers: surface.issueTrackers.map(({ pluginId, adapter }) => ({
        id: adapter.id,
        pluginId,
        label: adapter.label,
      })),
      launchTargets: [...builtinLaunchTargets, ...pluginLaunchTargets],
      quickTags: surface.quickTags,
    });
  });

  api.get('/workbench', (c) => c.json(getWorkbench(db)));

  api.get('/workflow/summary', async (c) => {
    const ownMachine = isOwnMachineRequest(c);
    const surface = await getActivePluginSurface();
    const runtimeQuota = await getPrimaryRuntimeQuota(db, surface);
    return c.json(
      await getWorkflowSummaryAsync(db, {
        probeLocalGit: ownMachine,
        projectClassifier: surface.projectClassifier?.adapter ?? null,
        runtimeQuota,
      }),
    );
  });

  api.get('/workbench/items/:id', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const sessionId = c.req.query('sessionId')?.trim() || undefined;
    const ownMachine = isOwnMachineRequest(c);
    const surface = await getActivePluginSurface();
    const rawDetail = getItemDetail(db, id);
    const [externalOrigins, runtimeQuota] = await Promise.all([
      ownMachine ? collectItemExternalOrigins(db, rawDetail, surface) : Promise.resolve([]),
      getPrimaryRuntimeQuota(db, surface),
    ]);
    return c.json(
      getItemWorkbenchDetail(db, id, {
        probeLocalGit: ownMachine,
        issueTrackers: surface.issueTrackers.map((t) => t.adapter),
        docProviders: surface.docProviders,
        briefExtractor: surface.briefExtractor?.adapter ?? null,
        projectClassifier: surface.projectClassifier?.adapter ?? null,
        ...(sessionId ? { sessionId } : {}),
        externalOrigins,
        runtimeQuota,
      }),
    );
  });

  api.post('/launch', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const body = await readJson(c);
    const target = requiredString(body, 'target').trim() as LaunchTarget;
    const rawItemId = optionalString(body, 'itemId')?.trim() || undefined;
    const rawProjectKey = optionalString(body, 'projectKey')?.trim() || undefined;
    const subject = optionalString(body, 'subject')?.trim();
    const itemId = subject === 'project' ? undefined : rawItemId;
    const projectKey = subject === 'item' && rawItemId ? undefined : rawProjectKey;
    const result = await launchWithPlugins(db, {
      target,
      ...(itemId ? { itemId } : {}),
      ...(projectKey ? { projectKey } : {}),
    });
    return c.json({
      launched: true,
      ...result,
      result,
    });
  });

  // ------------------------------------------------------------------ Board Intelligence & Workstreams

  api.get('/board/intelligence', (c) => {
    const includeArchived = c.req.query('includeArchived') === '1';
    return c.json({
      workstreams: listWorkstreams(db, {
        status: includeArchived ? 'all' : 'active',
      }),
      proposals: listLifecycleProposals(db, { state: 'pending' }),
    });
  });

  api.post('/board/evolve', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const body = await readJson(c).catch(() => ({} as Body));
    const surface = await getActivePluginSurface();
    const result = await evolveBoardIntelligence(db, {
      triggerSource: 'manual',
      autoApplyHighConfidence: body.autoApplyHighConfidence !== false,
      distillReleasedBugs: body.distillReleasedBugs !== false,
      lifecyclePolicy: surface.lifecyclePolicy?.adapter ?? null,
      pluginContext: surface.lifecyclePolicy
        ? createPluginContext(db, surface.lifecyclePolicy.pluginId)
        : null,
    });
    return c.json({
      result,
      workstreams: listWorkstreams(db, { status: 'active' }),
      proposals: listLifecycleProposals(db, { state: 'pending' }),
    });
  });

  api.delete('/board/workstreams/:id', (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    return c.json(ungroupWorkstream(db, c.req.param('id')));
  });

  api.post('/board/proposals/:id/resolve', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const id = parseIntegerParam(c.req.param('id'), 'Proposal ID');
    const body = await readJson(c);
    const action =
      body.action === 'dismiss' ? 'dismiss' : body.action === 'apply' ? 'apply' : null;
    if (!action) throw new ValidationError("action must be 'apply' or 'dismiss'");
    const res = resolveLifecycleProposal(db, id, action);
    return c.json(res);
  });

  // ------------------------------------------------------------------ Observations & Executions

  api.get('/events', (c) => {
    const state = c.req.query('state');
    const kind = c.req.query('kind');
    if (state !== undefined && !['pending', 'linked', 'dismissed'].includes(state)) {
      throw new ValidationError('state must be pending, linked, or dismissed');
    }
    if (kind !== undefined && !OBSERVATION_KINDS.includes(kind as ObservationKind)) {
      throw new ValidationError('Invalid observation kind');
    }
    const limit = Number(c.req.query('limit') ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new ValidationError('limit must be between 1 and 500');
    }
    const events = listObservations(db, {
      ...(state ? { state: state as ObservationState } : {}),
      ...(kind ? { kind: kind as ObservationKind } : {}),
      ...(c.req.query('project') ? { projectKey: c.req.query('project') as string } : {}),
      limit,
    });
    return c.json({ events, count: events.length });
  });

  api.get('/items/:id/executions', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    getItemDetail(db, id);
    const limit = Number(c.req.query('limit') ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new ValidationError('limit must be between 1 and 500');
    }
    const executions = listExecutions(db, { itemId: id, limit });
    return c.json({ executions, count: executions.length });
  });

  // ------------------------------------------------------------------ System, Locale & Plugins

  api.get('/status', (c) => {
    const report = getStatusReport(db);
    return c.json(c.get('navmarkRemoteAnonymous' as never) ? publicStatusReport(report) : report);
  });

  const renderSystemStatusResponse = async (c: Context) => {
    const status = getSystemStatus(db);
    const surface = await getActivePluginSurface();
    const isRemote = Boolean(c.get('navmarkRemoteAnonymous' as never)) || !isLocalRequest(c);
    const out = isRemote ? publicSystemStatus(status) : status;
    return c.json({
      ...out,
      plugins: toPluginSummaryViews(surface.summaries),
    });
  };

  api.get('/system', renderSystemStatusResponse);
  api.get('/system/status', renderSystemStatusResponse);

  api.get('/plugins', async (c) => {
    const force = c.req.query('reload') === '1';
    const surface = await getActivePluginSurface(force);
    return c.json({
      plugins: toPluginSummaryViews(surface.summaries),
      runtimes: surface.agentRuntimes.map((r) => ({
        id: r.adapter.id,
        pluginId: r.pluginId,
        displayName: r.adapter.displayName,
      })),
      inboxSources: surface.inboxSources.map((s) => ({
        id: s.adapter.id,
        pluginId: s.pluginId,
        label: s.adapter.label,
      })),
      issueTrackers: surface.issueTrackers.map((t) => ({
        id: t.adapter.id,
        pluginId: t.pluginId,
        label: t.adapter.label,
      })),
    });
  });

  api.get('/system/launch-targets', async (c) => {
    const surface = await getActivePluginSurface();
    return c.json({
      targets: [
        ...DEFAULT_LAUNCH_TARGETS,
        ...surface.launchTargets.map((lt) => lt.id),
      ],
      pluginTargets: surface.launchTargets.map((lt) => ({
        id: lt.id,
        label: lt.label,
        hint: lt.hint ?? lt.label,
      })),
      local: isOwnMachineRequest(c),
    });
  });

  api.patch('/system/locale', async (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const body = await readJson(c);
    const locale = normalizeLocale(typeof body.locale === 'string' ? body.locale : 'en');
    const config = writeInstallation({ locale });
    return c.json({ locale: config.locale, config });
  });

  const handleSystemSetup = async (c: Context) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const body = await readJson(c);
    const existing = readInstallation().config;
    const base = existing ?? defaultInstallationConfig();

    let projectRoots = base.projectRoots;
    if ('projectRoots' in body && body.projectRoots !== undefined) {
      const roots = body.projectRoots;
      if (
        !Array.isArray(roots) ||
        roots.some((root) => typeof root !== 'string' || !root.trim())
      ) {
        throw new ValidationError('projectRoots must be an array of non-empty directory paths');
      }
      projectRoots = (roots as string[]).map((r) => r.trim());
    }

    const agents = body.agents;
    if (
      agents !== undefined &&
      (!Array.isArray(agents) ||
        agents.some((agent) => !(SUPPORTED_AGENTS as readonly string[]).includes(String(agent))))
    ) {
      throw new ValidationError(`agents may only include: ${SUPPORTED_AGENTS.join(', ')}`);
    }

    let nextSchedule: InstallationSchedule = base.schedule;
    if ('schedule' in body && body.schedule !== undefined) {
      const schedule = body.schedule;
      if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) {
        throw new ValidationError('schedule must be an object');
      }
      const scheduleRaw = schedule as Record<string, unknown>;
      if (
        typeof scheduleRaw.enabled !== 'boolean' ||
        typeof scheduleRaw.time !== 'string' ||
        typeof scheduleRaw.timezone !== 'string'
      ) {
        throw new ValidationError('schedule requires enabled, time (HH:mm), and timezone');
      }
      if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(scheduleRaw.time)) {
        throw new ValidationError('schedule.time must match HH:mm');
      }
      if (!isValidTimeZone(scheduleRaw.timezone)) {
        throw new ValidationError(
          `schedule.timezone is not a valid IANA time zone: ${scheduleRaw.timezone}`,
        );
      }
      nextSchedule = {
        enabled: scheduleRaw.enabled,
        time: scheduleRaw.time,
        timezone: scheduleRaw.timezone,
      };
    }

    const aiObj =
      'ai' in body && body.ai !== undefined
        ? (() => {
            if (!body.ai || typeof body.ai !== 'object' || Array.isArray(body.ai)) {
              throw new ValidationError('ai must be an object');
            }
            return body.ai as Record<string, unknown>;
          })()
        : undefined;

    if ('apiKey' in body && body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== 'string') {
      throw new ValidationError("Field 'apiKey' must be a string");
    }
    if (aiObj && 'apiKey' in aiObj && aiObj.apiKey !== undefined && aiObj.apiKey !== null && typeof aiObj.apiKey !== 'string') {
      throw new ValidationError("Field 'ai.apiKey' must be a string");
    }

    const submittedApiKey =
      typeof body.apiKey === 'string'
        ? body.apiKey.trim()
        : aiObj && typeof aiObj.apiKey === 'string'
          ? aiObj.apiKey.trim()
          : '';
    const shouldClearKey =
      body.clearApiKey === true || Boolean(aiObj && aiObj.clearApiKey === true);

    const topProvider =
      typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : undefined;
    const rawProvider =
      aiObj && typeof aiObj.provider === 'string' && aiObj.provider.trim()
        ? aiObj.provider.trim()
        : topProvider ?? base.ai.provider;
    const matchedPreset = findAiPreset(rawProvider);

    let nextMode: InstallationAi['mode'] = base.ai.mode;
    if (aiObj && 'mode' in aiObj && aiObj.mode !== undefined) {
      if (aiObj.mode !== 'disabled' && aiObj.mode !== 'openai-compatible') {
        throw new ValidationError('ai.mode must be disabled or openai-compatible');
      }
      nextMode = aiObj.mode;
    } else if (topProvider === 'disabled') {
      nextMode = 'disabled';
    } else if (
      topProvider ||
      typeof body.baseUrl === 'string' ||
      typeof body.model === 'string' ||
      submittedApiKey.length > 0
    ) {
      nextMode = 'openai-compatible';
    }

    const rawBaseUrl =
      aiObj && 'baseUrl' in aiObj
        ? typeof aiObj.baseUrl === 'string'
          ? aiObj.baseUrl.trim()
          : ''
        : typeof body.baseUrl === 'string'
          ? body.baseUrl.trim()
          : matchedPreset?.baseUrl || base.ai.baseUrl || '';

    const rawModel =
      aiObj && 'model' in aiObj
        ? typeof aiObj.model === 'string'
          ? aiObj.model.trim()
          : ''
        : typeof body.model === 'string'
          ? body.model.trim()
          : base.ai.model || matchedPreset?.recommendedModels[0] || '';

    const validatedBaseUrl =
      nextMode === 'openai-compatible' && rawBaseUrl
        ? validateAiBaseUrl(rawBaseUrl)
        : rawBaseUrl
          ? validateAiBaseUrl(rawBaseUrl)
          : undefined;

    let nextTokenFile: string | undefined =
      aiObj && 'tokenFile' in aiObj
        ? typeof aiObj.tokenFile === 'string' && aiObj.tokenFile.trim()
          ? aiObj.tokenFile.trim()
          : undefined
        : base.ai.tokenFile;

    if (shouldClearKey) {
      clearManagedAiKey(base.ai.tokenFile);
      nextTokenFile = undefined;
    }

    if (submittedApiKey.length > 0) {
      nextTokenFile = writeManagedAiKey(submittedApiKey);
    }

    const cleanAi: InstallationAi =
      nextMode === 'disabled'
        ? {
            mode: 'disabled',
            ...(nextTokenFile ? { tokenFile: nextTokenFile } : {}),
          }
        : {
            mode: 'openai-compatible',
            ...(rawProvider && rawProvider !== 'disabled' ? { provider: rawProvider } : {}),
            ...(validatedBaseUrl ? { baseUrl: validatedBaseUrl } : {}),
            ...(rawModel ? { model: rawModel } : {}),
            ...(nextTokenFile ? { tokenFile: nextTokenFile } : {}),
          };

    const scanMode = body.scanMode;
    if (scanMode !== undefined && scanMode !== 'local' && scanMode !== 'upload-only') {
      throw new ValidationError('scanMode must be local or upload-only');
    }

    const locale =
      typeof body.locale === 'string' ? normalizeLocale(body.locale) : undefined;
    const defaultRuntime =
      typeof body.defaultRuntime === 'string' && body.defaultRuntime.trim()
        ? body.defaultRuntime.trim()
        : undefined;

    let plugins: InstallationPluginEntry[] | undefined;
    if (Array.isArray(body.plugins)) {
      const findExistingOptions = (pkg: string): Record<string, unknown> | undefined => {
        const expanded = expandTilde(pkg);
        const matched = base.plugins.find(
          (p) => p.package === pkg || expandTilde(p.package) === expanded,
        );
        return matched?.options;
      };
      plugins = body.plugins.flatMap((entry) => {
        if (typeof entry === 'string' && entry.trim()) {
          const pkg = entry.trim();
          const preserved = findExistingOptions(pkg);
          return [{ package: pkg, ...(preserved ? { options: preserved } : {}) }];
        }
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { package?: unknown }).package === 'string'
        ) {
          const pkg = (entry as { package: string }).package.trim();
          if (!pkg) return [];
          const rawOptions = (entry as { options?: unknown }).options;
          const hasExplicitOptions =
            rawOptions !== null && typeof rawOptions === 'object' && !Array.isArray(rawOptions);
          const options = hasExplicitOptions
            ? (rawOptions as Record<string, unknown>)
            : findExistingOptions(pkg);
          return [{ package: pkg, ...(options ? { options } : {}) }];
        }
        return [];
      });
    }

    const currentDb = db.name && db.name !== ':memory:' ? resolve(db.name) : null;
    const currentRuntime = !existing && currentDb ? { dbPath: currentDb } : {};

    const nextEval =
      'eval' in body && body.eval !== undefined
        ? normalizeEvalConfig({ ...(base.eval ?? defaultEvalConfig()), ...(body.eval as Record<string, unknown>) })
        : undefined;

    const config = initializeInstallation({
      projectRoots,
      ...(Array.isArray(agents) ? { agents: agents as string[] } : {}),
      ...(locale ? { locale } : {}),
      ...(defaultRuntime ? { defaultRuntime } : {}),
      ...(plugins ? { plugins } : {}),
      ...(scanMode ? { scanMode: scanMode as 'local' | 'upload-only' } : {}),
      ...(nextEval ? { eval: nextEval } : {}),
      schedule: nextSchedule,
      ai: cleanAi,
      ...currentRuntime,
    });
    if (nextEval) {
      setEvalDailyTokenLimit(db, nextEval.dailyTokenLimit);
    }

    const surface = await getActivePluginSurface(true);
    const updatedStatus = getSystemStatus(db);
    return c.json({
      config,
      aiKey: inspectAiKeyMetadata(config.ai),
      restartRequired: false,
      status: { ...updatedStatus, plugins: toPluginSummaryViews(surface.summaries) },
    });
  };

  api.post('/system/setup', handleSystemSetup);
  api.put('/system/setup', handleSystemSetup);

  api.get('/system/eval', async (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const evalCfg = readInstallation().config?.eval ?? defaultEvalConfig();
    const probe = c.req.query('probe') !== '0' ? await probeCliCrossJudges() : null;
    const tokens = getDualTokenSummary(db);
    return c.json({
      eval: evalCfg,
      tokenBudget: tokens.sessionEval ?? null,
      cliAvailability: probe,
    });
  });

  const handleUpdateSystemEval = async (c: Context) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const body = await readJson(c);
    const existing = readInstallation().config?.eval ?? defaultEvalConfig();
    const nextEval = normalizeEvalConfig({
      ...existing,
      ...(typeof body.eval === 'object' && body.eval && !Array.isArray(body.eval)
        ? (body.eval as Record<string, unknown>)
        : body),
    });
    const config = writeInstallation({ eval: nextEval });
    setEvalDailyTokenLimit(db, nextEval.dailyTokenLimit);
    const tokens = getDualTokenSummary(db);
    return c.json({
      eval: config.eval ?? nextEval,
      tokenBudget: tokens.sessionEval ?? null,
    });
  };

  api.put('/system/eval', handleUpdateSystemEval);
  api.patch('/system/eval', handleUpdateSystemEval);

  api.get('/system/dirs', (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const rawPath = c.req.query('path');
    const configuredRoots = readInstallation().config?.projectRoots ?? [];
    return c.json(
      browseLocalDirectories({
        ...(rawPath !== undefined ? { path: rawPath } : {}),
        configuredRoots,
      }),
    );
  });

  api.post('/system/workspaces/sync', async (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const roots = configuredProjectRoots().filter((r) => existsSync(r));
    const report = await fullScan(db, { roots, docs: true, activities: true });
    const deps = syncProjectDependencies(db);
    const projectKeys = listProjects(db).map((p) => p.projectKey);
    const topics =
      projectKeys.length > 0
        ? autoProposeTopics(db, projectKeys)
        : { projects: 0, topics: 0, created: 0, errors: [] };
    for (const pk of projectKeys) {
      for (const t of listTopics(db, pk)) {
        if (!t.summary) synthesizeDeterministicTopicOutline(db, t.id);
      }
      syncFastProjectCache(db, pk);
    }
    const surface = await getActivePluginSurface();
    return c.json({
      ok: true,
      scan: report,
      dependencies: deps,
      topics,
      status: { ...getSystemStatus(db), plugins: toPluginSummaryViews(surface.summaries) },
    });
  });

  api.get('/system/agents', (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    return c.json({ agents: inspectAgentConnectors() });
  });

  api.post('/system/agents/toggle', async (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const body = await readJson(c);
    const agentId = requiredString(body, 'agentId');
    const enabled = optionalBoolean(body, 'enabled');
    if (typeof enabled !== 'boolean') {
      throw new ValidationError("Field 'enabled' must be a boolean");
    }
    const toggled = toggleAgentConnector({ agentId, enabled });
    const surface = await getActivePluginSurface();
    return c.json({
      ...toggled,
      status: { ...getSystemStatus(db), plugins: toPluginSummaryViews(surface.summaries) },
    });
  });

  api.get('/system/ai/probe-local', async (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const probe = await probeLocalAiEndpoints({ timeoutMs: 800 });
    return c.json(probe);
  });

  api.post('/system/ai/models', async (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const body = await readJson(c).catch(() => ({} as Body));
    const savedAi = readInstallation().config?.ai ?? null;
    const rawBaseUrl = optionalString(body, 'baseUrl')?.trim() || savedAi?.baseUrl || '';
    const apiKey = optionalString(body, 'apiKey') ?? undefined;
    const useSavedKey = optionalBoolean(body, 'useSavedKey') ?? true;

    const cleanUrl = validateAiBaseUrl(rawBaseUrl);
    try {
      const discovered = await discoverAiModels({
        baseUrl: cleanUrl,
        ...(apiKey ? { apiKey } : {}),
        useSavedKey,
        savedAi,
        timeoutMs: 3_500,
      });
      return c.json(discovered);
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      const errMsg = redactText(err instanceof Error ? err.message : 'Unable to fetch models');
      const hint = diagnoseAiConnectivityError(
        errMsg,
        cleanUrl,
        Boolean(apiKey || inspectAiKeyMetadata(savedAi).hasKey),
      );
      throw new AppError('ai_models_unavailable', `${errMsg} — ${hint}`);
    }
  });

  api.post('/system/ai/test', async (c) => {
    if (!isLocalRequest(c)) return localOnlyError(c);
    const body = await readJson(c).catch(() => ({} as Body));
    const savedAi = readInstallation().config?.ai ?? null;
    const provider = optionalString(body, 'provider')?.trim() || savedAi?.provider;
    const preset = findAiPreset(provider);
    const baseUrl =
      optionalString(body, 'baseUrl')?.trim() ||
      savedAi?.baseUrl ||
      preset?.baseUrl ||
      '';
    const model =
      optionalString(body, 'model')?.trim() ||
      savedAi?.model ||
      preset?.recommendedModels[0] ||
      '';
    const apiKey = optionalString(body, 'apiKey') ?? undefined;
    const useSavedKey = optionalBoolean(body, 'useSavedKey') ?? true;

    const result = await testAiDraftConnection({
      baseUrl,
      model,
      ...(provider ? { provider } : {}),
      ...(apiKey ? { apiKey } : {}),
      useSavedKey,
      savedAi,
    });
    return c.json(result);
  });

  api.get('/maintenance', (c) => {
    const schedule = readInstallation().config?.schedule ?? {
      enabled: false,
      time: '03:30',
      timezone: 'UTC',
    };
    ensureSchedulerState(db, schedule);
    return c.json({
      schedule,
      state: schedulerState(db),
      runs: listMaintenanceRuns(db, 10),
    });
  });

  api.post('/maintenance/run', async (c) => {
    const schedule = readInstallation().config?.schedule ?? {
      enabled: false,
      time: '03:30',
      timezone: 'UTC',
    };
    ensureSchedulerState(db, schedule);
    const active = schedulerState(db).runningId;
    if (active) throw new AppError('maintenance_busy', `Maintenance run already active: ${active}`);
    const run = beginMaintenanceRun(db, defaultMaintenanceRunner, { trigger: 'manual', schedule });
    void executeMaintenanceRun(db, run.id, defaultMaintenanceRunner, {
      trigger: 'manual',
      schedule,
    }).catch(() => {});
    return c.json({ accepted: true, runId: run.id }, 202);
  });

  api.post('/ai/test', async (c) => {
    const ai = readInstallation().config?.ai;
    if (!ai || ai.mode === 'disabled') {
      throw new ValidationError('Remote AI Brain is disabled (Zero-LLM mode)');
    }
    try {
      const config = aiConfigOf(ai);
      if (!config) throw new Error('Incomplete OpenAI-compatible AI configuration');
      const response = await createAiTransport(config)({
        model: config.model,
        messages: [{ role: 'user', content: 'Reply with PONG only.' }],
        maxTokens: 64,
      });
      return c.json({ ok: true, model: response.model ?? config.model, text: response.text });
    } catch (error) {
      throw new AppError(
        'ai_unavailable',
        error instanceof Error ? error.message : 'AI connectivity check failed',
      );
    }
  });

  api.post('/agents/install', async (c) => {
    const body = await readJson(c).catch(() => ({} as Body));
    const bodyAgents = Array.isArray(body.agents)
      ? body.agents.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      : undefined;
    const configuredAgents = bodyAgents?.length
      ? bodyAgents
      : readInstallation().config?.agents;
    const requestedNames = configuredAgents?.length
      ? configuredAgents
      : ['claude-code', 'codex'];
    const validConnectable = requestedNames.filter((name): name is ConnectableAgent =>
      (CONNECTABLE_AGENTS as readonly string[]).includes(name),
    );
    const targetsToConnect: ConnectableAgent[] =
      validConnectable.length > 0 ? validConnectable : ['claude-code', 'codex'];

    const hooks = connectAgentHooks({
      agentHome: agentHomeDir(),
      targets: targetsToConnect,
    });

    const results = hooks.agents.map((entry) => ({
      name: entry.target,
      target: entry.target,
      detected: entry.detected,
      action: entry.action,
      agentsAction: entry.action,
      skillAction: entry.hooksConfigPath ? entry.action : 'mcp-only',
      current: entry.action === 'configured' || entry.action === 'unchanged',
      mcpConfigPath: entry.mcpConfigPath,
      hooksConfigPath: entry.hooksConfigPath,
    }));

    return c.json({ results, hooks });
  });

  // ------------------------------------------------------------------ 3D Solar Universe & Topology

  api.get('/universe', (c) => c.json(getUniverse(db)));
  api.get('/relations', (c) => c.json({ relations: listRelations(db) }));
  api.post('/relations/presets', (c) => c.json(applyKnownRelations(db)));
  api.post('/relations', async (c) => {
    const body = await readJson(c);
    const input = {
      sourceProjectKey: requiredString(body, 'sourceProjectKey'),
      targetProjectKey: requiredString(body, 'targetProjectKey'),
      kind: requiredString(body, 'kind'),
      label: requiredString(body, 'label'),
      note: optionalString(body, 'note'),
      ...(Array.isArray(body.triggers)
        ? { triggers: body.triggers.filter((t): t is string => typeof t === 'string') }
        : {}),
    };
    const save = () => {
      const relation = saveRelation(db, input);
      for (const key of [relation.sourceProjectKey, relation.targetProjectKey]) {
        db.prepare(
          'INSERT INTO project_change(project_id, action, before_json, after_json, actor, created_at) VALUES(?, ?, ?, ?, ?, ?)',
        ).run(
          requireProject(db, key).id,
          'relation.save',
          null,
          JSON.stringify(relation),
          'human',
          nowIso(),
        );
      }
      return { relation };
    };
    const key = c.req.header('Idempotency-Key');
    return c.json(key ? idempotentMutation(db, 'relation.create', key, input, save) : save());
  });

  // ------------------------------------------------------------------ Projects

  api.get('/projects', (c) => {
    const includeArchived = ['1', 'true', 'yes'].includes(
      (c.req.query('includeArchived') ?? '').toLowerCase(),
    );
    return c.json({ projects: listProjects(db, { includeArchived }) });
  });

  api.get('/projects/:key', async (c) => {
    const project = requireProject(db, decodeURIComponent(c.req.param('key')));
    const summary = projectSummary(db, project);
    const items = listItems(db, { projectKey: project.projectKey, limit: 500 });
    const surface = await getActivePluginSurface();
    const meta = enrichProjectDetailMeta(db, project, items, {
      issueTrackers: surface.issueTrackers.map((t) => t.adapter),
    });
    const trustedCommands = getProjectTrustedCommands(db, project.projectKey);
    const candidateCommands = isOwnMachineRequest(c)
      ? probeProjectCandidateCommands(db, project.projectKey)
      : [];

    return c.json({
      ...summary,
      trustedCommands,
      candidateCommands,
      items,
      relations: listRelations(db, project.projectKey),
      history: projectHistory(db, project.projectKey),
      overview: projectOverview(db, project.projectKey),
      repoUrl: projectRepoUrl(db, project),
      ...meta,
    });
  });

  api.get('/projects/:key/architecture', (c) => {
    const projectKey = decodeURIComponent(c.req.param('key'));
    const checkoutIdRaw = c.req.query('checkoutId');
    const checkoutId =
      checkoutIdRaw !== undefined && checkoutIdRaw.trim() !== ''
        ? Number(checkoutIdRaw)
        : undefined;
    if (checkoutId !== undefined && !Number.isInteger(checkoutId)) {
      throw new ValidationError('checkoutId must be an integer');
    }
    const compareBase = c.req.query('compareBase')?.trim() || undefined;
    const includeTypeParam = (c.req.query('includeTypeEdges') ?? '').toLowerCase();
    const includeTypeEdges = !['0', 'false', 'no'].includes(includeTypeParam);
    const forceRefresh = ['1', 'true', 'yes'].includes(
      (c.req.query('refresh') ?? '').toLowerCase(),
    );
    return c.json(
      getProjectArchitecture(db, projectKey, {
        ...(checkoutId !== undefined ? { checkoutId } : {}),
        ...(compareBase ? { compareBase } : {}),
        includeTypeEdges,
        forceRefresh,
      }),
    );
  });

  api.post('/projects/:key/architecture/guardrails', async (c) => {
    const proj = requireProject(db, decodeURIComponent(c.req.param('key')));
    const body = await readJson(c);
    if (!('checkSpec' in body) || !body.checkSpec || typeof body.checkSpec !== 'object') {
      throw new ValidationError('Missing checkSpec object');
    }
    const parsedSpec = validateArchCheckSpec(body.checkSpec);
    const derivedScopeGlobs =
      parsedSpec.scopeGlobs && parsedSpec.scopeGlobs.length > 0
        ? parsedSpec.scopeGlobs
        : parsedSpec.assert.kind === 'forbid_module_edge' ||
            parsedSpec.assert.kind === 'require_module_edge' ||
            parsedSpec.assert.kind === 'remove_module_edge'
          ? [`${parsedSpec.assert.fromModule}/**`]
          : undefined;
    const normalizedSpec = derivedScopeGlobs
      ? { ...parsedSpec, scopeGlobs: derivedScopeGlobs }
      : parsedSpec;

    const targetAssertKey = JSON.stringify({
      assert: normalizedSpec.assert,
      scopeGlobs: normalizedSpec.scopeGlobs ?? [],
    });
    const existing = listRules(db, { status: 'active' }).find(
      (r) =>
        r.projectKey === proj.projectKey &&
        r.checkSpec &&
        (r.checkSpec.id === normalizedSpec.id ||
          JSON.stringify({
            assert: r.checkSpec.assert,
            scopeGlobs: r.checkSpec.scopeGlobs ?? [],
          }) === targetAssertKey),
    );
    if (existing) {
      return c.json({ rule: existing, created: false }, 200);
    }

    const propagationRaw = optionalString(body, 'propagation')?.trim();
    const propagation = propagationRaw === 'cross_repo' ? 'cross_repo' : 'local';
    const mechanism =
      optionalString(body, 'mechanism')?.trim() ||
      `Project architecture guardrail (${normalizedSpec.id}): ${normalizedSpec.title}`;
    const action =
      optionalString(body, 'action')?.trim() ||
      `Enforce architecture guardrail '${normalizedSpec.title}' (${normalizedSpec.assert.kind})`;
    const cue =
      optionalString(body, 'cue')?.trim() || normalizedSpec.id.replace(/[-_:.]+/g, ' ').trim();

    const rule = createRule(db, {
      projectKey: proj.projectKey,
      dimension: 'inv',
      propagation,
      title: normalizedSpec.title,
      cue,
      cueGlobs: derivedScopeGlobs,
      checkSpec: normalizedSpec,
      mechanism,
      action,
      scope: derivedScopeGlobs?.join(', ') || proj.projectKey,
      confidence: 'high',
      status: 'active',
      actor: (c.req.header('X-NavMark-Actor') ?? 'human') as Actor,
    });
    return c.json({ rule, created: true }, 201);
  });

  api.post('/projects/:key/flags', async (c) => {
    const body = await readJson(c);
    const project = setProjectFlags(db, decodeURIComponent(c.req.param('key')), {
      pinned: optionalBoolean(body, 'pinned'),
      archived: optionalBoolean(body, 'archived'),
      alias: optionalString(body, 'alias'),
      displayName: optionalString(body, 'displayName') ?? undefined,
    });
    return c.json({ project });
  });

  api.patch('/projects/:key/commands', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const body = await readJson(c);
    const rawList = body.trustedCommands ?? body.commands;
    if (!Array.isArray(rawList)) {
      throw new ValidationError('trustedCommands must be an array of command specs');
    }
    const key = decodeURIComponent(c.req.param('key'));
    const specs = setProjectTrustedCommands(db, key, rawList, {
      actor: 'human',
      source: 'web:trusted-commands',
    });
    const updated = requireProject(db, key);
    return c.json({
      project: { ...projectSummary(db, updated), trustedCommands: specs },
      trustedCommands: specs,
    });
  });

  api.post('/projects/:key/commands/probe', (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const key = decodeURIComponent(c.req.param('key'));
    const project = requireProject(db, key);
    const candidates = probeProjectCandidateCommands(db, project.projectKey);
    return c.json({
      projectKey: project.projectKey,
      candidates,
    });
  });

  // ------------------------------------------------------------------ Items & Verification Ledger

  api.get('/items', (c) => {
    const items = listItems(db, {
      statuses: parseStatusList(c.req.query('status')),
      kinds: parseKindList(c.req.query('kind')),
      projectKey: c.req.query('project') || undefined,
      q: c.req.query('q') || undefined,
      limit: parseLimit(c.req.query('limit'), 200),
      orderBy: c.req.query('orderBy') === 'created' ? 'created' : 'updated',
    });
    return c.json({ items });
  });

  api.post('/items', async (c) => {
    const body = await readJson(c);
    const delivery = parseDelivery(body);
    const projectsRaw = body.projects;
    const projects = Array.isArray(projectsRaw)
      ? projectsRaw.map((entry, index) => {
          if (typeof entry === 'string' && entry.trim()) {
            return { projectKey: entry.trim(), delivery };
          }
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new ValidationError(`projects[${index}] must be an object or projectKey string`);
          }
          const record = entry as Body;
          const projectKey = requiredString(record, 'projectKey');
          const branch = optionalString(record, 'branch') ?? undefined;
          const commitSha = optionalString(record, 'commitSha') ?? undefined;
          return {
            projectKey,
            note: optionalString(record, 'note') ?? undefined,
            branch,
            commitSha,
            delivery,
          };
        })
      : undefined;

    const trackerKey =
      optionalString(body, 'trackerKey') ?? optionalString(body, 'jiraKey') ?? undefined;

    const result = createItem(db, {
      kind: (optionalString(body, 'kind') ?? (body.reuseId ? '' : 'requirement')) as ItemKind,
      title: optionalString(body, 'title') ?? '',
      description: optionalString(body, 'description') ?? undefined,
      status: (optionalString(body, 'status') ?? undefined) as ItemStatus | undefined,
      priority: optionalNumber(body, 'priority'),
      acceptance: optionalString(body, 'acceptance') ?? undefined,
      latestProgress: optionalString(body, 'latestProgress') ?? undefined,
      nextStep: optionalString(body, 'nextStep') ?? undefined,
      blockedReason: optionalString(body, 'blockedReason') ?? undefined,
      trackerType: optionalString(body, 'trackerType') ?? undefined,
      trackerKey,
      trackerUrl: optionalString(body, 'trackerUrl') ?? undefined,
      impact: optionalString(body, 'impact') ?? undefined,
      testFocus: optionalString(body, 'testFocus') ?? undefined,
      reproductionSteps: optionalString(body, 'reproductionSteps') ?? undefined,
      actor: parseActor(body.actor),
      reuseId: optionalString(body, 'reuseId') ?? undefined,
      idempotencyKey:
        c.req.header('Idempotency-Key') ?? optionalString(body, 'idempotencyKey') ?? undefined,
      projects,
    });
    const status = result.created && !result.idempotentReplay ? 201 : 200;
    return c.json({ ...result, replayed: result.idempotentReplay }, status);
  });

  api.get('/items/:id', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const surface = await getActivePluginSurface();
    const detail = enrichItemDetailMeta(db, graphItemDetail(db, id), {
      issueTrackers: surface.issueTrackers.map((t) => t.adapter),
      docProviders: surface.docProviders,
    });
    const externalOrigins = isOwnMachineRequest(c)
      ? await collectItemExternalOrigins(db, detail, surface)
      : [];

    return c.json({
      ...detail,
      externalOrigins,
      workdir: itemWorkdir(db, detail),
      plainBrief: getItemPlainBrief(db, detail.id, {
        briefExtractor: surface.briefExtractor?.adapter ?? null,
      }),
    });
  });

  api.get('/items/:id/external-origins', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const detail = getItemDetail(db, decodeURIComponent(c.req.param('id')));
    const surface = await getActivePluginSurface();
    const externalOrigins = await collectItemExternalOrigins(db, detail, surface);
    return c.json({
      itemId: detail.id,
      origins: externalOrigins,
      externalOrigins,
      threads: externalOrigins,
    });
  });

  api.post('/items/:id/plain-brief', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readJson(c).catch(() => ({} as Body));
    const force = body.force === true;
    const surface = await getActivePluginSurface();
    const plainBrief = await refreshItemPlainBrief(db, id, {
      force,
      briefExtractor: surface.briefExtractor?.adapter ?? null,
    });
    return c.json({ plainBrief });
  });

  api.post('/items/:id/copy', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    return c.json(copyItemContext(db, id));
  });

  api.get('/items/:id/tracker-comments', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const detail = getItemDetail(db, id);
    const surface = await getActivePluginSurface();
    const hasCommentSync = surface.issueTrackers.some((t) => Boolean(t.adapter.syncItemComment));
    const history = await listTrackerCommentHistoryViaPlugins(db, {
      itemId: detail.id,
      ...(detail.trackerKey ? { trackerKey: detail.trackerKey } : {}),
      limit: 20,
    });
    return c.json({
      itemId: detail.id,
      trackerType: detail.trackerType,
      trackerKey: detail.trackerKey,
      supported: hasCommentSync,
      history,
    });
  });

  api.post('/items/:id/tracker-comments/preview', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readJson(c).catch(() => ({} as Body));
    const result = await syncItemTrackerCommentViaPlugins(db, id, {
      dryRun: true,
      force: body.force === true,
      manualBody: typeof body.body === 'string' && body.body.trim() ? body.body.trim() : undefined,
      manualMilestone:
        typeof body.milestone === 'string' && body.milestone.trim()
          ? body.milestone.trim()
          : undefined,
      trigger: 'manual',
    });
    return c.json(result);
  });

  api.post('/items/:id/tracker-comments', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const id = decodeURIComponent(c.req.param('id'));
    const body = await readJson(c).catch(() => ({} as Body));
    const result = await syncItemTrackerCommentViaPlugins(db, id, {
      dryRun: body.dryRun === true,
      force: body.force === true,
      manualBody: typeof body.body === 'string' && body.body.trim() ? body.body.trim() : undefined,
      manualMilestone:
        typeof body.milestone === 'string' && body.milestone.trim()
          ? body.milestone.trim()
          : undefined,
      trigger: 'manual',
    });
    return c.json(result);
  });

  api.delete('/items/:id', async (c) => {
    const body = await readJson(c);
    const expectVersion = parseExpectVersion(c, body);
    if (expectVersion === undefined) {
      throw new ValidationError('Deleting an item requires expectVersion or If-Match');
    }
    return c.json(
      deleteItem(
        db,
        decodeURIComponent(c.req.param('id')),
        expectVersion,
        mutationKey(c, body),
      ),
    );
  });

  api.put('/items/:id/bug-origin', async (c) => {
    const body = await readJson(c);
    const kind = requiredString(body, 'kind');
    if (!(BUG_ORIGIN_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(`Bug origin kind must be one of: ${BUG_ORIGIN_KINDS.join(', ')}`);
    }
    const itemId = decodeURIComponent(c.req.param('id'));
    const origin = setBugOrigin(db, itemId, {
      kind: kind as BugOriginKind,
      note: optionalString(body, 'note'),
    });
    return c.json({ origin });
  });

  api.post('/items/:id/relations', async (c) => {
    const body = await readJson(c);
    const kind = requiredString(body, 'kind');
    if (!(ITEM_RELATION_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(
        `Item relation kind must be one of: ${ITEM_RELATION_KINDS.join(', ')}`,
      );
    }
    const relation = saveItemRelation(db, {
      sourceItemId: decodeURIComponent(c.req.param('id')),
      targetItemId: requiredString(body, 'targetItemId'),
      kind: kind as ItemRelationKind,
      blocking: optionalBoolean(body, 'blocking'),
      basis: requiredString(body, 'basis'),
    });
    return c.json({ relation }, 201);
  });

  api.delete('/items/:id/relations/:relationId', (c) => {
    const relationId = parseIntegerParam(c.req.param('relationId'), 'Relation ID');
    removeItemRelation(db, relationId);
    return c.json({ removed: true, id: relationId });
  });

  api.patch('/items/:id', async (c) => {
    const body = await readJson(c);
    const patch: UpdateItemInput = {};
    for (const field of UPDATE_FIELDS) {
      if (!(field in body)) continue;
      if (field === 'status') {
        const value = body.status;
        if (typeof value !== 'string') throw new ValidationError('status must be a string');
        patch.status = value as ItemStatus;
      } else if (field === 'priority') {
        patch.priority = optionalNumber(body, field);
      } else {
        const value = optionalString(body, field);
        if (value === undefined) continue;
        if (field === 'title' || field === 'description') {
          if (value === null) throw new ValidationError(`${field} cannot be null`);
          patch[field] = value;
        } else {
          patch[field] = value;
        }
      }
    }
    const id = decodeURIComponent(c.req.param('id'));
    try {
      const item = updateItem(db, id, patch, {
        actor: parseActor(body.actor),
        expectVersion: parseExpectVersion(c, body),
        idempotencyKey: c.req.header('Idempotency-Key') ?? undefined,
      });
      if (
        item.trackerKey &&
        (patch.status !== undefined ||
          patch.latestProgress !== undefined ||
          patch.nextStep !== undefined ||
          patch.trackerKey !== undefined)
      ) {
        scheduleItemTrackerCommentSync(db, item.id);
      }
      return c.json(item);
    } catch (err) {
      if (err instanceof ConflictError) {
        const current = getItemDetail(db, id);
        return c.json(
          {
            code: 'version_conflict',
            message: redactText(err.message),
            currentVersion: err.currentVersion,
            conflictingFields: err.conflictFields,
            item: current,
          },
          409,
        );
      }
      throw err;
    }
  });

  api.post('/items/:id/projects', async (c) => {
    const body = await readJson(c);
    const id = decodeURIComponent(c.req.param('id'));
    const projectKey = requiredString(body, 'projectKey');
    const replaceProjectKey = optionalString(body, 'replaceProjectKey');
    if (replaceProjectKey) {
      const res = reassignItemProject(db, id, {
        fromProjectKey: replaceProjectKey,
        toProjectKey: projectKey,
        note: optionalString(body, 'note') ?? undefined,
        reason: optionalString(body, 'reason') ?? undefined,
        actor: 'human',
        recordCorrection: true,
      });
      return c.json(res, 200);
    }
    const link = addProjectLink(db, id, {
      projectKey,
      note: optionalString(body, 'note') ?? undefined,
      delivery: parseDelivery(body) ?? [],
    });
    return c.json({ link }, 201);
  });

  api.put('/items/:id/projects/:key/delivery', async (c) => {
    const body = await readJson(c);
    if (!('delivery' in body)) throw new ValidationError('Missing delivery field');
    const link = setDelivery(
      db,
      decodeURIComponent(c.req.param('id')),
      decodeURIComponent(c.req.param('key')),
      parseDelivery(body) ?? [],
    );
    return c.json({ link });
  });

  api.post('/items/:id/branches', async (c) => {
    const body = await readJson(c);
    const branch = addBranchLink(db, decodeURIComponent(c.req.param('id')), {
      projectKey: optionalString(body, 'projectKey') ?? undefined,
      branchName: requiredString(body, 'branchName'),
      commitSha: optionalString(body, 'commitSha') ?? undefined,
    });
    return c.json({ branch }, 201);
  });

  api.get('/items/:id/architecture', (c) => {
    const itemId = decodeURIComponent(c.req.param('id'));
    const checkoutIdRaw = c.req.query('checkoutId');
    const checkoutId =
      checkoutIdRaw !== undefined && checkoutIdRaw.trim() !== ''
        ? Number(checkoutIdRaw)
        : undefined;
    if (checkoutId !== undefined && !Number.isInteger(checkoutId)) {
      throw new ValidationError('checkoutId must be an integer');
    }
    const projectKey = c.req.query('projectKey')?.trim() || undefined;
    return c.json(
      evaluateItemArchitectureGate(db, itemId, {
        ...(projectKey ? { projectKey } : {}),
        ...(checkoutId !== undefined ? { checkoutId } : {}),
      }),
    );
  });

  api.put('/items/:id/architecture', async (c) => {
    const itemId = decodeURIComponent(c.req.param('id'));
    const body = await readJson(c);
    const modeRaw = optionalString(body, 'mode');
    if (modeRaw !== undefined && modeRaw !== null && modeRaw !== 'observe' && modeRaw !== 'enforce') {
      throw new ValidationError("mode must be 'observe' or 'enforce'");
    }
    const expectRevision =
      typeof body.expectRevision === 'number' && Number.isInteger(body.expectRevision)
        ? body.expectRevision
        : undefined;
    const projectKey = optionalString(body, 'projectKey') ?? undefined;
    saveItemArchContract(db, itemId, {
      ...(projectKey ? { projectKey } : {}),
      ...(expectRevision !== undefined ? { expectRevision } : {}),
      ...(modeRaw === 'observe' || modeRaw === 'enforce' ? { mode: modeRaw } : {}),
      ...(body.baseBranch !== undefined ? { baseBranch: optionalString(body, 'baseBranch') } : {}),
      ...(body.baseCommitSha !== undefined
        ? { baseCommitSha: optionalString(body, 'baseCommitSha') }
        : {}),
      ...(Array.isArray(body.clauses) ? { clauses: body.clauses as never[] } : {}),
      ...(Array.isArray(body.rejectedNotes)
        ? { rejectedNotes: body.rejectedNotes.map((s) => String(s)) }
        : {}),
      actor: (c.req.header('X-NavMark-Actor') ?? 'human') as Actor,
    });
    return c.json(
      evaluateItemArchitectureGate(db, itemId, {
        ...(projectKey ? { projectKey } : {}),
      }),
    );
  });

  api.post('/items/:id/architecture/waivers', async (c) => {
    const itemId = decodeURIComponent(c.req.param('id'));
    const body = await readJson(c);
    const projectKey = optionalString(body, 'projectKey') ?? undefined;
    const actor = (c.req.header('X-NavMark-Actor') ?? 'human') as Actor;

    const promoteClauseId = optionalString(body, 'promoteClauseId');
    if (promoteClauseId) {
      const propagationRaw = optionalString(body, 'propagation');
      const rule = promoteClauseToProjectRule(db, itemId, promoteClauseId, {
        ...(projectKey ? { projectKey } : {}),
        ...(optionalString(body, 'cue') ? { cue: optionalString(body, 'cue')! } : {}),
        ...(propagationRaw === 'cross_repo' || propagationRaw === 'local'
          ? { propagation: propagationRaw }
          : {}),
        actor,
      });
      return c.json(
        {
          rule,
          evaluation: evaluateItemArchitectureGate(db, itemId, {
            ...(projectKey ? { projectKey } : {}),
          }),
        },
        201,
      );
    }

    const targetId = requiredString(body, 'targetId');
    const evaluation = saveItemArchWaiver(db, itemId, {
      ...(projectKey ? { projectKey } : {}),
      targetId,
      reason: optionalString(body, 'reason') ?? undefined,
      revoke: body.revoke === true,
      actor,
    });
    return c.json({ evaluation });
  });

  // ------------------------------------------------------------------ Global Search, Knowledge & History

  api.get('/search', (c) => {
    const q = c.req.query('q') ?? '';
    const hits = searchAll(db, q, {
      limit: parseLimit(c.req.query('limit'), 20),
      statuses: parseStatusList(c.req.query('status')),
      kinds: parseKindList(c.req.query('kind')),
      projectKey: c.req.query('project') || undefined,
    });
    return c.json({
      query: q,
      hits,
      emptyHint:
        hits.length === 0
          ? 'No matches found. Broaden project/status filters or try alternative keywords.'
          : null,
    });
  });

  api.get('/knowledge/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (!q) throw new ValidationError('Knowledge search requires parameter q');
    const rerankParam = (c.req.query('rerank') ?? '').toLowerCase();
    const surface = await getActivePluginSurface();
    return c.json(
      await searchProjectKnowledge(db, {
        query: q,
        projectKey: c.req.query('project') || undefined,
        limit: parseLimit(c.req.query('limit'), 8),
        expandChars: parseLimit(c.req.query('expand'), 1200),
        reranker: surface.reranker
          ? {
              adapter: surface.reranker.adapter,
              ctx: createPluginContext(db, surface.reranker.pluginId),
            }
          : null,
        log: { actor: 'web' },
        ...(rerankParam === '' ? {} : { rerank: ['1', 'true', 'yes'].includes(rerankParam) }),
      }),
    );
  });

  api.get('/knowledge/sources', (c) => {
    const projectKey = c.req.query('project');
    if (!projectKey) throw new ValidationError('Knowledge sources list requires project parameter');
    return c.json({
      project: projectKey,
      docs: listProjectKnowledge(db, projectKey, {
        limit: parseLimit(c.req.query('limit'), 1000),
        includeStale: ['1', 'true', 'yes'].includes(
          (c.req.query('includeStale') ?? '').toLowerCase(),
        ),
      }),
    });
  });

  api.get('/knowledge/sources/:id', (c) => {
    const id = parseIntegerParam(c.req.param('id'), 'Source ID');
    const offset = parseLimit(c.req.query('offset'), 0);
    const source = readKnowledgeSource(db, id, {
      offset,
      maxChars: parseLimit(c.req.query('maxChars'), 40_000),
    });
    if (offset === 0) recordKnowledgeRead(db, { kind: 'source', subjectId: id, actor: 'web' });
    return c.json(source);
  });

  api.post('/knowledge/reindex', async (c) => {
    const body = c.req.query('project') ? null : await readJson(c).catch(() => ({}));
    const projectKey =
      c.req.query('project') ?? optionalString(body ?? {}, 'project') ?? undefined;
    return c.json(reindexKnowledge(db, projectKey ? { projectKey } : {}));
  });

  api.get('/knowledge/digests', (c) => {
    const state = (c.req.query('state') ?? 'all') as DigestState | 'all';
    if (!['pending', 'running', 'succeeded', 'failed', 'all'].includes(state)) {
      throw new ValidationError('state must be pending, running, succeeded, failed, or all');
    }
    return c.json({
      jobs: listDocDigests(db, {
        ...(c.req.query('project') ? { projectKey: c.req.query('project') as string } : {}),
        state,
        limit: parseLimit(c.req.query('limit'), 100),
      }),
    });
  });

  api.post('/knowledge/digests/queue', (c) =>
    c.json({
      queued: queueDocDigests(db, {
        ...(c.req.query('project') ? { projectKey: c.req.query('project') as string } : {}),
        limit: parseLimit(c.req.query('limit'), 200),
      }),
    }),
  );

  api.post('/knowledge/digests/:id/write', async (c) => {
    const id = parseIntegerParam(c.req.param('id'), 'Digest job ID');
    const body = await readJson(c);
    const text = optionalString(body, 'text') ?? '';
    return c.json({
      jobId: id,
      ...recordDocDigestText(db, id, text, {
        ...(optionalString(body, 'by')
          ? { generatedBy: optionalString(body, 'by') as string }
          : {}),
      }),
    });
  });

  api.get('/knowledge/topics', (c) => {
    const projectKey = c.req.query('project');
    if (!projectKey) throw new ValidationError('Knowledge topics list requires project parameter');
    let topics = listTopics(db, projectKey);
    // Zero-LLM instant outline synthesis on first read if uncompiled
    let synthesizedAny = false;
    for (const t of topics) {
      if (!t.summary) {
        const outline = synthesizeDeterministicTopicOutline(db, t.id);
        if (outline) synthesizedAny = true;
      }
    }
    if (synthesizedAny) topics = listTopics(db, projectKey);
    return c.json({ project: projectKey, topics });
  });

  api.post('/knowledge/topics/propose', async (c) => {
    const body = await readJson(c).catch(() => ({}));
    const projectKey = c.req.query('project') ?? optionalString(body, 'project') ?? undefined;
    if (!projectKey) throw new ValidationError('Topic proposal requires project parameter');
    const res = proposeTopics(db, projectKey, { synthesizeDeterministic: true });
    for (const t of listTopics(db, projectKey)) {
      if (!t.summary) synthesizeDeterministicTopicOutline(db, t.id);
    }
    return c.json({ project: projectKey, ...res });
  });

  api.get('/knowledge/topics/:id', (c) => {
    const id = parseIntegerParam(c.req.param('id'), 'Topic ID');
    let topic = showTopic(db, id);
    if (!topic.summary) {
      const outline = synthesizeDeterministicTopicOutline(db, id);
      if (outline) topic = showTopic(db, id);
    }
    recordKnowledgeRead(db, { kind: 'topic', subjectId: id, actor: 'web' });
    return c.json(topic);
  });

  api.post('/knowledge/topics/:id/write', async (c) => {
    const id = parseIntegerParam(c.req.param('id'), 'Topic ID');
    const body = await readJson(c);
    const text = optionalString(body, 'text') ?? '';
    const verification = optionalString(body, 'verification') ?? undefined;
    if (verification && !['unverified', 'verified', 'conflicted'].includes(verification)) {
      throw new ValidationError('verification must be unverified, verified, or conflicted');
    }
    return c.json({
      topicId: id,
      ...recordTopicSummary(db, id, {
        summary: text,
        ...(optionalString(body, 'by')
          ? { generatedBy: optionalString(body, 'by') as string }
          : {}),
        ...(verification ? { verification: verification as TopicVerification } : {}),
        ...(optionalString(body, 'conflictNote')
          ? { conflictNote: optionalString(body, 'conflictNote') as string }
          : {}),
      }),
    });
  });

  api.post('/knowledge/topics/:id/recompile', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const id = parseIntegerParam(c.req.param('id'), 'Topic ID');
    const result = await recompileTopicWithAi(db, id);
    if (!result.ok) {
      const status =
        result.code === 'ai_disabled' || result.code === 'no_evidence'
          ? 400
          : result.code === 'evidence_changed' || result.code === 'topic_changed'
            ? 409
            : result.code === 'budget_exceeded'
              ? 429
              : 502;
      return c.json(
        {
          ok: false,
          code: result.code ?? 'compile_failed',
          message: result.error ?? 'Topic recompilation failed',
        },
        status,
      );
    }
    return c.json({ ok: true, topic: result.topic });
  });

  api.get('/knowledge/nav', (c) => {
    const projectKey = c.req.query('project');
    if (!projectKey) throw new ValidationError('Knowledge nav requires project parameter');
    return c.json(projectKnowledgeNav(db, projectKey));
  });

  api.get('/knowledge/metrics', (c) => {
    const days = Number(c.req.query('days') ?? 7);
    if (!Number.isSafeInteger(days) || days < 1 || days > 90) {
      throw new ValidationError('days must be between 1 and 90');
    }
    return c.json(knowledgeMetrics(db, { days }));
  });

  api.post('/knowledge/topics/:id/feedback', async (c) => {
    const id = parseIntegerParam(c.req.param('id'), 'Topic ID');
    const body = await readJson(c);
    if (typeof body.helpful !== 'boolean') {
      throw new ValidationError('helpful must be a boolean');
    }
    const result = recordTopicFeedback(db, {
      topicId: id,
      helpful: body.helpful,
      note: optionalString(body, 'note') ?? null,
      actor: optionalString(body, 'by') ?? 'web',
    });
    if (!result.ok) throw new ValidationError(result.error);
    return c.json({ ok: true, topicId: id });
  });

  // ------------------------------------------------------------------ Built-in Session History

  api.get('/history/search', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const q = (c.req.query('q') ?? '').trim();
    if (!q) throw new ValidationError('History search requires parameter q');
    const surface = await getActivePluginSurface();
    const res = await searchHistory({
      query: q,
      projectKey: c.req.query('project') || undefined,
      harness: c.req.query('harness') || undefined,
      limit: parseLimit(c.req.query('limit'), 20),
      options: {
        mainDb: db,
        extraAdapters: surface.historyAdapters.map((h) => h.adapter),
      },
    });
    return c.json(res);
  });

  api.get('/history/sessions/:harness/:id', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const harness = decodeURIComponent(c.req.param('harness'));
    const sessionId = decodeURIComponent(c.req.param('id'));
    const tailQuery = c.req.query('tail');
    const surface = await getActivePluginSurface();
    const res = await readHistory({
      sessionId,
      harness,
      offset: parseLimit(c.req.query('offset'), 0),
      limit: parseLimit(c.req.query('limit'), 40),
      tail: tailQuery === '1' || tailQuery === 'true',
      options: {
        mainDb: db,
        extraAdapters: surface.historyAdapters.map((h) => h.adapter),
      },
    });
    return c.json(res);
  });

  api.get('/history/insight', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const rawMode = c.req.query('mode') ?? 'wip';
    if (!['wip', 'how', 'fix', 'blame'].includes(rawMode)) {
      throw new ValidationError('mode must be wip, how, fix, or blame');
    }
    const surface = await getActivePluginSurface();
    const res = await historyInsight({
      mode: rawMode as HistoryInsightMode,
      query: c.req.query('q') || null,
      projectKey: c.req.query('project') || null,
      limit: parseLimit(c.req.query('limit'), 15),
      options: {
        mainDb: db,
        extraAdapters: surface.historyAdapters.map((h) => h.adapter),
      },
    });
    return c.json(res);
  });

  api.post('/history/refresh', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const body = await readJson(c).catch(() => ({} as Body));
    const surface = await getActivePluginSurface();
    const res = await refreshHistory({
      fastOnly: body.fastOnly === true,
      options: {
        mainDb: db,
        extraAdapters: surface.historyAdapters.map((h) => h.adapter),
      },
    });
    return c.json(res);
  });

  // ------------------------------------------------------------------ Experience Rules & Activities

  api.get('/experience', (c) => {
    const statusParam = c.req.query('status');
    if (
      statusParam !== undefined &&
      statusParam !== 'candidate' &&
      statusParam !== 'active' &&
      statusParam !== 'retired' &&
      statusParam !== 'superseded' &&
      statusParam !== 'all'
    ) {
      throw new ValidationError(
        'status must be candidate, active, retired, superseded, or all',
      );
    }
    return c.json({
      rules: listRules(db, { status: statusParam }),
      candidates: ruleCandidates(db),
      rootCauses: listRootCauses(db),
      promptBudget: {
        maxRules: EXPERIENCE_PROMPT_MAX_RULES,
        maxChars: EXPERIENCE_PROMPT_MAX_CHARS,
      },
    });
  });

  api.post('/experience/distill', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnlyError(c);
    const body = await readJson(c).catch(() => ({} as Body));
    const limit =
      typeof body.limit === 'number' && Number.isSafeInteger(body.limit) ? body.limit : 25;
    const includeOpenFixed = body.includeOpenFixed === true;
    const result = await distillExperienceWithPlugins(db, { limit, includeOpenFixed });
    return c.json(result);
  });

  api.get('/activity', (c) => {
    const stateParam = c.req.query('state');
    if (
      stateParam !== undefined &&
      stateParam !== 'open' &&
      stateParam !== 'linked' &&
      stateParam !== 'created' &&
      stateParam !== 'ignored' &&
      stateParam !== 'all'
    ) {
      throw new ValidationError('state must be open, linked, created, ignored, or all');
    }
    return c.json({ activities: listActivities(db, { state: stateParam }) });
  });

  api.post('/activity/:id/ignore', async (c) => {
    const body = await readJson(c);
    const activity = ignoreActivity(
      db,
      parseIntegerParam(c.req.param('id'), 'Activity ID'),
      requiredString(body, 'reason'),
    );
    return c.json({ activity });
  });

  api.post('/activity/:id/link', async (c) => {
    const body = await readJson(c);
    const activity = linkActivity(
      db,
      parseIntegerParam(c.req.param('id'), 'Activity ID'),
      requiredString(body, 'itemId'),
    );
    return c.json({ activity });
  });

  api.post('/activity/:id/create', async (c) => {
    const body = await readJson(c);
    const kind = requiredString(body, 'kind');
    if (!(ITEM_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(`Invalid kind '${kind}'`);
    }
    const result = createItemFromActivity(
      db,
      parseIntegerParam(c.req.param('id'), 'Activity ID'),
      {
        kind: kind as ItemKind,
        title: requiredString(body, 'title'),
        projectKey: optionalString(body, 'projectKey') ?? undefined,
      },
    );
    return c.json(result, 201);
  });

  api.post('/rules/retire-candidates', async (c) => {
    const body = await readJson(c).catch(() => ({} as Body));
    const ids = Array.isArray(body.ids)
      ? body.ids.filter(
          (v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0,
        )
      : undefined;
    const projectKey = optionalString(body, 'projectKey') ?? undefined;
    const reason = optionalString(body, 'reason') ?? undefined;
    const result = retireCandidateRules(db, {
      ids,
      projectKey,
      reason,
      actor: (c.req.header('X-NavMark-Actor') ?? 'human') as Actor,
    });
    return c.json(result);
  });

  api.post('/rules/:id/confirm', (c) => {
    const rule = confirmRule(
      db,
      parseIntegerParam(c.req.param('id'), 'Rule ID'),
      (c.req.header('X-NavMark-Actor') ?? 'human') as Actor,
    );
    return c.json({ rule });
  });

  api.patch('/rules/:id/propagation', async (c) => {
    const ruleId = parseIntegerParam(c.req.param('id'), 'Rule ID');
    const body = await readJson(c);
    const propagation = requiredString(body, 'propagation').trim();
    if (propagation !== 'local' && propagation !== 'cross_repo') {
      throw new ValidationError("propagation must be 'local' or 'cross_repo'");
    }
    const rule = updateRulePropagation(db, ruleId, propagation);
    return c.json({ rule });
  });

  api.patch('/rules/:id/check-spec', async (c) => {
    const ruleId = parseIntegerParam(c.req.param('id'), 'Rule ID');
    const body = await readJson(c);
    if (!('checkSpec' in body)) {
      throw new ValidationError('Missing checkSpec field (object or null)');
    }
    if (body.checkSpec !== null && (typeof body.checkSpec !== 'object' || Array.isArray(body.checkSpec))) {
      throw new ValidationError('checkSpec must be an object or null');
    }
    const rule = updateRuleCheckSpec(db, ruleId, (body.checkSpec as never) ?? null);
    return c.json({ rule });
  });

  api.post('/rules/:id/retire', async (c) => {
    const body = await readJson(c).catch(() => ({} as Body));
    const reason = optionalString(body, 'reason') ?? undefined;
    const sessionId =
      optionalString(body, 'sessionId') ?? optionalString(body, 'threadId') ?? undefined;
    const ruleId = parseIntegerParam(c.req.param('id'), 'Rule ID');
    const actor = (c.req.header('X-NavMark-Actor') ?? 'human') as Actor;
    const rule = retireRule(db, ruleId, actor, reason);
    if (sessionId) {
      try {
        // Route through the single domain writer so counters move as a delta: this retires the
        // rule AND records the `hurt` verdict for this session, and must roll back whatever the
        // previous verdict for this `(rule_id, session_id)` contributed instead of blindly adding.
        applyRuleVerdict(db, {
          ruleId: rule.id,
          sessionId,
          verdict: 'hurt',
          evidence: reason ?? 'Marked misleading and retired from workbench drawer',
        });
      } catch {
        // ignore if evaluation row absent
      }
    }
    let negativeSampleId: number | null = null;
    try {
      const sample = db
        .prepare<{ id: number }>(
          `SELECT id FROM negative_sample
            WHERE source_kind = 'rule_retire' AND source_ref = ?
            ORDER BY id DESC LIMIT 1`,
        )
        .get(`rule:${rule.id}`);
      negativeSampleId = sample?.id ?? null;
    } catch {
      negativeSampleId = null;
    }
    const surface = await getActivePluginSurface();
    const locale: LocaleCode = readInstallation().config?.locale ?? 'en';
    return c.json({
      rule,
      negativeSampleId,
      suggestedQuickTags: suggestedQuickTagsForModule('experience', {
        locale,
        pluginTags: surface.quickTags,
      }),
    });
  });

  api.post('/root-causes/:id/confirm', (c) => {
    const id = parseIntegerParam(c.req.param('id'), 'Root cause ID');
    const rootCause = confirmRootCause(db, id, 'human', { humanDirect: true });
    return c.json({ rootCause });
  });

  api.delete('/root-causes/drafts', (c) => {
    const projectKey = c.req.query('projectKey')?.trim() || undefined;
    return c.json(clearDraftRootCauses(db, { projectKey }));
  });

  api.delete('/root-causes/:id', (c) => {
    const id = parseIntegerParam(c.req.param('id'), 'Root cause ID');
    return c.json(deleteDraftRootCause(db, id));
  });

  // ------------------------------------------------------------------ Outbox (L0/L1/L2 Gate)

  api.get('/outbox', (c) => {
    const tier = c.req.query('tier')?.trim() as 'L0' | 'L1' | 'L2' | undefined;
    const status = c.req.query('status')?.trim() as
      | 'pending'
      | 'dispatched'
      | 'acked'
      | 'suppressed'
      | 'expired'
      | undefined;
    const itemId = c.req.query('itemId')?.trim() || undefined;
    const projectKey = c.req.query('projectKey')?.trim() || undefined;
    const rawCursor = c.req.query('sinceCursor');
    const sinceCursor = rawCursor !== undefined && rawCursor !== '' ? Number(rawCursor) : undefined;
    const unackedOnly = c.req.query('unackedOnly') === '1' || c.req.query('unackedOnly') === 'true';
    const limit = parseLimit(c.req.query('limit'), 50);
    return c.json({
      messages: listOutboxMessages(db, {
        ...(tier ? { tier } : {}),
        ...(status ? { status } : {}),
        ...(itemId ? { itemId } : {}),
        ...(projectKey ? { projectKey } : {}),
        ...(sinceCursor !== undefined && Number.isFinite(sinceCursor) ? { sinceCursor } : {}),
        unackedOnly,
        limit,
      }),
      summary: getOutboxUnreadSummary(
        db,
        sinceCursor !== undefined && Number.isFinite(sinceCursor) ? sinceCursor : 0,
      ),
    });
  });

  api.get('/outbox/summary', (c) => {
    const rawCursor = c.req.query('sinceCursor');
    const sinceCursor = rawCursor !== undefined && rawCursor !== '' ? Number(rawCursor) : 0;
    return c.json(getOutboxUnreadSummary(db, Number.isFinite(sinceCursor) ? sinceCursor : 0));
  });

  api.get('/outbox/past', (c) => {
    const topicFingerprint = c.req.query('topicFingerprint')?.trim() || undefined;
    const limit = parseLimit(c.req.query('limit'), 30);
    return c.json({
      pastMessages: listRecentPastMessages(db, { topicFingerprint, limit }),
    });
  });

  api.post('/outbox', async (c) => {
    const body = await readJson(c);
    const tier = requiredString(body, 'tier') as 'L0' | 'L1' | 'L2';
    const category = (optionalString(body, 'category') ?? 'progress_card') as
      | 'approval_request'
      | 'decision_fork'
      | 'delivery_ready'
      | 'daily_brief'
      | 'progress_card'
      | 'patrol_alert'
      | 'internal';
    const title = requiredString(body, 'title');
    const msgBody = requiredString(body, 'body');
    const res = enqueueOutboxMessage(db, {
      dedupKey: optionalString(body, 'dedupKey') ?? undefined,
      tier,
      category,
      title,
      body: msgBody,
      drilldownRef: optionalString(body, 'drilldownRef') ?? undefined,
      itemId: optionalString(body, 'itemId') ?? undefined,
      sessionId: optionalString(body, 'sessionId') ?? undefined,
      projectKey: optionalString(body, 'projectKey') ?? undefined,
    });
    return c.json(res, res.deduplicated ? 200 : 201);
  });

  api.post('/outbox/:id/ack', async (c) => {
    const body = await readJson(c).catch(() => ({} as Body));
    const message = ackOutboxMessage(db, c.req.param('id'), {
      actor: optionalString(body, 'actor') ?? 'human',
      device: optionalString(body, 'device') ?? 'web',
    });
    return c.json({ message });
  });

  api.post('/outbox/ack-cursor', async (c) => {
    const body = await readJson(c);
    const cursor = optionalNumber(body, 'cursor');
    if (cursor === undefined) throw new ValidationError('cursor is required');
    const rawTier = optionalString(body, 'tier');
    const tier = rawTier === 'L1' || rawTier === 'L2' ? rawTier : undefined;
    return c.json(
      ackOutboxUpToCursor(db, cursor, {
        actor: optionalString(body, 'actor') ?? 'human',
        device: optionalString(body, 'device') ?? 'web',
        tier,
      }),
    );
  });

  api.post('/outbox/dispatch', async (c) => {
    const skipDelivery = c.req.query('deliver') === '0' || c.req.query('deliver') === 'false';
    if (skipDelivery) {
      return c.json(dispatchPendingOutbox(db));
    }
    return c.json(await drainAndDeliverOutboxWithPlugins(db));
  });

  // ------------------------------------------------------------------ Collector & Export

  api.post('/collector/snapshot', async (c) => {
    const raw = await readJson(c);
    return c.json(
      ingestScanSnapshot(db, raw, {
        localDeviceId: resolveServerLocalDeviceId(),
      }),
    );
  });

  api.get('/export', (c) => {
    const format = c.req.query('format') ?? 'json';
    if (format !== 'json' && format !== 'md') {
      throw new ValidationError('format must be json or md');
    }
    const text = asText(format === 'json' ? exportJson(db) : exportMarkdown(db));
    const stamp = new Date().toISOString().slice(0, 10);
    return c.body(text, 200, {
      'Content-Type':
        format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="navmark-export-${stamp}.${format === 'json' ? 'json' : 'md'}"`,
      'Cache-Control': 'no-store',
    });
  });

  api.notFound((c) =>
    c.json({ code: 'not_found', message: `Unknown API route: ${new URL(c.req.url).pathname}` }, 404),
  );

  return api;
}
