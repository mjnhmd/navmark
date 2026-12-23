import { useId, useMemo, useRef } from 'react';
import type { Item, ProjectSummary, UniverseData } from '../api';
import { projectLabel } from '../format';
import { useI18n } from '../i18n';
import { isBlocked, kindLabel } from '../labels';
import { useViewState } from '../universe/useViewState';
import {
  architectureEdgePath, architectureItemNode, architectureItemOrder, architectureLayout,
  architectureProjectGroups, architectureProjectNode, buildArchitecture,
  type ArchitectureEdge,
} from '../universe/architecture';
import { Icon } from './Icon';
import { BlockedBadge, StatusBadge } from './StatusBadge';

interface Props {
  data: UniverseData;
  onOpenItem: (id: string) => void;
  onOpenProject: (key: string) => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}

function ItemNode({ item, selected, onSelect, onOpen }: {
  item: Item; selected: boolean; onSelect: () => void; onOpen: () => void;
}) {
  const { pick } = useI18n();
  return <div className="arch-item-node" data-kind={item.kind} data-item-id={item.id}>
    <button type="button" className="arch-item" aria-pressed={selected}
      aria-label={pick(`Highlight ${kindLabel(item.kind)} ${item.id}: ${item.title}`, `高亮${kindLabel(item.kind)} ${item.id}：${item.title}`)}
      onClick={onSelect} onDoubleClick={onOpen}>
      <span className="arch-item-meta"><span>{kindLabel(item.kind)}</span><code>{item.id}</code></span>
      <strong>{item.title}</strong>
      <span className="arch-item-status"><StatusBadge status={item.status} /><BlockedBadge item={item} /></span>
    </button>
    <button type="button" className="arch-open" aria-label={pick(`Open details for item ${item.id}`, `打开事项 ${item.id} 的详情`)} onClick={onOpen}><Icon name="arrow" size={18} /></button>
  </div>;
}

function ProjectNode({ project, items, total, selected, expanded, onSelect, onToggle, onOpen, onOpenItem }: {
  project: ProjectSummary; items: Item[]; total: number; selected: boolean; expanded: boolean;
  onSelect: () => void; onToggle: () => void; onOpen: () => void; onOpenItem: (id: string) => void;
}) {
  const { pick } = useI18n();
  const ordered = [...items].sort(architectureItemOrder);
  return <article className="arch-project" data-project-node={project.projectKey}>
    <header>
      <button type="button" className="arch-node-title" aria-pressed={selected}
        aria-label={pick(`Highlight relations for project ${projectLabel(project)}`, `高亮项目 ${projectLabel(project)} 的关联关系`)} onClick={onSelect}>
        <strong>{projectLabel(project)}</strong><code>{project.repo}</code>
      </button>
      <button type="button" className="arch-open" aria-label={pick(`Open project ${projectLabel(project)}`, `打开项目 ${projectLabel(project)}`)} onClick={onOpen}><Icon name="arrow" size={18} /></button>
    </header>
    {total > 0 ? <button type="button" className="arch-expand" aria-expanded={expanded} onClick={onToggle}>
      {expanded
        ? pick('Collapse items', '收起事项')
        : pick(
            `${total} ${total === 1 ? 'item' : 'items'}${items.length !== total ? ' (includes shared)' : ''}`,
            `${total} 个事项${items.length !== total ? '（含共享事项）' : ''}`,
          )}<Icon name={expanded ? 'minus' : 'plus'} size={16} />
    </button> : <p className="arch-project-empty">{pick('No requirements or bugs recorded yet', '尚未登记需求 / Bug')}</p>}
    {expanded ? <div className="arch-project-items">
      {ordered.slice(0, 4).map((item) => <button type="button" className="arch-local-item" key={item.id} onClick={() => onOpenItem(item.id)}>
        <span>{kindLabel(item.kind)} · {item.id}<StatusBadge status={item.status} /></span><strong>{item.title}</strong>
        {isBlocked(item) ? <small>{pick(`Blocked: ${item.blockedReason}`, `阻塞：${item.blockedReason}`)}</small> : null}
      </button>)}
      {ordered.length === 0 ? <p>{pick('Items for this project are shown as shared nodes above.', '此项目的事项是上方单独呈现的共享节点。')}</p> : null}
      {ordered.length > 4 ? <button type="button" className="arch-more" onClick={onOpen}>{pick(`Open project to view all ${total} items`, `进入项目查看全部 ${total} 个事项`)}</button> : null}
    </div> : null}
  </article>;
}

export function ArchitectureMap({ data, onOpenItem, onOpenProject, selectedId, onSelect }: Props) {
  const { pick, locale } = useI18n();
  const titleId = useId();
  const arrowId = useId().replace(/:/g, '');
  const view = useMemo(() => buildArchitecture(data), [data, locale]);
  const [expandedKeys, setExpandedKeys] = useViewState<string>('overview.expanded', '');
  const [query, setQuery] = useViewState<string>('overview.query', '');
  const expanded = useMemo(() => new Set(expandedKeys.split('\n').filter(Boolean)), [expandedKeys]);
  const layout = useMemo(() => architectureLayout(view, expanded, data), [view, expanded, data, locale]);
  const groups = useMemo(() => architectureProjectGroups(data), [data, locale]);
  const canvasRef = useRef<HTMLDivElement>(null);
  const projectMap = new Map(data.projects.map((project) => [project.projectKey, project]));
  const itemMap = new Map(data.items.map((item) => [item.id, item]));
  const unassignedItems = data.items.filter((item) => !item.projectKeys?.some((key) => projectMap.has(key)));
  const lifted = new Set(view.bridgeItemIds);
  const edges = view.clusters.flatMap((cluster) => cluster.edges);
  const selected = selectedId?.startsWith('p:') ? architectureProjectNode(selectedId.slice(2))
    : selectedId?.startsWith('i:') ? architectureItemNode(selectedId.slice(2))
    : selectedId && itemMap.has(selectedId) ? architectureItemNode(selectedId) : null;
  const neighbors = new Set<string>(selected ? [selected] : []);
  for (const edge of edges) {
    if (edge.source === selected) neighbors.add(edge.target);
    if (edge.target === selected) neighbors.add(edge.source);
  }
  const needle = query.trim().toLowerCase();
  const projectMatches = (project: ProjectSummary) => `${project.projectKey} ${projectLabel(project)}`.toLowerCase().includes(needle) ||
    data.items.some((item) => item.projectKeys?.includes(project.projectKey) && `${item.id} ${item.title}`.toLowerCase().includes(needle));
  const matches = (id: string) => !needle || (id.startsWith('project:')
    ? projectMatches(projectMap.get(id.slice(8))!)
    : `${id} ${itemMap.get(id.slice(5))?.title ?? ''}`.toLowerCase().includes(needle));
  const dimmed = (id: string) => Boolean(selected && !neighbors.has(id)) || !matches(id);
  const selectProject = (key: string) => onSelect(selectedId === `p:${key}` ? null : `p:${key}`);
  const selectItem = (id: string) => onSelect(selectedId === `i:${id}` ? null : `i:${id}`);
  const selectedProject = selected?.startsWith('project:') ? projectMap.get(selected.slice(8)) : undefined;
  const selectedItem = selected?.startsWith('item:') ? itemMap.get(selected.slice(5)) : undefined;
  const relationText = (edge: ArchitectureEdge) =>
    edge.kind === 'dependency'
      ? `${pick('Depends on', '依赖')} · ${edge.label}`
      : edge.kind === 'implementation'
        ? `${pick('Shared domain', '同业务')} · ${edge.label}`
        : edge.kind === 'membership'
          ? pick('Linked project', '关联项目')
          : edge.label;
  const geometry = (edge: ArchitectureEdge, index: number) => {
    const box = (id: string) => id.startsWith('project:') ? layout.projects.get(id.slice(8)) : layout.items.get(id.slice(5));
    const from = box(edge.source), to = box(edge.target);
    if (!from || !to) return null;
    if (edge.kind === 'implementation') {
      const x = Math.min(from.left, to.left) - 22 - index % 3 * 5;
      return { d: `M ${from.left} ${from.top + from.height / 2} H ${x} V ${to.top + to.height / 2} H ${to.left}`, labelX: x, labelY: to.top - 6 };
    }
    if (edge.kind === 'dependency') {
      const a = { x: from.left + from.width, y: from.top + from.height / 2 };
      const b = { x: to.left, y: to.top + to.height / 2 };
      const lane = a.x + 52 + index % 3 * 22;
      return { d: `M ${a.x} ${a.y} H ${lane} V ${b.y} H ${b.x}`, labelX: lane + (b.x - lane) / 2, labelY: b.y - 12 };
    }
    if (edge.kind === 'membership') {
      const region = layout.regions.find((entry) => entry.projectKeys.includes(edge.target.slice(8)));
      const lane = (region?.left ?? to.left) - 12;
      const top = from.top + from.height + 18;
      const startX = from.left + from.width / 2;
      const endY = to.top + to.height / 2;
      return { d: `M ${startX} ${from.top + from.height} V ${top} H ${lane} V ${endY} H ${to.left}`,
        labelX: Math.max(70, (startX + lane) / 2), labelY: top - 10 };
    }
    return architectureEdgePath(from, to);
  };

  return <section className="architecture" aria-labelledby={titleId}>
    <div className="arch-toolbar">
      <label className="arch-search"><Icon name="search" size={18} /><input type="search" aria-label={pick('Find projects, requirements, or bugs', '查找项目、需求或 Bug')} placeholder={pick('Find projects, requirements, or bugs', '查找项目、需求或 Bug')} value={query} onChange={(event) => { setQuery(event.target.value); onSelect(null); }} /></label>
      <span className="arch-summary">
        {pick(`${data.projects.length} local ${data.projects.length === 1 ? 'project' : 'projects'}`, `本机 ${data.projects.length} 个项目`)}
        {' · '}
        {pick(`${edges.length} recorded ${edges.length === 1 ? 'relation' : 'relations'}`, `${edges.length} 条已登记关系`)}
        {' · '}
        {pick(`${view.crossProjectItemIds.length} shared ${view.crossProjectItemIds.length === 1 ? 'item' : 'items'}`, `${view.crossProjectItemIds.length} 个共享事项`)}
      </span>
      {selected ? <button type="button" className="arch-reset" onClick={() => onSelect(null)}>{pick('Show all relations', '显示全部关系')}</button> : null}
    </div>
    <div className="arch-map-heading"><h2 id={titleId}>{pick('Project relation map', '项目关系图')}</h2><span>{pick('Grouped by business domain', '同业务分组')} · {pick('Arrows point to dependencies', '箭头表示依赖方向')}</span></div>
    {view.clusters.length ? <div className="arch-canvas" ref={canvasRef} aria-label={pick('Global relation canvas', '全局关系画布')} tabIndex={0}>
      <div className="arch-viewport" style={{ width: layout.width, height: layout.height }}>
        {layout.regions.map((region) => <section key={region.id} className={`arch-region${region.implementation ? ' arch-region-business' : ''}`}
          style={{ left: region.left, top: region.top, width: region.width, height: region.height }} aria-label={region.label}>
          <h3>{region.label}<span>{pick(`${region.projectKeys.length} ${region.projectKeys.length === 1 ? 'project' : 'projects'}`, `${region.projectKeys.length} 个项目`)}</span></h3>
        </section>)}
        <svg className="arch-lines" width={layout.width} height={layout.height} aria-label={pick('Project dependency, shared domain, and item ownership links', '项目依赖、同业务与事项归属连线')} role="img">
          <title>{pick('Recorded project relations; arrows point from dependent to dependency', '已登记项目关系；箭头从依赖方指向被依赖方')}</title>
          <defs><marker id={arrowId} markerWidth="9" markerHeight="9" refX="8" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8" fill="none" stroke="currentColor" strokeWidth="1.5" /></marker></defs>
          {edges.map((edge, index) => {
            const path = geometry(edge, index);
            if (!path) return null;
            const active = edge.source === selected || edge.target === selected;
            const faded = selected && !active;
            const label = relationText(edge);
            return <g key={edge.id} className={`arch-edge-group${active ? ' arch-edge-group-active' : ''}${faded ? ' arch-edge-group-dim' : ''}`}>
              <title>{label}</title>
              <path className={`arch-edge arch-edge-${edge.kind}${active ? ' arch-edge-active' : ''}`} d={path.d}
                data-edge={`${edge.source}>${edge.target}`} markerEnd={edge.kind === 'dependency' || edge.kind === 'attribution' ? `url(#${arrowId})` : undefined} />
              {edge.kind !== 'implementation' && (edge.kind !== 'membership' || !edges.slice(0, index).some((previous) => previous.kind === 'membership' && previous.source === edge.source)) ? <g className="arch-edge-label" transform={`translate(${path.labelX},${path.labelY})`}>
                <rect x={-Math.max(54, label.length * 6.5)} y="-15" width={Math.max(108, label.length * 13)} height="26" rx="4" />
                <text textAnchor="middle" y="3">{label}</text>
              </g> : null}
            </g>;
          })}
        </svg>
        {view.clusters.flatMap((cluster) => cluster.projectKeys.map((key) => {
          const box = layout.projects.get(key)!;
          const id = architectureProjectNode(key);
          const allItems = data.items.filter((item) => item.projectKeys?.includes(key));
          return <div key={key} data-architecture-node={id} className={`arch-node-wrap${dimmed(id) ? ' arch-dimmed' : ''}${selected === id ? ' arch-focused' : ''}`} style={{ left: box.left, top: box.top, width: box.width, height: box.height }}>
            <ProjectNode project={projectMap.get(key)!} items={allItems.filter((item) => !lifted.has(item.id))} total={allItems.length}
              selected={selected === id} expanded={expanded.has(key)} onSelect={() => selectProject(key)}
              onToggle={() => { const next = new Set(expanded); if (next.has(key)) next.delete(key); else next.add(key); setExpandedKeys([...next].join('\n')); }}
              onOpen={() => onOpenProject(key)} onOpenItem={onOpenItem} />
          </div>;
        }))}
        {view.clusters.flatMap((cluster) => cluster.items.map((item) => {
          const box = layout.items.get(item.id)!;
          const id = architectureItemNode(item.id);
          return <div key={item.id} data-architecture-node={id} className={`arch-node-wrap arch-bridge${dimmed(id) ? ' arch-dimmed' : ''}`} style={{ left: box.left, top: box.top, width: box.width, height: box.height }}>
            <ItemNode item={item} selected={selected === id} onSelect={() => selectItem(item.id)} onOpen={() => onOpenItem(item.id)} />
          </div>;
        }))}
      </div>
    </div> : <p className="arch-empty">{pick('No project relations recorded yet. All projects are still listed below.', '还没有登记项目之间的关系。全部项目仍完整列在下方。')}</p>}
    <p className="arch-hint">
      {pick('Click a project or item to highlight direct relations', '点项目或事项高亮直接关系')}
      {' · '}
      {pick('Click the arrow to open details', '点箭头进入详情')}
      {' · '}
      {pick('Scroll horizontally on narrow screens', '窄屏可横向滑动关系图')}
    </p>
    {selectedProject || selectedItem ? <div className="arch-selection" aria-live="polite">
      <strong>{selectedProject ? projectLabel(selectedProject) : selectedItem!.title}</strong>
      <span>{pick(`${neighbors.size - 1} direct ${neighbors.size - 1 === 1 ? 'connection' : 'connections'}`, `${neighbors.size - 1} 个直接关联`)}</span>
      <button type="button" onClick={() => selectedProject ? onOpenProject(selectedProject.projectKey) : onOpenItem(selectedItem!.id)}>{pick('Open details', '进入详情')}<Icon name="arrow" size={16} /></button>
    </div> : null}
    <section className="arch-directory" aria-label={pick(`All projects (${data.projects.length})`, `全部项目 ${data.projects.length}`)}>
      <header className="arch-directory-head"><div><span className="eyebrow">ALL PROJECTS</span><h2>{pick('All projects', '全部项目')} · {data.projects.length}</h2></div><p>{pick('Organized by repository source; projects without recorded relations are also kept here.', '按仓库来源组织，未登记关系的项目也完整保留。')}</p></header>
      <div className="arch-directory-groups">{groups.map((group) => {
        const keys = group.projectKeys.filter((key) => !needle || projectMatches(projectMap.get(key)!));
        if (!keys.length) return null;
        return <section key={group.id} className="arch-directory-group"><h3>{group.label}<span>{keys.length}</span></h3>
          <div className="arch-directory-grid">{keys.map((key) => {
            const project = projectMap.get(key)!;
            const localItems = data.items.filter((item) => item.projectKeys?.includes(key));
            const count = data.relations.filter((relation) => relation.sourceProjectKey === key || relation.targetProjectKey === key).length;
            return <article key={key} className="arch-directory-item" data-project-key={key}>
              <button type="button" className="arch-directory-link" onClick={() => onOpenProject(key)}><strong>{projectLabel(project)}</strong><code>{project.repo}</code><span>{count ? pick(`${count} project ${count === 1 ? 'relation' : 'relations'}`, `${count} 条项目关系`) : pick('No project relations recorded', '尚未登记项目关系')} · {pick(`${localItems.length} ${localItems.length === 1 ? 'item' : 'items'}`, `${localItems.length} 个事项`)}</span></button>
              {localItems.length ? <details><summary>{pick(`View ${localItems.length} ${localItems.length === 1 ? 'item' : 'items'}`, `查看 ${localItems.length} 个事项`)}</summary>{localItems.map((item) => <button type="button" className="arch-local-item" key={item.id} onClick={() => onOpenItem(item.id)}><span>{kindLabel(item.kind)} · {item.id}</span><strong>{item.title}</strong></button>)}</details> : null}
            </article>;
          })}</div>
        </section>;
      })}</div>
      {needle && !data.projects.some(projectMatches) && !unassignedItems.some((item) => `${item.id} ${item.title}`.toLowerCase().includes(needle)) ? <p className="arch-empty">{pick('No matching projects or items. ', '没有匹配的项目或事项。')}<button type="button" onClick={() => setQuery('')}>{pick('Clear search', '清空搜索')}</button></p> : null}
    </section>
    {unassignedItems.length ? <section className="arch-unassigned" aria-label={pick('Items not linked to a project', '尚未关联项目的事项')}>
      <h2>{pick('Items not linked to a project', '尚未关联项目的事项')} · {unassignedItems.length}</h2>
      <div>{unassignedItems.filter((item) => !needle || `${item.id} ${item.title}`.toLowerCase().includes(needle)).map((item) =>
        <ItemNode key={item.id} item={item} selected={selected === architectureItemNode(item.id)} onSelect={() => selectItem(item.id)} onOpen={() => onOpenItem(item.id)} />)}</div>
    </section> : null}
    <p className="arch-method">{data.attributions.length
      ? pick(
          `${data.attributions.length} bug ${data.attributions.length === 1 ? 'attribution' : 'attributions'} recorded; links preserve their evidence levels.`,
          `已登记 ${data.attributions.length} 条 Bug 归因，连线保留各自证据等级。`,
        )
      : pick(
          'No bug attributions recorded yet; shared project relations do not imply causation.',
          '当前没有已登记的 Bug 归因；同项目关系不表示因果。',
        )}</p>
  </section>;
}
