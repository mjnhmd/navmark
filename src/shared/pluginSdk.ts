/**
 * NavMark Unified Plugin SDK (`navmark/plugin-sdk`).
 *
 * Pure server-side TypeScript / ESM contracts with schema-driven Web UI slots
 * (zero custom React compilation required by plugins) and strict fault-isolated boundaries.
 */

import type { SecretLiteralProbe } from './redactor.js';
import type {
  AgentSessionOrigin,
  AgentSessionRole,
  AutomationEvidence,
  EvalDifficultyTier,
  EvalDimensionEntry,
  EvalMemoryAssetKind,
  EvalMemoryMountMode,
  EvalMemoryVerdict,
  EvalReviewFindingItem,
  EvalSnapshotMode,
  ExternalOriginThread,
  ExternalTrackerLink,
  ForensicBriefPayload,
  HarvestedCommandRun,
  InboxChannelType,
  InboxEventKind,
  InboxEventRecord,
  InboxHandlingStatus,
  InboxSignalRecord,
  Item,
  ItemDetail,
  ItemStatus,
  LaunchResult,
  LocalizedText,
  NegativeSample,
  NegativeSampleModule,
  NegativeSampleSourceKind,
  OutboxCategory,
  OutboxMessageRecord,
  OutboxTier,
  ReviewFindingEntry,
  ReviewVerdict,
  RuntimeQuotaSummary,
  SchemaKeyFact,
  SessionEvalSignalCounters,
  SignalCoverageState,
  TrajectoryDetour,
  TuningCategory,
  WorkspaceRunmark,
} from './types.js';

export type {
  EvalReviewFindingItem,
  EvalSnapshotMode,
  OutboxCategory,
  OutboxMessageRecord,
  OutboxTier,
  SessionEvalSignalCounters,
  SignalCoverageState,
} from './types.js';

// ============================================================================
// 1. Plugin Context & Read-Only Cross-Adapter Bridges
// ============================================================================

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

// ============================================================================
// 2. Inbox Source Adapter (Webhooks, GitHub Issues, Enterprise IM)
// ============================================================================

export interface NormalizedInboxEventInput {
  externalEventId: string;
  aliases?: string[];
  channelId?: string | null;
  channelType?: InboxChannelType;
  channelName?: string;
  sender?: string;
  title: string;
  kind?: InboxEventKind;
  handlingStatus?: InboxHandlingStatus;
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
  origin: AgentSessionOrigin;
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

// ============================================================================
// 3. Issue Tracker Adapter (GitHub Issues, Linear, GitLab, Jira)
// ============================================================================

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
  comments?: Array<{
    id: string;
    author: string;
    body: string;
    createdAt: string;
  }>;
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

// ============================================================================
// 4. Agent Runtime Plugin SPI (Host-Driven State Machine + External Control Plane)
// ============================================================================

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
  /** Target base branch to branch from (e.g. `main`/`master` or an item-bound branch). */
  baseBranch?: string | null;
  /** Real main `.git` metadata directory when running inside a linked git worktree. */
  gitCommonDir?: string | null;
  runContextDir: string;
  gitHooksDir: string;
  missionPrompt: string;
  readOnly: boolean;
  /** Physically disable all file/shell tools (e.g. drifted blind evaluation). */
  disableTools?: boolean;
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
  /** Actual base branch used when an external runtime creates its own worktree (including fallback). */
  effectiveBaseBranch?: string | null;
}

export interface ExternalSessionTurnUsage {
  turnNumber: number;
  model?: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  totalTokens?: number;
  estimated?: boolean;
}

export interface ExternalHarvestSubmission {
  runtimePlugin: string;
  mainSessionId: string;
  childSessionIds?: string[];
  forensicSessionId?: string | null;
  forensicBrief?: ForensicBriefPayload | null;
  reviewSessionId?: string | null;
  reviewVerdict?: ReviewVerdict | null;
  reviewFindings?: ReviewFindingEntry[];
  commandsRan?: HarvestedCommandRun[];
  detours?: TrajectoryDetour[];
  onDemandReadRuleIds?: number[];
  injectedTopicIds?: number[];
  turnUsages?: ExternalSessionTurnUsage[];
  harvestSource?: 'structured_schema' | 'mcp_callback' | 'hook_events' | 'fenced_legacy' | 'deterministic';
  externalUpdatedAt?: string | null;
  signals?: SessionEvalSignalCounters;
  signalCoverage?: Partial<Record<keyof SessionEvalSignalCounters, SignalCoverageState>>;
}

export interface ExternalSessionUpsertInput {
  sessionId: string;
  parentSessionId?: string | null;
  sessionRole?: AgentSessionRole;
  origin?: AgentSessionOrigin;
  projectKey?: string | null;
  cwd: string;
  worktreePath?: string | null;
  branch?: string | null;
  itemId?: string | null;
  inboxEventRef?: string | null;
  title: string;
  status: string;
  provider?: string | null;
  model?: string | null;
  link?: string | null;
  settled?: boolean;
  turnCount?: number;
  pendingRequestCount?: number;
  lastUserMessage?: string | null;
  lastAssistantMessage?: string | null;
  preRunmark?: WorkspaceRunmark | null;
  externalCreatedAt?: string | null;
  externalUpdatedAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ListRecentSessionsRequest {
  projectKey?: string | null;
  /** Target local repository paths (main repo + related repos) used to narrow live session lookups. */
  projectPaths?: readonly string[];
  /** Lookback window in hours for recently updated settled/idle sessions (active sessions are always included). */
  lookbackHours?: number;
  /** Maximum number of recent sessions to fetch in detail (including latest reply/summary). */
  limit?: number;
}

export interface RuntimeRecentSessionSnapshot {
  sessionId: string;
  parentSessionId?: string | null;
  sessionRole?: AgentSessionRole;
  origin?: AgentSessionOrigin;
  projectKey?: string | null;
  cwd?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  itemId?: string | null;
  title: string;
  status: string;
  lastUserMessage?: string | null;
  lastAssistantMessage?: string | null;
  updatedAt?: string | null;
}

export interface RuntimeContext extends PluginContext {}

export interface RuntimeSyncContext extends RuntimeContext {
  upsertExternalSession(input: ExternalSessionUpsertInput): void;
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
  /** Optional live read-only query of active and recently updated sessions (including latest reply) for pre-dispatch deduplication. */
  listRecentSessions?(
    req: ListRecentSessionsRequest,
    ctx: RuntimeContext,
  ): Promise<RuntimeRecentSessionSnapshot[]>;
  syncExternalSessions?(
    ctx: RuntimeSyncContext,
  ): Promise<{ seen: number; updated: number; warnings: string[] }>;
}

// ============================================================================
// 5. Local Session History Adapter SPI
// ============================================================================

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
  /**
   * O(1) raw byte-line pre-filter executed BEFORE string decoding / JSON.parse.
   * Returning true drops giant state blobs (`world_state`, `api-request-blob`, etc.) in place.
   */
  shouldSkipRawLine(headAscii: string, byteLength: number): boolean;
  parseLine(record: Record<string, unknown>, meta: SessionMetaAccumulator): NormalizedHistoryEntry[];
  /** Fallback sessionId derivation from file path when JSONL lines omit it. */
  sessionIdFromPath?(filePath: string): string | null;
}

// ============================================================================
// 6. Reranker, Brief Extractor, Lifecycle Policy, Project Classifier & Security
// ============================================================================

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

export interface LifecyclePolicyDecision {
  itemId: string;
  proposedStatus: ItemStatus;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  latestProgress?: string;
  signalSources: string[];
  evidence: AutomationEvidence[];
}

export interface LifecyclePolicyAdapter {
  readonly id: string;
  /** Optional deterministic transitions evaluated before/without Brain LLM. */
  evaluateDeterministic?(
    ctx: PluginContext,
    params: {
      openItems: Item[];
      gitSignals: GitProjectSignal[];
      inboxSignals: InboxSignalRecord[];
    },
  ): Promise<LifecyclePolicyDecision[]> | LifecyclePolicyDecision[];
  /** Domain-specific release criteria prompt block injected when Brain LLM is enabled. */
  buildPromptRules?(ctx: PluginContext): string;
}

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
  /** Optional domain-specific multi-repo routing boundaries injected into inbox triage prompts. */
  buildRoutingHints?(ctx: PluginContext): string;
  cleanAssistantSnippet?(rawSnippet: string): string;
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

export interface DocProviderDescriptor {
  readonly id: string;
  readonly label: LocalizedText;
  matchUrl(url: URL): boolean;
}

export interface LaunchTargetDescriptor {
  readonly id: string;
  readonly label: LocalizedText;
  readonly hint: LocalizedText;
  /**
   * Whether launching this target requires a linked project and local checkout path.
   * Defaults to `true`. Set to `false` for targets (such as a multi-project desktop app)
   * that can be opened even when an item has no linked project; `projectKey` and `cwd`
   * are passed as `''` when unavailable.
   */
  readonly requiresCheckout?: boolean;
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
    assetKind: EvalMemoryAssetKind;
    assetId: string;
    mountMode: EvalMemoryMountMode;
    codeRefFresh: boolean | null;
    summary: string;
  }>;
}

export interface EvalJudgementSubmission {
  judgeModel: string;
  judgeFamily?: string;
  proposedDifficulty: EvalDifficultyTier;
  summary?: string;
  dimensions: Array<Omit<EvalDimensionEntry, 'effectiveScore'>>;
  findings: Array<Omit<EvalReviewFindingItem, 'userVerdict'>>;
  memoryVerdicts?: Array<{
    assetKind: EvalMemoryAssetKind;
    assetId: string;
    verdict: Exclude<EvalMemoryVerdict, 'pending'>;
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

// ============================================================================
// 6b. Self-Healing & Self-Learning Policy Adapter (Open & Private Plugins)
// ============================================================================

export type LearningPromptModule = 'inbox' | 'board' | 'agent_execution' | 'experience';

export interface LearningConsolidationRule {
  /** Unique rule id within the adapter (used for deterministic tuning_note slug). */
  readonly id: string;
  /** Source `negative_sample.module` to cluster. */
  readonly module: NegativeSampleModule;
  /** Optional `negative_sample.source_kind` whitelist. */
  readonly sourceKinds?: readonly NegativeSampleSourceKind[];
  /** Optional substring or RegExp filter matched against `aiWrongAction`, `humanRightAction`, and `counterExample`. */
  readonly matchPattern?: string | RegExp;
  /** Minimum active samples in a cluster before consolidating (default: 2). */
  readonly minClusterSize?: number;
  /** Allow immediate consolidation on 1 sample when `contextSnapshot.evidenceVerified === true`. */
  readonly immediateOnVerifiedEvidence?: boolean;
  /** Synthesized `tuning_note.category`. */
  readonly targetCategory: TuningCategory;
  /** Target prompt module (`inbox` | `board` | `agent_execution` | `experience` | `general`). */
  readonly targetModule: string;
  /** Priority of synthesized `tuning_note` (default: 'normal'). */
  readonly priority?: 'high' | 'normal' | 'low';
  /** Inject synthesized policy into AI prompts automatically (default: true). */
  readonly injectToAi?: boolean;
  /** Optional custom formatter turning a matched cluster into a concrete tuning policy. */
  formatPolicy?(cluster: {
    aiWrongAction: string;
    humanRightAction: string;
    samples: readonly NegativeSample[];
  }): { title: string; policyAnswer: string; contextText?: string } | null;
}

export interface ExecutionLearningContext {
  readonly runId: string;
  readonly stage: 'forensic' | 'edit' | 'post_review';
  readonly origin: 'navmark_auto' | 'navmark_manual';
  readonly item: Item | null;
  readonly inboxEventId: string | null;
  readonly projectKey: string;
  readonly repoRoot: string;
  readonly baseBranch: string | null;
  readonly sessionId: string;
  readonly summary: string;
  readonly rawLastMessage: string;
  readonly changedFiles: readonly string[];
  readonly reviewVerdict: ReviewVerdict | null;
  readonly reviewFindings: readonly ReviewFindingEntry[];
  readonly wrongRepository: {
    detected: boolean;
    suggestedProjectKey: string | null;
    reason: string;
  } | null;
  readonly rerouteDepth: number;
  readonly registeredProjects: ReadonlyArray<{
    projectKey: string;
    repo: string;
    displayName: string;
    alias: string | null;
    hasLocalCheckout: boolean;
  }>;
}

export type SelfHealAction =
  | {
      kind: 'reroute_project';
      targetProjectKey: string;
      reason: string;
      baseBranch?: string | null;
      /** Default true; Host enforces hard loop cap (max 1 auto-reroute). */
      autoRedispatch?: boolean;
      /** Default false for plugin-inferred reroutes (requires cluster confirmation); set true only when backed by verified structural/file evidence. */
      evidenceVerified?: boolean;
    }
  | {
      kind: 'retry_with_directive';
      directive: string;
      reason: string;
    }
  | {
      kind: 'mark_item_blocked';
      blockedReason: string;
      reason: string;
    }
  | {
      kind: 'record_learning_only';
      reason: string;
    };

export interface LearnedSampleDraft {
  module: NegativeSampleModule;
  projectKey?: string | null;
  sourceKind?: NegativeSampleSourceKind;
  sourceRef?: string;
  aiWrongAction: string;
  humanRightAction: string;
  counterExample: string;
  userTag?: string | null;
  evidenceVerified?: boolean;
  contextSnapshot?: Record<string, unknown>;
}

export interface LearnedPolicyDraft {
  slug: string;
  category: TuningCategory;
  module: string;
  priority?: 'high' | 'normal' | 'low';
  title: string;
  contextText: string;
  policyAnswer: string;
  injectToAi?: boolean;
}

export interface ExecutionLearningDecision {
  readonly ruleId: string;
  readonly healAction?: SelfHealAction | null;
  readonly samples?: readonly LearnedSampleDraft[];
  readonly policies?: readonly LearnedPolicyDraft[];
  readonly reason: string;
}

export interface LearningPatrolFinding {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'critical';
  readonly title: string;
  readonly detail: string;
  readonly samples?: readonly LearnedSampleDraft[];
  readonly policies?: readonly LearnedPolicyDraft[];
}

export interface LearningPolicyAdapter {
  readonly id: string;
  readonly label?: LocalizedText;
  /** Declarative rules controlling how negative samples consolidate into persistent tuning policies. */
  readonly consolidationRules?: readonly LearningConsolidationRule[];
  /** Inject domain-specific or learned prompt guidance into `inbox`, `board`, `agent_execution`, or `experience`. */
  buildPromptGuidance?(
    ctx: PluginContext,
    params: { module: LearningPromptModule; projectKey?: string | null },
  ): Promise<string | null> | string | null;
  /** Evaluate a completed stage / review outcome and emit host-guarded self-heal & learning decisions. */
  evaluateExecution?(
    ctx: PluginContext,
    input: ExecutionLearningContext,
  ): Promise<ExecutionLearningDecision | ExecutionLearningDecision[] | null> | ExecutionLearningDecision | ExecutionLearningDecision[] | null;
  /** Optional periodic self-heal & learning patrol hook executed during `runSelfHealPatrol`. */
  runPatrol?(
    ctx: PluginContext,
    params: { dryRun: boolean },
  ): Promise<LearningPatrolFinding[]> | LearningPatrolFinding[];
}

export interface OutboxSinkAdapter {
  readonly id: string;
  readonly displayName?: LocalizedText;
  /** Outbox tiers handled by this sink (defaults to `['L2']` when omitted). */
  readonly tiers?: readonly OutboxTier[];
  /** Deliver a dispatched Outbox message outside core DB transactions. */
  deliver(ctx: PluginContext, message: OutboxMessageRecord): Promise<void> | void;
}

// ============================================================================
// 7. Top-Level NavMarkPlugin Manifest & Factory Helper
// ============================================================================

export interface NavMarkPlugin {
  readonly id: string;
  readonly version: string;
  readonly displayName: LocalizedText;

  inboxSources?: InboxSourceAdapter[];
  issueTrackers?: IssueTrackerAdapter[];
  agentRuntimes?: AgentRuntimePlugin[];
  historyAdapters?: HistoryAdapter[];
  sessionEvaluators?: SessionEvaluatorAdapter[];
  learningPolicies?: LearningPolicyAdapter[];
  outboxSinks?: OutboxSinkAdapter[];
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
export function defineNavMarkPlugin<TConfig = Record<string, unknown>>(
  pluginOrFactory: NavMarkPlugin | NavMarkPluginFactory<TConfig>,
): NavMarkPlugin | NavMarkPluginFactory<TConfig> {
  return pluginOrFactory;
}
