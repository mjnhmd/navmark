import { useMemo, useState } from 'react';
import type { Item, ItemKind, ItemStatus } from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';
import { isBlocked, kindLabel, statusLabel } from '../labels';
import { resolveItemTrackerChips } from '../trackerLinks';
import { PlanetAnchor } from '../universe/context';
import { itemNodeId } from '../universe/model';
import { Icon } from './Icon';
import { BlockedBadge, StatusBadge } from './StatusBadge';

export type ProjectItemsScope = 'active' | 'blocked' | 'released' | 'all';

export interface ProjectItemsProps {
  items: Item[];
  onOpen: (id: string) => void;
  itemBranches?: Record<string, string[]>;
  trackerBaseUrl?: string | null;
  repoUrl?: string | null;
  stageFilter?: ItemStatus | 'blocked' | null;
  onClearStageFilter?: () => void;
  onNotice?: (message: string) => void;
}

const STATUS_ORDER: Record<ItemStatus, number> = {
  developing: 0,
  pending_test: 1,
  testing: 2,
  pending_release: 3,
  released: 4,
};

function previewText(value: string): string {
  const characters = Array.from(value.trim().replace(/\s+/gu, ' '));
  return characters.length > 160 ? `${characters.slice(0, 160).join('')}…` : characters.join('');
}

function ItemRows({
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

  const projectPreview = (item: Item): { label: string; text: string } => {
    if (item.latestProgress?.trim()) {
      return { label: pick('Progress', '进展'), text: previewText(item.latestProgress) };
    }
    if (item.description?.trim()) {
      return { label: pick('Detail', '说明'), text: previewText(item.description) };
    }
    return {
      label: pick('Progress', '进展'),
      text: pick('Awaiting progress update', '等待记录最新进展'),
    };
  };

  return (
    <ul className="project-item-list">
      {items.map((item) => {
        const preview = projectPreview(item);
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

        return (
          <li key={item.id}>
            <div className={`project-item-card${isBlocked(item) ? ' is-blocked' : ''}`}>
              <button
                type="button"
                className="project-item-row"
                aria-label={`${kindLabel(item.kind)} ${item.id}: ${item.title}`}
                aria-describedby={[
                  `project-item-progress-${item.id}`,
                  isBlocked(item) ? `project-item-blocked-${item.id}` : null,
                  item.nextStep?.trim() ? `project-item-next-${item.id}` : null,
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => onOpen(item.id)}
              >
                <span className="project-item-row-main">
                  <span className="project-item-row-head">
                    <PlanetAnchor id={itemNodeId(item.id)} size={22} />
                    <StatusBadge status={item.status} />
                    <BlockedBadge item={item} />
                    <code className="mono">{item.id}</code>
                    <strong>{item.title}</strong>
                    <Icon name="arrow" size={14} />
                  </span>
                  <small id={`project-item-progress-${item.id}`}>
                    <span>{preview.label}</span>
                    <span className="project-item-preview">{preview.text}</span>
                  </small>
                  {isBlocked(item) ? (
                    <small
                      className="project-item-row-blocked"
                      id={`project-item-blocked-${item.id}`}
                    >
                      <span>{pick('Blocked', '阻塞')}</span>
                      <span>
                        {item.blockedReason || pick('Reason not specified', '未填写原因')}
                      </span>
                    </small>
                  ) : null}
                  {item.nextStep?.trim() ? (
                    <small id={`project-item-next-${item.id}`}>
                      <span>{pick('Next', '下一步')}</span>
                      <span className="project-item-preview">{previewText(item.nextStep)}</span>
                    </small>
                  ) : null}
                </span>
              </button>

              {primaryChip || branches.length > 0 ? (
                <div className="project-item-tags">
                  {primaryChip ? (
                    primaryChip.url ? (
                      <a
                        className="project-item-chip project-item-chip-tracker mono"
                        href={primaryChip.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={primaryChip.url}
                      >
                        {resolveText(primaryChip.label)} {primaryChip.key} ↗
                      </a>
                    ) : (
                      <span className="project-item-chip project-item-chip-tracker mono">
                        {resolveText(primaryChip.label)} {primaryChip.key}
                      </span>
                    )
                  ) : null}
                  {branches.map((branch) => (
                    <button
                      key={branch}
                      type="button"
                      className="project-item-chip project-item-chip-branch mono"
                      title={branch}
                      onClick={async () => {
                        const ok = await writeBrowserClipboard(branch);
                        onNotice?.(
                          ok
                            ? pick(`Copied branch ${branch}`, `已复制分支名 ${branch}`)
                            : pick('Copy failed', '复制失败'),
                        );
                      }}
                    >
                      ⎇ {branch}
                    </button>
                  ))}
                </div>
              ) : null}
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
  stageFilter = null,
  onClearStageFilter,
  onNotice,
}: ProjectItemsProps) {
  const { pick } = useI18n();
  const [scope, setScope] = useState<ProjectItemsScope>('active');
  const [kindFilter, setKindFilter] = useState<'all' | ItemKind>('all');
  const [query, setQuery] = useState('');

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

  const openCount = sorted.filter((i) => i.status !== 'released').length;
  const blockedCount = sorted.filter((i) => isBlocked(i)).length;
  const releasedCount = sorted.filter((i) => i.status === 'released').length;
  const totalReqs = sorted.filter((i) => i.kind === 'requirement').length;
  const totalBugs = sorted.filter((i) => i.kind === 'bug').length;

  const effectiveScope: ProjectItemsScope =
    stageFilter !== null
      ? 'all'
      : scope === 'active' && openCount === 0 && releasedCount > 0
        ? 'all'
        : scope;

  const needle = query.trim().toLowerCase();

  const matchesBase = (item: Item): boolean => {
    if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
    if (stageFilter === 'blocked' && !isBlocked(item)) return false;
    if (stageFilter && stageFilter !== 'blocked' && item.status !== stageFilter) return false;
    if (needle) {
      const branches = (itemBranches?.[item.id] ?? []).join(' ');
      const haystack = `${item.id} ${item.title} ${item.trackerKey ?? ''} ${item.latestProgress ?? ''} ${item.nextStep ?? ''} ${branches}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  };

  const filteredBySearchAndKind = sorted.filter(matchesBase);

  const visibleItems = filteredBySearchAndKind.filter((item) => {
    if (effectiveScope === 'active') return item.status !== 'released';
    if (effectiveScope === 'blocked') return isBlocked(item);
    if (effectiveScope === 'released') return item.status === 'released';
    return true;
  });

  const archivedReleased =
    effectiveScope === 'active' && stageFilter === null
      ? filteredBySearchAndKind.filter((item) => item.status === 'released')
      : [];

  const requirements = visibleItems.filter((item) => item.kind === 'requirement');
  const bugs = visibleItems.filter((item) => item.kind === 'bug');

  const showToolbar =
    items.length > 0 &&
    (releasedCount > 0 || blockedCount > 0 || items.length >= 5 || stageFilter !== null);

  return (
    <section
      className="project-items"
      id="project-items"
      aria-label={pick('Linked Items', '关联事项')}
    >
      <div className="section-heading">
        <div>
          <span className="eyebrow">RELATED WORK</span>
          <h2>{pick('Linked Items', '关联事项')}</h2>
        </div>
        <span className="muted">
          {items.length
            ? pick(`${items.length} item(s)`, `共 ${items.length} 条 · 点击查看完整内容`)
            : pick('No items yet', '暂无事项')}
        </span>
      </div>

      {showToolbar ? (
        <div
          className="project-items-toolbar"
          role="region"
          aria-label={pick('Filter project items', '筛选项目事项')}
        >
          <div
            className="project-filter-group"
            role="group"
            aria-label={pick('Filter by status', '按推进状态筛选')}
          >
            {stageFilter ? (
              <button
                type="button"
                className="project-filter-pill is-active is-stage-filter"
                onClick={() => onClearStageFilter?.()}
              >
                {stageFilter === 'blocked'
                  ? pick('Blocked only', '仅看阻塞项')
                  : `${statusLabel(stageFilter)}`} ×
              </button>
            ) : (
              <>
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
                    {pick('Blocked', '阻塞')} <span className="mono">{blockedCount}</span>
                  </button>
                ) : null}
                {releasedCount > 0 ? (
                  <button
                    type="button"
                    className={`project-filter-pill${effectiveScope === 'released' ? ' is-active' : ''}`}
                    aria-pressed={effectiveScope === 'released'}
                    onClick={() => setScope('released')}
                  >
                    {pick('Released', '已上线')} <span className="mono">{releasedCount}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`project-filter-pill${effectiveScope === 'all' ? ' is-active' : ''}`}
                  aria-pressed={effectiveScope === 'all'}
                  onClick={() => setScope('all')}
                >
                  {pick('All', '全部')} <span className="mono">{items.length}</span>
                </button>
              </>
            )}
          </div>

          <div className="project-filter-right">
            {totalReqs > 0 && totalBugs > 0 ? (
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
                  {pick('All', '全部')}
                </button>
                <button
                  type="button"
                  className={kindFilter === 'requirement' ? 'is-active' : ''}
                  onClick={() => setKindFilter('requirement')}
                >
                  {kindLabel('requirement')} {totalReqs}
                </button>
                <button
                  type="button"
                  className={kindFilter === 'bug' ? 'is-active' : ''}
                  onClick={() => setKindFilter('bug')}
                >
                  Bug {totalBugs}
                </button>
              </div>
            ) : null}

            {items.length >= 5 ? (
              <input
                type="search"
                className="project-items-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={pick(
                  'Search title / ID / ticket / branch…',
                  '搜标题 / 单号 / 工单 / 分支…',
                )}
                aria-label={pick('Search project items', '搜索项目关联事项')}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {items.length === 0 ? (
        <p className="muted">
          {pick(
            'No requirements or bugs linked to this repository yet.',
            '这个项目还没有登记需求或 Bug。',
          )}
        </p>
      ) : visibleItems.length === 0 ? (
        <div className="project-items-empty">
          <p className="muted">
            {pick('No items match current filters.', '当前筛选条件下没有匹配事项。')}
          </p>
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => {
              setScope('all');
              setKindFilter('all');
              setQuery('');
              onClearStageFilter?.();
            }}
          >
            {pick('Reset Filters', '重置筛选')}
          </button>
        </div>
      ) : (
        <div className="project-item-groups">
          {requirements.length ? (
            <section className="project-item-group" aria-label={kindLabel('requirement')}>
              <header>
                <h3>{kindLabel('requirement')}</h3>
                <span>{requirements.length}</span>
              </header>
              <ItemRows
                items={requirements}
                onOpen={onOpen}
                itemBranches={itemBranches}
                trackerBaseUrl={trackerBaseUrl}
                repoUrl={repoUrl}
                onNotice={onNotice}
              />
            </section>
          ) : null}
          {bugs.length ? (
            <section
              className="project-item-group project-item-group-bug"
              aria-label="Bugs"
            >
              <header>
                <h3>Bug</h3>
                <span>{bugs.length}</span>
              </header>
              <ItemRows
                items={bugs}
                onOpen={onOpen}
                itemBranches={itemBranches}
                trackerBaseUrl={trackerBaseUrl}
                repoUrl={repoUrl}
                onNotice={onNotice}
              />
            </section>
          ) : null}
        </div>
      )}

      {archivedReleased.length > 0 ? (
        <details className="project-released-disclosure">
          <summary>
            <span>
              {pick(
                `Released Archive (${archivedReleased.length})`,
                `已上线历史归档（${archivedReleased.length} 条）`,
              )}
            </span>
            <span className="muted">
              {pick('Collapsed by default', '默认收起，保持在办视图聚焦')}
            </span>
          </summary>
          <div className="project-released-body">
            <ItemRows
              items={archivedReleased}
              onOpen={onOpen}
              itemBranches={itemBranches}
              trackerBaseUrl={trackerBaseUrl}
              repoUrl={repoUrl}
              onNotice={onNotice}
            />
          </div>
        </details>
      ) : null}
    </section>
  );
}
