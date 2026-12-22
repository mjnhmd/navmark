/**
 * 产线总览（PipelineOverviewPage）真实数据聚合层、执行瀑布流构造器、因果血缘解析器与写操作封装。
 *
 * 铁律：
 * 1. 零假数据：全部数据来自 web/src/api.ts 的真实接口，通过 Promise.allSettled 局部失败隔离；
 * 2. 物理分离双 Token 账本：navmark_brain（精确熔断账）与 agent_runtime（Agent 执行账，可为估算）严禁相加；
 * 3. 执行瀑布流只依据真实 item / activeSession / harvest / triggeredRules / automationSteps 构造，
 *    无 harvestSummary 或无审查结论时不伪造 PASS 结论或假命令。
 */
import {
  describeError,
  dispatchInboxEventApi,
  getAutomationOverview,
  getEvolutionScorecardApi,
  getExperience,
  getItem,
  getItemWorkbenchApi,
  getKnowledgeMetrics,
  getProjectTopics,
  getTopic,
  getWorkflowSummary,
  listAutomationSteps,
  listInboxEventsApi,
  listItems,
  listNegativeSamplesApi,
  listProjects,
  newIdempotencyKey,
  patchItem,
  promoteInboxEventApi,
  refreshItemPlainBriefApi,
  retireRuleApi,
  setInboxEventStatusApi,
  tagNegativeSampleApi,
  undoAutomationStepApi,
  type AgentSessionRecord,
  type AutomationOverview,
  type AutomationStep,
  type DispatchSessionResult,
  type DualTokenSummary,
  type EvolutionPulse24h,
  type EvolutionPulseStepSummary,
  type EvolutionScorecard,
  type ExperienceResponse,
  type InboxChannelType,
  type InboxCounts,
  type InboxEventKind,
  type InboxEventRecord,
  type InboxEventsResponse,
  type InboxHandlingStatus,
  type Item,
  type ItemDetail,
  type ItemKind,
  type ItemPlainBrief,
  type ItemStatus,
  type ItemVerificationCheck,
  type ItemWorkbenchDetail,
  type KnowledgeMetrics,
  type LocalizedText,
  type NegativeSample,
  type ProjectSummary,
  type PromoteInboxEventResult,
  type ReviewVerdict,
  type RootCause,
  type Rule,
  type RuleEvaluation,
  type RuleMountTier,
  type SessionHarvest,
  type TopicEvidence,
  type TopicView,
  type UndoAutomationStepResult,
  type WorkflowDirtyWorkspace,
  type WorkflowHarvestBrief,
  type WorkflowPipelineItem,
  type WorkflowSessionBrief,
  type WorkflowSummary,
  type WorkstreamView,
  type WorktreeMode,
} from '../api';
import { formatTime, projectLabel as formatProjectSummaryLabel, shortProjectKey } from '../format';
import { getCurrentLocale, tGlobal } from '../i18n';
import { isBlocked, statusLabel } from '../labels';

/* ============================================================================
 * 常量与通用工具
 * ========================================================================== */

export const PIPELINE_ACTIVE_STAGES = [
  'developing',
  'pending_test',
  'testing',
  'pending_release',
] as const;
export type PipelineActiveStage = (typeof PIPELINE_ACTIVE_STAGES)[number];

export const PIPELINE_STAGE_ORDER: readonly ItemStatus[] = [
  'developing',
  'pending_test',
  'testing',
  'pending_release',
  'released',
];

/** Fallback counter-example tags, used only when the server returns none. */
export function defaultQuickTags(): string[] {
  return [
    tGlobal('po.quickTag.notMerged'),
    tGlobal('po.quickTag.notBug'),
    tGlobal('po.quickTag.wrongProject'),
    tGlobal('po.quickTag.vagueRule'),
  ];
}

export function getNextPipelineStage(status: ItemStatus): ItemStatus | null {
  const idx = PIPELINE_STAGE_ORDER.indexOf(status);
  if (idx < 0 || idx >= PIPELINE_STAGE_ORDER.length - 1) return null;
  return PIPELINE_STAGE_ORDER[idx + 1] ?? null;
}

export function formatCompactTokens(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    return `${m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
  }
  if (safe >= 1_000) {
    const k = safe / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}K`;
  }
  return String(safe);
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1_000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

export function formatRelativeTime(
  isoOrMs: string | number | null | undefined,
  nowMs = Date.now(),
): string {
  // Locale follows the app-wide setting instead of hardcoding Chinese: this helper is called from
  // the pipeline components, which are the default landing page for English users.
  const zh = getCurrentLocale() === 'zh-CN';
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return zh ? '未知' : 'unknown';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return zh ? '未知' : 'unknown';
  const diffSec = Math.round((nowMs - ts) / 1_000);
  if (diffSec < 0) return formatTime(new Date(ts).toISOString());
  if (diffSec < 60) return zh ? '刚刚' : 'just now';
  if (diffSec < 3_600) {
    const m = Math.floor(diffSec / 60);
    return zh ? `${m} 分钟前` : `${m}m ago`;
  }
  if (diffSec < 86_400) {
    const h = Math.floor(diffSec / 3_600);
    return zh ? `${h} 小时前` : `${h}h ago`;
  }
  if (diffSec < 7 * 86_400) {
    const d = Math.floor(diffSec / 86_400);
    return zh ? `${d} 天前` : `${d}d ago`;
  }
  return formatTime(new Date(ts).toISOString());
}

/* ============================================================================
 * Pillar 1-5 聚合数据模型
 * ========================================================================== */

export type IntakeSourceId = 'src-webhook' | 'src-chat' | 'src-tracker';

export interface PipelineInboxEvent {
  id: string;
  sourcePlugin: string;
  channelType: InboxChannelType;
  channelName: string;
  sender: string;
  title: string;
  kind: InboxEventKind;
  handlingStatus: InboxHandlingStatus;
  handlingSource: string | null;
  trackerKey: string | null;
  trackerUrl: string | null;
  firstTsMs: number;
  lastTsMs: number;
  messageCount: number;
  linkedItemId: string | null;
  duplicateItemId: string | null;
  dispatchedSessionId: string | null;
  lastDispatchFailure: { error: string; at: string; runId?: string | null; action?: string | null } | null;
  summary: string;
  updatedAt: string;
}

export interface IntakeSourceBucket {
  id: IntakeSourceId;
  label: string;
  count: number;
  pendingCount: number;
  sampleTitle: string | null;
  events: PipelineInboxEvent[];
}

export interface PipelineIntakeData {
  counts: InboxCounts;
  sources: IntakeSourceBucket[];
  pendingEvents: PipelineInboxEvent[];
  recentEvents: PipelineInboxEvent[];
  ignoredEvents: PipelineInboxEvent[];
}

export interface PipelineComputeQuota {
  runtimeId: string;
  activeSessions: number;
  maxSessions: number;
  archivableIdleSessions: number;
  activeManagedWorktrees: number;
  maxGlobalWorktrees: number;
  maxPerRepoWorktrees: number;
  staleDirtyWorktrees: number;
}

export interface PipelineCardItem {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  version: number | null;
  priority: number;
  title: string;
  projectKey: string | null;
  projectKeys: string[];
  projectLabel: string;
  groupId: string;
  groupLabel: LocalizedText;
  trackerKey: string | null;
  blockedReason: string | null;
  isBlocked: boolean;
  latestProgress: string | null;
  nextStep: string | null;
  dirtyCount: number;
  dirtyBranch: string | null;
  activeBranch: string | null;
  workstreamId: string | null;
  workstreamTitle: string | null;
  triggeredRulesCount: number;
  agentSession: WorkflowSessionBrief | null;
  harvestSummary: WorkflowHarvestBrief | null;
  changedFileCount: number;
  lastSummary: string | null;
  updatedAt: string | null;
  isActiveNow: boolean;
}

export interface PipelineProcessingData {
  stages: Record<PipelineActiveStage, PipelineCardItem[]>;
  allItems: PipelineCardItem[];
  blockedItems: PipelineCardItem[];
  counts: {
    developing: number;
    pending_test: number;
    testing: number;
    pending_release: number;
    developingCount: number;
    pendingVerifyCount: number;
    blockedCount: number;
    recentReleasedCount: number;
    activeTotal: number;
  };
  computeQuota: PipelineComputeQuota;
  activeNowItemIds: string[];
  focusItemId: string | null;
  standaloneSessions: WorkflowSessionBrief[];
  dirtyWorkspaces: WorkflowDirtyWorkspace[];
  workstreams: WorkstreamView[];
}

export interface PipelineArchivedItem {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  version: number;
  title: string;
  projectKey: string | null;
  projectKeys: string[];
  projectLabel: string;
  trackerKey: string | null;
  latestProgress: string | null;
  updatedAt: string;
  undoableStep: EvolutionPulseStepSummary | null;
  distilledRuleIds: number[];
}

export interface PipelineArchivedData {
  recentReleasedCount7d: number;
  recentReleased: PipelineArchivedItem[];
  pulse24h: EvolutionPulse24h;
  filteredNoiseCount: number;
  recentNoiseEvents: PipelineInboxEvent[];
}

/** 物理分离的 navmark_brain 精确账本（绝不与 agentRuntime 相加）。 */
export interface PipelineBrainTokenLedger {
  readonly ledger: 'navmark_brain';
  readonly exact: true;
  todayUsed: number;
  dailyLimit: number;
  pct: number | null;
  circuitBroken: boolean;
  window7dTotal: number | null;
  window7dCalls: number | null;
}

/** 物理分离的 agent_runtime Agent 执行账本（显式标记 estimated，绝不与 brain 相加）。 */
export interface PipelineAgentRuntimeTokenLedger {
  readonly ledger: 'agent_runtime';
  readonly estimated: boolean;
  todayUsed: number;
  dailyAutoLimit: number;
  pct: number | null;
  autoCircuitBroken: boolean;
  window7dTotal: number | null;
  window7dCalls: number | null;
}

/** 物理分离双 Token 账本：刻意不提供任何合并/总计字段，防止跨量级混淆。 */
export interface PipelineDualTokens {
  brain: PipelineBrainTokenLedger;
  agentRuntime: PipelineAgentRuntimeTokenLedger;
}

export interface PipelineRuleCard {
  id: number;
  title: string;
  dimension: 'inv' | 'dom';
  mountTier: RuleMountTier;
  status: Rule['status'];
  projectKey: string | null;
  projectKeys: string[];
  projectLabel: string;
  cue: string | null;
  cueGlobs: string[];
  mechanism: string;
  scope: string | null;
  action: string;
  sourceBugs: string[];
  injectedCount: number;
  helpedCount: number;
  hurtCount: number;
  falseTriggerCount: number;
  inScopeNoEffectCount: number;
  confoundedCount: number;
  utilityScore: number;
  retiredReason: string | null;
  lastInjectedAt: string | null;
  lastHelpedAt: string | null;
  updatedAt: string;
}

export interface PipelineEvolutionData {
  scorecard30d: EvolutionScorecard | null;
  dualTokens: PipelineDualTokens;
  tierARules: PipelineRuleCard[];
  tierBRules: PipelineRuleCard[];
  activeRules: PipelineRuleCard[];
  candidateRules: PipelineRuleCard[];
  retiredRules: PipelineRuleCard[];
  rootCauses: RootCause[];
  recentSteps: AutomationStep[];
  negativeSamples: NegativeSample[];
  automationOverview: AutomationOverview | null;
}

export interface PipelineTopicAsset {
  id: number;
  projectKey: string;
  projectLabel: string;
  topicKey: string;
  shortKey: string;
  title: string;
  summary: string | null;
  verification: TopicView['verification'];
  summaryStale: boolean;
  needsCompile: boolean;
  conflictNote: string | null;
  codeRefs: number;
  staleCode: number;
  counts: {
    current: number;
    proposal: number;
    history: number;
  };
  staleEvidence: number;
  newEvidence: number;
  dirtyFeedbackCount: number;
  hits7d: number;
  generatedAt: string | null;
  updatedAt: string;
  linkedItemIds: string[];
}

export type KnowledgeRunSummary = KnowledgeMetrics['runs'][number];

export interface PipelineKnowledgeData {
  metrics7d: KnowledgeMetrics | null;
  featuredTopics: PipelineTopicAsset[];
  allTopics: PipelineTopicAsset[];
  loadedProjectKeys: string[];
  recentRuns: KnowledgeRunSummary[];
}

export interface PipelineOverviewSnapshot {
  fetchedAt: string;
  warnings: string[];
  projects: ProjectSummary[];
  intake: PipelineIntakeData;
  processing: PipelineProcessingData;
  archived: PipelineArchivedData;
  evolution: PipelineEvolutionData;
  knowledge: PipelineKnowledgeData;
}

/* ============================================================================
 * 单事项详情与执行瀑布流模型
 * ========================================================================== */

export interface PipelineItemDetailBundle {
  itemId: string;
  workbench: ItemWorkbenchDetail | null;
  itemDetail: ItemDetail | null;
  plainBrief: ItemPlainBrief | null;
  harvest: SessionHarvest | null;
  triggeredRules: RuleEvaluation[];
  verificationChecks: ItemVerificationCheck[];
  agentSessions: AgentSessionRecord[];
  activeSession: AgentSessionRecord | null;
  warnings: string[];
}

export interface PipelineTopicDetailBundle {
  topic: (TopicView & { evidence: TopicEvidence[] }) | null;
  warning: string | null;
}

export type WaterfallSpanStatus =
  | 'done'
  | 'inline'
  | 'isolated'
  | 'running'
  | 'waiting'
  | 'pass'
  | 'blocked'
  | 'conditional'
  | 'idle';

export type WaterfallSpanTone = 'ok' | 'accent' | 'orange' | 'warn' | 'slate';

export type WaterfallSpanMetaKind =
  | 'intake'
  | 'rules'
  | 'worktree'
  | 'runtime'
  | 'forensic'
  | 'review'
  | 'harvest'
  | 'verification'
  | 'blocked';

export interface WaterfallSpanMeta {
  kind: WaterfallSpanMetaKind;
  timestamp?: string | null;
  sessionId?: string | null;
  eventId?: string | null;
  ruleIds?: number[];
  stepId?: number | null;
  branch?: string | null;
  model?: string | null;
  verdict?: ReviewVerdict | null;
  commandsCount?: number;
  changedFilesCount?: number;
  commitsCount?: number;
}

export interface WaterfallSpan {
  stepNo: string;
  label: string;
  sublabel?: string;
  isChild?: boolean;
  startPct: number;
  widthPct: number;
  durationLabel: string;
  status: WaterfallSpanStatus;
  tone: WaterfallSpanTone;
  note: string;
  meta: WaterfallSpanMeta;
}

export interface ExecutionWaterfallModel {
  threadLabel: string;
  statusBadge: string;
  axisTicks: string[];
  spans: WaterfallSpan[];
  defaultSelectedIndex: number;
  hasLiveTelemetry: boolean;
}

/* ============================================================================
 * 因果跨层血缘模型
 * ========================================================================== */

export type PipelineSelection =
  | { type: 'source'; id: IntakeSourceId }
  | { type: 'triage'; id?: string }
  | { type: 'stage'; id: PipelineActiveStage }
  | { type: 'item'; id: string }
  | { type: 'rack'; id?: string }
  | { type: 'archive'; id?: string }
  | { type: 'noise'; id?: string }
  | { type: 'distiller'; id?: string }
  | { type: 'rule'; id: number }
  | { type: 'wiki'; id?: string }
  | { type: 'topic'; id: number }
  | { type: 'inbox-event'; id: string };

export interface LineageLinkChip {
  label: string;
  sublabel?: string;
  selection: PipelineSelection;
  tone: WaterfallSpanTone;
}

export interface EntityLineage {
  selection: PipelineSelection;
  stationIds: string[];
  wireIds: string[];
  relatedItemIds: string[];
  relatedInboxEventIds: string[];
  relatedRuleIds: number[];
  relatedTopicIds: number[];
  relatedStepIds: number[];
  chips: LineageLinkChip[];
}

/* ============================================================================
 * 可注入依赖接口（便于单测隔离测试 partial-failure，默认全部走真实 api.ts）
 * ========================================================================== */

export interface PipelineApiDeps {
  getWorkflowSummary: typeof getWorkflowSummary;
  listInboxEventsApi: typeof listInboxEventsApi;
  listItems: typeof listItems;
  getEvolutionScorecardApi: typeof getEvolutionScorecardApi;
  getExperience: typeof getExperience;
  getAutomationOverview: typeof getAutomationOverview;
  listAutomationSteps: typeof listAutomationSteps;
  listNegativeSamplesApi: typeof listNegativeSamplesApi;
  getKnowledgeMetrics: typeof getKnowledgeMetrics;
  listProjects: typeof listProjects;
  getProjectTopics: typeof getProjectTopics;
}

const DEFAULT_API_DEPS: PipelineApiDeps = {
  getWorkflowSummary,
  listInboxEventsApi,
  listItems,
  getEvolutionScorecardApi,
  getExperience,
  getAutomationOverview,
  listAutomationSteps,
  listNegativeSamplesApi,
  getKnowledgeMetrics,
  listProjects,
  getProjectTopics,
};

function emptyInboxCounts(): InboxCounts {
  return { pending: 0, processed: 0, ignored: 0, total: 0 };
}

function buildComputeQuota(workflow: WorkflowSummary | null): PipelineComputeQuota {
  const rt = workflow?.runtimeQuota ?? null;
  const wt = workflow?.worktreeQuota ?? null;
  return {
    runtimeId: rt?.runtimeId ?? 'agent',
    activeSessions: rt?.activeSessions ?? 0,
    maxSessions: rt?.maxSessions ?? 8,
    archivableIdleSessions: rt?.archivableIdleSessions ?? 0,
    activeManagedWorktrees: wt?.activeManagedWorktrees ?? 0,
    maxGlobalWorktrees: wt?.maxGlobalWorktrees ?? 4,
    maxPerRepoWorktrees: wt?.maxPerRepoWorktrees ?? 2,
    staleDirtyWorktrees: wt?.staleDirtyWorktrees ?? 0,
  };
}

function emptyPulse24h(): EvolutionPulse24h {
  return {
    windowHours: 24,
    autoInboxResolved: 0,
    autoLifecycleMoved: 0,
    rulesGuardedSessions: 0,
    rulesAutoActivated: 0,
    rulesAutoRetired: 0,
    selfHealFixed: 0,
    negativeSamplesLearned: 0,
    recentUndoableSteps: [],
  };
}

function buildProjectLabelLookup(projects: readonly ProjectSummary[]): {
  labelOf: (projectKey: string | null | undefined) => string;
  canonicalOf: (rawKey: string) => string | null;
} {
  const byExact = new Map<string, ProjectSummary>();
  const byRepo = new Map<string, ProjectSummary[]>();
  for (const p of projects) {
    byExact.set(p.projectKey, p);
    const repoLower = p.repo.toLowerCase();
    const bucket = byRepo.get(repoLower) ?? [];
    bucket.push(p);
    byRepo.set(repoLower, bucket);
  }

  return {
    labelOf(projectKey: string | null | undefined): string {
      if (!projectKey) return tGlobal('po.project.unlinked');
      const hit = byExact.get(projectKey);
      if (hit) return formatProjectSummaryLabel(hit);
      return shortProjectKey(projectKey);
    },
    canonicalOf(rawKey: string): string | null {
      const trimmed = rawKey.trim();
      if (!trimmed) return null;
      if (byExact.has(trimmed)) return trimmed;
      const lower = trimmed.toLowerCase();
      for (const key of byExact.keys()) {
        if (key.toLowerCase() === lower) return key;
      }
      const shortMatch = byRepo.get(lower);
      if (shortMatch && shortMatch.length === 1) {
        return shortMatch[0]?.projectKey ?? null;
      }
      return trimmed.includes('/') ? trimmed : null;
    },
  };
}

function mapInboxEventRecord(raw: InboxEventRecord): PipelineInboxEvent {
  const payload = raw.payload ?? {};
  const summary =
    typeof payload.summary === 'string'
      ? payload.summary
      : typeof payload.body === 'string'
        ? payload.body
        : typeof payload.description === 'string'
          ? payload.description
          : typeof payload.text === 'string'
            ? payload.text
            : '';
  return {
    id: raw.id,
    sourcePlugin: raw.sourcePlugin,
    channelType: raw.channelType,
    channelName: raw.channelName || raw.sourcePlugin,
    sender: raw.sender,
    title: raw.title,
    kind: raw.kind,
    handlingStatus: raw.handlingStatus,
    handlingSource: raw.handlingSource,
    trackerKey: raw.trackerKey,
    trackerUrl: raw.trackerUrl,
    firstTsMs: raw.firstTsMs,
    lastTsMs: raw.lastTsMs,
    messageCount: raw.messageCount,
    linkedItemId: raw.linkedItemId,
    duplicateItemId: raw.duplicateItemId,
    dispatchedSessionId: raw.dispatchedSessionId,
    lastDispatchFailure: raw.lastDispatchFailure ?? null,
    summary,
    updatedAt: raw.updatedAt,
  };
}

function dedupeInboxEvents(
  primary: readonly InboxEventRecord[],
  secondary: readonly InboxEventRecord[],
): PipelineInboxEvent[] {
  const map = new Map<string, PipelineInboxEvent>();
  for (const ev of primary) map.set(ev.id, mapInboxEventRecord(ev));
  for (const ev of secondary) {
    if (!map.has(ev.id)) map.set(ev.id, mapInboxEventRecord(ev));
  }
  return [...map.values()].sort((a, b) => (b.lastTsMs || 0) - (a.lastTsMs || 0));
}

export function bucketForInboxEvent(ev: Pick<PipelineInboxEvent, 'channelType' | 'sourcePlugin' | 'trackerKey'>): IntakeSourceId {
  if (ev.channelType === 'group_chat' || ev.channelType === 'direct_chat') {
    return 'src-chat';
  }
  if (ev.channelType === 'issue' || ev.channelType === 'pr' || Boolean(ev.trackerKey)) {
    return 'src-tracker';
  }
  return 'src-webhook';
}

export function groupIntakeSources(events: readonly PipelineInboxEvent[]): IntakeSourceBucket[] {
  const webhookEvents: PipelineInboxEvent[] = [];
  const chatEvents: PipelineInboxEvent[] = [];
  const trackerEvents: PipelineInboxEvent[] = [];

  for (const ev of events) {
    const bucket = bucketForInboxEvent(ev);
    if (bucket === 'src-chat') chatEvents.push(ev);
    else if (bucket === 'src-tracker') trackerEvents.push(ev);
    else webhookEvents.push(ev);
  }

  const makeBucket = (
    id: IntakeSourceId,
    label: string,
    list: PipelineInboxEvent[],
  ): IntakeSourceBucket => ({
    id,
    label,
    count: list.length,
    pendingCount: list.filter((e) => e.handlingStatus === 'pending').length,
    sampleTitle: list[0]?.title ?? null,
    events: list,
  });

  return [
    makeBucket('src-webhook', 'Webhooks / Alerts', webhookEvents),
    makeBucket('src-chat', 'Chat / IM Signals', chatEvents),
    makeBucket('src-tracker', 'Issues / Trackers', trackerEvents),
  ];
}

export function mapWorkflowPipelineItem(
  raw: WorkflowPipelineItem,
  fallbackStatus: PipelineActiveStage,
  activeNowSet: ReadonlySet<string>,
  projectLabelOf: (key: string | null | undefined) => string,
): PipelineCardItem {
  const status: ItemStatus = raw.status ?? fallbackStatus;
  const projectKey = raw.projectKey ?? raw.projectKeys?.[0] ?? null;
  const projectKeys = raw.projectKeys?.length
    ? [...raw.projectKeys]
    : projectKey
      ? [projectKey]
      : [];
  const label = raw.projectLabel?.trim() || projectLabelOf(projectKey);
  const blockedReason = raw.blockedReason?.trim() ? raw.blockedReason.trim() : null;

  return {
    id: raw.id,
    kind: raw.kind ?? 'requirement',
    status,
    version: typeof raw.version === 'number' ? raw.version : null,
    priority: typeof raw.priority === 'number' ? raw.priority : 2,
    title: raw.title,
    projectKey,
    projectKeys,
    projectLabel: label,
    groupId: raw.groupId ?? 'other',
    groupLabel: raw.groupLabel ?? label,
    trackerKey: raw.trackerKey ?? null,
    blockedReason,
    isBlocked: isBlocked({ blockedReason }),
    latestProgress: raw.latestProgress ?? null,
    nextStep: raw.nextStep ?? null,
    dirtyCount: typeof raw.dirtyCount === 'number' ? raw.dirtyCount : 0,
    dirtyBranch: raw.dirtyBranch ?? null,
    activeBranch: raw.activeBranch ?? raw.agentSession?.branch ?? raw.dirtyBranch ?? null,
    workstreamId: raw.workstreamId ?? null,
    workstreamTitle: raw.workstreamTitle ?? null,
    triggeredRulesCount: typeof raw.triggeredRulesCount === 'number' ? raw.triggeredRulesCount : 0,
    agentSession: raw.agentSession ?? null,
    harvestSummary: raw.harvestSummary ?? null,
    changedFileCount:
      raw.harvestSummary?.changedFileCount ?? raw.agentSession?.changedFileCount ?? 0,
    lastSummary: raw.agentSession?.lastAssistantSnippet ?? raw.latestProgress ?? null,
    updatedAt: raw.updatedAt ?? null,
    isActiveNow: activeNowSet.has(raw.id),
  };
}

export function buildDualTokens(
  workflowDual: DualTokenSummary | null | undefined,
  automationOverview: AutomationOverview | null | undefined,
): PipelineDualTokens {
  const dual = workflowDual ?? automationOverview?.dualTokens ?? null;
  const byFeature = automationOverview?.byFeature ?? [];
  const brainWindowTokens = byFeature
    .filter((f) => f.source === 'navmark_brain')
    .reduce((sum, f) => sum + f.tokens, 0);
  const brainWindowCalls = byFeature
    .filter((f) => f.source === 'navmark_brain')
    .reduce((sum, f) => sum + f.calls, 0);
  const agentWindowTokens = byFeature
    .filter((f) => f.source === 'agent_runtime')
    .reduce((sum, f) => sum + f.tokens, 0);
  const agentWindowCalls = byFeature
    .filter((f) => f.source === 'agent_runtime')
    .reduce((sum, f) => sum + f.calls, 0);

  const brainTodayUsed = dual?.brain.todayUsed ?? automationOverview?.todayTokensUsed ?? 0;
  const brainDailyLimit = dual?.brain.dailyLimit ?? automationOverview?.dailyTokenLimit ?? 2_000_000;
  const brainPct =
    dual?.brain.pct !== undefined
      ? dual.brain.pct
      : brainDailyLimit > 0
        ? Math.round((brainTodayUsed / brainDailyLimit) * 1000) / 10
        : null;
  const brainCircuitBroken =
    dual?.brain.circuitBroken ??
    automationOverview?.circuitBroken ??
    (brainDailyLimit > 0 && brainTodayUsed >= brainDailyLimit);

  const agentTodayUsed = dual?.agentRuntime.todayUsed ?? 0;
  const agentDailyLimit =
    dual?.agentRuntime.dailyAutoLimit ?? automationOverview?.dailyAgentTokenLimit ?? 10_000_000;
  const agentPct =
    dual?.agentRuntime.pct !== undefined
      ? dual.agentRuntime.pct
      : agentDailyLimit > 0
        ? Math.round((agentTodayUsed / agentDailyLimit) * 1000) / 10
        : null;
  const agentEstimated = dual?.agentRuntime.estimated ?? true;
  const agentAutoCircuitBroken =
    dual?.agentRuntime.autoCircuitBroken ??
    (agentDailyLimit > 0 && agentTodayUsed >= agentDailyLimit);

  return {
    brain: {
      ledger: 'navmark_brain',
      exact: true,
      todayUsed: brainTodayUsed,
      dailyLimit: brainDailyLimit,
      pct: brainPct,
      circuitBroken: brainCircuitBroken,
      window7dTotal: brainWindowCalls > 0 ? brainWindowTokens : null,
      window7dCalls: brainWindowCalls > 0 ? brainWindowCalls : null,
    },
    agentRuntime: {
      ledger: 'agent_runtime',
      estimated: agentEstimated,
      todayUsed: agentTodayUsed,
      dailyAutoLimit: agentDailyLimit,
      pct: agentPct,
      autoCircuitBroken: agentAutoCircuitBroken,
      window7dTotal: agentWindowCalls > 0 ? agentWindowTokens : null,
      window7dCalls: agentWindowCalls > 0 ? agentWindowCalls : null,
    },
  };
}

function extractRetiredReason(rule: Rule): string | null {
  if (rule.retiredReason?.trim()) return rule.retiredReason.trim();
  if (rule.evidence) {
    const match = /退役原因[：:]\s*(.+)$/m.exec(rule.evidence);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return null;
}

export function classifyExperienceRules(
  experience: ExperienceResponse | null | undefined,
  projectLabelOf: (key: string | null | undefined) => string,
): {
  tierARules: PipelineRuleCard[];
  tierBRules: PipelineRuleCard[];
  activeRules: PipelineRuleCard[];
  candidateRules: PipelineRuleCard[];
  retiredRules: PipelineRuleCard[];
  rootCauses: RootCause[];
} {
  if (!experience) {
    return {
      tierARules: [],
      tierBRules: [],
      activeRules: [],
      candidateRules: [],
      retiredRules: [],
      rootCauses: [],
    };
  }

  const mergedById = new Map<number, Rule>();
  for (const r of experience.rules ?? []) mergedById.set(r.id, r);
  for (const c of experience.candidates ?? []) {
    if (!mergedById.has(c.id)) mergedById.set(c.id, c);
  }

  const mapped: PipelineRuleCard[] = [...mergedById.values()].map((rule) => {
    const projectKey = rule.projectKey ?? rule.projectKeys?.[0] ?? null;
    const projectKeys = rule.projectKeys?.length
      ? [...rule.projectKeys]
      : projectKey
        ? [projectKey]
        : [];
    const injectedCount = rule.injectedCount ?? 0;
    const helpedCount = rule.helpedCount ?? 0;
    const hurtCount = rule.hurtCount ?? 0;
    const utilityScore = typeof rule.utilityScore === 'number' ? rule.utilityScore : 1;
    // Tier A (inline): 已实测内联注入过会话且正向/中性效用的生效规则；其余生效规则归 Tier B (on_demand_read 零常驻索引)。
    const mountTier: RuleMountTier =
      rule.status === 'active' && injectedCount > 0 && utilityScore > 0
        ? 'inline'
        : 'on_demand_read';

    return {
      id: rule.id,
      title: rule.title,
      dimension: rule.dimension === 'inv' ? 'inv' : 'dom',
      mountTier,
      status: rule.status,
      projectKey,
      projectKeys,
      projectLabel: projectLabelOf(projectKey),
      cue: rule.cue?.trim() || null,
      cueGlobs: [...(rule.cueGlobs ?? [])],
      mechanism: rule.mechanism,
      scope: rule.scope ?? null,
      action: rule.action,
      sourceBugs: [...(rule.sourceBugs ?? [])],
      injectedCount,
      helpedCount,
      hurtCount,
      falseTriggerCount: rule.falseTriggerCount ?? 0,
      inScopeNoEffectCount: rule.inScopeNoEffectCount ?? 0,
      confoundedCount: rule.confoundedCount ?? 0,
      utilityScore,
      retiredReason: extractRetiredReason(rule),
      lastInjectedAt: rule.lastInjectedAt ?? null,
      lastHelpedAt: rule.lastHelpedAt ?? null,
      updatedAt: rule.updatedAt,
    };
  });

  const sortActive = (a: PipelineRuleCard, b: PipelineRuleCard): number =>
    b.injectedCount - a.injectedCount
    || b.helpedCount - a.helpedCount
    || b.utilityScore - a.utilityScore
    || b.id - a.id;

  const activeRules = mapped.filter((r) => r.status === 'active').sort(sortActive);
  const tierARules = activeRules.filter((r) => r.mountTier === 'inline');
  const tierBRules = activeRules.filter((r) => r.mountTier === 'on_demand_read');
  const candidateRules = mapped
    .filter((r) => r.status === 'candidate')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const retiredRules = mapped
    .filter((r) => r.status === 'retired' || r.status === 'superseded')
    .sort((a, b) => b.hurtCount - a.hurtCount || b.updatedAt.localeCompare(a.updatedAt));

  return {
    tierARules,
    tierBRules,
    activeRules,
    candidateRules,
    retiredRules,
    rootCauses: experience.rootCauses ?? [],
  };
}

function pickDefaultFocusItemId(
  allItems: readonly PipelineCardItem[],
  activeNowItemIds: readonly string[],
  workflowFocusId: string | null | undefined,
): string | null {
  const byId = new Map(allItems.map((it) => [it.id, it]));
  const liveItem = allItems.find(
    (it) =>
      it.agentSession?.status === 'running' ||
      it.agentSession?.status === 'queued',
  );
  if (liveItem) return liveItem.id;

  for (const id of activeNowItemIds) {
    if (byId.has(id)) return id;
  }
  if (workflowFocusId && byId.has(workflowFocusId)) return workflowFocusId;
  const firstDev = allItems.find((it) => it.status === 'developing');
  if (firstDev) return firstDev.id;
  return allItems[0]?.id ?? null;
}

function shortTopicKey(topicKey: string): string {
  const idx = topicKey.indexOf(':');
  return idx >= 0 ? topicKey.slice(idx + 1) : topicKey;
}

function mapTopicAssets(
  topics: readonly TopicView[],
  metrics: KnowledgeMetrics | null,
  allActiveItems: readonly PipelineCardItem[],
  archivedItems: readonly PipelineArchivedItem[],
  projectLabelOf: (key: string | null | undefined) => string,
): { featuredTopics: PipelineTopicAsset[]; allTopics: PipelineTopicAsset[] } {
  const hitsById = new Map<number, number>();
  for (const h of metrics?.topics.topHit ?? []) {
    hitsById.set(h.topicId, h.hits);
  }

  const itemsByProject = new Map<string, string[]>();
  const registerItem = (projectKey: string | null, itemId: string) => {
    if (!projectKey) return;
    const list = itemsByProject.get(projectKey) ?? [];
    if (!list.includes(itemId)) list.push(itemId);
    itemsByProject.set(projectKey, list);
  };
  for (const it of allActiveItems) {
    registerItem(it.projectKey, it.id);
    for (const pk of it.projectKeys) registerItem(pk, it.id);
  }
  for (const it of archivedItems) {
    registerItem(it.projectKey, it.id);
    for (const pk of it.projectKeys) registerItem(pk, it.id);
  }

  const dedup = new Map<number, TopicView>();
  for (const t of topics) {
    if (!dedup.has(t.id)) dedup.set(t.id, t);
  }

  const allAssets: PipelineTopicAsset[] = [...dedup.values()].map((t) => ({
    id: t.id,
    projectKey: t.projectKey,
    projectLabel: projectLabelOf(t.projectKey),
    topicKey: t.topicKey,
    shortKey: shortTopicKey(t.topicKey),
    title: t.title,
    summary: t.summary,
    verification: t.verification,
    summaryStale: t.summaryStale,
    needsCompile: t.needsCompile,
    conflictNote: t.conflictNote,
    codeRefs: t.codeRefs,
    staleCode: t.staleCode,
    counts: { current: t.evidenceCount, proposal: 0, history: 0 },
    staleEvidence: t.staleEvidence,
    newEvidence: t.newEvidence,
    dirtyFeedbackCount: 0,
    hits7d: hitsById.get(t.id) ?? 0,
    generatedAt: t.generatedAt,
    updatedAt: t.updatedAt,
    linkedItemIds: itemsByProject.get(t.projectKey) ?? [],
  }));

  const scoreTopic = (a: PipelineTopicAsset): number => {
    let score = 0;
    if (a.verification === 'conflicted') score += 60;
    if (a.summaryStale) score += 45;
    if (a.hits7d > 0) score += 30 + Math.min(30, a.hits7d * 5);
    if (a.verification === 'verified') score += 20;
    if (a.codeRefs > 0) score += 10 + Math.min(10, a.codeRefs);
    if (a.linkedItemIds.length > 0) score += 12;
    if (a.summary) score += 5;
    return score;
  };

  const sorted = [...allAssets].sort(
    (a, b) => scoreTopic(b) - scoreTopic(a) || b.updatedAt.localeCompare(a.updatedAt),
  );

  // 为底部 Dagster Wiki 资产卡优先挑出跨项目多样化的 4 个高价值主题，避免同一项目独占全部槽位
  const featured: PipelineTopicAsset[] = [];
  const seenProjects = new Set<string>();
  for (const asset of sorted) {
    if (featured.length >= 4) break;
    if (!seenProjects.has(asset.projectKey)) {
      featured.push(asset);
      seenProjects.add(asset.projectKey);
    }
  }
  for (const asset of sorted) {
    if (featured.length >= 4) break;
    if (!featured.some((f) => f.id === asset.id)) {
      featured.push(asset);
    }
  }

  return { featuredTopics: featured, allTopics: sorted };
}

export function selectTopTopicProjectKeys(
  metrics: KnowledgeMetrics | null,
  workflow: WorkflowSummary | null,
  projects: readonly ProjectSummary[],
  maxProjects = 6,
): string[] {
  const { canonicalOf } = buildProjectLabelLookup(projects);
  const picked: string[] = [];
  const push = (raw: string | null | undefined) => {
    if (!raw || picked.length >= maxProjects) return;
    const canonical = canonicalOf(raw);
    if (canonical && !picked.includes(canonical)) {
      picked.push(canonical);
    }
  };

  for (const bp of metrics?.byProject ?? []) {
    push(bp.projectKey);
  }
  if (workflow) {
    for (const stage of PIPELINE_ACTIVE_STAGES) {
      for (const item of workflow.pipeline[stage] ?? []) {
        push(item.projectKey);
      }
    }
  }
  for (const p of projects) {
    if (p.pinned || p.itemOpen > 0) push(p.projectKey);
  }
  return picked;
}

/* ============================================================================
 * 1. 全量 5-Pillar 真实数据并行加载器（Promise.allSettled 局部容错隔离）
 * ========================================================================== */

export interface LoadPipelineSnapshotOptions {
  deps?: Partial<PipelineApiDeps>;
  maxTopicProjects?: number;
}

export async function loadPipelineOverviewSnapshot(
  options: LoadPipelineSnapshotOptions = {},
): Promise<PipelineOverviewSnapshot> {
  const deps: PipelineApiDeps = { ...DEFAULT_API_DEPS, ...(options.deps ?? {}) };
  const warnings: string[] = [];

  const capture = <T,>(
    res: PromiseSettledResult<T>,
    label: string,
    fallback: T,
    labelEn = label,
  ): T => {
    if (res.status === 'fulfilled') return res.value;
    warnings.push(
      getCurrentLocale() === 'zh-CN'
        ? `${label}加载失败：${describeError(res.reason).text}`
        : `Failed to load ${labelEn}: ${describeError(res.reason).text}`,
    );
    return fallback;
  };

  const [
    workflowRes,
    inboxPendingRes,
    inboxAllRes,
    releasedRes,
    scorecardRes,
    experienceRes,
    automationRes,
    stepsRes,
    negativeRes,
    knowledgeRes,
    projectsRes,
  ] = await Promise.allSettled([
    deps.getWorkflowSummary(),
    deps.listInboxEventsApi({ status: 'pending', limit: 30 }),
    deps.listInboxEventsApi({ status: 'all', limit: 30 }),
    deps.listItems({ statuses: ['released'], limit: 20, orderBy: 'updated' }),
    deps.getEvolutionScorecardApi(30),
    deps.getExperience('all'),
    deps.getAutomationOverview(7),
    deps.listAutomationSteps({ days: 7, stage: 'actionable', limit: 30 }),
    deps.listNegativeSamplesApi({ activeOnly: true, limit: 20 }),
    deps.getKnowledgeMetrics(7),
    deps.listProjects(false),
  ]);

  const workflow = capture<WorkflowSummary | null>(workflowRes, '工作流产线摘要', null, 'workflow pipeline summary');
  const inboxPending = capture<InboxEventsResponse | null>(inboxPendingRes, '收件箱待处理列表', null, 'pending inbox list');
  const inboxAll = capture<InboxEventsResponse | null>(inboxAllRes, '收件箱近期消息', null, 'recent inbox messages');
  const releasedResp = capture<{ items: Item[] } | null>(releasedRes, '已上线归档事项', null, 'released archive items');
  const scorecard = capture<EvolutionScorecard | null>(scorecardRes, '30 天自演进计分板', null, '30-day evolution scorecard');
  const experience = capture<ExperienceResponse | null>(experienceRes, '经验规则库', null, 'experience rule library');
  const automationOverview = capture<AutomationOverview | null>(automationRes, '自动化概览', null, 'automation overview');
  const stepsResp = capture<{ steps: AutomationStep[] } | null>(stepsRes, '自动化审计步骤', null, 'automation audit steps');
  const negativeResp = capture<{ samples: NegativeSample[] } | null>(negativeRes, '纠偏反例池', null, 'negative sample pool');
  const knowledgeMetrics = capture<KnowledgeMetrics | null>(knowledgeRes, '知识库指标', null, 'knowledge metrics');
  const projectsResp = capture<{ projects: ProjectSummary[] } | null>(projectsRes, '项目目录', null, 'project directory');

  const projects = projectsResp?.projects ?? [];
  const { labelOf } = buildProjectLabelLookup(projects);

  // Stage 2: 按活跃项目并行拉取真实 TopicView（单项失败不阻断其它项目）
  const topicProjectKeys = selectTopTopicProjectKeys(
    knowledgeMetrics,
    workflow,
    projects,
    options.maxTopicProjects ?? 6,
  );
  const topicResults = await Promise.allSettled(
    topicProjectKeys.map((pk) => deps.getProjectTopics(pk)),
  );
  const rawTopics: TopicView[] = [];
  const loadedProjectKeys: string[] = [];
  topicResults.forEach((res, idx) => {
    const pk = topicProjectKeys[idx];
    if (!pk) return;
    if (res.status === 'fulfilled') {
      loadedProjectKeys.push(pk);
      rawTopics.push(...(res.value.topics ?? []));
    } else {
      warnings.push(
        getCurrentLocale() === 'zh-CN'
          ? `项目 ${shortProjectKey(pk)} 主题知识加载失败：${describeError(res.reason).text}`
          : `Failed to load topic knowledge for ${shortProjectKey(pk)}: ${describeError(res.reason).text}`,
      );
    }
  });

  // ---- Pillar 1: 有消息进来 (intake) ----
  const mergedEvents = dedupeInboxEvents(
    inboxPending?.events ?? [],
    inboxAll?.events ?? [],
  );
  const pendingEvents = mergedEvents.filter((e) => e.handlingStatus === 'pending');
  const ignoredEvents = mergedEvents.filter((e) => e.handlingStatus === 'ignored');
  const inboxCounts = inboxPending?.counts ?? inboxAll?.counts ?? emptyInboxCounts();

  const intake: PipelineIntakeData = {
    counts: inboxCounts,
    sources: groupIntakeSources(mergedEvents),
    pendingEvents,
    recentEvents: mergedEvents,
    ignoredEvents,
  };

  // ---- Pillar 2: 有问题被处理 (processing) ----
  const activeNowItemIds = workflow?.activeNowItemIds ?? [];
  const activeNowSet = new Set(activeNowItemIds);
  const stages: Record<PipelineActiveStage, PipelineCardItem[]> = {
    developing: (workflow?.pipeline.developing ?? []).map((it) =>
      mapWorkflowPipelineItem(it, 'developing', activeNowSet, labelOf),
    ),
    pending_test: (workflow?.pipeline.pending_test ?? []).map((it) =>
      mapWorkflowPipelineItem(it, 'pending_test', activeNowSet, labelOf),
    ),
    testing: (workflow?.pipeline.testing ?? []).map((it) =>
      mapWorkflowPipelineItem(it, 'testing', activeNowSet, labelOf),
    ),
    pending_release: (workflow?.pipeline.pending_release ?? []).map((it) =>
      mapWorkflowPipelineItem(it, 'pending_release', activeNowSet, labelOf),
    ),
  };
  const allActiveItems: PipelineCardItem[] = [
    ...stages.developing,
    ...stages.pending_test,
    ...stages.testing,
    ...stages.pending_release,
  ];
  const blockedItems = allActiveItems.filter((it) => it.isBlocked);

  const processing: PipelineProcessingData = {
    stages,
    allItems: allActiveItems,
    blockedItems,
    counts: {
      developing: stages.developing.length,
      pending_test: stages.pending_test.length,
      testing: stages.testing.length,
      pending_release: stages.pending_release.length,
      developingCount: workflow?.developingCount ?? stages.developing.length,
      pendingVerifyCount:
        workflow?.pendingVerifyCount ?? stages.pending_test.length + stages.testing.length,
      blockedCount: workflow?.blockedCount ?? blockedItems.length,
      recentReleasedCount: workflow?.recentReleasedCount ?? 0,
      activeTotal: allActiveItems.length,
    },
    computeQuota: buildComputeQuota(workflow),
    activeNowItemIds,
    focusItemId: pickDefaultFocusItemId(
      allActiveItems,
      activeNowItemIds,
      workflow?.focusItem?.id,
    ),
    standaloneSessions: workflow?.standaloneSessions ?? [],
    dirtyWorkspaces: workflow?.dirtyWorkspaces ?? [],
    workstreams: workflow?.workstreams ?? [],
  };

  // ---- Pillar 4: 自身经验在总结 (evolution) —— 先映射规则以便给 Pillar 3 回填 distilledRuleIds ----
  const classifiedRules = classifyExperienceRules(experience, labelOf);
  const dualTokens = buildDualTokens(workflow?.dualTokens, automationOverview);

  const evolution: PipelineEvolutionData = {
    scorecard30d: scorecard,
    dualTokens,
    tierARules: classifiedRules.tierARules,
    tierBRules: classifiedRules.tierBRules,
    activeRules: classifiedRules.activeRules,
    candidateRules: classifiedRules.candidateRules,
    retiredRules: classifiedRules.retiredRules,
    rootCauses: classifiedRules.rootCauses,
    recentSteps: stepsResp?.steps ?? [],
    negativeSamples: negativeResp?.samples ?? [],
    automationOverview,
  };

  // ---- Pillar 3: 有问题被归档 (archived) ----
  const pulse24h = workflow?.evolutionPulse24h ?? emptyPulse24h();
  const rulesByBug = new Map<string, number[]>();
  for (const r of classifiedRules.activeRules) {
    for (const bugId of r.sourceBugs) {
      const list = rulesByBug.get(bugId) ?? [];
      if (!list.includes(r.id)) list.push(r.id);
      rulesByBug.set(bugId, list);
    }
  }
  const undoStepByItemId = new Map<string, EvolutionPulseStepSummary>();
  for (const step of pulse24h.recentUndoableSteps) {
    if (step.targetId && step.canUndo && !undoStepByItemId.has(step.targetId)) {
      undoStepByItemId.set(step.targetId, step);
    }
  }

  const recentReleased: PipelineArchivedItem[] = (releasedResp?.items ?? []).map((it) => {
    const projectKey = it.projectKeys?.[0] ?? null;
    return {
      id: it.id,
      kind: it.kind,
      status: it.status,
      version: it.version,
      title: it.title,
      projectKey,
      projectKeys: [...(it.projectKeys ?? [])],
      projectLabel: labelOf(projectKey),
      trackerKey: it.trackerKey,
      latestProgress: it.latestProgress,
      updatedAt: it.updatedAt,
      undoableStep: undoStepByItemId.get(it.id) ?? null,
      distilledRuleIds: rulesByBug.get(it.id) ?? [],
    };
  });

  const archived: PipelineArchivedData = {
    recentReleasedCount7d: workflow?.recentReleasedCount ?? recentReleased.length,
    recentReleased,
    pulse24h,
    filteredNoiseCount: inboxCounts.ignored,
    recentNoiseEvents: ignoredEvents,
  };

  // ---- Pillar 5: 知识在沉淀 (knowledge) ----
  const { featuredTopics, allTopics } = mapTopicAssets(
    rawTopics,
    knowledgeMetrics,
    allActiveItems,
    recentReleased,
    labelOf,
  );

  const knowledge: PipelineKnowledgeData = {
    metrics7d: knowledgeMetrics,
    featuredTopics,
    allTopics,
    loadedProjectKeys,
    recentRuns: knowledgeMetrics?.runs ?? [],
  };

  return {
    fetchedAt: new Date().toISOString(),
    warnings,
    projects,
    intake,
    processing,
    archived,
    evolution,
    knowledge,
  };
}

/* ============================================================================
 * 2. 按需加载单事项详情（含 plainBrief、harvest、triggeredRules、agentSessions、revisions）
 * ========================================================================== */

export async function loadPipelineItemDetail(
  itemId: string,
  sessionId?: string,
): Promise<PipelineItemDetailBundle> {
  const warnings: string[] = [];
  const [wbRes, detailRes] = await Promise.allSettled([
    getItemWorkbenchApi(itemId, sessionId),
    getItem(itemId),
  ]);

  const workbench = wbRes.status === 'fulfilled' ? wbRes.value : null;
  if (wbRes.status === 'rejected') {
    warnings.push(tGlobal('po.warn.workbenchLoad', { error: describeError(wbRes.reason).text }));
  }
  const itemDetail = detailRes.status === 'fulfilled' ? detailRes.value : null;
  if (detailRes.status === 'rejected') {
    warnings.push(tGlobal('po.warn.itemDetailLoad', { error: describeError(detailRes.reason).text }));
  }

  return {
    itemId,
    workbench,
    itemDetail,
    plainBrief: workbench?.plainBrief ?? itemDetail?.plainBrief ?? null,
    harvest: workbench?.harvest ?? null,
    triggeredRules: workbench?.triggeredRules ?? [],
    verificationChecks: workbench?.verificationChecks ?? itemDetail?.verificationChecks ?? [],
    agentSessions: workbench?.agentSessions ?? [],
    activeSession: workbench?.activeSession ?? null,
    warnings,
  };
}

export async function loadPipelineTopicDetail(
  topicId: number,
): Promise<PipelineTopicDetailBundle> {
  try {
    const topic = await getTopic(topicId);
    return { topic, warning: null };
  } catch (err) {
    return { topic: null, warning: describeError(err).text };
  }
}

/* ============================================================================
 * 3. 真实执行瀑布流构造器（零虚构结论/零虚构耗时）
 * ========================================================================== */

interface RawDraftSpan {
  label: string;
  sublabel?: string;
  isChild?: boolean;
  durationLabel: string;
  status: WaterfallSpanStatus;
  tone: WaterfallSpanTone;
  note: string;
  meta: WaterfallSpanMeta;
  /** 可选真实耗时（毫秒），仅当存在实测 durationMs 或起止时间戳时填充。 */
  realDurationMs?: number | null;
  /** 若为子会话（forensic/review），用于嵌套到父级执行槽。 */
  parentKind?: 'runtime';
  /** 默认排序权重，确保视觉节奏清晰。 */
  weight: number;
}

function extractStepPayloadIds(outputJson: unknown): {
  itemId?: string;
  eventId?: string;
  ruleId?: number;
} {
  if (!outputJson || typeof outputJson !== 'object') return {};
  const rec = outputJson as Record<string, unknown>;
  return {
    ...(typeof rec.itemId === 'string' ? { itemId: rec.itemId } : {}),
    ...(typeof rec.eventId === 'string' ? { eventId: rec.eventId } : {}),
    ...(typeof rec.ruleId === 'number' ? { ruleId: rec.ruleId } : {}),
  };
}

function isDetailBundle(
  detail: PipelineItemDetailBundle | ItemWorkbenchDetail | null | undefined,
): detail is PipelineItemDetailBundle {
  return Boolean(detail && 'workbench' in detail && 'itemId' in detail);
}

function safeDiffMs(startIso: string | null | undefined, endIso: string | null | undefined): number | null {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
  return e - s;
}

function humanOutcomeLabel(outcome: string): string {
  switch (outcome) {
    case 'pending':
      return tGlobal('po.outcome.pending');
    case 'accepted':
      return tGlobal('po.outcome.accepted');
    case 'reworked':
      return tGlobal('po.outcome.reworked');
    case 'rolled_back':
      return tGlobal('po.outcome.rolled_back');
    case 'abandoned':
      return tGlobal('po.outcome.abandoned');
    default:
      return outcome;
  }
}

function clipText(raw: string | null | undefined, max = 180): string {
  if (!raw) return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function reviewVerdictMapping(verdict: ReviewVerdict | null | undefined): {
  status: WaterfallSpanStatus;
  tone: WaterfallSpanTone;
  sublabel: string;
  label: string;
} {
  switch (verdict) {
    case 'pass':
      return { status: 'pass', tone: 'ok', sublabel: 'PASS', label: tGlobal('po.wf.verdict.pass') };
    case 'conditional':
      return { status: 'conditional', tone: 'warn', sublabel: 'CONDITIONAL', label: tGlobal('po.wf.verdict.conditional') };
    case 'block':
      return { status: 'blocked', tone: 'orange', sublabel: 'BLOCK', label: tGlobal('po.wf.verdict.block') };
    case 'skipped_fallback':
      return { status: 'done', tone: 'slate', sublabel: 'FALLBACK', label: tGlobal('po.wf.verdict.fallback') };
    default:
      return { status: 'waiting', tone: 'slate', sublabel: 'UNREVIEWED', label: tGlobal('po.wf.verdict.unreviewed') };
  }
}

export function buildExecutionWaterfall(
  item: PipelineCardItem,
  detail?: PipelineItemDetailBundle | ItemWorkbenchDetail | null,
  relatedSteps: readonly AutomationStep[] = [],
  linkedInboxEvents: readonly PipelineInboxEvent[] = [],
): ExecutionWaterfallModel {
  const workbench: ItemWorkbenchDetail | null = isDetailBundle(detail)
    ? detail.workbench
    : (detail ?? null);
  const itemDetail: ItemDetail | null = isDetailBundle(detail) ? detail.itemDetail : null;

  const activeSession: AgentSessionRecord | null = workbench?.activeSession ?? null;
  const briefSession: WorkflowSessionBrief | null = item.agentSession ?? null;
  const agentSessions: AgentSessionRecord[] = workbench?.agentSessions ?? [];
  const harvest: SessionHarvest | null = workbench?.harvest ?? null;
  const harvestSummary: WorkflowHarvestBrief | null = item.harvestSummary ?? null;
  const triggeredRules: RuleEvaluation[] = workbench?.triggeredRules ?? [];
  const verificationChecks: ItemVerificationCheck[] =
    workbench?.verificationChecks ?? itemDetail?.verificationChecks ?? [];
  const staleness = workbench?.staleness ?? null;

  const itemSteps = relatedSteps.filter((s) => {
    const p = extractStepPayloadIds(s.outputJson);
    return (
      s.targetId === item.id ||
      p.itemId === item.id ||
      (activeSession?.sessionId ? s.targetId === activeSession.sessionId : false)
    );
  });
  const intakeStep = itemSteps.find(
    (s) => s.stage === 'fetch' || s.stage === 'analyze' || s.module === 'inbox_triage',
  );
  const linkedEvent =
    linkedInboxEvents.find(
      (e) =>
        e.linkedItemId === item.id ||
        e.duplicateItemId === item.id ||
        (item.trackerKey !== null && e.trackerKey === item.trackerKey),
    ) ?? null;

  const drafts: RawDraftSpan[] = [];

  // 1) 信号入队 / 事项登记
  if (linkedEvent) {
    const stepDurMs = intakeStep?.durationMs ?? null;
    drafts.push({
      label: tGlobal('po.wf.intake.external'),
      sublabel: linkedEvent.trackerKey ?? linkedEvent.id.slice(0, 10),
      status: 'done',
      tone: 'ok',
      durationLabel:
        stepDurMs !== null
          ? formatDurationMs(stepDurMs)
          : tGlobal('po.common.countMessages', { count: linkedEvent.messageCount }),
      note: [
        tGlobal('po.wf.intake.source', {
          channel: linkedEvent.channelName || tGlobal('po.wf.intake.unknownChannel'),
          sender: linkedEvent.sender || tGlobal('po.wf.intake.unknownSender'),
        }),
        linkedEvent.summary ? clipText(linkedEvent.summary, 140) : clipText(linkedEvent.title, 120),
        intakeStep && intakeStep.totalTokens > 0
          ? tGlobal('po.wf.intake.triageTokens', { tokens: formatCompactTokens(intakeStep.totalTokens) })
          : null,
      ]
        .filter(Boolean)
        .join(' · '),
      meta: {
        kind: 'intake',
        timestamp: linkedEvent.updatedAt ?? intakeStep?.createdAt ?? item.updatedAt,
        eventId: linkedEvent.id,
        stepId: intakeStep?.id ?? null,
      },
      realDurationMs: stepDurMs,
      weight: 10,
    });
  } else if (intakeStep) {
    drafts.push({
      label: clipText(intakeStep.title, 28),
      sublabel: intakeStep.module,
      status: intakeStep.status === 'failed' ? 'blocked' : 'done',
      tone: intakeStep.status === 'failed' ? 'warn' : 'ok',
      durationLabel:
        intakeStep.durationMs !== null
          ? formatDurationMs(intakeStep.durationMs)
          : formatRelativeTime(intakeStep.createdAt),
      note: intakeStep.reason
        ? tGlobal('po.wf.intake.stepReason', { title: intakeStep.title, reason: clipText(intakeStep.reason, 160) })
        : intakeStep.title,
      meta: {
        kind: 'intake',
        timestamp: intakeStep.createdAt,
        stepId: intakeStep.id,
        model: intakeStep.model,
      },
      realDurationMs: intakeStep.durationMs,
      weight: 10,
    });
  } else {
    const createdAt = itemDetail?.createdAt ?? item.updatedAt;
    drafts.push({
      label: item.trackerKey
        ? tGlobal('po.wf.intake.tracker', { key: item.trackerKey })
        : tGlobal('po.wf.intake.board'),
      sublabel: item.trackerKey ?? item.id,
      status: 'done',
      tone: 'slate',
      durationLabel: formatRelativeTime(createdAt),
      note: `${item.projectLabel} · ${statusLabel(item.status)}${item.trackerKey ? tGlobal('po.wf.intake.linkedTicket', { key: item.trackerKey }) : ''}`,
      meta: {
        kind: 'intake',
        timestamp: createdAt,
      },
      realDurationMs: null,
      weight: 10,
    });
  }

  // 2) 经验规则挂载（真实 triggeredRules 或 triggeredRulesCount）
  const hasAnyExecution = Boolean(activeSession || briefSession || harvest || harvestSummary);
  if (triggeredRules.length > 0) {
    const inlineCount = triggeredRules.filter((r) => r.mountTier === 'inline').length;
    const onDemandCount = triggeredRules.length - inlineCount;
    const ruleIds = triggeredRules.map((r) => r.ruleId);
    const titles = triggeredRules
      .slice(0, 3)
      .map((r) =>
        `RULE-${r.ruleId}${r.ruleTitle ? tGlobal('po.wf.rules.titleQuote', { title: clipText(r.ruleTitle, 24) }) : ''}`,
      )
      .join(tGlobal('po.wf.join.enum'));
    const helped = triggeredRules.filter((r) => r.verdict === 'helped').length;
    const hurt = triggeredRules.filter((r) => r.verdict === 'hurt').length;
    drafts.push({
      label: tGlobal('po.wf.rules.narrowMount', { count: triggeredRules.length }),
      sublabel:
        inlineCount > 0
          ? `INLINE ×${inlineCount}`
          : `INDEX ×${onDemandCount}`,
      status: inlineCount > 0 ? 'inline' : 'done',
      tone: hurt > 0 ? 'warn' : 'accent',
      durationLabel: tGlobal('po.wf.rules.count', { count: triggeredRules.length }),
      note: `${titles}${helped > 0 || hurt > 0 ? tGlobal('po.wf.rules.measured', { helped, hurt }) : tGlobal('po.wf.rules.awaitingAttribution')}`,
      meta: {
        kind: 'rules',
        timestamp: triggeredRules[0]?.createdAt ?? null,
        ruleIds,
      },
      realDurationMs: null,
      weight: 9,
    });
  } else if (item.triggeredRulesCount > 0) {
    drafts.push({
      label: tGlobal('po.wf.rules.projectMount', { count: item.triggeredRulesCount }),
      sublabel: `RULES ×${item.triggeredRulesCount}`,
      status: 'inline',
      tone: 'accent',
      durationLabel: tGlobal('po.wf.rules.count', { count: item.triggeredRulesCount }),
      note: tGlobal('po.wf.rules.projectMountNote', { count: item.triggeredRulesCount }),
      meta: {
        kind: 'rules',
        timestamp: briefSession?.updatedAt ?? item.updatedAt,
      },
      realDurationMs: null,
      weight: 9,
    });
  } else if (hasAnyExecution) {
    drafts.push({
      label: tGlobal('po.wf.rules.zeroHit'),
      sublabel: 'ZERO BLOAT',
      status: 'idle',
      tone: 'slate',
      durationLabel: tGlobal('po.wf.rules.zeroHitShort'),
      note: tGlobal('po.wf.rules.zeroHitNote'),
      meta: {
        kind: 'rules',
        timestamp: activeSession?.createdAt ?? briefSession?.updatedAt ?? null,
        ruleIds: [],
      },
      realDurationMs: null,
      weight: 7,
    });
  }

  // 3) 分支与受控 Worktree 工作区
  const branch = workbench?.activeBranch ?? activeSession?.branch ?? item.activeBranch;
  const worktreePath = activeSession?.worktreePath ?? briefSession?.worktreePath ?? null;
  if (worktreePath) {
    drafts.push({
      label: tGlobal('po.wf.worktree.isolated'),
      sublabel: branch ? clipText(branch, 22) : 'WORKTREE',
      status: 'isolated',
      tone: item.dirtyCount > 0 ? 'warn' : 'slate',
      durationLabel: item.dirtyCount > 0 ? tGlobal('po.wf.worktree.dirty', { count: item.dirtyCount }) : 'ISOLATED',
      note: [
        tGlobal('po.wf.worktree.note', { path: worktreePath }),
        branch ? tGlobal('po.wf.worktree.noteBranch', { branch }) : '',
        item.dirtyCount > 0
          ? tGlobal('po.wf.worktree.noteDirty', { count: item.dirtyCount })
          : tGlobal('po.wf.worktree.noteClean'),
      ].join(''),
      meta: {
        kind: 'worktree',
        branch,
      },
      realDurationMs: null,
      weight: 10,
    });
  } else if (branch || item.dirtyCount > 0) {
    drafts.push({
      label: branch
        ? tGlobal('po.wf.branch.active', { branch: clipText(branch, 22) })
        : tGlobal('po.wf.branch.localCheckout'),
      sublabel: item.dirtyCount > 0 ? `DIRTY ${item.dirtyCount}` : 'CLEAN',
      status: item.dirtyCount > 0 ? 'waiting' : 'isolated',
      tone: item.dirtyCount > 0 ? 'warn' : 'slate',
      durationLabel: item.dirtyCount > 0 ? tGlobal('po.wf.branch.uncommitted', { count: item.dirtyCount }) : 'CLEAN',
      note: [
        branch ? tGlobal('po.wf.branch.note', { branch }) : tGlobal('po.wf.branch.mainCheckout'),
        item.dirtyCount > 0
          ? tGlobal('po.wf.branch.noteDirty', { count: item.dirtyCount })
          : tGlobal('po.wf.branch.noteClean'),
      ].join(''),
      meta: {
        kind: 'worktree',
        branch,
      },
      realDurationMs: null,
      weight: 9,
    });
  } else {
    drafts.push({
      label: tGlobal('po.wf.branch.unbound'),
      sublabel: 'UNBOUND',
      status: 'idle',
      tone: 'slate',
      durationLabel: tGlobal('po.wf.branch.unboundShort'),
      note: tGlobal('po.wf.branch.unboundNote'),
      meta: { kind: 'worktree', branch: null },
      realDurationMs: null,
      weight: 8,
    });
  }

  // 4) Agent 运行时主会话执行
  const effectiveSessionStatus = (activeSession?.status ?? briefSession?.status ?? '').toLowerCase();
  const effectiveModel = activeSession?.model ?? briefSession?.model ?? activeSession?.runtimePlugin ?? briefSession?.runtimePlugin ?? null;
  const effectiveSessionId = activeSession?.sessionId ?? briefSession?.sessionId ?? harvest?.sessionId ?? null;

  let runtimeDurMs: number | null = null;
  let runtimeStatus: WaterfallSpanStatus = 'idle';
  let runtimeTone: WaterfallSpanTone = 'slate';

  if (activeSession || briefSession) {
    runtimeDurMs = safeDiffMs(
      activeSession?.externalCreatedAt ?? activeSession?.createdAt,
      activeSession?.externalUpdatedAt ?? activeSession?.updatedAt,
    );
    if (effectiveSessionStatus === 'running' || effectiveSessionStatus === 'queued') {
      runtimeStatus = 'running';
      runtimeTone = 'orange';
    } else if (effectiveSessionStatus === 'waiting') {
      runtimeStatus = 'waiting';
      runtimeTone = 'warn';
    } else if (effectiveSessionStatus === 'failed') {
      runtimeStatus = 'blocked';
      runtimeTone = 'orange';
    } else {
      runtimeStatus = 'done';
      runtimeTone = 'ok';
    }
    const snippet = clipText(
      activeSession?.lastAssistantMessage ?? briefSession?.lastAssistantSnippet ?? item.lastSummary,
      160,
    );
    const changedCnt =
      harvest?.finalChangedFiles.length ??
      activeSession?.changedFiles.length ??
      briefSession?.changedFileCount ??
      item.changedFileCount;

    drafts.push({
      label: effectiveModel
        ? tGlobal('po.wf.runtime.mainWithModel', { model: clipText(effectiveModel, 18) })
        : tGlobal('po.wf.runtime.main'),
      sublabel: effectiveModel ? clipText(effectiveModel, 18) : effectiveSessionId?.slice(0, 8) ?? 'AGENT',
      status: runtimeStatus,
      tone: runtimeTone,
      durationLabel:
        runtimeStatus === 'running'
          ? runtimeDurMs !== null
            ? tGlobal('po.wf.runtime.elapsed', { duration: formatDurationMs(runtimeDurMs) })
            : tGlobal('po.wf.runtime.running')
          : runtimeStatus === 'waiting'
            ? tGlobal('po.wf.runtime.waitingInput')
            : runtimeDurMs !== null
              ? formatDurationMs(runtimeDurMs)
              : formatRelativeTime(activeSession?.externalUpdatedAt ?? briefSession?.updatedAt),
      note:
        snippet ||
        `${tGlobal('po.wf.runtime.note', {
          sessionId: (effectiveSessionId ?? '').slice(0, 8),
          status: effectiveSessionStatus || 'idle',
        })}${changedCnt > 0 ? tGlobal('po.wf.runtime.noteChanged', { count: changedCnt }) : ''}`,
      meta: {
        kind: 'runtime',
        timestamp: activeSession?.externalUpdatedAt ?? briefSession?.updatedAt ?? null,
        sessionId: effectiveSessionId,
        model: effectiveModel,
        changedFilesCount: changedCnt,
      },
      realDurationMs: runtimeDurMs,
      weight: 32,
    });
  } else {
    drafts.push({
      label: tGlobal('po.wf.runtime.notDispatched'),
      sublabel: 'IDLE',
      status: 'idle',
      tone: 'slate',
      durationLabel: tGlobal('po.wf.runtime.notStarted'),
      note: tGlobal('po.wf.runtime.notDispatchedNote'),
      meta: { kind: 'runtime', sessionId: null },
      realDurationMs: null,
      weight: 22,
    });
  }

  // 5) 可选嵌套子会话：取证简报
  const forensicSession = agentSessions.find((t) => t.sessionRole === 'forensic') ?? null;
  if (forensicSession || harvest?.forensicSessionId || harvest?.forensicBrief) {
    const fRunning =
      forensicSession?.status === 'running' || forensicSession?.status === 'queued';
    const fDurMs = safeDiffMs(
      forensicSession?.externalCreatedAt ?? forensicSession?.createdAt,
      forensicSession?.externalUpdatedAt ?? forensicSession?.updatedAt,
    );
    const suspectCount = harvest?.forensicBrief?.suspectFiles.length ?? 0;
    const briefNote = harvest?.forensicBrief?.hypothesis
      ? clipText(harvest.forensicBrief.hypothesis, 160)
      : forensicSession?.lastAssistantMessage
        ? clipText(forensicSession.lastAssistantMessage, 160)
        : tGlobal('po.wf.forensic.briefDone');

    drafts.push({
      label: forensicSession?.model
        ? tGlobal('po.wf.forensic.labelWithModel', { model: clipText(forensicSession.model, 16) })
        : tGlobal('po.wf.forensic.label'),
      sublabel: forensicSession?.model ? clipText(forensicSession.model, 16) : 'FORENSIC',
      isChild: true,
      parentKind: 'runtime',
      status: fRunning ? 'running' : 'done',
      tone: fRunning ? 'orange' : 'ok',
      durationLabel:
        fDurMs !== null
          ? formatDurationMs(fDurMs)
          : suspectCount > 0
            ? tGlobal('po.wf.forensic.suspectFiles', { count: suspectCount })
            : fRunning
              ? tGlobal('po.wf.forensic.running')
              : tGlobal('po.wf.forensic.done'),
      note: briefNote,
      meta: {
        kind: 'forensic',
        timestamp: forensicSession?.externalUpdatedAt ?? harvest?.updatedAt ?? null,
        sessionId: forensicSession?.sessionId ?? harvest?.forensicSessionId ?? null,
        model: forensicSession?.model ?? null,
      },
      realDurationMs: fDurMs,
      weight: 14,
    });
  }

  // 6) 真实命令验证 / 产物收割 / 三方审查
  const reviewSession = agentSessions.find((t) => t.sessionRole === 'review') ?? null;
  if (harvest) {
    if (harvest.commandsRan.length > 0) {
      const passedCount = harvest.commandsRan.filter((c) => c.passed === true).length;
      const failedCount = harvest.commandsRan.filter((c) => c.passed === false).length;
      const cmdPreview = harvest.commandsRan
        .slice(0, 3)
        .map((c) => `${c.cmd}${c.passed === true ? ' ✓' : c.passed === false ? ' ✗' : ''}`)
        .join(tGlobal('po.wf.join.semicolon'));
      drafts.push({
        label: tGlobal('po.wf.verify.commands', { passed: passedCount, total: harvest.commandsRan.length }),
        sublabel: failedCount > 0 ? `${failedCount} FAILED` : passedCount === harvest.commandsRan.length ? 'CMD PASS' : 'RAN',
        status: failedCount > 0 ? 'blocked' : passedCount === harvest.commandsRan.length ? 'pass' : 'done',
        tone: failedCount > 0 ? 'orange' : passedCount === harvest.commandsRan.length ? 'ok' : 'accent',
        durationLabel: tGlobal('po.wf.verify.commandsCount', { count: harvest.commandsRan.length }),
        note: cmdPreview,
        meta: {
          kind: 'verification',
          timestamp: harvest.updatedAt,
          commandsCount: harvest.commandsRan.length,
        },
        realDurationMs: null,
        weight: 14,
      });
    }

    if (harvest.reviewVerdict || harvest.reviewSessionId || reviewSession) {
      const reviewRunning =
        !harvest.reviewVerdict &&
        (reviewSession?.status === 'running' || reviewSession?.status === 'queued');
      const mapped = reviewRunning
        ? { status: 'running' as const, tone: 'orange' as const, sublabel: 'REVIEWING', label: tGlobal('po.wf.verdict.reviewing') }
        : reviewVerdictMapping(harvest.reviewVerdict);
      const mustFixOpen = harvest.reviewFindings.filter(
        (f) => f.severity === 'must_fix' && !f.fixedInRework,
      ).length;
      const reviewDurMs = safeDiffMs(
        reviewSession?.externalCreatedAt ?? reviewSession?.createdAt,
        reviewSession?.externalUpdatedAt ?? reviewSession?.updatedAt,
      );
      drafts.push({
        label: mapped.label,
        sublabel: mapped.sublabel,
        isChild: Boolean(harvest.reviewSessionId || reviewSession),
        parentKind: harvest.reviewSessionId || reviewSession ? 'runtime' : undefined,
        status: mapped.status,
        tone: mapped.tone,
        durationLabel:
          reviewDurMs !== null
            ? formatDurationMs(reviewDurMs)
            : harvest.commitShas.length > 0
              ? `${harvest.commitShas.length} commit`
              : tGlobal('po.wf.count.files', { count: harvest.finalChangedFiles.length }),
        note: [
          tGlobal('po.wf.review.changed', { count: harvest.finalChangedFiles.length }),
          tGlobal('po.wf.review.commits', { count: harvest.commitShas.length }),
          harvest.reviewFindings.length > 0
            ? tGlobal('po.wf.review.findings', { count: harvest.reviewFindings.length, open: mustFixOpen })
            : null,
          harvest.reworkCommitsCount > 0
            ? tGlobal('po.wf.review.rework', { count: harvest.reworkCommitsCount })
            : null,
          tGlobal('po.wf.review.humanOutcome', { outcome: humanOutcomeLabel(harvest.humanOutcome) }),
          staleness?.whyStale ? tGlobal('po.wf.review.stale', { reason: staleness.whyStale }) : null,
        ]
          .filter(Boolean)
          .join(' · '),
        meta: {
          kind: 'review',
          timestamp: harvest.updatedAt,
          sessionId: harvest.reviewSessionId ?? reviewSession?.sessionId ?? null,
          verdict: harvest.reviewVerdict,
          changedFilesCount: harvest.finalChangedFiles.length,
          commitsCount: harvest.commitShas.length,
        },
        realDurationMs: reviewDurMs,
        weight: 16,
      });
    } else {
      drafts.push({
        label: tGlobal('po.wf.harvest.noVerdict'),
        sublabel:
          harvest.commitShas.length > 0
            ? `${harvest.commitShas.length} COMMIT`
            : `${harvest.finalChangedFiles.length} FILES`,
        status: staleness?.status === 'stale' ? 'waiting' : 'done',
        tone: staleness?.status === 'stale' ? 'warn' : 'slate',
        durationLabel:
          harvest.commitShas.length > 0
            ? tGlobal('po.wf.harvest.commitsFiles', {
                commits: harvest.commitShas.length,
                files: harvest.finalChangedFiles.length,
              })
            : tGlobal('po.wf.count.files', { count: harvest.finalChangedFiles.length }),
        note: [
          harvest.distilledDigest ? clipText(harvest.distilledDigest, 120) : tGlobal('po.wf.harvest.noVerdictNote'),
          tGlobal('po.wf.review.humanOutcome', { outcome: humanOutcomeLabel(harvest.humanOutcome) }),
          staleness?.whyStale ? tGlobal('po.wf.harvest.stale', { reason: staleness.whyStale }) : null,
        ]
          .filter(Boolean)
          .join(' · '),
        meta: {
          kind: 'harvest',
          timestamp: harvest.updatedAt,
          sessionId: harvest.sessionId,
          verdict: null,
          changedFilesCount: harvest.finalChangedFiles.length,
          commitsCount: harvest.commitShas.length,
        },
        realDurationMs: null,
        weight: 14,
      });
    }
  } else if (harvestSummary) {
    const mapped = reviewVerdictMapping(harvestSummary.reviewVerdict);
    drafts.push({
      label:
        harvestSummary.reviewVerdict !== null
          ? mapped.label
          : tGlobal('po.wf.harvest.summaryPending'),
      sublabel: mapped.sublabel,
      status: mapped.status,
      tone: mapped.tone,
      durationLabel:
        harvestSummary.commitShasCount > 0
          ? `${harvestSummary.commitShasCount} commit`
          : tGlobal('po.wf.count.files', { count: harvestSummary.changedFileCount }),
      note: [
        tGlobal('po.wf.harvest.summaryChanged', {
          files: harvestSummary.changedFileCount,
          commits: harvestSummary.commitShasCount,
        }),
        harvestSummary.mustFixOpenCount > 0
          ? tGlobal('po.wf.harvest.mustFixOpen', { count: harvestSummary.mustFixOpenCount })
          : null,
        tGlobal('po.wf.review.humanOutcome', { outcome: humanOutcomeLabel(harvestSummary.humanOutcome) }),
        harvestSummary.whyStale ? tGlobal('po.wf.harvest.stale', { reason: harvestSummary.whyStale }) : null,
      ]
        .filter(Boolean)
        .join(' · '),
      meta: {
        kind: harvestSummary.reviewVerdict ? 'review' : 'harvest',
        sessionId: harvestSummary.sessionId,
        verdict: harvestSummary.reviewVerdict,
        changedFilesCount: harvestSummary.changedFileCount,
        commitsCount: harvestSummary.commitShasCount,
      },
      realDurationMs: null,
      weight: 16,
    });
  } else if (verificationChecks.length > 0) {
    const passed = verificationChecks.filter((v) => v.result === 'passed').length;
    const failed = verificationChecks.filter((v) => v.result === 'failed').length;
    drafts.push({
      label: tGlobal('po.wf.verify.checklist', { passed, total: verificationChecks.length }),
      sublabel: failed > 0 ? `${failed} FAILED` : passed === verificationChecks.length ? 'VERIFIED' : 'PARTIAL',
      status: failed > 0 ? 'blocked' : passed === verificationChecks.length ? 'pass' : 'waiting',
      tone: failed > 0 ? 'orange' : passed === verificationChecks.length ? 'ok' : 'warn',
      durationLabel: tGlobal('po.wf.verify.passed', { passed, total: verificationChecks.length }),
      note: verificationChecks
        .slice(0, 3)
        .map((v) => `${v.checkName}(${v.result})`)
        .join(tGlobal('po.wf.join.enum')),
      meta: {
        kind: 'verification',
        timestamp: verificationChecks[0]?.updatedAt ?? null,
      },
      realDurationMs: null,
      weight: 14,
    });
  } else {
    drafts.push({
      label: tGlobal('po.wf.harvest.pending'),
      sublabel: 'PENDING',
      status: 'idle',
      tone: 'slate',
      durationLabel: tGlobal('po.wf.harvest.noRecord'),
      note: tGlobal('po.wf.harvest.pendingNote'),
      meta: {
        kind: 'harvest',
        verdict: null,
        commandsCount: 0,
        changedFilesCount: 0,
        commitsCount: 0,
      },
      realDurationMs: null,
      weight: 12,
    });
  }

  // 7) 正交阻塞门控（只要 item.blockedReason 非空就必须独立显式呈现）
  if (item.blockedReason) {
    drafts.push({
      label: tGlobal('po.wf.blocked.label'),
      sublabel: 'BLOCKED',
      status: 'blocked',
      tone: 'warn',
      durationLabel: tGlobal('po.wf.blocked.duration'),
      note: item.nextStep
        ? tGlobal('po.wf.blocked.note', { reason: item.blockedReason, next: item.nextStep })
        : item.blockedReason,
      meta: {
        kind: 'blocked',
        timestamp: item.updatedAt,
      },
      realDurationMs: null,
      weight: 18,
    });
  }

  // ---- 计算水平坐标（startPct / widthPct）与真实坐标刻度（axisTicks）----
  const topLevel = drafts.filter((d) => !d.isChild);
  const totalWeight = topLevel.reduce((sum, d) => sum + Math.max(4, d.weight), 0) || 1;

  // 若主会话及步骤具备 100% 真实的毫秒耗时，且总时长在合理范围（1s ~ 6h），用真实时间刻度；否则用诚实阶段刻度
  const measuredMsList = topLevel
    .map((d) => d.realDurationMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const totalMeasuredMs = measuredMsList.reduce((acc, v) => acc + v, 0);
  const useMeasuredAxis = measuredMsList.length > 0 && totalMeasuredMs >= 1_000 && totalMeasuredMs <= 6 * 3_600_000;

  let cursorPct = 0;
  let runtimeWindow = { startPct: 30, widthPct: 40 };
  const positioned: Array<{ draft: RawDraftSpan; startPct: number; widthPct: number }> = [];

  for (const d of drafts) {
    if (d.isChild) {
      positioned.push({ draft: d, startPct: 0, widthPct: 12 });
      continue;
    }
    const rawW = (Math.max(4, d.weight) / totalWeight) * 96;
    const widthPct = Math.max(6, Math.min(100 - cursorPct, Number(rawW.toFixed(1))));
    const startPct = Number(Math.min(94, cursorPct).toFixed(1));
    if (d.meta.kind === 'runtime') {
      runtimeWindow = { startPct, widthPct };
    }
    positioned.push({ draft: d, startPct, widthPct });
    cursorPct = Math.min(94, startPct + widthPct);
  }

  let childOrdinal = 0;
  for (const entry of positioned) {
    if (!entry.draft.isChild) continue;
    const offsetRatio = entry.draft.meta.kind === 'forensic' ? 0.14 : 0.52;
    const spanRatio = 0.42;
    const cStart = Number(
      Math.min(
        90,
        runtimeWindow.startPct + runtimeWindow.widthPct * offsetRatio + childOrdinal * 4,
      ).toFixed(1),
    );
    const cWidth = Number(
      Math.max(8, Math.min(100 - cStart, runtimeWindow.widthPct * spanRatio)).toFixed(1),
    );
    entry.startPct = cStart;
    entry.widthPct = cWidth;
    childOrdinal += 1;
  }

  const spans: WaterfallSpan[] = positioned.map((entry, idx) => ({
    stepNo: String(idx + 1).padStart(2, '0'),
    label: entry.draft.label,
    ...(entry.draft.sublabel ? { sublabel: entry.draft.sublabel } : {}),
    ...(entry.draft.isChild ? { isChild: true } : {}),
    startPct: entry.startPct,
    widthPct: entry.widthPct,
    durationLabel: entry.draft.durationLabel,
    status: entry.draft.status,
    tone: entry.draft.tone,
    note: entry.draft.note,
    meta: entry.draft.meta,
  }));

  const axisTicks: string[] = useMeasuredAxis
    ? [0, 0.25, 0.5, 0.75, 1].map((ratio) =>
        ratio === 0 ? '0s' : formatDurationMs(totalMeasuredMs * ratio),
      )
    : [
        tGlobal('po.wf.axis.intake'),
        tGlobal('po.wf.axis.rules'),
        tGlobal('po.wf.axis.workspace'),
        tGlobal('po.wf.axis.execute'),
        tGlobal('po.wf.axis.close'),
      ];

  const pickDefaultIndex = (): number => {
    const blockedIdx = spans.findIndex((s) => s.status === 'blocked');
    if (blockedIdx >= 0) return blockedIdx;
    const runningIdx = spans.findIndex((s) => s.status === 'running');
    if (runningIdx >= 0) return runningIdx;
    const waitingIdx = spans.findIndex((s) => s.status === 'waiting');
    if (waitingIdx >= 0) return waitingIdx;
    const runtimeIdx = spans.findIndex((s) => s.meta.kind === 'runtime');
    if (runtimeIdx >= 0) return runtimeIdx;
    return Math.max(0, spans.length - 1);
  };

  const hasLiveTelemetry = Boolean(
    activeSession ||
      briefSession ||
      harvest ||
      harvestSummary ||
      itemSteps.length > 0,
  );

  const threadLabel = effectiveSessionId
    ? `agent/${effectiveSessionId.slice(0, 8)}${effectiveModel ? ` · ${effectiveModel}` : ''}`
    : tGlobal('po.wf.thread.unbound', { id: item.id });

  const statusBadge = item.blockedReason
    ? 'BLOCKED'
    : effectiveSessionStatus === 'running' || effectiveSessionStatus === 'queued'
      ? 'RUNNING'
      : effectiveSessionStatus === 'waiting'
        ? 'WAITING'
        : harvest?.reviewVerdict
          ? harvest.reviewVerdict.toUpperCase()
          : harvestSummary?.reviewVerdict
            ? harvestSummary.reviewVerdict.toUpperCase()
            : hasLiveTelemetry
              ? (effectiveSessionStatus || 'SETTLED').toUpperCase()
              : 'IDLE';

  return {
    threadLabel,
    statusBadge,
    axisTicks,
    spans,
    defaultSelectedIndex: pickDefaultIndex(),
    hasLiveTelemetry,
  };
}

/* ============================================================================
 * 4. 因果跨层血缘解析器（五根柱子双向溯源高亮与跳转芯片）
 * ========================================================================== */

function uniqueStrings(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function uniqueNumbers(values: Iterable<number>): number[] {
  return [...new Set(values)];
}

function projectOverlaps(
  aKey: string | null | undefined,
  aKeys: readonly string[] | undefined,
  bKey: string | null | undefined,
  bKeys?: readonly string[],
): boolean {
  const setA = new Set<string>();
  if (aKey) setA.add(aKey);
  for (const k of aKeys ?? []) if (k) setA.add(k);
  if (setA.size === 0) return false;
  if (bKey && setA.has(bKey)) return true;
  for (const k of bKeys ?? []) {
    if (k && setA.has(k)) return true;
  }
  return false;
}

export function buildEntityLineage(
  snapshot: PipelineOverviewSnapshot,
  selection: PipelineSelection,
): EntityLineage {
  const stationIds = new Set<string>();
  const wireIds = new Set<string>();
  const relatedItemIds = new Set<string>();
  const relatedInboxEventIds = new Set<string>();
  const relatedRuleIds = new Set<number>();
  const relatedTopicIds = new Set<number>();
  const relatedStepIds = new Set<number>();
  const chips: LineageLinkChip[] = [];

  const allRules = [
    ...snapshot.evolution.activeRules,
    ...snapshot.evolution.retiredRules,
    ...snapshot.evolution.candidateRules,
  ];
  const allEvents = snapshot.intake.recentEvents;
  const allActiveItems = snapshot.processing.allItems;
  const allArchivedItems = snapshot.archived.recentReleased;
  const allTopics = snapshot.knowledge.allTopics;
  const featuredTopicIds = new Set(snapshot.knowledge.featuredTopics.map((t) => t.id));
  const allSteps = snapshot.evolution.recentSteps;

  const addStageProgressionWires = (status: ItemStatus) => {
    if (status === 'developing') {
      stationIds.add('stage-developing');
      wireIds.add('w-triage-dev');
      wireIds.add('w-dev-pt');
    } else if (status === 'pending_test') {
      stationIds.add('stage-pending_test');
      wireIds.add('w-dev-pt');
      wireIds.add('w-pt-test');
    } else if (status === 'testing') {
      stationIds.add('stage-testing');
      wireIds.add('w-pt-test');
      wireIds.add('w-test-pr');
    } else if (status === 'pending_release') {
      stationIds.add('stage-pending_release');
      wireIds.add('w-test-pr');
      wireIds.add('w-pr-arch');
    } else if (status === 'released') {
      stationIds.add('archive');
      wireIds.add('w-pr-arch');
    }
  };

  if (selection.type === 'item') {
    const activeItem = allActiveItems.find((it) => it.id === selection.id) ?? null;
    const archivedItem = allArchivedItems.find((it) => it.id === selection.id) ?? null;
    const item = activeItem ?? archivedItem;
    if (item) {
      relatedItemIds.add(item.id);
      addStageProgressionWires(item.status);

      // 1) 上游收件箱事件匹配
      for (const ev of allEvents) {
        const directMatch =
          ev.linkedItemId === item.id ||
          ev.duplicateItemId === item.id ||
          (item.trackerKey !== null && ev.trackerKey === item.trackerKey);
        if (!directMatch) continue;
        relatedInboxEventIds.add(ev.id);
        stationIds.add('triage');
        wireIds.add('w-triage-dev');
        const bucket = bucketForInboxEvent(ev);
        stationIds.add(bucket);
        wireIds.add(`w-${bucket}`);
        if (chips.length < 6) {
          chips.push({
            label: tGlobal('po.lineage.inbox', { key: ev.trackerKey ?? ev.id.slice(0, 8) }),
            sublabel: ev.channelName,
            selection: { type: 'inbox-event', id: ev.id },
            tone: 'accent',
          });
        }
      }
      if (item.trackerKey) {
        stationIds.add('src-tracker');
        wireIds.add('w-src-tracker');
      }

      // 2) Agent & Worktree 算力机架联动
      if (activeItem && (activeItem.agentSession || activeItem.dirtyCount > 0)) {
        stationIds.add('rack');
        wireIds.add('w-rack-1');
        if (activeItem.isBlocked || activeItem.agentSession?.status === 'waiting') {
          wireIds.add('w-rack-2');
        }
      }

      // 3) 经验规则因果联动（先直接 sourceBugs，再同项目活跃规则）
      const directRules = allRules.filter((r) => r.sourceBugs.includes(item.id));
      const projectRules = allRules.filter(
        (r) =>
          r.status === 'active'
          && !directRules.some((d) => d.id === r.id)
          && projectOverlaps(item.projectKey, item.projectKeys, r.projectKey, r.projectKeys),
      );
      const matchedRules = [...directRules, ...projectRules.slice(0, 3)];
      if (matchedRules.length > 0 || (activeItem?.triggeredRulesCount ?? 0) > 0) {
        stationIds.add('distiller');
        wireIds.add(item.status === 'released' ? 'w-arch-orange' : 'w-orange-to-dev');
        for (const r of matchedRules) {
          relatedRuleIds.add(r.id);
          if (chips.length < 8) {
            chips.push({
              label: `RULE-${r.id}`,
              sublabel: r.title.slice(0, 18),
              selection: { type: 'rule', id: r.id },
              tone: 'orange',
            });
          }
        }
      }

      // 4) 同项目 Wiki 主题资产联动
      const matchedTopics = allTopics.filter((t) =>
        projectOverlaps(item.projectKey, item.projectKeys, t.projectKey),
      );
      if (matchedTopics.length > 0) {
        stationIds.add('wiki');
        wireIds.add(item.status === 'released' ? 'w-arch-wiki' : 'w-rack-wiki');
        for (const t of matchedTopics.slice(0, 4)) {
          relatedTopicIds.add(t.id);
          if (featuredTopicIds.has(t.id)) {
            stationIds.add(`topic-${t.id}`);
            wireIds.add(`w-wiki-t${t.id}`);
          }
          if (chips.length < 10) {
            chips.push({
              label: `Wiki · ${t.shortKey}`,
              sublabel: t.title.slice(0, 18),
              selection: { type: 'topic', id: t.id },
              tone: t.verification === 'conflicted' ? 'orange' : t.summaryStale ? 'warn' : 'ok',
            });
          }
        }
      }

      // 5) 自动化审计步骤联动
      for (const s of allSteps) {
        const p = extractStepPayloadIds(s.outputJson);
        if (
          s.targetId === item.id ||
          p.itemId === item.id ||
          (s.targetId !== null && relatedInboxEventIds.has(s.targetId))
        ) {
          relatedStepIds.add(s.id);
        }
      }
    }
  } else if (selection.type === 'rule') {
    stationIds.add('distiller');
    wireIds.add('w-arch-orange');
    wireIds.add('w-orange-to-dev');
    wireIds.add('w-orange-to-triage');
    relatedRuleIds.add(selection.id);

    const rule = allRules.find((r) => r.id === selection.id) ?? null;
    if (rule) {
      for (const bugId of rule.sourceBugs) {
        relatedItemIds.add(bugId);
        const activeHit = allActiveItems.find((it) => it.id === bugId);
        if (activeHit) {
          stationIds.add(`stage-${activeHit.status}`);
          chips.push({
            label: `${activeHit.id} (${statusLabel(activeHit.status)})`,
            sublabel: activeHit.title.slice(0, 20),
            selection: { type: 'item', id: activeHit.id },
            tone: 'accent',
          });
        } else {
          const archivedHit = allArchivedItems.find((it) => it.id === bugId);
          if (archivedHit) {
            stationIds.add('archive');
            chips.push({
              label: tGlobal('po.lineage.released', { id: archivedHit.id }),
              sublabel: archivedHit.title.slice(0, 20),
              selection: { type: 'archive', id: archivedHit.id },
              tone: 'ok',
            });
          }
        }
      }
      for (const it of allActiveItems) {
        if (
          !relatedItemIds.has(it.id)
          && projectOverlaps(rule.projectKey, rule.projectKeys, it.projectKey, it.projectKeys)
        ) {
          relatedItemIds.add(it.id);
          stationIds.add(`stage-${it.status}`);
        }
      }
      for (const t of allTopics) {
        if (projectOverlaps(rule.projectKey, rule.projectKeys, t.projectKey)) {
          relatedTopicIds.add(t.id);
          if (featuredTopicIds.has(t.id)) {
            stationIds.add(`topic-${t.id}`);
            wireIds.add(`w-wiki-t${t.id}`);
          }
        }
      }
      for (const s of allSteps) {
        const p = extractStepPayloadIds(s.outputJson);
        if (
          (s.targetKind === 'rule' && s.targetId === String(rule.id)) ||
          p.ruleId === rule.id
        ) {
          relatedStepIds.add(s.id);
        }
      }
    }
  } else if (selection.type === 'topic') {
    stationIds.add('wiki');
    stationIds.add(`topic-${selection.id}`);
    wireIds.add('w-rack-wiki');
    wireIds.add('w-arch-wiki');
    wireIds.add(`w-wiki-t${selection.id}`);
    relatedTopicIds.add(selection.id);

    const topic = allTopics.find((t) => t.id === selection.id) ?? null;
    if (topic) {
      for (const it of allActiveItems) {
        if (projectOverlaps(topic.projectKey, undefined, it.projectKey, it.projectKeys)) {
          relatedItemIds.add(it.id);
          stationIds.add(`stage-${it.status}`);
          if (chips.length < 5) {
            chips.push({
              label: it.id,
              sublabel: it.title.slice(0, 20),
              selection: { type: 'item', id: it.id },
              tone: 'accent',
            });
          }
        }
      }
      for (const it of allArchivedItems) {
        if (projectOverlaps(topic.projectKey, undefined, it.projectKey, it.projectKeys)) {
          relatedItemIds.add(it.id);
          stationIds.add('archive');
        }
      }
      for (const r of allRules) {
        if (projectOverlaps(topic.projectKey, undefined, r.projectKey, r.projectKeys)) {
          relatedRuleIds.add(r.id);
          if (chips.length < 8) {
            chips.push({
              label: `RULE-${r.id}`,
              sublabel: r.title.slice(0, 18),
              selection: { type: 'rule', id: r.id },
              tone: 'orange',
            });
          }
        }
      }
    }
  } else if (selection.type === 'inbox-event') {
    relatedInboxEventIds.add(selection.id);
    stationIds.add('triage');
    const ev = allEvents.find((e) => e.id === selection.id) ?? null;
    if (ev) {
      const bucket = bucketForInboxEvent(ev);
      stationIds.add(bucket);
      wireIds.add(`w-${bucket}`);
      if (ev.handlingStatus === 'ignored') {
        stationIds.add('noise');
        wireIds.add('w-triage-noise');
      } else {
        wireIds.add('w-triage-dev');
      }

      const candidateItemIds = [
        ev.linkedItemId,
        ev.duplicateItemId,
      ].filter((id): id is string => Boolean(id));
      for (const itemId of candidateItemIds) {
        relatedItemIds.add(itemId);
        const activeHit = allActiveItems.find((it) => it.id === itemId);
        if (activeHit) {
          addStageProgressionWires(activeHit.status);
          chips.push({
            label: `${activeHit.id} (${statusLabel(activeHit.status)})`,
            sublabel: activeHit.title.slice(0, 20),
            selection: { type: 'item', id: activeHit.id },
            tone: 'accent',
          });
        } else if (allArchivedItems.some((it) => it.id === itemId)) {
          stationIds.add('archive');
          chips.push({
            label: tGlobal('po.lineage.released', { id: itemId }),
            selection: { type: 'archive', id: itemId },
            tone: 'ok',
          });
        }
      }
      for (const s of allSteps) {
        const p = extractStepPayloadIds(s.outputJson);
        if (s.targetId === ev.id || p.eventId === ev.id) {
          relatedStepIds.add(s.id);
        }
      }
    }
  } else if (selection.type === 'source') {
    stationIds.add(selection.id);
    stationIds.add('triage');
    wireIds.add(`w-${selection.id}`);
    wireIds.add('w-triage-dev');
    wireIds.add('w-orange-to-triage');
    const bucket = snapshot.intake.sources.find((b) => b.id === selection.id);
    for (const ev of bucket?.events ?? []) {
      relatedInboxEventIds.add(ev.id);
      if (ev.linkedItemId) relatedItemIds.add(ev.linkedItemId);
    }
  } else if (selection.type === 'triage') {
    stationIds.add('triage');
    stationIds.add('src-webhook');
    stationIds.add('src-chat');
    stationIds.add('src-tracker');
    wireIds.add('w-src-webhook');
    wireIds.add('w-src-chat');
    wireIds.add('w-src-tracker');
    wireIds.add('w-triage-dev');
    wireIds.add('w-triage-noise');
    wireIds.add('w-orange-to-triage');
    for (const ev of snapshot.intake.pendingEvents) {
      relatedInboxEventIds.add(ev.id);
    }
  } else if (selection.type === 'stage') {
    addStageProgressionWires(selection.id);
    if (selection.id === 'developing') {
      stationIds.add('rack');
      wireIds.add('w-rack-1');
      wireIds.add('w-rack-2');
      wireIds.add('w-orange-to-dev');
    }
    for (const it of snapshot.processing.stages[selection.id]) {
      relatedItemIds.add(it.id);
    }
  } else if (selection.type === 'rack') {
    stationIds.add('rack');
    stationIds.add('stage-developing');
    wireIds.add('w-rack-1');
    wireIds.add('w-rack-2');
    wireIds.add('w-dev-pt');
    wireIds.add('w-rack-wiki');
    for (const it of allActiveItems) {
      if (it.agentSession || it.dirtyCount > 0) {
        relatedItemIds.add(it.id);
      }
    }
  } else if (selection.type === 'archive') {
    stationIds.add('archive');
    wireIds.add('w-pr-arch');
    wireIds.add('w-arch-orange');
    wireIds.add('w-arch-wiki');
    for (const it of allArchivedItems) {
      relatedItemIds.add(it.id);
      for (const rId of it.distilledRuleIds) relatedRuleIds.add(rId);
    }
  } else if (selection.type === 'noise') {
    stationIds.add('noise');
    stationIds.add('triage');
    wireIds.add('w-triage-noise');
    for (const ev of snapshot.intake.ignoredEvents) {
      relatedInboxEventIds.add(ev.id);
    }
  } else if (selection.type === 'distiller') {
    stationIds.add('distiller');
    wireIds.add('w-arch-orange');
    wireIds.add('w-orange-to-dev');
    wireIds.add('w-orange-to-triage');
    for (const r of snapshot.evolution.tierARules) {
      relatedRuleIds.add(r.id);
    }
  } else if (selection.type === 'wiki') {
    stationIds.add('wiki');
    wireIds.add('w-rack-wiki');
    wireIds.add('w-arch-wiki');
    for (const t of snapshot.knowledge.featuredTopics) {
      stationIds.add(`topic-${t.id}`);
      wireIds.add(`w-wiki-t${t.id}`);
      relatedTopicIds.add(t.id);
    }
  }

  return {
    selection,
    stationIds: uniqueStrings(stationIds),
    wireIds: uniqueStrings(wireIds),
    relatedItemIds: uniqueStrings(relatedItemIds),
    relatedInboxEventIds: uniqueStrings(relatedInboxEventIds),
    relatedRuleIds: uniqueNumbers(relatedRuleIds),
    relatedTopicIds: uniqueNumbers(relatedTopicIds),
    relatedStepIds: uniqueNumbers(relatedStepIds),
    chips,
  };
}

/* ============================================================================
 * 5. 真实写操作薄封装（供 PipelineInspector 直接调用）
 * ========================================================================== */

export function promoteInboxEventToPipeline(eventId: string): Promise<PromoteInboxEventResult> {
  return promoteInboxEventApi(eventId);
}

export function ignoreInboxEventNoise(
  eventId: string,
): Promise<{ event: InboxEventRecord; counts: InboxCounts }> {
  return setInboxEventStatusApi(eventId, 'ignored');
}

export function markInboxEventProcessed(
  eventId: string,
): Promise<{ event: InboxEventRecord; counts: InboxCounts }> {
  return setInboxEventStatusApi(eventId, 'processed');
}

export function dispatchInboxEventInRuntime(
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
  return dispatchInboxEventApi(eventId, input);
}

export interface AdvanceItemStageResult {
  item: Item;
  previousStatus: ItemStatus;
  nextStatus: ItemStatus;
}

export async function advancePipelineItemStage(
  target: Pick<PipelineCardItem, 'id' | 'status' | 'version'>,
): Promise<AdvanceItemStageResult> {
  const nextStatus = getNextPipelineStage(target.status);
  if (!nextStatus) {
    throw new Error(tGlobal('po.error.terminalStage', { id: target.id, status: statusLabel(target.status) }));
  }
  let expectVersion = target.version;
  if (expectVersion === null || expectVersion === undefined) {
    const latest = await getItem(target.id);
    expectVersion = latest.version;
  }
  const updated = await patchItem(
    target.id,
    { status: nextStatus, expectVersion },
    { expectVersion, idempotencyKey: newIdempotencyKey() },
  );
  return {
    item: updated,
    previousStatus: target.status,
    nextStatus,
  };
}

export interface UndoStepActionResult extends UndoAutomationStepResult {
  negativeSampleId: number | null;
  suggestedQuickTags: string[];
}

export async function undoPipelineAutomationStep(
  stepId: number,
  input: { reason?: string } = {},
): Promise<UndoStepActionResult> {
  const res = await undoAutomationStepApi(stepId, input);
  const tags =
    res.suggestedQuickTags && res.suggestedQuickTags.length > 0
      ? res.suggestedQuickTags
      : defaultQuickTags();
  return {
    ...res,
    negativeSampleId: res.negativeSampleId ?? null,
    suggestedQuickTags: tags,
  };
}

export function tagPipelineNegativeSample(
  sampleId: number,
  tag: string,
): Promise<{ sample: NegativeSample }> {
  return tagNegativeSampleApi(sampleId, tag);
}

export function retirePipelineRule(
  ruleId: number,
  reason?: string,
): Promise<{ rule: Rule; negativeSampleId?: number | null; suggestedQuickTags?: string[] }> {
  return retireRuleApi(ruleId, reason ? { reason } : {});
}

export function refreshPipelineItemPlainBrief(
  itemId: string,
  force = true,
): Promise<{ plainBrief: ItemPlainBrief }> {
  return refreshItemPlainBriefApi(itemId, { force });
}
