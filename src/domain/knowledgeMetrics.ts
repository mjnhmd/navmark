import type { Db } from '../db/index.js';
import { ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import { listTopics } from './topics.js';

export type QueryActor = string;
export type RerankState = 'off' | 'used' | 'failed' | 'unavailable';

export interface QueryLogInput {
  query: string;
  projectKey?: string | null;
  sessionId?: string | null;
  hitCount: number;
  topSourceId?: number | null;
  topTopicId?: number | null;
  rerank: RerankState;
  actor: QueryActor;
  durationMs: number;
}

function topicOfSource(db: Db, sourceId: number | null | undefined): number | null {
  if (!sourceId) return null;
  const row = db
    .prepare<{ topic_id: number }>(
      `SELECT topic_id, COUNT(*) AS refs FROM knowledge_topic_evidence
        WHERE source_id = ? GROUP BY topic_id ORDER BY refs DESC, topic_id LIMIT 1`,
    )
    .get(sourceId);
  return row?.topic_id ?? null;
}

export function recordKnowledgeQuery(db: Db, input: QueryLogInput): void {
  const query = redactText(input.query).trim().slice(0, 500);
  if (!query) return;
  const topTopic = input.topTopicId ?? topicOfSource(db, input.topSourceId);
  db.prepare(
    `INSERT INTO knowledge_query (
       query, project_key, session_id, hit_count, empty, top_source_id, top_topic_id, rerank, actor, duration_ms, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    query,
    input.projectKey ?? null,
    input.sessionId ?? null,
    Math.max(0, Math.trunc(input.hitCount)),
    input.hitCount === 0 ? 1 : 0,
    input.topSourceId ?? null,
    topTopic,
    input.rerank,
    input.actor,
    Math.max(0, Math.round(input.durationMs)),
    nowIso(),
  );
}

export interface CompileAttemptInput {
  topicId: number;
  ok: boolean;
  verification?: string | null;
  codeRefs?: number;
  error?: string | null;
  actor: string;
}

export function recordCompileAttempt(db: Db, input: CompileAttemptInput): boolean {
  try {
    db.prepare(
      `INSERT INTO knowledge_compile_attempt (topic_id, ok, verification, code_refs, error, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.topicId,
      input.ok ? 1 : 0,
      input.verification ?? null,
      input.codeRefs ?? 0,
      input.error ? redactText(input.error).slice(0, 300) : null,
      input.actor,
      nowIso(),
    );
    return true;
  } catch {
    return false;
  }
}

export function recordTopicFeedback(
  db: Db,
  input: { topicId: number; helpful: boolean; note?: string | null; actor: string },
): { ok: true } | { ok: false; error: string } {
  const exists = db.prepare('SELECT 1 FROM knowledge_topic WHERE id = ?').get(input.topicId);
  if (!exists) return { ok: false, error: `Topic #${input.topicId} does not exist` };
  db.prepare(
    'INSERT INTO knowledge_topic_feedback (topic_id, helpful, note, actor, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(
    input.topicId,
    input.helpful ? 1 : 0,
    input.note ? redactText(input.note).trim().slice(0, 500) || null : null,
    input.actor,
    nowIso(),
  );
  return { ok: true };
}

export function recordKnowledgeRead(
  db: Db,
  input: { kind: 'source' | 'topic'; subjectId: number; actor: string; sessionId?: string | null },
): boolean {
  try {
    db.prepare(
      'INSERT INTO knowledge_read (kind, subject_id, session_id, actor, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(input.kind, input.subjectId, input.sessionId ?? null, input.actor.slice(0, 80), nowIso());
    return true;
  } catch {
    return false;
  }
}

export type KnowledgeRunStatus = 'running' | 'succeeded' | 'partial' | 'failed';

export interface KnowledgeRun {
  id: string;
  actor: string;
  status: KnowledgeRunStatus;
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
}

function validateRunId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
    throw new ValidationError('Run ID must be 1-100 alphanumeric/hyphen/underscore characters');
  }
  return id;
}

function readKnowledgeRun(db: Db, id: string): KnowledgeRun | null {
  const row = db
    .prepare<KnowledgeRun>(
      `SELECT id, actor, status, started_at AS startedAt,
              finished_at AS finishedAt, summary
         FROM knowledge_run WHERE id = ?`,
    )
    .get(id);
  return row ?? null;
}

export function startKnowledgeRun(db: Db, input: { id: string; actor: string }): KnowledgeRun {
  const id = validateRunId(input.id);
  const actor = input.actor.trim().slice(0, 80);
  if (!actor) throw new ValidationError('Run actor cannot be empty');
  const existing = readKnowledgeRun(db, id);
  if (existing) {
    if (existing.actor !== actor) {
      throw new ValidationError('Run ID is already claimed by another actor');
    }
    return existing;
  }
  db.prepare(`INSERT INTO knowledge_run (id, actor, status, started_at) VALUES (?, ?, 'running', ?)`).run(
    id,
    actor,
    nowIso(),
  );
  return readKnowledgeRun(db, id)!;
}

export function finishKnowledgeRun(
  db: Db,
  input: { id: string; status: Exclude<KnowledgeRunStatus, 'running'>; summary?: string },
): KnowledgeRun {
  const id = validateRunId(input.id);
  if (!['succeeded', 'partial', 'failed'].includes(input.status)) {
    throw new ValidationError('Invalid knowledge run status');
  }
  const existing = readKnowledgeRun(db, id);
  if (!existing) throw new ValidationError('Knowledge run not found; call startKnowledgeRun first');
  const summary = input.summary ? redactText(input.summary).trim().slice(0, 1000) || null : null;
  if (existing.status !== 'running') {
    if (existing.status === input.status && existing.summary === summary) return existing;
    throw new ValidationError('Knowledge run already finished');
  }
  db.prepare(
    `UPDATE knowledge_run SET status = ?, finished_at = ?, summary = ?
      WHERE id = ? AND status = 'running'`,
  ).run(input.status, nowIso(), summary, id);
  return readKnowledgeRun(db, id)!;
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * ratio));
  return Number((sorted[index] ?? 0).toFixed(1));
}

export interface KnowledgeMetrics {
  window: { days: number; since: string };
  queries: {
    total: number;
    empty: number;
    emptyRate: number;
    p50: number;
    p95: number;
    mocked: number;
    topQueries: Array<{ query: string; count: number; empty: number }>;
    topEmpty: Array<{ query: string; count: number }>;
  };
  topics: {
    total: number;
    compiled: number;
    stale: number;
    verified: number;
    conflicted: number;
    unverified: number;
    zeroCodeRefs: number;
    feedbackUp: number;
    feedbackDown: number;
    hit: number;
    neverHit: number;
    topHit: Array<{ topicId: number; title: string; hits: number }>;
  };
  compile: {
    attempts: number;
    failed: number;
    failureRate: number;
    byReason: Array<{ reason: string; count: number }>;
    recentFailures: Array<{ topicId: number; error: string; at: string }>;
  };
  usage: {
    sourceReads: number;
    topicReads: number;
    citedSources: number;
    itemEvidenceLinks: number;
  };
  runs: KnowledgeRun[];
  byProject: Array<{ projectKey: string; queries: number; emptyRate: number }>;
}

const KNOWLEDGE_TOPICS_CACHE_TTL_MS = 15_000;
const knowledgeTopicsCache = new WeakMap<
  Db,
  { watermark: string; atMs: number; topics: ReturnType<typeof listTopics> }
>();

function listAllTopicsCached(db: Db): ReturnType<typeof listTopics> {
  const isTest = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  const watermarkRow = db
    .prepare<{ w: string }>(
      `SELECT COALESCE((SELECT MAX(updated_at) FROM knowledge_topic), '') || '|' ||
              COALESCE((SELECT COUNT(*) FROM knowledge_topic), 0) || '|' ||
              COALESCE((SELECT MAX(observed_at) FROM source), '') AS w`,
    )
    .get();
  const watermark = watermarkRow?.w ?? '';
  const now = Date.now();
  if (!isTest) {
    const cached = knowledgeTopicsCache.get(db);
    if (
      cached &&
      cached.watermark === watermark &&
      now - cached.atMs < KNOWLEDGE_TOPICS_CACHE_TTL_MS
    ) {
      return cached.topics;
    }
  }
  const projectKeys = db
    .prepare<{ key: string }>(
      `SELECT DISTINCT p.project_key AS key FROM knowledge_topic t JOIN project p ON p.id = t.project_id`,
    )
    .all();
  const topics = projectKeys.flatMap((row) => listTopics(db, row.key));
  if (!isTest) {
    knowledgeTopicsCache.set(db, { watermark, atMs: now, topics });
  }
  return topics;
}

export function knowledgeMetrics(
  db: Db,
  options: { days?: number; now?: Date } = {},
): KnowledgeMetrics {
  const days = Math.min(Math.max(options.days ?? 7, 1), 90);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

  const queries = db
    .prepare<{ query: string; empty: number; duration_ms: number; actor: string }>(
      'SELECT query, empty, duration_ms, actor FROM knowledge_query WHERE created_at >= ?',
    )
    .all(since);
  const durations = queries.map((row) => row.duration_ms);
  const empty = queries.filter((row) => row.empty === 1).length;
  const topQueries = db
    .prepare<{ query: string; count: number; empty: number }>(
      `SELECT query, COUNT(*) AS count, SUM(empty) AS empty FROM knowledge_query
        WHERE created_at >= ? GROUP BY query ORDER BY count DESC, query LIMIT 10`,
    )
    .all(since);
  const topEmpty = db
    .prepare<{ query: string; count: number }>(
      `SELECT query, COUNT(*) AS count FROM knowledge_query
        WHERE created_at >= ? AND empty = 1 GROUP BY query ORDER BY count DESC, query LIMIT 10`,
    )
    .all(since);

  const topics = listAllTopicsCached(db);
  const hitRows = db
    .prepare<{ topicId: number; hits: number }>(
      `SELECT top_topic_id AS topicId, COUNT(*) AS hits FROM knowledge_query
        WHERE created_at >= ? AND top_topic_id IS NOT NULL GROUP BY top_topic_id ORDER BY hits DESC LIMIT 10`,
    )
    .all(since);
  const hitCount = Number(
    db
      .prepare<{ count: number }>(
        `SELECT COUNT(DISTINCT top_topic_id) AS count FROM knowledge_query
          WHERE created_at >= ? AND top_topic_id IS NOT NULL`,
      )
      .get(since)?.count ?? 0,
  );
  const feedback = db
    .prepare<{ up: number; down: number }>(
      `SELECT COALESCE(SUM(CASE WHEN helpful = 1 THEN 1 ELSE 0 END), 0) AS up,
              COALESCE(SUM(CASE WHEN helpful = 0 THEN 1 ELSE 0 END), 0) AS down
         FROM knowledge_topic_feedback WHERE created_at >= ?`,
    )
    .get(since);

  const attempts = db
    .prepare<{ topic_id: number; ok: number; error: string | null; created_at: string }>(
      'SELECT topic_id, ok, error, created_at FROM knowledge_compile_attempt WHERE created_at >= ? ORDER BY id DESC',
    )
    .all(since);
  const failed = attempts.filter((row) => row.ok === 0);
  const reasons = new Map<string, number>();
  for (const row of failed) {
    const reason = (row.error ?? 'unknown').slice(0, 40);
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }

  const byProject = db
    .prepare<{ project_key: string; queries: number; empty: number }>(
      `SELECT project_key, COUNT(*) AS queries, SUM(empty) AS empty FROM knowledge_query
        WHERE created_at >= ? AND project_key IS NOT NULL GROUP BY project_key ORDER BY queries DESC LIMIT 10`,
    )
    .all(since);
  const reads = db
    .prepare<{ kind: string; count: number }>(
      `SELECT kind, COUNT(*) AS count FROM knowledge_read WHERE created_at >= ? GROUP BY kind`,
    )
    .all(since);
  const evidence = db
    .prepare<{ links: number; sources: number }>(
      `SELECT COUNT(*) AS links, COUNT(DISTINCT source_id) AS sources
         FROM item_evidence WHERE created_at >= ? AND source_id IS NOT NULL`,
    )
    .get(since) ?? { links: 0, sources: 0 };
  const runs = db
    .prepare<KnowledgeRun>(
      `SELECT id, actor, status, started_at AS startedAt, finished_at AS finishedAt, summary
         FROM knowledge_run WHERE started_at >= ? ORDER BY started_at DESC LIMIT 10`,
    )
    .all(since);

  return {
    window: { days, since },
    queries: {
      total: queries.length,
      empty,
      emptyRate: queries.length === 0 ? 0 : Number((empty / queries.length).toFixed(3)),
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      mocked: queries.filter((row) => row.actor.includes('test')).length,
      topQueries,
      topEmpty,
    },
    topics: {
      total: topics.length,
      compiled: topics.filter((row) => row.summary !== null).length,
      stale: topics.filter((row) => row.summaryStale).length,
      verified: topics.filter((row) => row.summary !== null && row.verification === 'verified').length,
      conflicted: topics.filter((row) => row.summary !== null && row.verification === 'conflicted').length,
      unverified: topics.filter((row) => row.summary !== null && row.verification === 'unverified').length,
      zeroCodeRefs: topics.filter((row) => row.summary !== null && row.codeRefs === 0).length,
      feedbackUp: feedback?.up ?? 0,
      feedbackDown: feedback?.down ?? 0,
      hit: hitCount,
      neverHit: Math.max(0, topics.length - hitCount),
      topHit: hitRows.map((row) => ({
        topicId: row.topicId,
        title: topics.find((topic) => topic.id === row.topicId)?.title ?? `#${row.topicId}`,
        hits: row.hits,
      })),
    },
    compile: {
      attempts: attempts.length,
      failed: failed.length,
      failureRate: attempts.length === 0 ? 0 : Number((failed.length / attempts.length).toFixed(3)),
      byReason: [...reasons.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([reason, count]) => ({ reason, count })),
      recentFailures: failed
        .slice(0, 5)
        .map((row) => ({ topicId: row.topic_id, error: row.error ?? '', at: row.created_at })),
    },
    usage: {
      sourceReads: reads.find((row) => row.kind === 'source')?.count ?? 0,
      topicReads: reads.find((row) => row.kind === 'topic')?.count ?? 0,
      citedSources: evidence.sources,
      itemEvidenceLinks: evidence.links,
    },
    runs,
    byProject: byProject.map((row) => ({
      projectKey: row.project_key,
      queries: row.queries,
      emptyRate: row.queries === 0 ? 0 : Number((row.empty / row.queries).toFixed(3)),
    })),
  };
}
