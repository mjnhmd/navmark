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

import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { tableExists, type Db } from '../db/index.js';
import {
  getAgentSession,
  linkAgentSessionToItem,
  updateAgentSessionStatus,
  upsertAgentSession,
  type WorktreeMode,
} from '../domain/agentSessions.js';
import {
  computeItemArchContractDigest,
  evaluateItemArchitectureGate,
  getItemArchContract,
} from '../domain/architecture.js';
import {
  finishAutomationRun,
  isDailyTokenBudgetExceeded,
  recordAutomationStep,
  startAutomationRun,
} from '../domain/automationAudit.js';
import {
  attachPendingRerouteSession,
  confirmWrongRepoSample,
  consolidatePluginLearningRules,
  consolidateWrongRepoPolicies,
  markWrongRepoSampleDisputed,
  persistPluginLearningDrafts,
  recordImplicitNegativeSample,
  recordWrongRepoCorrection,
  type RegisteredConsolidationRule,
} from '../domain/correctionLoop.js';
import { AppError, NotFoundError, ValidationError } from '../domain/errors.js';
import { graphItemDetail } from '../domain/graph.js';
import { readInstallation } from '../domain/installation.js';
import { pickCheckout } from '../domain/itemContext.js';
import { saveItemRelation } from '../domain/itemRelations.js';
import { getItem, reassignItemProject, updateItem } from '../domain/items.js';
import {
  getInboxEvent,
  promoteInboxEventToItem,
  updateInboxEventDispatchedSessionIfMatches,
  updateInboxEventStatus,
} from '../domain/inbox.js';
import { nowIso } from '../domain/ids.js';
import { enqueueOutboxSafe } from '../domain/outbox.js';
import { redactText } from '../domain/projectKey.js';
import { formatTrustedCommandLine, resolveProject, resolveTrustedExecutable } from '../domain/projects.js';
import { recordRuleInjections } from '../domain/ruleAttribution.js';
import {
  buildRunContextTree,
  linkRunContextToSession,
  type BuildRunContextInput,
  type BuiltRunContextTree,
  type UntrustedSourceBlock,
} from '../domain/runContext.js';
import { ingestSettledSessionTree } from '../domain/sessionHarvest.js';
import type {
  AgentSessionOrigin,
  AgentSessionRecord,
  ForensicBriefPayload,
  HarvestedCommandRun,
  Item,
  ManagedWorktreeRecord,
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
import {
  captureWorkspaceRunmark,
  computeCodeFingerprint,
  detectReadOnlyWorkspaceMutation,
} from '../domain/workspaceRunmark.js';
import { PLUGIN_TIMEOUT_DEFAULTS, withPluginBoundary } from '../plugins/boundary.js';
import { createRuntimeContext, createRuntimeSyncContext } from '../plugins/context.js';
import type { PluginRegistry } from '../plugins/registry.js';
import type {
  AgentRuntimePlugin,
  ExecutionLearningContext,
  ExecutionLearningDecision,
  ExternalSessionTurnUsage,
  LearningPolicyAdapter,
  PipelineStageRole,
  PluginSecurityPolicy,
  RuntimeStreamEvent,
  SelfHealAction,
  StageExecutionResult,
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
  type AlreadyHandledReport,
  type EditStagePayload,
  type ForensicStagePayload,
  type ReviewStagePayload,
  type WrongRepositoryReport,
} from './schemas.js';
import {
  acquireExecutionWorkspace,
  cleanupEmptyWrongRepoWorktree,
  type AcquiredExecutionWorkspace,
} from './worktreeManager.js';
import {
  checkPreDispatchSessionDedup,
  extractBranchCandidates,
  isSessionActiveStatus,
  type PreDispatchDedupMatch,
} from './sessionDedup.js';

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
  pluginId?: string;
  reviewRuntime?: AgentRuntimePlugin;
  reviewPluginId?: string;
  registry?: PluginRegistry;
  securityPolicy?: PluginSecurityPolicy;
  /** Optional plugin-defined self-healing & self-learning policy adapters (auto-loaded from `registry` if omitted). */
  learningPolicies?: ReadonlyArray<{ pluginId: string; adapter: LearningPolicyAdapter }>;
  projectKey: string;
  repoRoot: string;
  baseBranch?: string | null;
  itemId?: string | null;
  inboxEventId?: string | null;
  inboxEventRef?: string | null;
  origin?: 'navmark_auto' | 'navmark_manual';
  title?: string | null;
  rawPrompt?: string | null;
  triageSummary?: BuildRunContextInput['triageSummary'];
  trackerSummary?: BuildRunContextInput['trackerSummary'];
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
  /** Automatically reassign & re-dispatch once if the agent proves this task belongs to another registered local repo. Default: true. */
  allowAutoReroute?: boolean;
  /** Pre-dispatch session deduplication mode. Defaults to `'auto_only'` (enabled for `origin === 'navmark_auto'`). */
  preDispatchDedup?: 'auto_only' | 'always' | 'off';
  /** Lookback window (hours) for recently updated idle/completed sessions during pre-dispatch dedup. Default: 6. */
  dedupLookbackHours?: number;
  /** Internal recursion guard preventing multi-hop reroute loops (hard cap: 1). */
  rerouteDepth?: number;
  abortSignal?: AbortSignal;
  onWorkspaceAcquired?: (workspace: AcquiredExecutionWorkspace) => void;
  onMainSessionStarted?: (sessionId: string) => void;
  onStreamEvent?: (ev: PipelineStreamNotification) => void;
  execTrustedCommandImpl?: TrustedCommandExecFn;
}

export interface PipelineRunResult {
  runId: string;
  status:
    | 'succeeded'
    | 'readonly_completed'
    | 'verify_failed'
    | 'review_blocked'
    | 'architecture_blocked'
    | 'wrong_repo'
    | 'rerouted'
    | 'dedup_skipped'
    | 'already_handled'
    | 'circuit_broken';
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
  dedupMatch?: PreDispatchDedupMatch | null;
  alreadyHandled?: AlreadyHandledReport | null;
  wrongRepository?: WrongRepositoryReport | null;
  reroutedTo?: {
    projectKey: string;
    sessionId: string | null;
    status: PipelineRunResult['status'];
    runId: string;
  } | null;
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
    const resolved = resolveTrustedExecutable(spec.executable, opts.cwd);
    if (resolved.missing) {
      done({
        exitCode: 127,
        stdout: '',
        stderr: `Trusted executable not found at ${resolved.resolvedPath} (cwd=${opts.cwd}); check project checkout or cwdRel`,
        durationMs: Date.now() - started,
      });
      return;
    }
    execFile(
      resolved.resolvedPath,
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

function resolveGitRefSha(repoDir: string, branchName: string | null | undefined): string | null {
  const ref = branchName?.trim();
  if (!ref) return null;
  const candidates = ref.startsWith('origin/') ? [ref] : [ref, `origin/${ref}`];
  for (const cand of candidates) {
    const res = spawnSync('git', ['rev-parse', '--verify', `${cand}^{commit}`], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    if (!res.error && res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
  }
  return null;
}

export function resolveEffectiveBaseBranch(
  db: Db,
  params: {
    explicitBaseBranch?: string | null;
    itemId?: string | null;
    projectKey: string;
    repoRoot?: string | null;
    hintTexts?: readonly (string | null | undefined)[];
  },
): string | null {
  const explicit = params.explicitBaseBranch?.trim();
  if (explicit) return explicit;

  if (params.itemId) {
    try {
      const detail = graphItemDetail(db, params.itemId);
      const matching = detail.branches
        .filter((b) => b.projectKey === params.projectKey && b.branchName.trim().length > 0)
        .sort(
          (a, b) =>
            b.observedAt.localeCompare(a.observedAt) || b.id - a.id,
        );
      if (matching[0]?.branchName.trim()) {
        return matching[0].branchName.trim();
      }
    } catch {
      // ignore if item not found or minimal schema
    }
  }

  // If task text explicitly cites a single non-generic branch that actually exists in repoRoot
  // (local branch or origin/<branch>), prefer it over blindly falling back to defaultBranch.
  if (params.repoRoot?.trim() && params.hintTexts?.length) {
    const mentioned = extractBranchCandidates(params.hintTexts);
    if (mentioned.length > 0) {
      const existing = mentioned.filter((branch) => Boolean(resolveGitRefSha(params.repoRoot!, branch)));
      if (existing.length === 1) {
        return existing[0]!;
      }
    }
  }

  try {
    const project = resolveProject(db, params.projectKey);
    if (project) {
      const co = pickCheckout(db, project.id);
      if (co?.defaultBranch?.trim()) {
        return co.defaultBranch.trim();
      }
    }
  } catch {
    // ignore minimal test schemas
  }
  return null;
}

function rebaseRunmarkForExternalWorktree(
  worktreeDir: string,
  baseRunmark: BuiltRunContextTree['preRunmark'],
  opts: {
    expectedBaseBranch?: string | null;
    expectedBaseSha?: string | null;
    fallbackBaseBranch?: string | null;
    repoRoot?: string | null;
  } = {},
): { branch: string | null; preRunmark: BuiltRunContextTree['preRunmark'] } {
  const git = (args: string[]) =>
    spawnSync('git', args, {
      cwd: worktreeDir,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
  const branchRes = git(['symbolic-ref', '--short', 'HEAD']);
  const branch =
    !branchRes.error && branchRes.status === 0 && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : baseRunmark.branch;
  const headRes = git(['rev-parse', '--verify', 'HEAD']);
  const curHead =
    !headRes.error && headRes.status === 0 && headRes.stdout.trim()
      ? headRes.stdout.trim()
      : baseRunmark.headSha;

  const fallbackBranch = opts.fallbackBaseBranch?.trim() || null;
  const expectedBranch = opts.expectedBaseBranch?.trim() || null;
  let pinnedBaseSha: string | null = null;
  if (fallbackBranch && fallbackBranch !== expectedBranch) {
    pinnedBaseSha =
      resolveGitRefSha(worktreeDir, fallbackBranch) ??
      (opts.repoRoot ? resolveGitRefSha(opts.repoRoot, fallbackBranch) : null);
  } else if (opts.expectedBaseSha) {
    pinnedBaseSha = opts.expectedBaseSha;
  } else if (expectedBranch) {
    pinnedBaseSha =
      resolveGitRefSha(worktreeDir, expectedBranch) ??
      (opts.repoRoot ? resolveGitRefSha(opts.repoRoot, expectedBranch) : null);
  }

  let baseSha: string | null = null;
  if (pinnedBaseSha && curHead) {
    const anc = git(['merge-base', '--is-ancestor', pinnedBaseSha, curHead]);
    if (!anc.error && anc.status === 0) {
      baseSha = pinnedBaseSha;
    } else {
      const mb = git(['merge-base', curHead, pinnedBaseSha]);
      if (!mb.error && mb.status === 0 && mb.stdout.trim()) {
        baseSha = mb.stdout.trim();
      }
    }
  }

  if (!baseSha) {
    baseSha = baseRunmark.headSha;
    if (baseSha && curHead && baseSha !== curHead) {
      const anc = git(['merge-base', '--is-ancestor', baseSha, curHead]);
      if (anc.error || anc.status !== 0) {
        // External runtime branched from a different base ref (e.g. origin/dev) than the base checkout
        let foundBase: string | null = null;
        for (const ref of ['@{upstream}', 'origin/HEAD', 'origin/main', 'origin/dev', 'main']) {
          const mb = git(['merge-base', curHead, ref]);
          if (!mb.error && mb.status === 0 && mb.stdout.trim()) {
            foundBase = mb.stdout.trim();
            break;
          }
        }
        baseSha = foundBase ?? curHead;
      }
    } else if (!baseSha) {
      baseSha = curHead;
    }
  }

  return {
    branch,
    preRunmark: {
      ...baseRunmark,
      headSha: baseSha,
      branch,
      dirtyFileHashes: {},
      codeFingerprint: computeCodeFingerprint(baseSha, {}),
    },
  };
}

function formatReviewOutcomeNotice(params: {
  verdict: ReviewVerdict;
  summary: string;
  findings: ReadonlyArray<{ severity: string; file?: string; summary: string }>;
  reviewRuntimeId: string;
  reworkRoundsUsed: number;
  verifyPassed: boolean;
  reviewArchived: boolean;
}): string {
  const hasActionableNonBlocking = params.findings.some(
    (f) => f.severity === 'should_fix' || f.severity === 'must_fix',
  );
  let verdictLabel: string;
  if (!params.verifyPassed) {
    verdictLabel = `返工后宿主校验未通过（最新审查：${params.verdict}）`;
  } else if (params.verdict === 'pass') {
    verdictLabel =
      params.findings.length > 0 ? '有条件通过（PASS，含非阻塞建议）' : '通过（PASS）';
  } else if (params.verdict === 'block') {
    verdictLabel = `阻塞（BLOCK，已达最大返工轮次 ${params.reworkRoundsUsed}）`;
  } else {
    verdictLabel = '已降级跳过（SKIPPED_FALLBACK）';
  }

  const lines: string[] = [
    `[NavMark 自动独立审查结果 · ${params.reviewRuntimeId}]`,
    `结论：**${verdictLabel}**${params.reviewArchived ? '（独立审查子会话已自动归档）' : ''}`,
  ];
  if (params.summary.trim()) {
    lines.push(`摘要：${params.summary.trim()}`);
  }
  if (params.findings.length > 0) {
    lines.push('', '审查意见：');
    for (const f of params.findings) {
      lines.push(`- [${f.severity}] ${f.file ? `\`${f.file}\`: ` : ''}${f.summary}`);
    }
  }
  lines.push('');
  if (!params.verifyPassed) {
    lines.push('返工后宿主校验未通过，请向用户说明失败原因并等待下一步指示；严禁 `git push`。');
  } else if (params.verdict === 'pass' && !hasActionableNonBlocking) {
    lines.push(
      '本消息仅向当前主会话同步审查结论（原独立审查子会话已自动归档）。本次审查已通过，请简短向用户确认审查通过即可，无需再修改代码，严禁 `git push`。',
    );
  } else if (params.verdict === 'pass') {
    lines.push(
      '本消息同步自动审查结论：无阻塞项（PASS），以上为非阻塞改进建议，请向用户呈现并按需收口；严禁 `git push`。',
    );
  } else if (params.verdict === 'block') {
    lines.push('自动返工已达上限但仍存在阻塞项，请向用户呈现上述剩余缺陷并等待指示；严禁 `git push`。');
  } else {
    lines.push('本次自动独立审查未能产出结构化结果，请向用户说明上述原因并决定是否补审；严禁 `git push`。');
  }
  return lines.join('\n');
}

function buildStagePrompt(params: {
  baseMission: string;
  inlineContext?: string;
  stage: PipelineStageRole;
  runContextDir: string;
  workspaceCwd?: string;
  branch?: string | null;
  hostManagesReview?: boolean;
  forensicBrief?: ForensicBriefPayload | null;
  extraDirective?: string;
  locale?: string;
}): string {
  const hasInline = Boolean(params.inlineContext?.trim());
  const isZh = params.locale === 'zh-CN';
  const sections = [params.baseMission, ''];
  if (params.stage === 'forensic') {
    if (isZh) {
      sections.push(
        '## 阶段：只读根因诊断（Forensic）',
        hasInline
          ? '- 任务摘要、先验修复线索与外部报告已内联在下方；先核查 `PRIOR_WORK.md`、`git log --all` 及其他活跃分支，确认类似问题是否已在当前分支或未合入分支处理过（并核对报障版本与已修复版本的差异），再定位根因（可按需查 `TOPICS.md` / `CODE_POINTERS.md` / `RULES_INDEX.md`）。'
          : '- 先核查 `PRIOR_WORK.md`、`git log --all` 及其他活跃分支确认是否已有历史修复，再结合 `TASK.md` / `RULES_INDEX.md` 定位根因。',
        '- 若确认问题已完全修复（如旧版本复现已修问题）、已有在途修复覆盖、或前置修复位于当前基线缺失的其他分支（仅存增量缺口），在 `alreadyHandled` 中如实填报 `disposition`、关联 Item ID、分支、commit 与依据。',
        '- 仅只读排查，不修改任何文件；若代码证据表明该任务属于其他本地仓库，在 `wrongRepository` 中如实填报。',
      );
    } else {
      sections.push(
        '## Stage: Forensic Diagnosis (READ-ONLY)',
        hasInline
          ? '- Task details, prior-work leads, and external reports are inlined below; FIRST check `PRIOR_WORK.md`, `git log --all`, and other active branches (comparing reported client/service version against existing fixes) to verify whether this defect was already handled before diagnosing further (check `TOPICS.md` / `CODE_POINTERS.md` / `RULES_INDEX.md` if needed).'
          : '- FIRST check `PRIOR_WORK.md`, `git log --all`, and other active branches to verify whether this defect was already handled, then inspect workspace source and `TASK.md` / `RULES_INDEX.md`.',
        '- If the defect is already fully fixed (e.g., an older client version hitting a fixed bug), already covered by an open fix, or partially fixed on another branch whose prerequisite commits are missing from the current base branch, report it accurately in `alreadyHandled` with item IDs, branches, commits, and gap details.',
        '- Read-only stage: do not modify files. If code inspection proves this task belongs to another repository, report it in `wrongRepository`.',
      );
    }
  } else if (params.stage === 'edit') {
    if (isZh) {
      sections.push(
        '## 阶段：先验修复核查、定位根因与最小改动（Edit）',
        '- **动手改码前必须先核查「是否已修过 / 已有相关处理」**：先检查下方内联的先验修复线索（完整版见 `PRIOR_WORK.md`）、`TOPICS.md` / `RULES_INDEX.md` 以及 `git log --all` / 其他活跃分支，核对报障版本与最新修复分支的差异：',
        '  - 若当前分支或其他分支已完全修复（如老版本报障），或已有在途 Item/分支覆盖：**不要修改文件**（保持 `touchedFiles: []`），将 `alreadyHandled.detected` 设为 `true`、`disposition` 设为 `"already_fixed"` 或 `"duplicate_in_progress"`，写明关联 Item ID、分支、commit 与核查依据。',
        '  - 若前置修复位于其他未合入分支（当前基线缺失前置代码）且仅剩增量缺口：**严禁在过时基线上重写或搬运历史提交**；保持 `touchedFiles: []`，将 `alreadyHandled.detected` 设为 `true`、`disposition` 设为 `"partial_fix_elsewhere"`，清晰说明已覆盖范围、剩余缺口与建议基于哪个分支继续处理，停下交由用户决定。',
        hasInline
          ? '- 确认当前基线确实尚未修复且不存在未合入前置冲突后，再直接分析当前工作区代码、定位真实根因，做出最小精准改动并运行相关测试/构建验证。'
          : '- 确认当前基线确实尚未修复后，基于 `TASK.md` 定位根因、做出最小精准改动并运行相关测试/构建验证。',
        '- 若触及 `RULES_INDEX.md` 中匹配的模块，修改前先看对应 `rules/RULE-<id>.md` 并在 `openedRuleIds` 填报。',
        '- 若确认目标代码实际在另一仓库，不作无效改动，直接将 `wrongRepository.detected` 设为 `true` 并写明目标 `suggestedProjectKey` 与依据。',
        '- 无需执行 `git commit` / `git push`（由宿主统一校验与提交）。',
        ...(params.hostManagesReview
          ? ['- 独立审查将由宿主在修改完成后自动发起，请勿自行拉起嵌套审查会话。']
          : []),
      );
    } else {
      sections.push(
        '## Stage: Prior-Fix Check, Implementation & Verification',
        '- **BEFORE modifying any files, check whether this bug was already handled**: inspect the inlined prior-work leads (full list in `PRIOR_WORK.md`), `TOPICS.md` / `RULES_INDEX.md`, and `git log --all` / other active branches, comparing the reported version against existing fixes:',
        '  - If already fully fixed in the current or another branch (e.g., an older client version hitting a fixed defect) or already covered by an open fix: leave `touchedFiles: []` and set `alreadyHandled.detected = true` (`disposition: "already_fixed"` or `"duplicate_in_progress"`) with related item IDs, branches, commits, and concrete evidence.',
        '  - If prerequisite fixes exist on another unmerged branch missing from the current base branch and only an incremental gap remains: do NOT rewrite or port prior commits onto an outdated base; leave `touchedFiles: []` and set `alreadyHandled.detected = true` (`disposition: "partial_fix_elsewhere"`), explaining what is already covered, the exact remaining gap, and which base branch to build on, then stop for user confirmation.',
        hasInline
          ? '- Only after confirming no duplicate/unmerged prerequisite conflict, pinpoint the root cause in this workspace, apply a minimal targeted fix, and verify with relevant tests/checks.'
          : '- Only after confirming no duplicate/unmerged prerequisite conflict, pinpoint the root cause from `TASK.md`, apply a minimal targeted fix, and verify with relevant tests/checks.',
        '- Open matching `rules/RULE-<id>.md` from `RULES_INDEX.md` before modifying guarded modules and report opened IDs in `openedRuleIds`.',
        '- If code evidence proves this task belongs to another repo, leave `touchedFiles: []` and set `wrongRepository.detected = true` with `suggestedProjectKey` and concrete evidence.',
        '- Do not run `git commit` or `git push`; NavMark Host handles trusted verification and clean commits.',
        ...(params.hostManagesReview
          ? [
              '- Independent code review is orchestrated automatically by NavMark Host after this stage completes; do NOT attempt to spawn nested review sessions yourself.',
            ]
          : []),
      );
    }
    if (params.forensicBrief) {
      sections.push(
        `- Forensic brief (\`${join(params.runContextDir, 'FORENSIC_BRIEF.json')}\`): ${params.forensicBrief.hypothesis}`,
        ...(params.forensicBrief.suspectFiles.length > 0
          ? [`  - Suspect files: ${params.forensicBrief.suspectFiles.join(', ')}`]
          : []),
      );
    }
  } else if (params.stage === 'review') {
    if (isZh) {
      sections.push(
        '## 阶段：独立只读对抗审查（Review）',
        ...(params.workspaceCwd
          ? [
              `- 目标工作区：\`${params.workspaceCwd}\`${params.branch ? `（分支：\`${params.branch}\`）` : ''}`,
            ]
          : []),
        `- 对照 \`${join(params.runContextDir, 'REVIEW.diff')}\`、任务说明、\`RULES_INDEX.md\` 与目标源码做只读审查，不修改文件、不提交。`,
        '- 仅在存在明确正确性、回归、安全或越界缺陷（`must_fix`）时将 `verdict` 置为 `"block"`。',
      );
    } else {
      sections.push(
        '## Stage: Independent Adversarial Review (READ-ONLY)',
        ...(params.workspaceCwd
          ? [
              `- Target workspace: \`${params.workspaceCwd}\`${params.branch ? ` (branch: \`${params.branch}\`)` : ''}`,
            ]
          : []),
        `- Inspect \`${join(params.runContextDir, 'REVIEW.diff')}\` alongside the inlined task details${hasInline ? '' : ' (`TASK.md`)'}, \`RULES_INDEX.md\`, and target workspace files without modifying files.`,
        '- Set `verdict` to `"block"` ONLY for concrete correctness, regression, security, or scope defects (`severity: "must_fix"`).',
      );
    }
  }

  if (params.inlineContext?.trim()) {
    sections.push('', params.inlineContext.trim());
  }

  if (params.extraDirective?.trim()) {
    sections.push('', params.extraDirective.trim());
  }
  return sections.join('\n');
}

const MAX_WRONG_REPO_REROUTES = 1;

function resolveSuggestedTargetProject(
  db: Db,
  rawSuggestion: string | null | undefined,
  currentProjectKey: string,
): { projectKey: string; repoRoot: string | null } | null {
  const cleaned = (rawSuggestion ?? '')
    .trim()
    .replace(/^[`'"(\[]+|[`'")\]]+$/g, '')
    .trim();
  if (!cleaned) return null;

  let project = resolveProject(db, cleaned);
  if (!project) {
    // Also support matching a registered local checkout path or directory basename (e.g. `XbkStudy`)
    const lower = cleaned.toLowerCase();
    try {
      const checkouts = db
        .prepare<{ project_id: number; project_key: string; path: string }>(
          `SELECT p.id AS project_id, p.project_key, COALESCE(c.local_path, c.path) AS path
             FROM checkout c
             JOIN project p ON p.id = c.project_id
            WHERE p.archived = 0
              AND c.state = 'ok'
              AND c.path NOT LIKE 'navmark-device://%'`,
        )
        .all();
      const matchedProjectKeys = new Set<string>();
      for (const co of checkouts) {
        if (co.path.toLowerCase() === lower || basename(co.path).toLowerCase() === lower) {
          matchedProjectKeys.add(co.project_key);
        }
      }
      if (matchedProjectKeys.size === 1) {
        const onlyKey = [...matchedProjectKeys][0]!;
        project = resolveProject(db, onlyKey);
      }
    } catch {
      // ignore minimal DB test schemas
    }
  }
  if (!project || project.archived || project.projectKey === currentProjectKey) {
    return null;
  }

  const co = pickCheckout(db, project.id);
  const repoRoot = co && !co.deviceId && existsSync(co.path) ? co.path : null;
  return { projectKey: project.projectKey, repoRoot };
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

  const effectivePluginId =
    options.pluginId ?? options.registry?.findAgentRuntime(runtime.id)?.pluginId ?? runtime.id;
  const effectiveReviewPluginId =
    options.reviewPluginId ??
    (reviewRuntime.id === runtime.id
      ? effectivePluginId
      : options.registry?.findAgentRuntime(reviewRuntime.id)?.pluginId ?? reviewRuntime.id);

  const runtimeCtx = createRuntimeContext(db, effectivePluginId, {
    navmarkHome: options.navmarkHome,
    userHome: options.homeDir,
  });
  const reviewRuntimeCtx =
    reviewRuntime.id === runtime.id && effectiveReviewPluginId === effectivePluginId
      ? runtimeCtx
      : createRuntimeContext(db, effectiveReviewPluginId, {
          navmarkHome: options.navmarkHome,
          userHome: options.homeDir,
        });

  let mainSessionId: string | null = null;
  let mainSessionSettled = false;
  let runFinished = false;
  let lastNotifiedMainSessionId: string | null = null;
  const notifyMainSessionStarted = (sid: string) => {
    if (!sid || lastNotifiedMainSessionId === sid) return;
    lastNotifiedMainSessionId = sid;
    options.onMainSessionStarted?.(sid);
  };

  try {
    // Gate #1 (Pre-dispatch architecture conflict / capability check):
    // When an item explicitly enabled `enforce` mode and already has an unwaived `pending_decision`
    // (contradictory clauses or unsandboxed read-only runtime capability conflict), reject dispatch
    // synchronously instead of hanging a coroutine or burning runtime quota.
    if (item && tableExists(db, 'item_arch_contract')) {
      const preContract = getItemArchContract(db, item.id, options.projectKey);
      if (preContract?.mode === 'enforce') {
        const checkReviewRt = options.enableReview ?? true;
        const checkForensicRt = options.enableForensic ?? item.kind === 'bug';
        const preArch = evaluateItemArchitectureGate(db, item.id, {
          projectKey: options.projectKey,
          workspaceDir: options.repoRoot,
          selectedRuntimeCapabilities: checkReviewRt
            ? {
                id: reviewRuntime.id,
                enforcesReadOnlySandbox: reviewRuntime.capabilities.enforcesReadOnlySandbox,
              }
            : checkForensicRt
              ? {
                  id: runtime.id,
                  enforcesReadOnlySandbox: runtime.capabilities.enforcesReadOnlySandbox,
                }
              : null,
        });
        const pendingBlockers = preArch.evaluations.filter(
          (e) => e.status === 'pending_decision',
        );
        if (pendingBlockers.length > 0) {
          const reasonText = pendingBlockers
            .map((e) => `${e.targetId} (${e.title}): ${e.summary}`)
            .join('; ')
            .slice(0, 340);
          enqueueOutboxSafe(db, {
            dedupKey: `arch_decision:${item.id}:rev${preArch.revision}:pre_dispatch`,
            tier: 'L2',
            category: 'decision_fork',
            title: `${item.id} 架构约束待拍板，暂停派发`,
            body: `${item.title}\n${reasonText}`,
            drilldownRef: `arch:${item.id}`,
            itemId: item.id,
            projectKey: options.projectKey,
            topicFingerprint: `arch_decision:${item.id}`,
          });
          throw new AppError(
            'architecture_pending_decision',
            `Architecture contract on ${item.id} has unresolved decision(s) before dispatch: ${reasonText}`,
          );
        }
      }
    }

    // Pre-dispatch session deduplication guard: runs BEFORE quota reclaim, worktree creation,
    // and runtime stage execution so duplicate auto-dispatches never create useless worktrees
    // or burn tokens when an active or recently updated session already covers the same anchors.
    const dedupMode = options.preDispatchDedup ?? 'auto_only';
    const shouldRunPreDispatchDedup =
      (options.rerouteDepth ?? 0) === 0 &&
      (dedupMode === 'always' || (dedupMode === 'auto_only' && origin === 'navmark_auto'));

    // Exclude `triageSummary.reason`: LLM triage explanations often contrast/negate unrelated
    // items or branches (e.g. "(BUG-0163 is 7333 video seek)"), which must never pollute
    // deterministic dedup anchors or base-branch detection.
    const taskHintTexts: Array<string | null | undefined> = [
      item?.id,
      item?.title,
      item?.description,
      item?.trackerKey,
      options.title,
      options.rawPrompt,
      options.trackerSummary?.key,
      options.trackerSummary?.title,
      ...(options.untrustedBlocks ?? []).map((b) => b.content),
    ];

    if (shouldRunPreDispatchDedup) {
      const dedupRes = await checkPreDispatchSessionDedup(db, {
        runtime,
        pluginId: effectivePluginId,
        runtimeCtx,
        projectKey: options.projectKey,
        repoRoot: options.repoRoot,
        targetTexts: taskHintTexts,
        explicitItemId: item?.id ?? null,
        explicitTrackerKey: item?.trackerKey ?? options.trackerSummary?.key ?? null,
        lookbackHours: options.dedupLookbackHours,
        runId,
      });

      if (dedupRes.decision === 'skip' && dedupRes.strongMatch) {
        const match = dedupRes.strongMatch;
        const existingSession = getAgentSession(db, match.sessionId);
        const matchedActive = isSessionActiveStatus(match.status);
        upsertAgentSession(db, {
          sessionId: match.sessionId,
          runtimePlugin: existingSession?.runtimePlugin ?? runtime.id,
          origin: existingSession?.origin ?? match.origin,
          projectKey: existingSession?.projectKey ?? match.projectKey ?? options.projectKey,
          cwd: existingSession?.cwd || match.cwd || options.repoRoot,
          worktreePath: existingSession?.worktreePath ?? match.worktreePath,
          branch: existingSession?.branch ?? match.branch,
          // Link to this item only if the matched session does not already belong to another item.
          itemId: existingSession?.itemId ?? match.itemId ?? item?.id ?? null,
          title: match.title || existingSession?.title || match.sessionId,
          status: match.status,
          settled: !matchedActive,
          lastAssistantMessage: match.lastAssistantMessage ?? existingSession?.lastAssistantMessage ?? null,
          externalUpdatedAt: match.updatedAt ?? existingSession?.externalUpdatedAt ?? null,
          ...(!existingSession
            ? {
                preRunmark: null,
                metadata: {
                  snapshotAvailability: 'unavailable',
                  syncedByPreDispatchDedup: true,
                },
              }
            : {}),
        });

        const anchorList = match.matchedAnchors.map((a) => a.raw).join(', ');
        const dedupNote = redactText(
          `自动派发去重跳过：检测到已有近期会话「${match.title}」（${match.sessionId}，状态 ${match.status}）已覆盖相同锚点（${anchorList}），未重复创建 worktree/会话。`,
        ).slice(0, 480);

        if (item) {
          try {
            updateItem(
              db,
              item.id,
              {
                latestProgress: dedupNote,
                nextStep: `查看已有会话 ${match.sessionId}（「${match.title.slice(0, 60)}」）进展；如需独立重跑请手动发起会话。`,
              },
              { actor: 'ai', source: 'pre_dispatch_dedup' },
            );
          } catch {
            // non-fatal if item update encounters edge-case state
          }
        }

        recordAutomationStep(db, {
          runId,
          stage: 'guard',
          module: 'agent_execution',
          action: 'dispatch_dedup_skipped',
          targetKind: item ? 'item' : options.inboxEventId ? 'inbox_event' : 'agent_runtime',
          targetId: item?.id ?? options.inboxEventId ?? options.projectKey,
          title: `Skipped duplicate mission dispatch — matched "${match.title.slice(0, 60)}" (${match.sessionId})`,
          reason: dedupNote,
          outputJson: {
            matchedSessionId: match.sessionId,
            matchedSessionTitle: match.title,
            matchedSessionStatus: match.status,
            matchedSessionOrigin: match.origin,
            matchedSource: match.source,
            confidence: match.confidence,
            score: match.score,
            matchedAnchors: match.matchedAnchors.map((a) => ({
              kind: a.kind,
              raw: a.raw,
              weight: a.weight,
            })),
            extractedAnchorCount: dedupRes.extractedAnchors.length,
            inspectedCount: dedupRes.inspectedCount,
            liveQueryDegraded: dedupRes.liveQueryDegraded,
            itemId: item?.id ?? null,
            projectKey: options.projectKey,
          },
          status: 'skipped',
        });

        finishAutomationRun(db, runId, {
          status: 'succeeded',
          dispatchedCount: 0,
          summary: `Pre-dispatch dedup skipped: matched existing session ${match.sessionId} ("${match.title.slice(0, 60)}") [score=${match.score}]`,
        });
        runFinished = true;

        return {
          runId,
          status: 'dedup_skipped',
          sessionId: null,
          forensicSessionId: null,
          reviewSessionId: null,
          archivedChildSessionIds: [],
          workspace: null,
          runContextDir: null,
          forensicBrief: null,
          editSummary: dedupNote,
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
          dedupMatch: match,
        };
      }

      if (dedupRes.weakMatch) {
        const wm = dedupRes.weakMatch;
        recordAutomationStep(db, {
          runId,
          stage: 'guard',
          module: 'agent_execution',
          action: 'dispatch_dedup_weak_match',
          targetKind: item ? 'item' : options.inboxEventId ? 'inbox_event' : 'agent_runtime',
          targetId: item?.id ?? options.inboxEventId ?? options.projectKey,
          title: `Weak pre-dispatch session overlap (allowed): "${wm.title.slice(0, 60)}" (${wm.sessionId})`,
          reason: wm.reason.slice(0, 300),
          outputJson: {
            matchedSessionId: wm.sessionId,
            matchedSessionTitle: wm.title,
            score: wm.score,
            matchedAnchors: wm.matchedAnchors.map((a) => ({ kind: a.kind, raw: a.raw })),
            liveQueryDegraded: dedupRes.liveQueryDegraded,
          },
          status: 'ok',
        });
      }
    }

    // Reclaim external control-plane quota before dispatch when near cap
    if (runtime.getQuotaSummary && runtime.reclaimQuota) {
      const quota = await withPluginBoundary({
        pluginId: effectivePluginId,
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
          pluginId: effectivePluginId,
          hookName: 'agentRuntime.reclaimQuota',
          timeoutMs: PLUGIN_TIMEOUT_DEFAULTS.archiveSession,
          fallback: 0,
          db,
          runId,
          fn: () => runtime.reclaimQuota!(2, runtimeCtx),
        });
      }
    }

    const effectiveBaseBranch = resolveEffectiveBaseBranch(db, {
      explicitBaseBranch: options.baseBranch ?? null,
      itemId: item?.id ?? null,
      projectKey: options.projectKey,
      repoRoot: options.repoRoot,
      hintTexts: taskHintTexts,
    });

    const workspace = await acquireExecutionWorkspace(db, {
      projectKey: options.projectKey,
      repoRoot: options.repoRoot,
      baseBranch: effectiveBaseBranch,
      itemId: item?.id ?? null,
      mode: options.worktreeMode ?? 'auto',
      runtimeManagesOwnWorktree: Boolean(runtime.capabilities.managesOwnWorktree),
      navmarkHome: options.navmarkHome,
      homeDir: options.homeDir,
      runId,
    });
    options.onWorkspaceAcquired?.(workspace);

    const expectedExternalBaseSha =
      runtime.capabilities.managesOwnWorktree && effectiveBaseBranch
        ? resolveGitRefSha(workspace.repoRoot, effectiveBaseBranch)
        : null;

    const promptLocale = readInstallation(options.homeDir).config?.locale ?? 'en';

    const learningPolicies =
      options.learningPolicies ?? options.registry?.getLearningPolicies() ?? [];
    const registeredConsolidationRules: RegisteredConsolidationRule[] = learningPolicies.flatMap(
      ({ pluginId, adapter }) =>
        (adapter.consolidationRules ?? []).map((rule) => ({
          pluginId,
          adapterId: adapter.id,
          rule,
        })),
    );

    const execGuidanceParts: string[] = [];
    for (const lp of learningPolicies) {
      if (!lp.adapter.buildPromptGuidance) continue;
      const lpCtx = createRuntimeContext(db, lp.pluginId, {
        navmarkHome: options.navmarkHome,
        userHome: options.homeDir,
      });
      const text = await withPluginBoundary<string | null>({
        pluginId: lp.pluginId,
        hookName: `learningPolicy.${lp.adapter.id}.buildPromptGuidance`,
        timeoutMs: 2_000,
        fallback: null,
        db,
        runId,
        recordWarningStep: false,
        fn: () =>
          lp.adapter.buildPromptGuidance!(lpCtx, {
            module: 'agent_execution',
            projectKey: options.projectKey,
          }),
      });
      if (typeof text === 'string' && text.trim()) {
        execGuidanceParts.push(text.trim());
      }
    }

    const securityPolicy =
      options.securityPolicy ?? options.registry?.getCombinedSecurityPolicy({ db });
    const runCtx: BuiltRunContextTree = await buildRunContextTree(db, {
      itemId: item?.id ?? null,
      projectKey: options.projectKey,
      cwd: workspace.cwd,
      baseBranch: workspace.branch ?? effectiveBaseBranch,
      targetBaseBranch: effectiveBaseBranch,
      title: runTitle,
      rawPrompt: options.rawPrompt ?? null,
      triageSummary: options.triageSummary ?? null,
      trackerSummary: options.trackerSummary ?? null,
      untrustedBlocks: options.untrustedBlocks,
      downgradedReadOnly: workspace.downgradedReadOnly,
      downgradeReason: workspace.downgradeReason,
      homeDir: options.homeDir,
      env: options.env,
      extraSecretsForTripwire: options.extraSecretsForTripwire,
      securityPolicy,
      extraGuidance: execGuidanceParts.length > 0 ? execGuidanceParts.join('\n\n') : null,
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
    let editWrongRepo: WrongRepositoryReport | null = null;
    let editAlreadyHandled: AlreadyHandledReport | null = null;

    const loadRegisteredProjectsSnapshot = (): ExecutionLearningContext['registeredProjects'] => {
      try {
        return db
          .prepare<{
            project_key: string;
            repo: string;
            display_name: string;
            alias: string | null;
            has_checkout: number;
          }>(
            `SELECT p.project_key, p.repo, p.display_name, p.alias,
                    CASE WHEN EXISTS (SELECT 1 FROM checkout c WHERE c.project_id = p.id AND c.state = 'ok') THEN 1 ELSE 0 END AS has_checkout
               FROM project p
              WHERE p.archived = 0
              ORDER BY has_checkout DESC, p.pinned DESC, p.updated_at DESC
              LIMIT 120`,
          )
          .all()
          .map((r) => ({
            projectKey: r.project_key,
            repo: r.repo,
            displayName: r.display_name,
            alias: r.alias,
            hasLocalCheckout: Number(r.has_checkout) === 1,
          }));
      } catch {
        return [];
      }
    };

    const evaluateLearningPoliciesForStage = async (params: {
      stage: 'forensic' | 'edit' | 'post_review';
      sessionId: string;
      summary: string;
      rawLastMessage: string;
      changedFiles: readonly string[];
      wrongRepository: WrongRepositoryReport | null;
      reviewVerdict: ReviewVerdict | null;
      reviewFindings: readonly ReviewFindingEntry[];
    }): Promise<SelfHealAction | null> => {
      if (learningPolicies.length === 0) return null;
      const execCtx: ExecutionLearningContext = {
        runId,
        stage: params.stage,
        origin,
        item,
        inboxEventId: options.inboxEventId ?? null,
        projectKey: options.projectKey,
        repoRoot: workspace.repoRoot,
        baseBranch: effectiveBaseBranch ?? workspace.branch ?? null,
        sessionId: params.sessionId,
        summary: params.summary,
        rawLastMessage: params.rawLastMessage,
        changedFiles: params.changedFiles,
        reviewVerdict: params.reviewVerdict,
        reviewFindings: params.reviewFindings,
        wrongRepository: params.wrongRepository,
        rerouteDepth: options.rerouteDepth ?? 0,
        registeredProjects: loadRegisteredProjectsSnapshot(),
      };

      let primaryHealAction: SelfHealAction | null = null;
      for (const lp of learningPolicies) {
        if (!lp.adapter.evaluateExecution) continue;
        const lpCtx = createRuntimeContext(db, lp.pluginId, {
          navmarkHome: options.navmarkHome,
          userHome: options.homeDir,
        });
        const rawDecision = await withPluginBoundary<
          ExecutionLearningDecision | ExecutionLearningDecision[] | null
        >({
          pluginId: lp.pluginId,
          hookName: `learningPolicy.${lp.adapter.id}.evaluateExecution`,
          timeoutMs: 5_000,
          fallback: null,
          db,
          runId,
          targetKind: item ? 'item' : 'agent_session',
          targetId: item?.id ?? params.sessionId,
          fn: () => lp.adapter.evaluateExecution!(lpCtx, execCtx),
        });
        if (!rawDecision) continue;
        const decisions = Array.isArray(rawDecision) ? rawDecision : [rawDecision];
        for (const dec of decisions) {
          if (!dec || typeof dec !== 'object' || typeof dec.ruleId !== 'string') continue;
          const saved = persistPluginLearningDrafts(db, {
            pluginId: lp.pluginId,
            adapterId: lp.adapter.id,
            ruleId: dec.ruleId,
            itemId: item?.id ?? null,
            projectKey: options.projectKey,
            sessionId: params.sessionId,
            samples: dec.samples,
            policies: dec.policies,
            consolidationRules: registeredConsolidationRules,
          });
          recordAutomationStep(db, {
            runId,
            stage: 'decide',
            module: 'learning_policy',
            action: 'plugin_learning_decision',
            targetKind: item ? 'item' : 'agent_session',
            targetId: item?.id ?? params.sessionId,
            title: `Plugin learning rule [${lp.adapter.id}/${dec.ruleId}] triggered (${dec.healAction?.kind ?? 'record_learning_only'})`,
            reason: redactText(dec.reason || '').slice(0, 260),
            outputJson: {
              pluginId: lp.pluginId,
              adapterId: lp.adapter.id,
              ruleId: dec.ruleId,
              stage: params.stage,
              healAction: dec.healAction?.kind ?? null,
              sampleIds: saved.sampleIds,
              policyNoteIds: saved.policyNoteIds,
              consolidatedCount: saved.consolidatedCount,
            },
            status: 'ok',
          });
          if (dec.healAction && dec.healAction.kind !== 'record_learning_only' && !primaryHealAction) {
            primaryHealAction = dec.healAction;
          }
        }
      }
      return primaryHealAction;
    };

    const handleWrongRepositoryExit = async (params: {
      report: WrongRepositoryReport;
      sessionId: string;
      fromStage: 'forensic' | 'edit';
      preRunmark?: BuiltRunContextTree['preRunmark'];
      baseBranchOverride?: string | null;
      autoRedispatchOverride?: boolean;
      evidenceVerifiedOverride?: boolean;
    }): Promise<PipelineRunResult> => {
      const resolvedTarget = resolveSuggestedTargetProject(
        db,
        params.report.suggestedProjectKey,
        options.projectKey,
      );
      const effectiveReport: WrongRepositoryReport = {
        detected: true,
        suggestedProjectKey: resolvedTarget?.projectKey ?? params.report.suggestedProjectKey,
        reason:
          params.report.reason ||
          editSummary ||
          forensicBrief?.hypothesis ||
          `Task does not belong to ${options.projectKey}`,
      };

      const rerouteDepth = options.rerouteDepth ?? 0;
      const allowAutoReroute =
        params.autoRedispatchOverride !== undefined
          ? params.autoRedispatchOverride
          : (options.allowAutoReroute ?? true);
      const willAutoReroute = Boolean(
        allowAutoReroute && rerouteDepth < MAX_WRONG_REPO_REROUTES && resolvedTarget?.repoRoot,
      );

      // Disputed reroute targets (rerouteDepth > 0) never qualify as verified 1-shot evidence.
      // Plugin-inferred reroutes must opt in explicitly via `evidenceVerified: true`.
      const evidenceVerified =
        rerouteDepth > 0
          ? false
          : params.evidenceVerifiedOverride !== undefined
            ? Boolean(resolvedTarget && params.evidenceVerifiedOverride)
            : Boolean(resolvedTarget && effectiveReport.reason.trim().length >= 12);

      detours.push({
        kind: 'wrong_hypothesis',
        detail: `Wrong repository (${options.projectKey}${resolvedTarget ? ` -> ${resolvedTarget.projectKey}` : ''}): ${effectiveReport.reason.slice(0, 220)}`,
      });

      let correctionSampleId: number | null = null;
      let consolidatedNoteId: number | null = null;
      try {
        const deferConsolidation = willAutoReroute || rerouteDepth > 0;
        const corr = recordWrongRepoCorrection(db, {
          fromProjectKey: options.projectKey,
          toProjectKey: resolvedTarget?.projectKey ?? null,
          sourceKind: 'wrong_repo_reroute',
          sourceRef: `reroute:${params.sessionId || runId}`,
          itemId: item?.id ?? null,
          inboxEventId: options.inboxEventId ?? null,
          title: item?.title ?? runTitle,
          reason: effectiveReport.reason,
          evidenceVerified,
          pendingReroute: willAutoReroute,
          skipConsolidate: deferConsolidation,
        });
        correctionSampleId = corr.sample.id;
        consolidatedNoteId = corr.consolidatedNoteId;
        if (rerouteDepth > 0) {
          markWrongRepoSampleDisputed(
            db,
            corr.sample.id,
            `Target repo ${options.projectKey} also reported wrong repository after reroute`,
          );
        } else if (!deferConsolidation && registeredConsolidationRules.length > 0) {
          consolidatePluginLearningRules(db, registeredConsolidationRules);
        }
      } catch {
        // never fail pipeline recovery on correction loop logging
      }

      if (params.fromStage === 'forensic' && !mainSessionId) {
        mainSessionId = params.sessionId;
      }
      const settledSid = mainSessionId ?? params.sessionId;
      upsertAgentSession(db, {
        sessionId: settledSid,
        sessionRole: 'main',
        runtimePlugin: runtime.id,
        origin,
        projectKey: options.projectKey,
        cwd: workspace.repoRoot,
        worktreePath: workspace.worktreePath,
        branch: workspace.branch,
        itemId: item?.id ?? null,
        inboxEventRef: effectiveInboxEventRef,
        title: runTitle,
        status: 'wrong_repo',
        model: options.model ?? null,
        settled: true,
        turnCount: turnCounter,
        lastAssistantMessage: effectiveReport.reason,
        preRunmark: params.preRunmark ?? runCtx.preRunmark,
        runContextDir: runCtx.runContextDir,
      });
      mainSessionSettled = true;
      notifyMainSessionStarted(settledSid);

      if (workspace.managedWorktree) {
        db.prepare(
          `UPDATE managed_worktree SET status = 'ready_cleanup', updated_at = ? WHERE id = ?`,
        ).run(nowIso(), workspace.managedWorktree.id);
      }

      const harvest = await ingestSettledSessionTree(
        db,
        {
          runtimePlugin: runtime.id,
          mainSessionId: settledSid,
          childSessionIds,
          forensicSessionId,
          forensicBrief,
          commandsRan,
          detours,
          onDemandReadRuleIds: [...openedRuleIds],
          turnUsages,
          harvestSource: 'structured_schema',
        },
        {
          injectedTopicIds: runCtx.injectedTopicIds,
          triggerEvolution: false,
          runId,
        },
      );

      let emptyWorktreeCleaned = false;
      let emptyWorktreeBranchDeleted = false;
      if (workspace.worktreePath) {
        try {
          const cleanupRes = await cleanupEmptyWrongRepoWorktree(db, {
            repoRoot: workspace.repoRoot,
            worktreePath: workspace.worktreePath,
            branch: workspace.branch,
            baseSha: (params.preRunmark ?? runCtx.preRunmark)?.headSha ?? null,
            managedWorktree: workspace.managedWorktree,
            reason: `Auto-removed empty worktree after wrong_repo exit (${options.projectKey}${resolvedTarget ? ` -> ${resolvedTarget.projectKey}` : ''})`,
          });
          emptyWorktreeCleaned = cleanupRes.cleaned;
          emptyWorktreeBranchDeleted = cleanupRes.branchDeleted;
        } catch {
          // non-fatal: leave worktree intact if cleanup hits an unexpected git error
        }
      }

      const totalRuntimeTokens = turnUsages.reduce((acc, u) => acc + (u.totalTokens ?? 0), 0);
      recordAutomationStep(db, {
        runId,
        stage: 'guard',
        module: 'agent_execution',
        action: 'wrong_repo_detected',
        targetKind: item ? 'item' : 'agent_session',
        targetId: item?.id ?? settledSid,
        title: `Wrong repository detected on ${item?.id ?? options.projectKey} (${options.projectKey}${resolvedTarget ? ` -> ${resolvedTarget.projectKey}` : ''})`,
        reason: effectiveReport.reason.slice(0, 300),
        outputJson: {
          sessionId: settledSid,
          fromProjectKey: options.projectKey,
          suggestedProjectKey: effectiveReport.suggestedProjectKey,
          resolvedProjectKey: resolvedTarget?.projectKey ?? null,
          hasTargetCheckout: Boolean(resolvedTarget?.repoRoot),
          negativeSampleId: correctionSampleId,
          consolidatedNoteId,
          fromStage: params.fromStage,
          emptyWorktreeCleaned,
          emptyWorktreeBranchDeleted,
        },
        model: options.model ?? runtime.id,
        totalTokens: totalRuntimeTokens,
        status: 'warning',
      });

      if (willAutoReroute && resolvedTarget?.repoRoot) {
        if (item) {
          try {
            reassignItemProject(db, item.id, {
              fromProjectKey: options.projectKey,
              toProjectKey: resolvedTarget.projectKey,
              actor: 'ai',
              reason: effectiveReport.reason,
              recordCorrection: false,
            });
          } catch {
            // proceed with reroute even if item link update encounters an edge case
          }
        }

        recordAutomationStep(db, {
          runId,
          stage: 'dispatch',
          module: 'agent_execution',
          action: 'wrong_repo_auto_reroute',
          targetKind: item ? 'item' : 'agent_session',
          targetId: item?.id ?? settledSid,
          title: `Auto-rerouting ${item?.id ?? runTitle.slice(0, 48)} from ${options.projectKey} to ${resolvedTarget.projectKey}`,
          reason: effectiveReport.reason.slice(0, 260),
          outputJson: {
            previousSessionId: settledSid,
            fromProjectKey: options.projectKey,
            toProjectKey: resolvedTarget.projectKey,
            toRepoRoot: resolvedTarget.repoRoot,
            negativeSampleId: correctionSampleId,
            consolidatedNoteId,
          },
          status: 'ok',
        });

        finishAutomationRun(db, runId, {
          status: 'succeeded',
          dispatchedCount: 1,
          totalTokens: totalRuntimeTokens,
          summary: `Wrong repository (${options.projectKey}); auto-rerouted to ${resolvedTarget.projectKey}`,
        });
        runFinished = true;

        let inboxBoundToRerouted = false;
        const bindInboxToReroutedSession = (nextSid: string) => {
          if (!options.inboxEventId || !nextSid || inboxBoundToRerouted) return;
          try {
            updateInboxEventDispatchedSessionIfMatches(db, options.inboxEventId, {
              previousSessionId: settledSid,
              nextSessionId: nextSid,
              handlingReason: `Auto-rerouted from ${options.projectKey} to ${resolvedTarget.projectKey} (${nextSid})`,
            });
            inboxBoundToRerouted = true;
          } catch {
            // ignore if inboxEventId was an external ref rather than local event id
          }
        };

        const reroutedResult = await runAgentPipeline(db, {
          ...options,
          projectKey: resolvedTarget.projectKey,
          repoRoot: resolvedTarget.repoRoot,
          baseBranch: params.baseBranchOverride ?? null,
          rerouteDepth: rerouteDepth + 1,
          allowAutoReroute: false,
          onMainSessionStarted: (nextSid) => {
            if (correctionSampleId !== null && nextSid) {
              try {
                attachPendingRerouteSession(db, correctionSampleId, nextSid);
              } catch {
                // non-fatal
              }
            }
            bindInboxToReroutedSession(nextSid);
            options.onMainSessionStarted?.(nextSid);
          },
        });

        if (reroutedResult.sessionId) {
          bindInboxToReroutedSession(reroutedResult.sessionId);
        }

        // Only promote the initial wrong-repo sample once the target repo accepted the task.
        // If the target repo ALSO reports `wrong_repo` (ping-pong), mark the sample disputed
        // instead of emitting contradictory routing policies.
        if (correctionSampleId !== null) {
          try {
            if (reroutedResult.status === 'wrong_repo') {
              markWrongRepoSampleDisputed(
                db,
                correctionSampleId,
                `Ping-pong disputed: target ${resolvedTarget.projectKey} also reported wrong_repo`,
              );
            } else if (reroutedResult.sessionId && reroutedResult.status !== 'circuit_broken') {
              confirmWrongRepoSample(db, correctionSampleId);
              consolidateWrongRepoPolicies(db);
              if (registeredConsolidationRules.length > 0) {
                consolidatePluginLearningRules(db, registeredConsolidationRules);
              }
            }
          } catch {
            // non-fatal
          }
        }

        return {
          runId,
          status: 'rerouted',
          sessionId: reroutedResult.sessionId ?? settledSid,
          forensicSessionId,
          reviewSessionId: reroutedResult.reviewSessionId,
          archivedChildSessionIds: [
            ...archivedChildSessionIds,
            ...reroutedResult.archivedChildSessionIds,
          ],
          workspace: reroutedResult.workspace ?? workspace,
          runContextDir: reroutedResult.runContextDir ?? runCtx.runContextDir,
          forensicBrief: reroutedResult.forensicBrief ?? forensicBrief,
          editSummary: reroutedResult.editSummary ?? effectiveReport.reason,
          initialReviewVerdict: reroutedResult.initialReviewVerdict,
          finalReviewVerdict: reroutedResult.finalReviewVerdict,
          reviewFindings: reroutedResult.reviewFindings,
          commandsRan: [...commandsRan, ...reroutedResult.commandsRan],
          allVerifyPassed: reroutedResult.allVerifyPassed,
          reworkRoundsUsed: reroutedResult.reworkRoundsUsed,
          verifyRetriesUsed: reroutedResult.verifyRetriesUsed,
          commitSha: reroutedResult.commitSha,
          committedFiles: reroutedResult.committedFiles,
          harvest: reroutedResult.harvest ?? harvest,
          wrongRepository: effectiveReport,
          reroutedTo: {
            projectKey: resolvedTarget.projectKey,
            sessionId: reroutedResult.sessionId,
            status: reroutedResult.status,
            runId: reroutedResult.runId,
          },
        };
      }

      finishAutomationRun(db, runId, {
        status: 'partial',
        dispatchedCount: 1,
        totalTokens: totalRuntimeTokens,
        summary: `Wrong repository (${options.projectKey})${effectiveReport.suggestedProjectKey ? ` -> suggested ${effectiveReport.suggestedProjectKey} (not auto-rerouted)` : ''}`,
      });
      runFinished = true;

      return {
        runId,
        status: 'wrong_repo',
        sessionId: settledSid,
        forensicSessionId,
        reviewSessionId: null,
        archivedChildSessionIds,
        workspace,
        runContextDir: runCtx.runContextDir,
        forensicBrief,
        editSummary: effectiveReport.reason,
        initialReviewVerdict: null,
        finalReviewVerdict: null,
        reviewFindings: [],
        commandsRan,
        allVerifyPassed: false,
        reworkRoundsUsed: 0,
        verifyRetriesUsed: 0,
        commitSha: null,
        committedFiles: [],
        harvest,
        wrongRepository: effectiveReport,
        reroutedTo: null,
      };
    };

    const handleAlreadyHandledExit = async (params: {
      report: AlreadyHandledReport;
      sessionId: string;
      fromStage: 'forensic' | 'edit';
      preRunmark?: BuiltRunContextTree['preRunmark'];
    }): Promise<PipelineRunResult> => {
      const report: AlreadyHandledReport = {
        ...params.report,
        detected: true,
        disposition:
          params.report.disposition === 'none' ? 'already_fixed' : params.report.disposition,
        reason:
          params.report.reason ||
          editSummary ||
          forensicBrief?.hypothesis ||
          'Issue was already handled in prior work.',
      };

      const itemRefs = report.relatedItemIds.length > 0 ? report.relatedItemIds.join(', ') : '';
      const branchRefs =
        report.existingBranches.length > 0 ? report.existingBranches.join(', ') : '';
      const commitRefs =
        report.existingCommits.length > 0
          ? report.existingCommits.map((c) => c.slice(0, 10)).join(', ')
          : '';
      const refSummary = [
        itemRefs ? `关联项: ${itemRefs}` : '',
        branchRefs ? `分支: ${branchRefs}` : '',
        commitRefs ? `提交: ${commitRefs}` : '',
      ]
        .filter(Boolean)
        .join('；');

      const dispositionLabel =
        report.disposition === 'partial_fix_elsewhere'
          ? '其他分支已有前置修复，存在剩余缺口'
          : report.disposition === 'duplicate_in_progress'
            ? '已有在途修复覆盖'
            : '已修复（无需重复改码）';

      const progressNote = redactText(
        `修前核查（${dispositionLabel}）：${report.reason}${refSummary ? `（${refSummary}）` : ''}`,
      ).slice(0, 480);

      const nextStepNote = redactText(
        report.disposition === 'partial_fix_elsewhere'
          ? `未在当前基线重写历史提交；请确认是否基于 ${branchRefs || '已有修复分支'} 补齐剩余缺口。`
          : report.disposition === 'duplicate_in_progress'
            ? `合并跟踪至 ${itemRefs || branchRefs || '已有在途修复'}，避免重复开发。`
            : `核对报障版本与已有修复（${branchRefs || itemRefs || commitRefs || '最新分支'}），确认无新缺口后即可关闭。`,
      ).slice(0, 320);

      const linkedRelations: string[] = [];
      if (item) {
        for (const rawRelId of report.relatedItemIds) {
          const targetId = rawRelId.trim().toUpperCase();
          if (!targetId || targetId === item.id.toUpperCase()) continue;
          try {
            saveItemRelation(db, {
              sourceItemId: item.id,
              targetItemId: targetId,
              kind: report.disposition === 'partial_fix_elsewhere' ? 'related_to' : 'duplicate_of',
              blocking: false,
              basis: redactText(`${dispositionLabel}: ${report.reason}`).slice(0, 240),
            });
            linkedRelations.push(targetId);
          } catch {
            // ignore nonexistent or non-item references reported by the agent
          }
        }
        try {
          updateItem(
            db,
            item.id,
            {
              latestProgress: progressNote,
              nextStep: nextStepNote,
            },
            { actor: 'ai', source: 'prior_fix_check' },
          );
        } catch {
          // non-fatal
        }
      }

      if (params.fromStage === 'forensic' && !mainSessionId) {
        mainSessionId = params.sessionId;
      }
      const settledSid = mainSessionId ?? params.sessionId;
      upsertAgentSession(db, {
        sessionId: settledSid,
        sessionRole: 'main',
        runtimePlugin: runtime.id,
        origin,
        projectKey: options.projectKey,
        cwd: workspace.repoRoot,
        worktreePath: workspace.worktreePath,
        branch: workspace.branch,
        itemId: item?.id ?? null,
        inboxEventRef: effectiveInboxEventRef,
        title: runTitle,
        status: 'completed',
        model: options.model ?? null,
        settled: true,
        turnCount: turnCounter,
        lastAssistantMessage: progressNote,
        preRunmark: params.preRunmark ?? runCtx.preRunmark,
        runContextDir: runCtx.runContextDir,
        metadata: {
          alreadyHandled: report,
        },
      });
      mainSessionSettled = true;
      notifyMainSessionStarted(settledSid);

      if (workspace.managedWorktree) {
        db.prepare(
          `UPDATE managed_worktree SET status = 'ready_cleanup', updated_at = ? WHERE id = ?`,
        ).run(nowIso(), workspace.managedWorktree.id);
      }

      const harvest = await ingestSettledSessionTree(
        db,
        {
          runtimePlugin: runtime.id,
          mainSessionId: settledSid,
          childSessionIds,
          forensicSessionId,
          forensicBrief,
          commandsRan,
          detours,
          onDemandReadRuleIds: [...openedRuleIds],
          turnUsages,
          harvestSource: 'structured_schema',
        },
        {
          injectedTopicIds: runCtx.injectedTopicIds,
          triggerEvolution: false,
          runId,
        },
      );

      const totalRuntimeTokens = turnUsages.reduce((acc, u) => acc + (u.totalTokens ?? 0), 0);
      recordAutomationStep(db, {
        runId,
        stage: 'guard',
        module: 'agent_execution',
        action: 'already_handled_detected',
        targetKind: item ? 'item' : 'agent_session',
        targetId: item?.id ?? settledSid,
        title: `Stopped before editing (${report.disposition}) on ${item?.id ?? options.projectKey}`,
        reason: progressNote.slice(0, 300),
        outputJson: {
          sessionId: settledSid,
          fromStage: params.fromStage,
          disposition: report.disposition,
          relatedItemIds: report.relatedItemIds,
          linkedRelations,
          existingBranches: report.existingBranches,
          existingCommits: report.existingCommits,
        },
        model: options.model ?? runtime.id,
        totalTokens: totalRuntimeTokens,
        status: report.disposition === 'partial_fix_elsewhere' ? 'warning' : 'skipped',
      });

      finishAutomationRun(db, runId, {
        status: 'succeeded',
        dispatchedCount: 1,
        totalTokens: totalRuntimeTokens,
        summary: `Already handled (${report.disposition}): ${report.reason.slice(0, 140)}`,
      });
      runFinished = true;

      return {
        runId,
        status: 'already_handled',
        sessionId: settledSid,
        forensicSessionId,
        reviewSessionId: null,
        archivedChildSessionIds,
        workspace,
        runContextDir: runCtx.runContextDir,
        forensicBrief,
        editSummary: progressNote,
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
        alreadyHandled: report,
      };
    };

    const maybeArchiveChildSession = async (
      targetRuntime: AgentRuntimePlugin,
      targetPluginId: string,
      targetCtx: ReturnType<typeof createRuntimeContext>,
      childId: string,
    ) => {
      if (
        !targetRuntime.capabilities.archiveQuotaRelease ||
        !targetRuntime.archiveSession ||
        archivedChildSessionIds.includes(childId)
      ) {
        return;
      }
      const archived = await withPluginBoundary<boolean>({
        pluginId: targetPluginId,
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

    const effectiveInboxEventRef = options.inboxEventRef ?? options.inboxEventId ?? null;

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
      let earlyStartedSid: string | null = null;
      try {
        const res = await params.stageRuntime.executeStage<TPayload>(
          {
            runId,
            stage: params.stage,
            itemId: item?.id ?? null,
            projectKey: options.projectKey,
            cwd: workspace.cwd,
            baseBranch: effectiveBaseBranch,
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
              if (!earlyStartedSid && ev.kind === 'status' && typeof ev.text === 'string') {
                const match = /^Started\s+\S+\s+session\s+(\S+)/i.exec(ev.text.trim());
                if (match?.[1]) {
                  earlyStartedSid = match[1];
                  const isMainStage =
                    params.stage === 'edit' ||
                    (params.stage === 'forensic' && workspace.downgradedReadOnly);
                  if (isMainStage) {
                    mainSessionId = earlyStartedSid;
                    upsertAgentSession(db, {
                      sessionId: earlyStartedSid,
                      sessionRole: 'main',
                      runtimePlugin: params.stageRuntime.id,
                      origin,
                      projectKey: options.projectKey,
                      cwd: workspace.repoRoot,
                      worktreePath: workspace.worktreePath,
                      branch: workspace.branch,
                      itemId: item?.id ?? null,
                      inboxEventRef: effectiveInboxEventRef,
                      title: runTitle,
                      status: 'running',
                      model: params.modelOverride ?? options.model ?? null,
                      settled: false,
                      turnCount: Math.max(1, turnCounter + 1),
                      lastUserMessage: options.rawPrompt ?? runTitle,
                      preRunmark: runCtx.preRunmark,
                      runContextDir: runCtx.runContextDir,
                    });
                    linkRunContextToSession(db, {
                      sessionId: earlyStartedSid,
                      runContextDir: runCtx.runContextDir,
                      preRunmark: runCtx.preRunmark,
                      homeDir: options.homeDir,
                      env: options.env,
                    });
                    if (item) {
                      linkAgentSessionToItem(db, earlyStartedSid, item.id);
                    }
                    if (workspace.managedWorktree) {
                      const now = nowIso();
                      db.prepare(
                        'UPDATE managed_worktree SET session_id = ?, updated_at = ? WHERE id = ?',
                      ).run(earlyStartedSid, now, workspace.managedWorktree.id);
                      workspace.managedWorktree = {
                        ...workspace.managedWorktree,
                        sessionId: earlyStartedSid,
                        updatedAt: now,
                      };
                    }
                    notifyMainSessionStarted(earlyStartedSid);
                  } else {
                    upsertAgentSession(db, {
                      sessionId: earlyStartedSid,
                      ...(mainSessionId ? { parentSessionId: mainSessionId } : {}),
                      sessionRole: params.stage === 'forensic' ? 'forensic' : 'review',
                      runtimePlugin: params.stageRuntime.id,
                      origin,
                      projectKey: options.projectKey,
                      cwd: workspace.repoRoot,
                      worktreePath: workspace.worktreePath,
                      branch: workspace.branch,
                      itemId: item?.id ?? null,
                      title: `[${params.stage === 'forensic' ? 'Forensic' : 'Review'}] ${runTitle}`,
                      status: 'running',
                      model:
                        params.modelOverride ??
                        (params.stage === 'review' ? null : options.model ?? null),
                      settled: false,
                      ephemeralReadonly: true,
                      turnCount: 1,
                      preRunmark: runCtx.preRunmark,
                      runContextDir: runCtx.runContextDir,
                    });
                  }
                }
              }
              options.onStreamEvent?.({ ...ev, stage: params.stage });
            },
          },
          params.stageCtx,
        );
        turnCounter += 1;
        turnUsages.push({
          turnNumber: turnCounter,
          model:
            params.modelOverride ?? (params.stage === 'review' ? null : options.model ?? null),
          promptTokens: res.usage.promptTokens,
          completionTokens: res.usage.completionTokens,
          cachedTokens: res.usage.cachedTokens,
          totalTokens: res.usage.promptTokens + res.usage.completionTokens,
          estimated: res.usage.estimated,
        });
        return res;
      } catch (stageErr) {
        if (earlyStartedSid && earlyStartedSid !== mainSessionId) {
          if (!childSessionIds.includes(earlyStartedSid)) {
            childSessionIds.push(earlyStartedSid);
          }
          if (params.stage === 'review') {
            reviewSessionId = earlyStartedSid;
          } else if (params.stage === 'forensic') {
            forensicSessionId = earlyStartedSid;
          }
          try {
            updateAgentSessionStatus(db, earlyStartedSid, {
              status: 'failed',
              settled: true,
              lastAssistantMessage: redactText(
                stageErr instanceof Error ? stageErr.message : String(stageErr),
              ).slice(0, 600),
            });
          } catch {
            // non-fatal
          }
        }
        throw stageErr;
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
        inlineContext: runCtx.inlineContextBlock,
        stage: 'forensic',
        runContextDir: runCtx.runContextDir,
        locale: promptLocale,
      });
      const preForensicRunmark = captureWorkspaceRunmark(workspace.cwd);
      let forensicRes: StageExecutionResult<ForensicStagePayload> | undefined;
      let forensicErr: unknown = null;
      try {
        forensicRes = await runSingleStage<ForensicStagePayload>({
          stageRuntime: runtime,
          stageCtx: runtimeCtx,
          stage: 'forensic',
          readOnly: true,
          schema: FORENSIC_STAGE_SCHEMA,
          prompt: forensicPrompt,
          modelOverride: options.model,
        });
      } catch (err) {
        forensicErr = err;
      }
      const postForensicRunmark = captureWorkspaceRunmark(workspace.cwd);
      const forensicMutation = detectReadOnlyWorkspaceMutation(
        preForensicRunmark,
        postForensicRunmark,
      );
      if (forensicMutation.violated) {
        const failedForensicId = forensicRes?.externalSessionId ?? forensicSessionId;
        recordAutomationStep(db, {
          runId,
          stage: 'guard',
          module: 'agent_execution',
          action: 'forensic_readonly_violation',
          targetKind: item ? 'item' : 'agent_session',
          targetId: item?.id ?? failedForensicId ?? options.projectKey,
          title: `Read-only forensic stage mutated workspace (${runtime.id})`,
          reason: forensicMutation.summary,
          outputJson: {
            runtimeId: runtime.id,
            forensicSessionId: failedForensicId,
            enforcesReadOnlySandbox: runtime.capabilities.enforcesReadOnlySandbox,
            headChanged: forensicMutation.headChanged,
            branchChanged: forensicMutation.branchChanged,
            preHeadSha: preForensicRunmark.headSha,
            postHeadSha: postForensicRunmark.headSha,
            mutatedFiles: forensicMutation.mutatedFiles,
          },
          status: 'failed',
        });
        if (failedForensicId) {
          await maybeArchiveChildSession(runtime, effectivePluginId, runtimeCtx, failedForensicId);
        }
        throw new ValidationError(
          `Read-only forensic stage (${runtime.id}) violated read-only invariant and mutated workspace (${forensicMutation.summary}); aborted to protect workspace integrity.`,
        );
      }
      if (forensicErr !== null) {
        throw forensicErr;
      }
      const forensicResult = forensicRes!;
      forensicSessionId = forensicResult.externalSessionId;

      const parsedForensic = validateForensicPayload(
        forensicResult.structured,
        forensicResult.rawLastMessage,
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
      } else if (forensicResult.rawLastMessage.trim()) {
        forensicBrief = {
          hypothesis: forensicResult.rawLastMessage.trim().slice(0, 600),
          keyEvidence: [],
          suspectFiles: [],
          logSources: [],
        };
      }

      if (parsedForensic?.wrongRepository?.detected) {
        await maybeArchiveChildSession(runtime, effectivePluginId, runtimeCtx, forensicSessionId);
        return handleWrongRepositoryExit({
          report: parsedForensic.wrongRepository,
          sessionId: forensicSessionId,
          fromStage: 'forensic',
        });
      }

      if (parsedForensic?.alreadyHandled?.detected) {
        await maybeArchiveChildSession(runtime, effectivePluginId, runtimeCtx, forensicSessionId);
        return handleAlreadyHandledExit({
          report: parsedForensic.alreadyHandled,
          sessionId: forensicSessionId,
          fromStage: 'forensic',
        });
      }

      if (learningPolicies.length > 0) {
        const forensicHeal = await evaluateLearningPoliciesForStage({
          stage: 'forensic',
          sessionId: forensicSessionId,
          summary: forensicBrief?.hypothesis ?? '',
          rawLastMessage: forensicResult.rawLastMessage,
          changedFiles: [],
          wrongRepository: parsedForensic?.wrongRepository ?? null,
          reviewVerdict: null,
          reviewFindings: [],
        });
        if (forensicHeal?.kind === 'reroute_project') {
          await maybeArchiveChildSession(runtime, effectivePluginId, runtimeCtx, forensicSessionId);
          return handleWrongRepositoryExit({
            report: {
              detected: true,
              suggestedProjectKey: forensicHeal.targetProjectKey,
              reason: forensicHeal.reason,
            },
            sessionId: forensicSessionId,
            fromStage: 'forensic',
            baseBranchOverride: forensicHeal.baseBranch ?? null,
            autoRedispatchOverride: forensicHeal.autoRedispatch,
            evidenceVerifiedOverride: forensicHeal.evidenceVerified === true,
          });
        }
        if (forensicHeal?.kind === 'mark_item_blocked' && item) {
          try {
            updateItem(
              db,
              item.id,
              { blockedReason: forensicHeal.blockedReason },
              { actor: 'ai', source: 'learning_policy' },
            );
          } catch {
            // non-fatal
          }
          enqueueOutboxSafe(db, {
            dedupKey: `pipeline_blocked:${item.id}:${forensicSessionId}`,
            tier: 'L2',
            category: 'approval_request',
            title: `${item.id} 需要人工拍板（已标记阻塞）`,
            body: `${item.title}\n原因：${forensicHeal.blockedReason}`,
            drilldownRef: `item:${item.id}`,
            itemId: item.id,
            sessionId: forensicSessionId,
            projectKey: options.projectKey,
            topicFingerprint: `pipeline_blocked:${item.id}`,
          });
        }
      }

      if (workspace.downgradedReadOnly) {
        // Read-only downgraded run ends cleanly after forensic diagnosis
        mainSessionId = forensicResult.externalSessionId;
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
          inboxEventRef: effectiveInboxEventRef,
          title: runTitle,
          status: 'completed',
          model: options.model ?? null,
          settled: true,
          turnCount: turnCounter,
          lastAssistantMessage: forensicBrief?.hypothesis ?? forensicResult.rawLastMessage,
          preRunmark: runCtx.preRunmark,
          runContextDir: runCtx.runContextDir,
        });
        mainSessionSettled = true;
        notifyMainSessionStarted(mainSessionId);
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
        runFinished = true;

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
      await maybeArchiveChildSession(runtime, effectivePluginId, runtimeCtx, forensicSessionId);
    }

    // ========================================================================
    // Stage 2: Primary Edit Stage
    // ========================================================================
    const editPrompt = buildStagePrompt({
      baseMission: runCtx.missionPrompt,
      inlineContext: runCtx.inlineContextBlock,
      stage: 'edit',
      runContextDir: runCtx.runContextDir,
      hostManagesReview: shouldRunReview,
      forensicBrief,
      locale: promptLocale,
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
    let effectivePreRunmark = runCtx.preRunmark;
    const effectiveWorktreePath =
      editRes.worktreePathOverride !== undefined
        ? editRes.worktreePathOverride
        : workspace.worktreePath;
    if (effectiveWorktreePath) {
      const resolvedWt = resolve(effectiveWorktreePath);
      workspace.worktreePath = resolvedWt;
      workspace.cwd = resolvedWt;
      if (
        runtime.capabilities.managesOwnWorktree &&
        resolvedWt !== resolve(workspace.repoRoot) &&
        existsSync(resolvedWt)
      ) {
        const rebased = rebaseRunmarkForExternalWorktree(resolvedWt, runCtx.preRunmark, {
          expectedBaseBranch: effectiveBaseBranch,
          expectedBaseSha: expectedExternalBaseSha,
          fallbackBaseBranch: editRes.effectiveBaseBranch ?? null,
          repoRoot: workspace.repoRoot,
        });
        workspace.branch = rebased.branch;
        effectivePreRunmark = rebased.preRunmark;
      }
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
        editWrongRepo = parsed.wrongRepository ?? null;
        editAlreadyHandled = parsed.alreadyHandled ?? null;
      } else if (rawText.trim()) {
        editSummary = rawText.trim().slice(0, 400);
        editWrongRepo = null;
        editAlreadyHandled = null;
      }
    };
    consumeEditOutput(editRes.structured, editRes.rawLastMessage);

    const maybeExitWrongRepoAfterEdit = async (): Promise<PipelineRunResult | null> => {
      if (!editWrongRepo?.detected || !mainSessionId) return null;
      const latestDiff = getCleanWorkspaceDiff(db, mainSessionId, { securityPolicy });
      if (latestDiff.changedFiles.length > 0) return null;
      return handleWrongRepositoryExit({
        report: editWrongRepo,
        sessionId: mainSessionId,
        fromStage: 'edit',
        preRunmark: effectivePreRunmark,
      });
    };

    const maybeExitAlreadyHandledAfterEdit = async (): Promise<PipelineRunResult | null> => {
      if (!editAlreadyHandled?.detected || !mainSessionId) return null;
      const latestDiff = getCleanWorkspaceDiff(db, mainSessionId, { securityPolicy });
      if (latestDiff.changedFiles.length > 0) return null;
      return handleAlreadyHandledExit({
        report: editAlreadyHandled,
        sessionId: mainSessionId,
        fromStage: 'edit',
        preRunmark: effectivePreRunmark,
      });
    };

    // The edit stage may have run to completion after the user pressed Stop (the child process is
    // only reaped asynchronously). Re-asserting `status: 'running'` here would silently undo the
    // user's `stopped`, so bail out before any further state write.
    if (options.abortSignal?.aborted) {
      throw new Error('Session was stopped by user during the edit stage');
    }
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
      inboxEventRef: effectiveInboxEventRef,
      title: runTitle,
      status: 'running',
      model: options.model ?? null,
      settled: false,
      turnCount: turnCounter,
      lastAssistantMessage: editSummary,
      preRunmark: effectivePreRunmark,
      runContextDir: runCtx.runContextDir,
    });
    linkRunContextToSession(db, {
      sessionId: mainSessionId,
      runContextDir: runCtx.runContextDir,
      preRunmark: effectivePreRunmark,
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
    notifyMainSessionStarted(mainSessionId);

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

    const initialWrongRepoExit = await maybeExitWrongRepoAfterEdit();
    if (initialWrongRepoExit) {
      return initialWrongRepoExit;
    }

    const initialAlreadyHandledExit = await maybeExitAlreadyHandledAfterEdit();
    if (initialAlreadyHandledExit) {
      return initialAlreadyHandledExit;
    }

    const preCheckDiff = getCleanWorkspaceDiff(db, mainSessionId, { securityPolicy });

    if (learningPolicies.length > 0) {
      const editHeal = await evaluateLearningPoliciesForStage({
        stage: 'edit',
        sessionId: mainSessionId,
        summary: editSummary ?? '',
        rawLastMessage: editRes.rawLastMessage,
        changedFiles: preCheckDiff.changedFiles,
        wrongRepository: editWrongRepo,
        reviewVerdict: null,
        reviewFindings: [],
      });
      if (editHeal?.kind === 'reroute_project' && preCheckDiff.changedFiles.length === 0) {
        return handleWrongRepositoryExit({
          report: {
            detected: true,
            suggestedProjectKey: editHeal.targetProjectKey,
            reason: editHeal.reason,
          },
          sessionId: mainSessionId,
          fromStage: 'edit',
          preRunmark: effectivePreRunmark,
          baseBranchOverride: editHeal.baseBranch ?? null,
          autoRedispatchOverride: editHeal.autoRedispatch,
          evidenceVerifiedOverride: editHeal.evidenceVerified === true,
        });
      }
      if (editHeal?.kind === 'retry_with_directive' && runtime.capabilities.supportsResume) {
        const healRetryRes = await runSingleStage<EditStagePayload>({
          stageRuntime: runtime,
          stageCtx: runtimeCtx,
          stage: 'edit',
          readOnly: false,
          schema: EDIT_STAGE_SCHEMA,
          prompt: [
            '## Plugin Self-Heal Directive — Resume & Adjust',
            editHeal.directive,
            '',
            'Apply the required adjustment cleanly and return the updated structured JSON output.',
          ].join('\n'),
          resumeSessionId: mainSessionId,
          modelOverride: options.model,
        });
        consumeEditOutput(healRetryRes.structured, healRetryRes.rawLastMessage);
        const retryWrongRepoExit = await maybeExitWrongRepoAfterEdit();
        if (retryWrongRepoExit) {
          return retryWrongRepoExit;
        }
        const retryAlreadyHandledExit = await maybeExitAlreadyHandledAfterEdit();
        if (retryAlreadyHandledExit) {
          return retryAlreadyHandledExit;
        }
      } else if (editHeal?.kind === 'mark_item_blocked' && item) {
        try {
          updateItem(
            db,
            item.id,
            { blockedReason: editHeal.blockedReason },
            { actor: 'ai', source: 'learning_policy' },
          );
        } catch {
          // non-fatal
        }
        enqueueOutboxSafe(db, {
          dedupKey: `pipeline_blocked:${item.id}:${mainSessionId}:edit`,
          tier: 'L2',
          category: 'approval_request',
          title: `${item.id} 编辑阶段阻塞，需人工确认`,
          body: `${item.title}\n原因：${editHeal.blockedReason}`,
          drilldownRef: `item:${item.id}`,
          itemId: item.id,
          sessionId: mainSessionId,
          projectKey: options.projectKey,
          topicFingerprint: `pipeline_blocked:${item.id}`,
        });
      }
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
      const verifyWrongRepoExit = await maybeExitWrongRepoAfterEdit();
      if (verifyWrongRepoExit) {
        return verifyWrongRepoExit;
      }
      const verifyAlreadyHandledExit = await maybeExitAlreadyHandledAfterEdit();
      if (verifyAlreadyHandledExit) {
        return verifyAlreadyHandledExit;
      }

      invalidateStaleVerificationsOnEdit(db, {
        ...(item ? { itemId: item.id } : {}),
        workspaceDir: workspace.cwd,
      });
      verifyPass = await runHostVerificationPass(`retry-${verifyRetriesUsed}`);
    }

    // ========================================================================
    // Stage 4: Optional Independent Adversarial Review (`review?`) + Rework Loop
    // ========================================================================
    let reviewMutatedWorkspace = false;

    const executeReviewRound = async (
      isReworkVerification: boolean,
    ): Promise<ReviewStagePayload> => {
      const cleanDiff = getCleanWorkspaceDiff(db, mainSessionId!, { securityPolicy });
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
        inlineContext: runCtx.inlineContextBlock,
        stage: 'review',
        runContextDir: runCtx.runContextDir,
        workspaceCwd: workspace.cwd,
        branch: workspace.branch,
        locale: promptLocale,
        extraDirective: isReworkVerification
          ? 'Verify that all previous `must_fix` findings have been resolved cleanly without introducing regressions.'
          : undefined,
      });

      const preReviewRunmark = captureWorkspaceRunmark(workspace.cwd);
      let revRes: StageExecutionResult<ReviewStagePayload> | undefined;
      let revErr: unknown = null;
      try {
        revRes = await runSingleStage<ReviewStagePayload>({
          stageRuntime: reviewRuntime,
          stageCtx: reviewRuntimeCtx,
          stage: 'review',
          readOnly: true,
          schema: REVIEW_STAGE_SCHEMA,
          prompt: reviewPrompt,
          modelOverride: options.reviewModel ?? undefined,
        });
      } catch (err) {
        revErr = err;
      }

      const postReviewRunmark = captureWorkspaceRunmark(workspace.cwd);
      const reviewMutation = detectReadOnlyWorkspaceMutation(preReviewRunmark, postReviewRunmark);

      if (revRes) {
        reviewSessionId = revRes.externalSessionId;
        if (
          reviewSessionId &&
          reviewSessionId !== mainSessionId &&
          !childSessionIds.includes(reviewSessionId)
        ) {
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
            status: reviewMutation.violated ? 'failed' : 'completed',
            model: options.reviewModel ?? null,
            settled: true,
            ephemeralReadonly: true,
            turnCount: 1,
            lastAssistantMessage: revRes.rawLastMessage.slice(0, 600),
          });
        }

        await maybeArchiveChildSession(
          reviewRuntime,
          effectiveReviewPluginId,
          reviewRuntimeCtx,
          revRes.externalSessionId,
        );
      } else if (reviewSessionId && reviewSessionId !== mainSessionId) {
        await maybeArchiveChildSession(
          reviewRuntime,
          effectiveReviewPluginId,
          reviewRuntimeCtx,
          reviewSessionId,
        );
      }

      if (reviewMutation.violated) {
        reviewMutatedWorkspace = true;
        invalidateStaleVerificationsOnEdit(db, {
          ...(item ? { itemId: item.id } : {}),
          workspaceDir: workspace.cwd,
        });
        recordAutomationStep(db, {
          runId,
          stage: 'guard',
          module: 'agent_execution',
          action: 'review_readonly_violation',
          targetKind: item ? 'item' : 'agent_session',
          targetId: item?.id ?? mainSessionId!,
          title: `Read-only review stage mutated workspace (${reviewRuntime.id})`,
          reason: reviewMutation.summary,
          outputJson: {
            reviewRuntimeId: reviewRuntime.id,
            reviewSessionId,
            enforcesReadOnlySandbox: reviewRuntime.capabilities.enforcesReadOnlySandbox,
            headChanged: reviewMutation.headChanged,
            branchChanged: reviewMutation.branchChanged,
            preHeadSha: preReviewRunmark.headSha,
            postHeadSha: postReviewRunmark.headSha,
            mutatedFiles: reviewMutation.mutatedFiles,
          },
          status: 'failed',
        });
        return {
          verdict: 'block',
          summary: `Read-only review stage (${reviewRuntime.id}) violated read-only constraint and mutated workspace (${reviewMutation.summary}); verification invalidated and auto-commit blocked.`,
          findings: [
            {
              severity: 'must_fix' as const,
              file: reviewMutation.mutatedFiles[0] ?? '.git/HEAD',
              summary: `Review runtime '${reviewRuntime.id}' (enforcesReadOnlySandbox=${String(reviewRuntime.capabilities.enforcesReadOnlySandbox)}) modified workspace during read-only review (${reviewMutation.summary}). Prior verification was invalidated and auto-commit blocked.`,
            },
          ],
          openedRuleIds: [],
        };
      }

      if (revErr !== null) {
        const msg = redactText(revErr instanceof Error ? revErr.message : String(revErr)).slice(0, 320);
        recordAutomationStep(db, {
          runId,
          stage: 'guard',
          module: 'agent_execution',
          action: 'review_stage_failed',
          targetKind: item ? 'item' : 'agent_session',
          targetId: item?.id ?? mainSessionId!,
          title: `Independent review unavailable (${reviewRuntime.id})`,
          reason: msg,
          status: 'warning',
        });
        return {
          verdict: 'skipped_fallback',
          summary: `Independent review unavailable: ${msg}`,
          findings: [],
          openedRuleIds: [],
        };
      }

      const parsed = validateReviewPayload(revRes!.structured, revRes!.rawLastMessage);
      if (parsed) {
        for (const rid of parsed.openedRuleIds) openedRuleIds.add(rid);
        return parsed;
      }
      return {
        verdict: 'skipped_fallback',
        summary: revRes!.rawLastMessage.trim().slice(0, 360) || 'Review completed without structured payload',
        findings: [],
        openedRuleIds: [],
      };
    };

    if (shouldRunReview && verifyPass.allPassed) {
      const preReviewDiff = getCleanWorkspaceDiff(db, mainSessionId, { securityPolicy });
      if (
        preReviewDiff.tripwireClean &&
        preReviewDiff.changedFiles.length === 0 &&
        !preReviewDiff.diffText.trim()
      ) {
        recordAutomationStep(db, {
          runId,
          stage: 'guard',
          module: 'agent_execution',
          action: 'review_skipped_no_edits',
          targetKind: item ? 'item' : 'agent_session',
          targetId: item?.id ?? mainSessionId,
          title: `Skipped independent review: no file modifications (${runtime.id})`,
          reason: 'Edit stage produced zero changed files; left reviewVerdict unset instead of synthetic PASS.',
          status: 'skipped',
        });
      } else {
      let currentReview = await executeReviewRound(false);
      initialReviewVerdict = currentReview.verdict;
      finalReviewVerdict = currentReview.verdict;
      const initialBlockingFindings = currentReview.findings;
      reviewFindings = reviewFindingsToEntries(currentReview.findings, false);

      while (
        currentReview.verdict === 'block' &&
        !reviewMutatedWorkspace &&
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
          if (registeredConsolidationRules.length > 0) {
            consolidatePluginLearningRules(db, registeredConsolidationRules);
          }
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
        const reworkWrongRepoExit = await maybeExitWrongRepoAfterEdit();
        if (reworkWrongRepoExit) {
          return reworkWrongRepoExit;
        }
        const reworkAlreadyHandledExit = await maybeExitAlreadyHandledAfterEdit();
        if (reworkAlreadyHandledExit) {
          return reworkAlreadyHandledExit;
        }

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
      if (runtime.capabilities.externalSessionSync && typeof runtime.sendMessage === 'function') {
        const noticeText = formatReviewOutcomeNotice({
          verdict: currentReview.verdict,
          summary: currentReview.summary,
          findings: currentReview.findings,
          reviewRuntimeId: reviewRuntime.id,
          reworkRoundsUsed,
          verifyPassed: verifyPass.allPassed,
          reviewArchived: Boolean(
            reviewSessionId && archivedChildSessionIds.includes(reviewSessionId),
          ),
        });
        const forwarded = await withPluginBoundary<boolean>({
          pluginId: effectivePluginId,
          hookName: `agentRuntime(${runtime.id}).sendMessage`,
          timeoutMs: 20_000,
          fallback: false,
          db,
          runId,
          targetKind: 'agent_session',
          targetId: mainSessionId,
          fn: async () => {
            await runtime.sendMessage!(mainSessionId!, noticeText, runtimeCtx);
            return true;
          },
        });
        recordAutomationStep(db, {
          runId,
          stage: 'guard',
          module: 'agent_execution',
          action: forwarded ? 'review_result_forwarded' : 'review_result_forward_failed',
          targetKind: 'agent_session',
          targetId: mainSessionId,
          title: forwarded
            ? `Forwarded review outcome (${currentReview.verdict}) to main session`
            : `Failed to forward review outcome (${currentReview.verdict}) to main session`,
          reason: currentReview.summary.slice(0, 240) || currentReview.verdict,
          status: forwarded ? 'ok' : 'warning',
        });
      }

      if (learningPolicies.length > 0) {
        const postRevDiff = getCleanWorkspaceDiff(db, mainSessionId, { securityPolicy });
        const postRevHeal = await evaluateLearningPoliciesForStage({
          stage: 'post_review',
          sessionId: mainSessionId,
          summary: editSummary ?? '',
          rawLastMessage: currentReview.summary,
          changedFiles: postRevDiff.changedFiles,
          wrongRepository: editWrongRepo,
          reviewVerdict: finalReviewVerdict,
          reviewFindings,
        });
        if (postRevHeal?.kind === 'mark_item_blocked' && item) {
          try {
            updateItem(
              db,
              item.id,
              { blockedReason: postRevHeal.blockedReason },
              { actor: 'ai', source: 'learning_policy' },
            );
          } catch {
            // non-fatal
          }
          enqueueOutboxSafe(db, {
            dedupKey: `pipeline_blocked:${item.id}:${mainSessionId}:post_review`,
            tier: 'L2',
            category: 'approval_request',
            title: `${item.id} 审查阶段阻塞，需人工介入`,
            body: `${item.title}\n原因：${postRevHeal.blockedReason}`,
            drilldownRef: `item:${item.id}`,
            itemId: item.id,
            sessionId: mainSessionId,
            projectKey: options.projectKey,
            topicFingerprint: `pipeline_blocked:${item.id}`,
          });
        }
      }
      }
    }

    // ========================================================================
    // Stage 5: Host-Owned Clean Git Commit (`host_clean_commit`)
    // ========================================================================
    // A user-initiated stop must never be followed by a commit: `/sessions/:id/stop` aborts
    // `options.abortSignal`, and without this guard the child may already have exited by the time
    // we reach stage 5, so the pipeline would still commit its edits after the user said stop.
    if (options.abortSignal?.aborted) {
      throw new Error('Session was stopped by user before host commit; no changes were committed');
    }
    let commitSha: string | null = null;
    let committedFiles: string[] = [];

    // Gate #2 (Post-review / Pre-Stage-5 Architecture Gate):
    // Evaluates against the final workspace (compatible with `rebaseRunmarkForExternalWorktree`).
    // In `enforce` mode, unfulfilled or stale contracts skip Stage 5 auto-commit, keep worktree
    // edits intact, and settle cleanly as `architecture_blocked`.
    const postExecArch =
      item &&
      tableExists(db, 'item_arch_contract') &&
      computeItemArchContractDigest(db, item.id, options.projectKey)
        ? evaluateItemArchitectureGate(db, item.id, {
            projectKey: options.projectKey,
            workspaceDir: workspace.cwd,
            sessionId: mainSessionId,
            selectedRuntimeCapabilities: shouldRunReview
              ? {
                  id: reviewRuntime.id,
                  enforcesReadOnlySandbox: reviewRuntime.capabilities.enforcesReadOnlySandbox,
                }
              : null,
          })
        : null;
    const archGateBlocked = Boolean(
      postExecArch && postExecArch.mode === 'enforce' && !postExecArch.canReleaseGate,
    );

    if (
      autoCommitMode === 'on_pass' &&
      verifyPass.allPassed &&
      !reviewMutatedWorkspace &&
      finalReviewVerdict !== 'block' &&
      !archGateBlocked
    ) {
      const preCommitDiff = getCleanWorkspaceDiff(db, mainSessionId, { securityPolicy });
      if (preCommitDiff.tripwireClean && preCommitDiff.changedFiles.length > 0) {
        const defaultMsg = item
          ? `${item.id}: ${item.title.slice(0, 64)}`
          : `navmark: ${(editSummary || runTitle).slice(0, 64)}`;
        try {
          const committed = commitCleanSessionChanges(db, mainSessionId, {
            message: options.commitMessage?.trim() || defaultMsg,
            securityPolicy,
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
        : archGateBlocked
          ? 'architecture_blocked'
          : 'succeeded';

    updateAgentSessionStatus(db, mainSessionId, {
      status: pipelineStatus === 'succeeded' ? 'completed' : pipelineStatus,
      settled: true,
      lastAssistantMessage: editSummary,
    });
    if (archGateBlocked) {
      db.prepare('UPDATE agent_session SET archive_blocked = 1 WHERE session_id = ?').run(
        mainSessionId,
      );
    }
    mainSessionSettled = true;

    const targetLabel = item ? `${item.id} ${item.title}` : options.projectKey;
    const drilldownRef = item ? `item:${item.id}` : `session:${mainSessionId}`;
    if (pipelineStatus === 'verify_failed') {
      enqueueOutboxSafe(db, {
        dedupKey: `pipeline_verify_failed:${mainSessionId}`,
        tier: 'L2',
        category: 'patrol_alert',
        title: `${item ? item.id : options.projectKey} 自动验证未通过`,
        body: `${targetLabel}\n${verifyPass.failureReport.slice(0, 320)}`,
        drilldownRef,
        itemId: item?.id ?? null,
        sessionId: mainSessionId,
        projectKey: options.projectKey,
        topicFingerprint: `pipeline_verify_failed:${item?.id ?? options.projectKey}`,
      });
    } else if (pipelineStatus === 'review_blocked') {
      const blockingReasons = reviewFindings
        .filter((f) => f.severity === 'must_fix' && !f.fixedInRework)
        .map((f) => `${f.file ? `${f.file}: ` : ''}${f.summary}`)
        .slice(0, 2)
        .join('；');
      enqueueOutboxSafe(db, {
        dedupKey: `pipeline_review_blocked:${mainSessionId}`,
        tier: 'L2',
        category: 'decision_fork',
        title: `${item ? item.id : options.projectKey} 对抗审查未放行，需拍板`,
        body: `${targetLabel}\n${blockingReasons || editSummary || '审查拦截，请人工复核'}`,
        drilldownRef,
        itemId: item?.id ?? null,
        sessionId: mainSessionId,
        projectKey: options.projectKey,
        topicFingerprint: `pipeline_review_blocked:${item?.id ?? options.projectKey}`,
      });
    } else if (pipelineStatus === 'architecture_blocked' && item && postExecArch) {
      enqueueOutboxSafe(db, {
        dedupKey: `arch_decision:${item.id}:rev${postExecArch.revision}:${mainSessionId}`,
        tier: 'L2',
        category: 'decision_fork',
        title: `${item.id} 架构约束未放行，已暂停自动提交`,
        body: `${targetLabel}\n${postExecArch.compact.topIssue ?? postExecArch.staleReason ?? '存在未满足的架构护栏或待拍板项'}`,
        drilldownRef: `arch:${item.id}`,
        itemId: item.id,
        sessionId: mainSessionId,
        projectKey: options.projectKey,
        topicFingerprint: `arch_decision:${item.id}`,
      });
    } else if (pipelineStatus === 'succeeded' && item) {
      enqueueOutboxSafe(db, {
        dedupKey: `pipeline_succeeded:${mainSessionId}`,
        tier: 'L1',
        category: 'delivery_ready',
        title: `${item.id} 自动流水线已完成`,
        body: `${item.title}\n${(editSummary ?? '已完成修改并通过本地验证').slice(0, 360)}`,
        drilldownRef,
        itemId: item.id,
        sessionId: mainSessionId,
        projectKey: options.projectKey,
        topicFingerprint: `pipeline_succeeded:${item.id}`,
      });
    }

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
    runFinished = true;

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
      allVerifyPassed: verifyPass.allPassed && !reviewMutatedWorkspace,
      reworkRoundsUsed,
      verifyRetriesUsed,
      commitSha,
      committedFiles,
      harvest,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const redactedMsg = redactText(msg).slice(0, 320);
    if (mainSessionId && !mainSessionSettled) {
      try {
        // A user stop already wrote `stopped`; do not overwrite it with `failed`.
        const current = getAgentSession(db, mainSessionId);
        if (current?.status !== 'stopped') {
          updateAgentSessionStatus(db, mainSessionId, {
            status: 'failed',
            settled: true,
            lastAssistantMessage: redactedMsg,
          });
        }
        mainSessionSettled = true;
      } catch {
        // ignore session settle error
      }
    }
    if (!runFinished) {
      try {
        recordAutomationStep(db, {
          runId,
          stage: 'dispatch',
          module: 'agent_execution',
          action: 'pipeline_failed',
          targetKind: options.itemId ? 'item' : options.inboxEventId ? 'inbox_event' : 'agent_runtime',
          targetId: options.itemId ?? options.inboxEventId ?? runtime.id,
          title: `Pipeline failed (${runtime.id})${options.itemId ? ` on ${options.itemId}` : ''}`,
          reason: redactedMsg,
          outputJson: {
            itemId: options.itemId ?? null,
            inboxEventId: options.inboxEventId ?? null,
            runtimeId: runtime.id,
          },
          status: 'failed',
        });
      } catch {
        // keep original error propagation intact
      }
      finishAutomationRun(db, runId, {
        status: 'failed',
        errorText: msg,
        summary: `Pipeline failed: ${msg.slice(0, 200)}`,
      });
      runFinished = true;
    }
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

  const resolvedEntry = input.runtime
    ? {
        pluginId:
          registry.findAgentRuntime(input.runtime.id)?.pluginId ?? input.runtime.id,
        adapter: input.runtime,
      }
    : (input.runtimeId ? registry.findAgentRuntime(input.runtimeId) : null) ??
      registry.getAgentRuntimes()[0] ??
      null;
  if (!resolvedEntry) {
    throw new ValidationError(
      input.runtimeId
        ? `AgentRuntimePlugin '${input.runtimeId}' is not registered`
        : 'No AgentRuntimePlugin is registered',
    );
  }
  const resolvedRuntime = resolvedEntry.adapter;
  const resolvedReviewPluginId = input.reviewRuntime
    ? registry.findAgentRuntime(input.reviewRuntime.id)?.pluginId ?? input.reviewRuntime.id
    : undefined;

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
    pluginId: resolvedEntry.pluginId,
    reviewRuntime: input.reviewRuntime,
    ...(resolvedReviewPluginId ? { reviewPluginId: resolvedReviewPluginId } : {}),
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
  if (pipeline.status === 'dedup_skipped' && pipeline.dedupMatch) {
    const match = pipeline.dedupMatch;
    finalEvent = updateInboxEventStatus(db, existingEvent.id, {
      handlingStatus: 'processed',
      handlingSource: 'deterministic',
      handlingReason: `自动派发去重跳过：命中已有会话「${match.title.slice(0, 80)}」（${match.sessionId}）`,
      linkedItemId: promoted.item.id,
      dispatchedSessionId: match.sessionId,
    });
  } else if (pipeline.status === 'already_handled' && pipeline.alreadyHandled) {
    const ah = pipeline.alreadyHandled;
    let duplicateItemId: string | null = null;
    if (ah.disposition !== 'partial_fix_elsewhere' && ah.relatedItemIds.length > 0) {
      for (const relId of ah.relatedItemIds) {
        if (relId === promoted.item.id) continue;
        try {
          duplicateItemId = getItem(db, relId).id;
          break;
        } catch {
          // skip invalid id
        }
      }
    }
    finalEvent = updateInboxEventStatus(db, existingEvent.id, {
      handlingStatus: 'processed',
      handlingSource: origin === 'navmark_auto' ? 'ai' : 'human',
      handlingReason:
        pipeline.editSummary ??
        `Already handled (${ah.disposition}): ${ah.reason.slice(0, 200)}`,
      linkedItemId: promoted.item.id,
      ...(duplicateItemId ? { duplicateItemId } : {}),
      ...(pipeline.sessionId ? { dispatchedSessionId: pipeline.sessionId } : {}),
    });
  } else if (pipeline.sessionId) {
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
        const syncCtx = createRuntimeSyncContext(db, pluginId, {
          runtimeId: adapter.id,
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
      const runtimeCtx = createRuntimeContext(db, pluginId, {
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
        const neededSlots = Math.max(1, quota.activeSessions - quota.maxSessions + 1);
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
          fn: () => adapter.reclaimQuota!(neededSlots, runtimeCtx),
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

export interface StartManagedRuntimeSessionInput {
  runtime: AgentRuntimePlugin;
  pluginId?: string;
  reviewRuntime?: AgentRuntimePlugin;
  reviewPluginId?: string;
  securityPolicy?: PluginSecurityPolicy;
  learningPolicies?: ReadonlyArray<{ pluginId: string; adapter: LearningPolicyAdapter }>;
  enableForensic?: boolean;
  enableReview?: boolean;
  itemId?: string | null;
  projectKey?: string | null;
  cwd: string;
  baseBranch?: string | null;
  title: string;
  prompt?: string | null;
  triageSummary?: BuildRunContextInput['triageSummary'];
  trackerSummary?: BuildRunContextInput['trackerSummary'];
  useWorktree?: WorktreeMode;
  origin?: AgentSessionOrigin;
  inboxEventId?: string | null;
  inboxEventRef?: string | null;
  untrustedBlocks?: readonly UntrustedSourceBlock[];
  preDispatchDedup?: 'auto_only' | 'always' | 'off';
  dedupLookbackHours?: number;
  /** Override the 15s wait before returning a fallback `queued` session (primarily for tests). */
  startTimeoutMs?: number;
}

export interface StartManagedRuntimeSessionResult {
  session: AgentSessionRecord;
  worktree?: ManagedWorktreeRecord | null;
  downgradedReadOnly?: boolean;
  downgradeReason?: string;
  dedupSkipped?: boolean;
  dedupMatch?: PreDispatchDedupMatch | null;
}

/**
 * In-process registry of abort controllers for running managed sessions.
 *
 * `/sessions/:id/stop` can only flip DB state; without a live signal the spawned `claude`/`codex`
 * child keeps editing the workspace, still commits at stage 5, and then overwrites `stopped` with
 * `completed`. The registry lets the stop route actually cancel the child process.
 */
const activeSessionAborts = new Map<string, AbortController>();

/**
 * Abort a running managed session's child process. Returns false when no such session is running
 * in this process (e.g. it finished already, or was launched by another NavMark instance).
 */
export function abortManagedRuntimeSession(sessionId: string): boolean {
  const controller = activeSessionAborts.get(sessionId);
  if (!controller) return false;
  controller.abort();
  activeSessionAborts.delete(sessionId);
  return true;
}

export function isManagedRuntimeSessionAbortable(sessionId: string): boolean {
  return activeSessionAborts.has(sessionId);
}

function findGitRepoRoot(startDir: string): string | null {
  let cur = resolve(startDir);
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(cur, '.git'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Non-blocking managed session launcher used by Web/CLI `/dispatch` and background inbox auto-triage.
 *
 * Starts the runtime pipeline in the background, captures the external session ID as soon as the
 * runtime spawns it (within seconds on external desktop control planes), and lets the multi-turn
 * execution & harvest complete asynchronously without blocking HTTP requests or 60s poll loops.
 */
export async function startManagedRuntimeSession(
  db: Db,
  opts: StartManagedRuntimeSessionInput,
): Promise<StartManagedRuntimeSessionResult> {
  const origin: 'navmark_auto' | 'navmark_manual' =
    opts.origin === 'navmark_auto' ? 'navmark_auto' : 'navmark_manual';
  const itemId = opts.itemId?.trim() || null;
  const projectKey = opts.projectKey?.trim() || null;
  const inboxEventRef = opts.inboxEventRef?.trim() || null;

  const createFallbackQueuedSession = (): StartManagedRuntimeSessionResult => {
    const sessionId = `${opts.runtime.id}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const session = upsertAgentSession(db, {
      sessionId,
      runtimePlugin: opts.runtime.id,
      origin,
      projectKey,
      cwd: opts.cwd,
      itemId,
      inboxEventRef,
      title: opts.title,
      status: 'queued',
      settled: false,
      lastUserMessage: opts.prompt ?? opts.title,
    });
    return { session };
  };

  // Never spawn real host `claude` / `codex` CLI binaries inside isolated unit tests
  const effectivePluginId = opts.pluginId ?? opts.runtime.id;
  if (
    (process.env.VITEST || process.env.NODE_ENV === 'test') &&
    (effectivePluginId === 'builtin' || effectivePluginId === 'builtin-oss')
  ) {
    return createFallbackQueuedSession();
  }

  const gitRoot = findGitRepoRoot(opts.cwd);
  if (!projectKey) {
    throw new ValidationError(
      'Cannot start an agent session without a linked project. Please select or link a project repository first.',
    );
  }
  if (!gitRoot) {
    throw new ValidationError(
      `Cannot start an agent session because the working directory is not inside a Git repository: ${opts.cwd}`,
    );
  }

  // Idempotent in-flight guard: avoid double-launching concurrent managed sessions for the same item/event.
  // Never let passive observation sessions (`hook_passive` / `mcp_passive`, e.g. chatting about the bug
  // in another workspace) block an explicit or auto-dispatched runtime launch.
  if (itemId || inboxEventRef) {
    const existingActive = db
      .prepare<{ session_id: string }>(
        `SELECT session_id
           FROM agent_session
          WHERE session_role = 'main'
            AND settled = 0
            AND status IN ('queued', 'running', 'waiting')
            AND origin IN ('navmark_manual', 'navmark_auto')
            AND ((? IS NOT NULL AND item_id = ?) OR (? IS NOT NULL AND inbox_event_ref = ?))
          ORDER BY updated_at DESC
          LIMIT 1`,
      )
      .get(itemId, itemId, inboxEventRef, inboxEventRef);
    if (existingActive) {
      const found = getAgentSession(db, existingActive.session_id);
      if (found) return { session: found };
    }
  }

  // External desktop control planes cannot spawn nested child sessions from inside
  // depth-1 edit sessions; skip upfront forensic by default while keeping Host-driven Stage 4
  // independent review enabled so NavMark Host fans out depth-0 -> depth-1 review cleanly.
  const isExternalControlPlane = Boolean(
    (opts.runtime.capabilities.externalSessionSync ||
      opts.runtime.capabilities.managesOwnWorktree) &&
      !opts.runtime.capabilities.enforcesReadOnlySandbox,
  );

  let initialSessionId: string | null = null;
  let activeSessionId: string | null = null;
  let fallbackQueuedSessionId: string | null = null;
  let capturedWorkspace: AcquiredExecutionWorkspace | null = null;
  let callerReturned = false;
  let resolveStarted!: (sid: string) => void;
  const startedPromise = new Promise<string>((r) => {
    resolveStarted = r;
  });

  // Wire a real abort signal so `/sessions/:id/stop` can kill the child process instead of only
  // flipping DB state. Registered under every session id this launch may produce, and passed into
  // `runAgentPipeline` -> `createChildAbortSignal` -> adapter `child.kill('SIGTERM')`.
  const pipelineAbort = new AbortController();
  const registerAbortFor = (sid: string | null | undefined) => {
    if (!sid || activeSessionAborts.has(sid)) return;
    activeSessionAborts.set(sid, pipelineAbort);
  };
  const unregisterAborts = () => {
    for (const [sid, controller] of activeSessionAborts) {
      if (controller === pipelineAbort) activeSessionAborts.delete(sid);
    }
  };

  const effectiveInboxEventId = opts.inboxEventId ?? inboxEventRef;
  const settleFallbackQueuedSession = (
    nextStatus: 'superseded' | 'failed',
    message?: string,
    supersededBySessionId?: string,
  ) => {
    const qSid = fallbackQueuedSessionId;
    if (!qSid) return;
    fallbackQueuedSessionId = null;
    try {
      const existingQ = getAgentSession(db, qSid);
      if (!existingQ || existingQ.settled) {
        if (existingQ?.status === 'stopped' && supersededBySessionId && opts.runtime.stopSession) {
          const stopCtx = createRuntimeContext(db, effectivePluginId);
          void Promise.resolve(opts.runtime.stopSession(supersededBySessionId, stopCtx)).catch(
            () => {},
          );
        }
        return;
      }
      if (supersededBySessionId && effectiveInboxEventId) {
        updateInboxEventDispatchedSessionIfMatches(db, effectiveInboxEventId, {
          previousSessionId: qSid,
          nextSessionId: supersededBySessionId,
        });
      }
      updateAgentSessionStatus(db, qSid, {
        status: nextStatus,
        settled: true,
        ...(message ? { lastAssistantMessage: message } : {}),
      });
    } catch {
      // ignore if DB was closed on server shutdown
    }
  };

  const recordActiveMainSession = (sid: string) => {
    if (!sid) return;
    activeSessionId = sid;
    registerAbortFor(sid);
    if (fallbackQueuedSessionId && fallbackQueuedSessionId !== sid) {
      settleFallbackQueuedSession('superseded', `Superseded by session ${sid}`, sid);
    }
    if (!initialSessionId) {
      initialSessionId = sid;
      resolveStarted(sid);
    }
  };

  const enableForensic =
    opts.enableForensic !== undefined
      ? opts.enableForensic
      : isExternalControlPlane
        ? false
        : undefined;
  const enableReview = opts.enableReview;

  const pipelinePromise = runAgentPipeline(db, {
    runtime: opts.runtime,
    pluginId: effectivePluginId,
    abortSignal: pipelineAbort.signal,
    ...(opts.reviewRuntime ? { reviewRuntime: opts.reviewRuntime } : {}),
    ...(opts.reviewPluginId ? { reviewPluginId: opts.reviewPluginId } : {}),
    ...(opts.securityPolicy ? { securityPolicy: opts.securityPolicy } : {}),
    ...(opts.learningPolicies ? { learningPolicies: opts.learningPolicies } : {}),
    projectKey,
    repoRoot: gitRoot,
    baseBranch: opts.baseBranch ?? null,
    itemId,
    inboxEventId: opts.inboxEventId ?? inboxEventRef,
    inboxEventRef,
    origin,
    title: opts.title,
    rawPrompt: opts.prompt ?? null,
    triageSummary: opts.triageSummary ?? null,
    trackerSummary: opts.trackerSummary ?? null,
    ...(opts.untrustedBlocks ? { untrustedBlocks: opts.untrustedBlocks } : {}),
    ...(opts.preDispatchDedup !== undefined ? { preDispatchDedup: opts.preDispatchDedup } : {}),
    ...(opts.dedupLookbackHours !== undefined ? { dedupLookbackHours: opts.dedupLookbackHours } : {}),
    worktreeMode: opts.useWorktree ?? 'auto',
    ...(enableForensic !== undefined ? { enableForensic } : {}),
    ...(enableReview !== undefined ? { enableReview } : {}),
    onWorkspaceAcquired: (ws) => {
      capturedWorkspace = ws;
    },
    onMainSessionStarted: (sid) => {
      recordActiveMainSession(sid);
    },
    onStreamEvent: (ev) => {
      if (ev.kind === 'status' && typeof ev.text === 'string') {
        const match = /^Started\s+\S+\s+session\s+(\S+)/i.exec(ev.text.trim());
        const isMainStage =
          ev.stage === 'edit' ||
          (ev.stage === 'forensic' && Boolean(capturedWorkspace?.downgradedReadOnly));
        if (match?.[1] && isMainStage) {
          recordActiveMainSession(match[1]);
        }
      }
    },
  });

  // Reconcile any timeout fallback `queued` session when background execution settles
  pipelinePromise
    .then((res) => {
      unregisterAborts();
      if (!fallbackQueuedSessionId) return;
      settleFallbackQueuedSession(
        res.status === 'circuit_broken' ? 'failed' : 'superseded',
        res.dedupMatch
          ? `Skipped duplicate dispatch: matched ${res.dedupMatch.sessionId}`
          : (res.editSummary ?? `Pipeline finished (${res.status})`),
        res.sessionId ?? res.dedupMatch?.sessionId ?? undefined,
      );
    })
    .catch((err) => {
      unregisterAborts();
      if (!callerReturned) return;
      try {
        const msg = redactText(err instanceof Error ? err.message : String(err)).slice(0, 280);
        if (fallbackQueuedSessionId) {
          settleFallbackQueuedSession('failed', msg);
        }
        if (activeSessionId) {
          const existing = getAgentSession(db, activeSessionId);
          // Never overwrite a user-initiated `stopped` with `failed`.
          if (existing && !existing.settled && existing.status !== 'stopped') {
            updateAgentSessionStatus(db, activeSessionId, {
              status: 'failed',
              settled: true,
              lastAssistantMessage: msg,
            });
          }
        }
        recordAutomationStep(db, {
          stage: 'guard',
          module: 'agent_execution',
          action: 'background_pipeline_failed',
          targetKind: itemId ? 'item' : 'agent_runtime',
          targetId: itemId ?? opts.runtime.id,
          title: `Background session execution failed (${opts.runtime.id})`,
          reason: msg,
          status: 'warning',
        });
      } catch {
        // ignore if DB was already closed on server shutdown
      }
    });

  type RaceWinner =
    | { kind: 'started'; sessionId: string }
    | { kind: 'settled'; result: PipelineRunResult }
    | { kind: 'timeout' };

  const startTimeoutMs =
    typeof opts.startTimeoutMs === 'number' && opts.startTimeoutMs > 0
      ? opts.startTimeoutMs
      : 15_000;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const winner: RaceWinner = await Promise.race([
      startedPromise.then((sessionId): RaceWinner => ({ kind: 'started', sessionId })),
      pipelinePromise.then((result): RaceWinner => ({ kind: 'settled', result })),
      new Promise<RaceWinner>((resolveTimeout) => {
        timeoutTimer = setTimeout(() => resolveTimeout({ kind: 'timeout' }), startTimeoutMs);
        timeoutTimer.unref?.();
      }),
    ]);

    callerReturned = true;

    if (winner.kind === 'settled') {
      const res = winner.result;
      if (res.status === 'dedup_skipped' && res.dedupMatch) {
        const matchedSession =
          getAgentSession(db, res.dedupMatch.sessionId) ??
          upsertAgentSession(db, {
            sessionId: res.dedupMatch.sessionId,
            runtimePlugin: opts.runtime.id,
            origin: res.dedupMatch.origin,
            projectKey: res.dedupMatch.projectKey ?? projectKey,
            cwd: res.dedupMatch.cwd ?? gitRoot,
            worktreePath: res.dedupMatch.worktreePath,
            branch: res.dedupMatch.branch,
            itemId: res.dedupMatch.itemId ?? itemId,
            title: res.dedupMatch.title,
            status: res.dedupMatch.status,
            settled: !isSessionActiveStatus(res.dedupMatch.status),
            lastAssistantMessage: res.dedupMatch.lastAssistantMessage,
            externalUpdatedAt: res.dedupMatch.updatedAt,
            preRunmark: null,
            metadata: {
              snapshotAvailability: 'unavailable',
              syncedByPreDispatchDedup: true,
            },
          });
        return {
          session: matchedSession,
          worktree: null,
          downgradedReadOnly: false,
          dedupSkipped: true,
          dedupMatch: res.dedupMatch,
        };
      }
      const sid =
        res.sessionId ??
        `${opts.runtime.id}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const existing = getAgentSession(db, sid);
      const session =
        existing ??
        upsertAgentSession(db, {
          sessionId: sid,
          runtimePlugin: opts.runtime.id,
          origin,
          projectKey,
          cwd: res.workspace?.repoRoot ?? gitRoot,
          worktreePath: res.workspace?.worktreePath ?? null,
          branch: res.workspace?.branch ?? null,
          itemId,
          inboxEventRef,
          title: opts.title,
          status: res.status === 'circuit_broken' ? 'failed' : 'completed',
          settled: true,
          lastUserMessage: opts.prompt ?? opts.title,
        });
      return {
        session,
        worktree: res.workspace?.managedWorktree ?? null,
        downgradedReadOnly: Boolean(res.workspace?.downgradedReadOnly),
        ...(res.workspace?.downgradeReason
          ? { downgradeReason: res.workspace.downgradeReason }
          : {}),
      };
    }

    if (winner.kind === 'started') {
      const ws = capturedWorkspace as AcquiredExecutionWorkspace | null;
      const existing = getAgentSession(db, winner.sessionId);
      const session =
        existing ??
        upsertAgentSession(db, {
          sessionId: winner.sessionId,
          runtimePlugin: opts.runtime.id,
          origin,
          projectKey,
          cwd: ws?.repoRoot ?? gitRoot,
          worktreePath: ws?.worktreePath ?? null,
          branch: ws?.branch ?? null,
          itemId,
          inboxEventRef,
          title: opts.title,
          status: 'running',
          settled: false,
          lastUserMessage: opts.prompt ?? opts.title,
        });
      return {
        session,
        worktree: ws?.managedWorktree ?? null,
        downgradedReadOnly: Boolean(ws?.downgradedReadOnly),
        ...(ws?.downgradeReason ? { downgradeReason: ws.downgradeReason } : {}),
      };
    }

    const fallback = createFallbackQueuedSession();
    fallbackQueuedSessionId = fallback.session.sessionId;
    registerAbortFor(fallbackQueuedSessionId);
    return fallback;
  } finally {
    callerReturned = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}
