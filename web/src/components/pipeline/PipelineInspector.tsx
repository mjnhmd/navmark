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
import { useI18n, type I18nContextValue } from '../../i18n';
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

function topicStatusBadge(
  topic: PipelineTopicAsset,
  t: I18nContextValue['t'],
): { text: string; cls: string } {
  if (topic.verification === 'conflicted') {
    return { text: t('po.badge.docConflict'), cls: 'po-badge po-badge-orange' };
  }
  if (topic.summaryStale || topic.needsCompile) {
    return { text: t('po.badge.needsRecompile'), cls: 'po-badge po-badge-warn' };
  }
  return { text: t('po.badge.verified'), cls: 'po-badge po-badge-ok' };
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
  t: I18nContextValue['t'],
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
    ? [
        t('brief.bug.situation'),
        t('brief.bug.symptom'),
        t('brief.bug.cause'),
        t('brief.bug.fix'),
      ]
    : [
        t('brief.req.situation'),
        t('brief.req.symptom'),
        t('brief.req.cause'),
        t('brief.req.fix'),
      ];

  const brief = detail?.plainBrief ?? null;
  if (brief) {
    return {
      labels,
      situation: brief.situation || item.title,
      symptom: brief.symptom || item.title,
      cause: brief.cause || t('po.brief.noCause'),
      fix: brief.fix || item.latestProgress || item.nextStep || t('po.brief.awaitingExecution'),
      keyFacts: brief.keyFacts ?? [],
      isAi: brief.source === 'ai',
    };
  }

  const rawDesc = detail?.itemDetail?.description?.trim() ?? '';
  const compactDesc = rawDesc.length > 140 ? `${rawDesc.slice(0, 140)}…` : rawDesc;
  const fallbackFacts: ItemKeyFact[] = [
    { key: 'project', label: t('po.fact.project'), value: item.projectLabel },
    ...(item.trackerKey ? [{ key: 'tracker', label: t('po.fact.tracker'), value: item.trackerKey }] : []),
    ...(item.activeBranch ? [{ key: 'branch', label: t('po.fact.branch'), value: item.activeBranch }] : []),
    ...(item.agentSession?.model ? [{ key: 'model', label: t('po.fact.agentModel'), value: item.agentSession.model }] : []),
  ];

  return {
    labels,
    situation: compactDesc || item.title,
    symptom: item.blockedReason
      ? t('po.brief.blockedSymptom', { reason: item.blockedReason })
      : item.lastSummary || item.title,
    cause: detail?.harvest?.forensicBrief?.hypothesis
      || t('po.brief.noAiCause'),
    fix: item.latestProgress || item.nextStep || t('po.brief.noProgress'),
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
  const { resolveText, t, locale } = useI18n();
  const [itemTab, setItemTab] = useState<ItemInspectTab>('combined');
  const [inboxFilter, setInboxFilter] = useState<InboxStatusFilter>('all');
  const [activeCiteIdx, setActiveCiteIdx] = useState<number | null>(null);

  useEffect(() => {
    setActiveCiteIdx(null);
  }, [selection]);

  const copyText = async (text: string, label: string) => {
    const ok = await writeBrowserClipboard(text);
    onNotice(ok ? t('po.notice.copied', { label }) : t('po.notice.copyFailed'));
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
    locale,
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
        <aside className="po-inspector" aria-label={t('po.insp.itemMissingAria')}>
          <div className="po-inspector-top">
            <div className="po-inspector-kicker-row">
              <span className="po-inspector-kicker">ITEM // {selection.id}</span>
              <button
                type="button"
                className="po-btn-key po-btn-sm po-btn-accent"
                onClick={() => onOpenItem(selection.id)}
              >
                {t('po.btn.openFullDetail')}
              </button>
            </div>
            <div className="po-inspector-title-row">
              {showInspectorPlanet ? <PlanetAnchor id={itemAnchorId} size={26} /> : null}
              <div className="po-inspector-title">{t('po.insp.itemNotInPipeline')}</div>
            </div>
          </div>
          <div className="po-inspector-body">
            <div className="po-insp-card">
              <div className="po-empty-msg">
                {t('po.insp.itemMissingHint', { id: selection.id })}
              </div>
            </div>
          </div>
        </aside>
      );
    }

    const matchingDetail = itemDetail && itemDetail.itemId === item.id ? itemDetail : null;
    const brief = buildFallbackBrief(item, matchingDetail, t);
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
      t('po.insp.briefLine', { index: 1, label: brief.labels[0], text: brief.situation }),
      t('po.insp.briefLine', { index: 2, label: brief.labels[1], text: brief.symptom }),
      t('po.insp.briefLine', { index: 3, label: brief.labels[2], text: brief.cause }),
      t('po.insp.briefLine', { index: 4, label: brief.labels[3], text: brief.fix }),
      ...brief.keyFacts.map((f) => `- ${resolveText(f.label)}: ${f.value}`),
    ].join('\n');

    return (
      <aside className="po-inspector" aria-label={t('po.insp.itemAria')}>
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">
              ITEM // {item.id}
              {item.trackerKey ? ` · ${item.trackerKey}` : ''} · {item.projectLabel}
            </span>
            <div className="po-inspector-top-actions">
              <span className="po-badge po-badge-accent">{statusLabel(item.status)}</span>
              {item.isBlocked ? (
                <span className="po-badge po-badge-solid-orange">{t('po.insp.blockedBadge')}</span>
              ) : null}
              {nextStage ? (
                <button
                  type="button"
                  className="po-btn-key po-btn-sm po-btn-ok"
                  disabled={advancing}
                  onClick={() => onAdvanceItem(item)}
                >
                  {advancing ? t('po.btn.advancing') : t('po.btn.advanceTo', { stage: statusLabel(nextStage) })}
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
              title={item.activeBranch ? t('po.insp.branchTitle', { branch: item.activeBranch }) : t('po.insp.noBranch')}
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
            <div className="po-insp-mode-tabs" role="tablist" aria-label={t('po.insp.viewTabsAria')}>
              <button
                type="button"
                role="tab"
                aria-selected={itemTab === 'combined'}
                className={
                  itemTab === 'combined'
                    ? 'po-insp-mode-tab po-insp-mode-tab-active'
                    : 'po-insp-mode-tab'
                }
                title={t('po.insp.waterfallTitle')}
                onClick={() => setItemTab('combined')}
              >
                {t('po.insp.tabWaterfall')}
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
                title={t('po.insp.briefTitle')}
                onClick={() => setItemTab('brief')}
              >
                {t('po.insp.tabBrief')}
              </button>
            </div>

            <div className="po-inspector-util-actions">
              <button
                type="button"
                className="po-btn-key po-btn-sm"
                title={t('po.insp.openDetailTitle')}
                onClick={() => onOpenItem(item.id)}
              >
                {t('po.btn.detail')}
              </button>
              <button
                type="button"
                className="po-btn-key po-btn-sm"
                title={t('po.insp.openDrawerTitle')}
                onClick={() => onNavigate(`/workbench?item=${encodeURIComponent(item.id)}`)}
              >
                {t('po.btn.drawer')}
              </button>
              <button
                type="button"
                className="po-btn-key po-btn-sm po-btn-accent"
                title={t('po.insp.refreshBriefTitle')}
                disabled={refreshingBrief}
                onClick={() => onRefreshPlainBrief(item.id)}
              >
                {refreshingBrief ? t('po.insp.refreshing') : t('po.btn.refreshBrief')}
              </button>
            </div>
          </div>
        </div>

        <div className="po-inspector-body">
          {item.blockedReason ? (
            <div className="po-alert po-alert-orange">
              <div className="po-alert-title">
                {t('po.insp.blockedAlert', { stage: statusLabel(item.status) })}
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
              <section className="po-insp-card" aria-label={t('po.insp.fullBriefAria')}>
                <div className="po-insp-card-head">
                  <span>
                    {t('po.insp.fullBriefHead')}
                    {itemDetailLoading ? t('po.common.loadingParen') : brief.isAi ? ' (AI)' : ''}
                  </span>
                  <button
                    type="button"
                    className="po-btn-key po-btn-sm po-btn-accent"
                    onClick={() => void copyText(fullBriefText, t('po.insp.briefLabel', { id: item.id }))}
                  >
                    {t('po.btn.copyFullBrief')}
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

              <section className="po-insp-card po-insp-card-flush" aria-label={t('po.insp.keyFactsAria')}>
                <div className="po-insp-card-head">
                  <span>{t('po.insp.keyFactsHead')}</span>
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
                  <div className="po-empty-msg">{t('po.insp.noKeyFacts')}</div>
                )}
              </section>
            </>
          ) : (
            <section className="po-insp-card" aria-label={t('po.insp.humanBriefAria')}>
              <div className="po-insp-card-head">
                <span>
                  {t('po.insp.humanBriefHead')}
                  {itemDetailLoading ? t('po.common.loadingParen') : brief.isAi ? ' (AI)' : ''}
                </span>
                <button
                  type="button"
                  className="po-btn-key po-btn-sm po-btn-accent"
                  onClick={() => void copyText(fullBriefText, t('po.insp.briefLabel', { id: item.id }))}
                >
                  {t('po.btn.copyKeyFacts')}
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
                        title={t('po.insp.clickToCopy', { label: factLabel })}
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

          <section className="po-insp-card" aria-label={t('po.insp.harvestAria')}>
            <div className="po-insp-card-head">
              <span>{t('po.insp.harvestHead')}</span>
              <span className={`${verdictBadgeCls} po-mono`}>
                {(verdict ?? 'pending').toUpperCase()} · {changedFiles}F/{commitsCount}C
              </span>
            </div>
            {item.nextStep ? <div className="po-next-step">{t('po.insp.nextStep', { step: item.nextStep })}</div> : null}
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
                  {t('po.insp.rackLink', {
                    active: snapshot.processing.computeQuota.activeSessions,
                    max: snapshot.processing.computeQuota.maxSessions,
                  })}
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
      <aside className="po-inspector" aria-label={t('po.insp.stageAria')}>
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">PIPELINE STAGE // {stageId.toUpperCase()}</span>
            <span className="po-badge po-badge-accent po-mono">
              {t('po.insp.stageTotal', { count: snapshot.processing.counts[stageId] })}
            </span>
          </div>
          <div className="po-inspector-title">{t('po.insp.stageTitle', { stage: statusLabel(stageId) })}</div>
        </div>
        <div className="po-inspector-body">
          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>{t('po.insp.stageListHead')}</span>
              <span className="po-insp-card-sub">{t('po.insp.stageListHint')}</span>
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
                    <div className="po-inbox-meta po-tone-orange">{t('po.focus.blockedReason', { reason: it.blockedReason })}</div>
                  ) : null}
                </button>
              ))
            ) : (
              <div className="po-empty-msg">{t('po.insp.stageEmpty')}</div>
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
      <aside className="po-inspector" aria-label={t('po.insp.triageAria')}>
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">{t('po.insp.triageKicker')}</span>
            <span className="po-badge po-badge-ok po-mono">{t('po.insp.liveSync')}</span>
          </div>
          <div className="po-inspector-title">
            {srcBucket ? t('po.insp.signalSource', { label: srcBucket.label }) : t('po.insp.triageRouterTitle')}
          </div>
          <div className="po-filter-row" role="group" aria-label={t('po.insp.inboxFilterAria')}>
            <button
              type="button"
              className={inboxFilter === 'all' ? 'po-btn-key po-btn-sm po-btn-accent' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('all')}
            >
              {t('po.insp.filterAll', { count: baseEvents.length })}
            </button>
            <button
              type="button"
              className={inboxFilter === 'pending' ? 'po-btn-key po-btn-sm po-btn-orange' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('pending')}
            >
              {t('po.insp.filterPending', { count: ic.pending })}
            </button>
            <button
              type="button"
              className={inboxFilter === 'processed' ? 'po-btn-key po-btn-sm po-btn-ok' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('processed')}
            >
              {t('po.insp.filterProcessed', { count: ic.processed })}
            </button>
            <button
              type="button"
              className={inboxFilter === 'ignored' ? 'po-btn-key po-btn-sm po-btn-warn' : 'po-btn-key po-btn-sm'}
              onClick={() => setInboxFilter('ignored')}
            >
              {t('po.insp.filterIgnored', { count: ic.ignored })}
            </button>
            <button
              type="button"
              className="po-btn-key po-btn-sm"
              onClick={() => onNavigate('/inbox')}
            >
              {t('po.btn.inbox')}
            </button>
          </div>
        </div>

        <div className="po-inspector-body">
          <div className="po-hard-rule-note">
            {t('po.insp.hardRule')}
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
                  ? t('po.inbox.pending')
                  : ev.handlingStatus === 'processed'
                    ? t('po.inbox.processed')
                    : t('po.inbox.ignored');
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
                    {ev.channelName} · {ev.sender || t('po.insp.unknownSender')} ·{' '}
                    {t('po.insp.messageCount', { count: ev.messageCount })} ·{' '}
                    {formatRelativeTime(ev.lastTsMs || ev.updatedAt)}
                  </div>
                  {ev.summary ? <div className="po-inbox-summary">{ev.summary}</div> : null}

                  {ev.dispatchedSessionId ? (
                    <div className="po-mono po-tone-accent">
                      {t('po.insp.agentRunning', { sessionId: ev.dispatchedSessionId.slice(0, 8) })}
                      {ev.linkedItemId ? ` → ${ev.linkedItemId}` : ''}
                    </div>
                  ) : ev.lastDispatchFailure ? (
                    <div className="po-mono" style={{ color: 'var(--danger)' }}>
                      {t('po.insp.dispatchFailed', { error: ev.lastDispatchFailure.error })}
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
                          {t('po.btn.enqueueProcess')}
                        </button>
                        <button
                          type="button"
                          className="po-btn-key po-btn-sm"
                          disabled={isBusy}
                          onClick={() => onInboxAction(ev.id, 'ignore')}
                        >
                          {t('po.btn.markNoise')}
                        </button>
                        <button
                          type="button"
                          className="po-btn-key po-btn-sm po-btn-accent"
                          disabled={isBusy}
                          onClick={() => onInboxAction(ev.id, 'dispatch')}
                        >
                          {t('po.btn.dispatchAgent')}
                        </button>
                      </>
                    ) : ev.lastDispatchFailure && !ev.dispatchedSessionId ? (
                      <button
                        type="button"
                        className="po-btn-key po-btn-sm po-btn-accent"
                        disabled={isBusy}
                        onClick={() => onInboxAction(ev.id, 'dispatch')}
                      >
                        {t('po.btn.retryDispatch')}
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
                        {t('po.btn.viewItem', { id: linkedItemId })}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })
          ) : (
            <div className="po-insp-card">
              <div className="po-empty-msg">{t('po.insp.noEvents')}</div>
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
      <aside className="po-inspector" aria-label={t('po.insp.rackAria')}>
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">RACK-02 // COMPUTE &amp; WORKTREE QUOTA</span>
            <span className="po-badge po-badge-accent po-mono">{t('po.insp.isolatedRunning')}</span>
          </div>
          <div className="po-inspector-title">{t('po.rack.title')}</div>
        </div>

        <div className="po-inspector-body">
          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>{t('po.insp.rackQuotaHead')}</span>
              <button
                type="button"
                className="po-btn-key po-btn-sm"
                onClick={() => onNavigate('/system')}
              >
                {t('po.btn.systemQuota')}
              </button>
            </div>
            <div className="po-facts-grid">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.activeSessions')}</div>
                <div className="po-fact-val">
                  {q.activeSessions} / {q.maxSessions}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.managedWorktrees')}</div>
                <div className="po-fact-val">
                  {q.activeManagedWorktrees} / {q.maxGlobalWorktrees}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.archivableIdle')}</div>
                <div className="po-fact-val">{t('po.common.countItems', { count: q.archivableIdleSessions })}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.dirtyWorktrees')}</div>
                <div className={q.staleDirtyWorktrees > 0 ? 'po-fact-val po-tone-orange' : 'po-fact-val po-tone-ok'}>
                  {q.staleDirtyWorktrees} {q.staleDirtyWorktrees > 0 ? t('po.insp.needsCleanup') : t('po.insp.clean')}
                </div>
              </div>
            </div>
          </section>

          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>{t('po.insp.mountedSessions')}</span>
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
                    {t('po.insp.sessionMeta', {
                      branch: it.activeBranch ?? t('po.common.mainBranch'),
                      count: it.dirtyCount,
                    })}
                  </div>
                  {it.agentSession?.lastAssistantSnippet ? (
                    <div className="po-inbox-summary">{it.agentSession.lastAssistantSnippet}</div>
                  ) : null}
                </button>
              ))
            ) : (
              <div className="po-empty-msg">{t('po.insp.noBoundSessions')}</div>
            )}
          </section>

          {snapshot.processing.standaloneSessions.length > 0 ? (
            <section className="po-insp-card">
              <div className="po-insp-card-head">
                <span>{t('po.insp.standaloneSessions')}</span>
                <span className="po-insp-card-sub">
                  {t('po.common.countItems', { count: snapshot.processing.standaloneSessions.length })}
                </span>
              </div>
              {snapshot.processing.standaloneSessions.slice(0, 6).map((th) => (
                <div key={th.sessionId} className="po-inbox-card">
                  <div className="po-inbox-row">
                    <span className="po-mono">{th.sessionId.slice(0, 12)}</span>
                    <span className="po-badge po-mono">{th.status}</span>
                  </div>
                  <div className="po-inbox-title">{th.title || th.branch || t('po.insp.untitledSession')}</div>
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
      <aside className="po-inspector" aria-label={t('po.insp.archiveAria')}>
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">
              OUT-03 // {isNoise ? t('po.insp.noiseKicker') : t('po.insp.archiveKicker')}
            </span>
            <span className="po-badge po-badge-ok po-mono">
              {t('po.archive.last7d', { count: snapshot.archived.recentReleasedCount7d })}
            </span>
          </div>
          <div className="po-inspector-title">
            {isNoise
              ? t('po.insp.noiseTitle', { count: snapshot.archived.filteredNoiseCount })
              : t('po.insp.archiveTitle')}
          </div>
        </div>

        <div className="po-inspector-body">
          <section className="po-insp-card">
            <div className="po-insp-card-head">
              <span>{t('po.insp.pulseHead')}</span>
              <span className="po-badge po-badge-ok">{t('po.insp.runningNormal')}</span>
            </div>
            <div className="po-facts-grid-3">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.autoTriage')}</div>
                <div className="po-fact-val po-tone-accent">{p24.autoInboxResolved}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.autoLifecycle')}</div>
                <div className="po-fact-val po-tone-ok">{p24.autoLifecycleMoved}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.rulesGuarded')}</div>
                <div className="po-fact-val po-tone-orange">{p24.rulesGuardedSessions}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.activatedRetired')}</div>
                <div className="po-fact-val">
                  +{p24.rulesAutoActivated} / -{p24.rulesAutoRetired}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.selfHeal')}</div>
                <div className="po-fact-val">{p24.selfHealFixed}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.negativesLearned')}</div>
                <div className="po-fact-val po-tone-warn">{p24.negativeSamplesLearned}</div>
              </div>
            </div>
          </section>

          {p24.recentUndoableSteps.length > 0 ? (
            <section className="po-insp-card">
              <div className="po-insp-card-head">
                <span>{t('po.insp.undoableActions')}</span>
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
                        {isUndoing ? t('po.btn.undoing') : t('po.btn.undoOneClick')}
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
                <span>{t('po.insp.recentNoiseHead')}</span>
                <span className="po-insp-card-sub">{t('po.common.countEntries', { count: snapshot.archived.recentNoiseEvents.length })}</span>
              </div>
              {snapshot.archived.recentNoiseEvents.length > 0 ? (
                snapshot.archived.recentNoiseEvents.map((ev) => (
                  <div key={ev.id} className="po-inbox-card">
                    <div className="po-inbox-row">
                      <span className="po-mono">{ev.id.slice(0, 10)}</span>
                      <span className="po-badge po-badge-slate">{t('po.inbox.ignored')}</span>
                    </div>
                    <div className="po-inbox-title">{ev.title}</div>
                    <div className="po-inbox-meta">
                      {ev.channelName} · {formatRelativeTime(ev.lastTsMs || ev.updatedAt)}
                    </div>
                  </div>
                ))
              ) : (
                <div className="po-empty-msg">{t('po.insp.noNoise')}</div>
              )}
            </section>
          ) : (
            <section className="po-insp-card">
              <div className="po-insp-card-head">
                <span>{t('po.insp.recentReleasedHead')}</span>
                <span className="po-insp-card-sub">{t('po.common.countItems', { count: snapshot.archived.recentReleased.length })}</span>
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
                        {t('po.btn.detail')}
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
                          {t('po.btn.undo0ms')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))
              ) : (
                <div className="po-empty-msg">{t('po.insp.noArchived')}</div>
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
      <aside className="po-inspector" aria-label={t('po.insp.distillerAria')}>
        <div className="po-inspector-top">
          <div className="po-inspector-kicker-row">
            <span className="po-inspector-kicker">{t('po.insp.distillerKicker')}</span>
            <button
              type="button"
              className="po-btn-key po-btn-sm po-btn-orange"
              onClick={() => onNavigate('/evolution')}
            >
              {t('po.btn.evolutionCenter')}
            </button>
          </div>
          <div className="po-inspector-title">{t('po.insp.distillerTitle')}</div>
          <div className="po-inspector-badges po-mono">
            <span className="po-badge po-badge-orange">
              Tier A {snapshot.evolution.tierARules.length}
            </span>
            <span className="po-badge po-badge-accent">
              Tier B {snapshot.evolution.tierBRules.length}
            </span>
            <span className="po-badge po-badge-slate">
              {t('po.common.retiredCount', { count: snapshot.evolution.retiredRules.length })}
            </span>
          </div>
        </div>

        <div className="po-inspector-body">
          {/* Physically Separated Dual Token Ledgers — NEVER summed */}
          <section className="po-insp-card" aria-label={t('po.insp.dualLedgerAria')}>
            <div className="po-insp-card-head">
              <span>{t('po.insp.dualLedgerHead')}</span>
              <span className="po-insp-card-sub">BRAIN ≠ AGENT</span>
            </div>
            <div className="po-dual-ledger-wrap">
              <div className="po-ledger-box po-ledger-brain">
                <div className="po-ledger-head">
                  <span className="po-mono po-tone-accent">navmark_brain</span>
                  <span className="po-badge po-badge-accent po-mono">{t('po.ledger.exact')}</span>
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
                  {t('po.ledger.brainSub', {
                    used: formatCompactTokens(dt.brain.todayUsed),
                    limit: formatCompactTokens(dt.brain.dailyLimit),
                  })}
                </div>
              </div>

              <div className="po-ledger-neq po-ledger-neq-wide" aria-hidden="true">
                ≠
              </div>

              <div className="po-ledger-box po-ledger-agent">
                <div className="po-ledger-head">
                  <span className="po-mono po-tone-orange">agent_runtime</span>
                  <span className="po-badge po-badge-orange po-mono">
                    {dt.agentRuntime.estimated ? t('po.ledger.estimated') : t('po.ledger.measured')}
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
                  {t('po.ledger.agentSub', {
                    used: formatCompactTokens(dt.agentRuntime.todayUsed),
                    limit: formatCompactTokens(dt.agentRuntime.dailyAutoLimit),
                  })}
                </div>
              </div>
            </div>
          </section>

          <section className="po-insp-card" aria-label={t('po.insp.scorecardAria')}>
            <div className="po-insp-card-head">
              <span>{t('po.insp.scorecardHead')}</span>
              <span className="po-badge po-badge-ok po-mono">
                {t('po.insp.negativesConsolidated', { count: sc?.negativeSamples.consolidatedPolicies ?? 0 })}
              </span>
            </div>
            <div className="po-facts-grid-3">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.triagePrecision')}</div>
                <div className="po-fact-val po-tone-ok">{formatRatePct(sc?.triage.precisionRate)}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.lifecyclePrecision')}</div>
                <div className="po-fact-val po-tone-accent">
                  {formatRatePct(sc?.lifecycle.precisionRate)}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.firstPassRate')}</div>
                <div className="po-fact-val">{formatRatePct(sc?.execution.firstPassRate)}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.helpedHurt')}</div>
                <div className="po-fact-val">
                  +{sc?.rules.helpedCount ?? 0} / -{sc?.rules.hurtCount ?? 0}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.negativesActive')}</div>
                <div className="po-fact-val po-tone-orange">
                  {t('po.common.countEntries', {
                    count: sc?.negativeSamples.activeCount ?? snapshot.evolution.negativeSamples.length,
                  })}
                </div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.falseBlocks')}</div>
                <div className="po-fact-val">{t('po.common.countTimes', { count: sc?.negativeSamples.totalHitsBlocked ?? 0 })}</div>
              </div>
            </div>
          </section>

          <section className="po-insp-card" aria-label={t('po.insp.rulesAria')}>
            <div className="po-insp-card-head">
              <span>{t('po.insp.rulesHead')}</span>
              <span className="po-insp-card-sub">{t('po.insp.rulesSub')}</span>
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
                        <span className="po-mono po-tone-slate">{t('po.insp.ruleRetired', { id: r.id })}</span>
                        <span className="po-badge po-badge-slate">{t('po.insp.tombstone')}</span>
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
                          {r.mountTier === 'inline' ? t('po.tier.aInline') : t('po.tier.bIndex')}
                        </span>
                        <span className="po-badge po-mono">{r.dimension.toUpperCase()}</span>
                        <span className="po-badge">{r.projectLabel}</span>
                      </div>
                      <span className="po-mono po-tone-ok">U={r.utilityScore.toFixed(2)}</span>
                    </div>

                    <div className="po-rule-title">{r.title}</div>
                    {r.cue ? <div className="po-inbox-meta">{t('po.insp.ruleCue', { cue: r.cue })}</div> : null}

                    <div className="po-causal-bar" aria-hidden="true">
                      <div className="po-causal-helped" style={{ width: `${helpW}%` }} />
                      <div className="po-causal-hurt" style={{ width: `${hurtW}%` }} />
                      <div className="po-causal-neutral" style={{ width: `${neutW}%` }} />
                    </div>

                    <div className="po-rule-foot">
                      <span>
                        {t('po.insp.ruleInjected', { count: r.injectedCount })} · {t('po.insp.ruleHelped')}{' '}
                        <strong className="po-tone-ok">+{r.helpedCount}</strong> · {t('po.insp.ruleHurt')} {r.hurtCount}
                      </span>
                      <button
                        type="button"
                        className="po-btn-key po-btn-sm po-btn-orange"
                        disabled={retiring}
                        onClick={() => onRetireRule(r.id, r.title)}
                      >
                        {retiring ? t('po.btn.retiring') : t('po.btn.retireMisleading')}
                      </button>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="po-empty-msg">{t('po.insp.noActiveRules')}</div>
            )}
          </section>

          <section className="po-insp-card" aria-label={t('po.insp.auditAria')}>
            <div className="po-insp-card-head">
              <span>{t('po.insp.auditHead')}</span>
              <span className="po-insp-card-sub">{t('po.insp.auditSub')}</span>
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
                        {t('po.btn.undoStep')}
                      </button>
                    </div>
                  ) : null}
                </div>
              ))
            ) : (
              <div className="po-empty-msg">{t('po.insp.noAuditSteps')}</div>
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
  const topicBadge = selectedTopic ? topicStatusBadge(selectedTopic, t) : null;
  const evidences = loadedTopicDetail?.evidence ?? [];

  return (
    <aside className="po-inspector" aria-label={t('po.insp.wikiAria')}>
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
                {t('po.insp.topicUpdated', {
                  project: selectedTopic.projectLabel,
                  time: formatRelativeTime(selectedTopic.updatedAt),
                })}
              </span>
              <button
                type="button"
                className="po-btn-key po-btn-sm po-btn-ok"
                onClick={() =>
                  onNavigate(`/projects/${encodeURIComponent(selectedTopic.projectKey)}`)
                }
              >
                {t('po.btn.projectKnowledge')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="po-inspector-kicker-row">
              <span className="po-inspector-kicker">{t('po.insp.wikiKicker')}</span>
              <span className="po-badge po-badge-ok po-mono">
                {t('po.insp.compiledCount', {
                  compiled: wm?.topics.compiled ?? 0,
                  total: wm?.topics.total ?? snapshot.knowledge.allTopics.length,
                })}
              </span>
            </div>
            <div className="po-inspector-title">{t('po.insp.wikiTitle')}</div>
          </>
        )}
      </div>

      <div className="po-inspector-body">
        {selectedTopic?.conflictNote ? (
          <div className="po-alert po-alert-orange">
            <div className="po-alert-title">{t('po.insp.conflictAlert')}</div>
            <div>{selectedTopic.conflictNote}</div>
          </div>
        ) : null}

        {selectedTopic?.summaryStale ? (
          <div className="po-alert">
            <div className="po-alert-title">
              {t('po.insp.driftAlert', {
                stale: selectedTopic.staleCode,
                total: selectedTopic.codeRefs,
              })}
            </div>
            <div>{t('po.insp.staleHint')}</div>
          </div>
        ) : null}

        {selectedTopic ? (
          <section className="po-insp-card" aria-label={t('po.insp.topicDetailAria')}>
            <div className="po-insp-card-head">
              <span>{t('po.insp.topicDetailHead')}</span>
              <span className="po-badge po-badge-accent po-mono">
                {t('po.insp.topicHits', { count: selectedTopic.hits7d })}
              </span>
            </div>

            <div className="po-wiki-summary">
              {selectedTopic.summary
                ? renderSummaryWithCitations(selectedTopic.summary, activeCiteIdx, setActiveCiteIdx)
                : t('po.insp.noTopicSummary')}
            </div>

            <div className="po-facts-grid-3">
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.countCurrent')}</div>
                <div className="po-fact-val po-tone-ok">{selectedTopic.counts.current}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.countProposal')}</div>
                <div className="po-fact-val po-tone-accent">{selectedTopic.counts.proposal}</div>
              </div>
              <div className="po-fact-cell">
                <div className="po-fact-lbl">{t('po.insp.countHistory')}</div>
                <div className="po-fact-val">{selectedTopic.counts.history}</div>
              </div>
            </div>

            {topicDetailLoading ? (
              <div className="po-empty-msg">{t('po.insp.loadingEvidence')}</div>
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
                    <span>{t('po.insp.linkedItem', { id: itemId })}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        <section className="po-insp-card" aria-label={t('po.insp.metricsAria')}>
          <div className="po-insp-card-head">
            <span>{t('po.insp.metricsHead')}</span>
            <span className="po-badge po-badge-ok po-mono">
              p50 {wm?.queries.p50 !== null && wm?.queries.p50 !== undefined ? `${Math.round(wm.queries.p50)}ms` : '—'}
              {' · '}
              p95 {wm?.queries.p95 !== null && wm?.queries.p95 !== undefined ? `${Math.round(wm.queries.p95)}ms` : '—'}
            </span>
          </div>
          <div className="po-facts-grid-3">
            <div className="po-fact-cell">
              <div className="po-fact-lbl">{t('po.insp.queryVolume')}</div>
              <div className="po-fact-val po-tone-accent">{t('po.common.countTimes', { count: wm?.queries.total ?? 0 })}</div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">{t('po.insp.emptyRate')}</div>
              <div className="po-fact-val">{formatRatePct(wm?.queries.emptyRate)}</div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">{t('po.insp.topicSourceReads')}</div>
              <div className="po-fact-val">
                {wm?.usage.topicReads ?? 0} / {wm?.usage.sourceReads ?? 0}
              </div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">{t('po.insp.verifiedTopics')}</div>
              <div className="po-fact-val po-tone-ok">
                {wm?.topics.verified ?? 0}/{wm?.topics.total ?? snapshot.knowledge.allTopics.length}
              </div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">{t('po.insp.staleTopics')}</div>
              <div className="po-fact-val po-tone-warn">{wm?.topics.stale ?? 0}</div>
            </div>
            <div className="po-fact-cell">
              <div className="po-fact-lbl">{t('po.badge.docConflict')}</div>
              <div className="po-fact-val po-tone-orange">{wm?.topics.conflicted ?? 0}</div>
            </div>
          </div>
        </section>

        <section className="po-insp-card" aria-label={t('po.insp.topicListAria')}>
          <div className="po-insp-card-head">
            <span>{t('po.insp.topicListHead')}</span>
            <span className="po-insp-card-sub">{t('po.insp.topicListSub')}</span>
          </div>
          {snapshot.knowledge.allTopics.length > 0 ? (
            snapshot.knowledge.allTopics.slice(0, 12).map((topic) => {
              const tb = topicStatusBadge(topic, t);
              const isAct = selectedTopic?.id === topic.id;
              return (
                <button
                  key={topic.id}
                  type="button"
                  className={
                    isAct
                      ? 'po-inbox-card po-inbox-card-clickable po-inbox-card-active'
                      : 'po-inbox-card po-inbox-card-clickable'
                  }
                  onClick={() => onSelect({ type: 'topic', id: topic.id }, true)}
                >
                  <div className="po-inbox-row">
                    <span className="po-mono">{topic.topicKey}</span>
                    <span className={tb.cls}>{tb.text}</span>
                  </div>
                  <div className="po-inbox-summary">{topic.title}</div>
                  {topic.conflictNote ? (
                    <div className="po-inbox-meta po-tone-orange">{t('po.insp.conflictNote', { note: topic.conflictNote })}</div>
                  ) : null}
                </button>
              );
            })
          ) : (
            <div className="po-empty-msg">{t('po.insp.noTopicAssets')}</div>
          )}
        </section>
      </div>
    </aside>
  );
}
