import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiError,
  deleteItem,
  describeError,
  evolveBoardApi,
  getBoardIntelligenceApi,
  getWorkflowSummary,
  NetworkError,
  newIdempotencyKey,
  openRuntimeAppApi,
  patchItem,
  TimeoutError,
  undoAutomationStepApi,
  ungroupWorkstreamApi,
  type EvolutionPulseStepSummary,
  type Item,
  type ItemStatus,
  type LaunchTarget,
  type PluginLaunchTargetOption,
  type ReviewVerdict,
  type WorkflowPipelineItem,
  type WorkflowSummary,
  type WorkstreamView,
} from '../api';
import { mergeBoardItems, type BoardBatchSelection } from '../boardBatch';
import {
  buildBoardOrganization,
  matchesBugSource,
  type BugSourceFilter,
} from '../boardOrganization';
import { ActivityInbox } from '../components/ActivityInbox';
import { Board } from '../components/Board';
import { BoardBatch } from '../components/BoardBatch';
import { BoardMove } from '../components/BoardMove';
import { Confirmation } from '../components/Confirmation';
import { EmptyState } from '../components/EmptyState';
import { EventInbox } from '../components/EventInbox';
import { Icon } from '../components/Icon';
import { ItemWorkbenchDrawer } from '../components/ItemWorkbenchDrawer';
import { QuickTagBar, type QuickTagFeedback } from '../components/QuickTagBar';
import { formatTime, projectLabel } from '../format';
import { useI18n } from '../i18n';
import { isBlocked, kindLabel, MOVE_TARGETS, statusLabel } from '../labels';
import { confirmPendingNavigation, type WorkbenchView } from '../route';
import { PlanetAnchor, useSpace } from '../universe/context';
import { itemNodeId } from '../universe/model';
import { useViewState } from '../universe/useViewState';

export function conciseNextStep(raw: string | null | undefined, fallback = ''): string {
  if (!raw || !raw.trim()) return fallback;
  let s = raw
    .trim()
    .replace(/^(?:1[.)、]\s*)/u, '')
    .replace(
      /^基于\s+[A-Za-z0-9_./@-]+\s*(?:\([0-9a-f]{7,40}\)|（[0-9a-f]{7,40}）)?\s*/iu,
      '',
    )
    .replace(/https?:\/\/\S+/giu, '')
    .replace(/\([0-9a-f]{7,40}\)/giu, '')
    .replace(/@\s*[0-9a-f]{7,40}\b/giu, '')
    .replace(/（[^）]{10,}）/gu, '')
    .replace(/\([^)]{14,}\)/gu, '');

  const firstClause = s.split(/[；;。\n]/u)[0]?.trim() ?? '';
  s = firstClause.replace(/\s+/g, ' ').replace(/^[，,、\s]+|[，,、\s]+$/gu, '');
  if (!s) s = raw.trim().split(/[\n。；]/u)[0]?.trim() ?? '';
  return s.length > 48 ? `${s.slice(0, 47)}…` : s;
}

function fmtCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

function displayProjectName(item: WorkflowPipelineItem, unlinkedLabel: string): string {
  if (item.projectLabel && item.projectLabel.trim()) return item.projectLabel.trim();
  if (!item.projectKey) return unlinkedLabel;
  const parts = item.projectKey.split('/');
  return parts[parts.length - 1] || item.projectKey;
}

export interface WorkbenchPageProps {
  activeItemId: string | null;
  view?: WorkbenchView;
  drawerItemId?: string | null;
  initialSummary?: WorkflowSummary | null;
  launchTargets?: LaunchTarget[];
  pluginLaunchTargets?: PluginLaunchTargetOption[];
  localLaunchEnabled?: boolean;
  onOpen: (id: string) => void;
  onNavigate: (to: string) => void;
  onNotice?: (message: string) => void;
}

export function WorkbenchPage({
  view = 'board',
  drawerItemId = null,
  initialSummary = null,
  launchTargets = [],
  pluginLaunchTargets,
  localLaunchEnabled = true,
  onOpen,
  onNavigate,
  onNotice,
}: WorkbenchPageProps) {
  const { locale, t, pick } = useI18n();
  const { data, graph, select, refresh, revision } = useSpace();
  const graphNodeIds = useMemo(
    () => new Set((graph?.nodes ?? []).map((n) => n.id)),
    [graph],
  );
  const [summary, setSummary] = useState<WorkflowSummary | null>(initialSummary);
  const [summaryLoading, setSummaryLoading] = useState(!initialSummary);
  const [pulseOpen, setPulseOpen] = useState(false);
  const [undoingStepId, setUndoingStepId] = useState<number | null>(null);
  const [quickTag, setQuickTag] = useState<QuickTagFeedback | null>(null);

  const [focusTab, setFocusTab] = useViewState<'mine' | 'waiting'>('wb.focusTab', 'mine');
  const [focusProject, setFocusProject] = useViewState<string>('wb.focusProject', '');
  const [focusQuery, setFocusQuery] = useState('');
  const [savingRowId, setSavingRowId] = useState<string | null>(null);

  const [project, setProject] = useViewState<string>('board.project', '');
  const [kind, setKind] = useViewState<string>('board.kind', 'all');
  const [bugSource, setBugSource] = useViewState<BugSourceFilter>('board.bugSource.v2', 'all');
  const [query, setQuery] = useViewState<string>('board.query', '');
  const [simplified, setSimplified] = useViewState<boolean>('board.simplified', false);
  const [groupWorkstreams, setGroupWorkstreams] = useViewState<boolean>(
    'board.groupWorkstreams',
    true,
  );
  const [workstreams, setWorkstreams] = useState<WorkstreamView[]>(
    initialSummary?.workstreams ?? [],
  );
  const [evolving, setEvolving] = useState(false);
  const [history, setHistory] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [batchLocked, setBatchLocked] = useState(false);
  const [selectedItems, setSelectedItems] = useState<Map<string, BoardBatchSelection>>(
    () => new Map(),
  );
  const [observedItems, setObservedItems] = useState<Map<string, Item>>(() => new Map());
  const [inbox, setInbox] = useState(false);
  const [events, setEvents] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteIntent, setDeleteIntent] = useState<{ item: Item; key: string } | null>(null);
  const [deleteUncertain, setDeleteUncertain] = useState(false);
  const [move, setMove] = useState<{ id: string; target: ItemStatus } | null>(null);
  const [releasedOver, setReleasedOver] = useState(false);

  const verdictShortLabels: Record<
    ReviewVerdict,
    { text: string; tone: 'ok' | 'warn' | 'danger' | 'muted' }
  > = {
    pass: { text: pick('Review pass', '审查通过'), tone: 'ok' },
    conditional: { text: pick('Conditional', '有条件通过'), tone: 'warn' },
    block: { text: pick('Blocked', '审查阻塞'), tone: 'danger' },
    skipped_fallback: { text: pick('Direct', '直出'), tone: 'muted' },
  };

  const unlinkedLabel = pick('Unlinked', '未归属');

  const emitNotice = useCallback(
    (msg: string) => {
      if (onNotice) onNotice(msg);
      else setLocalNotice(msg);
    },
    [onNotice],
  );

  const loadSummary = useCallback(async (silent = false) => {
    if (!silent) setSummaryLoading(true);
    try {
      const next = await getWorkflowSummary();
      setSummary(next);
      if (next.workstreams) setWorkstreams(next.workstreams);
    } catch {
      /* offline or minimal unit test harness */
    } finally {
      if (!silent) setSummaryLoading(false);
    }
  }, []);

  const loadIntelligence = useCallback(async () => {
    try {
      const intel = await getBoardIntelligenceApi();
      setWorkstreams(intel.workstreams);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (!initialSummary) void loadSummary(Boolean(summary));
    void loadIntelligence();
  }, [revision, initialSummary, loadSummary, loadIntelligence]);

  const switchView = (nextView: WorkbenchView) => {
    if (nextView === view) return;
    if (!confirmPendingNavigation()) return;
    onNavigate(nextView === 'board' ? '/workbench?view=board' : '/workbench');
  };

  const openDrawer = useCallback(
    (id: string) => {
      const params = new URLSearchParams();
      if (view === 'board') params.set('view', 'board');
      params.set('item', id);
      onNavigate(`/workbench?${params.toString()}`);
    },
    [onNavigate, view],
  );

  const closeDrawer = useCallback(() => {
    onNavigate(view === 'board' ? '/workbench?view=board' : '/workbench');
  }, [onNavigate, view]);

  const handlePulseUndo = async (step: EvolutionPulseStepSummary) => {
    if (undoingStepId !== null) return;
    setUndoingStepId(step.id);
    try {
      const res = await undoAutomationStepApi(step.id);
      const sampleId = res.negativeSampleId ?? null;
      if (sampleId) {
        setQuickTag({
          id: sampleId,
          summary: pick(
            `Undid "${step.title}" and recorded negative sample`,
            `已撤销「${step.title}」，系统已静默记录反例`,
          ),
          tags:
            res.suggestedQuickTags ??
            (locale === 'zh-CN'
              ? ['代码尚未合并/发版', '非Bug/纯咨询', '项目路由错了', '规则太泛/空话']
              : ['Not merged/released yet', 'Question / not a bug', 'Wrong repo route', 'Rule too broad']),
        });
      } else {
        emitNotice(pick(`Undid "${step.title}"`, `已撤销「${step.title}」`));
      }
      await loadSummary(true);
      refresh();
    } catch (err) {
      emitNotice(describeError(err).text);
    } finally {
      setUndoingStepId(null);
    }
  };

  const handleRowStatusChange = async (item: WorkflowPipelineItem, nextStatus: ItemStatus) => {
    const current = item.status ?? 'developing';
    if (savingRowId || nextStatus === current) return;
    setSavingRowId(item.id);
    try {
      await patchItem(
        item.id,
        { status: nextStatus },
        { expectVersion: item.version, idempotencyKey: newIdempotencyKey() },
      );
      emitNotice(
        pick(
          `Moved ${item.id} to "${statusLabel(nextStatus)}"`,
          `已将 ${item.id} 更新为「${statusLabel(nextStatus)}」`,
        ),
      );
      await loadSummary(true);
      refresh();
    } catch (err) {
      emitNotice(describeError(err).text);
    } finally {
      setSavingRowId(null);
    }
  };

  const handleOpenRuntimeWindow = async (
    runtimeId: string | undefined,
    sessionId: string | undefined,
    cwd: string | null | undefined,
  ) => {
    try {
      const res = await openRuntimeAppApi({
        runtimeId,
        sessionId,
        cwd: cwd ?? undefined,
      });
      emitNotice(
        res.opened
          ? pick(`Focused ${res.runtimeId}`, `已切换到 ${res.runtimeId}`)
          : pick(
              `${res.runtimeId} does not expose a desktop window opener`,
              `${res.runtimeId} 当前不支持桌面窗口唤起`,
            ),
      );
    } catch (err) {
      emitNotice(describeError(err).text);
    }
  };

  const runBoardEvolution = async () => {
    if (evolving) return;
    setEvolving(true);
    try {
      const res = await evolveBoardApi({ autoApplyHighConfidence: true });
      setWorkstreams(res.workstreams);
      emitNotice(res.result.summary);
      await loadSummary(true);
      refresh();
    } catch (err) {
      emitNotice(describeError(err).text);
    } finally {
      setEvolving(false);
    }
  };

  const allFocusPipeline = useMemo(() => {
    if (!summary) return [] as WorkflowPipelineItem[];
    return [
      ...summary.pipeline.developing.map((i) => ({
        ...i,
        status: i.status ?? ('developing' as const),
      })),
      ...summary.pipeline.pending_test.map((i) => ({
        ...i,
        status: i.status ?? ('pending_test' as const),
      })),
      ...summary.pipeline.testing.map((i) => ({
        ...i,
        status: i.status ?? ('testing' as const),
      })),
      ...summary.pipeline.pending_release.map((i) => ({
        ...i,
        status: i.status ?? ('pending_release' as const),
      })),
    ];
  }, [summary]);

  const filteredFocusItems = useMemo(() => {
    const q = focusQuery.trim().toLowerCase();
    return allFocusPipeline.filter((it) => {
      if (
        focusProject &&
        it.projectKey !== focusProject &&
        !it.projectKeys?.includes(focusProject)
      ) {
        return false;
      }
      if (!q) return true;
      return `${it.id} ${it.title} ${it.projectLabel ?? ''} ${it.nextStep ?? ''} ${it.blockedReason ?? ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [allFocusPipeline, focusProject, focusQuery]);

  const decisionItems = useMemo(() => {
    return filteredFocusItems.filter((it) => {
      const hv = it.harvestSummary;
      const hasPendingHarvest =
        hv &&
        hv.humanOutcome === 'pending' &&
        (hv.changedFileCount > 0 || hv.commitShasCount > 0);
      return Boolean(hasPendingHarvest || hv?.whyStale);
    });
  }, [filteredFocusItems]);

  const activeNowItems = useMemo(() => {
    const activeIds = new Set(summary?.activeNowItemIds ?? []);
    const decisionIds = new Set(decisionItems.map((i) => i.id));
    return filteredFocusItems.filter((it) => activeIds.has(it.id) && !decisionIds.has(it.id));
  }, [filteredFocusItems, summary, decisionItems]);

  const mineRows = useMemo(
    () => filteredFocusItems.filter((it) => (it.status ?? 'developing') === 'developing'),
    [filteredFocusItems],
  );
  const waitingRows = useMemo(
    () => filteredFocusItems.filter((it) => (it.status ?? 'developing') !== 'developing'),
    [filteredFocusItems],
  );
  const focusListRows = focusTab === 'mine' ? mineRows : waitingRows;

  const focusProjectOptions = useMemo(() => {
    const counts = new Map<string, { key: string; label: string; count: number }>();
    for (const it of allFocusPipeline) {
      if (!it.projectKey) continue;
      const curr = counts.get(it.projectKey);
      if (curr) curr.count += 1;
      else {
        counts.set(it.projectKey, {
          key: it.projectKey,
          label: displayProjectName(it, unlinkedLabel),
          count: 1,
        });
      }
    }
    return [...counts.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    );
  }, [allFocusPipeline, unlinkedLabel]);

  const displayedItems = useMemo(
    () => mergeBoardItems(data.items, observedItems),
    [data.items, observedItems],
  );
  const moving = move ? displayedItems.find((item) => item.id === move.id) : undefined;
  const dropReleased = (id: string) => {
    const item = displayedItems.find((i) => i.id === id);
    if (item && item.status !== 'released') setMove({ id, target: 'released' });
  };
  const organization = useMemo(
    () => buildBoardOrganization({ ...data, items: displayedItems }),
    [data, displayedItems],
  );
  const boardItems = useMemo(
    () =>
      displayedItems.filter((item) => {
        const itemOrganization = organization.items[item.id];
        return (
          (!project || item.projectKeys?.includes(project)) &&
          (kind === 'all' || kind === item.kind) &&
          matchesBugSource(item, bugSource, itemOrganization) &&
          `${item.title} ${item.id} ${item.latestProgress ?? ''}`
            .toLowerCase()
            .includes(query.toLowerCase())
        );
      }),
    [displayedItems, project, kind, query, bugSource, organization],
  );
  const developingCount = displayedItems.filter((i) => i.status === 'developing').length;
  const testingCount = displayedItems.filter((i) => i.status === 'testing').length;
  const blockedCount = displayedItems.filter((i) => isBlocked(i)).length;
  const releasedItems = boardItems.filter((i) => i.status === 'released');
  const visibleItems = useMemo(
    () => boardItems.filter((item) => item.status !== 'released' || history),
    [boardItems, history],
  );
  const visibleSelected = useMemo(() => {
    const visibleIds = new Set(visibleItems.map((item) => item.id));
    return [...selectedItems.values()].filter((item) => visibleIds.has(item.id));
  }, [visibleItems, selectedItems]);
  const selectedIds = useMemo(() => new Set(selectedItems.keys()), [selectedItems]);
  const changedItems = visibleItems.filter((item) => {
    const selected = selectedItems.get(item.id);
    return selected && selected.version !== item.version;
  });
  const allVisibleSelected =
    visibleItems.length > 0 && visibleItems.every((item) => selectedIds.has(item.id));

  useEffect(() => {
    const visibleIds = new Set(visibleItems.map((item) => item.id));
    setSelectedItems((previous) => {
      if ([...previous.keys()].every((id) => visibleIds.has(id))) return previous;
      return new Map([...previous].filter(([id]) => visibleIds.has(id)));
    });
  }, [visibleItems, selectedItems]);

  const toggleSelection = (item: Item) => {
    if (batchLocked) return;
    setSelectedItems((previous) => {
      const next = new Map(previous);
      if (next.has(item.id)) next.delete(item.id);
      else {
        next.set(item.id, {
          id: item.id,
          title: item.title,
          status: item.status,
          version: item.version,
        });
      }
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelectedItems((previous) => {
      if (allVisibleSelected) return new Map();
      const next = new Map(previous);
      for (const item of visibleItems) {
        if (!next.has(item.id)) {
          next.set(item.id, {
            id: item.id,
            title: item.title,
            status: item.status,
            version: item.version,
          });
        }
      }
      return next;
    });
  };

  const handleUngroupWorkstream = async (id: string) => {
    try {
      await ungroupWorkstreamApi(id);
      emitNotice(pick(`Ungrouped workstream ${id}`, `已拆分工作单元 ${id}`));
      await loadIntelligence();
    } catch (err) {
      emitNotice(describeError(err).text);
    }
  };

  const beginDelete = (item: Item) => {
    setDeleteIntent({ item, key: newIdempotencyKey() });
    setDeleteError(null);
    setDeleteUncertain(false);
  };

  const remove = async () => {
    if (!deleteIntent || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteItem(deleteIntent.item.id, deleteIntent.item.version, deleteIntent.key);
      emitNotice(
        pick(
          `Deleted ${deleteIntent.item.id}. Repository files and git history remain untouched.`,
          `已删除 ${deleteIntent.item.id}。原信号与项目文件不受影响。`,
        ),
      );
      setDeleteIntent(null);
      setDeleteUncertain(false);
      refresh();
      void loadSummary(true);
    } catch (error) {
      setDeleteUncertain(error instanceof TimeoutError || error instanceof NetworkError);
      setDeleteError(
        error instanceof ApiError && error.isVersionConflict
          ? pick(
              'Item changed elsewhere; cancel and refresh before deleting.',
              '事项已发生变化，请取消后刷新看板，再重新确认删除。',
            )
          : describeError(error).text,
      );
    } finally {
      setDeleting(false);
    }
  };

  const pulse = summary?.evolutionPulse24h ?? null;
  const runtimeQuota = summary?.runtimeQuota ?? null;
  const worktreeQuota = summary?.worktreeQuota ?? null;
  const dualTokens = summary?.dualTokens ?? null;
  const quotaWarning = Boolean(
    (runtimeQuota &&
      runtimeQuota.maxSessions !== null &&
      runtimeQuota.activeSessions >= runtimeQuota.maxSessions) ||
      (worktreeQuota && worktreeQuota.staleDirtyWorktrees > 0),
  );

  const anchoredIds = new Set<string>();
  const renderFocusPlanet = (itemId: string, size: number) => {
    const nodeId = itemNodeId(itemId);
    if (!graphNodeIds.has(nodeId) || anchoredIds.has(nodeId)) return null;
    anchoredIds.add(nodeId);
    return <PlanetAnchor id={nodeId} size={size} />;
  };

  return (
    <div className="page workbench-v2-page">
      {summary ? (
        <section
          className="wb-pulse-strip"
          aria-label={pick('24h self-evolution pulse & resource quotas', '24 小时自演进脉搏与资源状态')}
        >
          <div className="wb-pulse-left">
            <span className="wb-pulse-brand">
              <i className="wb-pulse-dot" aria-hidden="true" />
              {pick('24h Evolution', '24h 自演进')}
            </span>
            {pulse ? (
              <div className="wb-pulse-metrics mono">
                <span>
                  {pick('Inbox', '收件箱分流')} <strong>{pulse.autoInboxResolved}</strong>
                </span>
                <span>
                  {pick('Lifecycle', '状态流转')} <strong>{pulse.autoLifecycleMoved}</strong>
                </span>
                <span>
                  {pick('Rules', '规则护航')} <strong>{pulse.rulesGuardedSessions}</strong>
                </span>
                {pulse.negativeSamplesLearned > 0 ? (
                  <span>
                    {pick('Corrections', '新学反例')} <strong>{pulse.negativeSamplesLearned}</strong>
                  </span>
                ) : null}
                {pulse.selfHealFixed > 0 ? (
                  <span>
                    {pick('Self-heal', '自愈')} <strong>{pulse.selfHealFixed}</strong>
                  </span>
                ) : null}
              </div>
            ) : null}
            {pulse && pulse.recentUndoableSteps.length > 0 ? (
              <button
                type="button"
                className="wb-pulse-expand-btn"
                aria-expanded={pulseOpen}
                onClick={() => setPulseOpen((v) => !v)}
              >
                {pick(
                  `Recent (${pulse.recentUndoableSteps.length})`,
                  `最近动作（${pulse.recentUndoableSteps.length}）`,
                )}{' '}
                {pulseOpen ? '▴' : '▾'}
              </button>
            ) : null}
          </div>

          <div className="wb-pulse-right mono">
            {worktreeQuota ? (
              <button
                type="button"
                className={`wb-resource-pill${quotaWarning ? ' is-warn' : ''}`}
                onClick={() => onNavigate('/evolution?tab=metrics')}
              >
                {runtimeQuota
                  ? `RT ${runtimeQuota.activeSessions}/${runtimeQuota.maxSessions ?? '∞'} · `
                  : ''}
                WT {worktreeQuota.activeManagedWorktrees}/{worktreeQuota.maxGlobalWorktrees}
              </button>
            ) : null}
            {dualTokens ? (
              <>
                <button
                  type="button"
                  className={`wb-resource-pill${dualTokens.brain.circuitBroken ? ' is-danger' : ''}`}
                  title={pick(
                    'NavMark Brain daily token usage (independent circuit breaker)',
                    'NavMark 后台大脑今日 Token 消耗（独立熔断护栏）',
                  )}
                  onClick={() => onNavigate('/evolution?tab=metrics')}
                >
                  Brain {fmtCompactTokens(dualTokens.brain.todayUsed)}
                  {dualTokens.brain.dailyLimit > 0
                    ? ` / ${fmtCompactTokens(dualTokens.brain.dailyLimit)}`
                    : ''}
                </button>
                <button
                  type="button"
                  className={`wb-resource-pill${dualTokens.agentRuntime.autoCircuitBroken ? ' is-warn' : ''}`}
                  title={pick(
                    'Agent Runtime daily auto-dispatch token ledger',
                    'Agent 运行时今日自动派单 Token 账本',
                  )}
                  onClick={() => onNavigate('/evolution?tab=metrics')}
                >
                  Agent {dualTokens.agentRuntime.estimated ? '~' : ''}
                  {fmtCompactTokens(dualTokens.agentRuntime.todayUsed)}
                  {dualTokens.agentRuntime.dailyAutoLimit > 0
                    ? ` / ${fmtCompactTokens(dualTokens.agentRuntime.dailyAutoLimit)}`
                    : ''}
                </button>
              </>
            ) : null}
          </div>
        </section>
      ) : null}

      {pulseOpen && pulse && pulse.recentUndoableSteps.length > 0 ? (
        <section
          className="wb-pulse-dropdown"
          aria-label={pick('Recent undoable automation steps', '最近可撤销自演进动作')}
        >
          <ul className="wb-pulse-steps">
            {pulse.recentUndoableSteps.map((step) => (
              <li key={step.id} className="wb-pulse-step-row">
                <div className="wb-pulse-step-copy">
                  <span className="badge">{step.module}</span>
                  <strong>{step.title}</strong>
                  {step.reason ? <span className="muted">{step.reason}</span> : null}
                  <time className="mono muted">{formatTime(step.createdAt)}</time>
                </div>
                {step.undoneAt ? (
                  <span className="muted">{pick('Undone', '已撤销')}</span>
                ) : step.canUndo ? (
                  <button
                    type="button"
                    className="btn btn-quiet"
                    disabled={undoingStepId === step.id}
                    onClick={() => void handlePulseUndo(step)}
                  >
                    {undoingStepId === step.id
                      ? pick('Undoing…', '撤销中…')
                      : t('evolution.undo')}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="wb-pulse-dropdown-foot">
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => onNavigate('/evolution?tab=audit')}
            >
              {pick('Open full Evolution Audit Log →', '查看完整自演进审计流 →')}
            </button>
          </div>
        </section>
      ) : null}

      <QuickTagBar
        feedback={quickTag}
        onDismiss={() => setQuickTag(null)}
        onNotice={emitNotice}
      />

      <header className="wb-header">
        <div className="wb-header-copy">
          <span className="eyebrow">WORKBENCH 2.0</span>
          <h1>{view === 'focus' ? t('workbench.focusView') : t('workbench.boardView')}</h1>
        </div>
        <div className="wb-header-controls">
          <div
            className="segmented-control"
            role="group"
            aria-label={pick('Workbench view mode', '工作台视图模式')}
          >
            <button
              type="button"
              className={view === 'focus' ? 'segment-active' : ''}
              aria-pressed={view === 'focus'}
              onClick={() => switchView('focus')}
            >
              {t('workbench.focusView')}
            </button>
            <button
              type="button"
              className={view === 'board' ? 'segment-active' : ''}
              aria-pressed={view === 'board'}
              onClick={() => switchView('board')}
            >
              {t('workbench.boardView')}
            </button>
          </div>
          <button
            type="button"
            className="btn"
            disabled={evolving || batchLocked}
            onClick={() => void runBoardEvolution()}
          >
            {evolving
              ? pick('Syncing…', '智能同步中…')
              : pick('Sync Workstreams & Lifecycle', '聚合工作单元与状态同步')}
          </button>
        </div>
      </header>

      {view === 'focus' ? (
        <div className="wb-focus-view">
          {summaryLoading && !summary ? <p className="muted">{t('app.loading')}</p> : null}

          {decisionItems.length > 0 ? (
            <section
              className="wb-zone"
              aria-label={pick('Awaiting Human Review', '待拍板与交付验收')}
            >
              <div className="wb-zone-head">
                <h2>{pick('Awaiting Human Review / Sign-off', '待拍板 / 验收交付')}</h2>
                <span className="mono wb-zone-count">{decisionItems.length}</span>
              </div>
              <div className="wb-decision-grid">
                {decisionItems.map((it) => {
                  const hv = it.harvestSummary;
                  const itemKind = it.kind ?? 'bug';
                  const verdictMeta = hv?.reviewVerdict
                    ? verdictShortLabels[hv.reviewVerdict]
                    : null;
                  return (
                    <article key={it.id} className="wb-decision-card">
                      <div className="wb-decision-top">
                        <div className="wb-decision-badges">
                          {renderFocusPlanet(it.id, 22)}
                          <span className={`kind-chip kind-chip-${itemKind}`}>
                            {it.kind === 'requirement' ? kindLabel('requirement') : 'BUG'}
                          </span>
                          <code className="mono">{it.id}</code>
                          <span className="wb-repo-pill">
                            {displayProjectName(it, unlinkedLabel)}
                          </span>
                          {verdictMeta ? (
                            <span className={`wb-verdict-pill wb-verdict-${verdictMeta.tone}`}>
                              {verdictMeta.text}
                            </span>
                          ) : null}
                          {hv?.whyStale ? (
                            <span className="badge badge-warn" title={hv.whyStale}>
                              {t('verification.stale')}
                            </span>
                          ) : null}
                        </div>
                        <select
                          className="select wb-row-status-select"
                          aria-label={`${it.id} status`}
                          value={it.status ?? 'developing'}
                          disabled={savingRowId === it.id}
                          onChange={(e) =>
                            void handleRowStatusChange(it, e.target.value as ItemStatus)
                          }
                        >
                          {MOVE_TARGETS.map((s) => (
                            <option key={s} value={s}>
                              {statusLabel(s)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button
                        type="button"
                        className="wb-decision-title"
                        onClick={() => openDrawer(it.id)}
                      >
                        {it.title}
                      </button>
                      <p className="wb-decision-sub">
                        {conciseNextStep(
                          it.nextStep,
                          it.latestProgress ||
                            pick(
                              'Inspect isolated diff & attested checks before approving',
                              '查看隔离 Diff 与验证证据后拍板',
                            ),
                        )}
                      </p>
                      <div className="wb-decision-foot">
                        <div className="wb-decision-stats mono">
                          {(hv?.changedFileCount ?? 0) > 0 ? (
                            <span>
                              {pick(
                                `${hv!.changedFileCount} file(s)`,
                                `改动 ${hv!.changedFileCount} 文件`,
                              )}
                            </span>
                          ) : null}
                          {(hv?.commitShasCount ?? 0) > 0 ? (
                            <span>
                              {pick(
                                `${hv!.commitShasCount} commit(s)`,
                                `本地提交 ${hv!.commitShasCount}`,
                              )}
                            </span>
                          ) : null}
                          {it.triggeredRulesCount > 0 ? (
                            <span>
                              {pick(
                                `${it.triggeredRulesCount} rule(s)`,
                                `护航规则 ${it.triggeredRulesCount}`,
                              )}
                            </span>
                          ) : null}
                        </div>
                        <div className="wb-decision-actions">
                          {localLaunchEnabled && it.agentSession ? (
                            <button
                              type="button"
                              className="btn btn-quiet"
                              onClick={() =>
                                void handleOpenRuntimeWindow(
                                  it.agentSession?.runtimePlugin,
                                  it.agentSession?.sessionId,
                                  it.agentSession?.worktreePath ?? it.agentSession?.cwd,
                                )
                              }
                            >
                              ↗ {it.agentSession.runtimePlugin || 'Agent'}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => openDrawer(it.id)}
                          >
                            {pick('Review ▸', '审阅拍板 ▸')}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ) : null}

          {activeNowItems.length > 0 || (summary?.standaloneSessions?.length ?? 0) > 0 ? (
            <section className="wb-zone" aria-label={t('workbench.activeNow')}>
              <div className="wb-zone-head">
                <h2>{t('workbench.activeNow')}</h2>
                <span className="mono wb-zone-count">
                  {activeNowItems.length + (summary?.standaloneSessions?.length ?? 0)}
                </span>
              </div>
              <div className="wb-active-grid">
                {activeNowItems.map((it) => {
                  const isLive =
                    it.agentSession?.status === 'running' ||
                    it.agentSession?.status === 'queued';
                  return (
                    <article key={it.id} className="wb-active-card">
                      <div className="wb-active-head">
                        {renderFocusPlanet(it.id, 22)}
                        <span className="wb-repo-pill">
                          {displayProjectName(it, unlinkedLabel)}
                        </span>
                        <code className="mono">{it.id}</code>
                        {isLive ? (
                          <span className="wb-live-pill">
                            <i className="wb-thread-dot" aria-hidden="true" />
                            {it.agentSession?.runtimePlugin || 'Agent'}
                          </span>
                        ) : null}
                        {it.dirtyCount > 0 ? (
                          <span className="mono wb-dirty-pill">
                            {pick(`${it.dirtyCount} dirty`, `未提交 ${it.dirtyCount}`)}
                          </span>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="wb-active-title"
                        onClick={() => openDrawer(it.id)}
                      >
                        {it.title}
                      </button>
                      <div className="wb-active-foot">
                        <span className="muted wb-active-next">
                          {conciseNextStep(
                            it.nextStep,
                            it.activeBranch
                              ? `${pick('Branch', '分支')} ${it.activeBranch}`
                              : pick('Open drawer to inspect', '点击打开抽屉跟进'),
                          )}
                        </span>
                        <div className="wb-active-actions">
                          {localLaunchEnabled && it.agentSession ? (
                            <button
                              type="button"
                              className="btn btn-quiet"
                              onClick={() =>
                                void handleOpenRuntimeWindow(
                                  it.agentSession?.runtimePlugin,
                                  it.agentSession?.sessionId,
                                  it.agentSession?.worktreePath ?? it.agentSession?.cwd,
                                )
                              }
                            >
                              ↗ {it.agentSession.runtimePlugin || 'Agent'}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn"
                            onClick={() => openDrawer(it.id)}
                          >
                            {pick('Drawer ▸', '工作台 ▸')}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
                {(summary?.standaloneSessions ?? []).map((sess) => (
                  <article
                    key={sess.sessionId}
                    className="wb-active-card wb-active-standalone"
                  >
                    <div className="wb-active-head">
                      <span className="wb-repo-pill">{sess.repoName}</span>
                      <span className="badge">{t('workbench.standaloneSessions')}</span>
                      {sess.branch ? <code className="mono">⎇ {sess.branch}</code> : null}
                    </div>
                    <strong className="wb-active-title-static">{sess.title}</strong>
                    <div className="wb-active-foot">
                      <span className="muted wb-active-next">
                        {sess.lastAssistantSnippet ??
                          pick('Unlinked standalone agent session', '未绑定事项单的独立会话')}
                      </span>
                      {localLaunchEnabled ? (
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() =>
                            void handleOpenRuntimeWindow(
                              sess.runtimePlugin,
                              sess.sessionId,
                              sess.worktreePath ?? sess.cwd,
                            )
                          }
                        >
                          ↗ {sess.runtimePlugin || 'Agent'}
                        </button>
                      ) : null}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ) : null}

          <section className="wb-zone wb-list-zone" aria-label={t('workbench.focusView')}>
            <div className="wb-list-toolbar">
              <div
                className="segmented-control"
                role="tablist"
                aria-label={pick('Focus stage filter', '焦点阶段筛选')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={focusTab === 'mine'}
                  className={focusTab === 'mine' ? 'segment-active' : ''}
                  onClick={() => setFocusTab('mine')}
                >
                  {pick('In Development', '手头要干')}{' '}
                  <span className="mono">({mineRows.length})</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={focusTab === 'waiting'}
                  className={focusTab === 'waiting' ? 'segment-active' : ''}
                  onClick={() => setFocusTab('waiting')}
                >
                  {pick('Verification / Release', '等回测 / 发版')}{' '}
                  <span className="mono">({waitingRows.length})</span>
                </button>
              </div>

              <div className="wb-list-filters">
                <label className="filter-search wb-compact-search">
                  <Icon name="search" size={15} />
                  <input
                    aria-label={t('workbench.filterPlaceholder')}
                    placeholder={t('workbench.filterPlaceholder')}
                    value={focusQuery}
                    onChange={(e) => setFocusQuery(e.target.value)}
                  />
                </label>
                <select
                  className="select"
                  aria-label={pick('Filter by project', '按项目筛选')}
                  value={focusProject}
                  onChange={(e) => setFocusProject(e.target.value)}
                >
                  <option value="">{pick('All projects', '全部项目')}</option>
                  {focusProjectOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label} ({opt.count})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {allFocusPipeline.length === 0 && displayedItems.length === 0 ? (
              <EmptyState
                kind="no-items"
                title={t('workbench.emptyTitle')}
                hint={t('workbench.emptyHint')}
                actionLabel={t('nav.inbox')}
                onAction={() => onNavigate('/inbox')}
              />
            ) : focusListRows.length === 0 ? (
              <p className="wb-list-empty muted">
                {pick(
                  'No items match current stage and filter.',
                  `当前筛选下没有${focusTab === 'mine' ? '开发中' : '待测试 / 待上线'}事项。`,
                )}
              </p>
            ) : (
              <ul className="wb-flat-rows" aria-label={t('workbench.focusView')}>
                {focusListRows.map((it) => {
                  const hv = it.harvestSummary;
                  const itemKind = it.kind ?? 'bug';
                  const verdictMeta = hv?.reviewVerdict
                    ? verdictShortLabels[hv.reviewVerdict]
                    : null;
                  const isLive =
                    it.agentSession?.status === 'running' ||
                    it.agentSession?.status === 'queued';
                  return (
                    <li
                      key={it.id}
                      data-item-id={it.id}
                      className={`wb-flat-row${drawerItemId === it.id ? ' is-selected' : ''}`}
                    >
                      <button
                        type="button"
                        className="wb-flat-row-main"
                        onClick={() => openDrawer(it.id)}
                      >
                        {renderFocusPlanet(it.id, 18)}
                        <span className={`kind-chip kind-chip-${itemKind}`}>
                          {it.kind === 'requirement' ? kindLabel('requirement') : 'BUG'}
                        </span>
                        <code className="mono wb-flat-id">{it.id}</code>
                        <span className="wb-repo-pill">
                          {displayProjectName(it, unlinkedLabel)}
                        </span>
                        <span className="wb-flat-title">{it.title}</span>
                        {it.blockedReason ? (
                          <span className="wb-blocked-tag" title={it.blockedReason}>
                            {t('status.blocked')}
                          </span>
                        ) : null}
                        {isLive ? (
                          <span className="wb-live-pill">
                            {it.agentSession?.runtimePlugin || 'Agent'}
                          </span>
                        ) : null}
                        {verdictMeta ? (
                          <span className={`wb-verdict-pill wb-verdict-${verdictMeta.tone}`}>
                            {verdictMeta.text}
                          </span>
                        ) : null}
                        {it.triggeredRulesCount > 0 ? (
                          <span className="mono wb-rule-count-pill">
                            {pick(
                              `Rules ${it.triggeredRulesCount}`,
                              `规则 ${it.triggeredRulesCount}`,
                            )}
                          </span>
                        ) : null}
                        <span className="wb-flat-next muted">
                          {conciseNextStep(it.nextStep, it.blockedReason ?? '')}
                        </span>
                      </button>

                      <div className="wb-flat-row-controls">
                        <select
                          className="select wb-row-status-select"
                          aria-label={`${it.id} status`}
                          value={it.status ?? 'developing'}
                          disabled={savingRowId === it.id}
                          onChange={(e) =>
                            void handleRowStatusChange(it, e.target.value as ItemStatus)
                          }
                        >
                          {MOVE_TARGETS.map((s) => (
                            <option key={s} value={s}>
                              {statusLabel(s)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t('drawer.openDetail')}
                          title={t('drawer.openDetail')}
                          onClick={() => onOpen(it.id)}
                        >
                          <Icon name="arrow" size={14} />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      ) : (
        <div className="wb-board-view">
          <div className="board-overview">
            <div>
              <span className="live-indicator" />
              {t('status.developing')}
              <strong className="mono">{developingCount}</strong>
            </div>
            <div>
              <span className="testing-indicator" />
              {t('status.testing')}
              <strong className="mono">{testingCount}</strong>
            </div>
            <div>
              <span className="blocked-indicator" />
              {t('status.blocked')}
              <strong className="mono">{blockedCount}</strong>
            </div>
            <span className="board-overview-caption">
              {pick(
                'Requirements · Bugs · Progress · Relations',
                '需求 · Bug · 进度 · 关联',
              )}
            </span>
          </div>
          <div className="space-filterbar">
            <label className="filter-search">
              <Icon name="search" size={16} />
              <input
                aria-label={t('workbench.filterPlaceholder')}
                placeholder={t('workbench.filterPlaceholder')}
                value={query}
                disabled={batchLocked}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <select
              className="select"
              aria-label={pick('Filter by project', '按项目筛选')}
              value={project}
              disabled={batchLocked}
              onChange={(e) => setProject(e.target.value)}
            >
              <option value="">{pick('All projects', '全部项目')}</option>
              {data.projects.map((p) => (
                <option key={p.projectKey} value={p.projectKey}>
                  {projectLabel(p)}
                </option>
              ))}
            </select>
            {kind === 'requirement' ? null : (
              <select
                className="select"
                aria-label={pick('Filter by bug origin', '按 Bug 来源筛选')}
                value={bugSource}
                disabled={batchLocked}
                onChange={(e) => setBugSource(e.target.value as BugSourceFilter)}
              >
                <option value="all">{pick('All bug origins', '全部 Bug 来源')}</option>
                <option value="independent">{pick('Independent', '独立问题')}</option>
                <option value="regression">{pick('Regression', '回归问题')}</option>
                <option value="external_report">{pick('External report', '外部反馈')}</option>
                <option value="monitoring">{pick('Monitoring', '监控发现')}</option>
                <option value="unknown">{pick('Origin unregistered', '来源未登记')}</option>
              </select>
            )}
            <div className="segmented-control" role="group" aria-label="Kind">
              {(
                [
                  ['all', pick('All', '全部')],
                  ['requirement', kindLabel('requirement')],
                  ['bug', 'Bug'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={kind === value ? 'segment-active' : ''}
                  aria-pressed={kind === value}
                  disabled={batchLocked}
                  onClick={() => {
                    setKind(value);
                    if (value === 'requirement') setBugSource('all');
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="segmented-control board-density-control" role="group">
              <button
                type="button"
                className={!simplified ? 'segment-active' : ''}
                aria-pressed={!simplified}
                disabled={batchLocked}
                onClick={() => setSimplified(false)}
              >
                {pick('Detailed', '完整')}
              </button>
              <button
                type="button"
                className={simplified ? 'segment-active' : ''}
                aria-pressed={simplified}
                disabled={batchLocked}
                onClick={() => setSimplified(true)}
              >
                {pick('Compact', '简化')}
              </button>
            </div>
            <button
              type="button"
              className={`btn${groupWorkstreams ? ' btn-primary' : ''}`}
              disabled={batchLocked}
              onClick={() => setGroupWorkstreams((v) => !v)}
            >
              {groupWorkstreams
                ? pick(
                    `Group Workstreams (${workstreams.length})`,
                    `按工作单元折叠（${workstreams.length}）`,
                  )
                : pick('Ungroup Cards', '平铺全部卡片')}
            </button>
            {!batchMode ? (
              <button
                type="button"
                className="btn"
                disabled={Boolean(move)}
                onClick={() => setBatchMode(true)}
              >
                {pick('Batch Select', '批量操作')}
              </button>
            ) : null}
          </div>

          {batchMode ? (
            <BoardBatch
              selected={visibleSelected}
              visibleItems={visibleItems}
              changedItems={changedItems}
              allVisibleSelected={allVisibleSelected}
              onSelectAll={selectAllVisible}
              onClearSelection={() => setSelectedItems(new Map())}
              onSelectionChange={(remaining) =>
                setSelectedItems(new Map(remaining.map((item) => [item.id, item])))
              }
              onReconfirmChanged={() =>
                setSelectedItems((previous) => {
                  const next = new Map(previous);
                  for (const item of changedItems) {
                    if (next.has(item.id)) {
                      next.set(item.id, {
                        id: item.id,
                        title: item.title,
                        status: item.status,
                        version: item.version,
                      });
                    }
                  }
                  return next;
                })
              }
              onFinished={(saved, conflicts) => {
                setObservedItems((previous) => {
                  const next = new Map(previous);
                  for (const item of [...saved, ...conflicts]) {
                    if (!next.has(item.id) || next.get(item.id)!.version < item.version) {
                      next.set(item.id, item);
                    }
                  }
                  return next;
                });
                refresh();
                void loadSummary(true);
                if (saved.some((item) => item.status === 'released')) setHistory(true);
              }}
              onLockChange={setBatchLocked}
              onExit={() => {
                setSelectedItems(new Map());
                setBatchMode(false);
              }}
            />
          ) : null}

          {displayedItems.length === 0 ? (
            <EmptyState
              kind="no-items"
              title={t('workbench.emptyTitle')}
              hint={t('workbench.emptyHint')}
            />
          ) : (
            <Board
              items={boardItems}
              compact={simplified}
              onOpen={onOpen}
              onOpenDrawer={openDrawer}
              onSelect={(id) => select(itemNodeId(id))}
              projects={data.projects}
              onMove={(id, status) => setMove({ id, target: status })}
              onDelete={beginDelete}
              organization={organization}
              selectionMode={batchMode}
              selectedIds={selectedIds}
              selectionDisabled={batchLocked}
              onToggleSelection={toggleSelection}
              workstreams={workstreams}
              groupWorkstreams={groupWorkstreams}
              onUngroupWorkstream={(wsId) => void handleUngroupWorkstream(wsId)}
            />
          )}

          {move && moving ? (
            <BoardMove
              key={`${move.id}:${move.target}`}
              item={moving}
              target={move.target}
              onSaved={() => {
                refresh();
                void loadSummary(true);
                if (move.target === 'released') setHistory(true);
              }}
              onClose={() => setMove(null)}
            />
          ) : null}

          <div className="board-secondary-actions">
            <button
              type="button"
              className="btn btn-quiet"
              aria-expanded={inbox}
              onClick={() => setInbox((v) => !v)}
            >
              {pick('Unlinked Git Activity', '未登记活动')}
              <Icon name="arrow" size={15} />
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              aria-expanded={events}
              onClick={() => setEvents((v) => !v)}
            >
              {pick('Observations', '观察事件')}
              <Icon name="arrow" size={15} />
            </button>
            <button
              type="button"
              className={`btn btn-quiet${releasedOver ? ' board-column-drop' : ''}`}
              data-board-status="released"
              aria-expanded={history}
              disabled={batchLocked}
              onDragOver={(event) => {
                if (
                  !batchMode &&
                  event.dataTransfer.types.includes('application/x-navmark-item')
                ) {
                  event.preventDefault();
                  setReleasedOver(true);
                }
              }}
              onDragLeave={() => setReleasedOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setReleasedOver(false);
                if (!batchMode) {
                  dropReleased(event.dataTransfer.getData('application/x-navmark-item'));
                }
              }}
              onClick={() => setHistory((v) => !v)}
            >
              {pick(
                `Released Archive (${releasedItems.length})`,
                `已上线的事项（${releasedItems.length}）`,
              )}
            </button>
          </div>
          {inbox ? <ActivityInbox onNavigate={onNavigate} onChanged={() => undefined} /> : null}
          {events ? <EventInbox /> : null}
          {history ? (
            <div className="released-cards">
              {releasedItems.map((item) => (
                <div
                  className={`released-card${selectedIds.has(item.id) ? ' released-card-selected' : ''}`}
                  key={item.id}
                >
                  {batchMode ? (
                    <label className="board-select-control">
                      <input
                        type="checkbox"
                        aria-label={`${item.id} ${item.title}`}
                        checked={selectedIds.has(item.id)}
                        disabled={batchLocked}
                        onChange={() => toggleSelection(item)}
                      />
                    </label>
                  ) : null}
                  <button
                    type="button"
                    className="released-card-open"
                    disabled={batchMode && batchLocked}
                    onClick={() => {
                      if (batchMode) toggleSelection(item);
                      else onOpen(item.id);
                    }}
                  >
                    <PlanetAnchor id={itemNodeId(item.id)} size={26} />
                    <span>
                      {item.title}
                      <small>
                        {item.id} · {formatTime(item.updatedAt)}
                      </small>
                    </span>
                    <Icon name="arrow" size={16} />
                  </button>
                  {!batchMode ? (
                    <button
                      type="button"
                      className="board-delete"
                      aria-label={`${pick('Delete', '删除')} ${item.id}`}
                      onClick={() => beginDelete(item)}
                    >
                      {pick('Delete', '删除')}
                    </button>
                  ) : null}
                </div>
              ))}
              {releasedItems.length === 0 ? (
                <p className="muted">
                  {pick('No released items.', '没有已上线的事项。')}
                </p>
              ) : null}
            </div>
          ) : null}
          <p className="view-footnote">
            {pick(
              'Status reflects explicit attested progress · Commit counts never imply completion',
              '进度以记录的状态与验证证据为准 · 不用提交数量推算完成度',
            )}
          </p>
        </div>
      )}

      {localNotice ? (
        <div className="toast" role="status">
          {localNotice}
        </div>
      ) : null}

      {deleteIntent ? (
        <Confirmation
          title={pick(
            `Delete ${deleteIntent.item.kind === 'bug' ? 'Bug' : 'Requirement'}?`,
            `删除${deleteIntent.item.kind === 'bug' ? ' Bug' : '需求'}？`,
          )}
          descriptionId="delete-description"
          danger
          busy={deleting}
          confirmDisabled={Boolean(deleteError && !deleteUncertain)}
          confirmLabel={
            deleting
              ? pick('Deleting…', '正在删除…')
              : deleteUncertain
                ? t('common.retry')
                : t('common.confirm')
          }
          onCancel={() => {
            setDeleteIntent(null);
            if (deleteUncertain || deleteError) refresh();
          }}
          onConfirm={() => void remove()}
        >
          <p className="confirmation-target">
            <code>{deleteIntent.item.id}</code> {deleteIntent.item.title}
          </p>
          <p id="delete-description">
            {pick(
              'Removes this item and its ledger revisions permanently. Repository files and git history are untouched.',
              '将删除这条事项及其进展、验证与关联记录，不可撤销。项目文件和 Git 历史不受影响。',
            )}
          </p>
          {deleteError ? (
            <p className="notice notice-error" role="alert">
              {deleteError}
            </p>
          ) : null}
        </Confirmation>
      ) : null}

      <ItemWorkbenchDrawer
        open={Boolean(drawerItemId)}
        itemId={drawerItemId}
        launchTargets={launchTargets}
        pluginLaunchTargets={pluginLaunchTargets}
        localLaunchEnabled={localLaunchEnabled}
        onClose={closeDrawer}
        onNavigate={onNavigate}
        onChanged={() => {
          refresh();
          void loadSummary(true);
        }}
        onNotice={emitNotice}
      />
    </div>
  );
}
