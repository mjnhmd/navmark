/**
 * Single typed HTTP client for NavMark Web Workbench 2.0.
 * All UI data flows strictly through same-origin `/api/*` endpoints with zero hardcoded mock fixtures.
 *
 * Three distinct failure classes are surfaced to callers:
 * - `ApiError`: explicit server rejection (including HTTP 409 optimistic version conflicts)
 * - `TimeoutError`: request timed out; outcome uncertain
 * - `NetworkError`: unable to connect to the local NavMark daemon
 */

import type {
  ActivityGroup,
  AgentSessionOrigin,
  AgentSessionRecord,
  AgentSessionRole,
  AttestationTier,
  Attribution,
  AutomationEvidence,
  BugOrigin,
  BugOriginKind,
  BuiltinLaunchTarget,
  CombinedQuotaSummary,
  CommitRecord,
  DeliveryEntry,
  DispatchFailureInfo,
  DualTokenSummary,
  EvalCandidateSnapshot,
  EvalDifficultyTier,
  EvalDimensionAdjustment,
  EvalDimensionEntry,
  EvalDimensionKey,
  EvalJudgeConfig,
  EvalJudgeRunSummary,
  EvalLeaderboardHardRow,
  EvalLeaderboardJudgeRow,
  EvalLeaderboardRoutineRow,
  EvalLeaderboardSummary,
  EvalMemoryAssetKind,
  EvalMemoryContrastBucket,
  EvalMemoryGovernanceItem,
  EvalMemoryVerdict,
  EvalModelFamily,
  EvalReviewFindingItem,
  EvalSessionHealthSummary,
  EvalSessionSummary,
  EvalSessionSummaryDifficultyGroup,
  EvalSessionSummaryFilter,
  EvalSessionSummaryResponse,
  EvalSnapshotMode,
  EvalTaskKind,
  EvalVerificationTier,
  SignalCoverageState,
  EvidenceRef,
  EvolutionPulse24h,
  EvolutionPulseStepSummary,
  EvolutionScorecard,
  ExternalOriginImage,
  ExternalOriginMessage,
  ExternalOriginThread,
  ExternalTrackerLink,
  ForensicBriefPayload,
  GitCommitDetail,
  GitHistoryPage,
  HarvestedCommandRun,
  HumanOutcome,
  InboxChannelType,
  InboxEventKind,
  InboxEventRecord,
  InboxHandlingStatus,
  InboxSignalRecord,
  InstallationEvalConfig,
  Item,
  ItemBranchLink,
  ItemCopyResult,
  ItemDetail,
  ItemDetectedBranch,
  ItemDocProvider,
  ItemDocRef,
  ItemHistoryLink,
  ItemKeyFact,
  ItemKind,
  ItemPlainBrief,
  ItemProjectLink,
  ItemRelation,
  ItemRelationKind,
  ItemRelationView,
  ItemStatus,
  ItemVerificationCheck,
  LaunchResult,
  LaunchTarget,
  LifecycleProposalState,
  LifecycleProposalView,
  LocaleCode,
  LocalizedText,
  ManagedWorktreeRecord,
  ManagedWorktreeStatus,
  NegativeSample,
  NegativeSampleModule,
  NegativeSampleSourceKind,
  ProjectBranchSummary,
  ProjectRelation,
  ProjectRuleBrief,
  ProjectSummary,
  ReviewFindingEntry,
  ReviewVerdict,
  RevisionEntry,
  RootCause,
  Rule,
  RuleConfidence,
  RuleDimension,
  RuleEvaluation,
  RuleMountTier,
  RulePropagation,
  RunmarkStalenessExplanation,
  RuntimeQuotaSummary,
  SchemaKeyFact,
  SearchHit,
  SessionEvalDetail,
  SessionEvalRecord,
  SessionEvalReviewRecord,
  SessionHarvest,
  SessionMemoryEvalRecord,
  TrustedCommandKind,
  TrustedCommandSpec,
  UniverseAttribution,
  UniverseData,
  WorkbenchGroup,
  WorkstreamGroupingBasis,
  WorkstreamMemberView,
  WorkstreamView,
  WorktreeQuotaSummary,
} from '../../src/shared/types';
import type {
  RuntimeCapabilities as AgentRuntimeCapabilities,
  TrackerCommentHistoryEntry,
  TrackerCommentPreview as TrackerCommentSyncResult,
} from '../../src/shared/pluginSdk';
import { pickText, tGlobal } from './i18n';

// Browser-safe domain contract projections (avoids pulling Node-only `src/domain/*` modules into Vite/web tsconfig)

export type WorktreeMode = 'auto' | 'always' | 'never';

export interface WorktreePolicy {
  maxPerRepo: number;
  maxGlobal: number;
  staleDays: number;
  autoCleanCleanFinished: boolean;
}

export type AutomationStepStage = 'fetch' | 'analyze' | 'decide' | 'dispatch' | 'undo' | 'guard';
export type TuningCategory =
  | 'decision_blocker'
  | 'workbench_issue'
  | 'improvement'
  | 'release_rule'
  | 'worktree_policy'
  | 'triage_rule'
  | 'lifecycle_rule'
  | 'project_mapping'
  | 'noise_filter'
  | 'prompt_hint';
export type TuningPriority = 'high' | 'normal' | 'medium' | 'low';
export type TuningStatus = 'open' | 'answered' | 'applied' | 'dismissed';

export interface AutomationRunRecord {
  id: string;
  module: string;
  triggerSource: string;
  title: string;
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'circuit_broken';
  summary: string | null;
  fetchedCount: number;
  decidedCount: number;
  dispatchedCount: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  errorText: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface AutomationStepRecord {
  id: number;
  runId: string | null;
  stage: AutomationStepStage;
  module: string;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  title: string;
  reason: string | null;
  inputSummary: string | null;
  outputJson: unknown;
  evidence: AutomationEvidence[];
  canUndo: boolean;
  undoneAt: string | null;
  undoneReason: string | null;
  model: string | null;
  totalTokens: number;
  durationMs: number | null;
  status: 'ok' | 'skipped' | 'warning' | 'failed';
  createdAt: string;
}

export interface TuningNoteRecord {
  id: number;
  slug: string | null;
  category: TuningCategory;
  module: string;
  priority: TuningPriority;
  title: string;
  contextText: string;
  question: string;
  suggestedOptions: string[];
  evidence: AutomationEvidence[];
  status: TuningStatus;
  userAnswer: string | null;
  injectToAi: boolean;
  answeredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BoardEvolutionResult {
  runId: string;
  gitProjectsScanned: number;
  inboxSignalsScanned: number;
  autoAppliedTransitions: Array<{
    itemId: string;
    from: ItemStatus;
    to: ItemStatus;
    reason: string;
    stepId: number | null;
  }>;
  pendingProposalsCreated: number;
  workstreamsCount: number;
  distilledRootCauses: number;
  budgetExceeded: boolean;
  summary: string;
}

export interface InboxTriageBatchResult {
  runId: string;
  scanned: number;
  promoted: Item[];
  linkedDuplicates: number;
  ignored: number;
  resolved?: number;
  dispatched?: number;
  budgetExceeded: boolean;
}

export type InstallationScanMode = 'local' | 'upload-only';
export type InstallationAiMode = 'disabled' | 'openai-compatible';

export interface InstallationAi {
  mode: InstallationAiMode;
  provider?: string;
  baseUrl?: string;
  model?: string;
  tokenFile?: string;
}

export interface InstallationSchedule {
  enabled: boolean;
  time: string;
  timezone: string;
}

export interface InstallationServer {
  host: string;
  port: number;
  authTokenFile?: string;
  uploadTokenFile?: string;
}

export interface InstallationPluginEntry {
  package: string;
  options?: Record<string, unknown>;
}

export interface InstallationConfig {
  version: number;
  locale: LocaleCode;
  scanMode: InstallationScanMode;
  projectRoots: string[];
  dataDir: string;
  dbPath: string;
  historyDbPath: string;
  exportDir: string;
  agents: string[];
  defaultRuntime?: string;
  plugins: InstallationPluginEntry[];
  ai: InstallationAi;
  schedule: InstallationSchedule;
  server: InstallationServer;
  localDeviceId?: string;
  updatedAt: string;
}

export interface InstallationView {
  initialized: boolean;
  home: string;
  configPath: string;
  config: InstallationConfig | null;
}

export type KnowledgeCategory = 'rule' | 'feature' | 'design' | 'agent' | 'vendor' | 'other';

export interface KnowledgeChunk {
  id: number;
  sourceId: number;
  projectKey: string | null;
  path: string;
  heading: string;
  ordinal: number;
  snippet: string;
  matchedTokens: number;
  state: string;
  sourceVersion: string | null;
  observedAt: string;
  body?: string;
  context?: string;
}

export interface KnowledgeSourceSummary {
  sourceId: number;
  projectKey: string | null;
  path: string;
  state: string;
  sourceVersion: string | null;
  observedAt: string;
  byteSize: number | null;
  chunkCount: number;
  headings: string[];
  hasBody: boolean;
  category: KnowledgeCategory;
}

export interface KnowledgeReadResult {
  sourceId: number;
  projectKey: string | null;
  path: string;
  sourceVersion: string | null;
  text: string;
  truncated: boolean;
  nextOffset: number | null;
}

export type EvidenceRole = 'current' | 'proposal' | 'history';
export type TopicVerification = 'unverified' | 'verified' | 'conflicted';

export interface TopicEvidence {
  sourceId: number;
  ordinal: number;
  role: EvidenceRole;
  note?: string;
  path: string;
  heading: string;
  chunkDigest: string;
  fresh: boolean;
}

export interface TopicView {
  id: number;
  projectKey: string;
  topicKey: string;
  title: string;
  summary: string | null;
  verification: TopicVerification;
  conflictNote: string | null;
  promptVersion: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  evidenceCount: number;
  staleEvidence: number;
  newEvidence: number;
  codeRefs: number;
  staleCode: number;
  summaryStale: boolean;
  needsCompile: boolean;
  updatedAt: string;
}

export interface ProjectKnowledgeNav {
  projectKey: string;
  topics: TopicView[];
  unmappedSourcesCount: number;
}

export interface TopicSearchHit {
  topicId: number;
  projectKey: string;
  topicKey: string;
  title: string;
  snippet: string;
  freshness: 'fresh' | 'stale' | 'uncompiled';
  verification: TopicVerification;
  conflictNote: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  promptVersion: string | null;
  evidenceGaps: string[];
  sourceRefs: Array<{
    sourceId: number;
    ordinal: number;
    role: EvidenceRole;
    path: string;
    heading: string;
    fresh: boolean;
  }>;
  sourceRefsTruncated: boolean;
  codeRefs: number;
  staleCodeRefs: number;
  codeReferences: Array<{
    projectKey: string;
    checkoutId: number;
    path: string;
    line: number;
    commitSha: string | null;
  }>;
  codeReferencesTruncated: boolean;
  truncated: boolean;
}

export interface KnowledgeSearchResult {
  query: string;
  tokens: string[];
  hits: KnowledgeChunk[];
  topicHits: TopicSearchHit[];
  scanned: number;
  staleSkipped: number;
  expanded: boolean;
  reranked?: boolean;
  rerankModel?: string;
  rerankError?: string;
  metricsRecorded?: boolean;
}

export interface KnowledgeRun {
  id: string;
  actor: string;
  status: 'running' | 'succeeded' | 'partial' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
}

export interface KnowledgeMetrics {
  window: { days: number; since: string };
  queries: {
    total: number;
    empty: number;
    emptyRate: number;
    p50: number;
    p95: number;
    mocked: number;
    topQueries: Array<{ query: string; count: number; empty: number }>;
    topEmpty: Array<{ query: string; count: number }>;
  };
  topics: {
    total: number;
    compiled: number;
    stale: number;
    verified: number;
    conflicted: number;
    unverified: number;
    zeroCodeRefs: number;
    feedbackUp: number;
    feedbackDown: number;
    hit: number;
    neverHit: number;
    topHit: Array<{ topicId: number; title: string; hits: number }>;
  };
  compile: {
    attempts: number;
    failed: number;
    failureRate: number;
    byReason: Array<{ reason: string; count: number }>;
    recentFailures: Array<{ topicId: number; error: string; at: string }>;
  };
  usage: {
    sourceReads: number;
    topicReads: number;
    citedSources: number;
    itemEvidenceLinks: number;
  };
  runs: KnowledgeRun[];
  byProject: Array<{ projectKey: string; queries: number; emptyRate: number }>;
}

export type MaintenanceStatus = 'running' | 'succeeded' | 'partial' | 'failed';

export interface MaintenanceRun {
  id: string;
  trigger: 'schedule' | 'manual';
  status: MaintenanceStatus;
  phase: string;
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
  counts: Record<string, number>;
  leaseOwner: string | null;
  fencingToken: number | null;
}

export interface MaintenanceState {
  time: string;
  timezone: string;
  nextRunAt: string;
  runningId: string | null;
  lockAt: string | null;
  leaseOwner: string | null;
  heartbeatAt: string | null;
  fencingToken: number;
  failureCount: number;
}

export type SelfHealIssueSeverity = 'info' | 'warning' | 'critical';
export type SelfHealIssueAction =
  | 'auto_fixed'
  | 'escalated_cooldown'
  | 'escalated_fallback_note'
  | 'detected_only';

export interface SelfHealIssueReport {
  code: string;
  tier: 1 | 2;
  severity: SelfHealIssueSeverity;
  title: string;
  detail: string;
  action: SelfHealIssueAction;
  fixedCount?: number;
  signature?: string;
  noteId?: number | null;
}

export interface SelfHealReport {
  runId: string;
  trigger: 'schedule' | 'maintenance' | 'manual' | 'startup';
  startedAt: string;
  finishedAt: string;
  status: 'healthy' | 'repaired' | 'escalated' | 'partial';
  summary: string;
  detectedCount: number;
  autoFixedCount: number;
  escalatedCount: number;
  cooldownSkippedCount: number;
  issues: SelfHealIssueReport[];
}

export interface SystemCapability {
  state: 'ready' | 'attention' | 'disabled' | 'unknown';
  label: string;
  detail: string;
}

export interface AiKeyMetadata {
  hasKey: boolean;
  source: 'managed_file' | 'custom_file' | 'env' | 'none';
  envVarName?: string;
  maskedPreview?: string;
}

export interface AgentConnectorStatus {
  id: 'claude-code' | 'codex' | 'gemini-cli' | 'antigravity' | 'cursor' | 'windsurf';
  label: string;
  detectedOnMachine: boolean;
  connected: boolean;
  configPaths: string[];
  mcpWired: boolean;
  hooksWired: boolean;
  hooksSupported: boolean;
  installChannel?: 'native_plugin' | 'direct_config' | 'both' | 'none';
  nativePluginHealthy?: boolean;
  nativePluginReason?: string;
  mechanism: LocalizedText;
}

export interface WorkspaceRootSummary {
  path: string;
  displayPath: string;
  exists: boolean;
  indexedRepoCount: number;
  diskRepoCount: number;
}

export interface SuggestedWorkspaceRoot {
  name: string;
  path: string;
  displayPath: string;
  isGitRepo: boolean;
  childGitRepoCount: number;
}

export interface AutopilotRuntimeMeta {
  navmarkHome: string;
  agentHome: string;
  cliEntryPath: string;
  nodeExecutable: string;
  isCustomNavmarkHome: boolean;
  isCustomAgentHome: boolean;
  pluginSdkPath?: string | null;
  pluginSpecPath?: string | null;
  pluginSpecZhPath?: string | null;
}

export interface DirectoryBreadcrumb {
  label: string;
  path: string;
}

export interface DirectoryBrowserEntry {
  name: string;
  path: string;
  displayPath: string;
  isGitRepo: boolean;
  childGitRepoCount: number;
  alreadyAdded: boolean;
  isSymlink: boolean;
}

export interface DirectoryBrowserResponse {
  path: string;
  displayPath: string;
  parentPath: string | null;
  exists: boolean;
  readable: boolean;
  isGitRepo: boolean;
  childGitRepoCount: number;
  alreadyAdded: boolean;
  breadcrumbs: DirectoryBreadcrumb[];
  entries: DirectoryBrowserEntry[];
  suggestedRoots: SuggestedWorkspaceRoot[];
  warning?: string;
}

export interface LocalAiProbeResult {
  localOllamaDetected: boolean;
  ollamaBaseUrl: string;
  ollamaModels: string[];
  lmStudioDetected: boolean;
  lmStudioBaseUrl: string;
  lmStudioModels: string[];
}

export interface AiTestDraftResult {
  ok: boolean;
  model: string;
  text: string;
  latencyMs: number;
  error?: string;
  hint?: string;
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

export interface WorkflowSessionBrief {
  sessionId: string;
  sessionRole?: string;
  runtimePlugin?: string;
  origin?: string;
  title: string;
  status: string;
  model?: string | null;
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  projectKey: string | null;
  repoName: string;
  itemId: string | null;
  settled?: boolean;
  changedFileCount?: number;
  lastAssistantSnippet: string | null;
  updatedAt: string;
}

export interface WorkflowDirtyWorkspace {
  cwd: string;
  projectKey: string | null;
  repoName: string;
  branch: string | null;
  dirtyCount: number;
  sampleFiles: string[];
  relatedItemIds: string[];
}

export interface WorkflowHarvestBrief {
  sessionId: string;
  reviewVerdict: ReviewVerdict | null;
  reviewFindingsCount: number;
  mustFixOpenCount: number;
  reworkCommitsCount: number;
  commitShasCount: number;
  changedFileCount: number;
  humanOutcome: HumanOutcome;
  whyStale: string | null;
}

export interface WorkflowPipelineItem {
  id: string;
  kind: ItemKind;
  title: string;
  status: ItemStatus;
  version: number;
  priority: number;
  blockedReason: string | null;
  projectKey: string | null;
  projectKeys: string[];
  projectLabel: string;
  groupId: string;
  groupLabel: LocalizedText;
  latestProgress: string | null;
  nextStep: string | null;
  trackerKey: string | null;
  updatedAt: string;
  activeBranch: string | null;
  workstreamId: string | null;
  workstreamTitle: string | null;
  agentSession: WorkflowSessionBrief | null;
  harvestSummary: WorkflowHarvestBrief | null;
  triggeredRulesCount: number;
  dirtyCount: number;
  dirtyBranch: string | null;
}

export interface WorkflowFocusItem {
  id: string;
  kind: ItemKind;
  title: string;
  status: ItemStatus;
  blockedReason: string | null;
  nextStep: string | null;
  verificationPassed: number;
  verificationTotal: number;
  projectKey: string | null;
}

export interface WorkflowSummary {
  blockedCount: number;
  pendingVerifyCount: number;
  developingCount: number;
  recentReleasedCount: number;
  pendingInboxCount: number;
  focusItem: WorkflowFocusItem | null;
  evolutionPulse24h: EvolutionPulse24h;
  runtimeQuota: RuntimeQuotaSummary | null;
  worktreeQuota: WorktreeQuotaSummary;
  dualTokens: DualTokenSummary;
  pipeline: {
    developing: WorkflowPipelineItem[];
    pending_test: WorkflowPipelineItem[];
    testing: WorkflowPipelineItem[];
    pending_release: WorkflowPipelineItem[];
  };
  activeNowItemIds: string[];
  standaloneSessions: WorkflowSessionBrief[];
  dirtyWorkspaces: WorkflowDirtyWorkspace[];
  workstreams: WorkstreamView[];
}

export interface ItemWorkbenchCheckoutOption {
  checkoutId: number | null;
  projectKey: string;
  repoName: string;
  path: string;
  branch: string | null;
  kind: string;
  exists: boolean;
}

export interface ItemWorkbenchDetail {
  item: {
    id: string;
    kind: ItemKind;
    title: string;
    description: string;
    status: ItemStatus;
    version: number;
    priority: number;
    blockedReason: string | null;
    latestProgress: string | null;
    nextStep: string | null;
    acceptance: string | null;
    reproductionSteps: string | null;
    trackerType: string | null;
    trackerKey: string | null;
    trackerUrl: string | null;
    projectKeys: string[];
    updatedAt: string;
  };
  checkouts: ItemWorkbenchCheckoutOption[];
  defaultCwd: string | null;
  defaultProjectKey: string | null;
  activeBranch: string | null;
  agentSessions: AgentSessionRecord[];
  activeSession: AgentSessionRecord | null;
  lastDispatchFailure?: DispatchFailureInfo | null;
  harvest: SessionHarvest | null;
  staleness: RunmarkStalenessExplanation | null;
  triggeredRules: RuleEvaluation[];
  verificationChecks: ItemVerificationCheck[];
  worktreePolicy: WorktreePolicy;
  worktreeQuota: WorktreeQuotaSummary;
  runtimeQuota: RuntimeQuotaSummary | null;
  plainBrief: ItemPlainBrief | null;
  trackerBaseUrl: string | null;
  trackerLinks: ExternalTrackerLink[];
  linkedDocs: ItemDocRef[];
  branches: ItemBranchLink[];
  detectedBranches: ItemDetectedBranch[];
  relatedItemsSummary: Array<{
    id: string;
    kind: ItemKind;
    status: ItemStatus;
    title: string;
    blocking?: boolean;
  }>;
  externalOrigins: ExternalOriginThread[];
}

export type AutomationRun = AutomationRunRecord;
export type AutomationStep = AutomationStepRecord;
export type TuningNote = TuningNoteRecord;

export interface AutomationOverview {
  dailyTokenLimit: number;
  dailyAgentTokenLimit: number;
  todayTokensUsed: number;
  circuitBroken: boolean;
  runsToday: number;
  openTuningNotes: number;
  byFeature: Array<{ feature: string; source: string; calls: number; tokens: number }>;
  dualTokens: DualTokenSummary;
}

export interface PluginSummaryView {
  id: string;
  name: LocalizedText;
  version: string;
  source: 'builtin' | 'config';
  status: 'active' | 'error';
  error?: string | null;
  adapters: {
    inboxSources: string[];
    issueTrackers: string[];
    agentRuntimes: string[];
    hasReranker: boolean;
    hasBriefExtractor: boolean;
    hasLifecyclePolicy: boolean;
    launchTargets: string[];
  };
}

export interface RuntimeDescriptorView {
  id: string;
  pluginId: string;
  displayName: LocalizedText;
  capabilities?: AgentRuntimeCapabilities;
}

export interface InboxSourceSummaryView {
  id: string;
  pluginId: string;
  label: LocalizedText;
  supportsWebhook?: boolean;
  supportsPoll?: boolean;
  supportsAssetProxy?: boolean;
  lastPolledAt?: string | null;
  lastSignalAt?: string | null;
  counts?: InboxCounts;
}

export interface IssueTrackerSummaryView {
  id: string;
  pluginId: string;
  label: LocalizedText;
}

export interface PluginsOverviewResponse {
  plugins: PluginSummaryView[];
  runtimes: RuntimeDescriptorView[];
  inboxSources: InboxSourceSummaryView[];
  issueTrackers: IssueTrackerSummaryView[];
}

export interface BootstrapResponse {
  brand: string;
  defaultPort: number;
  locale: LocaleCode;
  local: boolean;
  defaultRuntime: string;
  launchTargets: Array<{
    id: LaunchTarget;
    label: LocalizedText;
    hint: LocalizedText;
    source: 'builtin' | 'plugin';
  }>;
  plugins: PluginSummaryView[];
  runtimes: RuntimeDescriptorView[];
  inboxSources: InboxSourceSummaryView[];
  issueTrackers: IssueTrackerSummaryView[];
}

export type SystemStatusResponse = SystemStatus & {
  plugins?: PluginSummaryView[];
};

export type {
  ActivityGroup,
  AgentRuntimeCapabilities,
  AgentSessionOrigin,
  AgentSessionRecord,
  AgentSessionRole,
  AttestationTier,
  Attribution,
  AutomationEvidence,
  BugOrigin,
  BugOriginKind,
  BuiltinLaunchTarget,
  CombinedQuotaSummary,
  CommitRecord,
  DeliveryEntry,
  DispatchFailureInfo,
  DualTokenSummary,
  EvalCandidateSnapshot,
  EvalDifficultyTier,
  EvalDimensionAdjustment,
  EvalDimensionEntry,
  EvalDimensionKey,
  EvalJudgeConfig,
  EvalJudgeRunSummary,
  EvalLeaderboardHardRow,
  EvalLeaderboardJudgeRow,
  EvalLeaderboardRoutineRow,
  EvalLeaderboardSummary,
  EvalMemoryAssetKind,
  EvalMemoryContrastBucket,
  EvalMemoryGovernanceItem,
  EvalMemoryVerdict,
  EvalModelFamily,
  EvalReviewFindingItem,
  EvalSessionHealthSummary,
  EvalSessionSummary,
  EvalSessionSummaryDifficultyGroup,
  EvalSessionSummaryFilter,
  EvalSessionSummaryResponse,
  EvalSnapshotMode,
  EvalTaskKind,
  EvalVerificationTier,
  SignalCoverageState,
  EvidenceRef,
  EvolutionPulse24h,
  EvolutionPulseStepSummary,
  EvolutionScorecard,
  ExternalOriginImage,
  ExternalOriginMessage,
  ExternalOriginThread,
  ExternalTrackerLink,
  ForensicBriefPayload,
  GitCommitDetail,
  GitHistoryPage,
  HarvestedCommandRun,
  HumanOutcome,
  InboxChannelType,
  InboxEventKind,
  InboxEventRecord,
  InboxHandlingStatus,
  InboxSignalRecord,
  InstallationEvalConfig,
  Item,
  ItemBranchLink,
  ItemCopyResult,
  ItemDetail,
  ItemDetectedBranch,
  ItemDocProvider,
  ItemDocRef,
  ItemHistoryLink,
  ItemKeyFact,
  ItemKind,
  ItemPlainBrief,
  ItemProjectLink,
  ItemRelation,
  ItemRelationKind,
  ItemRelationView,
  ItemStatus,
  ItemVerificationCheck,
  LaunchResult,
  LaunchTarget,
  LifecycleProposalState,
  LifecycleProposalView,
  LocaleCode,
  LocalizedText,
  ManagedWorktreeRecord,
  ManagedWorktreeStatus,
  NegativeSample,
  NegativeSampleModule,
  NegativeSampleSourceKind,
  ProjectBranchSummary,
  ProjectRelation,
  ProjectRuleBrief,
  ProjectSummary,
  ReviewFindingEntry,
  ReviewVerdict,
  RevisionEntry,
  RootCause,
  Rule,
  RuleConfidence,
  RuleDimension,
  RuleEvaluation,
  RuleMountTier,
  RulePropagation,
  RunmarkStalenessExplanation,
  RuntimeQuotaSummary,
  SchemaKeyFact,
  SearchHit,
  SessionEvalDetail,
  SessionEvalRecord,
  SessionEvalReviewRecord,
  SessionHarvest,
  SessionMemoryEvalRecord,
  TrackerCommentHistoryEntry,
  TrackerCommentSyncResult,
  TrustedCommandKind,
  TrustedCommandSpec,
  UniverseAttribution,
  UniverseData,
  WorkbenchGroup,
  WorkstreamGroupingBasis,
  WorkstreamMemberView,
  WorkstreamView,
  WorktreeQuotaSummary,
};

export interface StatusReport {
  schemaVersion: number;
  dbPath?: string;
  projects: number;
  items: number;
  itemsByStatus?: Record<string, number>;
  collect: Array<{
    targetKind: string;
    targetRef: string;
    state: string;
    error: string | null;
    updatedAt: string;
    lastSuccessAt?: string | null;
  }>;
  summaries: { pending: number; running: number; succeeded: number; failed: number };
  activitiesOpen?: number;
  rulesActive?: number;
  rulesCandidate?: number;
  lastIndexAt: string | null;
  refsObservedAt: string | null;
  note?: string;
}

export interface CreateItemResult {
  item: Item;
  created: boolean;
  reused: boolean;
  idempotentReplay: boolean;
}

export interface CreateItemBody {
  kind: ItemKind;
  title: string;
  description?: string;
  status?: ItemStatus;
  acceptance?: string;
  latestProgress?: string;
  nextStep?: string;
  blockedReason?: string;
  reproductionSteps?: string;
  trackerType?: string;
  trackerKey?: string;
  trackerUrl?: string;
  actor?: string;
}

export interface PatchItemBody {
  title?: string;
  description?: string;
  status?: ItemStatus;
  acceptance?: string | null;
  latestProgress?: string | null;
  nextStep?: string | null;
  blockedReason?: string | null;
  reproductionSteps?: string | null;
  trackerType?: string | null;
  trackerKey?: string | null;
  trackerUrl?: string | null;
  expectVersion?: number;
  priority?: number;
}

export interface SearchResponse {
  query: string;
  hits: SearchHit[];
  emptyHint: string | null;
}

export interface ExperienceResponse {
  rules: Rule[];
  candidates: Rule[];
  rootCauses: RootCause[];
  promptBudget?: {
    maxRules: number;
    maxChars: number;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly currentVersion?: number;
  readonly conflictingFields: string[];
  readonly currentItem?: Item;

  constructor(
    message: string,
    init: {
      status: number;
      code: string;
      currentVersion?: number;
      conflictingFields?: string[];
      currentItem?: Item;
    },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.currentVersion = init.currentVersion;
    this.conflictingFields = init.conflictingFields ?? [];
    this.currentItem = init.currentItem;
  }

  get isVersionConflict(): boolean {
    return this.status === 409 && this.code === 'version_conflict';
  }
}

export class TimeoutError extends Error {
  constructor(message?: string) {
    super(message ?? pickText('Request timed out; outcome pending confirmation', '请求超时，结果待确认'));
    this.name = 'TimeoutError';
  }
}

export class NetworkError extends Error {
  constructor(message?: string) {
    super(message ?? tGlobal('app.disconnected'));
    this.name = 'NetworkError';
  }
}

export const DEFAULT_TIMEOUT_MS = 12_000;

function isItemLike(value: unknown): value is Item {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.status === 'string' &&
    typeof record.version === 'number'
  );
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const init: RequestInit = {
    method,
    signal: controller.signal,
    headers: { Accept: 'application/json', ...headers },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json', ...init.headers };
  }

  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (err) {
    if (timedOut) throw new TimeoutError();
    if (signal?.aborted) throw err;
    throw new NetworkError(
      err instanceof Error
        ? pickText(`Unable to reach local NavMark server: ${err.message}`, `连不上本地 NavMark 服务：${err.message}`)
        : undefined,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const record = (parsed ?? {}) as Record<string, unknown>;
    const message =
      typeof record.message === 'string'
        ? record.message
        : pickText(`Request failed (HTTP ${response.status})`, `请求失败（HTTP ${response.status}）`);
    const code = typeof record.code === 'string' ? record.code : 'http_error';
    const snapshot = record.item;
    throw new ApiError(message, {
      status: response.status,
      code,
      ...(typeof record.currentVersion === 'number' ? { currentVersion: record.currentVersion } : {}),
      ...(Array.isArray(record.conflictingFields)
        ? { conflictingFields: record.conflictingFields.filter((f): f is string => typeof f === 'string') }
        : {}),
      ...(isItemLike(snapshot) ? { currentItem: snapshot } : {}),
    });
  }

  return parsed as T;
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text.length > 0 ? `?${text}` : '';
}

export function newIdempotencyKey(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ------------------------------------------------------------ Core, Bootstrap & System */

export function getHealth(): Promise<{
  ok: boolean;
  brand?: string;
  schemaVersion: number;
  protocolVersion: number;
}> {
  return request('/api/health');
}

export async function getBootstrapApi(): Promise<BootstrapResponse> {
  const res = await request<BootstrapResponse>('/api/bootstrap');
  registerPluginLaunchTargets(
    res.launchTargets
      ?.filter((lt) => lt.source === 'plugin')
      .map((lt) => ({ id: lt.id, label: lt.label, hint: lt.hint })),
  );
  return res;
}

export function getPluginsApi(reload = false): Promise<PluginsOverviewResponse> {
  return request(`/api/plugins${query({ reload: reload ? 1 : undefined })}`);
}

export function updateSystemLocaleApi(locale: LocaleCode): Promise<{
  locale: LocaleCode;
  config: InstallationConfig;
}> {
  return request('/api/system/locale', { method: 'PATCH', body: { locale } });
}

export function getWorkbench(): Promise<WorkbenchGroup> {
  return request('/api/workbench');
}

export function getWorkflowSummary(): Promise<WorkflowSummary> {
  return request('/api/workflow/summary');
}

export function getItemWorkbenchApi(itemId: string, sessionId?: string): Promise<ItemWorkbenchDetail> {
  return request(`/api/workbench/items/${encodeURIComponent(itemId)}${query({ sessionId })}`);
}

export function updateProjectTrustedCommandsApi(
  projectKey: string,
  trustedCommands: TrustedCommandSpec[],
): Promise<{ project: ProjectSummary; trustedCommands: TrustedCommandSpec[] }> {
  return request(`/api/projects/${encodeURIComponent(projectKey)}/commands`, {
    method: 'PATCH',
    body: { trustedCommands },
  });
}

export function probeProjectTrustedCommandsApi(
  projectKey: string,
): Promise<{ projectKey: string; candidates: TrustedCommandSpec[] }> {
  return request(`/api/projects/${encodeURIComponent(projectKey)}/commands/probe`, {
    method: 'POST',
    body: {},
  });
}

export function getStatus(): Promise<StatusReport> {
  return request('/api/status');
}

export function getSystemStatus(): Promise<SystemStatusResponse> {
  return request('/api/system/status');
}

export interface SystemSetupPayload {
  projectRoots?: string[];
  agents?: InstallationConfig['agents'];
  locale?: LocaleCode;
  defaultRuntime?: string;
  plugins?: Array<string | InstallationPluginEntry>;
  scanMode?: InstallationConfig['scanMode'];
  schedule?: InstallationConfig['schedule'];
  ai?: InstallationConfig['ai'];
  provider?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}

export function saveSystemSetupApi(input: SystemSetupPayload): Promise<{
  config: InstallationConfig;
  aiKey?: AiKeyMetadata;
  restartRequired: boolean;
  status: SystemStatusResponse;
}> {
  return request('/api/system/setup', { method: 'PUT', body: input });
}

export function updateSystemSetup(input: SystemSetupPayload): Promise<{
  config: InstallationConfig;
  aiKey?: AiKeyMetadata;
  restartRequired: boolean;
  status: SystemStatusResponse;
}> {
  return saveSystemSetupApi(input);
}

export function browseSystemDirsApi(path?: string): Promise<DirectoryBrowserResponse> {
  return request(`/api/system/dirs${query({ path })}`);
}

export function syncWorkspacesApi(): Promise<{
  ok: boolean;
  scan: { projects: number; checkouts: number };
  status: SystemStatusResponse;
}> {
  return request('/api/system/workspaces/sync', { method: 'POST', body: {}, timeoutMs: 60_000 });
}

export function toggleSystemAgentApi(
  agentId: 'claude-code' | 'codex' | 'gemini-cli' | 'antigravity' | 'cursor' | 'windsurf' | 'all',
  enabled: boolean,
): Promise<{
  agents: AgentConnectorStatus[];
  connectedIds: string[];
  status: SystemStatusResponse;
}> {
  return request('/api/system/agents/toggle', {
    method: 'POST',
    body: { agentId, enabled },
    timeoutMs: 20_000,
  });
}

export function probeLocalAiApi(): Promise<LocalAiProbeResult> {
  return request('/api/system/ai/probe-local', { timeoutMs: 4_000 });
}

export function discoverAiModelsApi(input: {
  baseUrl: string;
  apiKey?: string;
  useSavedKey?: boolean;
}): Promise<{ models: string[]; localOllamaDetected: boolean }> {
  return request('/api/system/ai/models', { method: 'POST', body: input, timeoutMs: 10_000 });
}

export function testSystemAiDraftApi(input: {
  provider?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  useSavedKey?: boolean;
} = {}): Promise<AiTestDraftResult> {
  return request('/api/system/ai/test', { method: 'POST', body: input, timeoutMs: 25_000 });
}

export interface PluginLaunchTargetOption {
  id: LaunchTarget;
  label: LocalizedText;
  hint: LocalizedText;
}

const pluginLaunchTargetRegistry = new Map<string, PluginLaunchTargetOption>();

export function registerPluginLaunchTargets(
  entries: readonly PluginLaunchTargetOption[] | undefined | null,
): void {
  if (!entries) return;
  for (const entry of entries) {
    if (entry && typeof entry.id === 'string' && entry.id.trim()) {
      pluginLaunchTargetRegistry.set(entry.id.trim(), entry);
    }
  }
}

export function getRegisteredPluginLaunchTarget(
  id: string,
): PluginLaunchTargetOption | undefined {
  return pluginLaunchTargetRegistry.get(id) ?? pluginLaunchTargetRegistry.get(id.toLowerCase());
}

export async function getLaunchTargets(): Promise<{
  targets: LaunchTarget[];
  pluginTargets?: PluginLaunchTargetOption[];
  local: boolean;
}> {
  const res = await request<{
    targets: LaunchTarget[];
    pluginTargets?: PluginLaunchTargetOption[];
    local: boolean;
  }>('/api/system/launch-targets', { timeoutMs: 8_000 });
  registerPluginLaunchTargets(res.pluginTargets);
  return res;
}

export interface DesktopLaunchResponse {
  launched?: boolean;
  target?: LaunchTarget;
  subject?: 'item' | 'project';
  projectKey?: string | null;
  cwd?: string | null;
  branch?: string | null;
  prompt?: string | null;
  command?: string | null;
  opened?: string | null;
  deepLink?: string | null;
  clipboardCopied?: boolean;
  message?: string;
  reason?: string;
  result?: LaunchResult;
}

export function launchDesktopTargetApi(input: {
  target: string;
  subject: 'item' | 'project';
  itemId?: string;
  projectKey?: string;
  prompt?: string;
}): Promise<DesktopLaunchResponse> {
  return request('/api/launch', { method: 'POST', body: input });
}

export interface MaintenanceResponse {
  schedule: InstallationConfig['schedule'];
  state: MaintenanceState;
  runs: MaintenanceRun[];
}

export function getMaintenance(): Promise<MaintenanceResponse> {
  return request('/api/maintenance');
}

export function runMaintenance(): Promise<{ accepted: boolean; runId: string }> {
  return request('/api/maintenance/run', { method: 'POST' });
}

export function testAi(): Promise<{ ok: true; model: string; text: string }> {
  return request('/api/ai/test', { method: 'POST' });
}

export function installAgentConnections(): Promise<{
  results: Array<{
    name: string;
    agentsAction: string;
    skillAction: string;
    current: boolean;
  }>;
}> {
  return request('/api/agents/install', { method: 'POST' });
}

/* ------------------------------------------------------------ Projects, Atlas & Knowledge */

export function listProjects(includeArchived = false): Promise<{ projects: ProjectSummary[] }> {
  return request(`/api/projects${query({ includeArchived: includeArchived ? 1 : undefined })}`);
}

export interface ProjectDetailResponse extends ProjectSummary {
  items: Item[];
  relations: ProjectRelation[];
  history: CommitRecord[];
  overview: string | null;
  repoUrl?: string | null;
  activeBranches?: ProjectBranchSummary[];
  totalBranchCount?: number;
  itemBranches?: Record<string, string[]>;
  activeRules?: ProjectRuleBrief[];
  activeRuleCount?: number;
  trackerBaseUrl?: string | null;
}

export async function getUniverse(): Promise<UniverseData> {
  const data = await request<UniverseData>('/api/universe');
  return {
    ...data,
    workstreams: data.workstreams ?? [],
    itemRelations: data.itemRelations ?? [],
  };
}

export function addProjectRelation(
  body: {
    sourceProjectKey: string;
    targetProjectKey: string;
    kind: 'dependency' | 'implementation';
    label: string;
  },
  key = newIdempotencyKey(),
): Promise<{ relation: ProjectRelation }> {
  return request('/api/relations', {
    method: 'POST',
    body,
    headers: { 'Idempotency-Key': key },
  });
}

export interface LinkAction {
  action: string;
  projectKey?: string;
  branchName?: string;
  commitSha?: string;
  sourceId?: number;
  id?: number;
  candidateItemId?: string;
  level?: 'candidate' | 'supported' | 'confirmed';
  basis?: string;
  counterEvidence?: string;
  missingEvidence?: string;
  category?: string;
  mechanism?: string;
  scope?: string;
  avoidance?: string;
  verification?: string;
  state?: 'draft' | 'confirmed';
  delivery?: { text: string; done: boolean }[];
  checkoutId?: number;
}

export function changeLinks(
  id: string,
  action: LinkAction,
  version: number,
  key: string,
): Promise<{ item: ItemDetail }> {
  return request(`/api/items/${encodeURIComponent(id)}/links`, {
    method: 'POST',
    body: { ...action, expectVersion: version },
    headers: { 'Idempotency-Key': key },
  });
}

export interface LinkOptions {
  branches: { projectKey: string; branchName: string; commitSha: string | null }[];
  sources: {
    id: number;
    kind: string;
    projectKey: string;
    path: string | null;
    commitSha: string | null;
    excerpt: string | null;
  }[];
  candidates: { id: string; kind: string; title: string }[];
  note: string;
}

export const getLinkOptions = (id: string): Promise<LinkOptions> =>
  request(`/api/items/${encodeURIComponent(id)}/link-options`);

export const getHistory = (
  key: string,
  options: { branch?: string; offset?: number; checkoutId?: number } = {},
): Promise<GitHistoryPage> =>
  request(`/api/projects/${encodeURIComponent(key)}/history${query(options)}`);

export const getBranchHistory = (
  id: string,
  branchId: number,
  offset = 0,
): Promise<GitHistoryPage> =>
  request(`/api/items/${encodeURIComponent(id)}/branches/${branchId}/history${query({ offset })}`);

export const getCommit = (
  key: string,
  sha: string,
  checkoutId?: number,
): Promise<GitCommitDetail> =>
  request(`/api/projects/${encodeURIComponent(key)}/commits/${encodeURIComponent(sha)}${query({ checkoutId })}`);

export const updateProjectProfile = (
  key: string,
  body: { displayName: string; alias: string | null; expectUpdatedAt: string },
  idem: string,
): Promise<{ project: ProjectSummary }> =>
  request(`/api/projects/${encodeURIComponent(key)}/profile`, {
    method: 'PATCH',
    body,
    headers: { 'Idempotency-Key': idem },
  });

export const editRelation = (
  id: number,
  body: unknown,
  key: string,
  remove = false,
): Promise<unknown> =>
  request(`/api/relations/${id}`, {
    method: remove ? 'DELETE' : 'PATCH',
    body,
    headers: { 'Idempotency-Key': key },
  });

export interface ProjectChange {
  id: number;
  action: string;
  before_json: string | null;
  after_json: string | null;
  actor: string;
  created_at: string;
}

export const getProjectChanges = (key: string): Promise<{ changes: ProjectChange[] }> =>
  request(`/api/projects/${encodeURIComponent(key)}/changes`);

export function getProject(key: string): Promise<ProjectDetailResponse> {
  return request(`/api/projects/${encodeURIComponent(key)}`);
}

export function getProjectArchitectureApi(
  key: string,
  options: {
    checkoutId?: number | null;
    compareBase?: string | null;
    includeTypeEdges?: boolean;
    refresh?: boolean;
  } = {},
): Promise<import('../../src/shared/types').ArchSnapshotView> {
  return request(
    `/api/projects/${encodeURIComponent(key)}/architecture${query({
      checkoutId: options.checkoutId ?? undefined,
      compareBase: options.compareBase ?? undefined,
      includeTypeEdges:
        options.includeTypeEdges === undefined ? undefined : options.includeTypeEdges ? '1' : '0',
      refresh: options.refresh ? '1' : undefined,
    })}`,
  );
}

export function createProjectArchGuardrailApi(
  key: string,
  body: {
    checkSpec: import('../../src/shared/types').ArchCheckSpec;
    mechanism?: string;
    action?: string;
    cue?: string;
    propagation?: 'local' | 'cross_repo';
  },
): Promise<{
  rule: import('../../src/shared/types').Rule;
  created: boolean;
}> {
  return request(`/api/projects/${encodeURIComponent(key)}/architecture/guardrails`, {
    method: 'POST',
    body,
  });
}

export function getItemArchitectureApi(
  itemId: string,
  options: { checkoutId?: number | null; projectKey?: string | null } = {},
): Promise<import('../../src/shared/types').ItemArchitectureEvaluation> {
  return request(
    `/api/items/${encodeURIComponent(itemId)}/architecture${query({
      checkoutId: options.checkoutId ?? undefined,
      projectKey: options.projectKey ?? undefined,
    })}`,
  );
}

export function saveItemArchitectureApi(
  itemId: string,
  body: {
    projectKey?: string | null;
    expectRevision?: number;
    mode?: import('../../src/shared/types').ArchContractMode;
    baseBranch?: string | null;
    baseCommitSha?: string | null;
    clauses?: import('../../src/shared/types').ArchCheckSpec[];
    rejectedNotes?: string[];
  },
): Promise<import('../../src/shared/types').ItemArchitectureEvaluation> {
  return request(`/api/items/${encodeURIComponent(itemId)}/architecture`, {
    method: 'PUT',
    body,
  });
}

export function saveItemArchitectureWaiverApi(
  itemId: string,
  body: {
    projectKey?: string | null;
    targetId: string;
    reason?: string;
    revoke?: boolean;
  },
): Promise<{ evaluation: import('../../src/shared/types').ItemArchitectureEvaluation }> {
  return request(`/api/items/${encodeURIComponent(itemId)}/architecture/waivers`, {
    method: 'POST',
    body,
  });
}

export function promoteItemClauseToRuleApi(
  itemId: string,
  body: {
    projectKey?: string | null;
    promoteClauseId: string;
    cue?: string;
    propagation?: 'local' | 'cross_repo';
  },
): Promise<{
  rule: import('../../src/shared/types').Rule;
  evaluation: import('../../src/shared/types').ItemArchitectureEvaluation;
}> {
  return request(`/api/items/${encodeURIComponent(itemId)}/architecture/waivers`, {
    method: 'POST',
    body,
  });
}

export function sendAgentSessionMessageApi(
  sessionId: string,
  text: string,
): Promise<{ ok: boolean; sent: boolean; session: import('../../src/shared/types').AgentSessionRecord | null }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/message`, {
    method: 'POST',
    body: { text },
    timeoutMs: 25_000,
  });
}

export function searchKnowledge(
  q: string,
  options: { project?: string; limit?: number; expand?: number } = {},
): Promise<KnowledgeSearchResult> {
  return request(
    `/api/knowledge/search${query({
      q,
      project: options.project,
      limit: options.limit,
      expand: options.expand,
    })}`,
  );
}

export function getProjectKnowledge(
  project: string,
): Promise<{ project: string; docs: KnowledgeSourceSummary[] }> {
  return request(`/api/knowledge/sources${query({ project })}`);
}

export function readKnowledge(
  sourceId: number,
  options: { offset?: number; maxChars?: number } = {},
): Promise<KnowledgeReadResult> {
  return request(`/api/knowledge/sources/${sourceId}${query(options)}`);
}

export function getProjectTopics(project: string): Promise<{ project: string; topics: TopicView[] }> {
  return request(`/api/knowledge/topics${query({ project })}`);
}

export function getTopic(topicId: number): Promise<TopicView & { evidence: TopicEvidence[] }> {
  return request(`/api/knowledge/topics/${topicId}`);
}

export function getKnowledgeNav(project: string): Promise<ProjectKnowledgeNav> {
  return request(`/api/knowledge/nav${query({ project })}`);
}

export function getKnowledgeMetrics(days = 7): Promise<KnowledgeMetrics> {
  return request(`/api/knowledge/metrics${query({ days })}`);
}

export function sendTopicFeedback(
  topicId: number,
  helpful: boolean,
  note?: string,
): Promise<{ ok: boolean; topicId: number }> {
  return request(`/api/knowledge/topics/${topicId}/feedback`, {
    method: 'POST',
    body: { helpful, ...(note ? { note } : {}) },
  });
}

export function setProjectFlags(
  key: string,
  flags: { pinned?: boolean; archived?: boolean; alias?: string; displayName?: string },
): Promise<{ project: ProjectSummary }> {
  return request(`/api/projects/${encodeURIComponent(key)}/flags`, { method: 'POST', body: flags });
}

/* ------------------------------------------------------------ Items, External Origins & Tracker Sync */

export interface ListItemsParams {
  statuses?: ItemStatus[];
  kinds?: ItemKind[];
  projectKey?: string;
  q?: string;
  limit?: number;
  orderBy?: 'updated' | 'created';
}

export function listItems(params: ListItemsParams = {}): Promise<{ items: Item[] }> {
  return request(
    `/api/items${query({
      status: params.statuses?.join(','),
      kind: params.kinds?.join(','),
      project: params.projectKey,
      q: params.q,
      limit: params.limit,
      orderBy: params.orderBy,
    })}`,
  );
}

export function createItem(
  body: CreateItemBody,
  idempotencyKey = newIdempotencyKey(),
): Promise<CreateItemResult> {
  return request('/api/items', {
    method: 'POST',
    body,
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

export function deleteItem(
  id: string,
  expectVersion: number,
  idempotencyKey: string,
): Promise<{ id: string }> {
  return request(`/api/items/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: { expectVersion },
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

export async function getItem(id: string): Promise<ItemDetail> {
  const detail = await request<ItemDetail>(`/api/items/${encodeURIComponent(id)}`);
  return {
    ...detail,
    itemRelations: detail.itemRelations ?? [],
    bugOrigin: detail.bugOrigin ?? null,
    plainBrief: detail.plainBrief ?? null,
    externalOrigins: detail.externalOrigins ?? [],
    trackerLinks: detail.trackerLinks ?? [],
  };
}

export function getItemExternalOriginsApi(
  id: string,
): Promise<{ itemId: string; origins: ExternalOriginThread[] }> {
  return request(`/api/items/${encodeURIComponent(id)}/external-origins`);
}

export interface ItemTrackerCommentsInfo {
  itemId: string;
  trackerType: string | null;
  trackerKey: string | null;
  supported: boolean;
  history: TrackerCommentHistoryEntry[];
}

export function getItemTrackerCommentsApi(id: string): Promise<ItemTrackerCommentsInfo> {
  return request(`/api/items/${encodeURIComponent(id)}/tracker-comments`);
}

export function previewItemTrackerCommentApi(
  id: string,
  body: { body?: string; milestone?: string; force?: boolean } = {},
): Promise<TrackerCommentSyncResult> {
  return request(`/api/items/${encodeURIComponent(id)}/tracker-comments/preview`, {
    method: 'POST',
    body,
    timeoutMs: 25_000,
  });
}

export function postItemTrackerCommentApi(
  id: string,
  body: { body?: string; milestone?: string; force?: boolean; dryRun?: boolean } = {},
): Promise<TrackerCommentSyncResult> {
  return request(`/api/items/${encodeURIComponent(id)}/tracker-comments`, {
    method: 'POST',
    body,
    timeoutMs: 30_000,
  });
}

export function refreshItemPlainBriefApi(
  id: string,
  options: { force?: boolean } = {},
): Promise<{ plainBrief: ItemPlainBrief }> {
  return request(`/api/items/${encodeURIComponent(id)}/plain-brief`, {
    method: 'POST',
    body: { force: options.force === true },
    timeoutMs: 40_000,
  });
}

export interface ObservationEventView {
  id: number;
  kind: 'git_worktree' | 'doc_change' | 'test_report' | 'message' | 'manual';
  state: 'pending' | 'linked' | 'dismissed';
  projectKey: string | null;
  branchName: string | null;
  headSha: string | null;
  dirty: boolean | null;
  checkoutVerified: boolean | null;
  summary: string;
  source: string;
  observedAt: string;
  itemId: string | null;
}

export function getObservationEvents(
  state: 'pending' | 'linked' | 'dismissed' = 'pending',
  limit = 20,
): Promise<{ events: ObservationEventView[]; count: number }> {
  return request(`/api/events?state=${state}&limit=${limit}`);
}

export interface ExecutionView {
  id: number;
  itemId: string;
  operationId: string;
  attemptId: string;
  inputDigest: string | null;
  targetSnapshot: Record<string, unknown>;
  worker: string;
  status: 'running' | 'succeeded' | 'failed' | 'interrupted' | 'unknown';
  result: string | null;
  evidenceRefs: string[];
  startedAt: string;
  finishedAt: string | null;
}

export function getItemExecutions(
  id: string,
  limit = 30,
): Promise<{ executions: ExecutionView[]; count: number }> {
  return request(`/api/items/${encodeURIComponent(id)}/executions?limit=${limit}`);
}

export interface PatchItemOptions {
  expectVersion?: number;
  idempotencyKey?: string;
  timeoutMs?: number;
}

export function patchItem(
  id: string,
  body: PatchItemBody,
  options: PatchItemOptions = {},
): Promise<Item> {
  const headers: Record<string, string> = {};
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  const payload: PatchItemBody = { ...body };
  if (options.expectVersion !== undefined && payload.expectVersion === undefined) {
    payload.expectVersion = options.expectVersion;
  }
  return request(`/api/items/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: payload,
    headers,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

export function addItemProject(
  id: string,
  body: { projectKey: string; note?: string; delivery?: DeliveryEntry[] },
): Promise<{ link: ItemProjectLink }> {
  return request(`/api/items/${encodeURIComponent(id)}/projects`, { method: 'POST', body });
}

export function setItemDelivery(
  id: string,
  projectKey: string,
  delivery: DeliveryEntry[],
): Promise<{ link: ItemProjectLink }> {
  return request(
    `/api/items/${encodeURIComponent(id)}/projects/${encodeURIComponent(projectKey)}/delivery`,
    {
      method: 'PUT',
      body: { delivery },
    },
  );
}

export function addItemBranch(
  id: string,
  body: { projectKey?: string; branchName: string; commitSha?: string },
): Promise<{ branch: ItemBranchLink }> {
  return request(`/api/items/${encodeURIComponent(id)}/branches`, { method: 'POST', body });
}

export function setBugOriginApi(
  id: string,
  body: { kind: BugOriginKind; note?: string | null },
): Promise<{ origin: BugOrigin }> {
  return request(`/api/items/${encodeURIComponent(id)}/bug-origin`, {
    method: 'PUT',
    body,
  });
}

export function saveItemRelationApi(
  id: string,
  body: { targetItemId: string; kind: ItemRelationKind; blocking?: boolean; basis: string },
): Promise<{ relation: ItemRelation }> {
  return request(`/api/items/${encodeURIComponent(id)}/relations`, {
    method: 'POST',
    body,
  });
}

export function removeItemRelationApi(
  id: string,
  relationId: number,
): Promise<{ removed: boolean; id: number }> {
  return request(`/api/items/${encodeURIComponent(id)}/relations/${relationId}`, {
    method: 'DELETE',
  });
}

export function search(
  term: string,
  options: { limit?: number; statuses?: ItemStatus[]; kinds?: ItemKind[]; projectKey?: string } = {},
): Promise<SearchResponse> {
  return request(
    `/api/search${query({
      q: term,
      limit: options.limit,
      status: options.statuses?.join(','),
      kind: options.kinds?.join(','),
      project: options.projectKey,
    })}`,
  );
}

export function getExperience(
  status?: 'candidate' | 'active' | 'retired' | 'superseded' | 'all',
): Promise<ExperienceResponse> {
  return request(`/api/experience${query({ status })}`);
}

export function listActivity(
  state: 'open' | 'linked' | 'created' | 'ignored' | 'all' = 'open',
): Promise<{ activities: ActivityGroup[] }> {
  return request(`/api/activity${query({ state })}`);
}

export function ignoreActivity(id: number, reason: string): Promise<{ activity: ActivityGroup }> {
  return request(`/api/activity/${id}/ignore`, { method: 'POST', body: { reason } });
}

export function linkActivity(id: number, itemId: string): Promise<{ activity: ActivityGroup }> {
  return request(`/api/activity/${id}/link`, { method: 'POST', body: { itemId } });
}

export function createItemFromActivity(
  id: number,
  body: { kind: ItemKind; title: string; projectKey?: string },
): Promise<{ item: Item; activity: ActivityGroup }> {
  return request(`/api/activity/${id}/create`, { method: 'POST', body });
}

export function confirmRule(id: number, actor = 'human'): Promise<{ rule: Rule }> {
  return request(`/api/rules/${id}/confirm`, {
    method: 'POST',
    headers: { 'X-NavMark-Actor': actor },
  });
}

export function retireRule(id: number, actor = 'human'): Promise<{ rule: Rule }> {
  return request(`/api/rules/${id}/retire`, {
    method: 'POST',
    headers: { 'X-NavMark-Actor': actor },
  });
}

export function exportUrl(format: 'json' | 'md'): string {
  return `/api/export?format=${format}`;
}

export function itemUrl(id: string): string {
  return `/items/${encodeURIComponent(id)}`;
}

export function projectUrl(key: string): string {
  return `/projects/${encodeURIComponent(key)}`;
}

export function describeError(err: unknown): {
  text: string;
  action: 'retry' | 'reconnect' | 'none';
} {
  if (err instanceof TimeoutError) {
    return {
      text: pickText('Request timed out; outcome pending. You may retry.', '请求超时，结果待确认，可重试'),
      action: 'retry',
    };
  }
  if (err instanceof NetworkError) {
    return {
      text: pickText(
        'Cannot connect to local NavMark daemon. Ensure `navmark serve` is running.',
        '连不上本地 NavMark 服务，请确认 navmark serve 已启动后再重连',
      ),
      action: 'reconnect',
    };
  }
  if (err instanceof ApiError) return { text: err.message, action: 'retry' };
  if (err instanceof Error) return { text: err.message, action: 'retry' };
  return { text: pickText('Unexpected error', '未知错误'), action: 'retry' };
}

export async function copyItemContext(itemId: string): Promise<{ copy: ItemCopyResult }> {
  const raw = await request<ItemCopyResult | { copy: ItemCopyResult }>(
    `/api/items/${encodeURIComponent(itemId)}/copy`,
    { method: 'POST' },
  );
  if (raw && typeof raw === 'object' && 'copy' in raw && raw.copy) {
    return { copy: raw.copy };
  }
  return { copy: raw as ItemCopyResult };
}

/* ------------------------------------------------------------ Generic Signal Inbox (/api/inbox/*) */

export interface InboxCounts {
  pending: number;
  processed: number;
  ignored: number;
  total: number;
}

export interface InboxQuery {
  status?: InboxHandlingStatus | 'all';
  kind?: InboxEventKind | 'all';
  sourcePlugin?: string;
  q?: string;
  limit?: number;
}

export interface InboxEventsResponse {
  events: InboxEventRecord[];
  counts: InboxCounts;
}

export interface InboxSourcesResponse {
  sources: InboxSourceSummaryView[];
  totals: InboxCounts;
}

export interface InboxEventDetailResponse {
  event: InboxEventRecord;
  linkedItem: Item | null;
}

export function getInboxCountsApi(sourcePlugin?: string): Promise<InboxCounts> {
  return request(`/api/inbox/counts${query({ sourcePlugin })}`);
}

export function getInboxSourcesApi(): Promise<InboxSourcesResponse> {
  return request('/api/inbox/sources');
}

export function listInboxEventsApi(params: InboxQuery = {}): Promise<InboxEventsResponse> {
  return request(
    `/api/inbox/events${query({
      status: params.status,
      kind: params.kind && params.kind !== 'all' ? params.kind : undefined,
      sourcePlugin: params.sourcePlugin && params.sourcePlugin !== 'all' ? params.sourcePlugin : undefined,
      q: params.q,
      limit: params.limit,
    })}`,
  );
}

export function listInboxSignalsApi(params: {
  sourcePlugin?: string;
  channelId?: string;
  q?: string;
  limit?: number;
} = {}): Promise<{ signals: InboxSignalRecord[] }> {
  return request(`/api/inbox/signals${query(params)}`);
}

export function getInboxEventApi(id: string): Promise<InboxEventDetailResponse> {
  return request(`/api/inbox/events/${encodeURIComponent(id)}`, { timeoutMs: 20_000 });
}

export function setInboxEventStatusApi(
  id: string,
  handlingStatus: InboxHandlingStatus,
  reason?: string,
): Promise<{
  event: InboxEventRecord;
  counts: InboxCounts;
  negativeSampleId?: number | null;
  suggestedQuickTags?: string[];
}> {
  return request(`/api/inbox/events/${encodeURIComponent(id)}/status`, {
    method: 'POST',
    body: { handlingStatus, ...(reason ? { reason } : {}) },
  });
}

export interface PromoteInboxEventResult {
  item: Item;
  event: InboxEventRecord;
  created: boolean;
  counts: InboxCounts;
}

export function promoteInboxEventApi(
  id: string,
  input: {
    kind?: ItemKind;
    title?: string;
    description?: string;
    projectKey?: string;
    projectKeys?: string[];
    priority?: number;
  } = {},
): Promise<PromoteInboxEventResult> {
  return request(`/api/inbox/events/${encodeURIComponent(id)}/promote`, {
    method: 'POST',
    body: input,
  });
}

export function linkInboxEventApi(
  id: string,
  itemId: string,
): Promise<{ event: InboxEventRecord; counts: InboxCounts }> {
  return request(`/api/inbox/events/${encodeURIComponent(id)}/link`, {
    method: 'POST',
    body: { itemId },
  });
}

export interface DispatchSessionResult {
  session: AgentSessionRecord;
  runtimeId: string;
  runtimeName: LocalizedText;
  item: Item | null;
  inboxEvent: InboxEventRecord | null;
  worktree: ManagedWorktreeRecord | null;
  downgradedToReadonly: boolean;
  downgradeReason: string | null;
}

export function dispatchInboxEventApi(
  eventId: string,
  input: {
    runtimeId?: string;
    projectKey?: string;
    cwd?: string;
    prompt?: string;
    useWorktree?: WorktreeMode;
    focusApp?: boolean;
  } = {},
): Promise<DispatchSessionResult> {
  return request(`/api/inbox/events/${encodeURIComponent(eventId)}/dispatch`, {
    method: 'POST',
    body: input,
    timeoutMs: 30_000,
  });
}

export function runInboxTriageApi(input: {
  sourcePlugin?: string;
  limit?: number;
  pollFirst?: boolean;
} = {}): Promise<InboxTriageBatchResult & { counts: InboxCounts; polledCount?: number }> {
  return request('/api/inbox/triage', {
    method: 'POST',
    body: input,
    timeoutMs: 120_000,
  });
}

/* ------------------------------------------------------------ Agent Runtime Sessions & Managed Worktrees */

export interface SessionStatusOverview {
  defaultRuntime: string;
  runtimeQuota: RuntimeQuotaSummary | null;
  worktreeQuota: WorktreeQuotaSummary;
  worktreePolicy: WorktreePolicy;
  activeCount: number;
  totalCount: number;
}

export function listRuntimesApi(): Promise<{
  defaultRuntime: string;
  runtimes: RuntimeDescriptorView[];
}> {
  return request('/api/runtimes');
}

export function getSessionStatusApi(): Promise<SessionStatusOverview> {
  return request('/api/sessions/status');
}

export function listAgentSessionsApi(opts: {
  itemId?: string;
  projectKey?: string;
  runtimePlugin?: string;
  includeChildren?: boolean;
  includeEphemeral?: boolean;
  limit?: number;
} = {}): Promise<{ sessions: AgentSessionRecord[] }> {
  return request(
    `/api/sessions${query({
      itemId: opts.itemId,
      projectKey: opts.projectKey,
      runtimePlugin: opts.runtimePlugin,
      includeChildren: opts.includeChildren === false ? 0 : undefined,
      includeEphemeral: opts.includeEphemeral === false ? 0 : undefined,
      limit: opts.limit,
    })}`,
  );
}

export function getAgentSessionApi(sessionId: string): Promise<{ session: AgentSessionRecord }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}`);
}

export async function syncAgentSessionsApi(): Promise<{
  drainedHooks: number;
  syncedCount: number;
  harvestedCount: number;
}> {
  const raw =
    (await request<Record<string, unknown>>('/api/sessions/sync', {
      method: 'POST',
      body: {},
      timeoutMs: 30_000,
    })) ?? {};
  return {
    drainedHooks: Number(raw.drainedHooks ?? 0) || 0,
    syncedCount: Number(raw.syncedCount ?? raw.updated ?? 0) || 0,
    harvestedCount: Number(raw.harvestedCount ?? 0) || 0,
  };
}

export function startAgentSessionApi(input: {
  runtimeId?: string | null;
  itemId?: string | null;
  inboxEventId?: string | null;
  projectKey?: string | null;
  cwd?: string | null;
  prompt?: string | null;
  title?: string | null;
  useWorktree?: WorktreeMode;
  focusApp?: boolean;
}): Promise<DispatchSessionResult> {
  return request('/api/sessions/start', { method: 'POST', body: input, timeoutMs: 30_000 });
}

export function stopAgentSessionApi(sessionId: string): Promise<{ session: AgentSessionRecord }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
    method: 'POST',
    body: {},
    timeoutMs: 15_000,
  });
}

export function archiveAgentSessionApi(sessionId: string): Promise<{ session: AgentSessionRecord }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
    method: 'POST',
    body: {},
    timeoutMs: 15_000,
  });
}

export function linkAgentSessionApi(
  sessionId: string,
  itemId: string | null,
): Promise<{ session: AgentSessionRecord }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/link`, {
    method: 'POST',
    body: { itemId },
  });
}

export async function openRuntimeAppApi(input: {
  runtimeId?: string;
  sessionId?: string;
  cwd?: string;
} = {}): Promise<{ opened: boolean; runtimeId: string; reason?: string }> {
  const raw =
    (await request<Record<string, unknown>>('/api/sessions/app/open', {
      method: 'POST',
      body: input,
    })) ?? {};
  return {
    opened: raw.opened === true,
    runtimeId: String(raw.runtimeId || input.runtimeId || 'runtime'),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

export const openSessionDesktopAppApi = openRuntimeAppApi;

export function listWorktreesApi(includeCleaned = false): Promise<{
  policy: WorktreePolicy;
  quota: WorktreeQuotaSummary;
  worktrees: ManagedWorktreeRecord[];
}> {
  return request(`/api/worktrees${query({ includeCleaned: includeCleaned ? 1 : undefined })}`);
}

export function updateWorktreePolicyApi(
  patch: Partial<WorktreePolicy>,
): Promise<{ policy: WorktreePolicy; quota: WorktreeQuotaSummary }> {
  return request('/api/worktrees/policy', { method: 'PATCH', body: patch });
}

export function cleanupWorktreeApi(
  id: number,
  input: { force?: boolean; reason?: string } = {},
): Promise<{ worktree: ManagedWorktreeRecord; quota: WorktreeQuotaSummary }> {
  return request(`/api/worktrees/${id}/cleanup`, {
    method: 'POST',
    body: input,
    timeoutMs: 20_000,
  });
}

export interface MergeWorktreeResult {
  worktree: ManagedWorktreeRecord;
  sourceBranch: string;
  targetBranch: string;
  mergedCommitSha: string;
  commitsMerged: number;
  fastForward: boolean;
  cleanedUp: boolean;
  quota: WorktreeQuotaSummary;
}

export function mergeWorktreeApi(
  id: number,
  input: { targetBranch?: string; cleanupAfterMerge?: boolean } = {},
): Promise<MergeWorktreeResult> {
  return request(`/api/worktrees/${id}/merge`, {
    method: 'POST',
    body: input,
    timeoutMs: 30_000,
  });
}

export interface AgentSessionDiffResult {
  sessionId: string;
  cwd: string;
  branch: string | null;
  files: string[];
  committedFiles: string[];
  uncommittedFiles: string[];
  commitShas: string[];
  preDirtyFilesExcluded: string[];
  diff: string;
  truncated: boolean;
  canCommit: boolean;
  canRollback: boolean;
  rollbackMode?:
    | 'uncommitted_only'
    | 'worktree_discard'
    | 'committed_revert'
    | 'dirty_worktree_restore'
    | 'main_head_revert'
    | 'conflict_blocked'
    | 'nothing_to_rollback';
  rollbackConflictReason?: string | null;
  manualRevertHint?: string | null;
}

export async function getAgentSessionDiffApi(sessionId: string): Promise<AgentSessionDiffResult> {
  const raw =
    (await request<Record<string, unknown>>(
      `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
      { timeoutMs: 25_000 },
    )) ?? {};
  const asStrArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const committedFiles = asStrArr(raw.committedFiles);
  const uncommittedFiles = asStrArr(
    raw.uncommittedFiles ??
      raw.uncommittedChangedFiles ??
      raw.sessionDirtyFiles ??
      raw.changedFiles,
  );
  const files = asStrArr(raw.files ?? raw.changedFiles ?? raw.allChangedFiles);
  const mergedFiles = files.length > 0 ? files : [...new Set([...committedFiles, ...uncommittedFiles])];
  const rawCwd = raw.effectiveDir ?? raw.cwd ?? '';
  const rawDiff = raw.diffText ?? raw.diff ?? raw.diffPatch ?? raw.patch ?? '';
  return {
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : sessionId,
    cwd: typeof rawCwd === 'string' ? rawCwd : '',
    branch: typeof raw.branch === 'string' ? raw.branch : null,
    files: mergedFiles,
    committedFiles,
    uncommittedFiles,
    commitShas: asStrArr(raw.commitShas),
    preDirtyFilesExcluded: asStrArr(
      raw.preDirtyProtectedFiles ??
        raw.preDirtyFilesExcluded ??
        raw.preDirtyFiles ??
        raw.excludedPreDirtyFiles,
    ),
    diff: typeof rawDiff === 'string' ? rawDiff : '',
    truncated: raw.truncated === true,
    canCommit:
      typeof raw.canCommit === 'boolean'
        ? raw.canCommit
        : raw.tripwireClean !== false && uncommittedFiles.length > 0,
    canRollback:
      typeof raw.canRollback === 'boolean'
        ? raw.canRollback
        : mergedFiles.length > 0 && raw.rollbackMode !== 'conflict_blocked',
    rollbackMode:
      typeof raw.rollbackMode === 'string'
        ? (raw.rollbackMode as AgentSessionDiffResult['rollbackMode'])
        : undefined,
    rollbackConflictReason:
      typeof raw.rollbackConflictReason === 'string' ? raw.rollbackConflictReason : null,
    manualRevertHint: typeof raw.manualRevertHint === 'string' ? raw.manualRevertHint : null,
  };
}

export interface AgentSessionCommitResult {
  commitSha: string | null;
  branch: string | null;
  committedFiles: string[];
  message: string;
}

export async function commitAgentSessionApi(
  sessionId: string,
  input: { message: string; confirm?: boolean },
): Promise<AgentSessionCommitResult> {
  const raw =
    (await request<Record<string, unknown>>(
      `/api/sessions/${encodeURIComponent(sessionId)}/commit`,
      { method: 'POST', body: input, timeoutMs: 30_000 },
    )) ?? {};
  const asStrArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return {
    commitSha:
      typeof raw.commitSha === 'string'
        ? raw.commitSha
        : typeof raw.sha === 'string'
          ? raw.sha
          : null,
    branch: typeof raw.branch === 'string' ? raw.branch : null,
    committedFiles: asStrArr(raw.filesCommitted ?? raw.committedFiles ?? raw.files),
    message:
      typeof raw.message === 'string'
        ? raw.message
        : pickText('Committed isolated session changes', '已完成本地隔离提交'),
  };
}

export interface AgentSessionRollbackResult {
  rolledBackFiles: string[];
  revertedCommits: string[];
  mode?: string;
  message: string;
  negativeSampleId: number | null;
  suggestedQuickTags?: string[];
}

export async function rollbackAgentSessionApi(
  sessionId: string,
  input: { confirm?: boolean; reason?: string; userTag?: string } = {},
): Promise<AgentSessionRollbackResult> {
  const raw = await request<Record<string, unknown>>(
    `/api/sessions/${encodeURIComponent(sessionId)}/rollback`,
    { method: 'POST', body: input, timeoutMs: 30_000 },
  );
  return {
    rolledBackFiles: Array.isArray(raw.rolledBackFiles)
      ? raw.rolledBackFiles.filter((x): x is string => typeof x === 'string')
      : Array.isArray(raw.restoredFiles)
        ? raw.restoredFiles.filter((x): x is string => typeof x === 'string')
        : Array.isArray(raw.files)
          ? raw.files.filter((x): x is string => typeof x === 'string')
          : [],
    revertedCommits: Array.isArray(raw.revertedCommits)
      ? raw.revertedCommits.filter((x): x is string => typeof x === 'string')
      : [],
    mode: typeof raw.mode === 'string' ? raw.mode : undefined,
    message:
      typeof raw.message === 'string'
        ? raw.message
        : pickText('Safely reverted session changes', '已安全回滚本次会话改动'),
    negativeSampleId: typeof raw.negativeSampleId === 'number' ? raw.negativeSampleId : null,
    suggestedQuickTags: Array.isArray(raw.suggestedQuickTags)
      ? raw.suggestedQuickTags.filter((x): x is string => typeof x === 'string')
      : undefined,
  };
}

/* ------------------------------------------------------------ Automation Audit, Token Ledger & Evolution */

export function getAutomationOverview(days = 7): Promise<AutomationOverview> {
  return request(`/api/automation/overview${query({ days })}`);
}

export function listAutomationRuns(
  opts: { module?: string; limit?: number } = {},
): Promise<{ runs: AutomationRun[] }> {
  return request(`/api/automation/runs${query(opts)}`);
}

export type AutomationStepStageFilter = AutomationStepStage | 'actionable' | 'all';

export function listAutomationSteps(opts: {
  runId?: string;
  stage?: AutomationStepStageFilter;
  module?: string;
  q?: string;
  days?: number;
  limit?: number;
} = {}): Promise<{ steps: AutomationStep[] }> {
  const undoableOnly = opts.stage === 'actionable' ? 1 : undefined;
  const stage = opts.stage && opts.stage !== 'actionable' ? opts.stage : undefined;
  return request(
    `/api/automation/steps${query({
      runId: opts.runId,
      stage,
      undoableOnly,
      module: opts.module,
      q: opts.q,
      days: opts.days,
      limit: opts.limit,
    })}`,
  );
}

export interface UndoAutomationStepResult {
  step: AutomationStep;
  negativeSampleId?: number | null;
  suggestedQuickTags?: string[];
}

export function undoAutomationStepApi(
  id: number,
  input: { reason?: string } = {},
): Promise<UndoAutomationStepResult> {
  return request(`/api/automation/steps/${id}/undo`, { method: 'POST', body: input });
}

export async function getEvolutionScorecardApi(windowDays = 30): Promise<EvolutionScorecard> {
  const raw = await request<EvolutionScorecard | { scorecard: EvolutionScorecard }>(
    `/api/evolution/scorecard${query({ windowDays })}`,
  );
  if (raw && typeof raw === 'object' && 'scorecard' in raw && raw.scorecard) {
    return raw.scorecard;
  }
  return raw as EvolutionScorecard;
}

export function getEvolutionPulseApi(windowHours = 24): Promise<EvolutionPulse24h> {
  return request(`/api/evolution/pulse${query({ windowHours })}`);
}

export function listNegativeSamplesApi(opts: {
  module?: string;
  projectKey?: string;
  activeOnly?: boolean;
  limit?: number;
} = {}): Promise<{ samples: NegativeSample[] }> {
  return request(
    `/api/evolution/negative-samples${query({
      module: opts.module,
      projectKey: opts.projectKey,
      activeOnly: opts.activeOnly === false ? 0 : undefined,
      limit: opts.limit,
    })}`,
  );
}

export function tagNegativeSampleApi(
  id: number,
  userTag: string,
): Promise<{ sample: NegativeSample }> {
  return request(`/api/evolution/negative-samples/${id}/tag`, {
    method: 'POST',
    body: { tag: userTag, userTag },
  });
}

export function updateAutomationBudget(
  input: number | { dailyTokenLimit?: number; dailyAgentTokenLimit?: number },
): Promise<{
  dailyTokenLimit: number;
  dailyAgentTokenLimit: number;
  dualTokens: DualTokenSummary;
}> {
  const body = typeof input === 'number' ? { dailyTokenLimit: input } : input;
  return request('/api/automation/budget', { method: 'PATCH', body });
}

export function listTuningNotesApi(opts: {
  status?: TuningStatus | 'all';
  category?: TuningCategory | 'all';
  module?: string;
  limit?: number;
} = {}): Promise<{ notes: TuningNote[] }> {
  return request(`/api/automation/tuning${query(opts)}`);
}

export function createTuningNoteApi(input: {
  category: TuningCategory;
  module: string;
  priority: TuningPriority;
  title: string;
  contextText: string;
  question: string;
  suggestedOptions?: string[];
}): Promise<{ note: TuningNote }> {
  return request('/api/automation/tuning', { method: 'POST', body: input });
}

export function answerTuningNoteApi(
  id: number,
  input: { answer: string; status?: 'answered' | 'applied'; injectToAi?: boolean },
): Promise<{ note: TuningNote }> {
  return request(`/api/automation/tuning/${id}/answer`, { method: 'POST', body: input });
}

export function updateTuningNoteApi(
  id: number,
  patch: { status?: TuningStatus; injectToAi?: boolean; userAnswer?: string | null },
): Promise<{ note: TuningNote }> {
  return request(`/api/automation/tuning/${id}`, { method: 'PATCH', body: patch });
}

export async function getSelfHealStatusApi(): Promise<{ lastReport: SelfHealReport | null }> {
  const raw = await request<{ report?: SelfHealReport | null; lastReport?: SelfHealReport | null }>(
    '/api/automation/self-heal',
  );
  return { lastReport: raw.report ?? raw.lastReport ?? null };
}

export function runSelfHealApi(
  input: { dryRun?: boolean; allowEscalate?: boolean; refreshLocalHistory?: boolean } = {},
): Promise<{ report: SelfHealReport }> {
  return request('/api/automation/self-heal/run', { method: 'POST', body: input, timeoutMs: 60_000 });
}

/* ------------------------------------------------------------ Board Intelligence, Workstreams & Experience Distillation */

export function getBoardIntelligenceApi(includeArchived = false): Promise<{
  workstreams: WorkstreamView[];
  proposals: LifecycleProposalView[];
}> {
  return request(`/api/board/intelligence${query({ includeArchived: includeArchived ? 1 : undefined })}`);
}

export function evolveBoardApi(input: {
  autoApplyHighConfidence?: boolean;
  distillReleasedBugs?: boolean;
} = {}): Promise<{
  result: BoardEvolutionResult;
  workstreams: WorkstreamView[];
  proposals: LifecycleProposalView[];
}> {
  return request('/api/board/evolve', { method: 'POST', body: input, timeoutMs: 120_000 });
}

export function ungroupWorkstreamApi(id: string): Promise<{
  ungrouped: boolean;
  id?: string;
  suggestedQuickTags?: string[];
}> {
  return request(`/api/board/workstreams/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function resolveLifecycleProposalApi(
  id: number,
  action: 'apply' | 'dismiss',
): Promise<{ proposal: LifecycleProposalView; item?: Item | null }> {
  return request(`/api/board/proposals/${id}/resolve`, { method: 'POST', body: { action } });
}

export interface DistillExperienceResult {
  runId: string;
  scannedBugs: number;
  createdRootCauses: RootCause[];
  createdRules: Rule[];
  autoActivatedRules: Rule[];
  autoRetiredRules: Rule[];
  skipped: number;
  failed: number;
  budgetExceeded: boolean;
}

export function distillExperienceApi(
  input: { limit?: number; includeOpenFixed?: boolean } = {},
): Promise<DistillExperienceResult> {
  return request('/api/experience/distill', { method: 'POST', body: input, timeoutMs: 120_000 });
}

export function confirmRuleApi(id: number): Promise<{ rule: Rule }> {
  return request(`/api/rules/${id}/confirm`, { method: 'POST', body: {} });
}

export function updateRulePropagationApi(
  id: number,
  propagation: RulePropagation,
): Promise<{ rule: Rule }> {
  return request(`/api/rules/${id}/propagation`, {
    method: 'PATCH',
    body: { propagation },
  });
}

export function retireRuleApi(
  id: number,
  input: { reason?: string; sessionId?: string } = {},
): Promise<{ rule: Rule; negativeSampleId?: number | null; suggestedQuickTags?: string[] }> {
  return request(`/api/rules/${id}/retire`, { method: 'POST', body: input });
}

export function retireCandidateRulesApi(
  input: { ids?: number[]; projectKey?: string; reason?: string } = {},
): Promise<{ retiredIds: number[] }> {
  return request('/api/rules/retire-candidates', { method: 'POST', body: input });
}

export function confirmRootCauseApi(id: number): Promise<{ rootCause: RootCause }> {
  return request(`/api/root-causes/${id}/confirm`, { method: 'POST', body: {} });
}

export function deleteDraftRootCauseApi(id: number): Promise<{ id: number; bugItemId: string }> {
  return request(`/api/root-causes/${id}`, { method: 'DELETE' });
}

export interface SystemEvalResponse {
  eval: InstallationEvalConfig;
  tokenBudget: NonNullable<DualTokenSummary['sessionEval']> | null;
  cliAvailability: {
    claudeCli: { available: boolean; details: string };
    codexCli: { available: boolean; details: string };
  } | null;
}

export function getSystemEvalApi(probe = true): Promise<SystemEvalResponse> {
  return request(`/api/system/eval${query({ probe: probe ? 1 : 0 })}`, { timeoutMs: 12_000 });
}

export function saveSystemEvalApi(
  patch: Partial<InstallationEvalConfig>,
): Promise<{
  eval: InstallationEvalConfig;
  tokenBudget: NonNullable<DualTokenSummary['sessionEval']> | null;
}> {
  return request('/api/system/eval', { method: 'PUT', body: patch });
}

export interface SessionEvalResponse {
  status: 'evaluated' | 'staged' | 'none';
  evalDetail: SessionEvalDetail | null;
  stagedCandidate: EvalCandidateSnapshot | null;
  canMarkOutcome?: boolean;
  localizing?: boolean;
  needsLocalization?: boolean;
}

export function getSessionEvalApi(
  sessionId: string,
  opts: { locale?: LocaleCode } = {},
): Promise<SessionEvalResponse> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/eval${query(opts)}`,
  );
}

export function localizeSessionEvalApi(
  sessionId: string,
  opts: { locale?: LocaleCode; force?: boolean } = {},
): Promise<{
  localized: boolean;
  evalDetail: SessionEvalDetail;
  canMarkOutcome?: boolean;
}> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/eval/localize`, {
    method: 'POST',
    body: opts,
    timeoutMs: 90_000,
  });
}

export function escalateEvalFindingApi(
  sessionId: string,
  opts: {
    reviewId?: number;
    findingId?: string;
    focusApp?: boolean;
    locale?: LocaleCode;
  } = {},
): Promise<{
  escalated: boolean;
  alreadyEscalated: boolean;
  item: Item | null;
  dispatchedSessionId: string | null;
  runtimeId: string | null;
  evalDetail: SessionEvalDetail | null;
}> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/eval/escalate`, {
    method: 'POST',
    body: opts,
    timeoutMs: 60_000,
  });
}

export function runSessionEvalApi(
  sessionId: string,
  opts: { runJudges?: boolean; forceJudges?: boolean; locale?: LocaleCode } = {},
): Promise<{
  evalDetail: SessionEvalDetail;
  canMarkOutcome?: boolean;
  judgeRun?: EvalJudgeRunSummary;
}> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/eval`, {
    method: 'POST',
    body: opts,
    timeoutMs: 180_000,
  });
}

export function submitEvalFindingVerdictApi(
  sessionId: string,
  reviewId: number,
  findingId: string,
  verdict: 'confirmed' | 'false_positive',
): Promise<{ evalDetail: SessionEvalDetail }> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/eval/findings/${reviewId}/${encodeURIComponent(findingId)}/verdict`,
    { method: 'POST', body: { verdict } },
  );
}

export function updateSessionHumanOutcomeApi(
  sessionId: string,
  outcome: HumanOutcome,
  reason?: string,
): Promise<{ harvest: SessionHarvest }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/outcome`, {
    method: 'POST',
    body: { outcome, ...(reason ? { reason } : {}) },
  });
}

export function listEvalSessionsApi(opts: {
  projectKey?: string;
  modelId?: string;
  limit?: number;
} = {}): Promise<{ evals: SessionEvalRecord[] }> {
  return request(`/api/eval/sessions${query(opts)}`);
}

export function listEvalSessionSummariesApi(opts: {
  windowDays?: number;
  filter?: EvalSessionSummaryFilter;
  projectKey?: string;
  modelId?: string;
  difficultyGroup?: EvalSessionSummaryDifficultyGroup;
  difficultyTier?: EvalDifficultyTier;
  judgeModel?: string;
  crossFamilyOnly?: boolean;
  limit?: number;
  offset?: number;
} = {}): Promise<EvalSessionSummaryResponse> {
  const { crossFamilyOnly, ...rest } = opts;
  return request(
    `/api/eval/sessions${query({
      view: 'summary',
      ...rest,
      ...(crossFamilyOnly ? { crossFamilyOnly: '1' } : {}),
    })}`,
  );
}

export function recompileTopicApi(topicId: number): Promise<{ ok: true; topic: TopicView }> {
  return request(`/api/knowledge/topics/${topicId}/recompile`, {
    method: 'POST',
    timeoutMs: 90_000,
  });
}

export function getEvalLeaderboardApi(opts: {
  windowDays?: number;
  projectKey?: string;
} = {}): Promise<EvalLeaderboardSummary> {
  return request(`/api/eval/leaderboard${query(opts)}`);
}

export function clearDraftRootCausesApi(projectKey?: string): Promise<{ deletedCount: number }> {
  return request(`/api/root-causes/drafts${query({ projectKey })}`, { method: 'DELETE' });
}

export type OutboxTier = 'L0' | 'L1' | 'L2';
export type OutboxCategory =
  | 'approval_request'
  | 'decision_fork'
  | 'delivery_ready'
  | 'daily_brief'
  | 'progress_card'
  | 'patrol_alert'
  | 'internal';
export type OutboxStatus = 'pending' | 'dispatched' | 'acked' | 'suppressed' | 'expired';

export interface OutboxMessageView {
  id: string;
  dedupKey: string | null;
  tier: OutboxTier;
  category: OutboxCategory;
  title: string;
  body: string;
  drilldownRef: string | null;
  itemId: string | null;
  sessionId: string | null;
  projectKey: string | null;
  status: OutboxStatus;
  deliveryCursor: number;
  ackedAt: string | null;
  dispatchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxUnreadSummary {
  latestCursor: number;
  unreadL1: number;
  unreadL2: number;
  pendingCount: number;
}

export function getOutboxSummaryApi(sinceCursor?: number): Promise<OutboxUnreadSummary> {
  return request(`/api/outbox/summary${query({ sinceCursor })}`);
}

export function listOutboxMessagesApi(opts: {
  tier?: OutboxTier;
  unackedOnly?: boolean;
  limit?: number;
} = {}): Promise<{ messages: OutboxMessageView[]; summary: OutboxUnreadSummary }> {
  return request(
    `/api/outbox${query({
      tier: opts.tier,
      unackedOnly: opts.unackedOnly ? '1' : undefined,
      limit: opts.limit,
    })}`,
  );
}

export function ackOutboxMessageApi(id: string): Promise<{ message: OutboxMessageView }> {
  return request(`/api/outbox/${encodeURIComponent(id)}/ack`, {
    method: 'POST',
    body: { actor: 'human', device: 'web' },
  });
}

export function ackOutboxCursorApi(
  cursor: number,
  tier?: 'L1' | 'L2',
): Promise<{ ackedCount: number; cursor: number }> {
  return request('/api/outbox/ack-cursor', {
    method: 'POST',
    body: { cursor, actor: 'human', device: 'web', ...(tier ? { tier } : {}) },
  });
}
