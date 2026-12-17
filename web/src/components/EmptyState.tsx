import { useI18n } from '../i18n';

export type EmptyKind =
  | 'first-use'
  | 'no-items'
  | 'no-search-results'
  | 'source-stale'
  | 'summary-failed'
  | 'remote-unknown';

export interface EmptyStateProps {
  kind?: EmptyKind;
  title?: string;
  hint?: string;
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
  compact?: boolean;
}

export function EmptyState({
  kind = 'no-items',
  title,
  hint,
  detail,
  actionLabel,
  onAction,
  compact = false,
}: EmptyStateProps) {
  const { pick } = useI18n();

  const defaults: Record<EmptyKind, { title: string; hint: string; actionLabel?: string }> = {
    'first-use': {
      title: pick('No tracked items yet', '还没有任何事项'),
      hint: pick(
        'Items flow in from CLI/MCP agent handoffs or the Signal Inbox.',
        '事项由 CLI / MCP Agent 会话或信号收件箱流转产生。',
      ),
    },
    'no-items': {
      title: pick('No items match current filters', '这个筛选下没有事项'),
      hint: pick(
        'Clear search and filters to inspect all tracked items.',
        '清空搜索与筛选即可查看全部事项。',
      ),
      actionLabel: pick('Clear filters', '清空筛选'),
    },
    'no-search-results': {
      title: pick('No matching results', '没有匹配的结果'),
      hint: pick(
        'Try shorter keywords, project aliases, or item IDs, or broaden project/status filters.',
        '试试更短的关键词、项目别名或事项编号，或放宽项目与状态筛选。',
      ),
      actionLabel: pick('Broaden search', '扩大搜索范围'),
    },
    'source-stale': {
      title: pick('Source evidence is stale', '这条来源已失效'),
      hint: pick(
        'The referenced file or branch moved. Historical evidence is preserved for audit.',
        '来源被删除或分支已移动。历史证据仍保留供审计。',
      ),
      actionLabel: pick('Inspect active evidence', '查看其它证据'),
    },
    'summary-failed': {
      title: pick('Summary generation failed', '摘要生成失败'),
      hint: pick(
        'Indexing and item ledger data remain intact; you can retry summary synthesis.',
        '索引与事项台账不受影响，可稍后重试摘要生成。',
      ),
      actionLabel: pick('Retry summary', '重试摘要'),
    },
    'remote-unknown': {
      title: pick('Remote reference unknown', '远端信息未知'),
      hint: pick(
        'Showing local checkout observations; remote refs have not been fetched yet.',
        '当前依据本地记录展示；尚未获取远端引用。',
      ),
    },
  };

  const copy = defaults[kind];
  const finalTitle = title ?? copy.title;
  const finalHint = hint ?? detail ?? copy.hint;
  const finalAction = actionLabel ?? copy.actionLabel;
  return (
    <div
      className={`empty${compact ? ' empty-compact' : ''}`}
      role="status"
      data-empty-kind={kind}
    >
      <p className="empty-title">{finalTitle}</p>
      <p className="empty-hint">{finalHint}</p>
      {finalAction && onAction ? (
        <button type="button" className="btn" onClick={onAction}>
          {finalAction}
        </button>
      ) : null}
    </div>
  );
}
