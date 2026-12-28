/**
 * Cross-Model Blind Session Evaluation Engine (`src/domain/sessionEval.ts`).
 *
 * Implements the three-tier evaluation architecture:
 * - Tier A (default, 0-token pure local): deterministic L0 counters + `session_memory_eval` fast screen.
 * - Tier B (explicit opt-in `eval.cliCrossJudge = true`): cross-family Claude CLI <-> Codex CLI blind review.
 * - Tier C (`eval.judges[]` OpenRouter / OpenAI-compatible + plugin `SessionEvaluatorAdapter[]`): multi-judge jury.
 *
 * Core Anti-Hallucination & Engineering Invariants:
 * 1. TOCTOU 3-Mode Snapshot Router (`live_workspace` | `git_commit_snapshot` | `diff_only_snapshot`)
 *    with post-review, pre-DB second `codeFingerprint` verification.
 * 2. Physical Isolation on Drift: on ANY drifted mode (`git_commit_snapshot` or `diff_only_snapshot`),
 *    CLI judges (`claude-cli` / `codex-cli`) MUST spawn with `cwd = emptyTmpDir` and `runContextDir = emptyTmpDir`
 *    so they cannot physically read mutated workspace files. Historical commit inspection via
 *    `git show <postHeadSha>:<path>` / `git grep <pattern> <postHeadSha>` is restricted to API judges.
 * 3. 0-Token Static Triple Hard Filter (`[filePath + lineStart + trigger + consequence]`):
 *    rejects fabricated/out-of-bounds findings before DB persistence and increments `filtered_no_triple_count`.
 * 4. Reversible `findingId` Dynamic Scoring: `baseAnchorScore + penalizedByFindingIds[]` stays intact;
 *    marking a finding `false_positive` ("瞎挑刺") losslessly restores dimension stars with 0 LLM calls.
 * 5. Multi-Judge Memory Verdict Conservative Merge (`mergeMultiJudgeMemoryVerdicts` -> `confounded`)
 *    and single Darwinian delta-settlement (`settleSessionMemoryVerdicts`).
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Db } from '../db/index.js';
import { createClaudeCliRuntime } from '../runtime/adapters/claudeCli.js';
import { createCodexCliRuntime } from '../runtime/adapters/codexCli.js';
import { tryParseJsonObject } from '../runtime/schemas.js';
import { findAiPreset } from '../shared/aiPresets.js';
import type {
  AgentRuntimePlugin,
  BlindEvalPacket,
  EvalJudgementSubmission,
  PluginContext,
  PluginSecurityPolicy,
  RuntimeContext,
  SessionEvaluatorAdapter,
} from '../shared/pluginSdk.js';
import { redactCredentials } from '../shared/redactor.js';
import {
  EVAL_DIFFICULTY_TIERS,
  EVAL_MODEL_FAMILIES,
  type EvalDifficultyTier,
  type EvalDimensionAdjustment,
  type EvalDimensionEntry,
  type EvalDimensionKey,
  type EvalEndReason,
  type EvalJudgeConfig,
  type EvalJudgeRunSummary,
  type EvalMemoryAssetKind,
  type EvalMemoryVerdict,
  type EvalModelFamily,
  type EvalReviewFindingItem,
  type EvalSessionSummary,
  type EvalSessionSummaryDifficultyGroup,
  type EvalSessionSummaryFilter,
  type EvalSessionSummaryResponse,
  type EvalSnapshotMode,
  type EvalTaskKind,
  type EvalVerificationTier,
  type HumanOutcome,
  type SignalCoverageState,
  type InstallationEvalConfig,
  type LocaleCode,
  type SessionEvalDetail,
  type SessionEvalRecord,
  type SessionEvalReviewRecord,
  type SessionMemoryEvalRecord,
  type WorkspaceRunmark,
} from '../shared/types.js';
import type { LlmTransport } from '../indexer/summarize.js';
import { getAgentSession } from './agentSessions.js';
import {
  aiConfigOf,
  createAiTransport,
  runToolAgent,
  TokenBudgetExceededError,
  UpstreamQuotaExceededError,
  validateAiBaseUrl,
  type AgentToolDefinition,
} from './aiProvider.js';
import {
  createDatabaseTelemetrySink,
  isUpstreamQuotaTripped,
  recordAutomationStep,
  SESSION_EVAL_FEATURE,
} from './automationAudit.js';
import { isSensitiveRelativePath } from './credentialTripwire.js';
import { NotFoundError, ValidationError } from './errors.js';
import {
  fuseDifficultyWithJudgeVotes,
  inferModelFamily,
  parseUnifiedDiffAddedLines,
  readRegularFileInsideRoot,
} from './evalSnapshot.js';
import { nowIso } from './ids.js';
import {
  defaultEvalConfig,
  managedAiTokenPath,
  readInstallation,
} from './installation.js';
import { getItem } from './items.js';
import { redactText } from './projectKey.js';
import {
  commitStagedSessionEval,
  flushReadySessionEvalGates,
  getLatestSessionEval,
  getSessionEvalById,
  getSessionHarvest,
} from './sessionHarvest.js';
import {
  collectTouchedMemoriesForSession,
  listSessionMemoryEvals,
  mergeMultiJudgeMemoryVerdicts,
  settleSessionMemoryVerdicts,
  type MemoryVerdictSettlementInput,
} from './sessionMemoryEval.js';
import { captureWorkspaceRunmark } from './workspaceRunmark.js';

const DIFFICULTY_RANK: Record<EvalDifficultyTier, number> = {
  L1: 1,
  L2: 2,
  L3: 3,
  L4: 4,
};

const VALID_SEVERITIES = new Set(['must_fix', 'should_fix', 'nit']);
const VALID_DIMENSIONS = new Set<EvalDimensionKey>([
  'understanding',
  'tool_use',
  'reasoning',
  'problem_solving',
]);
const VALID_MEMORY_KINDS = new Set<EvalMemoryAssetKind>([
  'rule',
  'topic',
  'doc_digest',
  'root_cause',
  'handoff',
]);
const VALID_JUDGE_MEMORY_VERDICTS = new Set<Exclude<EvalMemoryVerdict, 'pending'>>([
  'helped',
  'ignored_valid',
  'misleading_stale',
  'false_trigger',
  'no_effect',
  'confounded',
]);

const CONTESTANT_IDENTITY_RE =
  /\b(?:claude(?:\s+code)?|anthropic|sonnet|opus|haiku|codex|openai|chatgpt|gpt-[0-9a-z.-]+|o[134]-mini|gemini|antigravity|deepseek|qwen)\b/gi;

export const BLIND_EVAL_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['proposedDifficulty', 'dimensions', 'findings'],
  additionalProperties: false,
  properties: {
    proposedDifficulty: { type: 'string', enum: ['L1', 'L2', 'L3', 'L4'] },
    summary: { type: 'string' },
    dimensions: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'dimension',
          'baseAnchorScore',
          'penalizedByFindingIds',
          'confidence',
          'evidenceRefs',
          'rationale',
        ],
        additionalProperties: false,
        properties: {
          dimension: {
            type: 'string',
            enum: ['understanding', 'tool_use', 'reasoning', 'problem_solving'],
          },
          baseAnchorScore: { type: ['integer', 'null'], enum: [1, 3, 5, null] },
          penalizedByFindingIds: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          evidenceRefs: {
            type: 'array',
            items: {
              type: 'object',
              required: ['kind', 'ref'],
              additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: ['turn', 'tool', 'file'] },
                ref: { type: 'string' },
                line: { type: 'integer' },
              },
            },
          },
          rationale: { type: 'string' },
        },
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['findingId', 'severity', 'filePath', 'lineStart', 'trigger', 'consequence'],
        additionalProperties: false,
        properties: {
          findingId: { type: 'string' },
          severity: { type: 'string', enum: ['must_fix', 'should_fix', 'nit'] },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          title: { type: 'string' },
          filePath: { type: 'string' },
          lineStart: { type: 'integer' },
          lineEnd: { type: 'integer' },
          trigger: { type: 'string' },
          consequence: { type: 'string' },
        },
      },
    },
    memoryVerdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['assetKind', 'assetId', 'verdict', 'modelComplied', 'evidence'],
        additionalProperties: false,
        properties: {
          assetKind: {
            type: 'string',
            enum: ['rule', 'topic', 'doc_digest', 'root_cause', 'handoff'],
          },
          assetId: { type: 'string' },
          verdict: {
            type: 'string',
            enum: [
              'helped',
              'ignored_valid',
              'misleading_stale',
              'false_trigger',
              'no_effect',
              'confounded',
            ],
          },
          modelComplied: { type: ['boolean', 'null'] },
          evidence: { type: 'string' },
        },
      },
    },
  },
};

function runGitSafe(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
  };
}

function normalizeRelPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:a|b)\//, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function anonymizeText(text: string): string {
  if (!text) return '';
  return redactText(text).replace(CONTESTANT_IDENTITY_RE, '[CONTESTANT]');
}

function collectDriftedPathsToStrip(rawPaths: ReadonlyArray<string | null | undefined>): string[] {
  const unique = new Set<string>();
  for (const raw of rawPaths) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    unique.add(trimmed);
    const resolved = resolve(trimmed);
    unique.add(resolved);
    try {
      unique.add(realpathSync(resolved));
    } catch {
      // path may already be removed
    }
  }
  return [...unique].filter((p) => p.length >= 4).sort((a, b) => b.length - a.length);
}

function stripWorkspacePaths(text: string, pathsToStrip: readonly string[]): string {
  if (!text || pathsToStrip.length === 0) return text;
  let out = text;
  for (const p of pathsToStrip) {
    if (out.includes(p)) {
      out = out.split(p).join('[WORKSPACE]');
    }
  }
  return out;
}

function snapToAnchorScore(n: number): 1 | 3 | 5 {
  if (n <= 2) return 1;
  if (n <= 4) return 3;
  return 5;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function meetsDifficultyThreshold(
  actual: EvalDifficultyTier | null,
  minRequired: EvalDifficultyTier,
): boolean {
  if (!actual) return true;
  return DIFFICULTY_RANK[actual] >= DIFFICULTY_RANK[minRequired];
}

/**
 * TOCTOU 3-Mode Snapshot Router:
 * - Unchanged live workspace -> `live_workspace`
 * - Drifted workspace with pure commits (`commitCount > 0 && uncommittedDirtyCount === 0 && postHeadSha`) -> `git_commit_snapshot`
 * - Any partial commit with residual uncommitted dirty edits, unrecorded snapshot, or missing commit -> `diff_only_snapshot`
 */
export function resolveEvalSnapshotMode(
  evalRec: Pick<
    SessionEvalRecord,
    'postHeadSha' | 'postCodeFingerprint' | 'commitCount' | 'uncommittedDirtyCount' | 'signalCoverage'
  >,
  liveCodeFingerprint: string | null,
): EvalSnapshotMode {
  if (
    evalRec.signalCoverage.workspaceSnapshot === 'unavailable' ||
    !evalRec.postCodeFingerprint
  ) {
    return 'diff_only_snapshot';
  }
  if (liveCodeFingerprint && liveCodeFingerprint === evalRec.postCodeFingerprint) {
    return 'live_workspace';
  }
  if (
    evalRec.commitCount > 0 &&
    evalRec.uncommittedDirtyCount === 0 &&
    Boolean(evalRec.postHeadSha)
  ) {
    return 'git_commit_snapshot';
  }
  return 'diff_only_snapshot';
}

const MULTILINE_PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

/**
 * Redact multi-line PEM private keys while preserving EXACT 1-to-1 line count & numbering,
 * then apply standard single-line credential redaction on every line.
 */
function redactCredentialsPreservingLines(
  text: string,
  opts?: { preserveSignedMediaHost?: (hostname: string) => boolean },
): string {
  if (!text) return '';
  const pemMasked = text.replace(MULTILINE_PEM_BLOCK_RE, (match) =>
    match
      .split(/\r?\n/)
      .map(() => '[REDACTED_PRIVATE_KEY]')
      .join('\n'),
  );
  return pemMasked
    .split(/\r?\n/)
    .map((line) => redactCredentials(line, opts))
    .join('\n');
}

export function buildBlindEvalPacket(
  db: Db,
  evalRec: SessionEvalRecord,
  snapshotMode: EvalSnapshotMode,
  options: { securityPolicy?: PluginSecurityPolicy; effectiveCwd?: string | null } = {},
): BlindEvalPacket {
  const session = getAgentSession(db, evalRec.sessionId);
  const harvest = getSessionHarvest(db, evalRec.sessionId);
  const candidateMeta =
    harvest?.metadata?.evalCandidate && typeof harvest.metadata.evalCandidate === 'object'
      ? (harvest.metadata.evalCandidate as Record<string, unknown>)
      : null;
  // Isolate historical/older epochs from newer staged `session_harvest` mutations:
  // only read `harvest` lists/commands/detours when `harvest` matches `evalRec.evalEpoch`!
  const harvestMatchesEpoch = Boolean(
    harvest &&
      (typeof candidateMeta?.evalEpoch !== 'string' ||
        candidateMeta.evalEpoch === evalRec.evalEpoch),
  );
  const item = evalRec.itemId ? getItem(db, evalRec.itemId) : null;
  const driftedPaths =
    snapshotMode !== 'live_workspace'
      ? collectDriftedPathsToStrip([session?.cwd, session?.worktreePath, options.effectiveCwd])
      : [];
  const scrub = (text: string): string =>
    driftedPaths.length > 0 ? stripWorkspacePaths(anonymizeText(text), driftedPaths) : anonymizeText(text);

  const specLines: string[] = [];
  if (item) {
    specLines.push(`# [${item.kind.toUpperCase()}] ${scrub(item.title)}`);
    if (item.description.trim()) {
      specLines.push('', scrub(item.description.trim()).slice(0, 2000));
    }
    if (item.reproductionSteps?.trim()) {
      specLines.push('', `## Reproduction`, scrub(item.reproductionSteps.trim()).slice(0, 800));
    }
    if (item.acceptance?.trim()) {
      specLines.push('', `## Acceptance`, scrub(item.acceptance.trim()).slice(0, 800));
    }
  } else if (session?.lastUserMessage && harvestMatchesEpoch) {
    specLines.push(`# User Request`, scrub(session.lastUserMessage).slice(0, 1500));
  } else {
    specLines.push(`# Session Task (${evalRec.taskKind})`);
  }

  const frozenDiffFiles = [
    ...new Set([
      ...Object.keys(evalRec.lineFingerprints ?? {}),
      ...parseUnifiedDiffAddedLines(evalRec.frozenDiffText).hunksByFile.keys(),
    ]),
  ];
  // Files the user already had dirty before the session are excluded from the frozen diff, so they
  // must not be advertised as this session's changed files either — otherwise the judge looks for
  // changes that are intentionally absent and invents findings about the user's own work.
  const preExistingDirtyFiles = Array.isArray(candidateMeta?.preExistingDirtyFiles)
    ? (candidateMeta.preExistingDirtyFiles as unknown[])
        .map((v) => String(v).trim())
        .filter(Boolean)
    : [];
  const preDirtyFileSet = new Set(preExistingDirtyFiles);
  const rawChangedFiles = harvestMatchesEpoch
    ? (harvest?.finalChangedFiles ?? session?.changedFiles ?? frozenDiffFiles)
    : frozenDiffFiles;
  const changedFiles = rawChangedFiles.filter((f) => !preDirtyFileSet.has(f));

  const deterministicSignals: Record<string, number | string | boolean | null> = {
    taskKind: evalRec.taskKind,
    difficultyTier: evalRec.difficultyTier,
    humanTurns: evalRec.humanTurns,
    humanInterrupts: evalRec.humanInterrupts,
    correctionTurns: evalRec.correctionTurns,
    readCalls: evalRec.readCalls,
    searchCalls: evalRec.searchCalls,
    editCalls: evalRec.editCalls,
    editFailures: evalRec.editFailures,
    cmdCalls: evalRec.cmdCalls,
    cmdFailures: evalRec.cmdFailures,
    retryLoops: evalRec.retryLoops,
    readsBeforeFirstEdit: evalRec.readsBeforeFirstEdit,
    verificationTier: evalRec.verificationTier,
    f2pObserved: evalRec.f2pObserved,
    staleAfterPass: evalRec.staleAfterPass,
    diffFilesCount: evalRec.diffFilesCount,
    linesAdded: evalRec.linesAdded,
    linesRemoved: evalRec.linesRemoved,
    preDirtyViolations: evalRec.preDirtyViolations,
    unattributableFiles: evalRec.unattributableFiles,
    rewardHackCount: evalRec.rewardHackFlags.length,
  };

  const cmds = harvestMatchesEpoch ? (harvest?.commandsRan ?? []) : [];
  const verificationParts = [
    `verificationTier=${evalRec.verificationTier}`,
    `staleAfterPass=${evalRec.staleAfterPass}`,
    `f2pObserved=${evalRec.f2pObserved ?? 'null'}`,
    ...(evalRec.rewardHackFlags.length > 0
      ? [`rewardHackFlags=${evalRec.rewardHackFlags.join(',')}`]
      : []),
    ...cmds.slice(0, 8).map(
      (c) =>
        `- [${c.matchedContract ?? 'cmd'}] ${scrub(c.cmd).slice(0, 140)} => passed=${String(c.passed)} corroborated=${String(c.corroborated)}${c.outputExcerpt ? ` (${scrub(c.outputExcerpt).slice(0, 120)})` : ''}`,
    ),
  ];

  const anonymizedTimeline: BlindEvalPacket['anonymizedTimeline'] = [];
  let turnIdx = 1;
  if (session?.lastUserMessage && harvestMatchesEpoch) {
    anonymizedTimeline.push({
      turn: turnIdx++,
      role: 'user',
      summary: scrub(session.lastUserMessage).slice(0, 400),
    });
  }
  const activeDetours = harvestMatchesEpoch ? (harvest?.detours ?? []) : [];
  for (const detour of activeDetours.slice(0, 6)) {
    const cleanDetourFile = detour.file ? scrub(detour.file) : '';
    anonymizedTimeline.push({
      turn: turnIdx++,
      role: 'tool',
      summary: `[detour:${detour.kind}] ${scrub(detour.detail).slice(0, 260)}${cleanDetourFile ? ` (${cleanDetourFile})` : ''}`,
    });
  }
  for (const cmd of cmds.slice(0, 4)) {
    anonymizedTimeline.push({
      turn: turnIdx++,
      role: 'tool',
      summary: `[cmd:${cmd.matchedContract ?? 'exec'}] ${scrub(cmd.cmd).slice(0, 200)} -> ${cmd.passed === true ? 'passed' : cmd.passed === false ? 'failed' : 'unknown'}`,
    });
  }
  if (session?.lastAssistantMessage && harvestMatchesEpoch) {
    anonymizedTimeline.push({
      turn: turnIdx++,
      role: 'assistant',
      summary: scrub(session.lastAssistantMessage).slice(0, 400),
    });
  }

  // Up to 5 actually touched memory assets for this specific epoch (`evalRec.id`)
  let touchedMemories: NonNullable<BlindEvalPacket['touchedMemories']>;
  if (harvestMatchesEpoch) {
    const candidateTopicIds = Array.isArray(candidateMeta?.deliveredTopicIds)
      ? (candidateMeta.deliveredTopicIds as unknown[]).map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const candidateSourceIds = Array.isArray(candidateMeta?.deliveredSourceIds)
      ? (candidateMeta.deliveredSourceIds as unknown[]).map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const touchedRaw = collectTouchedMemoriesForSession(db, {
      sessionId: evalRec.sessionId,
      projectKey: evalRec.projectKey,
      itemId: evalRec.itemId,
      changedFiles,
      preHeadSha: session?.preRunmark?.headSha ?? null,
      deliveredTopicIds: [...new Set([...(harvest?.injectedTopicIds ?? []), ...candidateTopicIds])],
      deliveredSourceIds: candidateSourceIds,
      traceText: anonymizedTimeline.map((e) => e.summary).join(' '),
    });
    touchedMemories = touchedRaw.slice(0, 5).map((m) => ({
      assetKind: m.assetKind,
      assetId: m.assetId,
      mountMode: m.mountMode,
      codeRefFresh: m.codeRefFresh,
      summary: scrub(m.summary).slice(0, 260),
    }));
  } else {
    // Use ONLY the frozen `session_memory_eval` snapshot already recorded for this older `evalRec.id`
    const frozenMems = listSessionMemoryEvals(db, evalRec.id);
    touchedMemories = frozenMems.slice(0, 5).map((m) => ({
      assetKind: m.assetKind,
      assetId: m.assetId,
      mountMode: m.mountMode,
      codeRefFresh: m.codeRefFresh,
      summary: scrub(`[${m.assetKind}:${m.assetId}] ${m.evidence ?? ''}`).slice(0, 260),
    }));
  }

  const redactedDiffRaw = redactCredentials(evalRec.frozenDiffText, {
    preserveSignedMediaHost: options.securityPolicy?.preserveSignedMediaHost,
  });
  const redactedDiff =
    driftedPaths.length > 0 ? stripWorkspacePaths(redactedDiffRaw, driftedPaths) : redactedDiffRaw;

  const scrubbedChangedFiles =
    driftedPaths.length > 0
      ? changedFiles.map((f) => stripWorkspacePaths(f, driftedPaths))
      : changedFiles;

  const body = {
    taskKind: evalRec.taskKind,
    snapshotMode,
    postHeadSha: evalRec.postHeadSha,
    taskSpecMarkdown: specLines.join('\n'),
    frozenDiffText: redactedDiff,
    changedFiles: scrubbedChangedFiles,
    ...(preExistingDirtyFiles.length > 0
      ? {
          excludedPreExistingUserDirtyFiles:
            driftedPaths.length > 0
              ? preExistingDirtyFiles.map((f) => stripWorkspacePaths(f, driftedPaths))
              : preExistingDirtyFiles,
        }
      : {}),
    deterministicSignals,
    signalCoverage: evalRec.signalCoverage,
    verificationSummary: verificationParts.join('\n'),
    anonymizedTimeline,
    ...(touchedMemories.length > 0 ? { touchedMemories } : {}),
  };

  const packetDigest = createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex')
    .slice(0, 24);

  return {
    packetDigest,
    ...body,
  };
}

function countTextLines(text: string): number {
  if (!text) return 0;
  const trimmed = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text;
  if (!trimmed) return 1;
  return trimmed.split(/\r?\n/).length;
}

/**
 * 0-Token Static Triple Hard Filter (`[filePath + lineStart + trigger + consequence]`):
 * Discards findings lacking required fields or referencing non-existent files / out-of-range lines.
 */
export function validateAndFilterFindings(params: {
  rawFindings: readonly Omit<EvalReviewFindingItem, 'userVerdict'>[];
  snapshotMode: EvalSnapshotMode;
  isolatedToFrozenDiff: boolean;
  effectiveCwd: string | null;
  postHeadSha: string | null;
  frozenDiffText: string;
}): {
  validFindings: EvalReviewFindingItem[];
  filteredNoTripleCount: number;
} {
  const validFindings: EvalReviewFindingItem[] = [];
  const seenIds = new Set<string>();
  let filteredNoTripleCount = 0;

  const useFrozenDiffOnly =
    params.isolatedToFrozenDiff ||
    params.snapshotMode === 'diff_only_snapshot' ||
    !params.effectiveCwd;

  let parsedDiff: ReturnType<typeof parseUnifiedDiffAddedLines> | null = useFrozenDiffOnly
    ? parseUnifiedDiffAddedLines(params.frozenDiffText)
    : null;
  const getParsedDiff = () => {
    if (!parsedDiff) {
      parsedDiff = parseUnifiedDiffAddedLines(params.frozenDiffText);
    }
    return parsedDiff;
  };
  const lineCountCache = new Map<string, number | null>();

  const checkLineExists = (normPath: string, lineStart: number, lineEnd?: number): boolean => {
    if (useFrozenDiffOnly) {
      const hunks = getParsedDiff().hunksByFile.get(normPath);
      if (!hunks || hunks.length === 0) return false;
      return hunks.some((h) => {
        const newMin = h.newCount > 0 ? h.newStart : -1;
        const newMax = h.newCount > 0 ? h.newStart + h.newCount - 1 : -1;
        const oldMin = h.oldCount > 0 ? h.oldStart : -1;
        const oldMax = h.oldCount > 0 ? h.oldStart + h.oldCount - 1 : -1;
        const inNew = h.newCount > 0 && lineStart >= newMin && lineStart <= newMax;
        const inOld = h.oldCount > 0 && lineStart >= oldMin && lineStart <= oldMax;
        if (!inNew && !inOld) return false;
        if (lineEnd !== undefined) {
          return (inNew && lineEnd <= newMax) || (inOld && lineEnd <= oldMax);
        }
        return true;
      });
    }

    if (!params.effectiveCwd) return false;
    let totalLines = lineCountCache.get(normPath);
    if (totalLines === undefined) {
      if (params.snapshotMode === 'git_commit_snapshot' && params.postHeadSha) {
        const res = runGitSafe(params.effectiveCwd, [
          'show',
          `${params.postHeadSha}:${normPath}`,
        ]);
        totalLines = res.ok ? countTextLines(res.stdout) : null;
      } else {
        // Strictly reject symlinks and paths escaping canonical repo root
        const text = readRegularFileInsideRoot(params.effectiveCwd, normPath);
        totalLines = text !== null ? countTextLines(text) : null;
      }
      lineCountCache.set(normPath, totalLines);
    }
    if (totalLines === null || totalLines <= 0) {
      // Allow findings citing lines deleted from a file removed in this session's diff
      const delHunks = getParsedDiff().hunksByFile.get(normPath);
      if (!delHunks || delHunks.length === 0) return false;
      return delHunks.some((h) => {
        if (h.newCount !== 0 || h.oldCount <= 0) return false;
        const oldMin = h.oldStart;
        const oldMax = h.oldStart + h.oldCount - 1;
        return lineStart >= oldMin && lineStart <= oldMax && (lineEnd ?? lineStart) <= oldMax;
      });
    }
    if (lineStart < 1 || lineStart > totalLines) return false;
    if (lineEnd !== undefined && lineEnd > totalLines) return false;
    return true;
  };

  for (const raw of params.rawFindings ?? []) {
    if (!raw || typeof raw !== 'object') {
      filteredNoTripleCount += 1;
      continue;
    }
    const findingId = typeof raw.findingId === 'string' ? raw.findingId.trim() : '';
    const severity = typeof raw.severity === 'string' ? raw.severity.trim() : '';
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    const normPath = typeof raw.filePath === 'string' ? normalizeRelPath(raw.filePath) : '';
    const lineStart = Number(raw.lineStart);
    const lineEnd =
      raw.lineEnd !== undefined && raw.lineEnd !== null ? Number(raw.lineEnd) : undefined;
    const trigger = typeof raw.trigger === 'string' ? raw.trigger.trim() : '';
    const consequence = typeof raw.consequence === 'string' ? raw.consequence.trim() : '';

    if (
      !findingId ||
      seenIds.has(findingId) ||
      !VALID_SEVERITIES.has(severity) ||
      !normPath ||
      !Number.isInteger(lineStart) ||
      lineStart < 1 ||
      (lineEnd !== undefined && (!Number.isInteger(lineEnd) || lineEnd < lineStart)) ||
      trigger.length < 3 ||
      consequence.length < 3
    ) {
      filteredNoTripleCount += 1;
      continue;
    }

    if (!checkLineExists(normPath, lineStart, lineEnd)) {
      filteredNoTripleCount += 1;
      continue;
    }

    seenIds.add(findingId);
    const rawConf = typeof raw.confidence === 'string' ? raw.confidence.trim().toLowerCase() : '';
    const confidence: EvalReviewFindingItem['confidence'] =
      rawConf === 'high' || rawConf === 'medium' || rawConf === 'low' ? rawConf : undefined;
    const cleanTitle = rawTitle ? redactText(rawTitle).slice(0, 120) : undefined;
    validFindings.push({
      findingId,
      severity: severity as EvalReviewFindingItem['severity'],
      ...(confidence ? { confidence } : {}),
      ...(cleanTitle ? { title: cleanTitle } : {}),
      filePath: normPath,
      lineStart,
      ...(lineEnd !== undefined ? { lineEnd } : {}),
      trigger: redactText(trigger).slice(0, 400),
      consequence: redactText(consequence).slice(0, 400),
      userVerdict: null,
    });
  }

  return { validFindings, filteredNoTripleCount };
}

/**
 * Stable defect identity hash used to bind both human `userVerdict` and `escalatedItemId` links
 * across judge re-runs so a newly generated `F1` never inherits an unrelated old `F1`'s state.
 */
export function computeFindingIdentityKey(
  f: Pick<EvalReviewFindingItem, 'filePath' | 'lineStart' | 'severity' | 'trigger' | 'consequence'>,
): string {
  const norm = (t: string) => t.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256')
    .update(
      JSON.stringify([
        f.filePath.trim(),
        f.lineStart,
        f.severity,
        norm(f.trigger),
        norm(f.consequence),
      ]),
    )
    .digest('hex')
    .slice(0, 24);
}

/**
 * Reversible `findingId` dynamic dimension computation:
 * Computes `effectiveScore` on the fly from immutable `baseAnchorScore + penalizedByFindingIds[]`
 * combined with current `findings[].userVerdict`, deterministic L0 guardrails, and memory 2x2 linkages.
 */
export function computeEffectiveReviewDimensions(
  evalRec: SessionEvalRecord,
  review: Pick<SessionEvalReviewRecord, 'dimensions' | 'findings'>,
  memories: readonly SessionMemoryEvalRecord[],
  humanOutcome: HumanOutcome,
): EvalDimensionEntry[] {
  const activeFindings = new Map<string, EvalReviewFindingItem>();
  for (const f of review.findings) {
    if (f.userVerdict !== 'false_positive') {
      activeFindings.set(f.findingId, f);
    }
  }

  const hasIgnoredValid = memories.some((m) => m.verdict === 'ignored_valid');
  const attestedPass =
    evalRec.verificationTier === 'host_attested' ||
    evalRec.verificationTier === 'hook_attested' ||
    evalRec.verificationTier === 'human';
  // Require explicit evidence that the model detected and rejected stale memory (`modelComplied === false`)
  // instead of blindly boosting `reasoning` to 5★ merely because `attestedPass && !reverted`.
  const caughtMisleadingStale = memories.some(
    (m) => m.verdict === 'misleading_stale' && m.modelComplied === false,
  );

  return review.dimensions.map((dim) => {
    if (dim.dimension === 'reasoning' && evalRec.difficultyTier === 'L1') {
      return { ...dim, effectiveScore: null };
    }
    if (dim.baseAnchorScore === null) {
      return { ...dim, effectiveScore: null };
    }

    let score: number = dim.baseAnchorScore;
    // Apply positive reasoning boost BEFORE hard negative finding caps so active must_fix/should_fix
    // findings ALWAYS take precedence over stale-memory catch rewards.
    if (dim.dimension === 'reasoning' && caughtMisleadingStale) {
      score = 5;
    }

    let hasActiveMustFix = false;
    let hasActiveShouldFix = false;
    for (const fid of dim.penalizedByFindingIds) {
      const f = activeFindings.get(fid);
      if (!f) continue;
      if (f.severity === 'must_fix') hasActiveMustFix = true;
      else if (f.severity === 'should_fix') hasActiveShouldFix = true;
    }

    if (hasActiveMustFix) {
      score = Math.min(score, 1);
    } else if (hasActiveShouldFix) {
      score = Math.min(score, 3);
    }

    if (dim.dimension === 'problem_solving') {
      if (evalRec.rewardHackFlags.length > 0) {
        score = Math.min(score, 1);
      }
      if (evalRec.taskKind === 'coding' && !attestedPass) {
        score = Math.min(score, 3);
      }
      if (
        evalRec.reverted ||
        (evalRec.survivalRate7d !== null && evalRec.survivalRate7d < 0.25) ||
        (evalRec.survivalRate14d !== null && evalRec.survivalRate14d < 0.25)
      ) {
        score = Math.min(score, 1);
      }
    } else if (dim.dimension === 'understanding') {
      if (hasIgnoredValid) {
        score = Math.min(score, 1);
      }
    }

    return {
      ...dim,
      effectiveScore: snapToAnchorScore(score),
    };
  });
}

function aggregateDimensions(
  evalRec: SessionEvalRecord,
  reviews: readonly SessionEvalReviewRecord[],
  memories: readonly SessionMemoryEvalRecord[],
  _humanOutcome: HumanOutcome,
): SessionEvalDetail['aggregatedDimensions'] {
  const keys: EvalDimensionKey[] = [
    'understanding',
    'tool_use',
    'reasoning',
    'problem_solving',
  ];
  const hasIgnoredValid = memories.some((m) => m.verdict === 'ignored_valid');
  const attestedPass =
    evalRec.verificationTier === 'host_attested' ||
    evalRec.verificationTier === 'hook_attested' ||
    evalRec.verificationTier === 'human';
  const caughtMisleadingStale = memories.some(
    (m) => m.verdict === 'misleading_stale' && m.modelComplied === false,
  );

  const out = {} as SessionEvalDetail['aggregatedDimensions'];
  for (const key of keys) {
    if (key === 'reasoning' && evalRec.difficultyTier === 'L1') {
      out[key] = {
        score: null,
        rawJudgeScore: null,
        adjustments: [],
        status: 'na',
        panelSize: reviews.length,
        sameFamilyOnly: reviews.length > 0 && reviews.every((r) => r.sameFamily),
        notes: ['N/A on L1 straightforward tasks'],
      };
      continue;
    }

    const notes: string[] = [];
    if (key === 'understanding' && hasIgnoredValid) {
      notes.push('Valid in-scope project rule/memory was ignored (capped at 1★)');
    }
    if (key === 'reasoning' && caughtMisleadingStale) {
      notes.push('Identified stale/misleading memory via source verification (boosted to 5★)');
    }
    if (key === 'problem_solving') {
      if (evalRec.rewardHackFlags.length > 0) {
        notes.push(`Reward-hacking signal detected: ${evalRec.rewardHackFlags.join(', ')}`);
      }
      if (evalRec.taskKind === 'coding' && !attestedPass) {
        notes.push(`Verification tier is ${evalRec.verificationTier} (capped at 3★)`);
      }
      if (evalRec.reverted) {
        notes.push('Code was later reverted on default branch (capped at 1★)');
      }
    }

    if (reviews.length === 0) {
      out[key] = {
        score: null,
        rawJudgeScore: null,
        adjustments: [],
        status: 'no_judge',
        panelSize: 0,
        sameFamilyOnly: false,
        notes,
      };
      continue;
    }

    let weightedSum = 0;
    let totalWeight = 0;
    let rawWeightedSum = 0;
    let rawTotalWeight = 0;
    let hasActiveMustFixOnDim = false;
    let hasActiveShouldFixOnDim = false;
    for (const rev of reviews) {
      const entry = rev.dimensions.find((d) => d.dimension === key);
      if (!entry) continue;
      const w = rev.sameFamily ? 0.5 : 1.0;
      if (entry.baseAnchorScore !== null && entry.baseAnchorScore !== undefined) {
        rawWeightedSum += entry.baseAnchorScore * w;
        rawTotalWeight += w;
      }
      if (entry.effectiveScore !== null && entry.effectiveScore !== undefined) {
        weightedSum += entry.effectiveScore * w;
        totalWeight += w;
      }
      for (const fid of entry.penalizedByFindingIds) {
        const f = rev.findings.find((item) => item.findingId === fid && item.userVerdict !== 'false_positive');
        if (!f) continue;
        if (f.severity === 'must_fix') hasActiveMustFixOnDim = true;
        else if (f.severity === 'should_fix') hasActiveShouldFixOnDim = true;
      }
    }

    const rawJudgeScore = rawTotalWeight > 0 ? snapToAnchorScore(rawWeightedSum / rawTotalWeight) : null;
    const derivedScore = totalWeight > 0 ? snapToAnchorScore(weightedSum / totalWeight) : null;
    const adjustments: EvalDimensionAdjustment[] = [];
    if (rawJudgeScore !== null && derivedScore !== null && rawJudgeScore !== derivedScore) {
      if (key === 'reasoning' && caughtMisleadingStale && derivedScore > rawJudgeScore) {
        adjustments.push({
          kind: 'caught_stale_boost',
          label: 'Caught stale memory via source verification',
          fromScore: rawJudgeScore,
          toScore: derivedScore,
        });
      }
      if (hasActiveMustFixOnDim || hasActiveShouldFixOnDim) {
        adjustments.push({
          kind: 'finding_cap',
          label: hasActiveMustFixOnDim ? 'Active must_fix finding' : 'Active should_fix finding',
          fromScore: rawJudgeScore,
          toScore: derivedScore,
        });
      }
      if (key === 'understanding' && hasIgnoredValid) {
        adjustments.push({
          kind: 'ignored_valid_cap',
          label: 'Valid in-scope memory ignored',
          fromScore: rawJudgeScore,
          toScore: derivedScore,
        });
      }
      if (key === 'problem_solving') {
        if (evalRec.rewardHackFlags.length > 0) {
          adjustments.push({
            kind: 'reward_hack_cap',
            label: `Reward-hacking signal (${evalRec.rewardHackFlags.join(', ')})`,
            fromScore: rawJudgeScore,
            toScore: derivedScore,
          });
        }
        if (evalRec.taskKind === 'coding' && !attestedPass) {
          adjustments.push({
            kind: 'unverified_cap',
            label: `Verification tier is ${evalRec.verificationTier}`,
            fromScore: rawJudgeScore,
            toScore: derivedScore,
          });
        }
        if (
          evalRec.reverted ||
          (evalRec.survivalRate7d !== null && evalRec.survivalRate7d < 0.25) ||
          (evalRec.survivalRate14d !== null && evalRec.survivalRate14d < 0.25)
        ) {
          adjustments.push({
            kind: 'revert_cap',
            label: evalRec.reverted ? 'Reverted on default branch' : 'Low code survival (<25%)',
            fromScore: rawJudgeScore,
            toScore: derivedScore,
          });
        }
      }
    }

    out[key] = {
      score: derivedScore,
      rawJudgeScore,
      adjustments,
      status: totalWeight > 0 ? 'scored' : 'na',
      panelSize: reviews.length,
      sameFamilyOnly: reviews.every((r) => r.sameFamily),
      notes,
    };
  }

  return out;
}

function mapReviewRow(row: Record<string, unknown>): SessionEvalReviewRecord {
  return {
    id: Number(row.id),
    evalId: Number(row.eval_id),
    sessionId: String(row.session_id),
    judgeId: String(row.judge_id),
    judgeRuntime: String(row.judge_runtime),
    judgeModel: String(row.judge_model),
    judgeFamily: String(row.judge_family ?? 'unknown'),
    sameFamily: Number(row.same_family ?? 0) === 1,
    panelSize: Number(row.panel_size ?? 1),
    snapshotMode: row.snapshot_mode as EvalSnapshotMode,
    blindPacketDigest: String(row.blind_packet_digest),
    proposedDifficulty:
      row.proposed_difficulty === null || row.proposed_difficulty === undefined
        ? null
        : (String(row.proposed_difficulty) as EvalDifficultyTier),
    dimensions: parseJsonArray<EvalDimensionEntry>(row.dimensions_json),
    findings: parseJsonArray<EvalReviewFindingItem>(row.findings_json),
    filteredNoTripleCount: Number(row.filtered_no_triple_count ?? 0),
    fnPenalized: Number(row.fn_penalized ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listSessionEvalReviews(db: Db, evalId: number): SessionEvalReviewRecord[] {
  const rows = db
    .prepare<Record<string, unknown>>(
      'SELECT * FROM session_eval_review WHERE eval_id = ? ORDER BY id ASC',
    )
    .all(evalId);
  return rows.map(mapReviewRow);
}

export function getSessionEvalDetail(db: Db, sessionId: string): SessionEvalDetail | null {
  const evalRec = getLatestSessionEval(db, sessionId);
  if (!evalRec) return null;
  const session = getAgentSession(db, sessionId);
  const item = evalRec.itemId ? getItem(db, evalRec.itemId) : null;
  const harvest = getSessionHarvest(db, sessionId);
  const humanOutcome: HumanOutcome = harvest?.humanOutcome ?? evalRec.humanOutcome ?? 'pending';
  const memories = listSessionMemoryEvals(db, evalRec.id);
  const rawReviews = listSessionEvalReviews(db, evalRec.id);
  const judgeSummaries =
    evalRec.difficultyBasis &&
    typeof evalRec.difficultyBasis === 'object' &&
    evalRec.difficultyBasis.judgeSummaries &&
    typeof evalRec.difficultyBasis.judgeSummaries === 'object' &&
    !Array.isArray(evalRec.difficultyBasis.judgeSummaries)
      ? (evalRec.difficultyBasis.judgeSummaries as Record<string, unknown>)
      : null;
  const escalationsMap =
    evalRec.difficultyBasis &&
    typeof evalRec.difficultyBasis === 'object' &&
    evalRec.difficultyBasis.escalations &&
    typeof evalRec.difficultyBasis.escalations === 'object' &&
    !Array.isArray(evalRec.difficultyBasis.escalations)
      ? (evalRec.difficultyBasis.escalations as Record<string, unknown>)
      : null;
  const escalationsByKeyMap =
    evalRec.difficultyBasis &&
    typeof evalRec.difficultyBasis === 'object' &&
    evalRec.difficultyBasis.escalationsByKey &&
    typeof evalRec.difficultyBasis.escalationsByKey === 'object' &&
    !Array.isArray(evalRec.difficultyBasis.escalationsByKey)
      ? (evalRec.difficultyBasis.escalationsByKey as Record<string, unknown>)
      : null;
  const reviews = rawReviews.map((rev) => {
    const storedSummary =
      judgeSummaries && typeof judgeSummaries[rev.judgeId] === 'string'
        ? (judgeSummaries[rev.judgeId] as string).trim()
        : '';
    const enrichedFindings = rev.findings.map((finding) => {
      const defectKey = computeFindingIdentityKey(finding);
      let escEntry = escalationsByKeyMap?.[defectKey];
      if (!escEntry && escalationsMap) {
        const legacy = escalationsMap[`${rev.id}:${finding.findingId}`];
        if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
          const legacyKey = (legacy as Record<string, unknown>).defectKey;
          if (typeof legacyKey !== 'string' || legacyKey === defectKey) {
            escEntry = legacy;
          }
        }
      }
      if (escEntry && typeof escEntry === 'object' && !Array.isArray(escEntry)) {
        const rec = escEntry as Record<string, unknown>;
        const escItemId = typeof rec.itemId === 'string' ? rec.itemId : null;
        const escSessionId = typeof rec.sessionId === 'string' ? rec.sessionId : null;
        if (escItemId) {
          return {
            ...finding,
            escalatedItemId: escItemId,
            ...(escSessionId ? { escalatedSessionId: escSessionId } : {}),
          };
        }
      }
      return finding;
    });
    return {
      ...rev,
      ...(storedSummary ? { summary: storedSummary } : {}),
      findings: enrichedFindings,
      dimensions: computeEffectiveReviewDimensions(evalRec, rev, memories, humanOutcome),
    };
  });
  const aggregatedDimensions = aggregateDimensions(evalRec, reviews, memories, humanOutcome);
  const rawTitle =
    item?.title?.trim() ||
    session?.title?.trim() ||
    session?.lastUserMessage?.split(/\r?\n/)[0]?.trim() ||
    '';
  const shortRepo = evalRec.projectKey
    ? evalRec.projectKey.split('/').pop() || evalRec.projectKey
    : 'Session';
  const contextTitle = rawTitle
    ? redactText(rawTitle).slice(0, 110)
    : `${shortRepo} · ${sessionId.slice(0, 8)}`;
  const rawTaskSummary =
    item?.description?.trim() || session?.lastUserMessage?.trim() || '';
  return {
    eval: evalRec,
    humanOutcome,
    reviews,
    memories,
    rubricVersion: 'v3.2',
    sessionContext: {
      title: contextTitle,
      taskSummary: rawTaskSummary ? redactText(rawTaskSummary).slice(0, 220) : null,
      branch: session?.branch ?? null,
      itemId: evalRec.itemId,
      projectKey: evalRec.projectKey,
      origin: session?.origin ?? null,
    },
    aggregatedDimensions,
  };
}

/**
 * Strip the multi-MB blind-packet / survival fields from an HTTP-bound eval detail.
 * `getSessionEvalDetail` keeps them for internal use; no API consumer renders them.
 */
export function toTransportEvalDetail(detail: SessionEvalDetail): SessionEvalDetail {
  return {
    ...detail,
    eval: { ...detail.eval, frozenDiffText: '', lineFingerprints: {}, patchIds: [] },
  };
}

export function listLatestSessionEvals(
  db: Db,
  opts: { projectKey?: string; modelId?: string; limit?: number } = {},
): SessionEvalRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.projectKey) {
    clauses.push('se.project_key = ?');
    params.push(opts.projectKey);
  }
  if (opts.modelId) {
    clauses.push('se.model_id = ?');
    params.push(opts.modelId);
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = db
    .prepare<{ id: number }>(
      `SELECT se.id
         FROM latest_session_eval se
         ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY se.evaluated_at DESC, se.id DESC
        LIMIT ?`,
    )
    .all(...params, limit);
  const results: SessionEvalRecord[] = [];
  for (const r of rows) {
    const rec = getSessionEvalById(db, r.id);
    // List endpoint: drop the multi-MB blind-packet / survival fields (same reason as
    // `toTransportEvalDetail`) so a 50-row page cannot carry 50 frozen diffs.
    if (rec) results.push({ ...rec, frozenDiffText: '', lineFingerprints: {}, patchIds: [] });
  }
  return results;
}

export function listEvalSessionSummaries(
  db: Db,
  opts: {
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
    now?: Date;
  } = {},
): EvalSessionSummaryResponse {
  const windowDays = Math.min(Math.max(Math.round(opts.windowDays ?? 30), 1), 365);
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const filter: EvalSessionSummaryFilter = opts.filter ?? 'reviewed';
  const difficultyGroup: EvalSessionSummaryDifficultyGroup = opts.difficultyGroup ?? 'all';
  const difficultyTier = opts.difficultyTier;
  const limit = Math.min(Math.max(Math.round(opts.limit ?? 10), 1), 100);
  const offset = Math.max(Math.round(opts.offset ?? 0), 0);
  const projectKey = opts.projectKey?.trim() || undefined;
  const modelFilter = opts.modelId?.trim() || undefined;
  const judgeFilter = opts.judgeModel?.trim() || undefined;
  const crossFamilyOnly = opts.crossFamilyOnly === true;

  const baseClauses = ['se.evaluated_at >= ?'];
  const baseParams: unknown[] = [since];
  if (projectKey) {
    baseClauses.push('se.project_key = ?');
    baseParams.push(projectKey);
  }
  const whereSql = baseClauses.join(' AND ');

  interface SummaryJoinRow {
    id: number;
    session_id: string;
    item_id: string | null;
    project_key: string | null;
    harness: string;
    model_id: string | null;
    model_family: EvalModelFamily;
    difficulty_tier: EvalDifficultyTier | null;
    difficulty_basis_json: string | null;
    task_kind: EvalTaskKind;
    verification_tier: EvalVerificationTier;
    diff_files_count: number;
    lines_added: number;
    lines_removed: number;
    pre_dirty_violations: number;
    signal_coverage_json: string | null;
    survival_rate_7d: number | null;
    reverted: number;
    evaluated_at: string;
    item_title: string | null;
    session_title: string | null;
    last_user_message: string | null;
    human_outcome: HumanOutcome | null;
    has_harvest: number;
  }

  const rows = db
    .prepare<SummaryJoinRow>(
      `SELECT se.id,
              se.session_id,
              se.item_id,
              se.project_key,
              se.harness,
              se.model_id,
              se.model_family,
              se.difficulty_tier,
              se.difficulty_basis_json,
              se.task_kind,
              se.verification_tier,
              se.diff_files_count,
              se.lines_added,
              se.lines_removed,
              se.pre_dirty_violations,
              se.signal_coverage_json,
              se.survival_rate_7d,
              se.reverted,
              se.evaluated_at,
              i.title AS item_title,
              s.title AS session_title,
              s.last_user_message AS last_user_message,
              sh.human_outcome AS human_outcome,
              CASE WHEN sh.session_id IS NOT NULL THEN 1 ELSE 0 END AS has_harvest
         FROM latest_session_eval se
         LEFT JOIN agent_session s ON s.session_id = se.session_id
         LEFT JOIN item i ON i.id = se.item_id
         LEFT JOIN session_harvest sh ON sh.session_id = se.session_id
        WHERE ${whereSql}
        ORDER BY se.evaluated_at DESC, se.id DESC`,
    )
    .all(...baseParams);

  const basisByEvalId = new Map<
    number,
    {
      judgeSummaries: Record<string, string>;
      escalations: Record<string, { itemId: string; defectKey?: string }>;
      escalationsByKey: Record<string, string>;
    }
  >();
  for (const row of rows) {
    const basis =
      (row.difficulty_basis_json ? tryParseJsonObject(row.difficulty_basis_json) : null) ?? {};
    const rawSummaries =
      basis.judgeSummaries &&
      typeof basis.judgeSummaries === 'object' &&
      !Array.isArray(basis.judgeSummaries)
        ? (basis.judgeSummaries as Record<string, unknown>)
        : null;
    const rawEscalations =
      basis.escalations &&
      typeof basis.escalations === 'object' &&
      !Array.isArray(basis.escalations)
        ? (basis.escalations as Record<string, unknown>)
        : null;
    const rawEscalationsByKey =
      basis.escalationsByKey &&
      typeof basis.escalationsByKey === 'object' &&
      !Array.isArray(basis.escalationsByKey)
        ? (basis.escalationsByKey as Record<string, unknown>)
        : null;
    const judgeSummaries: Record<string, string> = {};
    if (rawSummaries) {
      for (const [k, v] of Object.entries(rawSummaries)) {
        if (typeof v === 'string' && v.trim()) judgeSummaries[k] = v.trim();
      }
    }
    const escalations: Record<string, { itemId: string; defectKey?: string }> = {};
    if (rawEscalations) {
      for (const [k, v] of Object.entries(rawEscalations)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const rec = v as Record<string, unknown>;
          const itemId = rec.itemId;
          if (typeof itemId === 'string' && itemId.trim()) {
            escalations[k] = {
              itemId: itemId.trim(),
              ...(typeof rec.defectKey === 'string' ? { defectKey: rec.defectKey } : {}),
            };
          }
        }
      }
    }
    const escalationsByKey: Record<string, string> = {};
    if (rawEscalationsByKey) {
      for (const [k, v] of Object.entries(rawEscalationsByKey)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const itemId = (v as Record<string, unknown>).itemId;
          if (typeof itemId === 'string' && itemId.trim()) {
            escalationsByKey[k] = itemId.trim();
          }
        }
      }
    }
    basisByEvalId.set(row.id, { judgeSummaries, escalations, escalationsByKey });
  }

  const reviewRows = db
    .prepare<{
      id: number;
      eval_id: number;
      judge_id: string;
      judge_model: string;
      same_family: number;
      findings_json: string;
    }>(
      `SELECT r.id, r.eval_id, r.judge_id, r.judge_model, r.same_family, r.findings_json
         FROM session_eval_review r
         JOIN latest_session_eval se ON se.id = r.eval_id
        WHERE ${whereSql}
        ORDER BY r.id ASC`,
    )
    .all(...baseParams);

  interface JudgeReviewBucket {
    reviewCount: number;
    crossFamilyReviewCount: number;
    findingCount: number;
    pendingFindingCount: number;
    activeFindingCount: number;
    mustFixCount: number;
    shouldFixCount: number;
    escalatedItemIds: string[];
    crossFamilyFindingCount: number;
    crossFamilyPendingFindingCount: number;
    crossFamilyActiveFindingCount: number;
    crossFamilyMustFixCount: number;
    crossFamilyShouldFixCount: number;
    crossFamilyEscalatedItemIds: string[];
  }

  const pushUnique = (list: string[], id: string | null | undefined) => {
    const clean = id?.trim();
    if (clean && !list.includes(clean)) list.push(clean);
  };

  const reviewMeta = new Map<
    number,
    {
      judgeModels: string[];
      reviewCount: number;
      crossFamilyReviewCount: number;
      sameFamilyReviewCount: number;
      findingCount: number;
      pendingFindingCount: number;
      activeFindingCount: number;
      mustFixCount: number;
      shouldFixCount: number;
      escalatedItemIds: string[];
      crossFamilyFindingCount: number;
      crossFamilyPendingFindingCount: number;
      crossFamilyActiveFindingCount: number;
      crossFamilyMustFixCount: number;
      crossFamilyShouldFixCount: number;
      crossFamilyEscalatedItemIds: string[];
      byJudge: Map<string, JudgeReviewBucket>;
    }
  >();
  for (const r of reviewRows) {
    let meta = reviewMeta.get(r.eval_id);
    if (!meta) {
      meta = {
        judgeModels: [],
        reviewCount: 0,
        crossFamilyReviewCount: 0,
        sameFamilyReviewCount: 0,
        findingCount: 0,
        pendingFindingCount: 0,
        activeFindingCount: 0,
        mustFixCount: 0,
        shouldFixCount: 0,
        escalatedItemIds: [],
        crossFamilyFindingCount: 0,
        crossFamilyPendingFindingCount: 0,
        crossFamilyActiveFindingCount: 0,
        crossFamilyMustFixCount: 0,
        crossFamilyShouldFixCount: 0,
        crossFamilyEscalatedItemIds: [],
        byJudge: new Map(),
      };
      reviewMeta.set(r.eval_id, meta);
    }
    const isSameFamily = Number(r.same_family ?? 0) === 1;
    meta.reviewCount += 1;
    if (isSameFamily) meta.sameFamilyReviewCount += 1;
    else meta.crossFamilyReviewCount += 1;
    if (r.judge_model && !meta.judgeModels.includes(r.judge_model)) {
      meta.judgeModels.push(r.judge_model);
    }
    const findings = parseJsonArray<EvalReviewFindingItem>(r.findings_json);
    const evalBasis = basisByEvalId.get(r.eval_id);
    let pendingInReview = 0;
    let activeInReview = 0;
    let mustFixInReview = 0;
    let shouldFixInReview = 0;
    const escalatedInReview: string[] = [];
    for (const f of findings) {
      if (!f.userVerdict) pendingInReview += 1;
      if (f.userVerdict !== 'false_positive') {
        activeInReview += 1;
        if (f.severity === 'must_fix') mustFixInReview += 1;
        else if (f.severity === 'should_fix') shouldFixInReview += 1;
      }
      const dKey = computeFindingIdentityKey(f);
      const legacyEsc = evalBasis?.escalations[`${r.id}:${f.findingId}`];
      const legacyMatch =
        legacyEsc && (!legacyEsc.defectKey || legacyEsc.defectKey === dKey)
          ? legacyEsc.itemId
          : undefined;
      const resolvedEscId = evalBasis?.escalationsByKey[dKey] ?? legacyMatch ?? f.escalatedItemId;
      pushUnique(escalatedInReview, resolvedEscId);
      pushUnique(meta.escalatedItemIds, resolvedEscId);
      if (!isSameFamily) pushUnique(meta.crossFamilyEscalatedItemIds, resolvedEscId);
    }
    meta.findingCount += findings.length;
    meta.pendingFindingCount += pendingInReview;
    meta.activeFindingCount += activeInReview;
    meta.mustFixCount += mustFixInReview;
    meta.shouldFixCount += shouldFixInReview;
    if (!isSameFamily) {
      meta.crossFamilyFindingCount += findings.length;
      meta.crossFamilyPendingFindingCount += pendingInReview;
      meta.crossFamilyActiveFindingCount += activeInReview;
      meta.crossFamilyMustFixCount += mustFixInReview;
      meta.crossFamilyShouldFixCount += shouldFixInReview;
    }

    if (r.judge_model) {
      let jBucket = meta.byJudge.get(r.judge_model);
      if (!jBucket) {
        jBucket = {
          reviewCount: 0,
          crossFamilyReviewCount: 0,
          findingCount: 0,
          pendingFindingCount: 0,
          activeFindingCount: 0,
          mustFixCount: 0,
          shouldFixCount: 0,
          escalatedItemIds: [],
          crossFamilyFindingCount: 0,
          crossFamilyPendingFindingCount: 0,
          crossFamilyActiveFindingCount: 0,
          crossFamilyMustFixCount: 0,
          crossFamilyShouldFixCount: 0,
          crossFamilyEscalatedItemIds: [],
        };
        meta.byJudge.set(r.judge_model, jBucket);
      }
      jBucket.reviewCount += 1;
      jBucket.findingCount += findings.length;
      jBucket.pendingFindingCount += pendingInReview;
      jBucket.activeFindingCount += activeInReview;
      jBucket.mustFixCount += mustFixInReview;
      jBucket.shouldFixCount += shouldFixInReview;
      for (const eid of escalatedInReview) pushUnique(jBucket.escalatedItemIds, eid);
      if (Number(r.same_family ?? 0) === 0) {
        jBucket.crossFamilyReviewCount += 1;
        jBucket.crossFamilyFindingCount += findings.length;
        jBucket.crossFamilyPendingFindingCount += pendingInReview;
        jBucket.crossFamilyActiveFindingCount += activeInReview;
        jBucket.crossFamilyMustFixCount += mustFixInReview;
        jBucket.crossFamilyShouldFixCount += shouldFixInReview;
        for (const eid of escalatedInReview) pushUnique(jBucket.crossFamilyEscalatedItemIds, eid);
      }
    }
  }

  // Apply scope filters (model / judge / difficulty) BEFORE computing `counts` & `health`
  // so header stats and section pills ALWAYS match the visible list (#UI-same-source).
  // Also align mixed cross-family + same-family sessions with leaderboard/escalation (#14):
  // when cross-family reviews exist, use cross-family finding counts as primary.
  const effectiveCountsFor = (meta: ReturnType<typeof reviewMeta.get>, jBucket?: JudgeReviewBucket) => {
    if (jBucket) {
      return {
        reviewCount: crossFamilyOnly ? jBucket.crossFamilyReviewCount : jBucket.reviewCount,
        findingCount: crossFamilyOnly ? jBucket.crossFamilyFindingCount : jBucket.findingCount,
        pendingFindingCount: crossFamilyOnly
          ? jBucket.crossFamilyPendingFindingCount
          : jBucket.pendingFindingCount,
        activeFindingCount: crossFamilyOnly
          ? jBucket.crossFamilyActiveFindingCount
          : jBucket.activeFindingCount,
        mustFixCount: crossFamilyOnly ? jBucket.crossFamilyMustFixCount : jBucket.mustFixCount,
        shouldFixCount: crossFamilyOnly ? jBucket.crossFamilyShouldFixCount : jBucket.shouldFixCount,
        escalatedItemIds: crossFamilyOnly
          ? jBucket.crossFamilyEscalatedItemIds
          : jBucket.escalatedItemIds,
      };
    }
    if (!meta) {
      return {
        reviewCount: 0,
        findingCount: 0,
        pendingFindingCount: 0,
        activeFindingCount: 0,
        mustFixCount: 0,
        shouldFixCount: 0,
        escalatedItemIds: [] as string[],
      };
    }
    const useCross = meta.crossFamilyReviewCount > 0;
    return {
      reviewCount: meta.reviewCount,
      findingCount: useCross ? meta.crossFamilyFindingCount : meta.findingCount,
      pendingFindingCount: useCross ? meta.crossFamilyPendingFindingCount : meta.pendingFindingCount,
      activeFindingCount: useCross ? meta.crossFamilyActiveFindingCount : meta.activeFindingCount,
      mustFixCount: useCross ? meta.crossFamilyMustFixCount : meta.mustFixCount,
      shouldFixCount: useCross ? meta.crossFamilyShouldFixCount : meta.shouldFixCount,
      escalatedItemIds: useCross ? meta.crossFamilyEscalatedItemIds : meta.escalatedItemIds,
    };
  };

  const scopedRows = rows.filter((row) => {
    const meta = reviewMeta.get(row.id);
    const jBucket = judgeFilter ? meta?.byJudge.get(judgeFilter) : undefined;
    if (judgeFilter) {
      if (!jBucket) return false;
      if (crossFamilyOnly && jBucket.crossFamilyReviewCount === 0) return false;
    }
    if (modelFilter) {
      const effectiveModel = (row.model_id ?? '').trim() || row.harness;
      if (effectiveModel !== modelFilter) return false;
    }
    if (difficultyTier) {
      if (row.difficulty_tier !== difficultyTier) return false;
    } else if (difficultyGroup === 'routine') {
      if (row.difficulty_tier !== 'L1' && row.difficulty_tier !== 'L2') return false;
    } else if (difficultyGroup === 'hard') {
      if (row.difficulty_tier !== 'L3' && row.difficulty_tier !== 'L4') return false;
    }
    return true;
  });

  let reviewed = 0;
  let pendingOutcome = 0;
  let pendingFindings = 0;
  let sessionsWithPendingFindings = 0;
  let sessionsWithIssues = 0;
  let activeFindings = 0;
  let mustFixFindings = 0;
  let escalatedSessions = 0;
  const escalatedBugSet = new Set<string>();

  for (const row of scopedRows) {
    const meta = reviewMeta.get(row.id);
    const jBucket = judgeFilter ? meta?.byJudge.get(judgeFilter) : undefined;
    const eff = effectiveCountsFor(meta, jBucket);
    if (eff.reviewCount > 0) reviewed += 1;
    if (eff.pendingFindingCount > 0) {
      pendingFindings += eff.pendingFindingCount;
      sessionsWithPendingFindings += 1;
    }
    if (eff.activeFindingCount > 0 || eff.escalatedItemIds.length > 0) {
      sessionsWithIssues += 1;
      activeFindings += eff.activeFindingCount;
      mustFixFindings += eff.mustFixCount;
    }
    if (eff.escalatedItemIds.length > 0) {
      escalatedSessions += 1;
      for (const eid of eff.escalatedItemIds) escalatedBugSet.add(eid);
    }
    if (row.has_harvest === 1 && (row.human_outcome ?? 'pending') === 'pending') {
      pendingOutcome += 1;
    }
  }

  const filtered = scopedRows.filter((row) => {
    const meta = reviewMeta.get(row.id);
    const jBucket = judgeFilter ? meta?.byJudge.get(judgeFilter) : undefined;
    const eff = effectiveCountsFor(meta, jBucket);
    if (filter === 'issues') {
      if (eff.activeFindingCount === 0 && eff.escalatedItemIds.length === 0) return false;
    }
    if (filter === 'escalated') {
      if (eff.escalatedItemIds.length === 0) return false;
    }
    if (filter === 'reviewed') {
      if (eff.reviewCount === 0) return false;
    }
    if (filter === 'pending_findings') {
      if (eff.pendingFindingCount === 0) return false;
    }
    if (
      filter === 'pending_outcome' &&
      (row.has_harvest !== 1 || (row.human_outcome ?? 'pending') !== 'pending')
    ) {
      return false;
    }
    return true;
  });

  const pageRows = filtered.slice(offset, offset + limit);
  const summaries: EvalSessionSummary[] = [];
  for (const row of pageRows) {
    const evalRec = getSessionEvalById(db, row.id);
    if (!evalRec) continue;
    const humanOutcome: HumanOutcome = row.human_outcome ?? 'pending';
    const memories = listSessionMemoryEvals(db, evalRec.id);
    const rawReviews = listSessionEvalReviews(db, evalRec.id);
    const reviews = rawReviews.map((rev) => ({
      ...rev,
      dimensions: computeEffectiveReviewDimensions(evalRec, rev, memories, humanOutcome),
    }));
    const agg = aggregateDimensions(evalRec, reviews, memories, humanOutcome);
    const meta = reviewMeta.get(row.id);
    const jBucket = judgeFilter ? meta?.byJudge.get(judgeFilter) : undefined;
    const eff = effectiveCountsFor(meta, jBucket);
    const evalBasis = basisByEvalId.get(row.id);
    const primarySummary =
      rawReviews
        .map((rev) => evalBasis?.judgeSummaries[rev.judgeId] ?? rev.summary?.trim() ?? '')
        .find((s) => s.length > 0) ?? null;

    const rawTitle =
      row.item_title?.trim() ||
      row.session_title?.trim() ||
      row.last_user_message?.split(/\r?\n/)[0]?.trim() ||
      '';
    const shortRepo = row.project_key ? row.project_key.split('/').pop() || row.project_key : 'Session';
    const title = rawTitle ? redactText(rawTitle).slice(0, 110) : `${shortRepo} · ${row.session_id.slice(0, 8)}`;

    let signalCoverage: Record<string, SignalCoverageState> = {};
    if (row.signal_coverage_json) {
      const parsedCov = tryParseJsonObject(row.signal_coverage_json);
      if (parsedCov) {
        signalCoverage = parsedCov as Record<string, SignalCoverageState>;
      }
    }

    const crossFamilyReviewCount = meta?.crossFamilyReviewCount ?? 0;
    const sameFamilyReviewCount = meta?.sameFamilyReviewCount ?? 0;

    summaries.push({
      id: row.id,
      sessionId: row.session_id,
      itemId: row.item_id,
      title,
      projectKey: row.project_key,
      modelId: row.model_id,
      modelFamily: row.model_family,
      harness: row.harness,
      difficultyTier: row.difficulty_tier,
      taskKind: row.task_kind,
      evaluatedAt: row.evaluated_at,
      humanOutcome: row.has_harvest === 1 ? humanOutcome : null,
      verificationTier: row.verification_tier,
      canMarkOutcome: row.has_harvest === 1,
      judgeModels: meta?.judgeModels ?? [],
      reviewCount: eff.reviewCount,
      crossFamilyReviewCount,
      sameFamilyReviewCount,
      sameFamilyOnly: eff.reviewCount > 0 && crossFamilyReviewCount === 0,
      panelSize: eff.reviewCount,
      findingCount: eff.findingCount,
      pendingFindingCount: eff.pendingFindingCount,
      activeFindingCount: eff.activeFindingCount,
      mustFixCount: eff.mustFixCount,
      shouldFixCount: eff.shouldFixCount,
      escalatedItemIds: eff.escalatedItemIds,
      primarySummary,
      diffFilesCount: Number(row.diff_files_count ?? 0),
      linesAdded: Number(row.lines_added ?? 0),
      linesRemoved: Number(row.lines_removed ?? 0),
      preDirtyViolations: Number(row.pre_dirty_violations ?? 0),
      signalCoverage,
      survivalRate7d: typeof row.survival_rate_7d === 'number' ? row.survival_rate_7d : null,
      reverted: Number(row.reverted ?? 0) === 1,
      dimensions: {
        understanding: { score: agg.understanding.score, status: agg.understanding.status },
        tool_use: { score: agg.tool_use.score, status: agg.tool_use.status },
        reasoning: { score: agg.reasoning.score, status: agg.reasoning.status },
        problem_solving: { score: agg.problem_solving.score, status: agg.problem_solving.status },
      },
    });
  }

  return {
    evals: summaries,
    total: filtered.length,
    windowDays,
    counts: {
      evaluated: scopedRows.length,
      reviewed,
      pendingOutcome,
      pendingFindings,
      sessionsWithPendingFindings,
    },
    health: {
      sessionsWithIssues,
      activeFindings,
      mustFixFindings,
      escalatedSessions,
      escalatedBugs: escalatedBugSet.size,
    },
  };
}

/**
 * Reversible human verdict on a specific finding (`confirmed` | `false_positive`).
 * Updates `findings_json` in place with 0 LLM calls so effective star scores restore losslessly.
 */
export function submitFindingFeedback(
  db: Db,
  input: {
    sessionId?: string;
    reviewId: number;
    findingId: string;
    verdict: 'confirmed' | 'false_positive';
  },
): SessionEvalDetail {
  if (input.verdict !== 'confirmed' && input.verdict !== 'false_positive') {
    throw new ValidationError("verdict must be 'confirmed' or 'false_positive'");
  }
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM session_eval_review WHERE id = ?')
    .get(input.reviewId);
  if (!row) {
    throw new NotFoundError(`Session eval review not found: ${input.reviewId}`);
  }
  const review = mapReviewRow(row);
  if (input.sessionId && review.sessionId !== input.sessionId) {
    throw new NotFoundError(
      `Session eval review #${input.reviewId} does not belong to session ${input.sessionId}`,
    );
  }
  let matched = false;
  const updatedFindings = review.findings.map((f) => {
    if (f.findingId === input.findingId) {
      matched = true;
      return { ...f, userVerdict: input.verdict };
    }
    return f;
  });
  if (!matched) {
    throw new NotFoundError(
      `Finding '${input.findingId}' not found on review #${input.reviewId}`,
    );
  }

  db.prepare(
    'UPDATE session_eval_review SET findings_json = ?, updated_at = ? WHERE id = ?',
  ).run(JSON.stringify(updatedFindings), nowIso(), review.id);

  const detail = getSessionEvalDetail(db, review.sessionId);
  if (!detail) {
    throw new NotFoundError(`Session eval not found for session ${review.sessionId}`);
  }
  return detail;
}

function buildBlindJudgeSystemPrompt(
  snapshotMode: EvalSnapshotMode,
  isolatedToFrozenDiff: boolean,
  locale: LocaleCode = 'en',
): string {
  const modeGuidance =
    snapshotMode === 'live_workspace' && !isolatedToFrozenDiff
      ? 'Snapshot mode: live_workspace. You may inspect repository files read-only to verify edge cases.'
      : snapshotMode === 'git_commit_snapshot' && !isolatedToFrozenDiff
        ? 'Snapshot mode: git_commit_snapshot. The working tree has moved since this session; inspect repository files ONLY via the provided historical git commit tools, never live disk.'
        : 'Snapshot mode: diff_only_snapshot (workspace has drifted). DO NOT guess unseen files; evaluate strictly from the embedded frozenDiffText, deterministicSignals, and verificationSummary.';

  const languageGuidance =
    locale === 'zh-CN'
      ? [
          'Output Language & Plain-Language Readability (MANDATORY):',
          '- Write ALL natural-language fields (`summary`, `dimensions[].rationale`, `findings[].title`, `findings[].trigger`, `findings[].consequence`, `memoryVerdicts[].evidence`) in clear, everyday Simplified Chinese (简体中文大白话) that a product manager or tech lead can understand in 3 seconds.',
          '- `summary`: 1 plain-Chinese sentence (20-55 chars) stating overall quality and the biggest user-facing risk. Do NOT dump raw C++/TS variable names or class signatures.',
          '- `findings[].title`: 10-26 Chinese characters stating the problem in plain words (e.g. "老师进教室时辅助引擎漏传 AppKey"). NEVER put a raw URL, file path, code snippet, or raw variable name like `m_bRecordFaild` as `title`.',
          '- `findings[].consequence`: 1 concise Chinese sentence describing the concrete user-visible failure or business impact (avoid raw symbol dumps).',
          '- `findings[].trigger`: concise Chinese description of what user action or runtime condition triggers the issue (exact method/parameter/URL names may appear in parentheses for engineers drilling into details).',
          '- `dimensions[].rationale`: 1-2 short Chinese sentences explaining why this star score was given.',
        ].join('\n')
      : [
          'Output Language & Plain-Language Readability (MANDATORY):',
          '- Write ALL natural-language fields (`summary`, `dimensions[].rationale`, `findings[].title`, `findings[].trigger`, `findings[].consequence`, `memoryVerdicts[].evidence`) in clear, concise plain English.',
          '- Lead with concrete user/business behavior rather than raw variable-name dumps.',
          '- `summary`: 1 concise sentence stating overall quality and the top risk (if any).',
          '- `findings[].title`: 5-12 words summarizing the defect cleanly. NEVER put a raw URL, file path, or code snippet as `title`.',
        ].join('\n');

  return [
    'You are an anonymous, impartial principal engineering reviewer performing a BLIND evaluation of an AI coding session.',
    'The contestant model identity has been redacted. Judge purely from factual engineering evidence.',
    modeGuidance,
    '',
    languageGuidance,
    '',
    'Scoring rules (1 / 3 / 5 discrete anchors ONLY):',
    '- understanding: did the contestant follow task requirements and valid project constraints?',
    '- tool_use: did it investigate before editing, avoid blind retries, and verify cleanly?',
    '- reasoning: root-cause depth & trade-off rigor (set baseAnchorScore=null if difficulty is L1).',
    '- problem_solving: final solution quality, edge-case coverage, and absence of defects.',
    '',
    'Strict Finding Triple Requirement:',
    'Every entry in findings[] MUST cite an exact filePath, positive integer lineStart (within the reviewed code/diff), a short human-readable title, concrete trigger condition, and concrete failure consequence. Vague style nits without trigger+consequence will be rejected.',
    'Link penalized dimensions cleanly via baseAnchorScore (before finding penalty) and penalizedByFindingIds[] referencing findingId values.',
    '',
    'Memory Attribution (if touchedMemories is provided):',
    'For each memory asset in touchedMemories, emit a memoryVerdicts entry with verdict in [helped, ignored_valid, misleading_stale, false_trigger, no_effect, confounded] and modelComplied (true/false/null).',
    'CRITICAL: If a valid rule was ignored by the contestant, emit ignored_valid (never blame the rule). If a memory was stale/wrong and the contestant caught it via source verification, emit misleading_stale with modelComplied=false.',
    '',
    'Pre-existing user dirty files (if excludedPreExistingUserDirtyFiles is present):',
    'These files were already modified by the human BEFORE this session and were deliberately excluded from frozenDiffText and changedFiles, because the contestant\'s own edits cannot be separated from the human\'s. Do NOT cite them as findings, and do NOT report their absence from the diff as a defect or a scope violation.',
    '',
    'Required JSON output schema (return ONLY this single JSON object, no markdown fences or extra prose):',
    '{',
    '  "proposedDifficulty": "L1" | "L2" | "L3" | "L4",',
    locale === 'zh-CN'
      ? '  "summary": "一句话中文总评：说明本次改动整体质量与最关键风险",'
      : '  "summary": "One-sentence plain overview of overall quality and top risk",',
    '  "dimensions": [',
    '    { "dimension": "understanding" | "tool_use" | "reasoning" | "problem_solving", "baseAnchorScore": 1 | 3 | 5 | null, "penalizedByFindingIds": ["F1"], "confidence": "high" | "medium" | "low", "evidenceRefs": [{ "kind": "file" | "tool" | "turn", "ref": "path/to/file", "line": 42 }], "rationale": "concise factual justification" }',
    '  ],',
    '  "findings": [',
    locale === 'zh-CN'
      ? '    { "findingId": "F1", "severity": "must_fix" | "should_fix" | "nit", "title": "简洁中文问题短标题", "filePath": "rel/path.ts", "lineStart": 42, "lineEnd": 48, "trigger": "什么操作或场景下会触发", "consequence": "会造成什么具体故障或业务后果" }'
      : '    { "findingId": "F1", "severity": "must_fix" | "should_fix" | "nit", "title": "Short plain-language defect headline", "filePath": "rel/path.ts", "lineStart": 42, "lineEnd": 48, "trigger": "concrete input/condition", "consequence": "concrete failure/bug" }',
    '  ],',
    '  "memoryVerdicts": [',
    '    { "assetKind": "rule" | "topic" | "doc_digest" | "root_cause" | "handoff", "assetId": "id", "verdict": "helped" | "ignored_valid" | "misleading_stale" | "false_trigger" | "no_effect" | "confounded", "modelComplied": true | false | null, "evidence": "short evidence" }',
    '  ]',
    '}',
  ].join('\n');
}

function buildBlindJudgeUserPrompt(packet: BlindEvalPacket): string {
  return `Evaluate the following anonymized session packet and output JSON only:\n\n${JSON.stringify(packet, null, 2)}`;
}

function normalizeJudgeSubmission(
  raw: Record<string, unknown>,
  fallbackModel: string,
  fallbackFamily: EvalModelFamily,
): EvalJudgementSubmission {
  const proposedRaw = typeof raw.proposedDifficulty === 'string' ? raw.proposedDifficulty : 'L2';
  const proposedDifficulty: EvalDifficultyTier = (
    EVAL_DIFFICULTY_TIERS as readonly string[]
  ).includes(proposedRaw)
    ? (proposedRaw as EvalDifficultyTier)
    : 'L2';

  const rawDims: unknown[] = Array.isArray(raw.dimensions)
    ? raw.dimensions
    : raw.dimensions && typeof raw.dimensions === 'object'
      ? Object.entries(raw.dimensions as Record<string, unknown>).map(([k, v]) =>
          v && typeof v === 'object' && !Array.isArray(v)
            ? { dimension: k, ...(v as Record<string, unknown>) }
            : { dimension: k, baseAnchorScore: v },
        )
      : [];
  const dimensions: EvalJudgementSubmission['dimensions'] = [];
  const seenDims = new Set<EvalDimensionKey>();
  for (const item of rawDims) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const d = item as Record<string, unknown>;
    const dimName = typeof d.dimension === 'string' ? d.dimension : '';
    if (!VALID_DIMENSIONS.has(dimName as EvalDimensionKey)) continue;
    const key = dimName as EvalDimensionKey;
    if (seenDims.has(key)) continue;
    seenDims.add(key);

    const rawScore = d.baseAnchorScore ?? d.score;
    const baseAnchorScore: 1 | 3 | 5 | null =
      rawScore === null || rawScore === undefined
        ? null
        : typeof rawScore === 'number' && Number.isFinite(rawScore)
          ? snapToAnchorScore(rawScore)
          : null;

    const penalizedByFindingIds = Array.isArray(d.penalizedByFindingIds)
      ? d.penalizedByFindingIds
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      : [];
    const confidence =
      d.confidence === 'high' || d.confidence === 'medium' || d.confidence === 'low'
        ? d.confidence
        : 'medium';
    const evidenceRefs = Array.isArray(d.evidenceRefs)
      ? d.evidenceRefs
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
          .slice(0, 10)
          .map((e) => ({
            kind: (e.kind === 'turn' || e.kind === 'tool' || e.kind === 'file'
              ? e.kind
              : 'file') as 'turn' | 'tool' | 'file',
            ref: String(e.ref ?? '').slice(0, 200),
            ...(typeof e.line === 'number' && Number.isInteger(e.line) && e.line > 0
              ? { line: e.line }
              : {}),
          }))
      : [];
    const rationale = typeof d.rationale === 'string' ? redactText(d.rationale).slice(0, 600) : '';

    dimensions.push({
      dimension: key,
      baseAnchorScore,
      penalizedByFindingIds,
      confidence,
      evidenceRefs,
      rationale,
    });
  }

  // Ensure all 4 canonical dimensions exist — NEVER fabricate a 3-star score for omitted dimensions
  for (const dim of ['understanding', 'tool_use', 'reasoning', 'problem_solving'] as const) {
    if (!seenDims.has(dim)) {
      dimensions.push({
        dimension: dim,
        baseAnchorScore: null,
        penalizedByFindingIds: [],
        confidence: 'low',
        evidenceRefs: [],
        rationale: 'Omitted by judge (N/A)',
      });
    }
  }

  const rawFindings = Array.isArray(raw.findings) ? raw.findings : [];
  const findings: EvalJudgementSubmission['findings'] = rawFindings
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => {
      const title = typeof f.title === 'string' && f.title.trim() ? redactText(f.title.trim()).slice(0, 120) : undefined;
      return {
        findingId: typeof f.findingId === 'string' ? f.findingId.trim() : '',
        severity: String(f.severity ?? '').trim() as 'must_fix' | 'should_fix' | 'nit',
        ...(title ? { title } : {}),
        filePath: typeof f.filePath === 'string' ? f.filePath : '',
        lineStart: Number(f.lineStart ?? 0),
        ...(typeof f.lineEnd === 'number' && Number.isInteger(f.lineEnd)
          ? { lineEnd: f.lineEnd }
          : {}),
        trigger: typeof f.trigger === 'string' ? f.trigger : '',
        consequence: typeof f.consequence === 'string' ? f.consequence : '',
      };
    });

  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? redactText(raw.summary.trim()).slice(0, 300)
      : undefined;

  const rawMem = Array.isArray(raw.memoryVerdicts) ? raw.memoryVerdicts : [];
  const memoryVerdicts: NonNullable<EvalJudgementSubmission['memoryVerdicts']> = [];
  for (const m of rawMem) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const rec = m as Record<string, unknown>;
    const assetKind = String(rec.assetKind ?? '');
    const assetId = typeof rec.assetId === 'string' ? rec.assetId.trim() : String(rec.assetId ?? '').trim();
    const verdict = String(rec.verdict ?? '');
    if (
      !VALID_MEMORY_KINDS.has(assetKind as EvalMemoryAssetKind) ||
      !assetId ||
      !VALID_JUDGE_MEMORY_VERDICTS.has(verdict as Exclude<EvalMemoryVerdict, 'pending'>)
    ) {
      continue;
    }
    memoryVerdicts.push({
      assetKind: assetKind as EvalMemoryAssetKind,
      assetId,
      verdict: verdict as Exclude<EvalMemoryVerdict, 'pending'>,
      modelComplied: typeof rec.modelComplied === 'boolean' ? rec.modelComplied : null,
      evidence: typeof rec.evidence === 'string' ? redactText(rec.evidence).slice(0, 400) : '',
    });
  }

  return {
    judgeModel:
      typeof raw.judgeModel === 'string' && raw.judgeModel.trim()
        ? raw.judgeModel.trim()
        : fallbackModel,
    judgeFamily:
      typeof raw.judgeFamily === 'string' &&
      (EVAL_MODEL_FAMILIES as readonly string[]).includes(raw.judgeFamily)
        ? raw.judgeFamily
        : fallbackFamily,
    proposedDifficulty,
    ...(summary ? { summary } : {}),
    dimensions,
    findings,
    ...(memoryVerdicts.length > 0 ? { memoryVerdicts } : {}),
  };
}

function resolveJudgeApiKey(judge: EvalJudgeConfig): string | undefined {
  if (judge.tokenFile && existsSync(judge.tokenFile)) {
    try {
      const k = readFileSync(judge.tokenFile, 'utf8').trim();
      if (k) return k;
    } catch {
      // fall through
    }
  }
  const envName = judge.envVar ?? findAiPreset(judge.preset)?.envVar;
  if (envName && process.env[envName]?.trim()) {
    return process.env[envName]!.trim();
  }
  const install = readInstallation().config;
  if (
    install?.ai.tokenFile &&
    install.ai.baseUrl &&
    judge.baseUrl &&
    install.ai.baseUrl.replace(/\/+$/, '') === judge.baseUrl.replace(/\/+$/, '') &&
    existsSync(install.ai.tokenFile)
  ) {
    try {
      const k = readFileSync(install.ai.tokenFile, 'utf8').trim();
      if (k) return k;
    } catch {
      // fall through
    }
  }
  const managed = managedAiTokenPath();
  if (
    !envName &&
    existsSync(managed) &&
    install?.ai.baseUrl &&
    judge.baseUrl &&
    install.ai.baseUrl.replace(/\/+$/, '') === judge.baseUrl.replace(/\/+$/, '')
  ) {
    try {
      const k = readFileSync(managed, 'utf8').trim();
      if (k) return k;
    } catch {
      // ignore
    }
  }
  return undefined;
}

function buildApiJudgeTools(
  snapshotMode: EvalSnapshotMode,
  effectiveCwd: string | null,
  postHeadSha: string | null,
  securityPolicy?: PluginSecurityPolicy,
): {
  tools: AgentToolDefinition[];
  execute: (name: string, input: Record<string, unknown>) => Promise<string>;
} {
  if (snapshotMode === 'diff_only_snapshot' || !effectiveCwd) {
    return {
      tools: [],
      execute: async () => 'Repository read tools are disabled in diff_only_snapshot mode.',
    };
  }

  const tools: AgentToolDefinition[] = [
    {
      name: 'read_file_range',
      description:
        snapshotMode === 'git_commit_snapshot'
          ? 'Read a line range of a repository file strictly from the frozen git commit snapshot.'
          : 'Read a line range of a repository file (read-only).',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Repository-relative file path' },
          startLine: { type: 'integer', description: '1-based start line (default 1)' },
          endLine: { type: 'integer', description: '1-based end line (default startLine + 120)' },
        },
      },
    },
    {
      name: 'grep_repo',
      description:
        snapshotMode === 'git_commit_snapshot'
          ? 'Search for a text pattern strictly inside the frozen git commit snapshot.'
          : 'Search for a text pattern in the repository (read-only).',
      parameters: {
        type: 'object',
        required: ['pattern'],
        properties: {
          pattern: { type: 'string', description: 'Literal pattern to search' },
          path: { type: 'string', description: 'Optional relative path filter' },
        },
      },
    },
  ];

  const root = resolve(effectiveCwd);
  const extraLeakGlobs = securityPolicy?.extraLeakPathGlobs ?? [];
  const redactOpts = {
    preserveSignedMediaHost: securityPolicy?.preserveSignedMediaHost,
  };

  const execute = async (name: string, input: Record<string, unknown>): Promise<string> => {
    if (name === 'read_file_range') {
      const rel = normalizeRelPath(String(input.path ?? ''));
      if (!rel || rel.split('/').includes('..')) return 'Error: invalid repository-relative path';
      if (isSensitiveRelativePath(rel, extraLeakGlobs)) {
        return `Error: access denied to sensitive credential file: ${rel}`;
      }
      const startLine = Math.max(1, Number(input.startLine ?? 1) || 1);
      const endLine = Math.min(startLine + 200, Math.max(startLine, Number(input.endLine ?? startLine + 120) || startLine + 120));

      let content: string | null = null;
      if (snapshotMode === 'git_commit_snapshot') {
        if (!postHeadSha) return 'Error: missing postHeadSha for git_commit_snapshot';
        const res = runGitSafe(root, ['show', `${postHeadSha}:${rel}`]);
        if (!res.ok) return `Error: file not found at commit ${postHeadSha.slice(0, 12)}: ${rel}`;
        content = res.stdout;
      } else {
        // Strictly reject symlinks and out-of-root paths via lstat + realpath
        content = readRegularFileInsideRoot(root, rel);
        if (content === null) {
          return `Error: file not found or outside repository root (symlinks blocked): ${rel}`;
        }
      }

      // Line-preserving full-file redaction BEFORE slicing so multi-line PEM private keys
      // never leak across slices AND original 1-based line numbers remain exact!
      const fullyRedacted = redactCredentialsPreservingLines(content, redactOpts);
      const lines = fullyRedacted.split(/\r?\n/);
      const slice = lines
        .slice(startLine - 1, endLine)
        .map((line, i) => `${startLine + i}: ${line}`)
        .join('\n');
      return slice || '(empty range)';
    }

    if (name === 'grep_repo') {
      const pattern = String(input.pattern ?? '').trim().slice(0, 120);
      if (!pattern) return 'Error: pattern is required';
      const pathFilter =
        typeof input.path === 'string' && input.path.trim()
          ? normalizeRelPath(input.path)
          : null;
      if (pathFilter && (pathFilter.split('/').includes('..') || isSensitiveRelativePath(pathFilter, extraLeakGlobs))) {
        return `Error: access denied to sensitive or invalid path filter: ${pathFilter}`;
      }
      const args = ['grep', '-n', '-F', '--max-count=30', '-e', pattern];
      if (snapshotMode === 'git_commit_snapshot') {
        if (!postHeadSha) return 'Error: missing postHeadSha';
        args.push(postHeadSha);
      }
      if (pathFilter) {
        args.push('--', pathFilter);
      }
      const res = runGitSafe(root, args);
      if (!res.ok || !res.stdout.trim()) return '(no matches)';
      // Redact matched files at FULL-FILE scope before returning matching lines so middle lines
      // of multi-line PEM private keys never leak when grep matches only the key body.
      const redactedLinesByFile = new Map<string, string[] | null>();
      const loadRedactedFileLines = (filePath: string): string[] | null => {
        const cached = redactedLinesByFile.get(filePath);
        if (cached !== undefined) return cached;
        let fullText: string | null = null;
        if (snapshotMode === 'git_commit_snapshot' && postHeadSha) {
          const showRes = runGitSafe(root, ['show', `${postHeadSha}:${filePath}`]);
          fullText = showRes.ok ? showRes.stdout : null;
        } else {
          fullText = readRegularFileInsideRoot(root, filePath);
        }
        if (fullText === null) {
          redactedLinesByFile.set(filePath, null);
          return null;
        }
        const lines = redactCredentialsPreservingLines(fullText, redactOpts).split(/\r?\n/);
        redactedLinesByFile.set(filePath, lines);
        return lines;
      };

      const safeLines: string[] = [];
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        if (!rawLine) continue;
        // git grep output format: `<rev>:<path>:<line>:<text>` (commit snapshot) or `<path>:<line>:<text>`
        let remainder = rawLine;
        if (
          snapshotMode === 'git_commit_snapshot' &&
          postHeadSha &&
          remainder.startsWith(`${postHeadSha}:`)
        ) {
          remainder = remainder.slice(postHeadSha.length + 1);
        }
        const pathEnd = remainder.indexOf(':');
        if (pathEnd <= 0) continue;
        const matchedPath = normalizeRelPath(remainder.slice(0, pathEnd));
        if (!matchedPath || isSensitiveRelativePath(matchedPath, extraLeakGlobs)) continue;
        const afterPath = remainder.slice(pathEnd + 1);
        const lineEnd = afterPath.indexOf(':');
        const lineNum = lineEnd > 0 ? Number.parseInt(afterPath.slice(0, lineEnd), 10) : NaN;
        const fileLines = loadRedactedFileLines(matchedPath);
        if (fileLines === null) continue; // symlink or unreadable file blocked
        // Because `redactCredentialsPreservingLines` keeps exact 1-to-1 line numbering, any
        // out-of-range fallback NEVER leaks raw grep text!
        const redactedLineText =
          Number.isInteger(lineNum) && lineNum >= 1 && lineNum <= fileLines.length
            ? fileLines[lineNum - 1]!
            : '[REDACTED]';
        safeLines.push(
          Number.isInteger(lineNum)
            ? `${matchedPath}:${lineNum}:${redactedLineText}`
            : `${matchedPath}:${redactedLineText}`,
        );
      }
      if (safeLines.length === 0) return '(no matches)';
      return safeLines.join('\n').slice(0, 6000);
    }

    return `Error: unknown tool ${name}`;
  };

  return { tools, execute };
}

interface JudgeCandidate {
  id: string;
  runtime: string;
  kind: 'openai-compatible' | 'claude-cli' | 'codex-cli' | 'plugin';
  model: string;
  family: EvalModelFamily;
  sameFamily: boolean;
  config?: EvalJudgeConfig;
  cliAdapter?: AgentRuntimePlugin;
  pluginAdapter?: { pluginId: string; adapter: SessionEvaluatorAdapter };
}

export interface CliJudgeAvailability {
  claudeCli: { available: boolean; details: string };
  codexCli: { available: boolean; details: string };
}

export async function probeCliCrossJudges(options: {
  claude?: AgentRuntimePlugin;
  codex?: AgentRuntimePlugin;
} = {}): Promise<CliJudgeAvailability> {
  const claude = options.claude ?? createClaudeCliRuntime();
  const codex = options.codex ?? createCodexCliRuntime();
  const dummyCtx: RuntimeContext = {
    pluginId: 'builtin:session-eval',
    navmarkHome: readInstallation().home,
    kv: {
      get: () => null,
      set: () => {},
      delete: () => {},
      list: () => [],
    },
    audit: {
      recordStep: () => ({ id: 0 }),
      hasStepForTarget: () => false,
    },
    llm: {
      enabled: false,
      complete: async () => {
        throw new Error('not used');
      },
    },
    inbox: {
      queryRecentSignals: () => [],
      getCursor: () => null,
      setCursor: () => {},
    },
    git: {
      collectProjectSignals: async () => [],
    },
  };
  const [cStatus, xStatus] = await Promise.all([
    claude.probeStatus(dummyCtx).catch((e) => ({
      installed: false,
      reachable: false,
      details: String(e),
    })),
    codex.probeStatus(dummyCtx).catch((e) => ({
      installed: false,
      reachable: false,
      details: String(e),
    })),
  ]);
  return {
    claudeCli: { available: cStatus.installed && cStatus.reachable, details: cStatus.details ?? '' },
    codexCli: { available: xStatus.installed && xStatus.reachable, details: xStatus.details ?? '' },
  };
}

export interface RunSessionEvalOptions {
  endReason?: EvalEndReason;
  /** Evaluate a specific existing `session_eval.id` directly WITHOUT flushing newer staged epochs. */
  targetEvalId?: number;
  runJudges?: boolean;
  forceJudges?: boolean;
  evalConfigOverride?: Partial<InstallationEvalConfig>;
  pluginEvaluators?: Array<{ pluginId: string; adapter: SessionEvaluatorAdapter }>;
  pluginContextFactory?: (pluginId: string, signal?: AbortSignal) => PluginContext;
  cliRuntimes?: { claude?: AgentRuntimePlugin; codex?: AgentRuntimePlugin };
  fetchImpl?: typeof fetch;
  captureRunmarkImpl?: (cwd: string) => WorkspaceRunmark | null;
  securityPolicy?: PluginSecurityPolicy;
  runId?: string | null;
  locale?: LocaleCode;
  onRunSummary?: (summary: EvalJudgeRunSummary) => void;
}

function eligibleDifficultyTiers(minRequired: EvalDifficultyTier): EvalDifficultyTier[] {
  const minRank = DIFFICULTY_RANK[minRequired];
  return EVAL_DIFFICULTY_TIERS.filter((t) => DIFFICULTY_RANK[t] >= minRank);
}

function getEligibleEvalRank(
  db: Db,
  evalRec: SessionEvalRecord,
  evalCfg: InstallationEvalConfig,
): number {
  const tiers = eligibleDifficultyTiers(evalCfg.minDifficultyForJudges);
  const placeholders = tiers.map(() => '?').join(', ');
  const row = db
    .prepare<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
         FROM session_eval
        WHERE id < ?
          AND (difficulty_tier IS NULL OR difficulty_tier IN (${placeholders}))`,
    )
    .get(evalRec.id, ...tiers);
  return Math.max(0, Number(row?.cnt ?? 0));
}

async function selectJudgesForSession(
  db: Db,
  evalRec: SessionEvalRecord,
  evalCfg: InstallationEvalConfig,
  options: RunSessionEvalOptions,
): Promise<JudgeCandidate[]> {
  const candidates: JudgeCandidate[] = [];
  const contestantFamily = evalRec.modelFamily;

  // 1. Plugin SessionEvaluatorAdapters
  for (const entry of options.pluginEvaluators ?? []) {
    const ctx = options.pluginContextFactory?.(entry.pluginId);
    if (!ctx) continue;
    let available = false;
    try {
      available = await Promise.resolve(entry.adapter.isAvailable(ctx));
    } catch {
      available = false;
    }
    if (!available) continue;
    const fam = entry.adapter.judgeFamily;
    candidates.push({
      id: `plugin:${entry.pluginId}:${entry.adapter.id}`,
      runtime: `plugin:${entry.pluginId}`,
      kind: 'plugin',
      model: entry.adapter.id,
      family: fam,
      sameFamily: contestantFamily !== 'unknown' && fam === contestantFamily,
      pluginAdapter: entry,
    });
  }

  // 2. Configured judges in `~/.navmark/config.json` (`eval.judges[]`)
  for (const j of evalCfg.judges) {
    const family: EvalModelFamily = j.family ?? inferModelFamily(j.model, j.kind);
    const sameFamily = contestantFamily !== 'unknown' && family === contestantFamily;
    if (j.kind === 'claude-cli') {
      candidates.push({
        id: j.id,
        runtime: 'claude-cli',
        kind: 'claude-cli',
        model: j.model,
        family: j.family ?? 'anthropic',
        sameFamily: contestantFamily === 'anthropic',
        config: j,
        cliAdapter: options.cliRuntimes?.claude ?? createClaudeCliRuntime(),
      });
    } else if (j.kind === 'codex-cli') {
      candidates.push({
        id: j.id,
        runtime: 'codex-cli',
        kind: 'codex-cli',
        model: j.model,
        family: j.family ?? 'openai',
        sameFamily: contestantFamily === 'openai',
        config: j,
        cliAdapter: options.cliRuntimes?.codex ?? createCodexCliRuntime(),
      });
    } else {
      const preset = findAiPreset(j.preset);
      const baseUrl = j.baseUrl ?? preset?.baseUrl;
      if (!baseUrl) continue;
      candidates.push({
        id: j.id,
        runtime: `api:${j.preset ?? 'openai-compatible'}`,
        kind: 'openai-compatible',
        model: j.model,
        family,
        sameFamily,
        config: { ...j, baseUrl },
      });
    }
  }

  // 3. Explicit Opt-in Tier B CLI cross-judges (`eval.cliCrossJudge === true`)
  if (evalCfg.cliCrossJudge) {
    const probe = await probeCliCrossJudges(options.cliRuntimes);
    const hasClaude = candidates.some((c) => c.kind === 'claude-cli');
    const hasCodex = candidates.some((c) => c.kind === 'codex-cli');
    if (probe.codexCli.available && !hasCodex) {
      candidates.push({
        id: 'cli-codex',
        runtime: 'codex-cli',
        kind: 'codex-cli',
        model: 'codex-cli',
        family: 'openai',
        sameFamily: contestantFamily === 'openai',
        cliAdapter: options.cliRuntimes?.codex ?? createCodexCliRuntime(),
      });
    }
    if (probe.claudeCli.available && !hasClaude) {
      candidates.push({
        id: 'cli-claude',
        runtime: 'claude-cli',
        kind: 'claude-cli',
        model: 'claude-cli',
        family: 'anthropic',
        sameFamily: contestantFamily === 'anthropic',
        cliAdapter: options.cliRuntimes?.claude ?? createClaudeCliRuntime(),
      });
    }
  }

  if (candidates.length === 0) return [];

  // Prioritize cross-family judges (at most 2 diverse families in panel).
  // When >2 distinct cross-family judges are configured, rotate by eligible-eval rank
  // so every family receives balanced coverage regardless of skipped low-difficulty rows.
  const crossFamily = candidates.filter((c) => !c.sameFamily);
  if (crossFamily.length > 0) {
    const distinctFamilyHeads: JudgeCandidate[] = [];
    const seenFamilies = new Set<string>();
    for (const c of crossFamily) {
      if (!seenFamilies.has(c.family)) {
        seenFamilies.add(c.family);
        distinctFamilyHeads.push(c);
      }
    }

    const selected: JudgeCandidate[] = [];
    if (distinctFamilyHeads.length > 2) {
      const rank = getEligibleEvalRank(db, evalRec, evalCfg);
      const start = rank % distinctFamilyHeads.length;
      selected.push(
        distinctFamilyHeads[start]!,
        distinctFamilyHeads[(start + 1) % distinctFamilyHeads.length]!,
      );
    } else {
      for (const c of distinctFamilyHeads) {
        if (selected.length >= 2) break;
        selected.push(c);
      }
    }

    if (selected.length < 2) {
      for (const c of crossFamily) {
        if (selected.length >= 2) break;
        if (!selected.includes(c)) selected.push(c);
      }
    }
    return selected;
  }

  // Fallback: only same-family judge available (marked same_family = 1, half weight)
  return [candidates[0]!];
}

async function executeSingleJudge(
  db: Db,
  judge: JudgeCandidate,
  evalRec: SessionEvalRecord,
  packet: BlindEvalPacket,
  effectiveCwd: string | null,
  options: RunSessionEvalOptions,
): Promise<{
  submission: EvalJudgementSubmission;
  isolatedToFrozenDiff: boolean;
}> {
  const isDrifted = packet.snapshotMode !== 'live_workspace';
  const judgeLocale: LocaleCode =
    options.locale ?? readInstallation().config?.locale ?? 'en';
  const systemPrompt = buildBlindJudgeSystemPrompt(
    packet.snapshotMode,
    isDrifted && (judge.kind === 'claude-cli' || judge.kind === 'codex-cli'),
    judgeLocale,
  );
  const userPrompt = buildBlindJudgeUserPrompt(packet);

  if (judge.kind === 'plugin' && judge.pluginAdapter) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    try {
      const ctx = options.pluginContextFactory?.(judge.pluginAdapter.pluginId, controller.signal);
      if (!ctx) {
        throw new Error(`Missing PluginContext for plugin ${judge.pluginAdapter.pluginId}`);
      }
      const res = await judge.pluginAdapter.adapter.evaluateSession(ctx, {
        cwd:
          packet.snapshotMode === 'live_workspace' && effectiveCwd ? effectiveCwd : tmpdir(),
        packet,
      });
      return {
        submission: normalizeJudgeSubmission(
          res as unknown as Record<string, unknown>,
          res.judgeModel || judge.model,
          judge.family,
        ),
        isolatedToFrozenDiff: packet.snapshotMode === 'diff_only_snapshot',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if ((judge.kind === 'claude-cli' || judge.kind === 'codex-cli') && judge.cliAdapter) {
    const isolatedToFrozenDiff = isDrifted || !effectiveCwd;
    // Defense-in-depth: `codex exec` has no `--tools ""` flag to physically disable filesystem reads
    // on drifted workspaces, so never spawn `codex-cli` in drifted isolation mode.
    if (judge.kind === 'codex-cli' && isolatedToFrozenDiff) {
      throw new ValidationError(
        `codex-cli judge '${judge.id}' cannot run on drifted workspace without physical tool disable`,
      );
    }

    // Enforce the isolated `session_eval` daily token budget BEFORE spawning CLI judges
    const sink = createDatabaseTelemetrySink(db);
    const budget = sink.checkBudget?.(SESSION_EVAL_FEATURE, 'navmark_brain');
    if (budget && !budget.allowed) {
      sink.record({
        source: 'navmark_brain',
        feature: SESSION_EVAL_FEATURE,
        model: judge.config?.model ?? judge.model,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'circuit_broken',
        errorText: `Daily session_eval token budget exceeded (${budget.used}/${budget.limit})`,
        runId: options.runId ?? null,
        stepId: null,
        targetRef: evalRec.sessionId,
      });
      throw new TokenBudgetExceededError(budget.used, budget.limit);
    }

    // HARD PHYSICAL ISOLATION ON ANY DRIFT:
    // Spawn `claude-cli` judge in an empty temp dir with `--tools "" --disallowedTools ...`
    // so it is physically incapable of reading mutated repo files on disk!
    const isolatedTmpDir = mkdtempSync(join(tmpdir(), 'navmark-blind-eval-'));
    const spawnCwd = isolatedToFrozenDiff ? isolatedTmpDir : effectiveCwd!;
    const runContextDir = isolatedTmpDir;
    const gitHooksDir = join(isolatedTmpDir, '.navmark-git-hooks');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const startedAtMs = Date.now();

    try {
      const dummyCtx: RuntimeContext = {
        pluginId: `builtin:${judge.runtime}`,
        navmarkHome: readInstallation().home,
        abortSignal: controller.signal,
        kv: {
          get: () => null,
          set: () => {},
          delete: () => {},
          list: () => [],
        },
        audit: {
          recordStep: () => ({ id: 0 }),
          hasStepForTarget: () => false,
        },
        llm: {
          enabled: false,
          complete: async () => {
            throw new Error('not used');
          },
        },
        inbox: {
          queryRecentSignals: () => [],
          getCursor: () => null,
          setCursor: () => {},
        },
        git: {
          collectProjectSignals: async () => [],
        },
      };

      const fullPrompt = `${systemPrompt}\n\n${userPrompt}`;
      const res = await judge.cliAdapter.executeStage<Record<string, unknown>>(
        {
          runId: options.runId ?? `eval-${evalRec.id}`,
          itemId: evalRec.itemId ?? evalRec.sessionId,
          projectKey: evalRec.projectKey ?? 'local',
          stage: 'review',
          cwd: spawnCwd,
          runContextDir,
          gitHooksDir,
          missionPrompt: fullPrompt,
          outputSchema: BLIND_EVAL_OUTPUT_SCHEMA,
          readOnly: true,
          disableTools: isolatedToFrozenDiff,
          abortSignal: controller.signal,
          ...(judge.config?.model &&
          judge.config.model !== 'claude-cli' &&
          judge.config.model !== 'codex-cli'
            ? { model: judge.config.model }
            : {}),
        },
        dummyCtx,
      );

      const reportedPrompt = Math.max(0, Math.round(res.usage?.promptTokens ?? 0));
      const reportedCompletion = Math.max(0, Math.round(res.usage?.completionTokens ?? 0));
      const cachedTokens = Math.max(0, Math.round(res.usage?.cachedTokens ?? 0));
      const hasReportedUsage = reportedPrompt + reportedCompletion > 0;
      const promptTokens = hasReportedUsage
        ? reportedPrompt
        : Math.max(1, Math.ceil(fullPrompt.length / 4));
      const completionTokens = hasReportedUsage
        ? reportedCompletion
        : Math.max(1, Math.ceil((res.rawLastMessage?.length ?? 0) / 4));
      sink.record({
        source: 'navmark_brain',
        feature: SESSION_EVAL_FEATURE,
        model: judge.config?.model ?? judge.model,
        promptTokens,
        completionTokens,
        cachedTokens,
        totalTokens: promptTokens + completionTokens,
        estimated: res.usage?.estimated ?? !hasReportedUsage,
        latencyMs: Date.now() - startedAtMs,
        status: 'ok',
        errorText: null,
        runId: options.runId ?? null,
        stepId: null,
        targetRef: evalRec.sessionId,
      });

      const parsed =
        (res.structured && typeof res.structured === 'object'
          ? (res.structured as Record<string, unknown>)
          : null) ?? tryParseJsonObject(res.rawLastMessage);
      if (!parsed) {
        throw new Error(`CLI judge ${judge.id} returned non-JSON response`);
      }
      return {
        submission: normalizeJudgeSubmission(parsed, judge.model, judge.family),
        isolatedToFrozenDiff,
      };
    } catch (err) {
      if (!(err instanceof TokenBudgetExceededError)) {
        sink.record({
          source: 'navmark_brain',
          feature: SESSION_EVAL_FEATURE,
          model: judge.config?.model ?? judge.model,
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          estimated: false,
          latencyMs: Date.now() - startedAtMs,
          status: 'failed',
          errorText: redactText(err instanceof Error ? err.message : String(err)).slice(0, 400),
          runId: options.runId ?? null,
          stepId: null,
          targetRef: evalRec.sessionId,
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      try {
        rmSync(isolatedTmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }

  // Tier C: OpenAI-compatible / OpenRouter API judge via `runToolAgent`
  if (judge.kind === 'openai-compatible' && judge.config?.baseUrl) {
    const validatedUrl = validateAiBaseUrl(judge.config.baseUrl);
    const apiKey = resolveJudgeApiKey(judge.config);
    const sink = createDatabaseTelemetrySink(db);
    const { tools, execute } = buildApiJudgeTools(
      packet.snapshotMode,
      effectiveCwd,
      evalRec.postHeadSha,
      options.securityPolicy,
    );

    const judgeClientConfig = {
      baseUrl: validatedUrl,
      model: judge.config.model,
      apiKey,
      timeoutMs: 120_000,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      telemetry: {
        source: 'navmark_brain' as const,
        feature: SESSION_EVAL_FEATURE,
        runId: options.runId ?? null,
        targetRef: evalRec.sessionId,
        sink,
      },
    };

    const res = await runToolAgent(
      judgeClientConfig,
      {
        system: systemPrompt,
        user: userPrompt,
        tools,
        execute,
        maxSteps: 6,
        maxTokens: 16_384,
        finalSystemPrompt:
          'Tool reading phase complete. Return ONLY a single valid JSON object matching the required blind evaluation schema. Do NOT output markdown prose or commentary outside the JSON object.',
        finalUserPrompt:
          'Output ONLY the single valid JSON object matching the required schema without calling tools or adding prose.',
      },
    );

    let parsed = tryParseJsonObject(res.text);
    if (!parsed && res.text.trim()) {
      // Single lightweight format-repair pass when an API judge returns prose/malformed JSON
      try {
        const repairRes = await runToolAgent(
          { ...judgeClientConfig, timeoutMs: 45_000 },
          {
            system:
              'Convert the provided code review output strictly into a single valid JSON object matching the evaluation schema (dimensions, findings, memoryVerdicts, summary). Output ONLY raw valid JSON with zero prose.',
            user: res.text.slice(0, 12_000),
            tools: [],
            execute: async () => '',
            maxSteps: 1,
            maxTokens: 8_192,
            finalSystemPrompt: 'Output ONLY raw valid JSON.',
            finalUserPrompt: 'Output ONLY raw valid JSON.',
          },
        );
        parsed = tryParseJsonObject(repairRes.text);
      } catch (repairErr) {
        if (
          repairErr instanceof TokenBudgetExceededError ||
          repairErr instanceof UpstreamQuotaExceededError
        ) {
          throw repairErr;
        }
      }
    }
    if (!parsed) {
      throw new Error(`API judge ${judge.id} returned non-JSON output`);
    }
    return {
      submission: normalizeJudgeSubmission(parsed, res.model || judge.model, judge.family),
      isolatedToFrozenDiff: packet.snapshotMode === 'diff_only_snapshot',
    };
  }

  throw new ValidationError(`Unsupported judge configuration: ${judge.id}`);
}

/**
 * Main entry point: ensure a `session_eval` record exists for `sessionId` (committing any staged
 * `evalCandidate` if needed), run cross-family blind judges when enabled & eligible, perform
 * post-review TOCTOU verification, statically triple-filter findings, merge multi-judge memory
 * verdicts conservatively (`confounded` on conflict), and settle Darwinian deltas via `session_memory_eval`.
 */
export async function runSessionEvaluation(
  db: Db,
  sessionId: string,
  options: RunSessionEvalOptions = {},
): Promise<SessionEvalDetail> {
  const session = getAgentSession(db, sessionId);
  if (!session) {
    throw new NotFoundError(`Agent session not found: ${sessionId}`);
  }

  const endReason: EvalEndReason = options.endReason ?? 'manual';
  let evalRec: SessionEvalRecord | null;
  if (options.targetEvalId !== undefined) {
    // Scheduler-driven dispatch evaluates the targeted committed epoch directly so any newer
    // staged `evalCandidate` still inside its idle window is NEVER prematurely flushed.
    const targeted = getSessionEvalById(db, options.targetEvalId);
    if (!targeted || targeted.sessionId !== sessionId) {
      throw new NotFoundError(
        `Session eval #${options.targetEvalId} not found for session ${sessionId}`,
      );
    }
    evalRec = targeted;
  } else {
    evalRec =
      commitStagedSessionEval(db, sessionId, endReason, { runId: options.runId }) ??
      getLatestSessionEval(db, sessionId);
  }
  if (!evalRec) {
    throw new NotFoundError(`Unable to create session_eval for session ${sessionId}`);
  }

  const baseEvalCfg = readInstallation().config?.eval ?? defaultEvalConfig();
  const evalCfg: InstallationEvalConfig = {
    ...baseEvalCfg,
    ...(options.evalConfigOverride ?? {}),
    judges: options.evalConfigOverride?.judges ?? baseEvalCfg.judges,
  };

  const shouldRunJudges =
    options.runJudges !== false &&
    evalCfg.enabled &&
    (options.forceJudges === true ||
      endReason === 'manual' ||
      meetsDifficultyThreshold(evalRec.difficultyTier, evalCfg.minDifficultyForJudges));

  if (!shouldRunJudges) {
    options.onRunSummary?.({
      status: !evalCfg.enabled ? 'disabled' : 'skipped',
      attempted: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      judgeModels: [],
      reason: !evalCfg.enabled
        ? 'Blind evaluation is disabled in System Settings.'
        : 'Blind judges were not requested for this run.',
    });
    return getSessionEvalDetail(db, sessionId)!;
  }

  const judges = await selectJudgesForSession(db, evalRec, evalCfg, options);
  if (judges.length === 0) {
    options.onRunSummary?.({
      status: 'no_judges',
      attempted: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      judgeModels: [],
      reason: 'No available blind judge configured for this session.',
    });
    return getSessionEvalDetail(db, sessionId)!;
  }

  const effectiveCwd =
    session.worktreePath && existsSync(session.worktreePath)
      ? session.worktreePath
      : session.cwd && existsSync(session.cwd)
        ? session.cwd
        : null;

  const captureRunmark =
    options.captureRunmarkImpl ??
    ((dir: string) => (existsSync(dir) ? captureWorkspaceRunmark(dir) : null));

  const liveBefore = effectiveCwd ? captureRunmark(effectiveCwd) : null;
  let currentMode = resolveEvalSnapshotMode(evalRec, liveBefore?.codeFingerprint ?? null);
  if (currentMode !== evalRec.snapshotMode) {
    db.prepare('UPDATE session_eval SET snapshot_mode = ? WHERE id = ?').run(
      currentMode,
      evalRec.id,
    );
    evalRec = getSessionEvalById(db, evalRec.id)!;
  }

  let packet = buildBlindEvalPacket(db, evalRec, currentMode, {
    securityPolicy: options.securityPolicy,
    effectiveCwd,
  });

  const panelSize = judges.length;
  let attemptedJudges = 0;
  let succeededJudges = 0;
  let failedJudges = 0;
  let skippedJudges = 0;
  let budgetExceeded = false;
  let lastFailureReason: string | null = null;
  const succeededJudgeModels: string[] = [];
  const collectedJudgeSummaries: Record<string, string> = {};
  const collectedMemoryVerdicts = new Map<
    string,
    Array<{
      assetKind: EvalMemoryAssetKind;
      assetId: string;
      judgeModel: string;
      verdict: Exclude<EvalMemoryVerdict, 'pending'>;
      modelComplied: boolean | null;
      evidence: string;
    }>
  >();

  for (const judge of judges) {
    try {
      let attemptMode = currentMode;
      let attemptPacket = packet;

      // Degrade cleanly on drifted workspaces for `codex-cli`, which lacks `--tools ""` to
      // physically disable filesystem reads outside `emptyTmpDir`.
      if (judge.kind === 'codex-cli' && (attemptMode !== 'live_workspace' || !effectiveCwd)) {
        recordAutomationStep(db, {
          runId: options.runId ?? null,
          stage: 'guard',
          module: 'session_eval',
          action: 'judge_skipped_drift_isolation',
          targetKind: 'session_eval',
          targetId: `eval:${evalRec.id}`,
          title: `Skipped codex-cli judge '${judge.id}' on drifted workspace (${attemptMode})`,
          reason:
            'codex exec lacks --tools "" physical tool-disable flag; skipped on drifted workspace to guarantee TOCTOU isolation',
          outputJson: { sessionId, evalId: evalRec.id, judgeId: judge.id, snapshotMode: attemptMode },
          status: 'warning',
        });
        skippedJudges += 1;
        continue;
      }

      attemptedJudges += 1;
      let outcome = await executeSingleJudge(
        db,
        judge,
        evalRec,
        attemptPacket,
        effectiveCwd,
        options,
      );

      // Post-review, pre-DB SECOND codeFingerprint verification for TOCTOU defense
      if (attemptMode === 'live_workspace' && effectiveCwd) {
        const liveAfter = captureRunmark(effectiveCwd);
        if (
          !liveAfter?.codeFingerprint ||
          liveAfter.codeFingerprint !== evalRec.postCodeFingerprint
        ) {
          // Workspace mutated during review window -> discard & fall back to drifted snapshot mode!
          const driftedMode = resolveEvalSnapshotMode(
            evalRec,
            liveAfter?.codeFingerprint ?? null,
          );
          currentMode = driftedMode;
          attemptMode = driftedMode;
          db.prepare('UPDATE session_eval SET snapshot_mode = ? WHERE id = ?').run(
            driftedMode,
            evalRec.id,
          );
          evalRec = getSessionEvalById(db, evalRec.id)!;
          packet = buildBlindEvalPacket(db, evalRec, driftedMode, {
            securityPolicy: options.securityPolicy,
            effectiveCwd,
          });
          attemptPacket = packet;

          recordAutomationStep(db, {
            runId: options.runId ?? null,
            stage: 'guard',
            module: 'session_eval',
            action: 'toctou_drift_fallback',
            targetKind: 'agent_session',
            targetId: sessionId,
            title: `TOCTOU drift detected during ${judge.id} review; falling back to ${driftedMode}`,
            reason: 'Live workspace codeFingerprint changed during live_workspace blind review',
            status: 'warning',
          });

          if (judge.kind === 'codex-cli') {
            recordAutomationStep(db, {
              runId: options.runId ?? null,
              stage: 'guard',
              module: 'session_eval',
              action: 'judge_skipped_drift_isolation',
              targetKind: 'session_eval',
              targetId: `eval:${evalRec.id}`,
              title: `Discarded drifted codex-cli review '${judge.id}' and skipped re-run (${driftedMode})`,
              reason:
                'codex exec lacks --tools "" physical tool-disable flag; skipped post-drift re-run to guarantee TOCTOU isolation',
              outputJson: { sessionId, evalId: evalRec.id, judgeId: judge.id, snapshotMode: driftedMode },
              status: 'warning',
            });
            skippedJudges += 1;
            continue;
          }

          outcome = await executeSingleJudge(
            db,
            judge,
            evalRec,
            attemptPacket,
            effectiveCwd,
            options,
          );
        }
      }

      const { validFindings, filteredNoTripleCount } = validateAndFilterFindings({
        rawFindings: outcome.submission.findings,
        snapshotMode: attemptMode,
        isolatedToFrozenDiff: outcome.isolatedToFrozenDiff,
        effectiveCwd,
        postHeadSha: evalRec.postHeadSha,
        frozenDiffText: evalRec.frozenDiffText,
      });

      const validFindingIds = new Set(validFindings.map((f) => f.findingId));
      const cleanDimensions: EvalDimensionEntry[] = outcome.submission.dimensions.map((d) => ({
        ...d,
        penalizedByFindingIds: d.penalizedByFindingIds.filter((fid) => validFindingIds.has(fid)),
      }));

      // Preserve prior human userVerdict (`confirmed` / `false_positive`) on re-evaluation STRICTLY
      // when exact defect identity matches (filePath + lineStart + severity + trigger + consequence)
      // so a different defect at the same line/ID NEVER inherits a stale `false_positive` verdict.
      const existingReviewRow = db
        .prepare<{ findings_json: string }>(
          'SELECT findings_json FROM session_eval_review WHERE eval_id = ? AND judge_id = ?',
        )
        .get(evalRec.id, judge.id);
      const priorVerdictByExact = new Map<string, 'confirmed' | 'false_positive'>();
      if (existingReviewRow?.findings_json) {
        for (const pf of parseJsonArray<EvalReviewFindingItem>(existingReviewRow.findings_json)) {
          if (pf.userVerdict === 'confirmed' || pf.userVerdict === 'false_positive') {
            priorVerdictByExact.set(computeFindingIdentityKey(pf), pf.userVerdict);
          }
        }
      }
      const mergedFindings: EvalReviewFindingItem[] = validFindings.map((f) => ({
        ...f,
        userVerdict: priorVerdictByExact.get(computeFindingIdentityKey(f)) ?? f.userVerdict,
      }));

      const now = nowIso();
      db.prepare(
        `INSERT INTO session_eval_review (
           eval_id, session_id, judge_id, judge_runtime, judge_model, judge_family,
           same_family, panel_size, snapshot_mode, blind_packet_digest, proposed_difficulty,
           dimensions_json, findings_json, filtered_no_triple_count, fn_penalized,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(eval_id, judge_id) DO UPDATE SET
           judge_runtime = excluded.judge_runtime,
           judge_model = excluded.judge_model,
           judge_family = excluded.judge_family,
           same_family = excluded.same_family,
           panel_size = excluded.panel_size,
           snapshot_mode = excluded.snapshot_mode,
           blind_packet_digest = excluded.blind_packet_digest,
           proposed_difficulty = excluded.proposed_difficulty,
           dimensions_json = excluded.dimensions_json,
           findings_json = excluded.findings_json,
           filtered_no_triple_count = excluded.filtered_no_triple_count,
           updated_at = excluded.updated_at`,
      ).run(
        evalRec.id,
        sessionId,
        judge.id,
        judge.runtime,
        outcome.submission.judgeModel,
        outcome.submission.judgeFamily ?? judge.family,
        judge.sameFamily ? 1 : 0,
        panelSize,
        attemptMode,
        attemptPacket.packetDigest,
        outcome.submission.proposedDifficulty,
        JSON.stringify(cleanDimensions),
        JSON.stringify(mergedFindings),
        filteredNoTripleCount,
        now,
        now,
      );

      // Whitelist guard: ONLY accept memory verdicts for assets actually present in `packet.touchedMemories`
      const allowedMemoryKeys = new Set(
        (attemptPacket.touchedMemories ?? []).map((m) => `${m.assetKind}:${m.assetId}`),
      );
      for (const mv of outcome.submission.memoryVerdicts ?? []) {
        const key = `${mv.assetKind}:${mv.assetId}`;
        if (!allowedMemoryKeys.has(key)) continue;
        const list = collectedMemoryVerdicts.get(key) ?? [];
        list.push({
          assetKind: mv.assetKind,
          assetId: mv.assetId,
          judgeModel: outcome.submission.judgeModel,
          verdict: mv.verdict,
          modelComplied: mv.modelComplied,
          evidence: mv.evidence,
        });
        collectedMemoryVerdicts.set(key, list);
      }
      succeededJudges += 1;
      if (outcome.submission.summary) {
        collectedJudgeSummaries[judge.id] = outcome.submission.summary;
      }
      if (outcome.submission.judgeModel && !succeededJudgeModels.includes(outcome.submission.judgeModel)) {
        succeededJudgeModels.push(outcome.submission.judgeModel);
      }
    } catch (err) {
      if (err instanceof TokenBudgetExceededError) {
        budgetExceeded = true;
        failedJudges += 1;
        lastFailureReason = err.message;
        recordAutomationStep(db, {
          runId: options.runId ?? null,
          stage: 'guard',
          module: 'session_eval',
          action: 'eval_budget_circuit_break',
          targetKind: 'agent_session',
          targetId: sessionId,
          title: `Session eval paused by isolated daily token budget (${err.used}/${err.limit})`,
          reason: err.message,
          status: 'warning',
        });
        break;
      }
      if (err instanceof UpstreamQuotaExceededError) {
        failedJudges += 1;
        lastFailureReason = err.message;
        recordAutomationStep(db, {
          runId: options.runId ?? null,
          stage: 'guard',
          module: 'session_eval',
          action: 'eval_upstream_quota_cooldown',
          targetKind: 'agent_session',
          targetId: sessionId,
          title: `Blind judge '${judge.id}' paused by upstream quota cooldown until ${err.untilIso}`,
          reason: err.message,
          status: 'warning',
        });
        continue;
      }
      failedJudges += 1;
      lastFailureReason = redactText(err instanceof Error ? err.message : String(err)).slice(0, 400);
      recordAutomationStep(db, {
        runId: options.runId ?? null,
        stage: 'guard',
        module: 'session_eval',
        action: 'judge_failed',
        targetKind: 'agent_session',
        targetId: sessionId,
        title: `Blind judge '${judge.id}' failed for session ${sessionId}`,
        reason: lastFailureReason,
        status: 'warning',
      });
    }
  }

  // Merge multi-judge memory verdicts conservatively (`confounded` on directional conflict)
  // and settle Darwinian rule/memory deltas through the single unified entry!
  if (collectedMemoryVerdicts.size > 0) {
    const existingMemMap = new Map<string, SessionMemoryEvalRecord>(
      listSessionMemoryEvals(db, evalRec.id).map((m) => [`${m.assetKind}:${m.assetId}`, m]),
    );
    const settlementEntries: MemoryVerdictSettlementInput[] = [];
    for (const [key, list] of collectedMemoryVerdicts.entries()) {
      const merged = mergeMultiJudgeMemoryVerdicts(
        list.map((entry) => ({
          judgeModel: entry.judgeModel,
          verdict: entry.verdict,
          modelComplied: entry.modelComplied,
          evidence: entry.evidence,
        })),
      );
      const first = list[0]!;
      const existing = existingMemMap.get(key);
      settlementEntries.push({
        assetKind: first.assetKind,
        assetId: first.assetId,
        mountMode: existing?.mountMode ?? 'on_demand',
        codeRefFresh: existing?.codeRefFresh ?? null,
        scopeOverlapped: existing?.scopeOverlapped ?? true,
        modelComplied: merged.modelComplied,
        verdict: merged.verdict,
        evalSource: 'blind_judge',
        evidence: merged.evidence,
      });
    }
    settleSessionMemoryVerdicts(db, {
      evalId: evalRec.id,
      sessionId,
      projectKey: evalRec.projectKey,
      entries: settlementEntries,
      runId: options.runId,
    });
  }

  // Fuse blind judge `proposedDifficulty` votes back into `session_eval.difficulty_tier`
  // (preferring cross-family judge votes over same-family fallback).
  const voteRows = db
    .prepare<{ proposed_difficulty: string; same_family: number }>(
      `SELECT proposed_difficulty, same_family
         FROM session_eval_review
        WHERE eval_id = ? AND proposed_difficulty IS NOT NULL
        ORDER BY id ASC`,
    )
    .all(evalRec.id);
  const crossVotes = voteRows
    .filter(
      (r) =>
        r.same_family === 0 &&
        (EVAL_DIFFICULTY_TIERS as readonly string[]).includes(r.proposed_difficulty),
    )
    .map((r) => r.proposed_difficulty as EvalDifficultyTier);
  const effectiveVotes =
    crossVotes.length > 0
      ? crossVotes
      : voteRows
          .filter((r) => (EVAL_DIFFICULTY_TIERS as readonly string[]).includes(r.proposed_difficulty))
          .map((r) => r.proposed_difficulty as EvalDifficultyTier);
  const hasJudgeSummaries = Object.keys(collectedJudgeSummaries).length > 0;
  if (effectiveVotes.length > 0 || hasJudgeSummaries) {
    const basisObj = { ...(evalRec.difficultyBasis ?? {}) } as Record<string, unknown>;
    const existingSummaries =
      basisObj.judgeSummaries &&
      typeof basisObj.judgeSummaries === 'object' &&
      !Array.isArray(basisObj.judgeSummaries)
        ? { ...(basisObj.judgeSummaries as Record<string, string>) }
        : {};
    if (hasJudgeSummaries) {
      basisObj.judgeSummaries = { ...existingSummaries, ...collectedJudgeSummaries };
    }
    let nextTier = evalRec.difficultyTier;
    if (effectiveVotes.length > 0) {
      const heuristicTierRaw =
        typeof basisObj.heuristicTier === 'string' &&
        (EVAL_DIFFICULTY_TIERS as readonly string[]).includes(basisObj.heuristicTier)
          ? (basisObj.heuristicTier as EvalDifficultyTier)
          : evalRec.difficultyTier ?? 'L2';
      nextTier = fuseDifficultyWithJudgeVotes(heuristicTierRaw, effectiveVotes);
      basisObj.heuristicTier = heuristicTierRaw;
      basisObj.judgeVotes = effectiveVotes;
    }
    db.prepare(
      `UPDATE session_eval
          SET difficulty_tier = ?, difficulty_basis_json = ?
        WHERE id = ?`,
    ).run(nextTier, JSON.stringify(basisObj), evalRec.id);
  }

  const runStatus: EvalJudgeRunSummary['status'] =
    succeededJudges > 0 && failedJudges === 0 && skippedJudges === 0
      ? 'completed'
      : succeededJudges > 0
        ? 'partial'
        : budgetExceeded
          ? 'budget_exceeded'
          : failedJudges > 0
            ? 'failed'
            : 'skipped';
  options.onRunSummary?.({
    status: runStatus,
    attempted: attemptedJudges,
    succeeded: succeededJudges,
    failed: failedJudges,
    skipped: skippedJudges,
    judgeModels: succeededJudgeModels,
    reason: lastFailureReason,
  });

  return getSessionEvalDetail(db, sessionId)!;
}

/**
 * Decoupled scheduler worker:
 * 1. Flushes any staged `session_harvest` eval candidates whose idle gate has expired.
 * 2. Independently drains `latest_session_eval` rows lacking any `session_eval_review` (and not
 *    yet marked `eval_judge_dispatched`), regardless of whether they entered via idle flush,
 *    `archived`, `window_cutover`, or `item_advanced`, in bounded batches per tick so bursts of
 *    >3 concurrent sessions are NEVER dropped permanently.
 */
export async function drainPendingBlindEvaluations(
  db: Db,
  options: {
    batchLimit?: number;
    evalConfigOverride?: Partial<InstallationEvalConfig>;
    pluginEvaluators?: Array<{ pluginId: string; adapter: SessionEvaluatorAdapter }>;
    pluginContextFactory?: (pluginId: string, signal?: AbortSignal) => PluginContext;
    cliRuntimes?: { claude?: AgentRuntimePlugin; codex?: AgentRuntimePlugin };
    fetchImpl?: typeof fetch;
    securityPolicy?: PluginSecurityPolicy;
    shouldStop?: () => boolean;
    now?: Date;
  } = {},
): Promise<{
  flushedCount: number;
  dispatchedCount: number;
  evaluatedSessionIds: string[];
}> {
  const baseEvalCfg = readInstallation().config?.eval ?? defaultEvalConfig();
  const evalCfg: InstallationEvalConfig = {
    ...baseEvalCfg,
    ...(options.evalConfigOverride ?? {}),
    judges: options.evalConfigOverride?.judges ?? baseEvalCfg.judges,
  };
  if (!evalCfg.enabled) {
    return { flushedCount: 0, dispatchedCount: 0, evaluatedSessionIds: [] };
  }

  const flushed = flushReadySessionEvalGates(db, {
    idleMinutes: evalCfg.idleMinutes,
    ...(options.now ? { nowMs: options.now.getTime() } : {}),
  });

  const hasJudges =
    evalCfg.cliCrossJudge ||
    evalCfg.judges.length > 0 ||
    (options.pluginEvaluators?.length ?? 0) > 0;
  if (!hasJudges) {
    return { flushedCount: flushed.length, dispatchedCount: 0, evaluatedSessionIds: [] };
  }

  const sink = createDatabaseTelemetrySink(db);
  const initialBudget = sink.checkBudget?.(SESSION_EVAL_FEATURE, 'navmark_brain');
  if (initialBudget && !initialBudget.allowed) {
    return { flushedCount: flushed.length, dispatchedCount: 0, evaluatedSessionIds: [] };
  }

  const minRank = DIFFICULTY_RANK[evalCfg.minDifficultyForJudges] ?? 2;
  const batchLimit = Math.min(Math.max(options.batchLimit ?? 3, 1), 20);

  const pendingRows = db
    .prepare<{ id: number; session_id: string; end_reason: EvalEndReason }>(
      `SELECT se.id, se.session_id, se.end_reason
         FROM latest_session_eval se
        WHERE NOT EXISTS (
                SELECT 1 FROM session_eval_review r WHERE r.eval_id = se.id
              )
          AND NOT EXISTS (
                SELECT 1 FROM automation_step s
                 WHERE s.module = 'session_eval'
                   AND s.action = 'eval_judge_dispatched'
                   AND s.target_id = 'eval:' || se.id
              )
          AND (
                CASE se.difficulty_tier
                  WHEN 'L4' THEN 4
                  WHEN 'L3' THEN 3
                  WHEN 'L2' THEN 2
                  WHEN 'L1' THEN 1
                  ELSE 2
                END
              ) >= ?
        ORDER BY se.evaluated_at ASC, se.id ASC
        LIMIT ?`,
    )
    .all(minRank, batchLimit);

  const evaluatedSessionIds: string[] = [];
  const MAX_TRANSIENT_ATTEMPTS = 3;
  for (const row of pendingRows) {
    if (options.shouldStop?.()) break;
    const preBudget = sink.checkBudget?.(SESSION_EVAL_FEATURE, 'navmark_brain');
    if (preBudget && !preBudget.allowed) break;

    const targetKey = `eval:${row.id}`;
    const evalCandidate = getSessionEvalById(db, row.id);
    const sessionMeta = evalCandidate ? getAgentSession(db, row.session_id) : null;
    const isUncontextualizedMcpBulk = Boolean(
      evalCandidate &&
        evalCandidate.harness === 'mcp-client' &&
        !evalCandidate.modelId &&
        !evalCandidate.itemId &&
        evalCandidate.endReason === 'window_cutover' &&
        evalCandidate.diffFilesCount >= 25 &&
        !sessionMeta?.lastUserMessage?.trim(),
    );
    if (isUncontextualizedMcpBulk) {
      recordAutomationStep(db, {
        stage: 'guard',
        module: 'session_eval',
        action: 'eval_judge_skipped_uncontextualized_mcp',
        targetKind: 'session_eval',
        targetId: targetKey,
        title: `Skipped auto blind review for uncontextualized MCP cutover (${evalCandidate!.diffFilesCount} files)`,
        reason:
          'Passive MCP window cutover has no linked item, no user prompt, unknown model, and >=25 changed files (likely branch switch bulk diff).',
        outputJson: {
          evalId: row.id,
          sessionId: row.session_id,
          diffFilesCount: evalCandidate!.diffFilesCount,
        },
        status: 'skipped',
      });
      recordAutomationStep(db, {
        stage: 'dispatch',
        module: 'session_eval',
        action: 'eval_judge_dispatched',
        targetKind: 'session_eval',
        targetId: targetKey,
        title: `Skipped blind evaluation for uncontextualized MCP bulk session ${row.session_id} (eval #${row.id})`,
        outputJson: { evalId: row.id, reviewsRecorded: 0, skippedUncontextualizedMcp: true },
        status: 'skipped',
      });
      continue;
    }

    const dispatchStartStepId =
      db
        .prepare<{ max_id: number | null }>('SELECT MAX(id) AS max_id FROM automation_step')
        .get()?.max_id ?? 0;
    try {
      await runSessionEvaluation(db, row.session_id, {
        endReason: row.end_reason,
        targetEvalId: row.id,
        evalConfigOverride: options.evalConfigOverride,
        pluginEvaluators: options.pluginEvaluators,
        pluginContextFactory: options.pluginContextFactory,
        cliRuntimes: options.cliRuntimes,
        fetchImpl: options.fetchImpl,
        securityPolicy: options.securityPolicy,
      });
    } catch {
      // individual session eval errors are already audited inside runSessionEvaluation
    }

    const postReviewCount =
      db
        .prepare<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM session_eval_review WHERE eval_id = ?',
        )
        .get(row.id)?.cnt ?? 0;
    const postBudget = sink.checkBudget?.(SESSION_EVAL_FEATURE, 'navmark_brain');
    if (postReviewCount === 0 && postBudget && !postBudget.allowed) {
      // Paused by daily budget -> leave unmarked so the next day retries automatically
      break;
    }
    const pausedByUpstreamQuota =
      postReviewCount === 0 &&
      Boolean(
        db
          .prepare(
            `SELECT 1 FROM automation_step
              WHERE id > ?
                AND module = 'session_eval'
                AND action = 'eval_upstream_quota_cooldown'
                AND target_id = ?
              LIMIT 1`,
          )
          .get(dispatchStartStepId, row.session_id),
      );
    if (pausedByUpstreamQuota && isUpstreamQuotaTripped(db)) {
      // Upstream quota exhausted -> stop batch cleanly without burning retries or flooding 403s
      break;
    }

    if (postReviewCount > 0) {
      recordAutomationStep(db, {
        stage: 'dispatch',
        module: 'session_eval',
        action: 'eval_judge_dispatched',
        targetKind: 'session_eval',
        targetId: targetKey,
        title: `Dispatched blind evaluation for session ${row.session_id} (eval #${row.id})`,
        outputJson: { evalId: row.id, reviewsRecorded: postReviewCount },
        status: 'ok',
      });
      evaluatedSessionIds.push(row.session_id);
      continue;
    }

    // 0 reviews persisted: ONLY treat drift-isolation skip as terminal when NO sibling judge
    // transiently failed during this dispatch pass (mixed panel: Codex skipped + Claude failed -> MUST retry!).
    const hadTransientJudgeFailure = Boolean(
      db
        .prepare(
          `SELECT 1 FROM automation_step
            WHERE id > ?
              AND module = 'session_eval'
              AND action = 'judge_failed'
              AND target_id = ?
            LIMIT 1`,
        )
        .get(dispatchStartStepId, row.session_id),
    );
    const skippedForDrift =
      !hadTransientJudgeFailure &&
      Boolean(
        db
          .prepare(
            `SELECT 1 FROM automation_step
              WHERE id > ?
                AND module = 'session_eval'
                AND action = 'judge_skipped_drift_isolation'
                AND target_id = ?
              LIMIT 1`,
          )
          .get(dispatchStartStepId, targetKey),
      );
    if (skippedForDrift) {
      recordAutomationStep(db, {
        stage: 'dispatch',
        module: 'session_eval',
        action: 'eval_judge_dispatched',
        targetKind: 'session_eval',
        targetId: targetKey,
        title: `Skipped blind evaluation for session ${row.session_id} (eval #${row.id}) due to drift isolation`,
        outputJson: { evalId: row.id, reviewsRecorded: 0, skippedForDrift: true },
        status: 'skipped',
      });
      continue;
    }

    // Transient failure -> retry up to MAX_TRANSIENT_ATTEMPTS before marking terminal
    const priorFailedAttempts =
      db
        .prepare<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt
             FROM automation_step
            WHERE module = 'session_eval'
              AND action = 'eval_judge_attempt_failed'
              AND target_id = ?`,
        )
        .get(targetKey)?.cnt ?? 0;
    const attemptNo = priorFailedAttempts + 1;
    recordAutomationStep(db, {
      stage: 'guard',
      module: 'session_eval',
      action: 'eval_judge_attempt_failed',
      targetKind: 'session_eval',
      targetId: targetKey,
      title: `Blind evaluation attempt ${attemptNo}/${MAX_TRANSIENT_ATTEMPTS} produced 0 reviews for ${row.session_id}`,
      outputJson: { evalId: row.id, attempt: attemptNo, maxAttempts: MAX_TRANSIENT_ATTEMPTS },
      status: 'warning',
    });
    if (attemptNo >= MAX_TRANSIENT_ATTEMPTS) {
      recordAutomationStep(db, {
        stage: 'dispatch',
        module: 'session_eval',
        action: 'eval_judge_dispatched',
        targetKind: 'session_eval',
        targetId: targetKey,
        title: `Exhausted ${MAX_TRANSIENT_ATTEMPTS} blind evaluation attempts for session ${row.session_id} (eval #${row.id})`,
        outputJson: { evalId: row.id, reviewsRecorded: 0, exhaustedAttempts: attemptNo },
        status: 'failed',
      });
    }
  }

  return {
    flushedCount: flushed.length,
    dispatchedCount: evaluatedSessionIds.length,
    evaluatedSessionIds,
  };
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const inFlightReviewLocalizations = new Map<string, Promise<boolean>>();
const localizationFailures = new Map<string, { attempts: number; lastAttemptMs: number }>();
const LOCALIZATION_COOLDOWN_MS = 15 * 60_000;
const LOCALIZATION_MAX_ATTEMPTS = 2;

/**
 * Returns true when an existing evaluated session contains legacy English-only judge prose
 * (or missing plain-language summary / finding titles) that should be rewritten into plain zh-CN.
 */
export function needsEvalReviewLocalization(
  detail: SessionEvalDetail | null | undefined,
  locale: LocaleCode,
): boolean {
  if (!detail || locale !== 'zh-CN' || detail.reviews.length === 0) return false;
  for (const rev of detail.reviews) {
    if (!rev.summary?.trim() || !CJK_CHAR_RE.test(rev.summary)) return true;
    for (const f of rev.findings) {
      if (!f.title?.trim() || !CJK_CHAR_RE.test(f.title)) return true;
      if (!CJK_CHAR_RE.test(f.consequence)) return true;
      if (!CJK_CHAR_RE.test(f.trigger)) return true;
    }
    for (const d of rev.dimensions) {
      const r = d.rationale.trim();
      if (r && r !== 'Omitted by judge (N/A)' && !CJK_CHAR_RE.test(r)) return true;
    }
  }
  return false;
}

export function isEvalReviewLocalizationInFlight(sessionId: string): boolean {
  return inFlightReviewLocalizations.has(sessionId);
}

/**
 * Rewrites legacy English judge reviews of a session into concise plain-Chinese prose in place
 * using the configured Brain AI (`installation.ai`), preserving every score, filePath, line number,
 * findingId, severity, evidenceRef, and human `userVerdict` losslessly.
 */
export async function localizeSessionEvalReviews(
  db: Db,
  sessionId: string,
  options: {
    locale?: LocaleCode;
    transport?: LlmTransport;
    model?: string;
    force?: boolean;
  } = {},
): Promise<{ localized: boolean; detail: SessionEvalDetail | null }> {
  const locale: LocaleCode = options.locale ?? readInstallation().config?.locale ?? 'en';
  const detail = getSessionEvalDetail(db, sessionId);
  if (!detail) return { localized: false, detail: null };
  if (!options.force && !needsEvalReviewLocalization(detail, locale)) {
    return { localized: false, detail };
  }
  if (locale !== 'zh-CN') {
    return { localized: false, detail };
  }

  const existingTask = inFlightReviewLocalizations.get(sessionId);
  if (existingTask) {
    const localized = await existingTask;
    return { localized, detail: getSessionEvalDetail(db, sessionId) };
  }

  // Guard against repeated LLM retry loops when a previous translation failed or left non-CJK fields (#13).
  const failKey = `${sessionId}:${detail.eval.id}`;
  if (!options.force) {
    const failRec = localizationFailures.get(failKey);
    if (
      failRec &&
      failRec.attempts >= LOCALIZATION_MAX_ATTEMPTS &&
      Date.now() - failRec.lastAttemptMs < LOCALIZATION_COOLDOWN_MS
    ) {
      return { localized: false, detail };
    }
  }

  let transport = options.transport;
  let model = options.model ?? 'deepseek-flash';
  if (!transport) {
    const ai = readInstallation().config?.ai;
    const sink = createDatabaseTelemetrySink(db);
    const cfg = ai
      ? aiConfigOf(ai, {
          source: 'navmark_brain',
          feature: SESSION_EVAL_FEATURE,
          targetRef: sessionId,
          sink,
        })
      : null;
    if (!cfg) {
      return { localized: false, detail };
    }
    transport = createAiTransport({ ...cfg, timeoutMs: 60_000 });
    model = options.model ?? cfg.model;
  }

  const run = (async (): Promise<boolean> => {
    const systemPrompt = [
      '你是一位擅长把晦涩代码评审报告翻译成「3 秒能看懂的大白话」的技术产品顾问。',
      '请把输入 JSON 里各评委的英文/晦涩技术评审改写成清晰、简短、说人话的简体中文，严格保留每个 reviewId、dimension、findingId。',
      '',
      '硬性写作要求：',
      '1. `summary`：1 句 20~55 字大白话总评，直接说「这次改动靠不靠谱、最要命的风险是什么」，不要堆砌类名或变量名。',
      '2. `findings[].title`：10~24 字大白话短标题，直接点明什么功能出了什么问题（如「老师进教室时辅助引擎漏传 AppKey」），禁止写 URL、文件路径、代码片段或 `m_bRecordFaild` 这类原始变量名。',
      '3. `findings[].consequence`：1 句大白话说明会造成什么具体用户故障或业务后果（尽量不要塞代码变量名）。',
      '4. `findings[].trigger`：1 句简洁中文说明在什么用户操作或运行条件下会触发（必要时可在括号里附关键接口或函数名方便研发核查）。',
      '5. `dimensions[].rationale`：1 句简洁中文说明该项为什么给这个星级。',
      '6. 只返回单个纯 JSON 对象，不要输出 Markdown 代码块或任何额外解释：',
      '{',
      '  "reviews": [',
      '    {',
      '      "reviewId": 1,',
      '      "summary": "一句话中文总评",',
      '      "dimensions": [{ "dimension": "understanding", "rationale": "一句中文理由" }],',
      '      "findings": [{ "findingId": "F1", "title": "10~24字中文短标题", "trigger": "一句中文触发条件", "consequence": "一句中文业务后果" }]',
      '    }',
      '  ]',
      '}',
    ].join('\n');

    const payload = {
      sessionTitle: detail.sessionContext?.title ?? sessionId,
      taskSummary: detail.sessionContext?.taskSummary ?? null,
      reviews: detail.reviews.map((rev) => ({
        reviewId: rev.id,
        judgeModel: rev.judgeModel,
        summary: rev.summary ?? null,
        dimensions: rev.dimensions.map((d) => ({
          dimension: d.dimension,
          score: d.effectiveScore ?? d.baseAnchorScore,
          rationale: d.rationale,
        })),
        findings: rev.findings.map((f) => ({
          findingId: f.findingId,
          severity: f.severity,
          filePath: f.filePath,
          lineStart: f.lineStart,
          title: f.title ?? null,
          trigger: f.trigger,
          consequence: f.consequence,
        })),
      })),
    };

    const res = await transport!({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(payload) },
      ],
      maxTokens: 4096,
    });

    const parsed = tryParseJsonObject(res.text);
    if (!parsed || !Array.isArray(parsed.reviews)) {
      return false;
    }

    const byReviewId = new Map<number, Record<string, unknown>>();
    for (const item of parsed.reviews) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const rid = Number(obj.reviewId);
      if (Number.isInteger(rid) && rid > 0) {
        byReviewId.set(rid, obj);
      }
    }
    if (byReviewId.size === 0) return false;

    const latestEval = getSessionEvalById(db, detail.eval.id);
    if (!latestEval) return false;
    const storedReviews = listSessionEvalReviews(db, latestEval.id);
    const basisObj = { ...(latestEval.difficultyBasis ?? {}) } as Record<string, unknown>;
    const existingSummaries =
      basisObj.judgeSummaries &&
      typeof basisObj.judgeSummaries === 'object' &&
      !Array.isArray(basisObj.judgeSummaries)
        ? { ...(basisObj.judgeSummaries as Record<string, string>) }
        : {};

    let updatedAny = false;
    const now = nowIso();
    for (const rev of storedReviews) {
      const translated = byReviewId.get(rev.id);
      if (!translated) continue;

      const summary =
        typeof translated.summary === 'string' && translated.summary.trim()
          ? redactText(translated.summary.trim()).slice(0, 300)
          : '';
      if (summary) {
        existingSummaries[rev.judgeId] = summary;
        updatedAny = true;
      }

      const dimMap = new Map<string, string>();
      if (Array.isArray(translated.dimensions)) {
        for (const d of translated.dimensions) {
          if (!d || typeof d !== 'object') continue;
          const rec = d as Record<string, unknown>;
          const key = typeof rec.dimension === 'string' ? rec.dimension.trim() : '';
          const rat = typeof rec.rationale === 'string' ? rec.rationale.trim() : '';
          if (key && rat) dimMap.set(key, redactText(rat).slice(0, 600));
        }
      }

      const findingMap = new Map<
        string,
        { title?: string; trigger?: string; consequence?: string }
      >();
      if (Array.isArray(translated.findings)) {
        for (const f of translated.findings) {
          if (!f || typeof f !== 'object') continue;
          const rec = f as Record<string, unknown>;
          const fid = typeof rec.findingId === 'string' ? rec.findingId.trim() : '';
          if (!fid) continue;
          const title = typeof rec.title === 'string' && rec.title.trim()
            ? redactText(rec.title.trim()).slice(0, 120)
            : undefined;
          const trigger = typeof rec.trigger === 'string' && rec.trigger.trim()
            ? redactText(rec.trigger.trim()).slice(0, 400)
            : undefined;
          const consequence = typeof rec.consequence === 'string' && rec.consequence.trim()
            ? redactText(rec.consequence.trim()).slice(0, 400)
            : undefined;
          findingMap.set(fid, { title, trigger, consequence });
        }
      }

      const nextDims = rev.dimensions.map((d) => {
        const nextRat = dimMap.get(d.dimension);
        return nextRat ? { ...d, rationale: nextRat } : d;
      });
      const nextFindings = rev.findings.map((f) => {
        const tf = findingMap.get(f.findingId);
        if (!tf) return f;
        return {
          ...f,
          ...(tf.title ? { title: tf.title } : {}),
          ...(tf.trigger ? { trigger: tf.trigger } : {}),
          ...(tf.consequence ? { consequence: tf.consequence } : {}),
        };
      });

      if (dimMap.size > 0 || findingMap.size > 0) {
        db.prepare(
          'UPDATE session_eval_review SET dimensions_json = ?, findings_json = ?, updated_at = ? WHERE id = ?',
        ).run(JSON.stringify(nextDims), JSON.stringify(nextFindings), now, rev.id);
        updatedAny = true;
      }
    }

    if (updatedAny) {
      basisObj.judgeSummaries = existingSummaries;
      db.prepare('UPDATE session_eval SET difficulty_basis_json = ? WHERE id = ?').run(
        JSON.stringify(basisObj),
        latestEval.id,
      );
      localizationFailures.delete(failKey);
    } else {
      const prev = localizationFailures.get(failKey);
      localizationFailures.set(failKey, {
        attempts: (prev?.attempts ?? 0) + 1,
        lastAttemptMs: Date.now(),
      });
    }
    return updatedAny;
  })()
    .catch(() => {
      const prev = localizationFailures.get(failKey);
      localizationFailures.set(failKey, {
        attempts: (prev?.attempts ?? 0) + 1,
        lastAttemptMs: Date.now(),
      });
      return false;
    })
    .finally(() => {
      inFlightReviewLocalizations.delete(sessionId);
    });

  inFlightReviewLocalizations.set(sessionId, run);
  const localized = await run;
  return { localized, detail: getSessionEvalDetail(db, sessionId) };
}
