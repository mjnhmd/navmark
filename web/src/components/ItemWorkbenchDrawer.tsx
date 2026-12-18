import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { itemLaunchInstruction } from '../../../src/shared/launchLinks';
import {
  ApiError,
  archiveAgentSessionApi,
  commitAgentSessionApi,
  copyItemContext,
  describeError,
  getAgentSessionDiffApi,
  getItemWorkbenchApi,
  getSessionEvalApi,
  listRuntimesApi,
  newIdempotencyKey,
  openRuntimeAppApi,
  patchItem,
  postItemTrackerCommentApi,
  previewItemTrackerCommentApi,
  refreshItemPlainBriefApi,
  retireRuleApi,
  rollbackAgentSessionApi,
  runSessionEvalApi,
  startAgentSessionApi,
  stopAgentSessionApi,
  submitEvalFindingVerdictApi,
  updateSessionHumanOutcomeApi,
  type AgentSessionDiffResult,
  type EvalDimensionKey,
  type HumanOutcome,
  type ItemStatus,
  type ItemWorkbenchDetail,
  type LaunchTarget,
  type PluginLaunchTargetOption,
  type ReviewVerdict,
  type RuleEvaluation,
  type RuntimeDescriptorView,
  type SessionEvalDetail,
  type SessionEvalResponse,
  type TrackerCommentSyncResult,
  type WorktreeMode,
} from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { formatTime, shortProjectKey } from '../format';
import { useI18n } from '../i18n';
import { kindLabel, MOVE_TARGETS, statusLabel } from '../labels';
import { resolveItemTrackerChips } from '../trackerLinks';
import { Icon } from './Icon';
import { ItemExternalOrigins } from './ItemExternalOrigins';
import { ItemPlainOverview } from './ItemPlainOverview';
import { LaunchButtons } from './LaunchButtons';
import { QuickTagBar, type QuickTagFeedback } from './QuickTagBar';
import { BlockedBadge, StatusBadge } from './StatusBadge';

export interface DrawerStatusFeedback {
  tone: 'ok' | 'error';
  text: string;
  undoStatus?: ItemStatus;
}

export interface ItemWorkbenchDrawerProps {
  open: boolean;
  itemId: string | null;
  initialData?: ItemWorkbenchDetail | null;
  initialStatusFeedback?: DrawerStatusFeedback | null;
  launchTargets?: LaunchTarget[];
  pluginLaunchTargets?: PluginLaunchTargetOption[];
  localLaunchEnabled?: boolean;
  onClose: () => void;
  onNavigate: (to: string) => void;
  onChanged?: () => void;
  onNotice?: (message: string) => void;
}

function isLiveSessionStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'queued' || status === 'waiting';
}

export function ItemWorkbenchDrawer({
  open,
  itemId,
  initialData = null,
  initialStatusFeedback = null,
  launchTargets = [],
  pluginLaunchTargets,
  localLaunchEnabled = true,
  onClose,
  onNavigate,
  onChanged,
  onNotice,
}: ItemWorkbenchDrawerProps) {
  const { locale, t, pick, resolveText } = useI18n();
  const [data, setData] = useState<ItemWorkbenchDetail | null>(initialData);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string>('');
  const [worktreeMode, setWorktreeMode] = useState<WorktreeMode>('auto');
  const [runtimes, setRuntimes] = useState<RuntimeDescriptorView[]>([]);
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string>('');
  const [statusFeedback, setStatusFeedback] = useState<DrawerStatusFeedback | null>(
    initialStatusFeedback,
  );
  const [savingStatus, setSavingStatus] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showLaunchForm, setShowLaunchForm] = useState(false);
  const [customPrompt, setCustomPrompt] = useState('');
  const [briefRefreshing, setBriefRefreshing] = useState(false);

  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<AgentSessionDiffResult | null>(null);

  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [rollbackConfirmOpen, setRollbackConfirmOpen] = useState(false);
  const [rollbackConflict, setRollbackConflict] = useState<{
    message: string;
    revertCmd: string | null;
  } | null>(null);
  const [quickTag, setQuickTag] = useState<QuickTagFeedback | null>(null);

  const [trackerSyncOpen, setTrackerSyncOpen] = useState(false);
  const [trackerPreview, setTrackerPreview] = useState<TrackerCommentSyncResult | null>(null);
  const [trackerCustomBody, setTrackerCustomBody] = useState('');

  const [sessionEvalRes, setSessionEvalRes] = useState<SessionEvalResponse | null>(null);
  const [evalBusy, setEvalBusy] = useState<string | null>(null);

  const triggerFocusRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const autoBriefKeyRef = useRef<string | null>(null);

  const verdictMeta: Record<
    ReviewVerdict,
    { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' }
  > = {
    pass: { label: pick('Review passed', '审查通过'), tone: 'ok' },
    conditional: { label: pick('Conditional pass', '有条件通过'), tone: 'warn' },
    block: { label: pick('Review blocked', '审查阻塞'), tone: 'danger' },
    skipped_fallback: { label: pick('Direct execution', '直出免审'), tone: 'muted' },
  };

  const sessionStatusLabel = (status: string): string => {
    switch (status) {
      case 'running':
        return pick('Running', '处理中');
      case 'queued':
        return pick('Queued', '排队中');
      case 'waiting':
        return pick('Waiting', '等待确认');
      case 'completed':
      case 'succeeded':
        return pick('Completed', '已完成');
      case 'idle':
        return pick('Idle', '空闲待命');
      case 'failed':
        return pick('Failed', '处理异常');
      case 'stopped':
        return pick('Stopped', '已停止');
      case 'archived':
        return pick('Archived', '已归档');
      default:
        return status;
    }
  };

  const loadDetail = useCallback(async (targetId: string, silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await getItemWorkbenchApi(targetId);
      setData(res);
      setSelectedCwd((prev) => prev || res.defaultCwd || '');
      setLoadError(null);
    } catch (err) {
      setLoadError(describeError(err).text);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !localLaunchEnabled) return;
    listRuntimesApi()
      .then((res) => {
        setRuntimes(res.runtimes);
        setSelectedRuntimeId((prev) => prev || res.defaultRuntime || res.runtimes[0]?.id || '');
      })
      .catch(() => {});
  }, [open, localLaunchEnabled]);

  const triggerBriefRefresh = useCallback(
    async (targetId: string, force: boolean) => {
      setBriefRefreshing(true);
      try {
        const res = await refreshItemPlainBriefApi(targetId, { force });
        setData((curr) =>
          curr && curr.item.id === targetId ? { ...curr, plainBrief: res.plainBrief } : curr,
        );
        if (force) {
          onNotice?.(
            res.plainBrief.source === 'ai'
              ? pick('Refreshed AI plain summary', '已重新整理 AI 概览')
              : pick('Refreshed summary', '已刷新概览'),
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
    if (initialData) {
      setData(initialData);
      setSelectedCwd(initialData.defaultCwd ?? '');
    }
  }, [initialData]);

  useEffect(() => {
    setStatusFeedback(initialStatusFeedback);
  }, [initialStatusFeedback]);

  useEffect(() => {
    if (!open || !itemId) return;
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      triggerFocusRef.current = document.activeElement;
    }
    setDiffOpen(false);
    setDiffData(null);
    setDiffError(null);
    setCommitOpen(false);
    setRollbackConfirmOpen(false);
    setRollbackConflict(null);
    setShowLaunchForm(false);
    setCustomPrompt('');
    setTrackerSyncOpen(false);
    setTrackerPreview(null);
    setTrackerCustomBody('');
    if (!initialData || initialData.item.id !== itemId) {
      setSelectedCwd('');
      void loadDetail(itemId);
    }
    const raf =
      typeof window !== 'undefined'
        ? window.requestAnimationFrame(() => closeButtonRef.current?.focus())
        : 0;
    return () => {
      if (raf && typeof window !== 'undefined') window.cancelAnimationFrame(raf);
    };
  }, [open, itemId, initialData, loadDetail]);

  useEffect(() => {
    if (!open || !data?.plainBrief?.stale) return;
    const key = `${data.item.id}:${data.plainBrief.sourceDigest}`;
    if (autoBriefKeyRef.current === key) return;
    autoBriefKeyRef.current = key;
    void triggerBriefRefresh(data.item.id, false);
  }, [
    open,
    data?.item.id,
    data?.plainBrief?.stale,
    data?.plainBrief?.sourceDigest,
    triggerBriefRefresh,
  ]);

  const handleClose = useCallback(() => {
    onClose();
    if (typeof window !== 'undefined' && triggerFocusRef.current) {
      const target = triggerFocusRef.current;
      triggerFocusRef.current = null;
      window.requestAnimationFrame(() => {
        if (target.isConnected) target.focus();
      });
    }
  }, [onClose]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, handleClose]);

  const item = data?.item ?? null;
  const activeSession = data?.activeSession ?? null;
  const harvest = data?.harvest ?? null;
  const staleness = data?.staleness ?? null;
  const triggeredRules = data?.triggeredRules ?? [];
  const checkouts = data?.checkouts ?? [];

  useEffect(() => {
    if (!open || !activeSession?.sessionId) {
      setSessionEvalRes(null);
      return;
    }
    let cancelled = false;
    getSessionEvalApi(activeSession.sessionId)
      .then((res) => {
        if (!cancelled) setSessionEvalRes(res);
      })
      .catch(() => {
        if (!cancelled) setSessionEvalRes(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeSession?.sessionId]);

  const handleRunSessionEval = async () => {
    if (!activeSession) return;
    setEvalBusy('run');
    try {
      const res = await runSessionEvalApi(activeSession.sessionId, { forceJudges: true });
      setSessionEvalRes({ status: 'evaluated', evalDetail: res.evalDetail, stagedCandidate: null });
      onNotice?.(pick('Session evaluation updated.', '会话体检卡已生成。'));
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setEvalBusy(null);
    }
  };

  const handleFindingVerdict = async (
    reviewId: number,
    findingId: string,
    verdict: 'confirmed' | 'false_positive',
  ) => {
    if (!activeSession) return;
    setEvalBusy(`finding:${reviewId}:${findingId}`);
    try {
      const res = await submitEvalFindingVerdictApi(
        activeSession.sessionId,
        reviewId,
        findingId,
        verdict,
      );
      setSessionEvalRes({ status: 'evaluated', evalDetail: res.evalDetail, stagedCandidate: null });
      onNotice?.(
        verdict === 'false_positive'
          ? pick(
              'Marked false positive — dimension stars restored immediately (0 LLM calls).',
              '已标记为瞎挑刺，对应维度星级已无损恢复（零 LLM 调用）。',
            )
          : pick('Marked finding as accurate.', '已确认该条指摘抓得准。'),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setEvalBusy(null);
    }
  };

  const handleUpdateOutcome = async (outcome: HumanOutcome) => {
    if (!activeSession) return;
    setEvalBusy(`outcome:${outcome}`);
    try {
      await updateSessionHumanOutcomeApi(activeSession.sessionId, outcome);
      const refreshed = await getSessionEvalApi(activeSession.sessionId).catch(() => null);
      if (refreshed) setSessionEvalRes(refreshed);
      if (item) await loadDetail(item.id, true);
      onChanged?.();
      onNotice?.(pick(`Session outcome set to ${outcome}.`, `会话结果已标记为 ${outcome}。`));
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setEvalBusy(null);
    }
  };

  const evalDetail: SessionEvalDetail | null = sessionEvalRes?.evalDetail ?? null;

  const subSessions = useMemo(() => {
    if (!data) return [];
    return (data.agentSessions ?? []).filter((s) => s.sessionId !== activeSession?.sessionId);
  }, [data, activeSession]);

  const activeRuntimeDisplayName = useMemo(() => {
    const id = activeSession?.runtimePlugin || selectedRuntimeId;
    const found = runtimes.find((r) => r.id === id);
    if (found) return resolveText(found.displayName);
    return id || pick('Agent Runtime', 'Agent 运行时');
  }, [activeSession?.runtimePlugin, selectedRuntimeId, runtimes, resolveText, pick]);

  const defaultCommitMsg = useMemo(() => {
    if (!item) return '';
    const prefix = item.kind === 'bug' ? 'fix' : 'feat';
    return `${prefix}(${item.id}): ${item.title.slice(0, 56)}`;
  }, [item]);

  if (!open || (!itemId && !initialData)) return null;

  const trackerChips = item
    ? resolveItemTrackerChips({
        trackerType: item.trackerType,
        trackerKey: item.trackerKey,
        trackerUrl: item.trackerUrl,
        trackerBaseUrl: data?.trackerBaseUrl,
        trackerLinks: data?.trackerLinks,
        description: item.description,
      })
    : [];

  const drawerBranches = (() => {
    const names: Array<{ name: string; compareUrl?: string | null; branchUrl?: string | null }> = [];
    const seen = new Set<string>();
    for (const b of data?.branches ?? []) {
      const k = b.branchName.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      names.push({ name: b.branchName, compareUrl: b.compareUrl, branchUrl: b.branchUrl });
    }
    for (const d of data?.detectedBranches ?? []) {
      const k = d.branchName.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      names.push({ name: d.branchName, compareUrl: d.compareUrl, branchUrl: d.branchUrl });
    }
    if (data?.activeBranch && !seen.has(data.activeBranch.toLowerCase())) {
      names.push({ name: data.activeBranch });
    }
    return names.slice(0, 4);
  })();

  const drawerDocs = (data?.linkedDocs ?? []).slice(0, 4);
  const drawerRelated = (data?.relatedItemsSummary ?? []).slice(0, 5);
  const hasQuickResources =
    drawerBranches.length > 0 || drawerDocs.length > 0 || drawerRelated.length > 0;

  const handleChangeStatus = async (nextStatus: ItemStatus) => {
    if (!item || savingStatus || nextStatus === item.status) return;
    const prevStatus = item.status;
    setSavingStatus(true);
    setStatusFeedback(null);
    try {
      const updated = await patchItem(
        item.id,
        { status: nextStatus },
        { expectVersion: item.version, idempotencyKey: newIdempotencyKey() },
      );
      setData((curr) =>
        curr
          ? {
              ...curr,
              item: {
                ...curr.item,
                status: updated.status,
                version: updated.version,
                updatedAt: updated.updatedAt,
              },
            }
          : curr,
      );
      setStatusFeedback({
        tone: 'ok',
        text: pick(
          `Updated status to "${statusLabel(updated.status)}"`,
          `已更新状态为「${statusLabel(updated.status)}」`,
        ),
        undoStatus: prevStatus,
      });
      onChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.isVersionConflict) {
        setStatusFeedback({
          tone: 'error',
          text: pick(
            'Item was updated elsewhere; refreshing latest version…',
            '这条事项已在别处更新，正在刷新最新版本号…',
          ),
        });
        void loadDetail(item.id, true);
      } else {
        setStatusFeedback({ tone: 'error', text: describeError(err).text });
      }
    } finally {
      setSavingStatus(false);
    }
  };

  const handleCopyContext = async () => {
    if (!item) return;
    setBusyAction('copy');
    try {
      const res = await copyItemContext(item.id);
      if (res.copy.text) {
        await writeBrowserClipboard(res.copy.text);
      }
      onNotice?.(
        res.copy.message || pick(`Copied ${item.id} context`, `已复制 ${item.id} 上下文`),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenRuntimeDesktop = async () => {
    setBusyAction('open-runtime');
    try {
      const cwd =
        activeSession?.worktreePath ??
        activeSession?.cwd ??
        (selectedCwd || data?.defaultCwd || undefined);
      const res = await openRuntimeAppApi({
        runtimeId: activeSession?.runtimePlugin || selectedRuntimeId || undefined,
        sessionId: activeSession?.sessionId,
        cwd,
      });
      onNotice?.(
        res.opened
          ? pick(`Focused ${res.runtimeId} window`, `已切换到 ${res.runtimeId} 窗口`)
          : pick(
              `${res.runtimeId} does not expose a desktop window opener`,
              `${res.runtimeId} 当前不支持桌面窗口唤起`,
            ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handleLaunchRuntime = async () => {
    if (!item) return;
    setBusyAction('launch-runtime');
    try {
      const chosenCheckout =
        checkouts.find((c) => c.path === selectedCwd) ?? checkouts[0] ?? null;
      const res = await startAgentSessionApi({
        runtimeId: selectedRuntimeId || null,
        itemId: item.id,
        projectKey: chosenCheckout?.projectKey ?? data?.defaultProjectKey ?? null,
        cwd: selectedCwd || data?.defaultCwd || null,
        title: `${item.id} ${item.title}`,
        prompt: customPrompt.trim() || null,
        useWorktree: worktreeMode,
        focusApp: true,
      });
      setShowLaunchForm(false);
      setCustomPrompt('');
      onNotice?.(
        res.downgradedToReadonly
          ? pick(
              `Started read-only session (${res.downgradeReason})`,
              `已发起只读排查会话（${res.downgradeReason}）`,
            )
          : pick(
              `Started ${resolveText(res.runtimeName)} session`,
              `已在 ${resolveText(res.runtimeName)} 发起会话`,
            ),
      );
      await loadDetail(item.id, true);
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopSession = async () => {
    if (!activeSession || !item) return;
    setBusyAction('stop-runtime');
    try {
      await stopAgentSessionApi(activeSession.sessionId);
      onNotice?.(pick('Stopped active agent session', '已停止当前执行会话'));
      await loadDetail(item.id, true);
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handleArchiveSession = async () => {
    if (!activeSession || !item) return;
    setBusyAction('archive-runtime');
    try {
      await archiveAgentSessionApi(activeSession.sessionId);
      onNotice?.(pick('Archived session and released runtime slot', '已归档会话并释放运行时配额'));
      await loadDetail(item.id, true);
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetireMisleadingRule = async (ev: RuleEvaluation) => {
    if (!item) return;
    setBusyAction(`rule:${ev.ruleId}`);
    try {
      const res = await retireRuleApi(ev.ruleId, {
        sessionId: ev.sessionId,
        reason: pick(
          `Marked misleading in item ${item.id} drawer`,
          `在事项 ${item.id} 抽屉标记为误导停用`,
        ),
      });
      if (res.negativeSampleId) {
        setQuickTag({
          id: res.negativeSampleId,
          summary: pick(
            `Retired rule #${ev.ruleId} with anti-resurrection tombstone`,
            `已停用规则 #${ev.ruleId} 并锁定防复活墓碑`,
          ),
          tags:
            res.suggestedQuickTags ??
            (locale === 'zh-CN'
              ? ['规则太泛/空话', '误导改错代码', '跨项目串味', '旧代码已重构']
              : ['Too broad', 'Misled code edit', 'Wrong repo context', 'Obsolete code']),
        });
      } else {
        onNotice?.(
          pick(
            `Retired rule #${ev.ruleId} with anti-resurrection tombstone`,
            `已停用规则 #${ev.ruleId} 并锁定防复活墓碑`,
          ),
        );
      }
      await loadDetail(item.id, true);
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleDiff = async () => {
    if (!activeSession) return;
    if (diffOpen) {
      setDiffOpen(false);
      return;
    }
    setDiffOpen(true);
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await getAgentSessionDiffApi(activeSession.sessionId);
      setDiffData(res);
      if (!commitMessage) setCommitMessage(defaultCommitMsg);
    } catch (err) {
      setDiffError(describeError(err).text);
    } finally {
      setDiffLoading(false);
    }
  };

  const handleCommitCleanDelta = async () => {
    if (!activeSession || !item || !commitMessage.trim()) return;
    setBusyAction('git-commit');
    try {
      const res = await commitAgentSessionApi(activeSession.sessionId, {
        message: commitMessage.trim(),
        confirm: true,
      });
      setCommitOpen(false);
      onNotice?.(
        `${res.message}${res.commitSha ? ` (${res.commitSha.slice(0, 8)})` : ''} · ${pick('local commit only, not pushed', '仅本地提交，未推送远端')}`,
      );
      const refreshedDiff = await getAgentSessionDiffApi(activeSession.sessionId).catch(() => null);
      if (refreshedDiff) setDiffData(refreshedDiff);
      await loadDetail(item.id, true);
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSafeRollback = async () => {
    if (!activeSession || !item) return;
    setBusyAction('git-rollback');
    setRollbackConflict(null);
    try {
      const res = await rollbackAgentSessionApi(activeSession.sessionId, { confirm: true });
      setRollbackConfirmOpen(false);
      if (res.negativeSampleId) {
        setQuickTag({
          id: res.negativeSampleId,
          summary: res.message,
          tags:
            res.suggestedQuickTags ??
            (locale === 'zh-CN'
              ? ['方案方向错误', '破坏既有逻辑', '无需自动处理']
              : ['Wrong approach', 'Broke existing logic', 'Manual fix preferred']),
        });
      } else {
        onNotice?.(res.message);
      }
      const refreshedDiff = await getAgentSessionDiffApi(activeSession.sessionId).catch(() => null);
      if (refreshedDiff) setDiffData(refreshedDiff);
      await loadDetail(item.id, true);
      onChanged?.();
    } catch (err) {
      setRollbackConfirmOpen(false);
      if (err instanceof ApiError && err.status === 409) {
        const shas = harvest?.commitShas ?? diffData?.commitShas ?? [];
        const revertCmd =
          shas.length > 0
            ? `git revert ${[...shas]
                .reverse()
                .map((s) => s.slice(0, 12))
                .join(' ')}`
            : null;
        setRollbackConflict({
          message: err.message,
          revertCmd,
        });
      } else {
        onNotice?.(describeError(err).text);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handlePreviewTrackerComment = async () => {
    if (!item) return;
    setBusyAction('tracker-preview');
    try {
      const res = await previewItemTrackerCommentApi(item.id, {
        ...(trackerCustomBody.trim() ? { body: trackerCustomBody.trim() } : {}),
      });
      setTrackerPreview(res);
      setTrackerSyncOpen(true);
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const handlePostTrackerComment = async () => {
    if (!item) return;
    setBusyAction('tracker-post');
    try {
      const res = await postItemTrackerCommentApi(item.id, {
        ...(trackerCustomBody.trim() ? { body: trackerCustomBody.trim() } : {}),
      });
      setTrackerPreview(res);
      const statusText = res.posted
        ? 'posted'
        : res.dryRun
          ? 'preview'
          : res.skippedReason ?? 'skipped';
      const reasonText = res.reason ?? res.skippedReason ?? res.error;
      onNotice?.(
        res.posted
          ? pick(
              `Posted comment to ${res.trackerKey}`,
              `已向工单 ${res.trackerKey} 发表进展评论`,
            )
          : pick(
              `Tracker comment ${statusText}${reasonText ? `: ${reasonText}` : ''}`,
              `工单评论状态：${statusText}${reasonText ? `（${reasonText}）` : ''}`,
            ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyAction(null);
    }
  };

  const changedFilesList =
    diffData?.files ?? harvest?.finalChangedFiles ?? activeSession?.changedFiles ?? [];
  const commitShasList = diffData?.commitShas ?? harvest?.commitShas ?? [];
  const canCommitClean = diffData ? diffData.canCommit : false;
  const rollbackBlockedByDiff = diffData?.rollbackMode === 'conflict_blocked';
  const hasTechChecks =
    (harvest?.commandsRan.length ?? 0) > 0 || (data?.verificationChecks.length ?? 0) > 0;

  const launchInstruction = item
    ? itemLaunchInstruction(
        {
          id: item.id,
          kind: item.kind,
          title: item.title,
          projectKey: data?.defaultProjectKey ?? null,
          branch: data?.activeBranch ?? null,
        },
        locale,
      )
    : null;

  const drawerNode = (
    <div
      className="wb-drawer-backdrop"
      role="presentation"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) handleClose();
      }}
    >
      <aside
        className="wb-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={
          item
            ? `${item.id} ${pick('Workbench Drawer', '工作台抽屉')}`
            : pick('Workbench Drawer', '事项工作台抽屉')
        }
      >
        <header className="wb-drawer-header">
          <div className="wb-drawer-topbar">
            <div className="wb-drawer-id-group">
              {item ? (
                <>
                  <span className={`kind-chip kind-chip-${item.kind}`}>
                    {item.kind === 'bug' ? 'BUG' : kindLabel('requirement')}
                  </span>
                  <code className="mono wb-drawer-id">{item.id}</code>
                  <BlockedBadge item={item} />
                  <select
                    className="select wb-drawer-status-select"
                    aria-label={`${pick('Status for', '修改状态')} ${item.id}`}
                    value={item.status}
                    disabled={savingStatus}
                    onChange={(e) => void handleChangeStatus(e.target.value as ItemStatus)}
                  >
                    {MOVE_TARGETS.map((s) => (
                      <option key={s} value={s}>
                        {statusLabel(s)}
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <span className="muted">{itemId}</span>
              )}
            </div>
            <div className="wb-drawer-top-actions">
              {item ? (
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => {
                    handleClose();
                    onNavigate(`/items/${encodeURIComponent(item.id)}`);
                  }}
                >
                  {t('drawer.openDetail')} ↗
                </button>
              ) : null}
              <button
                ref={closeButtonRef}
                type="button"
                className="icon-button"
                aria-label={t('common.close')}
                onClick={handleClose}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          </div>

          {statusFeedback ? (
            <div
              className={`wb-status-feedback wb-status-feedback-${statusFeedback.tone}`}
              role={statusFeedback.tone === 'error' ? 'alert' : 'status'}
            >
              <span>{statusFeedback.text}</span>
              {statusFeedback.undoStatus ? (
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={savingStatus}
                  onClick={() => void handleChangeStatus(statusFeedback.undoStatus!)}
                >
                  {t('evolution.undo')}
                </button>
              ) : null}
            </div>
          ) : null}

          <QuickTagBar
            feedback={quickTag}
            onDismiss={() => setQuickTag(null)}
            onNotice={onNotice}
          />

          {item ? (
            <>
              <h2 className="wb-drawer-title">{item.title}</h2>
              <div className="wb-drawer-meta-row">
                {(item.projectKeys ?? []).length > 0 ? (
                  (item.projectKeys ?? []).map((pk) => (
                    <button
                      key={pk}
                      type="button"
                      className="mono chip-key chip-key-link"
                      title={pk}
                      onClick={() => {
                        handleClose();
                        onNavigate(`/projects/${encodeURIComponent(pk)}`);
                      }}
                    >
                      {shortProjectKey(pk)}
                    </button>
                  ))
                ) : (
                  <span className="muted">{pick('No project linked', '未关联项目')}</span>
                )}
                {trackerChips.map((chip) =>
                  chip.url ? (
                    <a
                      key={`${chip.trackerId}-${chip.key}`}
                      className="mono chip-key detail-tracker-link"
                      href={chip.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {resolveText(chip.label)} {chip.key} ↗
                    </a>
                  ) : (
                    <code key={`${chip.trackerId}-${chip.key}`} className="mono chip-key">
                      {resolveText(chip.label)} {chip.key}
                    </code>
                  ),
                )}
                {localLaunchEnabled && (item.trackerKey || trackerChips.length > 0) ? (
                  <button
                    type="button"
                    className="btn-ghost btn-compact"
                    disabled={busyAction === 'tracker-preview'}
                    onClick={() => void handlePreviewTrackerComment()}
                  >
                    {t('drawer.trackerPreview')}
                  </button>
                ) : null}
              </div>
            </>
          ) : null}
        </header>

        <div className="wb-drawer-body">
          {loading && !data ? <p className="muted">{t('app.loading')}</p> : null}
          {loadError ? (
            <div className="wb-alert wb-alert-danger" role="alert">
              <span>{loadError}</span>
              {itemId ? (
                <button type="button" className="btn" onClick={() => void loadDetail(itemId)}>
                  {t('common.retry')}
                </button>
              ) : null}
            </div>
          ) : null}

          {item ? (
            <>
              {trackerSyncOpen ? (
                <section className="wb-section" aria-label={t('drawer.trackerComments')}>
                  <div className="wb-section-head">
                    <h3>{t('drawer.trackerComments')}</h3>
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => setTrackerSyncOpen(false)}
                    >
                      {t('common.close')}
                    </button>
                  </div>
                  {trackerPreview ? (
                    <div style={{ marginTop: 8 }}>
                      <p className="muted" style={{ fontSize: 12 }}>
                        {trackerPreview.trackerKey ?? item.trackerKey ?? '—'} ·{' '}
                        {trackerPreview.posted
                          ? 'posted'
                          : trackerPreview.dryRun
                            ? 'preview'
                            : trackerPreview.skippedReason ?? 'skipped'}
                        {trackerPreview.reason || trackerPreview.error
                          ? ` (${trackerPreview.reason ?? trackerPreview.error})`
                          : ''}
                      </p>
                      {trackerPreview.commentBody ? (
                        <pre className="wb-diff-pre mono" style={{ marginTop: 6, maxHeight: 160 }}>
                          {trackerPreview.commentBody}
                        </pre>
                      ) : null}
                    </div>
                  ) : null}
                  <textarea
                    className="input"
                    rows={3}
                    value={trackerCustomBody}
                    onChange={(e) => setTrackerCustomBody(e.target.value)}
                    placeholder={pick(
                      'Optional custom tracker comment override (leave blank for structured progress digest)…',
                      '可选：自定义工单评论内容（留空则自动生成结构化进展摘要）…',
                    )}
                    style={{ width: '100%', marginTop: 8 }}
                  />
                  <div className="wb-inline-confirm-actions" style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="btn"
                      disabled={busyAction === 'tracker-preview'}
                      onClick={() => void handlePreviewTrackerComment()}
                    >
                      {t('drawer.trackerPreview')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busyAction === 'tracker-post'}
                      onClick={() => void handlePostTrackerComment()}
                    >
                      {t('drawer.trackerPost')}
                    </button>
                  </div>
                </section>
              ) : null}

              <ItemPlainOverview
                kind={item.kind}
                brief={data?.plainBrief}
                fallbackTitle={item.title}
                fallbackDescription={item.description}
                fallbackProgress={item.latestProgress}
                refreshing={briefRefreshing}
                onRefresh={() => void triggerBriefRefresh(item.id, true)}
                compact
                onNotice={onNotice}
              />

              {hasQuickResources ? (
                <section
                  className="wb-section wb-resource-strip"
                  aria-label={pick('Branches, docs & related items', '分支、文档与关联事项')}
                >
                  {drawerBranches.length > 0 ? (
                    <div className="wb-resource-row">
                      <span className="wb-resource-label">{pick('Branches', '分支')}</span>
                      <div className="wb-resource-chips">
                        {drawerBranches.map((br) => (
                          <span key={br.name} className="wb-resource-chip-group">
                            <button
                              type="button"
                              className="mono wb-resource-chip"
                              title={br.name}
                              onClick={async () => {
                                const ok = await writeBrowserClipboard(br.name);
                                onNotice?.(
                                  ok
                                    ? pick(`Copied branch ${br.name}`, `已复制分支名 ${br.name}`)
                                    : pick('Copy failed', '复制失败'),
                                );
                              }}
                            >
                              {br.name}
                            </button>
                            {br.compareUrl ? (
                              <a
                                className="wb-resource-mini-link"
                                href={br.compareUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                Diff ↗
                              </a>
                            ) : null}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {drawerDocs.length > 0 ? (
                    <div className="wb-resource-row">
                      <span className="wb-resource-label">{pick('Docs', '文档')}</span>
                      <div className="wb-resource-chips">
                        {drawerDocs.map((doc) =>
                          doc.kind === 'external_url' && doc.url ? (
                            <a
                              key={doc.id}
                              className="wb-resource-chip wb-resource-chip-doc"
                              href={doc.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={doc.url}
                            >
                              {doc.title} ↗
                            </a>
                          ) : doc.projectKey && doc.sourceId ? (
                            <button
                              key={doc.id}
                              type="button"
                              className="wb-resource-chip wb-resource-chip-doc"
                              title={doc.path ?? doc.title}
                              onClick={() => {
                                handleClose();
                                onNavigate(
                                  `/projects/${encodeURIComponent(doc.projectKey!)}?doc=${doc.sourceId}`,
                                );
                              }}
                            >
                              {doc.title}
                            </button>
                          ) : (
                            <button
                              key={doc.id}
                              type="button"
                              className="wb-resource-chip wb-resource-chip-doc mono"
                              title={doc.path ?? doc.title}
                              onClick={async () => {
                                const ok = await writeBrowserClipboard(doc.path ?? doc.title);
                                onNotice?.(
                                  ok
                                    ? pick('Copied doc path', '已复制文档路径')
                                    : pick('Copy failed', '复制失败'),
                                );
                              }}
                            >
                              {doc.title}
                            </button>
                          ),
                        )}
                      </div>
                    </div>
                  ) : null}

                  {drawerRelated.length > 0 ? (
                    <div className="wb-resource-row">
                      <span className="wb-resource-label">{pick('Related', '关联')}</span>
                      <div className="wb-resource-chips">
                        {drawerRelated.map((rel) => (
                          <button
                            key={rel.id}
                            type="button"
                            className={`wb-resource-chip${rel.blocking ? ' is-blocking' : ''}`}
                            title={`${rel.id} · ${statusLabel(rel.status)} · ${rel.title}`}
                            onClick={() => {
                              handleClose();
                              onNavigate(`/items/${encodeURIComponent(rel.id)}`);
                            }}
                          >
                            <code className="mono">{rel.id}</code>
                            <span>
                              {rel.title.length > 18 ? `${rel.title.slice(0, 18)}…` : rel.title}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </section>
              ) : null}

              {item.blockedReason ? (
                <div className="wb-alert wb-alert-danger" role="status">
                  <div>
                    <strong>{pick('Blocker: ', '当前卡点：')}</strong>
                    <span>{item.blockedReason}</span>
                  </div>
                </div>
              ) : null}

              {item.latestProgress || item.nextStep ? (
                <section
                  className="wb-section wb-context-card"
                  aria-label={pick('Progress & Next Step', '进展与下一步')}
                >
                  <div className="wb-section-head">
                    <h3>{pick('Progress & Next Step', '进展与下一步')}</h3>
                  </div>
                  {item.latestProgress ? (
                    <div className="wb-kv-row">
                      <span className="wb-kv-label">{pick('Progress', '最新进展')}</span>
                      <span className="wb-kv-val">{item.latestProgress}</span>
                    </div>
                  ) : null}
                  {item.nextStep ? (
                    <div className="wb-kv-row">
                      <span className="wb-kv-label">{pick('Next Step', '下一步')}</span>
                      <span className="wb-kv-val">{item.nextStep}</span>
                    </div>
                  ) : null}
                </section>
              ) : null}

              <ItemExternalOrigins
                threads={data?.externalOrigins}
                compact
                onOpenInbox={(evId) => {
                  handleClose();
                  onNavigate(`/inbox/${encodeURIComponent(evId)}`);
                }}
                onNotice={onNotice}
              />

              <section
                className="wb-section wb-runtime-card"
                aria-label={t('drawer.runtimeSessions')}
              >
                <div className="wb-section-head">
                  <h3>{t('drawer.runtimeSessions')}</h3>
                  {harvest?.reviewVerdict ? (
                    <span
                      className={`wb-verdict-pill wb-verdict-${verdictMeta[harvest.reviewVerdict].tone}`}
                    >
                      {verdictMeta[harvest.reviewVerdict].label}
                      {harvest.reworkCommitsCount > 0
                        ? pick(
                            ` · ${harvest.reworkCommitsCount} rework(s)`,
                            ` · 返工 ${harvest.reworkCommitsCount} 轮`,
                          )
                        : ''}
                    </span>
                  ) : activeSession ? (
                    <span
                      className={`wb-thread-pill${isLiveSessionStatus(activeSession.status) ? ' is-live' : ''}`}
                    >
                      <i className="wb-thread-dot" aria-hidden="true" />
                      {sessionStatusLabel(activeSession.status)}
                    </span>
                  ) : data?.lastDispatchFailure ? (
                    <span className="badge badge-danger">
                      {pick('Dispatch failed', '派单失败')}
                    </span>
                  ) : null}
                </div>

                {data?.lastDispatchFailure ? (
                  <div className="wb-alert wb-alert-danger" role="alert">
                    <div>
                      <strong>{pick('Last dispatch failed', '上次派单失败')}</strong>
                      {' · '}
                      <span className="mono" style={{ fontSize: 12 }}>
                        {formatTime(data.lastDispatchFailure.at)}
                      </span>
                    </div>
                    <div style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
                      {data.lastDispatchFailure.error}
                    </div>
                  </div>
                ) : null}

                {staleness?.status === 'stale' && staleness.whyStale ? (
                  <div className="wb-alert wb-alert-warn" role="status">
                    <strong>{pick('Re-verify required: ', '需重验：')}</strong>
                    <span>{staleness.whyStale}</span>
                  </div>
                ) : null}

                {harvest && harvest.reviewFindings.length > 0 ? (
                  <ul className="wb-findings-list">
                    {harvest.reviewFindings.map((f, idx) => (
                      <li key={`${f.severity}-${idx}`} className="wb-finding-row">
                        <span className={`wb-finding-sev wb-finding-${f.severity}`}>
                          {f.severity === 'must_fix'
                            ? pick('Must fix', '必改')
                            : f.severity === 'should_fix'
                              ? pick('Should fix', '建议')
                              : pick('Nit', '细节')}
                        </span>
                        {f.file ? <code className="mono">{f.file}</code> : null}
                        <span>{f.summary}</span>
                        {f.fixedInRework ? (
                          <span className="badge">{pick('Fixed', '已返工修复')}</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}

                <div className="wb-runtime-actions">
                  {activeSession && localLaunchEnabled ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busyAction === 'open-runtime'}
                      onClick={() => void handleOpenRuntimeDesktop()}
                    >
                      ↗ {pick(`Focus ${activeRuntimeDisplayName}`, `切到 ${activeRuntimeDisplayName}`)}
                    </button>
                  ) : null}
                  {activeSession && localLaunchEnabled ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={diffLoading}
                      onClick={() => void handleToggleDiff()}
                    >
                      {diffLoading
                        ? pick('Loading diff…', '读取代码改动…')
                        : diffOpen
                          ? pick('Hide Diff', '收起代码改动')
                          : changedFilesList.length > 0
                            ? `${t('drawer.diff')} (${changedFilesList.length})`
                            : t('drawer.diff')}
                    </button>
                  ) : null}
                  {canCommitClean && activeSession && localLaunchEnabled ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        if (!commitMessage) setCommitMessage(defaultCommitMsg);
                        setCommitOpen((v) => !v);
                      }}
                    >
                      {t('drawer.commit')}
                    </button>
                  ) : null}
                  {activeSession &&
                  localLaunchEnabled &&
                  (changedFilesList.length > 0 || commitShasList.length > 0) ? (
                    <button
                      type="button"
                      className="btn wb-btn-danger-quiet"
                      disabled={Boolean(rollbackBlockedByDiff) || busyAction === 'git-rollback'}
                      title={
                        rollbackBlockedByDiff
                          ? diffData?.rollbackConflictReason ??
                            pick(
                              'Auto-rollback blocked by newer overlapping commits',
                              '主仓在会话后已有新提交或文件重叠，已禁用自动回滚',
                            )
                          : pick(
                              'Safely revert session delta (pre-existing dirty files stay protected)',
                              '安全回滚本次会话改动（保护前置脏文件）',
                            )
                      }
                      onClick={() => setRollbackConfirmOpen((v) => !v)}
                    >
                      {t('drawer.rollback')}
                    </button>
                  ) : null}
                  {activeSession &&
                  localLaunchEnabled &&
                  isLiveSessionStatus(activeSession.status) ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={busyAction === 'stop-runtime'}
                      onClick={() => void handleStopSession()}
                    >
                      {t('drawer.stop')}
                    </button>
                  ) : null}
                  {activeSession &&
                  localLaunchEnabled &&
                  !isLiveSessionStatus(activeSession.status) ? (
                    <button
                      type="button"
                      className="btn btn-quiet"
                      disabled={busyAction === 'archive-runtime'}
                      onClick={() => void handleArchiveSession()}
                    >
                      {t('drawer.archive')}
                    </button>
                  ) : null}
                  {activeSession && localLaunchEnabled ? (
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => setShowLaunchForm((v) => !v)}
                    >
                      {showLaunchForm
                        ? pick('Hide Launch Form', '收起新发起')
                        : `+ ${t('drawer.startSession')}`}
                    </button>
                  ) : null}
                </div>

                {(!activeSession || showLaunchForm) && localLaunchEnabled ? (
                  <div className="wb-launch-box">
                    {checkouts.length > 1 ? (
                      <div className="wb-checkout-row">
                        <label htmlFor="wb-checkout-select" className="muted">
                          {pick('Workspace', '工作目录')}
                        </label>
                        <select
                          id="wb-checkout-select"
                          className="select mono"
                          value={selectedCwd}
                          onChange={(e) => setSelectedCwd(e.target.value)}
                        >
                          {checkouts.map((c) => (
                            <option key={c.path} value={c.path}>
                              {c.repoName} · {c.path}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}
                    <div className="wb-launch-controls">
                      {runtimes.length > 1 ? (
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
                      ) : null}
                      <select
                        className="select"
                        aria-label={pick('Worktree isolation mode', 'Worktree 隔离策略')}
                        value={worktreeMode}
                        onChange={(e) => setWorktreeMode(e.target.value as WorktreeMode)}
                      >
                        <option value="auto">
                          {pick('Auto worktree (recommended)', '自动隔离（推荐）')}
                        </option>
                        <option value="always">
                          {pick('Always isolated worktree', '强制独立工作目录')}
                        </option>
                        <option value="never">
                          {pick('In-place checkout', '在主目录直接改')}
                        </option>
                      </select>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busyAction === 'launch-runtime'}
                        onClick={() => void handleLaunchRuntime()}
                      >
                        {busyAction === 'launch-runtime'
                          ? pick('Starting session…', '正在调起会话…')
                          : `✦ ${t('drawer.startSession')}`}
                      </button>
                    </div>
                    <input
                      type="text"
                      className="input wb-launch-note"
                      aria-label={pick('Additional instruction (optional)', '附加补充说明（可选）')}
                      placeholder={pick(
                        'Optional: extra clues or constraints…',
                        '可选：补充线索或要求…',
                      )}
                      value={customPrompt}
                      onChange={(e) => setCustomPrompt(e.target.value)}
                    />
                  </div>
                ) : null}

                {rollbackBlockedByDiff && diffData?.rollbackConflictReason ? (
                  <div className="wb-alert wb-alert-warn" role="alert">
                    <div>
                      <strong>
                        {pick('Auto-rollback blocked safely: ', '已保护拦截自动回滚：')}
                      </strong>
                      <span>{diffData.rollbackConflictReason}</span>
                    </div>
                    {diffData.manualRevertHint ? (
                      <div className="wb-revert-cmd-row">
                        <code className="mono">{diffData.manualRevertHint}</code>
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() => {
                            void writeBrowserClipboard(diffData.manualRevertHint!);
                            onNotice?.(
                              pick('Copied git revert command', '已复制手动 git revert 命令'),
                            );
                          }}
                        >
                          {t('common.copy')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {rollbackConflict ? (
                  <div className="wb-alert wb-alert-danger" role="alert">
                    <div>
                      <strong>{pick('Rollback conflict (409 guard): ', '回滚冲突（409 安全保护）：')}</strong>
                      <span>{rollbackConflict.message}</span>
                    </div>
                    {rollbackConflict.revertCmd ? (
                      <div className="wb-revert-cmd-row">
                        <code className="mono">{rollbackConflict.revertCmd}</code>
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() => {
                            void writeBrowserClipboard(rollbackConflict.revertCmd!);
                            onNotice?.(
                              pick('Copied git revert command', '已复制手动 git revert 命令'),
                            );
                          }}
                        >
                          {t('common.copy')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {commitOpen ? (
                  <div className="wb-inline-confirm">
                    <label className="wb-confirm-label" htmlFor="wb-commit-msg">
                      {pick(
                        'Commit only session-touched files locally (never pushes to remote)',
                        '仅提交本次会话改到的文件（不会推送到远端）',
                      )}
                    </label>
                    <input
                      id="wb-commit-msg"
                      type="text"
                      className="input mono"
                      value={commitMessage}
                      onChange={(e) => setCommitMessage(e.target.value)}
                    />
                    <div className="wb-inline-confirm-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!commitMessage.trim() || busyAction === 'git-commit'}
                        onClick={() => void handleCommitCleanDelta()}
                      >
                        {busyAction === 'git-commit'
                          ? pick('Committing…', '提交中…')
                          : t('common.confirm')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-quiet"
                        onClick={() => setCommitOpen(false)}
                      >
                        {t('common.cancel')}
                      </button>
                    </div>
                  </div>
                ) : null}

                {rollbackConfirmOpen ? (
                  <div className="wb-inline-confirm wb-inline-confirm-danger">
                    <p>
                      {pick(
                        'Revert changes from this agent session? Pre-existing uncommitted edits are protected by preRunmark and left untouched.',
                        '确认撤销本次会话改动？你之前未提交的改动受 preRunmark 保护不会被触碰。',
                      )}
                    </p>
                    <div className="wb-inline-confirm-actions">
                      <button
                        type="button"
                        className="btn wb-btn-danger"
                        disabled={busyAction === 'git-rollback'}
                        onClick={() => void handleSafeRollback()}
                      >
                        {busyAction === 'git-rollback'
                          ? pick('Reverting…', '撤销中…')
                          : t('drawer.rollback')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-quiet"
                        onClick={() => setRollbackConfirmOpen(false)}
                      >
                        {t('common.cancel')}
                      </button>
                    </div>
                  </div>
                ) : null}

                {diffOpen ? (
                  <div className="wb-diff-viewer">
                    {diffError ? <p className="wb-diff-error">{diffError}</p> : null}
                    {diffData ? (
                      <>
                        <pre className="wb-diff-pre mono">
                          {diffData.diff ||
                            pick('(No uncommitted or session text delta)', '（当前没有未提交或区间文本差异）')}
                        </pre>
                        {diffData.truncated ? (
                          <p className="muted">
                            {pick(
                              'Diff truncated for display; inspect full changes in your editor or git diff.',
                              'Diff 较长已截断展示，完整变更请在编辑器或终端审阅。',
                            )}
                          </p>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                ) : null}
              </section>

              {activeSession ? (
                <section className="wb-section eval-card" aria-label={t('eval.title')}>
                  <div className="wb-section-head">
                    <h3>{t('eval.title')}</h3>
                    <div className="eval-card-head-actions">
                      {evalDetail?.eval.difficultyTier ? (
                        <span className="badge mono">{evalDetail.eval.difficultyTier}</span>
                      ) : null}
                      {evalDetail?.eval.modelId ? (
                        <span className="badge mono">{evalDetail.eval.modelId}</span>
                      ) : null}
                      {localLaunchEnabled ? (
                        <button
                          type="button"
                          className="btn btn-quiet"
                          disabled={evalBusy === 'run'}
                          onClick={() => void handleRunSessionEval()}
                        >
                          {evalBusy === 'run'
                            ? pick('Evaluating…', '体检中…')
                            : evalDetail
                              ? t('eval.reEvaluate')
                              : t('eval.generateCard')}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {!evalDetail ? (
                    <p className="muted" style={{ margin: '6px 0 0', fontSize: 12.5 }}>
                      {sessionEvalRes?.status === 'staged'
                        ? pick(
                            'Session snapshot staged — waiting for 20m idle gate, or click "Generate Eval Card" now.',
                            '已暂存本次净改动快照，静默收工门禁后自动体检，或点击「立即生成体检卡」。',
                          )
                        : pick(
                            'No capability card yet. Click "Generate Eval Card" to inspect L0 probes & optional blind review.',
                            '暂无能力体检卡，点击「立即生成体检卡」即可计算确定性指标与盲审结果。',
                          )}
                    </p>
                  ) : (
                    <>
                      <div className="eval-l0-strip mono">
                        <span>
                          {pick('Verify', '验证')}: {evalDetail.eval.verificationTier}
                        </span>
                        <span>
                          {pick('Snapshot', '快照')}: {evalDetail.eval.snapshotMode}
                        </span>
                        <span>
                          +{evalDetail.eval.linesAdded}/-{evalDetail.eval.linesRemoved}
                        </span>
                        {evalDetail.eval.readsBeforeFirstEdit !== null ? (
                          <span>
                            {pick('Pre-edit reads', '落刀前探查')}:{' '}
                            {evalDetail.eval.readsBeforeFirstEdit}
                          </span>
                        ) : null}
                        {evalDetail.eval.retryLoops !== null ? (
                          <span>
                            {pick('Retries', '重试循环')}: {evalDetail.eval.retryLoops}
                          </span>
                        ) : null}
                        {evalDetail.eval.survivalRate7d !== null ? (
                          <span>
                            7d: {Math.round(evalDetail.eval.survivalRate7d * 100)}%
                          </span>
                        ) : null}
                      </div>

                      {localLaunchEnabled ? (
                        <div className="eval-outcome-bar">
                          <span className="muted">{pick('Outcome', '人工验收')}:</span>
                          {(
                            [
                              { id: 'accepted' as const, label: pick('Accepted', '一次通过') },
                              { id: 'reworked' as const, label: pick('Reworked', '打回返工') },
                              { id: 'rolled_back' as const, label: pick('Rolled Back', '已回滚') },
                            ] as const
                          ).map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              className={`eval-chip-btn${evalDetail.humanOutcome === opt.id ? ' is-active' : ''}`}
                              disabled={Boolean(evalBusy)}
                              onClick={() => void handleUpdateOutcome(opt.id)}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      ) : null}

                      <div className="eval-dim-grid">
                        {(
                          [
                            'understanding',
                            'tool_use',
                            'reasoning',
                            'problem_solving',
                          ] as EvalDimensionKey[]
                        ).map((dimKey) => {
                          const agg = evalDetail.aggregatedDimensions[dimKey];
                          const stars =
                            agg.score === 5
                              ? '★★★★★'
                              : agg.score === 3
                                ? '★★★☆☆'
                                : agg.score === 1
                                  ? '★☆☆☆☆'
                                  : agg.status === 'na'
                                    ? 'N/A'
                                    : pick('L0 Only', '纯 L0');
                          return (
                            <div key={dimKey} className="eval-dim-cell">
                              <div className="eval-dim-name">{t(`eval.dim.${dimKey}`)}</div>
                              <div
                                className={`eval-dim-stars mono${
                                  agg.score === 5
                                    ? ' is-hi'
                                    : agg.score === 1
                                      ? ' is-lo'
                                      : ''
                                }`}
                              >
                                {stars}
                              </div>
                              {agg.notes.length > 0 ? (
                                <small className="muted eval-dim-note">{agg.notes[0]}</small>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>

                      {evalDetail.reviews.some((r) => r.findings.length > 0) ? (
                        <div className="eval-findings-block">
                          <h4>{pick('Blind Review Findings', '盲审证据指摘')}</h4>
                          <ul className="eval-findings-list">
                            {evalDetail.reviews.flatMap((rev) =>
                              rev.findings.map((f) => (
                                <li
                                  key={`${rev.id}:${f.findingId}`}
                                  className={`eval-finding-item${
                                    f.userVerdict === 'false_positive' ? ' is-dismissed' : ''
                                  }`}
                                >
                                  <div className="eval-finding-top">
                                    <span className={`wb-finding-sev wb-finding-${f.severity}`}>
                                      {f.severity}
                                    </span>
                                    <code className="mono">
                                      {f.filePath}:{f.lineStart}
                                    </code>
                                    <span className="muted mono">{rev.judgeModel}</span>
                                  </div>
                                  <p className="eval-finding-body">
                                    <strong>{pick('Trigger', '触发')}:</strong> {f.trigger} →{' '}
                                    <strong>{pick('Impact', '后果')}:</strong> {f.consequence}
                                  </p>
                                  {localLaunchEnabled ? (
                                    <div className="eval-finding-actions">
                                      <button
                                        type="button"
                                        className={`eval-chip-btn${
                                          f.userVerdict === 'confirmed' ? ' is-ok' : ''
                                        }`}
                                        disabled={Boolean(evalBusy)}
                                        onClick={() =>
                                          void handleFindingVerdict(rev.id, f.findingId, 'confirmed')
                                        }
                                      >
                                        ✓ {t('eval.finding.confirm')}
                                      </button>
                                      <button
                                        type="button"
                                        className={`eval-chip-btn${
                                          f.userVerdict === 'false_positive' ? ' is-warn' : ''
                                        }`}
                                        disabled={Boolean(evalBusy)}
                                        onClick={() =>
                                          void handleFindingVerdict(
                                            rev.id,
                                            f.findingId,
                                            'false_positive',
                                          )
                                        }
                                      >
                                        ✕ {t('eval.finding.falsePositive')}
                                      </button>
                                    </div>
                                  ) : null}
                                </li>
                              )),
                            )}
                          </ul>
                        </div>
                      ) : null}

                      {evalDetail.memories.length > 0 ? (
                        <div className="eval-memory-escort">
                          <h4>{t('eval.memoryEscort')}</h4>
                          <ul className="eval-memory-list">
                            {evalDetail.memories.map((m) => (
                              <li key={m.id} className="eval-memory-row">
                                <span className={`eval-verdict-tag is-${m.verdict}`}>
                                  {m.verdict}
                                </span>
                                <code className="mono">
                                  {m.assetKind}#{m.assetId}
                                </code>
                                <span className="muted">{m.evidence ?? m.mountMode}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </>
                  )}
                </section>
              ) : null}

              <details
                className="wb-section wb-tech-drawer-details"
                aria-label={pick('Technical & Verification Details', '技术与验证详情')}
              >
                <summary className="wb-tech-summary">
                  <span>{pick('Technical & Verification Details', '技术与验证详情')}</span>
                  <span className="muted wb-tech-summary-meta">
                    {[
                      data?.activeBranch ? `${pick('Branch', '分支')} ${data.activeBranch}` : null,
                      changedFilesList.length > 0
                        ? pick(
                            `${changedFilesList.length} file(s) changed`,
                            `改动 ${changedFilesList.length} 文件`,
                          )
                        : null,
                      triggeredRules.length > 0
                        ? pick(
                            `${triggeredRules.length} rule(s) matched`,
                            `命中规则 ${triggeredRules.length}`,
                          )
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ') ||
                      pick(
                        'Raw description, changed files & verification ledger',
                        '原始说明、改动文件与验证记录',
                      )}
                  </span>
                </summary>

                <div className="wb-tech-drawer-body">
                  {item.description.trim() || item.reproductionSteps || item.acceptance ? (
                    <div className="wb-tech-block">
                      <h4 className="wb-tech-heading">
                        {pick('Raw Description & Acceptance', '原始说明与验收条件')}
                      </h4>
                      {item.description.trim() ? (
                        <p className="wb-disclosure-text">{item.description}</p>
                      ) : null}
                      {item.reproductionSteps ? (
                        <p className="wb-disclosure-text">
                          <strong>{pick('Reproduction: ', '复现路径：')}</strong>
                          {item.reproductionSteps}
                        </p>
                      ) : null}
                      {item.acceptance ? (
                        <p className="wb-disclosure-text">
                          <strong>{pick('Acceptance: ', '完成标准：')}</strong>
                          {item.acceptance}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {changedFilesList.length > 0 || commitShasList.length > 0 ? (
                    <div className="wb-tech-block">
                      <h4 className="wb-tech-heading">
                        {pick('Changed Files & Commits', '改动文件与提交')}
                      </h4>
                      <div className="wb-git-counts mono">
                        <span>
                          {pick('Changed files', '改动文件')} {changedFilesList.length}
                        </span>
                        {commitShasList.length > 0 ? (
                          <span>
                            {' '}
                            · {pick('Local commits', '本地提交')} {commitShasList.length} (
                            {commitShasList.map((s) => s.slice(0, 7)).join(', ')})
                          </span>
                        ) : null}
                        {diffData && diffData.preDirtyFilesExcluded.length > 0 ? (
                          <span className="muted">
                            {' '}
                            ·{' '}
                            {pick(
                              `excluded ${diffData.preDirtyFilesExcluded.length} pre-dirty file(s)`,
                              `已隔离排除 ${diffData.preDirtyFilesExcluded.length} 个前置脏文件`,
                            )}
                          </span>
                        ) : null}
                      </div>
                      {changedFilesList.length > 0 ? (
                        <ul className="wb-changed-files mono">
                          {changedFilesList.slice(0, 12).map((file) => (
                            <li key={file}>{file}</li>
                          ))}
                          {changedFilesList.length > 12 ? (
                            <li className="muted">
                              {pick(
                                `…${changedFilesList.length} files total`,
                                `…共 ${changedFilesList.length} 个文件`,
                              )}
                            </li>
                          ) : null}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}

                  {hasTechChecks ? (
                    <div className="wb-tech-block">
                      <h4 className="wb-tech-heading">{t('verification.title')}</h4>
                      <div className="wb-verifications">
                        {(harvest?.commandsRan ?? []).map((cmd, idx) => (
                          <div key={`cmd-${idx}`} className="wb-verify-row">
                            <span
                              className={`verification-result ${cmd.passed === true ? 'verification-passed' : cmd.passed === false ? 'verification-failed' : 'verification-not_tested'}`}
                            >
                              {cmd.passed === true
                                ? t('verification.passed')
                                : cmd.passed === false
                                  ? t('verification.failed')
                                  : pick('Ran', '已执行')}
                            </span>
                            <code className="mono wb-verify-cmd">{cmd.cmd}</code>
                            {cmd.corroborated ? (
                              <span className="badge badge-runtime-verify">
                                {t('verification.tier.hook_attested')}
                              </span>
                            ) : null}
                          </div>
                        ))}
                        {(data?.verificationChecks ?? []).map((chk) => (
                          <div key={`chk-${chk.id}`} className="wb-verify-row">
                            <span className={`verification-result verification-${chk.result}`}>
                              {chk.result === 'passed'
                                ? t('verification.passed')
                                : chk.result === 'failed'
                                  ? t('verification.failed')
                                  : chk.result === 'stale'
                                    ? t('verification.stale')
                                    : t('verification.notTested')}
                            </span>
                            <span>{chk.checkName}</span>
                            <span className="badge badge-runtime-verify">
                              {t(`verification.tier.${chk.attestationTier}`)}
                            </span>
                            {chk.applicability === 'stale' || chk.result === 'stale' ? (
                              <span className="badge badge-warn">{t('verification.stale')}</span>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {triggeredRules.length > 0 ? (
                    <div className="wb-tech-block" aria-label={pick('Triggered Rules', '本次触发规则')}>
                      <h4 className="wb-tech-heading">
                        {pick(
                          `Guarded Experience Rules (${triggeredRules.length})`,
                          `本次护航避坑规则（${triggeredRules.length}）`,
                        )}
                      </h4>
                      <ul className="wb-triggered-rules">
                        {triggeredRules.map((ev) => (
                          <li key={ev.id} className="wb-triggered-rule-row">
                            <div className="wb-rule-main">
                              <div className="wb-rule-badges">
                                <code className="mono chip-key">RULE-{ev.ruleId}</code>
                                <span className="wb-dim-pill">
                                  {(ev.ruleDimension ?? 'dom').toUpperCase()}
                                </span>
                                <span className="badge">
                                  {ev.mountTier === 'inline'
                                    ? pick('Inline hit', '强命中内联')
                                    : pick('On-demand read', '按需查阅')}
                                </span>
                                {ev.verdict === 'helped' ? (
                                  <span className="wb-verdict-pill wb-verdict-ok">
                                    {pick('Helped', '护航生效')}
                                  </span>
                                ) : ev.verdict === 'hurt' ? (
                                  <span className="wb-verdict-pill wb-verdict-danger">
                                    {pick('Marked misleading', '已标误导')}
                                  </span>
                                ) : null}
                              </div>
                              <strong className="wb-rule-title">
                                {ev.ruleTitle ?? `Rule #${ev.ruleId}`}
                              </strong>
                              {ev.ruleAction ? <p className="wb-rule-action">{ev.ruleAction}</p> : null}
                            </div>
                            <button
                              type="button"
                              className="btn btn-quiet wb-rule-retire-btn"
                              disabled={busyAction === `rule:${ev.ruleId}` || ev.verdict === 'hurt'}
                              onClick={() => void handleRetireMisleadingRule(ev)}
                            >
                              {ev.verdict === 'hurt'
                                ? pick('Retired', '已停用')
                                : pick('Retire Rule', '误导停用')}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {harvest?.forensicBrief ? (
                    <div className="wb-tech-block">
                      <h4 className="wb-tech-heading">
                        {pick('Forensic Brief', '取证简报')}
                      </h4>
                      <p className="wb-disclosure-text">{harvest.forensicBrief.hypothesis}</p>
                      {harvest.forensicBrief.suspectFiles.length > 0 ? (
                        <p className="wb-disclosure-text mono">
                          {pick('Suspect files: ', '嫌疑文件：')}
                          {harvest.forensicBrief.suspectFiles.join(', ')}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {activeSession ? (
                    <div className="wb-tech-block">
                      <h4 className="wb-tech-heading">
                        {pick('Agent Session Metadata', 'Agent 会话信息')}
                      </h4>
                      <div className="wb-runtime-capsule-top">
                        <code className="mono chip-key">{activeSession.runtimePlugin}</code>
                        {activeSession.model ? (
                          <code className="mono chip-key">{activeSession.model}</code>
                        ) : null}
                        {activeSession.worktreePath ? (
                          <span className="badge">{pick('Isolated Worktree', '隔离 Worktree')}</span>
                        ) : (
                          <span className="badge">{pick('Primary Checkout', '主仓直连')}</span>
                        )}
                        {data ? (
                          <span className="mono wb-quota-inline">
                            {data.runtimeQuota
                              ? `RT ${data.runtimeQuota.activeSessions}/${data.runtimeQuota.maxSessions ?? '∞'} · `
                              : ''}
                            WT {data.worktreeQuota.activeManagedWorktrees}/
                            {data.worktreeQuota.maxGlobalWorktrees}
                          </span>
                        ) : null}
                        <span className="mono muted wb-time">
                          {formatTime(activeSession.externalUpdatedAt ?? activeSession.updatedAt)}
                        </span>
                      </div>
                      {subSessions.length > 0 ? (
                        <div className="wb-subthreads">
                          {subSessions.map((sub) => {
                            const roleLabel =
                              sub.sessionRole === 'forensic'
                                ? pick('Forensic sub-session', '取证子会话')
                                : sub.sessionRole === 'review'
                                  ? pick('Review sub-session', '审查子会话')
                                  : pick('Helper session', '协作会话');
                            return (
                              <span key={sub.sessionId} className="wb-subthread-chip">
                                {roleLabel} · {sessionStatusLabel(sub.status)}
                              </span>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="wb-aux-launch-row">
                    <button
                      type="button"
                      className="btn btn-quiet"
                      disabled={busyAction === 'copy'}
                      onClick={() => void handleCopyContext()}
                    >
                      {busyAction === 'copy'
                        ? pick('Copying…', '复制中…')
                        : t('drawer.copyContext')}
                    </button>
                    {localLaunchEnabled ? (
                      <LaunchButtons
                        targets={launchTargets}
                        pluginTargets={pluginLaunchTargets}
                        itemId={item.id}
                        instruction={launchInstruction}
                        cwd={selectedCwd || data?.defaultCwd || undefined}
                        subjectLabel={item.id}
                        onNotice={onNotice}
                      />
                    ) : null}
                  </div>
                </div>
              </details>
            </>
          ) : !loading && !loadError ? (
            <StatusBadge status="developing" />
          ) : null}
        </div>
      </aside>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return drawerNode;
  }
  return createPortal(drawerNode, document.body);
}
