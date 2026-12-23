import {
  ApiError, NetworkError, TimeoutError, describeError, getItem, newIdempotencyKey, patchItem,
  type Item, type ItemStatus,
} from './api';
import { pickText } from './i18n';

export type BoardBatchSelection = Pick<Item, 'id' | 'title' | 'status' | 'version'>;

export interface BoardBatchIntent {
  item: BoardBatchSelection;
  target: ItemStatus;
  key: string;
}

export interface BoardBatchSuccess {
  intent: BoardBatchIntent;
  saved: Item;
}

export interface BoardBatchFailure {
  intent: BoardBatchIntent;
  message: string;
  conflict: boolean;
  currentItem?: Item;
}

export interface BoardBatchOutcome {
  succeeded: BoardBatchSuccess[];
  skipped: BoardBatchSelection[];
  failed: BoardBatchFailure[];
  uncertain: BoardBatchFailure | null;
  waiting: BoardBatchIntent[];
}

export function createBoardBatch(
  items: BoardBatchSelection[], target: ItemStatus, createKey: () => string = newIdempotencyKey,
): { intents: BoardBatchIntent[] } {
  const unique = [...new Map(items.map((item) => [item.id, item])).values()];
  return {
    intents: unique.map((item) => ({ item: { ...item }, target, key: createKey() })),
  };
}

export function mergeBoardItems(items: Item[], observed: ReadonlyMap<string, Item>): Item[] {
  return items.map((item) => {
    const newer = observed.get(item.id);
    return newer && newer.version > item.version ? { ...item, ...newer } : item;
  });
}

export function createBoardUndo(
  succeeded: BoardBatchSuccess[], createKey: () => string = newIdempotencyKey,
): BoardBatchIntent[] {
  return succeeded.map(({ intent, saved }) => ({
    item: { id: saved.id, title: intent.item.title, status: saved.status, version: saved.version },
    target: intent.item.status,
    key: createKey(),
  }));
}

export async function runBoardBatch(
  intents: BoardBatchIntent[],
  write: (intent: BoardBatchIntent) => Promise<Item> = (intent) => patchItem(
    intent.item.id,
    { status: intent.target },
    { expectVersion: intent.item.version, idempotencyKey: intent.key },
  ),
  read: (intent: BoardBatchIntent) => Promise<Item> = (intent) => getItem(intent.item.id),
  signal?: AbortSignal,
): Promise<BoardBatchOutcome> {
  const outcome: BoardBatchOutcome = { succeeded: [], skipped: [], failed: [], uncertain: null, waiting: [] };
  for (const [index, intent] of intents.entries()) {
    if (signal?.aborted) {
      outcome.waiting = intents.slice(index);
      break;
    }
    try {
      if (intent.item.status === intent.target) {
        const current = await read(intent);
        if (!current || current.id !== intent.item.id || !Number.isInteger(current.version)) {
          throw new NetworkError(
            pickText('Incomplete item response; unable to verify status', '当前事项响应不完整，无法确认状态'),
          );
        }
        if (current.version !== intent.item.version || current.status !== intent.target) {
          throw new ApiError(pickText('Item has changed; please reconfirm', '事项已变化，请重新确认'), {
            status: 409, code: 'version_conflict', currentVersion: current.version, currentItem: current,
          });
        }
        outcome.skipped.push(intent.item);
        continue;
      }
      const result = await write(intent);
      if (!result || result.id !== intent.item.id || result.status !== intent.target
        || !Number.isInteger(result.version) || result.version <= intent.item.version) {
        throw new NetworkError(
          pickText('Incomplete server response; outcome pending confirmation', '服务端响应不完整，结果待确认'),
        );
      }
      outcome.succeeded.push({ intent, saved: result });
    } catch (error) {
      const conflict = error instanceof ApiError && error.isVersionConflict;
      const failure: BoardBatchFailure = {
        intent,
        message: conflict
          ? pickText('Item has changed; please refresh and select again.', '事项已变化，请刷新并重新选择。')
          : describeError(error).text,
        conflict,
        ...(error instanceof ApiError && error.currentItem ? { currentItem: error.currentItem } : {}),
      };
      if (error instanceof TimeoutError || error instanceof NetworkError
        || !(error instanceof ApiError) || error.status >= 500 || error.status === 408) {
        outcome.uncertain = failure;
        outcome.waiting = intents.slice(index + 1);
        break;
      }
      outcome.failed.push(failure);
    }
  }
  return outcome;
}
