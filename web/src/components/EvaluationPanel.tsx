import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  describeError,
  getEvalLeaderboardApi,
  getSessionEvalApi,
  getSystemEvalApi,
  listEvalSessionSummariesApi,
  type EvalDifficultyTier,
  type EvalJudgeConfig,
  type EvalLeaderboardSummary,
  type EvalSessionSummary,
  type EvalSessionSummaryDifficultyGroup,
  type EvalSessionSummaryFilter,
  type EvalSessionSummaryResponse,
  type ExperienceResponse,
  type Rule,
  type SessionEvalDetail,
} from '../api';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { EvalMemoryPanel } from './EvalMemoryPanel';
import { EvalModelComparison, type EvalDrilldownTarget } from './EvalModelComparison';
import {
  computeOverallEvalScore,
  describeSessionCheckupVerdict,
  formatModelDisplayName,
  formatSessionDisplayTitle,
  SessionEvalCard,
} from './SessionEvalCard';

type EvalSubView = 'recent' | 'models' | 'memory';

const PAGE_SIZE = 10;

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
  const [filter, setFilter] = useState<EvalSessionSummaryFilter>('issues');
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

  const [configuredJudges, setConfiguredJudges] = useState<EvalJudgeConfig[]>([]);
  const [evalEnabled, setEvalEnabled] = useState<boolean>(true);
  const [autoEscalateEnabled, setAutoEscalateEnabled] = useState<boolean>(true);
  const [autoEscalateLimit, setAutoEscalateLimit] = useState<number>(2);

  const didInitialAutoExpand = useRef(false);
  const didAutoFallbackEmpty = useRef(false);
  const summaryReqGuardRef = useRef(createSummaryRequestGuard());
  const loadedCountRef = useRef(PAGE_SIZE);
  const expandedSessionIdRef = useRef<string | null>(null);
  const activeWindowDaysRef = useRef<7 | 30>(windowDays);
  const prevRefreshSignalRef = useRef<number | undefined>(refreshSignal);

  loadedCountRef.current = Math.max(PAGE_SIZE, items.length);
  expandedSessionIdRef.current = expandedSessionId;
  activeWindowDaysRef.current = windowDays;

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

        // Cold-start friendliness: if default "issues" view is clean (0 issues),
        // fall back cleanly to "reviewed", or "all" if no reviews yet.
        if (
          !opts.append &&
          !didAutoFallbackEmpty.current &&
          activeFilter === 'issues' &&
          res.evals.length === 0 &&
          !modelFilter &&
          !judgeFilter &&
          !projectFilter &&
          !difficultyTierFilter &&
          difficultyGroup === 'all'
        ) {
          didAutoFallbackEmpty.current = true;
          if (res.counts.reviewed > 0) {
            setFilter('reviewed');
            return;
          }
          if (res.counts.evaluated > 0) {
            setFilter('all');
            return;
          }
        }

        if (opts.append) {
          setItems((prev) => {
            const seen = new Set(prev.map((p) => p.sessionId));
            return [...prev, ...res.evals.filter((e) => !seen.has(e.sessionId))];
          });
        } else {
          setItems(res.evals);
          if (!didInitialAutoExpand.current && res.evals.length > 0 && activeFilter === 'issues') {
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
        setAutoEscalateEnabled(res.eval.autoEscalateMustFix !== false);
        setAutoEscalateLimit(
          typeof res.eval.autoEscalateDailyLimit === 'number' ? res.eval.autoEscalateDailyLimit : 2,
        );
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

  const health = summaryRes?.health ?? {
    sessionsWithIssues: counts.sessionsWithPendingFindings,
    activeFindings: counts.pendingFindings,
    mustFixFindings: 0,
    escalatedSessions: 0,
    escalatedBugs: 0,
  };

  const isLegacyFilter = filter === 'pending_findings' || filter === 'pending_outcome';

  const hasSecondaryFilter = Boolean(
    modelFilter ||
      judgeFilter ||
      projectFilter ||
      difficultyTierFilter ||
      difficultyGroup !== 'all' ||
      isLegacyFilter,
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
      {/* 1. Plain Purpose Banner — explains what this page does in 1 line */}
      <section className="eval-purpose-bar" aria-label={pick('AI Code Checkup', 'AI 代码体检说明')}>
        <div className="eval-purpose-copy">
          <strong>{pick('AI Code Checkup', 'AI 代码体检中心')}</strong>
          <p className="muted">
            {pick(
              'Cross-family models silently inspect your AI coding sessions in the background. High-confidence blockers auto-promote to Bugs for verification & fixing; clean sessions stay out of your way.',
              '后台自动用跨家族模型体检你的 AI 编码会话；发现高危隐患自动转 Bug 核实修复，其余静默归档，无需逐条人工打卡。',
            )}
          </p>
        </div>

        <div className="eval-purpose-status">
          {!evalEnabled ? (
            <span className="eval-status-dot is-off">
              {pick('Auto checkup paused', '自动体检已暂停')}
            </span>
          ) : autoEscalateEnabled && autoEscalateLimit > 0 ? (
            <span className="eval-status-dot is-on">
              {pick(
                `Auto-Bug ON (up to ${autoEscalateLimit}/day)`,
                `高危自动转 Bug 已开启（每日上限 ${autoEscalateLimit} 单）`,
              )}
            </span>
          ) : (
            <span className="eval-status-dot is-muted">
              {pick('Auto-Bug OFF (manual promote only)', '高危自动转 Bug 已关闭')}
            </span>
          )}
          {localLaunchEnabled ? (
            <button
              type="button"
              className="eval-link-btn"
              onClick={() => onNavigate('/system')}
            >
              {pick('Adjust rules →', '调整规则 →')}
            </button>
          ) : null}
        </div>
      </section>

      {/* 2. 3-Card Patrol Summary (What the system did for you, NOT homework for you) */}
      <section className="eval-hero-grid" aria-label={pick('Checkup Overview', '体检战报')}>
        <article className="eval-hero-cell">
          <span className="eval-hero-label">
            {pick(`Sessions Checked (${windowDays}d)`, `近 ${windowDays} 天自动巡检`)}
          </span>
          <strong className="mono eval-hero-value">
            {counts.evaluated}
            <span className="eval-hero-unit">{pick(' sessions', ' 场')}</span>
          </strong>
          <div className="eval-hero-foot">
            <span className="muted">
              {pick(
                `${counts.reviewed} deeply inspected by cross-family judges`,
                `其中 ${counts.reviewed} 场已完成跨家族深度体检`,
              )}
            </span>
          </div>
        </article>

        <article className={`eval-hero-cell${health.escalatedBugs > 0 ? ' is-accent' : ''}`}>
          <span className="eval-hero-label">
            {pick('Auto / Promoted to Bug', '已转 Bug 跟踪修复')}
          </span>
          <strong className="mono eval-hero-value">
            {health.escalatedBugs}
            <span className="eval-hero-unit">{pick(' bugs', ' 单')}</span>
          </strong>
          <div className="eval-hero-foot">
            {health.escalatedSessions > 0 ? (
              <button
                type="button"
                className="eval-link-btn"
                onClick={() => {
                  setSubView('recent');
                  setFilter('escalated');
                  clearSecondaryFilters();
                }}
              >
                {pick(
                  `View ${health.escalatedSessions} session(s) →`,
                  `查看 ${health.escalatedSessions} 场已转单会话 →`,
                )}
              </button>
            ) : (
              <span className="muted">
                {pick('No blocking bugs promoted yet', '暂无需派单的阻塞隐患')}
              </span>
            )}
          </div>
        </article>

        <article className={`eval-hero-cell${health.mustFixFindings > 0 ? ' is-danger' : ''}`}>
          <span className="eval-hero-label">
            {pick('Active Issues Spotted', '检出有效隐患')}
          </span>
          <strong className="mono eval-hero-value">
            {health.activeFindings}
            <span className="eval-hero-unit">{pick(' items', ' 条')}</span>
          </strong>
          <div className="eval-hero-foot">
            {health.mustFixFindings > 0 ? (
              <button
                type="button"
                className="eval-link-btn is-danger"
                onClick={() => {
                  setSubView('recent');
                  setFilter('issues');
                  clearSecondaryFilters();
                }}
              >
                {pick(
                  `${health.mustFixFindings} critical · Inspect →`,
                  `含 ${health.mustFixFindings} 条高危 · 立即查看 →`,
                )}
              </button>
            ) : health.sessionsWithIssues > 0 ? (
              <button
                type="button"
                className="eval-link-btn"
                onClick={() => {
                  setSubView('recent');
                  setFilter('issues');
                  clearSecondaryFilters();
                }}
              >
                {pick(
                  `Across ${health.sessionsWithIssues} session(s) →`,
                  `涉及 ${health.sessionsWithIssues} 场会话 · 查看 →`,
                )}
              </button>
            ) : (
              <span className="muted">
                {pick('All checked code looks clean', '近期体检未发现有效隐患')}
              </span>
            )}
          </div>
        </article>
      </section>

      {/* 3. Sub-View Segmented Control + Active Judge Pool */}
      <div className="eval-subnav-bar">
        <div
          className="segmented-control"
          role="tablist"
          aria-label={pick('Checkup views', '体检子视图')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'recent'}
            className={subView === 'recent' ? 'segment-active' : ''}
            onClick={() => setSubView('recent')}
          >
            {pick('Code Checkup', '代码体检')}{' '}
            <span className="mono">
              ({health.sessionsWithIssues > 0
                ? pick(`${health.sessionsWithIssues} flagged`, `${health.sessionsWithIssues} 场有隐患`)
                : counts.reviewed})
            </span>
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
          {configuredJudges.length > 0 ? (
            <span
              className="muted"
              title={pick(
                'Each session automatically rotates up to 2 cross-family judges.',
                '每场自动避开写代码的同系列模型，轮转抽取最多 2 位跨家族模型独立体检。',
              )}
            >
              {pick('Checkup models', '体检评委')}：
              <span className="mono">{configuredJudges.map((j) => j.model).join(' · ')}</span>
            </span>
          ) : null}
        </div>
      </div>

      {/* ==================== SUB-VIEW 1: Code Checkup List ==================== */}
      {subView === 'recent' ? (
        <section className="evo-card eval-recent-card" aria-label={pick('Code Checkup', '代码体检记录')}>
          <div className="eval-filter-bar">
            <div className="experience-project-bar" role="group" aria-label={pick('Filter checkups', '体检筛选')}>
              {(
                [
                  {
                    id: 'issues' as const,
                    label: pick('Issues Found', '有隐患'),
                    n: health.sessionsWithIssues,
                  },
                  {
                    id: 'escalated' as const,
                    label: pick('Promoted to Bug', '已转 Bug'),
                    n: health.escalatedSessions,
                  },
                  {
                    id: 'reviewed' as const,
                    label: pick('All Checked', '全部已体检'),
                    n: counts.reviewed,
                  },
                  {
                    id: 'all' as const,
                    label: pick('All Sessions', '全部会话'),
                    n: counts.evaluated,
                  },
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
                {pick('More filters', '更多筛选')}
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
                  <span>{pick('Task Scope', '任务复杂度')}</span>
                  <select
                    value={difficultyGroup}
                    onChange={(e) => {
                      setDifficultyGroup(e.target.value as EvalSessionSummaryDifficultyGroup);
                      setDifficultyTierFilter('');
                    }}
                  >
                    <option value="all">{pick('All levels', '全部复杂度')}</option>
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
                    onClick={() => {
                      clearSecondaryFilters();
                      if (isLegacyFilter) setFilter('issues');
                    }}
                  >
                    {pick('Reset filters', '清空筛选')}
                  </button>
                ) : null}
              </div>
            </details>
          </div>

          {hasSecondaryFilter ? (
            <div className="eval-active-chips">
              {filter === 'pending_outcome' ? (
                <button
                  type="button"
                  className="eval-chip-btn is-active"
                  onClick={() => setFilter('all')}
                >
                  {pick('Status: Observing', '状态：观察中')} ✕
                </button>
              ) : null}
              {filter === 'pending_findings' ? (
                <button
                  type="button"
                  className="eval-chip-btn is-active"
                  onClick={() => setFilter('issues')}
                >
                  {pick('Status: Unreviewed issues', '状态：未处理意见')} ✕
                </button>
              ) : null}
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
                  {pick('Tier', '复杂度')}: {difficultyTierFilter} ✕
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
                  {pick('Judge', '体检模型')}: {judgeFilter} ✕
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
                {pick('Failed to load checkup list:', '加载体检记录失败：')} {listError}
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
                {filter === 'issues'
                  ? pick(
                      'No active code issues spotted in this window — everything checked passed cleanly.',
                      '当前窗口内没有检出未处理的代码隐患，已体检的会话均正常通过。',
                    )
                  : filter === 'escalated'
                    ? pick(
                        'No checkup issues have been promoted to Bugs in this window yet.',
                        '当前窗口内暂无转为真实 Bug 的体检隐患。',
                      )
                    : filter === 'reviewed'
                      ? pick(
                          'No deeply checked sessions in this window yet.',
                          '当前窗口内暂无已完成深度体检的记录。',
                        )
                      : pick(
                          'No sessions match the current filters.',
                          '当前筛选条件下暂无会话记录。',
                        )}
              </p>
              {filter !== 'all' && counts.evaluated > 0 ? (
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => {
                    setFilter(filter === 'issues' && counts.reviewed > 0 ? 'reviewed' : 'all');
                    clearSecondaryFilters();
                  }}
                >
                  {filter === 'issues' && counts.reviewed > 0
                    ? pick(`View all ${counts.reviewed} checked sessions`, `查看全部 ${counts.reviewed} 场已体检记录`)
                    : pick(`View all ${counts.evaluated} sessions`, `查看全部 ${counts.evaluated} 场会话`)}
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <div className="eval-checkup-list">
                {items.map((row) => {
                  const isExpanded = expandedSessionId === row.sessionId;
                  const detailState = detailsMap[row.sessionId];
                  const effectiveModel = formatModelDisplayName(row.modelId, row.harness, pick);
                  const displayTitle = formatSessionDisplayTitle(row.title, pick);
                  const overall = computeOverallEvalScore(row.dimensions);
                  const activeFindingCount = row.activeFindingCount ?? row.findingCount;
                  const mustFixCount = row.mustFixCount ?? 0;
                  const shouldFixCount = row.shouldFixCount ?? 0;
                  const escalatedIds = row.escalatedItemIds ?? [];
                  const verdict = describeSessionCheckupVerdict(
                    {
                      reviewCount: row.reviewCount,
                      activeFindingCount,
                      mustFixCount,
                      shouldFixCount,
                      overallAvg: overall.avg,
                    },
                    pick,
                  );

                  return (
                    <div
                      key={row.sessionId}
                      className={`eval-session-row-wrap is-tone-${verdict.tone}${isExpanded ? ' is-expanded' : ''}`}
                    >
                      <div className="eval-checkup-row">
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
                          {!isExpanded && row.primarySummary ? (
                            <p className="eval-row-summary">{row.primarySummary}</p>
                          ) : null}
                          <div className="eval-session-subline">
                            {row.projectKey ? (
                              <span className="eval-row-repo">{repoShortName(row.projectKey)}</span>
                            ) : null}
                            <span className="mono muted">{effectiveModel}</span>
                            <span className="muted" title={row.evaluatedAt}>
                              {formatTime(row.evaluatedAt)}
                            </span>
                          </div>
                        </button>

                        <div className="eval-checkup-status">
                          {escalatedIds.map((itemId) => (
                            <button
                              key={itemId}
                              type="button"
                              className="eval-bug-pill"
                              onClick={() => onNavigate(`/items/${encodeURIComponent(itemId)}`)}
                            >
                              {pick(`Bug ${itemId} →`, `已转 ${itemId} →`)}
                            </button>
                          ))}
                          <button
                            type="button"
                            className={`eval-verdict-pill is-${verdict.tone}`}
                            onClick={() => handleToggleExpand(row.sessionId)}
                          >
                            {verdict.label}
                            {verdict.sublabel ? (
                              <span className="eval-verdict-sub"> · {verdict.sublabel}</span>
                            ) : null}
                          </button>
                        </div>
                      </div>

                      {isExpanded ? (
                        <div className="eval-session-expand-body">
                          {detailState?.loading && !detailState?.data ? (
                            <p className="muted" style={{ margin: 0 }}>
                              {pick('Loading checkup details…', '正在加载体检详情…')}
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
                              hideVerdictBadge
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
                              {pick('Checkup detail unavailable.', '暂无详细体检记录。')}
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
