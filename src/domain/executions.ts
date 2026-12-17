import { createHash, randomUUID } from 'node:crypto';

import type { Db } from '../db/index.js';
import { IdempotencyMismatchError, NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { getItem } from './items.js';
import { redactText } from './projectKey.js';

export const EXECUTION_RESULTS = [
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'unknown',
] as const;
export type ExecutionResult = (typeof EXECUTION_RESULTS)[number];

export interface ExecutionRecord {
  id: number;
  itemId: string;
  operationId: string;
  attemptId: string;
  inputDigest: string | null;
  targetSnapshot: Record<string, unknown>;
  worker: string;
  status: ExecutionResult;
  result: string | null;
  evidenceRefs: string[];
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: number;
  item_id: string;
  operation_id: string;
  attempt_id: string;
  input_digest: string | null;
  target_snapshot: string;
  worker: string;
  status: ExecutionResult;
  result: string | null;
  evidence_refs: string;
  started_at: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

function jsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function jsonStrings(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function canonicalValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalValue(record[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value)) ?? 'null';
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 40);
}

function toRecord(row: Row): ExecutionRecord {
  return {
    id: row.id,
    itemId: row.item_id,
    operationId: row.operation_id,
    attemptId: row.attempt_id,
    inputDigest: row.input_digest === null ? null : redactText(row.input_digest),
    targetSnapshot: canonicalValue(jsonObject(row.target_snapshot)) as Record<string, unknown>,
    worker: row.worker,
    status: row.status,
    result: row.result,
    evidenceRefs: jsonStrings(row.evidence_refs),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function text(value: string, label: string, max: number): string {
  const cleaned = redactText(value.trim());
  if (!cleaned) throw new ValidationError(`${label} cannot be empty`);
  if (cleaned.length > max) throw new ValidationError(`${label} cannot exceed ${max} characters`);
  return cleaned;
}

function normalizedRefs(entries: string[]): string[] {
  return entries.map((entry) => text(entry, 'evidenceRef', 500)).slice(0, 50);
}

function sameRefs(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function replayFinished(
  row: Row,
  input: {
    status: Exclude<ExecutionResult, 'running'>;
    result?: string;
    evidenceRefs?: string[];
  },
): ExecutionRecord {
  if (row.status !== input.status) {
    throw new ValidationError(`Execution attempt already finished as ${row.status}`);
  }
  if (input.result !== undefined) {
    const result = text(input.result, 'result', 4000);
    if (result !== row.result) {
      throw new ValidationError(`Execution attempt already finished as ${row.status}`);
    }
  }
  if (
    input.evidenceRefs !== undefined &&
    !sameRefs(normalizedRefs(input.evidenceRefs), jsonStrings(row.evidence_refs))
  ) {
    throw new IdempotencyMismatchError(
      `Execution attempt already finished as ${row.status} with different evidence refs`,
    );
  }
  return toRecord(row);
}

export function startExecution(
  db: Db,
  input: {
    itemId: string;
    operationId?: string;
    attemptId?: string;
    inputDigest?: string;
    targetSnapshot?: Record<string, unknown>;
    worker: string;
  },
): ExecutionRecord {
  const itemId = getItem(db, input.itemId).id;
  const worker = text(input.worker, 'worker', 120);
  const attemptId = input.attemptId?.trim() || `att-${randomUUID()}`;
  if (!/^[A-Za-z0-9_.:-]{6,160}$/.test(attemptId)) {
    throw new ValidationError('attemptId must be 6-160 alphanumeric/._:- characters');
  }
  const snapshot = canonicalValue(input.targetSnapshot ?? {}) as Record<string, unknown>;
  const snapshotText = canonicalJson(snapshot);
  if (Buffer.byteLength(snapshotText) > 16_384) {
    throw new ValidationError('targetSnapshot cannot exceed 16KB');
  }
  const inputDigest = input.inputDigest?.trim()
    ? redactText(input.inputDigest.trim())
    : digestOf({ itemId, worker, snapshot });
  const operationId = input.operationId?.trim()
    ? redactText(input.operationId.trim())
    : `op-${digestOf({ itemId, inputDigest }).slice(0, 24)}`;
  if (!/^[A-Za-z0-9_.:-]{6,160}$/.test(operationId)) {
    throw new ValidationError('operationId must be 6-160 alphanumeric/._:- characters');
  }

  const now = nowIso();
  const start = db.transaction(() => {
    const foreignOperation = db
      .prepare<{ item_id: string }>(
        'SELECT item_id FROM item_execution WHERE operation_id = ? AND item_id <> ? LIMIT 1',
      )
      .get(operationId, itemId);
    if (foreignOperation) {
      throw new IdempotencyMismatchError(
        `Operation ${operationId} belongs to item ${foreignOperation.item_id}, not ${itemId}`,
      );
    }
    const existing = db
      .prepare<Row>('SELECT * FROM item_execution WHERE attempt_id = ?')
      .get(attemptId);
    if (existing) {
      if (
        existing.item_id === itemId &&
        existing.operation_id === operationId &&
        redactText(existing.worker) === worker &&
        canonicalJson(jsonObject(existing.target_snapshot)) === snapshotText
      ) {
        return existing;
      }
      throw new IdempotencyMismatchError(
        `Execution attempt ${attemptId} already exists with a different payload`,
      );
    }
    db.prepare(
      `UPDATE item_execution
          SET status = 'interrupted',
              result = COALESCE(result, 'Superseded by newer attempt'),
              finished_at = COALESCE(finished_at, ?),
              updated_at = ?
        WHERE operation_id = ? AND item_id = ? AND status = 'running'`,
    ).run(now, now, operationId, itemId);
    const info = db
      .prepare(
        `INSERT INTO item_execution (
           item_id, operation_id, attempt_id, input_digest, target_snapshot, worker, status, result,
           evidence_refs, started_at, finished_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, '[]', ?, NULL, ?, ?)`,
      )
      .run(itemId, operationId, attemptId, inputDigest, snapshotText, worker, now, now, now);
    return db
      .prepare<Row>('SELECT * FROM item_execution WHERE id = ?')
      .get(Number(info.lastInsertRowid))!;
  });
  return toRecord(start());
}

export function finishExecution(
  db: Db,
  input: {
    attemptId: string;
    status: Exclude<ExecutionResult, 'running'>;
    result?: string;
    evidenceRefs?: string[];
  },
): ExecutionRecord {
  if (!EXECUTION_RESULTS.includes(input.status) || (input.status as string) === 'running') {
    throw new ValidationError('Finish status must be succeeded / failed / interrupted / unknown');
  }
  const finish = db.transaction(() => {
    const row = db
      .prepare<Row>('SELECT * FROM item_execution WHERE attempt_id = ?')
      .get(input.attemptId);
    if (!row) throw new NotFoundError(`Execution attempt not found: ${input.attemptId}`);
    if (row.status !== 'running') return replayFinished(row, input);
    const result = input.result === undefined ? null : text(input.result, 'result', 4000);
    const refs = normalizedRefs(input.evidenceRefs ?? []);
    const now = nowIso();
    db.prepare(
      `UPDATE item_execution
          SET status = ?, result = ?, evidence_refs = ?, finished_at = ?, updated_at = ?
        WHERE attempt_id = ? AND status = 'running'`,
    ).run(input.status, result, JSON.stringify(refs), now, now, input.attemptId);
    return toRecord(
      db.prepare<Row>('SELECT * FROM item_execution WHERE attempt_id = ?').get(input.attemptId)!,
    );
  });
  return finish();
}

export function getExecution(db: Db, attemptId: string): ExecutionRecord {
  const row = db.prepare<Row>('SELECT * FROM item_execution WHERE attempt_id = ?').get(attemptId);
  if (!row) throw new NotFoundError(`Execution attempt not found: ${attemptId}`);
  return toRecord(row);
}

export function listExecutions(
  db: Db,
  filters: { itemId?: string; operationId?: string; limit?: number } = {},
): ExecutionRecord[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.itemId) {
    where.push('item_id = ?');
    params.push(filters.itemId);
  }
  if (filters.operationId) {
    where.push('operation_id = ?');
    params.push(filters.operationId);
  }
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
  const rows = db
    .prepare<Row>(
      `SELECT * FROM item_execution${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
        ORDER BY started_at DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(toRecord);
}
