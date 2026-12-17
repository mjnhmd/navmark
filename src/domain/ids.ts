import type { Db } from '../db/index.js';
import type { ItemKind } from './types.js';

export function nowIso(): string {
  return new Date().toISOString();
}

export function itemKindFromId(id: string): ItemKind | null {
  const upper = id.trim().toUpperCase();
  if (/^REQ-\d{4,}$/.test(upper)) return 'requirement';
  if (/^BUG-\d{4,}$/.test(upper)) return 'bug';
  return null;
}

export function nextItemId(db: Db, kind: ItemKind): string {
  const prefix = kind === 'requirement' ? 'REQ-' : 'BUG-';
  const itemRows = db
    .prepare<{ id: string }>('SELECT id FROM item WHERE id LIKE ?')
    .all(`${prefix}%`);
  const deletedRows = db
    .prepare<{ item_id: string }>('SELECT item_id FROM deleted_item WHERE item_id LIKE ?')
    .all(`${prefix}%`);

  let maxNum = 0;
  for (const raw of [...itemRows.map((r) => r.id), ...deletedRows.map((r) => r.item_id)]) {
    const suffix = raw.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      const val = Number.parseInt(suffix, 10);
      if (val > maxNum) maxNum = val;
    }
  }
  const next = maxNum + 1;
  return `${prefix}${String(next).padStart(4, '0')}`;
}
