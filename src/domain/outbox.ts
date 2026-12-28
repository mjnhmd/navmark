/**
 * Lightweight Outbox & Three-Tier Interruption Gate (`src/domain/outbox.ts`).
 *
 * Enforces Anthropic's Outbox + Past Messages primitives and MiniMax Bunny's
 * three-tier human-attention gate:
 * - `L0` (Silent): internal waiting, batching, silent rework bounce-backs -> 0 badges, 0 pushes.
 * - `L1` (Aware): daily briefs, progress cards -> Workbench feed only, 0 external pushes.
 * - `L2` (Interrupt): approval requests, decision forks, verified deliverables, critical alerts ->
 *   pyramid body strictly capped at `<= 450` chars, Past-Message dedup, monotonic ack cursor.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

import { readMeta, withTx, writeMeta, type Db } from '../db/index.js';
import {
  OUTBOX_CATEGORIES,
  OUTBOX_STATUSES,
  OUTBOX_TIERS,
  type OutboxCategory,
  type OutboxDispatchResult,
  type OutboxMessageRecord,
  type OutboxPastMessageRecord,
  type OutboxStatus,
  type OutboxTier,
} from '../shared/types.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { redactText } from './projectKey.js';

export const OUTBOX_L2_MAX_CHARS = 450;
export const OUTBOX_L1_MAX_CHARS = 2400;
export const OUTBOX_DEFAULT_PAST_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const OUTBOX_DEFAULT_L2_HOURLY_CAP = 3;

const execFileAsync = promisify(execFile);

const MACOS_NOTIFY_SCRIPT = [
  'on run argv',
  '  set notifTitle to item 1 of argv',
  '  set notifSubtitle to item 2 of argv',
  '  set notifBody to item 3 of argv',
  '  display notification notifBody with title notifTitle subtitle notifSubtitle',
  'end run',
].join('\n');

export type OutboxExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface DesktopNotifyResult {
  delivered: boolean;
  skippedReason?: string;
  error?: string;
}

export interface OutboxDrainAndDeliverResult extends OutboxDispatchResult {
  desktopDeliveredCount: number;
  sinkDeliveredCount: number;
  errors: string[];
}

const CURSOR_META_KEY = 'outbox_cursor_seq';

export interface EnqueueOutboxInput {
  dedupKey?: string | null;
  tier: OutboxTier;
  category: OutboxCategory;
  title: string;
  body: string;
  drilldownRef?: string | null;
  itemId?: string | null;
  sessionId?: string | null;
  projectKey?: string | null;
  topicFingerprint?: string | null;
  payload?: Record<string, unknown>;
  pastCooldownMs?: number;
  allowDuplicatePast?: boolean;
}

export interface ListOutboxOptions {
  tier?: OutboxTier;
  status?: OutboxStatus;
  category?: OutboxCategory;
  itemId?: string;
  projectKey?: string;
  sinceCursor?: number;
  unackedOnly?: boolean;
  limit?: number;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapOutboxRow(row: Record<string, unknown>): OutboxMessageRecord {
  return {
    id: String(row.id),
    dedupKey: row.dedup_key === null ? null : String(row.dedup_key),
    tier: (row.tier as OutboxTier) ?? 'L1',
    category: (row.category as OutboxCategory) ?? 'progress_card',
    title: String(row.title ?? ''),
    body: String(row.body ?? ''),
    drilldownRef: row.drilldown_ref === null ? null : String(row.drilldown_ref),
    itemId: row.item_id === null ? null : String(row.item_id),
    sessionId: row.session_id === null ? null : String(row.session_id),
    projectKey: row.project_key === null ? null : String(row.project_key),
    topicFingerprint: String(row.topic_fingerprint ?? ''),
    contentDigest: String(row.content_digest ?? ''),
    payload: parseJsonObject(row.payload_json),
    status: (row.status as OutboxStatus) ?? 'pending',
    suppressedReason: row.suppressed_reason === null ? null : String(row.suppressed_reason),
    deliveryCursor: Number(row.delivery_cursor ?? 0),
    ackedBy: row.acked_by === null ? null : String(row.acked_by),
    ackedDevice: row.acked_device === null ? null : String(row.acked_device),
    ackedAt: row.acked_at === null ? null : String(row.acked_at),
    dispatchedAt: row.dispatched_at === null ? null : String(row.dispatched_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapPastRow(row: Record<string, unknown>): OutboxPastMessageRecord {
  return {
    id: Number(row.id),
    topicFingerprint: String(row.topic_fingerprint),
    contentDigest: String(row.content_digest),
    tier: (row.tier as OutboxTier) ?? 'L1',
    summary: String(row.summary ?? ''),
    outboxId: row.outbox_id === null ? null : String(row.outbox_id),
    sentAt: String(row.sent_at),
  };
}

function nextOutboxCursor(db: Db): number {
  const raw = readMeta(db, CURSOR_META_KEY);
  const prev = raw ? Number(raw) : 0;
  const next = (Number.isFinite(prev) && prev >= 0 ? Math.floor(prev) : 0) + 1;
  writeMeta(db, CURSOR_META_KEY, String(next));
  return next;
}

/**
 * Format an L2 interrupt message into a strict `<= 450`-char pyramid summary
 * (conclusion first, optional drilldown handle preserved at the tail).
 */
export function formatPyramidOutboxBody(
  body: string,
  tier: OutboxTier,
  drilldownRef?: string | null,
): string {
  const clean = redactText(body).replace(/\r\n/g, '\n').trim();
  const limit = tier === 'L2' ? OUTBOX_L2_MAX_CHARS : OUTBOX_L1_MAX_CHARS;
  const suffix =
    tier === 'L2' && drilldownRef && !clean.includes(drilldownRef)
      ? `\n[${drilldownRef}]`
      : '';
  const maxContent = Math.max(40, limit - suffix.length);
  if (clean.length <= maxContent) {
    return `${clean}${suffix}`.slice(0, limit);
  }
  const clipped = `${clean.slice(0, Math.max(1, maxContent - 1)).trimEnd()}…`;
  return `${clipped}${suffix}`.slice(0, limit);
}

function computeTopicFingerprint(input: EnqueueOutboxInput): string {
  if (input.topicFingerprint?.trim()) {
    return input.topicFingerprint.trim().slice(0, 160);
  }
  const scope = input.itemId ?? input.sessionId ?? input.projectKey ?? 'global';
  return `${input.category}:${scope}`.slice(0, 160);
}

function computeContentDigest(title: string, body: string): string {
  const norm = `${title.trim().toLowerCase()}\n${body.trim().toLowerCase().replace(/\s+/g, ' ')}`;
  return createHash('sha256').update(norm).digest('hex').slice(0, 20);
}

export function getOutboxMessage(db: Db, id: string): OutboxMessageRecord | null {
  const row = db
    .prepare<Record<string, unknown>>('SELECT * FROM outbox_message WHERE id = ?')
    .get(id);
  return row ? mapOutboxRow(row) : null;
}

export function hasRecentPastMessage(
  db: Db,
  topicFingerprint: string,
  contentDigest: string,
  cooldownMs = OUTBOX_DEFAULT_PAST_COOLDOWN_MS,
  now = new Date(),
): boolean {
  if (cooldownMs <= 0) return false;
  const sinceIso = new Date(now.getTime() - cooldownMs).toISOString();
  const row = db
    .prepare<{ id: number }>(
      `SELECT id
         FROM outbox_past_message
        WHERE topic_fingerprint = ?
          AND content_digest = ?
          AND sent_at >= ?
        ORDER BY sent_at DESC
        LIMIT 1`,
    )
    .get(topicFingerprint, contentDigest, sinceIso);
  return Boolean(row);
}

export function listRecentPastMessages(
  db: Db,
  options: { topicFingerprint?: string; sinceHours?: number; limit?: number } = {},
): OutboxPastMessageRecord[] {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (options.topicFingerprint) {
    clauses.push('topic_fingerprint = ?');
    params.push(options.topicFingerprint);
  }
  if (options.sinceHours && options.sinceHours > 0) {
    const cutoff = new Date(Date.now() - options.sinceHours * 3600 * 1000).toISOString();
    clauses.push('sent_at >= ?');
    params.push(cutoff);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM outbox_past_message ${where} ORDER BY sent_at DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapPastRow);
}

export function enqueueOutboxMessage(
  db: Db,
  input: EnqueueOutboxInput,
): { message: OutboxMessageRecord; deduplicated: boolean; suppressed: boolean } {
  if (!(OUTBOX_TIERS as readonly string[]).includes(input.tier)) {
    throw new ValidationError(`Invalid outbox tier '${input.tier}'`);
  }
  if (!(OUTBOX_CATEGORIES as readonly string[]).includes(input.category)) {
    throw new ValidationError(`Invalid outbox category '${input.category}'`);
  }

  const title = redactText(input.title).trim().slice(0, 200);
  if (!title) throw new ValidationError('Outbox message title cannot be empty');

  const drilldownRef = input.drilldownRef?.trim() || null;
  const body = formatPyramidOutboxBody(input.body, input.tier, drilldownRef);
  const dedupKey = input.dedupKey?.trim() || null;
  const topicFingerprint = computeTopicFingerprint(input);
  const contentDigest = computeContentDigest(title, body);
  const now = nowIso();

  return withTx(db, () => {
    if (dedupKey) {
      const existing = db
        .prepare<Record<string, unknown>>('SELECT * FROM outbox_message WHERE dedup_key = ?')
        .get(dedupKey);
      if (existing) {
        const mapped = mapOutboxRow(existing);
        return {
          message: mapped,
          deduplicated: true,
          suppressed: mapped.status === 'suppressed',
        };
      }
    }

    let status: OutboxStatus = 'pending';
    let suppressedReason: string | null = null;

    if (input.tier === 'L0') {
      status = 'suppressed';
      suppressedReason = 'tier_l0_silent';
    } else if (
      !input.allowDuplicatePast &&
      hasRecentPastMessage(
        db,
        topicFingerprint,
        contentDigest,
        input.pastCooldownMs ?? OUTBOX_DEFAULT_PAST_COOLDOWN_MS,
      )
    ) {
      status = 'suppressed';
      suppressedReason = 'duplicate_past_message';
    }

    const id = `obx_${randomBytes(8).toString('hex')}`;
    const cursor = status === 'suppressed' ? 0 : nextOutboxCursor(db);

    db.prepare(
      `INSERT INTO outbox_message (
         id, dedup_key, tier, category, title, body, drilldown_ref,
         item_id, session_id, project_key, topic_fingerprint, content_digest,
         payload_json, status, suppressed_reason, delivery_cursor,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      dedupKey,
      input.tier,
      input.category,
      title,
      body,
      drilldownRef,
      input.itemId ?? null,
      input.sessionId ?? null,
      input.projectKey ?? null,
      topicFingerprint,
      contentDigest,
      JSON.stringify(input.payload ?? {}),
      status,
      suppressedReason,
      cursor,
      now,
      now,
    );

    const inserted = getOutboxMessage(db, id)!;
    return {
      message: inserted,
      deduplicated: false,
      suppressed: status === 'suppressed',
    };
  });
}

/** Fail-open helper for internal modules that run on minimal pre-v6 test DB fixtures. */
export function enqueueOutboxSafe(db: Db, input: EnqueueOutboxInput): OutboxMessageRecord | null {
  try {
    return enqueueOutboxMessage(db, input).message;
  } catch {
    return null;
  }
}

export function listOutboxMessages(
  db: Db,
  options: ListOutboxOptions = {},
): OutboxMessageRecord[] {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (options.tier) {
    if (!(OUTBOX_TIERS as readonly string[]).includes(options.tier)) {
      throw new ValidationError(`Invalid outbox tier '${options.tier}'`);
    }
    clauses.push('tier = ?');
    params.push(options.tier);
  }
  if (options.status) {
    if (!(OUTBOX_STATUSES as readonly string[]).includes(options.status)) {
      throw new ValidationError(`Invalid outbox status '${options.status}'`);
    }
    clauses.push('status = ?');
    params.push(options.status);
  }
  if (options.category) {
    clauses.push('category = ?');
    params.push(options.category);
  }
  if (options.itemId) {
    clauses.push('item_id = ?');
    params.push(options.itemId);
  }
  if (options.projectKey) {
    clauses.push('project_key = ?');
    params.push(options.projectKey);
  }
  if (typeof options.sinceCursor === 'number' && Number.isFinite(options.sinceCursor)) {
    clauses.push('delivery_cursor > ?');
    params.push(Math.floor(options.sinceCursor));
  }
  if (options.unackedOnly) {
    clauses.push("status IN ('pending','dispatched') AND tier IN ('L1','L2')");
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare<Record<string, unknown>>(
      `SELECT * FROM outbox_message ${where} ORDER BY delivery_cursor DESC, created_at DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(mapOutboxRow);
}

export function getOutboxUnreadSummary(
  db: Db,
  sinceCursor = 0,
): {
  latestCursor: number;
  unreadL1: number;
  unreadL2: number;
  pendingCount: number;
} {
  const latestRaw = readMeta(db, CURSOR_META_KEY);
  const latestCursor = latestRaw ? Number(latestRaw) || 0 : 0;
  const rows = db
    .prepare<{ tier: OutboxTier; status: OutboxStatus; cnt: number }>(
      `SELECT tier, status, COUNT(*) AS cnt
         FROM outbox_message
        WHERE delivery_cursor > ?
          AND status IN ('pending','dispatched')
          AND tier IN ('L1','L2')
        GROUP BY tier, status`,
    )
    .all(Math.max(0, Math.floor(sinceCursor)));

  let unreadL1 = 0;
  let unreadL2 = 0;
  let pendingCount = 0;
  for (const r of rows) {
    const cnt = Number(r.cnt ?? 0);
    if (r.tier === 'L1') unreadL1 += cnt;
    if (r.tier === 'L2') unreadL2 += cnt;
    if (r.status === 'pending') pendingCount += cnt;
  }
  return { latestCursor, unreadL1, unreadL2, pendingCount };
}

export function ackOutboxMessage(
  db: Db,
  id: string,
  options: { actor?: string; device?: string } = {},
): OutboxMessageRecord {
  const existing = getOutboxMessage(db, id);
  if (!existing) throw new NotFoundError(`Outbox message '${id}' not found`);
  const now = nowIso();
  db.prepare(
    `UPDATE outbox_message
        SET status = 'acked',
            acked_by = ?,
            acked_device = ?,
            acked_at = ?,
            updated_at = ?
      WHERE id = ?`,
  ).run(options.actor ?? 'human', options.device ?? 'local', now, now, id);
  return getOutboxMessage(db, id)!;
}

export function ackOutboxUpToCursor(
  db: Db,
  cursor: number,
  options: { actor?: string; device?: string; tier?: 'L1' | 'L2' } = {},
): { ackedCount: number; cursor: number } {
  if (!Number.isFinite(cursor) || cursor < 0) {
    throw new ValidationError('cursor must be a non-negative integer');
  }
  const now = nowIso();
  const maxCursor = Math.floor(cursor);
  const res = options.tier
    ? db
        .prepare(
          `UPDATE outbox_message
              SET status = 'acked',
                  acked_by = ?,
                  acked_device = ?,
                  acked_at = ?,
                  updated_at = ?
            WHERE delivery_cursor > 0
              AND delivery_cursor <= ?
              AND tier = ?
              AND status IN ('pending','dispatched')`,
        )
        .run(options.actor ?? 'human', options.device ?? 'local', now, now, maxCursor, options.tier)
    : db
        .prepare(
          `UPDATE outbox_message
              SET status = 'acked',
                  acked_by = ?,
                  acked_device = ?,
                  acked_at = ?,
                  updated_at = ?
            WHERE delivery_cursor > 0
              AND delivery_cursor <= ?
              AND status IN ('pending','dispatched')`,
        )
        .run(options.actor ?? 'human', options.device ?? 'local', now, now, maxCursor);
  return { ackedCount: Number(res.changes ?? 0), cursor: maxCursor };
}

function recordPastMessage(db: Db, msg: OutboxMessageRecord, sentAt: string): void {
  db.prepare(
    `INSERT INTO outbox_past_message (
       topic_fingerprint, content_digest, tier, summary, outbox_id, sent_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.topicFingerprint,
    msg.contentDigest,
    msg.tier,
    `${msg.title}: ${msg.body}`.slice(0, 280),
    msg.id,
    sentAt,
  );
}

/**
 * Drain pending Outbox rows with hourly L2 pacing (`approval_request` exempt)
 * and Past-Message recording so repeated summaries are automatically suppressed.
 */
export function dispatchPendingOutbox(
  db: Db,
  options: { maxL2PerHour?: number; limit?: number; now?: Date } = {},
): OutboxDispatchResult {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 200);
  const maxL2PerHour = Math.max(0, options.maxL2PerHour ?? OUTBOX_DEFAULT_L2_HOURLY_CAP);
  const now = options.now ?? new Date();
  const nowStr = now.toISOString();
  const hourAgoIso = new Date(now.getTime() - 3600 * 1000).toISOString();

  const l2SentLastHourRow = db
    .prepare<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
         FROM outbox_past_message
        WHERE tier = 'L2' AND sent_at >= ?`,
    )
    .get(hourAgoIso);
  let l2SentThisHour = Number(l2SentLastHourRow?.cnt ?? 0);

  const pendingRows = db
    .prepare<Record<string, unknown>>(
      `SELECT *
         FROM outbox_message
        WHERE status = 'pending'
        ORDER BY CASE
                   WHEN tier = 'L2' AND category = 'approval_request' THEN 0
                   WHEN tier = 'L2' THEN 1
                   WHEN tier = 'L1' THEN 2
                   ELSE 3
                 END ASC,
                 created_at ASC
        LIMIT ?`,
    )
    .all(limit)
    .map(mapOutboxRow);

  let dispatchedL1 = 0;
  let dispatchedL2 = 0;
  let suppressedCount = 0;
  let deferredByPacingCount = 0;
  const dispatchedMessages: OutboxMessageRecord[] = [];

  const processRow = (msg: OutboxMessageRecord): void => {
    if (msg.tier === 'L0') {
      db.prepare(
        `UPDATE outbox_message
            SET status = 'suppressed', suppressed_reason = 'tier_l0_silent', updated_at = ?
          WHERE id = ?`,
      ).run(nowStr, msg.id);
      suppressedCount += 1;
      return;
    }

    if (msg.tier === 'L2') {
      const isUrgentApproval = msg.category === 'approval_request';
      if (!isUrgentApproval && maxL2PerHour > 0 && l2SentThisHour >= maxL2PerHour) {
        deferredByPacingCount += 1;
        return;
      }

      withTx(db, () => {
        db.prepare(
          `UPDATE outbox_message
              SET status = 'dispatched', dispatched_at = ?, updated_at = ?
            WHERE id = ? AND status = 'pending'`,
        ).run(nowStr, nowStr, msg.id);
        recordPastMessage(db, msg, nowStr);
      });
      l2SentThisHour += 1;
      dispatchedL2 += 1;
      dispatchedMessages.push({
        ...msg,
        status: 'dispatched',
        dispatchedAt: nowStr,
        updatedAt: nowStr,
      });
      return;
    }

    withTx(db, () => {
      db.prepare(
        `UPDATE outbox_message
            SET status = 'dispatched', dispatched_at = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      ).run(nowStr, nowStr, msg.id);
      recordPastMessage(db, msg, nowStr);
    });
    dispatchedL1 += 1;
    dispatchedMessages.push({
      ...msg,
      status: 'dispatched',
      dispatchedAt: nowStr,
      updatedAt: nowStr,
    });
  };

  for (const msg of pendingRows) {
    processRow(msg);
  }

  // If rate-limited non-approval L2 rows filled the `LIMIT` window, drain pending L1/L0 rows
  // separately so paced L2 backlog can never starve quiet L1 updates.
  if (deferredByPacingCount > 0 && pendingRows.length >= limit) {
    const nonL2Rows = db
      .prepare<Record<string, unknown>>(
        `SELECT *
           FROM outbox_message
          WHERE status = 'pending' AND tier != 'L2'
          ORDER BY CASE tier WHEN 'L1' THEN 0 ELSE 1 END ASC,
                   created_at ASC
          LIMIT ?`,
      )
      .all(limit)
      .map(mapOutboxRow);
    for (const msg of nonL2Rows) {
      processRow(msg);
    }
  }

  return {
    dispatchedCount: dispatchedL1 + dispatchedL2,
    dispatchedL1,
    dispatchedL2,
    suppressedCount,
    deferredByPacingCount,
    dispatchedMessages,
  };
}

/**
 * Emit a zero-network macOS native desktop notification for an L2 Outbox message.
 * Uses `execFile('osascript', ['-e', script, ...argv])` so untrusted text is passed strictly
 * via argv (never interpolated into AppleScript source).
 */
export async function deliverOutboxDesktopNotification(
  message: OutboxMessageRecord,
  options: {
    platform?: NodeJS.Platform;
    execFileImpl?: OutboxExecFileFn;
    forceInTest?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<DesktopNotifyResult> {
  if (message.tier !== 'L2') {
    return { delivered: false, skippedReason: 'non_l2_tier' };
  }
  const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  if (isTestEnv && !options.execFileImpl && !options.forceInTest) {
    return { delivered: false, skippedReason: 'test_env' };
  }
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { delivered: false, skippedReason: 'unsupported_platform' };
  }

  const subtitle = redactText(message.title).replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const firstLines = redactText(message.body)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' · ')
    .slice(0, 160);

  const runner: OutboxExecFileFn =
    options.execFileImpl ??
    ((file, args, opts) =>
      execFileAsync(file, [...args], {
        timeout: opts?.timeout ?? 5_000,
        windowsHide: true,
      }).then((res) => ({ stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') })));

  try {
    await runner(
      'osascript',
      ['-e', MACOS_NOTIFY_SCRIPT, 'NavMark', subtitle || 'Attention needed', firstLines || subtitle],
      { timeout: options.timeoutMs ?? 5_000 },
    );
    return { delivered: true };
  } catch (err) {
    return {
      delivered: false,
      error: redactText(err instanceof Error ? err.message : String(err)).slice(0, 200),
    };
  }
}

/**
 * Drain pending Outbox rows in a DB transaction first (marking `dispatched` & recording
 * Past Messages so restarts never double-notify), then deliver L2 alerts outside the
 * transaction to native desktop notification and optional plugin Outbox sinks.
 */
export async function drainAndDeliverOutbox(
  db: Db,
  options: {
    maxL2PerHour?: number;
    limit?: number;
    now?: Date;
    desktopNotify?: boolean;
    platform?: NodeJS.Platform;
    execFileImpl?: OutboxExecFileFn;
    forceDesktopInTest?: boolean;
    deliverToSinks?: (message: OutboxMessageRecord) => Promise<number>;
  } = {},
): Promise<OutboxDrainAndDeliverResult> {
  const dispatch = dispatchPendingOutbox(db, {
    ...(options.maxL2PerHour !== undefined ? { maxL2PerHour: options.maxL2PerHour } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  const messages = dispatch.dispatchedMessages ?? [];
  let desktopDeliveredCount = 0;
  let sinkDeliveredCount = 0;
  const errors: string[] = [];

  for (const msg of messages) {
    if (msg.tier === 'L2' && options.desktopNotify !== false) {
      const desktopRes = await deliverOutboxDesktopNotification(msg, {
        platform: options.platform,
        execFileImpl: options.execFileImpl,
        forceInTest: options.forceDesktopInTest,
      });
      if (desktopRes.delivered) {
        desktopDeliveredCount += 1;
      } else if (desktopRes.error) {
        errors.push(`desktop(${msg.id}): ${desktopRes.error}`);
      }
    }

    if (options.deliverToSinks) {
      try {
        sinkDeliveredCount += await options.deliverToSinks(msg);
      } catch (err) {
        errors.push(
          `sink(${msg.id}): ${redactText(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
        );
      }
    }
  }

  return {
    ...dispatch,
    desktopDeliveredCount,
    sinkDeliveredCount,
    errors,
  };
}
