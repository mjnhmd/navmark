/**
 * Cross-project knowledge base: Markdown section chunking, FTS5 BM25 retrieval,
 * optional `RerankerAdapter` plugin hook, and paginated reading.
 */

import type { Db } from '../db/index.js';
import { splitDocChunks, tokenizeForIndex, tokenizeSearchText } from '../indexer/chunks.js';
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
  for (const row of previous) {
    db.prepare('DELETE FROM doc_chunk_fts WHERE rowid = ?').run(row.id);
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
      tokenizeForIndex(input.path).join(' '),
      tokenizeForIndex(chunk.heading).join(' '),
      tokenizeForIndex(chunk.body).join(' '),
    );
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
  const query = options.query.trim();
  const limit = Math.min(Math.max(options.limit ?? 8, 1), 200);
  const candidateLimit = Math.min(Math.max(limit * 5, 200), 500);
  const expandChars = Math.min(Math.max(options.expandChars ?? 1200, 0), 12_000);
  const tokens = tokenizeSearchText(query).slice(0, 80);
  if (tokens.length === 0) {
    return { query, tokens, hits: [], scanned: 0, staleSkipped: 0, expanded: false };
  }

  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  const expression = tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ');
  const rows = db
    .prepare<RawHit>(
      `SELECT c.id, c.source_id, c.ordinal, c.heading, c.body, s.path, s.state,
              s.source_version, s.observed_at, p.project_key,
              bm25(doc_chunk_fts, 0, 2, 5, 1) AS rank
         FROM doc_chunk_fts f
         JOIN doc_chunk c ON c.id = f.rowid
         JOIN source s ON s.id = c.source_id
         LEFT JOIN project p ON p.id = c.project_id
        WHERE doc_chunk_fts MATCH ?
          AND s.state = 'available'
          ${project ? 'AND c.project_id = ?' : ''}
        ORDER BY rank, c.id
        LIMIT ?`,
    )
    .all(...(project ? [expression, project.id, candidateLimit] : [expression, candidateLimit]));

  const hits: KnowledgeChunk[] = [];
  const perSource = new Map<number, number>();
  const usedChunks = new Set<number>();
  const perSourceCap = limit >= 20 ? 8 : MAX_HITS_PER_SOURCE;

  const pushHit = (row: RawHit): void => {
    usedChunks.add(row.id);
    perSource.set(row.source_id, (perSource.get(row.source_id) ?? 0) + 1);
    const lower = row.body.toLowerCase();
    hits.push({
      id: row.id,
      sourceId: row.source_id,
      projectKey: row.project_key,
      path: row.path,
      heading: row.heading,
      ordinal: row.ordinal,
      snippet: snippetAround(row.body, tokens),
      matchedTokens: tokens.filter((token) => lower.includes(token)).length,
      state: row.state,
      sourceVersion: row.source_version,
      observedAt: row.observed_at,
      body: row.body,
    });
  };

  const staleSkipped = Number(
    db
      .prepare<{ count: number }>(
        `SELECT COUNT(*) AS count FROM doc_chunk_fts f
           JOIN doc_chunk c ON c.id = f.rowid
           JOIN source s ON s.id = c.source_id
          WHERE doc_chunk_fts MATCH ? AND s.state <> 'available'
            ${project ? 'AND c.project_id = ?' : ''}`,
      )
      .get(...(project ? [expression, project.id] : [expression]))?.count ?? 0,
  );

  for (const row of rows) {
    if (hits.length >= limit) break;
    if (usedChunks.has(row.id)) continue;
    const used = perSource.get(row.source_id) ?? 0;
    if (used >= perSourceCap) continue;
    pushHit(row);
  }
  if (hits.length < limit) {
    for (const row of rows) {
      if (hits.length >= limit) break;
      if (usedChunks.has(row.id)) continue;
      pushHit(row);
    }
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
    tokens,
    hits,
    scanned: rows.length,
    staleSkipped,
    expanded: expandChars > 0,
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
