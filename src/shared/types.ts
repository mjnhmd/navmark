/**
 * NavMark core shared domain, ledger, history, verification, and UI contract types.
 *
 * Database columns use snake_case; TypeScript interfaces use camelCase.
 * Strict port isolation: NavMark defaults to 127.0.0.1:4790 (never 4780).
 */

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4790;

export type LocaleCode = 'en' | 'zh-CN';
export type LocalizedText = string | { en: string; 'zh-CN': string };

export function resolveLocalizedText(value: LocalizedText, locale: LocaleCode = 'en'): string {
  if (typeof value === 'string') return value;
  return locale === 'zh-CN' ? value['zh-CN'] || value.en : value.en || value['zh-CN'];
}

export const ITEM_KINDS = ['requirement', 'bug'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/**
 * 5-stage item lifecycle: developing -> pending_test -> testing -> pending_release -> released.
 * Blocked items remain in their current stage with a non-empty `blockedReason`.
 */
export const ITEM_STATUSES = [
  'developing',
  'pending_test',
  'testing',
  'pending_release',
  'released',
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const ITEM_STATUS_LABELS_EN: Record<ItemStatus, string> = {
  developing: 'Developing',
  pending_test: 'Pending Test',
  testing: 'Testing',
  pending_release: 'Pending Release',
  released: 'Released',
};

export const ITEM_STATUS_LABELS_ZH: Record<ItemStatus, string> = {
  developing: '开发中',
  pending_test: '待测试',
  testing: '测试中',
  pending_release: '待上线',
  released: '已上线',
};

/** Default labels map (compatible with legacy callers; UI uses i18n dictionary). */
export const ITEM_STATUS_LABELS: Record<ItemStatus, string> = ITEM_STATUS_LABELS_EN;

export const LEGACY_STATUS_MAP: Record<string, ItemStatus> = {
  todo: 'developing',
  doing: 'developing',
  blocked: 'developing',
  done: 'pending_test',
  abandoned: 'released',
};

export const CHECKOUT_KINDS = ['clone', 'worktree', 'submodule', 'folder'] as const;
export type CheckoutKind = (typeof CHECKOUT_KINDS)[number];

export const EVIDENCE_LEVELS = ['candidate', 'supported', 'confirmed'] as const;
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number];

export const RULE_STATUSES = ['candidate', 'active', 'retired', 'superseded'] as const;
export type RuleStatus = (typeof RULE_STATUSES)[number];

export const BUILTIN_LAUNCH_TARGETS = ['claude', 'codex', 'cursor', 'windsurf'] as const;
export type BuiltinLaunchTarget = (typeof BUILTIN_LAUNCH_TARGETS)[number];
/** Extensible launch target identifier (built-in or plugin-registered). */
export type LaunchTarget = BuiltinLaunchTarget | (string & {});
export const LAUNCH_TARGETS = BUILTIN_LAUNCH_TARGETS;

export interface LaunchResult {
  target: LaunchTarget;
  subject: 'item' | 'project';
  projectKey: string | null;
  cwd: string | null;
  branch: string | null;
  prompt: string | null;
  command: string | null;
  opened: string | null;
  clipboardCopied: boolean;
  message: string;
}

export interface ItemCopyResult {
  itemId: string;
  chars: number;
  copiedByServer: boolean;
  text: string | null;
  gaps: string[];
  message: string;
}

export const ACTORS = ['human', 'ai', 'cli', 'scanner', 'hook', 'mcp', 'plugin'] as const;
export type Actor = (typeof ACTORS)[number] | `ai:${string}` | `plugin:${string}`;

export const COLLECT_STATES = ['pending', 'running', 'succeeded', 'failed'] as const;
export type CollectState = (typeof COLLECT_STATES)[number];

export const TRUSTED_COMMAND_KINDS = ['setup', 'check', 'test'] as const;
export type TrustedCommandKind = (typeof TRUSTED_COMMAND_KINDS)[number];

export interface TrustedCommandSpec {
  label: string;
  kind: TrustedCommandKind;
  executable: string;
  args: string[];
  cwdRel?: string | null;
}

export interface Project {
  id: number;
  projectKey: string;
  host: string;
  owner: string;
  repo: string;
  displayName: string;
  alias: string | null;
  archived: boolean;
  pinned: boolean;
  lifecycleProfile?: string | null;
  trustedCommands?: TrustedCommandSpec[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CheckoutSummary {
  id: number;
  kind: CheckoutKind;
  path: string;
  deviceId?: string | null;
  exists: boolean;
  state: string;
  defaultBranch: string | null;
  lastFetchAt: string | null;
  refsObservedAt: string | null;
}

export interface ProjectSummary extends Project {
  itemTotal: number;
  itemOpen: number;
  itemBlocked: number;
  checkoutCount: number;
  checkouts: CheckoutSummary[];
  lastFetchAt: string | null;
  refsObservedAt: string | null;
}

export const PROJECT_RELATION_KINDS = ['dependency', 'implementation', 'workspace_package'] as const;
export type ProjectRelationKind = (typeof PROJECT_RELATION_KINDS)[number];

export interface ProjectRelation {
  id: number;
  sourceProjectKey: string;
  targetProjectKey: string;
  kind: ProjectRelationKind;
  label: string;
  note: string | null;
  triggers?: string[];
}

export interface CommitRecord {
  sha: string;
  subject: string;
  branch: string | null;
  observedAt: string;
  projectKey: string;
  author?: string | null;
  authoredAt?: string | null;
  committedAt?: string | null;
  parents?: string[];
  sourceId?: number;
  association?: string;
  checkoutId?: number;
}

export interface GitHistoryPage {
  commits: CommitRecord[];
  nextOffset: number | null;
  branches: string[];
  mode: 'local' | 'snapshot';
  warning: string | null;
  scope: string;
  checkoutId?: number;
  checkouts?: { id: number; path: string }[];
}

export interface GitCommitDetail extends CommitRecord {
  message: string;
  files: string[];
  diff: string;
  truncated: boolean;
}

export interface UniverseAttribution {
  bugItemId: string;
  candidateItemId: string | null;
  candidateCommitSha: string | null;
  level: EvidenceLevel;
  basis: string;
}

export interface UniverseData {
  projects: ProjectSummary[];
  items: Item[];
  workstreams: WorkstreamView[];
  itemRelations: ItemRelation[];
  relations: ProjectRelation[];
  attributions: UniverseAttribution[];
}

export const BUG_ORIGIN_KINDS = ['independent', 'regression', 'external_report', 'monitoring'] as const;
export type BugOriginKind = (typeof BUG_ORIGIN_KINDS)[number];

export const ITEM_RELATION_KINDS = ['affects', 'depends_on', 'related_to', 'duplicate_of'] as const;
export type ItemRelationKind = (typeof ITEM_RELATION_KINDS)[number];

export interface BugOrigin {
  kind: BugOriginKind;
  note: string | null;
  updatedAt: string;
}

export interface ItemRelation {
  id: number;
  sourceItemId: string;
  targetItemId: string;
  kind: ItemRelationKind;
  blocking: boolean;
  basis: string;
  createdAt: string;
}

export interface ItemRelationView extends ItemRelation {
  direction: 'outgoing' | 'incoming';
  item: Item;
}

export interface DeliveryEntry {
  text: string;
  done: boolean;
}

export interface ItemProjectLink {
  projectKey: string;
  projectId: number;
  note: string | null;
  delivery: DeliveryEntry[];
  displayName?: string;
  alias?: string | null;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}

export interface ItemBranchLink {
  id: number;
  projectKey: string | null;
  branchName: string;
  commitSha: string | null;
  observedAt: string;
  checkoutId?: number | null;
  repoUrl?: string | null;
  branchUrl?: string | null;
  compareUrl?: string | null;
  baseBranch?: string | null;
  compareNote?: string | null;
}

export type HistoryBackendKind = 'builtin' | 'legacy' | 'plugin';

export interface ItemHistoryLink {
  id: number;
  itemId: string;
  backend: HistoryBackendKind;
  harness: string;
  sessionId: string;
  deviceId: string;
  projectKey: string | null;
  historyProject: string | null;
  sessionTitle: string | null;
  sessionAt: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Item {
  projectKeys?: string[];
  affectedItemIds?: string[];
  blockingItemIds?: string[];
  blockedByItemIds?: string[];
  bugOriginKind?: BugOriginKind | null;
  id: string;
  kind: ItemKind;
  title: string;
  description: string;
  status: ItemStatus;
  priority: number;
  acceptance: string | null;
  latestProgress: string | null;
  nextStep: string | null;
  blockedReason: string | null;
  impact: string | null;
  testFocus: string | null;
  reproductionSteps: string | null;
  trackerType: string | null;
  trackerKey: string | null;
  trackerUrl: string | null;
  metadata?: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceRef {
  id: number;
  kind: string;
  path: string | null;
  commitSha: string | null;
  sourceVersion: string | null;
  contentDigest: string | null;
  excerpt: string | null;
  observedAt: string;
  state: string;
  role: string;
  note: string | null;
}

export const VERIFICATION_RESULTS = ['passed', 'failed', 'not_tested', 'stale'] as const;
export type VerificationResult = (typeof VERIFICATION_RESULTS)[number];

export const ATTESTATION_TIERS = ['host_attested', 'hook_attested', 'human', 'unattested'] as const;
export type AttestationTier = (typeof ATTESTATION_TIERS)[number];

export interface ItemVerificationCheck {
  id: number;
  checkName: string;
  environment: string;
  round: string;
  result: VerificationResult;
  attestationTier: AttestationTier;
  commandSpec?: TrustedCommandSpec | null;
  exitCode?: number | null;
  runmarkSha?: string | null;
  codeFingerprint?: string | null;
  invalidatedReason?: string | null;
  evidence: string | null;
  checkedAt: string | null;
  actor: string;
  createdAt: string;
  updatedAt: string;
  applicability: 'current' | 'stale' | 'unknown';
}

export interface RevisionEntry {
  version: number;
  actor: string;
  source?: string | null;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  at: string;
}

export interface Attribution {
  id: number;
  candidateItemId: string | null;
  candidateCommitSha: string | null;
  level: EvidenceLevel;
  basis: string;
  counterEvidence: string | null;
  missingEvidence: string | null;
  observedAt: string;
  projectKey?: string | null;
}

export const ROOT_CAUSE_STATES = ['draft', 'auto_verified', 'confirmed'] as const;
export type RootCauseState = (typeof ROOT_CAUSE_STATES)[number];

export interface RootCause {
  id: number;
  bugItemId: string;
  projectKeys?: string[];
  category: string;
  mechanism: string;
  scope: string | null;
  avoidance: string | null;
  verification: string | null;
  state: RootCauseState;
  trajectoryDigest?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type KeyFactTone = 'person' | 'domain' | 'meta' | 'link';

export interface SchemaKeyFact {
  key: string;
  label: LocalizedText;
  value: string;
  url?: string | null;
  tone?: KeyFactTone;
  priority?: number;
}

/** Alias kept for ergonomics in domain/UI layers. */
export type ItemKeyFact = SchemaKeyFact;

export interface ItemPlainBrief {
  itemId: string;
  situation: string;
  symptom: string;
  cause: string;
  fix: string;
  keyFacts: SchemaKeyFact[];
  /** Settled / confirmed decisions (kept distinct from explored hypotheses). */
  confirmedDecisions?: string[];
  /** Tentative hypotheses, explored options, or rejected alternatives. */
  exploredOptions?: string[];
  source: 'ai' | 'fallback' | 'plugin';
  sourceDigest: string;
  stale: boolean;
  model: string | null;
  generatedAt: string;
}

export type BuiltinDocProvider =
  | 'repo'
  | 'github'
  | 'gitlab'
  | 'confluence'
  | 'figma'
  | 'notion'
  | 'google_docs'
  | 'web';
export type ItemDocProvider = BuiltinDocProvider | (string & {});

export interface ItemDocRef {
  id: string;
  kind: 'repo_doc' | 'external_url';
  title: string;
  subtitle?: string | null;
  path?: string | null;
  url?: string | null;
  projectKey?: string | null;
  sourceId?: number | null;
  state?: string | null;
  openable: boolean;
  origin: 'evidence' | 'indexed' | 'mentioned';
  provider: ItemDocProvider;
  providerLabel?: LocalizedText;
}

export interface ItemDetectedBranch {
  branchName: string;
  projectKey: string | null;
  source: 'agent_session' | 'commit' | 'mentioned';
  commitSha?: string | null;
  branchUrl?: string | null;
  compareUrl?: string | null;
  baseBranch?: string | null;
}

export interface ProjectBranchSummary {
  branchName: string;
  headSha: string | null;
  isDefault: boolean;
  itemIds: string[];
  branchUrl: string | null;
  compareUrl: string | null;
  baseBranch: string | null;
  observedAt: string | null;
}

export interface ProjectRuleBrief {
  id: number;
  title: string;
  dimension: RuleDimension;
  propagation?: RulePropagation;
  cue?: string;
  cueGlobs?: string[];
  mechanism?: string;
  action: string;
  sourceBugs?: string[];
  injectedCount?: number;
  helpedCount: number;
  hurtCount?: number;
  updatedAt?: string;
}

export interface ExternalOriginImage {
  index: number;
  url: string;
  alt?: string;
}

export interface ExternalOriginMessage {
  sender: string;
  tsMs: number | null;
  markdownText: string;
  recalled?: boolean;
  images?: ExternalOriginImage[];
}

/**
 * Schema-driven external origin thread rendered by `<ItemExternalOrigins />` without custom React builds.
 */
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

export interface ExternalTrackerLink {
  trackerId: string;
  label: LocalizedText;
  key: string;
  url: string | null;
}

export interface ItemWorkdir {
  projectKey: string;
  path: string;
  branch: string | null;
  deviceId: string | null;
  exists: boolean;
}

export interface ItemDetail extends Item {
  projects: ItemProjectLink[];
  branches: ItemBranchLink[];
  workdir?: ItemWorkdir | null;
  plainBrief?: ItemPlainBrief | null;
  trackerBaseUrl?: string | null;
  trackerLinks?: ExternalTrackerLink[];
  linkedDocs?: ItemDocRef[];
  detectedBranches?: ItemDetectedBranch[];
  externalOrigins?: ExternalOriginThread[];
  historyLinks: ItemHistoryLink[];
  evidence: EvidenceRef[];
  revisions: RevisionEntry[];
  attributions: Attribution[];
  rootCauses: RootCause[];
  itemRelations: ItemRelationView[];
  bugOrigin: BugOrigin | null;
  verificationChecks?: ItemVerificationCheck[];
  unverified: boolean;
  relatedItems?: Item[];
  commits?: CommitRecord[];
}

export const RULE_DIMENSIONS = ['inv', 'dom'] as const;
export type RuleDimension = (typeof RULE_DIMENSIONS)[number];

export const RULE_CONFIDENCES = ['high', 'medium', 'low'] as const;
export type RuleConfidence = (typeof RULE_CONFIDENCES)[number];

export const RULE_PROPAGATIONS = ['local', 'cross_repo'] as const;
export type RulePropagation = (typeof RULE_PROPAGATIONS)[number];

export interface RuleCodeRef {
  projectKey?: string;
  path: string;
  line: number;
  fileDigest: string;
}

export const ARCH_CONTRACT_MODES = ['observe', 'enforce'] as const;
export type ArchContractMode = (typeof ARCH_CONTRACT_MODES)[number];

export const ARCH_EVAL_STATUSES = ['pass', 'fail', 'pending_decision', 'waived'] as const;
export type ArchEvalStatus = (typeof ARCH_EVAL_STATUSES)[number];

export type ArchAssertSpec =
  | {
      kind: 'forbid_builtin_modules';
      runtime: 'node';
      includeTypeImports?: boolean;
      includeDynamicLiterals?: boolean;
    }
  | {
      kind: 'forbid_module_edge';
      fromModule: string;
      toModule: string;
      allowTypeOnly?: boolean;
    }
  | {
      kind: 'require_module_edge';
      fromModule: string;
      toModule: string;
    }
  | {
      kind: 'remove_module_edge';
      fromModule: string;
      toModule: string;
    }
  | {
      kind: 'command_with_test_anchor';
      trustedCommandKind: 'check' | 'test';
      commandLabel?: string;
      testFile: string;
      anchorText: string;
    }
  | {
      kind: 'require_readonly_capability';
      stage?: 'forensic' | 'review';
      adapterGlobs?: string[];
    };

export interface ArchCheckSpec {
  id: string;
  title: string;
  scopeGlobs?: string[];
  assert: ArchAssertSpec;
}

export interface Rule {
  id: number;
  projectKey?: string | null;
  dimension?: RuleDimension;
  propagation?: RulePropagation;
  title: string;
  cue?: string;
  cueGlobs?: string[];
  codeRefs?: RuleCodeRef[];
  checkSpec?: ArchCheckSpec | null;
  mechanism: string;
  scope: string | null;
  action: string;
  confidence?: RuleConfidence;
  status: RuleStatus;
  supersededBy: number | null;
  sourceBugs: string[];
  projectKeys?: string[];
  evidence: string | null;
  confirmedBy: string | null;
  confirmedAt: string | null;
  injectedCount?: number;
  helpedCount?: number;
  hurtCount?: number;
  falseTriggerCount?: number;
  inScopeNoEffectCount?: number;
  confoundedCount?: number;
  lastInjectedAt?: string | null;
  lastHelpedAt?: string | null;
  negativeFingerprint?: string | null;
  retiredReason?: string | null;
  utilityScore?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ActivityGroup {
  id: number;
  projectKey: string | null;
  checkoutPath: string;
  branchName: string;
  windowStart: string;
  windowEnd: string;
  commitCount: number;
  headSha: string | null;
  subjects: string[];
  files: string[];
  state: 'open' | 'linked' | 'created' | 'ignored';
  itemId: string | null;
  ignoreReason: string | null;
  updatedAt: string;
}

export interface SearchHit {
  type: 'item' | 'source' | 'project';
  id: string;
  title: string;
  snippet: string | null;
  reason: string;
  status: string | null;
  projects: string[];
  freshness: string | null;
  itemIds?: string[];
  openableDoc?: boolean;
}

export interface WorkbenchGroup {
  doing: Item[];
  blocked: Item[];
  recentDone: Item[];
  counts: Record<ItemStatus, number>;
  pending: {
    activities: number;
    candidateRules: number;
    failedSummaries: number;
    failedCollects: number;
  };
  freshness: {
    lastIndexAt: string | null;
    refsObservedAt: string | null;
    note: string;
  };
}

// ============================================================================
// Agent Sessions, Worktrees, Trajectory Harvest & Self-Evolution Contracts
// ============================================================================

export const AGENT_SESSION_ROLES = ['main', 'forensic', 'review', 'helper'] as const;
export type AgentSessionRole = (typeof AGENT_SESSION_ROLES)[number];

export const AGENT_SESSION_ORIGINS = [
  'navmark_manual',
  'navmark_auto',
  'hook_passive',
  'mcp_passive',
  'external',
] as const;
export type AgentSessionOrigin = (typeof AGENT_SESSION_ORIGINS)[number];

export interface AgentSessionRecord {
  sessionId: string;
  parentSessionId: string | null;
  sessionRole: AgentSessionRole;
  runtimePlugin: string;
  origin: AgentSessionOrigin;
  projectKey: string | null;
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  itemId: string | null;
  inboxEventRef: string | null;
  title: string;
  status: string;
  provider: string | null;
  model: string | null;
  link: string | null;
  settled: boolean;
  archiveBlocked: boolean;
  ephemeralReadonly: boolean;
  turnCount: number;
  pendingRequestCount: number;
  lastUserMessage: string | null;
  lastAssistantMessage: string | null;
  changedFiles: string[];
  preRunmark: WorkspaceRunmark | null;
  runContextDir: string | null;
  harvestedUpdatedAt: string | null;
  externalCreatedAt: string | null;
  externalUpdatedAt: string | null;
  lastSyncedAt: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export const MANAGED_WORKTREE_STATUSES = [
  'active',
  'ready_cleanup',
  'stale_dirty',
  'cleaned',
  'missing',
] as const;
export type ManagedWorktreeStatus = (typeof MANAGED_WORKTREE_STATUSES)[number];

export interface ManagedWorktreeRecord {
  id: number;
  projectKey: string;
  repoRoot: string;
  worktreePath: string;
  branch: string | null;
  baseBranch: string | null;
  sessionId: string | null;
  itemId: string | null;
  managedBy: string;
  status: ManagedWorktreeStatus;
  dirtyCount: number;
  dirtyFiles: string[];
  lastCheckedAt: string | null;
  cleanedAt: string | null;
  cleanReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export const REVIEW_VERDICTS = ['pass', 'conditional', 'block', 'skipped_fallback'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const HUMAN_OUTCOMES = [
  'pending',
  'accepted',
  'reworked',
  'rolled_back',
  'abandoned',
] as const;
export type HumanOutcome = (typeof HUMAN_OUTCOMES)[number];

export const HARVEST_SOURCES = [
  'structured_schema',
  'mcp_callback',
  'hook_events',
  'fenced_legacy',
  'deterministic',
] as const;
export type HarvestSource = (typeof HARVEST_SOURCES)[number];

export interface ForensicBriefPayload {
  hypothesis: string;
  keyEvidence: string[];
  suspectFiles: string[];
  logSources: string[];
}

export interface ReviewFindingEntry {
  severity: 'must_fix' | 'should_fix' | 'nit';
  file?: string | null;
  summary: string;
  fixedInRework?: boolean;
}

export interface HarvestedCommandRun {
  cmd: string;
  matchedContract: TrustedCommandKind | null;
  outputExcerpt?: string | null;
  corroborated: boolean;
  passed: boolean | null;
  exitCode?: number | null;
}

export interface TrajectoryDetour {
  kind: 'failed_cmd' | 'wrong_hypothesis' | 'review_block' | 'pre_dirty_violation';
  detail: string;
  file?: string | null;
}

export interface WorkspaceRunmark {
  headSha: string | null;
  branch: string | null;
  dirtyFileHashes: Record<string, string>;
  inputsFingerprint?: string | null;
  codeFingerprint?: string | null;
  capturedAt: string;
}

export interface RunmarkStalenessExplanation {
  status: 'fresh' | 'stale' | 'incomplete';
  whyStale: string | null;
  changedReasons?: string[];
}

export interface SessionHarvest {
  sessionId: string;
  itemId: string | null;
  projectKey: string | null;
  runContextDir: string | null;
  injectedTopicIds: number[];
  forensicSessionId: string | null;
  forensicBrief: ForensicBriefPayload | null;
  reviewSessionId: string | null;
  reviewVerdict: ReviewVerdict | null;
  reviewFindings: ReviewFindingEntry[];
  reworkCommitsCount: number;
  commandsRan: HarvestedCommandRun[];
  detours: TrajectoryDetour[];
  commitShas: string[];
  finalChangedFiles: string[];
  postRunmark: WorkspaceRunmark | null;
  humanOutcome: HumanOutcome;
  harvestSource: HarvestSource;
  distilledDigest: string;
  distilledAt: string | null;
  externalUpdatedAt: string | null;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export const RULE_MOUNT_TIERS = ['inline', 'on_demand_read'] as const;
export type RuleMountTier = (typeof RULE_MOUNT_TIERS)[number];

export const RULE_EVALUATION_VERDICTS = [
  'pending',
  'helped',
  'hurt',
  'no_effect',
  'confounded',
] as const;
export type RuleEvaluationVerdict = (typeof RULE_EVALUATION_VERDICTS)[number];

export interface RuleEvaluation {
  id: number;
  ruleId: number;
  ruleTitle?: string;
  ruleCue?: string;
  ruleAction?: string;
  ruleDimension?: RuleDimension;
  sessionId: string;
  itemId: string | null;
  mountTier: RuleMountTier;
  cueScore: number;
  actuallyRead: boolean;
  verdict: RuleEvaluationVerdict;
  evidence: string | null;
  evaluatedAt: string | null;
  isCrossRepo?: boolean;
  createdAt: string;
}

export const TUNING_CATEGORIES = [
  'decision_blocker',
  'workbench_issue',
  'improvement',
  'release_rule',
  'worktree_policy',
  'triage_rule',
  'lifecycle_rule',
  'project_mapping',
  'noise_filter',
  'prompt_hint',
] as const;
export type TuningCategory = (typeof TUNING_CATEGORIES)[number];

export const NEGATIVE_SAMPLE_MODULES = [
  'inbox',
  'board_lifecycle',
  'board_workstream',
  'experience',
  'knowledge',
  'agent_execution',
] as const;
export type NegativeSampleModule = (typeof NEGATIVE_SAMPLE_MODULES)[number];

export const NEGATIVE_SAMPLE_SOURCE_KINDS = [
  'step_undo',
  'manual_status_rollback',
  'manual_inbox_override',
  'wrong_repo_reroute',
  'manual_project_reassign',
  'plugin_learning',
  'rule_retire',
  'workstream_ungroup',
  'session_rollback',
  'review_block',
  'topic_thumbs_down',
] as const;
export type NegativeSampleSourceKind = (typeof NEGATIVE_SAMPLE_SOURCE_KINDS)[number];

export interface NegativeSample {
  id: number;
  module: NegativeSampleModule;
  projectKey: string | null;
  sourceKind: NegativeSampleSourceKind;
  sourceRef: string;
  targetKind: string;
  targetId: string;
  aiWrongAction: string;
  humanRightAction: string;
  featureSignature: string;
  signalDigest: string | null;
  contextSnapshot: Record<string, unknown>;
  counterExample: string;
  userTag: string | null;
  active: boolean;
  hitCount: number;
  consolidatedNoteId: number | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// Workstreams, Lifecycle Proposals & Generic Inbox
// ============================================================================

export type WorkstreamGroupingBasis = 'branch' | 'agent_session' | 'ai_semantic' | 'manual';
export type LifecycleProposalState = 'pending' | 'applied' | 'dismissed' | 'auto_applied';

export interface WorkstreamMemberView {
  itemId: string;
  role: 'primary' | 'member';
  addedReason: string | null;
  title: string;
  kind: ItemKind;
  status: ItemStatus;
  blockedReason: string | null;
  latestProgress: string | null;
  updatedAt: string;
}

export interface WorkstreamView {
  id: string;
  title: string;
  projectKey: string | null;
  branchName: string | null;
  agentSessionId: string | null;
  groupingBasis: WorkstreamGroupingBasis;
  status: 'active' | 'released' | 'archived';
  summary: string | null;
  members: WorkstreamMemberView[];
  createdAt: string;
  updatedAt: string;
}

export interface AutomationEvidence {
  label: string;
  detail: string;
  ref?: string;
}

export interface LifecycleProposalView {
  id: number;
  itemId: string;
  itemTitle: string;
  itemKind: ItemKind;
  currentStatus: ItemStatus;
  proposedStatus: ItemStatus;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  evidence: AutomationEvidence[];
  signalSources: string[];
  state: LifecycleProposalState;
  runId: string | null;
  stepId: number | null;
  createdAt: string;
  resolvedAt: string | null;
}

export const INBOX_CHANNEL_TYPES = [
  'issue',
  'pr',
  'group_chat',
  'direct_chat',
  'webhook',
  'alert',
] as const;
export type InboxChannelType = (typeof INBOX_CHANNEL_TYPES)[number];

export const INBOX_EVENT_KINDS = [
  'bug',
  'requirement',
  'question',
  'progress',
  'noise',
] as const;
export type InboxEventKind = (typeof INBOX_EVENT_KINDS)[number];

export const INBOX_HANDLING_STATUSES = ['pending', 'processed', 'ignored'] as const;
export type InboxHandlingStatus = (typeof INBOX_HANDLING_STATUSES)[number];

export interface DispatchFailureInfo {
  error: string;
  at: string;
  runId?: string | null;
  action?: string | null;
}

export interface InboxEventRecord {
  id: string;
  sourcePlugin: string;
  externalEventId: string;
  channelId: string | null;
  channelType: InboxChannelType;
  channelName: string;
  sender: string;
  title: string;
  kind: InboxEventKind;
  handlingStatus: InboxHandlingStatus;
  handlingSource: string | null;
  handlingReason: string | null;
  trackerKey: string | null;
  trackerUrl: string | null;
  firstTsMs: number;
  lastTsMs: number;
  messageCount: number;
  inputFingerprint: string;
  linkedItemId: string | null;
  duplicateItemId: string | null;
  dispatchedSessionId: string | null;
  lastDispatchFailure?: DispatchFailureInfo | null;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface InboxSignalRecord {
  id: number;
  sourcePlugin: string;
  signalId: string;
  channelId: string;
  channelType: string;
  channelName: string;
  sender: string;
  isSelf: boolean;
  tsMs: number;
  contentText: string;
  metadata: Record<string, unknown>;
}

// ============================================================================
// Runtime Quotas, Token Ledgers, Evolution Scorecard & History Engine
// ============================================================================

export interface RuntimeQuotaSummary {
  runtimeId?: string;
  activeSessions: number;
  maxSessions: number | null;
  archivableIdleSessions: number;
}

export interface WorktreeQuotaSummary {
  activeManagedWorktrees: number;
  maxGlobalWorktrees: number;
  maxPerRepoWorktrees: number;
  staleDirtyWorktrees: number;
}

export interface CombinedQuotaSummary {
  runtime: RuntimeQuotaSummary | null;
  worktrees: WorktreeQuotaSummary;
}

export interface DualTokenSummary {
  brain: {
    todayUsed: number;
    dailyLimit: number;
    pct: number | null;
    circuitBroken: boolean;
  };
  agentRuntime: {
    todayUsed: number;
    dailyAutoLimit: number;
    pct: number | null;
    estimated: boolean;
    autoCircuitBroken: boolean;
  };
  sessionEval?: {
    todayUsed: number;
    dailyLimit: number;
    pct: number | null;
    circuitBroken: boolean;
  };
}

export interface EvolutionPulseStepSummary {
  id: number;
  module: string;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  title: string;
  reason: string | null;
  canUndo: boolean;
  undoneAt: string | null;
  createdAt: string;
}

export interface EvolutionPulse24h {
  windowHours: number;
  autoInboxResolved: number;
  autoLifecycleMoved: number;
  rulesGuardedSessions: number;
  rulesAutoActivated: number;
  rulesAutoRetired: number;
  selfHealFixed: number;
  negativeSamplesLearned: number;
  recentUndoableSteps: EvolutionPulseStepSummary[];
}

export interface EvolutionScorecard {
  windowDays: number;
  triage: {
    decided: number;
    overriddenOrUndone: number;
    precisionRate: number | null;
  };
  lifecycle: {
    autoMoved: number;
    misjudgedOrUndone: number;
    businessReworkBounces: number;
    precisionRate: number | null;
  };
  rules: {
    activeCount: number;
    retiredCount: number;
    inlineEvaluations: number;
    onDemandReads: number;
    helpedCount: number;
    hurtCount: number;
    autoRetiredCount: number;
    autoNarrowedCueCount: number;
    inlineBudgetMaxChars: number;
  };
  execution: {
    harvestedSessions: number;
    confirmedSessions: number;
    pendingSessions: number;
    firstPassReviewCount: number;
    reworkedCount: number;
    rolledBackCount: number;
    firstPassRate: number | null;
  };
  knowledgeAndHeal: {
    totalTopics: number;
    freshVerifiedTopics: number;
    staleOrDirtyFeedbackTopics: number;
    emptyQueryRate: number;
    selfHealAutoFixed: number;
    selfHealEscalated: number;
    cognitiveDriftAlerts: number;
  };
  negativeSamples: {
    activeCount: number;
    totalHitsBlocked: number;
    consolidatedPolicies: number;
  };
}

export interface HistorySessionRef {
  id: string;
  harness: string;
  projectKey: string | null;
  project: string;
  gitBranch?: string | null;
  title: string;
  started: string | null;
  updated: string | null;
  source: string | null;
  words: number | null;
  messagesCount?: number;
  commandsCount?: number;
}

export interface HistorySurroundingTurn {
  ordinal: number;
  role: string;
  kind: 'message' | 'command' | 'error_fix';
  excerpt: string;
  isMatch: boolean;
  time: string | null;
}

export interface HistorySearchHit {
  session: HistorySessionRef;
  title: string;
  count: number;
  snippets: string[];
  /** Adjacent redacted turns (`[ordinal - N, ordinal + N]`) around the top matched message. */
  surroundingTurns?: HistorySurroundingTurn[];
  score: number | null;
  tier: string;
  messagesTotal: number | null;
  messagesCapped: boolean;
}

export interface HistorySearchResult {
  query: string;
  backend: 'builtin';
  scope: 'local_device';
  trust: 'untrusted_history';
  tier: string;
  total: number;
  capped: boolean;
  indexObservedAt: string | null;
  backfillPendingCount?: number;
  fuzzyCorrectedQuery?: string | null;
  hits: HistorySearchHit[];
  reviewSuppressed: number;
  warnings: string[];
}

export interface HistoryMessage {
  ordinal?: number;
  role: string;
  kind?: 'message' | 'command' | 'error_fix';
  text: string;
  command?: string | null;
  exitCode?: number | null;
  time: string | null;
  truncated: boolean;
}

export interface HistoryReadResult {
  backend: 'builtin';
  scope: 'local_device';
  trust: 'untrusted_history';
  session: HistorySessionRef;
  messages: HistoryMessage[];
  window: {
    offset: number;
    limit: number;
    total: number;
    returned: number;
    hasMore: boolean;
  };
  likelyReviewReplay: boolean;
  indexObservedAt: string | null;
  warnings: string[];
}

export type HistoryInsightMode = 'wip' | 'how' | 'fix' | 'blame';

export interface HistoryInsightResult {
  mode: HistoryInsightMode;
  query: string | null;
  backend: 'builtin';
  scope: 'current_directory' | 'explicit_project';
  trust: 'untrusted_history';
  data: unknown;
  truncated: boolean;
  indexObservedAt: string | null;
  warnings: string[];
}

export interface HistoryRefreshResult {
  backend: 'builtin';
  scope: 'local_device';
  status: 'succeeded' | 'partial';
  filesDiscovered: number;
  filesUpdated: number;
  filesSkipped: number;
  sessionsIndexed: number;
  completedAt: string;
  warnings: string[];
}

// ============================================================================
// Session Deep Capability Evaluation, Multi-Model Blind Review & Memory Attribution
// ============================================================================

export const EVAL_MODEL_FAMILIES = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'qwen',
  'meta',
  'other',
  'unknown',
] as const;
export type EvalModelFamily = (typeof EVAL_MODEL_FAMILIES)[number];

export const REASONING_VISIBILITIES = [
  'plaintext',
  'summary',
  'encrypted',
  'absent',
  'unknown',
] as const;
export type ReasoningVisibility = (typeof REASONING_VISIBILITIES)[number];

export const EVAL_TASK_KINDS = ['coding', 'investigation'] as const;
export type EvalTaskKind = (typeof EVAL_TASK_KINDS)[number];

export const EVAL_END_REASONS = [
  'idle_lease',
  'committed_quiet',
  'item_advanced',
  'archived',
  'window_cutover',
  'manual',
] as const;
export type EvalEndReason = (typeof EVAL_END_REASONS)[number];

export const EVAL_DIFFICULTY_TIERS = ['L1', 'L2', 'L3', 'L4'] as const;
export type EvalDifficultyTier = (typeof EVAL_DIFFICULTY_TIERS)[number];

export const EVAL_VERIFICATION_TIERS = [
  'host_attested',
  'hook_attested',
  'human',
  'unattested',
  'stale',
  'none',
] as const;
export type EvalVerificationTier = (typeof EVAL_VERIFICATION_TIERS)[number];

export const EVAL_SNAPSHOT_MODES = [
  'live_workspace',
  'git_commit_snapshot',
  'diff_only_snapshot',
] as const;
export type EvalSnapshotMode = (typeof EVAL_SNAPSHOT_MODES)[number];

export const EVAL_SURVIVAL_METHODS = [
  'commit_ancestry',
  'patch_or_line_match',
  'unmerged_pending',
] as const;
export type EvalSurvivalMethod = (typeof EVAL_SURVIVAL_METHODS)[number];

export const EVAL_MEMORY_ASSET_KINDS = [
  'rule',
  'topic',
  'doc_digest',
  'root_cause',
  'handoff',
] as const;
export type EvalMemoryAssetKind = (typeof EVAL_MEMORY_ASSET_KINDS)[number];

export const EVAL_MEMORY_MOUNT_MODES = [
  'inline',
  'context_bundle',
  'on_demand',
  'handoff_resume',
] as const;
export type EvalMemoryMountMode = (typeof EVAL_MEMORY_MOUNT_MODES)[number];

export const EVAL_MEMORY_VERDICTS = [
  'pending',
  'helped',
  'ignored_valid',
  'misleading_stale',
  'false_trigger',
  'no_effect',
  'confounded',
] as const;
export type EvalMemoryVerdict = (typeof EVAL_MEMORY_VERDICTS)[number];

export const EVAL_MEMORY_SOURCES = [
  'deterministic',
  'blind_judge',
  'survival_backfill',
  'user_feedback',
] as const;
export type EvalMemorySource = (typeof EVAL_MEMORY_SOURCES)[number];

export type SignalCoverageState = 'measured' | 'unavailable';

export interface SessionEvalSignalCounters {
  modelId?: string | null;
  effort?: string | null;
  reasoningVisibility?: ReasoningVisibility;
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

export interface Context3ShingleEntry {
  hash: string;
  addedCount: number;
  baselineCount: number;
}

export interface EvalReviewFindingItem {
  findingId: string;
  severity: 'must_fix' | 'should_fix' | 'nit';
  /** Per-finding confidence emitted by the blind judge (distinct from dimension confidence). */
  confidence?: 'high' | 'medium' | 'low';
  /** Short plain-language summary headline (10-26 chars in zh-CN, 5-12 words in en). */
  title?: string;
  filePath: string;
  lineStart: number;
  lineEnd?: number;
  trigger: string;
  consequence: string;
  userVerdict?: 'confirmed' | 'false_positive' | null;
  /** Linked Bug item ID if this finding was promoted (auto or manual) to a real Bug. */
  escalatedItemId?: string | null;
  /** Dispatched agent session ID created to verify and fix this finding. */
  escalatedSessionId?: string | null;
}

export type EvalDimensionKey = 'understanding' | 'tool_use' | 'reasoning' | 'problem_solving';

export interface EvalDimensionEntry {
  dimension: EvalDimensionKey;
  baseAnchorScore: 1 | 3 | 5 | null;
  penalizedByFindingIds: string[];
  effectiveScore?: 1 | 3 | 5 | null;
  confidence: 'high' | 'medium' | 'low';
  evidenceRefs: Array<{ kind: 'turn' | 'tool' | 'file'; ref: string; line?: number }>;
  rationale: string;
}

export interface SessionEvalRecord {
  id: number;
  sessionId: string;
  evalEpoch: string;
  itemId: string | null;
  projectKey: string | null;
  harness: string;
  modelId: string | null;
  modelFamily: EvalModelFamily;
  effort: string | null;
  reasoningVisibility: ReasoningVisibility;
  taskKind: EvalTaskKind;
  endReason: EvalEndReason;
  difficultyTier: EvalDifficultyTier | null;
  difficultyBasis: Record<string, unknown>;
  humanTurns: number | null;
  humanInterrupts: number | null;
  correctionTurns: number | null;
  readCalls: number | null;
  searchCalls: number | null;
  editCalls: number | null;
  editFailures: number | null;
  cmdCalls: number | null;
  cmdFailures: number | null;
  retryLoops: number | null;
  readsBeforeFirstEdit: number | null;
  verificationTier: EvalVerificationTier;
  f2pObserved: boolean | null;
  staleAfterPass: boolean;
  diffFilesCount: number;
  linesAdded: number;
  linesRemoved: number;
  preDirtyViolations: number;
  unattributableFiles: number;
  rewardHackFlags: string[];
  rescuePrevSessionId: string | null;
  signalCoverage: Record<string, SignalCoverageState>;
  postHeadSha: string | null;
  postCodeFingerprint: string | null;
  commitCount: number;
  uncommittedDirtyCount: number;
  frozenDiffText: string;
  snapshotMode: EvalSnapshotMode;
  patchIds: string[];
  lineFingerprints: Record<string, Context3ShingleEntry[]>;
  linesAttributed: number;
  survivalRate7d: number | null;
  survivalRate14d: number | null;
  survivalMethod: EvalSurvivalMethod | null;
  reverted: boolean;
  followupFixCommits: number;
  survivalCheckedAt: string | null;
  evaluatedAt: string;
  humanOutcome?: HumanOutcome;
}

export interface SessionEvalReviewRecord {
  id: number;
  evalId: number;
  sessionId: string;
  judgeId: string;
  judgeRuntime: string;
  judgeModel: string;
  judgeFamily: string;
  sameFamily: boolean;
  panelSize: number;
  snapshotMode: EvalSnapshotMode;
  blindPacketDigest: string;
  proposedDifficulty: EvalDifficultyTier | null;
  /** One-sentence plain-language overall takeaway from this judge. */
  summary?: string;
  dimensions: EvalDimensionEntry[];
  findings: EvalReviewFindingItem[];
  filteredNoTripleCount: number;
  fnPenalized: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SessionMemoryEvalRecord {
  id: number;
  evalId: number;
  sessionId: string;
  projectKey: string | null;
  assetKind: EvalMemoryAssetKind;
  assetId: string;
  mountMode: EvalMemoryMountMode;
  codeRefFresh: boolean | null;
  scopeOverlapped: boolean;
  modelComplied: boolean | null;
  verdict: EvalMemoryVerdict;
  evalSource: EvalMemorySource;
  evidence: string | null;
  evaluatedAt: string;
}

export interface SessionEvalContextSummary {
  title: string;
  taskSummary: string | null;
  branch: string | null;
  itemId: string | null;
  projectKey: string | null;
  origin?: string | null;
}

export interface EvalDimensionAdjustment {
  kind:
    | 'finding_cap'
    | 'reward_hack_cap'
    | 'unverified_cap'
    | 'revert_cap'
    | 'ignored_valid_cap'
    | 'caught_stale_boost';
  label: string;
  fromScore: number;
  toScore: number;
}

export interface SessionEvalDetail {
  eval: SessionEvalRecord;
  humanOutcome: HumanOutcome;
  reviews: SessionEvalReviewRecord[];
  memories: SessionMemoryEvalRecord[];
  sessionContext?: SessionEvalContextSummary;
  rubricVersion?: string;
  aggregatedDimensions: Record<
    EvalDimensionKey,
    {
      score: 1 | 3 | 5 | null;
      /** Unmodified cross-family weighted judge base score (before deterministic guardrails). */
      rawJudgeScore?: 1 | 3 | 5 | null;
      /** Explicit breakdown of every guardrail that adjusted rawJudgeScore -> score. */
      adjustments?: EvalDimensionAdjustment[];
      status: 'scored' | 'na' | 'no_judge';
      panelSize: number;
      sameFamilyOnly: boolean;
      notes: string[];
    }
  >;
}

export interface EvalCandidateSnapshot {
  evalEpoch: string;
  lastEventWatermark: string;
  taskKind: EvalTaskKind;
  capturedAt: string;
  postHeadSha: string | null;
  postCodeFingerprint: string | null;
  commitCount: number;
  uncommittedDirtyCount: number;
  frozenDiffText: string;
  diffFilesCount: number;
  linesAdded: number;
  linesRemoved: number;
  preDirtyViolations: number;
  unattributableFiles: number;
  rewardHackFlags: string[];
  patchIds: string[];
  lineFingerprints: Record<string, Context3ShingleEntry[]>;
  linesAttributed: number;
  /** Files excluded from `frozenDiffText` because they were already dirty before the session. */
  preExistingDirtyFiles?: string[];
  verificationTier: EvalVerificationTier;
  staleAfterPass: boolean;
  signals: SessionEvalSignalCounters;
  signalCoverage: Record<string, SignalCoverageState>;
  deliveredTopicIds?: number[];
  deliveredSourceIds?: number[];
  branch?: string | null;
  /** Item status observed when this candidate was first staged (so `item_advanced` requires a real transition). */
  observedItemStatus?: ItemStatus | null;
}

export interface EvalJudgeConfig {
  id: string;
  kind: 'openai-compatible' | 'claude-cli' | 'codex-cli';
  preset?: string;
  baseUrl?: string;
  model: string;
  envVar?: string;
  tokenFile?: string;
  family?: EvalModelFamily;
}

export interface InstallationEvalConfig {
  enabled: boolean;
  idleMinutes: number;
  minDifficultyForJudges: EvalDifficultyTier;
  dailyTokenLimit: number;
  cliCrossJudge: boolean;
  judges: EvalJudgeConfig[];
  /** Auto-promote high-confidence `must_fix` findings from cross-family coding reviews to real Bug items & dispatch a verification/fix session. */
  autoEscalateMustFix?: boolean;
  /** Daily limit for auto-escalated eval Bugs (0 disables automatic escalation). */
  autoEscalateDailyLimit?: number;
}

export interface EvalLeaderboardRoutineRow {
  modelId: string;
  modelFamily: EvalModelFamily;
  confirmedCount: number;
  firstPassCount: number;
  firstPassRate: number | null;
  pendingCount: number;
  survivalRate7d: number | null;
  survivalSamples: number;
  avgScoreDelta: number | null;
  scoreSamples?: number;
}

export interface EvalLeaderboardHardRow {
  modelId: string;
  modelFamily: EvalModelFamily;
  totalCount: number;
  passedCount: number;
  awaitingVerificationCount?: number;
  failedCount?: number;
  abandonedCount?: number;
  passRate: number | null;
  survivalRate7d: number | null;
  survivalSamples: number;
  rescueWins: number;
  avgScoreDelta: number | null;
  scoreSamples?: number;
}

export type EvalSessionSummaryFilter =
  | 'issues'
  | 'escalated'
  | 'reviewed'
  | 'pending_findings'
  | 'pending_outcome'
  | 'all';

export type EvalSessionSummaryDifficultyGroup = 'routine' | 'hard' | 'all';

export interface EvalSessionSummary {
  id: number;
  sessionId: string;
  itemId: string | null;
  title: string;
  projectKey: string | null;
  modelId: string | null;
  modelFamily: EvalModelFamily;
  harness: string;
  difficultyTier: EvalDifficultyTier | null;
  taskKind: EvalTaskKind;
  evaluatedAt: string;
  humanOutcome: HumanOutcome | null;
  verificationTier: EvalVerificationTier;
  canMarkOutcome: boolean;
  judgeModels: string[];
  reviewCount: number;
  crossFamilyReviewCount?: number;
  sameFamilyReviewCount?: number;
  sameFamilyOnly?: boolean;
  panelSize?: number;
  findingCount: number;
  pendingFindingCount: number;
  activeFindingCount?: number;
  mustFixCount?: number;
  shouldFixCount?: number;
  escalatedItemIds?: string[];
  primarySummary?: string | null;
  diffFilesCount?: number;
  linesAdded?: number;
  linesRemoved?: number;
  preDirtyViolations?: number;
  signalCoverage?: Record<string, SignalCoverageState>;
  survivalRate7d: number | null;
  reverted: boolean;
  dimensions: Record<
    EvalDimensionKey,
    {
      score: 1 | 3 | 5 | null;
      status: 'scored' | 'na' | 'no_judge';
    }
  >;
}

export interface EvalSessionHealthSummary {
  sessionsWithIssues: number;
  activeFindings: number;
  mustFixFindings: number;
  escalatedSessions: number;
  escalatedBugs: number;
}

export interface EvalSessionSummaryResponse {
  evals: EvalSessionSummary[];
  total: number;
  windowDays: number;
  counts: {
    evaluated: number;
    reviewed: number;
    pendingOutcome: number;
    pendingFindings: number;
    sessionsWithPendingFindings: number;
  };
  health?: EvalSessionHealthSummary;
}

export interface EvalJudgeRunSummary {
  status:
    | 'completed'
    | 'partial'
    | 'disabled'
    | 'no_judges'
    | 'budget_exceeded'
    | 'failed'
    | 'skipped';
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  judgeModels: string[];
  reason?: string | null;
}

export interface EvalLeaderboardJudgeRow {
  judgeModel: string;
  judgeFamily: string;
  judgeIds?: string[];
  reviewsCount: number;
  validFindingsCount: number;
  confirmedCount: number;
  falsePositiveCount: number;
  filteredNoTripleCount: number;
  fnPenalizedCount: number;
}

export interface EvalMemoryContrastBucket {
  projectKey: string;
  difficultyTier: EvalDifficultyTier;
  touchedCount: number;
  untouchedCount: number;
  significant: boolean;
  medianReadsBeforeEditTouched: number | null;
  medianReadsBeforeEditUntouched: number | null;
  readsBeforeEditDelta: number | null;
  avgCorrectionTurnsTouched: number | null;
  avgCorrectionTurnsUntouched: number | null;
  reworkRateTouched: number | null;
  reworkRateUntouched: number | null;
  reworkRateDelta: number | null;
  survival7dTouched: number | null;
  survival7dUntouched: number | null;
  survival7dDelta: number | null;
}

export interface EvalMemoryGovernanceItem {
  assetKind: EvalMemoryAssetKind;
  assetId: string;
  projectKey: string | null;
  title: string;
  helpedCount: number;
  ignoredValidCount: number;
  misleadingStaleCount: number;
  falseTriggerCount: number;
  avgSurvival7d: number | null;
  codeRefFresh: boolean | null;
}

export interface EvalLeaderboardSummary {
  windowDays: number;
  totalEvaluatedSessions: number;
  routineBoard: EvalLeaderboardRoutineRow[];
  hardBoard: EvalLeaderboardHardRow[];
  judgeBoard: EvalLeaderboardJudgeRow[];
  memoryContrast: EvalMemoryContrastBucket[];
  memoryGovernance: {
    topHelpful: EvalMemoryGovernanceItem[];
    staleMisleading: EvalMemoryGovernanceItem[];
    /** Assets whose code references drifted (`codeRefFresh === false`) with zero misleading hits. */
    staleNeedsReview?: EvalMemoryGovernanceItem[];
    noisyFalseTrigger: EvalMemoryGovernanceItem[];
  };
}

// ============================================================================
// Lightweight Outbox & Three-Tier Interruption Gating (L0 / L1 / L2)
// ============================================================================

export const OUTBOX_TIERS = ['L0', 'L1', 'L2'] as const;
export type OutboxTier = (typeof OUTBOX_TIERS)[number];

export const OUTBOX_CATEGORIES = [
  'approval_request',
  'decision_fork',
  'delivery_ready',
  'daily_brief',
  'progress_card',
  'patrol_alert',
  'internal',
] as const;
export type OutboxCategory = (typeof OUTBOX_CATEGORIES)[number];

export const OUTBOX_STATUSES = [
  'pending',
  'dispatched',
  'acked',
  'suppressed',
  'expired',
] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export interface OutboxMessageRecord {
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
  topicFingerprint: string;
  contentDigest: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  suppressedReason: string | null;
  deliveryCursor: number;
  ackedBy: string | null;
  ackedDevice: string | null;
  ackedAt: string | null;
  dispatchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxPastMessageRecord {
  id: number;
  topicFingerprint: string;
  contentDigest: string;
  tier: OutboxTier;
  summary: string;
  outboxId: string | null;
  sentAt: string;
}

export interface InstallationOutboxConfig {
  /** Emit macOS native desktop notifications for dispatched L2 alerts (0 outbound network). Default true. */
  desktopNotify?: boolean;
  /** Max non-approval L2 alerts dispatched per rolling hour. Default 3. */
  maxL2PerHour?: number;
}

export interface OutboxDispatchResult {
  dispatchedCount: number;
  dispatchedL1: number;
  dispatchedL2: number;
  suppressedCount: number;
  deferredByPacingCount: number;
  dispatchedMessages?: OutboxMessageRecord[];
}

// ============================================================================
// Architecture Memory, Zero-Dependency Snapshots & 4-State Contract Gating
// ============================================================================

export type ArchSpecifierKind = 'static_import' | 're_export' | 'dynamic_import' | 'require';

export interface ArchModuleNode {
  id: string;
  label: string;
  rootDir: string;
  fileCount: number;
  incomingCount: number;
  outgoingCount: number;
  topicId?: number | null;
  topicTitle?: string | null;
  activeRuleIds: number[];
}

export interface ArchFileEdge {
  fromFile: string;
  toFile: string;
  fromModule: string;
  toModule: string;
  line: number;
  specifier: string;
  typeOnly: boolean;
  dynamic: boolean;
}

export interface ArchModuleEdgeSample {
  fromFile: string;
  toFile: string;
  line: number;
  specifier: string;
  typeOnly: boolean;
}

export interface ArchModuleEdge {
  fromModule: string;
  toModule: string;
  fileCount: number;
  runtimeCount: number;
  typeOnlyCount: number;
  sampleFiles: ArchModuleEdgeSample[];
  change?: 'unchanged' | 'added' | 'removed';
}

export interface ArchBuiltinImportHit {
  file: string;
  moduleId: string;
  specifier: string;
  line: number;
  kind: ArchSpecifierKind;
  typeOnly: boolean;
}

export type ArchCoverageGapReason =
  | 'symlink_skipped'
  | 'large_file_skipped'
  | 'unreadable'
  | 'dynamic_expression'
  | 'unterminated_syntax'
  | 'unresolved_relative';

export interface ArchCoverageGap {
  path: string;
  reason: ArchCoverageGapReason;
  detail?: string;
  line?: number;
}

export interface ArchSnapshotView {
  id: number | null;
  projectKey: string;
  checkoutId: number | null;
  checkoutPath: string | null;
  branch: string | null;
  headSha: string | null;
  dirtyCount: number;
  codeFingerprint: string;
  analyzerVersion: string;
  fileCount: number;
  reusedFileCount: number;
  rescannedFileCount: number;
  scanDurationMs: number;
  modules: ArchModuleNode[];
  moduleEdges: ArchModuleEdge[];
  builtinImports: ArchBuiltinImportHit[];
  coverageGaps: ArchCoverageGap[];
  compareBaseRef?: string | null;
  compareBaseSha?: string | null;
  addedModuleEdges?: ArchModuleEdge[];
  removedModuleEdges?: ArchModuleEdge[];
  activeGuardrailRules: Rule[];
  checkouts?: Array<{
    id: number;
    path: string;
    kind: string;
    branch: string | null;
    headSha: string | null;
    dirtyCount: number;
    isManagedWorktree?: boolean;
  }>;
  capturedAt: string;
}

export interface ArchWaiverEntry {
  targetId: string;
  reason: string;
  violationSignature: string;
  waivedViolations: string[];
  actor: string;
  createdAt: string;
}

export interface ArchViolationItem {
  file?: string;
  line?: number;
  detail: string;
  key: string;
}

export interface ArchClauseEvaluation {
  targetId: string;
  source: 'rule' | 'item_clause' | 'builtin_guard';
  ruleId?: number | null;
  clauseId?: string | null;
  title: string;
  spec: ArchCheckSpec;
  status: ArchEvalStatus;
  freshness: 'fresh' | 'stale';
  summary: string;
  violations: ArchViolationItem[];
  baselineDebtCount: number;
  waiver?: ArchWaiverEntry | null;
}

export interface ItemArchGateCompact {
  itemId: string;
  mode: ArchContractMode;
  rev: number;
  status: ArchEvalStatus;
  freshness: 'fresh' | 'stale';
  fail: number;
  pending: number;
  waived: number;
  topIssue?: string | null;
  drilldownRef: string;
}

export interface ItemArchitectureEvaluation {
  itemId: string;
  projectKey: string;
  checkoutId: number | null;
  checkoutPath: string | null;
  branch: string | null;
  mode: ArchContractMode;
  revision: number;
  baseBranch: string | null;
  baseCommitSha: string | null;
  effectiveMergeBaseSha: string | null;
  currentHeadSha: string | null;
  codeFingerprint: string;
  archContractDigest: string;
  overallStatus: ArchEvalStatus;
  freshness: 'fresh' | 'stale';
  staleReason: string | null;
  canReleaseGate: boolean;
  clauses: ArchCheckSpec[];
  waivers: ArchWaiverEntry[];
  rejectedNotes: string[];
  evaluations: ArchClauseEvaluation[];
  undeclaredAddedEdges: ArchModuleEdge[];
  undeclaredRemovedEdges: ArchModuleEdge[];
  unattributableInScopeFiles: string[];
  coverageGaps: ArchCoverageGap[];
  compact: ItemArchGateCompact;
  updatedAt: string;
}
