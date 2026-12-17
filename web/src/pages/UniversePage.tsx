import { useMemo, useState } from 'react';
import { ArchitectureMap } from '../components/ArchitectureMap';
import { Icon } from '../components/Icon';
import { projectLabel } from '../format';
import { useI18n } from '../i18n';
import { isBlocked } from '../labels';
import type { AtlasSubview } from '../route';
import { PlanetAnchor, useSpace } from '../universe/context';
import { projectNodeId } from '../universe/model';
import { useViewState } from '../universe/useViewState';

export type OverviewMode = 'architecture' | 'stars';

export interface UniversePageProps {
  mode?: OverviewMode;
  subview?: AtlasSubview;
}

export function UniversePage({ mode = 'stars', subview = 'map' }: UniversePageProps) {
  const { t, pick } = useI18n();
  const { data, overview, graph, navigate, focusNode, open, selectedId, select } = useSpace();
  const [query, setQuery] = useState('');
  const [dirQuery, setDirQuery] = useViewState<string>('projects.query', '');
  const [activeOnly, setActiveOnly] = useViewState<boolean>('projects.active', false);

  const active = data.items.filter(
    (i) => i.status === 'developing' || i.status === 'testing',
  ).length;
  const blocked = data.items.filter((i) => isBlocked(i)).length;

  const directoryProjects = useMemo(
    () =>
      [...data.projects]
        .filter(
          (p) =>
            (!activeOnly || p.itemOpen > 0) &&
            `${p.alias ?? ''} ${p.displayName} ${p.repo} ${p.projectKey} ${data.relations
              .filter(
                (r) =>
                  r.sourceProjectKey === p.projectKey || r.targetProjectKey === p.projectKey,
              )
              .map((r) => r.label)
              .join(' ')}`
              .toLowerCase()
              .includes(dirQuery.toLowerCase()),
        )
        .sort(
          (a, b) =>
            Number(b.pinned) - Number(a.pinned) ||
            b.itemOpen - a.itemOpen ||
            a.repo.localeCompare(b.repo),
        ),
    [data, dirQuery, activeOnly],
  );

  if (subview === 'directory') {
    return (
      <div className="page constellation-page">
        <header className="view-heading">
          <div>
            <span className="eyebrow">PROJECT DIRECTORY</span>
            <h1>
              {t('atlas.directoryView')}
              <span className="heading-count mono">{data.projects.length}</span>
            </h1>
            <p>
              {pick(
                'Browse all indexed repositories, active items, and cross-repo dependencies. Switch back to 2D Architecture or 3D Solar Map anytime.',
                '查看本机与台账登记的全部项目、在办事项与依赖关系；可随时切换回架构图或三维星图。',
              )}
            </p>
          </div>
          <span className="view-heading-symbol">
            <Icon name="projects" size={34} />
          </span>
        </header>
        <div className="space-filterbar">
          <label className="filter-search">
            <Icon name="search" size={16} />
            <input
              aria-label={pick('Search projects', '搜索项目')}
              placeholder={pick(
                'Search project name, alias, or dependency…',
                '搜索项目名称、别名或关系…',
              )}
              value={dirQuery}
              onChange={(e) => setDirQuery(e.target.value)}
            />
          </label>
          <button
            type="button"
            className={`chip${activeOnly ? ' chip-on' : ''}`}
            aria-pressed={activeOnly}
            onClick={() => setActiveOnly((v) => !v)}
          >
            {pick('Has open items', '有在办事项')}
          </button>
          <span className="filter-count mono">
            {directoryProjects.length} {t('footer.localProjects')}
          </span>
        </div>
        <div className="project-index-head">
          <span>PROJECT</span>
          <span>{pick('Relations', '关联')}</span>
          <span>{pick('Open', '在办')}</span>
        </div>
        <div className="constellation-list">
          {directoryProjects.map((p, i) => {
            const id = projectNodeId(p.projectKey);
            const relations = data.relations.filter(
              (r) =>
                r.sourceProjectKey === p.projectKey || r.targetProjectKey === p.projectKey,
            );
            const tags = [
              ...new Set(
                relations.map((r) =>
                  r.kind === 'dependency'
                    ? r.sourceProjectKey === p.projectKey
                      ? `${pick('Depends on', '依赖')} ${r.label}`
                      : `${r.label}`
                    : r.label,
                ),
              ),
            ];
            return (
              <article
                key={p.projectKey}
                className={`constellation-row${selectedId === id ? ' constellation-row-selected' : ''}`}
                onClick={() => select(id)}
                onDoubleClick={() => open(id)}
              >
                <span className="project-index-number mono">{String(i + 1).padStart(2, '0')}</span>
                <PlanetAnchor id={id} size={32} />
                <div className="constellation-name">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      open(id);
                    }}
                  >
                    <h2>{projectLabel(p)}</h2>
                    <Icon name="arrow" size={16} />
                  </button>
                  <code>{p.alias ? p.repo : p.owner}</code>
                  <div className="project-tags">
                    {tags.map((tag) => (
                      <span className="relationship-pill" key={tag}>
                        {tag}
                      </span>
                    ))}
                    {p.archived ? (
                      <span className="relationship-pill">{pick('Archived', '已归档')}</span>
                    ) : null}
                    {p.pinned ? (
                      <span className="relationship-pill">{pick('Pinned', '已置顶')}</span>
                    ) : null}
                  </div>
                </div>
                <span className="constellation-relations mono">
                  {relations.length}
                  <small>{t('footer.relations')}</small>
                </span>
                <span className="constellation-work mono">
                  {String(p.itemOpen).padStart(2, '0')}
                  <small>
                    {p.itemBlocked
                      ? pick(`${p.itemBlocked} blocked`, `${p.itemBlocked} 项阻塞`)
                      : `${p.itemTotal} ${t('footer.items')}`}
                  </small>
                </span>
              </article>
            );
          })}
          {!directoryProjects.length ? (
            <div className="space-empty">
              <Icon name="search" size={30} />
              <h2>{pick('No matching projects', '没有匹配的项目')}</h2>
              <p>{pick('Try repository name or project alias.', '试试仓库名称或项目别名。')}</p>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDirQuery('');
                  setActiveOnly(false);
                }}
              >
                {pick('Clear filters', '清空筛选')}
              </button>
            </div>
          ) : null}
        </div>
        <p className="view-footnote">
          {pick(
            'Click row to highlight relations · Double-click or click title to open project cockpit',
            '单击节点高亮关联 · 双击节点或点击名称进入项目详情',
          )}
        </p>
      </div>
    );
  }

  const resolvedMode: OverviewMode =
    subview === 'architecture' ? 'architecture' : mode === 'stars' ? 'stars' : 'architecture';
  const showEmpty =
    resolvedMode === 'stars'
      ? overview.projects.length === 0 && data.items.length === 0
      : overview.projects.length === 0;

  return (
    <div className={`universe-home universe-home-${resolvedMode}`}>
      <header className="universe-heading">
        <span className="eyebrow">
          {resolvedMode === 'stars' ? 'PROJECT ATLAS' : 'PROJECT ARCHITECTURE'}
        </span>
        <h1>{resolvedMode === 'stars' ? t('atlas.solarView') : t('atlas.architectureView')}</h1>
        <p>
          {resolvedMode === 'stars'
            ? pick(
                'Explore spatial relationships across repositories, requirements, and bugs.',
                '查看项目、需求与 Bug 的空间关联。',
              )
            : pick(
                'Inspect cross-repository dependencies, linked items, and ownership at a glance.',
                '项目关系、跨项目事项与归属，一屏看清。',
              )}
          <br />
          {resolvedMode === 'stars'
            ? pick(
                'Single-click to highlight neighbors; double-click to enter details.',
                '单击高亮直接关联，双击进入详情。',
              )
            : pick(
                'Click a repository card to highlight dependencies and expand active work.',
                '点项目高亮关系，展开查看在办事项。',
              )}
        </p>
        <button
          type="button"
          className="universe-progress-link"
          onClick={() => navigate('/workbench')}
        >
          <span className="live-indicator" />
          <span className="mono">{active}</span> {pick('active', '项进行中')}
          {blocked ? ` · ${blocked} ${pick('blocked', '项待解阻')}` : ''}
          <Icon name="arrow" size={16} />
        </button>
        {resolvedMode === 'stars' ? (
          <div className="spatial-search">
            <label>
              <Icon name="search" size={14} />
              <input
                aria-label={pick('Locate node in 3D map', '在三维关系图中定位')}
                placeholder={pick(
                  'Locate project, requirement, or bug…',
                  '定位项目、需求或 Bug…',
                )}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            {query.trim() ? (
              <div className="spatial-search-results">
                {graph.nodes
                  .filter((n) =>
                    `${n.title} ${n.subtitle}`.toLowerCase().includes(query.trim().toLowerCase()),
                  )
                  .slice(0, 7)
                  .map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => {
                        focusNode(n.id);
                        setQuery('');
                      }}
                    >
                      <span>{n.title}</span>
                      <small>
                        {n.kind === 'project'
                          ? t('atlas.legendProject')
                          : n.kind === 'bug'
                            ? 'Bug'
                            : t('atlas.legendRequirement')}
                      </small>
                    </button>
                  ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </header>
      {resolvedMode === 'stars' ? (
        <div className="universe-index">
          <span className="eyebrow">WORKSPACE</span>
          <strong className="mono">
            {String(overview.projects.length).padStart(2, '0')}
            <small>PROJECTS</small>
          </strong>
          <span>
            {data.items.length} {t('footer.items')} · {overview.relations.length}{' '}
            {t('footer.relations')}
            {data.projects.length > overview.projects.length
              ? ` · +${data.projects.length - overview.projects.length} ${pick('registered', '远端登记')}`
              : ''}
          </span>
        </div>
      ) : null}
      {resolvedMode === 'architecture' && overview.projects.length > 0 ? (
        <ArchitectureMap
          data={overview}
          selectedId={selectedId}
          onOpenItem={(id) => open(`i:${id}`)}
          onOpenProject={(key) => navigate(`/projects/${encodeURIComponent(key)}`)}
          onSelect={select}
        />
      ) : null}
      {showEmpty ? (
        <div className="universe-empty">
          <Icon name={resolvedMode === 'stars' ? 'universe' : 'projects'} size={32} />
          <h2>
            {data.projects.length > 0
              ? pick('No local checkouts indexed', '暂无本机工作项目')
              : pick('No projects or items yet', '还没有项目或事项')}
          </h2>
          <p>
            {data.projects.length > 0
              ? pick(
                  'Only remote registered projects exist; switch to Project Directory to inspect all records.',
                  '当前台账仅含远端登记项目，可切换到项目名录查看全部记录。',
                )
              : pick(
                  'Run `npx navmark init` in your repository, or promote signals from the Signal Inbox / MCP agent sessions.',
                  '在代码仓执行 `npx navmark init`，或从信号收件箱 / MCP Agent 会话流转产生事项。',
                )}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() =>
              navigate(data.projects.length > 0 ? '/atlas?view=directory' : '/workbench')
            }
          >
            {data.projects.length > 0
              ? t('atlas.directoryView')
              : t('nav.workbench')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
