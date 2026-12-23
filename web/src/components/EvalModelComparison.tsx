import { useState } from 'react';
import {
  type EvalDifficultyTier,
  type EvalJudgeConfig,
  type EvalLeaderboardJudgeRow,
  type EvalLeaderboardSummary,
  type EvalSessionSummaryDifficultyGroup,
  type EvalSessionSummaryFilter,
} from '../api';
import { useI18n } from '../i18n';

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const normalized = rate <= 1 && rate >= 0 ? rate * 100 : rate;
  return `${normalized.toFixed(1)}%`;
}

function fmtStarDelta(delta: number | null | undefined, pick: (en: string, zh: string) => string): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return '';
  if (delta === 0) return pick('0.00★', '0.00 星');
  const sign = delta > 0 ? '+' : '−';
  return `${sign}${Math.abs(delta).toFixed(2)}${pick('★', ' 星')}`;
}

export interface EvalDrilldownTarget {
  filter?: EvalSessionSummaryFilter;
  modelId?: string;
  difficultyGroup?: EvalSessionSummaryDifficultyGroup;
  difficultyTier?: EvalDifficultyTier;
  judgeModel?: string;
  crossFamilyOnly?: boolean;
  projectKey?: string;
}

export interface MergedJudgeRow {
  key: string;
  judgeModel: string;
  judgeFamily: string;
  reviewsCount: number;
  validFindingsCount: number;
  confirmedCount: number;
  falsePositiveCount: number;
  filteredNoTripleCount: number;
  fnPenalizedCount: number;
  configuredOnly: boolean;
}

export function mergeConfiguredJudges(
  judgeRows: readonly EvalLeaderboardJudgeRow[],
  configuredJudges: readonly EvalJudgeConfig[],
): MergedJudgeRow[] {
  const byKey = new Map<string, MergedJudgeRow>();
  for (const j of judgeRows) {
    const key = `${j.judgeModel}:${j.judgeFamily}`;
    byKey.set(key, { ...j, key, configuredOnly: false });
  }
  for (const cfg of configuredJudges) {
    const fam = cfg.family ?? 'unknown';
    const gaStem = cfg.model.endsWith('-ga') ? cfg.model.slice(0, -3) : null;
    const alreadyMatched = judgeRows.some(
      (j) =>
        (cfg.id && j.judgeIds?.includes(cfg.id)) ||
        j.judgeModel === cfg.model ||
        (gaStem !== null && (j.judgeModel === gaStem || j.judgeModel.startsWith(`${gaStem}-`))),
    );
    if (!alreadyMatched) {
      const key = `cfg:${cfg.id}`;
      byKey.set(key, {
        key,
        judgeModel: cfg.model,
        judgeFamily: fam,
        reviewsCount: 0,
        validFindingsCount: 0,
        confirmedCount: 0,
        falsePositiveCount: 0,
        filteredNoTripleCount: 0,
        fnPenalizedCount: 0,
        configuredOnly: true,
      });
    }
  }
  return [...byKey.values()];
}

export interface EvalModelComparisonProps {
  leaderboard: EvalLeaderboardSummary | null;
  configuredJudges: EvalJudgeConfig[];
  windowDays: 7 | 30;
  onDrilldown: (target: EvalDrilldownTarget) => void;
  onOpenSettings: () => void;
}

export function EvalModelComparison({
  leaderboard,
  configuredJudges,
  windowDays,
  onDrilldown,
  onOpenSettings,
}: EvalModelComparisonProps) {
  const { pick } = useI18n();
  const [expandedJudge, setExpandedJudge] = useState<string | null>(null);

  const routineRows = leaderboard?.routineBoard ?? [];
  const hardRows = leaderboard?.hardBoard ?? [];
  const judgeRows = leaderboard?.judgeBoard ?? [];

  const totalRoutine = routineRows.reduce((s, r) => s + r.confirmedCount + r.pendingCount, 0);
  const totalHard = hardRows.reduce((s, r) => s + r.totalCount, 0);
  const hasRoutineSurvival = routineRows.some((r) => r.survivalRate7d !== null);
  const hasHardSurvival = hardRows.some((r) => r.survivalRate7d !== null);

  // Merge configured judges with actual cross-family judge records in window
  const mergedJudges = mergeConfiguredJudges(judgeRows, configuredJudges);

  return (
    <div className="evo-panel-stack">
      {!hasRoutineSurvival && !hasHardSurvival && (routineRows.length > 0 || hardRows.length > 0) ? (
        <div className="eval-callout-banner">
          <strong>{pick('7-day code retention is still collecting', '7 天代码保留还在等结果')}</strong>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            {pick(
              'Code changes are checked 7 days after merging into the main branch. Retention columns stay hidden until the first batch matures.',
              '代码改动合并进主分支满 7 天后会自动检查保留比例；当前暂无到期样本，已自动收起空白保留率列。',
            )}
          </p>
        </div>
      ) : null}

      {/* 1. Routine Tasks */}
      <section className="evo-card" aria-label={pick('Routine Tasks', '日常任务')}>
        <div className="evo-card-head">
          <div>
            <h2>{pick('Routine Tasks (Simple & Standard Changes)', '日常任务（简单修改与常规开发）')}</h2>
            <p className="muted">
              {pick(
                'Measures first-pass delivery without rework. Automatically settles from build/test verification, reverts, rework commits, and 7-day code retention — no manual approval needed.',
                '重点看常规开发能不能一次过、少返工。系统根据编译测试验证、是否回滚/返工和 7 天代码保留自动结算，无需手工验收。',
              )}
            </p>
          </div>
          <span className="muted mono" style={{ fontSize: 12 }}>
            {pick(`${totalRoutine} sessions`, `共 ${totalRoutine} 场`)}
          </span>
        </div>

        {routineRows.length === 0 ? (
          <p className="muted">
            {pick(
              `No routine sessions recorded in the last ${windowDays} days.`,
              `近 ${windowDays} 天暂无日常任务评测记录。`,
            )}
          </p>
        ) : (
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>{pick('Model', '执行模型')}</th>
                  <th>{pick('First Pass', '一次通过')}</th>
                  <th
                    title={pick(
                      'Waiting for verified build/test checks or 7-day code retention patrol to settle automatically.',
                      '等待编译测试验证或合并满 7 天代码保留巡检后自动结算，无需手工验收。',
                    )}
                  >
                    {pick('Waiting', '还在等结果')}
                  </th>
                  <th
                    title={pick(
                      'Difference between this model’s average cross-family blind score and the routine group average (requires >=10 group samples and >=3 model samples).',
                      '当前模型与日常任务平均盲审分的差值（不含同系列评审；需同组满 10 场且该模型满 3 场有分样本）。',
                    )}
                  >
                    {pick('vs Group Avg', '相对平均分')}
                  </th>
                  {hasRoutineSurvival ? <th>{pick('7d Retention', '7 天代码保留率')}</th> : null}
                </tr>
              </thead>
              <tbody>
                {routineRows.map((row) => (
                  <tr key={row.modelId}>
                    <td className="mono">{row.modelId}</td>
                    <td className="mono">
                      {row.confirmedCount > 0 ? (
                        <button
                          type="button"
                          className="eval-link-btn mono"
                          onClick={() =>
                            onDrilldown({
                              filter: 'all',
                              modelId: row.modelId,
                              difficultyGroup: 'routine',
                            })
                          }
                        >
                          {row.confirmedCount >= 5
                            ? `${fmtPct(row.firstPassRate)} · ${row.firstPassCount}/${row.confirmedCount}`
                            : pick(
                                `${row.firstPassCount} of ${row.confirmedCount} passed`,
                                `${row.confirmedCount} 场中 ${row.firstPassCount} 场一次通过`,
                              )}
                        </button>
                      ) : (
                        <span className="muted">{pick('Waiting for outcome', '还在等结果')}</span>
                      )}
                    </td>
                    <td className="mono">
                      {row.pendingCount > 0 ? (
                        <button
                          type="button"
                          className="eval-link-btn mono"
                          onClick={() =>
                            onDrilldown({
                              filter: 'pending_outcome',
                              modelId: row.modelId,
                              difficultyGroup: 'routine',
                            })
                          }
                        >
                          {pick(`${row.pendingCount} sessions`, `${row.pendingCount} 场`)}
                        </button>
                      ) : (
                        <span className="muted">0</span>
                      )}
                    </td>
                    <td className="mono">
                      {row.avgScoreDelta !== null && (row.scoreSamples ?? 3) >= 3 ? (
                        <span
                          className={
                            row.avgScoreDelta > 0
                              ? 'eval-delta-pos'
                              : row.avgScoreDelta < 0
                                ? 'eval-delta-neg'
                                : ''
                          }
                        >
                          {fmtStarDelta(row.avgScoreDelta, pick)}
                          {row.scoreSamples ? (
                            <span className="muted" style={{ marginLeft: 4, fontSize: 11 }}>
                              ({row.scoreSamples}
                              {pick('', '场')})
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="muted">
                          {totalRoutine < 10
                            ? pick(`Sample too small (${totalRoutine}/10)`, `样本不足（${totalRoutine}/10 场）`)
                            : pick('Sample too small', '样本不足')}
                        </span>
                      )}
                    </td>
                    {hasRoutineSurvival ? (
                      <td className="mono">
                        {row.survivalRate7d !== null
                          ? `${fmtPct(row.survivalRate7d)} · ${row.survivalSamples}${pick('', ' 场')}`
                          : pick('Waiting', '还在等结果')}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 2. Complex / Hard Tasks */}
      <section className="evo-card" aria-label={pick('Complex Tasks', '高难任务')}>
        <div className="evo-card-head">
          <div>
            <h2>{pick('Complex Tasks (Multi-file & Hard Debugging)', '高难任务（复杂修改与困难排查）')}</h2>
            <p className="muted">
              {pick(
                'Measures completion on difficult work and successful takeovers after another model failed.',
                '看复杂跨文件任务能否啃下来，以及别的模型搞砸后能否接手救场。',
              )}
            </p>
          </div>
          <span className="muted mono" style={{ fontSize: 12 }}>
            {pick(`${totalHard} sessions`, `共 ${totalHard} 场`)}
          </span>
        </div>

        {hardRows.length === 0 ? (
          <p className="muted">
            {pick(
              `No complex sessions recorded in the last ${windowDays} days.`,
              `近 ${windowDays} 天暂无高难任务评测记录。`,
            )}
          </p>
        ) : (
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>{pick('Model', '执行模型')}</th>
                  <th>{pick('Delivery Status', '达标情况')}</th>
                  <th
                    title={pick(
                      'Completed an item after a different model previously failed, with verified code retention.',
                      '同一事项中，前一个模型未完成，由当前模型跨模型接手交付且后续代码得以保留。',
                    )}
                  >
                    {pick('Takeovers', '接手成功')}
                  </th>
                  <th
                    title={pick(
                      'Difference between this model’s average cross-family blind score and the complex group average (available once group reaches 10 sessions).',
                      '当前模型与高难任务平均盲审分的差值（不含同系列评审；高难组满 10 场后展示）。',
                    )}
                  >
                    {pick('vs Group Avg', '相对平均分')}
                  </th>
                  {hasHardSurvival ? <th>{pick('7d Retention', '7 天代码保留率')}</th> : null}
                </tr>
              </thead>
              <tbody>
                {hardRows.map((row) => {
                  const awaiting = row.awaitingVerificationCount ?? 0;
                  const failed = row.failedCount ?? 0;
                  const abandoned = row.abandonedCount ?? 0;
                  const settledCount = row.passedCount + failed;
                  const breakdownParts: string[] = [];
                  if (awaiting > 0) {
                    breakdownParts.push(pick(`${awaiting} awaiting verification`, `${awaiting} 场待验证`));
                  }
                  if (failed > 0) {
                    breakdownParts.push(pick(`${failed} not met`, `${failed} 场未达标`));
                  }
                  if (abandoned > 0) {
                    breakdownParts.push(pick(`${abandoned} abandoned`, `${abandoned} 场已放弃`));
                  }
                  return (
                    <tr key={row.modelId}>
                      <td className="mono">{row.modelId}</td>
                      <td>
                        <button
                          type="button"
                          className="eval-link-btn mono"
                          onClick={() =>
                            onDrilldown({
                              filter: 'all',
                              modelId: row.modelId,
                              difficultyGroup: 'hard',
                            })
                          }
                        >
                          {settledCount === 0
                            ? pick('Waiting for outcome', '还在等结果')
                            : settledCount >= 5
                              ? `${row.passedCount}/${settledCount} · ${fmtPct(row.passRate)}`
                              : pick(
                                  `${row.passedCount} of ${settledCount} settled met criteria`,
                                  `${settledCount} 场已验证中 ${row.passedCount} 场达标`,
                                )}
                        </button>
                        {breakdownParts.length > 0 ? (
                          <div
                            className="muted"
                            style={{ fontSize: 11.5, marginTop: 2 }}
                            title={pick(
                              'Not met includes reworked, rolled back, reverted, or review-blocked sessions.',
                              '未达标包含返工、已回滚、代码撤回或评审拦截场次。',
                            )}
                          >
                            {breakdownParts.join(' · ')}
                          </div>
                        ) : null}
                      </td>
                      <td className="mono">
                        {row.rescueWins > 0
                          ? pick(`${row.rescueWins} wins`, `${row.rescueWins} 场`)
                          : pick('None yet', '暂无')}
                      </td>
                      <td className="mono">
                        {row.avgScoreDelta !== null && (row.scoreSamples ?? 3) >= 3 ? (
                          <span
                            className={
                              row.avgScoreDelta > 0
                                ? 'eval-delta-pos'
                                : row.avgScoreDelta < 0
                                  ? 'eval-delta-neg'
                                  : ''
                            }
                          >
                            {fmtStarDelta(row.avgScoreDelta, pick)}
                            {row.scoreSamples ? (
                              <span className="muted" style={{ marginLeft: 4, fontSize: 11 }}>
                                ({row.scoreSamples}
                                {pick('', '场')})
                              </span>
                            ) : null}
                          </span>
                        ) : (
                          <span className="muted">
                            {totalHard < 10
                              ? pick(`Sample too small (${totalHard}/10)`, `样本不足（${totalHard}/10 场）`)
                              : pick('Sample too small', '样本不足')}
                          </span>
                        )}
                      </td>
                      {hasHardSurvival ? (
                        <td className="mono">
                          {row.survivalRate7d !== null
                            ? `${fmtPct(row.survivalRate7d)} · ${row.survivalSamples}${pick('', ' 场')}`
                            : pick('Waiting', '还在等结果')}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 3. Judge Reliability */}
      <section className="evo-card" aria-label={pick('Judge Reliability', '评委可信度')}>
        <div className="evo-card-head">
          <div>
            <h2>{pick('Judge Reliability', '评委可信度')}</h2>
            <p className="muted">
              {pick(
                'Tracks how often each cross-family judge’s raised issues are confirmed valid by you. Click a judge to view filtered opinions and missed-issue signals.',
                '看每位跨家族评委挑出的问题里，有多少得到了你的人工认可。点击评委可展开已过滤的无效意见与可能漏报统计。',
              )}
            </p>
          </div>
          <button type="button" className="btn btn-quiet" onClick={onOpenSettings}>
            {pick('Judge Settings', '评委设置')}
          </button>
        </div>

        {mergedJudges.length === 0 ? (
          <p className="muted">
            {pick(
              'No blind judges configured or active yet. Configure judges in System Settings to start cross-model reviews.',
              '当前暂无已参评或已配置的跨家族评委，可在系统设置中启用。',
            )}
          </p>
        ) : (
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>{pick('Judge', '评委模型')}</th>
                  <th>{pick('Reviews', '参评')}</th>
                  <th>{pick('Issues Raised', '提出问题')}</th>
                  <th>{pick('Confirmed', '确认有效')}</th>
                  <th>{pick('False Positive', '判为误报')}</th>
                  <th>{pick('Unreviewed', '待判断')}</th>
                  <th
                    title={pick(
                      'Confirmed ÷ (Confirmed + False Positive). Excludes unreviewed issues.',
                      '人工认可率 = 确认有效 ÷（确认有效 + 误报），不含尚未判断的意见。',
                    )}
                  >
                    {pick('Approval Rate', '人工认可率')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {mergedJudges.map((row) => {
                  const judgedTotal = row.confirmedCount + row.falsePositiveCount;
                  const unreviewed = Math.max(0, row.validFindingsCount - judgedTotal);
                  const approvalRate = judgedTotal > 0 ? row.confirmedCount / judgedTotal : null;
                  const isOpen = expandedJudge === row.key;
                  return (
                    <tr key={row.key}>
                      <td>
                        <button
                          type="button"
                          className="eval-link-btn mono"
                          aria-expanded={isOpen}
                          onClick={() => setExpandedJudge(isOpen ? null : row.key)}
                        >
                          {row.judgeModel} {isOpen ? '▴' : '▾'}
                        </button>
                        {isOpen ? (
                          <div className="eval-judge-extra">
                            <div>
                              {pick('Filtered unverified opinions', '因缺少文件或行号被系统过滤的意见')}：
                              <strong className="mono">{row.filteredNoTripleCount}</strong>{' '}
                              {pick('', '条')}
                            </div>
                            <div>
                              {pick('Potential missed bugs (later reverted)', '后续出现代码回滚的可能漏报')}：
                              <strong className="mono">{row.fnPenalizedCount}</strong>{' '}
                              {pick('', '场')}
                            </div>
                            {row.reviewsCount > 0 ? (
                              <button
                                type="button"
                                className="btn btn-quiet"
                                style={{ marginTop: 6 }}
                                onClick={() =>
                                  onDrilldown({
                                    filter: 'reviewed',
                                    judgeModel: row.judgeModel,
                                    crossFamilyOnly: true,
                                  })
                                }
                              >
                                {pick('View sessions reviewed by this judge →', '查看该评委参评的会话 →')}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </td>
                      <td className="mono">
                        {row.configuredOnly
                          ? pick('0 (waiting)', '0 场（轮转待命）')
                          : `${row.reviewsCount}${pick('', ' 场')}`}
                      </td>
                      <td className="mono">
                        {row.configuredOnly ? '—' : `${row.validFindingsCount}${pick('', ' 条')}`}
                      </td>
                      <td className="mono">
                        {row.configuredOnly ? '—' : `${row.confirmedCount}${pick('', ' 条')}`}
                      </td>
                      <td className="mono">
                        {row.configuredOnly ? '—' : `${row.falsePositiveCount}${pick('', ' 条')}`}
                      </td>
                      <td className="mono">
                        {row.configuredOnly ? (
                          '—'
                        ) : unreviewed > 0 ? (
                          <button
                            type="button"
                            className="eval-link-btn mono"
                            onClick={() =>
                              onDrilldown({
                                filter: 'pending_findings',
                                judgeModel: row.judgeModel,
                                crossFamilyOnly: true,
                              })
                            }
                          >
                            {unreviewed}
                            {pick('', ' 条')} →
                          </button>
                        ) : (
                          '0'
                        )}
                      </td>
                      <td className="mono">
                        {row.configuredOnly
                          ? pick('Not yet rotated in', '本期尚未参评')
                          : approvalRate !== null
                            ? fmtPct(approvalRate)
                            : pick('Awaiting feedback', '等待反馈')}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <details className="evo-collapse-panel">
        <summary>{pick('How these metrics are calculated', '查看评分与统计口径说明')}</summary>
        <div className="eval-methodology-body muted">
          <p>
            <strong>{pick('vs Group Avg', '相对平均分')}</strong>：
            {pick(
              'Each session’s cross-family blind review scores (1/3/5★ across dimensions) are averaged and compared against the mean of the same difficulty group (Routine or Complex) once that group reaches 10 sessions. Positive means above peer average — this measures model capability, not memory lift.',
              '综合跨家族评委对理解、工具、推理、解决四维的有效评分，与当前统计窗口内同难度组（日常/高难）的平均分相减；同档任务满 10 场后展示。该指标反映模型自身能力水平，记忆效果请看「记忆效果」视图。',
            )}
          </p>
          <p>
            <strong>{pick('Routine vs Complex denominators', '日常与高难通过率口径区别')}</strong>：
            {pick(
              'Both Routine and Complex pass rates exclude awaiting-verification and abandoned sessions from the denominator, settling automatically from trusted build/test checks, reverts, rework commits, and 7-day code retention.',
              '日常一次通过率与高难达标率均将「待验证」与「已放弃」排除在分母之外，统一按可信编译/测试验证、回滚、返工提交和 7 天代码保留自动结算（也支持手动纠偏），避免把「还在等结果」显示成 0%。',
            )}
          </p>
          <p>
            <strong>{pick('Judge rotation', '多评委轮转机制')}</strong>：
            {pick(
              'Each session is reviewed by up to 2 cross-family judges (excluding the contestant’s own family). When 3+ judge families are configured, NavMark rotates pairs evenly across eligible sessions.',
              '每场会话自动避开选手同家族模型，最多选 2 位跨家族评委参评；配置 3 家及以上评委时按达标评测序号均衡轮转，因此 4 家评委不会在同一场全部同时打分。',
            )}
          </p>
        </div>
      </details>
    </div>
  );
}
