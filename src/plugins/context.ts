/**
 * Controlled `PluginContext` factory providing isolated `plugin_kv` storage,
 * automation step auditing, optional Brain LLM completions, and read-only cross-adapter
 * inbox/Git signal bridges.
 */

import {
  deletePluginKv,
  listPluginKv,
  readPluginKv,
  writePluginKv,
  type Db,
} from '../db/index.js';
import {
  aiConfigOf,
  createAiTransport,
} from '../domain/aiProvider.js';
import {
  createDatabaseTelemetrySink,
  hasAutomationStepForTarget,
  recordAutomationStep,
} from '../domain/automationAudit.js';
import { collectLocalGitSignals } from '../domain/boardIntelligence.js';
import { ValidationError } from '../domain/errors.js';
import {
  getInboxCursor,
  queryRecentSignals,
  setInboxCursor,
} from '../domain/inbox.js';
import { installationHome, readInstallation } from '../domain/installation.js';
import type {
  PluginAuditHelper,
  PluginContext,
  PluginGitSignalBridge,
  PluginInboxQueryBridge,
  PluginKvStore,
  PluginLlmHelper,
  RuntimeContext,
  RuntimeSyncContext,
} from '../shared/pluginSdk.js';
import { upsertAgentSession } from '../domain/agentSessions.js';
import { ingestSettledSessionTree } from '../domain/sessionHarvest.js';

export interface CreatePluginContextOptions {
  navmarkHome?: string;
  userHome?: string;
  abortSignal?: AbortSignal;
}

export function createPluginContext(
  db: Db,
  pluginId: string,
  options: CreatePluginContextOptions = {},
): PluginContext {
  const cleanPluginId = pluginId.trim();
  if (!cleanPluginId) {
    throw new ValidationError('pluginId cannot be empty');
  }
  const navHome = options.navmarkHome ?? installationHome(options.userHome);

  const kv: PluginKvStore = {
    get<T = unknown>(key: string): T | null {
      return readPluginKv<T>(db, cleanPluginId, key);
    },
    set(key: string, value: unknown): void {
      writePluginKv(db, cleanPluginId, key, value);
    },
    delete(key: string): void {
      deletePluginKv(db, cleanPluginId, key);
    },
    list(prefix?: string) {
      return listPluginKv(db, cleanPluginId, prefix);
    },
  };

  const audit: PluginAuditHelper = {
    recordStep(input) {
      return recordAutomationStep(db, {
        runId: input.runId ?? null,
        stage: input.stage,
        module: input.module,
        action: input.action,
        targetKind: input.targetKind ?? null,
        targetId: input.targetId ?? null,
        title: input.title,
        reason: input.reason ?? null,
        evidence: input.evidence,
        outputJson: input.outputJson,
        model: input.model ?? null,
        totalTokens: input.totalTokens,
        durationMs: input.durationMs ?? null,
        status: input.status ?? 'ok',
      });
    },
    hasStepForTarget(params) {
      return hasAutomationStepForTarget(db, params);
    },
  };

  const telemetrySink = createDatabaseTelemetrySink(db);

  const llm: PluginLlmHelper = {
    get enabled(): boolean {
      const ai = readInstallation(options.userHome).config?.ai;
      return Boolean(ai && ai.mode === 'openai-compatible' && ai.baseUrl && ai.model);
    },
    async complete(params) {
      const ai = readInstallation(options.userHome).config?.ai;
      const cfg = ai
        ? aiConfigOf(ai, {
            source: 'plugin',
            feature: `plugin:${cleanPluginId}:${params.feature}`,
            runId: params.runId ?? null,
            targetRef: params.targetRef ?? null,
            sink: telemetrySink,
          })
        : null;
      if (!cfg) {
        throw new ValidationError(
          `Brain LLM is disabled; configure 'ai' in NavMark config before calling llm.complete()`,
        );
      }
      const transport = createAiTransport({
        ...cfg,
        timeoutMs: params.timeoutMs ?? 45_000,
      });
      const res = await transport({
        model: cfg.model,
        messages: params.messages,
        maxTokens: params.maxTokens ?? 2048,
      });
      return {
        text: res.text,
        model: res.model || cfg.model,
        ...(res.usage
          ? {
              usage: {
                promptTokens: res.usage.promptTokens,
                completionTokens: res.usage.completionTokens,
                cachedTokens: res.usage.cachedTokens ?? 0,
                totalTokens: res.usage.totalTokens,
                estimated: Boolean(res.usage.estimated),
              },
            }
          : {}),
      };
    },
  };

  const inbox: PluginInboxQueryBridge = {
    queryRecentSignals(params) {
      return queryRecentSignals(db, params);
    },
    getCursor(sourcePlugin, cursorKey) {
      return getInboxCursor(db, sourcePlugin, cursorKey);
    },
    setCursor(sourcePlugin, cursorKey, cursorValue) {
      setInboxCursor(db, sourcePlugin, cursorKey, cursorValue);
    },
  };

  const git: PluginGitSignalBridge = {
    collectProjectSignals(projectKeys) {
      return collectLocalGitSignals(db, projectKeys);
    },
  };

  return {
    pluginId: cleanPluginId,
    navmarkHome: navHome,
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    kv,
    audit,
    llm,
    inbox,
    git,
  };
}

export function createRuntimeContext(
  db: Db,
  runtimePluginId: string,
  options: CreatePluginContextOptions = {},
): RuntimeContext {
  return createPluginContext(db, runtimePluginId, options);
}

export function createRuntimeSyncContext(
  db: Db,
  runtimePluginId: string,
  options: CreatePluginContextOptions & {
    runtimeId?: string;
    runId?: string | null;
    triggerEvolution?: boolean;
  } = {},
): RuntimeSyncContext {
  const base = createPluginContext(db, runtimePluginId, options);
  const effectiveRuntimeId = options.runtimeId?.trim() || runtimePluginId;
  return {
    ...base,
    upsertExternalSession(input) {
      upsertAgentSession(db, {
        ...input,
        runtimePlugin: effectiveRuntimeId,
        origin: input.origin ?? 'external',
      });
    },
    async ingestSettledSessionTree(submission) {
      await ingestSettledSessionTree(
        db,
        {
          ...submission,
          runtimePlugin: submission.runtimePlugin || effectiveRuntimeId,
        },
        {
          triggerEvolution: options.triggerEvolution ?? true,
          runId: options.runId ?? null,
        },
      );
    },
  };
}
