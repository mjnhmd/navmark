/**
 * Full / bounded workspace scan orchestrator.
 *
 * Uses `configuredProjectRoots()` (env `NAVMARK_ROOTS`, `~/.navmark/config.json`,
 * or generic developer root auto-detection) — zero hardcoded company roots.
 */

import { homedir } from 'node:os';
import { resolve } from 'node:path';

import type { Db } from '../db/index.js';
import { nowIso } from '../domain/ids.js';
import { configuredProjectRoots, DEFAULT_CANDIDATE_ROOTS } from '../domain/installation.js';
import type { ExcludeReason, ExcludedDir } from './collect.js';
import type { GitCall } from './git.js';
import {
  backfillSince,
  DEFAULT_BACKFILL_MONTHS,
  syncRootDetailed,
  type RootSyncResult,
  type SyncProgress,
} from './sync.js';

export const DEFAULT_ROOTS = DEFAULT_CANDIDATE_ROOTS;

export interface FullScanOptions {
  roots?: string[];
  maxDepth?: number;
  maxRepos?: number;
  sinceMonths?: number;
  commitsSince?: string;
  maxCommits?: number;
  allBranches?: boolean;
  commitEvidenceLimit?: number;
  docs?: boolean;
  activities?: boolean;
  incremental?: boolean;
  timeoutMs?: number;
  onProgress?: (event: SyncProgress) => void;
  sink?: GitCall[];
}

export interface FullScanRootRow {
  root: string;
  exists: boolean;
  repos: number;
  ok: number;
  failed: number;
  excluded: number;
  excludedByReason: Record<ExcludeReason, number>;
  excludedSample: ExcludedDir[];
  truncated: boolean;
  projectKeys: string[];
  scanned: number;
  skipped: number;
  missing: number;
  gitCalls: number;
  durationMs: number;
  error?: string;
}

export interface FullScanReport {
  mode: 'full' | 'limited';
  startedAt: string;
  finishedAt: string;
  since: string;
  roots: FullScanRootRow[];
  projects: number;
  checkouts: { ok: number; failed: number; missing: number; unlinked: number };
  sources: number;
  sourceCounts: Record<string, number>;
  activities: number;
  scanned: number;
  skipped: number;
  gitCalls: number;
  missingRoots: string[];
  failures: { target: string; error: string }[];
  notes: string[];
  durationMs: number;
}

export function expandHome(input: string, home: string = homedir()): string {
  if (input === '~') return resolve(home);
  if (input.startsWith('~/')) return resolve(home, input.slice(2));
  return resolve(input);
}

function sourceCounts(db: Db): Record<string, number> {
  const rows = db
    .prepare<{ kind: string; count: number }>('SELECT kind, COUNT(*) AS count FROM source GROUP BY kind')
    .all();
  const counts: Record<string, number> = { doc: 0, commit: 0, remote: 0, manual: 0 };
  for (const row of rows) counts[row.kind] = row.count;
  return counts;
}

function toRootRow(result: RootSyncResult): FullScanRootRow {
  const row: FullScanRootRow = {
    root: result.root,
    exists: result.error === undefined,
    repos: result.repos,
    ok: result.ok,
    failed: result.failed,
    excluded: result.excluded,
    excludedByReason: result.excludedByReason,
    excludedSample: result.excludedSample,
    truncated: result.truncated,
    projectKeys: result.projectKeys,
    scanned: result.scanned,
    skipped: result.skipped,
    missing: result.missing,
    gitCalls: result.gitCalls,
    durationMs: result.durationMs,
  };
  if (result.error !== undefined) row.error = result.error;
  return row;
}

export async function fullScan(db: Db, options: FullScanOptions = {}): Promise<FullScanReport> {
  const startedAt = nowIso();
  const start = Date.now();
  const sink = options.sink;
  const requested =
    options.roots && options.roots.length > 0 ? options.roots : configuredProjectRoots();
  const roots = requested.map((root) => expandHome(root));
  const since = options.commitsSince ?? backfillSince(options.sinceMonths ?? DEFAULT_BACKFILL_MONTHS);

  const rows: FullScanRootRow[] = [];
  const failures: { target: string; error: string }[] = [];
  let sources = 0;
  let activities = 0;
  let scanned = 0;
  let skipped = 0;
  let gitCalls = 0;
  let missing = 0;
  let unlinked = 0;
  let okCount = 0;
  let failedCount = 0;

  for (const root of roots) {
    const result = syncRootDetailed(db, root, {
      maxDepth: options.maxDepth,
      maxRepos: options.maxRepos,
      commitsSince: since,
      maxCommits: options.maxCommits,
      allBranches: options.allBranches,
      commitEvidenceLimit: options.commitEvidenceLimit,
      docs: options.docs,
      activities: options.activities,
      incremental: options.incremental,
      timeoutMs: options.timeoutMs,
      onProgress: options.onProgress,
      sink,
    });
    rows.push(toRootRow(result));
    sources += result.sources;
    activities += result.activities;
    scanned += result.scanned;
    skipped += result.skipped;
    gitCalls += result.gitCalls;
    missing += result.missing;
    unlinked += result.unlinked;
    okCount += result.ok;
    failedCount += result.failed;
    failures.push(...result.failures);
    if (result.error !== undefined) failures.push({ target: result.root, error: result.error });
  }

  const projectKeys = new Set<string>();
  for (const row of rows) for (const key of row.projectKeys) projectKeys.add(key);

  const limitedByRepos = options.maxRepos !== undefined;
  const limitedByDepth = options.maxDepth !== undefined;
  const truncatedRoots = rows.filter((row) => row.truncated).map((row) => row.root);
  const limited = limitedByRepos || limitedByDepth || truncatedRoots.length > 0;

  const notes: string[] = [];
  if (limitedByRepos) notes.push(`Limited scan (maxRepos=${options.maxRepos}); coverage incomplete`);
  if (limitedByDepth) notes.push(`Limited scan (maxDepth=${options.maxDepth}); coverage incomplete`);
  if (!limitedByRepos && !limitedByDepth && truncatedRoots.length > 0) {
    notes.push(`Roots hit maxRepos limit: ${truncatedRoots.join(', ')}`);
  }
  notes.push(
    `Commit window: since ${since} (${options.allBranches === false ? 'current branch only' : 'all branches'})`,
  );
  const missingRoots = rows.filter((row) => !row.exists).map((row) => row.root);
  if (missingRoots.length > 0) notes.push(`Missing roots: ${missingRoots.join(', ')}`);

  const counts = sourceCounts(db);

  return {
    mode: limited ? 'limited' : 'full',
    startedAt,
    finishedAt: nowIso(),
    since,
    roots: rows,
    projects: projectKeys.size,
    checkouts: { ok: okCount, failed: failedCount, missing, unlinked },
    sources,
    sourceCounts: counts,
    activities,
    scanned,
    skipped,
    gitCalls,
    missingRoots,
    failures,
    notes,
    durationMs: Date.now() - start,
  };
}

export function formatFullScanReport(report: FullScanReport): string {
  const lines: string[] = [];
  lines.push(
    `# Scan Coverage (${report.mode}), ${report.startedAt} -> ${report.finishedAt}`,
    `| Root | Exists | Repos | OK | Failed | Excluded | Duration(ms) | Projects |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`,
  );
  for (const row of report.roots) {
    const reasons = Object.entries(row.excludedByReason)
      .filter(([, count]) => count > 0)
      .map(([reason, count]) => `${reason}:${count}`)
      .join(' ');
    lines.push(
      `| ${row.root} | ${row.exists ? 'yes' : 'no'} | ${row.repos} | ${row.ok} | ${row.failed} | ${row.excluded}${reasons ? ` (${reasons})` : ''} | ${row.durationMs} | ${row.projectKeys.length} |`,
    );
  }
  lines.push(
    '',
    `Totals: ${report.projects} projects, checkouts ${report.checkouts.ok} ok / ${report.checkouts.failed} failed / ${report.checkouts.missing} missing / ${report.checkouts.unlinked} unlinked`,
    `Sources: doc=${report.sourceCounts.doc ?? 0}, commit=${report.sourceCounts.commit ?? 0}, remote=${report.sourceCounts.remote ?? 0}, manual=${report.sourceCounts.manual ?? 0}`,
    `Activities: ${report.activities}; scanned=${report.scanned}, skipped=${report.skipped}, gitCalls=${report.gitCalls}, duration=${report.durationMs}ms`,
  );
  if (report.notes.length > 0) lines.push('', ...report.notes.map((note) => `> ${note}`));
  return lines.join('\n');
}
