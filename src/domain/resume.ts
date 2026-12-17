/**
 * `navmark resume`: instant local startup recovery (focus item, verification checks, blockers, next steps).
 */

import type { Db } from '../db/index.js';
import { ITEM_STATUS_LABELS, type VerificationResult } from './types.js';

export interface ResumeVerificationSummary {
  passed: number;
  failed: number;
  stale: number;
  notTested: number;
  total: number;
}

export interface ResumeNextStep {
  itemId: string;
  checkName: string;
  environment: string;
  round: string;
}

export interface ResumeBlocker {
  id: string;
  title: string;
  blockedReason: string | null;
}

export interface ResumeFocusItem {
  id: string;
  title: string;
  status: string;
  statusLabel: string;
  latestProgress: string | null;
  blockedReason: string | null;
  recentCommit: { sha: string; message: string; at: string } | null;
  verification: ResumeVerificationSummary;
  blockers: ResumeBlocker[];
  nextSteps: ResumeNextStep[];
}

export interface ResumeReport {
  focus: ResumeFocusItem | null;
  isEmpty: boolean;
  pendingInboxCount: number;
  activeSessionsCount: number;
  todayCounts: {
    blockedCount: number;
    pendingVerifyCount: number;
    developingCount: number;
  };
}

interface ItemRow {
  id: string;
  title: string;
  status: string;
  latest_progress: string | null;
  blocked_reason: string | null;
  updated_at: string;
}

interface RevisionRow {
  field: string;
  new_value: string | null;
  at: string;
}

interface VerificationRow {
  result: VerificationResult;
  check_name: string;
  environment: string;
  round: string;
}

interface RelatedItemRow {
  id: string;
  title: string;
  blocked_reason: string | null;
}

function findFocusItemId(db: Db): string | null {
  const fromSession = db
    .prepare<{ item_id: string }>(
      `SELECT s.item_id
         FROM agent_session s
         JOIN item i ON i.id = s.item_id
        WHERE i.status != 'released' AND s.item_id IS NOT NULL
        ORDER BY COALESCE(s.external_updated_at, s.updated_at) DESC
        LIMIT 1`,
    )
    .get();
  if (fromSession) return fromSession.item_id;

  const fromHistory = db
    .prepare<{ item_id: string }>(
      `SELECT hl.item_id
         FROM item_history_link hl
         JOIN item i ON i.id = hl.item_id
        WHERE i.status != 'released'
        ORDER BY hl.updated_at DESC
        LIMIT 1`,
    )
    .get();
  if (fromHistory) return fromHistory.item_id;

  const fromItem = db
    .prepare<{ id: string }>(
      "SELECT id FROM item WHERE status != 'released' ORDER BY updated_at DESC LIMIT 1",
    )
    .get();
  return fromItem?.id ?? null;
}

function findRecentCommit(
  db: Db,
  itemId: string,
): { sha: string; message: string; at: string } | null {
  const row = db
    .prepare<RevisionRow>(
      `SELECT field, new_value, at FROM item_revision
        WHERE item_id = ? AND field = 'latest_progress' AND new_value IS NOT NULL
        ORDER BY at DESC LIMIT 1`,
    )
    .get(itemId);
  if (row?.new_value) {
    const shaMatch = /\b([0-9a-f]{7,40})\b/.exec(row.new_value);
    return {
      sha: shaMatch?.[1] ?? '',
      message: row.new_value.slice(0, 80),
      at: row.at,
    };
  }
  return null;
}

function getVerification(db: Db, itemId: string): ResumeVerificationSummary {
  const rows = db
    .prepare<VerificationRow>(
      'SELECT result, check_name, environment, round FROM item_verification WHERE item_id = ?',
    )
    .all(itemId);

  const counts = { passed: 0, failed: 0, stale: 0, notTested: 0 };
  for (const row of rows) {
    if (row.result === 'passed') counts.passed += 1;
    else if (row.result === 'failed') counts.failed += 1;
    else if (row.result === 'stale') counts.stale += 1;
    else counts.notTested += 1;
  }
  return { ...counts, total: rows.length };
}

function getBlockers(db: Db, itemId: string): ResumeBlocker[] {
  const rows = db
    .prepare<RelatedItemRow>(
      `SELECT i.id, i.title, i.blocked_reason
         FROM item_relation r
         JOIN item i ON i.id = r.target_item_id
        WHERE r.source_item_id = ? AND r.blocking = 1 AND i.status != 'released'
       UNION
       SELECT i.id, i.title, i.blocked_reason
         FROM item_relation r
         JOIN item i ON i.id = r.source_item_id
        WHERE r.target_item_id = ? AND r.blocking = 1 AND i.status != 'released'
        ORDER BY 1
        LIMIT 5`,
    )
    .all(itemId, itemId);

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    blockedReason: row.blocked_reason,
  }));
}

function getNextSteps(db: Db, itemId: string): ResumeNextStep[] {
  const rows = db
    .prepare<Pick<VerificationRow, 'check_name' | 'environment' | 'round'>>(
      `SELECT check_name, environment, round
         FROM item_verification
        WHERE item_id = ? AND result IN ('not_tested', 'stale', 'failed')
        ORDER BY CASE WHEN result = 'failed' THEN 0 WHEN result = 'stale' THEN 1 ELSE 2 END, updated_at ASC
        LIMIT 3`,
    )
    .all(itemId);

  return rows.map((row) => ({
    itemId,
    checkName: row.check_name,
    environment: row.environment,
    round: row.round,
  }));
}

function countScalar(db: Db, sql: string): number {
  const row = db.prepare<{ n: number }>(sql).get();
  return row?.n ?? 0;
}

export function getResumeReport(db: Db): ResumeReport {
  const todayCounts = {
    blockedCount: countScalar(
      db,
      "SELECT COUNT(*) AS n FROM item WHERE blocked_reason IS NOT NULL AND trim(blocked_reason) <> ''",
    ),
    pendingVerifyCount: countScalar(
      db,
      "SELECT COUNT(*) AS n FROM item WHERE status IN ('pending_test', 'testing')",
    ),
    developingCount: countScalar(
      db,
      "SELECT COUNT(*) AS n FROM item WHERE status = 'developing'",
    ),
  };
  const pendingInboxCount = countScalar(
    db,
    "SELECT COUNT(*) AS n FROM inbox_event WHERE handling_status = 'pending'",
  );
  const activeSessionsCount = countScalar(
    db,
    'SELECT COUNT(*) AS n FROM agent_session WHERE settled = 0 AND ephemeral_readonly = 0',
  );

  const totalItems = countScalar(db, 'SELECT COUNT(*) AS n FROM item');
  if (totalItems === 0) {
    return {
      focus: null,
      isEmpty: true,
      pendingInboxCount,
      activeSessionsCount,
      todayCounts,
    };
  }

  const focusId = findFocusItemId(db);
  if (!focusId) {
    return {
      focus: null,
      isEmpty: false,
      pendingInboxCount,
      activeSessionsCount,
      todayCounts,
    };
  }

  const itemRow = db
    .prepare<ItemRow>(
      'SELECT id, title, status, latest_progress, blocked_reason, updated_at FROM item WHERE id = ?',
    )
    .get(focusId);

  if (!itemRow) {
    return {
      focus: null,
      isEmpty: false,
      pendingInboxCount,
      activeSessionsCount,
      todayCounts,
    };
  }

  const statusLabel =
    ITEM_STATUS_LABELS[itemRow.status as keyof typeof ITEM_STATUS_LABELS] ?? itemRow.status;

  const verification = getVerification(db, focusId);
  const blockers = getBlockers(db, focusId);
  const nextSteps = getNextSteps(db, focusId);
  const recentCommit = findRecentCommit(db, focusId);

  const selfBlocker: ResumeBlocker[] = itemRow.blocked_reason
    ? [{ id: itemRow.id, title: itemRow.title, blockedReason: itemRow.blocked_reason }]
    : [];

  return {
    focus: {
      id: itemRow.id,
      title: itemRow.title,
      status: itemRow.status,
      statusLabel,
      latestProgress: itemRow.latest_progress,
      blockedReason: itemRow.blocked_reason,
      recentCommit,
      verification,
      blockers: [...blockers.filter((b) => b.id !== itemRow.id), ...selfBlocker],
      nextSteps,
    },
    isEmpty: false,
    pendingInboxCount,
    activeSessionsCount,
    todayCounts,
  };
}
