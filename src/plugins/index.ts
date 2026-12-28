/**
 * NavMark Plugin Registry, Fault-Isolated Boundaries, and Built-in OSS Connectors (`src/plugins`).
 */

export const PLUGINS_MODULE_READY = true;

export {
  defineNavMarkPlugin,
  type AgentRuntimePlugin,
  type BriefExtractorAdapter,
  type DocProviderDescriptor,
  type EventDispatchedPayload,
  type ExternalHarvestSubmission,
  type ExternalIssueSnapshot,
  type ExternalSessionTurnUsage,
  type ExternalSessionUpsertInput,
  type GitProjectSignal,
  type HistoryAdapter,
  type InboxSourceAdapter,
  type IssueTrackerAdapter,
  type LaunchTargetDescriptor,
  type LifecyclePolicyAdapter,
  type LifecyclePolicyDecision,
  type NavMarkPlugin,
  type NavMarkPluginFactory,
  type NormalizedInboxBatch,
  type NormalizedInboxEventInput,
  type NormalizedInboxSignalInput,
  type OutboxSinkAdapter,
  type PipelineStageRole,
  type PluginContext,
  type PluginSecurityPolicy,
  type ProjectClassifierAdapter,
  type RerankerAdapter,
  type RuntimeCapabilities,
  type RuntimeContext,
  type RuntimeStreamEvent,
  type RuntimeSyncContext,
  type StageExecutionRequest,
  type StageExecutionResult,
  type TrackerCommentHistoryEntry,
  type TrackerCommentPreview,
} from '../shared/pluginSdk.js';

export {
  globalPluginHealth,
  PLUGIN_TIMEOUT_DEFAULTS,
  PluginHealthTracker,
  withPluginBoundary,
  withPluginBoundarySync,
  type PluginBoundaryOptions,
  type PluginHealthRecord,
  type PluginHealthStatus,
} from './boundary.js';

export {
  createGenericWebhookInbox,
} from './builtins/genericWebhookInbox.js';

export {
  createGitHubIssuesInbox,
  createGitHubIssueTracker,
  extractGitHubIssueKeys,
} from './builtins/githubIssuesAdapter.js';

export {
  createPluginContext,
  createRuntimeContext,
  createRuntimeSyncContext,
  type CreatePluginContextOptions,
} from './context.js';

export {
  createBuiltinOssPlugin,
  loadPluginRegistry,
  PluginRegistry,
  resolvePluginImportTarget,
  type LoadPluginRegistryOptions,
  type PluginLoadError,
  type RegisteredAdapter,
} from './registry.js';

export {
  checkConfiguredPlugins,
  checkPluginTarget,
  createIsolatedMockPluginContext,
  normalizeScaffoldSlots,
  PLUGIN_ID_PATTERN,
  PLUGIN_SCAFFOLD_SLOTS,
  registerPluginInConfig,
  scaffoldPlugin,
  validatePluginManifest,
  type PluginCheckIssue,
  type PluginCheckReport,
  type PluginDryRunProbe,
  type PluginScaffoldSlot,
  type ScaffoldPluginOptions,
  type ScaffoldPluginResult,
} from './scaffolder.js';
