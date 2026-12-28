import { createHash, randomUUID } from 'node:crypto';

import type { Db } from '../db/index.js';
import { assertSafeForLlm, type LlmMessage, type LlmTransport } from '../indexer/summarize.js';
import { TokenBudgetExceededError } from './aiProvider.js';
import { canonicalDocSources } from './checkouts.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';
import { requireProject } from './projects.js';

export const DOC_DIGEST_PROMPT_VERSION = 'doc-digest-v1';

const BATCH_MAX_CHARS = 5_000;
const BATCH_MAX_CHUNKS = 10;

export interface DigestChunk {
  id: number;
  ordinal: number;
  heading: string;
  body: string;
}

export interface DigestBatch {
  index: number;
  ordinals: number[];
  chars: number;
  messages: LlmMessage[];
}

export interface DocDigestPlan {
  sourceId: number;
  projectKey: string | null;
  path: string;
  sourceVersion: string;
  chunkDigest: string;
  chunkCount: number;
  batches: DigestBatch[];
  reduceMessages: LlmMessage[] | null;
  promptVersion: string;
  promptDigest: string;
}

export type DigestState = 'pending' | 'running' | 'succeeded' | 'failed';

export interface DocDigestJob {
  id: number;
  sourceId: number;
  sourceVersion: string;
  chunkDigest: string;
  state: DigestState;
  summary: string | null;
  promptVersion: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  error: string | null;
}

interface SourceRow {
  id: number;
  project_id: number | null;
  project_key: string | null;
  path: string | null;
  state: string;
  source_version: string | null;
}

interface ChunkRow {
  id: number;
  ordinal: number;
  heading: string;
  body: string;
}

export function chunkFingerprint(heading: string, body: string): string {
  return createHash('sha256').update(`${heading}\n${body}`).digest('hex').slice(0, 32);
}

export function chunksFingerprint(
  chunks: Array<{ ordinal: number; heading: string; body: string }>,
): string {
  const hash = createHash('sha256');
  for (const chunk of chunks) {
    hash.update(`${chunk.ordinal}\u0000${chunk.heading}\u0000${chunk.body}\u0000`);
  }
  return hash.digest('hex');
}

function readSource(db: Db, sourceId: number): SourceRow {
  const row = db
    .prepare<SourceRow>(
      `SELECT s.id, s.project_id, p.project_key, s.path, s.state, s.source_version
         FROM source s LEFT JOIN project p ON p.id = s.project_id
        WHERE s.id = ? AND s.kind = 'doc'`,
    )
    .get(sourceId);
  if (!row) throw new Error(`Doc source #${sourceId} does not exist`);
  if (row.state !== 'available') {
    throw new Error(`Doc source #${sourceId} is ${row.state}; skipping digest`);
  }
  if (!row.source_version) throw new Error(`Doc source #${sourceId} missing source_version`);
  if (!row.path) throw new Error(`Doc source #${sourceId} missing path`);
  return row;
}

function readChunks(db: Db, sourceId: number): ChunkRow[] {
  return db
    .prepare<ChunkRow>(
      'SELECT id, ordinal, heading, body FROM doc_chunk WHERE source_id = ? ORDER BY ordinal',
    )
    .all(sourceId);
}

const SYSTEM_PROMPT = [
  'You are an engineering documentation digest generator for NavMark.',
  'Input consists of redacted, code-stripped documentation sections labeled [c<ordinal>].',
  'Write 3-8 concise bullet points starting with citations like "- [c1] ...".',
  'Include only explicit facts, constraints, architectural decisions, and known pitfalls.',
  'Distinguish proposals/historical notes from current behavior; never output fenced code blocks.',
].join('\n');

function batchMessages(
  source: SourceRow,
  chunks: ChunkRow[],
  index: number,
  total: number,
): LlmMessage[] {
  const lines = chunks.map((chunk) => `[c${chunk.ordinal}] ${chunk.heading}\n${chunk.body}`);
  const content = [
    `Project: ${source.project_key ?? '(unlinked)'}`,
    `Path: ${source.path}`,
    `Version: ${source.source_version}`,
    total > 1 ? `Batch ${index + 1}/${total}: summarize this batch only.` : null,
    '',
    ...lines,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
  assertSafeForLlm(content, `doc #${source.id} batch ${index + 1}`);
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content },
  ];
}

export function buildDocDigestPlan(db: Db, sourceId: number): DocDigestPlan {
  const source = readSource(db, sourceId);
  const chunks = readChunks(db, sourceId);
  if (chunks.length === 0) {
    throw new Error(`Doc #${sourceId} has no indexed chunks; run 'navmark sync' first`);
  }

  const groups: ChunkRow[][] = [];
  let current: ChunkRow[] = [];
  let chars = 0;
  for (const chunk of chunks) {
    const size = chunk.heading.length + chunk.body.length;
    const overflow =
      current.length >= BATCH_MAX_CHUNKS || (current.length > 0 && chars + size > BATCH_MAX_CHARS);
    if (overflow) {
      groups.push(current);
      current = [];
      chars = 0;
    }
    current.push(chunk);
    chars += size;
  }
  if (current.length > 0) groups.push(current);

  const batches: DigestBatch[] = groups.map((group, index) => ({
    index,
    ordinals: group.map((chunk) => chunk.ordinal),
    chars: group.reduce((sum, chunk) => sum + chunk.heading.length + chunk.body.length, 0),
    messages: batchMessages(source, group, index, groups.length),
  }));

  const reduceMessages: LlmMessage[] | null =
    batches.length > 1
      ? [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              `Project: ${source.project_key ?? '(unlinked)'}`,
              `Path: ${source.path}`,
              'Combine the batch bullet points below into 5-10 consolidated points preserving [c<ordinal>] citations.',
            ].join('\n'),
          },
        ]
      : null;

  return {
    sourceId,
    projectKey: source.project_key,
    path: source.path ?? '',
    sourceVersion: source.source_version ?? '',
    chunkDigest: chunksFingerprint(chunks),
    chunkCount: chunks.length,
    batches,
    reduceMessages,
    promptVersion: DOC_DIGEST_PROMPT_VERSION,
    promptDigest: createHash('sha256')
      .update(
        [
          ...batches.flatMap((batch) =>
            batch.messages.map((message) => `${message.role}\n${message.content}`),
          ),
          ...(reduceMessages ?? []).map((message) => `${message.role}\n${message.content}`),
        ].join('\n\u0000\n'),
      )
      .digest('hex'),
  };
}

export function buildDocDigestReduceMessages(plan: DocDigestPlan, notes: string[]): LlmMessage[] {
  if (!plan.reduceMessages) return [];
  const content = `${plan.reduceMessages[1]?.content ?? ''}\n\n${notes
    .map((note, index) => `## Batch ${index + 1}\n${note}`)
    .join('\n\n')}`;
  assertSafeForLlm(content, `doc #${plan.sourceId} reduce`);
  return [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content }];
}

interface DigestJobRow {
  id: number;
  source_id: number;
  source_version: string;
  chunk_digest: string;
  state: DigestState;
  summary: string | null;
  prompt_version: string | null;
  generated_by: string | null;
  generated_at: string | null;
  error: string | null;
  attempt_token: string | null;
}

function mapJob(row: DigestJobRow): DocDigestJob {
  return {
    id: row.id,
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    chunkDigest: row.chunk_digest,
    state: row.state,
    summary: row.summary,
    promptVersion: row.prompt_version,
    generatedBy: row.generated_by,
    generatedAt: row.generated_at,
    error: row.error,
  };
}

export function queueDocDigests(
  db: Db,
  options: { projectKey?: string; projectKeys?: readonly string[]; limit?: number } = {},
): number {
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 2000);
  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  let projects: Array<{ id: number }>;
  if (project) {
    projects = [{ id: project.id }];
  } else if (options.projectKeys) {
    if (options.projectKeys.length === 0) return 0;
    const placeholders = options.projectKeys.map(() => '?').join(', ');
    projects = db
      .prepare<{ id: number }>(
        `SELECT id FROM project WHERE archived = 0 AND project_key IN (${placeholders})`,
      )
      .all(...options.projectKeys);
  } else {
    projects = db.prepare<{ id: number }>('SELECT id FROM project WHERE archived = 0').all();
  }
  const rows = projects
    .flatMap((entry) => canonicalDocSources(db, entry.id, { requireBody: true }))
    .sort((left, right) => left.id - right.id);

  const exists = db.prepare<Pick<DigestJobRow, 'id' | 'state' | 'source_version'>>(
    'SELECT id, state, source_version FROM doc_digest WHERE source_id = ? AND chunk_digest = ? LIMIT 1',
  );
  const refreshVersion = db.prepare(
    `UPDATE doc_digest SET source_version = ? WHERE id = ? AND state IN ('pending', 'failed')`,
  );
  const insert = db.prepare(
    `INSERT INTO doc_digest (source_id, source_version, chunk_digest, state, created_at)
     VALUES (?, ?, ?, 'pending', ?)`,
  );
  const now = nowIso();
  let created = 0;
  const tx = db.transaction(() => {
    for (const row of rows) {
      if (created >= limit) break;
      const chunks = readChunks(db, row.id);
      if (chunks.length === 0) continue;
      const digest = chunksFingerprint(chunks);
      const existing = exists.get(row.id, digest);
      if (existing) {
        if (existing.source_version !== row.source_version) {
          refreshVersion.run(row.source_version ?? '', existing.id);
        }
        continue;
      }
      insert.run(row.id, row.source_version ?? '', digest, now);
      created += 1;
    }
  });
  tx();
  return created;
}

export function listDocDigests(
  db: Db,
  options: { projectKey?: string; state?: DigestState | 'all'; limit?: number } = {},
): DocDigestJob[] {
  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  const state = options.state ?? 'all';
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const rows = db
    .prepare<DigestJobRow>(
      `SELECT d.* FROM doc_digest d
         JOIN source s ON s.id = d.source_id
        WHERE 1 = 1
          ${project ? 'AND s.project_id = ?' : ''}
          ${state === 'all' ? '' : 'AND d.state = ?'}
        ORDER BY d.id DESC LIMIT ?`,
    )
    .all(...(project ? [project.id] : []), ...(state === 'all' ? [] : [state]), limit);
  return rows.map(mapJob);
}

export interface DocDigestQueueItem {
  jobId: number;
  sourceId: number;
  projectKey: string | null;
  path: string;
  sourceVersion: string;
  chunkDigest: string;
  batchCount: number;
  batches: Array<Pick<DigestBatch, 'index' | 'ordinals' | 'chars'> & { messages?: LlmMessage[] }>;
  reduceMessages?: LlmMessage[];
  error?: string;
}

export function listDocDigestQueue(
  db: Db,
  options: {
    projectKey?: string;
    limit?: number;
    includeMessages?: boolean;
    afterId?: number;
    retryFailed?: boolean;
  } = {},
): DocDigestQueueItem[] {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const project = options.projectKey ? requireProject(db, options.projectKey) : null;
  const projects = project
    ? [{ id: project.id }]
    : db.prepare<{ id: number }>('SELECT id FROM project').all();
  const canonicalIds = new Set(
    projects.flatMap((entry) =>
      canonicalDocSources(db, entry.id, { requireBody: true, requireChunks: true }).map(
        (source) => source.id,
      ),
    ),
  );
  const jobs = db
    .prepare<DigestJobRow>(
      `SELECT d.* FROM doc_digest d
         JOIN source s ON s.id = d.source_id
        WHERE d.state IN (${options.retryFailed ? "'pending', 'failed'" : "'pending'"})
          AND s.state = 'available' AND s.source_version = d.source_version
          AND d.id > ? ${project ? 'AND s.project_id = ?' : ''}
        ORDER BY d.id`,
    )
    .all(options.afterId ?? 0, ...(project ? [project.id] : []));

  const items: DocDigestQueueItem[] = [];
  for (const job of jobs) {
    if (!canonicalIds.has(job.source_id)) continue;
    if (chunksFingerprint(readChunks(db, job.source_id)) !== job.chunk_digest) continue;
    try {
      const plan = buildDocDigestPlan(db, job.source_id);
      items.push({
        jobId: job.id,
        sourceId: job.source_id,
        projectKey: plan.projectKey,
        path: plan.path,
        sourceVersion: job.source_version,
        chunkDigest: job.chunk_digest,
        batchCount: plan.batches.length,
        batches: plan.batches.map((batch) => ({
          index: batch.index,
          ordinals: batch.ordinals,
          chars: batch.chars,
          ...(options.includeMessages ? { messages: batch.messages } : {}),
        })),
        ...(options.includeMessages && plan.reduceMessages
          ? { reduceMessages: plan.reduceMessages }
          : {}),
      });
    } catch (error) {
      items.push({
        jobId: job.id,
        sourceId: job.source_id,
        projectKey: null,
        path: '',
        sourceVersion: job.source_version,
        chunkDigest: job.chunk_digest,
        batchCount: 0,
        batches: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (items.length >= limit) break;
  }
  return items;
}

function failJob(db: Db, jobId: number, message: string): void {
  db.prepare(`UPDATE doc_digest SET state = 'failed', attempt_token = NULL, error = ? WHERE id = ?`).run(
    redactText(message).slice(0, 500),
    jobId,
  );
}

export function recordDocDigestText(
  db: Db,
  jobId: number,
  text: string,
  options: { generatedBy?: string; attemptToken?: string; assertFence?: () => void } = {},
): { ok: boolean; skipped: boolean; job?: DocDigestJob; error?: string } {
  const row = db.prepare<DigestJobRow>('SELECT * FROM doc_digest WHERE id = ?').get(jobId);
  if (!row) return { ok: false, skipped: false, error: `Doc digest job #${jobId} does not exist` };
  if (
    options.attemptToken &&
    (row.state !== 'running' || row.attempt_token !== options.attemptToken)
  ) {
    return { ok: false, skipped: true, error: 'Superseded by newer digest attempt' };
  }
  if (row.state === 'succeeded') return { ok: true, skipped: true, job: mapJob(row) };
  if (row.state === 'running' && row.attempt_token && !options.attemptToken) {
    return { ok: false, skipped: true, error: 'Doc digest job is currently running' };
  }

  const body = redactText(text).trim();
  if (!body) return { ok: false, skipped: false, error: 'Digest text is empty' };
  try {
    assertSafeForLlm(body, 'doc digest output');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failJob(db, jobId, message);
    return { ok: false, skipped: false, error: message };
  }

  let plan: DocDigestPlan;
  try {
    plan = buildDocDigestPlan(db, row.source_id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failJob(db, jobId, message);
    return { ok: false, skipped: false, error: message };
  }
  if (plan.chunkDigest !== row.chunk_digest || plan.sourceVersion !== row.source_version) {
    const message = 'Source or chunks changed; invalidating stale digest';
    failJob(db, jobId, message);
    return { ok: false, skipped: false, error: message };
  }

  const write = db.transaction((): { ok: true } | { stale: string } => {
    options.assertFence?.();
    const current = db
      .prepare<{ state: string; attempt_token: string | null }>(
        'SELECT state, attempt_token FROM doc_digest WHERE id = ?',
      )
      .get(jobId);
    if (options.attemptToken) {
      if (current?.state !== 'running' || current.attempt_token !== options.attemptToken) {
        return { stale: 'Superseded by newer digest attempt' };
      }
    } else if (current?.state === 'succeeded') {
      return { stale: 'Digest job already succeeded' };
    }
    const changed = db
      .prepare(
        `UPDATE doc_digest
            SET state = 'succeeded', attempt_token = NULL, summary = ?, prompt_digest = ?, prompt_version = ?,
                generated_by = ?, generated_at = ?, error = NULL
          WHERE id = ?${options.attemptToken ? " AND state = 'running' AND attempt_token = ?" : ''}`,
      )
      .run(
        body,
        plan.promptDigest,
        DOC_DIGEST_PROMPT_VERSION,
        options.generatedBy ?? 'ai:cli',
        nowIso(),
        jobId,
        ...(options.attemptToken ? [options.attemptToken] : []),
      );
    if (changed.changes !== 1) return { stale: 'Digest job state changed concurrently' };
    return { ok: true };
  });
  const result = write();
  if ('stale' in result) return { ok: false, skipped: true, error: result.stale };
  const updated = db.prepare<DigestJobRow>('SELECT * FROM doc_digest WHERE id = ?').get(jobId)!;
  return { ok: true, skipped: false, job: mapJob(updated) };
}

export interface DocDigestRunReport {
  attempted: number;
  succeeded: number;
  failed: number;
  results: Array<{ jobId: number; sourceId: number; ok: boolean; skipped?: boolean; error?: string }>;
}

export function recoverRunningDocDigests(
  db: Db,
  now = Date.now(),
  staleAfterMs = 2 * 60 * 60_000,
): number {
  const cutoff = new Date(now - staleAfterMs).toISOString();
  return db
    .prepare(
      `UPDATE doc_digest SET state = 'pending', attempt_token = NULL, error = 'Interrupted run auto-recovered'
        WHERE state = 'running' AND (started_at IS NULL OR started_at < ?)`,
    )
    .run(cutoff).changes;
}

export async function runDocDigests(
  db: Db,
  options: {
    transport: LlmTransport;
    limit?: number;
    model?: string;
    jobIds?: number[];
    retryFailed?: boolean;
    afterId?: number;
    assertFence?: () => void;
  },
): Promise<DocDigestRunReport> {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 100);
  const afterId = options.afterId ?? 0;
  const jobIds = options.jobIds?.filter((id) => Number.isInteger(id) && id > 0) ?? [];
  const states = options.retryFailed ? "('pending','failed')" : "('pending')";
  const jobs =
    jobIds.length > 0
      ? db
          .prepare<DigestJobRow>(
            `SELECT * FROM doc_digest WHERE id IN (${jobIds.map(() => '?').join(',')}) AND state IN ${states} AND id > ? ORDER BY id LIMIT ?`,
          )
          .all(...jobIds, afterId, limit)
      : db
          .prepare<DigestJobRow>(
            `SELECT * FROM doc_digest WHERE state IN ${states} AND id > ? ORDER BY id LIMIT ?`,
          )
          .all(afterId, limit);
  const report: DocDigestRunReport = { attempted: 0, succeeded: 0, failed: 0, results: [] };

  for (const job of jobs) {
    report.attempted += 1;
    let plan: DocDigestPlan;
    try {
      plan = buildDocDigestPlan(db, job.source_id);
      if (plan.chunkDigest !== job.chunk_digest || plan.sourceVersion !== job.source_version) {
        throw new Error('Source or chunks changed');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failJob(db, job.id, message);
      report.failed += 1;
      report.results.push({
        jobId: job.id,
        sourceId: job.source_id,
        ok: false,
        skipped: true,
        error: message,
      });
      continue;
    }

    let attemptToken: string | undefined;
    try {
      attemptToken = randomUUID();
      db.prepare(
        `UPDATE doc_digest SET state = 'running', started_at = ?, attempt_token = ?, error = NULL WHERE id = ?`,
      ).run(nowIso(), attemptToken, job.id);
      const notes: string[] = [];
      for (const batch of plan.batches) {
        const response = await options.transport({
          model: options.model ?? '',
          messages: batch.messages,
          maxTokens: 4_096,
        });
        notes.push(response.text);
      }
      const finalText =
        plan.batches.length === 1
          ? (notes[0] ?? '')
          : (
              await options.transport({
                model: options.model ?? '',
                messages: buildDocDigestReduceMessages(plan, notes),
                maxTokens: 4_096,
              })
            ).text;
      const result = recordDocDigestText(db, job.id, finalText, {
        generatedBy: `ai:${options.model || 'remote'}`,
        attemptToken,
        ...(options.assertFence ? { assertFence: options.assertFence } : {}),
      });
      if (result.ok) {
        report.succeeded += 1;
        report.results.push({ jobId: job.id, sourceId: job.source_id, ok: true });
      } else {
        report.failed += 1;
        report.results.push({
          jobId: job.id,
          sourceId: job.source_id,
          ok: false,
          ...(result.skipped ? { skipped: true } : {}),
          ...(result.error ? { error: result.error } : {}),
        });
      }
    } catch (error) {
      if (error instanceof TokenBudgetExceededError) {
        db.prepare(
          `UPDATE doc_digest SET state = 'pending', started_at = NULL, attempt_token = NULL WHERE id = ? AND attempt_token = ?`,
        ).run(job.id, attemptToken ?? '');
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      failJob(db, job.id, message);
      report.failed += 1;
      report.results.push({ jobId: job.id, sourceId: job.source_id, ok: false, error: message });
    }
  }
  return report;
}

export function latestDocDigest(db: Db, sourceId: number): DocDigestJob | null {
  const row = db
    .prepare<DigestJobRow>(
      `SELECT d.* FROM doc_digest d
        WHERE d.source_id = ? AND d.state = 'succeeded' AND d.summary IS NOT NULL
        ORDER BY d.generated_at DESC, d.id DESC LIMIT 1`,
    )
    .get(sourceId);
  return row ? mapJob(row) : null;
}
