import { readMeta, type Db } from '../db/index.js';
import { countItems, listItems } from './items.js';
import type { WorkbenchGroup } from './types.js';

function scalar(db: Db, sql: string, ...params: unknown[]): number {
  const row = db.prepare<{ c: number }>(sql).get(...params);
  return row?.c ?? 0;
}

export function getWorkbench(db: Db): WorkbenchGroup {
  const doing = listItems(db, { statuses: ['developing', 'testing'], limit: 100 });
  const blocked = listItems(db, { blockedOnly: true, limit: 100 });
  const recentDone = listItems(db, { statuses: ['released'], limit: 20 });

  const lastIndexAt = readMeta(db, 'last_index_at');
  const refsObservedAt = readMeta(db, 'last_refs_observed_at');

  return {
    doing,
    blocked,
    recentDone,
    counts: countItems(db),
    pending: {
      activities: scalar(db, "SELECT COUNT(*) AS c FROM activity WHERE state = 'open'"),
      candidateRules: scalar(db, "SELECT COUNT(*) AS c FROM rule WHERE status = 'candidate'"),
      failedSummaries: scalar(db, "SELECT COUNT(*) AS c FROM summary_job WHERE state = 'failed'"),
      failedCollects: scalar(db, "SELECT COUNT(*) AS c FROM collect_status WHERE state = 'failed'"),
    },
    freshness: {
      lastIndexAt,
      refsObservedAt,
      note:
        refsObservedAt === null
          ? 'No remote ref observation recorded yet'
          : 'Reflects last local observation timestamp (no live network fetch)',
    },
  };
}
