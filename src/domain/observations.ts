import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { getItem } from './items.js';
import { redactText } from './projectKey.js';

export const OBSERVATION_KINDS = [
  'git_worktree',
  'doc_change',
  'test_report',
  'message',
  'manual',
] as const;
export type ObservationKind = (typeof OBSERVATION_KINDS)[number];

export const OBSERVATION_STATES = ['pending', 'linked', 'dismissed'] as const;
export type ObservationState = (typeof OBSERVATION_STATES)[number];

export interface ObservationInput {
  deviceId: string;
  checkoutPath?: string | null;
  projectKey?: string | null;
  checkoutId?: number | null;
  kind: ObservationKind;
  branchName?: string | null;
  headSha?: string | null;
  dirty?: boolean | null;
  inputDigest?: string;
  observedAt?: string;
  source: string;
  summary: string;
  payload?: Record<string, unknown>;
}

export interface ObservationEvent {
  id: number;
  eventKey: string;
  deviceId: string;
  projectKey: string | null;
  checkoutId: number | null;
  kind: ObservationKind;
  branchName: string | null;
  headSha: string | null;
  dirty: boolean | null;
  inputDigest: string;
  observedAt: string;
  source: string;
  state: ObservationState;
  itemId: string | null;
  summary: string;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  checkoutVerified: boolean | null;
}

interface EventRow {
  id: number;
  event_key: string;
  device_id: string;
  project_key: string | null;
  checkout_id: number | null;
  kind: ObservationKind;
  branch_name: string | null;
  head_sha: string | null;
  dirty: number | null;
  input_digest: string;
  observed_at: string;
  source: string;
  state: ObservationState;
  item_id: string | null;
  summary: string;
  payload: string;
  created_at: string;
  updated_at: string;
  checkout_verified: number | null;
}

function toEvent(row: EventRow): ObservationEvent {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    eventKey: row.event_key,
    deviceId: row.device_id,
    projectKey: row.project_key,
    checkoutId: row.checkout_id,
    checkoutVerified: row.checkout_verified === null ? null : row.checkout_verified !== 0,
    kind: row.kind,
    branchName: row.branch_name,
    headSha: row.head_sha,
    dirty: row.dirty === null ? null : row.dirty !== 0,
    inputDigest: row.input_digest,
    observedAt: row.observed_at,
    source: row.source,
    state: row.state,
    itemId: row.item_id,
    summary: row.summary,
    payload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function stableDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function checkoutIdentity(deviceId: string, localPath: string): string {
  return `navmark-device://${deviceId}/${encodeURIComponent(localPath)}`;
}

function assertText(value: string, label: string, max: number): string {
  const cleaned = redactText(value.trim());
  if (!cleaned) throw new ValidationError(`${label} cannot be empty`);
  if (cleaned.length > max) {
    throw new ValidationError(`${label} cannot exceed ${max} characters`);
  }
  return cleaned;
}

export function eventKeyOf(
  input: Pick<
    ObservationInput,
    'deviceId' | 'kind' | 'projectKey' | 'branchName' | 'inputDigest' | 'checkoutPath'
  >,
): string {
  return stableDigest([
    input.deviceId,
    input.kind,
    input.projectKey ?? '',
    input.checkoutPath ?? '',
    input.branchName ?? '',
    input.inputDigest,
  ]).slice(0, 40);
}

export function recordObservation(
  db: Db,
  input: ObservationInput,
  options: { localDeviceId?: string | null } = {},
): { event: ObservationEvent; created: boolean } {
  const deviceId = assertText(input.deviceId, 'deviceId', 128);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(deviceId)) {
    throw new ValidationError('deviceId must be 8-128 alphanumeric/hyphen/underscore characters');
  }
  if (!OBSERVATION_KINDS.includes(input.kind)) {
    throw new ValidationError(`Invalid observation kind: ${input.kind}`);
  }
  const projectKey = input.projectKey?.trim() || null;
  if (projectKey && projectKey.length > 300) {
    throw new ValidationError('projectKey exceeds max length');
  }
  const branchName = input.branchName?.trim() || null;
  const headSha = input.headSha?.trim() || null;
  const summary = assertText(input.summary, 'summary', 1000);
  const source = assertText(input.source, 'source', 200);
  const observedAt = input.observedAt ?? nowIso();
  if (!Number.isFinite(Date.parse(observedAt))) {
    throw new ValidationError('observedAt must be a valid ISO timestamp');
  }
  const inputDigest =
    input.inputDigest?.trim() ||
    stableDigest([projectKey, branchName, headSha, input.dirty ?? null, summary]).slice(0, 40);
  const payload = input.payload ?? {};
  const payloadText = JSON.stringify(payload);
  if (Buffer.byteLength(payloadText) > 16_384) {
    throw new ValidationError('Observation payload cannot exceed 16KB');
  }

  let checkoutId: number | null = null;
  if (input.checkoutPath) {
    const identity = checkoutIdentity(deviceId, input.checkoutPath);
    let checkout = db
      .prepare<{ id: number; project_key: string | null }>(
        `SELECT c.id, p.project_key FROM checkout c LEFT JOIN project p ON p.id = c.project_id
          WHERE c.path = ? AND c.device_id = ?`,
      )
      .get(identity, deviceId);
    if (!checkout && options.localDeviceId && deviceId === options.localDeviceId) {
      checkout = db
        .prepare<{ id: number; project_key: string | null }>(
          `SELECT c.id, p.project_key FROM checkout c LEFT JOIN project p ON p.id = c.project_id
            WHERE c.path = ? AND c.device_id IS NULL`,
        )
        .get(input.checkoutPath);
    }
    if (!checkout || (projectKey && checkout.project_key !== projectKey)) {
      throw new ValidationError('Observation checkout identity does not match registered device/project');
    }
    if (
      input.checkoutId !== undefined &&
      input.checkoutId !== null &&
      checkout.id !== input.checkoutId
    ) {
      throw new ValidationError('Observation checkoutId mismatch');
    }
    checkoutId = checkout.id;
  } else if (input.checkoutId !== undefined && input.checkoutId !== null) {
    throw new ValidationError('checkoutPath is required when checkoutId is provided');
  }

  const checkoutVerified = checkoutId === null ? null : 1;
  const key = eventKeyOf({
    deviceId,
    kind: input.kind,
    projectKey,
    checkoutPath: input.checkoutPath ?? null,
    branchName,
    inputDigest,
  });
  const existing = db
    .prepare<EventRow>('SELECT * FROM observation_event WHERE event_key = ?')
    .get(key);
  if (existing) return { event: toEvent(existing), created: false };

  const now = nowIso();
  const info = db
    .prepare(
      `INSERT INTO observation_event (
         event_key, device_id, project_key, checkout_id, kind, branch_name, head_sha, dirty,
         input_digest, checkout_verified, observed_at, source, state, item_id, summary, payload, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?)`,
    )
    .run(
      key,
      deviceId,
      projectKey,
      checkoutId,
      input.kind,
      branchName,
      headSha,
      input.dirty === undefined || input.dirty === null ? null : input.dirty ? 1 : 0,
      inputDigest,
      checkoutVerified,
      observedAt,
      source,
      summary,
      payloadText,
      now,
      now,
    );
  const row = db
    .prepare<EventRow>('SELECT * FROM observation_event WHERE id = ?')
    .get(Number(info.lastInsertRowid))!;
  return { event: toEvent(row), created: true };
}

export function getObservation(db: Db, idOrPrefix: string): ObservationEvent {
  const exact = /^\d+$/.test(idOrPrefix)
    ? db
        .prepare<EventRow>('SELECT * FROM observation_event WHERE id = ?')
        .get(Number(idOrPrefix))
    : undefined;
  if (exact) return toEvent(exact);
  throw new NotFoundError(`Observation event not found: ${idOrPrefix}`);
}

export function listObservations(
  db: Db,
  filters: {
    state?: ObservationState;
    projectKey?: string;
    kind?: ObservationKind;
    limit?: number;
  } = {},
): ObservationEvent[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.state) {
    where.push('state = ?');
    params.push(filters.state);
  }
  if (filters.projectKey) {
    where.push('project_key = ?');
    params.push(filters.projectKey);
  }
  if (filters.kind) {
    where.push('kind = ?');
    params.push(filters.kind);
  }
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
  const sql = `SELECT * FROM observation_event${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
               ORDER BY observed_at DESC, id DESC LIMIT ?`;
  return db.prepare<EventRow>(sql).all(...params, limit).map(toEvent);
}

export function linkObservation(db: Db, id: number, itemId: string): ObservationEvent {
  const event = getObservation(db, String(id));
  if (event.state === 'dismissed') {
    throw new ValidationError('Dismissed observation events cannot be linked');
  }
  if (event.checkoutVerified === false) {
    throw new ValidationError('Observation checkout failed verification and cannot be linked');
  }
  getItem(db, itemId);
  db.prepare(`UPDATE observation_event SET state = 'linked', item_id = ?, updated_at = ? WHERE id = ?`).run(
    itemId,
    nowIso(),
    id,
  );
  return getObservation(db, String(id));
}

export function dismissObservation(db: Db, id: number): ObservationEvent {
  const event = getObservation(db, String(id));
  if (event.state === 'linked') {
    throw new ValidationError('Linked observation events cannot be dismissed directly');
  }
  db.prepare(`UPDATE observation_event SET state = 'dismissed', updated_at = ? WHERE id = ?`).run(
    nowIso(),
    id,
  );
  return getObservation(db, String(id));
}
