import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  answerTuningNoteApi,
  archiveAgentSessionApi,
  cleanupWorktreeApi,
  clearDraftRootCausesApi,
  confirmRootCauseApi,
  confirmRuleApi,
  deleteDraftRootCauseApi,
  describeError,
  distillExperienceApi,
  getAutomationOverview,
  getEvalLeaderboardApi,
  getEvolutionScorecardApi,
  getExperience,
  getKnowledgeMetrics,
  getSelfHealStatusApi,
  getSessionStatusApi,
  listAgentSessionsApi,
  listAutomationSteps,
  listNegativeSamplesApi,
  listTuningNotesApi,
  listWorktreesApi,
  mergeWorktreeApi,
  openRuntimeAppApi,
  retireCandidateRulesApi,
  retireRuleApi,
  runSelfHealApi,
  stopAgentSessionApi,
  syncAgentSessionsApi,
  undoAutomationStepApi,
  updateAutomationBudget,
  updateRulePropagationApi,
  updateTuningNoteApi,
  updateWorktreePolicyApi,
  type AgentSessionRecord,
  type AutomationOverview,
  type AutomationStep,
  type AutomationStepStage,
  type AutomationStepStageFilter,
  type EvalLeaderboardSummary,
  type EvolutionScorecard,
  type ExperienceResponse,
  type KnowledgeMetrics,
  type ManagedWorktreeRecord,
  type NegativeSample,
  type Rule,
  type RulePropagation,
  type SelfHealReport,
  type SessionStatusOverview,
  type TuningNote,
  type WorktreePolicy,
} from '../api';
import { EmptyState } from '../components/EmptyState';
import { EvaluationPanel } from '../components/EvaluationPanel';
import { QuickTagBar, type QuickTagFeedback } from '../components/QuickTagBar';
import { formatTime } from '../format';
import { useI18n } from '../i18n';
import { ruleStatusLabel } from '../labels';
import type { EvolutionTab } from '../route';
import { useSpace } from '../universe/context';

function repoShortName(projectKey: string): string {
  return projectKey.split('/').pop() || projectKey;
}

function matchesProject(projectKeys: string[] | undefined, selected: string): boolean {
  if (selected === 'all') return true;
  if (selected === '__unscoped__') return !projectKeys || projectKeys.length === 0;
  return Boolean(projectKeys?.includes(selected));
}

function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const normalized = rate <= 1 && rate >= 0 ? rate * 100 : rate;
  return `${normalized.toFixed(1)}%`;
}

export interface EvolutionPageProps {
  tab: EvolutionTab;
  localLaunchEnabled?: boolean;
  onNavigate: (to: string) => void;
  onNotice?: (message: string) => void;
  initialScorecard?: EvolutionScorecard | null;
  initialExperience?: ExperienceResponse | null;
  initialSteps?: AutomationStep[];
}

export const EVOLUTION_LOG_DEBOUNCE_MS = 250;

export function createEvolutionRequestGuard() {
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

export function scheduleDebouncedEvolutionQuery(
  value: string,
  onCommit: (next: string) => void,
  delayMs = EVOLUTION_LOG_DEBOUNCE_MS,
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

export function EvolutionPage({
  tab,
  localLaunchEnabled = true,
  onNavigate,
  onNotice,
  initialScorecard = null,
  initialExperience = null,
  initialSteps = [],
}: EvolutionPageProps) {
  const { locale, t, pick } = useI18n();
  const { revision } = useSpace();
  const [days, setDays] = useState<7 | 30>(30);
  const [scorecard, setScorecard] = useState<EvolutionScorecard | null>(initialScorecard);
  const [experience, setExperience] = useState<ExperienceResponse | null>(initialExperience);
  const [overview, setOverview] = useState<AutomationOverview | null>(null);
  const [steps, setSteps] = useState<AutomationStep[]>(initialSteps);
  const [negativeSamples, setNegativeSamples] = useState<NegativeSample[]>([]);
  const [tuningNotes, setTuningNotes] = useState<TuningNote[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgeMetrics | null>(null);
  const [selfHeal, setSelfHeal] = useState<SelfHealReport | null>(null);
  const [sessionStatus, setSessionStatus] = useState<SessionStatusOverview | null>(null);
  const [agentSessions, setAgentSessions] = useState<AgentSessionRecord[]>([]);
  const [worktrees, setWorktrees] = useState<ManagedWorktreeRecord[]>([]);
  const [wtPolicy, setWtPolicy] = useState<WorktreePolicy | null>(null);
  const [leaderboard, setLeaderboard] = useState<EvalLeaderboardSummary | null>(null);

  const [loading, setLoading] = useState(
    !initialScorecard && !initialExperience && initialSteps.length === 0,
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  const [quickTag, setQuickTag] = useState<QuickTagFeedback | null>(null);

  const [selectedProject, setSelectedProject] = useState<string>('all');
  const [propagationFilter, setPropagationFilter] = useState<'all' | RulePropagation>('all');
  const [distilling, setDistilling] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [stageFilter, setStageFilter] = useState<AutomationStepStageFilter>('actionable');
  const [logQuery, setLogQuery] = useState('');
  const [debouncedLogQuery, setDebouncedLogQuery] = useState('');
  const loadAllGuardRef = useRef(createEvolutionRequestGuard());
  const stepsGuardRef = useRef(createEvolutionRequestGuard());
  const [undoingStepId, setUndoingStepId] = useState<number | null>(null);
  const [noteAnswers, setNoteAnswers] = useState<Record<number, string>>({});

  const [editingBudget, setEditingBudget] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState('');
  const [savingBudget, setSavingBudget] = useState(false);
  const [runningSelfHeal, setRunningSelfHeal] = useState(false);
  const [syncingSessions, setSyncingSessions] = useState(false);
  const [manualRefreshTick, setManualRefreshTick] = useState(0);
  const [editingWtPolicy, setEditingWtPolicy] = useState(false);
  const [policyDraft, setPolicyDraft] = useState({
    maxPerRepo: 2,
    maxGlobal: 4,
    staleDays: 3,
    autoCleanCleanFinished: true,
  });

  const stageLabels: Record<AutomationStepStage, string> = {
    fetch: pick('Fetch', '抓取'),
    analyze: pick('Analyze', '分析'),
    decide: pick('Decide', '自主决策'),
    dispatch: pick('Dispatch', '派单执行'),
    guard: pick('Guard', '预算护栏'),
    undo: pick('Undo', '人工纠偏'),
  };

  useEffect(() => {
    return scheduleDebouncedEvolutionQuery(logQuery, setDebouncedLogQuery);
  }, [logQuery]);

  const loadAll = useCallback(async () => {
    const seq = loadAllGuardRef.current.next();
    setLoading(true);
    try {
      const [sc, exp, ov, ns, tn, km, sh, ss, sess, wts, lb] = await Promise.all([
        getEvolutionScorecardApi(days).catch(() => null),
        getExperience('all').catch(() => null),
        getAutomationOverview(days === 30 ? 30 : 7).catch(() => null),
        listNegativeSamplesApi({ limit: 40 }).catch(() => ({ samples: [] })),
        listTuningNotesApi({ status: 'all', limit: 80 }).catch(() => ({ notes: [] })),
        getKnowledgeMetrics(days).catch(() => null),
        getSelfHealStatusApi().catch(() => null),
        getSessionStatusApi().catch(() => null),
        listAgentSessionsApi({ limit: 60 }).catch(() => ({ sessions: [] })),
        listWorktreesApi(false).catch(() => null),
        getEvalLeaderboardApi({ windowDays: days }).catch(() => null),
      ]);
      if (!loadAllGuardRef.current.isCurrent(seq)) return;
      if (sc) setScorecard(sc);
      if (exp) setExperience(exp);
      if (ov) setOverview(ov);
      setNegativeSamples(ns.samples);
      setTuningNotes(tn.notes);
      if (km) setKnowledge(km);
      if (sh) setSelfHeal(sh.lastReport);
      if (ss) setSessionStatus(ss);
      setAgentSessions(sess.sessions);
      if (lb) setLeaderboard(lb);
      if (wts) {
        setWorktrees(wts.worktrees);
        setWtPolicy(wts.policy);
        setPolicyDraft({
          maxPerRepo: wts.policy.maxPerRepo,
          maxGlobal: wts.policy.maxGlobal,
          staleDays: wts.policy.staleDays,
          autoCleanCleanFinished: wts.policy.autoCleanCleanFinished,
        });
      }
      setErrorText(null);
    } catch (err) {
      if (!loadAllGuardRef.current.isCurrent(seq)) return;
      setErrorText(describeError(err).text);
    } finally {
      if (loadAllGuardRef.current.isCurrent(seq)) {
        setLoading(false);
      }
    }
  }, [days]);

  const loadSteps = useCallback(async () => {
    const seq = stepsGuardRef.current.next();
    const res = await listAutomationSteps({
      days: days === 30 ? 30 : 7,
      stage: stageFilter === 'all' ? undefined : stageFilter,
      q: debouncedLogQuery.trim() || undefined,
      limit: 120,
    }).catch(() => ({ steps: [] as AutomationStep[] }));
    if (!stepsGuardRef.current.isCurrent(seq)) return;
    setSteps(res.steps);
  }, [days, stageFilter, debouncedLogQuery]);

  useEffect(() => {
    if (!initialScorecard && !initialExperience && initialSteps.length === 0) {
      void loadAll();
    }
  }, [loadAll, revision, initialScorecard, initialExperience, initialSteps.length]);

  useEffect(() => {
    if (!initialScorecard && !initialExperience && initialSteps.length === 0) {
      void loadSteps();
    }
  }, [
    loadSteps,
    days,
    stageFilter,
    debouncedLogQuery,
    manualRefreshTick,
    revision,
    initialScorecard,
    initialExperience,
    initialSteps.length,
  ]);

  useEffect(() => {
    const loadGuard = loadAllGuardRef.current;
    const stepsGuard = stepsGuardRef.current;
    return () => {
      loadGuard.invalidate();
      stepsGuard.invalidate();
    };
  }, []);

  const switchTab = (nextTab: EvolutionTab) => {
    onNavigate(nextTab === 'rules' ? '/evolution' : `/evolution?tab=${nextTab}`);
  };

  const handleDistill = async () => {
    if (distilling) return;
    setDistilling(true);
    try {
      const res = await distillExperienceApi({ limit: 25, includeOpenFixed: false });
      const activated = res.autoActivatedRules?.length ?? res.createdRules.length;
      const retired = res.autoRetiredRules?.length ?? 0;
      onNotice?.(
        pick(
          `Distilled ${res.scannedBugs} bug(s): +${res.createdRootCauses.length} root cause(s), +${activated} active rule(s)${retired > 0 ? `, retired ${retired}` : ''}`,
          `提炼完成（扫描 ${res.scannedBugs} 个 Bug）：新增根因 ${res.createdRootCauses.length} · 生效规则 ${activated}${retired > 0 ? ` · 淘汰低质候选 ${retired}` : ''}`,
        ),
      );
      await loadAll();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setDistilling(false);
    }
  };

  const handleRetireRule = async (rule: Rule) => {
    setBusyKey(`rule:${rule.id}`);
    try {
      const res = await retireRuleApi(rule.id);
      if (res.negativeSampleId) {
        setQuickTag({
          id: res.negativeSampleId,
          summary: pick(
            `Retired rule #${rule.id} with anti-resurrection tombstone`,
            `已停用规则 #${rule.id}（已写入防复活墓碑）`,
          ),
          tags:
            res.suggestedQuickTags ??
            (locale === 'zh-CN'
              ? ['规则太泛/空话', '误导改错代码', '跨项目串味', '旧代码已重构']
              : ['Rule too broad', 'Misled code edit', 'Wrong repo context', 'Obsolete code']),
        });
      } else {
        onNotice?.(
          pick(
            `Rule #${rule.id} retired with tombstone`,
            `规则 #${rule.id} 已停用并锁定防复活墓碑`,
          ),
        );
      }
      await loadAll();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmRule = async (id: number) => {
    setBusyKey(`rule:${id}`);
    try {
      await confirmRuleApi(id);
      onNotice?.(pick(`Rule #${id} activated`, `规则 #${id} 已启用`));
      await loadAll();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleRulePropagation = async (rule: Rule) => {
    const current: RulePropagation = rule.propagation === 'cross_repo' ? 'cross_repo' : 'local';
    const next: RulePropagation = current === 'cross_repo' ? 'local' : 'cross_repo';
    setBusyKey(`rule:prop:${rule.id}`);
    try {
      const res = await updateRulePropagationApi(rule.id, next);
      const updatedProp: RulePropagation = res.rule.propagation ?? next;
      setExperience((prev) =>
        prev
          ? {
              ...prev,
              rules: prev.rules.map((r) =>
                r.id === rule.id ? { ...r, propagation: updatedProp, updatedAt: res.rule.updatedAt } : r,
              ),
              candidates: prev.candidates.map((r) =>
                r.id === rule.id ? { ...r, propagation: updatedProp, updatedAt: res.rule.updatedAt } : r,
              ),
            }
          : prev,
      );
      onNotice?.(
        updatedProp === 'cross_repo'
          ? pick(
              `RULE-${rule.id} is now cross-repo and can propagate to related repos`,
              `RULE-${rule.id} 已设为跨项目，可在关联仓库触发跨仓路由时下发`,
            )
          : pick(
              `RULE-${rule.id} is now restricted to local repo only`,
              `RULE-${rule.id} 已改为仅本仓生效`,
            ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRetireAllCandidates = async () => {
    setBusyKey('batch:candidates');
    try {
      const pk =
        selectedProject !== 'all' && selectedProject !== '__unscoped__'
          ? selectedProject
          : undefined;
      const res = await retireCandidateRulesApi({ projectKey: pk });
      onNotice?.(
        pick(
          `Dismissed ${res.retiredIds.length} candidate rule(s)`,
          `已忽略 ${res.retiredIds.length} 条候选规则`,
        ),
      );
      await loadAll();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstantUndoStep = async (step: AutomationStep) => {
    if (undoingStepId !== null) return;
    setUndoingStepId(step.id);
    try {
      const res = await undoAutomationStepApi(step.id);
      const sampleId = res.negativeSampleId ?? null;
      if (sampleId) {
        setQuickTag({
          id: sampleId,
          summary: pick(
            `Undid step #${step.id} "${step.title}" and recorded negative sample`,
            `已撤销步骤 #${step.id}「${step.title}」，系统已静默记录反例`,
          ),
          tags:
            res.suggestedQuickTags ??
            (locale === 'zh-CN'
              ? ['代码尚未合并/发版', '非Bug/纯咨询', '项目路由错了', '规则太泛/空话']
              : ['Not merged/released yet', 'Question / not a bug', 'Wrong repo route', 'Rule too broad']),
        });
      } else {
        onNotice?.(pick(`Undid step #${step.id}`, `已撤销步骤 #${step.id}`));
      }
      await Promise.all([loadAll(), loadSteps()]);
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setUndoingStepId(null);
    }
  };

  const handleSaveBudget = async () => {
    const parsed = Number(budgetDraft.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      onNotice?.(
        pick(
          'Enter a non-negative integer (0 disables daily limit)',
          '请输入非负整数（0 表示不设日上限）',
        ),
      );
      return;
    }
    setSavingBudget(true);
    try {
      await updateAutomationBudget(parsed);
      setEditingBudget(false);
      onNotice?.(
        parsed === 0
          ? pick('Disabled Brain daily token cap', '已取消后台大脑日预算上限')
          : pick(
              `Brain daily token cap updated to ${fmtNum(parsed)}`,
              `后台大脑每日 Token 上限已更新为 ${fmtNum(parsed)}`,
            ),
      );
      await loadAll();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setSavingBudget(false);
    }
  };

  const handleRunSelfHeal = async () => {
    setRunningSelfHeal(true);
    try {
      const { report } = await runSelfHealApi({ allowEscalate: true });
      setSelfHeal(report);
      onNotice?.(
        pick(`Self-heal completed: ${report.summary}`, `自检自愈完成：${report.summary}`),
      );
      await loadAll();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setRunningSelfHeal(false);
    }
  };

  const handleSyncSessions = async () => {
    setSyncingSessions(true);
    try {
      const res = await syncAgentSessionsApi();
      onNotice?.(
        pick(
          `Synced sessions (drained ${res.drainedHooks} hook event(s), synced ${res.syncedCount} external session(s))`,
          `会话同步完成（消费 ${res.drainedHooks} 条钩子事件，同步 ${res.syncedCount} 条外部会话）`,
        ),
      );
      await loadAll();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setSyncingSessions(false);
    }
  };

  const handleSaveWtPolicy = async () => {
    setBusyKey('wt:policy');
    try {
      const res = await updateWorktreePolicyApi(policyDraft);
      setWtPolicy(res.policy);
      setEditingWtPolicy(false);
      onNotice?.(pick('Updated managed worktree quota policy', '已更新托管 Worktree 配额策略'));
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const projectOptions = useMemo(() => {
    if (!experience) return [] as Array<{ key: string; label: string; count: number }>;
    const counts = new Map<string, number>();
    const allKnown = new Set<string>();
    for (const r of [...experience.rules, ...experience.candidates]) {
      const pks = r.projectKeys ?? (r.projectKey ? [r.projectKey] : []);
      for (const pk of pks) {
        allKnown.add(pk);
        if (r.status === 'active') counts.set(pk, (counts.get(pk) ?? 0) + 1);
      }
    }
    return [...allKnown]
      .map((key) => ({ key, label: repoShortName(key), count: counts.get(key) ?? 0 }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [experience]);

  if (errorText && !scorecard && !experience && !overview) {
    return (
      <div className="page">
        <EmptyState
          kind="remote-unknown"
          title={pick('Unable to load evolution data', '读不到自演进数据')}
          hint={errorText}
          actionLabel={t('common.retry')}
          onAction={() => void loadAll()}
        />
      </div>
    );
  }

  const projectActiveRules = (experience?.rules ?? []).filter(
    (r) =>
      r.status === 'active' &&
      matchesProject(r.projectKeys ?? (r.projectKey ? [r.projectKey] : []), selectedProject),
  );
  const crossRepoActiveCount = projectActiveRules.filter(
    (r) => r.propagation === 'cross_repo',
  ).length;
  const localActiveCount = projectActiveRules.length - crossRepoActiveCount;
  const matchesPropagation = (rule: Rule): boolean => {
    if (propagationFilter === 'all') return true;
    return (rule.propagation ?? 'local') === propagationFilter;
  };
  const activeRules = projectActiveRules.filter(matchesPropagation);
  const candidateRules = (experience?.candidates ?? []).filter(
    (r) =>
      matchesProject(r.projectKeys ?? (r.projectKey ? [r.projectKey] : []), selectedProject) &&
      matchesPropagation(r),
  );
  const retiredRules = (experience?.rules ?? []).filter(
    (r) =>
      r.status !== 'active' &&
      r.status !== 'candidate' &&
      matchesProject(r.projectKeys ?? (r.projectKey ? [r.projectKey] : []), selectedProject),
  );
  const rootCauses = (experience?.rootCauses ?? []).filter((rc) =>
    matchesProject(rc.projectKeys, selectedProject),
  );

  const brainUsedToday = overview?.dualTokens.brain.todayUsed ?? overview?.todayTokensUsed ?? 0;
  const brainLimit = overview?.dualTokens.brain.dailyLimit ?? overview?.dailyTokenLimit ?? 2_000_000;
  const agentUsedToday = overview?.dualTokens.agentRuntime.todayUsed ?? 0;
  const agentLimit =
    overview?.dualTokens.agentRuntime.dailyAutoLimit ?? overview?.dailyAgentTokenLimit ?? 10_000_000;

  return (
    <div className="page evolution-page">
      <header className="wb-header">
        <div className="wb-header-copy">
          <span className="eyebrow">SELF-EVOLUTION ENGINE</span>
          <h1>{t('evolution.title')}</h1>
        </div>
        <div className="wb-header-controls">
          <div
            className="segmented-control"
            role="group"
            aria-label={pick('Evaluation window', '统计窗口')}
          >
            {([7, 30] as const).map((w) => (
              <button
                key={w}
                type="button"
                className={days === w ? 'segment-active' : ''}
                aria-pressed={days === w}
                onClick={() => setDays(w)}
              >
                {pick(`${w}d`, `近 ${w} 天`)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn"
            disabled={loading}
            onClick={() => {
              setManualRefreshTick((n) => n + 1);
              void loadAll();
            }}
          >
            {loading ? t('app.loading') : t('app.refresh')}
          </button>
        </div>
      </header>

      <QuickTagBar
        feedback={quickTag}
        onDismiss={() => setQuickTag(null)}
        onNotice={onNotice}
      />

      {scorecard ? (
        tab === 'eval' ? (
          <details className="evo-collapse-panel eval-global-scorecard-fold">
            <summary>{pick('View Global Self-Evolution Overview', '查看全局演进概览')}</summary>
            <section className="evo-scorecard-grid" aria-label={t('evolution.scorecard')} style={{ marginTop: 10 }}>
              <article className="evo-score-cell">
                <span className="evo-score-label">
                  {pick('Inbox Triage Precision', '收件箱分诊精度')}
                </span>
                <strong className="mono">{fmtPct(scorecard.triage.precisionRate)}</strong>
                <span className="muted mono">
                  {pick(
                    `Decided ${scorecard.triage.decided} · Overridden ${scorecard.triage.overriddenOrUndone}`,
                    `决策 ${scorecard.triage.decided} · 人工改判 ${scorecard.triage.overriddenOrUndone}`,
                  )}
                </span>
              </article>
              <article className="evo-score-cell">
                <span className="evo-score-label">
                  {pick('Lifecycle Precision', '状态流转精度')}
                </span>
                <strong className="mono">{fmtPct(scorecard.lifecycle.precisionRate)}</strong>
                <span className="muted mono">
                  {pick(
                    `Moved ${scorecard.lifecycle.autoMoved} · Undone ${scorecard.lifecycle.misjudgedOrUndone} · Bounces ${scorecard.lifecycle.businessReworkBounces}`,
                    `推进 ${scorecard.lifecycle.autoMoved} · 误判 ${scorecard.lifecycle.misjudgedOrUndone} · 打回 ${scorecard.lifecycle.businessReworkBounces}`,
                  )}
                </span>
              </article>
              <article className="evo-score-cell">
                <span className="evo-score-label">{t('evolution.rules')}</span>
                <strong className="mono">
                  {scorecard.rules.activeCount} {pick('active', '条生效')}
                </strong>
                <span className="muted mono">
                  {pick(
                    `Helped ${scorecard.rules.helpedCount} · Hurt ${scorecard.rules.hurtCount} · Retired ${scorecard.rules.autoRetiredCount}`,
                    `护航 ${scorecard.rules.helpedCount} · 误导 ${scorecard.rules.hurtCount} · 自动淘汰 ${scorecard.rules.autoRetiredCount}`,
                  )}
                </span>
              </article>
              <article className="evo-score-cell">
                <span className="evo-score-label">
                  {pick('Agent First-Pass Rate', 'Agent 一次通过率')}
                </span>
                <strong className="mono">{fmtPct(scorecard.execution.firstPassRate)}</strong>
                <span className="muted mono">
                  {pick(
                    `Confirmed ${scorecard.execution.confirmedSessions ?? scorecard.execution.harvestedSessions} · 1st-pass ${scorecard.execution.firstPassReviewCount} · Reworked ${scorecard.execution.reworkedCount}${
                      (scorecard.execution.pendingSessions ?? 0) > 0
                        ? ` · Pending ${scorecard.execution.pendingSessions}`
                        : ''
                    }`,
                    `已确认 ${scorecard.execution.confirmedSessions ?? scorecard.execution.harvestedSessions} · 一次过 ${scorecard.execution.firstPassReviewCount} · 返工 ${scorecard.execution.reworkedCount}${
                      (scorecard.execution.pendingSessions ?? 0) > 0
                        ? ` · 待确认 ${scorecard.execution.pendingSessions}`
                        : ''
                    }`,
                  )}
                </span>
              </article>
              <article className="evo-score-cell">
                <span className="evo-score-label">
                  {pick('Knowledge Freshness & Heal', '知识鲜活与自愈')}
                </span>
                <strong className="mono">
                  {scorecard.knowledgeAndHeal.freshVerifiedTopics}/
                  {scorecard.knowledgeAndHeal.totalTopics}
                </strong>
                <span className="muted mono">
                  {pick(
                    `Self-healed ${scorecard.knowledgeAndHeal.selfHealAutoFixed} · Empty ${fmtPct(scorecard.knowledgeAndHeal.emptyQueryRate)}`,
                    `自愈 ${scorecard.knowledgeAndHeal.selfHealAutoFixed} · 空查 ${fmtPct(scorecard.knowledgeAndHeal.emptyQueryRate)}`,
                  )}
                </span>
              </article>
              <article className="evo-score-cell">
                <span className="evo-score-label">{t('evolution.negativeSamples')}</span>
                <strong className="mono">
                  {scorecard.negativeSamples.activeCount} {pick('active', '条反例')}
                </strong>
                <span className="muted mono">
                  {pick(
                    `Blocked ${scorecard.negativeSamples.totalHitsBlocked} · Policies ${scorecard.negativeSamples.consolidatedPolicies}`,
                    `拦截重放 ${scorecard.negativeSamples.totalHitsBlocked} · 升格策略 ${scorecard.negativeSamples.consolidatedPolicies}`,
                  )}
                </span>
              </article>
            </section>
          </details>
        ) : (
        <section className="evo-scorecard-grid" aria-label={t('evolution.scorecard')}>
          <article className="evo-score-cell">
            <span className="evo-score-label">
              {pick('Inbox Triage Precision', '收件箱分诊精度')}
            </span>
            <strong className="mono">{fmtPct(scorecard.triage.precisionRate)}</strong>
            <span className="muted mono">
              {pick(
                `Decided ${scorecard.triage.decided} · Overridden ${scorecard.triage.overriddenOrUndone}`,
                `决策 ${scorecard.triage.decided} · 人工改判 ${scorecard.triage.overriddenOrUndone}`,
              )}
            </span>
          </article>
          <article className="evo-score-cell">
            <span className="evo-score-label">
              {pick('Lifecycle Precision', '状态流转精度')}
            </span>
            <strong className="mono">{fmtPct(scorecard.lifecycle.precisionRate)}</strong>
            <span className="muted mono">
              {pick(
                `Moved ${scorecard.lifecycle.autoMoved} · Undone ${scorecard.lifecycle.misjudgedOrUndone} · Bounces ${scorecard.lifecycle.businessReworkBounces}`,
                `推进 ${scorecard.lifecycle.autoMoved} · 误判 ${scorecard.lifecycle.misjudgedOrUndone} · 打回 ${scorecard.lifecycle.businessReworkBounces}`,
              )}
            </span>
          </article>
          <article className="evo-score-cell">
            <span className="evo-score-label">{t('evolution.rules')}</span>
            <strong className="mono">
              {scorecard.rules.activeCount} {pick('active', '条生效')}
            </strong>
            <span className="muted mono">
              {pick(
                `Helped ${scorecard.rules.helpedCount} · Hurt ${scorecard.rules.hurtCount} · Retired ${scorecard.rules.autoRetiredCount}`,
                `护航 ${scorecard.rules.helpedCount} · 误导 ${scorecard.rules.hurtCount} · 自动淘汰 ${scorecard.rules.autoRetiredCount}`,
              )}
            </span>
          </article>
          <article className="evo-score-cell">
            <span className="evo-score-label">
              {pick('Agent First-Pass Rate', 'Agent 一次通过率')}
            </span>
            <strong className="mono">{fmtPct(scorecard.execution.firstPassRate)}</strong>
            <span className="muted mono">
              {pick(
                `Confirmed ${scorecard.execution.confirmedSessions ?? scorecard.execution.harvestedSessions} · 1st-pass ${scorecard.execution.firstPassReviewCount} · Reworked ${scorecard.execution.reworkedCount}${
                  (scorecard.execution.pendingSessions ?? 0) > 0
                    ? ` · Pending ${scorecard.execution.pendingSessions}`
                    : ''
                }`,
                `已确认 ${scorecard.execution.confirmedSessions ?? scorecard.execution.harvestedSessions} · 一次过 ${scorecard.execution.firstPassReviewCount} · 返工 ${scorecard.execution.reworkedCount}${
                  (scorecard.execution.pendingSessions ?? 0) > 0
                    ? ` · 待确认 ${scorecard.execution.pendingSessions}`
                    : ''
                }`,
              )}
            </span>
          </article>
          <article className="evo-score-cell">
            <span className="evo-score-label">
              {pick('Knowledge Freshness & Heal', '知识鲜活与自愈')}
            </span>
            <strong className="mono">
              {scorecard.knowledgeAndHeal.freshVerifiedTopics}/
              {scorecard.knowledgeAndHeal.totalTopics}
            </strong>
            <span className="muted mono">
              {pick(
                `Self-healed ${scorecard.knowledgeAndHeal.selfHealAutoFixed} · Empty ${fmtPct(scorecard.knowledgeAndHeal.emptyQueryRate)}`,
                `自愈 ${scorecard.knowledgeAndHeal.selfHealAutoFixed} · 空查 ${fmtPct(scorecard.knowledgeAndHeal.emptyQueryRate)}`,
              )}
            </span>
          </article>
          <article className="evo-score-cell">
            <span className="evo-score-label">{t('evolution.negativeSamples')}</span>
            <strong className="mono">
              {scorecard.negativeSamples.activeCount} {pick('active', '条反例')}
            </strong>
            <span className="muted mono">
              {pick(
                `Blocked ${scorecard.negativeSamples.totalHitsBlocked} · Policies ${scorecard.negativeSamples.consolidatedPolicies}`,
                `拦截重放 ${scorecard.negativeSamples.totalHitsBlocked} · 升格策略 ${scorecard.negativeSamples.consolidatedPolicies}`,
              )}
            </span>
          </article>
        </section>
        )
      ) : null}

      <nav className="evo-tabs" role="tablist" aria-label={t('evolution.title')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'rules'}
          className={`evo-tab${tab === 'rules' ? ' is-active' : ''}`}
          onClick={() => switchTab('rules')}
        >
          {t('evolution.rules')}{' '}
          <span className="mono">
            ({experience?.rules.filter((r) => r.status === 'active').length ?? 0})
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'audit'}
          className={`evo-tab${tab === 'audit' ? ' is-active' : ''}`}
          onClick={() => switchTab('audit')}
        >
          {t('evolution.auditLog')} <span className="mono">({steps.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'metrics'}
          className={`evo-tab${tab === 'metrics' ? ' is-active' : ''}`}
          onClick={() => switchTab('metrics')}
        >
          {pick('Health & Token Ledgers', '健康与双轨账本')}{' '}
          <span className="mono">({agentSessions.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'eval'}
          className={`evo-tab${tab === 'eval' ? ' is-active' : ''}`}
          onClick={() => switchTab('eval')}
        >
          {t('eval.leaderboard.title')}{' '}
          <span className="mono">({leaderboard?.totalEvaluatedSessions ?? 0})</span>
        </button>
      </nav>

      {/* ==================== TAB 1: Experience Rules ==================== */}
      {tab === 'rules' ? (
        <div className="evo-panel-stack">
          <div className="evo-toolbar">
            <div className="experience-project-bar" role="group">
              <button
                type="button"
                className={`experience-pill${selectedProject === 'all' ? ' is-active' : ''}`}
                onClick={() => setSelectedProject('all')}
              >
                {pick('All Projects', '全部项目')}
              </button>
              {projectOptions.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  title={opt.key}
                  className={`experience-pill${selectedProject === opt.key ? ' is-active' : ''}`}
                  onClick={() => setSelectedProject(opt.key)}
                >
                  {opt.label} <span className="mono muted">{opt.count}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={distilling}
              onClick={() => void handleDistill()}
            >
              {distilling
                ? pick('Distilling…', '提炼中…')
                : pick('Distill Experience Rules', '立即提炼经验规则')}
            </button>
          </div>

          <div className="evo-prop-filter-bar" role="group" aria-label={pick('Filter by propagation scope', '按传播范围筛选')}>
            <span className="muted evo-prop-filter-label">{pick('Scope:', '传播范围：')}</span>
            <button
              type="button"
              className={`experience-pill${propagationFilter === 'all' ? ' is-active' : ''}`}
              onClick={() => setPropagationFilter('all')}
            >
              {pick('All', '全部')} <span className="mono muted">{projectActiveRules.length}</span>
            </button>
            <button
              type="button"
              className={`experience-pill${propagationFilter === 'cross_repo' ? ' is-active' : ''}`}
              onClick={() => setPropagationFilter('cross_repo')}
            >
              {pick('Cross-repo', '跨项目')} <span className="mono muted">{crossRepoActiveCount}</span>
            </button>
            <button
              type="button"
              className={`experience-pill${propagationFilter === 'local' ? ' is-active' : ''}`}
              onClick={() => setPropagationFilter('local')}
            >
              {pick('Local', '仅本仓')} <span className="mono muted">{localActiveCount}</span>
            </button>
          </div>

          <p className="muted evo-budget-note">
            {pick(
              `Two-tier narrow-cue mounting: only high-relevance rules (cueScore ≥ 2) are inlined (max 3 rules / ${scorecard?.rules.inlineBudgetMaxChars ?? 450} chars; 0 hits = 0 inline tokens). Remaining rules live in rules/INDEX.md for on-demand reads.`,
              `两级窄触发挂载：仅 cueScore ≥ 2 的强命中规则内联进上下文（上限 3 条 / ${scorecard?.rules.inlineBudgetMaxChars ?? 450} 字，0 命中则 0 内联）；其余项目规则写入虚拟目录 rules/INDEX.md 供 Agent 按需查阅。`,
            )}
          </p>

          {activeRules.length === 0 ? (
            <EmptyState
              kind="no-items"
              title={pick('No active experience rules in scope', '当前范围暂无生效中的经验规则')}
              hint={pick(
                'NavMark distills narrow-cue guardrail rules from resolved bugs and session trajectories.',
                '系统从已闭环 Bug 与执行轨迹自动提炼窄触发护航规则；也可通过 `navmark rule add` 或点击右上角提炼。',
              )}
            />
          ) : (
            <ul className="evo-rule-cards" aria-label={t('evolution.rules')}>
              {activeRules.map((rule) => {
                const pks = rule.projectKeys ?? (rule.projectKey ? [rule.projectKey] : []);
                const isCrossRepo = rule.propagation === 'cross_repo';
                return (
                  <li key={rule.id} className="evo-rule-card">
                    <div className="evo-rule-head">
                      <div className="evo-rule-badges">
                        <code className="mono chip-key">RULE-{rule.id}</code>
                        <span className="wb-dim-pill">
                          {(rule.dimension ?? 'dom').toUpperCase()}
                        </span>
                        <span
                          className={`rule-prop-pill ${isCrossRepo ? 'is-cross' : 'is-local'}`}
                          title={
                            isCrossRepo
                              ? pick(
                                  'Can propagate to related repos when cross-repo context routing activates',
                                  '跨项目规则：关联仓库命中跨仓意图路由时自动下发',
                                )
                              : pick(
                                  'Local only: injected strictly inside this repository',
                                  '仅本仓规则：只在当前项目内生效，不会跨仓传播',
                                )
                          }
                        >
                          {isCrossRepo ? pick('Cross-repo', '跨项目') : pick('Local', '仅本仓')}
                        </span>
                        {pks.map((pk) => (
                          <span key={pk} className="wb-repo-pill" title={pk}>
                            {repoShortName(pk)}
                          </span>
                        ))}
                        <span className="mono muted">
                          {pick(
                            `Injected ${rule.injectedCount ?? 0} · Helped ${rule.helpedCount ?? 0} · Hurt ${rule.hurtCount ?? 0}`,
                            `触发 ${rule.injectedCount ?? 0} · 护航 ${rule.helpedCount ?? 0} · 误导 ${rule.hurtCount ?? 0}`,
                          )}
                        </span>
                      </div>
                      <div className="evo-inline-btns">
                        <button
                          type="button"
                          className="btn btn-quiet"
                          disabled={busyKey === `rule:prop:${rule.id}` || busyKey === `rule:${rule.id}`}
                          onClick={() => void handleToggleRulePropagation(rule)}
                        >
                          {busyKey === `rule:prop:${rule.id}`
                            ? pick('Saving...', '保存中…')
                            : isCrossRepo
                              ? pick('Restrict to local', '改为仅本仓')
                              : pick('Enable cross-repo', '设为跨项目')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-quiet"
                          disabled={busyKey === `rule:${rule.id}` || busyKey === `rule:prop:${rule.id}`}
                          onClick={() => void handleRetireRule(rule)}
                        >
                          {pick('Retire', '停用')}
                        </button>
                      </div>
                    </div>
                    <h3 className="evo-rule-title">{rule.title}</h3>
                    {rule.cue || (rule.cueGlobs?.length ?? 0) > 0 ? (
                      <div className="evo-rule-cue mono">
                        {rule.cue ? (
                          <span>
                            {pick('Cue: ', '触发情境：')}
                            {rule.cue}
                          </span>
                        ) : null}
                        {(rule.cueGlobs?.length ?? 0) > 0 ? (
                          <span>
                            {' '}
                            · {pick('Paths: ', '路径：')}
                            {rule.cueGlobs!.join(', ')}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    <p className="evo-rule-mech">
                      <strong>{pick('Mechanism: ', '失效机理：')}</strong>
                      {rule.mechanism}
                    </p>
                    <p className="evo-rule-act">
                      <strong>{pick('Guardrail: ', '规避动作：')}</strong>
                      {rule.action}
                    </p>
                    {rule.sourceBugs.length > 0 ? (
                      <div className="evo-rule-foot mono muted">
                        {pick('Evidence: ', '来源实证：')}
                        {rule.sourceBugs.join(' · ')} · {formatTime(rule.updatedAt)}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {candidateRules.length > 0 ? (
            <details className="evo-collapse-panel">
              <summary>
                {pick(
                  `Candidate Rules (${candidateRules.length})`,
                  `待审候选规则（${candidateRules.length}）`,
                )}
              </summary>
              <div className="evo-collapse-toolbar">
                <span className="muted">
                  {pick(
                    'Candidates are never injected until activated.',
                    '候选规则在启用前不会注入上下文。',
                  )}
                </span>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={busyKey === 'batch:candidates'}
                  onClick={() => void handleRetireAllCandidates()}
                >
                  {pick(
                    `Dismiss all (${candidateRules.length})`,
                    `全部忽略（${candidateRules.length}）`,
                  )}
                </button>
              </div>
              <ul className="evo-rule-cards">
                {candidateRules.map((rule) => {
                  const isCrossRepo = rule.propagation === 'cross_repo';
                  return (
                    <li key={rule.id} className="evo-rule-card">
                      <div className="evo-rule-head">
                        <div className="evo-rule-badges">
                          <code className="mono chip-key">RULE-{rule.id}</code>
                          <span className="badge">{ruleStatusLabel(rule.status)}</span>
                          <span
                            className={`rule-prop-pill ${isCrossRepo ? 'is-cross' : 'is-local'}`}
                          >
                            {isCrossRepo ? pick('Cross-repo', '跨项目') : pick('Local', '仅本仓')}
                          </span>
                        </div>
                        <div className="evo-inline-btns">
                          <button
                            type="button"
                            className="btn btn-quiet"
                            disabled={busyKey === `rule:prop:${rule.id}` || busyKey === `rule:${rule.id}`}
                            onClick={() => void handleToggleRulePropagation(rule)}
                          >
                            {busyKey === `rule:prop:${rule.id}`
                              ? pick('Saving...', '保存中…')
                              : isCrossRepo
                                ? pick('Restrict to local', '改为仅本仓')
                                : pick('Enable cross-repo', '设为跨项目')}
                          </button>
                          <button
                            type="button"
                            className="btn"
                            disabled={busyKey === `rule:${rule.id}` || busyKey === `rule:prop:${rule.id}`}
                            onClick={() => void handleConfirmRule(rule.id)}
                          >
                            {pick('Activate', '启用')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-quiet"
                            disabled={busyKey === `rule:${rule.id}` || busyKey === `rule:prop:${rule.id}`}
                            onClick={() => void handleRetireRule(rule)}
                          >
                            {pick('Dismiss', '忽略')}
                          </button>
                        </div>
                      </div>
                      <h3 className="evo-rule-title">{rule.title}</h3>
                      <p className="evo-rule-act">{rule.action}</p>
                    </li>
                  );
                })}
              </ul>
            </details>
          ) : null}

          {retiredRules.length > 0 ? (
            <details className="evo-collapse-panel">
              <summary>
                {pick(
                  `Retired Rules (${retiredRules.length})`,
                  `已停用 / 自动淘汰规则（${retiredRules.length}）`,
                )}
              </summary>
              <ul className="evo-compact-list">
                {retiredRules.slice(0, 40).map((rule) => (
                  <li key={rule.id} className="evo-compact-row">
                    <code className="mono">RULE-{rule.id}</code>
                    <span>{rule.title}</span>
                    {rule.negativeFingerprint ? (
                      <span className="badge">{pick('Tombstone', '墓碑防复活')}</span>
                    ) : null}
                    <span className="muted">
                      {rule.retiredReason ?? ruleStatusLabel(rule.status)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          {rootCauses.length > 0 ? (
            <details className="evo-collapse-panel">
              <summary>
                {pick(
                  `Root-Cause Archive (${rootCauses.length})`,
                  `底层实证素材：Bug 根因档案（${rootCauses.length}）`,
                )}
              </summary>
              <div className="evo-collapse-toolbar">
                <span className="muted">
                  {pick(
                    'Root causes serve as distillation evidence and are never stuffed into prompts directly.',
                    '根因仅作为提炼原料，不会直接塞入 Agent 提示词。',
                  )}
                </span>
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => {
                    const pk =
                      selectedProject !== 'all' && selectedProject !== '__unscoped__'
                        ? selectedProject
                        : undefined;
                    void clearDraftRootCausesApi(pk).then((r) => {
                      onNotice?.(
                        pick(
                          `Cleared ${r.deletedCount} draft root cause(s)`,
                          `已清理 ${r.deletedCount} 条根因草稿`,
                        ),
                      );
                      void loadAll();
                    });
                  }}
                >
                  {pick('Clear Drafts', '清空草稿根因')}
                </button>
              </div>
              <ul className="evo-compact-list">
                {rootCauses.slice(0, 50).map((rc) => (
                  <li key={rc.id} className="evo-compact-row">
                    <code className="mono">{rc.bugItemId}</code>
                    <span className="badge">{rc.category}</span>
                    <span>{rc.mechanism}</span>
                    {rc.state !== 'confirmed' ? (
                      <span className="evo-inline-btns">
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() => void confirmRootCauseApi(rc.id).then(() => loadAll())}
                        >
                          {pick('Confirm', '确认归档')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() =>
                            void deleteDraftRootCauseApi(rc.id).then(() => loadAll())
                          }
                        >
                          {pick('Delete', '删除')}
                        </button>
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {/* ==================== TAB 2: Audit Log ==================== */}
      {tab === 'audit' ? (
        <div className="evo-panel-stack">
          <div className="evo-toolbar">
            <div className="segmented-control" role="group">
              {(
                [
                  ['actionable', pick('Undoable / Key Actions', '关键可撤销动作')],
                  ['all', pick('All Steps', '全部步骤')],
                  ['decide', stageLabels.decide],
                  ['dispatch', stageLabels.dispatch],
                  ['undo', stageLabels.undo],
                  ['guard', stageLabels.guard],
                  ['analyze', stageLabels.analyze],
                  ['fetch', stageLabels.fetch],
                ] as const
              ).map(([st, label]) => (
                <button
                  key={st}
                  type="button"
                  className={stageFilter === st ? 'segment-active' : ''}
                  aria-pressed={stageFilter === st}
                  onClick={() => setStageFilter(st)}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              type="search"
              className="input wb-compact-input"
              aria-label={pick('Search audit log', '搜索审计日志')}
              placeholder={pick('Search item, rule, or action…', '搜事项号、规则或动作…')}
              value={logQuery}
              onChange={(e) => setLogQuery(e.target.value)}
            />
          </div>

          {steps.length === 0 ? (
            <p className="muted">
              {pick(
                'No automation steps recorded in the selected window.',
                '当前时间窗与筛选条件下暂无自动化步骤记录。',
              )}
            </p>
          ) : (
            <ul className="evo-audit-list" aria-label={t('evolution.auditLog')}>
              {steps.map((step) => (
                <li
                  key={step.id}
                  className={`evo-audit-row${step.undoneAt ? ' is-undone' : ''}`}
                >
                  <div className="evo-audit-main">
                    <div className="evo-audit-meta">
                      <span className="badge">{stageLabels[step.stage] ?? step.stage}</span>
                      <code className="mono chip-key">{step.module}</code>
                      {step.targetId ? <code className="mono">{step.targetId}</code> : null}
                      <time className="mono muted">{formatTime(step.createdAt)}</time>
                    </div>
                    <strong className="evo-audit-title">{step.title}</strong>
                    {step.reason ? <p className="evo-audit-reason muted">{step.reason}</p> : null}
                  </div>
                  <div className="evo-audit-actions">
                    {step.undoneAt ? (
                      <span className="badge">{pick('Undone', '已撤销')}</span>
                    ) : step.canUndo ? (
                      <button
                        type="button"
                        className="btn"
                        disabled={undoingStepId === step.id}
                        onClick={() => void handleInstantUndoStep(step)}
                      >
                        {undoingStepId === step.id
                          ? pick('Undoing…', '撤销中…')
                          : t('evolution.undo')}
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {negativeSamples.length > 0 ? (
            <details className="evo-collapse-panel" open>
              <summary>
                {t('evolution.negativeSamples')} ({negativeSamples.length})
              </summary>
              <ul className="evo-compact-list">
                {negativeSamples.map((ns) => (
                  <li key={ns.id} className="evo-compact-row">
                    <code className="mono chip-key">{ns.module}</code>
                    {ns.userTag ? <span className="badge">{ns.userTag}</span> : null}
                    <span>{ns.counterExample}</span>
                    <span className="mono muted">
                      {pick(`Blocked ${ns.hitCount}x`, `拦截 ${ns.hitCount} 次`)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          {tuningNotes.length > 0 ? (
            <details className="evo-collapse-panel">
              <summary>
                {pick(
                  `Consolidated Tuning Policies (${tuningNotes.length})`,
                  `系统归纳策略与调优备注（${tuningNotes.length}）`,
                )}
              </summary>
              <ul className="evo-compact-list">
                {tuningNotes.slice(0, 30).map((note) => (
                  <li key={note.id} className="evo-note-row">
                    <div className="evo-note-copy">
                      <span className="badge">{note.status}</span>
                      <strong>{note.title}</strong>
                      <p className="muted">{note.userAnswer || note.question}</p>
                    </div>
                    {note.status === 'open' ? (
                      <div className="evo-note-actions">
                        <input
                          type="text"
                          className="input wb-compact-input"
                          placeholder={pick('Optional policy note…', '可选补充策略回复…')}
                          value={noteAnswers[note.id] ?? ''}
                          onChange={(e) =>
                            setNoteAnswers((prev) => ({ ...prev, [note.id]: e.target.value }))
                          }
                        />
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() => {
                            const ans = (noteAnswers[note.id] ?? '').trim();
                            if (!ans) return;
                            void answerTuningNoteApi(note.id, {
                              answer: ans,
                              status: 'applied',
                              injectToAi: true,
                            }).then(() => loadAll());
                          }}
                        >
                          {pick('Apply', '应用')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() =>
                            void updateTuningNoteApi(note.id, { status: 'dismissed' }).then(() =>
                              loadAll(),
                            )
                          }
                        >
                          {pick('Dismiss', '忽略')}
                        </button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {/* ==================== TAB 3: Health & Dual Token Ledgers ==================== */}
      {tab === 'metrics' ? (
        <div className="evo-panel-stack">
          <div className="evo-dual-ledger-grid" aria-label={t('evolution.tokenLedgers')}>
            <section className="evo-card">
              <div className="evo-card-head">
                <div>
                  <h2>
                    {pick('NavMark Brain Ledger (navmark_brain)', 'NavMark 后台大脑账本（navmark_brain）')}
                  </h2>
                  <p className="muted">
                    {pick(
                      'Exact token accounting for triage, lifecycle synthesis, rule attribution, and topic compilation',
                      '分诊、生命周期推演、四值归因与主题编译精确 Token 计量',
                    )}
                  </p>
                </div>
                {editingBudget ? (
                  <div className="evo-inline-btns">
                    <input
                      type="number"
                      min={0}
                      step={100000}
                      className="input mono wb-compact-input"
                      value={budgetDraft}
                      onChange={(e) => setBudgetDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={savingBudget}
                      onClick={() => void handleSaveBudget()}
                    >
                      {t('common.save')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => setEditingBudget(false)}
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => {
                      setBudgetDraft(String(brainLimit));
                      setEditingBudget(true);
                    }}
                  >
                    {pick('Edit Daily Cap', '修改日上限')}
                  </button>
                )}
              </div>
              <div className="evo-meter-numbers mono">
                <strong>{fmtNum(brainUsedToday)}</strong>
                <span className="muted">
                  / {fmtNum(brainLimit)} {pick('tokens today', 'tokens 今日')}
                </span>
              </div>
            </section>

            <section className="evo-card">
              <div className="evo-card-head">
                <div>
                  <h2>
                    {pick(
                      'Agent Runtime Ledger (agent_runtime)',
                      'Agent 执行运行时账本（agent_runtime）',
                    )}
                  </h2>
                  <p className="muted">
                    {pick(
                      'Physically isolated ledger governing background auto-dispatches without blocking Brain or manual launches',
                      '独立统计编码与取证会话消耗，仅约束后台自动派单，绝不误断后台大脑或人工发起',
                    )}
                  </p>
                </div>
                <span className="badge mono">{fmtNum(agentLimit)}/d</span>
              </div>
              <div className="evo-meter-numbers mono">
                <strong>
                  {overview?.dualTokens.agentRuntime.estimated ? '~' : ''}
                  {fmtNum(agentUsedToday)}
                </strong>
                <span className="muted">{pick('tokens today', 'tokens 今日')}</span>
              </div>
            </section>

            {overview?.dualTokens.sessionEval ? (
              <section className="evo-card">
                <div className="evo-card-head">
                  <div>
                    <h2>
                      {pick(
                        'Session Eval Ledger (session_eval)',
                        '盲审评测独立账本（session_eval）',
                      )}
                    </h2>
                    <p className="muted">{t('eval.budgetIsolated')}</p>
                  </div>
                  <span className="badge mono">
                    {fmtNum(overview.dualTokens.sessionEval.dailyLimit)}/d
                  </span>
                </div>
                <div className="evo-meter-numbers mono">
                  <strong>{fmtNum(overview.dualTokens.sessionEval.todayUsed)}</strong>
                  <span className="muted">
                    / {fmtNum(overview.dualTokens.sessionEval.dailyLimit)}{' '}
                    {pick('tokens today', 'tokens 今日')}
                  </span>
                </div>
              </section>
            ) : null}
          </div>

          <section className="evo-card" aria-label={t('evolution.selfHeal')}>
            <div className="evo-card-head">
              <div>
                <h2>{t('evolution.selfHeal')}</h2>
                <p className="muted">
                  {selfHeal
                    ? `${formatTime(selfHeal.finishedAt)}: ${selfHeal.summary}`
                    : pick(
                        'Tier 1 repairs orphan locks, stale worktrees, and cognitive drift automatically.',
                        'Tier 1 自动清理孤儿锁、陈旧 Worktree 与认知漂移；Tier 2 异常自动升级。',
                      )}
                </p>
              </div>
              <button
                type="button"
                className="btn"
                disabled={runningSelfHeal}
                onClick={() => void handleRunSelfHeal()}
              >
                {runningSelfHeal
                  ? pick('Running…', '自检中…')
                  : pick('Run Self-Heal Patrol', '立即自检修复')}
              </button>
            </div>
            {selfHeal && selfHeal.issues.length > 0 ? (
              <ul className="evo-compact-list">
                {selfHeal.issues.slice(0, 8).map((iss, idx) => (
                  <li key={`${iss.code}-${idx}`} className="evo-compact-row">
                    <span className="badge">{iss.action}</span>
                    <strong>{iss.title}</strong>
                    <span className="muted">{iss.detail}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>

          <section
            className="evo-card"
            aria-label={pick('Agent Sessions & Managed Worktrees', 'Agent 会话与托管 Worktree')}
          >
            <div className="evo-card-head">
              <div>
                <h2>{pick('Agent Sessions & Managed Worktrees', 'Agent 会话与托管 Worktree')}</h2>
                <p className="muted mono">
                  {pick('Sessions', '会话')} {agentSessions.length} · Worktrees {worktrees.length}
                  {wtPolicy
                    ? ` (${pick('per-repo', '单仓')} ${wtPolicy.maxPerRepo} / ${pick('global', '全局')} ${wtPolicy.maxGlobal})`
                    : ''}
                  {sessionStatus
                    ? ` · ${pick('default runtime:', '默认运行时：')} ${sessionStatus.defaultRuntime}`
                    : ''}
                </p>
              </div>
              <div className="evo-inline-btns">
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => setEditingWtPolicy((v) => !v)}
                >
                  {pick('Quota Policy', '配额策略')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={syncingSessions}
                  onClick={() => void handleSyncSessions()}
                >
                  {syncingSessions
                    ? pick('Syncing…', '同步中…')
                    : pick('Sync Sessions', '同步会话')}
                </button>
              </div>
            </div>

            {editingWtPolicy ? (
              <div className="evo-policy-editor">
                <label className="mono">
                  {pick('Per-Repo Max', '单仓上限')}
                  <input
                    type="number"
                    min={1}
                    max={8}
                    className="input mono"
                    value={policyDraft.maxPerRepo}
                    onChange={(e) =>
                      setPolicyDraft((p) => ({
                        ...p,
                        maxPerRepo: Number(e.target.value) || 1,
                      }))
                    }
                  />
                </label>
                <label className="mono">
                  {pick('Global Max', '全局上限')}
                  <input
                    type="number"
                    min={1}
                    max={16}
                    className="input mono"
                    value={policyDraft.maxGlobal}
                    onChange={(e) =>
                      setPolicyDraft((p) => ({
                        ...p,
                        maxGlobal: Number(e.target.value) || 1,
                      }))
                    }
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyKey === 'wt:policy'}
                  onClick={() => void handleSaveWtPolicy()}
                >
                  {t('common.save')}
                </button>
              </div>
            ) : null}

            {worktrees.length > 0 ? (
              <ul className="evo-compact-list">
                {worktrees.map((wt) => (
                  <li key={wt.id} className="evo-compact-row">
                    <span
                      className={`badge${wt.status === 'stale_dirty' ? ' badge-warn' : ''}`}
                    >
                      WT · {wt.status}
                    </span>
                    <code className="mono">{repoShortName(wt.projectKey)}</code>
                    <code className="mono muted">{wt.worktreePath}</code>
                    {wt.dirtyCount > 0 ? (
                      <span className="mono">
                        {pick(`${wt.dirtyCount} dirty`, `脏文件 ${wt.dirtyCount}`)}
                      </span>
                    ) : null}
                    <span className="evo-inline-btns">
                      {wt.branch ? (
                        <button
                          type="button"
                          className="btn btn-quiet"
                          disabled={busyKey === `wt:merge:${wt.id}` || wt.dirtyCount > 0}
                          title={
                            wt.dirtyCount > 0
                              ? pick(
                                  'Commit or discard dirty files before merging locally',
                                  '请先提交或清理脏文件再执行本地合并',
                                )
                              : pick(
                                  `Merge ${wt.branch} into ${wt.baseBranch ?? 'base branch'} locally (never pushes)`,
                                  `将 ${wt.branch} 合并到本地 ${wt.baseBranch ?? '基线分支'}（不推送远端）`,
                                )
                          }
                          onClick={() => {
                            setBusyKey(`wt:merge:${wt.id}`);
                            void mergeWorktreeApi(wt.id, { cleanupAfterMerge: true })
                              .then((res) => {
                                onNotice?.(
                                  pick(
                                    `Merged ${res.sourceBranch} locally into ${res.targetBranch} (${res.mergedCommitSha.slice(0, 8)})`,
                                    `已将 ${res.sourceBranch} 合并到本地 ${res.targetBranch}（${res.mergedCommitSha.slice(0, 8)}）`,
                                  ),
                                );
                                void loadAll();
                              })
                              .catch((err) => onNotice?.(describeError(err).text))
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          {busyKey === `wt:merge:${wt.id}`
                            ? pick('Merging...', '合并中…')
                            : pick('Merge Locally', '本地合并')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-quiet"
                        disabled={busyKey === `wt:merge:${wt.id}`}
                        onClick={() =>
                          void cleanupWorktreeApi(wt.id, { force: false })
                            .then(() => {
                              onNotice?.(
                                pick(`Cleaned worktree #${wt.id}`, `已清理 Worktree #${wt.id}`),
                              );
                              void loadAll();
                            })
                            .catch((err) => onNotice?.(describeError(err).text))
                        }
                      >
                        {pick('Reclaim', '安全回收')}
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}

            {agentSessions.length > 0 ? (
              <ul className="evo-compact-list">
                {agentSessions.slice(0, 15).map((sess) => (
                  <li key={sess.sessionId} className="evo-compact-row">
                    <span className="badge">{sess.runtimePlugin}</span>
                    <span className="badge">{sess.status}</span>
                    {sess.itemId ? <code className="mono">{sess.itemId}</code> : null}
                    <span>{sess.title}</span>
                    <span className="evo-inline-btns">
                      <button
                        type="button"
                        className="btn btn-quiet"
                        onClick={() =>
                          void openRuntimeAppApi({
                            runtimeId: sess.runtimePlugin,
                            sessionId: sess.sessionId,
                            cwd: sess.worktreePath ?? sess.cwd,
                          })
                        }
                      >
                        ↗ {pick('Focus', '切到窗口')}
                      </button>
                      {sess.status === 'running' || sess.status === 'queued' ? (
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() =>
                            void stopAgentSessionApi(sess.sessionId).then(() => loadAll())
                          }
                        >
                          {t('drawer.stop')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() =>
                            void archiveAgentSessionApi(sess.sessionId).then(() => loadAll())
                          }
                        >
                          {t('drawer.archive')}
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>

          {knowledge ? (
            <section
              className="evo-card"
              aria-label={pick('Knowledge Search & Topic Health', '知识库检索与主题质量')}
            >
              <div className="evo-card-head">
                <div>
                  <h2>
                    {pick('Knowledge Search & Topic Health', '知识库检索与主题编译质量')}
                  </h2>
                  <p className="muted">
                    {pick(
                      `Last ${knowledge.window.days} days of live queries and topic evaluations`,
                      `近 ${knowledge.window.days} 天真实查询、阅读与编译记录`,
                    )}
                  </p>
                </div>
              </div>
              <div className="evo-knowledge-stats mono">
                <div>
                  <span>{pick('Queries', '检索次数')}</span>
                  <strong>{knowledge.queries.total}</strong>
                </div>
                <div>
                  <span>{pick('Empty Rate', '空结果率')}</span>
                  <strong>{fmtPct(knowledge.queries.emptyRate)}</strong>
                </div>
                <div>
                  <span>P95</span>
                  <strong>
                    {knowledge.queries.total > 0 ? `${knowledge.queries.p95}ms` : '—'}
                  </strong>
                </div>
                <div>
                  <span>{pick('Verified Topics', '已核对主题')}</span>
                  <strong>
                    {knowledge.topics.verified}/{knowledge.topics.compiled}
                  </strong>
                </div>
                <div>
                  <span>{pick('Stale / Conflict', '需重算 / 冲突')}</span>
                  <strong>
                    {knowledge.topics.stale} / {knowledge.topics.conflicted}
                  </strong>
                </div>
                <div>
                  <span>{pick('Feedback', '人工评价')}</span>
                  <strong>
                    +{knowledge.topics.feedbackUp} / -{knowledge.topics.feedbackDown}
                  </strong>
                </div>
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {/* ==================== TAB 4: Model Evaluation Hub ==================== */}
      {tab === 'eval' ? (
        <EvaluationPanel
          windowDays={days}
          refreshSignal={revision + manualRefreshTick}
          leaderboard={leaderboard}
          experience={experience}
          localLaunchEnabled={localLaunchEnabled}
          onLeaderboardUpdated={(next) => setLeaderboard(next)}
          onRetireRule={handleRetireRule}
          onNavigate={onNavigate}
          onNotice={onNotice}
        />
      ) : null}
    </div>
  );
}
