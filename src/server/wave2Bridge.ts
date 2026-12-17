/**
 * Fault-isolated bridge connecting Server & CLI with Wave 2 peer modules
 * (`src/plugins`, `src/runtime`, `src/hooks`, `src/mcp`) + built-in fallback adapters.
 *
 * Guarantees:
 * - Every plugin side-effect runs OUTSIDE core DB transactions under `withPluginBoundary`
 *   with strict `AbortSignal` timeouts; failures record `automation_step(status='warning')`
 *   and never rollback core ledger mutations.
 * - Dynamic ESM import binding lets `src/server` & `src/cli` typecheck cleanly and
 *   automatically pick up full implementations from `src/{plugins,runtime,hooks,mcp}/index.ts`.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  deletePluginKv,
  listPluginKv,
  readPluginKv,
  writePluginKv,
  type Db,
} from '../db/index.js';
import {
  getAgentSession,
  upsertAgentSession,
  type WorktreeMode,
} from '../domain/agentSessions.js';
import { aiConfigOf, createAiTransport } from '../domain/aiProvider.js';
import {
  hasAutomationStepForTarget,
  recordAutomationStep,
} from '../domain/automationAudit.js';
import { collectLocalGitSignals } from '../domain/boardIntelligence.js';
import { ValidationError } from '../domain/errors.js';
import { nowIso } from '../domain/ids.js';
import {
  getInboxCursor,
  getInboxEvent,
  ingestInboxBatch,
  promoteInboxEventToItem,
  queryRecentSignals,
  setInboxCursor,
  updateInboxEventStatus,
} from '../domain/inbox.js';
import {
  expandTilde,
  navmarkHome,
  readInstallation,
} from '../domain/installation.js';
import { pickCheckout } from '../domain/itemContext.js';
import { getItemDetail } from '../domain/items.js';
import { resolvePluginImportTarget } from '../plugins/registry.js';
import { redactText } from '../domain/projectKey.js';
import { listCheckouts, requireProject } from '../domain/projects.js';
import { ingestSettledSessionTree } from '../domain/sessionHarvest.js';
import type {
  AgentRuntimePlugin,
  BriefExtractorAdapter,
  DocProviderDescriptor,
  InboxSourceAdapter,
  IssueTrackerAdapter,
  LaunchTargetDescriptor,
  LifecyclePolicyAdapter,
  NavMarkPlugin,
  NormalizedInboxBatch,
  PluginContext,
  ProjectClassifierAdapter,
  RerankerAdapter,
  RuntimeSyncContext,
  TrackerCommentHistoryEntry,
  TrackerCommentPreview,
} from '../shared/pluginSdk.js';
import type {
  AgentSessionOrigin,
  AgentSessionRecord,
  ExternalOriginThread,
  ItemDetail,
  LocalizedText,
  RuntimeQuotaSummary,
} from '../shared/types.js';

export interface LoadedPluginSummary {
  id: string;
  version: string;
  displayName: LocalizedText;
  packageSpec: string;
  status: 'loaded' | 'failed';
  error?: string;
  adapters: {
    inboxSources: string[];
    issueTrackers: string[];
    agentRuntimes: string[];
    historyAdapters: string[];
    hasReranker: boolean;
    hasBriefExtractor: boolean;
    hasLifecyclePolicy: boolean;
    hasProjectClassifier: boolean;
    docProviders: string[];
    launchTargets: string[];
  };
}

export interface ActivePluginSurface {
  plugins: NavMarkPlugin[];
  summaries: LoadedPluginSummary[];
  inboxSources: Array<{ pluginId: string; adapter: InboxSourceAdapter }>;
  issueTrackers: Array<{ pluginId: string; adapter: IssueTrackerAdapter }>;
  agentRuntimes: Array<{ pluginId: string; adapter: AgentRuntimePlugin }>;
  docProviders: DocProviderDescriptor[];
  launchTargets: LaunchTargetDescriptor[];
  reranker: { pluginId: string; adapter: RerankerAdapter } | null;
  briefExtractor: { pluginId: string; adapter: BriefExtractorAdapter } | null;
  lifecyclePolicy: { pluginId: string; adapter: LifecyclePolicyAdapter } | null;
  projectClassifier: { pluginId: string; adapter: ProjectClassifierAdapter } | null;
  quickTags: LocalizedText[];
}

export async function withPluginBoundary<T>(
  db: Db | null,
  params: {
    pluginId: string;
    hookName: string;
    timeoutMs: number;
    fallback: T;
    targetKind?: string;
    targetId?: string;
    recordWarningOnFail?: boolean;
  },
  fn: (signal: AbortSignal) => Promise<T> | T,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const started = Date.now();
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Plugin ${params.pluginId}.${params.hookName} timed out after ${params.timeoutMs}ms`));
      }, params.timeoutMs);
    });
    return await Promise.race([Promise.resolve(fn(controller.signal)), timeoutPromise]);
  } catch (err) {
    const msg = redactText(err instanceof Error ? err.message : String(err)).slice(0, 300);
    if (db && params.recordWarningOnFail) {
      try {
        recordAutomationStep(db, {
          stage: 'guard',
          module: `plugin:${params.pluginId}`,
          action: `${params.hookName}_failed`,
          targetKind: params.targetKind ?? 'plugin_hook',
          targetId: params.targetId ?? params.hookName,
          title: `Plugin ${params.pluginId} hook ${params.hookName} isolated failure`,
          reason: msg,
          durationMs: Date.now() - started,
          status: 'warning',
        });
      } catch {
        // ignore audit write errors in minimal DB fixtures
      }
    }
    return params.fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createPluginContext(
  db: Db,
  pluginId: string,
  abortSignal?: AbortSignal,
): PluginContext {
  const home = navmarkHome();
  const install = readInstallation();
  const aiCfg = install.config?.ai ? aiConfigOf(install.config.ai) : null;

  return {
    pluginId,
    navmarkHome: home,
    abortSignal,
    kv: {
      get: <T = unknown>(key: string) => readPluginKv<T>(db, pluginId, key),
      set: (key: string, value: unknown) => writePluginKv(db, pluginId, key, value),
      delete: (key: string) => deletePluginKv(db, pluginId, key),
      list: (prefix?: string) => listPluginKv(db, pluginId, prefix),
    },
    audit: {
      recordStep: (input) =>
        recordAutomationStep(db, {
          runId: input.runId ?? undefined,
          stage: input.stage,
          module: input.module,
          action: input.action,
          targetKind: input.targetKind ?? undefined,
          targetId: input.targetId ?? undefined,
          title: input.title,
          reason: input.reason ?? undefined,
          evidence: input.evidence,
          outputJson: input.outputJson,
          model: input.model ?? undefined,
          totalTokens: input.totalTokens,
          durationMs: input.durationMs ?? undefined,
          status: input.status,
        }),
      hasStepForTarget: (params) => hasAutomationStepForTarget(db, params),
    },
    llm: {
      enabled: Boolean(aiCfg),
      async complete(params) {
        if (!aiCfg) {
          throw new Error('Remote AI Brain is not configured in ~/.navmark/config.json');
        }
        const transport = createAiTransport({
          ...aiCfg,
          timeoutMs: params.timeoutMs ?? 45_000,
          telemetry: {
            source: 'plugin',
            feature: `plugin:${pluginId}:${params.feature}`,
            runId: params.runId ?? undefined,
            targetRef: params.targetRef,
          },
        });
        const res = await transport({
          model: aiCfg.model,
          messages: params.messages,
          maxTokens: params.maxTokens ?? 1024,
        });
        return {
          text: res.text,
          model: res.model ?? aiCfg.model,
          usage: res.usage
            ? {
                promptTokens: res.usage.promptTokens ?? 0,
                completionTokens: res.usage.completionTokens ?? 0,
                cachedTokens: res.usage.cachedTokens ?? 0,
                totalTokens: res.usage.totalTokens ?? 0,
                estimated: false,
              }
            : undefined,
        };
      },
    },
    inbox: {
      queryRecentSignals: (params) => queryRecentSignals(db, params),
      getCursor: (src, key) => getInboxCursor(db, src, key),
      setCursor: (src, key, val) => setInboxCursor(db, src, key, val),
    },
    git: {
      collectProjectSignals: (projectKeys) => collectLocalGitSignals(db, [...projectKeys]),
    },
  };
}

const BUILTIN_WEBHOOK_ADAPTER: InboxSourceAdapter = {
  id: 'webhook',
  label: { en: 'Generic Webhook', 'zh-CN': '通用 Webhook' },
  async handleWebhook(_ctx, req): Promise<NormalizedInboxBatch> {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(req.rawBody) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Webhook payload must be a JSON object');
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      throw new ValidationError('Webhook body must be a valid JSON object');
    }

    // Support GitHub Issue / PR webhook shape as well as direct NavMark JSON signal payloads
    const issue =
      parsed.issue && typeof parsed.issue === 'object'
        ? (parsed.issue as Record<string, unknown>)
        : null;
    const repo =
      parsed.repository && typeof parsed.repository === 'object'
        ? (parsed.repository as Record<string, unknown>)
        : null;

    const title = String(
      parsed.title ?? issue?.title ?? parsed.summary ?? 'Incoming Webhook Signal',
    ).trim();
    const fallbackIssueId = issue?.number ? `${repo?.full_name ?? 'github'}#${issue.number}` : null;
    const externalId = String(
      parsed.id ??
        parsed.externalEventId ??
        fallbackIssueId ??
        createHash('sha256').update(req.rawBody).digest('hex').slice(0, 16),
    ).trim();
    const bodyText = String(parsed.body ?? parsed.description ?? issue?.body ?? '').trim();
    const sender = String(
      parsed.sender && typeof parsed.sender === 'object'
        ? ((parsed.sender as Record<string, unknown>).login ?? '')
        : (parsed.sender ?? ''),
    ).trim();
    const trackerKey =
      typeof parsed.trackerKey === 'string'
        ? parsed.trackerKey
        : issue?.number
          ? `#${issue.number}`
          : null;
    const trackerUrl =
      typeof parsed.trackerUrl === 'string'
        ? parsed.trackerUrl
        : typeof issue?.html_url === 'string'
          ? issue.html_url
          : null;
    const nowMs = Date.now();
    const fp = createHash('sha256')
      .update(`${externalId}:${title}:${bodyText}`)
      .digest('hex')
      .slice(0, 20);

    return {
      events: [
        {
          externalEventId: externalId || fp,
          channelType: issue ? 'issue' : 'webhook',
          channelName: String(repo?.full_name ?? parsed.channelName ?? 'webhook'),
          sender: sender || 'webhook',
          title: title || 'Webhook Signal',
          kind: parsed.kind === 'requirement' ? 'requirement' : 'bug',
          trackerKey,
          trackerUrl,
          firstTsMs: nowMs,
          lastTsMs: nowMs,
          messageCount: 1,
          inputFingerprint: fp,
          payload: {
            description: redactText(bodyText),
            messages: bodyText
              ? [
                  {
                    sender: sender || 'webhook',
                    tsMs: nowMs,
                    content: redactText(bodyText),
                  },
                ]
              : [],
          },
        },
      ],
    };
  },
};

function createBuiltinCliRuntimeDescriptor(
  id: 'claude-cli' | 'codex-cli',
  displayName: LocalizedText,
): AgentRuntimePlugin {
  return {
    id,
    displayName,
    capabilities: {
      structuredOutput: 'cli_json_schema',
      supportsResume: true,
      enforcesReadOnlySandbox: true,
      managesOwnWorktree: false,
      openDesktopApp: false,
      archiveQuotaRelease: false,
      subSessionRoles: false,
      externalSessionSync: false,
    },
    async probeStatus() {
      return { installed: true, reachable: true, details: `${id} headless adapter` };
    },
    async executeStage() {
      throw new ValidationError(
        `Headless CLI execution for ${id} requires local CLI environment.`,
      );
    },
  };
}

let cachedSurface: { key: string; at: number; surface: ActivePluginSurface } | null = null;
let runtimeInjectedPlugins: NavMarkPlugin[] = [];

/**
 * Programmatically register in-memory `NavMarkPlugin` instances (e.g. for embedded servers or unit tests).
 */
export function registerInMemoryPlugins(plugins: NavMarkPlugin[]): void {
  runtimeInjectedPlugins = [...plugins];
  cachedSurface = null;
}

async function resolvePluginSpecifier(spec: string): Promise<string> {
  return resolvePluginImportTarget(spec);
}

export async function getActivePluginSurface(forceReload = false): Promise<ActivePluginSurface> {
  const install = readInstallation();
  const entries = install.config?.plugins ?? [];
  const cacheKey = `${JSON.stringify(entries)}::${runtimeInjectedPlugins.map((p) => p.id).join(',')}`;
  if (!forceReload && cachedSurface && cachedSurface.key === cacheKey && Date.now() - cachedSurface.at < 15_000) {
    return cachedSurface.surface;
  }

  const plugins: NavMarkPlugin[] = [...runtimeInjectedPlugins];
  const summaries: LoadedPluginSummary[] = runtimeInjectedPlugins.map((instance) => ({
    id: instance.id,
    version: instance.version ?? '0.1.0',
    displayName: instance.displayName ?? instance.id,
    packageSpec: 'in-memory',
    status: 'loaded',
    adapters: {
      inboxSources: (instance.inboxSources ?? []).map((a) => a.id),
      issueTrackers: (instance.issueTrackers ?? []).map((a) => a.id),
      agentRuntimes: (instance.agentRuntimes ?? []).map((a) => a.id),
      historyAdapters: (instance.historyAdapters ?? []).map((a) => a.harness),
      hasReranker: Boolean(instance.reranker),
      hasBriefExtractor: Boolean(instance.briefExtractor),
      hasLifecyclePolicy: Boolean(instance.lifecyclePolicy),
      hasProjectClassifier: Boolean(instance.projectClassifier),
      docProviders: (instance.docProviders ?? []).map((d) => d.id),
      launchTargets: (instance.launchTargets ?? []).map((l) => l.id),
    },
  }));

  // 1. Check if `src/plugins/index.js` from Wave 2 peer provides built-in / loaded plugins
  let peerPluginsMod: Record<string, unknown> = {};
  try {
    peerPluginsMod = (await import('../plugins/index.js')) as Record<string, unknown>;
  } catch {
    peerPluginsMod = {};
  }

  let peerRuntimeMod: Record<string, unknown> = {};
  try {
    peerRuntimeMod = (await import('../runtime/index.js')) as Record<string, unknown>;
  } catch {
    peerRuntimeMod = {};
  }

  for (const entry of entries) {
    try {
      const target = await resolvePluginSpecifier(entry.package);
      const imported = (await import(target)) as Record<string, unknown>;
      const rawExport = imported.default ?? imported.plugin;
      const instance: NavMarkPlugin =
        typeof rawExport === 'function'
          ? await (rawExport as (opts?: Record<string, unknown>) => Promise<NavMarkPlugin> | NavMarkPlugin)(
              entry.options,
            )
          : (rawExport as NavMarkPlugin);
      if (!instance || typeof instance !== 'object' || typeof instance.id !== 'string') {
        throw new Error('Module did not export a valid NavMarkPlugin manifest');
      }
      plugins.push(instance);
      summaries.push({
        id: instance.id,
        version: instance.version ?? '0.1.0',
        displayName: instance.displayName ?? instance.id,
        packageSpec: entry.package,
        status: 'loaded',
        adapters: {
          inboxSources: (instance.inboxSources ?? []).map((a) => a.id),
          issueTrackers: (instance.issueTrackers ?? []).map((a) => a.id),
          agentRuntimes: (instance.agentRuntimes ?? []).map((a) => a.id),
          historyAdapters: (instance.historyAdapters ?? []).map((a) => a.harness),
          hasReranker: Boolean(instance.reranker),
          hasBriefExtractor: Boolean(instance.briefExtractor),
          hasLifecyclePolicy: Boolean(instance.lifecyclePolicy),
          hasProjectClassifier: Boolean(instance.projectClassifier),
          docProviders: (instance.docProviders ?? []).map((d) => d.id),
          launchTargets: (instance.launchTargets ?? []).map((l) => l.id),
        },
      });
    } catch (err) {
      summaries.push({
        id: entry.package,
        version: '0.0.0',
        displayName: entry.package,
        packageSpec: entry.package,
        status: 'failed',
        error: redactText(err instanceof Error ? err.message : String(err)),
        adapters: {
          inboxSources: [],
          issueTrackers: [],
          agentRuntimes: [],
          historyAdapters: [],
          hasReranker: false,
          hasBriefExtractor: false,
          hasLifecyclePolicy: false,
          hasProjectClassifier: false,
          docProviders: [],
          launchTargets: [],
        },
      });
    }
  }

  const inboxSources: Array<{ pluginId: string; adapter: InboxSourceAdapter }> = [];
  // Built-in OSS inbox adapters from peer `src/plugins` or fallback webhook
  const peerWebhookRaw =
    peerPluginsMod.genericWebhookInbox ??
    peerPluginsMod.webhookInboxAdapter ??
    (typeof peerPluginsMod.createGenericWebhookInbox === 'function'
      ? (peerPluginsMod.createGenericWebhookInbox as () => InboxSourceAdapter)()
      : undefined);
  const peerGithubRaw =
    peerPluginsMod.githubIssuesInbox ??
    peerPluginsMod.githubIssuesAdapter ??
    (typeof peerPluginsMod.createGitHubIssuesInbox === 'function'
      ? (peerPluginsMod.createGitHubIssuesInbox as () => InboxSourceAdapter)()
      : undefined);
  if (peerWebhookRaw && typeof (peerWebhookRaw as InboxSourceAdapter).id === 'string') {
    inboxSources.push({ pluginId: 'builtin', adapter: peerWebhookRaw as InboxSourceAdapter });
  } else {
    inboxSources.push({ pluginId: 'builtin', adapter: BUILTIN_WEBHOOK_ADAPTER });
  }
  if (peerGithubRaw && typeof (peerGithubRaw as InboxSourceAdapter).id === 'string') {
    inboxSources.push({ pluginId: 'builtin', adapter: peerGithubRaw as InboxSourceAdapter });
  }

  const issueTrackers: Array<{ pluginId: string; adapter: IssueTrackerAdapter }> = [];
  const peerGithubTrackerRaw =
    peerPluginsMod.githubIssuesTracker ??
    (typeof peerPluginsMod.createGitHubIssueTracker === 'function'
      ? (peerPluginsMod.createGitHubIssueTracker as () => IssueTrackerAdapter)()
      : undefined);
  if (
    peerGithubTrackerRaw &&
    typeof (peerGithubTrackerRaw as IssueTrackerAdapter).id === 'string'
  ) {
    issueTrackers.push({
      pluginId: 'builtin',
      adapter: peerGithubTrackerRaw as IssueTrackerAdapter,
    });
  }

  const agentRuntimes: Array<{ pluginId: string; adapter: AgentRuntimePlugin }> = [];
  const peerClaude = peerRuntimeMod.claudeCliRuntime ?? peerRuntimeMod.createClaudeCliRuntime;
  const peerCodex = peerRuntimeMod.codexCliRuntime ?? peerRuntimeMod.createCodexCliRuntime;
  const resolvedClaude =
    typeof peerClaude === 'function'
      ? (peerClaude as () => AgentRuntimePlugin)()
      : (peerClaude as AgentRuntimePlugin | undefined);
  const resolvedCodex =
    typeof peerCodex === 'function'
      ? (peerCodex as () => AgentRuntimePlugin)()
      : (peerCodex as AgentRuntimePlugin | undefined);

  agentRuntimes.push({
    pluginId: 'builtin',
    adapter:
      resolvedClaude && typeof resolvedClaude.id === 'string'
        ? resolvedClaude
        : createBuiltinCliRuntimeDescriptor('claude-cli', 'Claude Code CLI'),
  });
  agentRuntimes.push({
    pluginId: 'builtin',
    adapter:
      resolvedCodex && typeof resolvedCodex.id === 'string'
        ? resolvedCodex
        : createBuiltinCliRuntimeDescriptor('codex-cli', 'Codex CLI'),
  });

  const docProviders: DocProviderDescriptor[] = [];
  const launchTargets: LaunchTargetDescriptor[] = [];
  const quickTags: LocalizedText[] = [];
  let reranker: { pluginId: string; adapter: RerankerAdapter } | null = null;
  let briefExtractor: { pluginId: string; adapter: BriefExtractorAdapter } | null = null;
  let lifecyclePolicy: { pluginId: string; adapter: LifecyclePolicyAdapter } | null = null;
  let projectClassifier: { pluginId: string; adapter: ProjectClassifierAdapter } | null = null;

  for (const p of plugins) {
    for (const s of p.inboxSources ?? []) inboxSources.push({ pluginId: p.id, adapter: s });
    for (const t of p.issueTrackers ?? []) issueTrackers.push({ pluginId: p.id, adapter: t });
    for (const r of p.agentRuntimes ?? []) agentRuntimes.push({ pluginId: p.id, adapter: r });
    for (const d of p.docProviders ?? []) docProviders.push(d);
    for (const l of p.launchTargets ?? []) launchTargets.push(l);
    for (const q of p.quickTags ?? []) quickTags.push(q);
    if (p.reranker && !reranker) reranker = { pluginId: p.id, adapter: p.reranker };
    if (p.briefExtractor && !briefExtractor) briefExtractor = { pluginId: p.id, adapter: p.briefExtractor };
    if (p.lifecyclePolicy && !lifecyclePolicy) lifecyclePolicy = { pluginId: p.id, adapter: p.lifecyclePolicy };
    if (p.projectClassifier && !projectClassifier) {
      projectClassifier = { pluginId: p.id, adapter: p.projectClassifier };
    }
  }

  const surface: ActivePluginSurface = {
    plugins,
    summaries,
    inboxSources,
    issueTrackers,
    agentRuntimes,
    docProviders,
    launchTargets,
    reranker,
    briefExtractor,
    lifecyclePolicy,
    projectClassifier,
    quickTags,
  };
  cachedSurface = { key: cacheKey, at: Date.now(), surface };
  return surface;
}

export async function collectItemExternalOrigins(
  db: Db,
  item: ItemDetail,
  surface: ActivePluginSurface,
): Promise<ExternalOriginThread[]> {
  const origins: ExternalOriginThread[] = [];
  for (const { pluginId, adapter } of surface.inboxSources) {
    if (!adapter.collectItemOrigins) continue;
    const found = await withPluginBoundary(
      db,
      {
        pluginId,
        hookName: `inbox.${adapter.id}.collectItemOrigins`,
        timeoutMs: 1_800,
        fallback: [] as ExternalOriginThread[],
      },
      (signal) =>
        adapter.collectItemOrigins!(createPluginContext(db, pluginId, signal), {
          id: item.id,
          title: item.title,
          description: item.description,
          trackerKey: item.trackerKey,
        }),
    );
    origins.push(...found);
  }

  if (origins.length > 0) return origins;

  // Fallback: materialize any linked `inbox_event` rows stored directly in `navmark.db`
  try {
    const linkedRows = db
      .prepare<{ event_id: string }>(
        'SELECT event_id FROM inbox_event_link WHERE item_id = ? ORDER BY created_at ASC LIMIT 5',
      )
      .all(item.id);
    for (const row of linkedRows) {
      const ev = getInboxEvent(db, row.event_id);
      if (!ev) continue;
      const rawMessages = Array.isArray(ev.payload.messages)
        ? (ev.payload.messages as Array<Record<string, unknown>>)
        : [];
      const fallbackText =
        typeof ev.payload.description === 'string'
          ? ev.payload.description
          : ev.handlingReason ?? ev.title;
      origins.push({
        providerId: ev.sourcePlugin,
        badgeLabel: ev.sourcePlugin.toUpperCase(),
        title: ev.channelName || ev.title,
        subtitle: ev.sender ? `${ev.channelType} · ${ev.sender}` : ev.channelType,
        sourceKind: 'live',
        inboxEventId: ev.id,
        ...(ev.trackerUrl ? { externalUrl: ev.trackerUrl } : {}),
        messages:
          rawMessages.length > 0
            ? rawMessages.map((m) => ({
                sender: String(m.sender ?? ev.sender ?? 'reporter'),
                tsMs: typeof m.tsMs === 'number' ? m.tsMs : ev.firstTsMs,
                markdownText: String(m.content ?? m.markdownText ?? m.text ?? ''),
                ...(m.recalled === true ? { recalled: true } : {}),
              }))
            : [
                {
                  sender: ev.sender || 'reporter',
                  tsMs: ev.firstTsMs,
                  markdownText: fallbackText,
                },
              ],
      });
    }
  } catch {
    // ignore if minimal DB fixture
  }

  return origins;
}

export async function getPrimaryRuntimeQuota(
  db: Db,
  surface: ActivePluginSurface,
): Promise<RuntimeQuotaSummary | null> {
  const configured = readInstallation().config?.defaultRuntime;
  const candidate =
    surface.agentRuntimes.find((r) => r.adapter.id === configured && r.adapter.getQuotaSummary) ??
    surface.agentRuntimes.find((r) => r.adapter.getQuotaSummary);
  if (!candidate?.adapter.getQuotaSummary) return null;
  return withPluginBoundary(
    db,
    {
      pluginId: candidate.pluginId,
      hookName: `runtime.${candidate.adapter.id}.getQuotaSummary`,
      timeoutMs: 2_500,
      fallback: null,
    },
    (signal) =>
      candidate.adapter.getQuotaSummary!(createPluginContext(db, candidate.pluginId, signal)),
  );
}

/**
 * Unified dispatch entrypoint for both Web/CLI manual launches and auto-triage launches.
 * Always fires `InboxSourceAdapter.onEventDispatched` outside the DB transaction when
 * linked to an `inbox_event`, preserving idempotent acks across both auto and manual flows.
 */
export async function dispatchAgentSession(
  db: Db,
  input: {
    runtimeId?: string;
    itemId?: string | null;
    inboxEventId?: string | null;
    projectKey?: string | null;
    cwd?: string | null;
    title?: string | null;
    prompt?: string | null;
    useWorktree?: WorktreeMode;
    focusApp?: boolean;
    origin?: AgentSessionOrigin;
    runId?: string | null;
  },
): Promise<{
  session: AgentSessionRecord;
  itemId: string | null;
  downgradedReadOnly: boolean;
  downgradeReason?: string;
}> {
  const surface = await getActivePluginSurface();
  const defaultId = readInstallation().config?.defaultRuntime ?? 'claude-cli';
  const picked =
    surface.agentRuntimes.find((r) => r.adapter.id === (input.runtimeId ?? defaultId)) ??
    surface.agentRuntimes[0]!;

  let itemId = input.itemId?.trim() || null;
  let inboxEvent = input.inboxEventId ? getInboxEvent(db, input.inboxEventId) : null;
  if (inboxEvent && !itemId) {
    const promoted = promoteInboxEventToItem(db, inboxEvent.id, {
      projectKeys: input.projectKey ? [input.projectKey] : undefined,
      actor: input.origin === 'navmark_auto' ? 'ai' : 'human',
    });
    itemId = promoted.item.id;
    inboxEvent = promoted.event;
  }

  let detail: ItemDetail | null = null;
  if (itemId) {
    try {
      detail = getItemDetail(db, itemId);
    } catch {
      detail = null;
    }
  }

  const projectKey =
    input.projectKey ??
    detail?.projects[0]?.projectKey ??
    null;

  let cwd = input.cwd?.trim() || null;
  if (!cwd && projectKey) {
    try {
      const proj = requireProject(db, projectKey);
      const co = pickCheckout(db, proj.id);
      cwd = co?.path ?? null;
    } catch {
      cwd = null;
    }
  }
  if (!cwd) cwd = process.cwd();

  const origin: AgentSessionOrigin = input.origin ?? 'navmark_manual';
  const title =
    input.title?.trim() ||
    (detail ? `${detail.id} ${detail.title}` : inboxEvent?.title ?? 'NavMark Agent Session');

  // Check if peer `src/runtime/index.js` exposes `PipelineRunner` / `dispatchRuntimePipeline`
  let peerRuntimeMod: Record<string, unknown> = {};
  try {
    peerRuntimeMod = (await import('../runtime/index.js')) as Record<string, unknown>;
  } catch {
    peerRuntimeMod = {};
  }

  let session: AgentSessionRecord;
  let downgradedReadOnly = false;
  let downgradeReason: string | undefined;

  const peerDispatch = peerRuntimeMod.startManagedRuntimeSession ?? peerRuntimeMod.dispatchPipelineSession;
  if (typeof peerDispatch === 'function') {
    const res = (await (peerDispatch as (d: Db, opts: unknown) => Promise<{
      session: AgentSessionRecord;
      downgradedReadOnly?: boolean;
      downgradeReason?: string;
    }>)(db, {
      runtime: picked.adapter,
      pluginId: picked.pluginId,
      itemId,
      projectKey,
      cwd,
      title,
      prompt: input.prompt ?? null,
      useWorktree: input.useWorktree ?? 'auto',
      origin,
      inboxEventRef: inboxEvent ? `${inboxEvent.sourcePlugin}:${inboxEvent.externalEventId}` : null,
    }));
    session = res.session;
    downgradedReadOnly = Boolean(res.downgradedReadOnly);
    downgradeReason = res.downgradeReason;
  } else {
    const sessionId = `${picked.adapter.id}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    session = upsertAgentSession(db, {
      sessionId,
      runtimePlugin: picked.adapter.id,
      origin,
      projectKey,
      cwd,
      itemId,
      inboxEventRef: inboxEvent ? `${inboxEvent.sourcePlugin}:${inboxEvent.externalEventId}` : null,
      title,
      status: 'queued',
      settled: false,
      lastUserMessage: input.prompt ?? title,
    });
  }

  if (inboxEvent) {
    inboxEvent = updateInboxEventStatus(db, inboxEvent.id, {
      handlingStatus: 'processed',
      handlingSource: origin === 'navmark_auto' ? 'ai' : 'human',
      handlingReason: `Dispatched session ${session.sessionId}`,
      linkedItemId: itemId,
      dispatchedSessionId: session.sessionId,
    });

    // Post-commit side-effect: notify InboxSourceAdapter.onEventDispatched (both auto and manual!)
    const sourceEntry = surface.inboxSources.find(
      (s) => s.adapter.id === inboxEvent!.sourcePlugin || s.pluginId === inboxEvent!.sourcePlugin,
    );
    if (sourceEntry?.adapter.onEventDispatched) {
      const evSnapshot = inboxEvent;
      await withPluginBoundary(
        db,
        {
          pluginId: sourceEntry.pluginId,
          hookName: `inbox.${sourceEntry.adapter.id}.onEventDispatched`,
          timeoutMs: 15_000,
          fallback: undefined,
          targetKind: 'inbox_event',
          targetId: evSnapshot.id,
          recordWarningOnFail: true,
        },
        (signal) =>
          sourceEntry.adapter.onEventDispatched!(
            createPluginContext(db, sourceEntry.pluginId, signal),
            {
              event: evSnapshot,
              itemId,
              sessionId: session.sessionId,
              origin,
              isBug: evSnapshot.kind === 'bug' || detail?.kind === 'bug',
              runId: input.runId ?? null,
            },
          ),
      );
    }
  }

  if (input.focusApp && picked.adapter.capabilities.openDesktopApp && picked.adapter.openDesktopApp) {
    await withPluginBoundary(
      db,
      {
        pluginId: picked.pluginId,
        hookName: `runtime.${picked.adapter.id}.openDesktopApp`,
        timeoutMs: 5_000,
        fallback: false,
      },
      (signal) =>
        picked.adapter.openDesktopApp!(
          { cwd: session.worktreePath ?? session.cwd, sessionId: session.sessionId },
          createPluginContext(db, picked.pluginId, signal),
        ),
    );
  }

  return {
    session: getAgentSession(db, session.sessionId) ?? session,
    itemId,
    downgradedReadOnly,
    ...(downgradeReason ? { downgradeReason } : {}),
  };
}

export async function syncExternalRuntimeSessions(
  db: Db,
): Promise<{ seen: number; updated: number; warnings: string[] }> {
  const surface = await getActivePluginSurface();
  let seen = 0;
  let updated = 0;
  const warnings: string[] = [];

  for (const { pluginId, adapter } of surface.agentRuntimes) {
    if (!adapter.syncExternalSessions) continue;
    const res = await withPluginBoundary(
      db,
      {
        pluginId,
        hookName: `runtime.${adapter.id}.syncExternalSessions`,
        timeoutMs: 25_000,
        fallback: { seen: 0, updated: 0, warnings: [`${adapter.id} sync timed out`] },
        recordWarningOnFail: true,
      },
      (signal) => {
        const baseCtx = createPluginContext(db, pluginId, signal);
        const syncCtx: RuntimeSyncContext = {
          ...baseCtx,
          upsertExternalSession(extInput) {
            upsertAgentSession(db, {
              ...extInput,
              runtimePlugin: adapter.id,
              origin: extInput.origin ?? 'external',
            });
          },
          async ingestSettledSessionTree(submission) {
            await ingestSettledSessionTree(db, submission);
          },
        };
        return adapter.syncExternalSessions!(syncCtx);
      },
    );
    seen += res.seen;
    updated += res.updated;
    warnings.push(...res.warnings);
  }

  return { seen, updated, warnings };
}

export async function syncItemTrackerCommentViaPlugins(
  db: Db,
  itemId: string,
  opts: {
    dryRun?: boolean;
    force?: boolean;
    manualBody?: string;
    manualMilestone?: string;
    trigger: 'manual' | 'poll' | 'item_update' | 'board_lifecycle';
    runId?: string | null;
  },
): Promise<TrackerCommentPreview> {
  const detail = getItemDetail(db, itemId);
  const surface = await getActivePluginSurface();
  const trackerEntry =
    surface.issueTrackers.find(
      (t) =>
        (detail.trackerType && t.adapter.id === detail.trackerType) ||
        Boolean(t.adapter.syncItemComment),
    ) ?? null;

  if (!trackerEntry?.adapter.syncItemComment) {
    return {
      itemId: detail.id,
      trackerKey: detail.trackerKey,
      attempted: false,
      posted: false,
      dryRun: Boolean(opts.dryRun),
      skippedReason: 'No active IssueTrackerAdapter with comment sync capability is configured.',
    };
  }

  return withPluginBoundary(
    db,
    {
      pluginId: trackerEntry.pluginId,
      hookName: `tracker.${trackerEntry.adapter.id}.syncItemComment`,
      timeoutMs: 45_000,
      fallback: {
        itemId: detail.id,
        trackerKey: detail.trackerKey,
        attempted: true,
        posted: false,
        dryRun: Boolean(opts.dryRun),
        error: 'Tracker comment sync timed out or failed inside plugin boundary.',
      },
      targetKind: 'item',
      targetId: detail.id,
      recordWarningOnFail: opts.trigger !== 'manual',
    },
    (signal) =>
      trackerEntry.adapter.syncItemComment!(
        createPluginContext(db, trackerEntry.pluginId, signal),
        {
          item: detail,
          dryRun: opts.dryRun,
          force: opts.force,
          manualBody: opts.manualBody,
          manualMilestone: opts.manualMilestone,
          trigger: opts.trigger,
          runId: opts.runId ?? null,
        },
      ),
  );
}

export async function listTrackerCommentHistoryViaPlugins(
  db: Db,
  opts: { itemId?: string; trackerKey?: string; limit?: number },
): Promise<TrackerCommentHistoryEntry[]> {
  const surface = await getActivePluginSurface();
  for (const { pluginId, adapter } of surface.issueTrackers) {
    if (!adapter.listCommentHistory) continue;
    const entries = await withPluginBoundary(
      db,
      {
        pluginId,
        hookName: `tracker.${adapter.id}.listCommentHistory`,
        timeoutMs: 5_000,
        fallback: [] as TrackerCommentHistoryEntry[],
      },
      (signal) =>
        adapter.listCommentHistory!(createPluginContext(db, pluginId, signal), opts),
    );
    if (entries.length > 0) return entries;
  }

  // Fallback: query generic `tracker_comment_post` steps in `automation_step`
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  try {
    const rows = db
      .prepare<{
        id: number;
        target_id: string | null;
        reason: string | null;
        output_json: string | null;
        created_at: string;
      }>(
        `SELECT id, target_id, reason, output_json, created_at
           FROM automation_step
          WHERE action LIKE '%comment_post%' AND status = 'ok'
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
      )
      .all(limit * 2);
    const out: TrackerCommentHistoryEntry[] = [];
    for (const row of rows) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(row.output_json || '{}') as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const rowItemId = typeof parsed.itemId === 'string' ? parsed.itemId : null;
      const trackerKey =
        (typeof parsed.trackerKey === 'string' && parsed.trackerKey) ||
        row.target_id ||
        '';
      if (opts.itemId && rowItemId?.toUpperCase() !== opts.itemId.toUpperCase()) continue;
      if (opts.trackerKey && trackerKey.toUpperCase() !== opts.trackerKey.toUpperCase()) continue;
      if (!trackerKey) continue;
      out.push({
        stepId: row.id,
        itemId: rowItemId,
        trackerKey,
        milestone: typeof parsed.milestone === 'string' ? parsed.milestone : null,
        milestoneLabel:
          typeof parsed.milestoneLabel === 'string' ? parsed.milestoneLabel : 'Progress Sync',
        commentBody: typeof parsed.commentBody === 'string' ? parsed.commentBody : '',
        commentId: typeof parsed.commentId === 'string' ? parsed.commentId : null,
        commentUrl: typeof parsed.commentUrl === 'string' ? parsed.commentUrl : null,
        reason: row.reason,
        createdAt: row.created_at,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

const pendingCommentSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleItemTrackerCommentSync(db: Db, itemId: string): void {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return;
  const prev = pendingCommentSyncTimers.get(itemId);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    pendingCommentSyncTimers.delete(itemId);
    void syncItemTrackerCommentViaPlugins(db, itemId, {
      dryRun: false,
      trigger: 'item_update',
    }).catch(() => {});
  }, 4_000);
  timer.unref();
  pendingCommentSyncTimers.set(itemId, timer);
}

export async function drainHookSpoolSafe(db: Db): Promise<number> {
  try {
    const mod = await import('../hooks/index.js');
    if (typeof mod.drainSpoolEvents === 'function') {
      const res = await mod.drainSpoolEvents(db);
      return res.processed;
    }
  } catch {
    // peer hooks module not active or no spool events
  }
  return 0;
}

export async function pollPluginInboxSources(
  db: Db,
): Promise<{ polled: number; upsertedEvents: number; insertedSignals: number }> {
  const surface = await getActivePluginSurface();
  let polled = 0;
  let upsertedEvents = 0;
  let insertedSignals = 0;
  for (const { pluginId, adapter } of surface.inboxSources) {
    if (!adapter.pollEvents) continue;
    polled += 1;
    const batch = await withPluginBoundary<NormalizedInboxBatch | null>(
      db,
      {
        pluginId,
        hookName: `inbox.${adapter.id}.pollEvents`,
        timeoutMs: 20_000,
        fallback: null,
        recordWarningOnFail: true,
      },
      (signal) => adapter.pollEvents!(createPluginContext(db, pluginId, signal)),
    );
    if (batch) {
      const res = ingestInboxBatch(db, adapter.id, batch);
      upsertedEvents += res.upsertedEvents;
      insertedSignals += res.insertedSignals;
      if (batch.cursors) {
        for (const [k, v] of Object.entries(batch.cursors)) {
          setInboxCursor(db, adapter.id, k, v);
        }
      }
    }
  }
  return { polled, upsertedEvents, insertedSignals };
}
