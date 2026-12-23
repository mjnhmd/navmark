import { useMemo, useState } from 'react';
import {
  describeError,
  getTopic,
  readKnowledge,
  recompileTopicApi,
  type EvalLeaderboardSummary,
  type EvalMemoryAssetKind,
  type EvalMemoryGovernanceItem,
  type ExperienceResponse,
  type Rule,
  type TopicEvidence,
  type TopicView,
} from '../api';
import { useI18n } from '../i18n';
import type { EvalDrilldownTarget } from './EvalModelComparison';

function repoShortName(projectKey: string): string {
  return projectKey.split('/').pop() || projectKey;
}

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const normalized = rate <= 1 && rate >= 0 ? rate * 100 : rate;
  return `${normalized.toFixed(1)}%`;
}

function assetKindLabel(kind: EvalMemoryAssetKind, pick: (en: string, zh: string) => string): string {
  switch (kind) {
    case 'rule':
      return pick('Rule', '经验规则');
    case 'topic':
      return pick('Knowledge Topic', '项目知识');
    case 'doc_digest':
      return pick('Doc Digest', '文档摘要');
    case 'root_cause':
      return pick('Root Cause', '问题根因');
    case 'handoff':
      return pick('Session Handoff', '会话交接');
  }
}

function tierHumanLabel(tier: string, pick: (en: string, zh: string) => string): string {
  if (tier === 'L1') return pick('Simple (L1)', '简单修改');
  if (tier === 'L2') return pick('Standard (L2)', '常规开发');
  if (tier === 'L3') return pick('Complex (L3)', '复杂修改');
  if (tier === 'L4') return pick('Hard (L4)', '高难攻坚');
  return tier;
}

export interface EvalMemoryPanelProps {
  leaderboard: EvalLeaderboardSummary | null;
  experience: ExperienceResponse | null;
  localLaunchEnabled: boolean;
  onRetireRule: (rule: Rule) => Promise<void>;
  onNavigateSettings: () => void;
  onDrilldown: (target: EvalDrilldownTarget) => void;
  onNotice?: (message: string) => void;
}

export function EvalMemoryPanel({
  leaderboard,
  experience,
  localLaunchEnabled,
  onRetireRule,
  onNavigateSettings,
  onDrilldown,
  onNotice,
}: EvalMemoryPanelProps) {
  const { pick } = useI18n();
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [showAllByBoard, setShowAllByBoard] = useState<Record<string, boolean>>({});
  const [topicDetails, setTopicDetails] = useState<
    Record<number, { loading?: boolean; error?: string; data?: TopicView & { evidence: TopicEvidence[] } }>
  >({});
  const [sourceSnippets, setSourceSnippets] = useState<
    Record<number, { loading?: boolean; error?: string; text?: string; path?: string }>
  >({});
  const [recompilingTopicId, setRecompilingTopicId] = useState<number | null>(null);
  const [recompileFeedback, setRecompileFeedback] = useState<
    Record<number, { tone: 'ok' | 'warn' | 'err'; text: string; needsAiConfig?: boolean }>
  >({});
  const [retiringRuleId, setRetiringRuleId] = useState<number | null>(null);

  const rulesById = useMemo(() => {
    const map = new Map<number, Rule>();
    for (const r of [...(experience?.rules ?? []), ...(experience?.candidates ?? [])]) {
      map.set(r.id, r);
    }
    return map;
  }, [experience]);

  const rootCausesById = useMemo(() => {
    const map = new Map<number, (typeof experience extends null ? never : NonNullable<typeof experience>['rootCauses'][number])>();
    for (const rc of experience?.rootCauses ?? []) {
      map.set(rc.id, rc);
    }
    return map;
  }, [experience]);

  const contrastBuckets = leaderboard?.memoryContrast ?? [];
  const matureBuckets = contrastBuckets.filter((b) => b.significant);
  const warmingBuckets = useMemo(
    () =>
      contrastBuckets
        .filter((b) => !b.significant)
        .sort((a, b) => {
          const remA = Math.max(0, 5 - a.touchedCount) + Math.max(0, 5 - a.untouchedCount);
          const remB = Math.max(0, 5 - b.touchedCount) + Math.max(0, 5 - b.untouchedCount);
          return remA - remB || b.touchedCount + b.untouchedCount - (a.touchedCount + a.untouchedCount);
        }),
    [contrastBuckets],
  );

  const gov = leaderboard?.memoryGovernance;
  const staleCombined = useMemo(() => {
    const seen = new Set<string>();
    const out: EvalMemoryGovernanceItem[] = [];
    for (const item of [...(gov?.staleMisleading ?? []), ...(gov?.staleNeedsReview ?? [])]) {
      const k = `${item.assetKind}:${item.assetId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
    return out;
  }, [gov]);
  const hasActionableGovernance =
    staleCombined.length > 0 || (gov?.noisyFalseTrigger.length ?? 0) > 0;
  const prioritizeGovernance = matureBuckets.length === 0 && hasActionableGovernance;

  const toggleAsset = async (boardId: string, item: EvalMemoryGovernanceItem) => {
    const key = `${boardId}:${item.assetKind}:${item.assetId}`;
    if (expandedKey === key) {
      setExpandedKey(null);
      return;
    }
    setExpandedKey(key);
    const numId = Number(item.assetId);
    if (item.assetKind === 'topic' && Number.isInteger(numId) && numId > 0) {
      if (!topicDetails[numId]?.data && !topicDetails[numId]?.loading) {
        setTopicDetails((prev) => ({ ...prev, [numId]: { loading: true } }));
        try {
          const data = await getTopic(numId);
          setTopicDetails((prev) => ({ ...prev, [numId]: { data } }));
        } catch (err) {
          setTopicDetails((prev) => ({ ...prev, [numId]: { error: describeError(err).text } }));
        }
      }
    } else if (item.assetKind === 'doc_digest' && Number.isInteger(numId) && numId > 0) {
      if (!sourceSnippets[numId]?.text && !sourceSnippets[numId]?.loading) {
        setSourceSnippets((prev) => ({ ...prev, [numId]: { loading: true } }));
        try {
          const doc = await readKnowledge(numId, { maxChars: 1200 });
          setSourceSnippets((prev) => ({
            ...prev,
            [numId]: { text: doc.text, path: doc.path || undefined },
          }));
        } catch (err) {
          setSourceSnippets((prev) => ({ ...prev, [numId]: { error: describeError(err).text } }));
        }
      }
    }
  };

  const handleRetire = async (rule: Rule) => {
    setRetiringRuleId(rule.id);
    try {
      await onRetireRule(rule);
    } finally {
      setRetiringRuleId(null);
    }
  };

  const handleRecompileTopic = async (topicId: number) => {
    setRecompilingTopicId(topicId);
    setRecompileFeedback((prev) => {
      const next = { ...prev };
      delete next[topicId];
      return next;
    });
    try {
      const res = await recompileTopicApi(topicId);
      const fresh = await getTopic(topicId).catch(() => null);
      if (fresh) {
        setTopicDetails((prev) => ({ ...prev, [topicId]: { data: fresh } }));
      }
      const ver = fresh?.verification ?? res.topic.verification;
      const msg =
        ver === 'verified'
          ? pick('Knowledge updated and code citations verified.', '已重新生成并通过代码引用核验。')
          : ver === 'conflicted'
            ? pick(
                `Updated, but source conflicts remain: ${fresh?.conflictNote ?? ''}`,
                `已重新生成，但文档来源仍存在冲突：${fresh?.conflictNote ?? ''}`,
              )
            : pick('Knowledge updated (awaiting code citation verification).', '已重新生成，等待代码引用核验。');
      setRecompileFeedback((prev) => ({
        ...prev,
        [topicId]: { tone: ver === 'conflicted' ? 'warn' : 'ok', text: msg },
      }));
      onNotice?.(msg);
    } catch (err) {
      const info = describeError(err);
      const isAiDisabled =
        info.text.toLowerCase().includes('ai is not configured') ||
        info.text.toLowerCase().includes('ai_disabled');
      setRecompileFeedback((prev) => ({
        ...prev,
        [topicId]: {
          tone: 'err',
          text: isAiDisabled
            ? pick(
                'AI provider is not configured. Existing knowledge content was kept.',
                '尚未配置 AI 模型，已保留原有知识内容。请先在系统设置中配置 AI。',
              )
            : pick(
                `Regeneration failed (existing content kept): ${info.text}`,
                `重新生成失败（已保留原内容）：${info.text}`,
              ),
          needsAiConfig: isAiDisabled,
        },
      }));
      onNotice?.(info.text);
    } finally {
      setRecompilingTopicId(null);
    }
  };

  const renderAssetDetail = (item: EvalMemoryGovernanceItem) => {
    const numId = Number(item.assetId);

    if (item.assetKind === 'rule') {
      const rule = Number.isInteger(numId) ? rulesById.get(numId) : undefined;
      if (!rule) {
        return (
          <div className="eval-asset-detail muted">
            {pick(
              'Original rule record was removed or is unavailable; historical stats are preserved.',
              '原规则记录已删除或暂不可用，此处保留历史统计。',
            )}
          </div>
        );
      }
      const isRetired = rule.status !== 'active' && rule.status !== 'candidate';
      return (
        <div className="eval-asset-detail">
          <div className="eval-asset-meta">
            <span className="badge">
              {isRetired
                ? pick('Retired', '当前已停用')
                : rule.status === 'active'
                  ? pick('Active', '生效中')
                  : pick('Candidate', '候选')}
            </span>
            <span className="muted mono">
              {pick(
                `Period stats: Helped ${item.helpedCount} · Misled ${item.misleadingStaleCount} · False Trigger ${item.falseTriggerCount}`,
                `本期记录：帮助 ${item.helpedCount} 次 · 误导 ${item.misleadingStaleCount} 次 · 误触发 ${item.falseTriggerCount} 次`,
              )}
            </span>
          </div>
          {rule.cue || (rule.cueGlobs?.length ?? 0) > 0 ? (
            <p className="eval-asset-field">
              <strong>{pick('When it triggers', '什么时候触发')}：</strong>
              <span>{rule.cue ?? ''}</span>
              {(rule.cueGlobs?.length ?? 0) > 0 ? (
                <code className="mono" style={{ marginLeft: 6 }}>
                  {rule.cueGlobs!.join(', ')}
                </code>
              ) : null}
            </p>
          ) : null}
          <p className="eval-asset-field">
            <strong>{pick('Problem it guards against', '要解决什么问题')}：</strong>
            {rule.mechanism}
          </p>
          <p className="eval-asset-field">
            <strong>{pick('Instruction injected to model', '模型收到的要求')}：</strong>
            {rule.action}
          </p>
          {localLaunchEnabled && !isRetired ? (
            <div className="eval-asset-actions">
              <button
                type="button"
                className="btn btn-quiet"
                disabled={retiringRuleId === rule.id}
                onClick={() => void handleRetire(rule)}
              >
                {retiringRuleId === rule.id
                  ? pick('Retiring…', '停用中…')
                  : pick('Retire Rule', '停用这条规则')}
              </button>
              <span className="muted" style={{ fontSize: 11.5 }}>
                {pick(
                  'Stops future injections and prevents auto-resurrection.',
                  '停用后后续任务不再注入，并阻止同类规则自动复活。',
                )}
              </span>
            </div>
          ) : null}
        </div>
      );
    }

    if (item.assetKind === 'topic') {
      const state = Number.isInteger(numId) ? topicDetails[numId] : undefined;
      const fb = Number.isInteger(numId) ? recompileFeedback[numId] : undefined;
      if (!state || state.loading) {
        return <div className="eval-asset-detail muted">{pick('Loading topic details…', '正在加载知识详情…')}</div>;
      }
      if (state.error || !state.data) {
        return (
          <div className="eval-asset-detail muted">
            {state.error ?? pick('Original topic is unavailable.', '原知识记录已删除或暂不可用。')}
          </div>
        );
      }
      const topic = state.data;
      return (
        <div className="eval-asset-detail">
          <div className="eval-asset-meta">
            <span className="badge">
              {topic.verification === 'verified' && topic.staleCode === 0 && !topic.summaryStale
                ? pick('Verified & Fresh', '已核验 · 最新')
                : topic.verification === 'conflicted'
                  ? pick('Conflicted', '存在冲突')
                  : pick('Needs Update', '需要更新')}
            </span>
            {topic.codeRefs > 0 ? (
              <span className="muted mono">
                {pick(
                  `${topic.staleCode}/${topic.codeRefs} code refs changed`,
                  `${topic.codeRefs} 个代码引用中有 ${topic.staleCode} 个已变化`,
                )}
              </span>
            ) : null}
            {topic.staleEvidence > 0 ? (
              <span className="muted mono">
                {pick(`${topic.staleEvidence} source docs changed`, `${topic.staleEvidence} 份源文档已变化`)}
              </span>
            ) : null}
          </div>
          {topic.conflictNote ? (
            <p className="eval-asset-field" style={{ color: 'var(--warn)' }}>
              <strong>{pick('Conflict', '冲突说明')}：</strong>
              {topic.conflictNote}
            </p>
          ) : null}
          <p className="eval-asset-summary">
            {topic.summary?.trim() || pick('No compiled summary yet.', '暂无已编译摘要。')}
          </p>
          {topic.evidence.length > 0 ? (
            <div className="eval-asset-sources">
              <strong style={{ fontSize: 12 }}>{pick('Source materials', '引用材料')}</strong>
              <ul>
                {topic.evidence.slice(0, 6).map((ev, idx) => (
                  <li key={`${ev.sourceId}:${ev.ordinal}:${idx}`}>
                    <code className="mono">{ev.path}</code>
                    <span className="muted"> · {ev.heading}</span>
                    {!ev.fresh ? (
                      <span className="eval-verdict-tag is-misleading_stale" style={{ marginLeft: 6 }}>
                        {pick('Changed', '内容已变化')}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {fb ? (
            <div
              className={`eval-asset-feedback is-${fb.tone}`}
              role="status"
            >
              <span>{fb.text}</span>
              {fb.needsAiConfig ? (
                <button
                  type="button"
                  className="eval-link-btn"
                  style={{ marginLeft: 8 }}
                  onClick={onNavigateSettings}
                >
                  {pick('Open System Settings →', '前往系统设置 →')}
                </button>
              ) : null}
            </div>
          ) : null}
          {localLaunchEnabled ? (
            <div className="eval-asset-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={recompilingTopicId === topic.id}
                onClick={() => void handleRecompileTopic(topic.id)}
              >
                {recompilingTopicId === topic.id
                  ? pick('Regenerating…', '正在重新生成并校验…')
                  : pick('Regenerate Knowledge', '重新生成知识')}
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    if (item.assetKind === 'root_cause') {
      const rc = Number.isInteger(numId) ? rootCausesById.get(numId) : undefined;
      return (
        <div className="eval-asset-detail">
          {rc ? (
            <>
              <p className="eval-asset-field">
                <strong>{pick('Root cause mechanism', '失效机理')}：</strong>
                {rc.mechanism}
              </p>
              {rc.avoidance ? (
                <p className="eval-asset-field">
                  <strong>{pick('Avoidance', '规避措施')}：</strong>
                  {rc.avoidance}
                </p>
              ) : null}
            </>
          ) : (
            <span className="muted">
              {pick('Root cause details unavailable.', '原根因记录暂不可用。')}
            </span>
          )}
        </div>
      );
    }

    if (item.assetKind === 'doc_digest') {
      const st = Number.isInteger(numId) ? sourceSnippets[numId] : undefined;
      return (
        <div className="eval-asset-detail">
          {st?.loading ? (
            <span className="muted">{pick('Loading source snippet…', '正在加载文档片段…')}</span>
          ) : st?.text ? (
            <>
              {st.path ? <code className="mono">{st.path}</code> : null}
              <p className="eval-asset-summary">{st.text}</p>
            </>
          ) : (
            <span className="muted">
              {st?.error ?? pick('Document source unavailable.', '原文档暂不可用。')}
            </span>
          )}
        </div>
      );
    }

    return (
      <div className="eval-asset-detail muted">
        {pick(
          `Session handoff record #${item.assetId} · Helped ${item.helpedCount} · Misled ${item.misleadingStaleCount} · False trigger ${item.falseTriggerCount}.`,
          `会话交接记录 #${item.assetId} · 帮助 ${item.helpedCount} 次 · 误导 ${item.misleadingStaleCount} 次 · 误触发 ${item.falseTriggerCount} 次。`,
        )}
      </div>
    );
  };

  const renderGovColumn = (
    boardId: 'helpful' | 'stale' | 'noisy',
    title: string,
    subtitle: string,
    items: EvalMemoryGovernanceItem[],
    emptyText: string,
  ) => {
    const showAll = Boolean(showAllByBoard[boardId]);
    const visible = showAll ? items : items.slice(0, 3);
    return (
      <div className="eval-gov-col">
        <div className="eval-gov-col-head">
          <h3>{title}</h3>
          <p className="muted">{subtitle}</p>
        </div>
        {items.length === 0 ? (
          <p className="muted" style={{ fontSize: 12.5 }}>{emptyText}</p>
        ) : (
          <>
            <ul className="eval-gov-list">
              {visible.map((m) => {
                const key = `${boardId}:${m.assetKind}:${m.assetId}`;
                const isOpen = expandedKey === key;
                const rule = m.assetKind === 'rule' ? rulesById.get(Number(m.assetId)) : undefined;
                const isRetiredRule = Boolean(
                  rule && rule.status !== 'active' && rule.status !== 'candidate',
                );
                const reasonText =
                  boardId === 'helpful'
                    ? pick(`Helped ${m.helpedCount}×`, `帮助 ${m.helpedCount} 次`)
                    : boardId === 'stale'
                      ? m.misleadingStaleCount > 0 && m.codeRefFresh === false
                        ? pick(
                            `Code changed · misled ${m.misleadingStaleCount}×`,
                            `引用代码已变化 · 误导 ${m.misleadingStaleCount} 次`,
                          )
                        : m.misleadingStaleCount > 0
                          ? pick(`Misled ${m.misleadingStaleCount}×`, `出现 ${m.misleadingStaleCount} 次误导`)
                          : pick('Code changed · needs review', '引用代码已变化，需要更新')
                      : pick(`False triggered ${m.falseTriggerCount}×`, `误触发 ${m.falseTriggerCount} 次`);

                return (
                  <li key={key} className="eval-gov-item">
                    <button
                      type="button"
                      className="eval-gov-item-btn"
                      aria-expanded={isOpen}
                      onClick={() => void toggleAsset(boardId, m)}
                    >
                      <div className="eval-gov-item-title">
                        <strong>{m.title}</strong>
                        <span className="eval-dim-caret muted">{isOpen ? '▴' : '▾'}</span>
                      </div>
                      <div className="eval-gov-item-sub">
                        <span
                          className={`eval-verdict-tag ${
                            boardId === 'helpful'
                              ? 'is-helped'
                              : boardId === 'stale'
                                ? 'is-misleading_stale'
                                : 'is-false_trigger'
                          }`}
                        >
                          {reasonText}
                        </span>
                        <span className="muted">
                          {assetKindLabel(m.assetKind, pick)}
                          {m.projectKey ? ` · ${repoShortName(m.projectKey)}` : ''}
                        </span>
                        {isRetiredRule ? (
                          <span className="badge">{pick('Retired', '已停用')}</span>
                        ) : null}
                      </div>
                    </button>
                    {isOpen ? renderAssetDetail(m) : null}
                  </li>
                );
              })}
            </ul>
            {items.length > 3 ? (
              <button
                type="button"
                className="eval-link-btn"
                style={{ marginTop: 6, fontSize: 12 }}
                onClick={() =>
                  setShowAllByBoard((prev) => ({ ...prev, [boardId]: !prev[boardId] }))
                }
              >
                {showAll
                  ? pick('Show top 3', '收起')
                  : pick(`Show all (${items.length})`, `展开全部（${items.length}）`)}
              </button>
            ) : null}
          </>
        )}
      </div>
    );
  };

  const contrastSection = (
    <section className="evo-card" aria-label={pick('Memory Impact Contrast', '记忆到底有没有帮助')}>
      <div className="evo-card-head">
        <div>
          <h2>{pick('Did NavMark Memory Help?', '记忆到底有没有帮助？')}</h2>
          <p className="muted">
            {pick(
              'Compares sessions in the same project and difficulty level with memory records vs without. Each group needs at least 5 sessions before showing directional comparisons.',
              '在同一个项目、同等难度的任务中，对比「有记忆记录」与「无记忆记录」两组的阅读、纠正、返工和代码保留差异。每组各满 5 场后展示初步对比。',
            )}
          </p>
        </div>
      </div>

      {contrastBuckets.length === 0 ? (
        <p className="muted">
          {pick(
            'No same-project comparison data yet. Sessions will populate automatically as you work.',
            '暂无同项目同难度对照样本，随着日常开发会自动积累。',
          )}
        </p>
      ) : (
        <div className="evo-panel-stack">
          {matureBuckets.map((b) => {
            const corrDelta =
              b.avgCorrectionTurnsTouched !== null && b.avgCorrectionTurnsUntouched !== null
                ? Number((b.avgCorrectionTurnsTouched - b.avgCorrectionTurnsUntouched).toFixed(2))
                : null;
            const summaryBits: string[] = [];
            if (b.readsBeforeEditDelta !== null && b.readsBeforeEditDelta !== 0) {
              summaryBits.push(
                b.readsBeforeEditDelta < 0
                  ? pick(
                      `${Math.abs(b.readsBeforeEditDelta)} fewer pre-edit reads`,
                      `首次修改前少读 ${Math.abs(b.readsBeforeEditDelta)} 次`,
                    )
                  : pick(
                      `${b.readsBeforeEditDelta} more pre-edit reads`,
                      `首次修改前多读 ${b.readsBeforeEditDelta} 次`,
                    ),
              );
            }
            if (b.reworkRateDelta !== null && b.reworkRateDelta !== 0) {
              const pts = Math.abs(b.reworkRateDelta * 100).toFixed(1);
              summaryBits.push(
                b.reworkRateDelta < 0
                  ? pick(`rework rate ${pts} pp lower`, `返工率低 ${pts} 个百分点`)
                  : pick(`rework rate ${pts} pp higher`, `返工率高 ${pts} 个百分点`),
              );
            }
            return (
              <div key={`${b.projectKey}:${b.difficultyTier}`} className="eval-contrast-card">
                <div className="eval-contrast-head">
                  <strong>
                    {repoShortName(b.projectKey)} · {tierHumanLabel(b.difficultyTier, pick)}
                  </strong>
                  <span className="muted mono" style={{ fontSize: 12 }}>
                    {pick(
                      `With memory ${b.touchedCount} · Without ${b.untouchedCount}`,
                      `有记忆记录 ${b.touchedCount} 场 · 无记忆记录 ${b.untouchedCount} 场`,
                    )}
                  </span>
                </div>
                {summaryBits.length > 0 ? (
                  <p className="eval-contrast-summary">
                    {pick(
                      `Observed difference in sessions with memory: ${summaryBits.join(', ')}.`,
                      `初步观察：有记忆记录的一组${summaryBits.join('，')}。`,
                    )}
                  </p>
                ) : null}
                <table className="eval-table">
                  <thead>
                    <tr>
                      <th>{pick('Metric', '指标')}</th>
                      <th>{pick('With Memory', '有记忆记录')}</th>
                      <th>{pick('Without Memory', '无记忆记录')}</th>
                      <th>{pick('Observed Diff', '两组差异')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>{pick('Reads before first edit (median)', '首次修改前的阅读次数')}</td>
                      <td className="mono">{b.medianReadsBeforeEditTouched ?? pick('No data', '暂无')}</td>
                      <td className="mono">{b.medianReadsBeforeEditUntouched ?? pick('No data', '暂无')}</td>
                      <td className="mono">
                        {b.readsBeforeEditDelta === null
                          ? pick('Waiting', '待积累')
                          : b.readsBeforeEditDelta < 0
                            ? pick(`${Math.abs(b.readsBeforeEditDelta)} fewer`, `少 ${Math.abs(b.readsBeforeEditDelta)} 次`)
                            : b.readsBeforeEditDelta > 0
                              ? pick(`+${b.readsBeforeEditDelta}`, `多 ${b.readsBeforeEditDelta} 次`)
                              : pick('Same', '持平')}
                      </td>
                    </tr>
                    <tr>
                      <td>{pick('Avg human correction turns', '平均人工纠正轮次')}</td>
                      <td className="mono">{b.avgCorrectionTurnsTouched ?? pick('No data', '暂无')}</td>
                      <td className="mono">{b.avgCorrectionTurnsUntouched ?? pick('No data', '暂无')}</td>
                      <td className="mono">
                        {corrDelta === null
                          ? pick('Waiting', '待积累')
                          : corrDelta < 0
                            ? pick(`${Math.abs(corrDelta)} fewer`, `少 ${Math.abs(corrDelta)} 轮`)
                            : corrDelta > 0
                              ? pick(`+${corrDelta}`, `多 ${corrDelta} 轮`)
                              : pick('Same', '持平')}
                      </td>
                    </tr>
                    <tr>
                      <td>{pick('Rework rate', '返工率')}</td>
                      <td className="mono">
                        {b.reworkRateTouched !== null ? fmtPct(b.reworkRateTouched) : pick('Awaiting acceptance', '待验收')}
                      </td>
                      <td className="mono">
                        {b.reworkRateUntouched !== null ? fmtPct(b.reworkRateUntouched) : pick('Awaiting acceptance', '待验收')}
                      </td>
                      <td className="mono">
                        {b.reworkRateDelta === null
                          ? pick('Awaiting acceptance', '待验收')
                          : b.reworkRateDelta < 0
                            ? pick(`−${(Math.abs(b.reworkRateDelta) * 100).toFixed(1)} pp`, `低 ${(Math.abs(b.reworkRateDelta) * 100).toFixed(1)} 个百分点`)
                            : b.reworkRateDelta > 0
                              ? pick(`+${(b.reworkRateDelta * 100).toFixed(1)} pp`, `高 ${(b.reworkRateDelta * 100).toFixed(1)} 个百分点`)
                              : pick('Same', '持平')}
                      </td>
                    </tr>
                    <tr>
                      <td>{pick('7-day code retention', '7 天代码保留率')}</td>
                      <td className="mono">
                        {b.survival7dTouched !== null ? fmtPct(b.survival7dTouched) : pick('Observing', '观察中')}
                      </td>
                      <td className="mono">
                        {b.survival7dUntouched !== null ? fmtPct(b.survival7dUntouched) : pick('Observing', '观察中')}
                      </td>
                      <td className="mono">
                        {b.survival7dDelta === null
                          ? pick('Observing', '观察中')
                          : b.survival7dDelta > 0
                            ? pick(`+${(b.survival7dDelta * 100).toFixed(1)} pp`, `高 ${(b.survival7dDelta * 100).toFixed(1)} 个百分点`)
                            : b.survival7dDelta < 0
                              ? pick(`−${(Math.abs(b.survival7dDelta) * 100).toFixed(1)} pp`, `低 ${(Math.abs(b.survival7dDelta) * 100).toFixed(1)} 个百分点`)
                              : pick('Same', '持平')}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            );
          })}

          {warmingBuckets.length > 0 ? (
            <div className="eval-warming-box">
              <div className="eval-warming-head">
                <strong>
                  {matureBuckets.length === 0
                    ? pick('Collecting comparison data', '记忆对照正在积累数据')
                    : pick(
                        `${warmingBuckets.length} other project group(s) still collecting`,
                        `另有 ${warmingBuckets.length} 组项目正在积累中`,
                      )}
                </strong>
                <span className="muted" style={{ fontSize: 12 }}>
                  {pick('Need 5 with-memory and 5 without-memory sessions per group', '每组需各有 5 场「有记忆」和「无记忆」会话')}
                </span>
              </div>
              <div className="eval-warming-grid">
                {warmingBuckets.slice(0, 3).map((b) => {
                  const needT = Math.max(0, 5 - b.touchedCount);
                  const needU = Math.max(0, 5 - b.untouchedCount);
                  return (
                    <div key={`${b.projectKey}:${b.difficultyTier}`} className="eval-warming-item">
                      <div className="eval-warming-title">
                        <strong>
                          {repoShortName(b.projectKey)} · {tierHumanLabel(b.difficultyTier, pick)}
                        </strong>
                        <button
                          type="button"
                          className="eval-link-btn"
                          style={{ fontSize: 11.5 }}
                          onClick={() =>
                            onDrilldown({
                              filter: 'all',
                              projectKey: b.projectKey,
                              difficultyTier: b.difficultyTier,
                              difficultyGroup:
                                b.difficultyTier === 'L3' || b.difficultyTier === 'L4' ? 'hard' : 'routine',
                            })
                          }
                        >
                          {pick('View sessions', '查看会话')}
                        </button>
                      </div>
                      <div className="eval-warming-bars mono">
                        <div>
                          <span>
                            {pick('With memory', '有记忆记录')}: {b.touchedCount}/5
                            {needT > 0 ? pick(` (${needT} left)`, `（还差 ${needT} 场）`) : pick(' ✓', ' ✓')}
                          </span>
                          <div className="eval-bar-track">
                            <div
                              className="eval-bar-fill"
                              style={{ width: `${Math.min(100, (b.touchedCount / 5) * 100)}%` }}
                            />
                          </div>
                        </div>
                        <div>
                          <span>
                            {pick('Without memory', '无记忆记录')}: {b.untouchedCount}/5
                            {needU > 0 ? pick(` (${needU} left)`, `（还差 ${needU} 场）`) : pick(' ✓', ' ✓')}
                          </span>
                          <div className="eval-bar-track">
                            <div
                              className="eval-bar-fill is-muted"
                              style={{ width: `${Math.min(100, (b.untouchedCount / 5) * 100)}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {warmingBuckets.length > 3 ? (
                <details className="eval-inline-details" style={{ marginTop: 8 }}>
                  <summary>
                    {pick(
                      `View all ${warmingBuckets.length} warming-up groups`,
                      `查看全部 ${warmingBuckets.length} 个项目积累进度`,
                    )}
                  </summary>
                  <ul className="evo-compact-list" style={{ marginTop: 6 }}>
                    {warmingBuckets.slice(3).map((b) => (
                      <li key={`${b.projectKey}:${b.difficultyTier}`} className="evo-compact-row mono">
                        <span>
                          {repoShortName(b.projectKey)} · {tierHumanLabel(b.difficultyTier, pick)}
                        </span>
                        <span className="muted">
                          {pick(
                            `With memory ${b.touchedCount}/5 · Without ${b.untouchedCount}/5`,
                            `有记忆 ${b.touchedCount}/5 · 无记忆 ${b.untouchedCount}/5`,
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );

  const governanceSection = (
    <section className="evo-card" aria-label={pick('Memory Asset Governance', '哪些记忆值得保留，哪些需要处理')}>
      <div className="evo-card-head">
        <div>
          <h2>{pick('Memory Asset Governance', '哪些记忆值得保留，哪些需要处理？')}</h2>
          <p className="muted">
            {pick(
              'Click any rule or knowledge topic to inspect full content, retire noisy rules, or regenerate outdated knowledge.',
              '点击任意规则或知识可展开原文详情，直接在当前页面停用误触发规则或重新生成过期知识。',
            )}
          </p>
        </div>
      </div>

      <div className="eval-gov-grid">
        {renderGovColumn(
          'helpful',
          pick('Worth Keeping', '值得保留'),
          pick('Memories confirmed helpful in real sessions', '在真实任务中明确帮到模型的记忆'),
          gov?.topHelpful ?? [],
          pick('No confirmed helpful memories yet.', '暂无已确认起到帮助的记忆。'),
        )}
        {renderGovColumn(
          'stale',
          pick('Needs Review / Update', '需要核查或更新'),
          pick('Referenced code changed or confirmed misleading in review', '引用代码已变化（待核查），或评审确认出现误导'),
          staleCombined,
          pick('No outdated memories detected.', '暂未发现需要更新的记忆。'),
        )}
        {renderGovColumn(
          'noisy',
          pick('Frequent False Triggers', '频繁误触发'),
          pick('Injected into sessions outside their true scope', '经常被塞进无关任务、白占上下文'),
          gov?.noisyFalseTrigger ?? [],
          pick('No noisy false-trigger memories detected.', '暂未发现频繁误触发的记忆。'),
        )}
      </div>
    </section>
  );

  return (
    <div className="evo-panel-stack">
      {prioritizeGovernance ? (
        <>
          {governanceSection}
          {contrastSection}
        </>
      ) : (
        <>
          {contrastSection}
          {governanceSection}
        </>
      )}
    </div>
  );
}
