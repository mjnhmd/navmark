/**
 * NavMark `<50ms` Zero-Prompt Lifecycle Hooks, Cooperative Spool Drainer & Agent Connector (`src/hooks`).
 */

export const HOOKS_MODULE_READY = true;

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
  attachPassiveSessionEvidenceToItem,
  drainSpoolEvents,
  spoolEventsDir,
  startSpoolDrainWorker,
  type DrainSpoolOptions,
  type DrainSpoolResult,
  type SpoolDrainWorkerHandle,
} from './spoolDrainer.js';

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
