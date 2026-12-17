/**
 * Host-Driven Multi-Stage Agent Pipeline State Machine (`PipelineRunner`),
 * Inbox-to-Runtime Dispatcher, and External Control-Plane Session Synchronizer.
 *
 * Replaces prompt-based workflow orchestration (`WORKFLOW_FOOTER`, `REDLINE_FOOTER`) and
 * chat-regex fence scraping with:
 * 1. Deterministic TypeScript state transitions:
 *    `forensic? (readOnly)` -> `edit` -> `host_verify (execFile, shell:false)` -> `review? (readOnly)` -> `host_clean_commit?` -> `session_harvest`
 * 2. Strict JSON Schema stage outputs (`--json-schema` / `--output-schema`)
 * 3. Immediate child-session quota release (`archiveSession` on settled `forensic` / `review` sessions)
 * 4. Out-of-transaction `notifyInboxEventDispatched` callbacks for both auto and manual dispatches.
 */

import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { Db } from '../db/index.js';
import {
  linkAgentSessionToItem,
  updateAgentSessionStatus,
  upsertAgentSession,
  type WorktreeMode,
} from '../domain/agentSessions.js';
import {
  finishAutomationRun,
  isDailyTokenBudgetExceeded,
  recordAutomationStep,
  startAutomationRun,
} from '../domain/automationAudit.js';
import { recordImplicitNegativeSample } from '../domain/correctionLoop.js';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { getItem } from '../domain/items.js';
import {
  getInboxEvent,
  promoteInboxEventToItem,
  updateInboxEventStatus,
} from '../domain/inbox.js';
import { nowIso } from '../domain/ids.js';
import { redactText } from '../domain/projectKey.js';
import { formatTrustedCommandLine } from '../domain/projects.js';
import { recordRuleInjections } from '../domain/ruleAttribution.js';
import {
  buildRunContextTree,
  linkRunContextToSession,
  type BuiltRunContextTree,
  type UntrustedSourceBlock,
} from '../domain/runContext.js';
import { ingestSettledSessionTree } from '../domain/sessionHarvest.js';
import type {
  ForensicBriefPayload,
  HarvestedCommandRun,
  Item,
  ReviewFindingEntry,
  ReviewVerdict,
  SessionHarvest,
  TrajectoryDetour,
  TrustedCommandSpec,
} from '../domain/types.js';
import {
  invalidateStaleVerificationsOnEdit,
  recordAttestedVerification,
} from '../domain/worklinks.js';
import {
  commitCleanSessionChanges,
  getCleanWorkspaceDiff,
} from '../domain/workspaceGitReview.js';
import { PLUGIN_TIMEOUT_DEFAULTS, withPluginBoundary } from '../plugins/boundary.js';
import { createRuntimeContext, createRuntimeSyncContext } from '../plugins/context.js';
import type { PluginRegistry } from '../plugins/registry.js';
import type {
  AgentRuntimePlugin,
  ExternalSessionTurnUsage,
  PipelineStageRole,
  RuntimeStreamEvent,
} from '../shared/pluginSdk.js';
import { installReadOnlyGitHooksGuard } from './gitGuard.js';
import {
  EDIT_STAGE_SCHEMA,
  editDetoursToTrajectory,
  FORENSIC_STAGE_SCHEMA,
  REVIEW_STAGE_SCHEMA,
  reviewFindingsToEntries,
  validateEditPayload,
  validateForensicPayload,
  validateReviewPayload,
  type EditStagePayload,
  type ForensicStagePayload,
  type ReviewStagePayload,
} from './schemas.js';
import {
  acquireExecutionWorkspace,
  type AcquiredExecutionWorkspace,
} from './worktreeManager.js';

export interface TrustedCommandExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type TrustedCommandExecFn = (
  spec: TrustedCommandSpec,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  },
) => Promise<TrustedCommandExecResult>;

export interface PipelineStreamNotification extends RuntimeStreamEvent {
  stage: PipelineStageRole | 'host_verify' | 'host_commit';
}

export interface RunAgentPipelineOptions {
  runtime: AgentRuntimePlugin;
  reviewRuntime?: AgentRuntimePlugin;
  registry?: PluginRegistry;
  projectKey: string;
  repoRoot: string;
  baseBranch?: string | null;
  itemId?: string | null;
  inboxEventId?: string | null;
  origin?: 'navmark_auto' | 'navmark_manual';
  title?: string | null;
  rawPrompt?: string | null;
  untrustedBlocks?: readonly UntrustedSourceBlock[];
  worktreeMode?: WorktreeMode;
  enableForensic?: boolean;
  enableReview?: boolean;
  autoCommit?: 'on_pass' | 'never';
  commitMessage?: string;
  maxVerifyRetries?: number;
  maxReworkRounds?: number;
  stageTimeoutMs?: number;
  verifyTimeoutMs?: number;
  model?: string;
  reviewModel?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh';
  navmarkHome?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  extraSecretsForTripwire?: readonly string[];
  triggerEvolution?: boolean;
  abortSignal?: AbortSignal;
  onStreamEvent?: (ev: PipelineStreamNotification) => void;
  execTrustedCommandImpl?: TrustedCommandExecFn;
}

export interface PipelineRunResult {
  runId: string;
  status: 'succeeded' | 'readonly_completed' | 'verify_failed' | 'review_blocked' | 'circuit_broken';
  sessionId: string | null;
  forensicSessionId: string | null;
  reviewSessionId: string | null;
  archivedChildSessionIds: string[];
  workspace: AcquiredExecutionWorkspace | null;
  runContextDir: string | null;
  forensicBrief: ForensicBriefPayload | null;
  editSummary: string | null;
  initialReviewVerdict: ReviewVerdict | null;
  finalReviewVerdict: ReviewVerdict | null;
  reviewFindings: ReviewFindingEntry[];
  commandsRan: HarvestedCommandRun[];
  allVerifyPassed: boolean;
  reworkRoundsUsed: number;
  verifyRetriesUsed: number;
  commitSha: string | null;
  committedFiles: string[];
  harvest: SessionHarvest | null;
}

function writeReadOnlyArtifact(rootDir: string, relPath: string, content: string): string {
  const fullPath = join(rootDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });
  if (existsSync(fullPath)) {
    try {
      chmodSync(fullPath, 0o600);
    } catch {
      // ignore chmod platform quirks
    }
    unlinkSync(fullPath);
  }
  writeFileSync(fullPath, content, { encoding: 'utf8', mode: 0o444 });
  try {
    chmodSync(fullPath, 0o444);
  } catch {
    // ignore chmod platform quirks
  }
  return fullPath;
}

const defaultExecTrustedCommand: TrustedCommandExecFn = (spec, opts) =>
  new Promise((done) => {
    const started = Date.now();
    execFile(
      spec.executable,
      spec.args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        shell: false,
      },
      (err, stdout, stderr) => {
        let exitCode = 0;
        if (err) {
          const anyErr = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
          exitCode = typeof anyErr.code === 'number' ? anyErr.code : 1;
        }
        done({
          exitCode,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr:
            typeof stderr === 'string' && stderr.trim()
              ? stderr
              : err
                ? err.message
                : '',
          durationMs: Date.now() - started,
        });
      },
    );
  });

function createChildAbortSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

function buildStagePrompt(params: {
  baseMission: string;
  stage: PipelineStageRole;
  runContextDir: string;
  forensicBrief?: ForensicBriefPayload | null;
  extraDirective?: string;
}): string {
  const sections = [params.baseMission, ''];
  if (params.stage === 'forensic') {
    sections.push(
      '## Stage: Forensic Diagnosis (READ-ONLY)',
      '- Inspect relevant source files, git history, and `TASK.md` / `RULES_INDEX.md` in the context bundle.',
      '- Do NOT modify any repository files.',
      '- Return your structured JSON diagnosis matching the required output schema.',
    );
  } else if (params.stage === 'edit') {
    sections.push(
      '## Stage: Implementation & Fix',
      '- Apply minimal, targeted code changes inside the workspace to satisfy `TASK.md`.',
      '- Open any matching `rules/RULE-<id>.md` referenced in `RULES_INDEX.md` before editing guarded modules, and list opened IDs in `openedRuleIds`.',
      '- Do NOT run `git commit` or `git push`; NavMark Host runs trusted verification checks and commits clean changes automatically.',
    );
    if (params.forensicBrief) {
      sections.push(
        `- Forensic brief (also saved at \`${join(params.runContextDir, 'FORENSIC_BRIEF.json')}\`):`,
        `  - Hypothesis: ${params.forensicBrief.hypothesis}`,
        ...(params.forensicBrief.suspectFiles.length > 0
          ? [`  - Suspect files: ${params.forensicBrief.suspectFiles.join(', ')}`]
          : []),
      );
    }
  } else if (params.stage === 'review') {
    sections.push(
      '## Stage: Independent Adversarial Review (READ-ONLY)',
      `- Inspect the clean session diff at \`${join(params.runContextDir, 'REVIEW.diff')}\` alongside \`TASK.md\` and \`RULES_INDEX.md\`.`,
      '- Do NOT modify any files.',
      '- Set `verdict` to `"block"` ONLY for concrete correctness, regression, security, or scope defects (`severity: "must_fix"`).',
    );
  }

  if (params.extraDirective?.trim()) {
    sections.push('', params.extraDirective.trim());
  }
  return sections.join('\n');
}

export async function runAgentPipeline(
  db: Db,
  options: RunAgentPipelineOptions,
): Promise<PipelineRunResult> {
  const origin = options.origin ?? 'navmark_manual';
  const runtime = options.runtime;
  const reviewRuntime = options.reviewRuntime ?? runtime;

  if (origin === 'navmark_auto' && isDailyTokenBudgetExceeded(db, 'agent_runtime')) {
    const cbRunId = startAutomationRun(db, {
      module: 'agent_execution',
      triggerSource: origin,
      title: `Circuit-broken auto dispatch (${options.itemId ?? options.projectKey})`,
    });
    finishAutomationRun(db, cbRunId, {
      status: 'circuit_broken',
      summary: 'Daily agent_runtime auto-dispatch token budget exceeded',
    });
    return {
      runId: cbRunId,
      status: 'circuit_broken',
      sessionId: null,
      forensicSessionId: null,
      reviewSessionId: null,
      archivedChildSessionIds: [],
      workspace: null,
      runContextDir: null,
      forensicBrief: null,
      editSummary: null,
      initialReviewVerdict: null,
      finalReviewVerdict: null,
      reviewFindings: [],
      commandsRan: [],
      allVerifyPassed: false,
      reworkRoundsUsed: 0,
      verifyRetriesUsed: 0,
      commitSha: null,
      committedFiles: [],
      harvest: null,
    };
  }

  const item: Item | null = options.itemId ? getItem(db, options.itemId) : null;
  const runTitle =
    options.title?.trim() ||
    (item ? `${item.id}: ${item.title}` : `Agent pipeline (${options.projectKey})`);

  const runId = startAutomationRun(db, {
    module: 'agent_execution',
    triggerSource: origin,
    title: `Pipeline [${runtime.id}] ${runTitle.slice(0, 140)}`,
  });

  const stageTimeoutMs = options.stageTimeoutMs ?? PLUGIN_TIMEOUT_DEFAULTS.executeStage;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? 180_000;
  const maxVerifyRetries = Math.max(0, options.maxVerifyRetries ?? 1);
  const maxReworkRounds = Math.max(0, options.maxReworkRounds ?? 1);
  const execTrustedFn = options.execTrustedCommandImpl ?? defaultExecTrustedCommand;

  const runtimeCtx = createRuntimeContext(db, runtime.id, {
    navmarkHome: options.navmarkHome,
    userHome: options.homeDir,
  });
  const reviewRuntimeCtx =
    reviewRuntime.id === runtime.id
      ? runtimeCtx
      : createRuntimeContext(db, reviewRuntime.id, {
          navmarkHome: options.navmarkHome,
          userHome: options.homeDir,
        });

  try {
    // Reclaim external control-plane quota before dispatch when near cap
    if (runtime.getQuotaSummary && runtime.reclaimQuota) {
      const quota = await withPluginBoundary({
        pluginId: runtime.id,
        hookName: 'agentRuntime.getQuotaSummary',
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.probeStatus,
        fallback: null,
        db,
        runId,
        recordWarningStep: false,
        fn: () => runtime.getQuotaSummary!(runtimeCtx),
      });
      if (quota && quota.maxSessions !== null && quota.activeSessions >= quota.maxSessions) {
        await withPluginBoundary({
          pluginId: runtime.id,
          hookName: 'agentRuntime.reclaimQuota',
          timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.archiveSession,
          fallback: 0,
          db,
          runId,
          fn: () => runtime.reclaimQuota!(2, runtimeCtx),
        });
      }
    }

    const workspace = await acquireExecutionWorkspace(db, {
      projectKey: options.projectKey,
      repoRoot: options.repoRoot,
      baseBranch: options.baseBranch ?? null,
      itemId: item?.id ?? null,
      mode: options.worktreeMode ?? 'auto',
      runtimeManagesOwnWorktree: Boolean(runtime.capabilities.managesOwnWorktree),
      navmarkHome: options.navmarkHome,
      homeDir: options.homeDir,
      runId,
    });

    const securityPolicy = options.registry?.getCombinedSecurityPolicy({ db });
    const runCtx: BuiltRunContextTree = await buildRunContextTree(db, {
      itemId: item?.id ?? null,
      projectKey: options.projectKey,
      cwd: workspace.cwd,
      baseBranch: workspace.branch ?? options.baseBranch ?? null,
      title: runTitle,
      rawPrompt: options.rawPrompt ?? null,
      untrustedBlocks: options.untrustedBlocks,
      downgradedReadOnly: workspace.downgradedReadOnly,
      downgradeReason: workspace.downgradeReason,
      homeDir: options.homeDir,
      env: options.env,
      extraSecretsForTripwire: options.extraSecretsForTripwire,
      securityPolicy,
      runId,
    });

    const guard = installReadOnlyGitHooksGuard(
      runCtx.gitHooksDir,
      workspace.cwd,
      options.env ?? process.env,
    );

    const shouldRunForensic =
      workspace.downgradedReadOnly ||
      (options.enableForensic ?? (item?.kind === 'bug'));
    const shouldRunReview =
      !workspace.downgradedReadOnly && (options.enableReview ?? true);
    const autoCommitMode =
      options.autoCommit ?? (workspace.isManagedWorktree ? 'on_pass' : 'never');

    let mainSessionId: string | null = null;
    let forensicSessionId: string | null = null;
    let reviewSessionId: string | null = null;
    const childSessionIds: string[] = [];
    const archivedChildSessionIds: string[] = [];
    const openedRuleIds = new Set<number>();
    const turnUsages: ExternalSessionTurnUsage[] = [];
    const detours: TrajectoryDetour[] = [];
    const commandsRan: HarvestedCommandRun[] = [];
    let turnCounter = 0;

    let forensicBrief: ForensicBriefPayload | null = null;
    let editSummary: string | null = null;
    let initialReviewVerdict: ReviewVerdict | null = null;
    let finalReviewVerdict: ReviewVerdict | null = null;
    let reviewFindings: ReviewFindingEntry[] = [];
    let verifyRetriesUsed = 0;
    let reworkRoundsUsed = 0;

    const maybeArchiveChildSession = async (
      targetRuntime: AgentRuntimePlugin,
      targetCtx: ReturnType<typeof createRuntimeContext>,
      childId: string,
    ) => {
      if (!targetRuntime.capabilities.archiveQuotaRelease || !targetRuntime.archiveSession) {
        return;
      }
      const archived = await withPluginBoundary<boolean>({
        pluginId: targetRuntime.id,
        hookName: `agentRuntime(${targetRuntime.id}).archiveSession`,
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.archiveSession,
        fallback: false,
        db,
        runId,
        targetKind: 'agent_session',
        targetId: childId,
        fn: async () => {
          await targetRuntime.archiveSession!(childId, targetCtx);
          return true;
        },
      });
      if (archived) {
        archivedChildSessionIds.push(childId);
      }
    };

    const runSingleStage = async <TPayload>(params: {
      stageRuntime: AgentRuntimePlugin;
      stageCtx: ReturnType<typeof createRuntimeContext>;
      stage: PipelineStageRole;
      readOnly: boolean;
      schema: Record<string, unknown>;
      prompt: string;
      resumeSessionId?: string;
      modelOverride?: string;
    }) => {
      const { signal, cleanup } = createChildAbortSignal(options.abortSignal, stageTimeoutMs);
      try {
        const res = await params.stageRuntime.executeStage<TPayload>(
          {
            runId,
            stage: params.stage,
            itemId: item?.id ?? null,
            projectKey: options.projectKey,
            cwd: workspace.cwd,
            gitCommonDir: workspace.gitCommonDir,
            runContextDir: runCtx.runContextDir,
            gitHooksDir: runCtx.gitHooksDir,
            missionPrompt: params.prompt,
            readOnly: params.readOnly,
            outputSchema: params.schema,
            ...(params.resumeSessionId ? { resumeExternalSessionId: params.resumeSessionId } : {}),
            ...(params.modelOverride ? { model: params.modelOverride } : {}),
            ...(options.effort ? { effort: options.effort } : {}),
            abortSignal: signal,
            onStreamEvent: (ev) => {
              options.onStreamEvent?.({ ...ev, stage: params.stage });
            },
          },
          params.stageCtx,
        );
        turnCounter += 1;
        turnUsages.push({
          turnNumber: turnCounter,
          model: params.modelOverride ?? options.model ?? null,
          promptTokens: res.usage.promptTokens,
          completionTokens: res.usage.completionTokens,
          cachedTokens: res.usage.cachedTokens,
          totalTokens: res.usage.promptTokens + res.usage.completionTokens,
          estimated: res.usage.estimated,
        });
        return res;
      } finally {
        cleanup();
      }
    };

    // ========================================================================
    // Stage 1: Optional Read-Only Forensic Stage
    // ========================================================================
    if (shouldRunForensic) {
      const forensicPrompt = buildStagePrompt({
        baseMission: runCtx.missionPrompt,
        stage: 'forensic',
        runContextDir: runCtx.runContextDir,
      });
      const forensicRes = await runSingleStage<ForensicStagePayload>({
        stageRuntime: runtime,
        stageCtx: runtimeCtx,
        stage: 'forensic',
        readOnly: true,
        schema: FORENSIC_STAGE_SCHEMA,
        prompt: forensicPrompt,
        modelOverride: options.model,
      });
      forensicSessionId = forensicRes.externalSessionId;

      const parsedForensic = validateForensicPayload(
        forensicRes.structured,
        forensicRes.rawLastMessage,
      );
      if (parsedForensic) {
        for (const rid of parsedForensic.openedRuleIds) openedRuleIds.add(rid);
        forensicBrief = {
          hypothesis: parsedForensic.hypothesis,
          keyEvidence: parsedForensic.keyEvidence,
          suspectFiles: parsedForensic.suspectFiles,
          logSources: parsedForensic.logSources,
        };
        writeReadOnlyArtifact(
          runCtx.runContextDir,
          'FORENSIC_BRIEF.json',
          `${JSON.stringify(forensicBrief, null, 2)}\n`,
        );
      } else if (forensicRes.rawLastMessage.trim()) {
        forensicBrief = {
          hypothesis: forensicRes.rawLastMessage.trim().slice(0, 600),
          keyEvidence: [],
          suspectFiles: [],
          logSources: [],
        };
      }

      if (workspace.downgradedReadOnly) {
        // Read-only downgraded run ends cleanly after forensic diagnosis
        mainSessionId = forensicRes.externalSessionId;
        upsertAgentSession(db, {
          sessionId: mainSessionId,
          sessionRole: 'main',
          runtimePlugin: runtime.id,
          origin,
          projectKey: options.projectKey,
          cwd: workspace.repoRoot,
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          itemId: item?.id ?? null,
          inboxEventRef: options.inboxEventId ?? null,
          title: runTitle,
          status: 'completed',
          model: options.model ?? null,
          settled: true,
          turnCount: turnCounter,
          lastAssistantMessage: forensicBrief?.hypothesis ?? forensicRes.rawLastMessage,
          preRunmark: runCtx.preRunmark,
          runContextDir: runCtx.runContextDir,
        });
        linkRunContextToSession(db, {
          sessionId: mainSessionId,
          runContextDir: runCtx.runContextDir,
          preRunmark: runCtx.preRunmark,
          homeDir: options.homeDir,
          env: options.env,
        });
        if (runCtx.inlineRules.length > 0 || openedRuleIds.size > 0) {
          const cueScores: Record<number, number> = {};
          for (const entry of runCtx.inlineRules) {
            cueScores[entry.rule.id] = entry.cueScore;
          }
          recordRuleInjections(db, {
            sessionId: mainSessionId,
            itemId: item?.id ?? null,
            inlineRules: runCtx.inlineRules.map((e) => e.rule),
            onDemandReadRuleIds: [...openedRuleIds],
            cueScores,
          });
        }

        const harvest = await ingestSettledSessionTree(
          db,
          {
            runtimePlugin: runtime.id,
            mainSessionId,
            forensicSessionId,
            forensicBrief,
            onDemandReadRuleIds: [...openedRuleIds],
            turnUsages,
            harvestSource: 'structured_schema',
          },
          {
            injectedTopicIds: runCtx.injectedTopicIds,
            triggerEvolution: options.triggerEvolution ?? true,
            runId,
          },
        );

        finishAutomationRun(db, runId, {
          status: 'succeeded',
          dispatchedCount: 1,
          summary: `Completed read-only forensic diagnosis (${workspace.downgradeReason ?? 'read-only'})`,
        });

        return {
          runId,
          status: 'readonly_completed',
          sessionId: mainSessionId,
          forensicSessionId,
          reviewSessionId: null,
          archivedChildSessionIds,
          workspace,
          runContextDir: runCtx.runContextDir,
          forensicBrief,
          editSummary: null,
          initialReviewVerdict: null,
          finalReviewVerdict: null,
          reviewFindings: [],
          commandsRan,
          allVerifyPassed: true,
          reworkRoundsUsed: 0,
          verifyRetriesUsed: 0,
          commitSha: null,
          committedFiles: [],
          harvest,
        };
      }

      // Immediately release quota slot on external control planes once forensic child settles
      await maybeArchiveChildSession(runtime, runtimeCtx, forensicSessionId);
    }

    // ========================================================================
    // Stage 2: Primary Edit Stage
    // ========================================================================
    const editPrompt = buildStagePrompt({
      baseMission: runCtx.missionPrompt,
      stage: 'edit',
      runContextDir: runCtx.runContextDir,
      forensicBrief,
    });
    const editRes = await runSingleStage<EditStagePayload>({
      stageRuntime: runtime,
      stageCtx: runtimeCtx,
      stage: 'edit',
      readOnly: false,
      schema: EDIT_STAGE_SCHEMA,
      prompt: editPrompt,
      modelOverride: options.model,
    });

    mainSessionId = editRes.externalSessionId;
    const effectiveWorktreePath =
      editRes.worktreePathOverride !== undefined
        ? editRes.worktreePathOverride
        : workspace.worktreePath;
    if (effectiveWorktreePath) {
      workspace.worktreePath = resolve(effectiveWorktreePath);
      workspace.cwd = resolve(effectiveWorktreePath);
    }

    const consumeEditOutput = (
      structuredCandidate: unknown,
      rawText: string,
    ) => {
      const parsed = validateEditPayload(structuredCandidate, rawText);
      if (parsed) {
        editSummary = parsed.summary;
        for (const rid of parsed.openedRuleIds) openedRuleIds.add(rid);
        detours.push(...editDetoursToTrajectory(parsed.detours));
      } else if (rawText.trim()) {
        editSummary = rawText.trim().slice(0, 400);
      }
    };
    consumeEditOutput(editRes.structured, editRes.rawLastMessage);

    upsertAgentSession(db, {
      sessionId: mainSessionId,
      sessionRole: 'main',
      runtimePlugin: runtime.id,
      origin,
      projectKey: options.projectKey,
      cwd: workspace.repoRoot,
      worktreePath: workspace.worktreePath,
      branch: workspace.branch,
      itemId: item?.id ?? null,
      inboxEventRef: options.inboxEventId ?? null,
      title: runTitle,
      status: 'running',
      model: options.model ?? null,
      settled: false,
      turnCount: turnCounter,
      lastAssistantMessage: editSummary,
      preRunmark: runCtx.preRunmark,
      runContextDir: runCtx.runContextDir,
    });
    linkRunContextToSession(db, {
      sessionId: mainSessionId,
      runContextDir: runCtx.runContextDir,
      preRunmark: runCtx.preRunmark,
      homeDir: options.homeDir,
      env: options.env,
    });
    if (item) {
      linkAgentSessionToItem(db, mainSessionId, item.id);
    }
    if (workspace.managedWorktree) {
      db.prepare('UPDATE managed_worktree SET session_id = ?, updated_at = ? WHERE id = ?').run(
        mainSessionId,
        nowIso(),
        workspace.managedWorktree.id,
      );
    }

    if (forensicSessionId && forensicSessionId !== mainSessionId) {
      childSessionIds.push(forensicSessionId);
      upsertAgentSession(db, {
        sessionId: forensicSessionId,
        parentSessionId: mainSessionId,
        sessionRole: 'forensic',
        runtimePlugin: runtime.id,
        origin,
        projectKey: options.projectKey,
        cwd: workspace.repoRoot,
        worktreePath: workspace.worktreePath,
        branch: workspace.branch,
        itemId: item?.id ?? null,
        title: `[Forensic] ${runTitle}`,
        status: 'completed',
        model: options.model ?? null,
        settled: true,
        ephemeralReadonly: true,
        turnCount: 1,
        lastAssistantMessage: forensicBrief?.hypothesis ?? null,
      });
    }

    const cueScores: Record<number, number> = {};
    for (const entry of runCtx.inlineRules) {
      cueScores[entry.rule.id] = entry.cueScore;
    }
    if (runCtx.inlineRules.length > 0) {
      recordRuleInjections(db, {
        sessionId: mainSessionId,
        itemId: item?.id ?? null,
        inlineRules: runCtx.inlineRules.map((e) => e.rule),
        cueScores,
      });
    }

    // Invalidate any pre-existing `passed` checks whose code_fingerprint drifted after edit
    invalidateStaleVerificationsOnEdit(db, {
      ...(item ? { itemId: item.id } : {}),
      workspaceDir: workspace.cwd,
    });

    // ========================================================================
    // Stage 3: Host-Owned Trusted Command Verification (`host_verify`)
    // ========================================================================
    const runHostVerificationPass = async (roundLabel: string): Promise<{
      allPassed: boolean;
      failureReport: string;
    }> => {
      if (runCtx.trustedCommands.length === 0) {
        return { allPassed: true, failureReport: '' };
      }

      const failures: string[] = [];
      const baseEnv = (options.env ?? process.env) as NodeJS.ProcessEnv;
      const verifyEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        ...guard.envOverrides,
        CI: '1',
      };

      for (const spec of runCtx.trustedCommands) {
        const specCwd = spec.cwdRel ? resolve(workspace.cwd, spec.cwdRel) : workspace.cwd;
        const cmdLine = formatTrustedCommandLine(spec);
        options.onStreamEvent?.({
          stage: 'host_verify',
          kind: 'tool_call',
          toolName: spec.kind,
          text: cmdLine,
          timestamp: nowIso(),
        });

        const execRes = await execTrustedFn(spec, {
          cwd: specCwd,
          env: verifyEnv,
          timeoutMs: verifyTimeoutMs,
        });
        const combinedOutput = redactText(
          [execRes.stdout.trim(), execRes.stderr.trim()].filter(Boolean).join('\n'),
        );
        const passed = execRes.exitCode === 0;

        commandsRan.push({
          cmd: cmdLine,
          matchedContract: spec.kind,
          outputExcerpt: combinedOutput.slice(0, 260) || `exit=${execRes.exitCode}`,
          corroborated: true,
          passed,
          exitCode: execRes.exitCode,
        });

        if (item) {
          recordAttestedVerification(db, {
            itemId: item.id,
            projectKey: options.projectKey,
            attestationTier: 'host_attested',
            executedCommand: { executable: spec.executable, args: spec.args },
            executedCwd: specCwd,
            exitCode: execRes.exitCode,
            outputExcerpt: combinedOutput.slice(0, 1800) || `exit=${execRes.exitCode}`,
            environment: 'host_attested',
            round: roundLabel,
            allowedCheckoutRoots: [workspace.cwd, workspace.repoRoot],
          });
        }

        if (!passed) {
          const failureSummary = `Trusted check [${spec.kind}] \`${cmdLine}\` failed (exit ${execRes.exitCode}):\n${combinedOutput.slice(-1200)}`;
          failures.push(failureSummary);
          detours.push({
            kind: 'failed_cmd',
            detail: `${cmdLine} exited with ${execRes.exitCode}`,
          });
        }
      }

      return {
        allPassed: failures.length === 0,
        failureReport: failures.join('\n\n'),
      };
    };

    let verifyPass = await runHostVerificationPass('initial');
    while (
      !verifyPass.allPassed &&
      verifyRetriesUsed < maxVerifyRetries &&
      runtime.capabilities.supportsResume
    ) {
      verifyRetriesUsed += 1;
      const fixVerifyPrompt = [
        '## Host Verification Failure — Resume & Fix',
        'NavMark Host executed the configured trusted verification commands and detected failures:',
        '',
        verifyPass.failureReport,
        '',
        'Fix the root cause in the workspace without weakening tests or guards, then return the updated structured JSON output.',
      ].join('\n');

      const retryRes = await runSingleStage<EditStagePayload>({
        stageRuntime: runtime,
        stageCtx: runtimeCtx,
        stage: 'edit',
        readOnly: false,
        schema: EDIT_STAGE_SCHEMA,
        prompt: fixVerifyPrompt,
        resumeSessionId: mainSessionId,
        modelOverride: options.model,
      });
      consumeEditOutput(retryRes.structured, retryRes.rawLastMessage);

      invalidateStaleVerificationsOnEdit(db, {
        ...(item ? { itemId: item.id } : {}),
        workspaceDir: workspace.cwd,
      });
      verifyPass = await runHostVerificationPass(`retry-${verifyRetriesUsed}`);
    }

    // ========================================================================
    // Stage 4: Optional Independent Adversarial Review (`review?`) + Rework Loop
    // ========================================================================
    const executeReviewRound = async (
      isReworkVerification: boolean,
    ): Promise<ReviewStagePayload> => {
      const cleanDiff = getCleanWorkspaceDiff(db, mainSessionId!);
      if (!cleanDiff.tripwireClean) {
        return {
          verdict: 'block',
          summary: 'Credential Tripwire detected live secret material in workspace diff.',
          findings: cleanDiff.tripwireFindings.map((f) => ({
            severity: 'must_fix' as const,
            file: f.file,
            summary: `Credential Tripwire [${f.kind}]: ${f.detail}`,
          })),
          openedRuleIds: [],
        };
      }

      if (cleanDiff.changedFiles.length === 0 && !cleanDiff.diffText.trim()) {
        return {
          verdict: 'pass',
          summary: 'No session file modifications to review.',
          findings: [],
          openedRuleIds: [],
        };
      }

      writeReadOnlyArtifact(
        runCtx.runContextDir,
        'REVIEW.diff',
        `${cleanDiff.diffText || '(empty diff)'}\n`,
      );

      const reviewPrompt = buildStagePrompt({
        baseMission: runCtx.missionPrompt,
        stage: 'review',
        runContextDir: runCtx.runContextDir,
        extraDirective: isReworkVerification
          ? 'Verify that all previous `must_fix` findings have been resolved cleanly without introducing regressions.'
          : undefined,
      });

      const revRes = await runSingleStage<ReviewStagePayload>({
        stageRuntime: reviewRuntime,
        stageCtx: reviewRuntimeCtx,
        stage: 'review',
        readOnly: true,
        schema: REVIEW_STAGE_SCHEMA,
        prompt: reviewPrompt,
        modelOverride: options.reviewModel ?? options.model,
      });

      reviewSessionId = revRes.externalSessionId;
      if (reviewSessionId && reviewSessionId !== mainSessionId && !childSessionIds.includes(reviewSessionId)) {
        childSessionIds.push(reviewSessionId);
        upsertAgentSession(db, {
          sessionId: reviewSessionId,
          parentSessionId: mainSessionId,
          sessionRole: 'review',
          runtimePlugin: reviewRuntime.id,
          origin,
          projectKey: options.projectKey,
          cwd: workspace.repoRoot,
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          itemId: item?.id ?? null,
          title: `[Review] ${runTitle}`,
          status: 'completed',
          model: options.reviewModel ?? options.model ?? null,
          settled: true,
          ephemeralReadonly: true,
          turnCount: 1,
          lastAssistantMessage: revRes.rawLastMessage.slice(0, 600),
        });
      }

      await maybeArchiveChildSession(reviewRuntime, reviewRuntimeCtx, revRes.externalSessionId);

      const parsed = validateReviewPayload(revRes.structured, revRes.rawLastMessage);
      if (parsed) {
        for (const rid of parsed.openedRuleIds) openedRuleIds.add(rid);
        return parsed;
      }
      return {
        verdict: 'skipped_fallback',
        summary: revRes.rawLastMessage.trim().slice(0, 360) || 'Review completed without structured payload',
        findings: [],
        openedRuleIds: [],
      };
    };

    if (shouldRunReview && verifyPass.allPassed) {
      let currentReview = await executeReviewRound(false);
      initialReviewVerdict = currentReview.verdict;
      finalReviewVerdict = currentReview.verdict;
      const initialBlockingFindings = currentReview.findings;
      reviewFindings = reviewFindingsToEntries(currentReview.findings, false);

      while (
        currentReview.verdict === 'block' &&
        reworkRoundsUsed < maxReworkRounds &&
        runtime.capabilities.supportsResume
      ) {
        const blockSummary =
          currentReview.findings
            .filter((f) => f.severity === 'must_fix')
            .map((f) => `${f.file ? `${f.file}: ` : ''}${f.summary}`)
            .join('; ') || currentReview.summary || 'Adversarial review blocked initial patch';

        detours.push({
          kind: 'review_block',
          detail: blockSummary.slice(0, 300),
        });
        try {
          recordImplicitNegativeSample(db, {
            module: 'agent_execution',
            projectKey: options.projectKey,
            sourceKind: 'review_block',
            sourceRef: `review:${reviewSessionId ?? mainSessionId}`,
            targetKind: item ? 'item' : 'agent_session',
            targetId: item?.id ?? mainSessionId,
            aiWrongAction: 'Initial patch blocked by adversarial review',
            humanRightAction: blockSummary.slice(0, 240),
            signalDigest: mainSessionId,
            counterExample: `Review block (${item?.id ?? runTitle.slice(0, 36)}): ${blockSummary.slice(0, 140)}`,
          });
        } catch {
          // ignore duplicate negative sample
        }

        reworkRoundsUsed += 1;
        const reworkPrompt = [
          '## Adversarial Review Blocked Patch — Rework Required',
          `Review summary: ${currentReview.summary}`,
          '',
          'Findings to resolve:',
          ...currentReview.findings.map(
            (f) => `- [${f.severity}] ${f.file ? `\`${f.file}\`: ` : ''}${f.summary}`,
          ),
          '',
          'Address every `must_fix` defect cleanly, then return the updated structured JSON output.',
        ].join('\n');

        const reworkEditRes = await runSingleStage<EditStagePayload>({
          stageRuntime: runtime,
          stageCtx: runtimeCtx,
          stage: 'edit',
          readOnly: false,
          schema: EDIT_STAGE_SCHEMA,
          prompt: reworkPrompt,
          resumeSessionId: mainSessionId,
          modelOverride: options.model,
        });
        consumeEditOutput(reworkEditRes.structured, reworkEditRes.rawLastMessage);

        invalidateStaleVerificationsOnEdit(db, {
          ...(item ? { itemId: item.id } : {}),
          workspaceDir: workspace.cwd,
        });
        verifyPass = await runHostVerificationPass(`rework-${reworkRoundsUsed}`);
        if (!verifyPass.allPassed) {
          break;
        }

        currentReview = await executeReviewRound(true);
        finalReviewVerdict = currentReview.verdict;
        if (currentReview.verdict !== 'block') {
          reviewFindings = [
            ...reviewFindingsToEntries(initialBlockingFindings, true),
            ...reviewFindingsToEntries(currentReview.findings, false),
          ];
        } else {
          reviewFindings = reviewFindingsToEntries(currentReview.findings, false);
        }
      }
    }

    // ========================================================================
    // Stage 5: Host-Owned Clean Git Commit (`host_clean_commit`)
    // ========================================================================
    let commitSha: string | null = null;
    let committedFiles: string[] = [];

    if (
      autoCommitMode === 'on_pass' &&
      verifyPass.allPassed &&
      finalReviewVerdict !== 'block'
    ) {
      const preCommitDiff = getCleanWorkspaceDiff(db, mainSessionId);
      if (preCommitDiff.tripwireClean && preCommitDiff.changedFiles.length > 0) {
        const defaultMsg = item
          ? `${item.id}: ${item.title.slice(0, 64)}`
          : `navmark: ${(editSummary || runTitle).slice(0, 64)}`;
        try {
          const committed = commitCleanSessionChanges(db, mainSessionId, {
            message: options.commitMessage?.trim() || defaultMsg,
          });
          commitSha = committed.commitSha;
          committedFiles = committed.filesCommitted;
          options.onStreamEvent?.({
            stage: 'host_commit',
            kind: 'status',
            text: `Committed ${committed.commitSha.slice(0, 8)} (${committed.filesCommitted.length} file(s))`,
            timestamp: nowIso(),
          });
        } catch {
          // No uncommitted session-owned dirty files (e.g., already committed)
        }
      }
    }

    // ========================================================================
    // Stage 6: Settle Main Session & Ingest Unified Trajectory Harvest
    // ========================================================================
    const pipelineStatus: PipelineRunResult['status'] = !verifyPass.allPassed
      ? 'verify_failed'
      : finalReviewVerdict === 'block'
        ? 'review_blocked'
        : 'succeeded';

    updateAgentSessionStatus(db, mainSessionId, {
      status: pipelineStatus === 'succeeded' ? 'completed' : pipelineStatus,
      settled: true,
      lastAssistantMessage: editSummary,
    });

    if (openedRuleIds.size > 0) {
      recordRuleInjections(db, {
        sessionId: mainSessionId,
        itemId: item?.id ?? null,
        onDemandReadRuleIds: [...openedRuleIds],
        cueScores,
      });
    }

    const harvest = await ingestSettledSessionTree(
      db,
      {
        runtimePlugin: runtime.id,
        mainSessionId,
        childSessionIds,
        forensicSessionId,
        forensicBrief,
        reviewSessionId,
        reviewVerdict: finalReviewVerdict,
        reviewFindings,
        commandsRan,
        detours,
        onDemandReadRuleIds: [...openedRuleIds],
        turnUsages,
        harvestSource: 'structured_schema',
      },
      {
        injectedTopicIds: runCtx.injectedTopicIds,
        triggerEvolution: options.triggerEvolution ?? true,
        runId,
      },
    );

    const totalRuntimeTokens = turnUsages.reduce((acc, u) => acc + (u.totalTokens ?? 0), 0);
    recordAutomationStep(db, {
      runId,
      stage: 'dispatch',
      module: 'agent_execution',
      action: 'run_agent_pipeline',
      targetKind: item ? 'item' : 'agent_session',
      targetId: item?.id ?? mainSessionId,
      title: `Pipeline ${pipelineStatus} on ${item?.id ?? options.projectKey} (${runtime.id})`,
      reason: editSummary ?? undefined,
      outputJson: {
        sessionId: mainSessionId,
        forensicSessionId,
        reviewSessionId,
        pipelineStatus,
        verifyRetriesUsed,
        reworkRoundsUsed,
        commitSha,
      },
      model: options.model ?? runtime.id,
      totalTokens: totalRuntimeTokens,
      status: pipelineStatus === 'succeeded' ? 'ok' : 'warning',
    });

    finishAutomationRun(db, runId, {
      status: pipelineStatus === 'succeeded' ? 'succeeded' : 'partial',
      dispatchedCount: 1,
      totalTokens: totalRuntimeTokens,
      summary: `Session ${mainSessionId}: ${pipelineStatus} (verifyRetries=${verifyRetriesUsed}, reworkRounds=${reworkRoundsUsed}${commitSha ? `, commit=${commitSha.slice(0, 8)}` : ''})`,
    });

    return {
      runId,
      status: pipelineStatus,
      sessionId: mainSessionId,
      forensicSessionId,
      reviewSessionId,
      archivedChildSessionIds,
      workspace,
      runContextDir: runCtx.runContextDir,
      forensicBrief,
      editSummary,
      initialReviewVerdict,
      finalReviewVerdict,
      reviewFindings,
      commandsRan,
      allVerifyPassed: verifyPass.allPassed,
      reworkRoundsUsed,
      verifyRetriesUsed,
      commitSha,
      committedFiles,
      harvest,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    finishAutomationRun(db, runId, {
      status: 'failed',
      errorText: msg,
      summary: `Pipeline failed: ${msg.slice(0, 200)}`,
    });
    throw err;
  }
}

export interface DispatchInboxEventInput {
  eventId: string;
  projectKey: string;
  repoRoot: string;
  baseBranch?: string | null;
  runtimeId?: string;
  runtime?: AgentRuntimePlugin;
  reviewRuntime?: AgentRuntimePlugin;
  origin?: 'navmark_auto' | 'navmark_manual';
  worktreeMode?: WorktreeMode;
  enableForensic?: boolean;
  enableReview?: boolean;
  autoCommit?: 'on_pass' | 'never';
  model?: string;
  reviewModel?: string;
  rawPrompt?: string | null;
  navmarkHome?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  triggerEvolution?: boolean;
  execTrustedCommandImpl?: TrustedCommandExecFn;
}

export interface DispatchInboxEventResult {
  item: Item;
  createdItem: boolean;
  pipeline: PipelineRunResult;
}

/**
 * Promote/link an `inbox_event` to an `item`, execute the `AgentRuntimePlugin` pipeline,
 * and fire `InboxSourceAdapter.onEventDispatched` strictly OUTSIDE the SQLite transaction
 * for both automatic triage (`navmark_auto`) and manual Web/CLI launch (`navmark_manual`).
 */
export async function dispatchInboxEventToRuntime(
  db: Db,
  registry: PluginRegistry,
  input: DispatchInboxEventInput,
): Promise<DispatchInboxEventResult> {
  const origin = input.origin ?? 'navmark_manual';
  const existingEvent = getInboxEvent(db, input.eventId);
  if (!existingEvent) {
    throw new NotFoundError(`Inbox event ${input.eventId} not found`);
  }

  const resolvedRuntime =
    input.runtime ??
    (input.runtimeId ? registry.findAgentRuntime(input.runtimeId)?.adapter : null) ??
    registry.getAgentRuntimes()[0]?.adapter ??
    null;
  if (!resolvedRuntime) {
    throw new ValidationError(
      input.runtimeId
        ? `AgentRuntimePlugin '${input.runtimeId}' is not registered`
        : 'No AgentRuntimePlugin is registered',
    );
  }

  const promoted = promoteInboxEventToItem(db, existingEvent.id, {
    projectKeys: [input.projectKey],
    actor: origin === 'navmark_auto' ? 'ai' : 'human',
  });

  const untrustedBlocks: UntrustedSourceBlock[] = [];
  const rawBody =
    typeof existingEvent.payload.body === 'string'
      ? existingEvent.payload.body
      : typeof existingEvent.payload.description === 'string'
        ? existingEvent.payload.description
        : JSON.stringify(existingEvent.payload);
  if (rawBody.trim()) {
    untrustedBlocks.push({
      name: `inbox-${existingEvent.id}`,
      source: `${existingEvent.sourcePlugin}:${existingEvent.channelName || existingEvent.externalEventId}`,
      content: rawBody,
    });
  }

  const pipeline = await runAgentPipeline(db, {
    runtime: resolvedRuntime,
    reviewRuntime: input.reviewRuntime,
    registry,
    projectKey: input.projectKey,
    repoRoot: input.repoRoot,
    baseBranch: input.baseBranch ?? null,
    itemId: promoted.item.id,
    inboxEventId: existingEvent.id,
    origin,
    rawPrompt: input.rawPrompt ?? null,
    untrustedBlocks,
    worktreeMode: input.worktreeMode,
    enableForensic: input.enableForensic,
    enableReview: input.enableReview,
    autoCommit: input.autoCommit,
    model: input.model,
    reviewModel: input.reviewModel,
    navmarkHome: input.navmarkHome,
    homeDir: input.homeDir,
    env: input.env,
    triggerEvolution: input.triggerEvolution,
    execTrustedCommandImpl: input.execTrustedCommandImpl,
  });

  let finalEvent = promoted.event;
  if (pipeline.sessionId) {
    finalEvent = updateInboxEventStatus(db, existingEvent.id, {
      handlingStatus: 'processed',
      handlingSource: origin === 'navmark_auto' ? 'ai' : 'human',
      handlingReason: `Dispatched to ${resolvedRuntime.id} (${pipeline.sessionId})`,
      linkedItemId: promoted.item.id,
      dispatchedSessionId: pipeline.sessionId,
    });

    // Fire out-of-transaction external notification (e.g., IM ack reaction/reply)
    await registry.notifyInboxEventDispatched(
      db,
      {
        event: finalEvent,
        itemId: promoted.item.id,
        sessionId: pipeline.sessionId,
        origin,
        isBug: promoted.item.kind === 'bug',
        runId: pipeline.runId,
      },
      { userHome: input.homeDir },
    );
  }

  return {
    item: promoted.item,
    createdItem: promoted.created,
    pipeline,
  };
}

/**
 * Poll bidirectional external control-plane runtimes (`capabilities.externalSessionSync = true`)
 * to ingest parent + child (`forensic`, `review`) session trees and release idle quota slots.
 */
export async function syncExternalRuntimeSessions(
  db: Db,
  registry: PluginRegistry,
  options: {
    runtimeId?: string;
    runId?: string | null;
    navmarkHome?: string;
    userHome?: string;
    triggerEvolution?: boolean;
    autoReclaimQuota?: boolean;
  } = {},
): Promise<{
  syncedRuntimes: number;
  seen: number;
  updated: number;
  reclaimedSlots: number;
  warnings: string[];
}> {
  let syncedRuntimes = 0;
  let seen = 0;
  let updated = 0;
  let reclaimedSlots = 0;
  const warnings: string[] = [];

  for (const { pluginId, adapter } of registry.getAgentRuntimes()) {
    if (options.runtimeId && adapter.id !== options.runtimeId) continue;
    if (!adapter.capabilities.externalSessionSync || !adapter.syncExternalSessions) continue;

    syncedRuntimes += 1;
    const res = await withPluginBoundary({
      pluginId,
      hookName: `agentRuntime(${adapter.id}).syncExternalSessions`,
      timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.syncExternalSessions,
      fallback: () => ({
        seen: 0,
        updated: 0,
        warnings: [`${adapter.id} external session sync timed out or failed`],
      }),
      db,
      runId: options.runId ?? null,
      targetKind: 'agent_runtime',
      targetId: adapter.id,
      healthTracker: registry.health,
      fn: (abortSignal) => {
        const syncCtx = createRuntimeSyncContext(db, adapter.id, {
          abortSignal,
          navmarkHome: options.navmarkHome,
          userHome: options.userHome,
          runId: options.runId ?? null,
          triggerEvolution: options.triggerEvolution ?? true,
        });
        return adapter.syncExternalSessions!(syncCtx);
      },
    });

    seen += res.seen;
    updated += res.updated;
    if (res.warnings?.length) warnings.push(...res.warnings);

    if (
      options.autoReclaimQuota !== false &&
      adapter.capabilities.archiveQuotaRelease &&
      adapter.getQuotaSummary &&
      adapter.reclaimQuota
    ) {
      const runtimeCtx = createRuntimeContext(db, adapter.id, {
        navmarkHome: options.navmarkHome,
        userHome: options.userHome,
      });
      const quota = await withPluginBoundary({
        pluginId,
        hookName: `agentRuntime(${adapter.id}).getQuotaSummary`,
        timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.probeStatus,
        fallback: null,
        db,
        runId: options.runId ?? null,
        recordWarningStep: false,
        healthTracker: registry.health,
        fn: () => adapter.getQuotaSummary!(runtimeCtx),
      });
      if (
        quota &&
        quota.maxSessions !== null &&
        quota.activeSessions >= quota.maxSessions &&
        quota.archivableIdleSessions > 0
      ) {
        const reclaimed = await withPluginBoundary({
          pluginId,
          hookName: `agentRuntime(${adapter.id}).reclaimQuota`,
          timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.archiveSession,
          fallback: 0,
          db,
          runId: options.runId ?? null,
          targetKind: 'agent_runtime',
          targetId: adapter.id,
          healthTracker: registry.health,
          fn: () => adapter.reclaimQuota!(1, runtimeCtx),
        });
        reclaimedSlots += reclaimed;
      }
    }
  }

  return {
    syncedRuntimes,
    seen,
    updated,
    reclaimedSlots,
    warnings,
  };
}
