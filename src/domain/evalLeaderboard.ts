/**
 * Transparent 3D Model Capability Leaderboards, Pre-Hoc Memory Contrast, and Memory Governance
 * Boards (`src/domain/evalLeaderboard.ts`).
 *
 * Hard Anti-Bias & Accuracy Invariants:
 * 1. Every query strictly reads from `latest_session_eval` view so multi-epoch rework sessions
 *    are counted EXACTLY ONCE per `session_id`.
 * 2. Routine Board (`L1~L2`) first-pass rate settles OBJECTIVELY without human sign-off
 *    (`c27b990`): a session with a confirmed failure (revert / rework commits / review block)
 *    counts as confirmed-not-passed, one with a trusted verification or `survival_rate_7d >= 0.5`
 *    counts as confirmed-passed, and anything else stays in `pendingCount`. Human `human_outcome`
 *    overrides when present. This intentionally differs from `evolutionScorecard.firstPassRate`,
 *    which requires an explicit human `accepted`.
 * 3. Hard Board (`L3~L4`) surfaces `rescueWins` (`rescue_prev_session_id IS NOT NULL` + pass + survived)
 *    and attaches bucket baseline delta (`avgScoreDelta`) once bucket sample size reaches `>= 10`.
 * 4. Judge Board aggregates dynamically from `session_eval_review.findings_json` (excluding
 *    `same_family = 1` self-reviews).
 * 5. Pre-Hoc Memory Contrast groups strictly by pre-outcome objective memory touch (`touched`: has
 *    any `session_memory_eval` row with `verdict <> 'false_trigger'`, regardless of session outcome,
 *    vs `untouched`) within identical `(project_key, difficulty_tier)` buckets, reporting sample
 *    counts `N1`/`N2` and flagging `significant = (N1 >= 5 && N2 >= 5)` to prevent circular proof.
 */

import type { Db } from '../db/index.js';
import type {
  EvalDifficultyTier,
  EvalDimensionEntry,
  EvalLeaderboardHardRow,
  EvalLeaderboardJudgeRow,
  EvalLeaderboardRoutineRow,
  EvalLeaderboardSummary,
  EvalMemoryAssetKind,
  EvalMemoryContrastBucket,
  EvalMemoryGovernanceItem,
  EvalModelFamily,
  EvalReviewFindingItem,
  HumanOutcome,
  SessionEvalRecord,
} from '../shared/types.js';
import { computeEffectiveReviewDimensions } from './sessionEval.js';
import { getSessionEvalById } from './sessionHarvest.js';
import { listSessionMemoryEvals } from './sessionMemoryEval.js';

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Number(((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(2));
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  return Number((sum / values.length).toFixed(4));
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

function computeSessionCompositeScore(
  db: Db,
  evalRec: SessionEvalRecord,
  humanOutcome: HumanOutcome,
): number | null {
  const revRows = db
    .prepare<{
      dimensions_json: string;
      findings_json: string;
      same_family: number;
    }>(
      `SELECT dimensions_json, findings_json, same_family
         FROM session_eval_review
        WHERE eval_id = ? AND same_family = 0`,
    )
    .all(evalRec.id);
  if (revRows.length === 0) return null;

  const memories = listSessionMemoryEvals(db, evalRec.id);
  const scores: number[] = [];
  for (const r of revRows) {
    const dims = parseJsonArray<EvalDimensionEntry>(r.dimensions_json);
    const findings = parseJsonArray<EvalReviewFindingItem>(r.findings_json);
    const eff = computeEffectiveReviewDimensions(
      evalRec,
      { dimensions: dims, findings },
      memories,
      humanOutcome,
    );
    for (const d of eff) {
      if (typeof d.effectiveScore === 'number') scores.push(d.effectiveScore);
    }
  }
  return mean(scores);
}

interface LatestEvalRow {
  id: number;
  session_id: string;
  project_key: string | null;
  harness: string;
  model_id: string | null;
  model_family: EvalModelFamily;
  difficulty_tier: EvalDifficultyTier | null;
  verification_tier: string;
  reads_before_first_edit: number | null;
  correction_turns: number | null;
  survival_rate_7d: number | null;
  survival_rate_14d: number | null;
  reverted: number;
  rescue_prev_session_id: string | null;
  prev_model_id: string | null;
  prev_harness: string | null;
  human_outcome: HumanOutcome;
  review_verdict: string | null;
  rework_commits_count: number;
}

export function computeEvalLeaderboard(
  db: Db,
  options: { windowDays?: number; projectKey?: string; now?: Date } = {},
): EvalLeaderboardSummary {
  const windowDays = Math.min(Math.max(Math.round(options.windowDays ?? 30), 1), 365);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();

  const clauses = ['se.evaluated_at >= ?'];
  const params: unknown[] = [since];
  if (options.projectKey?.trim()) {
    clauses.push('se.project_key = ?');
    params.push(options.projectKey.trim());
  }
  const whereSql = clauses.join(' AND ');

  const rows = db
    .prepare<LatestEvalRow>(
      `SELECT se.id,
              se.session_id,
              se.project_key,
              se.harness,
              se.model_id,
              se.model_family,
              se.difficulty_tier,
              se.verification_tier,
              se.reads_before_first_edit,
              se.correction_turns,
              se.survival_rate_7d,
              se.survival_rate_14d,
              se.reverted,
              se.rescue_prev_session_id,
              prev_s.model AS prev_model_id,
              prev_s.runtime_plugin AS prev_harness,
              COALESCE(sh.human_outcome, 'pending') AS human_outcome,
              sh.review_verdict AS review_verdict,
              COALESCE(sh.rework_commits_count, 0) AS rework_commits_count
         FROM latest_session_eval se
         LEFT JOIN session_harvest sh ON sh.session_id = se.session_id
         LEFT JOIN agent_session prev_s ON prev_s.session_id = se.rescue_prev_session_id
        WHERE ${whereSql}`,
    )
    .all(...params);

  // Pre-compute per-session composite blind-review scores (only cross-family) for bucket baseline deltas
  const scoreByEvalId = new Map<number, number>();
  for (const row of rows) {
    const full = getSessionEvalById(db, row.id);
    if (!full) continue;
    const comp = computeSessionCompositeScore(db, full, row.human_outcome);
    if (comp !== null) scoreByEvalId.set(row.id, comp);
  }

  // ------------------------------------------------------------------ 1. Routine Board (L1~L2)
  const routineRows = rows.filter((r) => r.difficulty_tier === 'L1' || r.difficulty_tier === 'L2');
  const routineBucketScores = routineRows
    .map((r) => scoreByEvalId.get(r.id))
    .filter((v): v is number => v !== undefined);
  // Gate on sessions that ACTUALLY carry a cross-family score, not on raw row count: a bucket can
  // hold 65 rows with a single reviewed one, which would make the "bucket mean" a one-sample number
  // and report `0.00` deltas as if the model matched the average.
  const routineBucketMean = routineBucketScores.length >= 10 ? mean(routineBucketScores) : null;

  const routineByModel = new Map<
    string,
    {
      modelId: string;
      modelFamily: EvalModelFamily;
      confirmedCount: number;
      firstPassCount: number;
      pendingCount: number;
      survivals: number[];
      scores: number[];
    }
  >();

  for (const r of routineRows) {
    const modelId = (r.model_id ?? '').trim() || r.harness;
    let acc = routineByModel.get(modelId);
    if (!acc) {
      acc = {
        modelId,
        modelFamily: r.model_family,
        confirmedCount: 0,
        firstPassCount: 0,
        pendingCount: 0,
        survivals: [],
        scores: [],
      };
      routineByModel.set(modelId, acc);
    }
    const autoFailed =
      r.reverted === 1 || r.rework_commits_count > 0 || r.review_verdict === 'block';
    const autoVerified =
      r.verification_tier === 'host_attested' ||
      r.verification_tier === 'hook_attested' ||
      (typeof r.survival_rate_7d === 'number' && r.survival_rate_7d >= 0.5);
    if (r.human_outcome === 'pending') {
      if (autoFailed) {
        acc.confirmedCount += 1;
      } else if (autoVerified) {
        acc.confirmedCount += 1;
        acc.firstPassCount += 1;
      } else {
        acc.pendingCount += 1;
      }
    } else {
      acc.confirmedCount += 1;
      if (r.human_outcome === 'accepted' && !autoFailed) {
        acc.firstPassCount += 1;
      }
    }
    if (typeof r.survival_rate_7d === 'number') {
      acc.survivals.push(r.survival_rate_7d);
    }
    const sc = scoreByEvalId.get(r.id);
    if (sc !== undefined) acc.scores.push(sc);
  }

  const routineBoard: EvalLeaderboardRoutineRow[] = [...routineByModel.values()]
    .map((acc) => {
      const mScore = mean(acc.scores);
      return {
        modelId: acc.modelId,
        modelFamily: acc.modelFamily,
        confirmedCount: acc.confirmedCount,
        firstPassCount: acc.firstPassCount,
        firstPassRate:
          acc.confirmedCount > 0
            ? Number((acc.firstPassCount / acc.confirmedCount).toFixed(4))
            : null,
        pendingCount: acc.pendingCount,
        survivalRate7d: mean(acc.survivals),
        survivalSamples: acc.survivals.length,
        avgScoreDelta:
          routineBucketMean !== null && mScore !== null && acc.scores.length >= 3
            ? Number((mScore - routineBucketMean).toFixed(2))
            : null,
        scoreSamples: acc.scores.length,
      };
    })
    .sort(
      (a, b) =>
        (b.firstPassRate ?? -1) - (a.firstPassRate ?? -1) ||
        b.confirmedCount - a.confirmedCount ||
        b.pendingCount - a.pendingCount,
    );

  // ------------------------------------------------------------------ 2. Hard Board (L3~L4)
  const hardRows = rows.filter((r) => r.difficulty_tier === 'L3' || r.difficulty_tier === 'L4');
  const hardBucketScores = hardRows
    .map((r) => scoreByEvalId.get(r.id))
    .filter((v): v is number => v !== undefined);
  const hardBucketMean = hardBucketScores.length >= 10 ? mean(hardBucketScores) : null;

  const hardByModel = new Map<
    string,
    {
      modelId: string;
      modelFamily: EvalModelFamily;
      totalCount: number;
      passedCount: number;
      awaitingVerificationCount: number;
      failedCount: number;
      abandonedCount: number;
      survivals: number[];
      rescueWins: number;
      scores: number[];
    }
  >();

  for (const r of hardRows) {
    const modelId = (r.model_id ?? '').trim() || r.harness;
    let acc = hardByModel.get(modelId);
    if (!acc) {
      acc = {
        modelId,
        modelFamily: r.model_family,
        totalCount: 0,
        passedCount: 0,
        awaitingVerificationCount: 0,
        failedCount: 0,
        abandonedCount: 0,
        survivals: [],
        rescueWins: 0,
        scores: [],
      };
      hardByModel.set(modelId, acc);
    }
    acc.totalCount += 1;
    const verified =
      r.verification_tier === 'host_attested' ||
      r.verification_tier === 'hook_attested' ||
      r.verification_tier === 'human' ||
      (typeof r.survival_rate_7d === 'number' && r.survival_rate_7d >= 0.5);
    const abandoned = r.human_outcome === 'abandoned';
    const explicitFailed =
      !abandoned &&
      (r.reverted === 1 ||
        r.rework_commits_count > 0 ||
        r.review_verdict === 'block' ||
        r.human_outcome === 'rolled_back' ||
        r.human_outcome === 'reworked');
    const passed = !abandoned && !explicitFailed && (r.human_outcome === 'accepted' || verified);
    if (abandoned) {
      acc.abandonedCount += 1;
    } else if (passed) {
      acc.passedCount += 1;
    } else if (explicitFailed) {
      acc.failedCount += 1;
    } else {
      acc.awaitingVerificationCount += 1;
    }

    if (typeof r.survival_rate_7d === 'number') {
      acc.survivals.push(r.survival_rate_7d);
    }
    // Rescue Win strictly requires:
    // 1. A prior failed session strictly earlier on the same item from a DIFFERENT model
    // 2. Current session passed cleanly (no review block, no rework commits, not reverted)
    // 3. Confirmed code survival (`>= 0.5`, NEVER treat NULL as survived)
    const prevModelKey = r.rescue_prev_session_id
      ? ((r.prev_model_id ?? '').trim() || (r.prev_harness ?? '').trim()).toLowerCase()
      : '';
    const currModelKey = modelId.toLowerCase();
    const isCrossModelRescue = Boolean(
      r.rescue_prev_session_id && prevModelKey && prevModelKey !== currModelKey,
    );
    const effectiveSurvival = r.survival_rate_7d ?? r.survival_rate_14d;
    const survivedOk =
      typeof effectiveSurvival === 'number' &&
      effectiveSurvival >= 0.5 &&
      (r.survival_rate_14d === null || r.survival_rate_14d >= 0.5);
    if (
      isCrossModelRescue &&
      passed &&
      r.rework_commits_count === 0 &&
      survivedOk &&
      r.reverted === 0
    ) {
      acc.rescueWins += 1;
    }
    const sc = scoreByEvalId.get(r.id);
    if (sc !== undefined) acc.scores.push(sc);
  }

  const hardBoard: EvalLeaderboardHardRow[] = [...hardByModel.values()]
    .map((acc) => {
      const mScore = mean(acc.scores);
      const settledCount = acc.passedCount + acc.failedCount;
      return {
        modelId: acc.modelId,
        modelFamily: acc.modelFamily,
        totalCount: acc.totalCount,
        passedCount: acc.passedCount,
        awaitingVerificationCount: acc.awaitingVerificationCount,
        failedCount: acc.failedCount,
        abandonedCount: acc.abandonedCount,
        // Exclude awaiting-verification and abandoned sessions from passRate denominator (#5)
        // so "0 passed / 4 awaiting" reports `null` instead of a misleading `0%`.
        passRate:
          settledCount > 0 ? Number((acc.passedCount / settledCount).toFixed(4)) : null,
        survivalRate7d: mean(acc.survivals),
        survivalSamples: acc.survivals.length,
        rescueWins: acc.rescueWins,
        avgScoreDelta:
          hardBucketMean !== null && mScore !== null && acc.scores.length >= 3
            ? Number((mScore - hardBucketMean).toFixed(2))
            : null,
        scoreSamples: acc.scores.length,
      };
    })
    .sort(
      (a, b) =>
        b.rescueWins - a.rescueWins ||
        (b.passRate ?? -1) - (a.passRate ?? -1) ||
        b.totalCount - a.totalCount,
    );

  // ------------------------------------------------------------------ 3. Judge Board
  const judgeReviewRows = db
    .prepare<{
      judge_id: string;
      judge_model: string;
      judge_family: string;
      findings_json: string;
      filtered_no_triple_count: number;
      fn_penalized: number;
    }>(
      `SELECT r.judge_id, r.judge_model, r.judge_family, r.findings_json,
              r.filtered_no_triple_count, r.fn_penalized
         FROM session_eval_review r
         JOIN latest_session_eval se ON se.id = r.eval_id
        WHERE r.same_family = 0 AND ${whereSql}`,
    )
    .all(...params);

  const judgeMap = new Map<string, EvalLeaderboardJudgeRow>();
  for (const r of judgeReviewRows) {
    const key = `${r.judge_model}::${r.judge_family}`;
    let acc = judgeMap.get(key);
    if (!acc) {
      acc = {
        judgeModel: r.judge_model,
        judgeFamily: r.judge_family,
        judgeIds: [],
        reviewsCount: 0,
        validFindingsCount: 0,
        confirmedCount: 0,
        falsePositiveCount: 0,
        filteredNoTripleCount: 0,
        fnPenalizedCount: 0,
      };
      judgeMap.set(key, acc);
    }
    if (r.judge_id && !acc.judgeIds!.includes(r.judge_id)) {
      acc.judgeIds!.push(r.judge_id);
    }
    acc.reviewsCount += 1;
    const findings = parseJsonArray<EvalReviewFindingItem>(r.findings_json);
    acc.validFindingsCount += findings.length;
    for (const f of findings) {
      if (f.userVerdict === 'confirmed') acc.confirmedCount += 1;
      else if (f.userVerdict === 'false_positive') acc.falsePositiveCount += 1;
    }
    acc.filteredNoTripleCount += Number(r.filtered_no_triple_count ?? 0);
    if (Number(r.fn_penalized ?? 0) === 1) acc.fnPenalizedCount += 1;
  }

  const judgeBoard = [...judgeMap.values()].sort(
    (a, b) =>
      b.confirmedCount - a.confirmedCount ||
      a.falsePositiveCount - b.falsePositiveCount ||
      b.reviewsCount - a.reviewsCount,
  );

  // ------------------------------------------------------------------ 4. Pre-Hoc Memory Contrast
  // Strictly partition by pre-hoc objective touch (ANY session_memory_eval with verdict <> 'false_trigger',
  // regardless of whether the session succeeded or failed!)
  const touchedEvalIds = new Set<number>(
    db
      .prepare<{ eval_id: number }>(
        `SELECT DISTINCT m.eval_id
           FROM session_memory_eval m
           JOIN latest_session_eval se ON se.id = m.eval_id
          WHERE m.verdict <> 'false_trigger' AND ${whereSql}`,
      )
      .all(...params)
      .map((r) => r.eval_id),
  );

  const contrastBuckets = new Map<
    string,
    {
      projectKey: string;
      difficultyTier: EvalDifficultyTier;
      touched: LatestEvalRow[];
      untouched: LatestEvalRow[];
    }
  >();

  for (const r of rows) {
    if (!r.project_key || !r.difficulty_tier) continue;
    const key = `${r.project_key}::${r.difficulty_tier}`;
    let b = contrastBuckets.get(key);
    if (!b) {
      b = {
        projectKey: r.project_key,
        difficultyTier: r.difficulty_tier,
        touched: [],
        untouched: [],
      };
      contrastBuckets.set(key, b);
    }
    if (touchedEvalIds.has(r.id)) b.touched.push(r);
    else b.untouched.push(r);
  }

  const computeReworkRate = (list: LatestEvalRow[]): number | null => {
    const confirmed = list.filter((r) => r.human_outcome !== 'pending');
    if (confirmed.length === 0) return null;
    const reworked = confirmed.filter(
      (r) =>
        r.human_outcome === 'reworked' ||
        r.human_outcome === 'rolled_back' ||
        r.reverted === 1,
    ).length;
    return Number((reworked / confirmed.length).toFixed(4));
  };

  const memoryContrast: EvalMemoryContrastBucket[] = [...contrastBuckets.values()]
    .map((b) => {
      const medReadsT = median(
        b.touched
          .map((r) => r.reads_before_first_edit)
          .filter((v): v is number => typeof v === 'number'),
      );
      const medReadsU = median(
        b.untouched
          .map((r) => r.reads_before_first_edit)
          .filter((v): v is number => typeof v === 'number'),
      );
      const corrT = mean(
        b.touched
          .map((r) => r.correction_turns)
          .filter((v): v is number => typeof v === 'number'),
      );
      const corrU = mean(
        b.untouched
          .map((r) => r.correction_turns)
          .filter((v): v is number => typeof v === 'number'),
      );
      const reworkT = computeReworkRate(b.touched);
      const reworkU = computeReworkRate(b.untouched);
      const survT = mean(
        b.touched
          .map((r) => r.survival_rate_7d)
          .filter((v): v is number => typeof v === 'number'),
      );
      const survU = mean(
        b.untouched
          .map((r) => r.survival_rate_7d)
          .filter((v): v is number => typeof v === 'number'),
      );

      return {
        projectKey: b.projectKey,
        difficultyTier: b.difficultyTier,
        touchedCount: b.touched.length,
        untouchedCount: b.untouched.length,
        significant: b.touched.length >= 5 && b.untouched.length >= 5,
        medianReadsBeforeEditTouched: medReadsT,
        medianReadsBeforeEditUntouched: medReadsU,
        readsBeforeEditDelta:
          medReadsT !== null && medReadsU !== null
            ? Number((medReadsT - medReadsU).toFixed(2))
            : null,
        avgCorrectionTurnsTouched: corrT,
        avgCorrectionTurnsUntouched: corrU,
        reworkRateTouched: reworkT,
        reworkRateUntouched: reworkU,
        reworkRateDelta:
          reworkT !== null && reworkU !== null
            ? Number((reworkT - reworkU).toFixed(4))
            : null,
        survival7dTouched: survT,
        survival7dUntouched: survU,
        survival7dDelta:
          survT !== null && survU !== null ? Number((survT - survU).toFixed(4)) : null,
      };
    })
    .sort(
      (a, b) =>
        Number(b.significant) - Number(a.significant) ||
        b.touchedCount + b.untouchedCount - (a.touchedCount + a.untouchedCount),
    );

  // ------------------------------------------------------------------ 5. Memory Governance 3 Boards
  const memRows = db
    .prepare<{
      asset_kind: EvalMemoryAssetKind;
      asset_id: string;
      project_key: string | null;
      verdict: string;
      code_ref_fresh: number | null;
      survival_rate_7d: number | null;
    }>(
      `SELECT m.asset_kind, m.asset_id, m.project_key, m.verdict, m.code_ref_fresh,
              se.survival_rate_7d
         FROM session_memory_eval m
         JOIN latest_session_eval se ON se.id = m.eval_id
        WHERE ${whereSql}`,
    )
    .all(...params);

  const memAgg = new Map<
    string,
    {
      assetKind: EvalMemoryAssetKind;
      assetId: string;
      projectKey: string | null;
      helpedCount: number;
      ignoredValidCount: number;
      misleadingStaleCount: number;
      falseTriggerCount: number;
      survivals: number[];
      codeRefFresh: boolean | null;
    }
  >();

  for (const r of memRows) {
    const key = `${r.asset_kind}:${r.asset_id}`;
    let acc = memAgg.get(key);
    if (!acc) {
      acc = {
        assetKind: r.asset_kind,
        assetId: r.asset_id,
        projectKey: r.project_key,
        helpedCount: 0,
        ignoredValidCount: 0,
        misleadingStaleCount: 0,
        falseTriggerCount: 0,
        survivals: [],
        codeRefFresh: r.code_ref_fresh === null ? null : r.code_ref_fresh === 1,
      };
      memAgg.set(key, acc);
    }
    if (r.verdict === 'helped') acc.helpedCount += 1;
    else if (r.verdict === 'ignored_valid') acc.ignoredValidCount += 1;
    else if (r.verdict === 'misleading_stale') acc.misleadingStaleCount += 1;
    else if (r.verdict === 'false_trigger') acc.falseTriggerCount += 1;
    if (r.code_ref_fresh === 0) acc.codeRefFresh = false;
    if (typeof r.survival_rate_7d === 'number') acc.survivals.push(r.survival_rate_7d);
  }

  const resolveAssetTitle = (kind: EvalMemoryAssetKind, assetId: string): string => {
    const numId = Number(assetId);
    if (kind === 'rule' && Number.isInteger(numId)) {
      const row = db.prepare<{ title: string }>('SELECT title FROM rule WHERE id = ?').get(numId);
      if (row?.title) return row.title;
    } else if (kind === 'topic' && Number.isInteger(numId)) {
      const row = db
        .prepare<{ title: string }>('SELECT title FROM knowledge_topic WHERE id = ?')
        .get(numId);
      if (row?.title) return row.title;
    } else if (kind === 'doc_digest' && Number.isInteger(numId)) {
      const row = db
        .prepare<{ path: string | null }>('SELECT path FROM source WHERE id = ?')
        .get(numId);
      if (row?.path) return row.path;
    } else if (kind === 'root_cause' && Number.isInteger(numId)) {
      const row = db
        .prepare<{ mechanism: string }>('SELECT mechanism FROM root_cause WHERE id = ?')
        .get(numId);
      if (row?.mechanism) return row.mechanism.slice(0, 80);
    }
    return `${kind}#${assetId}`;
  };

  const allGovItems: EvalMemoryGovernanceItem[] = [...memAgg.values()].map((acc) => ({
    assetKind: acc.assetKind,
    assetId: acc.assetId,
    projectKey: acc.projectKey,
    title: resolveAssetTitle(acc.assetKind, acc.assetId),
    helpedCount: acc.helpedCount,
    ignoredValidCount: acc.ignoredValidCount,
    misleadingStaleCount: acc.misleadingStaleCount,
    falseTriggerCount: acc.falseTriggerCount,
    avgSurvival7d: mean(acc.survivals),
    codeRefFresh: acc.codeRefFresh,
  }));

  const topHelpful = allGovItems
    .filter((i) => i.helpedCount > 0)
    .sort((a, b) => b.helpedCount - a.helpedCount || (b.avgSurvival7d ?? -1) - (a.avgSurvival7d ?? -1))
    .slice(0, 10);

  // Separate confirmed/judge misleading assets from drifted-only assets needing review (#9 / #15).
  const staleMisleading = allGovItems
    .filter((i) => i.misleadingStaleCount > 0)
    .sort((a, b) => b.misleadingStaleCount - a.misleadingStaleCount)
    .slice(0, 10);

  const staleNeedsReview = allGovItems
    .filter((i) => i.codeRefFresh === false && i.misleadingStaleCount === 0)
    .slice(0, 10);

  const noisyFalseTrigger = allGovItems
    .filter((i) => i.falseTriggerCount > 0)
    .sort((a, b) => b.falseTriggerCount - a.falseTriggerCount)
    .slice(0, 10);

  return {
    windowDays,
    totalEvaluatedSessions: rows.length,
    routineBoard,
    hardBoard,
    judgeBoard,
    memoryContrast,
    memoryGovernance: {
      topHelpful,
      staleMisleading,
      staleNeedsReview,
      noisyFalseTrigger,
    },
  };
}
