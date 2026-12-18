import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  buildExecutionWaterfall,
  formatCompactTokens,
  formatRelativeTime,
  getNextPipelineStage,
  type EntityLineage,
  type PipelineCardItem,
  type PipelineInboxEvent,
  type PipelineItemDetailBundle,
  type PipelineOverviewSnapshot,
  type PipelineRuleCard,
  type PipelineSelection,
  type PipelineTopicAsset,
  type PipelineTopicDetailBundle,
} from '../../pipeline/pipelineData';
import type { ItemKeyFact } from '../../api';
import { writeBrowserClipboard } from '../../clipboard';
import { useI18n } from '../../i18n';
import { statusLabel } from '../../labels';
import { PlanetAnchor } from '../../universe/context';
import { itemNodeId } from '../../universe/model';
import { ExecutionWaterfall } from './ExecutionWaterfall';

export type InboxActionKind = 'promote' | 'ignore' | 'dispatch';

export interface PipelineInspectorProps {
  snapshot: PipelineOverviewSnapshot;
  selection: PipelineSelection;
  lineage: EntityLineage;
  itemDetail: PipelineItemDetailBundle | null;
  itemDetailLoading: boolean;
  topicDetail: PipelineTopicDetailBundle | null;
  topicDetailLoading: boolean;
  busyActionKey: string | null;
  visibleCardItemIds?: ReadonlySet<string>;
  graphNodeIds?: ReadonlySet<string> | null;
  onSelect: (selection: PipelineSelection, activateFocus?: boolean) => void;
  onNavigate: (to: string) => void;
  onOpenItem: (itemId: string) => void;
  onNotice: (text: string) => void;
  onAdvanceItem: (item: PipelineCardItem) => void;
  onRefreshPlainBrief: (itemId: string) => void;
  onInboxAction: (eventId: string, action: InboxActionKind) => void;
  onUndoStep: (stepId: number, label: string) => void;
  onRetireRule: (ruleId: number, title: string) => void;
}

type ItemInspectTab = 'combined' | 'brief';
type InboxStatusFilter = 'all' | 'pending' | 'processed' | 'ignored';

function formatRatePct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

function topicStatusBadge(topic: PipelineTopicAsset): { text: string; cls: string } {
  if (topic.verification === 'conflicted') {
    return { text: '文档冲突', cls: 'po-badge po-badge-orange' };
  }
  if (topic.summaryStale || topic.needsCompile) {
    return { text: '待重算', cls: 'po-badge po-badge-warn' };
  }
  return { text: '已验证', cls: 'po-badge po-badge-ok' };
}

function dotClassForTone(tone: 'ok' | 'accent' | 'orange' | 'warn' | 'slate'): string {
  switch (tone) {
    case 'ok':
      return 'po-dot po-dot-ok';
    case 'orange':
      return 'po-dot po-dot-orange';
    case 'warn':
      return 'po-dot po-dot-warn';
    case 'slate':
      return 'po-dot po-dot-slate';
    default:
      return 'po-dot po-dot-accent';
  }
}

function buildFallbackBrief(
  item: PipelineCardItem,
  detail: PipelineItemDetailBundle | null,
): {
  labels: [string, string, string, string];
  situation: string;
  symptom: string;
  cause: string;
  fix: string;
  keyFacts: ItemKeyFact[];
  isAi: boolean;
} {
  const isBug = item.kind === 'bug';
  const labels: [string, string, string, string] = isBug
    ? ['什么情况', '什么现象', '什么原因', '怎么修的']
    : ['什么背景', '要做什么', '核心做法', '目前做到哪'];

  const brief = detail?.plainBrief ?? null;
  if (brief) {
    return {
      labels,
      situation: brief.situation || item.title,
      symptom: brief.symptom || item.title,
      cause: brief.cause || '暂未整理原因说明',
      fix: brief.fix || item.latestProgress || item.nextStep || '等待进一步执行记录',
      keyFacts: brief.keyFacts ?? [],
      isAi: brief.source === 'ai',
    };
  }

  const rawDesc = detail?.itemDetail?.description?.trim() ?? '';
  const compactDesc = rawDesc.length > 140 ? `${rawDesc.slice(0, 140)}…` : rawDesc;
  const fallbackFacts: ItemKeyFact[] = [
    { key: 'project', label: '所属项目', value: item.projectLabel },
    ...(item.trackerKey ? [{ key: 'tracker', label: '工单号', value: item.trackerKey }] : []),
    ...(item.activeBranch ? [{ key: 'branch', label: '工作分支', value: item.activeBranch }] : []),
    ...(item.agentSession?.model ? [{ key: 'model', label: 'Agent 模型', value: item.agentSession.model }] : []),
  ];

  return {
    labels,
    situation: compactDesc || item.title,
    symptom: item.blockedReason
      ? `正交阻塞：${item.blockedReason}`
      : item.lastSummary || item.title,
    cause: detail?.harvest?.forensicBrief?.hypothesis
      || '暂未生成 AI 人话原因摘要，点击「重新整理」可实时提炼。',
    fix: item.latestProgress || item.nextStep || '暂无最新进展记录。',
    keyFacts: fallbackFacts,
    isAi: false,
  };
}

function renderSummaryWithCitations(
  summary: string,
  activeCiteIdx: number | null,
  onPickCite: (idx: number) => void,
): ReactNode {
  const parts = summary.split(/(\[code:\d+\])/g);
  return parts.map((part, i) => {
    const match = /^\[code:(\d+)\]$/.exec(part);
    if (!match) return <Fragment key={i}>{part}</Fragment>;
    const num = Number(match[1]);
    const idx = num - 1;
    const cls = activeCiteIdx === idx ? 'po-cite-chip po-cite-chip-active' : 'po-cite-chip';
    return (
      <button
        key={i}
        type="button"
        className={cls}
        onClick={() => onPickCite(idx)}
      >
        code:{num}
      </button>
    );
  });
}

export function PipelineInspector({
  snapshot,
  selection,
  lineage,
  itemDetail,
  itemDetailLoading,
  topicDetail,
  topicDetailLoading,
  busyActionKey,
  visibleCardItemIds,
  graphNodeIds = null,
  onSelect,
  onNavigate,
  onOpenItem,
  onNotice,
  onAdvanceItem,
  onRefreshPlainBrief,
  onInboxAction,
  onUndoStep,
  onRetireRule,
}: PipelineInspectorProps) {
  const { resolveText } = useI18n();
  const [itemTab, setItemTab] = useState<ItemInspectTab>('combined');
  const [inboxFilter, setInboxFilter] = useState<InboxStatusFilter>('all');
  const [activeCiteIdx, setActiveCiteIdx] = useState<number | null>(null);

  useEffect(() => {
    setActiveCiteIdx(null);
  }, [selection]);

  const copyText = async (text: string, label: string) => {
    const ok = await writeBrowserClipboard(text);
    onNotice(ok ? `已复制 ${label} 到剪贴板` : '复制失败，请手动选中复制');
  };

  const selectedActiveItem = useMemo((): PipelineCardItem | null => {
    if (selection.type !== 'item') return null;
    return snapshot.processing.allItems.find((it) => it.id === selection.id) ?? null;
  }, [selection, snapshot.processing.allItems]);

  const waterfallModel = useMemo(() => {
    if (!selectedActiveItem) return null;
    const matchingDetail =
      itemDetail && itemDetail.itemId === selectedActiveItem.id ? itemDetail : null;
    return buildExecutionWaterfall(
      selectedActiveItem,
      matchingDetail,
      snapshot.evolution.recentSteps,
      snapshot.intake.recentEvents,
    );
  }, [
    selectedActiveItem,
    itemDetail,
    snapshot.evolution.recentSteps,
    snapshot.intake.recentEvents,
  ]);

  /* ---------------- 1. ITEM INSPECTOR ---------------- */
  if (selection.type === 'item') {
    const item = selectedActiveItem;
    const itemAnchorId = itemNodeId(selection.id);
    const showInspectorPlanet =
      !(visibleCardItemIds?.has(selection.id) ?? false)
      && (!graphNodeIds || graphNodeIds.has(itemAnchorId));
    if (!item) {
      return (
        <aside className="po-inspector" aria-label="上下文检视器">
          <div className="po-inspector-top">
            <div className="po-inspector-kicker-row">
              <span className="po-inspector-kicker">ITEM // {selection.id}</span>
              <button
                type="button"
                className="po-btn-key po-btn-sm po-btn-accent"
                onClick={() => onOpenItem(selection.id)}
              >
                打开完整详情 →
              </button>
            </div>
            <div className="po-inspector-title-row">
              {showInspectorPlanet ? <PlanetAnchor id={itemAnchorId} size={26} /> : null}
              <div className="po-inspector-title">事项不在当前在途产线中</div>
            </div>
          </div>
          <div className="po-inspector-body">
            <div className="po-insp-card">
              <div className="po-empty-msg">
                {selection.id} 可能已归档上线或被移除，可点击上方按钮打开完整详情页。
              </div>
            </div>
          </div>
        </aside>
      );
    }

    const matchingDetail = itemDetail && itemDetail.itemId === item.id ? itemDetail : null;
    const brief = buildFallbackBrief(item, matchingDetail);
    const nextStage = getNextPipelineStage(item.status);
    const verdict = item.harvestSummary?.reviewVerdict ?? matchingDetail?.harvest?.reviewVerdict ?? null;
    const verdictBadgeCls =
      verdict === 'pass'
        ? 'po-badge po-badge-ok'
        : verdict === 'conditional'
          ? 'po-badge po-badge-warn'
          : verdict === 'block'
            ? 'po-badge po-badge-danger'
            : 'po-badge po-badge-slate';
    const advancing = busyActionKey === `advance:${item.id}`;
    const refreshingBrief = busyActionKey === `brief:${item.id}`;
    const changedFiles =
      matchingDetail?.harvest?.finalChangedFiles.length
      ?? item.harvestSummary?.changedFileCount
      ?? item.changedFileCount;
    const commitsCount =
      matchingDetail?.harvest?.commitShas.length
      ?? item.harvestSummary?.commitShasCount
      ?? 0;

    const fullBriefText = [
      `[${item.id}] ${item.title}`,
      `1. ${brief.labels[0]}：${brief.situation}`,
      `2. ${brief.labels[1]}：${brief.symptom}`,
      `3. ${brief.labels[2]}：${brief.cause}`,
      `4. ${brief.labels[3]}：${brief.fix}`,
      ...brief.keyFacts.map((f) => `- ${resolveText(f.label)}: ${f.value}`),
    ].join('\n');

    return (
      <aside className="po-inspector" aria-label="事项上下文检视器与执行瀑布流">
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">
              ITEM // {item.id}
              {item.trackerKey ? ` · ${item.trackerKey}` : ''} · {item.projectLabel}
            </span>
            <div className="po-inspector-top-actions">
              <span className="po-badge po-badge-accent">{statusLabel(item.status)}</span>
              {item.isBlocked ? (
                <span className="po-badge po-badge-solid-orange">正交阻塞</span>
              ) : null}
              {nextStage ? (
                <button
                  type="button"
                  className="po-btn-key po-btn-sm po-btn-ok"
                  disabled={advancing}
                  onClick={() => onAdvanceItem(item)}
                >
                  {advancing ? '推进中…' : `推进 → ${statusLabel(nextStage)}`}
                </button>
              ) : null}
            </div>
          </div>

          <div className="po-inspector-title-row">
            {showInspectorPlanet ? <PlanetAnchor id={itemAnchorId} size={26} /> : null}
            <div className="po-inspector-title">{item.title}</div>
          </div>

          <div className="po-inspector-badges-line po-mono">
            <span
              className="po-badge po-badge-branch"
              title={item.activeBranch ? `分支：${item.activeBranch}` : '无活跃分支'}
            >
              BRANCH {item.activeBranch ?? '—'}
            </span>
            {item.dirtyCount > 0 ? (
              <span className="po-badge po-badge-orange">DIRTY {item.dirtyCount}</span>
            ) : (
              <span className="po-badge">CLEAN</span>
            )}
            {item.agentSession?.model ? (
              <span className="po-badge po-badge-accent po-badge-model" title={item.agentSession.model}>
                {item.agentSession.model}
              </span>
            ) : null}
            <span className={verdictBadgeCls}>
              REVIEW {verdict ? verdict.toUpperCase() : 'PENDING'}
            </span>
          </div>

          <div className="po-inspector-util-bar">
            <div className="po-insp-mode-tabs" role="tablist" aria-label="检视面板视图">
              <button
                type="button"
                role="tab"
                aria-selected={itemTab === 'combined'}
                className={
                  itemTab === 'combined'
                    ? 'po-insp-mode-tab po-insp-mode-tab-active'
                    : 'po-insp-mode-tab'
                }
                title="执行瀑布流 + 人类摘要"
                onClick={() => setItemTab('combined')}
              >
                瀑布流
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={itemTab === 'brief'}
                className={
                  itemTab === 'brief'
                    ? 'po-insp-mode-tab po-insp-mode-tab-active'
                    : 'po-insp-mode-tab'
                }
                title="完整一分钟看懂摘要与关键信息表"
                onClick={() => setItemTab('brief')}
              >
                摘要
              </button>
            </div>

            <div className="po-inspector-util-actions">
              <button
                type="button"
                className="po-btn-key po-btn-sm"
                title="打开完整事项详情页"
                onClick={() => onOpenItem(item.id)}
              >
                详情 ↗
              </button>
              <button
                type="button"
                className="po-btn-key po-btn-sm"
                title="在工作台抽屉打开"
                onClick={() => onNavigate(`/workbench?item=${encodeURIComponent(item.id)}`)}
              >
                抽屉 →
              </button>
              <button
                type="button"
                className="po-btn-key po-btn-sm po-btn-accent"
                title="重新整理一分钟看懂人话摘要"
                disabled={refreshingBrief}
                onClick={() => onRefreshPlainBrief(item.id)}
              >
                {refreshingBrief ? '整理中…' : '刷新人话'}
              </button>
            </div>
          </div>
        </div>

        <div className="po-inspector-body">
          {item.blockedReason ? (
            <div className="po-alert po-alert-orange">
              <div className="po-alert-title">
                ⚠ 正交阻塞原因（保留在「{statusLabel(item.status)}」阶段列内）
              </div>
              <div>{item.blockedReason}</div>
            </div>
          ) : null}

          {itemTab === 'combined' && waterfallModel ? (
            <ExecutionWaterfall
              model={waterfallModel}
              itemId={item.id}
              blocked={item.isBlocked}
              onJumpRule={(ruleId) => onSelect({ type: 'rule', id: ruleId }, true)}
            />
          ) : null}

          {itemTab === 'brief' ? (
            <>
              <section className="po-insp-card" aria-label="一分钟看懂完整摘要">
                <div className="po-insp-card-head">
                  <span>
                    一分钟看懂 · 完整人话摘要
                    {itemDetailLoading ? ' (加载中…)' : brief.isAi ? ' (AI)' : ''}
                  </span>
                  <button
                    type="button"
                    className="po-btn-key po-btn-sm po-btn-accent"
                    onClick={() => void copyText(fullBriefText, `${item.id} 简报`)}
                  >
                    一键复制完整简报
                  </button>
                </div>
                <div className="po-brief-grid-2x2">
                  <div className="po-brief-cell">
                    <div className="po-brief-q po-mono">01 · {brief.labels[0]}</div>
                    <div className="po-brief-a">{brief.situation}</div>
                  </div>
                  <div className="po-brief-cell">
                    <div className="po-brief-q po-mono">02 · {brief.labels[1]}</div>
                    <div className="po-brief-a">{brief.symptom}</div>
                  </div>
                  <div className="po-brief-cell">
                    <div className="po-brief-q po-mono">03 · {brief.labels[2]}</div>
                    <div className="po-brief-a">{brief.cause}</div>
                  </div>
                  <div className="po-brief-cell">
                    <div className="po-brief-q po-mono">04 · {brief.labels[3]}</div>
                    <div className="po-brief-a">{brief.fix}</div>
                  </div>
                </div>
              </section>

              <section className="po-insp-card po-insp-card-flush" aria-label="关键信息表">
                <div className="po-insp-card-head">
                  <span>KEY FACTS // 可复制关键信息卡</span>
                  <span className="po-insp-card-sub">CLICK TO COPY</span>
                </div>
                {brief.keyFacts.length > 0 ? (
                  <table className="po-facts-table">
                    <tbody>
                      {brief.keyFacts.map((fact, idx) => {
                        const factLabel = resolveText(fact.label);
                        return (
                          <tr key={`${fact.key}-${idx}`}>
                            <td className="po-fact-fk">{factLabel}</td>
                            <td className="po-fact-fv">{fact.value}</td>
                            <td className="po-fact-fa">
                              <button
                                type="button"
                                className="po-btn-key po-btn-sm po-mono"
                                onClick={() => void copyText(fact.url ?? fact.value, factLabel)}
                              >
                                COPY
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <div className="po-empty-msg">暂无结构化关键信息字段</div>
                )}
              </section>
            </>
          ) : (
            <section className="po-insp-card" aria-label="一分钟看懂人类摘要">
              <div className="po-insp-card-head">
                <span>
                  一分钟看懂 · 人类摘要
                  {itemDetailLoading ? ' (加载中…)' : brief.isAi ? ' (AI)' : ''}
                </span>
                <button
                  type="button"
                  className="po-btn-key po-btn-sm po-btn-accent"
                  onClick={() => void copyText(fullBriefText, `${item.id} 简报`)}
                >
                  一键复制关键信息
                </button>
              </div>

              <div className="po-brief-list">
                <div className="po-brief-row">
                  <span className="po-brief-q">{brief.labels[0]}</span>
                  <span className="po-brief-a">{brief.situation}</span>
                </div>
                <div className="po-brief-row">
                  <span className="po-brief-q">{brief.labels[1]}</span>
                  <span className="po-brief-a">{brief.symptom}</span>
                </div>
                <div className="po-brief-row">
                  <span className="po-brief-q">{brief.labels[2]}</span>
                  <span className="po-brief-a">{brief.cause}</span>
                </div>
                <div className="po-brief-row">
                  <span className="po-brief-q">{brief.labels[3]}</span>
                  <span className="po-brief-a">{brief.fix}</span>
                </div>
              </div>

              {brief.keyFacts.length > 0 ? (
                <div className="po-facts-grid">
                  {brief.keyFacts.slice(0, 6).map((fact, idx) => {
                    const factLabel = resolveText(fact.label);
                    return (
                      <button
                        key={`${fact.key}-${idx}`}
                        type="button"
                        className="po-fact-cell po-fact-copyable"
                        title={`点击复制 ${factLabel}`}
                        onClick={() => void copyText(fact.url ?? fact.value, factLabel)}
                      >
                        <span className="po-fact-lbl">
                          <span>{factLabel}</span>
                          <span className="po-fact-copy-tag">COPY</span>
                        </span>
                        <span className="po-fact-val">{fact.value}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </section>
          )}

          <section className="po-insp-card" aria-label="交付证据与因果链路">
            <div className="po-insp-card-head">
              <span>Harvest 交付证据与电路因果链路</span>
              <span className={`${verdictBadgeCls} po-mono`}>
                {(verdict ?? 'pending').toUpperCase()} · {changedFiles}F/{commitsCount}C
              </span>
            </div>
            {item.nextStep ? <div className="po-next-step">下一步：{item.nextStep}</div> : null}
            <div className="po-lineage-links">
              {lineage.chips.map((chip, idx) => (
                <button
                  key={`${chip.label}-${idx}`}
                  type="button"
                  className="po-lineage-btn"
                  title={chip.sublabel}
                  onClick={() => onSelect(chip.selection, true)}
                >
                  <span className={dotClassForTone(chip.tone)} />
                  <span>{chip.label}</span>
                </button>
              ))}
              <button
                type="button"
                className="po-lineage-btn"
                onClick={() => onSelect({ type: 'rack' }, true)}
              >
                <span className="po-dot po-dot-accent" />
                <span>
                  算力机架 {snapshot.processing.computeQuota.activeSessions}/
                  {snapshot.processing.computeQuota.maxSessions}
                </span>
              </button>
            </div>
          </section>
        </div>
      </aside>
    );
  }

  /* ---------------- 2. STAGE INSPECTOR ---------------- */
  if (selection.type === 'stage') {
    const stageId = selection.id;
    const list = snapshot.processing.stages[stageId];
    return (
      <aside className="po-inspector" aria-label="产线阶段检视器">
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">PIPELINE STAGE // {stageId.toUpperCase()}</span>
            <span className="po-badge po-badge-accent po-mono">
              总计 {snapshot.processing.counts[stageId]} 项
            </span>
          </div>
          <div className="po-inspector-title">产线站台：{statusLabel(stageId)}</div>
        </div>
        <div className="po-inspector-body">
          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>当前站台事项列表</span>
              <span className="po-insp-card-sub">点击展开执行瀑布流</span>
            </div>
            {list.length > 0 ? (
              list.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  className="po-inbox-card po-inbox-card-clickable"
                  onClick={() => onSelect({ type: 'item', id: it.id }, true)}
                >
                  <div className="po-inbox-row">
                    <span className="po-mono po-tone-accent">{it.id}</span>
                    <span className="po-badge">{it.projectLabel}</span>
                  </div>
                  <div className="po-inbox-title">{it.title}</div>
                  {it.blockedReason ? (
                    <div className="po-inbox-meta po-tone-orange">⚠ 阻塞：{it.blockedReason}</div>
                  ) : null}
                </button>
              ))
            ) : (
              <div className="po-empty-msg">该阶段当前无在途事项</div>
            )}
          </section>
        </div>
      </aside>
    );
  }

  /* ---------------- 3. SOURCE / TRIAGE / INBOX EVENT INSPECTOR ---------------- */
  if (selection.type === 'source' || selection.type === 'triage' || selection.type === 'inbox-event') {
    const ic = snapshot.intake.counts;
    const srcBucket =
      selection.type === 'source'
        ? snapshot.intake.sources.find((s) => s.id === selection.id) ?? null
        : null;
    const baseEvents: PipelineInboxEvent[] = srcBucket
      ? srcBucket.events
      : snapshot.intake.recentEvents;
    const filteredEvents =
      inboxFilter === 'all'
        ? baseEvents
        : baseEvents.filter((ev) => ev.handlingStatus === inboxFilter);
    const focusedEventId = selection.type === 'inbox-event' ? selection.id : null;
    const orderedEvents = focusedEventId
      ? [
          ...filteredEvents.filter((e) => e.id === focusedEventId),
          ...filteredEvents.filter((e) => e.id !== focusedEventId),
        ]
      : filteredEvents;

    return (
      <aside className="po-inspector" aria-label="收件箱与认知分诊检视器">
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">BUS-01 // 消息进来 · AI 认知分诊</span>
            <span className="po-badge po-badge-ok po-mono">实时同步</span>
          </div>
          <div className="po-inspector-title">
            {srcBucket ? `信号源：${srcBucket.label}` : 'AI 认知分诊路由 (Triage Router)'}
          </div>
          <div className="po-filter-row" role="group" aria-label="收件箱状态筛选">
            <button
              type="button"
              className={inboxFilter === 'all' ? 'po-btn-key po-btn-sm po-btn-accent' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('all')}
            >
              全部 ({baseEvents.length})
            </button>
            <button
              type="button"
              className={inboxFilter === 'pending' ? 'po-btn-key po-btn-sm po-btn-orange' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('pending')}
            >
              待处理 ({ic.pending})
            </button>
            <button
              type="button"
              className={inboxFilter === 'processed' ? 'po-btn-key po-btn-sm po-btn-ok' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('processed')}
            >
              自动解决 ({ic.processed})
            </button>
            <button
              type="button"
              className={inboxFilter === 'ignored' ? 'po-btn-key po-btn-sm po-btn-warn' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('ignored')}
            >
              拦截噪声 ({ic.ignored})
            </button>
            <button
              type="button"
              className="po-btn-key po-btn-sm"
              onClick={() => onNavigate('/inbox')}
            >
              收件箱 →
            </button>
          </div>
        </div>

        <div className="po-inspector-body">
          <div className="po-hard-rule-note">
            硬约束：Web 端不提供手工新建表单，所有研发事项由分诊「入队处理」或 CLI / Agent 自动流转产生。
          </div>

          {orderedEvents.length > 0 ? (
            orderedEvents.slice(0, 15).map((ev) => {
              const isHighlighted = focusedEventId === ev.id;
              const stCls =
                ev.handlingStatus === 'pending'
                  ? 'po-badge po-badge-orange'
                  : ev.handlingStatus === 'processed'
                    ? 'po-badge po-badge-ok'
                    : 'po-badge po-badge-slate';
              const stLabel =
                ev.handlingStatus === 'pending'
                  ? '待处理'
                  : ev.handlingStatus === 'processed'
                    ? '已处理'
                    : '已忽略';
              const kindCls =
                ev.kind === 'bug'
                  ? 'po-badge po-badge-orange po-mono'
                  : ev.kind === 'requirement'
                    ? 'po-badge po-badge-accent po-mono'
                    : 'po-badge po-badge-slate po-mono';
              const linkedItemId = ev.linkedItemId ?? null;
              const isBusy = busyActionKey?.startsWith(`inbox:${ev.id}:`) ?? false;

              return (
                <div
                  key={ev.id}
                  className={isHighlighted ? 'po-inbox-card po-inbox-card-active' : 'po-inbox-card'}
                >
                  <div className="po-inbox-row">
                    <div className="po-inbox-tags">
                      <span className="po-mono">{ev.id.slice(0, 10)}</span>
                      <span className={kindCls}>{ev.kind}</span>
                      {ev.trackerKey ? (
                        <span className="po-badge po-badge-accent po-mono">{ev.trackerKey}</span>
                      ) : null}
                    </div>
                    <span className={stCls}>{stLabel}</span>
                  </div>

                  <div className="po-inbox-title">{ev.title}</div>
                  <div className="po-inbox-meta">
                    {ev.channelName} · {ev.sender || '未知发送人'} · {ev.messageCount} 条消息 ·{' '}
                    {formatRelativeTime(ev.lastTsMs || ev.updatedAt)}
                  </div>
                  {ev.summary ? <div className="po-inbox-summary">{ev.summary}</div> : null}

                  {ev.dispatchedSessionId ? (
                    <div className="po-mono po-tone-accent">
                      ● Agent 会话处理中 ({ev.dispatchedSessionId.slice(0, 8)})
                      {ev.linkedItemId ? ` → ${ev.linkedItemId}` : ''}
                    </div>
                  ) : ev.lastDispatchFailure ? (
                    <div className="po-mono" style={{ color: 'var(--danger)' }}>
                      ✕ 派单失败：{ev.lastDispatchFailure.error}
                    </div>
                  ) : null}

                  <div className="po-inbox-actions">
                    {ev.handlingStatus === 'pending' ? (
                      <>
                        <button
                          type="button"
                          className="po-btn-key po-btn-sm po-btn-ok"
                          disabled={isBusy}
                          onClick={() => onInboxAction(ev.id, 'promote')}
                        >
                          入队处理
                        </button>
                        <button
                          type="button"
                          className="po-btn-key po-btn-sm"
                          disabled={isBusy}
                          onClick={() => onInboxAction(ev.id, 'ignore')}
                        >
                          标为噪声
                        </button>
                        <button
                          type="button"
                          className="po-btn-key po-btn-sm po-btn-accent"
                          disabled={isBusy}
                          onClick={() => onInboxAction(ev.id, 'dispatch')}
                        >
                          派发 Agent 处理
                        </button>
                      </>
                    ) : ev.lastDispatchFailure && !ev.dispatchedSessionId ? (
                      <button
                        type="button"
                        className="po-btn-key po-btn-sm po-btn-accent"
                        disabled={isBusy}
                        onClick={() => onInboxAction(ev.id, 'dispatch')}
                      >
                        重试派发
                      </button>
                    ) : null}
                    {linkedItemId ? (
                      <button
                        type="button"
                        className="po-lineage-btn"
                        onClick={() => {
                          const existsInActive = snapshot.processing.allItems.some(
                            (x) => x.id === linkedItemId,
                          );
                          if (existsInActive) onSelect({ type: 'item', id: linkedItemId }, true);
                          else onOpenItem(linkedItemId);
                        }}
                      >
                        查看 {linkedItemId} →
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })
          ) : (
            <div className="po-insp-card">
              <div className="po-empty-msg">该筛选条件下暂无信号事件</div>
            </div>
          )}
        </div>
      </aside>
    );
  }

  /* ---------------- 4. COMPUTE RACK INSPECTOR ---------------- */
  if (selection.type === 'rack') {
    const q = snapshot.processing.computeQuota;
    const threadedItems = snapshot.processing.allItems.filter((it) => it.agentSession !== null);
    return (
      <aside className="po-inspector" aria-label="算力机架检视器">
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">RACK-02 // COMPUTE &amp; WORKTREE QUOTA</span>
            <span className="po-badge po-badge-accent po-mono">隔离运行中</span>
          </div>
          <div className="po-inspector-title">Agent &amp; Worktree 算力机架</div>
        </div>

        <div className="po-inspector-body">
          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>并发配额与磁盘隔离状态</span>
              <button
                type="button"
                className="po-btn-key po-btn-sm"
                onClick={() => onNavigate('/system')}
              >
                系统配额设置 →
              </button>
            </div>
            <div className="po-facts-grid">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">活跃会话</div>
                <div className="po-fact-val">
                  {q.activeSessions} / {q.maxSessions}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">受控 Worktree</div>
                <div className="po-fact-val">
                  {q.activeManagedWorktrees} / {q.maxGlobalWorktrees}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">可归档空闲会话</div>
                <div className="po-fact-val">{q.archivableIdleSessions} 个</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">脏 Worktree</div>
                <div className={q.staleDirtyWorktrees > 0 ? 'po-fact-val po-tone-orange' : 'po-fact-val po-tone-ok'}>
                  {q.staleDirtyWorktrees} {q.staleDirtyWorktrees > 0 ? '(待清理)' : '(干净)'}
                </div>
              </div>
            </div>
          </section>

          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>挂载中的活跃会话（点击看瀑布流）</span>
              <span className="po-insp-card-sub">LIVE SESSIONS</span>
            </div>
            {threadedItems.length > 0 ? (
              threadedItems.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  className="po-inbox-card po-inbox-card-clickable"
                  onClick={() => onSelect({ type: 'item', id: it.id }, true)}
                >
                  <div className="po-inbox-row">
                    <span className="po-mono po-tone-accent">
                      {it.agentSession?.sessionId.slice(0, 10)} → {it.id}
                    </span>
                    <span
                      className={
                        it.agentSession?.status === 'running'
                          ? 'po-badge po-badge-orange po-mono'
                          : 'po-badge po-badge-warn po-mono'
                      }
                    >
                      {it.agentSession?.model ?? it.agentSession?.status ?? 'active'}
                    </span>
                  </div>
                  <div className="po-inbox-meta po-mono">
                    {it.activeBranch ?? '主分支'} · 改动 {it.dirtyCount} 文件
                  </div>
                  {it.agentSession?.lastAssistantSnippet ? (
                    <div className="po-inbox-summary">{it.agentSession.lastAssistantSnippet}</div>
                  ) : null}
                </button>
              ))
            ) : (
              <div className="po-empty-msg">当前无绑定在途事项的 Agent 会话</div>
            )}
          </section>

          {snapshot.processing.standaloneSessions.length > 0 ? (
            <section className="po-insp-card">
              <div className="po-insp-card-head">
                <span>独立 Agent 会话</span>
                <span className="po-insp-card-sub">
                  {snapshot.processing.standaloneSessions.length} 个
                </span>
              </div>
              {snapshot.processing.standaloneSessions.slice(0, 6).map((th) => (
                <div key={th.sessionId} className="po-inbox-card">
                  <div className="po-inbox-row">
                    <span className="po-mono">{th.sessionId.slice(0, 12)}</span>
                    <span className="po-badge po-mono">{th.status}</span>
                  </div>
                  <div className="po-inbox-title">{th.title || th.branch || '未命名会话'}</div>
                </div>
              ))}
            </section>
          ) : null}
        </div>
      </aside>
    );
  }

  /* ---------------- 5. ARCHIVE & NOISE INSPECTOR ---------------- */
  if (selection.type === 'archive' || selection.type === 'noise') {
    const p24 = snapshot.archived.pulse24h;
    const isNoise = selection.type === 'noise';
    return (
      <aside className="po-inspector" aria-label="归档与噪声检视器">
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">
              OUT-03 // {isNoise ? '噪声排出终端' : '问题归档 · 0ms 可撤销闭环'}
            </span>
            <span className="po-badge po-badge-ok po-mono">
              7日 +{snapshot.archived.recentReleasedCount7d}
            </span>
          </div>
          <div className="po-inspector-title">
            {isNoise
              ? `噪声排出终端 (已拦截 ${snapshot.archived.filteredNoiseCount})`
              : '已上线归档与 24h 自主脉搏'}
          </div>
        </div>

        <div className="po-inspector-body">
          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>24h 自主执行脉搏 (EvolutionPulse24h)</span>
              <span className="po-badge po-badge-ok">运行正常</span>
            </div>
            <div className="po-facts-grid-3">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">自动分诊</div>
                <div className="po-fact-val po-tone-accent">{p24.autoInboxResolved}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">自动流转</div>
                <div className="po-fact-val po-tone-ok">{p24.autoLifecycleMoved}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">规则守护</div>
                <div className="po-fact-val po-tone-orange">{p24.rulesGuardedSessions}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">生效 / 淘汰</div>
                <div className="po-fact-val">
                  +{p24.rulesAutoActivated} / -{p24.rulesAutoRetired}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">自愈修复</div>
                <div className="po-fact-val">{p24.selfHealFixed}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">反例学习</div>
                <div className="po-fact-val po-tone-warn">{p24.negativeSamplesLearned}</div>
              </div>
            </div>
          </section>

          {p24.recentUndoableSteps.length > 0 ? (
            <section className="po-insp-card">
              <div className="po-insp-card-head">
                <span>24h 可 0ms 撤销自动化动作</span>
                <span className="po-insp-card-sub">ZERO-MODAL UNDO</span>
              </div>
              {p24.recentUndoableSteps.map((st) => {
                const isUndoing = busyActionKey === `undo:${st.id}`;
                return (
                  <div key={st.id} className="po-inbox-card">
                    <div className="po-inbox-row">
                      <span className="po-mono po-tone-accent">
                        #{st.id} · {st.module}
                      </span>
                      <span className="po-mono po-tone-muted">{formatRelativeTime(st.createdAt)}</span>
                    </div>
                    <div className="po-inbox-title">{st.title}</div>
                    <div className="po-inbox-actions">
                      <button
                        type="button"
                        className="po-btn-key po-btn-sm po-btn-orange"
                        disabled={isUndoing}
                        onClick={() => onUndoStep(st.id, st.title)}
                      >
                        {isUndoing ? '撤销中…' : '↩ 0ms 一键撤销'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          ) : null}

          {isNoise ? (
            <section className="po-insp-card">
              <div className="po-insp-card-head">
                <span>近期拦截的噪声消息</span>
                <span className="po-insp-card-sub">{snapshot.archived.recentNoiseEvents.length} 条</span>
              </div>
              {snapshot.archived.recentNoiseEvents.length > 0 ? (
                snapshot.archived.recentNoiseEvents.map((ev) => (
                  <div key={ev.id} className="po-inbox-card">
                    <div className="po-inbox-row">
                      <span className="po-mono">{ev.id.slice(0, 10)}</span>
                      <span className="po-badge po-badge-slate">已忽略</span>
                    </div>
                    <div className="po-inbox-title">{ev.title}</div>
                    <div className="po-inbox-meta">
                      {ev.channelName} · {formatRelativeTime(ev.lastTsMs || ev.updatedAt)}
                    </div>
                  </div>
                ))
              ) : (
                <div className="po-empty-msg">暂无已拦截噪声样本</div>
              )}
            </section>
          ) : (
            <section className="po-insp-card">
              <div className="po-insp-card-head">
                <span>近期已上线归档</span>
                <span className="po-insp-card-sub">{snapshot.archived.recentReleased.length} 项</span>
              </div>
              {snapshot.archived.recentReleased.length > 0 ? (
                snapshot.archived.recentReleased.slice(0, 12).map((r) => (
                  <div key={r.id} className="po-inbox-card">
                    <div className="po-inbox-row">
                      <div className="po-inbox-tags">
                        <span className="po-mono po-tone-ok">{r.id}</span>
                        <span className="po-badge">{r.projectLabel}</span>
                      </div>
                      <span className="po-mono po-tone-muted">{formatRelativeTime(r.updatedAt)}</span>
                    </div>
                    <div className="po-inbox-title">{r.title}</div>
                    <div className="po-inbox-actions">
                      <button
                        type="button"
                        className="po-btn-key po-btn-sm"
                        onClick={() => onOpenItem(r.id)}
                      >
                        详情 ↗
                      </button>
                      {r.distilledRuleIds.map((rid) => (
                        <button
                          key={rid}
                          type="button"
                          className="po-lineage-btn"
                          onClick={() => onSelect({ type: 'rule', id: rid }, true)}
                        >
                          <span className="po-dot po-dot-orange" />
                          <span>RULE-{rid}</span>
                        </button>
                      ))}
                      {r.undoableStep ? (
                        <button
                          type="button"
                          className="po-btn-key po-btn-sm po-btn-orange"
                          disabled={busyActionKey === `undo:${r.undoableStep.id}`}
                          onClick={() => onUndoStep(r.undoableStep!.id, r.undoableStep!.title)}
                        >
                          ↩ 0ms 撤销
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))
              ) : (
                <div className="po-empty-msg">暂无已上线归档记录</div>
              )}
            </section>
          )}
        </div>
      </aside>
    );
  }

  /* ---------------- 6. EXPERIENCE DISTILLER / RULE INSPECTOR ---------------- */
  if (selection.type === 'distiller' || selection.type === 'rule') {
    const highlightRuleId = selection.type === 'rule' ? selection.id : null;
    const sc = snapshot.evolution.scorecard30d;
    const dt = snapshot.evolution.dualTokens;
    const rulesToShow: PipelineRuleCard[] = [
      ...snapshot.evolution.tierARules,
      ...snapshot.evolution.tierBRules,
      ...snapshot.evolution.retiredRules.slice(0, 4),
    ];
    const orderedRules = highlightRuleId
      ? [
          ...rulesToShow.filter((r) => r.id === highlightRuleId),
          ...rulesToShow.filter((r) => r.id !== highlightRuleId),
        ]
      : rulesToShow;

    const brainPct = dt.brain.pct ?? 0;
    const agentPct = dt.agentRuntime.pct ?? 0;

    return (
      <aside className="po-inspector" aria-label="经验提炼引擎与双账本检视器">
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">LOOP-04 // 经验总结 · 闭环反馈引擎</span>
            <button
              type="button"
              className="po-btn-key po-btn-sm po-btn-orange"
              onClick={() => onNavigate('/evolution')}
            >
              自演进中心 →
            </button>
          </div>
          <div className="po-inspector-title">经验提炼引擎与物理分离双 Token 账本</div>
          <div className="po-inspector-badges po-mono">
            <span className="po-badge po-badge-orange">
              Tier A {snapshot.evolution.tierARules.length}
            </span>
            <span className="po-badge po-badge-accent">
              Tier B {snapshot.evolution.tierBRules.length}
            </span>
            <span className="po-badge po-badge-slate">
              淘汰 {snapshot.evolution.retiredRules.length}
            </span>
          </div>
        </div>

        <div className="po-inspector-body">
          {/* Physically Separated Dual Token Ledgers — NEVER summed */}
          <section className="po-insp-card" aria-label="物理分离双 Token 账本">
            <div className="po-insp-card-head">
              <span>双 Token 账本（物理隔离 · 永不相加）</span>
              <span className="po-insp-card-sub">BRAIN ≠ AGENT</span>
            </div>
            <div className="po-dual-ledger-wrap">
              <div className="po-ledger-box po-ledger-brain">
                <div className="po-ledger-head">
                  <span className="po-mono po-tone-accent">navmark_brain</span>
                  <span className="po-badge po-badge-accent po-mono">精确</span>
                </div>
                <div className="po-ledger-pct">
                  {dt.brain.pct !== null ? `${dt.brain.pct.toFixed(1)}%` : '—'}
                </div>
                <div className="po-ledger-bar-track">
                  <div
                    className="po-ledger-bar-fill po-ledger-bar-accent"
                    style={{ width: `${Math.min(100, Math.max(0, brainPct))}%` }}
                  />
                </div>
                <div className="po-ledger-sub">
                  {formatCompactTokens(dt.brain.todayUsed)} / {formatCompactTokens(dt.brain.dailyLimit)} · 硬熔断
                </div>
              </div>

              <div className="po-ledger-neq po-ledger-neq-wide" aria-hidden="true">
                ≠
              </div>

              <div className="po-ledger-box po-ledger-agent">
                <div className="po-ledger-head">
                  <span className="po-mono po-tone-orange">agent_runtime</span>
                  <span className="po-badge po-badge-orange po-mono">
                    {dt.agentRuntime.estimated ? '估算 ~' : '实测'}
                  </span>
                </div>
                <div className="po-ledger-pct">
                  {dt.agentRuntime.estimated ? '~' : ''}
                  {dt.agentRuntime.pct !== null ? `${dt.agentRuntime.pct.toFixed(1)}%` : '—'}
                </div>
                <div className="po-ledger-bar-track">
                  <div
                    className="po-ledger-bar-fill po-ledger-bar-orange"
                    style={{ width: `${Math.min(100, Math.max(0, agentPct))}%` }}
                  />
                </div>
                <div className="po-ledger-sub">
                  {dt.agentRuntime.estimated ? '~' : ''}
                  {formatCompactTokens(dt.agentRuntime.todayUsed)} /{' '}
                  {formatCompactTokens(dt.agentRuntime.dailyAutoLimit)} · 派发护栏
                </div>
              </div>
            </div>
          </section>

          <section className="po-insp-card" aria-label="30日演进记分卡">
            <div className="po-insp-card-head">
              <span>30日演进记分卡 (EvolutionScorecard)</span>
              <span className="po-badge po-badge-ok po-mono">
                反例固化 {sc?.negativeSamples.consolidatedPolicies ?? 0}
              </span>
            </div>
            <div className="po-facts-grid-3">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">分诊精准率</div>
                <div className="po-fact-val po-tone-ok">{formatRatePct(sc?.triage.precisionRate)}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">流转精准率</div>
                <div className="po-fact-val po-tone-accent">
                  {formatRatePct(sc?.lifecycle.precisionRate)}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">执行首通率</div>
                <div className="po-fact-val">{formatRatePct(sc?.execution.firstPassRate)}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">助益 / 误伤</div>
                <div className="po-fact-val">
                  +{sc?.rules.helpedCount ?? 0} / -{sc?.rules.hurtCount ?? 0}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">反例活跃</div>
                <div className="po-fact-val po-tone-orange">
                  {sc?.negativeSamples.activeCount ?? snapshot.evolution.negativeSamples.length} 条
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">拦截误判</div>
                <div className="po-fact-val">{sc?.negativeSamples.totalHitsBlocked ?? 0} 次</div>
              </div>
            </div>
          </section>

          <section className="po-insp-card" aria-label="经验规则与因果归因">
            <div className="po-insp-card-head">
              <span>双层挂载规则与因果归因</span>
              <span className="po-insp-card-sub">≤3 内联 · 索引 0 Token</span>
            </div>
            {orderedRules.length > 0 ? (
              orderedRules.slice(0, 12).map((r) => {
                const isHi = highlightRuleId === r.id;
                if (r.status === 'retired') {
                  return (
                    <div
                      key={r.id}
                      className={isHi ? 'po-rule-item po-rule-retired po-rule-hi' : 'po-rule-item po-rule-retired'}
                    >
                      <div className="po-inbox-row">
                        <span className="po-mono po-tone-slate">RULE-{r.id} · 已自动淘汰</span>
                        <span className="po-badge po-badge-slate">防复活墓碑</span>
                      </div>
                      <div className="po-rule-title">{r.title}</div>
                      {r.retiredReason ? (
                        <div className="po-inbox-meta po-tone-orange">{r.retiredReason}</div>
                      ) : null}
                    </div>
                  );
                }

                const tot = Math.max(1, r.injectedCount, r.helpedCount + r.hurtCount);
                const helpW = Math.round((r.helpedCount / tot) * 100);
                const hurtW = Math.round((r.hurtCount / tot) * 100);
                const neutW = Math.max(0, 100 - helpW - hurtW);
                const retiring = busyActionKey === `retire:${r.id}`;

                return (
                  <div
                    key={r.id}
                    className={isHi ? 'po-rule-item po-rule-hi' : 'po-rule-item'}
                  >
                    <div className="po-inbox-row">
                      <div className="po-inbox-tags">
                        <span className="po-mono">RULE-{r.id}</span>
                        <span
                          className={
                            r.mountTier === 'inline'
                              ? 'po-badge po-badge-orange po-mono'
                              : 'po-badge po-badge-accent po-mono'
                          }
                        >
                          {r.mountTier === 'inline' ? 'Tier A 内联' : 'Tier B 索引'}
                        </span>
                        <span className="po-badge po-mono">{r.dimension.toUpperCase()}</span>
                        <span className="po-badge">{r.projectLabel}</span>
                      </div>
                      <span className="po-mono po-tone-ok">U={r.utilityScore.toFixed(2)}</span>
                    </div>

                    <div className="po-rule-title">{r.title}</div>
                    {r.cue ? <div className="po-inbox-meta">触发线索：{r.cue}</div> : null}

                    <div className="po-causal-bar" aria-hidden="true">
                      <div className="po-causal-helped" style={{ width: `${helpW}%` }} />
                      <div className="po-causal-hurt" style={{ width: `${hurtW}%` }} />
                      <div className="po-causal-neutral" style={{ width: `${neutW}%` }} />
                    </div>

                    <div className="po-rule-foot">
                      <span>
                        注入 {r.injectedCount} · 助益{' '}
                        <strong className="po-tone-ok">+{r.helpedCount}</strong> · 误伤 {r.hurtCount}
                      </span>
                      <button
                        type="button"
                        className="po-btn-key po-btn-sm po-btn-orange"
                        disabled={retiring}
                        onClick={() => onRetireRule(r.id, r.title)}
                      >
                        {retiring ? '停用中…' : '误导停用'}
                      </button>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="po-empty-msg">暂无活跃经验规则</div>
            )}
          </section>

          <section className="po-insp-card" aria-label="近期自动化审计步骤">
            <div className="po-insp-card-head">
              <span>近期自动化审计步骤</span>
              <span className="po-insp-card-sub">可 0ms 撤销</span>
            </div>
            {snapshot.evolution.recentSteps.length > 0 ? (
              snapshot.evolution.recentSteps.slice(0, 8).map((st) => (
                <div key={st.id} className="po-inbox-card">
                  <div className="po-inbox-row">
                    <span
                      className={
                        st.stage === 'undo'
                          ? 'po-mono po-tone-orange'
                          : 'po-mono po-tone-accent'
                      }
                    >
                      #{st.id} · {st.stage} · {st.module}
                    </span>
                    <span className="po-mono po-tone-muted">{formatRelativeTime(st.createdAt)}</span>
                  </div>
                  <div className="po-inbox-summary">{st.title}</div>
                  {st.canUndo && !st.undoneAt ? (
                    <div className="po-inbox-actions">
                      <button
                        type="button"
                        className="po-btn-key po-btn-sm po-btn-orange"
                        disabled={busyActionKey === `undo:${st.id}`}
                        onClick={() => onUndoStep(st.id, st.title)}
                      >
                        ↩ 0ms 撤销此步
                      </button>
                    </div>
                  ) : null}
                </div>
              ))
            ) : (
              <div className="po-empty-msg">暂无自动化审计步骤</div>
            )}
          </section>
        </div>
      </aside>
    );
  }

  /* ---------------- 7. WIKI COMPILER / TOPIC INSPECTOR ---------------- */
  const selectedTopic =
    selection.type === 'topic'
      ? snapshot.knowledge.allTopics.find((t) => t.id === selection.id) ?? null
      : null;
  const loadedTopicDetail =
    selectedTopic && topicDetail?.topic?.id === selectedTopic.id ? topicDetail.topic : null;
  const wm = snapshot.knowledge.metrics7d;
  const topicBadge = selectedTopic ? topicStatusBadge(selectedTopic) : null;
  const evidences = loadedTopicDetail?.evidence ?? [];

  return (
    <aside className="po-inspector" aria-label="Wiki 知识血缘检视器">
      <div className="po-inspector-top">
        {selectedTopic && topicBadge ? (
          <>
            <div className="po-inspector-kicker-row">
              <span className="po-inspector-kicker">ASSET-05 // {selectedTopic.topicKey}</span>
              <span className={topicBadge.cls}>{topicBadge.text}</span>
            </div>
            <div className="po-inspector-title">{selectedTopic.title}</div>
            <div className="po-inbox-row">
              <span className="po-inspector-subline">
                {selectedTopic.projectLabel} · 更新于 {formatRelativeTime(selectedTopic.updatedAt)}
              </span>
              <button
                type="button"
                className="po-btn-key po-btn-sm po-btn-ok"
                onClick={() =>
                  onNavigate(`/projects/${encodeURIComponent(selectedTopic.projectKey)}`)
                }
              >
                项目知识库 →
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="po-inspector-kicker-row">
              <span className="po-inspector-kicker">ASSET-05 // 知识沉淀 · WIKI 编译器</span>
              <span className="po-badge po-badge-ok po-mono">
                {wm?.topics.compiled ?? 0}/{wm?.topics.total ?? snapshot.knowledge.allTopics.length} 已编译
              </span>
            </div>
            <div className="po-inspector-title">Wiki 知识编译器与 7日检索健康度</div>
          </>
        )}
      </div>

      <div className="po-inspector-body">
        {selectedTopic?.conflictNote ? (
          <div className="po-alert po-alert-orange">
            <div className="po-alert-title">⚠ 文档与源码冲突检测 (CONFLICTED)</div>
            <div>{selectedTopic.conflictNote}</div>
          </div>
        ) : null}

        {selectedTopic?.summaryStale ? (
          <div className="po-alert">
            <div className="po-alert-title">
              ⏱ 源码引用已漂移（{selectedTopic.staleCode}/{selectedTopic.codeRefs} 过期）
            </div>
            <div>已标记待重算，将在下次增量知识编译时刷新摘要。</div>
          </div>
        ) : null}

        {selectedTopic ? (
          <section className="po-insp-card" aria-label="Wiki 主题详情与证据">
            <div className="po-insp-card-head">
              <span>Wiki 主题摘要与证据分布</span>
              <span className="po-badge po-badge-accent po-mono">
                7d 命中 {selectedTopic.hits7d} 次
              </span>
            </div>

            <div className="po-wiki-summary">
              {selectedTopic.summary
                ? renderSummaryWithCitations(selectedTopic.summary, activeCiteIdx, setActiveCiteIdx)
                : '该主题尚未生成编译摘要。'}
            </div>

            <div className="po-facts-grid-3">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">现状 (current)</div>
                <div className="po-fact-val po-tone-ok">{selectedTopic.counts.current}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">提案 (proposal)</div>
                <div className="po-fact-val po-tone-accent">{selectedTopic.counts.proposal}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">历史 (history)</div>
                <div className="po-fact-val">{selectedTopic.counts.history}</div>
              </div>
            </div>

            {topicDetailLoading ? (
              <div className="po-empty-msg">正在加载关联证据…</div>
            ) : evidences.length > 0 ? (
              <div className="po-evidence-list">
                {evidences.slice(0, 8).map((ev, idx) => (
                  <div
                    key={`${ev.sourceId}-${idx}`}
                    className={
                      activeCiteIdx === idx
                        ? 'po-evidence-row po-evidence-active'
                        : 'po-evidence-row'
                    }
                  >
                    <div className="po-evidence-main">
                      <div className="po-evidence-path">
                        [{idx + 1}] {ev.path}
                      </div>
                      {ev.heading ? <div className="po-evidence-heading">{ev.heading}</div> : null}
                    </div>
                    <span
                      className={
                        !ev.fresh
                          ? 'po-badge po-badge-warn po-mono'
                          : 'po-badge po-badge-ok po-mono'
                      }
                    >
                      {ev.role}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {selectedTopic.linkedItemIds.length > 0 ? (
              <div className="po-lineage-links">
                {selectedTopic.linkedItemIds.slice(0, 5).map((itemId) => (
                  <button
                    key={itemId}
                    type="button"
                    className="po-lineage-btn"
                    onClick={() => onSelect({ type: 'item', id: itemId }, true)}
                  >
                    <span className="po-dot po-dot-accent" />
                    <span>关联事项 {itemId} →</span>
                  </button>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        <section className="po-insp-card" aria-label="7日知识库检索指标">
          <div className="po-insp-card-head">
            <span>7日知识库检索指标</span>
            <span className="po-badge po-badge-ok po-mono">
              p50 {wm?.queries.p50 !== null && wm?.queries.p50 !== undefined ? `${Math.round(wm.queries.p50)}ms` : '—'}
              {' · '}
              p95 {wm?.queries.p95 !== null && wm?.queries.p95 !== undefined ? `${Math.round(wm.queries.p95)}ms` : '—'}
            </span>
          </div>
          <div className="po-facts-grid-3">
            <div className="po-fact-cell">
              <div className="po-fact-lbl">7d 查询量</div>
              <div className="po-fact-val po-tone-accent">{wm?.queries.total ?? 0} 次</div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">空查率</div>
              <div className="po-fact-val">{formatRatePct(wm?.queries.emptyRate)}</div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">主题 / 源码读</div>
              <div className="po-fact-val">
                {wm?.usage.topicReads ?? 0} / {wm?.usage.sourceReads ?? 0}
              </div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">已验证主题</div>
              <div className="po-fact-val po-tone-ok">
                {wm?.topics.verified ?? 0}/{wm?.topics.total ?? snapshot.knowledge.allTopics.length}
              </div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">待重算主题</div>
              <div className="po-fact-val po-tone-warn">{wm?.topics.stale ?? 0}</div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">文档冲突</div>
              <div className="po-fact-val po-tone-orange">{wm?.topics.conflicted ?? 0}</div>
            </div>
          </div>
        </section>

        <section className="po-insp-card" aria-label="核心主题资产列表">
          <div className="po-insp-card-head">
            <span>核心主题资产列表</span>
            <span className="po-insp-card-sub">点击切换阅读</span>
          </div>
          {snapshot.knowledge.allTopics.length > 0 ? (
            snapshot.knowledge.allTopics.slice(0, 12).map((t) => {
              const tb = topicStatusBadge(t);
              const isAct = selectedTopic?.id === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  className={
                    isAct
                      ? 'po-inbox-card po-inbox-card-clickable po-inbox-card-active'
                      : 'po-inbox-card po-inbox-card-clickable'
                  }
                  onClick={() => onSelect({ type: 'topic', id: t.id }, true)}
                >
                  <div className="po-inbox-row">
                    <span className="po-mono">{t.topicKey}</span>
                    <span className={tb.cls}>{tb.text}</span>
                  </div>
                  <div className="po-inbox-summary">{t.title}</div>
                  {t.conflictNote ? (
                    <div className="po-inbox-meta po-tone-orange">冲突：{t.conflictNote}</div>
                  ) : null}
                </button>
              );
            })
          ) : (
            <div className="po-empty-msg">暂无已编译主题资产</div>
          )}
        </section>
      </div>
    </aside>
  );
}
