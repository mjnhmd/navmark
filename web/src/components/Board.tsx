import { useRef, useState } from 'react';
import type { Item, ItemKind, ItemStatus, ProjectSummary, WorkstreamView } from '../api';
import type { BoardOrganization } from '../boardOrganization';
import { formatTime, projectLabel, shortProjectKey } from '../format';
import { useI18n } from '../i18n';
import { BOARD_STATUSES, isBlocked, kindLabel, MOVE_TARGETS, statusLabel } from '../labels';
import { PlanetAnchor } from '../universe/context';
import { itemNodeId } from '../universe/model';
import { Icon } from './Icon';
import { BlockedBadge } from './StatusBadge';

export interface BoardProps {
  items: Item[];
  onOpen: (id: string) => void;
  onSelect?: (id: string) => void;
  projects?: ProjectSummary[];
  onMove?: (id: string, status: ItemStatus) => void;
  onDelete?: (item: Item) => void;
  organization?: BoardOrganization;
  compact?: boolean;
  selectionMode?: boolean;
  selectedIds?: ReadonlySet<string>;
  selectionDisabled?: boolean;
  onToggleSelection?: (item: Item) => void;
  workstreams?: WorkstreamView[];
  groupWorkstreams?: boolean;
  onUngroupWorkstream?: (id: string) => void;
  onOpenDrawer?: (id: string) => void;
}

export function Board({
  items,
  onOpen,
  onSelect,
  projects = [],
  onMove,
  onDelete,
  organization,
  compact = false,
  selectionMode = false,
  selectedIds,
  selectionDisabled = false,
  onToggleSelection,
  workstreams = [],
  groupWorkstreams = false,
  onUngroupWorkstream,
  onOpenDrawer,
}: BoardProps) {
  const { pick } = useI18n();
  const [over, setOver] = useState<ItemStatus | null>(null);
  const touch = useRef<{ id: string; x: number; y: number; moved: boolean } | null>(null);
  const byStatus = (status: ItemStatus) => items.filter((item) => item.status === status);
  const names = new Map(projects.map((p) => [p.projectKey, projectLabel(p)]));

  const bugOriginLabel = (kind: keyof typeof bugOrigins): string => bugOrigins[kind];
  const bugOrigins = {
    independent: pick('Independent', '独立问题'),
    regression: pick('Regression', '回归发现'),
    external_report: pick('External report', '外部反馈'),
    monitoring: pick('Monitoring', '监控发现'),
  } as const;

  const workstreamBasisLabel = (basis: WorkstreamView['groupingBasis']): string => {
    switch (basis) {
      case 'branch':
        return pick('Shared branch', '同分支聚合');
      case 'agent_session':
        return pick('Shared Agent session', '同 Agent 会话');
      case 'ai_semantic':
        return pick('AI workstream', 'AI 聚合工作单元');
      case 'manual':
      default:
        return pick('Manual workstream', '手动工作单元');
    }
  };

  const kindGroups: Array<{ kind: ItemKind; label: string }> = [
    { kind: 'requirement', label: kindLabel('requirement') },
    { kind: 'bug', label: kindLabel('bug') },
  ];

  const renderCard = (item: Item) => {
    const organizationInfo = organization?.items[item.id];
    const selected = selectedIds?.has(item.id) ?? false;
    const checkbox = selectionMode ? (
      <label className="board-select-control" onClick={(event) => event.stopPropagation()}>
        <input
          type="checkbox"
          aria-label={`${item.id} ${item.title}`}
          checked={selected}
          disabled={selectionDisabled}
          onChange={() => onToggleSelection?.(item)}
        />
      </label>
    ) : null;

    return (
      <li
        className={`mission-card${compact ? ' mission-card-compact' : ''}${selected ? ' mission-card-selected' : ''}`}
        key={item.id}
        onClick={(event) => {
          if (!selectionMode) onSelect?.(item.id);
          else if (
            !selectionDisabled &&
            !(event.target as HTMLElement).closest('button, input, select, details')
          ) {
            onToggleSelection?.(item);
          }
        }}
        onDoubleClick={() => {
          if (!selectionMode) onOpen(item.id);
        }}
        draggable={Boolean(onMove) && !selectionMode}
        onDragStart={(e) => {
          e.dataTransfer.setData('application/x-navmark-item', item.id);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragEnd={() => setOver(null)}
      >
        {compact ? (
          <div className="mission-card-head mission-card-head-compact">
            {checkbox}
            <PlanetAnchor id={itemNodeId(item.id)} size={18} />
            <code>{item.id}</code>
            {onDelete && !selectionMode ? (
              <button
                type="button"
                className="board-delete"
                aria-label={`${pick('Delete', '删除')} ${item.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(item);
                }}
              >
                {pick('Delete', '删除')}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="mission-card-head">
            {checkbox}
            <PlanetAnchor id={itemNodeId(item.id)} size={24} />
            <span className={`kind-chip kind-chip-${item.kind}`}>
              {item.kind === 'bug' ? 'BUG' : kindLabel('requirement')}
            </span>
            <BlockedBadge item={item} />
            <code>{item.id}</code>
          </div>
        )}
        <button
          className="mission-card-title"
          disabled={selectionMode && selectionDisabled}
          onClick={(e) => {
            e.stopPropagation();
            if (selectionMode) onToggleSelection?.(item);
            else onOpen(item.id);
          }}
        >
          {item.title}
        </button>
        {compact ? null : (
          <>
            <p className="mission-card-progress">
              {isBlocked(item)
                ? `${pick('Blocked:', '阻塞：')} ${item.blockedReason ?? ''}`
                : item.latestProgress ||
                  item.description ||
                  pick('Awaiting latest progress update', '等待记录最新进展')}
            </p>
            {(() => {
              const extra: string[] = [];
              if (organizationInfo?.affectedRequirements.length) {
                extra.push(
                  pick(
                    `Affects ${organizationInfo.affectedRequirements.length}`,
                    `影响验收 ${organizationInfo.affectedRequirements.length}`,
                  ),
                );
              }
              if (organizationInfo?.attribution) extra.push(pick('Attribution', '引入来源'));
              if (organizationInfo?.bugOrigin) extra.push(pick('Origin', '来源登记'));
              if (item.kind === 'bug' && organizationInfo?.bugSource === 'unknown') {
                extra.push(pick('Origin unknown', '来源未登记'));
              }
              if (item.nextStep) extra.push(pick('Next step', '下一步'));
              if (extra.length === 0) return null;
              return (
                <details className="mission-card-more">
                  <summary>{extra.join(' · ')}</summary>
                  {organizationInfo?.affectedRequirements.length ? (
                    <p className="mission-card-affects">
                      {pick('Affects ', '影响验收 ')}
                      {organizationInfo.affectedRequirements
                        .map(
                          (req) =>
                            `${req.itemId}${req.blocking ? pick(' (blocking)', '（阻塞）') : ''}`,
                        )
                        .join(', ')}
                    </p>
                  ) : null}
                  {organizationInfo?.attribution ? (
                    <p className="mission-card-attribution">
                      {pick('Attribution: ', '引入来源 ')}
                      {organizationInfo.attribution.confirmed
                        ? pick(
                            `${organizationInfo.attribution.confirmed} confirmed`,
                            `已确认 ${organizationInfo.attribution.confirmed} 条`,
                          )
                        : organizationInfo.attribution.supported
                          ? pick(
                              `${organizationInfo.attribution.supported} supported`,
                              `有证据 ${organizationInfo.attribution.supported} 条`,
                            )
                          : pick(
                              `${organizationInfo.attribution.candidate} candidate`,
                              `候选 ${organizationInfo.attribution.candidate} 条`,
                            )}
                    </p>
                  ) : null}
                  {organizationInfo?.bugOrigin ? (
                    <p className="mission-card-source">
                      {pick('Origin: ', '来源登记 ')}
                      {bugOriginLabel(organizationInfo.bugOrigin)}
                    </p>
                  ) : null}
                  {item.kind === 'bug' && organizationInfo?.bugSource === 'unknown' ? (
                    <p className="mission-card-source-unknown">
                      {pick('Origin unregistered', '来源未登记')}
                    </p>
                  ) : null}
                  {item.nextStep ? (
                    <p className="mission-next-step">
                      <Icon name="arrow" size={13} />
                      <span className="mission-next-step-text">{item.nextStep}</span>
                    </p>
                  ) : null}
                </details>
              );
            })()}
            <div className="mission-card-projects">
              {(item.projectKeys ?? []).map((key) => (
                <span key={key} title={key}>
                  {names.get(key) || shortProjectKey(key)}
                </span>
              ))}
            </div>
            <footer className="mission-card-footer">
              <span>{formatTime(item.updatedAt)}</span>
              <div className="mission-card-actions">
                {onOpenDrawer && !selectionMode ? (
                  <button
                    type="button"
                    className="board-drawer-trigger"
                    aria-label={`${pick('Open drawer', '在工作台抽屉打开')} ${item.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenDrawer(item.id);
                    }}
                  >
                    {pick('Drawer ▸', '工作台 ▸')}
                  </button>
                ) : null}
                {onDelete && !selectionMode ? (
                  <button
                    type="button"
                    className="board-delete"
                    aria-label={`${pick('Delete', '删除')} ${item.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(item);
                    }}
                  >
                    {pick('Delete', '删除')}
                  </button>
                ) : null}
                {!selectionMode ? (
                  <button
                    className="icon-button"
                    aria-label={item.title}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(item.id);
                    }}
                  >
                    <Icon name="arrow" size={15} />
                  </button>
                ) : null}
              </div>
            </footer>
            {onMove && !selectionMode ? (
              <div className="card-move-controls">
                <button
                  className="card-drag-handle"
                  aria-label={`${pick('Drag', '拖动')} ${item.title}`}
                  onPointerDown={(e) => {
                    if (e.pointerType !== 'touch') return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    touch.current = { id: item.id, x: e.clientX, y: e.clientY, moved: false };
                  }}
                  onPointerMove={(e) => {
                    if (!touch.current) return;
                    if (Math.hypot(e.clientX - touch.current.x, e.clientY - touch.current.y) > 8) {
                      touch.current.moved = true;
                    }
                    const target = document
                      .elementFromPoint(e.clientX, e.clientY)
                      ?.closest<HTMLElement>('[data-board-status]');
                    setOver((target?.dataset.boardStatus as ItemStatus) ?? null);
                  }}
                  onPointerUp={(e) => {
                    const drag = touch.current;
                    touch.current = null;
                    const target = document
                      .elementFromPoint(e.clientX, e.clientY)
                      ?.closest<HTMLElement>('[data-board-status]')
                      ?.dataset.boardStatus as ItemStatus | undefined;
                    if (drag?.moved && target && target !== item.status) onMove(item.id, target);
                    setOver(null);
                  }}
                  onPointerCancel={() => {
                    touch.current = null;
                    setOver(null);
                  }}
                >
                  ⠿<span>{pick('Drag', '拖动')}</span>
                </button>
                <select
                  className="select"
                  aria-label={`${pick('Move', '移动')} ${item.title}`}
                  value={item.status}
                  onChange={(e) => {
                    if (e.target.value !== item.status) onMove(item.id, e.target.value as ItemStatus);
                  }}
                >
                  {MOVE_TARGETS.map((s) => (
                    <option key={s} value={s}>
                      {statusLabel(s)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </>
        )}
      </li>
    );
  };

  const workstreamByItem = new Map<string, WorkstreamView>();
  if (groupWorkstreams && !selectionMode) {
    for (const ws of workstreams) {
      for (const m of ws.members) {
        if (!workstreamByItem.has(m.itemId)) workstreamByItem.set(m.itemId, ws);
      }
    }
  }

  const renderWorkstreamCard = (ws: WorkstreamView, colItems: Item[]) => {
    const primary = colItems[0]!;
    const projLabel = ws.projectKey
      ? names.get(ws.projectKey) || shortProjectKey(ws.projectKey)
      : null;
    return (
      <li className="mission-card workstream-card" key={`ws:${ws.id}`}>
        <div className="workstream-head">
          <span className="workstream-badge">{workstreamBasisLabel(ws.groupingBasis)}</span>
          <span className="workstream-count">
            {pick(`${colItems.length} grouped`, `${colItems.length} 项合为 1 条`)}
          </span>
          {ws.branchName ? <code>{ws.branchName}</code> : null}
          {onUngroupWorkstream ? (
            <button
              type="button"
              className="board-delete"
              title={pick('Ungroup into individual cards', '拆分为独立卡片')}
              onClick={(e) => {
                e.stopPropagation();
                onUngroupWorkstream(ws.id);
              }}
            >
              {pick('Ungroup', '拆分')}
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="mission-card-title"
          onClick={() => onOpen(primary.id)}
        >
          {ws.title}
        </button>
        {ws.summary ? <p className="workstream-summary">{ws.summary}</p> : null}
        <details className="mission-card-more">
          <summary>
            {pick(
              `Expand ${colItems.length} member items (${colItems.map((i) => i.id).join(' · ')})`,
              `展开查看 ${colItems.length} 个关联事项（${colItems.map((i) => i.id).join(' · ')}）`,
            )}
          </summary>
          <ul className="workstream-members">
            {colItems.map((sub) => (
              <li key={sub.id} className="workstream-member-row">
                <button
                  type="button"
                  className="workstream-member-btn"
                  onClick={() => onOpen(sub.id)}
                >
                  <span className={`kind-chip kind-chip-${sub.kind}`}>
                    {sub.kind === 'bug' ? 'BUG' : kindLabel('requirement')}
                  </span>
                  <code>{sub.id}</code>
                  <span>{sub.title}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
        {projLabel ? (
          <div className="mission-card-projects">
            <span title={ws.projectKey ?? ''}>{projLabel}</span>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <div
      className={`board${compact ? ' board-compact' : ''}`}
      role="group"
      aria-label={pick('Kanban Board', '事项看板')}
    >
      {BOARD_STATUSES.map((status, index) => {
        const column = byStatus(status);
        const colWsClusters: Array<{ ws: WorkstreamView; members: Item[] }> = [];
        const collapsedIds = new Set<string>();
        if (groupWorkstreams && !selectionMode && workstreamByItem.size > 0) {
          const grouped = new Map<string, { ws: WorkstreamView; members: Item[] }>();
          for (const item of column) {
            const ws = workstreamByItem.get(item.id);
            if (!ws) continue;
            const entry = grouped.get(ws.id) ?? { ws, members: [] };
            entry.members.push(item);
            grouped.set(ws.id, entry);
          }
          for (const entry of grouped.values()) {
            if (entry.members.length >= 2) {
              colWsClusters.push(entry);
              for (const m of entry.members) collapsedIds.add(m.id);
            }
          }
        }
        const ungroupedColumn = column.filter((item) => !collapsedIds.has(item.id));
        return (
          <section
            className={`board-column board-column-${status}${over === status ? ' board-column-drop' : ''}`}
            key={status}
            data-board-status={status}
            aria-label={statusLabel(status)}
            onDragOver={(event) => {
              if (
                !selectionMode &&
                onMove &&
                event.dataTransfer.types.includes('application/x-navmark-item')
              ) {
                event.preventDefault();
                setOver(status);
              }
            }}
            onDragLeave={() => setOver(null)}
            onDrop={(event) => {
              event.preventDefault();
              setOver(null);
              const id = event.dataTransfer.getData('application/x-navmark-item');
              if (!selectionMode && items.some((i) => i.id === id && i.status !== status)) {
                onMove?.(id, status);
              }
            }}
          >
            <header className="board-column-head">
              <span className="column-status-dot" />
              <h2>{statusLabel(status)}</h2>
              <span className="column-count">{column.length}</span>
              <span className="column-orbit-index">0{index + 1}</span>
            </header>
            <div className="board-column-track" />
            {column.length ? (
              <div className="board-kind-groups">
                {colWsClusters.length > 0 ? (
                  <section
                    className="board-kind-group"
                    aria-label={`${statusLabel(status)} Workstreams`}
                  >
                    <header className="board-kind-head">
                      <span>{pick('Workstreams', '工作单元')}</span>
                      <small>{colWsClusters.length}</small>
                    </header>
                    <ul className="board-cards">
                      {colWsClusters.map(({ ws, members }) => renderWorkstreamCard(ws, members))}
                    </ul>
                  </section>
                ) : null}
                {kindGroups.map(({ kind, label }) => {
                  const group = ungroupedColumn.filter((item) => item.kind === kind);
                  if (!group.length) return null;
                  return (
                    <section
                      className={`board-kind-group board-kind-group-${kind}`}
                      key={kind}
                      aria-label={`${statusLabel(status)} ${label}`}
                    >
                      <header className="board-kind-head">
                        <span>{label}</span>
                        <small>{group.length}</small>
                      </header>
                      <ul className="board-cards">{group.map(renderCard)}</ul>
                    </section>
                  );
                })}
              </div>
            ) : (
              <ul className="board-cards">
                <li className="board-empty">
                  <span className="empty-orbit" />
                  <span>{pick('Empty', '暂无事项')}</span>
                </li>
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}
