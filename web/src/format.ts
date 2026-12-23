/** 时间与少量文本格式化。远端未知一律写「未知」，不猜。 */

import { getCurrentLocale, pickText } from './i18n';

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** ISO 时间 -> 本地「YYYY-MM-DD HH:mm」；无效或缺失 -> 「未知」。 */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return pickText('Unknown', '未知');
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return pickText('Unknown', '未知');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 远端引用新鲜度：明确区分「据本地记录」与「未知」。 */
export function describeFreshness(lastIndexAt: string | null, refsObservedAt: string | null): string {
  if (getCurrentLocale() === 'zh-CN') {
    const local = lastIndexAt ? `本地索引时间：${formatTime(lastIndexAt)}` : '本地索引时间：未知';
    const remote = refsObservedAt
      ? `远端信息更新于：${formatTime(refsObservedAt)}`
      : '远端信息更新于：未知（未执行 fetch，不视为实时状态）';
    return `${local}；${remote}`;
  }
  const local = lastIndexAt ? `Local index: ${formatTime(lastIndexAt)}` : 'Local index: Unknown';
  const remote = refsObservedAt
    ? `Remote refs updated: ${formatTime(refsObservedAt)}`
    : 'Remote refs updated: Unknown (not fetched; not live)';
  return `${local}; ${remote}`;
}

/** 搜索命中的来源新鲜度：能解析成时间就本地化，否则原样显示服务端给的说明，不猜。 */
export function formatFreshness(value: string | null | undefined): string {
  if (!value) return pickText('Unknown', '未知');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return pickText(`Recorded ${formatTime(value)}`, `据记录于 ${formatTime(value)}`);
}

/**
 * 项目键 host/owner/repo 在列表行里只显示 repo 段（行内空间有限），完整键放 title 与无障碍名字。
 */
export function shortProjectKey(key: string): string {
  const parts = key.split('/').filter((part) => part.length > 0);
  if (parts.length >= 2) return parts[parts.length - 1] as string;
  return key;
}

export function projectLabel(project: { alias: string | null; displayName: string; owner: string; repo: string }): string {
  return project.alias || (project.displayName === `${project.owner}/${project.repo}` ? project.repo : project.displayName);
}

/** 截断过长摘要，保留完整内容可展开。 */
export function truncate(text: string, max = 160): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

export function formatRelativeTime(isoOrMs: string | number | null | undefined): string {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '—';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const zh = getCurrentLocale() === 'zh-CN';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return zh ? '刚刚' : 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return zh ? `${diffHr} 小时前` : `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return zh ? `${diffDay} 天前` : `${diffDay}d ago`;
  return formatTime(new Date(ts).toISOString());
}
