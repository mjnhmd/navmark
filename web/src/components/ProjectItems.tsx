import { useEffect, useMemo, useState } from 'react';
import type { Item, ItemKind, ItemStatus } from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';
import { FILTER_STATUSES, isBlocked, kindLabel, statusLabel } from '../labels';
import { resolveItemTrackerChips } from '../trackerLinks';
import { Icon } from './Icon';
import { BlockedBadge, StatusBadge } from './StatusBadge';

export type ProjectItemsScope = 'active' | 'blocked' | 'all' | ItemStatus;

export interface ProjectItemsProps {
  items: Item[];
  onOpen: (id: string) => void;
  itemBranches?: Record<string, string[]>;
  trackerBaseUrl?: string | null;
  repoUrl?: string | null;
  scopeRequest?: { scope: ProjectItemsScope; seq: number } | null;
  onNotice?: (message: string) => void;
}

const STATUS_ORDER: Record<ItemStatus, number> = {
  developing: 0,
  pending_test: 1,
  testing: 2,
  pending_release: 3,
  released: 4,
};

function compactText(value: string): string {
  return value.trim().replace(/\s+/gu, ' ');
}

function DenseItemRows({
  items,
  onOpen,
  itemBranches,
  trackerBaseUrl,
  repoUrl,
  onNotice,
}: {
  items: Item[];
  onOpen: (id: string) => void;
  itemBranches?: Record<string, string[]>;
  trackerBaseUrl?: string | null;
  repoUrl?: string | null;
  onNotice?: (message: string) => void;
}) {
  const { pick, resolveText } = useI18n();

  const pickSubline = (
    item: Item,
  ): { tag: string; tone: 'blocked' | 'next' | 'muted'; text: string } => {
    if (isBlocked(item)) {
      return {
        tag: pick('Blocked', '阻塞'),
        tone: 'blocked',
        text: compactText(
          item.blockedReason || pick('Waiting to be unblocked', '等待解阻'),
        ),
      };
    }
    if (item.nextStep?.trim()) {
      return {
        tag: pick('Next', '下一步'),
        tone: 'next',
        text: compactText(item.nextStep),
      };
    }
    if (item.latestProgress?.trim()) {
      return {
        tag: pick('Progress', '进展'),
        tone: 'muted',
        text: compactText(item.latestProgress),
      };
    }
    if (item.description?.trim()) {
      return {
        tag: pick('Detail', '说明'),
        tone: 'muted',
        text: compactText(item.description),
      };
    }
    return {
      tag: pick('Progress', '进展'),
      tone: 'muted',
      text: pick('Awaiting progress update', '等待记录最新进展'),
    };
  };

  return (
    <ul className="proj-item-list">
      {items.map((item) => {
        const blocked = isBlocked(item);
        const subline = pickSubline(item);
        const trackerChips = resolveItemTrackerChips({
          trackerType: item.trackerType,
          trackerKey: item.trackerKey,
          trackerUrl: item.trackerUrl,
          trackerBaseUrl,
          repoUrl,
          description: item.description,
        });
        const primaryChip = trackerChips[0] ?? null;
        const branches = itemBranches?.[item.id] ?? [];
        const primaryBranch = branches[0] ?? null;
        const extraBranchCount = Math.max(0, branches.length - 1);

        return (
          <li
            key={item.id}
            className={`proj-item-row${blocked ? ' is-blocked' : ''}`}
          >
            <button
              type="button"
              className="proj-item-main-btn"
              aria-label={`${kindLabel(item.kind)} ${item.id}: ${item.title}`}
              onClick={() => onOpen(item.id)}
            >
              <span className="proj-item-top">
                <StatusBadge status={item.status} />
                <BlockedBadge item={item} />
                <code className="mono proj-item-id">{item.id}</code>
                <strong className="proj-item-title" title={item.title}>
                  {item.title}
                </strong>
              </span>
              <span className="proj-item-sub">
                <span className={`proj-sub-tag is-${subline.tone}`}>{subline.tag}</span>
                <span className={`proj-sub-text is-${subline.tone}`}>{subline.text}</span>
              </span>
            </button>

            <div className="proj-item-side">
              {primaryChip ? (
                primaryChip.url ? (
                  <a
                    className="project-item-chip project-item-chip-tracker mono"
                    href={primaryChip.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={primaryChip.url}
                  >
                    {primaryChip.label ? `${resolveText(primaryChip.label)} ` : ''}
                    {primaryChip.key} ↗
                  </a>
                ) : (
                  <span className="project-item-chip project-item-chip-tracker mono">
                    {primaryChip.label ? `${resolveText(primaryChip.label)} ` : ''}
                    {primaryChip.key}
                  </span>
                )
              ) : null}

              {primaryBranch ? (
                <button
                  type="button"
                  className="project-item-chip project-item-chip-branch mono"
                  title={branches.join(', ')}
                  onClick={async () => {
                    const ok = await writeBrowserClipboard(primaryBranch);
                    onNotice?.(
                      ok
                        ? pick(`Copied branch ${primaryBranch}`, `已复制分支名 ${primaryBranch}`)
                        : pick('Copy failed', '复制失败'),
                    );
                  }}
                >
                  ⎇ {primaryBranch}
                  {extraBranchCount > 0 ? ` +${extraBranchCount}` : ''}
                </button>
              ) : null}

              <span className="proj-item-arrow" aria-hidden="true">
                <Icon name="arrow" size={14} />
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function ProjectItems({
  items,
  onOpen,
  itemBranches,
  trackerBaseUrl,
  repoUrl,
  scopeRequest = null,
  onNotice,
}: ProjectItemsProps) {
  const { pick } = useI18n();
  const [scope, setScope] = useState<ProjectItemsScope>('active');
  const [kindFilter, setKindFilter] = useState<'all' | ItemKind>('all');
  const [query, setQuery] = useState('');
  const [archiveOpen, setArchiveOpen] = useState(false);

  useEffect(() => {
    if (!scopeRequest) return;
    setScope(scopeRequest.scope);
    setKindFilter('all');
  }, [scopeRequest?.seq]);

  const sorted = useMemo(
    () =>
      [...items].sort((left, right) => {
        const leftBlocked = isBlocked(left) ? 0 : 1;
        const rightBlocked = isBlocked(right) ? 0 : 1;
        if (leftBlocked !== rightBlocked) return leftBlocked - rightBlocked;
        const byStatus = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
        if (byStatus !== 0) return byStatus;
        return right.updatedAt.localeCompare(left.updatedAt);
      }),
    [items],
  );

  const stageCounts = useMemo(() => {
    const counts: Record<ItemStatus, number> = {
      developing: 0,
      pending_test: 0,
      testing: 0,
      pending_release: 0,
      released: 0,
    };
    for (const item of sorted) {
      counts[item.status] += 1;
    }
    return counts;
  }, [sorted]);

  const openCount = sorted.filter((i) => i.status !== 'released').length;
  const blockedCount = sorted.filter((i) => isBlocked(i)).length;
  const releasedCount = stageCounts.released;

  const effectiveScope: ProjectItemsScope =
    scope === 'active' && openCount === 0 && releasedCount > 0 ? 'all' : scope;

  const needle = query.trim().toLowerCase();

  const matchesSearch = (item: Item): boolean => {
    if (!needle) return true;
    const branches = (itemBranches?.[item.id] ?? []).join(' ');
    const haystack =
      `${item.id} ${item.title} ${item.trackerKey ?? ''} ${item.latestProgress ?? ''} ${item.nextStep ?? ''} ${item.blockedReason ?? ''} ${branches}`.toLowerCase();
    return haystack.includes(needle);
  };

  const matchesScope = (item: Item): boolean => {
    if (effectiveScope === 'active') return item.status !== 'released';
    if (effectiveScope === 'blocked') return isBlocked(item);
    if (effectiveScope === 'all') return true;
    return item.status === effectiveScope;
  };

  // Scope + search first so kind counts always match the visible scope
  const scopedItems = sorted.filter((item) => matchesScope(item) && matchesSearch(item));
  const scopedReqCount = scopedItems.filter((i) => i.kind === 'requirement').length;
  const scopedBugCount = scopedItems.filter((i) => i.kind === 'bug').length;

  const visibleItems = scopedItems.filter(
    (item) => kindFilter === 'all' || item.kind === kindFilter,
  );

  const archivedReleased =
    effectiveScope === 'active'
      ? sorted.filter(
          (item) =>
            item.status === 'released' &&
            matchesSearch(item) &&
            (kindFilter === 'all' || item.kind === kindFilter),
        )
      : [];

  const requirements = visibleItems.filter((item) => item.kind === 'requirement');
  const bugs = visibleItems.filter((item) => item.kind === 'bug');

  const activeStageButtons = FILTER_STATUSES.filter((st) => stageCounts[st] > 0);

  return (
    <section
      className="proj-work-panel"
      id="project-items"
      aria-label={pick('Linked Items', '关联事项')}
    >
      {items.length > 0 ? (
        <div
          className="proj-stage-bar"
          role="img"
          aria-label={pick('Stage distribution', '推进阶段分布')}
        >
          {FILTER_STATUSES.map((st) => {
            const count = stageCounts[st];
            if (count === 0) return null;
            return (
              <button
                key={st}
                type="button"
                className={`proj-stage-seg proj-stage-seg-${st}${effectiveScope === st ? ' is-selected' : ''}`}
                style={{ width: `${(count / items.length) * 100}%` }}
                title={`${statusLabel(st)}: ${count}`}
                aria-label={`${statusLabel(st)}: ${count}`}
                onClick={() => setScope((prev) => (prev === st ? 'active' : st))}
              />
            );
          })}
        </div>
      ) : null}

      {items.length > 0 ? (
        <div
          className="proj-work-toolbar"
          role="region"
          aria-label={pick('Filter project items', '筛选项目事项')}
        >
          <div className="proj-toolbar-row">
            <div
              className="project-filter-group"
              role="group"
              aria-label={pick('Filter by status', '按推进状态筛选')}
            >
              {openCount > 0 ? (
                <button
                  type="button"
                  className={`project-filter-pill${effectiveScope === 'active' ? ' is-active' : ''}`}
                  aria-pressed={effectiveScope === 'active'}
                  onClick={() => setScope('active')}
                >
                  {pick('Active', '在办')} <span className="mono">{openCount}</span>
                </button>
              ) : null}
              {blockedCount > 0 ? (
                <button
                  type="button"
                  className={`project-filter-pill project-filter-pill-danger${effectiveScope === 'blocked' ? ' is-active' : ''}`}
                  aria-pressed={effectiveScope === 'blocked'}
                  onClick={() => setScope('blocked')}
                >
                  <i className="proj-dot proj-dot-danger" aria-hidden="true" />
                  {pick('Blocked', '阻塞')} <span className="mono">{blockedCount}</span>
                </button>
              ) : null}
              {activeStageButtons.map((st) => (
                <button
                  key={st}
                  type="button"
                  className={`project-filter-pill${effectiveScope === st ? ' is-active' : ''}`}
                  aria-pressed={effectiveScope === st}
                  onClick={() => setScope((prev) => (prev === st ? 'active' : st))}
                >
                  <i className={`proj-dot proj-dot-${st}`} aria-hidden="true" />
                  {statusLabel(st)} <span className="mono">{stageCounts[st]}</span>
                </button>
              ))}
              <button
                type="button"
                className={`project-filter-pill${effectiveScope === 'all' ? ' is-active' : ''}`}
                aria-pressed={effectiveScope === 'all'}
                onClick={() => setScope('all')}
              >
                {pick('All', '全部')} <span className="mono">{items.length}</span>
              </button>
            </div>
          </div>

          <div className="proj-toolbar-row">
            <div
              className="project-kind-switch"
              role="group"
              aria-label={pick('Filter by kind', '按事项类型筛选')}
            >
              <button
                type="button"
                className={kindFilter === 'all' ? 'is-active' : ''}
                onClick={() => setKindFilter('all')}
              >
                {pick('All', '全部')} <span className="mono">{scopedItems.length}</span>
              </button>
              <button
                type="button"
                className={kindFilter === 'requirement' ? 'is-active' : ''}
                onClick={() => setKindFilter('requirement')}
              >
                {kindLabel('requirement')} <span className="mono">{scopedReqCount}</span>
              </button>
              <button
                type="button"
                className={kindFilter === 'bug' ? 'is-active' : ''}
                onClick={() => setKindFilter('bug')}
              >
                Bug <span className="mono">{scopedBugCount}</span>
              </button>
            </div>

            {items.length >= 4 ? (
              <input
                type="search"
                className="project-items-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={pick(
                  'Search ID, title, ticket, or branch…',
                  '搜单号、标题、工单或分支…',
                )}
                aria-label={pick('Search project items', '搜索项目关联事项')}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {items.length === 0 ? (
        <div className="proj-work-empty">
          <p className="muted">
            {pick(
              'No requirements or bugs linked to this repository yet.',
              '这个项目还没有登记需求或 Bug。',
            )}
          </p>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="proj-work-empty">
          <p className="muted">
            {pick('No items match current filters.', '当前筛选条件下没有匹配事项。')}
          </p>
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => {
              setScope('active');
              setKindFilter('all');
              setQuery('');
            }}
          >
            {pick('Reset Filters', '重置筛选')}
          </button>
        </div>
      ) : (
        <div className="proj-item-groups">
          {requirements.length > 0 ? (
            <div className="proj-item-group" role="region" aria-label={kindLabel('requirement')}>
              <header className="proj-group-divider">
                <span>
                  {kindLabel('requirement')} · REQUIREMENTS
                </span>
                <span className="mono">{requirements.length}</span>
              </header>
              <DenseItemRows
                items={requirements}
                onOpen={onOpen}
                itemBranches={itemBranches}
                trackerBaseUrl={trackerBaseUrl}
                repoUrl={repoUrl}
                onNotice={onNotice}
              />
            </div>
          ) : null}

          {bugs.length > 0 ? (
            <div className="proj-item-group" role="region" aria-label="Bugs">
              <header className="proj-group-divider">
                <span>BUG · DEFECTS</span>
                <span className="mono">{bugs.length}</span>
              </header>
              <DenseItemRows
                items={bugs}
                onOpen={onOpen}
                itemBranches={itemBranches}
                trackerBaseUrl={trackerBaseUrl}
                repoUrl={repoUrl}
                onNotice={onNotice}
              />
            </div>
          ) : null}
        </div>
      )}

      {archivedReleased.length > 0 ? (
        <div className="proj-archive-section">
          <div className="proj-archive-bar">
            <span>
              {pick(
                `Released archive (${archivedReleased.length})`,
                `已上线历史归档（${archivedReleased.length} 条）`,
              )}
            </span>
            <button
              type="button"
              className="hub-chip-btn"
              aria-expanded={archiveOpen}
              onClick={() => setArchiveOpen((v) => !v)}
            >
              {archiveOpen
                ? pick('Collapse ▴', '收起归档 ▴')
                : pick('Expand ▾', '展开查看 ▾')}
            </button>
          </div>
          {archiveOpen ? (
            <DenseItemRows
              items={archivedReleased}
              onOpen={onOpen}
              itemBranches={itemBranches}
              trackerBaseUrl={trackerBaseUrl}
              repoUrl={repoUrl}
              onNotice={onNotice}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
