import { PlanetAnchor, useSpace } from '../universe/context';
import { firstNeighbors } from '../universe/model';
import { Icon } from './Icon';

export function RelatedConstellation({ id, showProjects = true, showItems = true }: {
  id: string; showProjects?: boolean; showItems?: boolean;
}) {
  const { graph, select, open, selectedId } = useSpace();
  const neighbors = firstNeighbors(graph, id);
  const nodes = graph.nodes.filter((n) =>
    n.id !== id && neighbors.has(n.id)
    && (showProjects || n.kind !== 'project')
    && (showItems || n.kind === 'project'));
  if ((!showProjects || !showItems) && nodes.length === 0) return null;
  return <section className="related-constellation" aria-label="直接关联">
    <div className="section-heading"><div><span className="eyebrow">DIRECT RELATIONS</span><h2>{!showItems ? '关联项目' : showProjects ? '关联关系' : '关联事项'}<span className="section-count">{nodes.length}</span></h2></div><span className="muted">直接关联</span></div>
    {!nodes.length ? <p className="muted">还没有关联项目或事项。</p> : <div className="relation-lanes">{(['project', 'requirement', 'bug'] as const).map((kind) => {
      const group = nodes.filter((n) => n.kind === kind);
      if (!group.length) return null;
      return <div className="relation-lane" key={kind}><h3><span className={`legend-dot legend-${kind}`} />{kind === 'project' ? '关联项目' : kind === 'requirement' ? '关联需求' : '关联 Bug'}<small>{group.length}</small></h3><div className="relation-cards">{group.map((node) => {
        const links = graph.links.filter((l) => l.source === id && l.target === node.id || l.target === id && l.source === node.id);
        return <article className={`relation-card${selectedId === node.id ? ' relation-card-selected' : ''}`} key={node.id} onClick={() => select(node.id)} onDoubleClick={() => open(node.id)}>
          <span className="relation-connector" aria-hidden="true" /><PlanetAnchor id={node.id} size={28} />
          <div><button className="relation-title" onClick={() => open(node.id)}>{node.title}<Icon name="arrow" size={14} /></button><code>{node.subtitle}</code><div className="project-tags">{links.map((l) => <span className="relationship-pill" key={l.id}>{l.kind === 'dependency' ? (l.source === id ? '依赖 · ' : '被依赖 · ') + l.label.replace('依赖 · ', '') : l.label}</span>)}</div></div>
        </article>;
      })}</div></div>;
    })}</div>}
  </section>;
}
