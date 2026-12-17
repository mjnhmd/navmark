import { isAbsolute, resolve } from 'node:path';

import { readMeta, type Db } from '../db/index.js';
import { SCHEMA_VERSION } from '../db/schema.js';

export interface CollectStatusEntry {
  targetKind: string;
  targetRef: string;
  state: string;
  error: string | null;
  updatedAt: string;
  lastSuccessAt: string | null;
}

export interface SummaryJobCounts {
  pending: number;
  running: number;
  succeeded: number;
  failed: number;
}

export interface StatusReport {
  schemaVersion: number;
  dbPath: string | null;
  projects: number;
  items: number;
  itemsByStatus: Record<string, number>;
  collect: CollectStatusEntry[];
  summaries: SummaryJobCounts;
  activitiesOpen: number;
  rulesActive: number;
  rulesCandidate: number;
  lastIndexAt: string | null;
  refsObservedAt: string | null;
  note: string;
}

export function getStatusReport(db: Db): StatusReport {
  const projects = db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM project').get()!;
  const items = db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM item').get()!;

  const statusRows = db
    .prepare<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM item GROUP BY status')
    .all();
  const itemsByStatus: Record<string, number> = {};
  for (const row of statusRows) itemsByStatus[row.status] = row.n;

  const collectRows = db
    .prepare<{
      target_kind: string;
      target_ref: string;
      state: string;
      last_error: string | null;
      updated_at: string;
      last_success_at: string | null;
    }>(
      `SELECT target_kind, target_ref, state, last_error, updated_at, last_success_at
         FROM collect_status ORDER BY target_kind, target_ref`,
    )
    .all();

  const summaries: SummaryJobCounts = { pending: 0, running: 0, succeeded: 0, failed: 0 };
  const summaryRows = db
    .prepare<{ state: keyof SummaryJobCounts; n: number }>(
      'SELECT state, COUNT(*) AS n FROM summary_job GROUP BY state',
    )
    .all();
  for (const row of summaryRows) summaries[row.state] = row.n;

  const activitiesOpen = db
    .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM activity WHERE state = 'open'")
    .get()!;
  const rulesActive = db
    .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM rule WHERE status = 'active'")
    .get()!;
  const rulesCandidate = db
    .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM rule WHERE status = 'candidate'")
    .get()!;

  const lastIndexAt = readMeta(db, 'last_index_at');
  const refsObservedAt = readMeta(db, 'last_refs_observed_at');

  const note =
    refsObservedAt === null
      ? 'No remote ref observations recorded yet'
      : 'Remote refs reflect last local observation timestamp (no live network fetch)';

  return {
    schemaVersion: Number(readMeta(db, 'schema_version') ?? SCHEMA_VERSION),
    dbPath: (() => {
      const name = db.name;
      if (!name || name === ':memory:' || name === '') {
        return name === ':memory:' ? ':memory:' : null;
      }
      return isAbsolute(name) ? name : resolve(name);
    })(),
    projects: projects.n,
    items: items.n,
    itemsByStatus,
    collect: collectRows.map((row) => ({
      targetKind: row.target_kind,
      targetRef: row.target_ref,
      state: row.state,
      error: row.last_error,
      updatedAt: row.updated_at,
      lastSuccessAt: row.last_success_at,
    })),
    summaries,
    activitiesOpen: activitiesOpen.n,
    rulesActive: rulesActive.n,
    rulesCandidate: rulesCandidate.n,
    lastIndexAt,
    refsObservedAt,
    note,
  };
}

export function publicStatusReport(report: StatusReport): StatusReport {
  return {
    ...report,
    dbPath: null,
    collect: report.collect.map((entry) => ({
      ...entry,
      targetRef: '[hidden]',
      error: entry.error ? 'Collection error recorded; inspect locally' : null,
    })),
  };
}
