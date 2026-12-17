/**
 * Persist repository inspection snapshots into `navmark.db`:
 * `project`, `checkout`, `branch`, `source`, and `collect_status`.
 *
 * Invariants:
 * - All writes for a single repository occur inside a single transaction.
 * - Repeated syncs of unchanged data are idempotent.
 * - Previous doc versions are marked `stale` rather than deleted.
 * - Collection failures only update `collect_status` and `checkout.state`/`last_error`,
 *   never wiping the last known good snapshot.
 */

import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { nowIso } from '../domain/ids.js';
import { ensureSourceChunks } from '../domain/knowledge.js';
import { parseRepoRef, redactRemoteUrl, redactText, type RepoRef } from '../domain/projectKey.js';
import { upsertProject } from '../domain/projects.js';
import type { RepoInspection, RepoKind } from './collect.js';
import type { RepoDoc } from './docs.js';

export type CollectState = 'pending' | 'running' | 'succeeded' | 'failed';
export type CollectTargetKind = 'checkout' | 'root' | 'source';

export interface StoreOptions {
  root?: string;
  now?: string;
  maxCommitEvidence?: number;
}

export interface StoreResult {
  projectId: number | null;
  checkoutId: number;
  branches: number;
  docs: number;
  newDocs: number;
  commits: number;
  newCommits: number;
}

export interface CollectStatusOptions {
  error?: string | null;
  now?: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function projectRefOf(inspection: RepoInspection): RepoRef | null {
  const fromRemote = inspection.remoteUrl ? parseRepoRef(inspection.remoteUrl) : null;
  if (fromRemote) return fromRemote;
  return inspection.projectKey ? parseRepoRef(inspection.projectKey) : null;
}

function normalizedRemoteUrl(inspection: RepoInspection): string | null {
  if (!inspection.remoteUrl) return null;
  const ref = parseRepoRef(inspection.remoteUrl);
  return ref ? ref.remoteUrl : redactRemoteUrl(inspection.remoteUrl);
}

function findCheckoutId(db: Db, path: string): number | null {
  const row = db.prepare<{ id: number }>('SELECT id FROM checkout WHERE path = ?').get(path);
  return row ? row.id : null;
}

function upsertCheckout(
  db: Db,
  inspection: RepoInspection,
  projectId: number | null,
  parentCheckoutId: number | null,
  now: string,
): number {
  db.prepare(
    `INSERT INTO checkout (
       project_id, kind, path, git_dir, git_common_dir, parent_checkout_id,
       state, last_error, remote_url, last_fetch_at, refs_observed_at, default_branch,
       observed_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'ok', NULL, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       project_id = COALESCE(excluded.project_id, checkout.project_id),
       kind = excluded.kind,
       git_dir = excluded.git_dir,
       git_common_dir = excluded.git_common_dir,
       parent_checkout_id = COALESCE(excluded.parent_checkout_id, checkout.parent_checkout_id),
       state = 'ok',
       last_error = NULL,
       remote_url = excluded.remote_url,
       last_fetch_at = excluded.last_fetch_at,
       refs_observed_at = excluded.refs_observed_at,
       default_branch = excluded.default_branch,
       observed_at = excluded.observed_at,
       updated_at = excluded.updated_at`,
  ).run(
    projectId,
    inspection.kind,
    inspection.path,
    inspection.gitDir,
    inspection.gitCommonDir,
    parentCheckoutId,
    normalizedRemoteUrl(inspection),
    inspection.lastFetchAt,
    now,
    inspection.defaultBranch,
    now,
    now,
    now,
  );
  const row = db.prepare<{ id: number }>('SELECT id FROM checkout WHERE path = ?').get(inspection.path);
  if (!row) throw new Error(`Failed to persist checkout: ${inspection.path}`);
  return row.id;
}

function upsertBranches(db: Db, checkoutId: number, inspection: RepoInspection, now: string): number {
  const statement = db.prepare(
    `INSERT INTO branch (checkout_id, name, head_sha, upstream, ahead, behind, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(checkout_id, name) DO UPDATE SET
       head_sha = excluded.head_sha,
       upstream = excluded.upstream,
       ahead = excluded.ahead,
       behind = excluded.behind,
       observed_at = excluded.observed_at`,
  );
  for (const branch of inspection.branches) {
    statement.run(checkoutId, branch.name, branch.headSha, branch.upstream, branch.ahead, branch.behind, now);
  }
  return inspection.branches.length;
}

function insertDocSource(
  db: Db,
  doc: RepoDoc,
  checkoutId: number,
  projectId: number | null,
  now: string,
): { id: number; created: boolean } {
  const existing = db
    .prepare<{ id: number }>(
      `SELECT id FROM source
        WHERE kind = 'doc' AND IFNULL(project_id, 0) = IFNULL(?, 0) AND path = ? AND content_digest = ?
        ORDER BY id DESC LIMIT 1`,
    )
    .get(projectId, doc.path, doc.digest);
  if (existing) {
    db.prepare(
      `UPDATE source SET observed_at = ?, checkout_id = ?,
         state = 'available', source_version = ?, excerpt = ?, byte_size = ?,
         body_text = COALESCE(?, body_text) WHERE id = ?`,
    ).run(now, checkoutId, doc.sourceVersion, doc.excerpt, doc.byteSize, doc.body ?? null, existing.id);
    ensureSourceChunks(db, {
      sourceId: existing.id,
      projectId,
      path: doc.path,
      body: doc.body ?? null,
      now,
    });
    return { id: existing.id, created: false };
  }

  const commitSha = doc.sourceVersion.startsWith('wt:') ? null : doc.sourceVersion;
  db.prepare(
    `INSERT INTO source (
       kind, project_id, checkout_id, path, commit_sha, content_digest,
       excerpt, byte_size, source_version, observed_at, state, body_text
     ) VALUES ('doc', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?)`,
  ).run(
    projectId,
    checkoutId,
    doc.path,
    commitSha,
    doc.digest,
    doc.excerpt,
    doc.byteSize,
    doc.sourceVersion,
    now,
    doc.body ?? null,
  );
  const row = db
    .prepare<{ id: number }>(
      `SELECT id FROM source
        WHERE kind = 'doc' AND IFNULL(project_id, 0) = IFNULL(?, 0) AND path = ? AND content_digest = ?
        ORDER BY id DESC LIMIT 1`,
    )
    .get(projectId, doc.path, doc.digest);
  if (!row) throw new Error(`Failed to persist doc source: ${doc.path}`);
  ensureSourceChunks(db, {
    sourceId: row.id,
    projectId,
    path: doc.path,
    body: doc.body ?? null,
    now,
  });
  return { id: row.id, created: true };
}

function insertCommitSource(
  db: Db,
  checkoutId: number,
  projectId: number | null,
  branchName: string,
  sha: string,
  subject: string,
  now: string,
): { created: boolean } {
  const excerpt = redactText(subject).slice(0, 200);
  const digest = sha256Hex(excerpt);
  const existing = db
    .prepare<{ id: number }>(
      `SELECT id FROM source
        WHERE kind = 'commit' AND IFNULL(project_id, 0) = IFNULL(?, 0) AND commit_sha = ?`,
    )
    .get(projectId, sha);
  if (existing) {
    db.prepare('UPDATE source SET observed_at = ?, checkout_id = ?, path = ? WHERE id = ?').run(
      now,
      checkoutId,
      branchName,
      existing.id,
    );
    return { created: false };
  }
  db.prepare(
    `INSERT INTO source (
       kind, project_id, checkout_id, path, commit_sha, content_digest,
       excerpt, byte_size, source_version, observed_at, state
     ) VALUES ('commit', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available')`,
  ).run(
    projectId,
    checkoutId,
    branchName,
    sha,
    digest,
    excerpt,
    Buffer.byteLength(excerpt, 'utf8'),
    sha,
    now,
  );
  return { created: true };
}

export function storeRepo(
  db: Db,
  inspection: RepoInspection,
  docs: RepoDoc[],
  options: StoreOptions = {},
): StoreResult {
  const now = options.now ?? nowIso();
  const maxCommitEvidence = options.maxCommitEvidence ?? 30;

  return withTx(db, () => {
    const ref = projectRefOf(inspection);
    const projectId = ref ? upsertProject(db, ref, now).id : null;

    const parentCheckoutId = inspection.parentPath ? findCheckoutId(db, inspection.parentPath) : null;
    const checkoutId = upsertCheckout(db, inspection, projectId, parentCheckoutId, now);
    const branches = upsertBranches(db, checkoutId, inspection, now);

    let newDocs = 0;
    for (const doc of docs) {
      const written = insertDocSource(db, doc, checkoutId, projectId, now);
      if (written.created) newDocs += 1;
      db.prepare(
        `UPDATE source SET state = 'stale'
          WHERE kind = 'doc' AND path = ? AND IFNULL(project_id, 0) = IFNULL(?, 0)
            AND content_digest <> ? AND state = 'available'`,
      ).run(doc.path, projectId, doc.digest);
    }

    const branchName = inspection.currentBranch ?? 'HEAD';
    let newCommits = 0;
    for (const commit of inspection.commits.slice(0, maxCommitEvidence)) {
      const written = insertCommitSource(
        db,
        checkoutId,
        projectId,
        branchName,
        commit.sha,
        commit.subject,
        now,
      );
      if (written.created) newCommits += 1;
    }

    return {
      projectId,
      checkoutId,
      branches,
      docs: docs.length,
      newDocs,
      commits: Math.min(inspection.commits.length, maxCommitEvidence),
      newCommits,
    };
  });
}

export function setCollectStatus(
  db: Db,
  targetKind: CollectTargetKind,
  targetRef: string,
  state: CollectState,
  options: CollectStatusOptions = {},
): void {
  const now = options.now ?? nowIso();
  const error =
    options.error === undefined || options.error === null ? null : redactText(options.error).slice(0, 500);
  const lastSuccessAt = state === 'succeeded' ? now : null;
  db.prepare(
    `INSERT INTO collect_status (target_kind, target_ref, state, last_success_at, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(target_kind, target_ref) DO UPDATE SET
       state = excluded.state,
       last_success_at = COALESCE(excluded.last_success_at, collect_status.last_success_at),
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`,
  ).run(targetKind, targetRef, state, lastSuccessAt, error, now);
}

export interface CheckoutFailureInput {
  path: string;
  kind?: RepoKind;
  error: string;
  now?: string;
}

export function markCheckoutFailed(db: Db, input: CheckoutFailureInput): void {
  const now = input.now ?? nowIso();
  const error = redactText(input.error).slice(0, 500);
  db.prepare(
    `INSERT INTO checkout (kind, path, state, last_error, observed_at, created_at, updated_at)
     VALUES (?, ?, 'failed', ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       state = 'failed',
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`,
  ).run(input.kind ?? 'folder', input.path, error, now, now, now);
}

export function markCheckoutsMissing(db: Db, paths: string[], now: string = nowIso()): number {
  const statement = db.prepare(
    `UPDATE checkout SET state = 'missing', updated_at = ? WHERE path = ? AND state <> 'missing'`,
  );
  let changed = 0;
  for (const path of paths) changed += statement.run(now, path).changes;
  return changed;
}
