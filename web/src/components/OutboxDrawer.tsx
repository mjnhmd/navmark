import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ackOutboxCursorApi,
  ackOutboxMessageApi,
  describeError,
  listOutboxMessagesApi,
  type OutboxCategory,
  type OutboxMessageView,
  type OutboxUnreadSummary,
} from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

export interface OutboxDrawerProps {
  open: boolean;
  summary: OutboxUnreadSummary;
  onClose: () => void;
  onNavigate: (to: string) => void;
  onSummaryChange: (summary: OutboxUnreadSummary) => void;
  onNotice?: (message: string) => void;
}

type OutboxTab = 'L2' | 'L1';

const CATEGORY_LABEL: Record<OutboxCategory, { en: string; zh: string }> = {
  approval_request: { en: 'Decision', zh: '需拍板' },
  decision_fork: { en: 'Review', zh: '待定夺' },
  patrol_alert: { en: 'Alert', zh: '告警' },
  delivery_ready: { en: 'Delivered', zh: '已完工' },
  progress_card: { en: 'Proposal', zh: '提案' },
  daily_brief: { en: 'Brief', zh: '简报' },
  internal: { en: 'Internal', zh: '内部' },
};

export function resolveOutboxDrilldownPath(msg: OutboxMessageView): string | null {
  if (msg.itemId) {
    return `/workbench?item=${encodeURIComponent(msg.itemId)}`;
  }
  const ref = msg.drilldownRef?.trim() ?? '';
  if (ref.startsWith('item:') && ref.length > 5) {
    return `/workbench?item=${encodeURIComponent(ref.slice(5))}`;
  }
  if (ref === 'doctor' || ref === 'system') {
    return '/system';
  }
  if (msg.projectKey) {
    return `/projects/${encodeURIComponent(msg.projectKey)}`;
  }
  return null;
}

export function OutboxDrawer({
  open,
  summary,
  onClose,
  onNavigate,
  onSummaryChange,
  onNotice,
}: OutboxDrawerProps) {
  const { pick } = useI18n();
  const [tab, setTab] = useState<OutboxTab>('L2');
  const [messages, setMessages] = useState<OutboxMessageView[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [ackingAll, setAckingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(
    async (targetTab: OutboxTab) => {
      setLoading(true);
      try {
        const res = await listOutboxMessagesApi({ tier: targetTab, limit: 30 });
        setMessages(res.messages);
        onSummaryChange(res.summary);
        setError(null);
      } catch (err) {
        setError(describeError(err).text);
      } finally {
        setLoading(false);
      }
    },
    [onSummaryChange],
  );

  // Auto-select L1 only when opening with zero L2 unread and some L1 unread
  useEffect(() => {
    if (!open) return;
    const preferred: OutboxTab =
      summary.unreadL2 === 0 && summary.unreadL1 > 0 ? 'L1' : 'L2';
    setTab(preferred);
    void load(preferred);
    closeButtonRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const switchTab = useCallback(
    (next: OutboxTab) => {
      setTab(next);
      void load(next);
    },
    [load],
  );

  const handleAckOne = useCallback(
    async (msg: OutboxMessageView) => {
      if (busyId || msg.status === 'acked') return;
      setBusyId(msg.id);
      try {
        const res = await ackOutboxMessageApi(msg.id);
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? res.message : m)));
        onSummaryChange({
          ...summary,
          unreadL2: msg.tier === 'L2' ? Math.max(0, summary.unreadL2 - 1) : summary.unreadL2,
          unreadL1: msg.tier === 'L1' ? Math.max(0, summary.unreadL1 - 1) : summary.unreadL1,
        });
      } catch (err) {
        setError(describeError(err).text);
      } finally {
        setBusyId(null);
      }
    },
    [busyId, onSummaryChange, summary],
  );

  const visibleUnreadMaxCursor = messages.reduce(
    (max, m) =>
      (m.status === 'pending' || m.status === 'dispatched') && m.deliveryCursor > max
        ? m.deliveryCursor
        : max,
    0,
  );

  const handleAckAll = useCallback(async () => {
    if (ackingAll || visibleUnreadMaxCursor <= 0) return;
    setAckingAll(true);
    try {
      const res = await ackOutboxCursorApi(visibleUnreadMaxCursor, tab);
      await load(tab);
      if (res.ackedCount > 0) {
        onNotice?.(
          pick(`Marked ${res.ackedCount} notification(s) read`, `已标记 ${res.ackedCount} 条提醒为已读`),
        );
      }
    } catch (err) {
      setError(describeError(err).text);
    } finally {
      setAckingAll(false);
    }
  }, [ackingAll, load, onNotice, pick, tab, visibleUnreadMaxCursor]);

  const handleOpenTarget = useCallback(
    async (msg: OutboxMessageView, targetPath: string) => {
      if (msg.status !== 'acked') {
        void ackOutboxMessageApi(msg.id)
          .then(() => {
            onSummaryChange({
              ...summary,
              unreadL2: msg.tier === 'L2' ? Math.max(0, summary.unreadL2 - 1) : summary.unreadL2,
              unreadL1: msg.tier === 'L1' ? Math.max(0, summary.unreadL1 - 1) : summary.unreadL1,
            });
          })
          .catch(() => {});
      }
      onClose();
      onNavigate(targetPath);
    },
    [onClose, onNavigate, onSummaryChange, summary],
  );

  if (!open) return null;

  return (
    <div
      className="outbox-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="outbox-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={pick('Notifications', '提醒中心')}
      >
        <header className="outbox-drawer-head">
          <div className="outbox-drawer-title">
            <Icon name="bell" size={16} />
            <h2>{pick('Outbox', '提醒中心')}</h2>
          </div>
          <div className="outbox-drawer-head-actions">
            <button
              type="button"
              className="btn btn-quiet outbox-ack-all"
              disabled={ackingAll || visibleUnreadMaxCursor <= 0}
              onClick={() => void handleAckAll()}
            >
              {pick('Mark all read', '全部已读')}
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className="icon-button"
              aria-label={pick('Close', '关闭')}
              onClick={onClose}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        </header>

        <div className="outbox-tabs" role="tablist" aria-label={pick('Notification tiers', '提醒级别')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'L2'}
            className={`outbox-tab${tab === 'L2' ? ' outbox-tab-active' : ''}`}
            onClick={() => switchTab('L2')}
          >
            <span>{pick('Attention', '需关注')}</span>
            <span className="outbox-tab-tier mono">L2</span>
            {summary.unreadL2 > 0 ? (
              <span className="outbox-tab-count outbox-tab-count-l2 mono">{summary.unreadL2}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'L1'}
            className={`outbox-tab${tab === 'L1' ? ' outbox-tab-active' : ''}`}
            onClick={() => switchTab('L1')}
          >
            <span>{pick('Updates', '动态')}</span>
            <span className="outbox-tab-tier mono">L1</span>
            {summary.unreadL1 > 0 ? (
              <span className="outbox-tab-count mono">{summary.unreadL1}</span>
            ) : null}
          </button>
        </div>

        <div className="outbox-list-wrap">
          {error ? (
            <p className="field-error outbox-error" role="alert">
              {error}
            </p>
          ) : null}

          {loading && messages.length === 0 ? (
            <p className="outbox-empty muted">{pick('Loading…', '正在加载…')}</p>
          ) : null}

          {!loading && messages.length === 0 ? (
            <div className="outbox-empty">
              <p>
                {tab === 'L2'
                  ? pick('All clear. No escalations need your decision.', '一切安静，当前没有需要你拍板的事项。')
                  : pick('No recent background updates yet.', '暂无新的后台动态。')}
              </p>
              <small className="muted">
                {tab === 'L2'
                  ? pick(
                      'Only blocked runs, failed verifications, quota trips, and unrecoverable alerts surface here.',
                      '仅流水线阻塞、验收失败、配额熔断或不可自愈告警会打扰你。',
                    )
                  : pick(
                      'Completed runs and pending board lifecycle proposals stay quietly here.',
                      '流水线完工与待确认看板提案会安静沉淀在此。',
                    )}
              </small>
            </div>
          ) : null}

          {messages.length > 0 ? (
            <ul className="outbox-list">
              {messages.map((msg) => {
                const isUnread = msg.status === 'pending' || msg.status === 'dispatched';
                const cat = CATEGORY_LABEL[msg.category] ?? { en: msg.category, zh: msg.category };
                const targetPath = resolveOutboxDrilldownPath(msg);
                return (
                  <li
                    key={msg.id}
                    className={`outbox-card${isUnread ? ' outbox-card-unread' : ' outbox-card-acked'}${msg.tier === 'L2' ? ' outbox-card-l2' : ''}`}
                  >
                    <div className="outbox-card-meta">
                      <span className={`outbox-cat-chip${msg.tier === 'L2' ? ' outbox-cat-l2' : ''}`}>
                        {pick(cat.en, cat.zh)}
                      </span>
                      {msg.itemId ? <code className="mono outbox-item-id">{msg.itemId}</code> : null}
                      <span className="outbox-card-time muted mono">{formatTime(msg.createdAt)}</span>
                    </div>
                    <h3 className="outbox-card-title">{msg.title}</h3>
                    <p className="outbox-card-body">{msg.body}</p>
                    <div className="outbox-card-actions">
                      {targetPath ? (
                        <button
                          type="button"
                          className="btn btn-quiet outbox-action-btn"
                          onClick={() => void handleOpenTarget(msg, targetPath)}
                        >
                          {pick('Open', '查看')}
                          <Icon name="arrow" size={13} />
                        </button>
                      ) : null}
                      {isUnread ? (
                        <button
                          type="button"
                          className="btn btn-quiet outbox-action-btn"
                          disabled={busyId === msg.id}
                          onClick={() => void handleAckOne(msg)}
                        >
                          {pick('Got it', '知道了')}
                        </button>
                      ) : (
                        <span className="outbox-acked-label muted">{pick('Read', '已读')}</span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
