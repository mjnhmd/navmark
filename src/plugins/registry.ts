/**
 * Dynamic `NavMarkPlugin` loader, registry, and fault-isolated adapter coordinator.
 *
 * Supports:
 * - Built-in OSS plugin (`webhook` + `github-issues` inbox & `github` issue tracker)
 * - External local directory / file plugins (`~/...`, `/abs/path`, `./rel`) via `pathToFileURL`
 * - External npm package plugins (`navmark-plugin-*`)
 * - Factory plugins created with `defineNavMarkPlugin((opts) => ({ ... }))`
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Db } from '../db/index.js';
import { ValidationError } from '../domain/errors.js';
import { ingestInboxBatch } from '../domain/inbox.js';
import {
  expandTilde,
  readInstallation,
  type InstallationPluginEntry,
} from '../domain/installation.js';
import type {
  AgentRuntimePlugin,
  BriefExtractorAdapter,
  DocProviderDescriptor,
  EventDispatchedPayload,
  HistoryAdapter,
  InboxSourceAdapter,
  IssueTrackerAdapter,
  LaunchTargetDescriptor,
  LearningPolicyAdapter,
  LifecyclePolicyAdapter,
  NavMarkPlugin,
  NavMarkPluginFactory,
  NormalizedInboxBatch,
  OutboxMessageRecord,
  OutboxSinkAdapter,
  PluginSecretProbeContext,
  PluginSecurityPolicy,
  ProjectClassifierAdapter,
  RerankerAdapter,
  SessionEvaluatorAdapter,
  TrackerCommentHistoryEntry,
  TrackerCommentPreview,
} from '../shared/pluginSdk.js';
import { redactText, type SecretLiteralProbe } from '../shared/redactor.js';
import type {
  ExternalOriginThread,
  Item,
  ItemDetail,
  LocalizedText,
} from '../shared/types.js';
import {
  PLUGIN_TIMEOUT_DEFAULTS,
  PluginHealthTracker,
  withPluginBoundary,
  withPluginBoundarySync,
  type PluginHealthRecord,
} from './boundary.js';
import { createGenericWebhookInbox } from './builtins/genericWebhookInbox.js';
import {
  createGitHubIssuesInbox,
  createGitHubIssueTracker,
} from './builtins/githubIssuesAdapter.js';
import { createPluginContext } from './context.js';
import { createClaudeCliRuntime } from '../runtime/adapters/claudeCli.js';
import { createCodexCliRuntime } from '../runtime/adapters/codexCli.js';
import { createOrcaRuntime } from '../runtime/adapters/orca.js';

export interface PluginLoadError {
  specifier: string;
  error: string;
}

export interface RegisteredAdapter<T> {
  pluginId: string;
  adapter: T;
}

export function resolvePluginImportTarget(
  rawSpecifier: string,
  userHome: string = homedir(),
  options: { allowBareRelative?: boolean; cwd?: string } = {},
): string {
  const trimmed = rawSpecifier.trim();
  const baseCwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const bareCandidate =
    options.allowBareRelative &&
    trimmed.length > 0 &&
    !trimmed.startsWith('file://') &&
    !trimmed.startsWith('~') &&
    !isAbsolute(trimmed)
      ? resolve(baseCwd, trimmed)
      : null;
  const looksLikePath =
    trimmed.startsWith('~/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('file://') ||
    isAbsolute(trimmed) ||
    Boolean(bareCandidate && existsSync(bareCandidate));

  if (!looksLikePath) {
    return trimmed;
  }
  if (trimmed.startsWith('file://')) {
    return trimmed;
  }

  const abs =
    trimmed.startsWith('~')
      ? expandTilde(trimmed, userHome)
      : resolve(baseCwd, trimmed);
  if (!existsSync(abs)) {
    throw new ValidationError(`Plugin path does not exist: ${abs}`);
  }

  const st = statSync(abs);
  if (st.isFile()) {
    return pathToFileURL(abs).href;
  }

  const pkgJsonPath = join(abs, 'package.json');
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        exports?: unknown;
        module?: unknown;
        main?: unknown;
      };
      let relEntry: string | null = null;
      if (typeof pkg.exports === 'string') {
        relEntry = pkg.exports;
      } else if (pkg.exports && typeof pkg.exports === 'object') {
        const dot = (pkg.exports as Record<string, unknown>)['.'];
        if (typeof dot === 'string') {
          relEntry = dot;
        } else if (dot && typeof dot === 'object') {
          const def =
            (dot as Record<string, unknown>).import ??
            (dot as Record<string, unknown>).default;
          if (typeof def === 'string') relEntry = def;
        }
      }
      if (!relEntry && typeof pkg.module === 'string') relEntry = pkg.module;
      if (!relEntry && typeof pkg.main === 'string') relEntry = pkg.main;
      if (relEntry) {
        const entryAbs = resolve(abs, relEntry);
        if (existsSync(entryAbs)) {
          return pathToFileURL(entryAbs).href;
        }
      }
    } catch {
      // fall through to standard entry candidates
    }
  }

  const candidates = [
    'dist/index.js',
    'dist/index.mjs',
    'index.js',
    'index.mjs',
    'src/index.js',
    'src/index.ts',
  ];
  for (const rel of candidates) {
    const candidate = join(abs, rel);
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href;
    }
  }

  throw new ValidationError(`No loadable ESM entrypoint found in plugin directory: ${abs}`);
}

function assertValidPluginManifest(value: unknown, sourceLabel: string): NavMarkPlugin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(`Plugin '${sourceLabel}' did not export a valid NavMarkPlugin object`);
  }
  const plugin = value as NavMarkPlugin;
  if (typeof plugin.id !== 'string' || !plugin.id.trim()) {
    throw new ValidationError(`Plugin '${sourceLabel}' is missing a non-empty string 'id'`);
  }
  if (typeof plugin.version !== 'string' || !plugin.version.trim()) {
    throw new ValidationError(`Plugin '${plugin.id}' is missing a non-empty string 'version'`);
  }
  if (!plugin.displayName) {
    throw new ValidationError(`Plugin '${plugin.id}' is missing 'displayName'`);
  }
  return plugin;
}

export function createBuiltinOssPlugin(options: { db?: Db; enableOrcaExternalSync?: boolean } = {}): NavMarkPlugin {
  return {
    id: 'builtin-oss',
    version: '0.1.0',
    displayName: { en: 'NavMark Core Connectors', 'zh-CN': 'NavMark 内置开源连接器' },
    inboxSources: [
      createGenericWebhookInbox({ db: options.db }),
      createGitHubIssuesInbox({ db: options.db }),
    ],
    issueTrackers: [createGitHubIssueTracker()],
    agentRuntimes: [
      createClaudeCliRuntime(),
      createCodexCliRuntime(),
      createOrcaRuntime({ enableExternalSync: options.enableOrcaExternalSync === true }),
    ],
  };
}

export class PluginRegistry {
  private readonly plugins = new Map<string, NavMarkPlugin>();
  private readonly loadErrors: PluginLoadError[] = [];
  readonly health: PluginHealthTracker;
  private cachedLiveSecrets: { expiresAtMs: number; probes: SecretLiteralProbe[] } | null = null;

  constructor(options: { healthTracker?: PluginHealthTracker } = {}) {
    this.health = options.healthTracker ?? new PluginHealthTracker();
  }

  register(plugin: NavMarkPlugin): void {
    const validated = assertValidPluginManifest(plugin, plugin.id || 'inline');
    this.plugins.set(validated.id, validated);
    this.health.ensure(validated.id);
    this.cachedLiveSecrets = null;
  }

  recordLoadError(specifier: string, error: unknown): void {
    const msg = redactText(error instanceof Error ? error.message : String(error)).slice(0, 360);
    this.loadErrors.push({ specifier, error: msg });
  }

  listPlugins(): NavMarkPlugin[] {
    return [...this.plugins.values()];
  }

  getPlugin(id: string): NavMarkPlugin | null {
    return this.plugins.get(id) ?? null;
  }

  getLoadErrors(): PluginLoadError[] {
    return [...this.loadErrors];
  }

  getHealth(): PluginHealthRecord[] {
    return this.health.list();
  }

  getInboxSources(): Array<RegisteredAdapter<InboxSourceAdapter>> {
    const list: Array<RegisteredAdapter<InboxSourceAdapter>> = [];
    for (const plugin of this.plugins.values()) {
      for (const src of plugin.inboxSources ?? []) {
        list.push({ pluginId: plugin.id, adapter: src });
      }
    }
    return list;
  }

  findInboxSource(sourceId: string): RegisteredAdapter<InboxSourceAdapter> | null {
    return this.getInboxSources().find((x) => x.adapter.id === sourceId) ?? null;
  }

  getIssueTrackers(): Array<RegisteredAdapter<IssueTrackerAdapter>> {
    const list: Array<RegisteredAdapter<IssueTrackerAdapter>> = [];
    for (const plugin of this.plugins.values()) {
      for (const tracker of plugin.issueTrackers ?? []) {
        list.push({ pluginId: plugin.id, adapter: tracker });
      }
    }
    return list;
  }

  findIssueTracker(trackerId: string): RegisteredAdapter<IssueTrackerAdapter> | null {
    return this.getIssueTrackers().find((x) => x.adapter.id === trackerId) ?? null;
  }

  getAgentRuntimes(): Array<RegisteredAdapter<AgentRuntimePlugin>> {
    const list: Array<RegisteredAdapter<AgentRuntimePlugin>> = [];
    for (const plugin of this.plugins.values()) {
      for (const rt of plugin.agentRuntimes ?? []) {
        list.push({ pluginId: plugin.id, adapter: rt });
      }
    }
    return list;
  }

  findAgentRuntime(runtimeId: string): RegisteredAdapter<AgentRuntimePlugin> | null {
    return this.getAgentRuntimes().find((x) => x.adapter.id === runtimeId) ?? null;
  }

  getHistoryAdapters(): Array<RegisteredAdapter<HistoryAdapter>> {
    const list: Array<RegisteredAdapter<HistoryAdapter>> = [];
    for (const plugin of this.plugins.values()) {
      for (const ha of plugin.historyAdapters ?? []) {
        list.push({ pluginId: plugin.id, adapter: ha });
      }
    }
    return list;
  }

  getSessionEvaluators(): Array<RegisteredAdapter<SessionEvaluatorAdapter>> {
    const list: Array<RegisteredAdapter<SessionEvaluatorAdapter>> = [];
    for (const plugin of this.plugins.values()) {
      for (const evaluator of plugin.sessionEvaluators ?? []) {
        list.push({ pluginId: plugin.id, adapter: evaluator });
      }
    }
    return list;
  }

  getLearningPolicies(): Array<RegisteredAdapter<LearningPolicyAdapter>> {
    const list: Array<RegisteredAdapter<LearningPolicyAdapter>> = [];
    for (const plugin of this.plugins.values()) {
      for (const lp of plugin.learningPolicies ?? []) {
        list.push({ pluginId: plugin.id, adapter: lp });
      }
    }
    return list;
  }

  getOutboxSinks(): Array<RegisteredAdapter<OutboxSinkAdapter>> {
    const list: Array<RegisteredAdapter<OutboxSinkAdapter>> = [];
    for (const plugin of this.plugins.values()) {
      for (const sink of plugin.outboxSinks ?? []) {
        list.push({ pluginId: plugin.id, adapter: sink });
      }
    }
    return list;
  }

  getReranker(): RegisteredAdapter<RerankerAdapter> | null {
    // Prefer external plugins over built-in defaults (last registered non-builtin wins)
    let chosen: RegisteredAdapter<RerankerAdapter> | null = null;
    for (const plugin of this.plugins.values()) {
      if (plugin.reranker) {
        chosen = { pluginId: plugin.id, adapter: plugin.reranker };
      }
    }
    return chosen;
  }

  getBriefExtractor(): RegisteredAdapter<BriefExtractorAdapter> | null {
    let chosen: RegisteredAdapter<BriefExtractorAdapter> | null = null;
    for (const plugin of this.plugins.values()) {
      if (plugin.briefExtractor) {
        chosen = { pluginId: plugin.id, adapter: plugin.briefExtractor };
      }
    }
    return chosen;
  }

  getLifecyclePolicy(): RegisteredAdapter<LifecyclePolicyAdapter> | null {
    let chosen: RegisteredAdapter<LifecyclePolicyAdapter> | null = null;
    for (const plugin of this.plugins.values()) {
      if (plugin.lifecyclePolicy) {
        chosen = { pluginId: plugin.id, adapter: plugin.lifecyclePolicy };
      }
    }
    return chosen;
  }

  getProjectClassifier(): RegisteredAdapter<ProjectClassifierAdapter> | null {
    let chosen: RegisteredAdapter<ProjectClassifierAdapter> | null = null;
    for (const plugin of this.plugins.values()) {
      if (plugin.projectClassifier) {
        chosen = { pluginId: plugin.id, adapter: plugin.projectClassifier };
      }
    }
    return chosen;
  }

  getDocProviders(): Array<RegisteredAdapter<DocProviderDescriptor>> {
    const list: Array<RegisteredAdapter<DocProviderDescriptor>> = [];
    for (const plugin of this.plugins.values()) {
      for (const doc of plugin.docProviders ?? []) {
        list.push({ pluginId: plugin.id, adapter: doc });
      }
    }
    return list;
  }

  getLaunchTargets(): Array<RegisteredAdapter<LaunchTargetDescriptor>> {
    const list: Array<RegisteredAdapter<LaunchTargetDescriptor>> = [];
    for (const plugin of this.plugins.values()) {
      for (const lt of plugin.launchTargets ?? []) {
        list.push({ pluginId: plugin.id, adapter: lt });
      }
    }
    return list;
  }

  getQuickTags(): LocalizedText[] {
    const tags: LocalizedText[] = [];
    for (const plugin of this.plugins.values()) {
      if (plugin.quickTags?.length) {
        tags.push(...plugin.quickTags);
      }
    }
    return tags;
  }

  /**
   * Build a unified, fault-isolated `PluginSecurityPolicy` across all registered plugins.
   * Live secrets are cached in memory for 60s to ensure zero I/O stalls on hot paths.
   */
  getCombinedSecurityPolicy(options: { db?: Db; secretCacheTtlMs?: number } = {}): PluginSecurityPolicy {
    const policies: Array<{ pluginId: string; policy: PluginSecurityPolicy }> = [];
    for (const plugin of this.plugins.values()) {
      if (plugin.securityPolicy) {
        policies.push({ pluginId: plugin.id, policy: plugin.securityPolicy });
      }
    }
    if (policies.length === 0) return {};

    const extraLeakPathGlobs = [
      ...new Set(policies.flatMap((p) => p.policy.extraLeakPathGlobs ?? [])),
    ];
    const cacheTtl = options.secretCacheTtlMs ?? 60_000;

    return {
      extraLeakPathGlobs,
      preserveSignedMediaHost: (hostname: string): boolean => {
        for (const { pluginId, policy } of policies) {
          if (!policy.preserveSignedMediaHost) continue;
          const allowed = withPluginBoundarySync({
            pluginId,
            hookName: 'securityPolicy.preserveSignedMediaHost',
            fallback: false,
            db: options.db ?? null,
            healthTracker: this.health,
            fn: () => Boolean(policy.preserveSignedMediaHost!(hostname)),
          });
          if (allowed) return true;
        }
        return false;
      },
      collectLiveSecrets: (probeCtx: PluginSecretProbeContext): SecretLiteralProbe[] => {
        const now = Date.now();
        if (this.cachedLiveSecrets && now < this.cachedLiveSecrets.expiresAtMs) {
          return this.cachedLiveSecrets.probes;
        }
        const probes: SecretLiteralProbe[] = [];
        for (const { pluginId, policy } of policies) {
          if (!policy.collectLiveSecrets) continue;
          const batch = withPluginBoundarySync({
            pluginId,
            hookName: 'securityPolicy.collectLiveSecrets',
            fallback: () => this.cachedLiveSecrets?.probes ?? [],
            db: options.db ?? null,
            healthTracker: this.health,
            fn: () => policy.collectLiveSecrets!(probeCtx),
          });
          for (const item of batch) {
            if (item && typeof item.literal === 'string' && item.literal.length >= 8) {
              probes.push(item);
            }
          }
        }
        this.cachedLiveSecrets = {
          expiresAtMs: now + cacheTtl,
          probes,
        };
        return probes;
      },
    };
  }

  /**
   * Poll all registered `InboxSourceAdapter`s with `pollEvents` outside the DB write transaction,
   * then persist normalized batches cleanly.
   */
  async pollAllInboxSources(
    db: Db,
    options: { runId?: string | null; userHome?: string } = {},
  ): Promise<{
    polledSources: number;
    upsertedEvents: number;
    insertedSignals: number;
    warnings: string[];
  }> {
    let polledSources = 0;
    let upsertedEvents = 0;
    let insertedSignals = 0;
    const warnings: string[] = [];

    for (const { pluginId, adapter } of this.getInboxSources()) {
      if (!adapter.pollEvents) continue;
      polledSources += 1;
      const batch = await withPluginBoundary<NormalizedInboxBatch>({
        pluginId,
        hookName: `inboxSource(${adapter.id}).pollEvents`,
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.pollEvents,
        fallback: () => ({ events: [], warnings: [`${adapter.id} poll timed out or failed`] }),
        db,
        runId: options.runId ?? null,
        targetKind: 'inbox_source',
        targetId: adapter.id,
        healthTracker: this.health,
        fn: (abortSignal) => {
          const ctx = createPluginContext(db, pluginId, {
            abortSignal,
            userHome: options.userHome,
          });
          return adapter.pollEvents!(ctx);
        },
      });

      if (batch.warnings?.length) {
        warnings.push(...batch.warnings);
      }
      if (batch.events.length > 0 || (batch.signals?.length ?? 0) > 0 || batch.cursors) {
        const res = ingestInboxBatch(db, adapter.id, batch);
        upsertedEvents += res.upsertedEvents;
        insertedSignals += res.insertedSignals;
      }
    }

    return { polledSources, upsertedEvents, insertedSignals, warnings };
  }

  /**
   * Handle an inbound HTTP webhook payload for a specific `InboxSourceAdapter` (`sourceId`).
   */
  async receiveWebhook(
    db: Db,
    sourceId: string,
    req: { headers: Record<string, string | undefined>; rawBody: string },
    options: { userHome?: string } = {},
  ): Promise<{ upsertedEvents: number; insertedSignals: number }> {
    const entry = this.findInboxSource(sourceId);
    if (!entry || !entry.adapter.handleWebhook) {
      throw new ValidationError(`Inbox source '${sourceId}' does not support inbound webhooks`);
    }
    // Webhook auth errors should surface directly to HTTP caller (400/401), so invoke directly with timeout signal
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PLUGIN_TIMEOUT_DEFAULTS.handleWebhook);
    timer.unref?.();
    try {
      const ctx = createPluginContext(db, entry.pluginId, {
        abortSignal: controller.signal,
        userHome: options.userHome,
      });
      const batch = await entry.adapter.handleWebhook(ctx, req);
      this.health.recordSuccess(entry.pluginId, `inboxSource(${sourceId}).handleWebhook`);
      if (batch.events.length === 0 && !(batch.signals?.length)) {
        return { upsertedEvents: 0, insertedSignals: 0 };
      }
      return ingestInboxBatch(db, entry.adapter.id, batch);
    } catch (err) {
      this.health.recordFailure(
        entry.pluginId,
        `inboxSource(${sourceId}).handleWebhook`,
        err instanceof Error ? err.message : String(err),
        controller.signal.aborted,
      );
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Collect schema-driven `ExternalOriginThread[]` across all inbox sources with `1,800ms` timeout boundary.
   */
  async collectAllItemOrigins(
    db: Db,
    item: Pick<Item, 'id' | 'title' | 'description' | 'trackerKey'>,
    options: { userHome?: string } = {},
  ): Promise<ExternalOriginThread[]> {
    const results: ExternalOriginThread[] = [];
    for (const { pluginId, adapter } of this.getInboxSources()) {
      if (!adapter.collectItemOrigins) continue;
      const threads = await withPluginBoundary<ExternalOriginThread[]>({
        pluginId,
        hookName: `inboxSource(${adapter.id}).collectItemOrigins`,
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.collectItemOrigins,
        fallback: [],
        db,
        targetKind: 'item',
        targetId: item.id,
        recordWarningStep: false,
        healthTracker: this.health,
        fn: (abortSignal) => {
          const ctx = createPluginContext(db, pluginId, {
            abortSignal,
            userHome: options.userHome,
          });
          return adapter.collectItemOrigins!(ctx, item);
        },
      });
      results.push(...threads);
    }
    return results;
  }

  /**
   * Fire `onEventDispatched` AFTER main dispatch commit (both automatic triage and manual Web/CLI launch).
   * Failure or timeout records a `warning` automation step and NEVER aborts the running session.
   */
  async notifyInboxEventDispatched(
    db: Db,
    payload: EventDispatchedPayload,
    options: { userHome?: string } = {},
  ): Promise<void> {
    const entry = this.findInboxSource(payload.event.sourcePlugin);
    if (!entry?.adapter.onEventDispatched) return;

    await withPluginBoundary<void>({
      pluginId: entry.pluginId,
      hookName: `inboxSource(${entry.adapter.id}).onEventDispatched`,
      timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.onEventDispatched,
      fallback: undefined,
      db,
      runId: payload.runId ?? null,
      targetKind: 'inbox_event',
      targetId: payload.event.id,
      recordWarningStep: true,
      healthTracker: this.health,
      fn: (abortSignal) => {
        const ctx = createPluginContext(db, entry.pluginId, {
          abortSignal,
          userHome: options.userHome,
        });
        return entry.adapter.onEventDispatched!(ctx, payload);
      },
    });
  }

  /**
   * Deliver a dispatched Outbox message to all registered plugin `OutboxSinkAdapter`s whose
   * tier filter matches (default `['L2']`). Each sink runs under an isolated timeout boundary.
   */
  async deliverOutboxMessage(
    db: Db,
    message: OutboxMessageRecord,
    options: { userHome?: string } = {},
  ): Promise<number> {
    let delivered = 0;
    for (const { pluginId, adapter } of this.getOutboxSinks()) {
      const tiers = adapter.tiers && adapter.tiers.length > 0 ? adapter.tiers : (['L2'] as const);
      if (!tiers.includes(message.tier)) continue;
      const ok = await withPluginBoundary<boolean>({
        pluginId,
        hookName: `outboxSink(${adapter.id}).deliver`,
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.outboxDeliver,
        fallback: false,
        db,
        targetKind: 'outbox_message',
        targetId: message.id,
        recordWarningStep: true,
        healthTracker: this.health,
        fn: async (abortSignal) => {
          const ctx = createPluginContext(db, pluginId, {
            abortSignal,
            userHome: options.userHome,
          });
          await adapter.deliver(ctx, message);
          return true;
        },
      });
      if (ok) delivered += 1;
    }
    return delivered;
  }

  /**
   * Preview or post an issue tracker comment via the matching `IssueTrackerAdapter`.
   */
  async syncTrackerItemComment(
    db: Db,
    params: {
      item: ItemDetail;
      trackerId?: string;
      dryRun?: boolean;
      force?: boolean;
      manualBody?: string;
      manualMilestone?: string;
      trigger: 'manual' | 'poll' | 'item_update' | 'board_lifecycle';
      runId?: string | null;
      userHome?: string;
    },
  ): Promise<TrackerCommentPreview> {
    const candidates = this.getIssueTrackers();
    const matched =
      (params.trackerId ? this.findIssueTracker(params.trackerId) : null) ??
      (params.item.trackerType ? this.findIssueTracker(params.item.trackerType) : null) ??
      candidates.find((c) => Boolean(c.adapter.syncItemComment)) ??
      null;

    if (!matched?.adapter.syncItemComment) {
      return {
        itemId: params.item.id,
        trackerKey: params.item.trackerKey,
        attempted: false,
        posted: false,
        dryRun: Boolean(params.dryRun),
        skippedReason: 'No issue tracker adapter with comment sync capability is configured',
      };
    }

    return withPluginBoundary<TrackerCommentPreview>({
      pluginId: matched.pluginId,
      hookName: `issueTracker(${matched.adapter.id}).syncItemComment`,
      timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.syncItemComment,
      fallback: () => ({
        itemId: params.item.id,
        trackerKey: params.item.trackerKey,
        attempted: true,
        posted: false,
        dryRun: Boolean(params.dryRun),
        error: `Tracker adapter '${matched.adapter.id}' timed out or threw an error`,
      }),
      db,
      runId: params.runId ?? null,
      targetKind: 'item',
      targetId: params.item.id,
      recordWarningStep: true,
      healthTracker: this.health,
      fn: (abortSignal) => {
        const ctx = createPluginContext(db, matched.pluginId, {
          abortSignal,
          userHome: params.userHome,
        });
        return matched.adapter.syncItemComment!(ctx, {
          item: params.item,
          dryRun: params.dryRun,
          force: params.force,
          manualBody: params.manualBody,
          manualMilestone: params.manualMilestone,
          trigger: params.trigger,
          runId: params.runId ?? null,
        });
      },
    });
  }

  async runTrackerSyncCheckpoint(
    db: Db,
    opts: {
      trigger: 'manual' | 'poll' | 'item_update' | 'board_lifecycle';
      itemIds?: readonly string[];
      dryRun?: boolean;
      runId?: string | null;
      userHome?: string;
    },
  ): Promise<{ posted: number; skipped: number; failed: number }> {
    let posted = 0;
    let skipped = 0;
    let failed = 0;

    for (const { pluginId, adapter } of this.getIssueTrackers()) {
      if (!adapter.onSyncCheckpoint) continue;
      const res = await withPluginBoundary({
        pluginId,
        hookName: `issueTracker(${adapter.id}).onSyncCheckpoint`,
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.onSyncCheckpoint,
        fallback: { posted: 0, skipped: 0, failed: 1 },
        db,
        runId: opts.runId ?? null,
        targetKind: 'issue_tracker',
        targetId: adapter.id,
        recordWarningStep: true,
        healthTracker: this.health,
        fn: (abortSignal) => {
          const ctx = createPluginContext(db, pluginId, {
            abortSignal,
            userHome: opts.userHome,
          });
          return adapter.onSyncCheckpoint!(ctx, opts);
        },
      });
      if (res) {
        posted += res.posted ?? 0;
        skipped += res.skipped ?? 0;
        failed += res.failed ?? 0;
      }
    }
    return { posted, skipped, failed };
  }

  async listTrackerCommentHistory(
    db: Db,
    opts: { itemId?: string; trackerKey?: string; trackerId?: string; limit?: number; userHome?: string } = {},
  ): Promise<TrackerCommentHistoryEntry[]> {
    const entries: TrackerCommentHistoryEntry[] = [];
    for (const { pluginId, adapter } of this.getIssueTrackers()) {
      if (opts.trackerId && adapter.id !== opts.trackerId) continue;
      if (!adapter.listCommentHistory) continue;
      const list = await withPluginBoundary<TrackerCommentHistoryEntry[]>({
        pluginId,
        hookName: `issueTracker(${adapter.id}).listCommentHistory`,
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.fetchIssue,
        fallback: [],
        db,
        recordWarningStep: false,
        healthTracker: this.health,
        fn: (abortSignal) => {
          const ctx = createPluginContext(db, pluginId, {
            abortSignal,
            userHome: opts.userHome,
          });
          return adapter.listCommentHistory!(ctx, opts);
        },
      });
      entries.push(...list);
    }
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

export interface LoadPluginRegistryOptions {
  db?: Db;
  entries?: readonly InstallationPluginEntry[];
  extraPlugins?: readonly NavMarkPlugin[];
  includeBuiltins?: boolean;
  userHome?: string;
  healthTracker?: PluginHealthTracker;
}

export async function loadPluginRegistry(
  options: LoadPluginRegistryOptions = {},
): Promise<PluginRegistry> {
  const userHome = options.userHome ?? homedir();
  const registry = new PluginRegistry({ healthTracker: options.healthTracker });

  if (options.includeBuiltins !== false) {
    registry.register(createBuiltinOssPlugin({ db: options.db }));
  }

  const configuredEntries =
    options.entries ?? readInstallation(userHome).config?.plugins ?? [];

  for (const entry of configuredEntries) {
    try {
      const target = resolvePluginImportTarget(entry.package, userHome);
      const imported = (await import(target)) as Record<string, unknown>;
      const exported = imported.default ?? imported.plugin;
      const resolved =
        typeof exported === 'function'
          ? await (exported as NavMarkPluginFactory)(entry.options)
          : exported;
      const plugin = assertValidPluginManifest(resolved, entry.package);
      registry.register(plugin);
    } catch (err) {
      registry.recordLoadError(entry.package, err);
    }
  }

  for (const extra of options.extraPlugins ?? []) {
    registry.register(extra);
  }

  return registry;
}
