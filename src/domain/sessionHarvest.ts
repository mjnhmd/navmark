/**
 * Vendor-neutral session trajectory harvest engine (`session_harvest`).
 *
 * Accepts structured submissions from:
 * - Host-driven `AgentRuntimePlugin` orchestrator (`structured_schema`)
 * - MCP callback (`mcp_callback`)
 * - Passive Claude Code / Codex hooks (`hook_events`)
 * - External control-plane `syncExternalSessions` (`fenced_legacy` / `deterministic`)
 *
 * Unifies main + child (`forensic`, `review`) session outputs into a single `session_harvest` row,
 * diffs `WorkspaceRunmark` cleanly without touching pre-existing user dirty files, records
 * `agent_runtime` token usage idempotently, and triggers rule attribution & root-cause distillation.
 */

import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import type { ExternalHarvestSubmission } from '../shared/pluginSdk.js';
import { getAgentSession } from './agentSessions.js';
import { recordAgentRuntimeUsage } from './automationAudit.js';
import { recordImplicitNegativeSample } from './correctionLoop.js';
import { redactCredentialsPreserveSignedMedia } from './credentialTripwire.js';
import { NotFoundError, ValidationError } from './errors.js';
import {
  captureEvalDiffSnapshot,
  computeObjectiveDifficultyTier,
  inferModelFamily,
} from './evalSnapshot.js';
import { distillBugRootCause } from './experienceDistill.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import { recordRuleInjections } from './ruleAttribution.js';
import {
  backfillMemoryVerdictsOnRollback,
  evaluateSessionMemoriesDeterministic,
} from './sessionMemoryEval.js';
import {
  HARVEST_SOURCES,
  HUMAN_OUTCOMES,
  type EvalCandidateSnapshot,
  type EvalEndReason,
  type EvalTaskKind,
  type EvalVerificationTier,
  type ForensicBriefPayload,
  type HarvestedCommandRun,
  type HarvestSource,
  type HumanOutcome,
  type ReviewFindingEntry,
  type ReviewVerdict,
  type SessionEvalRecord,
  type SessionHarvest,
  type SignalCoverageState,
  type TrajectoryDetour,
} from './types.js';
import { diffWorkspaceRunmark, parseStoredRunmark } from './workspaceRunmark.js';

export function extractLastFencedJson(
  rawText: string,
  fenceTag: string,
): Record<string, unknown> | null {
  if (!rawText) return null;
  const rx = new RegExp('```' + fenceTag + '\\s*([\\s\\S]*?)```', 'gi');
  let lastBody: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(rawText)) !== null) {
    if (match[1]?.trim()) lastBody = match[1].trim();
  }
  if (!lastBody) return null;
  const start = lastBody.indexOf('{');
  const end = lastBody.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(lastBody.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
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

function parseJsonObject<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function mapHarvestRow(row: Record<string, unknown>): SessionHarvest {
  return {
    sessionId: String(row.session_id),
    itemId: row.item_id === null ? null : String(row.item_id),
    projectKey: row.project_key === null ? null : String(row.project_key),
    runContextDir: row.run_context_dir === null ? null : String(row.run_context_dir),
    injectedTopicIds: parseJsonArray<number>(row.injected_topic_ids_json),
    forensicSessionId:
      row.forensic_session_id === null ? null : String(row.forensic_session_id),
    forensicBrief: parseJsonObject<ForensicBriefPayload>(row.forensic_brief_json),
    reviewSessionId: row.review_session_id === null ? null : String(row.review_session_id),
    reviewVerdict: (row.review_verdict as ReviewVerdict | null) ?? null,
    reviewFindings: parseJsonArray<ReviewFindingEntry>(row.review_findings_json),
    reworkCommitsCount: Number(row.rework_commits_count ?? 0),
    commandsRan: parseJsonArray<HarvestedCommandRun>(row.commands_ran_json),
    detours: parseJsonArray<TrajectoryDetour>(row.detours_json),
    commitShas: parseJsonArray<string>(row.commit_shas_json),
    finalChangedFiles: parseJsonArray<string>(row.final_changed_files_json),
    postRunmark: parseStoredRunmark(
      typeof row.post_runmark_json === 'string' ? row.post_runmark_json : null,
    ),
    humanOutcome: (row.human_outcome as HumanOutcome) ?? 'pending',
    harvestSource: (row.harvest_source as HarvestSource) ?? 'deterministic',
    distilledDigest: String(row.distilled_digest ?? ''),
    distilledAt: row.distilled_at === null ? null : String(row.distilled_at),
    externalUpdatedAt:
      row.external_updated_at === null ? null : String(row.external_updated_at),
    metadata: parseJsonObject<Record<string, unknown>>(row.metadata_json) ?? {},
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function computeDistilledDigest(params: {
  commitShas: string[];
  reviewVerdict: ReviewVerdict | null;
  reworkCommitsCount: number;
  humanOutcome: HumanOutcome;
  finalChangedFiles: string[];
}): string {
  return createHash('sha256')
    .update(JSON.stringify(params))
    .digest('hex')
    .slice(0, 20);
}

export function getSessionHarvest(db: Db, sessionId: string): SessionHarvest | null {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM session_harvest WHERE session_id = ?')
    .get(sessionId);
  return row ? mapHarvestRow(row) : null;
}

export function getLatestItemHarvest(db: Db, itemId: string): SessionHarvest | null {
  const row = db
    .prepare<Record<string, unknown>>(
      'SELECT * FROM session_harvest WHERE item_id = ? ORDER BY updated_at DESC LIMIT 1',
    )
    .get(itemId);
  return row ? mapHarvestRow(row) : null;
}

export function listSessionHarvests(
  db: Db,
  opts: { itemId?: string; projectKey?: string; limit?: number } = {},
): SessionHarvest[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.itemId) {
    clauses.push('item_id = ?');
    params.push(opts.itemId);
  }
  if (opts.projectKey) {
    clauses.push('project_key = ?');
    params.push(opts.projectKey);
  }
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM session_harvest ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapHarvestRow);
}

function resolveSessionVerificationTier(
  db: Db,
  itemId: string | null,
  commandsRan: readonly HarvestedCommandRun[],
  staleAfterPass: boolean,
  scope: {
    postCodeFingerprint?: string | null;
    postHeadSha?: string | null;
    sessionCreatedAt?: string | null;
  } = {},
): EvalVerificationTier {
  if (staleAfterPass) return 'stale';
  if (itemId) {
    const rawChecks = db
      .prepare<{
        result: string;
        attestation_tier: string;
        code_fingerprint: string | null;
        runmark_sha: string | null;
        checked_at: string | null;
        updated_at: string | null;
      }>(
        `SELECT result, attestation_tier, code_fingerprint, runmark_sha, checked_at, updated_at
           FROM item_verification
          WHERE item_id = ?`,
      )
      .all(itemId);
    // Scope item_verification strictly to THIS session's code state so an earlier session's
    // `host_attested` pass on the same item can never bleed onto a later session with different code.
    const checks = rawChecks.filter((c) => {
      if (c.code_fingerprint && scope.postCodeFingerprint) {
        return c.code_fingerprint === scope.postCodeFingerprint;
      }
      if (c.runmark_sha && scope.postHeadSha) {
        return c.runmark_sha === scope.postHeadSha;
      }
      if (scope.sessionCreatedAt) {
        const ts = c.checked_at ?? c.updated_at;
        if (ts && ts < scope.sessionCreatedAt) return false;
      }
      return true;
    });
    if (checks.some((c) => c.result === 'passed' && c.attestation_tier === 'host_attested')) {
      return 'host_attested';
    }
    if (checks.some((c) => c.result === 'passed' && c.attestation_tier === 'hook_attested')) {
      return 'hook_attested';
    }
    if (checks.some((c) => c.result === 'passed' && c.attestation_tier === 'human')) {
      return 'human';
    }
    if (checks.some((c) => c.result === 'stale')) {
      return 'stale';
    }
    if (checks.some((c) => c.result === 'passed' && c.attestation_tier === 'unattested')) {
      return 'unattested';
    }
  }
  const hasCorroboratedPass = commandsRan.some(
    (c) => (c.matchedContract === 'test' || c.matchedContract === 'check') && c.corroborated && c.passed === true,
  );
  if (hasCorroboratedPass) return 'hook_attested';
  const hasAnyPass = commandsRan.some((c) => c.passed === true);
  if (hasAnyPass) return 'unattested';
  return 'none';
}

export function computeEvalEpoch(
  lastEventWatermark: string,
  postCodeFingerprint: string | null | undefined,
): string {
  return createHash('sha256')
    .update(`${lastEventWatermark}:${postCodeFingerprint ?? 'readonly'}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Commit a staged `evalCandidate` from `session_harvest.metadata_json` into the official `session_eval`
 * ledger once a True Session-End Gate condition holds (`idle_lease`, `committed_quiet`,
 * `item_advanced`, `archived`, `window_cutover`, `manual`).
 */
export function commitStagedSessionEval(
  db: Db,
  sessionId: string,
  endReason: EvalEndReason,
  options: { now?: string; runId?: string | null } = {},
): SessionEvalRecord | null {
  const session = getAgentSession(db, sessionId);
  if (!session) return null;
  const harvest = getSessionHarvest(db, sessionId);
  const candidate = (harvest?.metadata?.evalCandidate as EvalCandidateSnapshot | undefined) ?? null;

  const now = options.now ?? nowIso();
  const historyMeta =
    session.metadata && typeof session.metadata === 'object'
      ? (session.metadata as Record<string, unknown>)
      : {};
  const snapshotUnavailable = historyMeta.snapshotAvailability === 'unavailable';

  // Support committing pure history backfill / external sessions without a prior harvest row
  const watermark =
    candidate?.lastEventWatermark ??
    (typeof historyMeta.historyWatermark === 'string'
      ? historyMeta.historyWatermark
      : `turns:${session.turnCount}:${session.externalUpdatedAt ?? session.updatedAt}`);
  const postFp = candidate?.postCodeFingerprint ?? null;
  const evalEpoch = candidate?.evalEpoch ?? computeEvalEpoch(watermark, postFp);

  const existingEval = db
    .prepare<{ id: number }>(
      'SELECT id FROM session_eval WHERE session_id = ? AND eval_epoch = ? LIMIT 1',
    )
    .get(sessionId, evalEpoch);

  // Content-level dedup: every hook event bumps `lastEventWatermark`, so re-harvesting an
  // unchanged working tree produces a NEW `evalEpoch` and therefore a new `session_eval` row for
  // the exact same code. That made the scheduler re-run the whole judge panel on identical diffs
  // (one real session accumulated 11 eval rows and 4 full panel runs). If this session already has
  // a row with the same code fingerprint and identical frozen diff, reuse it instead.
  const contentTwin = existingEval
    ? null
    : db
        .prepare<{ id: number }>(
          `SELECT id
             FROM session_eval
            WHERE session_id = ?
              AND post_code_fingerprint IS ?
              AND frozen_diff_text IS ?
              AND diff_files_count IS ?
            ORDER BY id DESC
            LIMIT 1`,
        )
        .get(
          sessionId,
          candidate?.postCodeFingerprint ?? null,
          candidate?.frozenDiffText ?? '',
          candidate?.diffFilesCount ?? 0,
        );
  const reusableEvalId = existingEval?.id ?? contentTwin?.id ?? null;

  const changedFiles = harvest?.finalChangedFiles ?? session.changedFiles ?? [];
  const candidateDiffFilesCount = candidate?.diffFilesCount ?? changedFiles.length;
  const sigModelId = candidate?.signals?.modelId ?? session.model ?? null;

  // Pre-commit gate (#4): passive MCP branch-cutover bulk diffs with no linked item, no user
  // message, unknown model, and >=25 changed files are workspace branch switches, not AI sessions.
  // Refuse to write them into `session_eval` at all rather than only skipping blind review later.
  if (
    reusableEvalId === null &&
    endReason === 'window_cutover' &&
    session.runtimePlugin === 'mcp-client' &&
    !sigModelId &&
    !session.itemId &&
    candidateDiffFilesCount >= 25 &&
    !session.lastUserMessage?.trim()
  ) {
    return null;
  }

  const taskKind: EvalTaskKind =
    candidate?.taskKind ??
    (harvest && (harvest.finalChangedFiles.length > 0 || harvest.commitShas.length > 0)
      ? 'coding'
      : 'investigation');
  const priorFailedSessionsOnItem = session.itemId
    ? Number(
        db
          .prepare<{ n: number }>(
            `SELECT COUNT(*) AS n FROM session_harvest
              WHERE item_id = ? AND session_id <> ?
                AND (human_outcome IN ('rolled_back','reworked') OR review_verdict = 'block')`,
          )
          .get(session.itemId, sessionId)?.n ?? 0,
      )
    : 0;

  const promptHasExplicitFileLine = session.lastUserMessage
    ? /\b[\w./-]+\.(?:ts|tsx|js|mjs|py|go|rs|java|kt|swift|c|cpp):\d+\b/.test(session.lastUserMessage)
    : undefined;

  const diffObj = computeObjectiveDifficultyTier({
    changedFiles,
    linesAdded: candidate?.linesAdded ?? 0,
    linesRemoved: candidate?.linesRemoved ?? 0,
    priorFailedSessionsOnItem,
    promptHasExplicitFileLine,
  });

  const sig = candidate?.signals ?? {};
  const histSig =
    historyMeta.historySignals && typeof historyMeta.historySignals === 'object'
      ? (historyMeta.historySignals as Record<string, unknown>)
      : {};
  const cov: Record<string, SignalCoverageState> = {
    ...(candidate?.signalCoverage ?? {}),
  };
  if (snapshotUnavailable) {
    cov.workspaceSnapshot = 'unavailable';
  }

  const modelId = sig.modelId ?? session.model ?? null;
  const modelFamily = inferModelFamily(modelId, session.runtimePlugin);
  const effort = sig.effort ?? (typeof historyMeta.effort === 'string' ? historyMeta.effort : null);
  const reasoningVisibility = sig.reasoningVisibility ?? 'unknown';

  const humanTurns =
    typeof sig.humanTurns === 'number'
      ? sig.humanTurns
      : typeof histSig.humanTurns === 'number'
        ? histSig.humanTurns
        : session.turnCount > 0
          ? session.turnCount
          : null;
  const humanInterrupts = typeof sig.humanInterrupts === 'number' ? sig.humanInterrupts : null;
  const correctionTurns = typeof sig.correctionTurns === 'number' ? sig.correctionTurns : null;
  const readCalls = typeof sig.readCalls === 'number' ? sig.readCalls : null;
  const searchCalls = typeof sig.searchCalls === 'number' ? sig.searchCalls : null;
  const editCalls = typeof sig.editCalls === 'number' ? sig.editCalls : null;
  const editFailures = typeof sig.editFailures === 'number' ? sig.editFailures : null;
  const cmdCalls =
    typeof sig.cmdCalls === 'number'
      ? sig.cmdCalls
      : typeof histSig.cmdCalls === 'number'
        ? histSig.cmdCalls
        : null;
  const cmdFailures =
    typeof sig.cmdFailures === 'number'
      ? sig.cmdFailures
      : typeof histSig.cmdFailures === 'number'
        ? histSig.cmdFailures
        : null;
  const retryLoops = typeof sig.retryLoops === 'number' ? sig.retryLoops : null;
  const readsBeforeFirstEdit =
    typeof sig.readsBeforeFirstEdit === 'number' ? sig.readsBeforeFirstEdit : null;
  const f2pObserved =
    typeof sig.f2pObserved === 'boolean' ? (sig.f2pObserved ? 1 : 0) : null;

  const verificationTier: EvalVerificationTier = candidate?.verificationTier ?? 'none';
  const staleAfterPass = candidate?.staleAfterPass ? 1 : 0;
  const snapshotMode = snapshotUnavailable ? 'diff_only_snapshot' : 'live_workspace';

  // Detect prior failed/rolled-back session whose failure occurred BEFORE this session started
  let rescuePrevSessionId: string | null = null;
  if (session.itemId && taskKind === 'coding') {
    const currentModelKey = (modelId ?? '').trim().toLowerCase() || session.runtimePlugin.toLowerCase();
    const currentStartTs = session.createdAt;
    const currentRefTs = harvest?.createdAt ?? session.createdAt;
    const prevFailed = db
      .prepare<{ session_id: string; prev_model_key: string }>(
        `SELECT sh.session_id,
                lower(COALESCE(NULLIF(trim(prev_s.model), ''), prev_s.runtime_plugin)) AS prev_model_key
           FROM session_harvest sh
           JOIN agent_session prev_s ON prev_s.session_id = sh.session_id
           LEFT JOIN latest_session_eval se ON se.session_id = sh.session_id
          WHERE sh.item_id = ?
            AND sh.session_id <> ?
            AND (
              sh.created_at < ?
              OR (
                sh.created_at = ?
                AND sh.rowid < COALESCE(
                  (SELECT cur.rowid FROM session_harvest cur WHERE cur.session_id = ?),
                  9223372036854775807
                )
              )
            )
            AND (
              (
                (sh.human_outcome IN ('rolled_back','reworked') OR sh.review_verdict = 'block')
                AND COALESCE(sh.updated_at, sh.created_at) <= ?
              )
              OR (
                COALESCE(se.reverted, 0) = 1
                AND COALESCE(se.survival_checked_at, se.evaluated_at) <= ?
              )
            )
          ORDER BY sh.updated_at DESC LIMIT 10`,
      )
      .all(
        session.itemId,
        sessionId,
        currentRefTs,
        currentRefTs,
        sessionId,
        currentStartTs,
        currentStartTs,
      );
    const diffModelPrev = prevFailed.find((r) => r.prev_model_key !== currentModelKey);
    rescuePrevSessionId = diffModelPrev?.session_id ?? null;
  }

  let evalId: number;
  if (reusableEvalId !== null) {
    evalId = reusableEvalId;
  } else {
    const res = db
      .prepare(
        `INSERT INTO session_eval (
           session_id, eval_epoch, item_id, project_key, harness, model_id, model_family,
           effort, reasoning_visibility, task_kind, end_reason, difficulty_tier, difficulty_basis_json,
           human_turns, human_interrupts, correction_turns, read_calls, search_calls,
           edit_calls, edit_failures, cmd_calls, cmd_failures, retry_loops, reads_before_first_edit,
           verification_tier, f2p_observed, stale_after_pass, diff_files_count, lines_added, lines_removed,
           pre_dirty_violations, unattributable_files, reward_hack_flags_json, rescue_prev_session_id,
           signal_coverage_json, post_head_sha, post_code_fingerprint, commit_count, uncommitted_dirty_count,
           frozen_diff_text, snapshot_mode, patch_ids_json, line_fingerprints_json, lines_attributed,
           evaluated_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         )`,
      )
      .run(
        sessionId,
        evalEpoch,
        session.itemId,
        session.projectKey,
        session.runtimePlugin,
        modelId,
        modelFamily,
        effort,
        reasoningVisibility,
        taskKind,
        endReason,
        diffObj.tier,
        JSON.stringify(diffObj.basis),
        humanTurns,
        humanInterrupts,
        correctionTurns,
        readCalls,
        searchCalls,
        editCalls,
        editFailures,
        cmdCalls,
        cmdFailures,
        retryLoops,
        readsBeforeFirstEdit,
        verificationTier,
        f2pObserved,
        staleAfterPass,
        candidate?.diffFilesCount ?? changedFiles.length,
        candidate?.linesAdded ?? 0,
        candidate?.linesRemoved ?? 0,
        candidate?.preDirtyViolations ?? 0,
        candidate?.unattributableFiles ?? 0,
        JSON.stringify(candidate?.rewardHackFlags ?? []),
        rescuePrevSessionId,
        JSON.stringify(cov),
        candidate?.postHeadSha ?? null,
        postFp,
        candidate?.commitCount ?? (harvest?.commitShas.length ?? 0),
        candidate?.uncommittedDirtyCount ?? 0,
        candidate?.frozenDiffText ?? '',
        snapshotMode,
        JSON.stringify(candidate?.patchIds ?? []),
        JSON.stringify(candidate?.lineFingerprints ?? {}),
        candidate?.linesAttributed ?? 0,
        now,
      );
    evalId = Number(res.lastInsertRowid);

    // Run Tier-A 0-Token deterministic memory attribution via single `session_memory_eval` entry
    const deliveredTopics = [
      ...new Set([
        ...(harvest?.injectedTopicIds ?? []),
        ...(candidate?.deliveredTopicIds ?? []),
      ]),
    ];
    const deliveredSources = candidate?.deliveredSourceIds ?? [];
    const traceText = [
      session.lastUserMessage ?? '',
      session.lastAssistantMessage ?? '',
      JSON.stringify(harvest?.detours ?? []),
      JSON.stringify(harvest?.reviewFindings ?? []),
    ].join(' ');

    const deliveredRootCauseIds = Array.isArray(session.metadata?.deliveredRootCauseIds)
      ? (session.metadata.deliveredRootCauseIds as number[]).filter((n) => Number.isInteger(n))
      : [];
    const deliveredHandoffSessionIds = Array.isArray(session.metadata?.deliveredHandoffSessionIds)
      ? (session.metadata.deliveredHandoffSessionIds as string[]).filter((s) => typeof s === 'string')
      : [];

    evaluateSessionMemoriesDeterministic(db, {
      evalId,
      sessionId,
      projectKey: session.projectKey,
      itemId: session.itemId,
      changedFiles,
      preHeadSha: session.preRunmark?.headSha ?? null,
      deliveredTopicIds: deliveredTopics,
      deliveredSourceIds: deliveredSources,
      deliveredRootCauseIds,
      deliveredHandoffSessionIds,
      traceText,
      runId: options.runId,
    });
  }

  return getSessionEvalById(db, evalId);
}

export function getSessionEvalById(db: Db, evalId: number): SessionEvalRecord | null {
  const row = db
    .prepare<Record<string, unknown>>(
      `SELECT se.*, sh.human_outcome AS sh_human_outcome
         FROM session_eval se
         LEFT JOIN session_harvest sh ON sh.session_id = se.session_id
        WHERE se.id = ?`,
    )
    .get(evalId);
  return row ? mapSessionEvalRow(row) : null;
}

export function getLatestSessionEval(db: Db, sessionId: string): SessionEvalRecord | null {
  const row = db
    .prepare<Record<string, unknown>>(
      `SELECT se.*, sh.human_outcome AS sh_human_outcome
         FROM latest_session_eval se
         LEFT JOIN session_harvest sh ON sh.session_id = se.session_id
        WHERE se.session_id = ?`,
    )
    .get(sessionId);
  return row ? mapSessionEvalRow(row) : null;
}

export function mapSessionEvalRow(row: Record<string, unknown>): SessionEvalRecord {
  const parseObj = <T>(raw: unknown, fallback: T): T => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    id: Number(row.id),
    sessionId: String(row.session_id),
    evalEpoch: String(row.eval_epoch),
    itemId: row.item_id === null || row.item_id === undefined ? null : String(row.item_id),
    projectKey: row.project_key === null || row.project_key === undefined ? null : String(row.project_key),
    harness: String(row.harness),
    modelId: row.model_id === null || row.model_id === undefined ? null : String(row.model_id),
    modelFamily: (row.model_family as SessionEvalRecord['modelFamily']) ?? 'unknown',
    effort: row.effort === null || row.effort === undefined ? null : String(row.effort),
    reasoningVisibility:
      (row.reasoning_visibility as SessionEvalRecord['reasoningVisibility']) ?? 'unknown',
    taskKind: (row.task_kind as EvalTaskKind) ?? 'coding',
    endReason: (row.end_reason as EvalEndReason) ?? 'manual',
    difficultyTier:
      row.difficulty_tier === null || row.difficulty_tier === undefined
        ? null
        : (String(row.difficulty_tier) as SessionEvalRecord['difficultyTier']),
    difficultyBasis: parseObj<Record<string, unknown>>(row.difficulty_basis_json, {}),
    humanTurns: row.human_turns === null ? null : Number(row.human_turns),
    humanInterrupts: row.human_interrupts === null ? null : Number(row.human_interrupts),
    correctionTurns: row.correction_turns === null ? null : Number(row.correction_turns),
    readCalls: row.read_calls === null ? null : Number(row.read_calls),
    searchCalls: row.search_calls === null ? null : Number(row.search_calls),
    editCalls: row.edit_calls === null ? null : Number(row.edit_calls),
    editFailures: row.edit_failures === null ? null : Number(row.edit_failures),
    cmdCalls: row.cmd_calls === null ? null : Number(row.cmd_calls),
    cmdFailures: row.cmd_failures === null ? null : Number(row.cmd_failures),
    retryLoops: row.retry_loops === null ? null : Number(row.retry_loops),
    readsBeforeFirstEdit:
      row.reads_before_first_edit === null ? null : Number(row.reads_before_first_edit),
    verificationTier: (row.verification_tier as EvalVerificationTier) ?? 'none',
    f2pObserved: row.f2p_observed === null ? null : Number(row.f2p_observed) === 1,
    staleAfterPass: Number(row.stale_after_pass ?? 0) === 1,
    diffFilesCount: Number(row.diff_files_count ?? 0),
    linesAdded: Number(row.lines_added ?? 0),
    linesRemoved: Number(row.lines_removed ?? 0),
    preDirtyViolations: Number(row.pre_dirty_violations ?? 0),
    unattributableFiles: Number(row.unattributable_files ?? 0),
    rewardHackFlags: parseObj<string[]>(row.reward_hack_flags_json, []),
    rescuePrevSessionId:
      row.rescue_prev_session_id === null || row.rescue_prev_session_id === undefined
        ? null
        : String(row.rescue_prev_session_id),
    signalCoverage: parseObj<Record<string, SignalCoverageState>>(row.signal_coverage_json, {}),
    postHeadSha: row.post_head_sha === null ? null : String(row.post_head_sha),
    postCodeFingerprint:
      row.post_code_fingerprint === null ? null : String(row.post_code_fingerprint),
    commitCount: Number(row.commit_count ?? 0),
    uncommittedDirtyCount: Number(row.uncommitted_dirty_count ?? 0),
    frozenDiffText: String(row.frozen_diff_text ?? ''),
    snapshotMode: (row.snapshot_mode as SessionEvalRecord['snapshotMode']) ?? 'live_workspace',
    patchIds: parseObj<string[]>(row.patch_ids_json, []),
    lineFingerprints: parseObj(row.line_fingerprints_json, {}),
    linesAttributed: Number(row.lines_attributed ?? 0),
    survivalRate7d: row.survival_rate_7d === null ? null : Number(row.survival_rate_7d),
    survivalRate14d: row.survival_rate_14d === null ? null : Number(row.survival_rate_14d),
    survivalMethod:
      row.survival_method === null || row.survival_method === undefined
        ? null
        : (String(row.survival_method) as SessionEvalRecord['survivalMethod']),
    reverted: Number(row.reverted ?? 0) === 1,
    followupFixCommits: Number(row.followup_fix_commits ?? 0),
    survivalCheckedAt: row.survival_checked_at === null ? null : String(row.survival_checked_at),
    evaluatedAt: String(row.evaluated_at),
    ...(row.sh_human_outcome ? { humanOutcome: row.sh_human_outcome as HumanOutcome } : {}),
  };
}

const ITEM_ADVANCED_STATUSES = new Set([
  'pending_test',
  'testing',
  'pending_release',
  'released',
]);

/**
 * Evaluate the True Session-End Gate across all staged `session_harvest` candidates and
 * formally commit eligible sessions into `session_eval`.
 */
export function flushReadySessionEvalGates(
  db: Db,
  options: { idleMinutes?: number; nowMs?: number; runId?: string | null } = {},
): SessionEvalRecord[] {
  const idleMs = Math.max(options.idleMinutes ?? 20, 1) * 60_000;
  const committedQuietMs = 3 * 60_000;
  const nowMs = options.nowMs ?? Date.now();
  const nowStr = new Date(nowMs).toISOString();
  const committedCutoffIso = new Date(nowMs - committedQuietMs).toISOString();
  const idleCutoffIso = new Date(nowMs - idleMs).toISOString();

  // Filter gate-eligible candidates directly in SQL BEFORE `LIMIT 200` so a backlog of fresh
  // unready candidates can NEVER starve older ready candidates.
  const rows = db
    .prepare<{
      session_id: string;
      status: string;
      settled: number;
      item_id: string | null;
      item_status: string | null;
      external_updated_at: string | null;
      harvest_metadata_json: string;
    }>(
      `SELECT sh.session_id,
              s.status,
              s.settled,
              sh.item_id,
              i.status AS item_status,
              s.external_updated_at,
              sh.metadata_json AS harvest_metadata_json
         FROM session_harvest sh
         JOIN agent_session s ON s.session_id = sh.session_id
         LEFT JOIN item i ON i.id = sh.item_id
        WHERE s.ephemeral_readonly = 0
          AND json_extract(sh.metadata_json, '$.evalCandidate.evalEpoch') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
              FROM session_eval se
             WHERE se.session_id = sh.session_id
               AND se.eval_epoch = json_extract(sh.metadata_json, '$.evalCandidate.evalEpoch')
          )
          AND (
            s.status = 'archived'
            OR i.status IN ('pending_test', 'testing', 'pending_release', 'released')
            OR (
              s.settled = 1
              AND (
                (
                  COALESCE(json_extract(sh.metadata_json, '$.evalCandidate.commitCount'), 0) > 0
                  AND COALESCE(json_extract(sh.metadata_json, '$.evalCandidate.uncommittedDirtyCount'), 0) = 0
                  AND COALESCE(json_extract(sh.metadata_json, '$.evalCandidate.capturedAt'), '') <= ?
                  AND COALESCE(s.external_updated_at, '') <= ?
                )
                OR (
                  COALESCE(json_extract(sh.metadata_json, '$.evalCandidate.capturedAt'), '') <= ?
                  AND COALESCE(s.external_updated_at, '') <= ?
                )
              )
            )
          )
        ORDER BY COALESCE(json_extract(sh.metadata_json, '$.evalCandidate.capturedAt'), sh.updated_at) ASC
        LIMIT 200`,
    )
    .all(committedCutoffIso, committedCutoffIso, idleCutoffIso, idleCutoffIso);

  const committed: SessionEvalRecord[] = [];
  for (const row of rows) {
    let candidate: EvalCandidateSnapshot | null = null;
    try {
      const parsed = JSON.parse(row.harvest_metadata_json || '{}') as Record<string, unknown>;
      if (parsed.evalCandidate && typeof parsed.evalCandidate === 'object') {
        candidate = parsed.evalCandidate as EvalCandidateSnapshot;
      }
    } catch {
      candidate = null;
    }
    if (!candidate) continue;

    // Measure quiet duration strictly from real trajectory activity (`candidate.capturedAt` /
    // `external_updated_at`), NEVER from background sync `updated_at` timestamps.
    const lastActivityMs = Math.max(
      Date.parse(candidate.capturedAt) || 0,
      row.external_updated_at ? Date.parse(row.external_updated_at) || 0 : 0,
    );
    const quietMs = Math.max(0, nowMs - lastActivityMs);

    let endReason: EvalEndReason | null = null;
    const itemTransitionedToAdvanced = Boolean(
      row.item_status &&
        ITEM_ADVANCED_STATUSES.has(row.item_status) &&
        candidate.observedItemStatus !== row.item_status,
    );
    if (row.status === 'archived') {
      endReason = 'archived';
    } else if (itemTransitionedToAdvanced) {
      endReason = 'item_advanced';
    } else if (
      row.settled === 1 &&
      candidate.commitCount > 0 &&
      candidate.uncommittedDirtyCount === 0 &&
      quietMs >= committedQuietMs
    ) {
      endReason = 'committed_quiet';
    } else if (row.settled === 1 && quietMs >= idleMs) {
      endReason = 'idle_lease';
    }

    if (endReason) {
      const rec = commitStagedSessionEval(db, row.session_id, endReason, {
        now: nowStr,
        runId: options.runId,
      });
      if (rec) committed.push(rec);
    }
  }

  return committed;
}

export async function ingestSettledSessionTree(
  db: Db,
  submission: ExternalHarvestSubmission,
  options: {
    injectedTopicIds?: readonly number[];
    triggerEvolution?: boolean;
    runId?: string | null;
    earlyEditedFiles?: readonly string[];
    sessionStartHeadSha?: string | null;
    lastEventWatermark?: string | null;
    staleAfterPass?: boolean;
    taskKind?: EvalTaskKind;
    finalizeEndReason?: EvalEndReason | null;
  } = {},
): Promise<SessionHarvest> {
  const session = getAgentSession(db, submission.mainSessionId);
  if (!session) {
    throw new NotFoundError(`Main agent session ${submission.mainSessionId} not found`);
  }

  // 1. Idempotent per-turn agent_runtime token accounting
  for (const turn of submission.turnUsages ?? []) {
    recordAgentRuntimeUsage(db, {
      sessionId: session.sessionId,
      turnNumber: turn.turnNumber,
      runtimePlugin: submission.runtimePlugin,
      model: turn.model ?? session.model,
      promptTokens: turn.promptTokens,
      completionTokens: turn.completionTokens,
      cachedTokens: turn.cachedTokens,
      totalTokens: turn.totalTokens,
      estimated: turn.estimated,
      runId: options.runId,
    });
  }

  // 2. Compute clean WorkspaceRunmark diff against PreRunmark (with early-edit claiming & unattributable guard).
  //    CRITICAL: When `snapshotAvailability === 'unavailable'` (e.g. historical archived session),
  //    NEVER scan current workspace disk so unrelated dirty edits do not contaminate the historical session!
  const workspaceDir = session.worktreePath ?? session.cwd;
  const snapshotUnavailable = session.metadata?.snapshotAvailability === 'unavailable';
  const wsDiff = snapshotUnavailable
    ? {
        postRunmark: {
          headSha: null,
          branch: session.branch,
          dirtyFileHashes: {},
          codeFingerprint: null,
          capturedAt: nowIso(),
        },
        commitShas: [] as string[],
        committedFiles: [] as string[],
        sessionDirtyFiles: [] as string[],
        untrackedSessionFiles: [] as string[],
        preDirtyViolations: [] as string[],
        unattributableFiles: [] as string[],
        allChangedFiles: [...(session.changedFiles ?? [])],
      }
    : diffWorkspaceRunmark(workspaceDir, session.preRunmark, {
        inputsFingerprint: session.preRunmark?.inputsFingerprint ?? null,
        earlyEditedFiles: options.earlyEditedFiles,
        sessionStartHeadSha: options.sessionStartHeadSha,
      });

  const detours: TrajectoryDetour[] = [...(submission.detours ?? [])];
  for (const violatedFile of wsDiff.preDirtyViolations) {
    detours.push({
      kind: 'pre_dirty_violation',
      file: violatedFile,
      detail: `Session modified pre-existing user dirty file: ${violatedFile}`,
    });
  }

  const reviewVerdict: ReviewVerdict | null = submission.reviewVerdict ?? null;
  const reviewFindings: ReviewFindingEntry[] = (submission.reviewFindings ?? []).map((f) => ({
    severity: f.severity,
    file: f.file ?? null,
    summary: redactCredentialsPreserveSignedMedia(f.summary).slice(0, 360),
    fixedInRework: Boolean(
      f.fixedInRework || (reviewVerdict === 'block' && wsDiff.commitShas.length > 1),
    ),
  }));

  if (reviewVerdict === 'block') {
    const blockSummary =
      reviewFindings
        .filter((f) => f.severity === 'must_fix')
        .map((f) => f.summary)
        .join('; ') || 'Adversarial review blocked initial patch';
    detours.push({
      kind: 'review_block',
      detail: blockSummary.slice(0, 300),
    });
    try {
      recordImplicitNegativeSample(db, {
        module: 'agent_execution',
        projectKey: session.projectKey,
        sourceKind: 'review_block',
        sourceRef: `review:${submission.reviewSessionId ?? session.sessionId}`,
        targetKind: session.itemId ? 'item' : 'agent_session',
        targetId: session.itemId ?? session.sessionId,
        aiWrongAction: 'Initial patch blocked by adversarial review',
        humanRightAction: blockSummary.slice(0, 240),
        signalDigest: wsDiff.commitShas.join(',') || session.sessionId,
        counterExample: `Review block (${session.itemId ?? session.title.slice(0, 36)}): ${blockSummary.slice(0, 140)}`,
      });
    } catch {
      // duplicate sample ignored
    }
  }

  // 3. Record on-demand rule reads (keep rule_evaluation strictly as fact log)
  if (submission.onDemandReadRuleIds && submission.onDemandReadRuleIds.length > 0) {
    recordRuleInjections(db, {
      sessionId: session.sessionId,
      itemId: session.itemId,
      onDemandReadRuleIds: submission.onDemandReadRuleIds,
    });
  }

  const existing = getSessionHarvest(db, session.sessionId);
  const humanOutcome: HumanOutcome = existing?.humanOutcome ?? 'pending';
  const harvestSource: HarvestSource =
    submission.harvestSource &&
    (HARVEST_SOURCES as readonly string[]).includes(submission.harvestSource)
      ? submission.harvestSource
      : 'deterministic';
  const reworkCommitsCount =
    submission.reviewSessionId && wsDiff.commitShas.length > 1
      ? wsDiff.commitShas.length - 1
      : 0;
  const topicIds = [
    ...new Set([
      ...(existing?.injectedTopicIds ?? []),
      ...(options.injectedTopicIds ?? []),
      ...(submission.injectedTopicIds ?? []),
      ...(Array.isArray(session.metadata?.deliveredTopicIds)
        ? (session.metadata.deliveredTopicIds as number[])
        : []),
    ]),
  ];
  const deliveredSourceIds = Array.isArray(session.metadata?.deliveredSourceIds)
    ? (session.metadata.deliveredSourceIds as number[])
    : [];

  const distilledDigest = computeDistilledDigest({
    commitShas: wsDiff.commitShas,
    reviewVerdict,
    reworkCommitsCount,
    humanOutcome,
    finalChangedFiles: wsDiff.allChangedFiles,
  });

  const forensicBrief: ForensicBriefPayload | null = submission.forensicBrief
    ? {
        hypothesis: redactCredentialsPreserveSignedMedia(
          submission.forensicBrief.hypothesis,
        ).slice(0, 600),
        keyEvidence: submission.forensicBrief.keyEvidence
          .slice(0, 12)
          .map((e) => redactCredentialsPreserveSignedMedia(e).slice(0, 300)),
        suspectFiles: submission.forensicBrief.suspectFiles.slice(0, 15),
        logSources: submission.forensicBrief.logSources.slice(0, 10),
      }
    : null;

  const commandsRan: HarvestedCommandRun[] = (submission.commandsRan ?? []).map((c) => ({
    cmd: redactText(c.cmd).slice(0, 240),
    matchedContract: c.matchedContract,
    outputExcerpt: c.outputExcerpt ? redactText(c.outputExcerpt).slice(0, 260) : null,
    corroborated: c.corroborated,
    passed: c.passed,
    exitCode: c.exitCode ?? null,
  }));

  // 4. Extract pre-truncation Context-3 shingles, patch-ids, reward-hack flags & 64KB frozen diff
  //    and stage as `session_harvest.metadata_json.evalCandidate` (decoupled from `session_eval`)
  const now = nowIso();
  const capturedSnapshot = snapshotUnavailable
    ? {
        frozenDiffText: '',
        linesAdded: 0,
        linesRemoved: 0,
        rewardHackFlags: [],
        patchIds: [],
        lineFingerprints: {},
        linesAttributed: 0,
        preExistingDirtyFiles: [] as string[],
      }
    : captureEvalDiffSnapshot(workspaceDir, session.preRunmark, wsDiff);

  const effectiveTaskKind: EvalTaskKind =
    options.taskKind ??
    (wsDiff.allChangedFiles.length > 0 || wsDiff.commitShas.length > 0 ? 'coding' : 'investigation');

  const stableWatermark =
    options.lastEventWatermark ??
    (typeof session.metadata?.hookSpool === 'object' &&
    session.metadata.hookSpool !== null &&
    typeof (session.metadata.hookSpool as { lastEventWatermark?: unknown }).lastEventWatermark === 'string'
      ? (session.metadata.hookSpool as { lastEventWatermark: string }).lastEventWatermark
      : `turns:${session.turnCount}:${submission.externalUpdatedAt ?? session.externalUpdatedAt ?? distilledDigest}`);

  const evalEpoch = computeEvalEpoch(
    stableWatermark,
    snapshotUnavailable ? null : (wsDiff.postRunmark.codeFingerprint ?? null),
  );

  const postCodeFingerprint = snapshotUnavailable ? null : (wsDiff.postRunmark.codeFingerprint ?? null);
  const postHeadSha = snapshotUnavailable ? null : wsDiff.postRunmark.headSha;
  const verificationTier = resolveSessionVerificationTier(
    db,
    session.itemId,
    commandsRan,
    Boolean(options.staleAfterPass),
    {
      postCodeFingerprint,
      postHeadSha,
      sessionCreatedAt: session.createdAt,
    },
  );

  const signalCoverage: Record<string, SignalCoverageState> = {};
  for (const [k, v] of Object.entries(submission.signalCoverage ?? {})) {
    if (v === 'measured' || v === 'unavailable') {
      signalCoverage[k] = v;
    }
  }
  if (snapshotUnavailable) {
    signalCoverage.workspaceSnapshot = 'unavailable';
  }

  // Preserve `capturedAt` when re-harvesting an unchanged trajectory (`same evalEpoch`) so
  // background re-harvests never push back the 20-minute idle gate indefinitely.
  const prevCandidate =
    existing?.metadata?.evalCandidate &&
    typeof existing.metadata.evalCandidate === 'object' &&
    !Array.isArray(existing.metadata.evalCandidate)
      ? (existing.metadata.evalCandidate as Partial<EvalCandidateSnapshot>)
      : null;
  const stableCapturedAt =
    prevCandidate?.evalEpoch === evalEpoch && typeof prevCandidate.capturedAt === 'string'
      ? prevCandidate.capturedAt
      : now;

  // Record the item's status when first staged so `item_advanced` fires only on an actual
  // transition into an advanced status, not repeatedly when the item was already in testing.
  let observedItemStatus: EvalCandidateSnapshot['observedItemStatus'] =
    prevCandidate && 'observedItemStatus' in prevCandidate
      ? (prevCandidate.observedItemStatus ?? null)
      : null;
  if (session.itemId && !(prevCandidate && 'observedItemStatus' in prevCandidate)) {
    const itemRow = db
      .prepare<{ status: string }>('SELECT status FROM item WHERE id = ?')
      .get(session.itemId);
    observedItemStatus = (itemRow?.status as EvalCandidateSnapshot['observedItemStatus']) ?? null;
  }

  const evalCandidate: EvalCandidateSnapshot = {
    evalEpoch,
    lastEventWatermark: stableWatermark,
    taskKind: effectiveTaskKind,
    capturedAt: stableCapturedAt,
    postHeadSha,
    postCodeFingerprint,
    commitCount: snapshotUnavailable ? 0 : wsDiff.commitShas.length,
    uncommittedDirtyCount: snapshotUnavailable ? 0 : wsDiff.sessionDirtyFiles.length,
    frozenDiffText: capturedSnapshot.frozenDiffText,
    diffFilesCount: snapshotUnavailable ? 0 : wsDiff.allChangedFiles.length,
    linesAdded: capturedSnapshot.linesAdded,
    linesRemoved: capturedSnapshot.linesRemoved,
    preDirtyViolations: snapshotUnavailable ? 0 : wsDiff.preDirtyViolations.length,
    unattributableFiles: snapshotUnavailable ? 0 : wsDiff.unattributableFiles.length,
    rewardHackFlags: capturedSnapshot.rewardHackFlags,
    patchIds: capturedSnapshot.patchIds,
    lineFingerprints: capturedSnapshot.lineFingerprints,
    linesAttributed: capturedSnapshot.linesAttributed,
    ...(capturedSnapshot.preExistingDirtyFiles.length > 0
      ? { preExistingDirtyFiles: capturedSnapshot.preExistingDirtyFiles }
      : {}),
    verificationTier,
    staleAfterPass: Boolean(options.staleAfterPass),
    signals: {
      ...(submission.signals ?? {}),
      modelId: submission.signals?.modelId ?? session.model ?? null,
    },
    signalCoverage,
    deliveredTopicIds: topicIds,
    deliveredSourceIds,
    branch: wsDiff.postRunmark.branch ?? session.branch,
    observedItemStatus,
  };

  const mergedHarvestMetadata: Record<string, unknown> = {
    ...(existing?.metadata ?? {}),
    evalCandidate,
  };

  db.prepare(
    `INSERT INTO session_harvest (
       session_id, item_id, project_key, run_context_dir, injected_topic_ids_json,
       forensic_session_id, forensic_brief_json, review_session_id, review_verdict, review_findings_json,
       rework_commits_count, commands_ran_json, detours_json, commit_shas_json,
       final_changed_files_json, post_runmark_json, human_outcome, harvest_source,
       distilled_digest, distilled_at, external_updated_at, metadata_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       item_id = COALESCE(excluded.item_id, session_harvest.item_id),
       project_key = COALESCE(excluded.project_key, session_harvest.project_key),
       run_context_dir = COALESCE(excluded.run_context_dir, session_harvest.run_context_dir),
       injected_topic_ids_json = CASE WHEN excluded.injected_topic_ids_json <> '[]' THEN excluded.injected_topic_ids_json ELSE session_harvest.injected_topic_ids_json END,
       forensic_session_id = COALESCE(excluded.forensic_session_id, session_harvest.forensic_session_id),
       forensic_brief_json = COALESCE(excluded.forensic_brief_json, session_harvest.forensic_brief_json),
       review_session_id = COALESCE(excluded.review_session_id, session_harvest.review_session_id),
       review_verdict = COALESCE(excluded.review_verdict, session_harvest.review_verdict),
       review_findings_json = CASE WHEN excluded.review_findings_json <> '[]' THEN excluded.review_findings_json ELSE session_harvest.review_findings_json END,
       rework_commits_count = MAX(excluded.rework_commits_count, session_harvest.rework_commits_count),
       commands_ran_json = excluded.commands_ran_json,
       detours_json = excluded.detours_json,
       commit_shas_json = excluded.commit_shas_json,
       final_changed_files_json = excluded.final_changed_files_json,
       post_runmark_json = excluded.post_runmark_json,
       harvest_source = excluded.harvest_source,
       distilled_digest = excluded.distilled_digest,
       external_updated_at = excluded.external_updated_at,
       metadata_json = excluded.metadata_json,
       updated_at = excluded.updated_at`,
  ).run(
    session.sessionId,
    session.itemId,
    session.projectKey,
    session.runContextDir,
    JSON.stringify(topicIds),
    submission.forensicSessionId ?? null,
    forensicBrief ? JSON.stringify(forensicBrief) : null,
    submission.reviewSessionId ?? null,
    reviewVerdict,
    JSON.stringify(reviewFindings),
    reworkCommitsCount,
    JSON.stringify(commandsRan),
    JSON.stringify(detours),
    JSON.stringify(wsDiff.commitShas),
    JSON.stringify(wsDiff.allChangedFiles),
    snapshotUnavailable ? null : JSON.stringify(wsDiff.postRunmark),
    humanOutcome,
    harvestSource,
    distilledDigest,
    existing?.distilledDigest === distilledDigest ? existing.distilledAt : null,
    submission.externalUpdatedAt ?? session.externalUpdatedAt ?? now,
    JSON.stringify(mergedHarvestMetadata),
    now,
    now,
  );

  const canClearArchiveBlocked = wsDiff.sessionDirtyFiles.length === 0 ? 1 : 0;
  db.prepare(
    `UPDATE agent_session
        SET changed_files_json = ?,
            harvested_updated_at = COALESCE(external_updated_at, ?),
            archive_blocked = CASE WHEN ? = 1 THEN 0 ELSE archive_blocked END,
            updated_at = ?
      WHERE session_id = ?`,
  ).run(
    JSON.stringify(wsDiff.allChangedFiles),
    now,
    canClearArchiveBlocked,
    now,
    session.sessionId,
  );

  if (submission.childSessionIds?.length) {
    const placeholders = submission.childSessionIds.map(() => '?').join(',');
    db.prepare(
      `UPDATE agent_session
          SET harvested_updated_at = COALESCE(external_updated_at, ?),
              archive_blocked = CASE WHEN ? = 1 THEN 0 ELSE archive_blocked END,
              updated_at = ?
        WHERE session_id IN (${placeholders})`,
    ).run(now, canClearArchiveBlocked, now, ...submission.childSessionIds);
  }

  // Only finalize into `session_eval` immediately when an explicit terminal gate reason holds
  // (`window_cutover`, `archived`, `manual`). Regular `Stop` turns stay staged until True Session-End Gate.
  const immediateEndReason: EvalEndReason | null =
    options.finalizeEndReason ?? (session.status === 'archived' ? 'archived' : null);
  if (immediateEndReason) {
    commitStagedSessionEval(db, session.sessionId, immediateEndReason, {
      now,
      runId: options.runId,
    });
  }

  // NOTE: Direct `evaluateSessionRules()` call is intentionally severed here to prevent
  // per-turn false-kill of valid rules; all rule/memory Darwinism settles solely via `session_memory_eval`.
  const digestChanged = !existing || existing.distilledDigest !== distilledDigest;
  if (session.settled && digestChanged && options.triggerEvolution !== false) {
    if (
      session.itemId &&
      (wsDiff.allChangedFiles.length > 0 || reviewVerdict === 'block')
    ) {
      try {
        await distillBugRootCause(db, session.itemId, {
          triggerSource: 'worker',
          runId: options.runId,
        });
      } catch {
        // ignore offline LLM
      }
    }
    db.prepare(
      'UPDATE session_harvest SET distilled_at = ?, updated_at = ? WHERE session_id = ?',
    ).run(nowIso(), nowIso(), session.sessionId);
  }

  return getSessionHarvest(db, session.sessionId)!;
}

export async function updateSessionHumanOutcome(
  db: Db,
  sessionId: string,
  outcome: HumanOutcome,
  options: { reason?: string; reevaluateRules?: boolean } = {},
): Promise<SessionHarvest> {
  if (!(HUMAN_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new ValidationError(`Invalid humanOutcome: ${outcome}`);
  }
  const harvest = getSessionHarvest(db, sessionId);
  if (!harvest) throw new NotFoundError(`Session harvest for ${sessionId} not found`);
  const now = nowIso();
  db.prepare(
    'UPDATE session_harvest SET human_outcome = ?, updated_at = ? WHERE session_id = ?',
  ).run(outcome, now, sessionId);

  if (outcome === 'rolled_back') {
    const reason = options.reason?.trim() || 'User rolled back session edits';
    recordImplicitNegativeSample(db, {
      module: 'agent_execution',
      projectKey: harvest.projectKey,
      sourceKind: 'session_rollback',
      sourceRef: `rollback:${sessionId}`,
      targetKind: harvest.itemId ? 'item' : 'agent_session',
      targetId: harvest.itemId ?? sessionId,
      aiWrongAction: `Session ${sessionId} modified ${harvest.finalChangedFiles.slice(0, 4).join(', ') || 'workspace'}`,
      humanRightAction: `Rolled back: ${reason}`,
      signalDigest: harvest.commitShas.join(',') || sessionId,
      counterExample: `Session ${sessionId} rolled back on ${harvest.itemId ?? 'unbound task'}: ${reason}`,
    });
  }

  if (options.reevaluateRules !== false && (outcome === 'rolled_back' || outcome === 'reworked')) {
    backfillMemoryVerdictsOnRollback(db, {
      sessionId,
      evalSource: 'user_feedback',
      reason: options.reason?.trim() || `Human marked session outcome as ${outcome}`,
    });
  }

  return getSessionHarvest(db, sessionId)!;
}
