import { useCallback, useEffect, useRef, useState } from 'react';
import { itemLaunchInstruction } from '../../../src/shared/launchLinks';
import type { LaunchTarget } from '../../../src/shared/types';
import {
  describeError,
  getItem,
  refreshItemPlainBriefApi,
  startAgentSessionApi,
  type Item,
  type ItemDetail,
  type PluginLaunchTargetOption,
} from '../api';
import { CopyItemButton } from '../components/CopyItemButton';
import { DocReaderModal, type DocReaderTarget } from '../components/DocReaderModal';
import { EmptyState } from '../components/EmptyState';
import { EvidenceSection } from '../components/EvidenceSection';
import { ExecutionHistory } from '../components/ExecutionHistory';
import { HistorySection } from '../components/HistorySection';
import { ItemAssociations } from '../components/ItemAssociations';
import { ItemDetailHeader } from '../components/ItemDetailHeader';
import { ItemKeyHub } from '../components/ItemKeyHub';
import { ItemOrganization } from '../components/ItemOrganization';
import { ItemRootCauses } from '../components/ItemRootCauses';
import { LaunchButtons } from '../components/LaunchButtons';
import { RevisionList } from '../components/RevisionList';
import { StatusEditor } from '../components/StatusEditor';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { useSpace } from '../universe/context';

export interface ItemDetailPageProps {
  itemId: string;
  onClose: () => void;
  onChanged?: (item: ItemDetail) => void;
  onNotice?: (message: string) => void;
  launchTargets?: LaunchTarget[];
  pluginLaunchTargets?: PluginLaunchTargetOption[];
}

export function ItemDetailPage({
  itemId,
  onClose,
  onChanged,
  onNotice,
  launchTargets = [],
  pluginLaunchTargets,
}: ItemDetailPageProps) {
  const { locale, t, pick, resolveText } = useI18n();
  const { navigate, revision } = useSpace();
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [launchingSession, setLaunchingSession] = useState(false);
  const [briefRefreshing, setBriefRefreshing] = useState(false);
  const [docTarget, setDocTarget] = useState<DocReaderTarget | null>(null);
  const detailRef = useRef<ItemDetail | null>(null);
  detailRef.current = detail;
  const detailEpochRef = useRef(0);
  const autoBriefKeyRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    const seq = ++detailEpochRef.current;
    setLoading(true);
    try {
      const result = await getItem(itemId);
      if (seq !== detailEpochRef.current) return;
      setDetail((prev) =>
        prev && prev.id === result.id && prev.version > result.version ? prev : result,
      );
      setRefreshedAt(new Date().toISOString());
      setErrorText(null);
    } catch (err) {
      if (seq !== detailEpochRef.current) return;
      setErrorText(describeError(err).text);
    } finally {
      if (seq === detailEpochRef.current) setLoading(false);
    }
  }, [itemId]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  const triggerPlainBriefRefresh = useCallback(
    async (targetId: string, force: boolean) => {
      setBriefRefreshing(true);
      try {
        const res = await refreshItemPlainBriefApi(targetId, { force });
        setDetail((prev) =>
          prev && prev.id === targetId ? { ...prev, plainBrief: res.plainBrief } : prev,
        );
        if (force) {
          onNotice?.(
            res.plainBrief.source === 'ai'
              ? pick('Refreshed AI summary', '已重新整理 AI 概览')
              : pick(
                  'Refreshed deterministic summary (AI Brain disabled)',
                  '已刷新概览（当前未启用远端 AI，显示确定性规则提取结果）',
                ),
          );
        }
      } catch (err) {
        if (force) onNotice?.(describeError(err).text);
      } finally {
        setBriefRefreshing(false);
      }
    },
    [onNotice, pick],
  );

  useEffect(() => {
    if (!detail?.plainBrief?.stale) return;
    const key = `${detail.id}:${detail.plainBrief.sourceDigest}`;
    if (autoBriefKeyRef.current === key) return;
    autoBriefKeyRef.current = key;
    void triggerPlainBriefRefresh(detail.id, false);
  }, [
    detail?.id,
    detail?.plainBrief?.stale,
    detail?.plainBrief?.sourceDigest,
    triggerPlainBriefRefresh,
  ]);

  const applyItem = useCallback((next: Item) => {
    detailEpochRef.current += 1;
    setDetail((prev) => (prev ? { ...prev, ...next } : prev));
  }, []);

  const handleStatusSaved = useCallback(
    (saved: Item) => {
      detailEpochRef.current += 1;
      const prev = detailRef.current;
      if (!prev) return;
      const merged: ItemDetail = { ...prev, ...saved };
      detailRef.current = merged;
      setDetail(merged);
      onChanged?.(merged);
    },
    [onChanged],
  );

  if (errorText && !detail) {
    return (
      <div className="detail-pane">
        <div className="detail-bar">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pick('Back', '返回')}
          </button>
        </div>
        <EmptyState
          kind="remote-unknown"
          title={pick('Unable to load item', '这条事项读不出来')}
          hint={errorText}
          actionLabel={t('common.retry')}
          onAction={() => {
            setErrorText(null);
            void load();
          }}
        />
      </div>
    );
  }

  if (loading && !detail) {
    return (
      <div className="detail-pane">
        <p className="muted">{t('app.loading')}</p>
      </div>
    );
  }

  if (!detail) return null;
  const workdir = detail.workdir ?? null;

  return (
    <div className="detail-pane" aria-label={`${detail.id}`}>
      <div className="detail-bar">
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {pick('Back (Esc)', '返回上一视图（Esc）')}
        </button>
        <code className="mono detail-id">{detail.id}</code>
        <div className="detail-bar-actions">
          {workdir?.exists ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={launchingSession}
              onClick={async () => {
                setLaunchingSession(true);
                try {
                  const res = await startAgentSessionApi({
                    itemId: detail.id,
                    projectKey: workdir.projectKey,
                    cwd: workdir.path,
                    useWorktree: 'auto',
                    focusApp: true,
                  });
                  onNotice?.(
                    res.downgradedToReadonly && res.downgradeReason
                      ? pick(
                          `Started read-only session (${res.downgradeReason})`,
                          `已发起只读排查会话（${res.downgradeReason}）`,
                        )
                      : pick(
                          `Started ${resolveText(res.runtimeName)} session: ${res.session.title}`,
                          `已在 ${resolveText(res.runtimeName)} 发起会话：${res.session.title}`,
                        ),
                  );
                } catch (err) {
                  onNotice?.(describeError(err).text);
                } finally {
                  setLaunchingSession(false);
                }
              }}
            >
              {launchingSession
                ? pick('Starting Session…', '正在发起会话…')
                : t('drawer.startSession')}
            </button>
          ) : null}
          <CopyItemButton itemId={detail.id} onNotice={onNotice} />
          <LaunchButtons
            targets={launchTargets}
            pluginTargets={pluginLaunchTargets}
            itemId={detail.id}
            instruction={itemLaunchInstruction(
              {
                id: detail.id,
                title: detail.title,
                kind: detail.kind,
                projectKey: workdir?.projectKey ?? detail.projects[0]?.projectKey ?? null,
                branch: workdir?.branch ?? null,
              },
              locale,
            )}
            cwd={workdir?.exists ? workdir.path : null}
            subjectLabel={detail.id}
            onNotice={onNotice}
          />
        </div>
      </div>

      <div className="detail-body detail-briefing-grid">
        <div className="detail-main-col">
          <ItemDetailHeader
            detail={detail}
            briefRefreshing={briefRefreshing}
            onRefreshBrief={() => void triggerPlainBriefRefresh(detail.id, true)}
            onOpenProject={(key) => navigate(`/projects/${encodeURIComponent(key)}`)}
            onOpenInbox={(evId) => navigate(`/inbox/${encodeURIComponent(evId)}`)}
            onNotice={onNotice}
            statusControl={
              <StatusEditor
                item={detail}
                onItemChange={applyItem}
                onSaved={handleStatusSaved}
                {...(onNotice === undefined ? {} : { onNotice })}
              />
            }
          />

          <div className="item-time-facts">
            <span>
              {pick('Updated ', '更新于 ')}
              {formatTime(detail.updatedAt)}
            </span>
            {refreshedAt ? (
              <span data-testid="detail-refreshed-at">
                {pick('Fetched ', '本页读取于 ')}
                {formatTime(refreshedAt)}
              </span>
            ) : null}
          </div>

          <div className="detail-supporting-records">
            {detail.kind === 'bug' ? <ItemRootCauses causes={detail.rootCauses} /> : null}
            <ItemOrganization
              item={detail}
              onOpenItem={(id) => navigate(`/items/${encodeURIComponent(id)}`)}
            />
            <ItemAssociations item={detail} />
            <EvidenceSection evidence={detail.evidence} />
            <HistorySection itemId={detail.id} links={detail.historyLinks} />
            <ExecutionHistory itemId={detail.id} />
            {detail.revisions.length ? (
              <details
                className="revisions detail-disclosure"
                aria-label={pick('Revision History', '修改记录')}
              >
                <summary>
                  {pick(
                    `Revision History (${detail.revisions.length})`,
                    `修改记录（${detail.revisions.length}）`,
                  )}
                </summary>
                <RevisionList revisions={detail.revisions} />
              </details>
            ) : null}
          </div>
        </div>

        <div className="detail-hub-col">
          <ItemKeyHub
            detail={detail}
            onOpenProject={(key) => navigate(`/projects/${encodeURIComponent(key)}`)}
            onOpenItem={(id) => navigate(`/items/${encodeURIComponent(id)}`)}
            onOpenInbox={(evId) => navigate(`/inbox/${encodeURIComponent(evId)}`)}
            onReadDoc={setDocTarget}
            onJumpToOrigins={() => {
              document
                .getElementById('item-external-origin')
                ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
            onJumpToVerification={() => {
              const el = document.getElementById(
                'item-detail-verification',
              ) as HTMLDetailsElement | null;
              if (el) {
                el.open = true;
                el.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }
            }}
            onNotice={onNotice}
          />
        </div>
      </div>

      <DocReaderModal
        target={docTarget}
        onClose={() => setDocTarget(null)}
        onNavigate={navigate}
        onNotice={onNotice}
      />
    </div>
  );
}
