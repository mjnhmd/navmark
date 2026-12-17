import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { reindexItem } from './items.js';
import { idempotentMutation } from './worklinks.js';

export function deleteItem(
  db: Db,
  id: string,
  expectVersion: number,
  idempotencyKey: string,
): { id: string } {
  const itemId = id.trim().toUpperCase();
  if (!/^(REQ|BUG)-\d{4,}$/.test(itemId)) {
    throw new ValidationError('Deleting an item requires its full canonical ID (REQ-xxxx / BUG-xxxx)');
  }
  if (!Number.isSafeInteger(expectVersion) || expectVersion < 1) {
    throw new ValidationError('Deleting an item requires a valid positive expectVersion');
  }

  return idempotentMutation(
    db,
    `item.delete:${itemId}`,
    idempotencyKey,
    { itemId, expectVersion },
    () => {
      const item = db
        .prepare<{ id: string; kind: string; title: string; version: number }>(
          'SELECT id, kind, title, version FROM item WHERE id = ?',
        )
        .get(itemId);
      if (!item) throw new NotFoundError(`Item not found: ${itemId}`);
      if (item.version !== expectVersion) {
        throw new ConflictError(
          `Item ${itemId} was updated concurrently; refresh before deleting`,
          item.version,
          ['item'],
        );
      }

      const rule = db
        .prepare<{ id: number }>(
          `SELECT r.id FROM rule r, json_each(r.source_bugs) b
            WHERE r.status IN ('active', 'candidate') AND b.value = ? LIMIT 1`,
        )
        .get(itemId);
      if (rule) {
        throw new ValidationError(
          `Item is referenced by active/candidate rule #${rule.id}; retire the rule before deleting`,
        );
      }

      const now = nowIso();
      db.prepare(
        `INSERT INTO deleted_item (item_id, kind, title, version, deleted_at, deleted_by)
         VALUES (?, ?, ?, ?, ?, 'human')`,
      ).run(item.id, item.kind, item.title, item.version, now);
      db.prepare(
        `UPDATE activity SET state = 'open', item_id = NULL, updated_at = ? WHERE item_id = ?`,
      ).run(now, itemId);
      db.prepare(
        `UPDATE observation_event SET state = 'pending', item_id = NULL, updated_at = ? WHERE item_id = ?`,
      ).run(now, itemId);
      db.prepare('DELETE FROM attribution WHERE candidate_item_id = ?').run(itemId);
      db.prepare('DELETE FROM item WHERE id = ?').run(itemId);
      reindexItem(db, itemId);
      return { id: itemId };
    },
  );
}
