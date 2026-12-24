# NavMark 插件开发规范 v1 (`navmark/plugin-sdk`)

**[English](./PLUGIN_SPEC.md) | [简体中文](./PLUGIN_SPEC.zh-CN.md)**

NavMark 提供纯服务端 TypeScript / ESM 插件扩展架构（`navmark/plugin-sdk`）。第三方插件可以无缝扩展外部信号收件箱、工单系统联动、一分钟简报关键字段提取、五阶段自动流转策略、自定义 Agent 运行时、知识库重排序与敏感凭据脱敏规则——**全程无需编写或编译任何前端 React 代码**，并由内核提供严格的超时熔断与故障隔离边界。

---

## 目录

1. [60 秒极速上手](#1-60-秒极速上手)
2. [插件清单（Manifest）、工厂函数与入口解析规则](#2-插件清单manifest工厂函数与入口解析规则)
3. [`PluginContext` 上下文能力](#3-plugincontext-上下文能力)
4. [全部 12 个扩展插槽（精确 TypeScript 签名与可复制示例）](#4-全部-12-个扩展插槽精确-typescript-签名与可复制示例)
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
5. [Schema 驱动的 Web 工作台渲染（零前端构建）](#5-schema-驱动的-web-工作台渲染零前端构建)
6. [故障隔离、超时预算（`PLUGIN_TIMEOUT_DEFAULTS`）与凭据安全规范](#6-故障隔离超时预算plugin_timeout_defaults与凭据安全规范)

---

## 1. 60 秒极速上手

只需 4 条命令即可生成、自测、校验并挂载一个零构建（Zero-Build）ESM 插件：

```bash
# 1. 一键生成免编译 ESM 插件脚手架（默认启用 --slots brief）
navmark plugins init ~/navmark-plugins/acme-ops --slots brief,inbox,tracker

# 2. 按需编辑 ~/navmark-plugins/acme-ops/index.mjs，并运行零依赖冒烟测试
node ~/navmark-plugins/acme-ops/test.mjs

# 3. 运行 NavMark 独立合规检查与隔离沙箱干跑探测（挂载前即可验证！）
navmark plugins check ~/navmark-plugins/acme-ops

# 4. 注册写入 ~/.navmark/config.json（也可在 Web 工作台 /system 页面可视化添加）
navmark plugins init ~/navmark-plugins/acme-ops --slots brief,inbox,tracker --force --register
navmark plugins list
```

### `~/.navmark/config.json` 配置格式

在 `"plugins"` 数组中可填写本地插件目录、单文件路径、`~/...` 路径或已发布的 `npm` 包名：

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

## 2. 插件清单（Manifest）、工厂函数与入口解析规则

每个插件通过 ESM `export default`（或具名导出 `export const plugin`）导出一个 `NavMarkPlugin` 对象或 `NavMarkPluginFactory` 工厂函数：

```ts
export type LocaleCode = 'en' | 'zh-CN';
export type LocalizedText = string | { en: string; 'zh-CN': string };

export interface NavMarkPlugin {
  /** 必须匹配正则 /^[a-z0-9][a-z0-9_-]*$/ */
  readonly id: string;
  /** 语义化版本号，例如 '0.1.0' */
  readonly version: string;
  /** 在 CLI 与 Web 工作台中展示的双语或单语名称 */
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

### 极简免构建 ESM 插件示例（`index.mjs`）

```js
// 若项目中已安装 `navmark`，可直接 `import { defineNavMarkPlugin } from 'navmark/plugin-sdk'`。
// 对于免安装的纯独立目录，`defineNavMarkPlugin` 本质是零依赖恒等辅助函数：
const defineNavMarkPlugin = (fn) => fn;

/** @type {import('navmark/plugin-sdk').NavMarkPluginFactory<{ ticketPrefix?: string }>} */
export default defineNavMarkPlugin((options = {}) => ({
  id: 'acme-linear',
  version: '0.1.0',
  displayName: { en: 'Acme Linear Connector', 'zh-CN': 'Acme Linear 工单连接器' },
  // ...按需挂载扩展插槽
}));
```

### 目录入口解析顺序

当 `package` 指向本地文件夹时，NavMark 按以下优先级定位 ESM 入口：
1. `package.json` 中的 `"exports"`（`"."` 字符串或 `"." -> { import, default }`）-> `"module"` -> `"main"`。
2. 标准候选文件：`dist/index.js`、`dist/index.mjs`、`index.js`、`index.mjs`、`src/index.js`、`src/index.ts`。

### 多插件叠加与优先级规则

- **列表型插槽**（`inboxSources`、`issueTrackers`、`agentRuntimes`、`historyAdapters`、`sessionEvaluators`、`learningPolicies`、`docProviders`、`launchTargets`、`quickTags`）：按注册顺序合并所有插件提供的适配器。
- **单例型插槽**（`reranker`、`briefExtractor`、`lifecyclePolicy`、`projectClassifier`）：后注册的外部插件优先生效。
- **安全脱敏策略**（`securityPolicy`）：跨所有已注册插件聚合（`extraLeakPathGlobs` 去重合并、`preserveSignedMediaHost` 逻辑或、`collectLiveSecrets` 合并并在内存中缓存 `60s`）。

---

## 3. `PluginContext` 上下文能力

所有异步或有状态钩子均接收按 `pluginId` 隔离的 `PluginContext`（`ctx`）：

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

### `PluginContext` 核心能力说明

- **`ctx.kv`（命名空间物理隔离键值存储）**：底层存储在 SQLite `plugin_kv (plugin_id, key, value_json, updated_at)` 表中，自动按 `ctx.pluginId` 隔离，完整兼容 `better-sqlite3` 与 `node:sqlite` 双驱动。
- **`ctx.llm`（零额外 Key 复用用户的增强大脑 Brain AI）**：调用前先判断 `if (ctx.llm.enabled)`。当用户在 NavMark 系统页配好增强大脑后，插件可直接调用大模型完成结构化提取，无需单独索要 API Key；消耗会自动计入独立的 `navmark_brain` Token 账本（`source: 'plugin'`、`feature: 'plugin:<pluginId>:<feature>'`）。
- **`ctx.audit`（自演进驾驶舱审计流）**：将插件的关键动作写入自演进审计时间线，并可通过 `hasStepForTarget` 实现幂等防重。
- **`ctx.inbox` 与 `ctx.git`（只读跨模块桥接）**：安全查询近期收件箱信号、读写增量拉取游标（Cursor），或读取本地 Git 仓库的发版合并记录与 Tag 信号。

---

## 4. 全部 12 个扩展插槽（精确 TypeScript 签名与可复制示例）

### 4.1 `inboxSources` (`InboxSourceAdapter[]`)

对接外部消息/告警信号源：支持定时轮询（`pollEvents`）、入站 HTTP Webhook（`POST /api/inbox/webhooks/:sourceId` -> `handleWebhook`）、事项关联外部会话卡片（`collectItemOrigins`）、受保护附件/图片代理（`GET /api/plugins/:pluginId/assets/*` -> `proxyAsset`）以及派发给 Agent 后的异步回执（`onEventDispatched`）。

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
  /** 在主数据库事务提交之后触发（覆盖自动分诊与人工派发两种路径）。 */
  onEventDispatched?(ctx: PluginContext, payload: EventDispatchedPayload): Promise<void>;
}
```

**最小可复制代码片段（PagerDuty / Slack / 飞书群机器人告警接入）：**

```js
inboxSources: [
  {
    id: 'pagerduty-alerts',
    label: { en: 'PagerDuty Alerts', 'zh-CN': 'PagerDuty 告警流' },
    async pollEvents(ctx) {
      const since = ctx.inbox.getCursor('pagerduty-alerts', 'since');
      const token = process.env.PAGERDUTY_TOKEN;
      if (!token) return { events: [], warnings: ['未配置 PAGERDUTY_TOKEN 环境变量'] };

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

从标题/描述/分支中识别工单号（如 `ENG-123`），在 Web 工作台生成可点击工单徽章链接，并支持从工作台抽屉或 `navmark tracker comment` 预览及回写研发进展评论。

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

**最小可复制代码片段（Linear 工单联动）：**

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

将自定义 Headless CLI 执行器或桌面/远程编程 Agent 接入 NavMark 的三阶段管线（`forensic` 取证 -> `edit` 修改 -> `review` 审查）与隔离 Worktree 调度机架。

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
   * 写入外部运行时会话元数据。
   * 当省略 `preRunmark` 时，仅在该外部会话首次被观测且处于活跃运行态时由内核自动补拍 `WorkspaceRunmark`；
   * 首次同步即已归档/完结的历史老会话不会补拍假基线（标记 `snapshotAvailability = 'unavailable'`）。
   */
  upsertExternalSession(input: ExternalSessionUpsertInput): void;
  /**
   * 提交已沉淀会话收割数据，支持附带可选 `injectedTopicIds`、`signals` 与 `signalCoverage` 遥测计数。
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

**最小可复制代码片段：**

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
      return {
        externalSessionId: `oc-${req.runId}`,
        structured: null,
        rawLastMessage: 'Stage completed',
        usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimated: true },
      };
    },
  },
]
```

---

### 4.4 `historyAdapters` (`HistoryAdapter[]`)

将其他本地 AI 编程工具的 JSONL 会话日志索引进 `history.db` SQLite FTS5 全文检索引擎（`navmark history search`）。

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
  /** 在字符串解码与 JSON.parse 之前执行的 O(1) 字节行级快速过滤。 */
  shouldSkipRawLine(headAscii: string, byteLength: number): boolean;
  parseLine(record: Record<string, unknown>, meta: SessionMetaAccumulator): NormalizedHistoryEntry[];
  sessionIdFromPath?(filePath: string): string | null;
}
```

---

### 4.4b `sessionEvaluators` (`SessionEvaluatorAdapter[]`)

可选的自定义盲审裁判适配器插槽（例如企业内部大模型网关）。所有返回指摘均由开源内核 0 Token 静态三元组校验器（`filePath + line + trigger + consequence`）无差别过滤，不享任何豁免特权。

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

**最小可复制代码片段：**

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

在 `2,500ms` 超时预算内对 FTS5 知识检索候选切片（`navmark knowledge search`）执行语义重排序。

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

**最小可复制代码片段：**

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

从事项描述、附件与根因记录中确定性提取业务关键字段胶囊（`SchemaKeyFact[]`，如订单号、链路 Trace ID、租户 ID，预算 `500ms`），清洗原始工单噪音，或定制简报生成提示词。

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

**最小可复制代码片段：**

```js
briefExtractor: {
  id: 'trace-extractor',
  extractKeyFacts({ item }) {
    const match = `${item.title}\n${item.description}`.match(/\b(trace_[a-f0-9]{8,32})\b/i);
    if (!match) return [];
    return [
      {
        key: `trace:${match[1]}`,
        label: { en: 'Trace ID', 'zh-CN': '链路 Trace ID' },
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

结合本地 Git 发版合并/Tag 信号与收件箱动态，确定性评估事项的五阶段状态流转（`developing` -> `pending_test` -> `testing` -> `pending_release` -> `released`），并在开启 Brain AI 时补充团队发版判定准则。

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

**最小可复制代码片段：**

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
        reason: `发版合并提交已包含 ${item.id}`,
        signalSources: ['git_release_merge'],
        evidence: [{ label: 'Git Merge', detail: item.id }],
      }));
  },
}
```

---

### 4.8 `projectClassifier` (`ProjectClassifierAdapter`)

在工作台与三维项目星图中将多个代码仓库按业务域自动分组、美化项目展示别名，或清理第三方助手状态文本。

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

**最小可复制代码片段：**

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

开放给任意私有或开源第三方插件配置的**自定义自愈与自学习规则插槽**（支持多插件叠加，`navmark plugins init <dir> --slots learning` 可一键生成脚手架）。插件无需直连 SQLite，所有写操作与防循环护栏均由 NavMark 宿主统一执行：

- `consolidationRules`：声明式负样本归并规则，按 `module`、`sourceKinds`、`matchPattern` 与 `minClusterSize` 自动把重复负样本沉淀为 `tuning_note` 持久策略（自动尊重人工 `dismissed` 否决）。
- `buildPromptGuidance(ctx, { module, projectKey })`：按模块（`inbox`、`board`、`agent_execution`、`experience`）注入定制提示词约束。
- `evaluateExecution(ctx, input)`：在 `forensic` / `edit` / `post_review` 阶段结束后触发，可返回宿主托管的自愈动作（`reroute_project` 受最多 1 次重派上限保护、`retry_with_directive`、`mark_item_blocked`、`record_learning_only`）以及要沉淀的 `samples` / `policies`。
- `runPatrol(ctx, { dryRun })`：挂入 `runSelfHealPatrol` 定期巡检，产出诊断与自学习沉淀。

**最小可复制代码片段：**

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
    evaluateExecution(_ctx, input) {
      if (input.stage === 'edit' && input.changedFiles.length === 0 && /third-party binary/i.test(input.summary)) {
        return {
          ruleId: 'third-party-binary-block',
          healAction: {
            kind: 'mark_item_blocked',
            blockedReason: 'Root cause is inside a closed-source third-party binary',
            reason: 'Escalating third-party binary defect instead of editing app repo',
          },
          reason: 'Escalating third-party binary defect',
        };
      }
      return null;
    },
  },
],
```

---

### 4.9 `securityPolicy` (`PluginSecurityPolicy`)

扩展 NavMark 的双通道凭据脱敏器：动态探测本机存活密钥字面量（长度 `>= 8`，内存缓存 `60s` 不落盘）、补充敏感文件路径规则，并允许特定签名媒体域名保留图片临时签名参数。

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

**最小可复制代码片段：**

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

识别事项中关联的外部需求/设计文档链接（如飞书文档、Notion、Coda、Miro），并在界面展示专属来源徽章。

```ts
export interface DocProviderDescriptor {
  readonly id: string;
  readonly label: LocalizedText;
  matchUrl(url: URL): boolean;
}
```

**最小可复制代码片段：**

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

在内置的 `claude`、`codex`、`cursor`、`windsurf` 之外，向工作台添加自定义编辑器或终端的一键唤起入口。

```ts
export interface LaunchTargetDescriptor {
  readonly id: string;
  readonly label: LocalizedText;
  readonly hint: LocalizedText;
  readonly requiresCheckout?: boolean; // 默认 true；对不依赖项目目录的桌面端目标（如多项目客户端）可设为 false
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

**最小可复制代码片段：**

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

向工作台反馈与调优面板注入团队常用快捷标签胶囊：

```js
quickTags: [
  { en: 'Flaky CI', 'zh-CN': 'CI 偶发抖动' },
  { en: 'Schema Drift', 'zh-CN': 'Schema 漂移' },
]
```

---

## 5. Schema 驱动的 Web 工作台渲染（零前端构建）

第三方插件**无需编写或打包任何前端 React 组件**。服务端钩子只需返回以下三类标准化数据结构，Web Workbench 2.0 即会自动完成高对比工业 CAD 风格渲染：

### 5.1 `ExternalOriginThread`（由 `inboxSources[*].collectItemOrigins` 返回）

在工作台抽屉与事项详情页自动渲染可折叠外部群聊/工单上下文卡片、撤回消息标记、一键复制原文按钮以及截图画廊：

```ts
export interface ExternalOriginImage {
  index: number;
  url: string; // 可配合 `proxyAsset` 使用 `/api/plugins/<pluginId>/assets/<assetPath>`（支持匹配 pluginId 或 sourceId）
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

### 5.2 `SchemaKeyFact`（由 `briefExtractor.extractKeyFacts` 返回）

在「一分钟看懂」简报区自动渲染带语义色调的一键可复制信息胶囊（提供 `url` 时同时支持一键外跳）：

```ts
export type KeyFactTone = 'person' | 'domain' | 'meta' | 'link';

export interface SchemaKeyFact {
  key: string;
  label: LocalizedText;
  value: string;
  url?: string | null;
  tone?: KeyFactTone;
  priority?: number; // 数值越大越靠前展示
}
```

### 5.3 `TrackerCommentPreview`（由 `issueTrackers[*].syncItemComment` 返回）

驱动工作台抽屉与命令行 `navmark tracker comment <itemId> --dry-run` 的**「先预览评论正文（`dryRun: true`）-> 确认后发送至工单（`dryRun: false`）」**安全双步交互。

---

## 6. 故障隔离、超时预算（`PLUGIN_TIMEOUT_DEFAULTS`）与凭据安全规范

### 6.1 `withPluginBoundary` 超时熔断预算

NavMark 对每一次插件钩子调用均包裹 `withPluginBoundary` 与 `AbortController` 硬超时保护。一旦超时或抛出异常，内核会立即触发 `ctx.abortSignal`、回退到安全默认值、更新 `PluginHealthTracker` 健康状态（`healthy` -> 连续失败 1~2 次为 `degraded` -> 连续失败 `>= 3` 次为 `failed`，下次成功后自动恢复 `healthy`），并记录一条非致命的 `automation_step(status = 'warning')` 审计日志：

| 钩子名称（`PLUGIN_TIMEOUT_DEFAULTS`） | 超时预算 | 降级与回退行为 |
| --- | --- | --- |
| `collectLiveSecrets` | `300 ms` | 复用上一轮 60s 内存缓存探针（冷启动回退 `[]`） |
| `extractKeyFacts` | `500 ms` | 回退至内置确定性关键信息提取 |
| `collectItemOrigins` | `1,800 ms` | 跳过慢速信号源卡片，绝不阻塞工作台抽屉打开 |
| `rerank` | `2,500 ms` | 保留 SQLite FTS5 BM25 原始排序结果 |
| `probeStatus` | `5,000 ms` | 将该运行时标记为当前不可达 |
| `listRecentSessions` | `6,000 ms` | 安全降级为 `[]`，仅使用本地会话台账继续派发 |
| `handleWebhook` | `10,000 ms` | 中止当前 Webhook 请求并记录失败计数 |
| `fetchIssue` | `10,000 ms` | 安全返回 `null` / `[]` |
| `archiveSession` | `10,000 ms` | 记录告警步骤，不阻塞本地会话状态更新 |
| `default` | `10,000 ms` | 其他异步插件钩子的默认超时预算 |
| `onEventDispatched` | `15,000 ms` | 记录 `warning` 步骤，**绝不中断**已启动的 Agent 会话 |
| `pollEvents` | `30,000 ms` | 跳过超时的数据源，其余健康数据源正常入库 |
| `syncExternalSessions` | `30,000 ms` | 保留本地已有会话快照 |
| `syncItemComment` | `45,000 ms` | 返回 `posted: false` 与脱敏后的 `error` 信息 |
| `onSyncCheckpoint` | `45,000 ms` | 计入失败统计，不影响其他工单适配器 |
| `executeStage` | `1,200,000 ms`（20 分钟） | 标记当前执行阶段超时终止 |

### 6.2 事务外执行铁律（Out-of-Transaction Rule）

- **严禁依赖主库写事务上下文**：NavMark 严格保证所有外部插件副作用均在 SQLite 核心 `withTx(...)` 写事务**外部**运行，防止外部网络抖动锁死 SQLite `WAL` 写锁或导致本地台账回滚。
- 所有外发 HTTP `fetch()` 或子进程调用请务必透传 `signal: ctx.abortSignal`，确保超时熔断后及时释放连接。
- 若插件自行操作辅助 SQLite 数据库，SQL 字符串字面量必须统一使用**单引号 `'...'`**（例如 `'developing'`，严禁使用双引号 `"developing"`），以保证 `node:sqlite`（`SQLITE_DQS=0`）兼容。

### 6.3 敏感凭据与脱敏最佳实践

1. **零硬编码密钥**：严禁在 `index.mjs` 或 `~/.navmark/config.json` 中硬编码明文 API Key、Cookie 或 Webhook 签名密钥；请统一从环境变量 `process.env.*` 或 `~/.navmark/secrets/` 下的 `0600` 权限文件读取。
2. **注册动态脱敏探针**：若对接系统的私有 Token 不属于常见的 `sk-` / `ghp_` / `xoxb-` 前缀，请在 `securityPolicy.collectLiveSecrets` 中返回该密钥字面量（长度 `>= 8`），NavMark 双通道脱敏器会在事件落盘、外发大模型及工单回写前自动将其替换为 `<REDACTED>`。
3. **上线前执行合规自检**：挂载插件前请执行 `navmark plugins check <插件目录>`，提前在隔离沙箱中验证清单字段、必需方法签名与干跑探针。
