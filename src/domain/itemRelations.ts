/**
 * Bug origin & inter-item causal/dependency relations (`bug_origin`, `item_relation`).
 */

import type { Db } from '../db/index.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import {
  BUG_ORIGIN_KINDS,
  ITEM_RELATION_KINDS,
  type BugOrigin,
  type BugOriginKind,
  type Item,
  type ItemRelation,
  type ItemRelationKind,
  type ItemRelationView,
} from './types.js';

export function getBugOrigin(db: Db, bugItemId: string): BugOrigin | null {
  const row = db
    .prepare<{ kind: BugOriginKind; note: string | null; updated_at: string }>(
      'SELECT kind, note, updated_at FROM bug_origin WHERE bug_item_id = ?',
    )
    .get(bugItemId);
  if (!row) return null;
  return {
    kind: row.kind,
    note: row.note,
    updatedAt: row.updated_at,
  };
}

export function setBugOrigin(
  db: Db,
  bugItemId: string,
  input: { kind: BugOriginKind; note?: string | null },
): BugOrigin {
  if (!(BUG_ORIGIN_KINDS as readonly string[]).includes(input.kind)) {
    throw new ValidationError(`Invalid bug origin kind: ${input.kind}`);
  }
  const item = db
    .prepare<{ id: string; kind: string }>('SELECT id, kind FROM item WHERE id = ?')
    .get(bugItemId);
  if (!item) throw new NotFoundError(`Item not found: ${bugItemId}`);
  if (item.kind !== 'bug') throw new ValidationError('Bug origin may only be set on bug items');

  const now = nowIso();
  db.prepare(
    `INSERT INTO bug_origin (bug_item_id, kind, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(bug_item_id) DO UPDATE SET
       kind = excluded.kind,
       note = excluded.note,
       updated_at = excluded.updated_at`,
  ).run(bugItemId, input.kind, input.note?.trim() || null, now, now);

  return getBugOrigin(db, bugItemId)!;
}

function mapRelationRow(row: {
  id: number;
  source_item_id: string;
  target_item_id: string;
  kind: ItemRelationKind;
  blocking: number;
  basis: string;
  created_at: string;
}): ItemRelation {
  return {
    id: row.id,
    sourceItemId: row.source_item_id,
    targetItemId: row.target_item_id,
    kind: row.kind,
    blocking: row.blocking === 1,
    basis: row.basis,
    createdAt: row.created_at,
  };
}

export function listAllItemRelations(db: Db): ItemRelation[] {
  const rows = db
    .prepare<{
      id: number;
      source_item_id: string;
      target_item_id: string;
      kind: ItemRelationKind;
      blocking: number;
      basis: string;
      created_at: string;
    }>('SELECT * FROM item_relation ORDER BY id ASC')
    .all();
  return rows.map(mapRelationRow);
}

export function saveItemRelation(
  db: Db,
  input: {
    sourceItemId: string;
    targetItemId: string;
    kind: ItemRelationKind;
    blocking?: boolean;
    basis: string;
  },
): ItemRelation {
  if (!(ITEM_RELATION_KINDS as readonly string[]).includes(input.kind)) {
    throw new ValidationError(`Invalid item relation kind: ${input.kind}`);
  }
  const src = input.sourceItemId.trim().toUpperCase();
  const dst = input.targetItemId.trim().toUpperCase();
  if (src === dst) throw new ValidationError('An item cannot relate to itself');
  const basis = input.basis.trim();
  if (!basis) throw new ValidationError('Item relation basis is required');

  if (!db.prepare('SELECT 1 FROM item WHERE id = ?').get(src)) {
    throw new NotFoundError(`Source item not found: ${src}`);
  }
  if (!db.prepare('SELECT 1 FROM item WHERE id = ?').get(dst)) {
    throw new NotFoundError(`Target item not found: ${dst}`);
  }

  const now = nowIso();
  db.prepare(
    `INSERT INTO item_relation (source_item_id, target_item_id, kind, blocking, basis, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_item_id, target_item_id, kind) DO UPDATE SET
       blocking = excluded.blocking,
       basis = excluded.basis`,
  ).run(src, dst, input.kind, input.blocking ? 1 : 0, basis, now);

  const saved = db
    .prepare<{
      id: number;
      source_item_id: string;
      target_item_id: string;
      kind: ItemRelationKind;
      blocking: number;
      basis: string;
      created_at: string;
    }>(
      'SELECT * FROM item_relation WHERE source_item_id = ? AND target_item_id = ? AND kind = ?',
    )
    .get(src, dst, input.kind)!;
  return mapRelationRow(saved);
}

export function removeItemRelation(db: Db, id: number): void {
  const res = db.prepare('DELETE FROM item_relation WHERE id = ?').run(id);
  if (res.changes === 0) throw new NotFoundError(`Item relation #${id} not found`);
}

export function relationViewsForItem(
  db: Db,
  itemId: string,
  loadItemFn: (db: Db, id: string) => Item,
): ItemRelationView[] {
  const rows = db
    .prepare<{
      id: number;
      source_item_id: string;
      target_item_id: string;
      kind: ItemRelationKind;
      blocking: number;
      basis: string;
      created_at: string;
    }>(
      'SELECT * FROM item_relation WHERE source_item_id = ? OR target_item_id = ? ORDER BY id ASC',
    )
    .all(itemId, itemId);

  return rows.map((row) => {
    const base = mapRelationRow(row);
    const outgoing = row.source_item_id === itemId;
    const peerId = outgoing ? row.target_item_id : row.source_item_id;
    return {
      ...base,
      direction: outgoing ? 'outgoing' : 'incoming',
      item: loadItemFn(db, peerId),
    };
  });
}

export function attachRelationContext<T extends Item>(db: Db, items: T[]): T[] {
  if (items.length === 0) return items;
  const ids = items.map((i) => i.id);
  const ph = ids.map(() => '?').join(',');

  const origins = new Map<string, BugOriginKind>();
  for (const row of db
    .prepare<{ bug_item_id: string; kind: BugOriginKind }>(
      `SELECT bug_item_id, kind FROM bug_origin WHERE bug_item_id IN (${ph})`,
    )
    .all(...ids)) {
    origins.set(row.bug_item_id, row.kind);
  }

  const relations = db
    .prepare<{
      source_item_id: string;
      target_item_id: string;
      kind: ItemRelationKind;
      blocking: number;
    }>(
      `SELECT source_item_id, target_item_id, kind, blocking
         FROM item_relation
        WHERE source_item_id IN (${ph}) OR target_item_id IN (${ph})`,
    )
    .all(...ids, ...ids);

  const affectedMap = new Map<string, string[]>();
  const blockingMap = new Map<string, string[]>();
  const blockedByMap = new Map<string, string[]>();

  for (const rel of relations) {
    if (rel.kind === 'affects') {
      const list = affectedMap.get(rel.source_item_id) ?? [];
      list.push(rel.target_item_id);
      affectedMap.set(rel.source_item_id, list);
    }
    if (rel.blocking === 1) {
      const blk = blockingMap.get(rel.source_item_id) ?? [];
      blk.push(rel.target_item_id);
      blockingMap.set(rel.source_item_id, blk);

      const by = blockedByMap.get(rel.target_item_id) ?? [];
      by.push(rel.source_item_id);
      blockedByMap.set(rel.target_item_id, by);
    }
  }

  return items.map((item) => ({
    ...item,
    affectedItemIds: affectedMap.get(item.id) ?? [],
    blockingItemIds: blockingMap.get(item.id) ?? [],
    blockedByItemIds: blockedByMap.get(item.id) ?? [],
    bugOriginKind: origins.get(item.id) ?? null,
  }));
}
