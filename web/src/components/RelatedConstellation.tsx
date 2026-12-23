import { useI18n } from '../i18n';
import { PlanetAnchor, useSpace } from '../universe/context';
import { firstNeighbors } from '../universe/model';
import { Icon } from './Icon';

export function RelatedConstellation({ id, showProjects = true, showItems = true }: {
  id: string; showProjects?: boolean; showItems?: boolean;
}) {
  const { pick } = useI18n();
  const { graph, select, open, selectedId } = useSpace();
  const neighbors = firstNeighbors(graph, id);
  const nodes = graph.nodes.filter((n) =>
    n.id !== id && neighbors.has(n.id)
    && (showProjects || n.kind !== 'project')
    && (showItems || n.kind === 'project'));
  if ((!showProjects || !showItems) && nodes.length === 0) return null;
  return <section className="related-constellation" aria-label={pick('Direct relations', '直接关联')}>
    <div className="section-heading"><div><span className="eyebrow">DIRECT RELATIONS</span><h2>{!showItems ? pick('Linked projects', '关联项目') : showProjects ? pick('Relations', '关联关系') : pick('Related items', '关联事项')}<span className="section-count">{nodes.length}</span></h2></div><span className="muted">{pick('Direct relations', '直接关联')}</span></div>
    {!nodes.length ? <p className="muted">{pick('No linked projects or items yet.', '还没有关联项目或事项。')}</p> : <div className="relation-lanes">{(['project', 'requirement', 'bug'] as const).map((kind) => {
      const group = nodes.filter((n) => n.kind === kind);
      if (!group.length) return null;
      return <div className="relation-lane" key={kind}><h3><span className={`legend-dot legend-${kind}`} />{kind === 'project' ? pick('Linked projects', '关联项目') : kind === 'requirement' ? pick('Related requirements', '关联需求') : pick('Related bugs', '关联 Bug')}<small>{group.length}</small></h3><div className="relation-cards">{group.map((node) => {
        const links = graph.links.filter((l) => l.source === id && l.target === node.id || l.target === id && l.source === node.id);
        return <article className={`relation-card${selectedId === node.id ? ' relation-card-selected' : ''}`} key={node.id} onClick={() => select(node.id)} onDoubleClick={() => open(node.id)}>
          <span className="relation-connector" aria-hidden="true" /><PlanetAnchor id={node.id} size={28} />
          <div><button className="relation-title" onClick={() => open(node.id)}>{node.title}<Icon name="arrow" size={14} /></button><code>{node.subtitle}</code><div className="project-tags">{links.map((l) => <span className="relationship-pill" key={l.id}>{l.kind === 'dependency' ? (l.source === id ? pick('Depends on · ', '依赖 · ') : pick('Depended on by · ', '被依赖 · ')) + l.label.replace(/^(?:Dependency|依赖)\s*·\s*/, '') : l.label}</span>)}</div></div>
        </article>;
      })}</div></div>;
    })}</div>}
  </section>;
}
