import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

import { readMeta, withTx, writeMeta, type Db } from '../db/index.js';
import { DOC_MAX_BYTES, prepareDoc } from '../indexer/docs.js';
import { enqueueSummaryJobs } from '../indexer/summarize.js';
import { ValidationError } from './errors.js';
import { validateRef } from './gitHistory.js';
import { ensureSourceChunks } from './knowledge.js';
import { parseRepoRef, redactText } from './projectKey.js';
import { upsertProject } from './projects.js';
import { autoProposeTopics } from './topics.js';

type Row = Record<string, unknown>;

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('Scan field must be an object');
  }
  return value as Row;
}
function text(value: unknown, limit = 4096): string {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) {
    throw new ValidationError('Scan text field is invalid or exceeds limit');
  }
  return redactText(value);
}
function nullable(value: unknown, limit = 4096): string | null {
  return value === null || value === undefined ? null : text(value, limit);
}
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > max) {
    throw new ValidationError('Scan numeric field is invalid');
  }
  return Number(value);
}
function timestamp(value: unknown): string {
  const result = text(value, 64);
  if (!Number.isFinite(Date.parse(result))) throw new ValidationError('Scan timestamp is invalid');
  return new Date(result).toISOString();
}
function sha(value: unknown): string | null {
  const result = nullable(value, 64);
  if (result !== null && !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(result)) {
    throw new ValidationError('Invalid commit SHA');
  }
  return result;
}
function pathField(value: unknown): string {
  const result = text(value);
  if (!result.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(result)) {
    throw new ValidationError('Checkout path must be an absolute client path');
  }
  if (result.split(/[\\/]/).includes('..')) {
    throw new ValidationError('Checkout path cannot contain traversal segments');
  }
  return result;
}
function list(value: unknown, max: number, fields: string[]): Row[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new ValidationError('Scan list is missing or exceeds limit');
  }
  const allowed = new Set(fields);
  return value.map((entry) => {
    const row = object(entry);
    if (Object.keys(row).some((key) => !allowed.has(key))) {
      throw new ValidationError('Scan record contains disallowed fields');
    }
    return row;
  });
}
function strings(value: unknown): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text(value, 100_000));
  } catch {
    throw new ValidationError('Activity list JSON is invalid');
  }
  if (!Array.isArray(parsed) || parsed.length > 1000) {
    throw new ValidationError('Activity list exceeds limit');
  }
  return parsed.map((entry) => text(entry, 4000));
}
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function remotePath(device: string, local: string): string {
  return `navmark-device://${device}/${encodeURIComponent(local)}`;
}
function decodeRemotePath(targetRef: string, deviceId: string): string | null {
  const prefix = `navmark-device://${deviceId}/`;
  if (!targetRef.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(targetRef.slice(prefix.length));
  } catch {
    return null;
  }
}

export interface IngestScanOptions {
  localDeviceId?: string | null;
}

export interface LocalCheckoutReconcileResult {
  mergedPairs: number;
  convertedStandalone: number;
  markedMissing: number;
  mergedStatuses: number;
}

export function reconcileLocalDeviceCheckouts(
  db: Db,
  localDeviceId: string,
  options: { exists?: (target: string) => boolean; dryRun?: boolean; now?: string } = {},
): LocalCheckoutReconcileResult {
  const result: LocalCheckoutReconcileResult = {
    mergedPairs: 0,
    convertedStandalone: 0,
    markedMissing: 0,
    mergedStatuses: 0,
  };
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(localDeviceId)) return result;

  const exists = options.exists ?? existsSync;
  const now = options.now ?? new Date().toISOString();
  const devRows = db
    .prepare<{
      id: number;
      project_id: number | null;
      path: string;
      local_path: string | null;
      state: string;
    }>(
      `SELECT id, project_id, path, local_path, state
         FROM checkout WHERE device_id = ? ORDER BY id ASC`,
    )
    .all(localDeviceId);

  if (devRows.length === 0 || options.dryRun) return result;

  withTx(db, () => {
    for (const dev of devRows) {
      const localPath = dev.local_path ?? decodeRemotePath(dev.path, localDeviceId);
      if (!localPath) continue;
      const local = db
        .prepare<{ id: number }>('SELECT id FROM checkout WHERE path = ? AND device_id IS NULL')
        .get(localPath);
      if (local) {
        db.prepare('UPDATE item_branch SET checkout_id = ? WHERE checkout_id = ?').run(
          local.id,
          dev.id,
        );
        db.prepare('UPDATE source SET checkout_id = ? WHERE checkout_id = ?').run(local.id, dev.id);
        db.prepare('UPDATE activity SET checkout_id = ? WHERE checkout_id = ?').run(
          local.id,
          dev.id,
        );
        db.prepare(
          'UPDATE knowledge_topic_code_ref SET checkout_id = ? WHERE checkout_id = ?',
        ).run(local.id, dev.id);
        db.prepare('UPDATE observation_event SET checkout_id = ? WHERE checkout_id = ?').run(
          local.id,
          dev.id,
        );
        db.prepare('DELETE FROM checkout WHERE id = ?').run(dev.id);
        result.mergedPairs += 1;
      } else {
        const present = exists(localPath);
        const nextState = present ? dev.state : 'missing';
        db.prepare(
          'UPDATE checkout SET path = ?, device_id = NULL, local_path = NULL, state = ?, updated_at = ? WHERE id = ?',
        ).run(localPath, nextState, now, dev.id);
        result.convertedStandalone += 1;
        if (!present && dev.state !== 'missing') result.markedMissing += 1;
      }
    }
  });
  return result;
}

export function ingestScanSnapshot(
  db: Db,
  raw: unknown,
  options: IngestScanOptions = {},
): {
  reused: boolean;
  stale: boolean;
  checkouts: number;
  sources: number;
  deviceId: string;
  topics?: {
    projects: number;
    topics: number;
    created: number;
    errors: Array<{ project: string; error: string }>;
  };
} {
  const body = object(raw);
  const deviceId = text(body.deviceId, 128);
  if (body.protocol !== 1 || !/^[A-Za-z0-9_-]{8,128}$/.test(deviceId)) {
    throw new ValidationError('Invalid scan protocol or deviceId');
  }
  const isLocalDevice = Boolean(options.localDeviceId && deviceId === options.localDeviceId);
  if (
    typeof body.complete !== 'boolean' ||
    Object.keys(body).some(
      (key) =>
        ![
          'protocol',
          'deviceId',
          'sequence',
          'complete',
          'indexedAt',
          'checkouts',
          'branches',
          'sources',
          'activities',
          'relations',
          'statuses',
        ].includes(key),
    )
  ) {
    throw new ValidationError('Scan snapshot contains disallowed top-level fields');
  }
  const sequence = integer(body.sequence);
  const contentDigest = digest(JSON.stringify(body));
  const previous = db
    .prepare<{ sequence: number; digest: string }>(
      'SELECT sequence, digest FROM collector_device WHERE id = ?',
    )
    .get(deviceId);
  if (previous && previous.sequence === sequence && previous.digest !== contentDigest) {
    throw new ValidationError('Sequence number collision with different payload digest');
  }
  if (previous && previous.sequence >= sequence) {
    return {
      reused: true,
      stale: previous.sequence > sequence,
      checkouts: 0,
      sources: 0,
      deviceId,
    };
  }

  const checkouts = list(body.checkouts, 2000, [
    'path',
    'kind',
    'state',
    'last_error',
    'remote_url',
    'last_fetch_at',
    'refs_observed_at',
    'default_branch',
    'observed_at',
    'project_key',
  ]);
  const branches = list(body.branches, 50_000, [
    'checkout_path',
    'name',
    'head_sha',
    'upstream',
    'ahead',
    'behind',
    'observed_at',
  ]);
  const sources = list(body.sources, 100_000, [
    'checkout_path',
    'kind',
    'path',
    'commit_sha',
    'content_digest',
    'excerpt',
    'body_text',
    'byte_size',
    'source_version',
    'observed_at',
    'state',
  ]);
  const activities = list(body.activities, 20_000, [
    'checkout_path',
    'branch_name',
    'window_start',
    'window_end',
    'commit_count',
    'head_sha',
    'subjects',
    'files',
    'payload_digest',
    'created_at',
  ]);
  const relations = list(body.relations, 10_000, ['source', 'target', 'label', 'note']);
  const statuses = list(body.statuses, 4000, [
    'target_kind',
    'target_ref',
    'state',
    'last_success_at',
    'last_error',
    'updated_at',
  ]);
  const indexedAt = body.indexedAt == null ? null : timestamp(body.indexedAt);
  const now = new Date().toISOString();
  const docProjects = new Set<number>();

  const result = withTx(
    db,
    (): {
      reused: boolean;
      stale: boolean;
      checkouts: number;
      sources: number;
      deviceId: string;
      topics?: {
        projects: number;
        topics: number;
        created: number;
        errors: Array<{ project: string; error: string }>;
      };
    } => {
      const checkoutIds = new Map<string, { id: number; projectId: number | null; failed: boolean }>();
      for (const row of checkouts) {
        const local = pathField(row.path);
        if (checkoutIds.has(local)) {
          throw new ValidationError('Scan snapshot contains duplicate checkout paths');
        }
        const kind = text(row.kind, 20);
        if (!['clone', 'worktree', 'submodule', 'folder'].includes(kind)) {
          throw new ValidationError('Invalid checkout kind');
        }
        const state = text(row.state, 20);
        if (!['ok', 'failed', 'missing'].includes(state)) {
          throw new ValidationError('Invalid checkout state');
        }
        const ref = row.project_key === null ? null : parseRepoRef(text(row.project_key));
        if (row.project_key !== null && !ref) {
          throw new ValidationError('Invalid project_key in scan snapshot');
        }
        const existingProject = ref
          ? db
              .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
              .get(ref.projectKey)
          : undefined;
        const projectId = ref ? (existingProject?.id ?? upsertProject(db, ref, now).id) : null;
        const identity = remotePath(deviceId, local);
        const targetPath = isLocalDevice ? local : identity;
        const remote = nullable(row.remote_url);
        const remoteRef = remote ? parseRepoRef(remote) : null;
        if (remoteRef && ref && remoteRef.projectKey !== ref.projectKey) {
          throw new ValidationError('remote_url does not match project_key');
        }

        db.prepare(
          `INSERT INTO checkout (
             project_id, kind, path, device_id, local_path, state, last_error, remote_url,
             last_fetch_at, refs_observed_at, default_branch, observed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET
             project_id = COALESCE(excluded.project_id, checkout.project_id),
             kind = excluded.kind,
             state = excluded.state,
             last_error = excluded.last_error,
             remote_url = CASE WHEN excluded.state = 'ok' THEN excluded.remote_url ELSE checkout.remote_url END,
             last_fetch_at = CASE WHEN excluded.state = 'ok' THEN excluded.last_fetch_at ELSE checkout.last_fetch_at END,
             refs_observed_at = CASE WHEN excluded.state = 'ok' THEN excluded.refs_observed_at ELSE checkout.refs_observed_at END,
             default_branch = CASE WHEN excluded.state = 'ok' THEN excluded.default_branch ELSE checkout.default_branch END,
             observed_at = excluded.observed_at,
             updated_at = excluded.updated_at`,
        ).run(
          projectId,
          kind,
          targetPath,
          isLocalDevice ? null : deviceId,
          isLocalDevice ? null : local,
          state,
          nullable(row.last_error, 1000),
          remoteRef?.remoteUrl ?? null,
          row.last_fetch_at == null ? null : timestamp(row.last_fetch_at),
          row.refs_observed_at == null ? null : timestamp(row.refs_observed_at),
          nullable(row.default_branch, 500),
          row.observed_at ? timestamp(row.observed_at) : now,
          now,
          now,
        );
        const saved = db
          .prepare<{ id: number; project_id: number | null }>(
            'SELECT id, project_id FROM checkout WHERE path = ?',
          )
          .get(targetPath)!;
        checkoutIds.set(local, { id: saved.id, projectId: saved.project_id, failed: state !== 'ok' });
      }

      const checkoutOf = (row: Row) => {
        const checkout = checkoutIds.get(pathField(row.checkout_path));
        if (!checkout) throw new ValidationError('Source references unknown checkout path');
        return checkout;
      };

      for (const row of branches) {
        const checkout = checkoutOf(row);
        if (checkout.failed) continue;
        db.prepare(
          `INSERT INTO branch (checkout_id, name, head_sha, upstream, ahead, behind, observed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(checkout_id, name) DO UPDATE SET
             head_sha = excluded.head_sha,
             upstream = excluded.upstream,
             ahead = excluded.ahead,
             behind = excluded.behind,
             observed_at = excluded.observed_at`,
        ).run(
          checkout.id,
          validateRef(text(row.name, 500)),
          sha(row.head_sha),
          nullable(row.upstream, 500),
          row.ahead == null ? null : integer(row.ahead),
          row.behind == null ? null : integer(row.behind),
          timestamp(row.observed_at),
        );
      }

      for (const row of sources) {
        const checkout = checkoutOf(row);
        if (checkout.failed) continue;
        const kind = text(row.kind, 20);
        if (!['doc', 'commit'].includes(kind)) {
          throw new ValidationError('Invalid source kind');
        }
        const sourcePath = nullable(row.path);
        if (
          kind === 'doc' &&
          (!sourcePath ||
            sourcePath.startsWith('/') ||
            /^[A-Za-z]:/.test(sourcePath) ||
            sourcePath.split(/[\\/]/).includes('..'))
        ) {
          throw new ValidationError('Doc path must be relative inside repository');
        }
        const commitSha = sha(row.commit_sha);
        if (kind === 'commit' && !commitSha) {
          throw new ValidationError('Commit source missing SHA');
        }
        const contentHash = nullable(row.content_digest, 64);
        if (contentHash !== null && !/^[a-f0-9]{64}$/.test(contentHash)) {
          throw new ValidationError('Invalid source content_digest');
        }
        const excerpt = prepareDoc(text(row.excerpt ?? '', 10_000)).excerpt;
        if (kind !== 'doc' && row.body_text != null) {
          throw new ValidationError('Non-doc sources must not upload body_text');
        }
        const documentBody =
          row.body_text == null ? null : prepareDoc(text(row.body_text, DOC_MAX_BYTES)).body;
        const observed = timestamp(row.observed_at);
        const sourceState = text(row.state, 20);
        if (!['available', 'stale', 'missing'].includes(sourceState)) {
          throw new ValidationError('Invalid source state');
        }
        const existing = db
          .prepare<{ id: number; observed_at: string }>(
            `SELECT id, observed_at FROM source
              WHERE kind = ? AND IFNULL(project_id, 0) = IFNULL(?, 0)
                AND ${kind === 'commit' ? 'commit_sha = ?' : 'path = ? AND content_digest = ?'}
              ORDER BY id DESC LIMIT 1`,
          )
          .get(
            kind,
            checkout.projectId,
            ...(kind === 'commit' ? [commitSha] : [sourcePath, contentHash]),
          );
        const latestDoc =
          kind === 'doc'
            ? db
                .prepare<{ observed_at: string | null }>(
                  `SELECT MAX(observed_at) AS observed_at FROM source
                    WHERE kind = 'doc' AND IFNULL(project_id, 0) = IFNULL(?, 0) AND path = ? AND state = 'available'`,
                )
                .get(checkout.projectId, sourcePath)
            : null;
        const stateToSave =
          sourceState === 'available' && latestDoc?.observed_at && latestDoc.observed_at > observed
            ? 'stale'
            : sourceState;

        if (existing) {
          if (observed >= existing.observed_at) {
            db.prepare(
              `UPDATE source
                  SET checkout_id = ?, observed_at = ?, excerpt = ?,
                      source_version = ?, state = ?, body_text = COALESCE(?, body_text)
                WHERE id = ?`,
            ).run(
              checkout.id,
              observed,
              excerpt,
              nullable(row.source_version, 128),
              stateToSave,
              documentBody,
              existing.id,
            );
          }
          if (kind === 'doc') {
            ensureSourceChunks(db, {
              sourceId: existing.id,
              projectId: checkout.projectId,
              path: sourcePath ?? '',
              body: documentBody,
              now,
            });
          }
          if (kind === 'doc' && stateToSave === 'available' && checkout.projectId !== null) {
            docProjects.add(checkout.projectId);
          }
        } else {
          const inserted = db
            .prepare(
              `INSERT INTO source (
                 kind, project_id, checkout_id, path, commit_sha, content_digest, excerpt,
                 byte_size, source_version, observed_at, state, body_text
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              kind,
              checkout.projectId,
              checkout.id,
              sourcePath,
              commitSha,
              contentHash,
              excerpt,
              row.byte_size == null ? null : integer(row.byte_size, 1024 * 1024),
              nullable(row.source_version, 128),
              observed,
              stateToSave,
              documentBody,
            );
          if (kind === 'doc') {
            ensureSourceChunks(db, {
              sourceId: Number(inserted.lastInsertRowid),
              projectId: checkout.projectId,
              path: sourcePath ?? '',
              body: documentBody,
              now,
            });
          }
          if (kind === 'doc' && stateToSave === 'available' && checkout.projectId !== null) {
            docProjects.add(checkout.projectId);
          }
        }
        if (kind === 'doc' && stateToSave === 'available') {
          db.prepare(
            `UPDATE source SET state = 'stale'
              WHERE kind = 'doc' AND IFNULL(project_id, 0) = IFNULL(?, 0)
                AND path = ? AND content_digest <> ? AND observed_at <= ? AND state = 'available'`,
          ).run(checkout.projectId, sourcePath, contentHash, observed);
        }
      }

      for (const row of activities) {
        const checkout = checkoutOf(row);
        if (checkout.failed) continue;
        const localDigest = text(row.payload_digest, 128);
        const remoteDigest = digest(`${deviceId}\0${row.checkout_path}\0${localDigest}`);
        const storedDigest = isLocalDevice ? localDigest : remoteDigest;
        const existing = db
          .prepare('SELECT id FROM activity WHERE payload_digest IN (?, ?)')
          .get(localDigest, remoteDigest);
        if (existing) continue;
        const head = sha(row.head_sha);
        const linked =
          head &&
          db
            .prepare(
              'SELECT 1 FROM item_branch WHERE project_id = ? AND commit_sha = ? LIMIT 1',
            )
            .get(checkout.projectId, head);
        if (linked) continue;
        db.prepare(
          `INSERT INTO activity (
             checkout_id, branch_name, window_start, window_end, commit_count,
             head_sha, subjects, files, payload_digest, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          checkout.id,
          text(row.branch_name, 500),
          timestamp(row.window_start),
          timestamp(row.window_end),
          integer(row.commit_count, 1_000_000),
          head,
          JSON.stringify(strings(row.subjects)),
          JSON.stringify(strings(row.files)),
          storedDigest,
          timestamp(row.created_at),
          now,
        );
      }

      for (const row of relations) {
        const sourceRef = parseRepoRef(text(row.source));
        const targetRef = parseRepoRef(text(row.target));
        if (!sourceRef || !targetRef) {
          throw new ValidationError('Invalid dependency relation projectKey');
        }
        const source = db
          .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
          .get(sourceRef.projectKey);
        const target = db
          .prepare<{ id: number }>('SELECT id FROM project WHERE project_key = ?')
          .get(targetRef.projectKey);
        if (!source || !target) {
          throw new ValidationError('Dependency relation references unregistered project');
        }
        db.prepare(
          `INSERT INTO project_relation (source_project_id, target_project_id, kind, label, note, created_at)
           VALUES (?, ?, 'dependency', 'source-module', ?, ?)
           ON CONFLICT(source_project_id, target_project_id, kind, label) DO NOTHING`,
        ).run(source.id, target.id, nullable(row.note), now);
      }

      for (const row of statuses) {
        const kind = text(row.target_kind, 20);
        if (!['root', 'checkout'].includes(kind)) {
          throw new ValidationError('Invalid collect_status target_kind');
        }
        const state = text(row.state, 20);
        if (!['pending', 'running', 'succeeded', 'failed'].includes(state)) {
          throw new ValidationError('Invalid collect_status state');
        }
        const local = pathField(row.target_ref);
        const targetRef = isLocalDevice ? local : remotePath(deviceId, local);
        db.prepare(
          `INSERT INTO collect_status (target_kind, target_ref, state, last_success_at, last_error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(target_kind, target_ref) DO UPDATE SET
             state = excluded.state,
             last_success_at = COALESCE(excluded.last_success_at, collect_status.last_success_at),
             last_error = excluded.last_error,
             updated_at = excluded.updated_at`,
        ).run(
          kind,
          targetRef,
          state,
          row.last_success_at == null ? null : timestamp(row.last_success_at),
          nullable(row.last_error, 1000),
          timestamp(row.updated_at),
        );
      }

      db.prepare(
        `INSERT INTO collector_device (id, sequence, digest, synced_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           sequence = excluded.sequence,
           digest = excluded.digest,
           synced_at = excluded.synced_at`,
      ).run(deviceId, sequence, contentDigest, now);

      if (indexedAt && body.complete) {
        const previousIndex = readMeta(db, 'last_index_at');
        if (!previousIndex || indexedAt > previousIndex) {
          writeMeta(db, 'last_index_at', indexedAt);
          writeMeta(db, 'last_refs_observed_at', indexedAt);
        }
      }
      enqueueSummaryJobs(db, { limit: 100_000 });
      return {
        reused: false,
        stale: false,
        checkouts: checkouts.length,
        sources: sources.length,
        deviceId,
      };
    },
  );

  if (docProjects.size > 0) {
    const keys = db
      .prepare<{ project_key: string }>(
        `SELECT project_key FROM project WHERE id IN (${[...docProjects].map(() => '?').join(',')})`,
      )
      .all(...docProjects)
      .map((row) => row.project_key);
    try {
      result.topics = autoProposeTopics(db, keys);
    } catch (error) {
      result.topics = {
        projects: keys.length,
        topics: 0,
        created: 0,
        errors: [
          { project: '*', error: error instanceof Error ? error.message : String(error) },
        ],
      };
    }
  }
  return result;
}
