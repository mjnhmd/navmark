/**
 * Unlinked Git commit activity discovery.
 *
 * Groups commits not yet linked to any tracked item into an open `activity` row,
 * deduplicated by `payload_digest = sha256(branchName + '\0' + sorted(shas))`.
 */

import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import { nowIso } from '../domain/ids.js';
import { redactText } from '../domain/projectKey.js';
import type { RepoInspection } from './collect.js';
import { gitReadOnly, type GitCall } from './git.js';

export interface ActivityScanOptions {
  checkoutId?: number;
  root?: string;
  sink?: GitCall[];
  maxSubjects?: number;
  maxFiles?: number;
  collectFiles?: boolean;
  timeoutMs?: number;
  now?: string;
}

export interface ActivityScanResult {
  created: boolean;
  activityId: number | null;
  branchName: string;
  commitCount: number;
  skippedLinked: number;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function resolveCheckoutId(db: Db, inspection: RepoInspection, provided?: number): number {
  if (provided !== undefined) return provided;
  const row = db.prepare<{ id: number }>('SELECT id FROM checkout WHERE path = ?').get(inspection.path);
  if (!row) throw new Error(`Checkout not found; run storeRepo first: ${inspection.path}`);
  return row.id;
}

function linkedCommitShas(db: Db): Set<string> {
  const linked = new Set<string>();
  const branchRows = db
    .prepare<{ commit_sha: string }>('SELECT DISTINCT commit_sha FROM item_branch WHERE commit_sha IS NOT NULL')
    .all();
  for (const row of branchRows) if (row.commit_sha) linked.add(row.commit_sha);
  const evidenceRows = db
    .prepare<{ commit_sha: string }>(
      `SELECT DISTINCT s.commit_sha AS commit_sha
         FROM item_evidence e JOIN source s ON s.id = e.source_id
        WHERE s.kind = 'commit' AND s.commit_sha IS NOT NULL`,
    )
    .all();
  for (const row of evidenceRows) if (row.commit_sha) linked.add(row.commit_sha);
  return linked;
}

function filesForCommits(
  inspection: RepoInspection,
  shas: Set<string>,
  options: ActivityScanOptions,
): string[] {
  const maxFiles = options.maxFiles ?? 10;
  const gitOptions = {
    root: options.root ?? inspection.path,
    sink: options.sink,
    timeoutMs: options.timeoutMs ?? 20_000,
  };
  let call: GitCall;
  try {
    call = gitReadOnly(inspection.path, ['log', '-n', '30', '--name-only', '--format=%H'], gitOptions);
  } catch {
    return [];
  }
  if (!call.ok) return [];

  const files: string[] = [];
  const seen = new Set<string>();
  let current: string | null = null;
  for (const rawLine of call.stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (/^[0-9a-f]{7,64}$/.test(line)) {
      current = line;
      continue;
    }
    if (line === '') continue;
    if (current === null || !shas.has(current)) continue;
    const path = redactText(line);
    if (seen.has(path)) continue;
    seen.add(path);
    files.push(path);
    if (files.length >= maxFiles) break;
  }
  return files;
}

export function scanActivities(
  db: Db,
  inspection: RepoInspection,
  options: ActivityScanOptions = {},
): ActivityScanResult {
  const now = options.now ?? nowIso();
  const branchName = inspection.currentBranch ?? 'HEAD';
  const checkoutId = resolveCheckoutId(db, inspection, options.checkoutId);

  const linked = linkedCommitShas(db);
  const unlinked = inspection.commits.filter((commit) => !linked.has(commit.sha));
  const skippedLinked = inspection.commits.length - unlinked.length;

  if (unlinked.length === 0) {
    return { created: false, activityId: null, branchName, commitCount: 0, skippedLinked };
  }

  const shas = unlinked.map((commit) => commit.sha);
  const digestSource = `${branchName}\u0000${[...shas].sort().join(',')}`;
  const payloadDigest = sha256Hex(digestSource);

  const existing = db
    .prepare<{ id: number }>('SELECT id FROM activity WHERE payload_digest = ?')
    .get(payloadDigest);
  if (existing) {
    return {
      created: false,
      activityId: existing.id,
      branchName,
      commitCount: unlinked.length,
      skippedLinked,
    };
  }

  const times = unlinked
    .map((commit) => Date.parse(commit.committedAt))
    .filter((value) => Number.isFinite(value));
  const windowStart = times.length > 0 ? new Date(Math.min(...times)).toISOString() : now;
  const windowEnd = times.length > 0 ? new Date(Math.max(...times)).toISOString() : now;

  const maxSubjects = options.maxSubjects ?? 10;
  const subjects = unlinked.slice(0, maxSubjects).map((commit) => redactText(commit.subject));
  const files =
    options.collectFiles === false ? [] : filesForCommits(inspection, new Set(shas), options);

  db.prepare(
    `INSERT INTO activity (
       checkout_id, branch_name, window_start, window_end, commit_count, head_sha,
       subjects, files, state, item_id, ignore_reason, payload_digest, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, ?, ?)`,
  ).run(
    checkoutId,
    branchName,
    windowStart,
    windowEnd,
    unlinked.length,
    unlinked[0]?.sha ?? null,
    JSON.stringify(subjects),
    JSON.stringify(files),
    payloadDigest,
    now,
    now,
  );

  const row = db.prepare<{ id: number }>('SELECT id FROM activity WHERE payload_digest = ?').get(payloadDigest);
  return {
    created: true,
    activityId: row ? row.id : null,
    branchName,
    commitCount: unlinked.length,
    skippedLinked,
  };
}
