import type { ItemStatus } from '../api';
import { isBlocked, statusLabel } from '../labels';

/** 状态一律「文字 + 颜色 + 图形符号」，不靠颜色单独表达。 */
export function StatusBadge({ status }: { status: ItemStatus }) {
  return (
    <span className={`status status-${status}`} data-status={status}>
      <span className="status-dot" aria-hidden="true" />
      <span className="status-text">{statusLabel(status)}</span>
    </span>
  );
}

/**
 * 阻塞徽标：阻塞不是状态，是正交标记，所以跟状态徽标并排显示而不是替换它。
 * 只在 `blockedReason` 非空时出现，文案固定为「阻塞」，原因另行展示。
 */
export function BlockedBadge({ item }: { item: { blockedReason?: string | null } }) {
  if (!isBlocked(item)) return null;
  return (
    <span className="badge badge-warn blocked-badge" data-blocked="true" title="任何阶段都可能被卡住">
      阻塞
    </span>
  );
}
