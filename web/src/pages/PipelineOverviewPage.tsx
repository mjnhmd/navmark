import { useCallback, useContext, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { describeError, type InboxCounts, type ProjectSummary } from '../api';
import {
  defaultQuickTags,
  PIPELINE_ACTIVE_STAGES,
  advancePipelineItemStage,
  buildEntityLineage,
  dispatchInboxEventInRuntime,
  formatCompactTokens,
  ignoreInboxEventNoise,
  loadPipelineItemDetail,
  loadPipelineOverviewSnapshot,
  loadPipelineTopicDetail,
  promoteInboxEventToPipeline,
  refreshPipelineItemPlainBrief,
  retirePipelineRule,
  tagPipelineNegativeSample,
  undoPipelineAutomationStep,
  type PipelineCardItem,
  type PipelineItemDetailBundle,
  type PipelineOverviewSnapshot,
  type PipelineSelection,
  type PipelineTopicDetailBundle,
} from '../pipeline/pipelineData';
import { projectLabel } from '../format';
import { statusLabel } from '../labels';
import { PlanetAnchor, SpaceContext } from '../universe/context';
import { hash, itemNodeId, projectNodeId } from '../universe/model';
import { CircuitCanvas } from '../components/pipeline/CircuitCanvas';
import { PipelineDashboard } from '../components/pipeline/PipelineDashboard';
import { useI18n, type I18nContextValue } from '../i18n';
import { PipelineFocusList, type FocusTab } from '../components/pipeline/PipelineFocusList';
import {
  PipelineInspector,
  type InboxActionKind,
} from '../components/pipeline/PipelineInspector';

const PROJECT_DOT_CLASSES = [
  'po-proj-dot po-proj-dot-accent',
  'po-proj-dot po-proj-dot-ok',
  'po-proj-dot po-proj-dot-purple',
  'po-proj-dot po-proj-dot-warn',
  'po-proj-dot po-proj-dot-orange',
] as const;

function projectDotClass(projectKey: string): string {
  return PROJECT_DOT_CLASSES[hash(projectKey) % PROJECT_DOT_CLASSES.length] ?? PROJECT_DOT_CLASSES[0];
}

function entityMatchesProject(
  entity: { projectKey: string | null; projectKeys: string[] },
  projectKey: string,
): boolean {
  return entity.projectKey === projectKey || entity.projectKeys.includes(projectKey);
}

export interface PipelineOverviewPageProps {
  onNavigate: (to: string) => void;
  onNotice: (text: string) => void;
  onOpenItem: (itemId: string) => void;
  onInboxCountsChanged?: (counts: InboxCounts) => void;
  refreshSignal?: number;
  initialSnapshot?: PipelineOverviewSnapshot;
}

type OverviewSubMode = 'overview' | 'circuit' | 'focus';

interface QuickTagDockState {
  sampleId: number | null;
  summary: string;
  tags: string[];
  remainingMs: number;
  totalMs: number;
}

function createEmptySnapshot(t: I18nContextValue['t']): PipelineOverviewSnapshot {
  return {
    fetchedAt: '',
    warnings: [],
    projects: [],
    intake: {
      counts: { pending: 0, processed: 0, ignored: 0, total: 0 },
      sources: [
        { id: 'src-webhook', label: t('po.source.webhookLabel'), count: 0, pendingCount: 0, sampleTitle: null, events: [] },
        { id: 'src-chat', label: t('po.source.chatLabel'), count: 0, pendingCount: 0, sampleTitle: null, events: [] },
        { id: 'src-tracker', label: 'Issue Tracker', count: 0, pendingCount: 0, sampleTitle: null, events: [] },
      ],
      pendingEvents: [],
      recentEvents: [],
      ignoredEvents: [],
    },
    processing: {
      stages: {
        developing: [],
        pending_test: [],
        testing: [],
        pending_release: [],
      },
      allItems: [],
      blockedItems: [],
      counts: {
        developing: 0,
        pending_test: 0,
        testing: 0,
        pending_release: 0,
        developingCount: 0,
        pendingVerifyCount: 0,
        blockedCount: 0,
        recentReleasedCount: 0,
        activeTotal: 0,
      },
      computeQuota: {
        runtimeId: 'claude-cli',
        activeSessions: 0,
        maxSessions: 8,
        archivableIdleSessions: 0,
        activeManagedWorktrees: 0,
        maxGlobalWorktrees: 4,
        maxPerRepoWorktrees: 2,
        staleDirtyWorktrees: 0,
      },
      activeNowItemIds: [],
      focusItemId: null,
      standaloneSessions: [],
      dirtyWorkspaces: [],
      workstreams: [],
    },
    archived: {
      recentReleasedCount7d: 0,
      recentReleased: [],
      pulse24h: {
        windowHours: 24,
        autoInboxResolved: 0,
        autoLifecycleMoved: 0,
        rulesGuardedSessions: 0,
        rulesAutoActivated: 0,
        rulesAutoRetired: 0,
        selfHealFixed: 0,
        negativeSamplesLearned: 0,
        recentUndoableSteps: [],
      },
      filteredNoiseCount: 0,
      recentNoiseEvents: [],
    },
    evolution: {
      scorecard30d: null,
      dualTokens: {
        brain: {
          ledger: 'navmark_brain',
          exact: true,
          todayUsed: 0,
          dailyLimit: 2_000_000,
          pct: 0,
          circuitBroken: false,
          window7dTotal: null,
          window7dCalls: null,
        },
        agentRuntime: {
          ledger: 'agent_runtime',
          estimated: true,
          todayUsed: 0,
          dailyAutoLimit: 10_000_000,
          pct: 0,
          autoCircuitBroken: false,
          window7dTotal: null,
          window7dCalls: null,
        },
      },
      tierARules: [],
      tierBRules: [],
      activeRules: [],
      candidateRules: [],
      retiredRules: [],
      rootCauses: [],
      recentSteps: [],
      negativeSamples: [],
      automationOverview: null,
    },
    knowledge: {
      metrics7d: null,
      featuredTopics: [],
      allTopics: [],
      loadedProjectKeys: [],
      recentRuns: [],
    },
  };
}

function pickDefaultSelection(snap: PipelineOverviewSnapshot): PipelineSelection {
  if (snap.processing.focusItemId) {
    const exists = snap.processing.allItems.some((it) => it.id === snap.processing.focusItemId);
    if (exists) return { type: 'item', id: snap.processing.focusItemId };
  }
  const topDev = snap.processing.stages.developing[0];
  if (topDev) return { type: 'item', id: topDev.id };
  const topActive = snap.processing.allItems[0];
  if (topActive) return { type: 'item', id: topActive.id };
  if (snap.intake.pendingEvents.length > 0) return { type: 'triage' };
  const topTopic = snap.knowledge.featuredTopics[0];
  if (topTopic) return { type: 'topic', id: topTopic.id };
  return { type: 'triage' };
}

function renderBezelSegments(
  filled: number,
  total: number,
  onClass: string,
  wide = false,
  idleCount = 0,
) {
  const safeTotal = Math.max(1, total);
  const working = Math.max(0, filled - idleCount);
  return Array.from({ length: safeTotal }, (_, i) => {
    const clsParts = ['po-seg', wide ? 'po-seg-wide' : ''];
    if (i < working) clsParts.push(onClass);
    else if (i < filled) clsParts.push('po-seg-idle');
    return <span key={i} className={clsParts.filter(Boolean).join(' ')} />;
  });
}

export function PipelineOverviewPage({
  onNavigate,
  onNotice,
  onOpenItem,
  onInboxCountsChanged,
  refreshSignal = 0,
  initialSnapshot,
}: PipelineOverviewPageProps): JSX.Element {
  const space = useContext(SpaceContext);
  const { t, locale } = useI18n();
  const graphNodeIds = useMemo(
    () => (space ? new Set(space.graph.nodes.map((n) => n.id)) : null),
    [space],
  );

  const [snapshot, setSnapshot] = useState<PipelineOverviewSnapshot>(
    () => initialSnapshot ?? createEmptySnapshot(t),
  );
  const [loading, setLoading] = useState(!initialSnapshot);
  const [viewMode, setViewMode] = useState<OverviewSubMode>('overview');
  const [focusTab, setFocusTab] = useState<FocusTab>('all');
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  const [hoveredProjectKey, setHoveredProjectKey] = useState<string | null>(null);
  const [selection, setSelection] = useState<PipelineSelection>(() =>
    initialSnapshot ? pickDefaultSelection(initialSnapshot) : { type: 'triage' },
  );
  const [wireFocusActive, setWireFocusActive] = useState(false);
  const [pulseSerial, setPulseSerial] = useState(0);
  const [pulseRunning, setPulseRunning] = useState(false);
  // Idle / done text is resolved through `t` at render so a locale switch is not baked into state.
  // Only the in-flight step text (regenerated on every pulse run) is stored verbatim.
  const [pulseText, setPulseText] = useState<string | null>(null);
  const [pulseDone, setPulseDone] = useState(false);
  const [itemDetail, setItemDetail] = useState<PipelineItemDetailBundle | null>(null);
  const [itemDetailLoading, setItemDetailLoading] = useState(false);
  const [topicDetail, setTopicDetail] = useState<PipelineTopicDetailBundle | null>(null);
  const [topicDetailLoading, setTopicDetailLoading] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [quickTagDock, setQuickTagDock] = useState<QuickTagDockState | null>(null);
  const [quickTagSaving, setQuickTagSaving] = useState(false);

  const hasAutoSelectedRef = useRef(Boolean(initialSnapshot));
  const hasLoadedOnceRef = useRef(Boolean(initialSnapshot));
  const inFlightSnapshotRef = useRef(false);
  const quickTagHoverRef = useRef(false);
  const lastSyncedSpaceIdRef = useRef<string | null>(space?.selectedId ?? null);

  const loadSnapshot = useCallback(
    async (silent = false) => {
      if (inFlightSnapshotRef.current) return;
      inFlightSnapshotRef.current = true;
      if (!silent) setLoading(true);
      try {
        const next = await loadPipelineOverviewSnapshot();
        hasLoadedOnceRef.current = true;
        setSnapshot(next);
        onInboxCountsChanged?.(next.intake.counts);
        if (!hasAutoSelectedRef.current) {
          hasAutoSelectedRef.current = true;
          setSelection(pickDefaultSelection(next));
        }
      } catch (err) {
        onNotice(t('po.notice.loadFailed', { error: describeError(err).text }));
      } finally {
        inFlightSnapshotRef.current = false;
        setLoading(false);
      }
    },
    [onInboxCountsChanged, onNotice, t],
  );

  // Single refresh driver: App.tsx increments `refreshSignal` every 30s when visible.
  // Do NOT stack a second local 30s setInterval here (which previously doubled polling storms).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    void loadSnapshot(hasLoadedOnceRef.current || Boolean(initialSnapshot));
  }, [loadSnapshot, refreshSignal, initialSnapshot]);

  // On-demand Item Detail (plainBrief + harvest + triggeredRules + agentSessions)
  const selectedItemId = viewMode !== 'overview' && selection.type === 'item' ? selection.id : null;
  const selectedItemSessionId = useMemo(() => {
    if (!selectedItemId) return undefined;
    const hit = snapshot.processing.allItems.find((it) => it.id === selectedItemId);
    return hit?.agentSession?.sessionId;
  }, [selectedItemId, snapshot.processing.allItems]);

  useEffect(() => {
    if (!selectedItemId || typeof window === 'undefined') {
      setItemDetail(null);
      setItemDetailLoading(false);
      return;
    }
    let cancelled = false;
    setItemDetailLoading(true);
    void loadPipelineItemDetail(selectedItemId, selectedItemSessionId)
      .then((bundle) => {
        if (!cancelled) setItemDetail(bundle);
      })
      .catch(() => {
        if (!cancelled) setItemDetail(null);
      })
      .finally(() => {
        if (!cancelled) setItemDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedItemId, selectedItemSessionId]);

  // On-demand Wiki Topic Detail (evidence list)
  const selectedTopicId = viewMode !== 'overview' && selection.type === 'topic' ? selection.id : null;
  useEffect(() => {
    if (selectedTopicId === null || typeof window === 'undefined') {
      setTopicDetail(null);
      setTopicDetailLoading(false);
      return;
    }
    let cancelled = false;
    setTopicDetailLoading(true);
    void loadPipelineTopicDetail(selectedTopicId)
      .then((bundle) => {
        if (!cancelled) setTopicDetail(bundle);
      })
      .catch(() => {
        if (!cancelled) setTopicDetail(null);
      })
      .finally(() => {
        if (!cancelled) setTopicDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTopicId]);

  // QuickTagDock 8s auto-dismiss timer (paused on hover, closes on Esc)
  useEffect(() => {
    if (!quickTagDock || typeof window === 'undefined') return;
    const interval = window.setInterval(() => {
      if (quickTagHoverRef.current) return;
      setQuickTagDock((prev) => {
        if (!prev) return null;
        const nextRemaining = prev.remainingMs - 100;
        if (nextRemaining <= 0) return null;
        return { ...prev, remainingMs: nextRemaining };
      });
    }, 100);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQuickTagDock(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [quickTagDock !== null]);

  const lineage = useMemo(
    () => buildEntityLineage(snapshot, selection),
    [snapshot, selection, locale],
  );

  const highlightProjectKey = hoveredProjectKey ?? selectedProjectKey;

  const stripProjects = useMemo(() => {
    const rawProjects: readonly ProjectSummary[] =
      snapshot.projects.length > 0
        ? snapshot.projects
        : (space?.overview.projects ?? []);

    const liveOpen = new Map<string, number>();
    const liveBlocked = new Map<string, number>();
    const liveActivity = new Map<string, number>();

    const bump = (map: Map<string, number>, key: string | null) => {
      if (!key) return;
      map.set(key, (map.get(key) ?? 0) + 1);
    };

    for (const item of snapshot.processing.allItems) {
      const keys = new Set<string>([
        ...(item.projectKey ? [item.projectKey] : []),
        ...item.projectKeys,
      ]);
      for (const key of keys) {
        bump(liveOpen, key);
        if (item.isBlocked) bump(liveBlocked, key);
      }
    }
    for (const topic of snapshot.knowledge.allTopics) {
      bump(liveActivity, topic.projectKey);
    }
    for (const rule of snapshot.evolution.activeRules) {
      const keys = new Set<string>([
        ...(rule.projectKey ? [rule.projectKey] : []),
        ...rule.projectKeys,
      ]);
      for (const key of keys) bump(liveActivity, key);
    }

    const seen = new Set<string>();
    const entries: Array<{
      project: ProjectSummary;
      label: string;
      openCount: number;
      blockedCount: number;
      activityScore: number;
      hasPlanet: boolean;
    }> = [];

    for (const project of rawProjects) {
      if (seen.has(project.projectKey)) continue;
      if (project.archived && project.itemOpen <= 0) continue;
      if (project.checkoutCount <= 0 && project.itemTotal <= 0) continue;

      const nodeId = projectNodeId(project.projectKey);
      const hasPlanet = !graphNodeIds || graphNodeIds.has(nodeId);
      const openCount = Math.max(project.itemOpen, liveOpen.get(project.projectKey) ?? 0);
      const blockedCount = Math.max(project.itemBlocked, liveBlocked.get(project.projectKey) ?? 0);
      const activityScore = liveActivity.get(project.projectKey) ?? 0;

      if (!hasPlanet && openCount === 0 && activityScore === 0) continue;

      seen.add(project.projectKey);
      entries.push({
        project,
        label: projectLabel(project),
        openCount,
        blockedCount,
        activityScore,
        hasPlanet,
      });
    }

    entries.sort((a, b) => {
      if (b.openCount !== a.openCount) return b.openCount - a.openCount;
      if (b.blockedCount !== a.blockedCount) return b.blockedCount - a.blockedCount;
      if (Number(b.project.pinned) !== Number(a.project.pinned)) {
        return Number(b.project.pinned) - Number(a.project.pinned);
      }
      if (b.activityScore !== a.activityScore) return b.activityScore - a.activityScore;
      if (b.project.itemTotal !== a.project.itemTotal) {
        return b.project.itemTotal - a.project.itemTotal;
      }
      if (b.project.checkoutCount !== a.project.checkoutCount) {
        return b.project.checkoutCount - a.project.checkoutCount;
      }
      return a.label.localeCompare(b.label, 'zh-Hans-CN');
    });

    return entries;
  }, [
    snapshot.projects,
    snapshot.processing.allItems,
    snapshot.knowledge.allTopics,
    snapshot.evolution.activeRules,
    space?.overview.projects,
    graphNodeIds,
  ]);

  const visibleCardItemIds = useMemo((): ReadonlySet<string> => {
    const ids = new Set<string>();
    if (viewMode === 'circuit') {
      for (const stage of PIPELINE_ACTIVE_STAGES) {
        const rawList = snapshot.processing.stages[stage];
        const filtered = selectedProjectKey
          ? rawList.filter((it) => entityMatchesProject(it, selectedProjectKey))
          : rawList;
        for (const it of filtered.slice(0, 2)) {
          ids.add(it.id);
        }
      }
      const latestReleased = selectedProjectKey
        ? (snapshot.archived.recentReleased.find((r) => entityMatchesProject(r, selectedProjectKey)) ?? null)
        : (snapshot.archived.recentReleased[0] ?? null);
      if (latestReleased) ids.add(latestReleased.id);
      return ids;
    }

    if (focusTab === 'all' || focusTab === 'p2') {
      const activeItems = selectedProjectKey
        ? snapshot.processing.allItems.filter((it) => entityMatchesProject(it, selectedProjectKey))
        : snapshot.processing.allItems;
      for (const it of activeItems.slice(0, 20)) ids.add(it.id);
    }
    if (focusTab === 'all' || focusTab === 'p3') {
      const archivedItems = selectedProjectKey
        ? snapshot.archived.recentReleased.filter((r) => entityMatchesProject(r, selectedProjectKey))
        : snapshot.archived.recentReleased;
      for (const r of archivedItems.slice(0, 10)) ids.add(r.id);
    }
    return ids;
  }, [
    viewMode,
    focusTab,
    selectedProjectKey,
    snapshot.processing.stages,
    snapshot.processing.allItems,
    snapshot.archived.recentReleased,
  ]);

  // Sync clicks directly on 3D planet orbs (rendered by UniverseScene) back into PipelineOverviewPage
  useEffect(() => {
    const spaceSelectedId = space?.selectedId ?? null;
    if (spaceSelectedId === lastSyncedSpaceIdRef.current) return;
    lastSyncedSpaceIdRef.current = spaceSelectedId;

    if (!spaceSelectedId) {
      setSelectedProjectKey(null);
      return;
    }
    if (spaceSelectedId.startsWith('p:')) {
      const pk = spaceSelectedId.slice(2);
      if (stripProjects.some((entry) => entry.project.projectKey === pk)) {
        setSelectedProjectKey(pk);
      }
      return;
    }
    if (spaceSelectedId.startsWith('i:')) {
      const itemId = spaceSelectedId.slice(2);
      if (snapshot.processing.allItems.some((it) => it.id === itemId)) {
        setSelection({ type: 'item', id: itemId });
        setWireFocusActive(true);
      } else if (snapshot.archived.recentReleased.some((r) => r.id === itemId)) {
        setSelection({ type: 'archive', id: itemId });
        setWireFocusActive(true);
      }
    }
  }, [
    space?.selectedId,
    stripProjects,
    snapshot.processing.allItems,
    snapshot.archived.recentReleased,
  ]);

  const syncSpaceSelection = useCallback(
    (nodeId: string | null) => {
      if (!space) return;
      lastSyncedSpaceIdRef.current = nodeId;
      space.select(nodeId);
    },
    [space],
  );

  const handleToggleProjectFilter = useCallback(
    (projectKey: string) => {
      const next = selectedProjectKey === projectKey ? null : projectKey;
      setSelectedProjectKey(next);
      syncSpaceSelection(next ? projectNodeId(next) : null);
    },
    [selectedProjectKey, syncSpaceSelection],
  );

  const handleResetProjectFilter = useCallback(() => {
    setSelectedProjectKey(null);
    if (space?.selectedId?.startsWith('p:')) {
      syncSpaceSelection(null);
    }
  }, [space?.selectedId, syncSpaceSelection]);

  const handleOpenProject = useCallback(
    (projectKey: string) => {
      syncSpaceSelection(projectNodeId(projectKey));
      onNavigate(`/projects/${encodeURIComponent(projectKey)}`);
    },
    [onNavigate, syncSpaceSelection],
  );

  const handleSelect = useCallback(
    (next: PipelineSelection, activateFocus = false) => {
      setSelection(next);
      if (activateFocus) setWireFocusActive(true);
      if (next.type === 'item') {
        syncSpaceSelection(itemNodeId(next.id));
      } else if (next.type === 'archive' && next.id) {
        syncSpaceSelection(itemNodeId(next.id));
      }
    },
    [syncSpaceSelection],
  );

  const handlePulseStateChange = useCallback((running: boolean, text: string) => {
    setPulseRunning(running);
    setPulseText(running ? text : null);
    setPulseDone(!running && text.length > 0);
  }, []);

  const handleTriggerPulse = useCallback(() => {
    if (pulseRunning) return;
    if (viewMode !== 'circuit') setViewMode('circuit');
    setWireFocusActive(false);
    setPulseSerial((prev) => prev + 1);
  }, [pulseRunning, viewMode]);

  const handleAdvanceItem = useCallback(
    async (item: PipelineCardItem) => {
      const key = `advance:${item.id}`;
      setBusyActionKey(key);
      try {
        const res = await advancePipelineItemStage(item);
        onNotice(
          t('po.notice.advanced', {
            id: item.id,
            from: statusLabel(res.previousStatus),
            to: statusLabel(res.nextStatus),
          }),
        );
        if (res.nextStatus === 'released') {
          setSelection({ type: 'archive', id: item.id });
        }
        await loadSnapshot(true);
      } catch (err) {
        onNotice(describeError(err).text);
      } finally {
        setBusyActionKey(null);
      }
    },
    [loadSnapshot, onNotice, t],
  );

  const handleRefreshPlainBrief = useCallback(
    async (itemId: string) => {
      const key = `brief:${itemId}`;
      setBusyActionKey(key);
      try {
        const res = await refreshPipelineItemPlainBrief(itemId, true);
        setItemDetail((prev) =>
          prev && prev.itemId === itemId
            ? { ...prev, plainBrief: res.plainBrief }
            : prev,
        );
        onNotice(t('po.notice.briefRefreshed', { id: itemId }));
      } catch (err) {
        onNotice(describeError(err).text);
      } finally {
        setBusyActionKey(null);
      }
    },
    [onNotice, t],
  );

  const handleInboxAction = useCallback(
    async (eventId: string, action: InboxActionKind) => {
      const key = `inbox:${eventId}:${action}`;
      setBusyActionKey(key);
      try {
        if (action === 'promote') {
          const res = await promoteInboxEventToPipeline(eventId);
          onNotice(t('po.notice.enqueued', { id: res.item.id }));
          await loadSnapshot(true);
          setSelection({ type: 'item', id: res.item.id });
        } else if (action === 'ignore') {
          await ignoreInboxEventNoise(eventId);
          onNotice(t('po.notice.markedNoise', { id: eventId.slice(0, 10) }));
          await loadSnapshot(true);
        } else {
          const res = await dispatchInboxEventInRuntime(eventId);
          onNotice(
            res.item
              ? t('po.notice.dispatchedLinked', { id: res.item.id })
              : t('po.notice.dispatchedSession', { sessionId: res.session.sessionId.slice(0, 8) }),
          );
          await loadSnapshot(true);
          if (res.item) setSelection({ type: 'item', id: res.item.id });
        }
      } catch (err) {
        onNotice(describeError(err).text);
      } finally {
        setBusyActionKey(null);
      }
    },
    [loadSnapshot, onNotice, t],
  );

  const handleUndoStep = useCallback(
    async (stepId: number, label: string) => {
      const key = `undo:${stepId}`;
      setBusyActionKey(key);
      try {
        const res = await undoPipelineAutomationStep(stepId);
        setQuickTagDock({
          sampleId: res.negativeSampleId,
          summary: t('po.notice.rolledBack', { label }),
          tags: res.suggestedQuickTags.length > 0 ? res.suggestedQuickTags : defaultQuickTags(),
          remainingMs: 8000,
          totalMs: 8000,
        });
        onNotice(t('po.notice.undoneStep', { stepId }));
        await loadSnapshot(true);
      } catch (err) {
        onNotice(describeError(err).text);
      } finally {
        setBusyActionKey(null);
      }
    },
    [loadSnapshot, onNotice, t],
  );

  const handleRetireRule = useCallback(
    async (ruleId: number, title: string) => {
      const key = `retire:${ruleId}`;
      setBusyActionKey(key);
      try {
        const res = await retirePipelineRule(ruleId, t('po.retireReason.manual'));
        setQuickTagDock({
          sampleId: res.negativeSampleId ?? null,
          summary: t('po.notice.ruleRetired', { ruleId, title: title.slice(0, 24) }),
          tags:
            res.suggestedQuickTags && res.suggestedQuickTags.length > 0
              ? res.suggestedQuickTags
              : defaultQuickTags(),
          remainingMs: 8000,
          totalMs: 8000,
        });
        onNotice(t('po.notice.ruleRetiredShort', { ruleId }));
        await loadSnapshot(true);
      } catch (err) {
        onNotice(describeError(err).text);
      } finally {
        setBusyActionKey(null);
      }
    },
    [loadSnapshot, onNotice, t],
  );

  const handleApplyQuickTag = useCallback(
    async (tag: string) => {
      if (!quickTagDock || quickTagSaving) return;
      if (quickTagDock.sampleId === null) {
        setQuickTagDock(null);
        onNotice(t('po.notice.tagRecorded', { tag }));
        return;
      }
      setQuickTagSaving(true);
      try {
        await tagPipelineNegativeSample(quickTagDock.sampleId, tag);
        setQuickTagDock(null);
        onNotice(t('po.notice.tagWritten', { tag }));
        await loadSnapshot(true);
      } catch (err) {
        onNotice(describeError(err).text);
      } finally {
        setQuickTagSaving(false);
      }
    },
    [quickTagDock, quickTagSaving, loadSnapshot, onNotice, t],
  );

  if (viewMode === 'overview') {
    return (
      <div data-testid="pipeline-overview-page">
        <PipelineDashboard
          snapshot={snapshot}
          items={space?.data.items}
          projects={stripProjects}
          projectKey={selectedProjectKey}
          onProject={key => key ? handleToggleProjectFilter(key) : handleResetProjectFilter()}
          onView={setViewMode}
          onOpen={onOpenItem}
          loading={loading}
        />
      </div>
    );
  }

  const q = snapshot.processing.computeQuota;
  const dual = snapshot.evolution.dualTokens;
  const brainLit =
    dual.brain.pct !== null && dual.brain.pct > 0
      ? Math.max(1, Math.min(10, Math.round((dual.brain.pct / 100) * 10)))
      : 0;
  const agentLit =
    dual.agentRuntime.pct !== null && dual.agentRuntime.pct > 0
      ? Math.max(1, Math.min(10, Math.round((dual.agentRuntime.pct / 100) * 10)))
      : 0;

  return (
    <div className="po-root" data-testid="pipeline-overview-page">
      {/* ==================== TOP TELEMETRY BEZEL ==================== */}
      <header className="po-bezel" aria-label={t('po.bezel.aria')}>
        <div className="po-bezel-left">
          <svg className="po-grille" width="14" height="22" viewBox="0 0 14 22" aria-hidden="true">
            <circle cx="2.5" cy="3.5" r="1.15" fill="currentColor" />
            <circle cx="7" cy="3.5" r="1.15" fill="currentColor" />
            <circle cx="11.5" cy="3.5" r="1.15" fill="currentColor" />
            <circle cx="2.5" cy="8.5" r="1.15" fill="currentColor" />
            <circle cx="7" cy="8.5" r="1.15" fill="currentColor" />
            <circle cx="11.5" cy="8.5" r="1.15" fill="currentColor" />
            <circle cx="2.5" cy="13.5" r="1.15" fill="currentColor" />
            <circle cx="7" cy="13.5" r="1.15" fill="currentColor" />
            <circle cx="11.5" cy="13.5" r="1.15" fill="currentColor" />
            <circle cx="2.5" cy="18.5" r="1.15" fill="currentColor" />
            <circle cx="7" cy="18.5" r="1.15" fill="currentColor" />
            <circle cx="11.5" cy="18.5" r="1.15" fill="currentColor" />
          </svg>

          <div className="po-telemetry-rack">
            <button
              type="button"
              className="po-hw-housing"
              title={t('po.bezel.rackTitle')}
              onClick={() => handleSelect({ type: 'rack' }, true)}
            >
              <span className="po-hw-row">
                <span className="po-hw-lbl">AGENT</span>
                <span className="po-seg-bar">
                  {renderBezelSegments(
                    q.activeSessions,
                    q.maxSessions,
                    'po-seg-accent',
                    false,
                    q.archivableIdleSessions,
                  )}
                </span>
                <span className="po-hw-val">
                  {q.activeSessions}/{q.maxSessions}
                </span>
              </span>
              <span className="po-hw-row">
                <span className="po-hw-lbl">WORKTREE</span>
                <span className="po-seg-bar">
                  {renderBezelSegments(
                    q.activeManagedWorktrees,
                    q.maxGlobalWorktrees,
                    'po-seg-ok',
                    true,
                    0,
                  )}
                </span>
                <span className="po-hw-val">
                  {q.activeManagedWorktrees}/{q.maxGlobalWorktrees}
                </span>
              </span>
            </button>

            <div className="po-dual-token-rack" aria-label={t('po.insp.dualLedgerAria')}>
              <button
                type="button"
                className="po-token-housing"
                title={t('po.bezel.brainTitle')}
                onClick={() => handleSelect({ type: 'distiller' }, true)}
              >
                <span className="po-token-top">
                  <span className="po-token-name">BRAIN</span>
                  <span className="po-token-tag po-token-tag-exact">{t('po.ledger.exact')}</span>
                </span>
                <span className="po-token-bot">
                  <span className="po-seg-bar">
                    {renderBezelSegments(brainLit, 10, 'po-seg-accent')}
                  </span>
                  <span className="po-token-pct">
                    {dual.brain.pct !== null ? `${dual.brain.pct.toFixed(1)}%` : '—'}
                  </span>
                  <span className="po-token-frac">
                    {formatCompactTokens(dual.brain.todayUsed)}/
                    {formatCompactTokens(dual.brain.dailyLimit)}
                  </span>
                </span>
              </button>

              <div className="po-ledger-neq" title={t('po.bezel.neqTitle')} aria-hidden="true">
                ≠
              </div>

              <button
                type="button"
                className="po-token-housing po-token-agent"
                title={t('po.bezel.agentTitle')}
                onClick={() => handleSelect({ type: 'distiller' }, true)}
              >
                <span className="po-token-top">
                  <span className="po-token-name">
                    AGENT {dual.agentRuntime.estimated ? '~' : ''}
                  </span>
                  <span className="po-token-tag po-token-tag-est">
                    {dual.agentRuntime.estimated ? t('po.ledger.estimatedTag') : t('po.ledger.measuredTag')}
                  </span>
                </span>
                <span className="po-token-bot">
                  <span className="po-seg-bar">
                    {renderBezelSegments(agentLit, 10, 'po-seg-orange')}
                  </span>
                  <span className="po-token-pct">
                    {dual.agentRuntime.pct !== null ? `${dual.agentRuntime.pct.toFixed(1)}%` : '—'}
                  </span>
                  <span className="po-token-frac">
                    {dual.agentRuntime.estimated ? '~' : ''}
                    {formatCompactTokens(dual.agentRuntime.todayUsed)}/
                    {formatCompactTokens(dual.agentRuntime.dailyAutoLimit)}
                  </span>
                </span>
              </button>
            </div>
          </div>
        </div>

        <div className="po-bezel-actions">
          {snapshot.warnings.length > 0 ? (
            <span className="po-warn-pill" title={snapshot.warnings.join('\n')}>
              {t('po.bezel.warnings', { count: snapshot.warnings.length })}
            </span>
          ) : null}

          <div className="po-mode-switch" role="tablist" aria-label={t('po.mode.aria')}>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="po-mode-btn"
              onClick={() => setViewMode('overview')}
            >
              {t('po.mode.overview')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'circuit'}
              className={viewMode === 'circuit' ? 'po-mode-btn po-mode-btn-active' : 'po-mode-btn'}
              onClick={() => setViewMode('circuit')}
            >
              {t('po.mode.circuit')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'focus'}
              className={viewMode === 'focus' ? 'po-mode-btn po-mode-btn-active' : 'po-mode-btn'}
              onClick={() => setViewMode('focus')}
            >
              {t('po.mode.focus')}
            </button>
          </div>

          <button
            type="button"
            className="po-btn-key"
            disabled={loading}
            onClick={() => void loadSnapshot(false)}
          >
            {loading ? t('po.btn.syncing') : t('po.btn.refresh')}
          </button>

          <button
            type="button"
            className={pulseRunning ? 'po-btn-pulse po-btn-pulse-running' : 'po-btn-pulse'}
            title={t('po.pulse.triggerTitle')}
            onClick={handleTriggerPulse}
          >
            <span className="po-pulse-btn-dot" aria-hidden="true" />
            <span>{pulseRunning ? t('po.btn.pulseRunning') : t('po.btn.triggerPulse')}</span>
          </button>
        </div>
      </header>

      {/* ==================== LIVE PROJECT PLANET STRIP ==================== */}
      <div
        className="po-project-strip"
        role="region"
        aria-label={t('po.strip.aria')}
        data-testid="pipeline-project-strip"
        onWheel={(e) => {
          const el = e.currentTarget;
          if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            el.scrollLeft += e.deltaY;
          }
        }}
      >
        <div className="po-project-strip-track">
          <button
            type="button"
            className={
              selectedProjectKey === null
                ? 'po-proj-all-pill po-proj-all-pill-active'
                : 'po-proj-all-pill'
            }
            aria-pressed={selectedProjectKey === null}
            onClick={handleResetProjectFilter}
          >
            <span className="po-proj-all-glyph" aria-hidden="true">✦</span>
            <span>{t('po.strip.allProjects')}</span>
            <span className="po-proj-all-count po-mono">{stripProjects.length}</span>
          </button>

          {stripProjects.map((entry) => {
            const pk = entry.project.projectKey;
            const isActive = selectedProjectKey === pk;
            const isHovered = hoveredProjectKey === pk;
            const chipCls = [
              'po-proj-chip',
              isActive ? 'po-proj-chip-active' : '',
              isHovered ? 'po-proj-chip-hover' : '',
              entry.blockedCount > 0 ? 'po-proj-chip-blocked' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <div
                key={pk}
                className={chipCls}
                data-project-key={pk}
                onMouseEnter={() => setHoveredProjectKey(pk)}
                onMouseLeave={() =>
                  setHoveredProjectKey((cur) => (cur === pk ? null : cur))
                }
              >
                <button
                  type="button"
                  className="po-proj-chip-main"
                  aria-pressed={isActive}
                  title={t('po.strip.chipTitle', { label: entry.label, key: pk })}
                  onClick={() => handleToggleProjectFilter(pk)}
                  onDoubleClick={() => handleOpenProject(pk)}
                >
                  {entry.hasPlanet ? (
                    <PlanetAnchor id={projectNodeId(pk)} size={18} />
                  ) : (
                    <span className={projectDotClass(pk)} aria-hidden="true" />
                  )}
                  <span className="po-proj-name">{entry.label}</span>
                  {entry.openCount > 0 ? (
                    <span className="po-proj-count po-mono">{entry.openCount}</span>
                  ) : null}
                  {entry.blockedCount > 0 ? (
                    <span
                      className="po-proj-blocked-dot"
                      title={t('po.strip.blockedTitle', { count: entry.blockedCount })}
                      aria-label={t('po.strip.blockedTitle', { count: entry.blockedCount })}
                    />
                  ) : null}
                </button>
                <button
                  type="button"
                  className="po-proj-open-btn"
                  title={t('po.strip.openTitle', { label: entry.label })}
                  aria-label={t('po.strip.openAria', { label: entry.label })}
                  onClick={() => handleOpenProject(pk)}
                >
                  ↗
                </button>
              </div>
            );
          })}

          {stripProjects.length === 0 ? (
            <span className="po-proj-strip-empty">{t('po.strip.empty')}</span>
          ) : null}
        </div>
      </div>

      {/* ==================== MAIN SPLIT: LEFT CIRCUIT/FOCUS + RIGHT INSPECTOR ==================== */}
      <div className="po-workspace">
        <section className="po-canvas-shell" aria-label={t('po.canvas.aria')}>
          <div className="po-subbar">
            <div className="po-legend-group">
              <span className="po-legend-item">
                <span className="po-legend-line po-legend-accent" />
                {t('po.legend.mainSignal')}
              </span>
              <span className="po-legend-item">
                <span className="po-legend-line po-legend-dashed" />
                {t('po.legend.agentCompute')}
              </span>
              <span className="po-legend-item">
                <span className="po-legend-line po-legend-orange" />
                {t('po.legend.returnBus')}
              </span>
              <span className="po-legend-item">
                <span className="po-legend-line po-legend-ok" />
                {t('po.legend.archiveWiki')}
              </span>
              <span className="po-legend-item">
                <span className="po-legend-line po-legend-warn" />
                {t('po.legend.stalePending')}
              </span>
            </div>

            <div className="po-pulse-readout" aria-live="polite">
              <span
                className={pulseRunning ? 'po-pulse-dot po-pulse-dot-active' : 'po-pulse-dot'}
                aria-hidden="true"
              />
              <span className="po-pulse-text">
                {loading && !snapshot.fetchedAt
                  ? t('po.pulse.aggregating')
                  : (pulseText ?? (pulseDone ? t('po.pulse.done') : t('po.pulse.idle')))}
              </span>
            </div>
          </div>

          {viewMode === 'circuit' ? (
            <CircuitCanvas
              snapshot={snapshot}
              selection={selection}
              lineage={lineage}
              wireFocusActive={wireFocusActive}
              pulseSerial={pulseSerial}
              pulseRunning={pulseRunning}
              selectedProjectKey={selectedProjectKey}
              highlightProjectKey={highlightProjectKey}
              graphNodeIds={graphNodeIds}
              onSelect={handleSelect}
              onPulseStateChange={handlePulseStateChange}
              onUndoStep={(stepId, label) => void handleUndoStep(stepId, label)}
            />
          ) : (
            <PipelineFocusList
              snapshot={snapshot}
              selection={selection}
              busyActionKey={busyActionKey}
              activeTab={focusTab}
              onTabChange={setFocusTab}
              selectedProjectKey={selectedProjectKey}
              highlightProjectKey={highlightProjectKey}
              graphNodeIds={graphNodeIds}
              onSelect={handleSelect}
              onInboxAction={(eventId, action) => void handleInboxAction(eventId, action)}
              onUndoStep={(stepId, label) => void handleUndoStep(stepId, label)}
            />
          )}
        </section>

        <PipelineInspector
          snapshot={snapshot}
          selection={selection}
          lineage={lineage}
          itemDetail={itemDetail}
          itemDetailLoading={itemDetailLoading}
          topicDetail={topicDetail}
          topicDetailLoading={topicDetailLoading}
          busyActionKey={busyActionKey}
          visibleCardItemIds={visibleCardItemIds}
          graphNodeIds={graphNodeIds}
          onSelect={handleSelect}
          onNavigate={onNavigate}
          onOpenItem={onOpenItem}
          onNotice={onNotice}
          onAdvanceItem={(it) => void handleAdvanceItem(it)}
          onRefreshPlainBrief={(id) => void handleRefreshPlainBrief(id)}
          onInboxAction={(id, action) => void handleInboxAction(id, action)}
          onUndoStep={(stepId, label) => void handleUndoStep(stepId, label)}
          onRetireRule={(ruleId, title) => void handleRetireRule(ruleId, title)}
        />
      </div>

      {/* ==================== NON-BLOCKING 0ms UNDO QUICK TAG DOCK ==================== */}
      {quickTagDock ? (
        <div
          className="po-quick-tag-dock"
          role="status"
          aria-live="polite"
          onMouseEnter={() => {
            quickTagHoverRef.current = true;
          }}
          onMouseLeave={() => {
            quickTagHoverRef.current = false;
          }}
        >
          <div className="po-quick-tag-head">
            <div className="po-quick-tag-msg-wrap">
              <span className="po-badge po-badge-solid-orange po-mono">{t('po.dock.applied')}</span>
              <span className="po-quick-tag-msg">{quickTagDock.summary}</span>
            </div>
            <button
              type="button"
              className="po-btn-key po-btn-sm"
              onClick={() => setQuickTagDock(null)}
            >
              {t('po.dock.skip')}
            </button>
          </div>
          <div className="po-quick-tag-hint">
            {t('po.dock.hint')}
          </div>
          <div className="po-quick-tag-pills">
            {quickTagDock.tags.map((tag) => (
              <button
                key={tag}
                type="button"
                className="po-quick-tag-pill"
                disabled={quickTagSaving}
                onClick={() => void handleApplyQuickTag(tag)}
              >
                {tag}
              </button>
            ))}
          </div>
          <div className="po-quick-tag-timer" aria-hidden="true">
            <div
              className="po-quick-tag-timer-fill"
              style={{
                width: `${Math.max(0, Math.min(100, (quickTagDock.remainingMs / quickTagDock.totalMs) * 100))}%`,
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
