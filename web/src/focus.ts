/**
 * 关闭详情后把焦点放回原处（ui.md：关闭详情回原事项并保留筛选/排序/滚动位置与焦点）。
 * 这里只做纯计算，DOM 操作留在 App 里，方便单独测。
 */

export interface FocusPlan {
  /** preferred：原行还在（首选）；first：原行被筛选掉了，退到第一个可见行；container：列表本身是空的。 */
  target: 'preferred' | 'first' | 'container';
  /** 要聚焦的行下标；container 时为 -1。 */
  index: number;
}

/**
 * @param ids 当前列表里按 DOM 顺序可见的事项 id
 * @param preferredId 打开详情那一行的 id（可能是 null，例如直接从搜索或地址进入详情）
 */
export function planFocusRestore(ids: readonly string[], preferredId: string | null | undefined): FocusPlan {
  if (preferredId) {
    const index = ids.indexOf(preferredId);
    if (index >= 0) return { target: 'preferred', index };
  }
  if (ids.length > 0) return { target: 'first', index: 0 };
  return { target: 'container', index: -1 };
}
