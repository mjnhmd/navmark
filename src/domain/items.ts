import { createHash } from 'node:crypto';

import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import {
  buildLifecycleFeatureSignature,
  recordImplicitNegativeSample,
  recordWrongRepoCorrection,
} from './correctionLoop.js';
import {
  ConflictError,
  IdempotencyMismatchError,
  NotFoundError,
  ValidationError,
} from './errors.js';
import { itemKindFromId, nextItemId, nowIso } from './ids.js';
import { getBugOrigin, relationViewsForItem } from './itemRelations.js';
import { requireProject, resolveProject, syncFastProjectCache } from './projects.js';
import { branchRemoteLinks } from './remoteLinks.js';
import {
  ATTESTATION_TIERS,
  ITEM_KINDS,
  ITEM_STATUSES,
  type Actor,
  type AttestationTier,
  type Attribution,
  type DeliveryEntry,
  type EvidenceLevel,
  type EvidenceRef,
  type HistoryBackendKind,
  type Item,
  type ItemBranchLink,
  type ItemDetail,
  type ItemHistoryLink,
  type ItemKind,
  type ItemProjectLink,
  type ItemStatus,
  type ItemVerificationCheck,
  type RevisionEntry,
  type RootCause,
  type TrustedCommandSpec,
} from './types.js';

interface ItemRow {
  id: string;
  kind: ItemKind;
  title: string;
  description: string;
  status: ItemStatus;
  priority: number;
  acceptance: string | null;
  latest_progress: string | null;
  next_step: string | null;
  blocked_reason: string | null;
  impact: string | null;
  test_focus: string | null;
  reproduction_steps: string | null;
  tracker_type: string | null;
  tracker_key: string | null;
  tracker_url: string | null;
  metadata_json: string;
  version: number;
  created_at: string;
  updated_at: string;
}

interface RevisionRow {
  version: number;
  actor: string;
  source: string | null;
  field: string;
  old_value: string | null;
  new_value: string | null;
  at: string;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapItem(row: ItemRow): Item {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    acceptance: row.acceptance,
    latestProgress: row.latest_progress,
    nextStep: row.next_step,
    blockedReason: row.blocked_reason,
    impact: row.impact,
    testFocus: row.test_focus,
    reproductionSteps: row.reproduction_steps,
    trackerType: row.tracker_type,
    trackerKey: row.tracker_key,
    trackerUrl: row.tracker_url,
    metadata: parseJsonObject(row.metadata_json),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface ItemProjectInput {
  projectKey: string;
  note?: string;
  branch?: string;
  commitSha?: string;
  delivery?: DeliveryEntry[];
}

export interface CreateItemInput {
  kind: ItemKind;
  title: string;
  description?: string;
  status?: ItemStatus;
  priority?: number;
  acceptance?: string;
  latestProgress?: string;
  nextStep?: string;
  blockedReason?: string;
  impact?: string;
  testFocus?: string;
  reproductionSteps?: string;
  trackerType?: string;
  trackerKey?: string;
  trackerUrl?: string;
  metadata?: Record<string, unknown>;
  actor?: Actor;
  source?: string;
  idempotencyKey?: string;
  reuseId?: string;
  projects?: Array<ItemProjectInput | string>;
}

export interface UpdateItemInput {
  title?: string;
  description?: string;
  status?: ItemStatus;
  priority?: number;
  acceptance?: string | null;
  latestProgress?: string | null;
  nextStep?: string | null;
  blockedReason?: string | null;
  impact?: string | null;
  testFocus?: string | null;
  reproductionSteps?: string | null;
  trackerType?: string | null;
  trackerKey?: string | null;
  trackerUrl?: string | null;
}

const UPDATE_FIELD_COLUMNS: Record<keyof UpdateItemInput, string> = {
  title: 'title',
  description: 'description',
  status: 'status',
  priority: 'priority',
  acceptance: 'acceptance',
  latestProgress: 'latest_progress',
  nextStep: 'next_step',
  blockedReason: 'blocked_reason',
  impact: 'impact',
  testFocus: 'test_focus',
  reproductionSteps: 'reproduction_steps',
  trackerType: 'tracker_type',
  trackerKey: 'tracker_key',
  trackerUrl: 'tracker_url',
};

export function getItem(db: Db, idOrPrefix: string): Item {
  const item = findItem(db, idOrPrefix);
  if (!item) throw new NotFoundError(`Item not found: ${idOrPrefix}`);
  return item;
}

export function findItem(db: Db, idOrPrefix: string): Item | null {
  const raw = idOrPrefix.trim().toUpperCase();
  if (!raw) return null;
  const exact = db
    .prepare<ItemRow>('SELECT * FROM item WHERE upper(id) = ?')
    .get(raw);
  if (exact) return mapItem(exact);
  const like = db
    .prepare<ItemRow>('SELECT * FROM item WHERE upper(id) LIKE ? ORDER BY id LIMIT 2')
    .all(`${raw}%`);
  if (like.length === 1 && like[0]) return mapItem(like[0]);
  return null;
}

export function listItems(
  db: Db,
  filter: {
    statuses?: ItemStatus[];
    kinds?: ItemKind[];
    projectKey?: string;
    limit?: number;
    orderBy?: 'updated' | 'created';
    q?: string;
    blockedOnly?: boolean;
  } = {},
): Item[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.statuses?.length) {
    clauses.push(`i.status IN (${filter.statuses.map(() => '?').join(',')})`);
    params.push(...filter.statuses);
  }
  if (filter.kinds?.length) {
    clauses.push(`i.kind IN (${filter.kinds.map(() => '?').join(',')})`);
    params.push(...filter.kinds);
  }
  if (filter.projectKey) {
    const project = resolveProject(db, filter.projectKey);
    if (!project) return [];
    clauses.push('i.id IN (SELECT item_id FROM item_project WHERE project_id = ?)');
    params.push(project.id);
  }
  if (filter.q) {
    clauses.push('(i.title LIKE ? OR i.description LIKE ? OR i.id LIKE ? OR COALESCE(i.tracker_key, \'\') LIKE ?)');
    const like = `%${filter.q}%`;
    params.push(like, like, like, like);
  }
  if (filter.blockedOnly) {
    clauses.push("i.blocked_reason IS NOT NULL AND trim(i.blocked_reason) <> ''");
  }
  const order = filter.orderBy === 'created' ? 'i.created_at DESC' : 'i.updated_at DESC';
  const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
  const sql = `SELECT i.* FROM item i ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
               ORDER BY ${order} LIMIT ${limit}`;
  const rows = db.prepare<ItemRow>(sql).all(...params);
  return attachProjectKeys(db, rows.map(mapItem));
}

export function attachProjectKeys(db: Db, items: Item[]): Item[] {
  if (items.length === 0) return items;
  const placeholders = items.map(() => '?').join(',');
  const links = db
    .prepare<{ item_id: string; project_key: string }>(
      `SELECT ip.item_id, p.project_key
         FROM item_project ip
         JOIN project p ON p.id = ip.project_id
        WHERE ip.item_id IN (${placeholders})
        ORDER BY p.project_key`,
    )
    .all(...items.map((item) => item.id));

  const byItem = new Map<string, string[]>();
  for (const link of links) {
    const bucket = byItem.get(link.item_id) ?? [];
    bucket.push(link.project_key);
    byItem.set(link.item_id, bucket);
  }
  return items.map((item) => ({ ...item, projectKeys: byItem.get(item.id) ?? [] }));
}

function requireStatus(value: string): ItemStatus {
  if (!(ITEM_STATUSES as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid status: ${value} (allowed: ${ITEM_STATUSES.join(' / ')})`);
  }
  return value as ItemStatus;
}

function requireKind(value: string): ItemKind {
  if (!(ITEM_KINDS as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid item kind: ${value} (allowed: ${ITEM_KINDS.join(' / ')})`);
  }
  return value as ItemKind;
}

function logRevision(
  db: Db,
  itemId: string,
  version: number,
  actor: Actor,
  source: string | null,
  field: string,
  oldValue: unknown,
  newValue: unknown,
  at: string,
): void {
  db.prepare(
    `INSERT INTO item_revision (item_id, version, actor, source, field, old_value, new_value, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    itemId,
    version,
    actor,
    source,
    field,
    oldValue == null ? null : String(oldValue),
    newValue == null ? null : String(newValue),
    at,
  );
}

export function reindexItem(db: Db, itemId: string): void {
  const item = db.prepare<ItemRow>('SELECT * FROM item WHERE id = ?').get(itemId);
  db.prepare('DELETE FROM item_fts WHERE item_id = ?').run(itemId);
  if (!item) return;
  const projectKeys = db
    .prepare<{ project_key: string; alias: string | null }>(
      `SELECT p.project_key, p.alias FROM item_project ip JOIN project p ON p.id = ip.project_id
        WHERE ip.item_id = ?`,
    )
    .all(itemId)
    .map((p) => `${p.project_key} ${p.alias ?? ''}`.trim())
    .join('\n');
  const body = [
    item.description,
    item.acceptance ?? '',
    item.latest_progress ?? '',
    item.next_step ?? '',
    item.blocked_reason ?? '',
    item.impact ?? '',
    item.test_focus ?? '',
    item.reproduction_steps ?? '',
    item.tracker_key ?? '',
    projectKeys,
  ]
    .filter((s) => s && s.length > 0)
    .join('\n');
  db.prepare('INSERT INTO item_fts (item_id, title, body) VALUES (?, ?, ?)').run(
    itemId,
    item.title,
    body,
  );
}

function readIdempotent<T>(db: Db, scope: string, key: string, requestHash: string): T | null {
  const row = db
    .prepare<{ request_hash: string; response_json: string }>(
      'SELECT request_hash, response_json FROM idempotency WHERE scope = ? AND key = ?',
    )
    .get(scope, key);
  if (!row) return null;
  if (row.request_hash !== requestHash) {
    throw new IdempotencyMismatchError(
      `Idempotency key '${key}' was already used with different request parameters`,
    );
  }
  return JSON.parse(row.response_json) as T;
}

function writeIdempotent(
  db: Db,
  scope: string,
  key: string,
  requestHash: string,
  response: unknown,
  at: string,
): void {
  db.prepare(
    `INSERT INTO idempotency (scope, key, request_hash, response_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scope, key) DO UPDATE SET
       request_hash = excluded.request_hash,
       response_json = excluded.response_json`,
  ).run(scope, key, requestHash, JSON.stringify(response), at);
}

function requestHashOf(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input ?? {})).digest('hex').slice(0, 24);
}

export interface CreateItemResult {
  item: Item;
  created: boolean;
  reused: boolean;
  idempotentReplay: boolean;
}

export function createItem(db: Db, input: CreateItemInput): CreateItemResult {
  const kind = requireKind(input.kind ?? (input.reuseId ? itemKindFromId(input.reuseId) ?? '' : ''));
  const title = (input.title ?? '').trim();
  if (!title) throw new ValidationError('Item title cannot be empty');
  if (kind !== 'bug' && input.reproductionSteps?.trim()) {
    throw new ValidationError('Reproduction steps may only be recorded on bug items');
  }
  const status = input.status ? requireStatus(input.status) : 'developing';
  const actor = input.actor ?? 'human';
  const blockedReason = input.blockedReason?.trim() || null;

  const scope = 'item.create';
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const hash = requestHashOf({
    kind,
    title,
    projects: input.projects ?? [],
    ...(input.reproductionSteps !== undefined ? { reproductionSteps: input.reproductionSteps } : {}),
  });
  if (idempotencyKey) {
    const replay = readIdempotent<CreateItemResult>(db, scope, idempotencyKey, hash);
    if (replay) {
      if (db.prepare('SELECT 1 FROM deleted_item WHERE item_id = ?').get(replay.item.id)) {
        throw new ValidationError(
          `Item ${replay.item.id} from original idempotency key was deleted; use a fresh idempotency key`,
        );
      }
      return { ...replay, idempotentReplay: true };
    }
  }

  return withTx(db, () => {
    const now = nowIso();
    if (input.reuseId) {
      const existing = findItem(db, input.reuseId);
      if (existing) {
        return { item: existing, created: false, reused: true, idempotentReplay: false };
      }
    }

    const id = input.reuseId?.trim().toUpperCase() || nextItemId(db, kind);
    if (itemKindFromId(id) !== kind) {
      throw new ValidationError(`Item ID ${id} does not match kind ${kind}`);
    }
    const exists = db.prepare('SELECT 1 FROM item WHERE id = ?').get(id);
    if (exists) throw new ConflictError(`Item ${id} already exists`, getItem(db, id).version, ['id']);
    if (db.prepare('SELECT 1 FROM deleted_item WHERE item_id = ?').get(id)) {
      throw new ValidationError(`Item ID ${id} was previously deleted and cannot be reused`);
    }

    db.prepare(
      `INSERT INTO item (
         id, kind, title, description, status, priority, acceptance, latest_progress,
         next_step, blocked_reason, impact, test_focus, reproduction_steps,
         tracker_type, tracker_key, tracker_url, metadata_json, version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      id,
      kind,
      title,
      input.description ?? '',
      status,
      input.priority ?? 2,
      input.acceptance ?? null,
      input.latestProgress ?? null,
      input.nextStep ?? null,
      blockedReason,
      input.impact ?? null,
      input.testFocus ?? null,
      input.reproductionSteps ?? null,
      input.trackerType?.trim() || null,
      input.trackerKey?.trim() || null,
      input.trackerUrl?.trim() || null,
      JSON.stringify(input.metadata ?? {}),
      now,
      now,
    );

    logRevision(db, id, 1, actor, input.source ?? 'cli:item.new', 'title', null, title, now);
    logRevision(
      db,
      id,
      1,
      actor,
      input.source ?? 'cli:item.new',
      'description',
      null,
      input.description ?? '',
      now,
    );
    logRevision(db, id, 1, actor, input.source ?? 'cli:item.new', 'status', null, status, now);
    if (input.reproductionSteps?.trim()) {
      logRevision(
        db,
        id,
        1,
        actor,
        input.source ?? 'cli:item.new',
        'reproductionSteps',
        null,
        input.reproductionSteps,
        now,
      );
    }

    for (const rawProj of input.projects ?? []) {
      const p: ItemProjectInput = typeof rawProj === 'string' ? { projectKey: rawProj } : rawProj;
      const project = requireProject(db, p.projectKey);
      db.prepare(
        `INSERT INTO item_project (item_id, project_id, note, delivery, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id, project_id) DO UPDATE SET
           note = excluded.note,
           delivery = excluded.delivery,
           updated_at = excluded.updated_at`,
      ).run(id, project.id, p.note ?? null, JSON.stringify(p.delivery ?? []), now, now);
      if (p.branch) {
        addBranchLink(db, id, {
          projectKey: p.projectKey,
          branchName: p.branch,
          commitSha: p.commitSha,
        });
      }
      syncFastProjectCache(db, project.projectKey);
    }

    reindexItem(db, id);
    const result: CreateItemResult = {
      item: getItem(db, id),
      created: true,
      reused: Boolean(input.reuseId),
      idempotentReplay: false,
    };
    if (idempotencyKey) writeIdempotent(db, scope, idempotencyKey, hash, result, now);
    return result;
  });
}

export interface UpdateItemOptions {
  actor?: Actor;
  source?: string;
  expectVersion?: number;
  idempotencyKey?: string;
}

const ITEM_STATUS_RANK: Record<ItemStatus, number> = {
  developing: 0,
  pending_test: 1,
  testing: 2,
  pending_release: 3,
  released: 4,
};
const AI_MISJUDGMENT_WINDOW_MS = 2 * 60 * 60 * 1000;

function handleHumanBackwardStatusTransition(
  db: Db,
  itemId: string,
  oldStatus: ItemStatus,
  newStatus: ItemStatus,
  patch: UpdateItemInput,
  now: string,
): void {
  try {
    const recentAiStep = db
      .prepare<{
        id: number;
        action: string;
        title: string;
        reason: string | null;
        undo_payload_json: string | null;
        created_at: string;
      }>(
        `SELECT id, action, title, reason, undo_payload_json, created_at
           FROM automation_step
          WHERE target_kind = 'item'
            AND target_id = ?
            AND module = 'board_lifecycle'
            AND action IN ('auto_advance_status', 'auto_advance_item', 'auto_release_item')
            AND status = 'ok'
            AND undone_at IS NULL
          ORDER BY id DESC
          LIMIT 1`,
      )
      .get(itemId);

    const projRow = db
      .prepare<{ project_key: string }>(
        `SELECT p.project_key FROM item_project ip JOIN project p ON p.id = ip.project_id
          WHERE ip.item_id = ? ORDER BY p.project_key LIMIT 1`,
      )
      .get(itemId);
    const projectKey = projRow?.project_key ?? null;

    let isFastMisjudgment = false;
    if (recentAiStep) {
      const ageMs = Date.parse(now) - Date.parse(recentAiStep.created_at);
      const hasNewBranchCommit = Boolean(
        db
          .prepare('SELECT 1 FROM item_branch WHERE item_id = ? AND observed_at > ? LIMIT 1')
          .get(itemId, recentAiStep.created_at),
      );
      const hasNewSessionActivity = Boolean(
        db
          .prepare(
            'SELECT 1 FROM agent_session WHERE item_id = ? AND COALESCE(external_updated_at, updated_at) > ? LIMIT 1',
          )
          .get(itemId, recentAiStep.created_at),
      );
      const hasExplicitQaBlock = Boolean(patch.blockedReason?.trim());
      isFastMisjudgment =
        Number.isFinite(ageMs) &&
        ageMs >= 0 &&
        ageMs <= AI_MISJUDGMENT_WINDOW_MS &&
        !hasNewBranchCommit &&
        !hasNewSessionActivity &&
        !hasExplicitQaBlock;
    }

    if (isFastMisjudgment && recentAiStep) {
      let parsedUndo: { signalDigest?: string | null } = {};
      if (recentAiStep.undo_payload_json) {
        try {
          parsedUndo = JSON.parse(recentAiStep.undo_payload_json) as {
            signalDigest?: string | null;
          };
        } catch {
          parsedUndo = {};
        }
      }
      const propRow = db
        .prepare<{ id: number; signal_digest: string | null }>(
          'SELECT id, signal_digest FROM lifecycle_proposal WHERE step_id = ? LIMIT 1',
        )
        .get(recentAiStep.id);
      const sigDigest = parsedUndo.signalDigest ?? propRow?.signal_digest ?? `step_${recentAiStep.id}`;

      db.prepare('UPDATE automation_step SET undone_at = ?, undone_reason = ? WHERE id = ?').run(
        now,
        `Human reverted status from ${oldStatus} back to ${newStatus} within 2h correction window`,
        recentAiStep.id,
      );
      if (propRow) {
        db.prepare(
          `UPDATE lifecycle_proposal SET state = 'dismissed', signal_digest = ?, resolved_at = ? WHERE id = ?`,
        ).run(sigDigest, now, propRow.id);
      }
      recordImplicitNegativeSample(db, {
        module: 'board_lifecycle',
        projectKey,
        sourceKind: 'manual_status_rollback',
        sourceRef: `step_rollback:${recentAiStep.id}`,
        targetKind: 'item',
        targetId: itemId,
        aiWrongAction: `${newStatus}->${oldStatus}`,
        humanRightAction: `${oldStatus}->${newStatus}`,
        featureSignature: buildLifecycleFeatureSignature(itemId, newStatus, oldStatus, sigDigest),
        signalDigest: sigDigest,
        contextSnapshot: { stepId: recentAiStep.id, reason: recentAiStep.reason },
        counterExample: `${itemId} was prematurely advanced to ${oldStatus} (${(recentAiStep.reason ?? 'auto').slice(0, 48)}) and manually reverted to ${newStatus} within 2h`,
      });
      return;
    }

    db.prepare(
      `DELETE FROM lifecycle_proposal WHERE item_id = ? AND current_status = ? AND state = 'dismissed'`,
    ).run(itemId, newStatus);

    const latestHarvest = db
      .prepare<{
        session_id: string;
        commit_shas_json: string;
        review_verdict: string | null;
        rework_commits_count: number;
      }>(
        'SELECT session_id, commit_shas_json, review_verdict, rework_commits_count FROM session_harvest WHERE item_id = ? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(itemId);

    if (latestHarvest) {
      const nextDigest = createHash('sha256')
        .update(
          `${latestHarvest.commit_shas_json}|${latestHarvest.review_verdict ?? ''}|${latestHarvest.rework_commits_count}|reworked`,
        )
        .digest('hex')
        .slice(0, 16);
      db.prepare(
        `UPDATE session_harvest
            SET human_outcome = 'reworked',
                distilled_digest = ?,
                distilled_at = NULL,
                updated_at = ?
          WHERE session_id = ?`,
      ).run(nextDigest, now, latestHarvest.session_id);

      const prematureHelped = db
        .prepare<{ id: number; rule_id: number }>(
          `SELECT id, rule_id FROM rule_evaluation WHERE session_id = ? AND verdict = 'helped'`,
        )
        .all(latestHarvest.session_id);
      for (const ev of prematureHelped) {
        db.prepare(
          `UPDATE rule_evaluation
              SET verdict = 'confounded',
                  evidence = 'Subsequent QA rework bounce invalidated premature helped verdict',
                  evaluated_at = ?
            WHERE id = ?`,
        ).run(now, ev.id);
        db.prepare(
          `UPDATE rule
              SET helped_count = MAX(0, helped_count - 1),
                  confounded_count = confounded_count + 1,
                  updated_at = ?
            WHERE id = ?`,
        ).run(now, ev.rule_id);
      }
    }

    if (recentAiStep || latestHarvest) {
      db.prepare(
        `INSERT INTO automation_step (
           run_id, stage, module, action, target_kind, target_id,
           title, reason, evidence_json, status, created_at
         ) VALUES (NULL, 'fetch', 'board_lifecycle', 'business_rework_bounce', 'item', ?, ?, ?, '[]', 'ok', ?)`,
      ).run(
        itemId,
        `${itemId} returned to ${newStatus} (normal QA/business rework bounce)`,
        patch.blockedReason?.trim() || `Normal rework from ${oldStatus} to ${newStatus}`,
        now,
      );
    }
  } catch {
    // non-fatal on minimal fixtures
  }
}

export function updateItem(
  db: Db,
  idOrPrefix: string,
  patch: UpdateItemInput,
  opts: UpdateItemOptions = {},
): Item {
  const current = getItem(db, idOrPrefix);
  const actor = opts.actor ?? 'human';

  const fields = (Object.keys(patch) as Array<keyof UpdateItemInput>).filter(
    (k) => patch[k] !== undefined,
  );
  if (fields.length === 0) throw new ValidationError('No fields provided for update');
  if (patch.title !== undefined && !patch.title.trim()) {
    throw new ValidationError('Item title cannot be empty');
  }
  if (current.kind !== 'bug' && patch.reproductionSteps?.trim()) {
    throw new ValidationError('Reproduction steps may only be recorded on bug items');
  }
  if (
    patch.priority !== undefined &&
    (!Number.isInteger(patch.priority) || patch.priority < 0 || patch.priority > 3)
  ) {
    throw new ValidationError('Priority must be an integer between 0 and 3');
  }

  const hash = requestHashOf({ id: current.id, patch });
  if (opts.idempotencyKey) {
    const replay = readIdempotent<Item>(db, 'item.update', opts.idempotencyKey, hash);
    if (replay) return replay;
  }

  if (patch.status !== undefined) requireStatus(patch.status);

  return withTx(db, () => {
    if (opts.expectVersion !== undefined && opts.expectVersion !== current.version) {
      throw new ConflictError(
        `Item ${current.id} version conflict: current version is ${current.version}, expected ${opts.expectVersion}`,
        current.version,
        fields,
      );
    }
    const now = nowIso();
    const nextVersion = current.version + 1;
    const assignments: string[] = [];
    const params: unknown[] = [];
    for (const field of fields) {
      const column = UPDATE_FIELD_COLUMNS[field];
      const value = patch[field];
      assignments.push(`${column} = ?`);
      params.push(typeof value === 'string' ? value : value ?? null);
      const oldValue = (current as unknown as Record<string, unknown>)[field];
      logRevision(
        db,
        current.id,
        nextVersion,
        actor,
        opts.source ?? 'cli:item.update',
        field,
        oldValue,
        value,
        now,
      );
    }
    assignments.push('version = ?', 'updated_at = ?');
    params.push(nextVersion, now, current.id);
    db.prepare(`UPDATE item SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
    reindexItem(db, current.id);

    if (
      actor === 'human' &&
      opts.source !== 'automation:undo' &&
      patch.status !== undefined &&
      ITEM_STATUS_RANK[patch.status] < ITEM_STATUS_RANK[current.status]
    ) {
      handleHumanBackwardStatusTransition(db, current.id, current.status, patch.status, patch, now);
    }

    const updated = getItem(db, current.id);
    if (opts.idempotencyKey) {
      writeIdempotent(db, 'item.update', opts.idempotencyKey, hash, updated, now);
    }
    return updated;
  });
}

export function addBranchLink(
  db: Db,
  idOrPrefix: string,
  input: { projectKey?: string; branchName: string; commitSha?: string; checkoutId?: number },
): ItemBranchLink {
  const item = getItem(db, idOrPrefix);
  const branchName = input.branchName.trim();
  if (!branchName) throw new ValidationError('Branch name cannot be empty');
  const project = input.projectKey ? requireProject(db, input.projectKey) : null;
  if (project) {
    addProjectLink(db, item.id, { projectKey: project.projectKey });
    if (input.commitSha) {
      const source = db
        .prepare<{ id: number }>(
          "SELECT id FROM source WHERE project_id = ? AND kind = 'commit' AND commit_sha = ?",
        )
        .get(project.id, input.commitSha);
      if (source) {
        linkEvidence(db, item.id, {
          sourceId: source.id,
          role: 'implementation',
          note: `Linked commit on branch ${branchName}`,
        });
      }
    }
  }

  const explicitCheckout =
    input.checkoutId === undefined
      ? undefined
      : db
          .prepare<{ id: number }>('SELECT id FROM checkout WHERE id = ? AND project_id = ?')
          .get(input.checkoutId, project?.id ?? null);
  if (input.checkoutId !== undefined && !explicitCheckout) {
    throw new ValidationError('Checkout does not belong to selected project');
  }
  const checkout =
    explicitCheckout ??
    (project
      ? db
          .prepare<{ id: number }>(
            `SELECT id FROM checkout WHERE project_id = ? AND kind = 'clone'
              ORDER BY (device_id IS NULL) DESC, state = 'ok' DESC, id LIMIT 1`,
          )
          .get(project.id)
      : undefined);

  const now = nowIso();
  const duplicate = db
    .prepare<{ id: number }>(
      `SELECT id FROM item_branch
        WHERE item_id = ? AND project_id IS ? AND checkout_id IS ? AND branch_name = ? AND commit_sha IS ?`,
    )
    .get(
      item.id,
      project?.id ?? null,
      checkout?.id ?? null,
      branchName,
      input.commitSha ?? null,
    );
  if (duplicate) {
    return {
      id: duplicate.id,
      projectKey: project?.projectKey ?? null,
      branchName,
      commitSha: input.commitSha ?? null,
      observedAt: now,
    };
  }

  db.prepare(
    `INSERT INTO item_branch (item_id, project_id, checkout_id, branch_name, commit_sha, observed_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    item.id,
    project?.id ?? null,
    checkout?.id ?? null,
    branchName,
    input.commitSha ?? null,
    now,
    now,
  );
  const row = db
    .prepare<{
      id: number;
      project_id: number | null;
      branch_name: string;
      commit_sha: string | null;
      observed_at: string;
    }>('SELECT * FROM item_branch WHERE item_id = ? ORDER BY id DESC LIMIT 1')
    .get(item.id)!;

  return {
    id: row.id,
    projectKey: project?.projectKey ?? null,
    branchName: row.branch_name,
    commitSha: row.commit_sha,
    observedAt: row.observed_at,
  };
}

export function addProjectLink(
  db: Db,
  idOrPrefix: string,
  input: { projectKey: string; note?: string; delivery?: DeliveryEntry[] },
): ItemProjectLink {
  const item = getItem(db, idOrPrefix);
  const project = requireProject(db, input.projectKey);
  const now = nowIso();
  db.prepare(
    `INSERT INTO item_project (item_id, project_id, note, delivery, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(item_id, project_id) DO UPDATE SET
       note = COALESCE(excluded.note, item_project.note),
       updated_at = excluded.updated_at`,
  ).run(item.id, project.id, input.note ?? null, JSON.stringify(input.delivery ?? []), now, now);
  reindexItem(db, item.id);
  syncFastProjectCache(db, project.projectKey);
  return loadProjects(db, item.id).find((link) => link.projectId === project.id)!;
}

export function reassignItemProject(
  db: Db,
  idOrPrefix: string,
  input: {
    fromProjectKey?: string | null;
    toProjectKey: string;
    note?: string;
    reason?: string | null;
    actor?: Actor;
    recordCorrection?: boolean;
  },
): {
  link: ItemProjectLink;
  replacedProjectKey: string | null;
  negativeSampleId: number | null;
  consolidatedNoteId: number | null;
} {
  const item = getItem(db, idOrPrefix);
  const target = requireProject(db, input.toProjectKey);
  const currentLinks = loadProjects(db, item.id);
  const actor = input.actor ?? 'human';
  const now = nowIso();

  let replacedLink: ItemProjectLink | null = null;
  if (input.fromProjectKey?.trim()) {
    const fromProj = resolveProject(db, input.fromProjectKey.trim());
    if (fromProj && fromProj.id !== target.id) {
      replacedLink = currentLinks.find((l) => l.projectId === fromProj.id) ?? null;
    }
  } else if (currentLinks.length === 1 && currentLinks[0]!.projectId !== target.id) {
    replacedLink = currentLinks[0]!;
  }

  const prevKeys = currentLinks.map((l) => l.projectKey);
  let negativeSampleId: number | null = null;
  let consolidatedNoteId: number | null = null;

  withTx(db, () => {
    if (replacedLink) {
      db.prepare('DELETE FROM item_project WHERE item_id = ? AND project_id = ?').run(
        item.id,
        replacedLink.projectId,
      );
    }
    db.prepare(
      `INSERT INTO item_project (item_id, project_id, note, delivery, created_at, updated_at)
       VALUES (?, ?, ?, '[]', ?, ?)
       ON CONFLICT(item_id, project_id) DO UPDATE SET
         note = COALESCE(excluded.note, item_project.note),
         updated_at = excluded.updated_at`,
    ).run(item.id, target.id, input.note ?? null, now, now);

    const nextKeys = loadProjects(db, item.id).map((l) => l.projectKey);
    if (prevKeys.join(',') !== nextKeys.join(',')) {
      const nextVersion = item.version + 1;
      db.prepare('UPDATE item SET version = ?, updated_at = ? WHERE id = ?').run(
        nextVersion,
        now,
        item.id,
      );
      logRevision(
        db,
        item.id,
        nextVersion,
        actor,
        'project_reassign',
        'projects',
        prevKeys.join(', '),
        nextKeys.join(', '),
        now,
      );
    }

    const shouldRecord =
      replacedLink !== null &&
      (input.recordCorrection === true || (input.recordCorrection !== false && actor === 'human'));
    if (shouldRecord && replacedLink) {
      const corr = recordWrongRepoCorrection(db, {
        fromProjectKey: replacedLink.projectKey,
        toProjectKey: target.projectKey,
        sourceKind: actor === 'human' ? 'manual_project_reassign' : 'wrong_repo_reroute',
        sourceRef: `reassign:${item.id}:${replacedLink.projectKey}->${target.projectKey}`,
        itemId: item.id,
        title: item.title,
        reason: input.reason ?? `Reassigned ${item.id} from ${replacedLink.projectKey} to ${target.projectKey}`,
        evidenceVerified: false,
      });
      negativeSampleId = corr.sample.id;
      consolidatedNoteId = corr.consolidatedNoteId;
    }
  });

  reindexItem(db, item.id);
  if (replacedLink) syncFastProjectCache(db, replacedLink.projectKey);
  syncFastProjectCache(db, target.projectKey);

  const link = loadProjects(db, item.id).find((l) => l.projectId === target.id)!;
  return {
    link,
    replacedProjectKey: replacedLink?.projectKey ?? null,
    negativeSampleId,
    consolidatedNoteId,
  };
}

export function setDelivery(
  db: Db,
  idOrPrefix: string,
  projectKey: string,
  delivery: DeliveryEntry[],
): ItemProjectLink {
  const item = getItem(db, idOrPrefix);
  const project = requireProject(db, projectKey);
  const link = db
    .prepare('SELECT 1 FROM item_project WHERE item_id = ? AND project_id = ?')
    .get(item.id, project.id);
  if (!link) throw new NotFoundError(`Item ${item.id} is not linked to project ${project.projectKey}`);
  db.prepare(
    'UPDATE item_project SET delivery = ?, updated_at = ? WHERE item_id = ? AND project_id = ?',
  ).run(JSON.stringify(delivery), nowIso(), item.id, project.id);
  return { projectKey: project.projectKey, projectId: project.id, note: null, delivery };
}

export function linkEvidence(
  db: Db,
  idOrPrefix: string,
  input: { sourceId: number; role?: string; note?: string },
): EvidenceRef {
  const item = getItem(db, idOrPrefix);
  if (!db.prepare('SELECT id FROM source WHERE id = ?').get(input.sourceId)) {
    throw new NotFoundError(`Source not found: ${input.sourceId}`);
  }
  const existing = db
    .prepare('SELECT id FROM item_evidence WHERE item_id = ? AND source_id = ?')
    .get(item.id, input.sourceId);
  if (existing) return loadEvidence(db, item.id).find((r) => r.id === input.sourceId)!;

  db.prepare(
    'INSERT INTO item_evidence (item_id, source_id, role, note, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(item.id, input.sourceId, input.role ?? 'context', input.note ?? null, nowIso());
  const ref = loadEvidence(db, item.id).find((r) => r.id === input.sourceId);
  if (!ref) throw new NotFoundError(`Source not found: ${input.sourceId}`);
  return ref;
}

function loadEvidence(db: Db, itemId: string): EvidenceRef[] {
  const rows = db
    .prepare<{
      id: number;
      kind: string;
      path: string | null;
      commit_sha: string | null;
      source_version: string | null;
      content_digest: string | null;
      excerpt: string | null;
      observed_at: string;
      state: string;
      role: string;
      note: string | null;
    }>(
      `SELECT s.id, s.kind, s.path, s.commit_sha, s.source_version, s.content_digest, s.excerpt,
              s.observed_at, s.state, e.role, e.note
         FROM item_evidence e JOIN source s ON s.id = e.source_id
        WHERE e.item_id = ? ORDER BY s.observed_at DESC, s.id DESC`,
    )
    .all(itemId);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    path: r.path,
    commitSha: r.commit_sha,
    sourceVersion: r.source_version,
    contentDigest: r.content_digest,
    excerpt: r.excerpt,
    observedAt: r.observed_at,
    state: r.state,
    role: r.role,
    note: r.note,
  }));
}

function loadProjects(db: Db, itemId: string): ItemProjectLink[] {
  const rows = db
    .prepare<{ project_key: string; id: number; note: string | null; delivery: string }>(
      `SELECT p.project_key, p.id, ip.note, ip.delivery
         FROM item_project ip JOIN project p ON p.id = ip.project_id
        WHERE ip.item_id = ? ORDER BY p.project_key`,
    )
    .all(itemId);
  return rows.map((r) => ({
    projectKey: r.project_key,
    projectId: r.id,
    note: r.note,
    delivery: JSON.parse(r.delivery) as DeliveryEntry[],
  }));
}

function loadBranches(db: Db, itemId: string): ItemBranchLink[] {
  const rows = db
    .prepare<{
      id: number;
      checkout_id: number | null;
      branch_name: string;
      commit_sha: string | null;
      observed_at: string;
      project_key: string | null;
      remote_url: string | null;
      default_branch: string | null;
    }>(
      `SELECT ib.id, ib.checkout_id, ib.branch_name, ib.commit_sha, ib.observed_at, p.project_key,
              c.remote_url, c.default_branch
         FROM item_branch ib
         LEFT JOIN project p ON p.id = ib.project_id
         LEFT JOIN checkout c ON c.id = ib.checkout_id
        WHERE ib.item_id = ? ORDER BY ib.id`,
    )
    .all(itemId);

  return rows.map((r) => {
    const links = branchRemoteLinks({
      remoteUrl: r.remote_url,
      defaultBranch: r.default_branch,
      branchName: r.branch_name,
      commitSha: r.commit_sha,
    });
    return {
      id: r.id,
      checkoutId: r.checkout_id,
      projectKey: r.project_key,
      branchName: r.branch_name,
      commitSha: r.commit_sha,
      observedAt: r.observed_at,
      repoUrl: links.repoUrl,
      branchUrl: links.branchUrl,
      compareUrl: links.compareUrl,
      baseBranch: links.baseBranch,
      compareNote: links.compareNote,
    };
  });
}

function loadRevisions(db: Db, itemId: string): RevisionEntry[] {
  const rows = db
    .prepare<RevisionRow>(
      'SELECT version, actor, source, field, old_value, new_value, at FROM item_revision WHERE item_id = ? ORDER BY id DESC LIMIT 50',
    )
    .all(itemId);
  return rows.map((r) => ({
    version: r.version,
    actor: r.actor,
    source: r.source,
    field: r.field,
    oldValue: r.old_value,
    newValue: r.new_value,
    at: r.at,
  }));
}

function loadAttributions(db: Db, bugItemId: string): Attribution[] {
  const rows = db
    .prepare<{
      id: number;
      candidate_item_id: string | null;
      candidate_commit_sha: string | null;
      level: EvidenceLevel;
      basis: string;
      counter_evidence: string | null;
      missing_evidence: string | null;
      observed_at: string;
    }>(
      `SELECT id, candidate_item_id, candidate_commit_sha, level, basis, counter_evidence,
              missing_evidence, observed_at
         FROM attribution WHERE bug_item_id = ? ORDER BY observed_at DESC, id DESC`,
    )
    .all(bugItemId);
  return rows.map((r) => ({
    id: r.id,
    candidateItemId: r.candidate_item_id,
    candidateCommitSha: r.candidate_commit_sha,
    level: r.level,
    basis: r.basis,
    counterEvidence: r.counter_evidence,
    missingEvidence: r.missing_evidence,
    observedAt: r.observed_at,
  }));
}

function loadRootCauses(db: Db, bugItemId: string): RootCause[] {
  const rows = db
    .prepare<{
      id: number;
      bug_item_id: string;
      category: string;
      mechanism: string;
      scope: string | null;
      avoidance: string | null;
      verification: string | null;
      state: RootCause['state'];
      trajectory_digest: string | null;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM root_cause WHERE bug_item_id = ? ORDER BY id DESC')
    .all(bugItemId);

  return rows.map((r) => ({
    id: r.id,
    bugItemId: r.bug_item_id,
    category: r.category,
    mechanism: r.mechanism,
    scope: r.scope,
    avoidance: r.avoidance,
    verification: r.verification,
    state: r.state,
    trajectoryDigest: r.trajectory_digest,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

function loadVerificationChecks(
  db: Db,
  itemId: string,
  acceptance: string | null,
): ItemVerificationCheck[] {
  const currentDigest = createHash('sha256').update((acceptance ?? '').trim()).digest('hex');
  const rows = db
    .prepare<{
      id: number;
      check_name: string;
      environment: string;
      round: string;
      result: ItemVerificationCheck['result'];
      attestation_tier: string | null;
      command_spec_json: string | null;
      exit_code: number | null;
      runmark_sha: string | null;
      code_fingerprint: string | null;
      invalidated_reason: string | null;
      evidence: string | null;
      checked_at: string | null;
      acceptance_digest: string | null;
      actor: string;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT id, check_name, environment, round, result, attestation_tier, command_spec_json,
              exit_code, runmark_sha, code_fingerprint, invalidated_reason,
              evidence, checked_at, acceptance_digest, actor, created_at, updated_at
         FROM item_verification WHERE item_id = ? ORDER BY updated_at DESC, id DESC`,
    )
    .all(itemId);

  return rows.map((row) => {
    const tier: AttestationTier =
      row.attestation_tier && (ATTESTATION_TIERS as readonly string[]).includes(row.attestation_tier)
        ? (row.attestation_tier as AttestationTier)
        : 'unattested';
    let commandSpec: TrustedCommandSpec | null = null;
    if (row.command_spec_json) {
      try {
        commandSpec = JSON.parse(row.command_spec_json) as TrustedCommandSpec;
      } catch {
        commandSpec = null;
      }
    }
    const applicability: ItemVerificationCheck['applicability'] =
      row.result === 'stale' || row.invalidated_reason
        ? 'stale'
        : row.acceptance_digest === null
          ? 'unknown'
          : row.acceptance_digest === currentDigest
            ? 'current'
            : 'stale';
    return {
      id: row.id,
      checkName: row.check_name,
      environment: row.environment,
      round: row.round,
      result: row.result,
      attestationTier: tier,
      commandSpec,
      exitCode: row.exit_code,
      runmarkSha: row.runmark_sha,
      codeFingerprint: row.code_fingerprint,
      invalidatedReason: row.invalidated_reason,
      evidence: row.evidence,
      checkedAt: row.checked_at,
      actor: row.actor,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      applicability,
    };
  });
}

function loadHistoryLinks(db: Db, itemId: string): ItemHistoryLink[] {
  const rows = db
    .prepare<Record<string, string | number | null>>(
      `SELECT id, item_id, backend, harness, session_id, device_id, project_key, history_project,
              session_title, session_at, note, created_at, updated_at
         FROM item_history_link WHERE item_id = ? ORDER BY updated_at DESC, id DESC`,
    )
    .all(itemId);

  return rows.map((row) => {
    const rawBackend = String(row.backend ?? 'builtin');
    const backend: HistoryBackendKind =
      rawBackend === 'legacy' || rawBackend === 'plugin' ? rawBackend : 'builtin';
    return {
      id: Number(row.id),
      itemId: String(row.item_id),
      backend,
      harness: String(row.harness),
      sessionId: String(row.session_id),
      deviceId: String(row.device_id),
      projectKey: row.project_key === null ? null : String(row.project_key),
      historyProject: row.history_project === null ? null : String(row.history_project),
      sessionTitle: row.session_title === null ? null : String(row.session_title),
      sessionAt: row.session_at === null ? null : String(row.session_at),
      note: row.note === null ? null : String(row.note),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  });
}

export function getItemDetail(db: Db, idOrPrefix: string): ItemDetail {
  const item = getItem(db, idOrPrefix);
  const evidence = loadEvidence(db, item.id);
  const hasImplementationEvidence = evidence.some((e) => e.kind === 'commit' || e.kind === 'doc');
  return {
    ...item,
    projects: loadProjects(db, item.id),
    branches: loadBranches(db, item.id),
    historyLinks: loadHistoryLinks(db, item.id),
    evidence,
    verificationChecks: loadVerificationChecks(db, item.id, item.acceptance),
    revisions: loadRevisions(db, item.id),
    attributions: item.kind === 'bug' ? loadAttributions(db, item.id) : [],
    rootCauses: item.kind === 'bug' ? loadRootCauses(db, item.id) : [],
    itemRelations: relationViewsForItem(db, item.id, getItem),
    bugOrigin: item.kind === 'bug' ? getBugOrigin(db, item.id) : null,
    unverified: !hasImplementationEvidence,
  };
}

export function countItems(db: Db): Record<ItemStatus, number> {
  const rows = db
    .prepare<{ status: ItemStatus; c: number }>('SELECT status, COUNT(*) AS c FROM item GROUP BY status')
    .all();
  const counts: Record<ItemStatus, number> = {
    developing: 0,
    pending_test: 0,
    testing: 0,
    pending_release: 0,
    released: 0,
  };
  for (const row of rows) counts[row.status] = row.c;
  return counts;
}

export function indexItemsFts(db: Db): void {
  const ids = db.prepare<{ id: string }>('SELECT id FROM item').all();
  db.prepare('DELETE FROM item_fts').run();
  for (const { id } of ids) reindexItem(db, id);
}

export type { ItemProjectInput as ProjectLinkInput };
