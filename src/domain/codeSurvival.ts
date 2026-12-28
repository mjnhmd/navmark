/**
 * Squash/Rebase-compatible T+7d / T+14d Code Survival Patrol (`src/domain/codeSurvival.ts`).
 *
 * Implements the 3-step waterfall survival check:
 * 1. `commit_ancestry`: original `post_head_sha` is reachable on `defaultBranch` -> exact
 *    Context-3 shingle survival + `Revert` & follow-up fix commit detection.
 * 2. `patch_or_line_match`: original SHA unreachable (PR Squash Merge / Rebase) -> scans
 *    `git patch-id --stable` on default branch AND Context-3 shingle counts on
 *    `<defaultBranch>:<filePath>` with `preRunmark` baseline subtraction:
 *    `sum(min(addedCount, max(0, mainBranchCount - baselineCount))) / lines_attributed`.
 *    When `lines_attributed === 0` and no `patch-id` hits, survival stays `NULL` (never fake 100%).
 * 3. `unmerged_pending`: unreachable & absent on default branch, but feature branch still exists
 *    with surviving changes -> marks `unmerged_pending`, keeps survival `NULL`, and skips ALL
 *    rollback penalties and judge `fn_penalized`连坐.
 *
 * On confirmed revert or major rewrite (`survival_rate < 0.25`):
 * - Revokes prior `helped` memory credits via `backfillMemoryVerdictsOnRollback()` (single
 *   `session_memory_eval` Darwinian delta-settlement).
 * - Marks `fn_penalized = 1` on any `session_eval_review` that approved without valid `must_fix`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Db } from '../db/index.js';
import type {
  Context3ShingleEntry,
  EvalReviewFindingItem,
  EvalSurvivalMethod,
  SessionEvalRecord,
} from '../shared/types.js';
import { getAgentSession } from './agentSessions.js';
import { hasAutomationStepForTarget, recordAutomationStep } from './automationAudit.js';
import { computeFileContext3Shingles } from './evalSnapshot.js';
import { nowIso } from './ids.js';
import { getSessionEvalById, getSessionHarvest } from './sessionHarvest.js';
import {
  backfillMemoryVerdictsOnHighSurvival,
  backfillMemoryVerdictsOnRollback,
} from './sessionMemoryEval.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function runGit(
  cwd: string,
  args: string[],
  input?: string,
): { ok: boolean; stdout: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 12_000,
    maxBuffer: 16 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}),
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
  };
}

function refExists(repoDir: string, ref: string): boolean {
  if (!ref) return false;
  return runGit(repoDir, ['rev-parse', '--verify', '--quiet', ref]).ok;
}

export function resolveDefaultBranch(
  repoDir: string,
  configuredDefault?: string | null,
): string | null {
  const candidates: string[] = [];
  if (configuredDefault?.trim()) {
    candidates.push(configuredDefault.trim());
    candidates.push(`origin/${configuredDefault.trim()}`);
  }
  const sym = runGit(repoDir, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (sym.ok && sym.stdout.trim()) {
    const short = sym.stdout.trim().replace(/^refs\/remotes\//, '');
    const bare = short.replace(/^origin\//, '');
    candidates.push(bare, short);
  }
  candidates.push('main', 'master', 'origin/main', 'origin/master', 'HEAD');

  for (const cand of candidates) {
    if (refExists(repoDir, cand)) return cand;
  }
  return null;
}

function resolveRepoCheckoutForEval(
  db: Db,
  evalRec: SessionEvalRecord,
): { repoDir: string; defaultBranch: string | null } | null {
  if (evalRec.projectKey) {
    const row = db
      .prepare<{ path: string; default_branch: string | null }>(
        `SELECT c.path, c.default_branch
           FROM checkout c
           JOIN project p ON p.id = c.project_id
          WHERE p.project_key = ?
            AND c.device_id IS NULL
            AND c.path NOT LIKE 'navmark-device://%'
          ORDER BY CASE WHEN c.kind = 'clone' THEN 0 ELSE 1 END, c.id ASC
          LIMIT 1`,
      )
      .get(evalRec.projectKey);
    if (row?.path && existsSync(row.path)) {
      return {
        repoDir: resolve(row.path),
        defaultBranch: resolveDefaultBranch(row.path, row.default_branch),
      };
    }
  }
  const session = getAgentSession(db, evalRec.sessionId);
  const candidateDir = session?.cwd || session?.worktreePath;
  if (candidateDir && existsSync(candidateDir)) {
    return {
      repoDir: resolve(candidateDir),
      defaultBranch: resolveDefaultBranch(candidateDir, null),
    };
  }
  return null;
}

/**
 * Compute baseline-subtracted Context-3 shingle survival rate on a given Git ref:
 * `sum(min(addedCount, max(0, refCount - baselineCount))) / linesAttributed`.
 */
export function computeShingleSurvivalOnRef(
  repoDir: string,
  gitRef: string,
  lineFingerprints: Record<string, Context3ShingleEntry[]>,
  linesAttributed: number,
): { survived: number; rate: number | null } {
  const files = Object.keys(lineFingerprints);
  if (files.length === 0 || linesAttributed <= 0) {
    return { survived: 0, rate: null };
  }

  let survived = 0;
  for (const relPath of files) {
    const entries = lineFingerprints[relPath] ?? [];
    if (entries.length === 0) continue;
    const showRes = runGit(repoDir, ['show', `${gitRef}:${relPath}`]);
    if (!showRes.ok || !showRes.stdout) continue;
    const refCounts = computeFileContext3Shingles(showRes.stdout).counts;
    for (const entry of entries) {
      const refCount = refCounts.get(entry.hash) ?? 0;
      const net = Math.min(entry.addedCount, Math.max(0, refCount - entry.baselineCount));
      survived += net;
    }
  }

  return {
    survived,
    rate: Number(Math.min(1, Math.max(0, survived / linesAttributed)).toFixed(4)),
  };
}

function scanPatchIdMatchOnBranch(
  repoDir: string,
  defaultBranch: string,
  patchIds: readonly string[],
  maxCommits = 80,
): { matchedSha: string | null } {
  if (patchIds.length === 0) return { matchedSha: null };
  const targetSet = new Set(patchIds);
  const logRes = runGit(repoDir, [
    'log',
    defaultBranch,
    `-n${maxCommits}`,
    '--format=%H',
  ]);
  if (!logRes.ok || !logRes.stdout.trim()) return { matchedSha: null };

  for (const sha of logRes.stdout.trim().split('\n')) {
    const cleanSha = sha.trim();
    if (!cleanSha) continue;
    const showRes = runGit(repoDir, ['show', '--format=', '--no-ext-diff', '--no-color', cleanSha]);
    if (!showRes.ok || !showRes.stdout.trim()) continue;
    const pidRes = runGit(repoDir, ['patch-id', '--stable'], showRes.stdout);
    if (!pidRes.ok) continue;
    const pid = pidRes.stdout.trim().split(/\s+/)[0];
    if (pid && targetSet.has(pid)) {
      return { matchedSha: cleanSha };
    }
  }
  return { matchedSha: null };
}

function scanRevertAndFollowupCommits(params: {
  repoDir: string;
  defaultBranch: string;
  postHeadSha: string | null;
  matchedSha?: string | null;
  sessionCommitShas: readonly string[];
  changedFiles: readonly string[];
  evaluatedAtIso: string;
  shingleRate?: number | null;
}): { reverted: boolean; followupFixCommits: number } {
  const {
    repoDir,
    defaultBranch,
    postHeadSha,
    matchedSha,
    sessionCommitShas,
    changedFiles,
    evaluatedAtIso,
    shingleRate,
  } = params;
  const ownShas = new Set(sessionCommitShas.filter(Boolean));
  if (postHeadSha) ownShas.add(postHeadSha);
  if (matchedSha) ownShas.add(matchedSha);

  let postSubject: string | null = null;
  const subjectRef = matchedSha ?? postHeadSha;
  if (subjectRef) {
    const subjRes = runGit(repoDir, ['show', '-s', '--format=%s', subjectRef]);
    if (subjRes.ok && subjRes.stdout.trim()) {
      postSubject = subjRes.stdout.trim().toLowerCase();
    }
  }

  const evalMs = Date.parse(evaluatedAtIso);
  const hasEvalMs = Number.isFinite(evalMs);

  // Prefer exact commit ancestry range (`<base>..defaultBranch`).
  // On Squash Merge without exact base SHA, bound history strictly by `--since=<evaluatedAtIso>`
  // so pre-session historical reverts on the same file can NEVER trigger false positives.
  const baseAncestor =
    postHeadSha &&
    runGit(repoDir, ['merge-base', '--is-ancestor', postHeadSha, defaultBranch]).ok
      ? postHeadSha
      : matchedSha &&
          runGit(repoDir, ['merge-base', '--is-ancestor', matchedSha, defaultBranch]).ok
        ? matchedSha
        : null;
  const hasExactBase = Boolean(baseAncestor);
  const rangeArg = baseAncestor ? `${baseAncestor}..${defaultBranch}` : defaultBranch;
  const sinceArgs = !hasExactBase && evaluatedAtIso ? [`--since=${evaluatedAtIso}`] : [];

  const logArgs = ['log', rangeArg, ...sinceArgs, '-n60', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e'];
  const logRes = runGit(repoDir, logArgs);
  let reverted = false;
  let followupFixCommits = 0;

  if (logRes.ok && logRes.stdout.trim()) {
    const records = logRes.stdout.split('\x1e').filter((r) => r.trim().length > 0);
    for (const rec of records) {
      const [shaRaw, commitIsoRaw, subjRaw, bodyRaw] = rec.split('\x1f');
      const sha = (shaRaw ?? '').trim();
      if (!sha || ownShas.has(sha)) continue;
      if (!hasExactBase && hasEvalMs) {
        const cMs = Date.parse((commitIsoRaw ?? '').trim());
        if (Number.isFinite(cMs) && cMs < evalMs - 1_000) continue;
      }
      const subject = (subjRaw ?? '').trim();
      const body = (bodyRaw ?? '').trim();
      const combinedLower = `${subject}\n${body}`.toLowerCase();

      const mentionsSessionSha = [...ownShas].some(
        (own) => own.length >= 7 && combinedLower.includes(own.slice(0, 7).toLowerCase()),
      );
      const isRevertMsg =
        /^revert\b/i.test(subject) || combinedLower.includes('this reverts commit');
      // Only attribute a subject-only revert (without SHA) when the subject is distinctive (>=16 chars)
      // AND shingle survival confirms our lines actually dropped below 50%.
      const corroboratedSubjectMatch = Boolean(
        postSubject &&
          postSubject.length >= 16 &&
          combinedLower.includes(postSubject) &&
          shingleRate !== undefined &&
          shingleRate !== null &&
          shingleRate < 0.5,
      );
      if (isRevertMsg && (mentionsSessionSha || corroboratedSubjectMatch)) {
        reverted = true;
      }
    }
  }

  if (changedFiles.length > 0) {
    const fileLogRes = runGit(repoDir, [
      'log',
      rangeArg,
      ...sinceArgs,
      '-n30',
      '--format=%H%x1f%cI%x1f%s',
      '--',
      ...changedFiles.slice(0, 30),
    ]);
    if (fileLogRes.ok && fileLogRes.stdout.trim()) {
      for (const line of fileLogRes.stdout.trim().split('\n')) {
        const [shaRaw, commitIsoRaw, subjRaw] = line.split('\x1f');
        const sha = (shaRaw ?? '').trim();
        const subject = (subjRaw ?? '').trim();
        if (!sha || ownShas.has(sha)) continue;
        if (!hasExactBase && hasEvalMs) {
          const cMs = Date.parse((commitIsoRaw ?? '').trim());
          if (Number.isFinite(cMs) && cMs < evalMs - 1_000) continue;
        }
        if (/^(?:revert|hotfix|fix(?:\([^)]*\))?[:!]|rollback)/i.test(subject)) {
          followupFixCommits += 1;
        }
        if (/^revert\b/i.test(subject)) {
          const subjectLower = subject.toLowerCase();
          const explicitShaMatch = [...ownShas].some(
            (own) => own.length >= 7 && subjectLower.includes(own.slice(0, 7).toLowerCase()),
          );
          // When `shingleRate` is null (no attributed line fingerprints), NEVER infer revert from a
          // generic file-level `Revert ...` subject without an explicit session commit SHA match.
          const corroboratedDrop =
            shingleRate !== undefined &&
            shingleRate !== null &&
            shingleRate < (hasExactBase ? 0.5 : 0.25);
          if (explicitShaMatch || corroboratedDrop) {
            reverted = true;
          }
        }
      }
    }
  }

  return { reverted, followupFixCommits };
}

function checkFeatureBranchAlive(
  repoDir: string,
  featureBranch: string | null,
  defaultBranch: string,
  postHeadSha: string | null,
  lineFingerprints: Record<string, Context3ShingleEntry[]>,
  linesAttributed: number,
): boolean {
  if (!featureBranch?.trim()) return false;
  const cleanBranch = featureBranch.trim();
  const cleanDefault = defaultBranch.replace(/^origin\//, '');
  if (cleanBranch === cleanDefault || cleanBranch === defaultBranch) return false;

  const candidateRefs = [
    `refs/heads/${cleanBranch}`,
    `refs/remotes/origin/${cleanBranch}`,
  ];
  for (const ref of candidateRefs) {
    if (!refExists(repoDir, ref)) continue;
    if (postHeadSha && runGit(repoDir, ['merge-base', '--is-ancestor', postHeadSha, ref]).ok) {
      return true;
    }
    if (linesAttributed > 0) {
      const res = computeShingleSurvivalOnRef(repoDir, ref, lineFingerprints, linesAttributed);
      if (res.survived > 0) return true;
    } else {
      return true;
    }
  }
  return false;
}

function applySurvivalRollbackBackfill(
  db: Db,
  evalRec: SessionEvalRecord,
  reason: string,
  runId?: string | null,
): { fnPenalizedReviews: number; memoryBackfilled: number } {
  const memUpdated = backfillMemoryVerdictsOnRollback(db, {
    sessionId: evalRec.sessionId,
    evalSource: 'survival_backfill',
    reason,
  });

  // Penalize any approving judge (zero valid non-dismissed must_fix findings) on this eval
  const reviews = db
    .prepare<{ id: number; findings_json: string; fn_penalized: number }>(
      'SELECT id, findings_json, fn_penalized FROM session_eval_review WHERE eval_id = ?',
    )
    .all(evalRec.id);

  let fnPenalizedReviews = 0;
  const now = nowIso();
  for (const rev of reviews) {
    let findings: EvalReviewFindingItem[] = [];
    try {
      const parsed = JSON.parse(rev.findings_json || '[]') as unknown;
      if (Array.isArray(parsed)) findings = parsed as EvalReviewFindingItem[];
    } catch {
      findings = [];
    }
    const hadBlockingMustFix = findings.some(
      (f) => f.severity === 'must_fix' && f.userVerdict !== 'false_positive',
    );
    if (!hadBlockingMustFix && rev.fn_penalized === 0) {
      db.prepare('UPDATE session_eval_review SET fn_penalized = 1, updated_at = ? WHERE id = ?').run(
        now,
        rev.id,
      );
      fnPenalizedReviews += 1;
    }
  }

  const alreadyAudited = hasAutomationStepForTarget(db, {
    module: 'session_eval',
    action: 'survival_rollback_backfill',
    targetId: evalRec.sessionId,
  });
  if (!alreadyAudited || memUpdated > 0 || fnPenalizedReviews > 0) {
    recordAutomationStep(db, {
      runId: runId ?? null,
      stage: 'decide',
      module: 'session_eval',
      action: 'survival_rollback_backfill',
      targetKind: 'agent_session',
      targetId: evalRec.sessionId,
      title: `Survival rollback backfill for session ${evalRec.sessionId}`,
      reason,
      outputJson: {
        evalId: evalRec.id,
        fnPenalizedReviews,
        memoryBackfilled: memUpdated,
      },
      status: 'ok',
    });
  }

  return { fnPenalizedReviews, memoryBackfilled: memUpdated };
}

export interface CodeSurvivalCheckResult {
  evalId: number;
  sessionId: string;
  survivalMethod: EvalSurvivalMethod | null;
  survivalRate7d: number | null;
  survivalRate14d: number | null;
  /** Computed live survival rate when `previewOnly` is true (never persisted as a frozen 7d sample). */
  previewSurvivalRate?: number | null;
  previewOnly?: boolean;
  reverted: boolean;
  followupFixCommits: number;
  fnPenalizedReviews: number;
  skippedReason?: string;
}

/**
 * Inspect code survival for a single `session_eval` record using the 3-step waterfall
 * (`commit_ancestry -> patch_or_line_match -> unmerged_pending`) and apply revert/rewrite backfill.
 */
export function inspectSessionCodeSurvival(
  db: Db,
  evalId: number,
  options: { now?: Date; ignoreAgeGate?: boolean; previewOnly?: boolean; runId?: string | null } = {},
): CodeSurvivalCheckResult {
  const evalRec = getSessionEvalById(db, evalId);
  if (!evalRec) {
    return {
      evalId,
      sessionId: '',
      survivalMethod: null,
      survivalRate7d: null,
      survivalRate14d: null,
      reverted: false,
      followupFixCommits: 0,
      fnPenalizedReviews: 0,
      skippedReason: 'eval_not_found',
    };
  }

  if (evalRec.taskKind !== 'coding') {
    return {
      evalId,
      sessionId: evalRec.sessionId,
      survivalMethod: null,
      survivalRate7d: null,
      survivalRate14d: null,
      reverted: false,
      followupFixCommits: 0,
      fnPenalizedReviews: 0,
      skippedReason: 'investigation_session',
    };
  }

  const now = options.now ?? new Date();
  const evalMs = Date.parse(evalRec.evaluatedAt);
  const ageDays = Number.isFinite(evalMs) ? (now.getTime() - evalMs) / DAY_MS : 0;
  if (!options.ignoreAgeGate && ageDays < 7) {
    return {
      evalId,
      sessionId: evalRec.sessionId,
      survivalMethod: evalRec.survivalMethod,
      survivalRate7d: evalRec.survivalRate7d,
      survivalRate14d: evalRec.survivalRate14d,
      reverted: evalRec.reverted,
      followupFixCommits: evalRec.followupFixCommits,
      fnPenalizedReviews: 0,
      skippedReason: 'too_young',
    };
  }

  const repoInfo = resolveRepoCheckoutForEval(db, evalRec);
  if (!repoInfo || !repoInfo.defaultBranch) {
    if (!options.previewOnly && !options.ignoreAgeGate && ageDays >= 7) {
      // Stamp survival_checked_at so permanently missing repos do not starve the patrol queue.
      db.prepare('UPDATE session_eval SET survival_checked_at = ? WHERE id = ?').run(
        now.toISOString(),
        evalRec.id,
      );
    }
    return {
      evalId,
      sessionId: evalRec.sessionId,
      survivalMethod: evalRec.survivalMethod,
      survivalRate7d: evalRec.survivalRate7d,
      survivalRate14d: evalRec.survivalRate14d,
      reverted: evalRec.reverted,
      followupFixCommits: evalRec.followupFixCommits,
      fnPenalizedReviews: 0,
      skippedReason: 'repo_or_default_branch_unavailable',
    };
  }

  const { repoDir, defaultBranch } = repoInfo;
  const session = getAgentSession(db, evalRec.sessionId);
  const harvest = getSessionHarvest(db, evalRec.sessionId);
  const changedFiles = Object.keys(evalRec.lineFingerprints).length > 0
    ? Object.keys(evalRec.lineFingerprints)
    : (harvest?.finalChangedFiles ?? session?.changedFiles ?? []);
  const sessionCommitShas = harvest?.commitShas ?? (evalRec.postHeadSha ? [evalRec.postHeadSha] : []);

  let survivalMethod: EvalSurvivalMethod | null = null;
  let computedRate: number | null = null;
  let reverted = false;
  let followupFixCommits = 0;

  // Step 1: `commit_ancestry` — ONLY when the session actually created pure commits
  // (`commitCount > 0 && uncommittedDirtyCount === 0`) and `postHeadSha` is an ancestor of `defaultBranch`.
  // Uncommitted-only sessions on `main` (`commitCount === 0`) MUST NOT enter `commit_ancestry`!
  const isPostHeadAncestor =
    evalRec.commitCount > 0 &&
    evalRec.uncommittedDirtyCount === 0 &&
    Boolean(evalRec.postHeadSha) &&
    runGit(repoDir, ['cat-file', '-t', evalRec.postHeadSha!]).stdout.trim() === 'commit' &&
    runGit(repoDir, ['merge-base', '--is-ancestor', evalRec.postHeadSha!, defaultBranch]).ok;

  if (isPostHeadAncestor) {
    survivalMethod = 'commit_ancestry';
    const shingle =
      evalRec.linesAttributed > 0
        ? computeShingleSurvivalOnRef(
            repoDir,
            defaultBranch,
            evalRec.lineFingerprints,
            evalRec.linesAttributed,
          )
        : { survived: 0, rate: null };
    const historyCheck = scanRevertAndFollowupCommits({
      repoDir,
      defaultBranch,
      postHeadSha: evalRec.postHeadSha,
      sessionCommitShas,
      changedFiles,
      evaluatedAtIso: evalRec.evaluatedAt,
      shingleRate: shingle.rate,
    });
    reverted = historyCheck.reverted;
    followupFixCommits = historyCheck.followupFixCommits;

    if (evalRec.linesAttributed > 0) {
      computedRate = reverted ? Math.min(shingle.rate ?? 0, 0) : shingle.rate;
    } else {
      // Low-distinctiveness edit with lines_attributed === 0: only report rate if patch-id hits or reverted
      const pidMatch = scanPatchIdMatchOnBranch(repoDir, defaultBranch, evalRec.patchIds);
      computedRate = reverted ? 0 : pidMatch.matchedSha ? 1 : null;
    }
  } else {
    // Step 2: `patch_or_line_match` — Squash Merge / Rebase Merge (or later human commit of dirty edits)
    const pidMatch = scanPatchIdMatchOnBranch(repoDir, defaultBranch, evalRec.patchIds);
    const shingle =
      evalRec.linesAttributed > 0
        ? computeShingleSurvivalOnRef(
            repoDir,
            defaultBranch,
            evalRec.lineFingerprints,
            evalRec.linesAttributed,
          )
        : { survived: 0, rate: null };

    if (pidMatch.matchedSha || shingle.survived > 0) {
      survivalMethod = 'patch_or_line_match';
      const historyCheck = scanRevertAndFollowupCommits({
        repoDir,
        defaultBranch,
        postHeadSha: evalRec.postHeadSha,
        matchedSha: pidMatch.matchedSha,
        sessionCommitShas: pidMatch.matchedSha
          ? [...sessionCommitShas, pidMatch.matchedSha]
          : sessionCommitShas,
        changedFiles,
        evaluatedAtIso: evalRec.evaluatedAt,
        shingleRate: shingle.rate,
      });
      reverted = historyCheck.reverted;
      followupFixCommits = historyCheck.followupFixCommits;

      if (evalRec.linesAttributed > 0) {
        computedRate = reverted ? 0 : shingle.rate;
      } else {
        computedRate = reverted ? 0 : pidMatch.matchedSha ? 1 : null;
      }
    } else if (evalRec.commitCount === 0) {
      // Uncommitted-only edits that were never committed to defaultBranch -> unmerged_pending (ZERO penalty!)
      survivalMethod = 'unmerged_pending';
      computedRate = null;
      reverted = false;
      followupFixCommits = 0;
    } else {
      // Step 3: `unmerged_pending` — feature branch still alive with unmerged changes -> ZERO penalty!
      const branchAlive = checkFeatureBranchAlive(
        repoDir,
        session?.branch ?? null,
        defaultBranch,
        evalRec.postHeadSha,
        evalRec.lineFingerprints,
        evalRec.linesAttributed,
      );
      if (branchAlive) {
        survivalMethod = 'unmerged_pending';
        computedRate = null;
        reverted = false;
        followupFixCommits = 0;
      } else {
        // Neither on default branch nor on live feature branch: check if reverted on default branch
        const historyCheck = scanRevertAndFollowupCommits({
          repoDir,
          defaultBranch,
          postHeadSha: evalRec.postHeadSha,
          sessionCommitShas,
          changedFiles,
          evaluatedAtIso: evalRec.evaluatedAt,
          shingleRate: evalRec.linesAttributed > 0 ? 0 : null,
        });
        reverted = historyCheck.reverted;
        followupFixCommits = historyCheck.followupFixCommits;
        if (reverted) {
          survivalMethod = 'patch_or_line_match';
          computedRate = 0;
        } else if (evalRec.linesAttributed > 0) {
          survivalMethod = 'patch_or_line_match';
          computedRate = 0;
        } else {
          // Low-distinctiveness change with 0 attributed shingles and no patch-id match -> keep NULL!
          survivalMethod = null;
          computedRate = null;
        }
      }
    }
  }

  // `ignoreAgeGate` on a <7d session MUST run in preview-only mode so `--force` never writes
  // and permanently freezes a fake `survival_rate_7d` for a 1-day-old session.
  const isPreviewOnly = Boolean(options.previewOnly || (options.ignoreAgeGate && ageDays < 7));
  if (isPreviewOnly) {
    return {
      evalId: evalRec.id,
      sessionId: evalRec.sessionId,
      survivalMethod,
      survivalRate7d: evalRec.survivalRate7d,
      survivalRate14d: evalRec.survivalRate14d,
      previewSurvivalRate: computedRate,
      previewOnly: true,
      reverted,
      followupFixCommits,
      fnPenalizedReviews: 0,
    };
  }

  const nowStr = now.toISOString();
  // Freeze `survival_rate_7d` once recorded, strictly requiring `7 <= ageDays < 14`.
  // Never fabricate a 7d sample when `< 7` days old OR when first patrolled at `>= 14` days.
  const canRecord7dSample = ageDays >= 7 && ageDays < 14;
  const nextRate7d =
    survivalMethod === 'unmerged_pending'
      ? evalRec.survivalRate7d
      : evalRec.survivalRate7d !== null
        ? evalRec.survivalRate7d
        : canRecord7dSample
          ? computedRate
          : null;
  const nextRate14d =
    survivalMethod === 'unmerged_pending'
      ? evalRec.survivalRate14d
      : ageDays >= 14
        ? evalRec.survivalRate14d !== null
          ? evalRec.survivalRate14d
          : computedRate
        : evalRec.survivalRate14d;

  db.prepare(
    `UPDATE session_eval
        SET survival_rate_7d = ?,
            survival_rate_14d = ?,
            survival_method = ?,
            reverted = ?,
            followup_fix_commits = ?,
            survival_checked_at = ?
      WHERE id = ?`,
  ).run(
    nextRate7d,
    nextRate14d,
    survivalMethod,
    reverted ? 1 : 0,
    followupFixCommits,
    nowStr,
    evalRec.id,
  );

  let fnPenalizedReviews = 0;
  const shouldBackfillPenalty =
    survivalMethod !== 'unmerged_pending' &&
    (reverted || (computedRate !== null && computedRate < 0.25));

  if (shouldBackfillPenalty) {
    const reason = reverted
      ? `Session code was reverted on default branch (${defaultBranch})`
      : `Low code survival (${Math.round((computedRate ?? 0) * 100)}%) detected on ${defaultBranch}`;
    const res = applySurvivalRollbackBackfill(db, evalRec, reason, options.runId);
    fnPenalizedReviews = res.fnPenalizedReviews;
  } else if (
    survivalMethod !== 'unmerged_pending' &&
    !reverted &&
    followupFixCommits === 0 &&
    computedRate !== null &&
    computedRate >= 0.75
  ) {
    backfillMemoryVerdictsOnHighSurvival(db, {
      sessionId: evalRec.sessionId,
      survivalRate: computedRate,
      defaultBranch: defaultBranch ?? 'default',
      runId: options.runId,
    });
  }

  return {
    evalId: evalRec.id,
    sessionId: evalRec.sessionId,
    survivalMethod,
    survivalRate7d: nextRate7d,
    survivalRate14d: nextRate14d,
    reverted,
    followupFixCommits,
    fnPenalizedReviews,
  };
}

/**
 * Periodic background patrol across `latest_session_eval` coding sessions.
 */
export function runCodeSurvivalPatrol(
  db: Db,
  options: { now?: Date; ignoreAgeGate?: boolean; limit?: number; runId?: string | null } = {},
): {
  checked: number;
  reverted: number;
  unmergedPending: number;
  fnPenalizedReviews: number;
  results: CodeSurvivalCheckResult[];
} {
  const now = options.now ?? new Date();
  const cutoff21d = new Date(now.getTime() - 21 * DAY_MS).toISOString();
  const cutoff7d = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const recheckCutoff = new Date(now.getTime() - DAY_MS).toISOString();
  const limit = Math.min(Math.max(options.limit ?? 40, 1), 200);

  const dueRows = options.ignoreAgeGate
    ? db
        .prepare<{ id: number }>(
          `SELECT id
             FROM latest_session_eval
            WHERE task_kind = 'coding'
            ORDER BY evaluated_at DESC
            LIMIT ?`,
        )
        .all(limit)
    : db
        .prepare<{ id: number }>(
          `SELECT id
             FROM latest_session_eval
            WHERE task_kind = 'coding'
              AND reverted = 0
              AND evaluated_at >= ?
              AND evaluated_at <= ?
              AND survival_rate_14d IS NULL
              AND (survival_checked_at IS NULL OR survival_checked_at < ?)
            ORDER BY COALESCE(survival_checked_at, '') ASC, evaluated_at ASC
            LIMIT ?`,
        )
        .all(cutoff21d, cutoff7d, recheckCutoff, limit);

  const results: CodeSurvivalCheckResult[] = [];
  let checked = 0;
  let reverted = 0;
  let unmergedPending = 0;
  let fnPenalizedReviews = 0;

  for (const row of dueRows) {
    const res = inspectSessionCodeSurvival(db, row.id, {
      now,
      ignoreAgeGate: options.ignoreAgeGate,
      runId: options.runId,
    });
    if (!res.skippedReason) {
      checked += 1;
      if (res.reverted) reverted += 1;
      if (res.survivalMethod === 'unmerged_pending') unmergedPending += 1;
      fnPenalizedReviews += res.fnPenalizedReviews;
    }
    results.push(res);
  }

  return { checked, reverted, unmergedPending, fnPenalizedReviews, results };
}
