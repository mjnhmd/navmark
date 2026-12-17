/**
 * Whitelist-only source summary job queue & standard OpenAI-compatible transport.
 *
 * Three hard invariants:
 * 1. Outbound whitelist only (`kind`, `projectKey`, `path`, `commitSha`, `commitSubject`, `excerpt`)
 *    plus `assertSafeForLlm` blocking any fenced code blocks, git diffs, or credentials.
 * 2. Generated summaries never overwrite `source.excerpt`.
 * 3. Optimistic `source_version` + `attempt_token` fencing prevents stale overwrites.
 */

import { createHash, randomUUID } from 'node:crypto';

import type { Db } from '../db/index.js';
import { AppError } from '../domain/errors.js';
import { nowIso } from '../domain/ids.js';
import { containsCredential, redactText } from '../domain/projectKey.js';

export const SUMMARY_WHITELIST_FIELDS = [
  'kind',
  'projectKey',
  'path',
  'commitSha',
  'commitSubject',
  'excerpt',
] as const;

export type SummaryField = (typeof SUMMARY_WHITELIST_FIELDS)[number];

export interface SummarySourceFields {
  kind: string;
  projectKey: string | null;
  path: string | null;
  commitSha: string | null;
  commitSubject: string | null;
  excerpt: string;
}

export interface LlmMessage {
  role: 'system' | 'user';
  content: string;
}

export interface LlmRequest {
  model: string;
  messages: LlmMessage[];
  maxTokens?: number;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimated: boolean;
}

export interface LlmResponse {
  text: string;
  model?: string;
  usage?: LlmUsage;
}

export type LlmTransport = (request: LlmRequest) => Promise<LlmResponse>;

export interface SummaryPayload {
  sourceId: number;
  sourceVersion: string;
  fields: SummarySourceFields;
  digest: string;
  messages: LlmMessage[];
}

export interface SummaryJob {
  id: number;
  sourceId: number | null;
  sourceVersion: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed';
  summary: string | null;
  promptDigest: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  error: string | null;
}

export class UnsafeSummaryInputError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Unsafe summary input rejected: ${reason}`);
    this.name = 'UnsafeSummaryInputError';
    this.reason = reason;
  }
}

const FORBIDDEN: Array<{ reason: string; pattern: RegExp }> = [
  { reason: 'contains git diff header (diff --git)', pattern: /^diff --git /m },
  { reason: 'contains diff hunk header (@@)', pattern: /^@@ -\d+(?:,\d+)? \+\d+/m },
  { reason: 'contains diff file header (+++ b/)', pattern: /^\+\+\+ b\//m },
  { reason: 'contains fenced code block', pattern: /```/ },
  {
    reason: 'contains suspected credential',
    pattern:
      /glpat-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|oauth2:[^@\s]+@|\/\/[^/\s:@]+:[^@\s]+@/,
  },
];

export function assertSafeForLlm(text: string, where = 'summary input'): void {
  if (containsCredential(text)) {
    throw new UnsafeSummaryInputError(`${where} contains suspected credential`);
  }
  for (const rule of FORBIDDEN) {
    if (rule.pattern.test(text)) {
      throw new UnsafeSummaryInputError(`${where} ${rule.reason}`);
    }
  }
}

interface SourceRow {
  id: number;
  kind: string;
  project_key: string | null;
  path: string | null;
  commit_sha: string | null;
  excerpt: string | null;
  source_version: string | null;
  state: string;
}

function readSource(db: Db, sourceId: number): SourceRow {
  const row = db
    .prepare<SourceRow>(
      `SELECT s.id, s.kind, s.path, s.commit_sha, s.excerpt, s.source_version, s.state,
              p.project_key
         FROM source s
         LEFT JOIN project p ON p.id = s.project_id
        WHERE s.id = ?`,
    )
    .get(sourceId);
  if (!row) throw new Error(`Source #${sourceId} does not exist`);
  if (row.state !== 'available') {
    throw new Error(`Source #${sourceId} state is ${row.state}; skipping summary`);
  }
  if (!row.source_version) throw new Error(`Source #${sourceId} is missing source_version`);
  return row;
}

function splitFields(
  kind: string,
  excerpt: string | null,
): { commitSubject: string | null; excerpt: string } {
  const text = redactText(excerpt ?? '').trim();
  if (kind === 'commit') return { commitSubject: text, excerpt: '' };
  return { commitSubject: null, excerpt: text };
}

const SYSTEM_PROMPT = [
  'You are a concise engineering repository summarizer for NavMark.',
  'You receive a redacted, code-stripped documentation excerpt or a commit subject.',
  'Write 1-3 plain sentences explaining what this material covers and why it matters to active work.',
  'Never invent facts absent from the input; if insufficient, state "Insufficient material".',
  'Output plain summary prose only — no headings, no bullet lists, no code blocks.',
].join('\n');

export function buildSummaryPayload(db: Db, sourceId: number): SummaryPayload {
  const row = readSource(db, sourceId);
  const { commitSubject, excerpt } = splitFields(row.kind, row.excerpt);
  const fields: SummarySourceFields = {
    kind: row.kind,
    projectKey: row.project_key,
    path: row.path,
    commitSha: row.commit_sha,
    commitSubject,
    excerpt,
  };
  const userContent = [
    `Kind: ${fields.kind}`,
    `Project: ${fields.projectKey ?? '(unlinked)'}`,
    fields.path ? `Path: ${fields.path}` : null,
    fields.commitSha ? `Commit: ${fields.commitSha}` : null,
    fields.commitSubject ? `Subject: ${fields.commitSubject}` : null,
    fields.excerpt ? `Excerpt:\n${fields.excerpt}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');

  assertSafeForLlm(userContent, `source #${sourceId}`);
  for (const value of Object.values(fields)) {
    if (typeof value === 'string') assertSafeForLlm(value, `source #${sourceId} field`);
  }

  const canonical = JSON.stringify(
    SUMMARY_WHITELIST_FIELDS.map((field) => [field, fields[field]] as const),
  );
  return {
    sourceId,
    sourceVersion: row.source_version ?? '',
    fields,
    digest: createHash('sha256').update(canonical).digest('hex'),
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
  };
}

export function previewSummary(db: Db, sourceId: number): {
  sourceVersion: string;
  digest: string;
  fields: SummarySourceFields;
  messages: LlmMessage[];
} {
  const payload = buildSummaryPayload(db, sourceId);
  return {
    sourceVersion: payload.sourceVersion,
    digest: payload.digest,
    fields: payload.fields,
    messages: payload.messages,
  };
}

export interface OpenAiCompatConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function llmConfigFromEnv(): { apiKey: string; baseUrl?: string; model?: string } | null {
  const apiKey = process.env.NAVMARK_LLM_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
  if (!apiKey) return null;
  const baseUrl = process.env.NAVMARK_LLM_BASE_URL ?? process.env.OPENAI_BASE_URL;
  const model = process.env.NAVMARK_LLM_MODEL ?? process.env.OPENAI_MODEL;
  return {
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
  };
}

const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

export function createOpenAiCompatTransport(config: OpenAiCompatConfig): LlmTransport {
  const baseUrl = (
    config.baseUrl ??
    process.env.NAVMARK_LLM_BASE_URL ??
    process.env.OPENAI_BASE_URL ??
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? 60_000;

  return async (request) => {
    const model =
      request.model ||
      config.model ||
      process.env.NAVMARK_LLM_MODEL ||
      process.env.OPENAI_MODEL ||
      DEFAULT_MODEL;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          ...(config.headers ?? {}),
        },
        body: JSON.stringify({
          model,
          messages: request.messages,
          max_tokens: request.maxTokens ?? 400,
          stream: false,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`LLM endpoint HTTP ${response.status}: ${redactText(body).slice(0, 200)}`);
      }
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content ?? '';
      if (!text.trim()) throw new Error('LLM endpoint returned empty summary');
      return { text: text.trim(), model };
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createStaticTransport(text: string): LlmTransport {
  return async () => ({ text, model: 'static' });
}

interface JobRow {
  id: number;
  source_id: number | null;
  source_version: string;
  state: SummaryJob['state'];
  summary: string | null;
  prompt_digest: string | null;
  generated_by: string | null;
  generated_at: string | null;
  error: string | null;
  attempt_token: string | null;
}

function mapJob(row: JobRow): SummaryJob {
  return {
    id: row.id,
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    state: row.state,
    summary: row.summary,
    promptDigest: row.prompt_digest,
    generatedBy: row.generated_by,
    generatedAt: row.generated_at,
    error: row.error,
  };
}

export function enqueueSummaryJobs(db: Db, options: { limit?: number } = {}): number {
  const limit = options.limit ?? 200;
  const rows = db
    .prepare<{ id: number; source_version: string }>(
      `SELECT s.id, s.source_version
         FROM source s
        WHERE s.state = 'available'
          AND s.source_version IS NOT NULL
          AND COALESCE(TRIM(s.excerpt), '') <> ''
          AND NOT EXISTS (
            SELECT 1 FROM summary_job j
             WHERE j.source_id = s.id AND j.source_version = s.source_version
          )
        ORDER BY s.id
        LIMIT ?`,
    )
    .all(limit);

  const insert = db.prepare(
    `INSERT INTO summary_job (source_id, source_version, state) VALUES (?, ?, 'pending')`,
  );
  let created = 0;
  const tx = db.transaction(() => {
    for (const row of rows) {
      insert.run(row.id, row.source_version);
      created += 1;
    }
  });
  tx();
  return created;
}

export function listSummaryJobs(
  db: Db,
  options: { state?: SummaryJob['state'] | 'all'; limit?: number } = {},
): SummaryJob[] {
  const state = options.state ?? 'all';
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const rows =
    state === 'all'
      ? db.prepare<JobRow>('SELECT * FROM summary_job ORDER BY id DESC LIMIT ?').all(limit)
      : db
          .prepare<JobRow>('SELECT * FROM summary_job WHERE state = ? ORDER BY id DESC LIMIT ?')
          .all(state, limit);
  return rows.map(mapJob);
}

export function latestSummary(db: Db, sourceId: number): SummaryJob | null {
  const row = db
    .prepare<JobRow>(
      `SELECT * FROM summary_job
        WHERE source_id = ? AND state = 'succeeded' AND summary IS NOT NULL
        ORDER BY generated_at DESC, id DESC
        LIMIT 1`,
    )
    .get(sourceId);
  return row ? mapJob(row) : null;
}

export interface SummaryRunReport {
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  results: Array<{
    jobId: number;
    sourceId: number | null;
    ok: boolean;
    skipped?: boolean;
    error?: string;
  }>;
}

export function recoverRunningSummaryJobs(
  db: Db,
  now = Date.now(),
  staleAfterMs = 2 * 60 * 60_000,
): number {
  const cutoff = new Date(now - staleAfterMs).toISOString();
  return db
    .prepare(
      `UPDATE summary_job SET state = 'pending', error = 'Interrupted execution auto-recovered'
        WHERE state = 'running' AND (started_at IS NULL OR started_at < ?)`,
    )
    .run(cutoff).changes;
}

export async function runSummaryJobs(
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
): Promise<SummaryRunReport> {
  const limit = options.limit ?? 20;
  const afterId = options.afterId ?? 0;
  const jobIds = options.jobIds?.filter((id) => Number.isInteger(id) && id > 0) ?? [];
  const states = options.retryFailed ? "('pending','failed')" : "('pending')";
  const pending =
    jobIds.length > 0
      ? db
          .prepare<JobRow>(
            `SELECT * FROM summary_job WHERE id IN (${jobIds.map(() => '?').join(',')}) AND state IN ${states} AND id > ? ORDER BY id LIMIT ?`,
          )
          .all(...jobIds, afterId, limit)
      : db
          .prepare<JobRow>(
            `SELECT * FROM summary_job WHERE state IN ${states} AND id > ? ORDER BY id LIMIT ?`,
          )
          .all(afterId, limit);
  const report: SummaryRunReport = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    results: [],
  };

  for (const job of pending) {
    report.attempted += 1;
    const result = await runSummaryJob(db, job.id, options);
    if (result.ok) {
      report.succeeded += 1;
    } else if (result.skipped) {
      report.skipped += 1;
    } else {
      report.failed += 1;
    }
    report.results.push({
      jobId: job.id,
      sourceId: job.source_id,
      ok: result.ok,
      ...(result.skipped ? { skipped: true } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
  }
  return report;
}

export interface SummaryJobResult {
  ok: boolean;
  skipped: boolean;
  job?: SummaryJob;
  error?: string;
}

export async function runSummaryJob(
  db: Db,
  jobId: number,
  options: { transport: LlmTransport; model?: string; assertFence?: () => void },
): Promise<SummaryJobResult> {
  const job = db.prepare<JobRow>('SELECT * FROM summary_job WHERE id = ?').get(jobId);
  if (!job) return { ok: false, skipped: false, error: `Summary job #${jobId} does not exist` };
  if (job.state === 'succeeded') return { ok: true, skipped: true, job: mapJob(job) };
  if (job.source_id === null) {
    if (job.state !== 'running') return failJob(db, job.id, 'Job has no bound source', true);
    return { ok: false, skipped: true, error: 'Job has no bound source' };
  }

  let payload: SummaryPayload;
  try {
    payload = buildSummaryPayload(db, job.source_id);
  } catch (error) {
    return failJob(db, job.id, errorMessage(error), false);
  }
  if (payload.sourceVersion !== job.source_version) {
    return failJob(db, job.id, 'Source version changed; invalidating stale job', false);
  }

  const attemptToken = randomUUID();
  db.prepare(
    `UPDATE summary_job SET state = 'running', started_at = ?, attempt_token = ?, error = NULL WHERE id = ?`,
  ).run(nowIso(), attemptToken, job.id);
  try {
    const response = await options.transport({
      model: options.model ?? '',
      messages: payload.messages,
      maxTokens: 4_096,
    });
    return finalizeSummary(
      db,
      job,
      payload,
      response.text,
      `ai:${response.model ?? options.model ?? 'unknown'}`,
      {
        attemptToken,
        ...(options.assertFence ? { assertFence: options.assertFence } : {}),
      },
    );
  } catch (error) {
    const current = db
      .prepare<{ state: string; attempt_token: string | null }>(
        'SELECT state, attempt_token FROM summary_job WHERE id = ?',
      )
      .get(job.id);
    if (error instanceof AppError && error.code === 'token_budget_exceeded') {
      if (current?.state === 'running' && current.attempt_token === attemptToken) {
        db.prepare(
          `UPDATE summary_job SET state = 'pending', started_at = NULL, attempt_token = NULL WHERE id = ?`,
        ).run(job.id);
      }
      throw error;
    }
    if (current?.state !== 'running' || current.attempt_token !== attemptToken) {
      return { ok: false, skipped: true, error: 'Stale attempt failed without overwriting newer attempt' };
    }
    return failJob(db, job.id, errorMessage(error), false);
  }
}

function finalizeSummary(
  db: Db,
  job: JobRow,
  payload: SummaryPayload,
  rawText: string,
  generatedBy: string,
  fence?: { attemptToken?: string; assertFence?: () => void },
): SummaryJobResult {
  const text = redactText(rawText).trim();
  if (!text) return failJob(db, job.id, 'Summary output is empty', false);
  try {
    assertSafeForLlm(text, 'summary output');
  } catch (error) {
    return failJob(db, job.id, errorMessage(error), false);
  }

  const write = db.transaction((): { ok: true } | { stale: string } => {
    fence?.assertFence?.();
    const currentJob = db
      .prepare<{ state: string; attempt_token: string | null }>(
        'SELECT state, attempt_token FROM summary_job WHERE id = ?',
      )
      .get(job.id);
    if (fence?.attemptToken) {
      if (currentJob?.state !== 'running' || currentJob.attempt_token !== fence.attemptToken) {
        return { stale: 'Superseded by newer summary attempt' };
      }
    } else if (currentJob?.state === 'succeeded') {
      return { stale: 'Summary job already succeeded' };
    }
    const current = db
      .prepare<{ source_version: string | null }>('SELECT source_version FROM source WHERE id = ?')
      .get(job.source_id);
    if (!current || current.source_version !== job.source_version) {
      return { stale: 'Source version changed during summary execution' };
    }
    const changed = db
      .prepare(
        `UPDATE summary_job
            SET state = 'succeeded', summary = ?, prompt_digest = ?,
                generated_by = ?, generated_at = ?, error = NULL
          WHERE id = ?${fence?.attemptToken ? " AND state = 'running' AND attempt_token = ?" : ''}`,
      )
      .run(
        text,
        payload.digest,
        generatedBy,
        nowIso(),
        job.id,
        ...(fence?.attemptToken ? [fence.attemptToken] : []),
      );
    if (changed.changes !== 1) return { stale: 'Summary job state changed concurrently' };
    return { ok: true };
  });
  const result = write();
  if ('stale' in result) return { ok: false, skipped: true, error: result.stale };

  const updated = db.prepare<JobRow>('SELECT * FROM summary_job WHERE id = ?').get(job.id)!;
  return { ok: true, skipped: false, job: mapJob(updated) };
}

export interface SummaryQueueItem {
  jobId: number;
  sourceId: number | null;
  sourceVersion: string;
  digest?: string;
  fields?: SummarySourceFields;
  messages?: LlmMessage[];
  error?: string;
}

export function listSummaryQueue(
  db: Db,
  options: { limit?: number; includeMessages?: boolean; afterId?: number; retryFailed?: boolean } = {},
): SummaryQueueItem[] {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 500);
  const rows = db
    .prepare<JobRow>(
      `SELECT j.* FROM summary_job j JOIN source s ON s.id = j.source_id
        WHERE j.state IN (${options.retryFailed ? "'pending', 'failed'" : "'pending'"})
          AND s.state = 'available' AND s.source_version = j.source_version
          AND j.id > ? ORDER BY j.id LIMIT ?`,
    )
    .all(options.afterId ?? 0, limit);

  return rows.map((job) => {
    if (job.source_id === null) {
      return {
        jobId: job.id,
        sourceId: null,
        sourceVersion: job.source_version,
        error: 'Job has no bound source',
      };
    }
    try {
      const payload = buildSummaryPayload(db, job.source_id);
      return {
        jobId: job.id,
        sourceId: job.source_id,
        sourceVersion: payload.sourceVersion,
        digest: payload.digest,
        fields: payload.fields,
        ...(options.includeMessages ? { messages: payload.messages } : {}),
      };
    } catch (error) {
      return {
        jobId: job.id,
        sourceId: job.source_id,
        sourceVersion: job.source_version,
        error: errorMessage(error),
      };
    }
  });
}

export function recordSummaryText(
  db: Db,
  jobId: number,
  text: string,
  options: { generatedBy?: string } = {},
): SummaryJobResult {
  const job = db.prepare<JobRow>('SELECT * FROM summary_job WHERE id = ?').get(jobId);
  if (!job) return { ok: false, skipped: false, error: `Summary job #${jobId} does not exist` };
  if (job.state === 'succeeded') return { ok: true, skipped: true, job: mapJob(job) };
  if (job.state === 'running' && job.attempt_token) {
    return { ok: false, skipped: true, error: 'Summary job is currently running automatically' };
  }
  if (job.source_id === null) return { ok: false, skipped: true, error: 'Job has no bound source' };

  let payload: SummaryPayload;
  try {
    payload = buildSummaryPayload(db, job.source_id);
  } catch (error) {
    return failJob(db, job.id, errorMessage(error), false);
  }
  if (payload.sourceVersion !== job.source_version) {
    return failJob(db, job.id, 'Source version changed; invalidating stale job', false);
  }
  return finalizeSummary(db, job, payload, text, options.generatedBy ?? 'ai:cli');
}

function failJob(db: Db, jobId: number, message: string, skipped: boolean): SummaryJobResult {
  const text = redactText(message).slice(0, 500);
  db.prepare(`UPDATE summary_job SET state = 'failed', error = ? WHERE id = ?`).run(text, jobId);
  const row = db.prepare<JobRow>('SELECT * FROM summary_job WHERE id = ?').get(jobId);
  return {
    ok: false,
    skipped,
    error: text,
    ...(row ? { job: mapJob(row) } : {}),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
