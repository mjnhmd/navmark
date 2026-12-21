/**
 * Cross-project knowledge base: Markdown section chunking, FTS5 BM25 retrieval,
 * optional `RerankerAdapter` plugin hook, and paginated reading.
 */

import type { Db } from '../db/index.js';
import { splitDocChunks, tokenizeForIndex, tokenizeSearchText } from '../indexer/chunks.js';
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
import type { PluginContext, RerankerAdapter } from '../shared/pluginSdk.js';
import { nowIso } from './ids.js';
import { recordKnowledgeQuery } from './knowledgeMetrics.js';
import { requireProject } from './projects.js';

export const KNOWLEDGE_READ_MAX_CHARS = 40_000;
const SNIPPET_CHARS = 260;
const MAX_HITS_PER_SOURCE = 3;

export interface KnowledgeChunk {
  id: number;
  sourceId: number;
  projectKey: string | null;
  path: string;
  heading: string;
  ordinal: number;
  snippet: string;
  matchedTokens: number;
  state: string;
  sourceVersion: string | null;
  observedAt: string;
  body?: string;
  context?: string;
}

export interface KnowledgeSearchResult {
  query: string;
  tokens: string[];
  hits: KnowledgeChunk[];
  scanned: number;
  staleSkipped: number;
  expanded: boolean;
  fuzzyCorrectedQuery?: string | null;
  reranked?: boolean;
  rerankModel?: string;
  rerankError?: string;
  metricsRecorded?: boolean;
}

export type KnowledgeCategory = 'rule' | 'feature' | 'design' | 'agent' | 'vendor' | 'other';

export interface KnowledgeSourceSummary {
  sourceId: number;
  projectKey: string | null;
  path: string;
  state: string;
  sourceVersion: string | null;
  observedAt: string;
  byteSize: number | null;
  chunkCount: number;
  headings: string[];
  hasBody: boolean;
  category: KnowledgeCategory;
}

const CATEGORY_ORDER: Record<KnowledgeCategory, number> = {
  rule: 0,
  feature: 1,
  design: 2,
  other: 3,
  agent: 4,
  vendor: 5,
};

export function classifyKnowledgePath(path: string): KnowledgeCategory {
  const normalized = path.replace(/\\/g, '/');
  if (
    /(^|\/)(src\/deps|Pods|node_modules|build|dist|\.dart_tool|\.gradle)(\/|$)/.test(normalized) ||
    /\.framework\//.test(normalized) ||
    /\/Assets\.xcassets\//.test(normalized) ||
    /(^|\/)(\.ios|\.android)\//.test(normalized) ||
    /third[_-]party/i.test(normalized)
  ) {
    return 'vendor';
  }
  if (/(^|\/)(\.claude|\.cursor|\.superpowers|\.codex)(\/|$)/.test(normalized)) return 'agent';
  if (
    /(^|\/)(CLAUDE|AGENTS|ARCHITECTURE|CONTRIBUTING)\.md$/i.test(normalized) ||
    /^README(\.zh(?:-CN)?)?\.md$/i.test(normalized)
  ) {
    return 'rule';
  }
  if (/^docs\/features\//.test(normalized)) return 'feature';
  if (
    /^openspec\//.test(normalized) ||
    /^docs\//.test(normalized) ||
    /^\.planning\//.test(normalized)
  ) {
    return 'design';
  }
  return 'other';
}

export interface KnowledgeReadResult {
  sourceId: number;
  projectKey: string | null;
  path: string;
  sourceVersion: string | null;
  text: string;
  truncated: boolean;
  nextOffset: number | null;
}

export function replaceSourceChunks(
  db: Db,
  input: {
    sourceId: number;
    projectId: number | null;
    path: string;
    body: string | null;
    now?: string;
  },
): number {
  const now = input.now ?? nowIso();
  const previous = db
    .prepare<{ id: number }>('SELECT id FROM doc_chunk WHERE source_id = ?')
    .all(input.sourceId);
  const delPorter = db.prepare('DELETE FROM doc_chunk_fts WHERE rowid = ?');
  const delTrigram = db.prepare('DELETE FROM doc_chunk_fts_trigram WHERE rowid = ?');
  for (const row of previous) {
    delPorter.run(row.id);
    delTrigram.run(row.id);
  }
  db.prepare('DELETE FROM doc_chunk WHERE source_id = ?').run(input.sourceId);
  if (!input.body) return 0;

  const chunks = splitDocChunks(input.body, input.path);
  const insert = db.prepare(
    `INSERT INTO doc_chunk (source_id, project_id, ordinal, heading, body, char_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = db.prepare(
    `INSERT INTO doc_chunk_fts (rowid, chunk_id, path_tokens, heading_tokens, body_tokens)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertFtsTrigram = db.prepare(
    `INSERT INTO doc_chunk_fts_trigram (rowid, chunk_id, path, heading, body)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const pathTokens = tokenizeForIndex(input.path).join(' ');
  for (const chunk of chunks) {
    const result = insert.run(
      input.sourceId,
      input.projectId,
      chunk.ordinal,
      chunk.heading,
      chunk.body,
      chunk.body.length,
      now,
    );
    const chunkId = Number(result.lastInsertRowid);
    insertFts.run(
      chunkId,
      chunkId,
      pathTokens,
      tokenizeForIndex(chunk.heading).join(' '),
      tokenizeForIndex(chunk.body).join(' '),
    );
    insertFtsTrigram.run(chunkId, chunkId, input.path, chunk.heading, chunk.body);
  }
  return chunks.length;
}

export function reindexKnowledge(
  db: Db,
  options: { projectKey?: string } = {},
): { sources: number; chunks: number; skipped: number } {
  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  const rows = db
    .prepare<{
      id: number;
      project_id: number | null;
      path: string | null;
      body_text: string | null;
    }>(
      `SELECT s.id, s.project_id, s.path, s.body_text FROM source s
        WHERE s.kind = 'doc' AND s.body_text IS NOT NULL ${project ? 'AND s.project_id = ?' : ''}
        ORDER BY s.id`,
    )
    .all(...(project ? [project.id] : []));
  let sources = 0;
  let chunks = 0;
  let skipped = 0;
  for (const row of rows) {
    if (!row.path || !row.body_text) {
      skipped += 1;
      continue;
    }
    chunks += replaceSourceChunks(db, {
      sourceId: row.id,
      projectId: row.project_id,
      path: row.path,
      body: row.body_text,
    });
    sources += 1;
  }
  return { sources, chunks, skipped };
}

export function ensureSourceChunks(
  db: Db,
  input: {
    sourceId: number;
    projectId: number | null;
    path: string;
    body: string | null;
    now?: string;
  },
): number {
  if (!input.body) return 0;
  const row = db
    .prepare<{ count: number }>('SELECT COUNT(*) AS count FROM doc_chunk WHERE source_id = ?')
    .get(input.sourceId);
  if ((row?.count ?? 0) > 0) return 0;
  return replaceSourceChunks(db, input);
}

interface RawHit {
  id: number;
  source_id: number;
  ordinal: number;
  heading: string;
  body: string;
  path: string;
  state: string;
  source_version: string | null;
  observed_at: string;
  project_key: string | null;
}

interface NarrowDocCandidate {
  id: number;
  sourceId: number;
  projectId: number | null;
  observedAt: string;
  rankPorter?: number;
  rankTrigram?: number;
  fullMatch: boolean;
}

function snippetAround(body: string, tokens: string[]): string {
  const lower = body.toLowerCase();
  const positions = tokens
    .map((token) => lower.indexOf(token))
    .filter((index) => index >= 0);
  const index = positions.length > 0 ? Math.min(...positions) : 0;
  const start = Math.max(0, index - Math.floor(SNIPPET_CHARS / 4));
  const end = Math.min(body.length, start + SNIPPET_CHARS);
  return `${start > 0 ? '…' : ''}${body.slice(start, end)}${end < body.length ? '…' : ''}`;
}

export function searchKnowledge(
  db: Db,
  options: {
    query: string;
    projectKey?: string;
    limit?: number;
    expandChars?: number;
  },
): KnowledgeSearchResult {
  const startedMs = performance.now();
  const query = options.query.trim();
  const limit = Math.min(Math.max(options.limit ?? 8, 1), 200);
  const candidateLimit = Math.min(Math.max(limit * 5, 160), 500);
  const expandChars = Math.min(Math.max(options.expandChars ?? 1200, 0), 12_000);
  const tokens = tokenizeSearchText(query).slice(0, 80);
  const trigramSubs = extractTrigramSubstrings(query, 4);

  if (tokens.length === 0 && trigramSubs.length === 0) {
    return { query, tokens, hits: [], scanned: 0, staleSkipped: 0, expanded: false };
  }

  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  const candidates = new Map<number, NarrowDocCandidate>();

  const porterStmt = db.prepare<{
    id: number;
    source_id: number;
    project_id: number | null;
    observed_at: string;
    rank: number;
  }>(
    `SELECT c.id, c.source_id, c.project_id, s.observed_at,
            bm25(doc_chunk_fts, 0, 2, 5, 1) AS rank
       FROM doc_chunk_fts f
       CROSS JOIN doc_chunk c ON c.id = f.rowid
       CROSS JOIN source s ON s.id = c.source_id
      WHERE doc_chunk_fts MATCH ?
        AND s.state = 'available'
        ${project ? 'AND c.project_id = ?' : ''}
      ORDER BY rank, c.id
      LIMIT ?`,
  );

  const runPorterStage = (stageTokens: readonly string[]): { total: number; fullMatches: number } => {
    let rank = 0;
    let fullMatches = 0;
    const seen = new Set<number>();

    const recordRows = (
      rows: Array<{ id: number; source_id: number; project_id: number | null; observed_at: string }>,
      isFull: boolean,
    ): void => {
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rank += 1;
        if (isFull) fullMatches += 1;
        const existing = candidates.get(row.id);
        if (existing) {
          if (existing.rankPorter === undefined) existing.rankPorter = rank;
          if (isFull) existing.fullMatch = true;
        } else {
          candidates.set(row.id, {
            id: row.id,
            sourceId: row.source_id,
            projectId: row.project_id,
            observedAt: row.observed_at,
            rankPorter: rank,
            fullMatch: isFull,
          });
        }
      }
    };

    const andExpr = buildFtsBooleanExpr(stageTokens, 'AND', { maxTokens: 16 });
    if (andExpr) {
      const andRows = porterStmt.all(
        ...(project ? [andExpr, project.id, candidateLimit] : [andExpr, candidateLimit]),
      );
      recordRows(andRows, true);
    }

    if (seen.size < candidateLimit && stageTokens.length > 1) {
      const orExpr = buildFtsBooleanExpr(stageTokens, 'OR', { maxTokens: 32 });
      if (orExpr) {
        const orRows = porterStmt.all(
          ...(project ? [orExpr, project.id, candidateLimit] : [orExpr, candidateLimit]),
        );
        recordRows(orRows, false);
      }
    }

    return { total: seen.size, fullMatches };
  };

  // Stage 1: Porter FTS5 (narrow scalar columns only)
  const porterStats = tokens.length > 0 ? runPorterStage(tokens) : { total: 0, fullMatches: 0 };

  // Stage 2: Trigram FTS5 (substring / error-code / CJK 3+ char matching within soft budget)
  if (
    trigramSubs.length > 0 &&
    (performance.now() - startedMs < DEFAULT_FTS_SOFT_BUDGET_MS || porterStats.fullMatches < limit)
  ) {
    try {
      const trigramStmt = db.prepare<{
        id: number;
        source_id: number;
        project_id: number | null;
        observed_at: string;
        rank: number;
      }>(
        `SELECT c.id, c.source_id, c.project_id, s.observed_at,
                bm25(doc_chunk_fts_trigram, 0, 2, 5, 1) AS rank
           FROM doc_chunk_fts_trigram f
           CROSS JOIN doc_chunk c ON c.id = f.rowid
           CROSS JOIN source s ON s.id = c.source_id
          WHERE doc_chunk_fts_trigram MATCH ?
            AND s.state = 'available'
            ${project ? 'AND c.project_id = ?' : ''}
          ORDER BY rank, c.id
          LIMIT ?`,
      );

      let triRank = 0;
      const seenTri = new Set<number>();
      const recordTri = (
        rows: Array<{ id: number; source_id: number; project_id: number | null; observed_at: string }>,
        isFull: boolean,
      ): void => {
        for (const row of rows) {
          if (seenTri.has(row.id)) continue;
          seenTri.add(row.id);
          triRank += 1;
          const existing = candidates.get(row.id);
          if (existing) {
            if (existing.rankTrigram === undefined) existing.rankTrigram = triRank;
            if (isFull) existing.fullMatch = true;
          } else {
            candidates.set(row.id, {
              id: row.id,
              sourceId: row.source_id,
              projectId: row.project_id,
              observedAt: row.observed_at,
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
            ...(project ? [triAnd, project.id, candidateLimit] : [triAnd, candidateLimit]),
          ),
          true,
        );
      }
      if (seenTri.size < candidateLimit && trigramSubs.length > 1) {
        const triOr = buildTrigramMatchExpr(trigramSubs, 'OR');
        if (triOr) {
          recordTri(
            trigramStmt.all(
              ...(project ? [triOr, project.id, candidateLimit] : [triOr, candidateLimit]),
            ),
            false,
          );
        }
      }
    } catch {
      // Trigram table absent in minimal fixture; gracefully use Porter results only
    }
  }

  // Stage 3: Damerau-Levenshtein-1 Fuzzy Fallback ONLY on 0 hits within soft budget
  let fuzzyCorrectedQuery: string | null = null;
  let effectiveTokens = tokens;
  if (candidates.size === 0 && performance.now() - startedMs < DEFAULT_FTS_SOFT_BUDGET_MS) {
    const sampleRows = db
      .prepare<{ heading: string; path: string }>(
        `SELECT c.heading, COALESCE(s.path, '') AS path
           FROM doc_chunk c
           JOIN source s ON s.id = c.source_id
          WHERE s.state = 'available'
            ${project ? 'AND c.project_id = ?' : ''}
          ORDER BY s.observed_at DESC, c.id DESC
          LIMIT 500`,
      )
      .all(...(project ? [project.id] : []));
    const vocab = buildVocabularyFromTexts(
      sampleRows.flatMap((r) => [r.heading, r.path]),
    );
    const suggestion = suggestFuzzyCorrectedQuery(query, vocab);
    if (suggestion) {
      const correctedTokens = tokenizeSearchText(suggestion.correctedQuery).slice(0, 80);
      if (correctedTokens.length > 0) {
        const fuzzyRes = runPorterStage(correctedTokens);
        if (fuzzyRes.total > 0) {
          fuzzyCorrectedQuery = suggestion.correctedQuery;
          effectiveTokens = correctedTokens;
        }
      }
    }
  }

  // Compute staleSkipped count safely
  let staleSkipped = 0;
  try {
    const staleExpr = buildFtsBooleanExpr(effectiveTokens, 'OR', { maxTokens: 32 });
    if (staleExpr) {
      staleSkipped = Number(
        db
          .prepare<{ count: number }>(
            `SELECT COUNT(*) AS count FROM doc_chunk_fts f
               CROSS JOIN doc_chunk c ON c.id = f.rowid
               CROSS JOIN source s ON s.id = c.source_id
              WHERE doc_chunk_fts MATCH ? AND s.state <> 'available'
                ${project ? 'AND c.project_id = ?' : ''}`,
          )
          .get(...(project ? [staleExpr, project.id] : [staleExpr]))?.count ?? 0,
      );
    }
  } catch {
    staleSkipped = 0;
  }

  if (candidates.size === 0) {
    return {
      query,
      tokens,
      hits: [],
      scanned: 0,
      staleSkipped,
      expanded: expandChars > 0,
      ...(fuzzyCorrectedQuery ? { fuzzyCorrectedQuery } : {}),
    };
  }

  // Recency rank + RRF fusion in JS
  const byRecency = [...candidates.values()].sort(
    (a, b) => b.observedAt.localeCompare(a.observedAt) || b.id - a.id,
  );
  const recencyRankById = new Map<number, number>();
  for (let i = 0; i < byRecency.length; i += 1) {
    recencyRankById.set(byRecency[i]!.id, i + 1);
  }

  const rrfInputs = new Map<number, RrfCandidateInput>();
  for (const [id, cand] of candidates.entries()) {
    rrfInputs.set(id, {
      rankPorter: cand.rankPorter,
      rankTrigram: cand.rankTrigram,
      rankRecency: recencyRankById.get(id),
      fullMatch: cand.fullMatch,
    });
  }
  const fused = fuseRrfScores(rrfInputs);

  // Per-source cap dedup BEFORE single body hydration
  const perSource = new Map<number, number>();
  const selectedIds: number[] = [];
  const selectedSet = new Set<number>();
  const perSourceCap = limit >= 20 ? 8 : MAX_HITS_PER_SOURCE;

  for (const entry of fused) {
    if (selectedIds.length >= limit) break;
    const cand = candidates.get(entry.key);
    if (!cand) continue;
    const used = perSource.get(cand.sourceId) ?? 0;
    if (used >= perSourceCap) continue;
    selectedIds.push(entry.key);
    selectedSet.add(entry.key);
    perSource.set(cand.sourceId, used + 1);
  }
  if (selectedIds.length < limit) {
    for (const entry of fused) {
      if (selectedIds.length >= limit) break;
      if (selectedSet.has(entry.key)) continue;
      selectedIds.push(entry.key);
      selectedSet.add(entry.key);
    }
  }

  // Single hydration query ONLY for the final selected chunk IDs
  const placeholders = selectedIds.map(() => '?').join(',');
  const hydratedRows = db
    .prepare<RawHit>(
      `SELECT c.id, c.source_id, c.ordinal, c.heading, c.body, s.path, s.state,
              s.source_version, s.observed_at, p.project_key
         FROM doc_chunk c
         JOIN source s ON s.id = c.source_id
         LEFT JOIN project p ON p.id = c.project_id
        WHERE c.id IN (${placeholders})`,
    )
    .all(...selectedIds);
  const byId = new Map<number, RawHit>(hydratedRows.map((row) => [row.id, row]));

  const snippetTokens =
    effectiveTokens.length > 0 ? effectiveTokens : trigramSubs.map((s) => s.toLowerCase());
  const hits: KnowledgeChunk[] = [];
  for (const id of selectedIds) {
    const row = byId.get(id);
    if (!row) continue;
    const lower = row.body.toLowerCase();
    hits.push({
      id: row.id,
      sourceId: row.source_id,
      projectKey: row.project_key,
      path: row.path,
      heading: row.heading,
      ordinal: row.ordinal,
      snippet: snippetAround(row.body, snippetTokens),
      matchedTokens: snippetTokens.filter((token) => lower.includes(token)).length,
      state: row.state,
      sourceVersion: row.source_version,
      observedAt: row.observed_at,
      body: row.body,
    });
  }

  if (expandChars > 0) {
    const neighbors = db.prepare<{ ordinal: number; heading: string; body: string }>(
      'SELECT ordinal, heading, body FROM doc_chunk WHERE source_id = ? AND ordinal IN (?, ?) ORDER BY ordinal',
    );
    for (const hit of hits) {
      const parts: string[] = [];
      let budget = expandChars;
      for (const row of neighbors.all(hit.sourceId, hit.ordinal - 1, hit.ordinal + 1)) {
        if (budget <= 0) break;
        const text = `[Adjacent Section · ${row.heading}]\n${row.body}`.slice(0, budget);
        parts.push(text);
        budget -= text.length;
      }
      if (parts.length > 0) hit.context = parts.join('\n\n');
    }
  }

  return {
    query,
    tokens: effectiveTokens,
    hits,
    scanned: candidates.size,
    staleSkipped,
    expanded: expandChars > 0,
    ...(fuzzyCorrectedQuery ? { fuzzyCorrectedQuery } : {}),
  };
}

/**
 * Local FTS5 BM25 retrieval + optional plugin `RerankerAdapter` hook.
 * Zero external service required in OSS core; falls back gracefully to BM25 on any plugin error.
 */
export async function searchKnowledgeReranked(
  db: Db,
  options: {
    query: string;
    projectKey?: string;
    limit?: number;
    expandChars?: number;
    candidateLimit?: number;
    rerank?: boolean;
    reranker?: { adapter: RerankerAdapter; ctx: PluginContext } | null;
    log?: { actor: string };
  },
): Promise<KnowledgeSearchResult> {
  const startedAt = Date.now();
  const finalLimit = Math.min(Math.max(options.limit ?? 8, 1), 50);
  const candidateLimit = Math.min(
    Math.max(options.candidateLimit ?? Math.max(finalLimit * 6, 40), finalLimit),
    120,
  );
  const result = searchKnowledge(db, { ...options, limit: candidateLimit });
  const adapterBundle = options.reranker ?? null;
  const available = Boolean(adapterBundle && adapterBundle.adapter.isAvailable(adapterBundle.ctx));
  const enabled = options.rerank !== false && available;

  const logResult = (
    final: KnowledgeSearchResult,
    rerank: 'off' | 'used' | 'failed' | 'unavailable',
  ): boolean => {
    try {
      recordKnowledgeQuery(db, {
        query: final.query,
        projectKey: options.projectKey ?? null,
        hitCount: final.hits.length,
        topSourceId: final.hits[0]?.sourceId ?? null,
        rerank,
        actor: options.log?.actor ?? 'unknown',
        durationMs: Date.now() - startedAt,
      });
      return true;
    } catch {
      return false;
    }
  };

  if (!enabled || !adapterBundle || result.hits.length === 0) {
    const final = { ...result, hits: result.hits.slice(0, finalLimit), reranked: false };
    return options.log ? { ...final, metricsRecorded: logResult(final, 'off') } : final;
  }

  try {
    const rerankRes = await adapterBundle.adapter.rerank(adapterBundle.ctx, {
      query: options.query,
      candidates: result.hits.map((h) => ({
        id: String(h.id),
        path: h.path,
        heading: h.heading,
        text: h.body ?? h.snippet,
      })),
    });
    const sorted = [...result.hits].sort(
      (a, b) => (rerankRes.scores[String(b.id)] ?? 0) - (rerankRes.scores[String(a.id)] ?? 0),
    );
    const final: KnowledgeSearchResult = {
      ...result,
      hits: sorted.slice(0, finalLimit),
      reranked: true,
      rerankModel: rerankRes.model,
    };
    return options.log ? { ...final, metricsRecorded: logResult(final, 'used') } : final;
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const final: KnowledgeSearchResult = {
      ...result,
      hits: result.hits.slice(0, finalLimit),
      reranked: false,
      rerankError: errMsg,
    };
    return options.log ? { ...final, metricsRecorded: logResult(final, 'failed') } : final;
  }
}

export function readKnowledgeSource(
  db: Db,
  sourceId: number,
  options: { offset?: number; maxChars?: number } = {},
): KnowledgeReadResult {
  const row = db
    .prepare<{
      id: number;
      path: string | null;
      source_version: string | null;
      body_text: string | null;
      project_key: string | null;
    }>(
      `SELECT s.id, s.path, s.source_version, s.body_text, p.project_key
         FROM source s LEFT JOIN project p ON p.id = s.project_id
        WHERE s.id = ? AND s.kind = 'doc'`,
    )
    .get(sourceId);
  if (!row) throw new Error(`Document source #${sourceId} does not exist`);
  if (!row.body_text) {
    throw new Error(
      `Document source #${sourceId} has no stored body text; run 'navmark sync' first`,
    );
  }
  const maxChars = Math.min(
    Math.max(options.maxChars ?? KNOWLEDGE_READ_MAX_CHARS, 1),
    KNOWLEDGE_READ_MAX_CHARS,
  );
  const offset = options.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > row.body_text.length) {
    throw new Error('Invalid document read offset');
  }
  const text = row.body_text.slice(offset, offset + maxChars);
  const nextOffset =
    offset + text.length < row.body_text.length ? offset + text.length : null;
  return {
    sourceId: row.id,
    projectKey: row.project_key,
    path: row.path ?? '',
    sourceVersion: row.source_version,
    text,
    truncated: nextOffset !== null,
    nextOffset,
  };
}

export function listProjectKnowledge(
  db: Db,
  projectKey: string,
  options: { limit?: number; includeStale?: boolean } = {},
): KnowledgeSourceSummary[] {
  const project = requireProject(db, projectKey);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const rows = db
    .prepare<{
      id: number;
      path: string | null;
      state: string;
      source_version: string | null;
      observed_at: string;
      byte_size: number | null;
      project_key: string | null;
      chunk_count: number;
    }>(
      `SELECT s.id, s.path, s.state, s.source_version, s.observed_at, s.byte_size,
              p.project_key,
              (SELECT COUNT(*) FROM doc_chunk c WHERE c.source_id = s.id) AS chunk_count
         FROM source s LEFT JOIN project p ON p.id = s.project_id
        WHERE s.project_id = ? AND s.kind = 'doc'
          ${options.includeStale ? '' : "AND s.state = 'available'"}
        ORDER BY s.path, s.observed_at DESC
        LIMIT ?`,
    )
    .all(project.id, limit);

  const headingStmt = db.prepare<{ heading: string }>(
    'SELECT heading FROM doc_chunk WHERE source_id = ? ORDER BY ordinal LIMIT 12',
  );

  return rows
    .map((row) => {
      const path = row.path ?? '';
      return {
        sourceId: row.id,
        projectKey: row.project_key,
        path,
        state: row.state,
        sourceVersion: row.source_version,
        observedAt: row.observed_at,
        byteSize: row.byte_size,
        chunkCount: row.chunk_count,
        headings: headingStmt.all(row.id).map((entry) => entry.heading),
        hasBody: row.chunk_count > 0,
        category: classifyKnowledgePath(path),
      };
    })
    .sort(
      (left, right) =>
        CATEGORY_ORDER[left.category] - CATEGORY_ORDER[right.category] ||
        left.path.localeCompare(right.path),
    );
}
