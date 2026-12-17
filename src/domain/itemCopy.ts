import type { Db } from '../db/index.js';
import { buildItemContext } from './itemContext.js';
import type { LaunchEffects } from './launch.js';
import type { ItemCopyResult } from './types.js';

export function copyItemContext(
  db: Db,
  itemId: string,
  _effects?: LaunchEffects,
): ItemCopyResult {
  const context = buildItemContext(db, itemId);
  const chars = Array.from(context.text).length;
  const gapNote = context.gaps.length ? ` (Note: ${context.gaps.join('; ')})` : '';

  return {
    itemId,
    chars,
    copiedByServer: false,
    text: context.text,
    gaps: context.gaps,
    message: `Item context ready for browser clipboard${gapNote}`,
  };
}
