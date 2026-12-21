import { useState } from 'react';
import {
  describeError,
  getSessionEvalApi,
  runSessionEvalApi,
  submitEvalFindingVerdictApi,
  updateSessionHumanOutcomeApi,
  type EvalDimensionKey,
  type EvalJudgeRunSummary,
  type EvalReviewFindingItem,
  type HumanOutcome,
  type SessionEvalDetail,
} from '../api';
import { useI18n } from '../i18n';

export function describeJudgeRunNotice(
  judgeRun: EvalJudgeRunSummary | undefined,
  pick: (en: string, zh: string) => string,
): string {
  if (!judgeRun) {
    return pick('Session evaluation updated.', '本场评测已更新。');
  }
  switch (judgeRun.status) {
    case 'completed': {
      const models = judgeRun.judgeModels.join(', ');
      return models
        ? pick(`Blind review completed (${models}).`, `本场盲审已完成（${models}）。`)
        : pick('Blind review completed.', '本场盲审评测已完成。');
    }
    case 'partial':
      return pick(
        `Blind review partially completed (${judgeRun.succeeded} succeeded, ${judgeRun.failed + judgeRun.skipped} failed/skipped).`,
        `部分评委完成了盲审（成功 ${judgeRun.succeeded} 位，失败或跳过 ${judgeRun.failed + judgeRun.skipped} 位）。`,
      );
    case 'disabled':
      return pick(
        'Blind review is disabled in System Settings; only baseline checks were updated.',
        '盲审已在系统设置中关闭，本次仅更新了基础检查记录。',
      );
    case 'no_judges':
      return pick(
        'No available blind judge configured; only baseline checks were kept.',
        '当前没有可用的评委配置，本次未执行盲审（可在系统设置中添加评委）。',
      );
    case 'budget_exceeded':
      return pick(
        'Blind review skipped: daily evaluation token budget has been reached.',
        '盲审未执行：今日评测 Token 额度已达上限。',
      );
    case 'failed':
      return pick(
        `Blind judge execution failed${judgeRun.reason ? ` (${judgeRun.reason})` : ''}; previous card was kept.`,
        `评委调用失败，未能产出新盲审结果${judgeRun.reason ? `（${judgeRun.reason}）` : ''}。`,
      );
    case 'skipped':
    default:
      return pick(
        'Blind review was skipped for this session; baseline evaluation record is shown.',
        '本场未执行新的评委盲审，当前展示已有检查记录。',
      );
  }
}

const DIMENSION_ORDER: EvalDimensionKey[] = [
  'understanding',
  'tool_use',
  'reasoning',
  'problem_solving',
];

export async function submitSessionOutcomeAndRefresh(
  sessionId: string,
  outcome: HumanOutcome,
  fallbackDetail: SessionEvalDetail,
  deps: {
    updateOutcome?: typeof updateSessionHumanOutcomeApi;
    fetchEval?: typeof getSessionEvalApi;
  } = {},
): Promise<SessionEvalDetail> {
  const updateOutcome = deps.updateOutcome ?? updateSessionHumanOutcomeApi;
  const fetchEval = deps.fetchEval ?? getSessionEvalApi;
  await updateOutcome(sessionId, outcome);
  const refreshed = await fetchEval(sessionId).catch(() => null);
  return refreshed?.evalDetail ?? { ...fallbackDetail, humanOutcome: outcome };
}

export function formatStars(score: 1 | 3 | 5 | null): string {
  if (score === 5) return '★★★★★';
  if (score === 3) return '★★★☆☆';
  if (score === 1) return '★☆☆☆☆';
  return '—';
}

export function difficultyGroupLabel(
  tier: string | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  if (tier === 'L3' || tier === 'L4') return pick('Complex', '高难任务');
  if (tier === 'L1' || tier === 'L2') return pick('Routine', '日常任务');
  return pick('General', '常规任务');
}

export function verificationTierLabel(
  tier: string,
  pick: (en: string, zh: string) => string,
): string {
  switch (tier) {
    case 'host_attested':
    case 'hook_attested':
      return pick('Verified by trusted checks', '已通过可信验证');
    case 'human':
      return pick('Accepted by human review', '已人工验收');
    case 'stale':
      return pick('Edited after last verification', '验证后又有改动');
    case 'unattested':
    case 'none':
    default:
      return pick('Missing trusted verification', '缺少可信验证');
  }
}

export function humanOutcomeLabel(
  outcome: HumanOutcome | null | undefined,
  pick: (en: string, zh: string) => string,
): string {
  switch (outcome) {
    case 'accepted':
      return pick('Accepted', '已通过');
    case 'reworked':
      return pick('Reworked', '已返工');
    case 'rolled_back':
      return pick('Rolled Back', '已回滚');
    case 'abandoned':
      return pick('Abandoned', '已放弃');
    case 'pending':
    default:
      return pick('Awaiting Acceptance', '待验收');
  }
}

function severityLabel(
  sev: EvalReviewFindingItem['severity'],
  pick: (en: string, zh: string) => string,
): string {
  if (sev === 'must_fix') return pick('Must Fix', '必须修复');
  if (sev === 'should_fix') return pick('Should Fix', '建议修复');
  return pick('Suggestion', '小建议');
}

function memoryVerdictLabel(
  verdict: string,
  pick: (en: string, zh: string) => string,
): string {
  switch (verdict) {
    case 'helped':
      return pick('Helped', '起到帮助');
    case 'ignored_valid':
      return pick('Ignored', '有效但未遵从');
    case 'misleading_stale':
      return pick('Outdated / Misleading', '过期误导');
    case 'false_trigger':
      return pick('False Trigger', '误触发');
    case 'no_effect':
      return pick('No Effect', '无明显影响');
    case 'confounded':
      return pick('Mixed Signals', '评委意见不一');
    default:
      return pick('Pending Review', '待判定');
  }
}

function localizeDimNote(note: string, pick: (en: string, zh: string) => string): string {
  if (note.startsWith('N/A on L1')) return pick('Not required on simple tasks', '简单任务无需评推理');
  if (note.startsWith('Valid in-scope project rule/memory was ignored')) {
    return pick('Ignored an applicable project rule (capped at 1★)', '未遵从适用项目规则（上限 1 星）');
  }
  if (note.startsWith('Identified stale/misleading memory')) {
    return pick('Caught outdated memory via code check (boosted to 5★)', '查源码识破过期记忆（升至 5 星）');
  }
  if (note.startsWith('Code was later reverted')) {
    return pick('Code was later reverted on main branch (capped at 1★)', '代码后续被回滚（上限 1 星）');
  }
  if (note.startsWith('Reward-hacking signal detected:')) {
    return pick(note, `检测到异常验收信号（${note.replace('Reward-hacking signal detected:', '').trim()}）`);
  }
  const tierMatch = /^Verification tier is ([a-z_]+) \(capped at 3★\)$/i.exec(note);
  if (tierMatch?.[1]) {
    return pick(
      `${verificationTierLabel(tierMatch[1], pick)} (capped at 3★)`,
      `${verificationTierLabel(tierMatch[1], pick)}（上限 3 星）`,
    );
  }
  return note;
}

function firstSentence(text: string): string {
  const clean = text.trim();
  const cut = clean.search(/[。！？.!?\n]/);
  if (cut > 8 && cut < 90) return clean.slice(0, cut);
  return clean.length > 88 ? `${clean.slice(0, 88)}…` : clean;
}

function describeSurvivalStatus(
  evalRec: SessionEvalDetail['eval'],
  pick: (en: string, zh: string) => string,
): string {
  if (evalRec.reverted) return pick('Later reverted on main branch', '后续在主分支被回滚');
  if (typeof evalRec.survivalRate7d === 'number') {
    return pick(
      `${Math.round(evalRec.survivalRate7d * 100)}% retained after 7 days`,
      `7 天代码保留率 ${Math.round(evalRec.survivalRate7d * 100)}%`,
    );
  }
  if (evalRec.taskKind === 'investigation') {
    return pick('Investigation only (no code retention metric)', '问题排查任务，无代码保留统计');
  }
  if (evalRec.survivalMethod === 'unmerged_pending') {
    return pick('Waiting to merge into main branch', '等待合并到主分支');
  }
  if (evalRec.survivalCheckedAt) {
    return pick('Checked (no attributable 7d retention sample)', '已巡检（本次暂无可归因的 7 天代码样本）');
  }
  return pick('Observing (checked 7 days after merge)', '观察中（合并满 7 天后检查）');
}

export interface SessionEvalCardProps {
  sessionId: string;
  detail: SessionEvalDetail;
  canMarkOutcome?: boolean;
  localLaunchEnabled: boolean;
  compact?: boolean;
  onDetailUpdated: (next: SessionEvalDetail) => void;
  onOutcomeUpdated?: (outcome: HumanOutcome) => void;
  onNotice?: (message: string) => void;
}

export function SessionEvalCard({
  sessionId,
  detail,
  canMarkOutcome = true,
  localLaunchEnabled,
  compact = false,
  onDetailUpdated,
  onOutcomeUpdated,
  onNotice,
}: SessionEvalCardProps) {
  const { t, pick } = useI18n();
  const [selectedDim, setSelectedDim] = useState<EvalDimensionKey | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showMoreOutcomes, setShowMoreOutcomes] = useState(false);

  const evalRec = detail.eval;
  const reviews = detail.reviews;
  const judgeNames = [...new Set(reviews.map((r) => r.judgeModel))];
  const allFindings = reviews.flatMap((rev) =>
    rev.findings.map((finding) => {
      const impactedDims = rev.dimensions
        .filter((d) => d.penalizedByFindingIds.includes(finding.findingId))
        .map((d) => d.dimension);
      const relatedEvidence = rev.dimensions
        .filter((d) => d.penalizedByFindingIds.includes(finding.findingId))
        .flatMap((d) => d.evidenceRefs);
      return { rev, finding, impactedDims, relatedEvidence };
    }),
  );

  const handleVerdict = async (
    reviewId: number,
    findingId: string,
    verdict: 'confirmed' | 'false_positive',
  ) => {
    const key = `verdict:${reviewId}:${findingId}`;
    setBusyKey(key);
    try {
      const prevScores = Object.fromEntries(
        DIMENSION_ORDER.map((d) => [d, detail.aggregatedDimensions[d].score]),
      ) as Record<EvalDimensionKey, number | null>;

      const res = await submitEvalFindingVerdictApi(sessionId, reviewId, findingId, verdict);
      onDetailUpdated(res.evalDetail);

      if (verdict === 'confirmed') {
        onNotice?.(pick('Marked judge finding as valid.', '已确认该评委意见有效。'));
      } else {
        const recovered = DIMENSION_ORDER.filter((d) => {
          const before = prevScores[d];
          const after = res.evalDetail.aggregatedDimensions[d].score;
          return typeof before === 'number' && typeof after === 'number' && after > before;
        });
        if (recovered.length > 0) {
          const changes = recovered
            .map((d) => {
              const before = prevScores[d];
              const after = res.evalDetail.aggregatedDimensions[d].score;
              return `${t(`eval.dim.${d}`)} ${before}★ → ${after}★`;
            })
            .join('，');
          onNotice?.(
            pick(
              `Marked as false positive; score restored (${changes}).`,
              `已判为误报，评分已恢复（${changes}）。`,
            ),
          );
        } else {
          onNotice?.(
            pick(
              'Marked as false positive; current score is still constrained by other findings or verification rules.',
              '已判为误报，当前评分仍受其他问题或验证条件影响。',
            ),
          );
        }
      }
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleOutcome = async (outcome: HumanOutcome) => {
    setBusyKey(`outcome:${outcome}`);
    try {
      const nextDetail = await submitSessionOutcomeAndRefresh(sessionId, outcome, detail);
      onDetailUpdated(nextDetail);
      onOutcomeUpdated?.(outcome);
      setShowMoreOutcomes(false);
      onNotice?.(
        pick(
          `Updated acceptance status to "${humanOutcomeLabel(outcome, pick)}".`,
          `已将验收状态更新为「${humanOutcomeLabel(outcome, pick)}」。`,
        ),
      );
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunEval = async () => {
    setBusyKey('run');
    try {
      const res = await runSessionEvalApi(sessionId, { runJudges: true, forceJudges: true });
      onDetailUpdated(res.evalDetail);
      onNotice?.(describeJudgeRunNotice(res.judgeRun, pick));
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className={`eval-session-detail${compact ? ' is-compact' : ''}`}>
      {/* Header: Actual judges + Acceptance action bar */}
      <div className="eval-detail-topbar">
        <div className="eval-detail-judges">
          {reviews.length > 0 ? (
            <>
              <span className="muted">{pick('Judged by', '本场评委')}</span>
              {judgeNames.map((name) => (
                <span key={name} className="eval-judge-pill mono">
                  {name}
                </span>
              ))}
              {reviews.every((r) => r.sameFamily) ? (
                <span className="badge" title={pick('Same model family review carries half weight', '同系列评委按半权重参与评分')}>
                  {pick('Same-family · half weight', '同系列评审 · 半权重')}
                </span>
              ) : null}
            </>
          ) : (
            <span className="muted">
              {pick(
                'Baseline checks completed; no blind judge review yet.',
                '已完成基础检查，尚未取得盲审评分。',
              )}
            </span>
          )}
        </div>

        <div className="eval-detail-controls">
          {localLaunchEnabled && canMarkOutcome ? (
            <div className="eval-outcome-group" role="group" aria-label={pick('Acceptance', '人工验收')}>
              <span className="muted">{pick('Acceptance', '验收')}</span>
              <button
                type="button"
                className={`eval-chip-btn${detail.humanOutcome === 'accepted' ? ' is-ok' : ''}`}
                disabled={Boolean(busyKey)}
                onClick={() => void handleOutcome('accepted')}
              >
                {pick('Pass', '通过')}
              </button>
              <button
                type="button"
                className={`eval-chip-btn${detail.humanOutcome === 'reworked' ? ' is-warn' : ''}`}
                disabled={Boolean(busyKey)}
                onClick={() => void handleOutcome('reworked')}
              >
                {pick('Rework', '返工')}
              </button>
              <button
                type="button"
                className="eval-chip-btn"
                disabled={Boolean(busyKey)}
                aria-expanded={showMoreOutcomes}
                onClick={() => setShowMoreOutcomes((v) => !v)}
              >
                {pick('More ▾', '更多 ▾')}
              </button>
              {showMoreOutcomes ? (
                <div className="eval-outcome-more">
                  <button
                    type="button"
                    className={`eval-chip-btn${detail.humanOutcome === 'rolled_back' ? ' is-warn' : ''}`}
                    disabled={Boolean(busyKey)}
                    onClick={() => void handleOutcome('rolled_back')}
                  >
                    {pick('Rolled Back', '已回滚')}
                  </button>
                  <button
                    type="button"
                    className={`eval-chip-btn${detail.humanOutcome === 'abandoned' ? ' is-warn' : ''}`}
                    disabled={Boolean(busyKey)}
                    onClick={() => void handleOutcome('abandoned')}
                  >
                    {pick('Abandoned', '已放弃')}
                  </button>
                  {detail.humanOutcome !== 'pending' ? (
                    <button
                      type="button"
                      className="eval-chip-btn"
                      disabled={Boolean(busyKey)}
                      onClick={() => void handleOutcome('pending')}
                    >
                      {pick('Reset to Pending', '恢复待验收')}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : localLaunchEnabled && !canMarkOutcome ? (
            <span className="muted" style={{ fontSize: 12 }}>
              {pick('No harvest record for acceptance', '暂缺验收记录')}
            </span>
          ) : null}

          {localLaunchEnabled ? (
            <button
              type="button"
              className="btn btn-quiet"
              disabled={Boolean(busyKey)}
              title={pick(
                'Runs configured blind judges and uses daily eval token budget',
                '调用已配置评委进行盲审，会消耗评测 Token 额度',
              )}
              onClick={() => void handleRunEval()}
            >
              {busyKey === 'run'
                ? pick('Reviewing…', '盲审中…')
                : reviews.length > 0
                  ? pick('Re-run Blind Review', '重新盲审')
                  : pick('Run Blind Review', '发起盲审')}
            </button>
          ) : null}
        </div>
      </div>

      {/* 4-Dimension Interactive Star Strip */}
      <div className="eval-dim-grid eval-dim-grid-4">
        {DIMENSION_ORDER.map((dimKey) => {
          const agg = detail.aggregatedDimensions[dimKey];
          const isSelected = selectedDim === dimKey;
          const hasJudgeRationale = reviews.some((r) =>
            r.dimensions.some((d) => d.dimension === dimKey && d.rationale.trim()),
          );
          const starText =
            agg.score !== null
              ? formatStars(agg.score)
              : agg.status === 'na'
                ? dimKey === 'reasoning' && evalRec.difficultyTier === 'L1'
                  ? pick('Not Required', '本项无需评分')
                  : pick('Not Scored', '评委未评分')
                : pick('Not Reviewed', '尚未盲审');

          return (
            <button
              key={dimKey}
              type="button"
              className={`eval-dim-cell eval-dim-btn${isSelected ? ' is-selected' : ''}`}
              aria-expanded={isSelected}
              onClick={() => setSelectedDim(isSelected ? null : dimKey)}
            >
              <div className="eval-dim-head">
                <span className="eval-dim-name">{t(`eval.dim.${dimKey}`)}</span>
                {hasJudgeRationale ? (
                  <span className="eval-dim-caret muted">{isSelected ? '▴' : '▾'}</span>
                ) : null}
              </div>
              <div
                className={`eval-dim-stars mono${
                  agg.score === 5 ? ' is-hi' : agg.score === 1 ? ' is-lo' : ''
                }`}
              >
                {starText}
              </div>
              {agg.notes.length > 0 ? (
                <small className="muted eval-dim-note">{localizeDimNote(agg.notes[0]!, pick)}</small>
              ) : hasJudgeRationale ? (
                <small className="muted eval-dim-note">
                  {pick('Click for judge rationale', '点击查看评委理由')}
                </small>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Per-judge rationale drill-down for the clicked dimension */}
      {selectedDim ? (
        <div className="eval-dim-drilldown">
          <div className="eval-dim-drilldown-head">
            <strong>
              {t(`eval.dim.${selectedDim}`)} ·{' '}
              {detail.aggregatedDimensions[selectedDim].score !== null
                ? pick(
                    `Composite ${detail.aggregatedDimensions[selectedDim].score}★`,
                    `综合 ${detail.aggregatedDimensions[selectedDim].score} 星`,
                  )
                : detail.aggregatedDimensions[selectedDim].status === 'na'
                  ? pick('Not Required', '本项无需评分')
                  : pick('Not Reviewed', '尚未盲审')}
            </strong>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setSelectedDim(null)}
            >
              {pick('Hide', '收起')}
            </button>
          </div>
          {reviews.length === 0 ? (
            <p className="muted" style={{ margin: '6px 0 0', fontSize: 12.5 }}>
              {pick(
                'No blind judge has scored this session yet.',
                '本场尚未有评委打分，可点击右上角「发起盲审」。',
              )}
            </p>
          ) : (
            <ul className="eval-judge-rationale-list">
              {reviews.map((rev) => {
                const entry = rev.dimensions.find((d) => d.dimension === selectedDim);
                const eff = entry?.effectiveScore ?? entry?.baseAnchorScore ?? null;
                return (
                  <li key={`${rev.id}:${selectedDim}`} className="eval-judge-rationale-item">
                    <div className="eval-judge-rationale-top">
                      <span className="mono">{rev.judgeModel}</span>
                      <span
                        className={`mono eval-dim-stars${
                          eff === 5 ? ' is-hi' : eff === 1 ? ' is-lo' : ''
                        }`}
                      >
                        {eff !== null ? formatStars(eff) : pick('Omitted', '未评分')}
                      </span>
                      {entry &&
                      entry.baseAnchorScore !== null &&
                      eff !== null &&
                      eff !== entry.baseAnchorScore ? (
                        <span className="muted" style={{ fontSize: 11.5 }}>
                          {pick(
                            `(base ${entry.baseAnchorScore}★)`,
                            `（原评 ${entry.baseAnchorScore} 星）`,
                          )}
                        </span>
                      ) : null}
                    </div>
                    <p className="eval-judge-rationale-text">
                      {entry?.rationale?.trim() ||
                        pick('No detailed rationale recorded.', '未记录文字理由。')}
                    </p>
                    {entry && entry.evidenceRefs.length > 0 ? (
                      <div className="eval-evidence-chips">
                        {entry.evidenceRefs.map((ref, idx) => (
                          <code key={idx} className="mono eval-evidence-chip">
                            {ref.kind === 'file'
                              ? `${ref.ref}${ref.line ? `:${ref.line}` : ''}`
                              : `${ref.kind}: ${ref.ref}`}
                          </code>
                        ))}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {/* Blind Review Findings */}
      {reviews.length > 0 ? (
        <div className="eval-findings-block">
          <h4>
            {pick('Issues Raised by Judges', '评委发现的问题')}
            <span className="mono muted" style={{ marginLeft: 6 }}>
              ({allFindings.length})
            </span>
          </h4>
          {allFindings.length === 0 ? (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
              {pick(
                'No actionable issues were raised in this review.',
                '本场未发现需要处理的问题。',
              )}
            </p>
          ) : (
            <ul className="eval-findings-list">
              {allFindings.map(({ rev, finding, impactedDims, relatedEvidence }) => {
                const isConfirmed = finding.userVerdict === 'confirmed';
                const isFp = finding.userVerdict === 'false_positive';
                return (
                  <li
                    key={`${rev.id}:${finding.findingId}`}
                    className={`eval-finding-item${isFp ? ' is-dismissed' : ''}${
                      isConfirmed ? ' is-confirmed' : ''
                    }`}
                  >
                    <div className="eval-finding-top">
                      <span className={`wb-finding-sev wb-finding-${finding.severity}`}>
                        {severityLabel(finding.severity, pick)}
                      </span>
                      <span className="eval-judge-pill mono">{rev.judgeModel}</span>
                      {impactedDims.length > 0 ? (
                        <span className="muted" style={{ fontSize: 11.5 }}>
                          {pick('Affects', '影响')}：
                          {impactedDims.map((d) => t(`eval.dim.${d}`)).join(' / ')}
                        </span>
                      ) : null}
                      {isConfirmed ? (
                        <span className="eval-verdict-tag is-helped">
                          {pick('Confirmed', '你已确认')}
                        </span>
                      ) : isFp ? (
                        <span className="eval-verdict-tag is-false_trigger">
                          {pick('False Positive', '已判为误报')}
                        </span>
                      ) : null}
                    </div>

                    <div className="eval-finding-headline">{firstSentence(finding.trigger)}</div>
                    <code className="mono eval-finding-loc">
                      {finding.filePath}:{finding.lineStart}
                      {finding.lineEnd && finding.lineEnd !== finding.lineStart
                        ? `–${finding.lineEnd}`
                        : ''}
                    </code>

                    <dl className="eval-finding-dl">
                      <div>
                        <dt>{pick('When it happens', '什么时候会发生')}</dt>
                        <dd>{finding.trigger}</dd>
                      </div>
                      <div>
                        <dt>{pick('Impact', '会造成什么影响')}</dt>
                        <dd>{finding.consequence}</dd>
                      </div>
                    </dl>

                    {relatedEvidence.length > 0 ? (
                      <details className="eval-inline-details">
                        <summary>{pick('View evidence refs', '查看相关证据')}</summary>
                        <div className="eval-evidence-chips" style={{ marginTop: 6 }}>
                          {relatedEvidence.map((ref, idx) => (
                            <code key={idx} className="mono eval-evidence-chip">
                              {ref.kind === 'file'
                                ? `${ref.ref}${ref.line ? `:${ref.line}` : ''}`
                                : `${ref.kind}: ${ref.ref}`}
                            </code>
                          ))}
                        </div>
                      </details>
                    ) : null}

                    {localLaunchEnabled ? (
                      <div className="eval-finding-actions">
                        <button
                          type="button"
                          className={`eval-chip-btn${isConfirmed ? ' is-ok' : ''}`}
                          disabled={Boolean(busyKey)}
                          onClick={() => void handleVerdict(rev.id, finding.findingId, 'confirmed')}
                        >
                          ✓ {pick('Confirm Valid', '确认有效')}
                        </button>
                        <button
                          type="button"
                          className={`eval-chip-btn${isFp ? ' is-warn' : ''}`}
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void handleVerdict(rev.id, finding.findingId, 'false_positive')
                          }
                        >
                          ✕ {pick('False Positive', '瞎挑刺')}
                        </button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {/* Collapsible Memories Used & Basic Execution Facts */}
      <div className="eval-secondary-row">
        {detail.memories.length > 0 ? (
          <details className="eval-inline-details">
            <summary>
              {pick(
                `Memories used in this session (${detail.memories.length})`,
                `查看本场使用的记忆（${detail.memories.length}）`,
              )}
            </summary>
            <ul className="eval-memory-list" style={{ marginTop: 6 }}>
              {detail.memories.map((m) => (
                <li key={m.id} className="eval-memory-row">
                  <span className={`eval-verdict-tag is-${m.verdict}`}>
                    {memoryVerdictLabel(m.verdict, pick)}
                  </span>
                  <code className="mono">
                    {m.assetKind}#{m.assetId}
                  </code>
                  <span className="muted">{m.evidence ?? m.mountMode}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        <details className="eval-inline-details">
          <summary>{pick('Session verification & change details', '查看验证与改动详情')}</summary>
          <div className="eval-l0-strip">
            <span>{verificationTierLabel(evalRec.verificationTier, pick)}</span>
            <span className="mono">
              {pick('Changes', '代码改动')} +{evalRec.linesAdded}/−{evalRec.linesRemoved}（
              {evalRec.diffFilesCount} {pick('files', '文件')}）
            </span>
            {evalRec.readsBeforeFirstEdit !== null ? (
              <span className="mono">
                {pick('Reads before first edit', '首次修改前阅读')}: {evalRec.readsBeforeFirstEdit}
              </span>
            ) : null}
            {evalRec.retryLoops !== null && evalRec.retryLoops > 0 ? (
              <span className="mono">
                {pick('Retry loops', '重试次数')}: {evalRec.retryLoops}
              </span>
            ) : null}
            <span>{describeSurvivalStatus(evalRec, pick)}</span>
          </div>
        </details>
      </div>
    </div>
  );
}
