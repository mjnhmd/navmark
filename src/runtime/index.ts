/**
 * Host-Driven Agent Runtime Orchestrator (`src/runtime`).
 */

import type { AgentRuntimePlugin } from '../shared/pluginSdk.js';
import {
  buildClaudeCliArgs,
  createClaudeCliRuntime,
  type ClaudeCliAdapterOptions,
  type SpawnProcessFn,
} from './adapters/claudeCli.js';
import {
  buildCodexCliArgs,
  createCodexCliRuntime,
  type CodexCliAdapterOptions,
} from './adapters/codexCli.js';
import {
  buildOrcaAgentLaunchArgs,
  buildOrcaWorktreeCreateArgs,
  createOrcaRuntime,
  extractOrcaStageStructuredOutput,
  type OrcaAdapterOptions,
  type OrcaExecFn,
  type OrcaExecResult,
} from './adapters/orca.js';

export const RUNTIME_MODULE_READY = true;

export function createBuiltinAgentRuntimes(): AgentRuntimePlugin[] {
  return [createClaudeCliRuntime(), createCodexCliRuntime(), createOrcaRuntime()];
}

export const BUILTIN_AGENT_RUNTIMES: readonly AgentRuntimePlugin[] = createBuiltinAgentRuntimes();

export {
  buildClaudeCliArgs,
  buildCodexCliArgs,
  buildOrcaAgentLaunchArgs,
  buildOrcaWorktreeCreateArgs,
  createClaudeCliRuntime,
  createCodexCliRuntime,
  createOrcaRuntime,
  extractOrcaStageStructuredOutput,
  type ClaudeCliAdapterOptions,
  type CodexCliAdapterOptions,
  type OrcaAdapterOptions,
  type OrcaExecFn,
  type OrcaExecResult,
  type SpawnProcessFn,
};

export {
  appendGitConfigEnv,
  installReadOnlyGitHooksGuard,
  type InstalledGitHooksGuard,
} from './gitGuard.js';

export {
  acquireExecutionWorkspace,
  cleanupEmptyWrongRepoWorktree,
  cleanupManagedWorktree,
  DEFAULT_WORKTREE_POLICY,
  getWorktreePolicy,
  getWorktreeQuotaSummary,
  listManagedWorktrees,
  mergeManagedWorktree,
  registerManagedWorktree,
  setWorktreePolicy,
  sweepFinishedCleanWorktrees,
  type AcquiredExecutionWorkspace,
  type AcquireWorkspaceInput,
  type MergeManagedWorktreeOptions,
  type MergeManagedWorktreeResult,
  type WorktreeMode,
  type WorktreePolicy,
} from './worktreeManager.js';

export {
  EDIT_STAGE_SCHEMA,
  editDetoursToTrajectory,
  FORENSIC_STAGE_SCHEMA,
  REVIEW_STAGE_SCHEMA,
  reviewFindingsToEntries,
  tryParseJsonObject,
  validateEditPayload,
  validateForensicPayload,
  validateReviewPayload,
  type AlreadyHandledDisposition,
  type AlreadyHandledReport,
  type EditStagePayload,
  type ForensicStagePayload,
  type ReviewStagePayload,
  type WrongRepositoryReport,
} from './schemas.js';

export {
  abortManagedRuntimeSession,
  dispatchInboxEventToRuntime,
  isManagedRuntimeSessionAbortable,
  resolveEffectiveBaseBranch,
  runAgentPipeline,
  startManagedRuntimeSession,
  syncExternalRuntimeSessions,
  type DispatchInboxEventInput,
  type DispatchInboxEventResult,
  type PipelineRunResult,
  type PipelineStreamNotification,
  type RunAgentPipelineOptions,
  type StartManagedRuntimeSessionInput,
  type StartManagedRuntimeSessionResult,
  type TrustedCommandExecFn,
  type TrustedCommandExecResult,
} from './pipelineRunner.js';

export {
  checkPreDispatchSessionDedup,
  DEFAULT_DEDUP_LOOKBACK_HOURS,
  evaluateSessionDedupCandidates,
  extractBranchCandidates,
  extractHighSignalAnchors,
  isCandidateInProjectScope,
  isSessionActiveStatus,
  resolveRelatedProjectScope,
  STRONG_DEDUP_SCORE_THRESHOLD,
  WEAK_DEDUP_SCORE_THRESHOLD,
  type AnchorKind,
  type DedupCandidateSession,
  type HighSignalAnchor,
  type PreDispatchDedupMatch,
  type PreDispatchDedupResult,
} from './sessionDedup.js';

export type {
  AgentRuntimePlugin,
  ListRecentSessionsRequest,
  PipelineStageRole,
  RuntimeCapabilities,
  RuntimeContext,
  RuntimeRecentSessionSnapshot,
  RuntimeStreamEvent,
  RuntimeSyncContext,
  StageExecutionRequest,
  StageExecutionResult,
} from '../shared/pluginSdk.js';
