/**
 * NavMark `<50ms` Zero-Prompt Lifecycle Hooks, Cooperative Spool Drainer & Agent Connector (`src/hooks`).
 */

export const HOOKS_MODULE_READY = true;

export {
  evaluateContextPressure,
  readLatestTranscriptUsage,
  resolveContextGateConfig,
  resolveContextWindow,
  type ContextGateMode,
  type ContextPressureEvaluation,
  type ContextPressureTier,
  type ResolvedContextWindow,
  type TranscriptUsageSnapshot,
} from './contextPressure.js';

export {
  resolveGitWorkspaceFast,
  type FastGitWorkspaceInfo,
} from './gitFast.js';

export {
  processHookEvent,
  type ProcessHookOptions,
  type ProcessHookResult,
  type SpooledHookEvent,
  type SpooledHookEventKind,
} from './hookEntry.js';

export {
  acquireDrainLock,
  attachPassiveSessionEvidenceToItem,
  drainPendingSpoolIfAny,
  drainSpoolEvents,
  hasPendingSpoolEvents,
  spoolEventsDir,
  startSpoolDrainWorker,
  syncSessionBindingProjection,
  type DrainSpoolOptions,
  type DrainSpoolResult,
  type SpoolDrainWorkerHandle,
} from './spoolDrainer.js';

export {
  archiveHookErrorLogs,
  hookErrorLogPath,
  logHookError,
  summarizeHookErrors,
  type HookErrorLogEntry,
  type HookErrorSummary,
} from './hookErrorLog.js';

export {
  appendHotSessionEvent,
  buildPostCompactionRecall,
  canonicalizeCommand,
  computeCommandErrorKey,
  computeEditErrorKey,
  foldHotSessionState,
  needsHotStateFoldForPrompt,
  readSessionBindingProjection,
  renderCompactionStateBlock,
  saveHotSessionCursor,
  sessionHotStateBaseDir,
  sessionHotStateDir,
  writeSessionBindingProjection,
  type FastProjectActiveItemSummary,
  type HotSessionEventKind,
  type HotSessionEventV1,
  type HotSessionSnapshotV1,
  type SessionBindingProjectionV1,
  type SessionCompactCursorV1,
} from './sessionHotState.js';

export {
  AGENT_ADAPTER_IDS,
  AGENT_ADAPTER_REGISTRY,
  CLAUDE_HOOK_EVENTS,
  CODEX_HOOK_EVENTS,
  GEMINI_HOOK_EVENTS,
  isAgentAdapterId,
  parseRequestedAgents,
  SUPPORTED_AGENTS,
  type AgentAdapterId,
  type AgentAdapterSpec,
  type InstallChannel,
  type NativePluginDetection,
  type SupportedAgent,
} from './agentAdapters.js';

export {
  CONNECTABLE_AGENTS,
  connectAgentHooks,
  defaultCliEntryPath,
  defaultHookScriptPath,
  disconnectAgentHooks,
  GIT_HOOK_BEGIN,
  GIT_HOOK_END,
  inspectAgentHooks,
  type AgentHookInstallEntry,
  type ConnectableAgent,
  type ConnectAgentsOptions,
  type ConnectAgentsSummary,
  type GitHookInstallEntry,
} from './connector.js';
