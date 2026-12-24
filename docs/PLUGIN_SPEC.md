# NavMark Plugin Specification v1 (`navmark/plugin-sdk`)

**[English](./PLUGIN_SPEC.md) | [简体中文](./PLUGIN_SPEC.zh-CN.md)**

NavMark exposes a pure server-side TypeScript / ESM plugin architecture (`navmark/plugin-sdk`). Plugins extend external signal ingestion, issue trackers, key-fact extraction, lifecycle automation, custom agent runtimes, rerankers, and security redaction policies — with **zero custom React frontend compilation** and **strict fault-isolated execution boundaries**.

---

## Table of Contents

1. [60-Second Quickstart](#1-60-second-quickstart)
2. [Plugin Manifest, Factory & Module Resolution](#2-plugin-manifest-factory--module-resolution)
3. [`PluginContext` Capabilities](#3-plugincontext-capabilities)
4. [All 12 Extension Slots (Exact TypeScript Contracts & Snippets)](#4-all-12-extension-slots-exact-typescript-contracts--snippets)
   - [4.1 `inboxSources` (`InboxSourceAdapter[]`)](#41-inboxsources-inboxsourceadapter)
   - [4.2 `issueTrackers` (`IssueTrackerAdapter[]`)](#42-issuetrackers-issuetrackeradapter)
   - [4.3 `agentRuntimes` (`AgentRuntimePlugin[]`)](#43-agentruntimes-agentruntimeplugin)
   - [4.4 `historyAdapters` (`HistoryAdapter[]`)](#44-historyadapters-historyadapter)
   - [4.5 `reranker` (`RerankerAdapter`)](#45-reranker-rerankeradapter)
   - [4.6 `briefExtractor` (`BriefExtractorAdapter`)](#46-briefextractor-briefextractoradapter)
   - [4.7 `lifecyclePolicy` (`LifecyclePolicyAdapter`)](#47-lifecyclepolicy-lifecyclepolicyadapter)
   - [4.8 `projectClassifier` (`ProjectClassifierAdapter`)](#48-projectclassifier-projectclassifieradapter)
   - [4.9 `securityPolicy` (`PluginSecurityPolicy`)](#49-securitypolicy-pluginsecuritypolicy)
   - [4.10 `docProviders` (`DocProviderDescriptor[]`)](#410-docproviders-docproviderdescriptor)
   - [4.11 `launchTargets` (`LaunchTargetDescriptor[]`)](#411-launchtargets-launchtargetdescriptor)
   - [4.12 `quickTags` (`LocalizedText[]`)](#412-quicktags-localizedtext)
5. [Schema-Driven Web UI Rendering (Zero React Build)](#5-schema-driven-web-ui-rendering-zero-react-build)
6. [Fault Isolation, Timeouts (`PLUGIN_TIMEOUT_DEFAULTS`) & Credential Safety](#6-fault-isolation-timeouts-plugin_timeout_defaults--credential-safety)

---

## 1. 60-Second Quickstart

Create, test, validate, and register a zero-build ESM plugin in four commands:

```bash
# 1. Scaffold a runnable ESM plugin directory (defaults to --slots brief)
navmark plugins init ~/navmark-plugins/acme-ops --slots brief,inbox,tracker

# 2. Edit ~/navmark-plugins/acme-ops/index.mjs and run the zero-dependency smoke test
node ~/navmark-plugins/acme-ops/test.mjs

# 3. Run NavMark's standalone conformance & isolated dry-run probe validator
navmark plugins check ~/navmark-plugins/acme-ops

# 4. Register in ~/.navmark/config.json (either pass --register during init, or add via Web UI /system)
navmark plugins init ~/navmark-plugins/acme-ops --slots brief,inbox,tracker --force --register
navmark plugins list
```

### Configuration in `~/.navmark/config.json`

Plugins are registered under the top-level `"plugins"` array as local directories, `.mjs`/`.js` files, `~/...` paths, or published `npm` package names:

```json
{
  "plugins": [
    {
      "package": "~/navmark-plugins/acme-ops",
      "options": {
        "ticketPrefix": "ENG",
        "baseUrl": "https://linear.app/acme/issue"
      }
    }
  ]
}
```

---

## 2. Plugin Manifest, Factory & Module Resolution

Every plugin exports either a `NavMarkPlugin` object or a `NavMarkPluginFactory` function as its ESM `default` export (or named `plugin` export).

```ts
export type LocaleCode = 'en' | 'zh-CN';
export type LocalizedText = string | { en: string; 'zh-CN': string };

export interface NavMarkPlugin {
  /** Must match /^[a-z0-9][a-z0-9_-]*$/ */
  readonly id: string;
  /** Semantic version string, e.g. '0.1.0' */
  readonly version: string;
  /** Bilingual or plain display name shown in CLI and Web Workbench */
  readonly displayName: LocalizedText;

  inboxSources?: InboxSourceAdapter[];
  issueTrackers?: IssueTrackerAdapter[];
  agentRuntimes?: AgentRuntimePlugin[];
  historyAdapters?: HistoryAdapter[];
  sessionEvaluators?: SessionEvaluatorAdapter[];
  learningPolicies?: LearningPolicyAdapter[];
  reranker?: RerankerAdapter;
  briefExtractor?: BriefExtractorAdapter;
  lifecyclePolicy?: LifecyclePolicyAdapter;
  projectClassifier?: ProjectClassifierAdapter;
  securityPolicy?: PluginSecurityPolicy;
  docProviders?: DocProviderDescriptor[];
  launchTargets?: LaunchTargetDescriptor[];
  quickTags?: LocalizedText[];
}

export type NavMarkPluginFactory<TConfig = Record<string, unknown>> = (
  options?: TConfig,
) => NavMarkPlugin | Promise<NavMarkPlugin>;

export function defineNavMarkPlugin(plugin: NavMarkPlugin): NavMarkPlugin;
export function defineNavMarkPlugin<TConfig = Record<string, unknown>>(
  factory: NavMarkPluginFactory<TConfig>,
): NavMarkPluginFactory<TConfig>;
```

### Minimal Zero-Build ESM Plugin (`index.mjs`)

```js
// If `navmark` is installed in node_modules, you can import `defineNavMarkPlugin` from 'navmark/plugin-sdk'.
// For zero-install standalone directories, `defineNavMarkPlugin` is a pure identity helper:
const defineNavMarkPlugin = (fn) => fn;

/** @type {import('navmark/plugin-sdk').NavMarkPluginFactory<{ ticketPrefix?: string }>} */
export default defineNavMarkPlugin((options = {}) => ({
  id: 'acme-linear',
  version: '0.1.0',
  displayName: { en: 'Acme Linear Connector', 'zh-CN': 'Acme Linear 工单连接器' },
  // ...extension slots
}));
```

### Entrypoint Resolution Order

When `package` points to a local directory, NavMark resolves the ESM entrypoint in this order:
1. `package.json` `"exports"` (`"."` string, or `"." -> { import, default }`), then `"module"`, then `"main"`.
2. Standard fallback candidates: `dist/index.js`, `dist/index.mjs`, `index.js`, `index.mjs`, `src/index.js`, `src/index.ts`.

### Multi-Plugin Precedence Rules

- **Collection slots** (`inboxSources`, `issueTrackers`, `agentRuntimes`, `historyAdapters`, `sessionEvaluators`, `learningPolicies`, `docProviders`, `launchTargets`, `quickTags`): concatenated across all loaded plugins in registration order.
- **Singleton slots** (`reranker`, `briefExtractor`, `lifecyclePolicy`, `projectClassifier`): the last registered external plugin wins over earlier defaults.
- **Security policy** (`securityPolicy`): merged across all registered plugins (`extraLeakPathGlobs` deduplicated, `preserveSignedMediaHost` logical-OR, `collectLiveSecrets` unioned and cached in memory for `60s`).

---

## 3. `PluginContext` Capabilities

Asynchronous and stateful hooks receive an isolated `PluginContext` instance (`ctx`):

```ts
export interface PluginKvStore {
  get<T = unknown>(key: string): T | null;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  list(prefix?: string): Array<{ key: string; value: unknown; updatedAt: string }>;
}

export interface PluginAuditStepInput {
  runId?: string | null;
  stage: 'fetch' | 'analyze' | 'decide' | 'dispatch' | 'undo' | 'guard';
  module: string;
  action: string;
  targetKind?: string | null;
  targetId?: string | null;
  title: string;
  reason?: string | null;
  evidence?: AutomationEvidence[];
  outputJson?: unknown;
  model?: string | null;
  totalTokens?: number;
  durationMs?: number | null;
  status?: 'ok' | 'skipped' | 'warning' | 'failed';
}

export interface PluginAuditHelper {
  recordStep(input: PluginAuditStepInput): { id: number };
  hasStepForTarget(params: { module?: string; action: string; targetId: string }): boolean;
}

export interface PluginLlmMessage {
  role: 'system' | 'user';
  content: string;
}

export interface PluginLlmResponse {
  text: string;
  model: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalTokens: number;
    estimated: boolean;
  };
}

export interface PluginLlmHelper {
  readonly enabled: boolean;
  complete(params: {
    feature: string;
    messages: PluginLlmMessage[];
    maxTokens?: number;
    timeoutMs?: number;
    targetRef?: string;
    runId?: string | null;
  }): Promise<PluginLlmResponse>;
}

export interface GitProjectSignal {
  projectKey: string;
  checkoutPath: string;
  currentBranch: string | null;
  defaultBranch: string | null;
  releaseMerges: Array<{ sha: string; date: string; subject: string }>;
  mergedBranches: string[];
  recentTags: Array<{ tag: string; sha: string; date: string }>;
  recentCommits: Array<{ sha: string; refs: string; date: string; subject: string }>;
}

export interface PluginInboxQueryBridge {
  queryRecentSignals(params: {
    sourcePlugin?: string;
    channelId?: string;
    sinceMs?: number;
    limit?: number;
    keyword?: string;
  }): InboxSignalRecord[];
  getCursor(sourcePlugin: string, cursorKey: string): string | null;
  setCursor(sourcePlugin: string, cursorKey: string, cursorValue: string): void;
}

export interface PluginGitSignalBridge {
  collectProjectSignals(projectKeys: readonly string[]): Promise<GitProjectSignal[]>;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly navmarkHome: string;
  readonly abortSignal?: AbortSignal;
  readonly kv: PluginKvStore;
  readonly audit: PluginAuditHelper;
  readonly llm: PluginLlmHelper;
  readonly inbox: PluginInboxQueryBridge;
  readonly git: PluginGitSignalBridge;
}
```

### Key `PluginContext` Guarantees

- **`ctx.kv` (Namespace-Isolated Key-Value Store)**: Backed by SQLite table `plugin_kv (plugin_id, key, value_json, updated_at)`. Values are JSON-serialized and strictly Partitioned by `ctx.pluginId` on both `better-sqlite3` and `node:sqlite`.
- **`ctx.llm` (Zero-Key Reuse of User's Brain AI)**: Always check `if (ctx.llm.enabled)` first. When the user has configured Brain AI in NavMark (`/system`), plugins can run structured completions without managing separate API keys. Token usage is metered automatically under `source: 'plugin'` (`feature: 'plugin:<pluginId>:<feature>'`) in the `navmark_brain` token ledger.
- **`ctx.audit` (Evolution Cockpit Timeline)**: Records audit entries visible in the Evolution Cockpit and supports idempotency checks via `ctx.audit.hasStepForTarget(...)`.
- **`ctx.inbox` & `ctx.git` (Read-Only Cross-Adapter Bridges)**: Inspect recent normalized signals, manage polling cursors, and query local Git release merges/tags without raw SQL access.

---

## 4. All 12 Extension Slots (Exact TypeScript Contracts & Snippets)

### 4.1 `inboxSources` (`InboxSourceAdapter[]`)

Ingests external signals via scheduled polling (`pollEvents`) or inbound HTTP webhooks (`POST /api/inbox/webhooks/:sourceId` -> `handleWebhook`), attaches external conversation threads (`collectItemOrigins`), proxies protected media (`GET /api/plugins/:pluginId/assets/*` -> `proxyAsset`), and runs post-dispatch notifications (`onEventDispatched`).

```ts
export interface NormalizedInboxEventInput {
  externalEventId: string;
  aliases?: string[];
  channelId?: string | null;
  channelType?: 'issue' | 'pr' | 'group_chat' | 'direct_chat' | 'webhook' | 'alert';
  channelName?: string;
  sender?: string;
  title: string;
  kind?: 'bug' | 'requirement' | 'question' | 'progress' | 'noise';
  handlingStatus?: 'pending' | 'processed' | 'ignored';
  handlingSource?: string | null;
  handlingReason?: string | null;
  trackerKey?: string | null;
  trackerUrl?: string | null;
  firstTsMs: number;
  lastTsMs: number;
  messageCount?: number;
  inputFingerprint: string;
  payload?: Record<string, unknown>;
}

export interface NormalizedInboxSignalInput {
  signalId: string;
  channelId: string;
  channelType: string;
  channelName?: string;
  sender: string;
  isSelf?: boolean;
  tsMs: number;
  contentText: string;
  metadata?: Record<string, unknown>;
}

export interface NormalizedInboxBatch {
  events: NormalizedInboxEventInput[];
  signals?: NormalizedInboxSignalInput[];
  cursors?: Record<string, string>;
  warnings?: string[];
}

export interface EventDispatchedPayload {
  event: InboxEventRecord;
  itemId: string | null;
  sessionId: string;
  origin: 'navmark_manual' | 'navmark_auto' | 'hook_passive' | 'mcp_passive' | 'external';
  isBug: boolean;
  runId?: string | null;
}

export interface InboxSourceAdapter {
  readonly id: string;
  readonly label: LocalizedText;
  pollEvents?(ctx: PluginContext): Promise<NormalizedInboxBatch>;
  handleWebhook?(
    ctx: PluginContext,
    req: { headers: Record<string, string | undefined>; rawBody: string },
  ): Promise<NormalizedInboxBatch>;
  collectItemOrigins?(
    ctx: PluginContext,
    item: Pick<Item, 'id' | 'title' | 'description' | 'trackerKey'>,
  ): Promise<ExternalOriginThread[]>;
  proxyAsset?(ctx: PluginContext, assetPath: string): Promise<Response>;
  /** Fired outside main DB transaction after both auto-triage and manual Web/CLI dispatch. */
  onEventDispatched?(ctx: PluginContext, payload: EventDispatchedPayload): Promise<void>;
}
```

**Minimal Copy-Pasteable Snippet (PagerDuty / Slack Alert Webhook + Polling):**

```js
inboxSources: [
  {
    id: 'pagerduty-alerts',
    label: { en: 'PagerDuty Alerts', 'zh-CN': 'PagerDuty 告警流' },
    async pollEvents(ctx) {
      const since = ctx.inbox.getCursor('pagerduty-alerts', 'since');
      const token = process.env.PAGERDUTY_TOKEN;
      if (!token) return { events: [], warnings: ['PAGERDUTY_TOKEN not set'] };

      const res = await fetch(`https://api.pagerduty.com/incidents?since=${encodeURIComponent(since || '')}`, {
        headers: { Authorization: `Token token=${token}` },
        signal: ctx.abortSignal,
      });
      const data = await res.json();
      const nowMs = Date.now();
      return {
        events: (data.incidents ?? []).map((inc) => ({
          externalEventId: String(inc.id),
          channelType: 'alert',
          channelName: inc.service?.summary || 'pagerduty',
          sender: 'pagerduty',
          title: String(inc.title),
          kind: 'bug',
          firstTsMs: Date.parse(inc.created_at) || nowMs,
          lastTsMs: nowMs,
          inputFingerprint: `${inc.id}:${inc.status}`,
          payload: { url: inc.html_url },
        })),
        cursors: { since: new Date(nowMs).toISOString() },
      };
    },
    async onEventDispatched(ctx, { event, sessionId }) {
      ctx.kv.set(`ack:${event.externalEventId}`, sessionId);
    },
  },
]
```

---

### 4.2 `issueTrackers` (`IssueTrackerAdapter[]`)

Extracts ticket keys (`ENG-123`, `PROJ-42`), resolves clickable Web UI badge links, fetches external issue snapshots, and previews/posts progress comments from `navmark tracker comment` or the Workbench Drawer.

```ts
export interface ExternalIssueSnapshot {
  trackerId: string;
  key: string;
  url: string | null;
  title: string;
  status: string;
  isClosed: boolean;
  assignee?: string | null;
  reporter?: string | null;
  assignedToSelf?: boolean | null;
  description?: string;
  comments?: Array<{ id: string; author: string; body: string; createdAt: string }>;
  raw?: Record<string, unknown>;
}

export interface TrackerCommentPreview {
  itemId: string;
  trackerKey: string | null;
  attempted: boolean;
  posted: boolean;
  dryRun: boolean;
  skippedReason?: string;
  milestone?: string | null;
  milestoneLabel?: LocalizedText;
  reason?: string;
  commentBody?: string;
  commentId?: string | null;
  commentUrl?: string | null;
  stepId?: number | null;
  error?: string;
}

export interface TrackerCommentHistoryEntry {
  stepId: number;
  itemId: string | null;
  trackerKey: string;
  milestone: string | null;
  milestoneLabel: LocalizedText;
  commentBody: string;
  commentId: string | null;
  commentUrl: string | null;
  reason: string | null;
  createdAt: string;
}

export interface IssueTrackerAdapter {
  readonly id: string;
  readonly label: LocalizedText;
  extractKeys(texts: readonly string[]): string[];
  resolveLinks(item: {
    trackerType?: string | null;
    trackerKey: string | null;
    trackerUrl?: string | null;
    description: string;
  }): ExternalTrackerLink[];
  resolveBaseUrl?(): string | null;
  fetchIssue?(ctx: PluginContext, key: string): Promise<ExternalIssueSnapshot | null>;
  syncItemComment?(
    ctx: PluginContext,
    params: {
      item: ItemDetail;
      dryRun?: boolean;
      force?: boolean;
      manualBody?: string;
      manualMilestone?: string;
      trigger: 'manual' | 'poll' | 'item_update' | 'board_lifecycle';
      runId?: string | null;
    },
  ): Promise<TrackerCommentPreview>;
  onSyncCheckpoint?(
    ctx: PluginContext,
    opts: {
      trigger: 'manual' | 'poll' | 'item_update' | 'board_lifecycle';
      itemIds?: readonly string[];
      dryRun?: boolean;
      runId?: string | null;
    },
  ): Promise<{ posted: number; skipped: number; failed: number } | void>;
  listCommentHistory?(
    ctx: PluginContext,
    opts: { itemId?: string; trackerKey?: string; limit?: number },
  ): Promise<TrackerCommentHistoryEntry[]>;
}
```

**Minimal Copy-Pasteable Snippet (Linear Issue Tracker):**

```js
issueTrackers: [
  {
    id: 'linear',
    label: { en: 'Linear', 'zh-CN': 'Linear 工单' },
    resolveBaseUrl: () => 'https://linear.app/acme/issue',
    extractKeys(texts) {
      const keys = new Set();
      for (const text of texts) {
        for (const m of String(text || '').matchAll(/\b(ENG-\d+)\b/g)) {
          if (m[1]) keys.add(m[1]);
        }
      }
      return [...keys];
    },
    resolveLinks(item) {
      if (!item.trackerKey) return [];
      return [
        {
          trackerId: 'linear',
          label: 'Linear',
          key: item.trackerKey,
          url: `https://linear.app/acme/issue/${encodeURIComponent(item.trackerKey)}`,
        },
      ];
    },
  },
]
```

---

### 4.3 `agentRuntimes` (`AgentRuntimePlugin[]`)

Integrates custom headless CLI runners or external desktop/cloud coding agents into NavMark's 3-stage pipeline (`forensic` -> `edit` -> `review`) and worktree manager.

```ts
export interface RuntimeCapabilities {
  readonly structuredOutput: 'cli_json_schema' | 'history_schema_validated';
  readonly supportsResume: boolean;
  readonly enforcesReadOnlySandbox: boolean;
  readonly managesOwnWorktree?: boolean;
  readonly openDesktopApp: boolean;
  readonly archiveQuotaRelease: boolean;
  readonly subSessionRoles: boolean;
  readonly externalSessionSync: boolean;
}

export type PipelineStageRole = 'forensic' | 'edit' | 'review';

export interface RuntimeStreamEvent {
  kind: 'text_delta' | 'tool_call' | 'tool_result' | 'status';
  text?: string;
  toolName?: string;
  timestamp: string;
}

export interface StageExecutionRequest {
  runId: string;
  stage: PipelineStageRole;
  itemId: string | null;
  projectKey: string;
  cwd: string;
  gitCommonDir?: string | null;
  runContextDir: string;
  gitHooksDir: string;
  missionPrompt: string;
  readOnly: boolean;
  outputSchema: Record<string, unknown>;
  resumeExternalSessionId?: string;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh';
  abortSignal: AbortSignal;
  onStreamEvent?(ev: RuntimeStreamEvent): void;
}

export interface StageExecutionResult<TOutput = unknown> {
  externalSessionId: string;
  parentExternalSessionId?: string | null;
  structured: TOutput | null;
  rawLastMessage: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    estimated: boolean;
  };
  effectiveMode?: {
    requested: string;
    actual: string;
    lowered: boolean;
    warning?: string;
  };
  worktreePathOverride?: string | null;
}

export interface RuntimeContext extends PluginContext {}

export interface RuntimeSyncContext extends RuntimeContext {
  /**
   * Upsert external runtime session metadata.
   * When `preRunmark` is omitted, NavMark auto-captures `WorkspaceRunmark` ONLY on first
   * observation of an actively running session (historical archived/settled sessions are marked
   * `snapshotAvailability = 'unavailable'` and never fabricate fake diffs).
   */
  upsertExternalSession(input: ExternalSessionUpsertInput): void;
  /**
   * Submit settled session harvest including optional `injectedTopicIds`, `signals`, and
   * `signalCoverage` telemetry counters.
   */
  ingestSettledSessionTree(submission: ExternalHarvestSubmission): Promise<void>;
}

export interface AgentRuntimePlugin {
  readonly id: string;
  readonly displayName: LocalizedText;
  readonly capabilities: RuntimeCapabilities;

  probeStatus(
    ctx: RuntimeContext,
  ): Promise<{ installed: boolean; reachable: boolean; details?: string }>;
  executeStage<T = unknown>(
    req: StageExecutionRequest,
    ctx: RuntimeContext,
  ): Promise<StageExecutionResult<T>>;
  sendMessage?(sessionId: string, text: string, ctx: RuntimeContext): Promise<void>;
  stopSession?(sessionId: string, ctx: RuntimeContext): Promise<void>;
  archiveSession?(sessionId: string, ctx: RuntimeContext): Promise<void>;
  openDesktopApp?(opts: { cwd?: string; sessionId?: string }, ctx: RuntimeContext): Promise<boolean>;

  getQuotaSummary?(ctx: RuntimeContext): Promise<RuntimeQuotaSummary>;
  reclaimQuota?(neededSlots: number, ctx: RuntimeContext): Promise<number>;
  listRecentSessions?(
    req: ListRecentSessionsRequest,
    ctx: RuntimeContext,
  ): Promise<RuntimeRecentSessionSnapshot[]>;
  syncExternalSessions?(
    ctx: RuntimeSyncContext,
  ): Promise<{ seen: number; updated: number; warnings: string[] }>;
}
```

**Minimal Copy-Pasteable Snippet:**

```js
agentRuntimes: [
  {
    id: 'opencode-cli',
    displayName: { en: 'OpenCode CLI', 'zh-CN': 'OpenCode 命令行' },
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
      return { installed: true, reachable: true, details: 'opencode binary ready' };
    },
    async executeStage(req) {
      // Spawn CLI with req.cwd, req.missionPrompt, and req.abortSignal
      return {
        externalSessionId: `oc-${req.runId}`,
        structured: null,
        rawLastMessage: 'Completed stage',
        usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimated: true },
      };
    },
  },
]
```

---

### 4.4 `historyAdapters` (`HistoryAdapter[]`)

Indexes local JSONL transcript logs from additional coding harnesses into NavMark's `history.db` SQLite FTS5 search engine (`navmark history search`).

```ts
export interface SessionMetaAccumulator {
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  title: string | null;
  model: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  isReviewReplay: boolean;
}

export interface NormalizedHistoryEntry {
  ordinal: number;
  kind: 'message' | 'command' | 'error_fix';
  role: 'user' | 'assistant' | 'tool';
  timestamp: string | null;
  text: string;
  command?: string | null;
  exitCode?: number | null;
  touchedFiles?: string[];
}

export interface HistoryAdapter {
  readonly harness: string;
  discoverFiles(homeDir: string): Promise<string[]>;
  /** O(1) raw byte-line pre-filter executed BEFORE string decoding / JSON.parse. */
  shouldSkipRawLine(headAscii: string, byteLength: number): boolean;
  parseLine(record: Record<string, unknown>, meta: SessionMetaAccumulator): NormalizedHistoryEntry[];
  sessionIdFromPath?(filePath: string): string | null;
}
```

---

### 4.4b `sessionEvaluators` (`SessionEvaluatorAdapter[]`)

Optional custom blind-judge adapters (e.g. an internal LLM gateway) plugged into NavMark's built-in session evaluation engine. All returned findings remain subject to NavMark's 0-token deterministic static-triple validator (`filePath + line + trigger + consequence`).

```ts
export type SignalCoverageState = 'measured' | 'unavailable';
export type EvalSnapshotMode = 'live_workspace' | 'git_commit_snapshot' | 'diff_only_snapshot';

export interface SessionEvalSignalCounters {
  modelId?: string | null;
  effort?: string | null;
  reasoningVisibility?: 'plaintext' | 'summary' | 'encrypted' | 'absent' | 'unknown';
  humanTurns?: number | null;
  humanInterrupts?: number | null;
  correctionTurns?: number | null;
  readCalls?: number | null;
  searchCalls?: number | null;
  editCalls?: number | null;
  editFailures?: number | null;
  cmdCalls?: number | null;
  cmdFailures?: number | null;
  retryLoops?: number | null;
  readsBeforeFirstEdit?: number | null;
  f2pObserved?: boolean | null;
}

export interface BlindEvalPacket {
  packetDigest: string;
  taskKind: 'coding' | 'investigation';
  snapshotMode: EvalSnapshotMode;
  postHeadSha: string | null;
  taskSpecMarkdown: string;
  frozenDiffText: string;
  changedFiles: string[];
  deterministicSignals: Record<string, number | string | boolean | null>;
  signalCoverage: Record<string, SignalCoverageState>;
  verificationSummary: string;
  anonymizedTimeline: Array<{ turn: number; role: 'user' | 'assistant' | 'tool'; summary: string }>;
  touchedMemories?: Array<{
    assetKind: 'rule' | 'topic' | 'doc_digest' | 'root_cause' | 'handoff';
    assetId: string;
    mountMode: 'inline' | 'context_bundle' | 'on_demand' | 'handoff_resume';
    codeRefFresh: boolean | null;
    summary: string;
  }>;
}

export interface EvalJudgementSubmission {
  judgeModel: string;
  judgeFamily?: string;
  proposedDifficulty: 'L1' | 'L2' | 'L3' | 'L4';
  dimensions: Array<{
    dimension: 'understanding' | 'tool_use' | 'reasoning' | 'problem_solving';
    baseAnchorScore: 1 | 3 | 5 | null;
    penalizedByFindingIds: string[];
    confidence: 'high' | 'medium' | 'low';
    evidenceRefs: Array<{ kind: 'turn' | 'tool' | 'file'; ref: string; line?: number }>;
    rationale: string;
  }>;
  findings: Array<{
    findingId: string;
    severity: 'must_fix' | 'should_fix' | 'nit';
    filePath: string;
    lineStart: number;
    lineEnd?: number;
    trigger: string;
    consequence: string;
  }>;
  memoryVerdicts?: Array<{
    assetKind: 'rule' | 'topic' | 'doc_digest' | 'root_cause' | 'handoff';
    assetId: string;
    verdict: 'helped' | 'ignored_valid' | 'misleading_stale' | 'false_trigger' | 'no_effect' | 'confounded';
    modelComplied: boolean | null;
    evidence: string;
  }>;
}

export interface SessionEvaluatorAdapter {
  readonly id: string;
  readonly label: LocalizedText;
  readonly judgeFamily: 'anthropic' | 'openai' | 'google' | 'deepseek' | 'qwen' | 'meta' | 'other';
  isAvailable(ctx: PluginContext): Promise<boolean> | boolean;
  evaluateSession(
    ctx: PluginContext,
    params: { cwd: string; packet: BlindEvalPacket },
  ): Promise<EvalJudgementSubmission>;
}
```

**Minimal Copy-Pasteable Snippet:**

```js
historyAdapters: [
  {
    harness: 'aider',
    async discoverFiles(_homeDir) {
      return [];
    },
    shouldSkipRawLine(_headAscii, byteLength) {
      return byteLength > 2_000_000;
    },
    parseLine(record, meta) {
      if (typeof record.cwd === 'string') meta.cwd = record.cwd;
      if (typeof record.text !== 'string') return [];
      return [{ ordinal: 0, kind: 'message', role: 'assistant', timestamp: null, text: record.text }];
    },
  },
]
```

---

### 4.5 `reranker` (`RerankerAdapter`)

Re-scores FTS5 knowledge search candidates (`navmark knowledge search`) within a `2,500ms` timeout budget.

```ts
export interface RerankCandidate {
  id: string;
  path: string;
  heading: string;
  text: string;
}

export interface RerankerAdapter {
  readonly id: string;
  readonly label: LocalizedText;
  isAvailable(ctx: PluginContext): boolean;
  rerank(
    ctx: PluginContext,
    params: { query: string; candidates: RerankCandidate[] },
  ): Promise<{ model: string; scores: Record<string, number> }>;
}
```

**Minimal Copy-Pasteable Snippet:**

```js
reranker: {
  id: 'local-bge-reranker',
  label: { en: 'Local BGE Reranker', 'zh-CN': '本地 BGE 重排序' },
  isAvailable: () => Boolean(process.env.LOCAL_RERANK_URL),
  async rerank(ctx, { query, candidates }) {
    const res = await fetch(process.env.LOCAL_RERANK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, candidates }),
      signal: ctx.abortSignal,
    });
    return await res.json(); // { model: 'bge-reranker-v2-m3', scores: { [id]: 0.94 } }
  },
}
```

---

### 4.6 `briefExtractor` (`BriefExtractorAdapter`)

Extracts deterministic domain `SchemaKeyFact[]` pills (e.g. Order IDs, Trace IDs, tenant IDs, deployment regions) into the 1-Minute Brief card (`500ms` budget), cleans noisy ticket boilerplate, or customizes brief generation prompts.

```ts
export interface BriefExtractionMaterials {
  item: ItemDetail;
  projectLabels: string[];
  untrustedFiles: Array<{ name: string; content: string }>;
  progressHistory: string[];
  forensicHypothesis: string | null;
  rootCauses: string[];
}

export interface BriefExtractorAdapter {
  readonly id: string;
  extractKeyFacts?(materials: BriefExtractionMaterials): SchemaKeyFact[];
  cleanSourceText?(rawText: string): string;
  systemPromptOverride?: {
    bug?: string;
    requirement?: string;
  };
}
```

**Minimal Copy-Pasteable Snippet:**

```js
briefExtractor: {
  id: 'trace-extractor',
  extractKeyFacts({ item }) {
    const match = `${item.title}\n${item.description}`.match(/\b(trace_[a-f0-9]{8,32})\b/i);
    if (!match) return [];
    return [
      {
        key: `trace:${match[1]}`,
        label: { en: 'Trace ID', 'zh-CN': '链路 ID' },
        value: match[1],
        url: `https://jaeger.example.com/trace/${match[1]}`,
        tone: 'link',
        priority: 90,
      },
    ];
  },
}
```

---

### 4.7 `lifecyclePolicy` (`LifecyclePolicyAdapter`)

Evaluates deterministic item stage transitions (`developing` -> `pending_test` -> `testing` -> `pending_release` -> `released`) from Git tags/merges and inbox signals, and supplies custom release criteria rules when Brain AI is enabled.

```ts
export interface LifecyclePolicyDecision {
  itemId: string;
  proposedStatus: 'developing' | 'pending_test' | 'testing' | 'pending_release' | 'released';
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  latestProgress?: string;
  signalSources: string[];
  evidence: AutomationEvidence[];
}

export interface LifecyclePolicyAdapter {
  readonly id: string;
  evaluateDeterministic?(
    ctx: PluginContext,
    params: {
      openItems: Item[];
      gitSignals: GitProjectSignal[];
      inboxSignals: InboxSignalRecord[];
    },
  ): Promise<LifecyclePolicyDecision[]> | LifecyclePolicyDecision[];
  buildPromptRules?(ctx: PluginContext): string;
}
```

**Minimal Copy-Pasteable Snippet:**

```js
lifecyclePolicy: {
  id: 'semver-tag-release',
  evaluateDeterministic(_ctx, { openItems, gitSignals }) {
    const mergedSubjects = gitSignals.flatMap((g) => g.releaseMerges.map((m) => m.subject));
    return openItems
      .filter((item) => item.status !== 'released' && mergedSubjects.some((s) => s.includes(item.id)))
      .map((item) => ({
        itemId: item.id,
        proposedStatus: 'released',
        confidence: 'high',
        reason: `Production release merge mentions ${item.id}`,
        signalSources: ['git_release_merge'],
        evidence: [{ label: 'Git Merge', detail: item.id }],
      }));
  },
}
```

---

### 4.8 `projectClassifier` (`ProjectClassifierAdapter`)

Groups repositories into logical domains on the Workbench & Project Atlas, formats human-friendly repository labels, and cleans custom markup from assistant status snippets.

```ts
export interface ProjectClassifierAdapter {
  readonly id: string;
  classifyGroup?(project: { projectKey: string; host: string; owner: string; repo: string }): {
    groupId: string;
    groupLabel: LocalizedText;
  } | null;
  friendlyProjectLabel?(project: {
    projectKey: string;
    repo: string;
    displayName: string;
    alias: string | null;
  }): string | null;
  buildRoutingHints?(ctx: PluginContext): string;
  cleanAssistantSnippet?(rawSnippet: string): string;
}
```

**Minimal Copy-Pasteable Snippet:**

```js
projectClassifier: {
  id: 'org-domain-classifier',
  classifyGroup({ repo }) {
    if (repo.startsWith('billing-')) {
      return { groupId: 'billing', groupLabel: { en: 'Billing Core', 'zh-CN': '计费核心域' } };
    }
    return null;
  },
}
```

---

### 4.8b `learningPolicies` (`LearningPolicyAdapter[]`)

Composable **self-healing & self-learning policy slot** open to both private and third-party plugins (`navmark plugins init <dir> --slots learning`). Plugins stay pure and never mutate SQLite directly; NavMark Host enforces all loop caps, secret redaction, audit trails, and human-dismissed policy vetoes:

- `consolidationRules`: declarative rules clustering `negative_sample` rows (`module`, `sourceKinds`, `matchPattern`, `minClusterSize`) into persistent `tuning_note` policies injected back into AI prompts.
- `buildPromptGuidance(ctx, { module, projectKey })`: injects module-scoped guidance into `inbox`, `board`, `agent_execution`, or `experience`.
- `evaluateExecution(ctx, input)`: runs after `forensic`, `edit`, and `post_review` stages and emits host-guarded heal actions (`reroute_project` capped at 1 auto-reroute, `retry_with_directive`, `mark_item_blocked`, `record_learning_only`) plus `samples` and `policies`.
- `runPatrol(ctx, { dryRun })`: plugs scheduled self-heal & learning checks into `runSelfHealPatrol`.

**Minimal Copy-Pasteable Snippet:**

```js
learningPolicies: [
  {
    id: 'org-self-learning',
    consolidationRules: [
      {
        id: 'repeated-review-guard',
        module: 'agent_execution',
        sourceKinds: ['review_block'],
        minClusterSize: 2,
        targetCategory: 'prompt_hint',
        targetModule: 'agent_execution',
        priority: 'high',
        injectToAi: true,
      },
    ],
    buildPromptGuidance(_ctx, { module }) {
      return module === 'inbox' ? 'SDK crashes belong to org/shared-sdk, not org/app-shell.' : null;
    },
  },
],
```

---

### 4.9 `securityPolicy` (`PluginSecurityPolicy`)

Extends NavMark's 2-pass credential redactor with dynamic secret literal probes (`>= 8` chars, cached in memory for `60s`), extra sensitive file path globs, and signed diagnostic media host allowlists.

```ts
export interface SecretLiteralProbe {
  label: string;
  literal: string;
}

export interface PluginSecretProbeContext {
  readonly homeDir: string;
  readonly navmarkHome: string;
  readonly env: Record<string, string | undefined>;
}

export interface PluginSecurityPolicy {
  preserveSignedMediaHost?(hostname: string): boolean;
  extraLeakPathGlobs?: readonly string[];
  collectLiveSecrets?(ctx: PluginSecretProbeContext): SecretLiteralProbe[];
}
```

**Minimal Copy-Pasteable Snippet:**

```js
securityPolicy: {
  preserveSignedMediaHost: (hostname) => hostname === 'files.slack.com',
  extraLeakPathGlobs: ['**/.linear-token'],
  collectLiveSecrets({ env }) {
    return env.PAGERDUTY_TOKEN
      ? [{ label: 'pagerduty_token', literal: env.PAGERDUTY_TOKEN }]
      : [];
  },
}
```

---

### 4.10 `docProviders` (`DocProviderDescriptor[]`)

Badges external specification and design URLs (e.g. Feishu Docs, Notion, Coda, Miro) attached to engineering items.

```ts
export interface DocProviderDescriptor {
  readonly id: string;
  readonly label: LocalizedText;
  matchUrl(url: URL): boolean;
}
```

**Minimal Copy-Pasteable Snippet:**

```js
docProviders: [
  {
    id: 'lark-docs',
    label: { en: 'Lark Docs', 'zh-CN': '飞书文档' },
    matchUrl: (url) => url.hostname.endsWith('.larksuite.com') || url.hostname.endsWith('.feishu.cn'),
  },
]
```

---

### 4.11 `launchTargets` (`LaunchTargetDescriptor[]`)

Adds 1-click "Open in IDE / Terminal / Custom Agent" launch targets in the Web Workbench alongside built-in `claude`, `codex`, `cursor`, and `windsurf`.

```ts
export interface LaunchTargetDescriptor {
  readonly id: string;
  readonly label: LocalizedText;
  readonly hint: LocalizedText;
  readonly requiresCheckout?: boolean; // Defaults to true; set false for app-level targets that work without a linked project/checkout
  buildDeepLink?(params: { cwd?: string | null; prompt?: string | null; sessionId?: string | null }): string | null;
  launch?(
    params: {
      subject: 'item' | 'project';
      projectKey: string;
      cwd: string;
      branch: string | null;
      prompt: string | null;
    },
    ctx: PluginContext,
  ): Promise<LaunchResult>;
}
```

**Minimal Copy-Pasteable Snippet:**

```js
launchTargets: [
  {
    id: 'zed',
    label: { en: 'Zed Editor', 'zh-CN': 'Zed 编辑器' },
    hint: { en: 'Open checkout in Zed via zed:// deep link', 'zh-CN': '通过 zed:// 协议打开工作区' },
    buildDeepLink: ({ cwd }) => (cwd ? `zed://file${cwd}` : null),
  },
]
```

---

### 4.12 `quickTags` (`LocalizedText[]`)

Appends domain-specific quick tag pills to item feedback and tuning workflows.

```js
quickTags: [
  { en: 'Flaky CI', 'zh-CN': 'CI 偶发抖动' },
  { en: 'Schema Drift', 'zh-CN': 'Schema 漂移' },
]
```

---

## 5. Schema-Driven Web UI Rendering (Zero React Build)

Third-party plugins never compile frontend bundles. Instead, Web Workbench 2.0 automatically renders three rich schema-driven UI surfaces returned by your server-side hooks:

### 5.1 `ExternalOriginThread` (from `inboxSources[*].collectItemOrigins`)

Renders collapsible chat/ticket conversation cards, recalled message badges, 1-click thread copy, and image galleries inside the Workbench Drawer and Item Detail page:

```ts
export interface ExternalOriginImage {
  index: number;
  url: string; // Supports `/api/plugins/<pluginId>/assets/<assetPath>` (matches pluginId or sourceId) via `proxyAsset`
  alt?: string;
}

export interface ExternalOriginMessage {
  sender: string;
  tsMs: number | null;
  markdownText: string;
  recalled?: boolean;
  images?: ExternalOriginImage[];
}

export interface ExternalOriginThread {
  providerId: string;
  badgeLabel: LocalizedText;
  title: string;
  subtitle?: LocalizedText;
  sourceKind: 'live' | 'snapshot';
  inboxEventId?: string;
  externalUrl?: string;
  copyHeader?: string;
  messages: ExternalOriginMessage[];
}
```

### 5.2 `SchemaKeyFact` (from `briefExtractor.extractKeyFacts`)

Renders color-coded, 1-click copyable pills (or external links when `url` is provided) in the 60-Second Brief header:

```ts
export type KeyFactTone = 'person' | 'domain' | 'meta' | 'link';

export interface SchemaKeyFact {
  key: string;
  label: LocalizedText;
  value: string;
  url?: string | null;
  tone?: KeyFactTone;
  priority?: number; // Higher numbers sort first
}
```

### 5.3 `TrackerCommentPreview` (from `issueTrackers[*].syncItemComment`)

Powers the two-step **"Preview Tracker Comment" (`dryRun: true`) -> "Post Comment to Tracker" (`dryRun: false`)** workflow in the Workbench Drawer and `navmark tracker comment <itemId> --dry-run`.

---

## 6. Fault Isolation, Timeouts (`PLUGIN_TIMEOUT_DEFAULTS`) & Credential Safety

### 6.1 `withPluginBoundary` Timeout Budgets

Every plugin hook is wrapped in `withPluginBoundary` with an `AbortController` timer. Exceeding the budget aborts `ctx.abortSignal`, returns a safe fallback value, increments `PluginHealthTracker` telemetry (`healthy` -> `degraded` on 1–2 consecutive failures -> `failed` on `>= 3` consecutive failures), and records a non-fatal `automation_step(status = 'warning')` entry:

| Hook Name (`PLUGIN_TIMEOUT_DEFAULTS`) | Timeout Budget | Fallback Behavior |
| --- | --- | --- |
| `collectLiveSecrets` | `300 ms` | Reuses previous 60s cached secret probes (`[]` on cold start) |
| `extractKeyFacts` | `500 ms` | Degrades to built-in deterministic key facts |
| `collectItemOrigins` | `1,800 ms` | Omits slow source threads without blocking item drawer |
| `rerank` | `2,500 ms` | Preserves FTS5 BM25 ranking |
| `probeStatus` | `5,000 ms` | Marks runtime unreachable |
| `listRecentSessions` | `6,000 ms` | Degrades to `[]` and proceeds with local session ledger |
| `handleWebhook` | `10,000 ms` | Aborts webhook request and records failure health |
| `fetchIssue` | `10,000 ms` | Returns `null` / `[]` |
| `archiveSession` | `10,000 ms` | Logs warning without blocking local session state |
| `default` | `10,000 ms` | Default boundary budget for other async plugin calls |
| `onEventDispatched` | `15,000 ms` | Logs `warning` step; **never** aborts dispatched agent session |
| `pollEvents` | `30,000 ms` | Skips failed source batch; ingests healthy sources |
| `syncExternalSessions` | `30,000 ms` | Preserves existing local session rows |
| `syncItemComment` | `45,000 ms` | Returns `TrackerCommentPreview` with `posted: false, error` |
| `onSyncCheckpoint` | `45,000 ms` | Counts failed adapter in checkpoint summary |
| `executeStage` | `1,200,000 ms` (20 min) | Marks pipeline stage timed out |

### 6.2 The Out-of-Transaction Rule

- **Never** assume your plugin runs inside a core SQLite write transaction — NavMark deliberately executes all external plugin hooks **outside** `withTx(...)` so network I/O never holds SQLite `WAL` write locks or rolls back local ledger commits.
- Always pass `signal: ctx.abortSignal` into `fetch()` or child subprocesses so timed-out hooks release sockets immediately.
- If you write custom SQLite queries in external helper databases, always use **single-quoted SQL string literals** (`'developing'`, never `"developing"`) for `node:sqlite` (`SQLITE_DQS=0`) compatibility.

### 6.3 Credential Redaction Best Practices

1. **Zero Hardcoded Secrets**: Never store API keys, session cookies, or webhook signing secrets in `index.mjs` or `~/.navmark/config.json`. Read credentials from `process.env.*` or a `0600`-permission file under `~/.navmark/secrets/`.
2. **Register Live Secrets**: Implement `securityPolicy.collectLiveSecrets` for custom tokens that do not match standard `sk-` / `ghp_` / `xoxb-` prefixes (`literal.length >= 8`). NavMark's two-pass redactor will automatically scrub those literals from all stored events, audit logs, LLM prompts, and outbound tracker comments.
3. **Validate Before Registering**: Always run `navmark plugins check <dir>` (which runs structural conformance checks plus isolated dry-run probes) before adding a plugin to production `~/.navmark/config.json`.
