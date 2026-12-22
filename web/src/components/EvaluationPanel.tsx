import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  describeError,
  getEvalLeaderboardApi,
  getSessionEvalApi,
  getSystemEvalApi,
  listEvalSessionSummariesApi,
  updateSessionHumanOutcomeApi,
  type EvalDifficultyTier,
  type EvalDimensionKey,
  type EvalJudgeConfig,
  type EvalLeaderboardSummary,
  type EvalSessionSummary,
  type EvalSessionSummaryDifficultyGroup,
  type EvalSessionSummaryFilter,
  type EvalSessionSummaryResponse,
  type ExperienceResponse,
  type HumanOutcome,
  type Rule,
  type SessionEvalDetail,
} from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { EvalMemoryPanel } from './EvalMemoryPanel';
import { EvalModelComparison, type EvalDrilldownTarget } from './EvalModelComparison';
import {
  computeOverallEvalScore,
  difficultyGroupLabel,
  formatModelDisplayName,
  formatSessionDisplayTitle,
  humanOutcomeLabel,
  SessionEvalCard,
  shortDimLabel,
} from './SessionEvalCard';

type EvalSubView = 'recent' | 'models' | 'memory';

const PAGE_SIZE = 10;
const DIMS: EvalDimensionKey[] = ['understanding', 'tool_use', 'reasoning', 'problem_solving'];

function repoShortName(projectKey: string | null): string {
  if (!projectKey) return '';
  return projectKey.split('/').pop() || projectKey;
}

export interface EvaluationPanelProps {
  windowDays: 7 | 30;
  refreshSignal?: number;
  leaderboard: EvalLeaderboardSummary | null;
  experience: ExperienceResponse | null;
  localLaunchEnabled: boolean;
  onLeaderboardUpdated: (next: EvalLeaderboardSummary) => void;
  onRetireRule: (rule: Rule) => Promise<void>;
  onNavigate: (to: string) => void;
  onNotice?: (message: string) => void;
}

export interface EvalFilterState {
  filter: EvalSessionSummaryFilter;
  modelFilter: string;
  difficultyGroup: EvalSessionSummaryDifficultyGroup;
  difficultyTierFilter: EvalDifficultyTier | '';
  judgeFilter: string;
  judgeCrossFamilyOnly: boolean;
  projectFilter: string;
}

export function computePreservedPageLimit(loadedCount: number, pageSize = PAGE_SIZE): number {
  return Math.min(100, Math.max(pageSize, loadedCount));
}

export function createSummaryRequestGuard() {
  let seq = 0;
  return {
    next(): number {
      seq += 1;
      return seq;
    },
    isCurrent(id: number): boolean {
      return id === seq;
    },
  };
}

export function resolveEvalDrilldownState(target: EvalDrilldownTarget): EvalFilterState {
  const judgeFilter = target.judgeModel ?? '';
  return {
    filter: target.filter ?? 'all',
    modelFilter: target.modelId ?? '',
    difficultyGroup:
      target.difficultyGroup ??
      (target.difficultyTier === 'L3' || target.difficultyTier === 'L4'
        ? 'hard'
        : target.difficultyTier === 'L1' || target.difficultyTier === 'L2'
          ? 'routine'
          : 'all'),
    difficultyTierFilter: target.difficultyTier ?? '',
    judgeFilter,
    judgeCrossFamilyOnly: Boolean(judgeFilter && target.crossFamilyOnly),
    projectFilter: target.projectKey ?? '',
  };
}

export function EvaluationPanel({
  windowDays,
  refreshSignal,
  leaderboard,
  experience,
  localLaunchEnabled,
  onLeaderboardUpdated,
  onRetireRule,
  onNavigate,
  onNotice,
}: EvaluationPanelProps) {
  const { locale, t, pick } = useI18n();

  const [subView, setSubView] = useState<EvalSubView>('recent');
  const [filter, setFilter] = useState<EvalSessionSummaryFilter>('reviewed');
  const [modelFilter, setModelFilter] = useState<string>('');
  const [difficultyGroup, setDifficultyGroup] =
    useState<EvalSessionSummaryDifficultyGroup>('all');
  const [difficultyTierFilter, setDifficultyTierFilter] = useState<EvalDifficultyTier | ''>('');
  const [judgeFilter, setJudgeFilter] = useState<string>('');
  const [judgeCrossFamilyOnly, setJudgeCrossFamilyOnly] = useState<boolean>(false);
  const [projectFilter, setProjectFilter] = useState<string>('');

  const [summaryRes, setSummaryRes] = useState<EvalSessionSummaryResponse | null>(null);
  const [items, setItems] = useState<EvalSessionSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [detailsMap, setDetailsMap] = useState<
    Record<
      string,
      { loading?: boolean; localizing?: boolean; error?: string; data?: SessionEvalDetail | null }
    >
  >({});
  const [quickBusySession, setQuickBusySession] = useState<string | null>(null);

  const [configuredJudges, setConfiguredJudges] = useState<EvalJudgeConfig[]>([]);
  const [evalEnabled, setEvalEnabled] = useState<boolean>(true);
  const didInitialAutoExpand = useRef(false);
  const didAutoFallbackEmpty = useRef(false);
  const summaryReqGuardRef = useRef(createSummaryRequestGuard());
  const loadedCountRef = useRef(PAGE_SIZE);
  const expandedSessionIdRef = useRef<string | null>(null);
  const activeWindowDaysRef = useRef<7 | 30>(windowDays);
  const prevRefreshSignalRef = useRef<number | undefined>(refreshSignal);
  const detailsMapRef = useRef(detailsMap);

  loadedCountRef.current = Math.max(PAGE_SIZE, items.length);
  expandedSessionIdRef.current = expandedSessionId;
  activeWindowDaysRef.current = windowDays;
  detailsMapRef.current = detailsMap;

  const loadSessionDetail = useCallback(
    async (sessionId: string, force = false, pollAttempt = 0) => {
      setDetailsMap((prev) => {
        if (!force && (prev[sessionId]?.data || prev[sessionId]?.loading)) return prev;
        return {
          ...prev,
          [sessionId]: {
            loading: !prev[sessionId]?.data,
            localizing: prev[sessionId]?.localizing,
            data: prev[sessionId]?.data,
          },
        };
      });
      try {
        const res = await getSessionEvalApi(sessionId, { locale });
        setDetailsMap((prev) => ({
          ...prev,
          [sessionId]: {
            data: res.evalDetail ?? null,
            localizing: Boolean(res.localizing),
          },
        }));
        if (res.localizing && pollAttempt < 4) {
          window.setTimeout(() => {
            if (expandedSessionIdRef.current === sessionId) {
              void loadSessionDetail(sessionId, true, pollAttempt + 1);
            }
          }, 2200);
        }
      } catch (err) {
        setDetailsMap((prev) => ({
          ...prev,
          [sessionId]: { error: describeError(err).text },
        }));
      }
    },
    [locale],
  );

  const loadSummaries = useCallback(
    async (
      opts: {
        append?: boolean;
        offset?: number;
        limit?: number;
        overrideFilter?: EvalSessionSummaryFilter;
      } = {},
    ) => {
      const reqId = summaryReqGuardRef.current.next();
      const activeFilter = opts.overrideFilter ?? filter;
      const offset = opts.offset ?? 0;
      const limit = Math.min(100, Math.max(1, opts.limit ?? PAGE_SIZE));
      if (opts.append) setLoadingMore(true);
      else setListLoading(true);

      try {
        const res = await listEvalSessionSummariesApi({
          windowDays,
          filter: activeFilter,
          difficultyGroup,
          limit,
          offset,
          ...(difficultyTierFilter ? { difficultyTier: difficultyTierFilter } : {}),
          ...(modelFilter ? { modelId: modelFilter } : {}),
          ...(judgeFilter ? { judgeModel: judgeFilter } : {}),
          ...(judgeFilter && judgeCrossFamilyOnly ? { crossFamilyOnly: true } : {}),
          ...(projectFilter ? { projectKey: projectFilter } : {}),
        });
        if (!summaryReqGuardRef.current.isCurrent(reqId)) return;

        setSummaryRes(res);
        setListError(null);

        // Cold-start friendliness: if initial default "reviewed" tab has 0 reviewed sessions
        // but there ARE evaluated sessions, automatically fall back once to "all" so user sees work immediately.
        if (
          !opts.append &&
          !didAutoFallbackEmpty.current &&
          activeFilter === 'reviewed' &&
          res.evals.length === 0 &&
          res.counts.evaluated > 0 &&
          !modelFilter &&
          !judgeFilter &&
          !projectFilter &&
          !difficultyTierFilter &&
          difficultyGroup === 'all'
        ) {
          didAutoFallbackEmpty.current = true;
          setFilter('all');
          return;
        }

        if (opts.append) {
          setItems((prev) => {
            const seen = new Set(prev.map((p) => p.sessionId));
            return [...prev, ...res.evals.filter((e) => !seen.has(e.sessionId))];
          });
        } else {
          setItems(res.evals);
          if (!didInitialAutoExpand.current && res.evals.length > 0) {
            didInitialAutoExpand.current = true;
            const firstId = res.evals[0]!.sessionId;
            setExpandedSessionId(firstId);
            void loadSessionDetail(firstId);
          }
        }
      } catch (err) {
        if (!summaryReqGuardRef.current.isCurrent(reqId)) return;
        setListError(describeError(err).text);
      } finally {
        if (summaryReqGuardRef.current.isCurrent(reqId)) {
          setListLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [
      windowDays,
      filter,
      difficultyGroup,
      difficultyTierFilter,
      modelFilter,
      judgeFilter,
      judgeCrossFamilyOnly,
      projectFilter,
      loadSessionDetail,
    ],
  );

  const loadSummariesRef = useRef(loadSummaries);
  loadSummariesRef.current = loadSummaries;

  useEffect(() => {
    void loadSummaries({ append: false, offset: 0 });
  }, [loadSummaries]);

  useEffect(() => {
    if (refreshSignal === undefined || refreshSignal === prevRefreshSignalRef.current) return;
    prevRefreshSignalRef.current = refreshSignal;
    const preserveLimit = computePreservedPageLimit(loadedCountRef.current);
    const currentExpanded = expandedSessionIdRef.current;
    setDetailsMap((prev) =>
      currentExpanded && prev[currentExpanded]
        ? { [currentExpanded]: prev[currentExpanded]! }
        : {},
    );
    void loadSummariesRef.current({ append: false, offset: 0, limit: preserveLimit });
    if (currentExpanded) {
      void loadSessionDetail(currentExpanded, true);
    }
  }, [refreshSignal, loadSessionDetail]);

  useEffect(() => {
    if (!localLaunchEnabled) return;
    let cancelled = false;
    getSystemEvalApi(false)
      .then((res) => {
        if (cancelled) return;
        setConfiguredJudges(res.eval.judges ?? []);
        setEvalEnabled(res.eval.enabled !== false);
      })
      .catch(() => {
        // optional local metadata
      });
    return () => {
      cancelled = true;
    };
  }, [localLaunchEnabled]);

  const refreshLocalMetrics = useCallback(async () => {
    const reqWindow = activeWindowDaysRef.current;
    const preserveLimit = computePreservedPageLimit(loadedCountRef.current);
    const [lb] = await Promise.all([
      getEvalLeaderboardApi({ windowDays: reqWindow }).catch(() => null),
      loadSummariesRef.current({ append: false, offset: 0, limit: preserveLimit }),
    ]);
    if (lb && activeWindowDaysRef.current === reqWindow) {
      onLeaderboardUpdated(lb);
    }
  }, [onLeaderboardUpdated]);

  const refreshLatestRef = useRef(refreshLocalMetrics);
  refreshLatestRef.current = refreshLocalMetrics;

  const handleToggleExpand = (sessionId: string) => {
    if (expandedSessionId === sessionId) {
      setExpandedSessionId(null);
      return;
    }
    setExpandedSessionId(sessionId);
    void loadSessionDetail(sessionId);
  };

  const handleQuickOutcome = async (sessionId: string, outcome: HumanOutcome) => {
    setQuickBusySession(sessionId);
    try {
      await updateSessionHumanOutcomeApi(sessionId, outcome);
      onNotice?.(
        pick(
          `Updated acceptance to "${humanOutcomeLabel(outcome, pick)}".`,
          `已将验收状态更新为「${humanOutcomeLabel(outcome, pick)}」。`,
        ),
      );
      const shouldReloadDetail =
        expandedSessionIdRef.current === sessionId || Boolean(detailsMapRef.current[sessionId]?.data);
      await Promise.all([
        shouldReloadDetail ? loadSessionDetail(sessionId, true) : Promise.resolve(),
        refreshLatestRef.current(),
      ]);
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setQuickBusySession(null);
    }
  };

  const handleDrilldown = (target: EvalDrilldownTarget) => {
    const next = resolveEvalDrilldownState(target);
    setSubView('recent');
    setFilter(next.filter);
    setModelFilter(next.modelFilter);
    setDifficultyGroup(next.difficultyGroup);
    setDifficultyTierFilter(next.difficultyTierFilter);
    setJudgeFilter(next.judgeFilter);
    setJudgeCrossFamilyOnly(next.judgeCrossFamilyOnly);
    setProjectFilter(next.projectFilter);
    setExpandedSessionId(null);
  };

  const clearSecondaryFilters = () => {
    setModelFilter('');
    setDifficultyGroup('all');
    setDifficultyTierFilter('');
    setJudgeFilter('');
    setJudgeCrossFamilyOnly(false);
    setProjectFilter('');
  };

  const counts = summaryRes?.counts ?? {
    evaluated: leaderboard?.totalEvaluatedSessions ?? 0,
    reviewed: 0,
    pendingOutcome: 0,
    pendingFindings: 0,
    sessionsWithPendingFindings: 0,
  };

  const hasSecondaryFilter = Boolean(
    modelFilter ||
      judgeFilter ||
      projectFilter ||
      difficultyTierFilter ||
      difficultyGroup !== 'all',
  );

  const availableModels = useMemo(() => {
    const set = new Set<string>();
    for (const r of leaderboard?.routineBoard ?? []) set.add(r.modelId);
    for (const r of leaderboard?.hardBoard ?? []) set.add(r.modelId);
    for (const it of items) {
      const m = it.modelId || it.harness;
      if (m) set.add(m);
    }
    if (modelFilter) set.add(modelFilter);
    return [...set].sort();
  }, [leaderboard, items, modelFilter]);

  const availableProjects = useMemo(() => {
    const set = new Set<string>();
    for (const b of leaderboard?.memoryContrast ?? []) set.add(b.projectKey);
    for (const it of items) {
      if (it.projectKey) set.add(it.projectKey);
    }
    if (projectFilter) set.add(projectFilter);
    return [...set].sort();
  }, [leaderboard, items, projectFilter]);

  return (
    <div className="evo-panel-stack eval-hub">
      {/* 1. Eval Hero 3-Cell Summary */}
      <section className="eval-hero-grid" aria-label={pick('Evaluation Overview', '评测概览')}>
        <article className="eval-hero-cell">
          <span className="eval-hero-label">{pick('Evaluated Sessions', '已评测')}</span>
          <strong className="mono eval-hero-value">
            {counts.evaluated}
            <span className="eval-hero-unit">{pick(' sessions', ' 场')}</span>
          </strong>
          <div className="eval-hero-foot">
            <span className="muted">
              {pick(
                `${counts.reviewed} reviewed by judges`,
                `其中 ${counts.reviewed} 场已完成评审`,
              )}
            </span>
          </div>
        </article>

        <article className="eval-hero-cell">
          <span className="eval-hero-label">{pick('Awaiting Acceptance', '待验收')}</span>
          <strong className="mono eval-hero-value">
            {counts.pendingOutcome}
            <span className="eval-hero-unit">{pick(' sessions', ' 场')}</span>
          </strong>
          <div className="eval-hero-foot">
            {counts.pendingOutcome > 0 ? (
              <button
                type="button"
                className="eval-link-btn"
                onClick={() => {
                  setSubView('recent');
                  setFilter('pending_outcome');
                  clearSecondaryFilters();
                }}
              >
                {pick('Review & accept →', '去验收 →')}
              </button>
            ) : (
              <span className="muted">{pick('All caught up', '已全部完成验收')}</span>
            )}
          </div>
        </article>

        <article className="eval-hero-cell">
          <span className="eval-hero-label">
            {pick('Judge Opinions to Review', '待判断的评委意见')}
          </span>
          <strong className="mono eval-hero-value">
            {counts.pendingFindings}
            <span className="eval-hero-unit">{pick(' items', ' 条')}</span>
          </strong>
          <div className="eval-hero-foot">
            {counts.pendingFindings > 0 ? (
              <button
                type="button"
                className="eval-link-btn"
                onClick={() => {
                  setSubView('recent');
                  setFilter('pending_findings');
                  clearSecondaryFilters();
                }}
              >
                {pick('Review issues →', '查看问题 →')}
              </button>
            ) : (
              <button
                type="button"
                className="eval-link-btn"
                onClick={() => setSubView('models')}
              >
                {pick('View model comparison →', '查看模型对比 →')}
              </button>
            )}
          </div>
        </article>
      </section>

      {/* 2. Sub-View Segmented Control + Configured Judges Info */}
      <div className="eval-subnav-bar">
        <div
          className="segmented-control"
          role="tablist"
          aria-label={pick('Evaluation views', '评测子视图')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'recent'}
            className={subView === 'recent' ? 'segment-active' : ''}
            onClick={() => setSubView('recent')}
          >
            {pick('Recent Reviews', '最近评审')}{' '}
            <span className="mono">({counts.reviewed})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'models'}
            className={subView === 'models' ? 'segment-active' : ''}
            onClick={() => setSubView('models')}
          >
            {pick('Model Comparison', '模型对比')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'memory'}
            className={subView === 'memory' ? 'segment-active' : ''}
            onClick={() => setSubView('memory')}
          >
            {pick('Memory Impact', '记忆效果')}
          </button>
        </div>

        <div className="eval-judge-pool-note">
          {!evalEnabled ? (
            <span className="muted">
              {pick('Auto review is disabled', '自动评审已关闭')}
            </span>
          ) : configuredJudges.length > 0 ? (
            <span
              className="muted"
              title={pick(
                'Each session rotates up to 2 cross-family judges automatically.',
                '每场自动避开选手同家族，轮转抽取最多 2 位跨家族评委参评。',
              )}
            >
              {pick('Configured judges', '已配置评委')}：
              <span className="mono">{configuredJudges.map((j) => j.model).join(' · ')}</span>
              {configuredJudges.length > 2
                ? pick(' (2 rotated per session)', '（每场轮转 2 位）')
                : ''}
            </span>
          ) : null}
          {localLaunchEnabled ? (
            <button
              type="button"
              className="eval-link-btn"
              onClick={() => onNavigate('/system')}
            >
              {pick('Settings', '评委设置')}
            </button>
          ) : null}
        </div>
      </div>

      {/* ==================== SUB-VIEW 1: Recent Blind Reviews ==================== */}
      {subView === 'recent' ? (
        <section className="evo-card eval-recent-card" aria-label={pick('Recent Reviews', '最近评审')}>
          <div className="eval-filter-bar">
            <div className="experience-project-bar" role="group" aria-label={pick('Session filter', '会话筛选')}>
              {(
                [
                  { id: 'reviewed' as const, label: pick('Reviewed', '已评审'), n: counts.reviewed },
                  {
                    id: 'pending_findings' as const,
                    label: pick('Needs Judgment', '待判断'),
                    n: counts.sessionsWithPendingFindings,
                  },
                  {
                    id: 'pending_outcome' as const,
                    label: pick('Awaiting Acceptance', '待验收'),
                    n: counts.pendingOutcome,
                  },
                  { id: 'all' as const, label: pick('All Evaluated', '全部评测'), n: counts.evaluated },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  className={`experience-pill${filter === pill.id ? ' is-active' : ''}`}
                  onClick={() => {
                    setFilter(pill.id);
                    setExpandedSessionId(null);
                  }}
                >
                  {pill.label} <span className="mono muted">{pill.n}</span>
                </button>
              ))}
            </div>

            <details className="eval-filter-popover">
              <summary className="btn btn-quiet">
                {pick('Filter', '筛选')}
                {hasSecondaryFilter ? ' ●' : ''}
              </summary>
              <div className="eval-filter-menu">
                <label>
                  <span>{pick('Model', '执行模型')}</span>
                  <select
                    value={modelFilter}
                    onChange={(e) => setModelFilter(e.target.value)}
                  >
                    <option value="">{pick('All models', '全部模型')}</option>
                    {availableModels.map((m) => (
                      <option key={m} value={m}>
                        {m === 'mcp-client' ? pick('Unknown model (MCP)', '未知模型（MCP）') : m}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{pick('Difficulty', '任务难度')}</span>
                  <select
                    value={difficultyGroup}
                    onChange={(e) => {
                      setDifficultyGroup(e.target.value as EvalSessionSummaryDifficultyGroup);
                      setDifficultyTierFilter('');
                    }}
                  >
                    <option value="all">{pick('All levels', '全部难度')}</option>
                    <option value="routine">{pick('Routine (L1–L2)', '日常任务')}</option>
                    <option value="hard">{pick('Complex (L3–L4)', '高难任务')}</option>
                  </select>
                </label>
                <label>
                  <span>{pick('Project', '所属项目')}</span>
                  <select
                    value={projectFilter}
                    onChange={(e) => setProjectFilter(e.target.value)}
                  >
                    <option value="">{pick('All projects', '全部项目')}</option>
                    {availableProjects.map((p) => (
                      <option key={p} value={p}>
                        {repoShortName(p)}
                      </option>
                    ))}
                  </select>
                </label>
                {hasSecondaryFilter ? (
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={clearSecondaryFilters}
                  >
                    {pick('Reset filters', '清空筛选')}
                  </button>
                ) : null}
              </div>
            </details>
          </div>

          {hasSecondaryFilter ? (
            <div className="eval-active-chips">
              {modelFilter ? (
                <button
                  type="button"
                  className="eval-chip-btn is-active"
                  onClick={() => setModelFilter('')}
                >
                  {pick('Model', '模型')}: {modelFilter} ✕
                </button>
              ) : null}
              {difficultyTierFilter ? (
                <button
                  type="button"
                  className="eval-chip-btn is-active"
                  onClick={() => {
                    setDifficultyTierFilter('');
                    setDifficultyGroup('all');
                  }}
                >
                  {pick('Tier', '难度')}: {difficultyTierFilter} ✕
                </button>
              ) : difficultyGroup !== 'all' ? (
                <button
                  type="button"
                  className="eval-chip-btn is-active"
                  onClick={() => setDifficultyGroup('all')}
                >
                  {difficultyGroup === 'hard'
                    ? pick('Complex tasks', '高难任务')
                    : pick('Routine tasks', '日常任务')}{' '}
                  ✕
                </button>
              ) : null}
              {judgeFilter ? (
                <button
                  type="button"
                  className="eval-chip-btn is-active"
                  onClick={() => {
                    setJudgeFilter('');
                    setJudgeCrossFamilyOnly(false);
                  }}
                >
                  {pick('Judge', '评委')}: {judgeFilter} ✕
                </button>
              ) : null}
              {projectFilter ? (
                <button
                  type="button"
                  className="eval-chip-btn is-active"
                  onClick={() => setProjectFilter('')}
                >
                  {pick('Project', '项目')}: {repoShortName(projectFilter)} ✕
                </button>
              ) : null}
            </div>
          ) : null}

          {listError ? (
            <div className="eval-error-state">
              <span>
                {pick('Failed to load evaluation list:', '加载评测列表失败：')} {listError}
              </span>
              <button
                type="button"
                className="btn"
                onClick={() => void loadSummaries({ append: false, offset: 0 })}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : listLoading && items.length === 0 ? (
            <p className="muted" style={{ padding: '16px 0' }}>
              {t('app.loading')}
            </p>
          ) : items.length === 0 ? (
            <div className="eval-empty-inline">
              <p className="muted">
                {filter === 'reviewed'
                  ? pick(
                      'No reviewed sessions in this window yet.',
                      '当前窗口内暂无已完成的评审记录。',
                    )
                  : filter === 'pending_findings'
                    ? pick(
                        'All judge opinions have been reviewed.',
                        '当前没有待判断的评委意见。',
                      )
                    : filter === 'pending_outcome'
                      ? pick('All sessions have been accepted or triaged.', '当前没有待验收的会话。')
                      : pick('No evaluated sessions match the current filters.', '当前筛选条件下暂无评测会话。')}
              </p>
              {filter !== 'all' && counts.evaluated > 0 ? (
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => {
                    setFilter('all');
                    clearSecondaryFilters();
                  }}
                >
                  {pick(`View all ${counts.evaluated} evaluated sessions`, `查看全部 ${counts.evaluated} 场评测`)}
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <div className="eval-session-list">
                <div className="eval-session-list-head">
                  <span>{pick('Task & Execution Model', '任务 / 执行模型')}</span>
                  <span className="eval-col-score-head">{pick('Score', '综合评分')}</span>
                  <span>{pick('Judge Opinions', '评委意见')}</span>
                  <span>{pick('Acceptance', '验收')}</span>
                </div>

                {items.map((row) => {
                  const isExpanded = expandedSessionId === row.sessionId;
                  const detailState = detailsMap[row.sessionId];
                  const effectiveModel = formatModelDisplayName(row.modelId, row.harness, pick);
                  const displayTitle = formatSessionDisplayTitle(row.title, pick);
                  const isPendingOutcome = (row.humanOutcome ?? 'pending') === 'pending';
                  const overall = computeOverallEvalScore(row.dimensions);
                  const dimTooltip = DIMS.map((d) => {
                    const s = row.dimensions[d].score;
                    return `${shortDimLabel(d, pick)} ${s !== null ? `${s}★` : '—'}`;
                  }).join(' · ');

                  return (
                    <div
                      key={row.sessionId}
                      className={`eval-session-row-wrap${isExpanded ? ' is-expanded' : ''}`}
                    >
                      <div className="eval-session-row">
                        <button
                          type="button"
                          className="eval-session-main-btn"
                          aria-expanded={isExpanded}
                          onClick={() => handleToggleExpand(row.sessionId)}
                        >
                          <div className="eval-session-title-line">
                            <span className="eval-row-caret muted">{isExpanded ? '▾' : '▸'}</span>
                            <strong className="eval-session-title">{displayTitle}</strong>
                          </div>
                          <div className="eval-session-subline">
                            <span className="mono">{effectiveModel}</span>
                            <span className="badge">
                              {difficultyGroupLabel(row.difficultyTier, pick)}
                            </span>
                            {row.projectKey ? (
                              <span className="muted">{repoShortName(row.projectKey)}</span>
                            ) : null}
                            <span className="muted" title={row.evaluatedAt}>
                              {formatTime(row.evaluatedAt)}
                            </span>
                          </div>
                        </button>

                        <div
                          className="eval-col-score mono"
                          title={dimTooltip}
                          onClick={() => handleToggleExpand(row.sessionId)}
                        >
                          <span className={`eval-mini-star is-${overall.tone}`}>
                            {overall.avg !== null ? overall.label : pick('Unreviewed', '未评审')}
                          </span>
                        </div>

                        <div className="eval-col-opinions">
                          {row.reviewCount === 0 ? (
                            <span className="muted">{pick('Not reviewed', '尚未评审')}</span>
                          ) : row.pendingFindingCount > 0 ? (
                            <button
                              type="button"
                              className="eval-link-btn"
                              onClick={() => handleToggleExpand(row.sessionId)}
                            >
                              {pick(
                                `${row.pendingFindingCount} to judge`,
                                `${row.pendingFindingCount} 条待判断`,
                              )}
                            </button>
                          ) : row.findingCount > 0 ? (
                            <span className="muted">
                              {pick(`${row.findingCount} judged`, `${row.findingCount} 条已处理`)}
                            </span>
                          ) : (
                            <span className="muted">{pick('No issues', '未发现问题')}</span>
                          )}
                        </div>

                        <div className="eval-col-outcome">
                          {localLaunchEnabled && row.canMarkOutcome && isPendingOutcome && !isExpanded ? (
                            <div className="eval-inline-outcome">
                              <button
                                type="button"
                                className="eval-chip-btn"
                                disabled={quickBusySession === row.sessionId}
                                onClick={() => void handleQuickOutcome(row.sessionId, 'accepted')}
                              >
                                {pick('Pass', '通过')}
                              </button>
                              <button
                                type="button"
                                className="eval-chip-btn"
                                disabled={quickBusySession === row.sessionId}
                                onClick={() => void handleQuickOutcome(row.sessionId, 'reworked')}
                              >
                                {pick('Rework', '返工')}
                              </button>
                            </div>
                          ) : (
                            <span
                              className={`eval-outcome-pill is-${row.humanOutcome ?? 'pending'}`}
                            >
                              {row.canMarkOutcome
                                ? humanOutcomeLabel(row.humanOutcome, pick)
                                : pick('No record', '暂缺验收记录')}
                            </span>
                          )}
                        </div>
                      </div>

                      {isExpanded ? (
                        <div className="eval-session-expand-body">
                          {detailState?.loading && !detailState?.data ? (
                            <p className="muted" style={{ margin: 0 }}>
                              {pick('Loading review details…', '正在加载评审详情…')}
                            </p>
                          ) : detailState?.error && !detailState?.data ? (
                            <div className="eval-error-state">
                              <span>{detailState.error}</span>
                              <button
                                type="button"
                                className="btn btn-quiet"
                                onClick={() => void loadSessionDetail(row.sessionId, true)}
                              >
                                {t('common.retry')}
                              </button>
                            </div>
                          ) : detailState?.data ? (
                            <SessionEvalCard
                              sessionId={row.sessionId}
                              detail={detailState.data}
                              canMarkOutcome={row.canMarkOutcome}
                              localLaunchEnabled={localLaunchEnabled}
                              localizing={Boolean(detailState.localizing)}
                              onDetailUpdated={(next) => {
                                setDetailsMap((prev) => ({
                                  ...prev,
                                  [row.sessionId]: { data: next, localizing: false },
                                }));
                                void refreshLatestRef.current();
                              }}
                              onNavigate={onNavigate}
                              onNotice={onNotice}
                            />
                          ) : (
                            <p className="muted" style={{ margin: 0 }}>
                              {pick('Evaluation detail unavailable.', '暂无详细评测记录。')}
                            </p>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {summaryRes && items.length < summaryRes.total ? (
                <div className="eval-load-more-row">
                  <button
                    type="button"
                    className="btn"
                    disabled={loadingMore}
                    onClick={() => void loadSummaries({ append: true, offset: items.length })}
                  >
                    {loadingMore
                      ? t('app.loading')
                      : pick(
                          `Load more (${items.length}/${summaryRes.total})`,
                          `加载更多（已显示 ${items.length}/${summaryRes.total}）`,
                        )}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : null}

      {/* ==================== SUB-VIEW 2: Model Comparison ==================== */}
      {subView === 'models' ? (
        <EvalModelComparison
          leaderboard={leaderboard}
          configuredJudges={configuredJudges}
          windowDays={windowDays}
          onDrilldown={handleDrilldown}
          onOpenSettings={() => onNavigate('/system')}
        />
      ) : null}

      {/* ==================== SUB-VIEW 3: Memory Impact & Governance ==================== */}
      {subView === 'memory' ? (
        <EvalMemoryPanel
          leaderboard={leaderboard}
          experience={experience}
          localLaunchEnabled={localLaunchEnabled}
          onRetireRule={onRetireRule}
          onNavigateSettings={() => onNavigate('/system')}
          onDrilldown={handleDrilldown}
          onNotice={onNotice}
        />
      ) : null}
    </div>
  );
}
