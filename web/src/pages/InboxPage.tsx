/**
 * Generic Signal Inbox (`/inbox`).
 *
 * Driven completely by `/api/inbox/*` (`webhook`, `github-issues`, or any external `InboxSourceAdapter`
 * plugin). Zero hardcoded chat/ticket vendor logic.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  describeError,
  dispatchInboxEventApi,
  getInboxSourcesApi,
  listInboxEventsApi,
  listProjects,
  listRuntimesApi,
  promoteInboxEventApi,
  runInboxTriageApi,
  setInboxEventStatusApi,
  tagNegativeSampleApi,
  type InboxCounts,
  type InboxEventKind,
  type InboxEventRecord,
  type InboxHandlingStatus,
  type InboxSourceSummaryView,
  type LaunchTarget,
  type PluginLaunchTargetOption,
  type ProjectSummary,
  type RuntimeDescriptorView,
} from '../api';
import { DetailText } from '../components/DetailText';
import { EmptyState } from '../components/EmptyState';
import { LaunchButtons } from '../components/LaunchButtons';
import {
  distributePayloadImages,
  normalizeOriginImages,
  OriginImageGallery,
  OriginImageLightbox,
  stripInlineImageTags,
  type OriginLightboxState,
} from '../components/OriginMedia';
import { QuickTagBar, type QuickTagFeedback } from '../components/QuickTagBar';
import { formatRelativeTime, formatTime } from '../format';
import { useI18n } from '../i18n';
import type { ExternalOriginImage } from '../api';

interface Props {
  id: string | null;
  onNavigate: (to: string) => void;
  onNotice: (message: string) => void;
  onCounts: (counts: InboxCounts) => void;
  launchTargets: LaunchTarget[];
  pluginLaunchTargets?: PluginLaunchTargetOption[];
}

export interface ExtractedInboxMessage {
  sender: string;
  tsMs: number | null;
  text: string;
  images: ExternalOriginImage[];
}

export function extractPayloadMessages(event: InboxEventRecord): ExtractedInboxMessage[] {
  const raw = event.payload;
  const payloadImages = normalizeOriginImages(raw?.images);
  if (raw && Array.isArray(raw.messages)) {
    const out: ExtractedInboxMessage[] = [];
    for (const entry of raw.messages) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const text =
        typeof rec.markdownText === 'string'
          ? rec.markdownText
          : typeof rec.content === 'string'
            ? rec.content
            : typeof rec.text === 'string'
              ? rec.text
              : typeof rec.body === 'string'
                ? rec.body
                : '';
      const images = normalizeOriginImages(rec.images);
      if (!text.trim() && images.length === 0) continue;
      out.push({
        sender: typeof rec.sender === 'string' ? rec.sender : event.sender,
        tsMs: typeof rec.tsMs === 'number' ? rec.tsMs : typeof rec.ts_ms === 'number' ? rec.ts_ms : null,
        text,
        images,
      });
    }
    if (out.length > 0) return distributePayloadImages(out, payloadImages);
  }
  const summary =
    typeof raw?.body === 'string'
      ? raw.body
      : typeof raw?.summary === 'string'
        ? raw.summary
        : typeof raw?.description === 'string'
          ? raw.description
          : typeof raw?.text === 'string'
            ? raw.text
            : '';
  return [
    {
      sender: event.sender,
      tsMs: event.lastTsMs || event.firstTsMs || null,
      text: summary || event.title,
      images: payloadImages,
    },
  ];
}

export const INBOX_SEARCH_DEBOUNCE_MS = 250;

export function createInboxRequestGuard() {
  let seq = 0;
  return {
    next(): number {
      seq += 1;
      return seq;
    },
    isCurrent(id: number): boolean {
      return id === seq;
    },
    invalidate(): void {
      seq += 1;
    },
  };
}

export function scheduleDebouncedInboxSearch(
  value: string,
  onCommit: (next: string) => void,
  delayMs = INBOX_SEARCH_DEBOUNCE_MS,
): () => void {
  if (!value.trim()) {
    onCommit('');
    return () => {};
  }
  const timer = setTimeout(() => {
    onCommit(value);
  }, delayMs);
  return () => clearTimeout(timer);
}

export function InboxPage({
  id,
  onNavigate,
  onNotice,
  onCounts,
  launchTargets,
  pluginLaunchTargets,
}: Props) {
  const { t, pick, resolveText } = useI18n();
  const [statusFilter, setStatusFilter] = useState<InboxHandlingStatus | 'all'>('pending');
  const [kindFilter, setKindFilter] = useState<InboxEventKind | 'all'>('all');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [searchText, setSearchText] = useState('');
  const [debouncedSearchText, setDebouncedSearchText] = useState('');
  const requestGuardRef = useRef(createInboxRequestGuard());

  const [sources, setSources] = useState<InboxSourceSummaryView[]>([]);
  const [counts, setCounts] = useState<InboxCounts>({
    pending: 0,
    processed: 0,
    ignored: 0,
    total: 0,
  });
  const [events, setEvents] = useState<InboxEventRecord[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeDescriptorView[]>([]);
  const [selectedRuntime, setSelectedRuntime] = useState<string>('');
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>('');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [triaging, setTriaging] = useState(false);
  const [quickTagState, setQuickTagState] = useState<QuickTagFeedback | null>(null);
  const [lightbox, setLightbox] = useState<OriginLightboxState | null>(null);

  useEffect(() => {
    return scheduleDebouncedInboxSearch(searchText, setDebouncedSearchText);
  }, [searchText]);

  const loadInbox = useCallback(async (opts?: { silent?: boolean }) => {
    const seq = requestGuardRef.current.next();
    if (!opts?.silent) setLoading(true);
    try {
      const [srcRes, evRes] = await Promise.all([
        getInboxSourcesApi().catch(() => ({ sources: [], totals: { pending: 0, processed: 0, ignored: 0, total: 0 } })),
        listInboxEventsApi({
          status: statusFilter,
          kind: kindFilter,
          sourcePlugin: sourceFilter !== 'all' ? sourceFilter : undefined,
          q: debouncedSearchText.trim() || undefined,
          limit: 120,
        }),
      ]);
      if (!requestGuardRef.current.isCurrent(seq)) return;
      setSources(srcRes.sources);
      setEvents(evRes.events);
      setCounts(evRes.counts);
      onCounts(srcRes.totals.total > 0 || srcRes.sources.length > 0 ? srcRes.totals : evRes.counts);
      setError(null);
    } catch (err) {
      if (!requestGuardRef.current.isCurrent(seq)) return;
      if (!opts?.silent) setError(describeError(err).text);
    } finally {
      if (requestGuardRef.current.isCurrent(seq)) setLoading(false);
    }
  }, [statusFilter, kindFilter, sourceFilter, debouncedSearchText, onCounts]);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  useEffect(() => {
    const guard = requestGuardRef.current;
    return () => guard.invalidate();
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !triaging) {
        void loadInbox({ silent: true });
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [loadInbox, triaging]);

  useEffect(() => {
    listProjects(false)
      .then((res) => setProjects(res.projects))
      .catch(() => {});
    listRuntimesApi()
      .then((res) => {
        setRuntimes(res.runtimes);
        setSelectedRuntime((prev) => prev || res.defaultRuntime || res.runtimes[0]?.id || '');
      })
      .catch(() => {});
  }, []);

  const selectedEvent = useMemo(() => {
    if (events.length === 0) return null;
    if (id) {
      const found = events.find((e) => e.id === id);
      if (found) return found;
    }
    return events[0] ?? null;
  }, [events, id]);

  useEffect(() => {
    setLightbox(null);
  }, [selectedEvent?.id]);

  const handleSelectEvent = (ev: InboxEventRecord) => {
    onNavigate(`/inbox/${encodeURIComponent(ev.id)}`);
  };

  const handleRunTriage = async () => {
    setTriaging(true);
    try {
      const res = await runInboxTriageApi({
        sourcePlugin: sourceFilter !== 'all' ? sourceFilter : undefined,
        pollFirst: true,
        limit: 40,
      });
      onNotice(
        pick(
          `Triage complete: ${res.scanned} scanned (${res.promoted.length} promoted, ${(res.resolved ?? 0) + res.linkedDuplicates} resolved, ${res.ignored} ignored)`,
          `分诊完成：扫描 ${res.scanned} 条（已立项 ${res.promoted.length} 条，已闭环 ${(res.resolved ?? 0) + res.linkedDuplicates} 条，忽略噪音 ${res.ignored} 条）`,
        ),
      );
      await loadInbox();
    } catch (err) {
      onNotice(describeError(err).text);
    } finally {
      setTriaging(false);
    }
  };

  const handlePromote = async (ev: InboxEventRecord) => {
    setBusyId(ev.id);
    try {
      const res = await promoteInboxEventApi(ev.id, {
        ...(selectedProjectKey ? { projectKey: selectedProjectKey } : {}),
      });
      onNotice(
        res.created
          ? pick(`Promoted to ${res.item.id}`, `已转为跟踪事项 ${res.item.id}`)
          : pick(`Linked existing item ${res.item.id}`, `已复用已有事项 ${res.item.id}`),
      );
      await loadInbox();
      onNavigate(`/workbench?item=${encodeURIComponent(res.item.id)}`);
    } catch (err) {
      onNotice(describeError(err).text);
    } finally {
      setBusyId(null);
    }
  };

  const handleDispatch = async (ev: InboxEventRecord) => {
    setBusyId(ev.id);
    try {
      const res = await dispatchInboxEventApi(ev.id, {
        ...(selectedRuntime ? { runtimeId: selectedRuntime } : {}),
        ...(selectedProjectKey ? { projectKey: selectedProjectKey } : {}),
        useWorktree: 'auto',
      });
      onNotice(
        res.downgradedToReadonly
          ? pick(
              `Started read-only session (${res.downgradeReason})`,
              `已发起只读排查会话（${res.downgradeReason}）`,
            )
          : pick(
              `Dispatched session ${res.session.title}`,
              `已调起运行时会话：${res.session.title}`,
            ),
      );
      await loadInbox();
      if (res.item) {
        onNavigate(`/workbench?item=${encodeURIComponent(res.item.id)}`);
      }
    } catch (err) {
      onNotice(describeError(err).text);
    } finally {
      setBusyId(null);
    }
  };

  const handleStatusChange = async (
    ev: InboxEventRecord,
    nextStatus: InboxHandlingStatus,
  ) => {
    setBusyId(ev.id);
    try {
      const res = await setInboxEventStatusApi(ev.id, nextStatus);
      onNotice(
        nextStatus === 'ignored'
          ? pick('Marked signal as ignored', '已忽略该信号')
          : nextStatus === 'pending'
            ? pick('Reopened signal as pending', '已重新放回待处理')
            : pick('Marked signal as processed', '已标记为已处理'),
      );
      if (
        typeof res.negativeSampleId === 'number' &&
        res.negativeSampleId > 0 &&
        res.suggestedQuickTags &&
        res.suggestedQuickTags.length > 0
      ) {
        setQuickTagState({
          id: res.negativeSampleId,
          summary:
            nextStatus === 'ignored'
              ? pick('Signal ignored', '已忽略该信号')
              : pick('Signal status updated', '信号状态已更新'),
          tags: res.suggestedQuickTags,
        });
      }
      await loadInbox();
    } catch (err) {
      onNotice(describeError(err).text);
    } finally {
      setBusyId(null);
    }
  };

  const kindLabel = (kind: InboxEventKind): string => {
    switch (kind) {
      case 'bug':
        return pick('Bug', '缺陷');
      case 'requirement':
        return pick('Requirement', '需求');
      case 'question':
        return pick('Question', '提问');
      case 'progress':
        return pick('Progress', '进展');
      case 'noise':
        return pick('Noise', '噪音');
    }
  };

  return (
    <div className="page inbox-page">
      <header className="page-header">
        <div>
          <span className="eyebrow">SIGNAL INBOX</span>
          <h1>{t('inbox.title')}</h1>
          <p className="muted">
            {t('inbox.subtitle')}
            {(() => {
              const latestPoll = sources
                .map((s) => s.lastPolledAt)
                .filter((v): v is string => Boolean(v))
                .sort()
                .pop();
              if (!latestPoll) return '';
              return ` · ${pick('Auto-polled', '最近自动轮询')} ${formatRelativeTime(latestPoll)} (${formatTime(latestPoll)})`;
            })()}
          </p>
        </div>
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={triaging}
            onClick={() => void handleRunTriage()}
          >
            {triaging
              ? pick('Running triage…', '正在分诊…')
              : t('inbox.runTriage')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={loading}
            onClick={() => void loadInbox()}
          >
            {t('app.refresh')}
          </button>
        </div>
      </header>

      <QuickTagBar
        feedback={quickTagState}
        onDismiss={() => setQuickTagState(null)}
        onNotice={onNotice}
      />

      <section className="panel inbox-toolbar-panel">
        <div className="filter-chips" role="tablist" aria-label={t('inbox.allSources')}>
          <button
            type="button"
            className={sourceFilter === 'all' ? 'chip chip-active' : 'chip'}
            onClick={() => setSourceFilter('all')}
          >
            {t('inbox.allSources')} ({counts.total})
          </button>
          {sources.map((src) => (
            <button
              key={src.id}
              type="button"
              className={sourceFilter === src.id ? 'chip chip-active' : 'chip'}
              onClick={() => setSourceFilter(src.id)}
            >
              {resolveText(src.label)} ({src.counts?.pending ?? 0}/{src.counts?.total ?? 0})
            </button>
          ))}
        </div>

        <div className="inbox-filter-row" style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
          <div className="filter-chips">
            {(
              [
                ['pending', `${t('inbox.pending')} (${counts.pending})`],
                ['processed', `${t('inbox.processed')} (${counts.processed})`],
                ['ignored', `${t('inbox.ignored')} (${counts.ignored})`],
                ['all', `${pick('All', '全部')} (${counts.total})`],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={statusFilter === val ? 'chip chip-active' : 'chip'}
                onClick={() => setStatusFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as InboxEventKind | 'all')}
            aria-label={pick('Filter by signal kind', '按信号分类筛选')}
          >
            <option value="all">{pick('All kinds', '全部分类')}</option>
            <option value="bug">{kindLabel('bug')}</option>
            <option value="requirement">{kindLabel('requirement')}</option>
            <option value="question">{kindLabel('question')}</option>
            <option value="progress">{kindLabel('progress')}</option>
            <option value="noise">{kindLabel('noise')}</option>
          </select>

          <input
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder={pick('Filter by title, sender, channel, ticket…', '搜索标题、发送人、频道或工单号…')}
            style={{ flex: '1 1 220px' }}
          />
        </div>
      </section>

      {error ? (
        <div className="connection-banner" role="alert">
          {error}
        </div>
      ) : null}

      {events.length === 0 && !loading ? (
        <EmptyState
          title={t('inbox.empty')}
          detail={pick(
            'POST JSON payloads to /api/inbox/webhooks/webhook, enable GitHub Issues polling, or load an InboxSource plugin.',
            '可向 /api/inbox/webhooks/webhook 推送 Webhook JSON、开启 GitHub Issues 轮询，或挂载自定义 InboxSource 插件。',
          )}
        />
      ) : (
        <div
          className="inbox-split-layout"
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(280px, 380px) minmax(0, 1fr)',
            gap: 16,
            alignItems: 'start',
          }}
        >
          <aside className="panel" style={{ maxHeight: '72vh', overflowY: 'auto' }}>
            <ul className="plain-list" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {events.map((ev) => {
                const active = selectedEvent?.id === ev.id;
                return (
                  <li key={ev.id}>
                    <button
                      type="button"
                      className={`card-select-btn${active ? ' is-selected' : ''}`}
                      onClick={() => handleSelectEvent(ev)}
                      style={{
                        width: '100%',
                        textAlign: 'left',
                        padding: '10px 12px',
                        borderRadius: 10,
                        border: active
                          ? '1px solid var(--accent, #3b82f6)'
                          : '1px solid var(--line, rgba(148,163,184,0.2))',
                        background: active
                          ? 'var(--surface-strong, rgba(59,130,246,0.08))'
                          : 'transparent',
                        cursor: 'pointer',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                        <span className="badge">{kindLabel(ev.kind)}</span>
                        <span className="mono muted">
                          {ev.lastTsMs ? formatRelativeTime(new Date(ev.lastTsMs).toISOString()) : formatRelativeTime(ev.updatedAt)}
                        </span>
                      </div>
                      <div style={{ fontWeight: 600, marginTop: 6 }}>{ev.title}</div>
                      <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                        {ev.sourcePlugin} · {ev.channelName || ev.channelType} · {ev.sender}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
                        {ev.trackerKey ? <code className="mono chip-key">{ev.trackerKey}</code> : null}
                        {ev.linkedItemId ? (
                          <code className="mono chip-key">→ {ev.linkedItemId}</code>
                        ) : null}
                        {ev.dispatchedSessionId ? (
                          <span className="badge">{pick('Dispatched', '已调起')}</span>
                        ) : ev.lastDispatchFailure ? (
                          <span
                            className="badge badge-danger"
                            title={ev.lastDispatchFailure.error}
                          >
                            {pick('Dispatch failed', '派单失败')}
                          </span>
                        ) : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>

          {selectedEvent ? (
            <section className="panel">
              <header style={{ borderBottom: '1px solid var(--line, rgba(148,163,184,0.2))', paddingBottom: 12 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="badge">{selectedEvent.sourcePlugin}</span>
                  <span className="badge">{kindLabel(selectedEvent.kind)}</span>
                  <span className="badge">{selectedEvent.handlingStatus}</span>
                  {selectedEvent.lastDispatchFailure ? (
                    <span
                      className="badge badge-danger"
                      title={selectedEvent.lastDispatchFailure.error}
                    >
                      {pick('Dispatch failed', '派单失败')}
                    </span>
                  ) : null}
                  {selectedEvent.trackerKey ? (
                    selectedEvent.trackerUrl ? (
                      <a
                        href={selectedEvent.trackerUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="mono chip-key detail-tracker-link"
                      >
                        {selectedEvent.trackerKey} ↗
                      </a>
                    ) : (
                      <code className="mono chip-key">{selectedEvent.trackerKey}</code>
                    )
                  ) : null}
                  {selectedEvent.linkedItemId ? (
                    <button
                      type="button"
                      className="btn-ghost btn-compact mono"
                      onClick={() =>
                        onNavigate(`/workbench?item=${encodeURIComponent(selectedEvent.linkedItemId!)}`)
                      }
                    >
                      {selectedEvent.linkedItemId} ↗
                    </button>
                  ) : null}
                </div>
                <h2 style={{ marginTop: 10, marginBottom: 6 }}>{selectedEvent.title}</h2>
                <p className="muted" style={{ fontSize: 13 }}>
                  {selectedEvent.channelName} ({selectedEvent.channelType}) · {selectedEvent.sender} ·{' '}
                  {selectedEvent.messageCount} {pick('msg(s)', '条消息')} ·{' '}
                  {selectedEvent.lastTsMs
                    ? formatTime(new Date(selectedEvent.lastTsMs).toISOString())
                    : formatTime(selectedEvent.updatedAt)}
                </p>
                {selectedEvent.handlingReason ? (
                  <p className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                    {pick('Triage note:', '分诊备注：')} {selectedEvent.handlingReason}
                  </p>
                ) : null}

                {selectedEvent.lastDispatchFailure ? (
                  <div
                    className="wb-alert wb-alert-danger"
                    role="alert"
                    style={{ marginTop: 10 }}
                  >
                    <div>
                      <strong>{pick('Auto-dispatch failed', '自动派单失败')}</strong>
                      {' · '}
                      <span className="mono" style={{ fontSize: 12 }}>
                        {formatTime(selectedEvent.lastDispatchFailure.at)}
                      </span>
                    </div>
                    <div style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
                      {selectedEvent.lastDispatchFailure.error}
                    </div>
                  </div>
                ) : null}

                <div
                  className="row-actions"
                  style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 12 }}
                >
                  {projects.length > 0 ? (
                    <select
                      value={selectedProjectKey}
                      onChange={(e) => setSelectedProjectKey(e.target.value)}
                      aria-label={pick('Target project', '目标项目')}
                    >
                      <option value="">{pick('Auto-match project', '自动关联项目')}</option>
                      {projects.map((p) => (
                        <option key={p.projectKey} value={p.projectKey}>
                          {p.displayName || p.projectKey}
                        </option>
                      ))}
                    </select>
                  ) : null}

                  {runtimes.length > 1 ? (
                    <select
                      value={selectedRuntime}
                      onChange={(e) => setSelectedRuntime(e.target.value)}
                      aria-label={pick('Agent runtime', '执行运行时')}
                    >
                      {runtimes.map((rt) => (
                        <option key={rt.id} value={rt.id}>
                          {resolveText(rt.displayName)}
                        </option>
                      ))}
                    </select>
                  ) : null}

                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busyId === selectedEvent.id}
                    onClick={() => void handlePromote(selectedEvent)}
                  >
                    {selectedEvent.linkedItemId
                      ? pick('Open in Workbench', '在工作台打开')
                      : t('inbox.promote')}
                  </button>

                  <button
                    type="button"
                    className="btn"
                    disabled={busyId === selectedEvent.id}
                    onClick={() => void handleDispatch(selectedEvent)}
                  >
                    {selectedEvent.lastDispatchFailure
                      ? pick('Retry dispatch', '重试派单')
                      : t('inbox.dispatch')}
                  </button>

                  {selectedEvent.handlingStatus !== 'ignored' ? (
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busyId === selectedEvent.id}
                      onClick={() => void handleStatusChange(selectedEvent, 'ignored')}
                    >
                      {t('inbox.ignore')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busyId === selectedEvent.id}
                      onClick={() => void handleStatusChange(selectedEvent, 'pending')}
                    >
                      {t('inbox.reopen')}
                    </button>
                  )}

                  {selectedEvent.linkedItemId && launchTargets.length > 0 ? (
                    <LaunchButtons
                      itemId={selectedEvent.linkedItemId}
                      targets={launchTargets}
                      pluginTargets={pluginLaunchTargets}
                      compact
                      onNotice={onNotice}
                    />
                  ) : null}
                </div>
              </header>

              <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {extractPayloadMessages(selectedEvent).map((msg, idx) => {
                  const displayText = stripInlineImageTags(msg.text, msg.images.length > 0);
                  const timeText = msg.tsMs ? formatTime(new Date(msg.tsMs).toISOString()) : '';
                  return (
                    <div
                      key={idx}
                      className="origin-msg"
                      style={{
                        padding: '10px 12px',
                        borderRadius: 8,
                        background: 'var(--surface-soft, rgba(148,163,184,0.08))',
                      }}
                    >
                      <div className="origin-msg-meta">
                        <strong className="origin-msg-sender">{msg.sender}</strong>
                        {timeText ? <time className="origin-msg-time mono">{timeText}</time> : null}
                      </div>
                      {displayText ? (
                        <div className="origin-msg-body" style={{ marginTop: 6 }}>
                          <DetailText text={displayText} />
                        </div>
                      ) : null}
                      {msg.images.length > 0 ? (
                        <OriginImageGallery
                          images={msg.images}
                          labelPrefix={`${msg.sender || selectedEvent.sender} ${timeText}`.trim()}
                          onPreview={(items, startIndex) =>
                            setLightbox({ images: items, current: startIndex })
                          }
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <OriginImageLightbox lightbox={lightbox} onChange={setLightbox} />
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
