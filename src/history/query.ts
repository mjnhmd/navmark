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

function buildFtsMatchQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .replace(/["'`*^:()[\]{}<>|\\/~!@#$%&=+?,.;]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map((tok) => `"${tok.replace(/"/g, '')}"*`).join(' AND ');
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
  const warnings = await ensureFreshIfEmpty(db, historyDb, options);
  const query = options.query.trim();
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const includeReviews = options.includeReviews === true;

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

  const ftsExpr = buildFtsMatchQuery(query);
  const grouped = new Map<
    string,
    {
      sessionRow: SessionRow;
      count: number;
      snippets: string[];
      bestScore: number;
      tier: string;
    }
  >();
  let reviewSuppressed = 0;

  if (ftsExpr) {
    const rows = historyDb
      .prepare<
        SessionRow & {
          msg_body: string;
          msg_cmd: string | null;
          bm25_score: number;
        }
      >(
        `SELECT s.*, m.content_redacted AS msg_body, m.command_text AS msg_cmd,
                bm25(history_message_fts, 0.0, 0.0, 0.0, 0.0, 4.0, 1.5, 2.5) AS bm25_score
           FROM history_message_fts f
           JOIN history_message m ON m.id = CAST(f.message_id AS INTEGER)
           JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
          WHERE history_message_fts MATCH ?
            AND (? IS NULL OR s.project_key = ?)
            AND (? IS NULL OR s.harness = ?)
          ORDER BY bm25_score ASC
          LIMIT 300`,
      )
      .all(ftsExpr, targetProjectKey, targetProjectKey, options.harness ?? null, options.harness ?? null);

    for (const row of rows) {
      if (!includeReviews && row.is_review_replay === 1) {
        reviewSuppressed += 1;
        continue;
      }
      const key = `${row.harness}:${row.session_id}`;
      const score = Number.isFinite(row.bm25_score) ? Math.abs(row.bm25_score) : 1;
      const snippetSource = row.msg_cmd ? `$ ${row.msg_cmd}\n${row.msg_body}` : row.msg_body;
      const snippet = makeSnippet(snippetSource, query);

      const existing = grouped.get(key);
      if (existing) {
        existing.count += 1;
        if (existing.snippets.length < 3 && snippet && !existing.snippets.includes(snippet)) {
          existing.snippets.push(snippet);
        }
        if (score > existing.bestScore) existing.bestScore = score;
      } else {
        grouped.set(key, {
          sessionRow: row,
          count: 1,
          snippets: snippet ? [snippet] : [],
          bestScore: score,
          tier: 'fts5',
        });
      }
    }
  }

  // Also include `header_only` or title-matched sessions via LIKE when FTS hits are below limit
  if (grouped.size < limit && query.length > 0) {
    const likeRows = historyDb
      .prepare<SessionRow>(
        `SELECT * FROM history_session
          WHERE title LIKE ?
            AND (? IS NULL OR project_key = ?)
            AND (? IS NULL OR harness = ?)
          ORDER BY updated_at DESC
          LIMIT ?`,
      )
      .all(
        `%${query}%`,
        targetProjectKey,
        targetProjectKey,
        options.harness ?? null,
        options.harness ?? null,
        limit * 2,
      );

    for (const row of likeRows) {
      if (!includeReviews && row.is_review_replay === 1) {
        reviewSuppressed += 1;
        continue;
      }
      const key = `${row.harness}:${row.session_id}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          sessionRow: row,
          count: 1,
          snippets: [makeSnippet(row.title, query)],
          bestScore: 0.5,
          tier: 'title',
        });
      }
    }
  }

  const allHits: HistorySearchHit[] = [...grouped.values()]
    .sort((a, b) => b.bestScore - a.bestScore)
    .map((entry) => {
      const ref = toSessionRef(entry.sessionRow);
      return {
        session: ref,
        title: ref.title,
        count: entry.count,
        snippets: entry.snippets,
        score: Number(entry.bestScore.toFixed(4)),
        tier: entry.tier,
        messagesTotal: entry.sessionRow.message_count,
        messagesCapped: entry.count > entry.snippets.length,
      };
    });

  return {
    query,
    backend: 'builtin',
    scope: 'local_device',
    trust: 'untrusted_history',
    tier: ftsExpr ? 'fts5' : 'title',
    total: allHits.length,
    capped: allHits.length > limit,
    indexObservedAt: readHistoryObservedAt(historyDb),
    backfillPendingCount,
    hits: allHits.slice(0, limit),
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
    const ftsExpr = query ? buildFtsMatchQuery(query) : null;
    const errorRows = ftsExpr
      ? historyDb
          .prepare<MessageRow & { title: string; project_key: string | null }>(
            `SELECT m.*, s.title, s.project_key
               FROM history_message_fts f
               JOIN history_message m ON m.id = CAST(f.message_id AS INTEGER)
               JOIN history_session s ON s.harness = m.harness AND s.session_id = m.session_id
              WHERE history_message_fts MATCH ?
                AND s.is_review_replay = 0
                AND (? IS NULL OR s.project_key = ?)
              ORDER BY CASE WHEN m.kind = 'error_fix' THEN 0 ELSE 1 END, m.id DESC
              LIMIT ?`,
          )
          .all(ftsExpr, targetProjectKey, targetProjectKey, limit)
      : historyDb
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
