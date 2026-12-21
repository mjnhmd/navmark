/**
 * Local-only engineering effectiveness statistics (`navmark stats`).
 *
 * Aggregates factual operational telemetry from `navmark.db` (`item_verification`,
 * `metric_event`, `knowledge_query`, `rule`, `ai_usage_log`, `project`, `doc_chunk`)
 * and `history.db` (`history_session`, `history_message`) without ever making network
 * calls or fabricating unverifiable token-savings claims.
 */

import type { Db } from '../db/index.js';
import { getDualTokenSummary } from './automationAudit.js';

export interface ComputeNavmarkStatsOptions {
  days?: number;
  projectKey?: string | null;
  now?: Date;
}

export interface SearchMetricStats {
  totalQueries: number;
  nonEmptyQueries: number;
  nonEmptyRate: number | null;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
}

export interface NavmarkStatsSummary {
  windowDays: number;
  sinceIso: string;
  generatedAt: string;
  projectKey: string | null;
  verification: {
    total: number;
    hostAttested: number;
    hookAttested: number;
    human: number;
    unattested: number;
    passed: number;
    failed: number;
    stale: number;
    notTested: number;
    attestedRate: number | null;
    staleInterceptsInWindow: number;
  };
  search: {
    indexScale: {
      projects: number;
      docChunks: number;
      historySessions: number;
      historyMessages: number;
    };
    knowledge: SearchMetricStats;
    history: SearchMetricStats;
  };
  compaction: {
    compactionEvents: number;
    recallEvents: number;
    avgSnapshotBytes: number | null;
    recallRatio: number | null;
  };
  rules: {
    activeCount: number;
    candidateCount: number;
    retiredCount: number;
    helpedCount: number;
    hurtCount: number;
    netWinRate: number | null;
  };
  tokenLedger: {
    scope: 'global';
    scopeNote: string | null;
    window: {
      brainTokens: number;
      agentRuntimeTokens: number;
      pluginTokens: number;
      sessionEvalTokens: number;
      totalTokens: number;
    };
    today: {
      brainUsed: number;
      brainDailyLimit: number;
      agentRuntimeUsed: number;
      agentRuntimeDailyLimit: number;
      sessionEvalUsed: number;
      sessionEvalDailyLimit: number;
    };
  };
}

function tableExists(db: Db | null, name: string): boolean {
  if (!db) return false;
  try {
    const row = db
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name);
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

function percentile(values: readonly number[], pct: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx]!);
}

function ratio(num: number, den: number): number | null {
  if (den <= 0) return null;
  return Number((num / den).toFixed(4));
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function computeNavmarkStats(
  db: Db,
  historyDb: Db | null,
  options: ComputeNavmarkStatsOptions = {},
): NavmarkStatsSummary {
  const now = options.now ?? new Date();
  const rawDays = options.days ?? 30;
  const windowDays = Math.min(365, Math.max(1, Math.trunc(rawDays)));
  const sinceIso = new Date(now.getTime() - windowDays * 86_400_000).toISOString();
  const projectKey = options.projectKey?.trim() || null;
  const hasMetricEvent = tableExists(db, 'metric_event');

  // 1. Verification guard snapshot + stale edit invalidation intercepts
  const verificationRows = projectKey
    ? db
        .prepare<{ attestation_tier: string; result: string; cnt: number }>(
          `SELECT iv.attestation_tier, iv.result, COUNT(*) AS cnt
             FROM item_verification iv
             JOIN item_project ip ON ip.item_id = iv.item_id
             JOIN project p ON p.id = ip.project_id
            WHERE p.project_key = ?
            GROUP BY iv.attestation_tier, iv.result`,
        )
        .all(projectKey)
    : db
        .prepare<{ attestation_tier: string; result: string; cnt: number }>(
          `SELECT attestation_tier, result, COUNT(*) AS cnt
             FROM item_verification
            GROUP BY attestation_tier, result`,
        )
        .all();

  let verTotal = 0;
  let hostAttested = 0;
  let hookAttested = 0;
  let human = 0;
  let unattested = 0;
  let passed = 0;
  let failed = 0;
  let stale = 0;
  let notTested = 0;

  for (const r of verificationRows) {
    const c = Number(r.cnt ?? 0);
    verTotal += c;
    if (r.attestation_tier === 'host_attested') hostAttested += c;
    else if (r.attestation_tier === 'hook_attested') hookAttested += c;
    else if (r.attestation_tier === 'human') human += c;
    else unattested += c;

    if (r.result === 'passed') passed += c;
    else if (r.result === 'failed') failed += c;
    else if (r.result === 'stale') stale += c;
    else notTested += c;
  }

  let staleInterceptsInWindow = 0;
  if (hasMetricEvent) {
    const row = projectKey
      ? db
          .prepare<{ total: number }>(
            `SELECT COALESCE(SUM(value_int), 0) AS total
               FROM metric_event
              WHERE kind = 'stale_intercept' AND created_at >= ? AND project_key = ?`,
          )
          .get(sinceIso, projectKey)
      : db
          .prepare<{ total: number }>(
            `SELECT COALESCE(SUM(value_int), 0) AS total
               FROM metric_event
              WHERE kind = 'stale_intercept' AND created_at >= ?`,
          )
          .get(sinceIso);
    staleInterceptsInWindow = Number(row?.total ?? 0);
  }

  // 2. Knowledge & History Search scale + window performance
  const projectsCount = projectKey
    ? Number(
        db
          .prepare<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM project WHERE archived = 0 AND project_key = ?',
          )
          .get(projectKey)?.cnt ?? 0,
      )
    : Number(
        db
          .prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM project WHERE archived = 0')
          .get()?.cnt ?? 0,
      );

  const docChunksCount = projectKey
    ? Number(
        db
          .prepare<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt
               FROM doc_chunk dc
               JOIN project p ON p.id = dc.project_id
              WHERE p.project_key = ?`,
          )
          .get(projectKey)?.cnt ?? 0,
      )
    : Number(
        db.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doc_chunk').get()?.cnt ?? 0,
      );

  let historySessionsCount = 0;
  let historyMessagesCount = 0;
  if (historyDb && tableExists(historyDb, 'history_session')) {
    historySessionsCount = projectKey
      ? Number(
          historyDb
            .prepare<{ cnt: number }>(
              'SELECT COUNT(*) AS cnt FROM history_session WHERE project_key = ?',
            )
            .get(projectKey)?.cnt ?? 0,
        )
      : Number(
          historyDb.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM history_session').get()
            ?.cnt ?? 0,
        );
  }
  if (historyDb && tableExists(historyDb, 'history_message')) {
    historyMessagesCount = projectKey
      ? Number(
          historyDb
            .prepare<{ cnt: number }>(
              `SELECT COUNT(*) AS cnt
                 FROM history_message hm
                 JOIN history_session hs
                   ON hs.harness = hm.harness AND hs.session_id = hm.session_id
                WHERE hs.project_key = ?`,
            )
            .get(projectKey)?.cnt ?? 0,
        )
      : Number(
          historyDb.prepare<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM history_message').get()
            ?.cnt ?? 0,
        );
  }

  const kqRows = tableExists(db, 'knowledge_query')
    ? projectKey
      ? db
          .prepare<{ hit_count: number; empty: number; duration_ms: number }>(
            `SELECT hit_count, empty, duration_ms
               FROM knowledge_query
              WHERE created_at >= ? AND project_key = ?`,
          )
          .all(sinceIso, projectKey)
      : db
          .prepare<{ hit_count: number; empty: number; duration_ms: number }>(
            `SELECT hit_count, empty, duration_ms
               FROM knowledge_query
              WHERE created_at >= ?`,
          )
          .all(sinceIso)
    : [];

  const kqDurations: number[] = [];
  let kqNonEmpty = 0;
  for (const r of kqRows) {
    if (Number(r.empty ?? 0) === 0 && Number(r.hit_count ?? 0) > 0) kqNonEmpty++;
    if (typeof r.duration_ms === 'number' && Number.isFinite(r.duration_ms)) {
      kqDurations.push(r.duration_ms);
    }
  }

  const hqRows = hasMetricEvent
    ? projectKey
      ? db
          .prepare<{ meta_json: string }>(
            `SELECT meta_json
               FROM metric_event
              WHERE kind = 'history_query' AND created_at >= ? AND project_key = ?`,
          )
          .all(sinceIso, projectKey)
      : db
          .prepare<{ meta_json: string }>(
            `SELECT meta_json
               FROM metric_event
              WHERE kind = 'history_query' AND created_at >= ?`,
          )
          .all(sinceIso)
    : [];

  const hqDurations: number[] = [];
  let hqNonEmpty = 0;
  for (const r of hqRows) {
    const meta = parseJsonObject(r.meta_json);
    const hitCount = typeof meta.hitCount === 'number' ? meta.hitCount : 0;
    const durationMs = typeof meta.durationMs === 'number' ? meta.durationMs : null;
    if (hitCount > 0) hqNonEmpty++;
    if (durationMs !== null && Number.isFinite(durationMs)) {
      hqDurations.push(durationMs);
    }
  }

  // 3. Compaction continuity
  let compactionEvents = 0;
  let recallEvents = 0;
  const compactionBytes: number[] = [];
  if (hasMetricEvent) {
    const compRows = projectKey
      ? db
          .prepare<{ kind: string; value_int: number; meta_json: string }>(
            `SELECT kind, value_int, meta_json
               FROM metric_event
              WHERE kind IN ('compaction', 'recall')
                AND created_at >= ?
                AND project_key = ?`,
          )
          .all(sinceIso, projectKey)
      : db
          .prepare<{ kind: string; value_int: number; meta_json: string }>(
            `SELECT kind, value_int, meta_json
               FROM metric_event
              WHERE kind IN ('compaction', 'recall')
                AND created_at >= ?`,
          )
          .all(sinceIso);

    for (const r of compRows) {
      if (r.kind === 'compaction') {
        compactionEvents++;
        const meta = parseJsonObject(r.meta_json);
        const bytes =
          typeof meta.stateBytes === 'number' && Number.isFinite(meta.stateBytes)
            ? meta.stateBytes
            : typeof meta.bytes === 'number' && Number.isFinite(meta.bytes)
              ? meta.bytes
              : null;
        if (bytes !== null && bytes >= 0) compactionBytes.push(bytes);
      } else if (r.kind === 'recall') {
        recallEvents += Math.max(1, Number(r.value_int ?? 1));
      }
    }
  }
  const avgSnapshotBytes =
    compactionBytes.length > 0
      ? Math.round(compactionBytes.reduce((a, b) => a + b, 0) / compactionBytes.length)
      : null;

  // 4. Rule self-evolution
  const ruleRows = projectKey
    ? db
        .prepare<{ status: string; helped_count: number; hurt_count: number }>(
          `SELECT status, helped_count, hurt_count
             FROM rule
            WHERE project_key = ?`,
        )
        .all(projectKey)
    : db
        .prepare<{ status: string; helped_count: number; hurt_count: number }>(
          'SELECT status, helped_count, hurt_count FROM rule',
        )
        .all();

  let activeRules = 0;
  let candidateRules = 0;
  let retiredRules = 0;
  let helpedCount = 0;
  let hurtCount = 0;
  for (const r of ruleRows) {
    if (r.status === 'active') activeRules++;
    else if (r.status === 'candidate') candidateRules++;
    else if (r.status === 'retired' || r.status === 'superseded') retiredRules++;
    helpedCount += Number(r.helped_count ?? 0);
    hurtCount += Number(r.hurt_count ?? 0);
  }

  // 5. Dual-track Token Ledger (strictly global scope)
  let brainTokens = 0;
  let agentRuntimeTokens = 0;
  let pluginTokens = 0;
  let sessionEvalTokens = 0;
  let totalTokens = 0;

  if (tableExists(db, 'ai_usage_log')) {
    const usageRows = db
      .prepare<{ source: string; feature: string; tokens: number }>(
        `SELECT source, feature, COALESCE(SUM(total_tokens), 0) AS tokens
           FROM ai_usage_log
          WHERE status = 'ok' AND created_at >= ?
          GROUP BY source, feature`,
      )
      .all(sinceIso);

    for (const r of usageRows) {
      const t = Number(r.tokens ?? 0);
      totalTokens += t;
      if (r.feature === 'session_eval') {
        sessionEvalTokens += t;
      } else if (r.source === 'agent_runtime') {
        agentRuntimeTokens += t;
      } else if (r.source === 'plugin') {
        pluginTokens += t;
      } else {
        brainTokens += t;
      }
    }
  }

  const dualToday = getDualTokenSummary(db, now);

  return {
    windowDays,
    sinceIso,
    generatedAt: now.toISOString(),
    projectKey,
    verification: {
      total: verTotal,
      hostAttested,
      hookAttested,
      human,
      unattested,
      passed,
      failed,
      stale,
      notTested,
      attestedRate: ratio(hostAttested + hookAttested + human, verTotal),
      staleInterceptsInWindow,
    },
    search: {
      indexScale: {
        projects: projectsCount,
        docChunks: docChunksCount,
        historySessions: historySessionsCount,
        historyMessages: historyMessagesCount,
      },
      knowledge: {
        totalQueries: kqRows.length,
        nonEmptyQueries: kqNonEmpty,
        nonEmptyRate: ratio(kqNonEmpty, kqRows.length),
        p50DurationMs: percentile(kqDurations, 50),
        p95DurationMs: percentile(kqDurations, 95),
      },
      history: {
        totalQueries: hqRows.length,
        nonEmptyQueries: hqNonEmpty,
        nonEmptyRate: ratio(hqNonEmpty, hqRows.length),
        p50DurationMs: percentile(hqDurations, 50),
        p95DurationMs: percentile(hqDurations, 95),
      },
    },
    compaction: {
      compactionEvents,
      recallEvents,
      avgSnapshotBytes,
      recallRatio:
        compactionEvents > 0
          ? Number(Math.min(1, recallEvents / compactionEvents).toFixed(4))
          : null,
    },
    rules: {
      activeCount: activeRules,
      candidateCount: candidateRules,
      retiredCount: retiredRules,
      helpedCount,
      hurtCount,
      netWinRate: ratio(helpedCount, helpedCount + hurtCount),
    },
    tokenLedger: {
      scope: 'global',
      scopeNote: projectKey ? 'Token ledger: global scope (not per-project)' : null,
      window: {
        brainTokens,
        agentRuntimeTokens,
        pluginTokens,
        sessionEvalTokens,
        totalTokens,
      },
      today: {
        brainUsed: dualToday.brain.todayUsed,
        brainDailyLimit: dualToday.brain.dailyLimit,
        agentRuntimeUsed: dualToday.agentRuntime.todayUsed,
        agentRuntimeDailyLimit: dualToday.agentRuntime.dailyAutoLimit,
        sessionEvalUsed: dualToday.sessionEval?.todayUsed ?? 0,
        sessionEvalDailyLimit: dualToday.sessionEval?.dailyLimit ?? 0,
      },
    },
  };
}

function renderAsciiBar(rate: number | null, width = 32): string {
  if (rate === null || !Number.isFinite(rate)) {
    return `[${'.'.repeat(width)}] N/A`;
  }
  const clamped = Math.max(0, Math.min(1, rate));
  const filled = Math.round(clamped * width);
  const pct = `${(clamped * 100).toFixed(1)}%`;
  return `[${'#'.repeat(filled)}${'.'.repeat(width - filled)}] ${pct}`;
}

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtLatency(p50: number | null, p95: number | null): string {
  if (p50 === null || p95 === null) return 'p50 N/A · p95 N/A';
  return `p50 ${p50}ms · p95 ${p95}ms`;
}

export function renderStatsHuman(stats: NavmarkStatsSummary): string {
  const scopeLabel = stats.projectKey ?? 'all projects';
  const lines: string[] = [
    `NavMark Stats — last ${stats.windowDays}d · scope: ${scopeLabel}`,
    `  Headline: ${fmtInt(stats.verification.hostAttested + stats.verification.hookAttested)} attested checks · ${fmtInt(stats.verification.staleInterceptsInWindow)} stale-edit intercepts · ${fmtInt(stats.compaction.compactionEvents)}/${fmtInt(stats.compaction.recallEvents)} compact/recall · ${fmtInt(stats.search.indexScale.docChunks)} chunks / ${fmtInt(stats.search.indexScale.historyMessages)} history msgs`,
    '',
    '1. Verification Guard (anti-hallucination ledger)',
    `  Attested rate   : ${renderAsciiBar(stats.verification.attestedRate)} (${stats.verification.hostAttested} host, ${stats.verification.hookAttested} hook, ${stats.verification.human} human, ${stats.verification.unattested} unattested)`,
    `  Status snapshot : passed=${stats.verification.passed}  failed=${stats.verification.failed}  stale=${stats.verification.stale}  not_tested=${stats.verification.notTested}`,
    `  Edit intercepts : ${fmtInt(stats.verification.staleInterceptsInWindow)} stale downgrades in last ${stats.windowDays}d`,
    '',
    '2. Knowledge & History Search (FTS5 Porter + Trigram + RRF)',
    `  Index scale     : ${fmtInt(stats.search.indexScale.projects)} projects · ${fmtInt(stats.search.indexScale.docChunks)} doc chunks · ${fmtInt(stats.search.indexScale.historySessions)} sessions (${fmtInt(stats.search.indexScale.historyMessages)} messages)`,
    `  Knowledge hits  : ${renderAsciiBar(stats.search.knowledge.nonEmptyRate)} (${stats.search.knowledge.nonEmptyQueries}/${stats.search.knowledge.totalQueries} queries · ${fmtLatency(stats.search.knowledge.p50DurationMs, stats.search.knowledge.p95DurationMs)})`,
    `  History hits    : ${renderAsciiBar(stats.search.history.nonEmptyRate)} (${stats.search.history.nonEmptyQueries}/${stats.search.history.totalQueries} queries · ${fmtLatency(stats.search.history.p50DurationMs, stats.search.history.p95DurationMs)})`,
    '',
    '3. Compaction Continuity (Zero-SQLite hot-state loop)',
    `  Recall coverage : ${renderAsciiBar(stats.compaction.recallRatio)} (${stats.compaction.recallEvents} recalls / ${stats.compaction.compactionEvents} compactions)`,
    `  Snapshot size   : ${stats.compaction.avgSnapshotBytes !== null ? `${stats.compaction.avgSnapshotBytes} B avg` : 'N/A'}`,
    '',
    '4. Rule Self-Evolution',
    `  Helped win rate : ${renderAsciiBar(stats.rules.netWinRate)} (helped=${stats.rules.helpedCount}, hurt=${stats.rules.hurtCount})`,
    `  Rule inventory  : active=${stats.rules.activeCount}  candidate=${stats.rules.candidateCount}  retired=${stats.rules.retiredCount}`,
    '',
    '5. Dual-Track Token Ledger (physically separated)',
  ];

  if (stats.tokenLedger.scopeNote) {
    lines.push(`  Note            : ${stats.tokenLedger.scopeNote}`);
  }
  lines.push(
    `  Window (${stats.windowDays}d)    : brain=${fmtInt(stats.tokenLedger.window.brainTokens)}  agent_runtime=${fmtInt(stats.tokenLedger.window.agentRuntimeTokens)}  session_eval=${fmtInt(stats.tokenLedger.window.sessionEvalTokens)}  plugin=${fmtInt(stats.tokenLedger.window.pluginTokens)}`,
    `  Today budgets   : brain ${fmtInt(stats.tokenLedger.today.brainUsed)}/${fmtInt(stats.tokenLedger.today.brainDailyLimit)} · agent ${fmtInt(stats.tokenLedger.today.agentRuntimeUsed)}/${fmtInt(stats.tokenLedger.today.agentRuntimeDailyLimit)} · eval ${fmtInt(stats.tokenLedger.today.sessionEvalUsed)}/${fmtInt(stats.tokenLedger.today.sessionEvalDailyLimit)}`,
  );

  return lines.join('\n');
}
