/**
 * Local session history search, paginated read (with on-demand `header_only` backfill),
 * and Zero-LLM SQL insight queries (`wip`, `how`, `fix`, `blame`).
 *
 * Pass-2 Redaction: every returned snippet, title, command, and message body passes through
 * `redactCredentials` at read time as defense-in-depth.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

import type { Db } from '../db/index.js';
import { recordMetricEvent } from '../domain/metrics.js';
import { tokenizeHistoryQuery } from '../indexer/chunks.js';
import {
  buildFtsBooleanExpr,
  buildTrigramMatchExpr,
  buildVocabularyFromTexts,
  DEFAULT_FTS_SOFT_BUDGET_MS,
  extractTrigramSubstrings,
  fuseRrfScores,
  suggestFuzzyCorrectedQuery,
  type RrfCandidateInput,
} from '../shared/ftsRrf.js';
import type { HistoryAdapter } from '../shared/pluginSdk.js';
import { redactCredentials } from '../shared/redactor.js';
import type {
  HistoryInsightMode,
  HistoryInsightResult,
  HistoryMessage,
  HistoryReadResult,
  HistoryRefreshResult,
  HistorySearchHit,
  HistorySearchResult,
  HistorySessionRef,
  HistorySurroundingTurn,
} from '../shared/types.js';
import {
  BUILTIN_HISTORY_ADAPTERS,
  fastScanHistoryHeaders,
  indexSingleSessionFile,
  readHistoryObservedAt,
  syncHistoryIncremental,
} from './indexer.js';
import { HistoryProjectResolver } from './projectResolver.js';

export interface HistorySearchOptions {
  query: string;
  projectKey?: string | null;
  cwd?: string | null;
  harness?: string | null;
  limit?: number;
  /** Number of adjacent turns (`[ordinal - N, ordinal + N]`) to fetch around the top match per session (default 1, max 3, 0 disables). */
  contextTurns?: number;
  includeReviews?: boolean;
  homeDir?: string;
  extraAdapters?: readonly HistoryAdapter[];
  autoSync?: boolean;
}

export interface HistoryReadOptions {
  sessionId: string;
  harness?: string | null;
  offset?: number;
  limit?: number;
  tail?: boolean;
  homeDir?: string;
  extraAdapters?: readonly HistoryAdapter[];
}

export interface HistoryInsightOptions {
  mode: HistoryInsightMode;
  query?: string | null;
  projectKey?: string | null;
  cwd?: string | null;
  limit?: number;
  homeDir?: string;
  extraAdapters?: readonly HistoryAdapter[];
  autoSync?: boolean;
}

interface SessionRow {
  harness: string;
  session_id: string;
  device_id: string;
  cwd: string | null;
  project_key: string | null;
  history_project: string | null;
  git_branch: string | null;
  title: string;
  model: string | null;
  started_at: string | null;
  updated_at: string | null;
  message_count: number;
  command_count: number;
  word_count: number;
  is_review_replay: number;
  file_path: string | null;
}

interface MessageRow {
  id: number;
  harness: string;
  session_id: string;
  ordinal: number;
  role: string;
  kind: 'message' | 'command' | 'error_fix';
  content_redacted: string;
  command_text: string | null;
  exit_code: number | null;
  touched_files_json: string;
  timestamp: string | null;
  truncated: number;
}

function toSessionRef(row: SessionRow): HistorySessionRef {
  return {
    id: row.session_id,
    harness: row.harness,
    projectKey: row.project_key,
    project: row.project_key ?? row.history_project ?? 'unknown',
    gitBranch: row.git_branch,
    title: redactCredentials(row.title || row.session_id),
    started: row.started_at,
    updated: row.updated_at,
    source: row.file_path,
    words: row.word_count,
    messagesCount: row.message_count,
    commandsCount: row.command_count,
  };
}

interface NarrowHistoryCandidate {
  msgId: number;
  harness: string;
  sessionId: string;
  projectKey: string | null;
  updatedAt: string | null;
  rankPorter?: number;
  rankTrigram?: number;
  fullMatch: boolean;
}

function makeSnippet(text: string, query: string, maxLen = 220): string {
  const clean = redactCredentials(text.replace(/\s+/g, ' ').trim());
  if (clean.length <= maxLen) return clean;
  const firstToken = query.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!firstToken) return `${clean.slice(0, maxLen)}…`;
  const idx = clean.toLowerCase().indexOf(firstToken);
  if (idx < 0) return `${clean.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - 60);
  const slice = clean.slice(start, start + maxLen);
  return `${start > 0 ? '…' : ''}${slice}${start + maxLen < clean.length ? '…' : ''}`;
}

async function ensureFreshIfEmpty(
  db: Db | null,
  historyDb: Db,
  opts: { homeDir?: string; extraAdapters?: readonly HistoryAdapter[]; autoSync?: boolean },
): Promise<string[]> {
  if (opts.autoSync === false) return [];
  const observed = readHistoryObservedAt(historyDb);
  if (!observed) {
    const res = await fastScanHistoryHeaders(db, historyDb, {
      homeDir: opts.homeDir,
      extraAdapters: opts.extraAdapters,
    });
    return res.warnings;
  }
  return [];
}

export async function searchHistory(
  db: Db | null,
  historyDb: Db,
  options: HistorySearchOptions,
): Promise<HistorySearchResult> {
  const startedMs = performance.now();
  const warnings = await ensureFreshIfEmpty(db, historyDb, options);
  const query = options.query.trim();
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const candidateLimit = Math.min(Math.max(limit * 6, 120), 300);
  const includeReviews = options.includeReviews === true;
  const harnessFilter = options.harness ?? null;

  let targetProjectKey = options.projectKey ?? null;
  if (!targetProjectKey && options.cwd) {
    targetProjectKey = new HistoryProjectResolver(db, options.homeDir ?? homedir()).resolveCwd(
      options.cwd,
    ).projectKey;
  }

  const backfillPendingCount =
    historyDb
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM history_source_cursor WHERE status = 'header_only'",
      )
      .get()?.n ?? 0;

  const porterTokens = tokenizeHistoryQuery(query);
  const trigramSubs = extractTrigramSubstrings(query, 4);
  const candidates = new Map<number, NarrowHistoryCandidate>();
  let reviewSuppressed = 0;
  let usedPorter = false;
  let usedTrigram = false;
  let fuzzyCorrectedQuery: string | null = null;

  const reviewSqlFilter = includeReviews ? '' : 'AND s.is_review_replay = 0';

  const porterStmt = historyDb.prepare<{
    msg_id: number;
    harness: string;
    session_id: string;
    project_key: string | null;
    updated_at: string | null;
    bm25_score: number;
  }>(
    `SELECT m.id AS msg_id, m.harness, m.session_id,
            s.project_key, s.updated_at,
            bm25(history_message_fts, 0.0, 0.0, 0.0, 0.0, 4.0, 1.5, 2.5) AS bm25_score
       FROM history_message_fts f
       CROSS JOIN history_message m ON m.id = f.rowid
       CROSS JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
      WHERE history_message_fts MATCH ?
        AND (? IS NULL OR s.project_key = ?)
        AND (? IS NULL OR s.harness = ?)
        ${reviewSqlFilter}
      ORDER BY bm25_score ASC, m.id DESC
      LIMIT ?`,
  );

  const runPorterStage = (stageTokens: readonly string[]): { total: number; fullMatches: number } => {
    let rank = 0;
    let fullMatches = 0;
    const seen = new Set<number>();

    const record = (
      rows: Array<{
        msg_id: number;
        harness: string;
        session_id: string;
        project_key: string | null;
        updated_at: string | null;
      }>,
      isFull: boolean,
    ): void => {
      for (const row of rows) {
        if (seen.has(row.msg_id)) continue;
        seen.add(row.msg_id);
        rank += 1;
        usedPorter = true;
        if (isFull) fullMatches += 1;
        const existing = candidates.get(row.msg_id);
        if (existing) {
          if (existing.rankPorter === undefined) existing.rankPorter = rank;
          if (isFull) existing.fullMatch = true;
        } else {
          candidates.set(row.msg_id, {
            msgId: row.msg_id,
            harness: row.harness,
            sessionId: row.session_id,
            projectKey: row.project_key,
            updatedAt: row.updated_at,
            rankPorter: rank,
            fullMatch: isFull,
          });
        }
      }
    };

    const andExpr = buildFtsBooleanExpr(stageTokens, 'AND', { maxTokens: 16 });
    if (andExpr) {
      record(
        porterStmt.all(
          andExpr,
          targetProjectKey,
          targetProjectKey,
          harnessFilter,
          harnessFilter,
          candidateLimit,
        ),
        true,
      );
    }
    if (seen.size < candidateLimit && stageTokens.length > 1) {
      const orExpr = buildFtsBooleanExpr(stageTokens, 'OR', { maxTokens: 32 });
      if (orExpr) {
        record(
          porterStmt.all(
            orExpr,
            targetProjectKey,
            targetProjectKey,
            harnessFilter,
            harnessFilter,
            candidateLimit,
          ),
          false,
        );
      }
    }

    return { total: seen.size, fullMatches };
  };

  // Stage 1: Porter FTS5 (narrow scalar columns ONLY, zero CAST on message_id)
  const porterStats =
    porterTokens.length > 0 ? runPorterStage(porterTokens) : { total: 0, fullMatches: 0 };

  // Stage 2: Trigram FTS5 (narrow scalar columns ONLY, within 80ms soft budget)
  if (
    trigramSubs.length > 0 &&
    (performance.now() - startedMs < DEFAULT_FTS_SOFT_BUDGET_MS || porterStats.fullMatches < limit)
  ) {
    try {
      const trigramStmt = historyDb.prepare<{
        msg_id: number;
        harness: string;
        session_id: string;
        project_key: string | null;
        updated_at: string | null;
        bm25_score: number;
      }>(
        `SELECT m.id AS msg_id, m.harness, m.session_id,
                s.project_key, s.updated_at,
                bm25(history_message_fts_trigram, 0.0, 0.0, 0.0, 0.0, 4.0, 1.5, 2.5) AS bm25_score
           FROM history_message_fts_trigram f
           CROSS JOIN history_message m ON m.id = f.rowid
           CROSS JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
          WHERE history_message_fts_trigram MATCH ?
            AND (? IS NULL OR s.project_key = ?)
            AND (? IS NULL OR s.harness = ?)
            ${reviewSqlFilter}
          ORDER BY bm25_score ASC, m.id DESC
          LIMIT ?`,
      );

      let triRank = 0;
      const seenTri = new Set<number>();
      const recordTri = (
        rows: Array<{
          msg_id: number;
          harness: string;
          session_id: string;
          project_key: string | null;
          updated_at: string | null;
        }>,
        isFull: boolean,
      ): void => {
        for (const row of rows) {
          if (seenTri.has(row.msg_id)) continue;
          seenTri.add(row.msg_id);
          triRank += 1;
          usedTrigram = true;
          const existing = candidates.get(row.msg_id);
          if (existing) {
            if (existing.rankTrigram === undefined) existing.rankTrigram = triRank;
            if (isFull) existing.fullMatch = true;
          } else {
            candidates.set(row.msg_id, {
              msgId: row.msg_id,
              harness: row.harness,
              sessionId: row.session_id,
              projectKey: row.project_key,
              updatedAt: row.updated_at,
              rankTrigram: triRank,
              fullMatch: isFull,
            });
          }
        }
      };

      const triAnd = buildTrigramMatchExpr(trigramSubs, 'AND');
      if (triAnd) {
        recordTri(
          trigramStmt.all(
            triAnd,
            targetProjectKey,
            targetProjectKey,
            harnessFilter,
            harnessFilter,
            candidateLimit,
          ),
          true,
        );
      }
      if (seenTri.size < candidateLimit && trigramSubs.length > 1) {
        const triOr = buildTrigramMatchExpr(trigramSubs, 'OR');
        if (triOr) {
          recordTri(
            trigramStmt.all(
              triOr,
              targetProjectKey,
              targetProjectKey,
              harnessFilter,
              harnessFilter,
              candidateLimit,
            ),
            false,
          );
        }
      }
    } catch {
      // Trigram table absent in minimal fixture; gracefully use Porter results
    }
  }

  // Stage 3: Damerau-Levenshtein-1 Fuzzy Fallback ONLY on 0 hits within soft budget
  if (
    candidates.size === 0 &&
    query.length > 0 &&
    performance.now() - startedMs < DEFAULT_FTS_SOFT_BUDGET_MS
  ) {
    const titleRows = historyDb
      .prepare<{ title: string }>(
        `SELECT title FROM history_session
          WHERE (? IS NULL OR project_key = ?)
            AND (? IS NULL OR harness = ?)
            ${includeReviews ? '' : 'AND is_review_replay = 0'}
          ORDER BY updated_at DESC
          LIMIT 500`,
      )
      .all(targetProjectKey, targetProjectKey, harnessFilter, harnessFilter);
    const vocab = buildVocabularyFromTexts(titleRows.map((r) => r.title));
    const suggestion = suggestFuzzyCorrectedQuery(query, vocab);
    if (suggestion) {
      const correctedTokens = tokenizeHistoryQuery(suggestion.correctedQuery);
      if (correctedTokens.length > 0) {
        const fuzzyRes = runPorterStage(correctedTokens);
        if (fuzzyRes.total > 0) {
          fuzzyCorrectedQuery = suggestion.correctedQuery;
        }
      }
    }
  }

  // Track suppressed review replay matches when review replays exist in DB
  if (!includeReviews && (porterTokens.length > 0 || trigramSubs.length > 0)) {
    const hasReviews =
      (historyDb
        .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM history_session WHERE is_review_replay = 1')
        .get()?.n ?? 0) > 0;
    if (hasReviews) {
      const reviewExpr = buildFtsBooleanExpr(porterTokens, 'OR', { maxTokens: 16 });
      if (reviewExpr) {
        try {
          reviewSuppressed += Number(
            historyDb
              .prepare<{ n: number }>(
                `SELECT COUNT(*) AS n
                   FROM history_message_fts f
                   CROSS JOIN history_message m ON m.id = f.rowid
                   CROSS JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
                  WHERE history_message_fts MATCH ?
                    AND s.is_review_replay = 1
                    AND (? IS NULL OR s.project_key = ?)
                    AND (? IS NULL OR s.harness = ?)`,
              )
              .get(reviewExpr, targetProjectKey, targetProjectKey, harnessFilter, harnessFilter)?.n ?? 0,
          );
        } catch {
          // ignore
        }
      }
    }
  }

  // RRF fusion across Porter, Trigram, Recency, and Project Match
  const byRecency = [...candidates.values()].sort(
    (a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || b.msgId - a.msgId,
  );
  const recencyRankById = new Map<number, number>();
  for (let i = 0; i < byRecency.length; i += 1) {
    recencyRankById.set(byRecency[i]!.msgId, i + 1);
  }

  const rrfInputs = new Map<number, RrfCandidateInput>();
  for (const [msgId, cand] of candidates.entries()) {
    rrfInputs.set(msgId, {
      rankPorter: cand.rankPorter,
      rankTrigram: cand.rankTrigram,
      rankRecency: recencyRankById.get(msgId),
      fullMatch: cand.fullMatch,
      bonus: targetProjectKey && cand.projectKey === targetProjectKey ? 0.004 : 0,
    });
  }
  const fusedMessages = fuseRrfScores(rrfInputs);

  // Group fused messages by `(harness, session_id)`, retaining Top 3 message_ids per session
  const sessionGroups = new Map<
    string,
    {
      harness: string;
      sessionId: string;
      count: number;
      topMessageIds: number[];
      bestScore: number;
      tier: string;
    }
  >();
  const ftsTier = fuzzyCorrectedQuery
    ? 'fts5_fuzzy'
    : usedTrigram && !usedPorter
      ? 'fts5_trigram'
      : 'fts5';

  for (const entry of fusedMessages) {
    const cand = candidates.get(entry.key);
    if (!cand) continue;
    const key = `${cand.harness}:${cand.sessionId}`;
    const existing = sessionGroups.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.topMessageIds.length < 3) {
        existing.topMessageIds.push(cand.msgId);
      }
      if (entry.score > existing.bestScore) existing.bestScore = entry.score;
    } else {
      sessionGroups.set(key, {
        harness: cand.harness,
        sessionId: cand.sessionId,
        count: 1,
        topMessageIds: [cand.msgId],
        bestScore: entry.score,
        tier: ftsTier,
      });
    }
  }

  const rankedGroups = [...sessionGroups.values()].sort((a, b) => b.bestScore - a.bestScore);
  const topGroups = rankedGroups.slice(0, limit);

  // Single hydration for Top `limit` sessions and their Top 3 message_ids ONLY
  const hydratedSessions = new Map<string, SessionRow>();
  if (topGroups.length > 0) {
    const sessionRowStmt = historyDb.prepare<SessionRow>(
      'SELECT * FROM history_session WHERE harness = ? AND session_id = ?',
    );
    for (const grp of topGroups) {
      const row = sessionRowStmt.get(grp.harness, grp.sessionId);
      if (row) hydratedSessions.set(`${grp.harness}:${grp.sessionId}`, row);
    }
  }

  const selectedMsgIds = topGroups.flatMap((g) => g.topMessageIds);
  const hydratedMessages = new Map<
    number,
    {
      id: number;
      harness: string;
      session_id: string;
      ordinal: number;
      content_redacted: string;
      command_text: string | null;
    }
  >();
  if (selectedMsgIds.length > 0) {
    const placeholders = selectedMsgIds.map(() => '?').join(',');
    const msgRows = historyDb
      .prepare<{
        id: number;
        harness: string;
        session_id: string;
        ordinal: number;
        content_redacted: string;
        command_text: string | null;
      }>(
        `SELECT id, harness, session_id, ordinal, content_redacted, command_text FROM history_message WHERE id IN (${placeholders})`,
      )
      .all(...selectedMsgIds);
    for (const row of msgRows) {
      hydratedMessages.set(row.id, row);
    }
  }

  // Batch-fetch adjacent `[ordinal - contextTurns, ordinal + contextTurns]` turns for top hits
  // so callers never read an initial proposal while missing the immediate user veto in the next turn.
  const contextTurns = Math.min(Math.max(Math.floor(options.contextTurns ?? 1), 0), 3);
  const surroundingBySession = new Map<string, HistorySurroundingTurn[]>();
  if (contextTurns > 0 && topGroups.length > 0) {
    const windowQuery = historyDb.prepare<{
      ordinal: number;
      role: string;
      kind: 'message' | 'command' | 'error_fix';
      content_redacted: string;
      command_text: string | null;
      timestamp: string | null;
    }>(
      `SELECT ordinal, role, kind, content_redacted, command_text, timestamp
         FROM history_message
        WHERE harness = ?
          AND session_id = ?
          AND ordinal BETWEEN ? AND ?
        ORDER BY ordinal ASC`,
    );
    for (const grp of topGroups) {
      const primaryId = grp.topMessageIds[0];
      const primary = primaryId !== undefined ? hydratedMessages.get(primaryId) : undefined;
      if (!primary) continue;
      const minOrd = Math.max(0, primary.ordinal - contextTurns);
      const maxOrd = primary.ordinal + contextTurns;
      const rows = windowQuery.all(grp.harness, grp.sessionId, minOrd, maxOrd);
      if (rows.length > 0) {
        surroundingBySession.set(
          `${grp.harness}:${grp.sessionId}`,
          rows.map((r) => {
            const rawText = r.command_text
              ? `$ ${r.command_text}${r.content_redacted ? ` — ${r.content_redacted}` : ''}`
              : r.content_redacted;
            const clean = redactCredentials(rawText.replace(/\s+/g, ' ').trim());
            return {
              ordinal: r.ordinal,
              role: r.role,
              kind: r.kind,
              excerpt: clean.length > 220 ? `${clean.slice(0, 219)}…` : clean,
              isMatch: r.ordinal === primary.ordinal,
              time: r.timestamp,
            };
          }),
        );
      }
    }
  }

  const effectiveQuery = fuzzyCorrectedQuery ?? query;
  const finalHits: HistorySearchHit[] = [];
  const includedSessionKeys = new Set<string>();

  for (const grp of topGroups) {
    const key = `${grp.harness}:${grp.sessionId}`;
    const sRow = hydratedSessions.get(key);
    if (!sRow) continue;
    includedSessionKeys.add(key);

    const snippets: string[] = [];
    for (const msgId of grp.topMessageIds) {
      const mRow = hydratedMessages.get(msgId);
      if (!mRow) continue;
      const snippetSource = mRow.command_text
        ? `$ ${mRow.command_text}\n${mRow.content_redacted}`
        : mRow.content_redacted;
      const snippet = makeSnippet(snippetSource, effectiveQuery);
      if (snippet && !snippets.includes(snippet)) snippets.push(snippet);
    }
    const ref = toSessionRef(sRow);
    const surroundingTurns = surroundingBySession.get(key);
    finalHits.push({
      session: ref,
      title: ref.title,
      count: grp.count,
      snippets,
      ...(surroundingTurns && surroundingTurns.length > 0 ? { surroundingTurns } : {}),
      score: Number(grp.bestScore.toFixed(4)),
      tier: grp.tier,
      messagesTotal: sRow.message_count,
      messagesCapped: grp.count > snippets.length,
    });
  }

  // Preserve `header_only` (unindexed message_count = 0) title-matched sessions via LIKE
  let titleAddedTotal = 0;
  if (finalHits.length < limit && effectiveQuery.length > 0) {
    const likeRows = historyDb
      .prepare<SessionRow>(
        `SELECT * FROM history_session
          WHERE message_count = 0
            AND title LIKE ?
            AND (? IS NULL OR project_key = ?)
            AND (? IS NULL OR harness = ?)
          ORDER BY updated_at DESC
          LIMIT ?`,
      )
      .all(
        `%${effectiveQuery}%`,
        targetProjectKey,
        targetProjectKey,
        harnessFilter,
        harnessFilter,
        limit * 2,
      );

    for (const row of likeRows) {
      if (!includeReviews && row.is_review_replay === 1) {
        reviewSuppressed += 1;
        continue;
      }
      const key = `${row.harness}:${row.session_id}`;
      if (includedSessionKeys.has(key) || sessionGroups.has(key)) continue;
      includedSessionKeys.add(key);
      titleAddedTotal += 1;
      if (finalHits.length < limit) {
        const ref = toSessionRef(row);
        finalHits.push({
          session: ref,
          title: ref.title,
          count: 1,
          snippets: [makeSnippet(row.title, effectiveQuery)],
          score: 0.005,
          tier: 'title',
          messagesTotal: row.message_count,
          messagesCapped: false,
        });
      }
    }
  }

  const totalMatches = rankedGroups.length + titleAddedTotal;
  const durationMs = Math.round(performance.now() - startedMs);

  // Record history_query observability metric when main DB is available
  if (db !== null && query.length > 0) {
    try {
      recordMetricEvent(db, {
        kind: 'history_query',
        projectKey: targetProjectKey,
        valueInt: 1,
        meta: {
          hitCount: finalHits.length,
          durationMs,
          fuzzy: Boolean(fuzzyCorrectedQuery),
        },
      });
    } catch {
      // Non-fatal if main DB is read-only or lacks metric_event table
    }
  }

  return {
    query,
    backend: 'builtin',
    scope: 'local_device',
    trust: 'untrusted_history',
    tier: porterTokens.length > 0 || trigramSubs.length > 0 ? ftsTier : 'title',
    total: totalMatches,
    capped: totalMatches > limit,
    indexObservedAt: readHistoryObservedAt(historyDb),
    backfillPendingCount,
    ...(fuzzyCorrectedQuery ? { fuzzyCorrectedQuery } : {}),
    hits: finalHits,
    reviewSuppressed,
    warnings,
  };
}

export async function readHistory(
  db: Db | null,
  historyDb: Db,
  options: HistoryReadOptions,
): Promise<HistoryReadResult | null> {
  const warnings = await ensureFreshIfEmpty(db, historyDb, {
    homeDir: options.homeDir,
    extraAdapters: options.extraAdapters,
  });

  const targetId = options.sessionId.trim();
  if (!targetId) return null;

  let session = options.harness
    ? historyDb
        .prepare<SessionRow>(
          'SELECT * FROM history_session WHERE harness = ? AND (session_id = ? OR session_id LIKE ?) ORDER BY updated_at DESC LIMIT 1',
        )
        .get(options.harness, targetId, `${targetId}%`)
    : historyDb
        .prepare<SessionRow>(
          'SELECT * FROM history_session WHERE session_id = ? OR session_id LIKE ? ORDER BY updated_at DESC LIMIT 1',
        )
        .get(targetId, `${targetId}%`);

  if (!session) return null;

  // On-demand single-file full indexing if cursor is `header_only` or `partial`
  if (session.file_path && existsSync(session.file_path)) {
    const cursor = historyDb
      .prepare<{ status: string }>(
        'SELECT status FROM history_source_cursor WHERE file_path = ?',
      )
      .get(session.file_path);
    if (!cursor || cursor.status === 'header_only' || cursor.status === 'partial') {
      const adapters = [...BUILTIN_HISTORY_ADAPTERS, ...(options.extraAdapters ?? [])];
      const adapter = adapters.find((a) => a.harness === session!.harness);
      if (adapter) {
        indexSingleSessionFile(db, historyDb, session.file_path, adapter, {
          resolver: new HistoryProjectResolver(db, options.homeDir ?? homedir()),
        });
        session = historyDb
          .prepare<SessionRow>(
            'SELECT * FROM history_session WHERE harness = ? AND session_id = ?',
          )
          .get(session.harness, session.session_id) ?? session;
      }
    }
  }

  const total =
    historyDb
      .prepare<{ n: number }>(
        'SELECT COUNT(*) AS n FROM history_message WHERE harness = ? AND session_id = ?',
      )
      .get(session.harness, session.session_id)?.n ?? 0;

  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
  const offset = options.tail
    ? Math.max(0, total - limit)
    : Math.max(0, options.offset ?? 0);

  const rows = historyDb
    .prepare<MessageRow>(
      `SELECT * FROM history_message
        WHERE harness = ? AND session_id = ?
        ORDER BY ordinal ASC
        LIMIT ? OFFSET ?`,
    )
    .all(session.harness, session.session_id, limit, offset);

  // Pass-2 redaction on read
  const messages: HistoryMessage[] = rows.map((row) => ({
    ordinal: row.ordinal,
    role: row.role,
    kind: row.kind,
    text: redactCredentials(row.content_redacted),
    command: row.command_text ? redactCredentials(row.command_text) : null,
    exitCode: row.exit_code,
    time: row.timestamp,
    truncated: row.truncated === 1,
  }));

  return {
    backend: 'builtin',
    scope: 'local_device',
    trust: 'untrusted_history',
    session: toSessionRef(session),
    messages,
    window: {
      offset,
      limit,
      total,
      returned: messages.length,
      hasMore: offset + messages.length < total,
    },
    likelyReviewReplay: session.is_review_replay === 1,
    indexObservedAt: readHistoryObservedAt(historyDb),
    warnings,
  };
}

export async function historyInsight(
  db: Db | null,
  historyDb: Db,
  options: HistoryInsightOptions,
): Promise<HistoryInsightResult> {
  const warnings = await ensureFreshIfEmpty(db, historyDb, options);
  const limit = Math.min(Math.max(options.limit ?? 12, 1), 50);
  const homeDir = options.homeDir ?? homedir();
  const resolver = new HistoryProjectResolver(db, homeDir);

  const explicitProject = Boolean(options.projectKey);
  const targetProjectKey =
    options.projectKey ?? (options.cwd ? resolver.resolveCwd(options.cwd).projectKey : null);
  const scope: HistoryInsightResult['scope'] = explicitProject
    ? 'explicit_project'
    : 'current_directory';
  const query = options.query?.trim() || null;

  if (options.mode === 'wip') {
    const recentSessions = historyDb
      .prepare<SessionRow>(
        `SELECT * FROM history_session
          WHERE is_review_replay = 0
            AND (? IS NULL OR project_key = ?)
          ORDER BY updated_at DESC
          LIMIT ?`,
      )
      .all(targetProjectKey, targetProjectKey, limit);

    const recentCommands = historyDb
      .prepare<{ command_text: string; timestamp: string | null; session_id: string }>(
        `SELECT m.command_text, m.timestamp, m.session_id
           FROM history_message m
           JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
          WHERE m.kind = 'command' AND m.command_text IS NOT NULL
            AND s.is_review_replay = 0
            AND (? IS NULL OR s.project_key = ?)
          ORDER BY m.id DESC
          LIMIT ?`,
      )
      .all(targetProjectKey, targetProjectKey, limit);

    const activeBranches = [
      ...new Set(recentSessions.map((s) => s.git_branch).filter((b): b is string => Boolean(b))),
    ];

    return {
      mode: 'wip',
      query: null,
      backend: 'builtin',
      scope,
      trust: 'untrusted_history',
      data: {
        projectKey: targetProjectKey,
        activeBranches,
        recentSessions: recentSessions.map(toSessionRef),
        recentCommands: recentCommands.map((c) => ({
          command: redactCredentials(c.command_text),
          timestamp: c.timestamp,
          sessionId: c.session_id,
        })),
      },
      truncated: recentSessions.length >= limit,
      indexObservedAt: readHistoryObservedAt(historyDb),
      warnings,
    };
  }

  if (options.mode === 'fix') {
    let errorRows: Array<MessageRow & { title: string; project_key: string | null }> = [];
    if (query) {
      const candidateIds = new Set<number>();
      const fixTokens = tokenizeHistoryQuery(query);
      const fixTriSubs = extractTrigramSubstrings(query, 4);
      const idCap = Math.max(limit * 4, 48);

      const porterIdStmt = historyDb.prepare<{ id: number }>(
        `SELECT m.id
           FROM history_message_fts f
           CROSS JOIN history_message m ON m.id = f.rowid
           CROSS JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
          WHERE history_message_fts MATCH ?
            AND s.is_review_replay = 0
            AND (? IS NULL OR s.project_key = ?)
          ORDER BY CASE WHEN m.kind = 'error_fix' THEN 0 ELSE 1 END, m.id DESC
          LIMIT ?`,
      );
      const porterAnd = buildFtsBooleanExpr(fixTokens, 'AND', { maxTokens: 16 });
      if (porterAnd) {
        for (const r of porterIdStmt.all(porterAnd, targetProjectKey, targetProjectKey, idCap)) {
          candidateIds.add(r.id);
        }
      }
      if (candidateIds.size < limit && fixTokens.length > 1) {
        const porterOr = buildFtsBooleanExpr(fixTokens, 'OR', { maxTokens: 32 });
        if (porterOr) {
          for (const r of porterIdStmt.all(porterOr, targetProjectKey, targetProjectKey, idCap)) {
            candidateIds.add(r.id);
          }
        }
      }

      if (fixTriSubs.length > 0) {
        try {
          const triIdStmt = historyDb.prepare<{ id: number }>(
            `SELECT m.id
               FROM history_message_fts_trigram f
               CROSS JOIN history_message m ON m.id = f.rowid
               CROSS JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
              WHERE history_message_fts_trigram MATCH ?
                AND s.is_review_replay = 0
                AND (? IS NULL OR s.project_key = ?)
              ORDER BY CASE WHEN m.kind = 'error_fix' THEN 0 ELSE 1 END, m.id DESC
              LIMIT ?`,
          );
          const triAnd = buildTrigramMatchExpr(fixTriSubs, 'AND');
          if (triAnd) {
            for (const r of triIdStmt.all(triAnd, targetProjectKey, targetProjectKey, idCap)) {
              candidateIds.add(r.id);
            }
          }
          if (candidateIds.size < limit && fixTriSubs.length > 1) {
            const triOr = buildTrigramMatchExpr(fixTriSubs, 'OR');
            if (triOr) {
              for (const r of triIdStmt.all(triOr, targetProjectKey, targetProjectKey, idCap)) {
                candidateIds.add(r.id);
              }
            }
          }
        } catch {
          // Trigram table absent; keep Porter matches
        }
      }

      if (candidateIds.size > 0) {
        const ids = [...candidateIds];
        const placeholders = ids.map(() => '?').join(',');
        errorRows = historyDb
          .prepare<MessageRow & { title: string; project_key: string | null }>(
            `SELECT m.*, s.title, s.project_key
               FROM history_message m
               JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
              WHERE m.id IN (${placeholders})
              ORDER BY CASE WHEN m.kind = 'error_fix' THEN 0 ELSE 1 END, m.id DESC
              LIMIT ?`,
          )
          .all(...ids, limit);
      }
    } else {
      errorRows = historyDb
        .prepare<MessageRow & { title: string; project_key: string | null }>(
          `SELECT m.*, s.title, s.project_key
             FROM history_message m
             JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
            WHERE m.kind = 'error_fix'
              AND s.is_review_replay = 0
              AND (? IS NULL OR s.project_key = ?)
            ORDER BY m.id DESC
            LIMIT ?`,
        )
        .all(targetProjectKey, targetProjectKey, limit);
    }

    const fixes = errorRows.map((row) => {
      const followUp = historyDb
        .prepare<{ content_redacted: string }>(
          `SELECT content_redacted FROM history_message
            WHERE harness = ? AND session_id = ? AND ordinal > ? AND role = 'assistant'
            ORDER BY ordinal ASC LIMIT 1`,
        )
        .get(row.harness, row.session_id, row.ordinal);
      return {
        harness: row.harness,
        sessionId: row.session_id,
        sessionTitle: redactCredentials(row.title),
        projectKey: row.project_key,
        errorExcerpt: makeSnippet(row.content_redacted, query ?? '', 300),
        resolutionExcerpt: followUp
          ? makeSnippet(followUp.content_redacted, query ?? '', 300)
          : null,
        timestamp: row.timestamp,
      };
    });

    return {
      mode: 'fix',
      query,
      backend: 'builtin',
      scope,
      trust: 'untrusted_history',
      data: { fixes },
      truncated: fixes.length >= limit,
      indexObservedAt: readHistoryObservedAt(historyDb),
      warnings,
    };
  }

  // `how` and `blame` modes: FTS5 search with command / touched-files context
  const searchRes = await searchHistory(db, historyDb, {
    query: query ?? '',
    projectKey: targetProjectKey,
    limit,
    includeReviews: false,
    autoSync: false,
  });

  const entries = searchRes.hits.map((hit) => {
    const cmds = historyDb
      .prepare<{ command_text: string | null; touched_files_json: string }>(
        `SELECT command_text, touched_files_json
           FROM history_message
          WHERE harness = ? AND session_id = ? AND kind = 'command'
          ORDER BY ordinal DESC LIMIT 8`,
      )
      .all(hit.session.harness, hit.session.id);

    const touchedFiles = new Set<string>();
    const commands: string[] = [];
    for (const c of cmds) {
      if (c.command_text) commands.push(redactCredentials(c.command_text));
      try {
        for (const f of JSON.parse(c.touched_files_json) as string[]) {
          if (typeof f === 'string') touchedFiles.add(f);
        }
      } catch {
        // ignore malformed array
      }
    }

    return {
      session: hit.session,
      snippets: hit.snippets,
      commands: commands.slice(0, 5),
      touchedFiles: [...touchedFiles].slice(0, 10),
    };
  });

  return {
    mode: options.mode,
    query,
    backend: 'builtin',
    scope,
    trust: 'untrusted_history',
    data: { entries },
    truncated: searchRes.capped,
    indexObservedAt: searchRes.indexObservedAt,
    warnings: [...warnings, ...searchRes.warnings],
  };
}

export async function refreshHistory(
  db: Db | null,
  historyDb: Db,
  options: {
    homeDir?: string;
    extraAdapters?: readonly HistoryAdapter[];
    fastOnly?: boolean;
    budgetMs?: number;
  } = {},
): Promise<HistoryRefreshResult> {
  const stats = options.fastOnly
    ? await fastScanHistoryHeaders(db, historyDb, options)
    : await syncHistoryIncremental(db, historyDb, options);
  return {
    backend: 'builtin',
    scope: 'local_device',
    status: stats.warnings.length > 0 ? 'partial' : 'succeeded',
    filesDiscovered: stats.filesDiscovered,
    filesUpdated: stats.filesUpdated,
    filesSkipped: stats.filesSkipped,
    sessionsIndexed: stats.sessionsIndexed,
    completedAt: readHistoryObservedAt(historyDb) ?? new Date().toISOString(),
    warnings: stats.warnings,
  };
}
