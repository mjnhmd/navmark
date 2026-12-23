import { useCallback, useEffect, useRef, useState } from 'react';
import { itemLaunchInstruction } from '../../../src/shared/launchLinks';
import type { LaunchTarget } from '../../../src/shared/types';
import {
  addItemProject,
  describeError,
  getItem,
  listProjects,
  listRuntimesApi,
  refreshItemPlainBriefApi,
  startAgentSessionApi,
  type Item,
  type ItemDetail,
  type PluginLaunchTargetOption,
  type ProjectSummary,
  type RuntimeDescriptorView,
  type WorktreeMode,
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
import { formatTime, shortProjectKey } from '../format';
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
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [availableProjects, setAvailableProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [runtimes, setRuntimes] = useState<RuntimeDescriptorView[]>([]);
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string>('');
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>('');
  const [worktreeMode, setWorktreeMode] = useState<WorktreeMode>('auto');
  const [customPrompt, setCustomPrompt] = useState('');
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

  const ensureProjectsLoaded = useCallback(() => {
    if (projectsLoaded) return;
    setProjectsLoaded(true);
    listProjects(false)
      .then((res) => {
        const sorted = [...res.projects].sort((a, b) => {
          const aLocal = a.checkouts.some((c) => c.exists) ? 1 : 0;
          const bLocal = b.checkouts.some((c) => c.exists) ? 1 : 0;
          if (aLocal !== bLocal) return bLocal - aLocal;
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          return (a.displayName || a.projectKey).localeCompare(b.displayName || b.projectKey);
        });
        setAvailableProjects(sorted);
      })
      .catch(() => {
        setProjectsLoaded(false);
      });
  }, [projectsLoaded]);

  useEffect(() => {
    if (!dispatchOpen) return;
    ensureProjectsLoaded();
    if (runtimes.length === 0) {
      listRuntimesApi()
        .then((res) => {
          setRuntimes(res.runtimes);
          setSelectedRuntimeId((prev) => prev || res.defaultRuntime || res.runtimes[0]?.id || '');
        })
        .catch(() => {});
    }
  }, [dispatchOpen, ensureProjectsLoaded, runtimes.length]);

  useEffect(() => {
    setDispatchOpen(false);
    setSelectedProjectKey('');
    setCustomPrompt('');
  }, [itemId]);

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

  const handleLinkProject = useCallback(
    async (projectKey: string) => {
      const curr = detailRef.current;
      if (!curr) return;
      try {
        const res = await addItemProject(curr.id, { projectKey });
        onNotice?.(
          pick(
            `Linked repository ${shortProjectKey(res.link.projectKey)}`,
            `已关联代码仓库 ${shortProjectKey(res.link.projectKey)}`,
          ),
        );
        const refreshed = await getItem(curr.id);
        detailEpochRef.current += 1;
        detailRef.current = refreshed;
        setDetail(refreshed);
        onChanged?.(refreshed);
      } catch (err) {
        onNotice?.(describeError(err).text);
      }
    },
    [onChanged, onNotice, pick],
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
  const hasBoundCheckout = Boolean(workdir?.exists);
  const localCheckoutProjects = availableProjects.filter((p) => p.checkouts.some((c) => c.exists));
  const effectiveDispatchProjectKey = hasBoundCheckout
    ? (selectedProjectKey || workdir!.projectKey)
    : selectedProjectKey;
  const effectiveDispatchCwd = (() => {
    if (hasBoundCheckout && (!selectedProjectKey || selectedProjectKey === workdir?.projectKey)) {
      return workdir!.path;
    }
    const matchedProj = localCheckoutProjects.find((p) => p.projectKey === effectiveDispatchProjectKey);
    return matchedProj?.checkouts.find((c) => c.exists)?.path ?? null;
  })();

  const handleStartSession = async () => {
    if (!effectiveDispatchProjectKey) {
      onNotice?.(
        pick(
          'Select a local repository before starting a session.',
          '请先选择目标代码仓库再发起会话。',
        ),
      );
      return;
    }
    setLaunchingSession(true);
    try {
      const res = await startAgentSessionApi({
        runtimeId: selectedRuntimeId || null,
        itemId: detail.id,
        projectKey: effectiveDispatchProjectKey,
        cwd: effectiveDispatchCwd,
        title: `${detail.id} ${detail.title}`,
        prompt: customPrompt.trim() || null,
        useWorktree: worktreeMode,
        focusApp: true,
      });
      setDispatchOpen(false);
      setCustomPrompt('');
      setSelectedProjectKey('');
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
      const refreshed = await getItem(detail.id).catch(() => null);
      if (refreshed) {
        detailEpochRef.current += 1;
        detailRef.current = refreshed;
        setDetail(refreshed);
        onChanged?.(refreshed);
      }
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setLaunchingSession(false);
    }
  };

  return (
    <div className="detail-pane" aria-label={`${detail.id}`}>
      <div className="detail-bar">
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {pick('Back (Esc)', '返回上一视图（Esc）')}
        </button>
        <code className="mono detail-id">{detail.id}</code>
        <div className="detail-bar-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={launchingSession}
            aria-expanded={dispatchOpen}
            onClick={() => setDispatchOpen((prev) => !prev)}
          >
            {launchingSession
              ? pick('Starting Session…', '正在发起会话…')
              : dispatchOpen
                ? pick('Close Session Panel', '收起发起面板')
                : `✦ ${t('drawer.startSession')}`}
          </button>
          <CopyItemButton itemId={detail.id} onNotice={onNotice} />
          <LaunchButtons
            mode="menu"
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

      {dispatchOpen ? (
        <section
          className="detail-dispatch-panel"
          aria-label={pick('Start agent session', '发起 Agent 会话')}
        >
          <div className="detail-dispatch-row">
            <label className="detail-dispatch-field detail-dispatch-repo">
              <span className="detail-dispatch-label">{pick('Target repository', '目标仓库')}</span>
              <select
                className="select mono"
                aria-label={pick('Target repository', '目标仓库')}
                value={effectiveDispatchProjectKey}
                onChange={(e) => setSelectedProjectKey(e.target.value)}
              >
                {!hasBoundCheckout ? (
                  <option value="">
                    {localCheckoutProjects.length > 0
                      ? pick(
                          'Select a repository to link & start…',
                          '选择要关联的代码仓库（发起后自动绑定）…',
                        )
                      : pick('No local repositories available', '暂无可用的本地代码仓库')}
                  </option>
                ) : null}
                {hasBoundCheckout &&
                !localCheckoutProjects.some((p) => p.projectKey === workdir!.projectKey) ? (
                  <option value={workdir!.projectKey}>
                    {shortProjectKey(workdir!.projectKey)} ({workdir!.path})
                  </option>
                ) : null}
                {localCheckoutProjects.map((p) => {
                  const label = p.alias
                    ? `${p.alias} (${p.displayName || p.projectKey})`
                    : p.displayName || p.projectKey;
                  const boundMark =
                    hasBoundCheckout && p.projectKey === workdir?.projectKey
                      ? ` · ${pick('linked', '已关联')}`
                      : '';
                  return (
                    <option key={p.projectKey} value={p.projectKey}>
                      {`${label}${boundMark}`}
                    </option>
                  );
                })}
              </select>
            </label>

            {runtimes.length > 1 ? (
              <label className="detail-dispatch-field">
                <span className="detail-dispatch-label">{pick('Runtime', '运行时')}</span>
                <select
                  className="select"
                  aria-label={pick('Agent runtime', '执行运行时')}
                  value={selectedRuntimeId}
                  onChange={(e) => setSelectedRuntimeId(e.target.value)}
                >
                  {runtimes.map((rt) => (
                    <option key={rt.id} value={rt.id}>
                      {resolveText(rt.displayName)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            <label className="detail-dispatch-field">
              <span className="detail-dispatch-label">{pick('Workspace', '工作目录')}</span>
              <select
                className="select"
                aria-label={pick('Worktree isolation mode', 'Worktree 隔离策略')}
                value={worktreeMode}
                onChange={(e) => setWorktreeMode(e.target.value as WorktreeMode)}
              >
                <option value="auto">{pick('Auto worktree (recommended)', '自动隔离（推荐）')}</option>
                <option value="always">{pick('Always isolated worktree', '强制独立工作目录')}</option>
                <option value="never">{pick('In-place checkout', '在主目录直接改')}</option>
              </select>
            </label>

            <div className="detail-dispatch-submit">
              <button
                type="button"
                className="btn btn-primary"
                disabled={launchingSession || !effectiveDispatchProjectKey}
                onClick={() => void handleStartSession()}
              >
                {launchingSession
                  ? pick('Starting…', '正在发起…')
                  : hasBoundCheckout
                    ? `✦ ${pick('Start Session', '确认发起')}`
                    : `✦ ${pick('Link & Start Session', '绑定并发起')}`}
              </button>
            </div>
          </div>

          <div className="detail-dispatch-prompt-row">
            <input
              type="text"
              className="input detail-dispatch-input"
              aria-label={pick('Additional instruction (optional)', '附加补充说明（可选）')}
              placeholder={pick(
                'Optional: extra clues, target scope, or constraints for the agent…',
                '可选：补充排查线索、目标范围或约束…',
              )}
              value={customPrompt}
              onChange={(e) => setCustomPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && effectiveDispatchProjectKey && !launchingSession) {
                  e.preventDefault();
                  void handleStartSession();
                }
              }}
            />
          </div>
        </section>
      ) : null}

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
            availableProjects={availableProjects}
            onRequestProjects={ensureProjectsLoaded}
            onLinkProject={handleLinkProject}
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
