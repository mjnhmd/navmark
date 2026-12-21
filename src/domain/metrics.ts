/**
 * Idempotent operational metric events (`metric_event` table, Schema v3+).
 *
 * Tracks factual local-only events with `dedup_key` protection so spool replays
 * never double-count compaction, recall, stale-edit interceptions, or history queries.
 */

import type { Db } from '../db/index.js';
import { nowIso } from './ids.js';

export type MetricEventKind =
  | 'compaction'
  | 'recall'
  | 'stale_intercept'
  | 'history_query';

export interface RecordMetricEventInput {
  kind: MetricEventKind;
  projectKey?: string | null;
  sessionId?: string | null;
  valueInt?: number;
  dedupKey?: string | null;
  meta?: Record<string, unknown>;
  createdAt?: string;
}

function hasMetricEventTable(db: Db): boolean {
  try {
    const row = db
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metric_event'",
      )
      .get();
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

/**
 * Append a metric event idempotently. Returns `true` if a new row was inserted,
 * or `false` if skipped by `dedup_key` collision or unavailable table.
 */
export function recordMetricEvent(db: Db, input: RecordMetricEventInput): boolean {
  if (!hasMetricEventTable(db)) return false;
  const valueInt =
    typeof input.valueInt === 'number' && Number.isFinite(input.valueInt)
      ? Math.max(0, Math.trunc(input.valueInt))
      : 1;
  const dedupKey = input.dedupKey?.trim() ? input.dedupKey.trim().slice(0, 240) : null;
  const metaJson = JSON.stringify(input.meta ?? {});
  const createdAt = input.createdAt ?? nowIso();

  try {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO metric_event
           (dedup_key, kind, project_key, session_id, value_int, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        dedupKey,
        input.kind,
        input.projectKey ?? null,
        input.sessionId ?? null,
        valueInt,
        metaJson,
        createdAt,
      );
    return res.changes > 0;
  } catch {
    return false;
  }
}
