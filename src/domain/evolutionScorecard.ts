/**
 * Pure-SQL zero-token Evolution Scorecard & 24h Pulse Bar aggregator (`evolutionScorecard.ts`).
 *
 * Strictly separates `navmark_brain` (background LLM budget) from `agent_runtime`
 * (coding agent execution token ledger with explicit `estimated` flag).
 */

import { readMeta, type Db } from '../db/index.js';
import {
  DAILY_AGENT_TOKEN_LIMIT_META_KEY,
  DEFAULT_DAILY_AGENT_TOKEN_LIMIT,
  getDailyAgentTokenLimit,
  getDailyTokenLimit,
  getEvalDailyTokenLimit,
  listAutomationSteps,
  todayBrainTokensUsed,
  todayEvalTokensUsed,
} from './automationAudit.js';
import { knowledgeMetrics } from './knowledgeMetrics.js';
import { INLINE_RULE_MAX_CHARS } from './ruleAttribution.js';
import type {
  DualTokenSummary,
  EvolutionPulse24h,
  EvolutionScorecard,
} from './types.js';

export const DEFAULT_AGENT_RUNTIME_DAILY_AUTO_LIMIT = DEFAULT_DAILY_AGENT_TOKEN_LIMIT;
export const AGENT_RUNTIME_BUDGET_META_KEY = DAILY_AGENT_TOKEN_LIMIT_META_KEY;

function startOfLocalDayIso(now = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function getAgentRuntimeDailyAutoLimit(db: Db): number {
  return getDailyAgentTokenLimit(db);
}

export function computeDualTokenSummary(
  db: Db,
  options: { agentRuntimeDailyAutoLimit?: number; now?: Date } = {},
): DualTokenSummary {
  const now = options.now ?? new Date();
  const dayStart = startOfLocalDayIso(now);

  const brainLimit = getDailyTokenLimit(db);
  const brainUsed = todayBrainTokensUsed(db, now);
  const brainPct =
    brainLimit > 0 ? Math.min(999, Math.round((brainUsed / brainLimit) * 1000) / 10) : null;

  const runtimeLimit = options.agentRuntimeDailyAutoLimit ?? getAgentRuntimeDailyAutoLimit(db);
  const runtimeRow = db
    .prepare<{ used: number; has_est: number }>(
      `SELECT COALESCE(SUM(total_tokens), 0) AS used,
              COALESCE(MAX(estimated), 0) AS has_est
         FROM ai_usage_log
        WHERE source = 'agent_runtime' AND status = 'ok' AND created_at >= ?`,
    )
    .get(dayStart);
  const runtimeUsed = Number(runtimeRow?.used ?? 0);
  const runtimeEstimated = Number(runtimeRow?.has_est ?? 0) === 1;
  const runtimePct =
    runtimeLimit > 0
      ? Math.min(999, Math.round((runtimeUsed / runtimeLimit) * 1000) / 10)
      : null;

  const evalLimit = getEvalDailyTokenLimit(db);
  const evalUsed = todayEvalTokensUsed(db, now);
  const evalPct =
    evalLimit > 0 ? Math.min(999, Math.round((evalUsed / evalLimit) * 1000) / 10) : null;

  return {
    brain: {
      todayUsed: brainUsed,
      dailyLimit: brainLimit,
      pct: brainPct,
      circuitBroken: brainLimit > 0 && brainUsed >= brainLimit,
    },
    agentRuntime: {
      todayUsed: runtimeUsed,
      dailyAutoLimit: runtimeLimit,
      pct: runtimePct,
      estimated: runtimeEstimated,
      autoCircuitBroken: runtimeLimit > 0 && runtimeUsed >= runtimeLimit,
    },
    sessionEval: {
      todayUsed: evalUsed,
      dailyLimit: evalLimit,
      pct: evalPct,
      circuitBroken: evalLimit > 0 && evalUsed >= evalLimit,
    },
  };
}

export function computeEvolutionPulse24h(
  db: Db,
  options: { windowHours?: number; now?: Date } = {},
): EvolutionPulse24h {
  const windowHours = Math.min(Math.max(Math.round(options.windowHours ?? 24), 1), 168);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000).toISOString();

  const stepCounts = db
    .prepare<Record<string, number>>(
      `SELECT COALESCE(SUM(CASE WHEN module IN ('inbox','inbox_triage') AND stage = 'decide' AND status = 'ok' AND undone_at IS NULL THEN 1 ELSE 0 END), 0) AS inbox_resolved,
              COALESCE(SUM(CASE WHEN module = 'board_lifecycle' AND action IN ('auto_advance_status','auto_advance_item','auto_release_item') AND status = 'ok' AND undone_at IS NULL THEN 1 ELSE 0 END), 0) AS lifecycle_moved,
              COALESCE(SUM(CASE WHEN action = 'auto_activate_rule' AND status = 'ok' AND undone_at IS NULL THEN 1 ELSE 0 END), 0) AS rules_activated,
              COALESCE(SUM(CASE WHEN action IN ('auto_retire_rule','auto_retire_hurt_rule','auto_retire_no_effect_rule','auto_retire_stale_code_rule') AND status = 'ok' AND undone_at IS NULL THEN 1 ELSE 0 END), 0) AS rules_retired,
              COALESCE(SUM(CASE WHEN module = 'self_heal' AND stage = 'decide' AND status = 'ok' THEN 1 ELSE 0 END), 0) AS self_healed
         FROM automation_step
        WHERE created_at >= ?`,
    )
    .get(since);

  let rulesGuardedSessions = 0;
  let negativeSamplesLearned = 0;
  try {
    rulesGuardedSessions = Number(
      db
        .prepare<{ n: number }>(
          'SELECT COUNT(DISTINCT session_id) AS n FROM rule_evaluation WHERE created_at >= ?',
        )
        .get(since)?.n ?? 0,
    );
    negativeSamplesLearned = Number(
      db
        .prepare<{ n: number }>(
          'SELECT COUNT(*) AS n FROM negative_sample WHERE created_at >= ? AND active = 1',
        )
        .get(since)?.n ?? 0,
    );
  } catch {
    // minimal fixture fallback
  }

  const recentCandidates = listAutomationSteps(db, {
    days: Math.ceil(windowHours / 24) + 1,
    limit: 40,
  });
  const recentUndoableSteps = recentCandidates
    .filter((s) => s.createdAt >= since && (s.canUndo || s.undoneAt !== null))
    .slice(0, 5)
    .map((s) => ({
      id: s.id,
      module: s.module,
      action: s.action,
      targetKind: s.targetKind,
      targetId: s.targetId,
      title: s.title,
      reason: s.reason,
      canUndo: s.canUndo,
      undoneAt: s.undoneAt,
      createdAt: s.createdAt,
    }));

  return {
    windowHours,
    autoInboxResolved: Number(stepCounts?.inbox_resolved ?? 0),
    autoLifecycleMoved: Number(stepCounts?.lifecycle_moved ?? 0),
    rulesGuardedSessions,
    rulesAutoActivated: Number(stepCounts?.rules_activated ?? 0),
    rulesAutoRetired: Number(stepCounts?.rules_retired ?? 0),
    selfHealFixed: Number(stepCounts?.self_healed ?? 0),
    negativeSamplesLearned,
    recentUndoableSteps,
  };
}

export function computeEvolutionScorecard(
  db: Db,
  options: { windowDays?: number; now?: Date } = {},
): EvolutionScorecard {
  const windowDays = Math.min(Math.max(Math.round(options.windowDays ?? 7), 1), 90);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();

  const triageRow = db
    .prepare<{ decided: number; undone: number }>(
      `SELECT COALESCE(SUM(CASE WHEN stage = 'decide' AND status = 'ok' THEN 1 ELSE 0 END), 0) AS decided,
              COALESCE(SUM(CASE WHEN stage = 'decide' AND undone_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS undone
         FROM automation_step
        WHERE module IN ('inbox', 'inbox_triage') AND created_at >= ?`,
    )
    .get(since);
  let inboxManualOverrides = 0;
  try {
    inboxManualOverrides = Number(
      db
        .prepare<{ n: number }>(
          `SELECT COUNT(*) AS n FROM negative_sample
            WHERE module = 'inbox'
              AND source_kind IN ('manual_inbox_override', 'wrong_repo_reroute', 'manual_project_reassign')
              AND created_at >= ?`,
        )
        .get(since)?.n ?? 0,
    );
  } catch {
    inboxManualOverrides = 0;
  }
  const triageDecided = Number(triageRow?.decided ?? 0);
  const triageBad = Math.min(triageDecided, Number(triageRow?.undone ?? 0) + inboxManualOverrides);
  const triagePrecision =
    triageDecided > 0 ? Number(((triageDecided - triageBad) / triageDecided).toFixed(3)) : null;

  const lifecycleRow = db
    .prepare<{ moved: number; undone: number; bounces: number }>(
      `SELECT COALESCE(SUM(CASE WHEN action IN ('auto_advance_status','auto_advance_item','auto_release_item') AND status = 'ok' THEN 1 ELSE 0 END), 0) AS moved,
              COALESCE(SUM(CASE WHEN action IN ('auto_advance_status','auto_advance_item','auto_release_item') AND undone_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS undone,
              COALESCE(SUM(CASE WHEN action = 'business_rework_bounce' THEN 1 ELSE 0 END), 0) AS bounces
         FROM automation_step
        WHERE module = 'board_lifecycle' AND created_at >= ?`,
    )
    .get(since);
  const autoMoved = Number(lifecycleRow?.moved ?? 0);
  const lifecycleBad = Math.min(autoMoved, Number(lifecycleRow?.undone ?? 0));
  const lifecyclePrecision =
    autoMoved > 0 ? Number(((autoMoved - lifecycleBad) / autoMoved).toFixed(3)) : null;

  const ruleTotals = db
    .prepare<{
      active_cnt: number;
      retired_cnt: number;
      helped_cnt: number;
      hurt_cnt: number;
    }>(
      `SELECT COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active_cnt,
              COALESCE(SUM(CASE WHEN status = 'retired' THEN 1 ELSE 0 END), 0) AS retired_cnt,
              COALESCE(SUM(helped_count), 0) AS helped_cnt,
              COALESCE(SUM(hurt_count), 0) AS hurt_cnt
         FROM rule`,
    )
    .get();

  let inlineEvaluations = 0;
  let onDemandReads = 0;
  try {
    const evalAgg = db
      .prepare<{ inl: number; odr: number }>(
        `SELECT COALESCE(SUM(CASE WHEN mount_tier = 'inline' THEN 1 ELSE 0 END), 0) AS inl,
                COALESCE(SUM(CASE WHEN mount_tier = 'on_demand_read' THEN 1 ELSE 0 END), 0) AS odr
           FROM rule_evaluation
          WHERE created_at >= ?`,
      )
      .get(since);
    inlineEvaluations = Number(evalAgg?.inl ?? 0);
    onDemandReads = Number(evalAgg?.odr ?? 0);
  } catch {
    // ignore
  }

  const ruleStepAgg = db
    .prepare<{ auto_ret: number; auto_nar: number }>(
      `SELECT COALESCE(SUM(CASE WHEN action IN ('auto_retire_hurt_rule','auto_retire_no_effect_rule','auto_retire_stale_code_rule') AND undone_at IS NULL THEN 1 ELSE 0 END), 0) AS auto_ret,
              COALESCE(SUM(CASE WHEN action = 'auto_narrow_rule_cue' THEN 1 ELSE 0 END), 0) AS auto_nar
         FROM automation_step
        WHERE module = 'experience' AND created_at >= ?`,
    )
    .get(since);

  let harvestedSessions = 0;
  let confirmedSessions = 0;
  let pendingSessions = 0;
  let firstPassReviewCount = 0;
  let reworkedCount = 0;
  let rolledBackCount = 0;
  try {
    // Use the exact same objective auto-settlement formula as `evalLeaderboard.routineBoard` (#5)
    // so Evolution Scorecard and Eval Leaderboard never report conflicting `firstPassRate` values.
    const harvRows = db
      .prepare<{
        human_outcome: string;
        rework_commits_count: number;
        review_verdict: string | null;
        reverted: number;
        verification_tier: string | null;
        survival_rate_7d: number | null;
      }>(
        `SELECT sh.human_outcome,
                sh.rework_commits_count,
                sh.review_verdict,
                COALESCE(se.reverted, 0) AS reverted,
                se.verification_tier,
                se.survival_rate_7d
           FROM session_harvest sh
           LEFT JOIN latest_session_eval se ON se.session_id = sh.session_id
          WHERE sh.created_at >= ?`,
      )
      .all(since);
    harvestedSessions = harvRows.length;
    for (const r of harvRows) {
      const autoFailed =
        r.reverted === 1 || r.rework_commits_count > 0 || r.review_verdict === 'block';
      const autoVerified =
        r.verification_tier === 'host_attested' ||
        r.verification_tier === 'hook_attested' ||
        (typeof r.survival_rate_7d === 'number' && r.survival_rate_7d >= 0.5);
      if (r.human_outcome === 'reworked' || r.rework_commits_count > 0) reworkedCount += 1;
      if (r.human_outcome === 'rolled_back' || r.reverted === 1) rolledBackCount += 1;
      if (r.human_outcome === 'pending') {
        if (autoFailed) {
          confirmedSessions += 1;
        } else if (autoVerified) {
          confirmedSessions += 1;
          firstPassReviewCount += 1;
        } else {
          pendingSessions += 1;
        }
      } else {
        confirmedSessions += 1;
        if (r.human_outcome === 'accepted' && !autoFailed) {
          firstPassReviewCount += 1;
        }
      }
    }
  } catch {
    // ignore
  }

  const km = knowledgeMetrics(db, { days: windowDays, now });
  const healAgg = db
    .prepare<{ fixed: number; esc: number; drift: number }>(
      `SELECT COALESCE(SUM(CASE WHEN stage = 'decide' AND status = 'ok' THEN 1 ELSE 0 END), 0) AS fixed,
              COALESCE(SUM(CASE WHEN action LIKE 'self_heal_escalate%' THEN 1 ELSE 0 END), 0) AS esc,
              COALESCE(SUM(CASE WHEN action = 'self_heal_cognitive_drift' THEN 1 ELSE 0 END), 0) AS drift
         FROM automation_step
        WHERE module = 'self_heal' AND created_at >= ?`,
    )
    .get(since);

  let negActive = 0;
  let negHits = 0;
  let negConsolidated = 0;
  try {
    const negAgg = db
      .prepare<{ act: number; hits: number; cons: number }>(
        `SELECT COALESCE(SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END), 0) AS act,
                COALESCE(SUM(hit_count), 0) AS hits,
                COUNT(DISTINCT consolidated_note_id) AS cons
           FROM negative_sample`,
      )
      .get();
    negActive = Number(negAgg?.act ?? 0);
    negHits = Number(negAgg?.hits ?? 0);
    negConsolidated = Number(negAgg?.cons ?? 0);
  } catch {
    // ignore
  }

  return {
    windowDays,
    triage: {
      decided: triageDecided,
      overriddenOrUndone: triageBad,
      precisionRate: triagePrecision,
    },
    lifecycle: {
      autoMoved,
      misjudgedOrUndone: lifecycleBad,
      businessReworkBounces: Number(lifecycleRow?.bounces ?? 0),
      precisionRate: lifecyclePrecision,
    },
    rules: {
      activeCount: Number(ruleTotals?.active_cnt ?? 0),
      retiredCount: Number(ruleTotals?.retired_cnt ?? 0),
      inlineEvaluations,
      onDemandReads,
      helpedCount: Number(ruleTotals?.helped_cnt ?? 0),
      hurtCount: Number(ruleTotals?.hurt_cnt ?? 0),
      autoRetiredCount: Number(ruleStepAgg?.auto_ret ?? 0),
      autoNarrowedCueCount: Number(ruleStepAgg?.auto_nar ?? 0),
      inlineBudgetMaxChars: INLINE_RULE_MAX_CHARS,
    },
    execution: {
      harvestedSessions,
      confirmedSessions,
      pendingSessions,
      firstPassReviewCount,
      reworkedCount,
      rolledBackCount,
      firstPassRate:
        confirmedSessions > 0
          ? Number((firstPassReviewCount / confirmedSessions).toFixed(3))
          : null,
    },
    knowledgeAndHeal: {
      totalTopics: km.topics.total,
      freshVerifiedTopics: Math.max(0, km.topics.verified - km.topics.stale),
      staleOrDirtyFeedbackTopics: km.topics.stale,
      emptyQueryRate: km.queries.emptyRate,
      selfHealAutoFixed: Number(healAgg?.fixed ?? 0),
      selfHealEscalated: Number(healAgg?.esc ?? 0),
      cognitiveDriftAlerts: Number(healAgg?.drift ?? 0),
    },
    negativeSamples: {
      activeCount: negActive,
      totalHitsBlocked: negHits,
      consolidatedPolicies: negConsolidated,
    },
  };
}
