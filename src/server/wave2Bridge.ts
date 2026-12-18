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
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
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
  createDatabaseTelemetrySink,
  hasAutomationStepForTarget,
  recordAutomationStep,
} from '../domain/automationAudit.js';
import {
  collectLocalGitSignals,
  evolveBoardIntelligence,
  type BoardEvolutionResult,
} from '../domain/boardIntelligence.js';
import { ValidationError } from '../domain/errors.js';
import { nowIso } from '../domain/ids.js';
import {
  ensureInboxAutoDispatchCutoverMs,
  getInboxCursor,
  getInboxEvent,
  ingestInboxBatch,
  promoteInboxEventToItem,
  queryRecentSignals,
  setInboxCursor,
  triagePendingInboxEvents,
  updateInboxEventStatus,
  type InboxTriageBatchResult,
} from '../domain/inbox.js';
import {
  expandTilde,
  navmarkHome,
  readInstallation,
} from '../domain/installation.js';
import { pickCheckout } from '../domain/itemContext.js';
import { getItem, getItemDetail } from '../domain/items.js';
import { launch, type LaunchEffects } from '../domain/launch.js';
import { resolvePluginImportTarget } from '../plugins/registry.js';
import { redactText } from '../domain/projectKey.js';
import { listCheckouts, requireProject } from '../domain/projects.js';
import type { UntrustedSourceBlock } from '../domain/runContext.js';
import { ingestSettledSessionTree } from '../domain/sessionHarvest.js';
import { resolveGitWorkspaceFast } from '../hooks/gitFast.js';
import type {
  AgentRuntimePlugin,
  BriefExtractorAdapter,
  DocProviderDescriptor,
  ExternalIssueSnapshot,
  HistoryAdapter,
  InboxSourceAdapter,
  IssueTrackerAdapter,
  LaunchTargetDescriptor,
  LifecyclePolicyAdapter,
  NavMarkPlugin,
  NormalizedInboxBatch,
  PluginContext,
  PluginSecretProbeContext,
  PluginSecurityPolicy,
  ProjectClassifierAdapter,
  RerankerAdapter,
  RuntimeSyncContext,
  TrackerCommentHistoryEntry,
  TrackerCommentPreview,
} from '../shared/pluginSdk.js';
import type { SecretLiteralProbe } from '../shared/redactor.js';
import type {
  AgentSessionOrigin,
  AgentSessionRecord,
  ExternalOriginImage,
  ExternalOriginThread,
  InboxEventRecord,
  Item,
  ItemDetail,
  LaunchResult,
  LaunchTarget,
  LocalizedText,
  ManagedWorktreeRecord,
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
  historyAdapters: Array<{ pluginId: string; adapter: HistoryAdapter }>;
  docProviders: DocProviderDescriptor[];
  launchTargets: LaunchTargetDescriptor[];
  launchTargetEntries: Array<{ pluginId: string; adapter: LaunchTargetDescriptor }>;
  reranker: { pluginId: string; adapter: RerankerAdapter } | null;
  briefExtractor: { pluginId: string; adapter: BriefExtractorAdapter } | null;
  lifecyclePolicy: { pluginId: string; adapter: LifecyclePolicyAdapter } | null;
  projectClassifier: { pluginId: string; adapter: ProjectClassifierAdapter } | null;
  securityPolicy: PluginSecurityPolicy;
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
  const telemetrySink = createDatabaseTelemetrySink(db);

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
      get enabled(): boolean {
        const install = readInstallation();
        return Boolean(
          install.config?.ai &&
            install.config.ai.mode === 'openai-compatible' &&
            install.config.ai.baseUrl &&
            install.config.ai.model,
        );
      },
      async complete(params) {
        const install = readInstallation();
        const aiCfg = install.config?.ai
          ? aiConfigOf(install.config.ai, {
              source: 'plugin',
              feature: `plugin:${pluginId}:${params.feature}`,
              runId: params.runId ?? undefined,
              targetRef: params.targetRef,
              sink: telemetrySink,
            })
          : null;
        if (!aiCfg) {
          throw new Error('Remote AI Brain is not configured in ~/.navmark/config.json');
        }
        const transport = createAiTransport({
          ...aiCfg,
          timeoutMs: params.timeoutMs ?? 45_000,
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
                estimated: Boolean(res.usage.estimated),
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

  const historyAdapters: Array<{ pluginId: string; adapter: HistoryAdapter }> = [];
  const docProviders: DocProviderDescriptor[] = [];
  const launchTargets: LaunchTargetDescriptor[] = [];
  const launchTargetEntries: Array<{ pluginId: string; adapter: LaunchTargetDescriptor }> = [];
  const securityPolicies: PluginSecurityPolicy[] = [];
  const quickTags: LocalizedText[] = [];
  let reranker: { pluginId: string; adapter: RerankerAdapter } | null = null;
  let briefExtractor: { pluginId: string; adapter: BriefExtractorAdapter } | null = null;
  let lifecyclePolicy: { pluginId: string; adapter: LifecyclePolicyAdapter } | null = null;
  let projectClassifier: { pluginId: string; adapter: ProjectClassifierAdapter } | null = null;

  for (const p of plugins) {
    for (const s of p.inboxSources ?? []) inboxSources.push({ pluginId: p.id, adapter: s });
    for (const t of p.issueTrackers ?? []) issueTrackers.push({ pluginId: p.id, adapter: t });
    for (const r of p.agentRuntimes ?? []) agentRuntimes.push({ pluginId: p.id, adapter: r });
    for (const h of p.historyAdapters ?? []) historyAdapters.push({ pluginId: p.id, adapter: h });
    for (const d of p.docProviders ?? []) docProviders.push(d);
    for (const l of p.launchTargets ?? []) {
      launchTargets.push(l);
      launchTargetEntries.push({ pluginId: p.id, adapter: l });
    }
    for (const q of p.quickTags ?? []) quickTags.push(q);
    if (p.securityPolicy) securityPolicies.push(p.securityPolicy);
    if (p.reranker && !reranker) reranker = { pluginId: p.id, adapter: p.reranker };
    if (p.briefExtractor && !briefExtractor) briefExtractor = { pluginId: p.id, adapter: p.briefExtractor };
    if (p.lifecyclePolicy && !lifecyclePolicy) lifecyclePolicy = { pluginId: p.id, adapter: p.lifecyclePolicy };
    if (p.projectClassifier && !projectClassifier) {
      projectClassifier = { pluginId: p.id, adapter: p.projectClassifier };
    }
  }

  let cachedSecrets: { expiresAtMs: number; probes: SecretLiteralProbe[] } | null = null;
  const securityPolicy: PluginSecurityPolicy =
    securityPolicies.length === 0
      ? {}
      : {
          extraLeakPathGlobs: [
            ...new Set(securityPolicies.flatMap((sp) => sp.extraLeakPathGlobs ?? [])),
          ],
          preserveSignedMediaHost: (hostname: string): boolean => {
            for (const sp of securityPolicies) {
              if (!sp.preserveSignedMediaHost) continue;
              try {
                if (sp.preserveSignedMediaHost(hostname)) return true;
              } catch {
                // isolate plugin securityPolicy hook errors
              }
            }
            return false;
          },
          collectLiveSecrets: (probeCtx: PluginSecretProbeContext): SecretLiteralProbe[] => {
            const now = Date.now();
            if (cachedSecrets && now < cachedSecrets.expiresAtMs) {
              return cachedSecrets.probes;
            }
            const probes: SecretLiteralProbe[] = [];
            for (const sp of securityPolicies) {
              if (!sp.collectLiveSecrets) continue;
              try {
                for (const item of sp.collectLiveSecrets(probeCtx)) {
                  if (item && typeof item.literal === 'string' && item.literal.length >= 8) {
                    probes.push(item);
                  }
                }
              } catch {
                // isolate plugin secret probe errors
              }
            }
            cachedSecrets = { expiresAtMs: now + 60_000, probes };
            return probes;
          },
        };

  const surface: ActivePluginSurface = {
    plugins,
    summaries,
    inboxSources,
    issueTrackers,
    agentRuntimes,
    historyAdapters,
    docProviders,
    launchTargets,
    launchTargetEntries,
    reranker,
    briefExtractor,
    lifecyclePolicy,
    projectClassifier,
    securityPolicy,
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
  const normalizeOriginImages = (raw: unknown): ExternalOriginImage[] => {
    if (!Array.isArray(raw)) return [];
    const out: ExternalOriginImage[] = [];
    raw.forEach((entry, idx) => {
      if (typeof entry === 'string' && entry.trim()) {
        out.push({ index: idx, url: entry.trim() });
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const url =
          typeof rec.url === 'string' && rec.url.trim()
            ? rec.url.trim()
            : typeof rec.proxyUrl === 'string' && rec.proxyUrl.trim()
              ? rec.proxyUrl.trim()
              : typeof rec.src === 'string' && rec.src.trim()
                ? rec.src.trim()
                : '';
        if (url) {
          out.push({
            index: typeof rec.index === 'number' ? rec.index : idx,
            url,
            ...(typeof rec.alt === 'string' && rec.alt.trim() ? { alt: rec.alt.trim() } : {}),
          });
        }
      }
    });
    return out;
  };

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
      const payloadImages = normalizeOriginImages(ev.payload.images);
      const fallbackText =
        typeof ev.payload.description === 'string'
          ? ev.payload.description
          : ev.handlingReason ?? ev.title;

      const anyMessageHasImages = rawMessages.some(
        (m) => normalizeOriginImages(m.images).length > 0,
      );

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
            ? rawMessages.map((m, idx) => {
                const rawTs = m.tsMs ?? m.ts_ms;
                const tsMs =
                  typeof rawTs === 'number' && Number.isFinite(rawTs)
                    ? rawTs
                    : typeof rawTs === 'string' && rawTs.trim() && Number.isFinite(Number(rawTs))
                      ? Number(rawTs)
                      : ev.firstTsMs;
                const msgImages = normalizeOriginImages(m.images);
                const effectiveImages =
                  msgImages.length > 0
                    ? msgImages
                    : idx === 0 && !anyMessageHasImages && payloadImages.length > 0
                      ? payloadImages
                      : [];
                return {
                  sender: String(m.sender ?? ev.sender ?? 'reporter'),
                  tsMs,
                  markdownText: String(m.content ?? m.markdownText ?? m.text ?? ''),
                  ...(m.recalled === true ? { recalled: true } : {}),
                  ...(effectiveImages.length > 0 ? { images: effectiveImages } : {}),
                };
              })
            : [
                {
                  sender: ev.sender || 'reporter',
                  tsMs: ev.firstTsMs,
                  markdownText: fallbackText,
                  ...(payloadImages.length > 0 ? { images: payloadImages } : {}),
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

export async function lookupExternalIssueViaPlugins(
  db: Db,
  trackerKey: string,
  surfaceArg?: ActivePluginSurface,
): Promise<ExternalIssueSnapshot | null> {
  const key = trackerKey.trim();
  if (!key) return null;
  const surface = surfaceArg ?? (await getActivePluginSurface());
  for (const { pluginId, adapter } of surface.issueTrackers) {
    if (!adapter.fetchIssue) continue;
    const snap = await withPluginBoundary<ExternalIssueSnapshot | null>(
      db,
      {
        pluginId,
        hookName: `tracker.${adapter.id}.fetchIssue`,
        timeoutMs: 10_000,
        fallback: null,
      },
      (signal) => adapter.fetchIssue!(createPluginContext(db, pluginId, signal), key),
    );
    if (snap) return snap;
  }
  return null;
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
  runtimeId: string;
  runtimeName: LocalizedText;
  item: Item | null;
  itemId: string | null;
  inboxEvent: InboxEventRecord | null;
  worktree: ManagedWorktreeRecord | null;
  downgradedReadOnly: boolean;
  downgradedToReadonly: boolean;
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

  const untrustedBlocks: UntrustedSourceBlock[] = [];
  if (inboxEvent) {
    const rawMsgs = Array.isArray(inboxEvent.payload.messages)
      ? (inboxEvent.payload.messages as Array<Record<string, unknown>>)
      : [];
    const msgContent =
      rawMsgs.length > 0
        ? rawMsgs
            .map((m) => `[${String(m.sender ?? inboxEvent!.sender)}] ${String(m.content ?? m.markdownText ?? m.text ?? '')}`)
            .join('\n')
        : typeof inboxEvent.payload.description === 'string'
          ? inboxEvent.payload.description
          : typeof inboxEvent.payload.body === 'string'
            ? inboxEvent.payload.body
            : inboxEvent.title;
    if (msgContent.trim()) {
      untrustedBlocks.push({
        name: 'inbox',
        source: `${inboxEvent.sourcePlugin}:${inboxEvent.channelName || inboxEvent.externalEventId}`,
        content: msgContent,
      });
    }
  }
  const effectiveTrackerKey = inboxEvent?.trackerKey ?? detail?.trackerKey ?? null;
  if (effectiveTrackerKey) {
    const issueSnap = await lookupExternalIssueViaPlugins(db, effectiveTrackerKey, surface);
    if (issueSnap) {
      untrustedBlocks.push({
        name: 'tracker',
        source: `${issueSnap.trackerId}:${issueSnap.key}`,
        content: [
          `Key: ${issueSnap.key}`,
          `Title: ${issueSnap.title}`,
          `Status: ${issueSnap.status}`,
          ...(issueSnap.assignee ? [`Assignee: ${issueSnap.assignee}`] : []),
          ...(issueSnap.description ? ['', issueSnap.description] : []),
        ].join('\n'),
      });
    }
  }

  // Check if peer `src/runtime/index.js` exposes `startManagedRuntimeSession`
  let peerRuntimeMod: Record<string, unknown> = {};
  try {
    peerRuntimeMod = (await import('../runtime/index.js')) as Record<string, unknown>;
  } catch {
    peerRuntimeMod = {};
  }

  let session: AgentSessionRecord;
  let managedWorktree: ManagedWorktreeRecord | null = null;
  let downgradedReadOnly = false;
  let downgradeReason: string | undefined;

  const peerDispatch = peerRuntimeMod.startManagedRuntimeSession ?? peerRuntimeMod.dispatchPipelineSession;
  if (typeof peerDispatch === 'function') {
    const res = (await (peerDispatch as (d: Db, opts: unknown) => Promise<{
      session: AgentSessionRecord;
      worktree?: ManagedWorktreeRecord | null;
      downgradedReadOnly?: boolean;
      downgradeReason?: string;
    }>)(db, {
      runtime: picked.adapter,
      pluginId: picked.pluginId,
      securityPolicy: surface.securityPolicy,
      itemId,
      projectKey,
      cwd,
      title,
      prompt: input.prompt ?? null,
      useWorktree: input.useWorktree ?? 'auto',
      origin,
      inboxEventId: inboxEvent?.id ?? null,
      inboxEventRef: inboxEvent ? `${inboxEvent.sourcePlugin}:${inboxEvent.externalEventId}` : null,
      untrustedBlocks,
    }));
    session = res.session;
    managedWorktree = res.worktree ?? null;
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

  let resolvedItem: Item | null = null;
  if (itemId) {
    try {
      resolvedItem = getItem(db, itemId);
    } catch {
      resolvedItem = null;
    }
  }

  return {
    session: getAgentSession(db, session.sessionId) ?? session,
    runtimeId: picked.adapter.id,
    runtimeName: picked.adapter.displayName,
    item: resolvedItem,
    itemId,
    inboxEvent,
    worktree: managedWorktree,
    downgradedReadOnly,
    downgradedToReadonly: downgradedReadOnly,
    ...(downgradeReason ? { downgradeReason } : {}),
  };
}

function safeRealpathBridge(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

export async function syncExternalRuntimeSessions(
  db: Db,
): Promise<{ seen: number; updated: number; harvestedCount: number; warnings: string[] }> {
  const surface = await getActivePluginSurface();
  let seen = 0;
  let updated = 0;
  let harvestedCount = 0;
  const warnings: string[] = [];

  const checkoutEntries = (() => {
    try {
      return db
        .prepare<{ project_key: string; path: string }>(
          `SELECT p.project_key, COALESCE(c.local_path, c.path) AS path
             FROM checkout c
             JOIN project p ON p.id = c.project_id
            WHERE c.project_id IS NOT NULL AND c.path NOT LIKE 'navmark-device://%'`,
        )
        .all()
        .filter((r) => Boolean(r.path))
        .map((r) => ({
          projectKey: r.project_key,
          absPath: resolve(r.path),
          realPath: safeRealpathBridge(r.path),
        }))
        .sort((a, b) => b.realPath.length - a.realPath.length);
    } catch {
      return [];
    }
  })();

  const managedWtEntries = (() => {
    try {
      return db
        .prepare<{ project_key: string; worktree_path: string; branch: string | null }>(
          'SELECT project_key, worktree_path, branch FROM managed_worktree',
        )
        .all()
        .filter((r) => Boolean(r.worktree_path))
        .map((r) => ({
          projectKey: r.project_key,
          absPath: resolve(r.worktree_path),
          realPath: safeRealpathBridge(r.worktree_path),
          branch: r.branch,
        }))
        .sort((a, b) => b.realPath.length - a.realPath.length);
    } catch {
      return [];
    }
  })();

  const configuredRoots = (readInstallation().config?.projectRoots ?? []).map((r) => {
    const abs = expandTilde(r);
    return { absPath: abs, realPath: safeRealpathBridge(abs) };
  });

  const scopeCache = new Map<
    string,
    {
      inScope: boolean;
      projectKey: string | null;
      worktreePath: string | null;
      branch: string | null;
    }
  >();

  const isInsidePath = (targetAbs: string, targetReal: string, baseAbs: string, baseReal: string) =>
    targetAbs === baseAbs ||
    targetAbs.startsWith(`${baseAbs}${sep}`) ||
    targetReal === baseReal ||
    targetReal.startsWith(`${baseReal}${sep}`);

  const resolveCwdScope = (rawCwd: string, rawWorktreePath?: string | null) => {
    const key = `${rawCwd}::${rawWorktreePath ?? ''}`;
    const cached = scopeCache.get(key);
    if (cached) return cached;

    const probeDir = (rawWorktreePath?.trim() || rawCwd || '').trim();
    if (!probeDir) {
      const empty = { inScope: false, projectKey: null, worktreePath: null, branch: null };
      scopeCache.set(key, empty);
      return empty;
    }

    const abs = resolve(probeDir);
    const real = safeRealpathBridge(probeDir);
    const cwdAbs = rawCwd ? resolve(rawCwd) : abs;
    const cwdReal = rawCwd ? safeRealpathBridge(rawCwd) : real;

    for (const wt of managedWtEntries) {
      if (
        isInsidePath(abs, real, wt.absPath, wt.realPath) ||
        isInsidePath(cwdAbs, cwdReal, wt.absPath, wt.realPath)
      ) {
        const hit = {
          inScope: true,
          projectKey: wt.projectKey,
          worktreePath: wt.absPath,
          branch: wt.branch,
        };
        scopeCache.set(key, hit);
        return hit;
      }
    }

    const gitWs = resolveGitWorkspaceFast(probeDir) ?? (rawCwd ? resolveGitWorkspaceFast(rawCwd) : null);
    const isLinkedGitWorktree = Boolean(gitWs && gitWs.checkoutRoot !== gitWs.mainRepoRoot);

    for (const co of checkoutEntries) {
      if (
        isInsidePath(abs, real, co.absPath, co.realPath) ||
        isInsidePath(cwdAbs, cwdReal, co.absPath, co.realPath) ||
        (gitWs &&
          (isInsidePath(
            gitWs.logicalMainRepoRoot,
            gitWs.mainRepoRoot,
            co.absPath,
            co.realPath,
          ) ||
            isInsidePath(gitWs.checkoutRoot, gitWs.checkoutRoot, co.absPath, co.realPath)))
      ) {
        const hit = {
          inScope: true,
          projectKey: co.projectKey,
          worktreePath: isLinkedGitWorktree ? gitWs!.checkoutRoot : null,
          branch: gitWs?.branch ?? null,
        };
        scopeCache.set(key, hit);
        return hit;
      }
    }

    const insideConfiguredRoot = configuredRoots.some(
      (root) =>
        isInsidePath(abs, real, root.absPath, root.realPath) ||
        isInsidePath(cwdAbs, cwdReal, root.absPath, root.realPath) ||
        Boolean(
          gitWs &&
            isInsidePath(
              gitWs.logicalMainRepoRoot,
              gitWs.mainRepoRoot,
              root.absPath,
              root.realPath,
            ),
        ),
    );

    const out = {
      inScope: insideConfiguredRoot,
      projectKey: null,
      worktreePath: isLinkedGitWorktree ? gitWs!.checkoutRoot : null,
      branch: gitWs?.branch ?? null,
    };
    scopeCache.set(key, out);
    return out;
  };

  for (const { pluginId, adapter } of surface.agentRuntimes) {
    if (!adapter.syncExternalSessions) continue;
    const ignoredOutOfScopeIds = new Set<string>();
    let skippedInAdapter = 0;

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
            if (
              extInput.parentSessionId &&
              ignoredOutOfScopeIds.has(extInput.parentSessionId)
            ) {
              ignoredOutOfScopeIds.add(extInput.sessionId);
              skippedInAdapter += 1;
              return;
            }
            const existing = getAgentSession(db, extInput.sessionId);
            const effectiveOrigin = extInput.origin ?? existing?.origin ?? 'external';
            const scope = resolveCwdScope(extInput.cwd, extInput.worktreePath);

            if (effectiveOrigin === 'external' && !scope.inScope && !existing) {
              ignoredOutOfScopeIds.add(extInput.sessionId);
              skippedInAdapter += 1;
              return;
            }

            upsertAgentSession(db, {
              ...extInput,
              projectKey: extInput.projectKey ?? scope.projectKey ?? null,
              worktreePath: extInput.worktreePath ?? scope.worktreePath ?? null,
              branch: extInput.branch ?? scope.branch ?? null,
              runtimePlugin: adapter.id,
              origin: effectiveOrigin,
            });
          },
          async ingestSettledSessionTree(submission) {
            if (ignoredOutOfScopeIds.has(submission.mainSessionId)) {
              return;
            }
            if (!getAgentSession(db, submission.mainSessionId)) {
              return;
            }
            await ingestSettledSessionTree(db, {
              ...submission,
              runtimePlugin: submission.runtimePlugin || adapter.id,
            });
            harvestedCount += 1;
          },
        };
        return adapter.syncExternalSessions!(syncCtx);
      },
    );
    seen += res.seen;
    updated += Math.max(0, res.updated - skippedInAdapter);
    warnings.push(...res.warnings);

    if (
      adapter.capabilities.archiveQuotaRelease &&
      adapter.getQuotaSummary &&
      adapter.reclaimQuota
    ) {
      const quota = await withPluginBoundary(
        db,
        {
          pluginId,
          hookName: `runtime.${adapter.id}.getQuotaSummary`,
          timeoutMs: 5_000,
          fallback: null,
        },
        (signal) => adapter.getQuotaSummary!(createPluginContext(db, pluginId, signal)),
      );
      if (
        quota &&
        quota.maxSessions !== null &&
        quota.activeSessions >= quota.maxSessions &&
        quota.archivableIdleSessions > 0
      ) {
        const neededSlots = Math.max(1, quota.activeSessions - quota.maxSessions + 1);
        await withPluginBoundary(
          db,
          {
            pluginId,
            hookName: `runtime.${adapter.id}.reclaimQuota`,
            timeoutMs: 15_000,
            fallback: 0,
            targetKind: 'agent_runtime',
            targetId: adapter.id,
            recordWarningOnFail: true,
          },
          (signal) =>
            adapter.reclaimQuota!(neededSlots, createPluginContext(db, pluginId, signal)),
        );
      }
    }
  }

  try {
    const runtimeMod = await import('../runtime/index.js');
    if (typeof runtimeMod.sweepFinishedCleanWorktrees === 'function') {
      await runtimeMod.sweepFinishedCleanWorktrees(db);
    }
  } catch {
    // ignore if peer runtime module or git unavailable
  }

  return { seen, updated, harvestedCount, warnings };
}

export async function launchWithPlugins(
  db: Db,
  input: {
    target: LaunchTarget;
    itemId?: string;
    projectKey?: string;
  },
  effects?: LaunchEffects,
): Promise<LaunchResult> {
  const surface = await getActivePluginSurface();
  const matchedEntry = surface.launchTargetEntries.find((e) => e.adapter.id === input.target);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref?.();
  try {
    const pluginContext = matchedEntry
      ? createPluginContext(db, matchedEntry.pluginId, controller.signal)
      : null;
    return await launch(
      db,
      {
        ...input,
        pluginTargets: surface.launchTargets,
        pluginContext,
      },
      effects,
    );
  } finally {
    clearTimeout(timer);
  }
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

export async function syncTrackerCommentsBatchViaPlugins(
  db: Db,
  opts: {
    trigger: 'manual' | 'poll' | 'item_update' | 'board_lifecycle';
    limit?: number;
    runId?: string | null;
  },
): Promise<{ attempted: number; posted: number; skipped: number; failed: number }> {
  const surface = await getActivePluginSurface();
  const hasCommentSync = surface.issueTrackers.some((t) => Boolean(t.adapter.syncItemComment));
  if (!hasCommentSync) {
    return { attempted: 0, posted: 0, skipped: 0, failed: 0 };
  }

  const limit = Math.min(Math.max(opts.limit ?? 15, 1), 50);
  let candidateIds: string[] = [];
  try {
    candidateIds = db
      .prepare<{ id: string }>(
        `SELECT id FROM item
          WHERE tracker_key IS NOT NULL
            AND trim(tracker_key) <> ''
          ORDER BY updated_at DESC
          LIMIT ?`,
      )
      .all(limit)
      .map((r) => r.id);
  } catch {
    return { attempted: 0, posted: 0, skipped: 0, failed: 0 };
  }

  let attempted = 0;
  let posted = 0;
  let skipped = 0;
  let failed = 0;

  for (const id of candidateIds) {
    const res = await syncItemTrackerCommentViaPlugins(db, id, {
      trigger: opts.trigger,
      dryRun: false,
      runId: opts.runId ?? null,
    });
    if (res.attempted) attempted += 1;
    if (res.posted) posted += 1;
    else if (res.error) failed += 1;
    else skipped += 1;
  }

  return { attempted, posted, skipped, failed };
}

export async function drainHookSpoolSafe(db: Db): Promise<number> {
  try {
    const [mod, surface] = await Promise.all([
      import('../hooks/index.js'),
      getActivePluginSurface(),
    ]);
    if (typeof mod.drainSpoolEvents === 'function') {
      const res = await mod.drainSpoolEvents(db, {
        securityPolicy: surface.securityPolicy,
      });
      return res.processed;
    }
  } catch {
    // peer hooks module not active or no spool events
  }
  return 0;
}

const lastInboxPollAtByAdapter = new Map<string, string>();

export function getLastInboxPollAt(sourceId: string): string | null {
  return lastInboxPollAtByAdapter.get(sourceId) ?? null;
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
        timeoutMs: 45_000,
        fallback: null,
        recordWarningOnFail: true,
      },
      (signal) => adapter.pollEvents!(createPluginContext(db, pluginId, signal)),
    );
    if (batch) {
      lastInboxPollAtByAdapter.set(adapter.id, new Date().toISOString());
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

const MAX_DAILY_AUTO_DISPATCHES = 8;

export async function triageInboxWithPlugins(
  db: Db,
  opts: {
    limit?: number;
    sourcePlugin?: string;
    triggerSource?: 'manual' | 'poll';
    force?: boolean;
    autoPromote?: boolean;
    autoDispatch?: boolean;
  } = {},
): Promise<InboxTriageBatchResult> {
  const surface = await getActivePluginSurface();
  const triggerSource = opts.triggerSource ?? 'manual';
  const cutoverMs = ensureInboxAutoDispatchCutoverMs(db);

  const hasIssueFetcher = surface.issueTrackers.some((t) => Boolean(t.adapter.fetchIssue));
  const issueLookup = hasIssueFetcher
    ? (trackerKey: string) => lookupExternalIssueViaPlugins(db, trackerKey, surface)
    : undefined;

  const allowAutoDispatch =
    opts.autoDispatch ??
    (triggerSource === 'poll' && Boolean(readInstallation().config?.defaultRuntime));

  const friendlyLabelFn = surface.projectClassifier?.adapter.friendlyProjectLabel
    ? (project: { projectKey: string; repo: string; displayName: string; alias: string | null }) => {
        try {
          return surface.projectClassifier!.adapter.friendlyProjectLabel!(project);
        } catch {
          return null;
        }
      }
    : undefined;

  return triagePendingInboxEvents(db, {
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.sourcePlugin ? { sourcePlugin: opts.sourcePlugin } : {}),
    triggerSource,
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    autoPromote: opts.autoPromote !== false,
    autoDispatch: allowAutoDispatch,
    autoDispatchCutoverMs: cutoverMs,
    ...(issueLookup ? { issueLookup } : {}),
    ...(friendlyLabelFn ? { formatProjectLabel: friendlyLabelFn } : {}),
    dispatchEvent: async ({ event, item, projectKey, runId }) => {
      const todayPrefix = new Date().toISOString().slice(0, 10);
      const countRow = db
        .prepare<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM agent_session WHERE origin = 'navmark_auto' AND session_role = 'main' AND created_at >= ?",
        )
        .get(`${todayPrefix}T00:00:00.000Z`);
      if (Number(countRow?.cnt ?? 0) >= MAX_DAILY_AUTO_DISPATCHES) {
        return null;
      }
      const launched = await dispatchAgentSession(db, {
        inboxEventId: event.id,
        itemId: item.id,
        projectKey,
        origin: 'navmark_auto',
        runId,
      });
      return { sessionId: launched.session.sessionId };
    },
  });
}

export async function evolveBoardWithPlugins(
  db: Db,
  opts: {
    triggerSource?: 'manual' | 'poll';
  } = {},
): Promise<BoardEvolutionResult> {
  const surface = await getActivePluginSurface();
  const triggerSource = opts.triggerSource ?? 'poll';
  const result = await evolveBoardIntelligence(db, {
    triggerSource,
    autoApplyHighConfidence: true,
    ...(surface.lifecyclePolicy
      ? {
          lifecyclePolicy: surface.lifecyclePolicy.adapter,
          pluginContext: createPluginContext(db, surface.lifecyclePolicy.pluginId),
        }
      : {}),
  });

  if (result.autoAppliedTransitions.length > 0) {
    await syncTrackerCommentsBatchViaPlugins(db, {
      trigger: 'board_lifecycle',
      limit: Math.max(15, result.autoAppliedTransitions.length),
      runId: result.runId || null,
    });
  }

  for (const { pluginId, adapter } of surface.issueTrackers) {
    if (!adapter.onSyncCheckpoint) continue;
    await withPluginBoundary(
      db,
      {
        pluginId,
        hookName: `tracker.${adapter.id}.onSyncCheckpoint`,
        timeoutMs: 45_000,
        fallback: undefined,
        recordWarningOnFail: true,
      },
      (signal) =>
        adapter.onSyncCheckpoint!(createPluginContext(db, pluginId, signal), {
          trigger: triggerSource === 'poll' ? 'poll' : 'manual',
          runId: result.runId || null,
        }),
    );
  }

  return result;
}
