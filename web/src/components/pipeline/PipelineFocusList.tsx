import { useState } from 'react';
import {
  formatRelativeTime,
  type PipelineOverviewSnapshot,
  type PipelineSelection,
  type PipelineTopicAsset,
} from '../../pipeline/pipelineData';
import { statusLabel } from '../../labels';
import { PlanetAnchor } from '../../universe/context';
import { hash, itemNodeId } from '../../universe/model';
import type { InboxActionKind } from './PipelineInspector';

export type FocusTab = 'all' | 'p1' | 'p2' | 'p3' | 'p4' | 'p5';

export interface PipelineFocusListProps {
  snapshot: PipelineOverviewSnapshot;
  selection: PipelineSelection;
  busyActionKey: string | null;
  activeTab?: FocusTab;
  onTabChange?: (tab: FocusTab) => void;
  selectedProjectKey?: string | null;
  highlightProjectKey?: string | null;
  graphNodeIds?: ReadonlySet<string> | null;
  onSelect: (selection: PipelineSelection, activateFocus?: boolean) => void;
  onInboxAction: (eventId: string, action: InboxActionKind) => void;
  onUndoStep: (stepId: number, label: string) => void;
}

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

function topicBadge(topic: PipelineTopicAsset): { text: string; cls: string } {
  if (topic.verification === 'conflicted') {
    return { text: '文档冲突', cls: 'po-badge po-badge-orange' };
  }
  if (topic.summaryStale || topic.needsCompile) {
    return { text: '待重算', cls: 'po-badge po-badge-warn' };
  }
  return { text: '已验证', cls: 'po-badge po-badge-ok' };
}

export function PipelineFocusList({
  snapshot,
  selection,
  busyActionKey,
  activeTab,
  onTabChange,
  selectedProjectKey = null,
  highlightProjectKey = null,
  graphNodeIds = null,
  onSelect,
  onInboxAction,
  onUndoStep,
}: PipelineFocusListProps) {
  const [internalTab, setInternalTab] = useState<FocusTab>('all');
  const tab = activeTab ?? internalTab;
  const setTab = onTabChange ?? setInternalTab;

  const activeFilterKey = selectedProjectKey ?? null;
  const activeHighlightKey = highlightProjectKey ?? activeFilterKey;

  const show = (section: FocusTab) => tab === 'all' || tab === section;
  const dual = snapshot.evolution.dualTokens;
  const p24 = snapshot.archived.pulse24h;
  const wm = snapshot.knowledge.metrics7d;

  const activeItems = activeFilterKey
    ? snapshot.processing.allItems.filter((it) => entityMatchesProject(it, activeFilterKey))
    : snapshot.processing.allItems;
  const archivedItems = activeFilterKey
    ? snapshot.archived.recentReleased.filter((r) => entityMatchesProject(r, activeFilterKey))
    : snapshot.archived.recentReleased;

  const allRulesList = [
    ...snapshot.evolution.tierARules,
    ...snapshot.evolution.tierBRules,
    ...snapshot.evolution.retiredRules.slice(0, 3),
  ];
  const rulesList = activeFilterKey
    ? allRulesList.filter(
        (r) =>
          entityMatchesProject(r, activeFilterKey)
          || (r.projectKey === null && r.projectKeys.length === 0),
      )
    : allRulesList;

  const topicsList = activeFilterKey
    ? snapshot.knowledge.allTopics.filter((t) => t.projectKey === activeFilterKey)
    : snapshot.knowledge.allTopics;

  const topicsTotal = activeFilterKey
    ? topicsList.length
    : (wm?.topics.total ?? snapshot.knowledge.allTopics.length);
  const topicsCompiled = activeFilterKey
    ? topicsList.filter((t) => !t.needsCompile).length
    : (wm?.topics.compiled ?? snapshot.knowledge.allTopics.filter((t) => !t.needsCompile).length);

  const renderedIssueAnchors = new Set<string>();
  const canRenderIssuePlanet = (itemId: string): boolean => {
    if (renderedIssueAnchors.has(itemId)) return false;
    const nodeId = itemNodeId(itemId);
    if (graphNodeIds && !graphNodeIds.has(nodeId)) return false;
    renderedIssueAnchors.add(itemId);
    return true;
  };

  return (
    <div className="po-focus-viewport" data-testid="pipeline-focus-list">
      <div className="po-focus-tabs" role="tablist" aria-label="五大支柱清单筛选">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'all'}
          className={tab === 'all' ? 'po-focus-tab po-focus-tab-active' : 'po-focus-tab'}
          onClick={() => setTab('all')}
        >
          全部五大支柱
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'p1'}
          className={tab === 'p1' ? 'po-focus-tab po-focus-tab-active' : 'po-focus-tab'}
          onClick={() => setTab('p1')}
        >
          01 消息分诊 ({snapshot.intake.counts.pending})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'p2'}
          className={tab === 'p2' ? 'po-focus-tab po-focus-tab-active' : 'po-focus-tab'}
          onClick={() => setTab('p2')}
        >
          02 在途产线 ({activeItems.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'p3'}
          className={tab === 'p3' ? 'po-focus-tab po-focus-tab-active' : 'po-focus-tab'}
          onClick={() => setTab('p3')}
        >
          03 归档脉搏 ({activeFilterKey ? archivedItems.length : snapshot.processing.counts.recentReleasedCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'p4'}
          className={tab === 'p4' ? 'po-focus-tab po-focus-tab-active' : 'po-focus-tab'}
          onClick={() => setTab('p4')}
        >
          04 经验规则 ({activeFilterKey ? rulesList.length : snapshot.evolution.activeRules.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'p5'}
          className={tab === 'p5' ? 'po-focus-tab po-focus-tab-active' : 'po-focus-tab'}
          onClick={() => setTab('p5')}
        >
          05 Wiki 资产 ({topicsCompiled}/{topicsTotal})
        </button>
      </div>

      {/* PILLAR 1: INTAKE */}
      {show('p1') ? (
        <section className="po-focus-section" aria-label="消息进来分诊清单">
          <div className="po-focus-section-head">
            <span>01 // 消息进来 · AI 认知分诊队列</span>
            <span className="po-focus-meta">
              待处理 {snapshot.intake.counts.pending} / 自动解决 {snapshot.intake.counts.processed} /
              拦噪声 {snapshot.intake.counts.ignored}
            </span>
          </div>
          <table className="po-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>来源</th>
                <th>标题</th>
                <th>状态</th>
                <th>快捷操作</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.intake.recentEvents.length > 0 ? (
                snapshot.intake.recentEvents.slice(0, 10).map((ev) => {
                  const isSel = selection.type === 'inbox-event' && selection.id === ev.id;
                  const stCls =
                    ev.handlingStatus === 'pending'
                      ? 'po-badge po-badge-orange'
                      : ev.handlingStatus === 'processed'
                        ? 'po-badge po-badge-ok'
                        : 'po-badge po-badge-slate';
                  const isBusy = busyActionKey?.startsWith(`inbox:${ev.id}:`) ?? false;
                  return (
                    <tr
                      key={ev.id}
                      className={isSel ? 'po-row-selected' : undefined}
                      onClick={() => onSelect({ type: 'inbox-event', id: ev.id }, true)}
                    >
                      <td className="po-mono po-cell-primary">{ev.trackerKey ?? ev.id.slice(0, 9)}</td>
                      <td>
                        <div>{ev.channelName}</div>
                        <div className="po-cell-sub">
                          {ev.sender || '未知'} ·{' '}
                          {formatRelativeTime(ev.lastTsMs || ev.updatedAt)}
                        </div>
                      </td>
                      <td className="po-cell-primary">{ev.title}</td>
                      <td>
                        <span className={stCls}>{ev.handlingStatus}</span>
                      </td>
                      <td>
                        {ev.handlingStatus === 'pending' ? (
                          <span className="po-cell-actions">
                            <button
                              type="button"
                              className="po-btn-key po-btn-sm po-btn-ok"
                              disabled={isBusy}
                              onClick={(e) => {
                                e.stopPropagation();
                                onInboxAction(ev.id, 'promote');
                              }}
                            >
                              入队
                            </button>
                            <button
                              type="button"
                              className="po-btn-key po-btn-sm"
                              disabled={isBusy}
                              onClick={(e) => {
                                e.stopPropagation();
                                onInboxAction(ev.id, 'ignore');
                              }}
                            >
                              忽略
                            </button>
                          </span>
                        ) : (
                          <span className="po-focus-meta">{ev.handlingSource ?? '—'}</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={5} className="po-table-empty">
                    暂无近期收件箱信号
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      ) : null}

      {/* PILLAR 2: PROCESSING */}
      {show('p2') ? (
        <section className="po-focus-section" aria-label="在途产线清单">
          <div className="po-focus-section-head">
            <span>02 // 问题处理 · 5 阶段产线清单</span>
            <span className="po-badge po-badge-orange po-mono">
              正交阻塞 {snapshot.processing.counts.blockedCount}
            </span>
          </div>
          <table className="po-table">
            <thead>
              <tr>
                <th>事项</th>
                <th>阶段</th>
                <th>项目</th>
                <th>标题 &amp; 阻塞态</th>
                <th>Agent / 审查</th>
              </tr>
            </thead>
            <tbody>
              {activeItems.length > 0 ? (
                activeItems.slice(0, 20).map((it) => {
                  const isSel = selection.type === 'item' && selection.id === it.id;
                  const isProjMatch =
                    activeHighlightKey !== null && entityMatchesProject(it, activeHighlightKey);
                  const isProjDim = activeHighlightKey !== null && !isProjMatch;
                  const rowCls = [
                    isSel ? 'po-row-selected' : '',
                    isProjMatch ? 'po-row-proj-match' : '',
                    isProjDim ? 'po-row-proj-dim' : '',
                  ]
                    .filter(Boolean)
                    .join(' ') || undefined;
                  const showPlanet = canRenderIssuePlanet(it.id);
                  return (
                    <tr
                      key={it.id}
                      className={rowCls}
                      onClick={() => onSelect({ type: 'item', id: it.id }, true)}
                    >
                      <td className="po-mono po-tone-accent">
                        <span className="po-focus-id-cell">
                          {showPlanet ? <PlanetAnchor id={itemNodeId(it.id)} size={18} /> : null}
                          <span>{it.id}</span>
                        </span>
                      </td>
                      <td>
                        <span className="po-badge po-badge-accent">{statusLabel(it.status)}</span>
                      </td>
                      <td>{it.projectLabel}</td>
                      <td>
                        <div className="po-cell-primary">{it.title}</div>
                        {it.blockedReason ? (
                          <div className="po-cell-sub po-tone-orange">⚠ 阻塞：{it.blockedReason}</div>
                        ) : null}
                      </td>
                      <td className="po-mono">
                        {it.agentSession
                          ? `${it.agentSession.sessionId.slice(0, 8)} (${it.agentSession.status})`
                          : it.harvestSummary?.reviewVerdict?.toUpperCase() ?? '—'}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={5} className="po-table-empty">
                    {activeFilterKey ? '该项目当前无在途事项' : '当前产线无在途事项'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      ) : null}

      {/* PILLAR 3: ARCHIVE */}
      {show('p3') ? (
        <section className="po-focus-section" aria-label="近期已上线归档清单">
          <div className="po-focus-section-head">
            <span>
              03 // 问题归档 · 近期上线（7日 +{snapshot.archived.recentReleasedCount7d}）
            </span>
            <span className="po-focus-meta po-tone-ok">
              24h 自动: 分诊{p24.autoInboxResolved} · 流转{p24.autoLifecycleMoved} · 自愈
              {p24.selfHealFixed}
            </span>
          </div>
          <table className="po-table">
            <thead>
              <tr>
                <th>事项</th>
                <th>项目</th>
                <th>标题</th>
                <th>归档时间</th>
                <th>0ms 撤销</th>
              </tr>
            </thead>
            <tbody>
              {archivedItems.length > 0 ? (
                archivedItems.slice(0, 10).map((r) => {
                  const isSel = selection.type === 'archive' && selection.id === r.id;
                  const isProjMatch =
                    activeHighlightKey !== null && entityMatchesProject(r, activeHighlightKey);
                  const isProjDim = activeHighlightKey !== null && !isProjMatch;
                  const rowCls = [
                    isSel ? 'po-row-selected' : '',
                    isProjMatch ? 'po-row-proj-match' : '',
                    isProjDim ? 'po-row-proj-dim' : '',
                  ]
                    .filter(Boolean)
                    .join(' ') || undefined;
                  const showPlanet = canRenderIssuePlanet(r.id);
                  return (
                    <tr
                      key={r.id}
                      className={rowCls}
                      onClick={() => onSelect({ type: 'archive', id: r.id }, true)}
                    >
                      <td className="po-mono po-tone-ok">
                        <span className="po-focus-id-cell">
                          {showPlanet ? <PlanetAnchor id={itemNodeId(r.id)} size={18} /> : null}
                          <span>{r.id}</span>
                        </span>
                      </td>
                      <td>{r.projectLabel}</td>
                      <td className="po-cell-primary">{r.title}</td>
                      <td className="po-mono">{formatRelativeTime(r.updatedAt)}</td>
                      <td>
                        {r.undoableStep ? (
                          <button
                            type="button"
                            className="po-btn-key po-btn-sm po-btn-orange"
                            disabled={busyActionKey === `undo:${r.undoableStep.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onUndoStep(r.undoableStep!.id, r.undoableStep!.title);
                            }}
                          >
                            ↩ 0ms 撤销
                          </button>
                        ) : (
                          <span className="po-focus-meta">已归档</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={5} className="po-table-empty">
                    {activeFilterKey ? '该项目暂无近期归档记录' : '暂无近期归档记录'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      ) : null}

      {/* PILLAR 4: EXPERIENCE RULES */}
      {show('p4') ? (
        <section className="po-focus-section" aria-label="经验规则与墓碑清单">
          <div className="po-focus-section-head">
            <span>04 // 经验总结 · Tier A/B &amp; 淘汰墓碑</span>
            <span className="po-focus-meta po-tone-orange">
              Brain {dual.brain.pct !== null ? `${dual.brain.pct.toFixed(1)}%` : '—'} ≠ Agent{' '}
              {dual.agentRuntime.estimated ? '~' : ''}
              {dual.agentRuntime.pct !== null ? `${dual.agentRuntime.pct.toFixed(1)}%` : '—'}
            </span>
          </div>
          <table className="po-table">
            <thead>
              <tr>
                <th>规则</th>
                <th>层级</th>
                <th>项目</th>
                <th>内容</th>
                <th>因果效用</th>
              </tr>
            </thead>
            <tbody>
              {rulesList.length > 0 ? (
                rulesList.slice(0, 12).map((r) => {
                  const isSel = selection.type === 'rule' && selection.id === r.id;
                  const isRetired = r.status === 'retired';
                  const isProjScoped = r.projectKey !== null || r.projectKeys.length > 0;
                  const isProjMatch =
                    activeHighlightKey !== null && entityMatchesProject(r, activeHighlightKey);
                  const isProjDim =
                    activeHighlightKey !== null && isProjScoped && !isProjMatch;
                  const rowCls = [
                    isSel ? 'po-row-selected' : '',
                    isProjMatch ? 'po-row-proj-match' : '',
                    isProjDim ? 'po-row-proj-dim' : '',
                  ]
                    .filter(Boolean)
                    .join(' ') || undefined;
                  const tierCls = isRetired
                    ? 'po-badge po-badge-slate'
                    : r.mountTier === 'inline'
                      ? 'po-badge po-badge-orange'
                      : 'po-badge po-badge-accent';
                  return (
                    <tr
                      key={r.id}
                      className={rowCls}
                      onClick={() => onSelect({ type: 'rule', id: r.id }, true)}
                    >
                      <td className={isRetired ? 'po-mono po-tone-slate' : 'po-mono po-cell-primary'}>
                        RULE-{r.id}
                      </td>
                      <td>
                        <span className={tierCls}>
                          {isRetired
                            ? '淘汰墓碑'
                            : r.mountTier === 'inline'
                              ? 'Tier A 内联'
                              : 'Tier B 索引'}
                        </span>
                      </td>
                      <td>{r.projectLabel}</td>
                      <td className={isRetired ? 'po-cell-strike' : 'po-cell-primary'}>{r.title}</td>
                      <td className="po-mono">
                        +{r.helpedCount}/-{r.hurtCount} · U={r.utilityScore.toFixed(2)}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={5} className="po-table-empty">
                    暂无经验规则记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      ) : null}

      {/* PILLAR 5: WIKI TOPICS */}
      {show('p5') ? (
        <section className="po-focus-section" aria-label="Wiki 主题资产清单">
          <div className="po-focus-section-head">
            <span>
              05 // 知识沉淀 · Wiki 主题资产（7d {wm?.queries.total ?? 0}次 · p50{' '}
              {wm?.queries.p50 !== null && wm?.queries.p50 !== undefined
                ? `${Math.round(wm.queries.p50)}ms`
                : '—'}
              ）
            </span>
            <span className="po-focus-meta po-tone-ok">
              {wm?.topics.verified ?? 0} 已验证 · {wm?.topics.stale ?? 0} 待重算 ·{' '}
              {wm?.topics.conflicted ?? 0} 冲突
            </span>
          </div>
          <table className="po-table">
            <thead>
              <tr>
                <th>Topic Key</th>
                <th>项目</th>
                <th>主题标题</th>
                <th>状态</th>
                <th>codeRefs / 7d 命中</th>
              </tr>
            </thead>
            <tbody>
              {topicsList.length > 0 ? (
                topicsList.slice(0, 12).map((t) => {
                  const tb = topicBadge(t);
                  const isSel = selection.type === 'topic' && selection.id === t.id;
                  const isProjMatch =
                    activeHighlightKey !== null && t.projectKey === activeHighlightKey;
                  const isProjDim = activeHighlightKey !== null && !isProjMatch;
                  const rowCls = [
                    isSel ? 'po-row-selected' : '',
                    isProjMatch ? 'po-row-proj-match' : '',
                    isProjDim ? 'po-row-proj-dim' : '',
                  ]
                    .filter(Boolean)
                    .join(' ') || undefined;
                  return (
                    <tr
                      key={t.id}
                      className={rowCls}
                      onClick={() => onSelect({ type: 'topic', id: t.id }, true)}
                    >
                      <td className="po-mono po-cell-primary">{t.topicKey}</td>
                      <td>
                        <span className="po-focus-proj-cell" title={t.projectKey}>
                          <span className={projectDotClass(t.projectKey)} aria-hidden="true" />
                          <span>{t.projectLabel}</span>
                        </span>
                      </td>
                      <td>
                        <div className="po-cell-primary">{t.title}</div>
                        {t.conflictNote ? (
                          <div className="po-cell-sub po-tone-orange">{t.conflictNote}</div>
                        ) : null}
                      </td>
                      <td>
                        <span className={tb.cls}>{tb.text}</span>
                      </td>
                      <td className="po-mono">
                        {t.codeRefs} ({t.staleCode}旧) · {t.hits7d}次
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={5} className="po-table-empty">
                    {activeFilterKey ? '该项目暂无已编译 Wiki 主题资产' : '暂无已编译 Wiki 主题资产'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}
