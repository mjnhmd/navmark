import { projectLabel } from '../format';
import { pickText } from '../i18n';
import type { Item, ProjectSummary, UniverseData } from '../api';

export interface SpaceNode {
  id: string;
  kind: 'project' | 'requirement' | 'bug';
  title: string;
  subtitle: string;
  path: string;
  hue: number;
  size: number;
  ring: boolean;
  item?: Item;
  project?: ProjectSummary;
}

export interface SpaceLink {
  id: string;
  source: string;
  target: string;
  kind: 'membership' | 'dependency' | 'implementation' | 'attribution';
  label: string;
  tentative: boolean;
}

export interface SpaceGraph {
  nodes: SpaceNode[];
  links: SpaceLink[];
}

export interface Point {
  x: number;
  y: number;
}
export const projectNodeId = (key: string) => `p:${key}`;
export const itemNodeId = (id: string) => `i:${id}`;

export function hash(text: string): number {
  let result = 2166136261;
  for (const char of text) result = Math.imul(result ^ char.charCodeAt(0), 16777619);
  return result >>> 0;
}

export function buildGraph(data: UniverseData): SpaceGraph {
  const links: SpaceLink[] = data.relations.map((r) => ({
    id: `relation:${r.id}`,
    source: projectNodeId(r.sourceProjectKey),
    target: projectNodeId(r.targetProjectKey),
    kind: r.kind === 'dependency' ? 'dependency' : 'implementation',
    label:
      r.kind === 'dependency'
        ? `${pickText('Dependency', '依赖')} · ${r.label}`
        : `${pickText('Workspace', '共享实现')} · ${r.label}`,
    tentative: false,
  }));
  for (const item of data.items) {
    for (const key of item.projectKeys ?? []) {
      links.push({
        id: `${item.id}:${key}`,
        source: projectNodeId(key),
        target: itemNodeId(item.id),
        kind: 'membership',
        label: pickText('Linked Repo', '所属项目'),
        tentative: false,
      });
    }
  }
  data.attributions.forEach((a, index) => {
    if (a.candidateItemId) {
      links.push({
        id: `attribution:${index}`,
        source: itemNodeId(a.candidateItemId),
        target: itemNodeId(a.bugItemId),
        kind: 'attribution',
        label:
          a.level === 'confirmed'
            ? pickText('Confirmed Cause', '已确认归因')
            : a.level === 'supported'
              ? pickText('Supported', '有证据支持')
              : pickText('Candidate', '候选归因'),
        tentative: a.level !== 'confirmed',
      });
    }
  });
  const degree = new Map<string, number>();
  for (const link of links) {
    for (const id of [link.source, link.target]) {
      degree.set(id, (degree.get(id) ?? 0) + 1);
    }
  }
  const nodes: SpaceNode[] = data.projects.map((p) => ({
    id: projectNodeId(p.projectKey),
    kind: 'project',
    title: projectLabel(p),
    subtitle: p.repo,
    path: `/projects/${encodeURIComponent(p.projectKey)}`,
    hue: 205 + ((hash(p.projectKey) % 3) - 1) * 5,
    size: Math.min(58, 36 + Math.sqrt(degree.get(projectNodeId(p.projectKey)) ?? 0) * 5),
    ring: false,
    project: p,
  }));
  for (const item of data.items) {
    nodes.push({
      id: itemNodeId(item.id),
      kind: item.kind,
      title: item.title,
      subtitle: item.id,
      path: `/items/${encodeURIComponent(item.id)}`,
      hue: item.kind === 'bug' ? 22 : 164,
      size: item.kind === 'bug' ? 30 : 34,
      ring: false,
      item,
    });
  }
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, links: links.filter((l) => ids.has(l.source) && ids.has(l.target)) };
}

export function localUniverse(data: UniverseData): UniverseData {
  const keep = new Set(
    data.projects
      .filter((project) => project.checkoutCount > 0 || project.itemTotal > 0)
      .map((project) => project.projectKey),
  );
  return {
    ...data,
    projects: data.projects.filter((project) => keep.has(project.projectKey)),
    relations: data.relations.filter(
      (relation) =>
        keep.has(relation.sourceProjectKey) && keep.has(relation.targetProjectKey),
    ),
  };
}

export function firstNeighbors(graph: SpaceGraph, id: string | null): Set<string> {
  const result = new Set<string>();
  if (!id) return result;
  result.add(id);
  for (const link of graph.links) {
    if (link.source === id) result.add(link.target);
    if (link.target === id) result.add(link.source);
  }
  return result;
}

export function galaxyLayout(graph: SpaceGraph): Map<string, Point> {
  const connected = new Set(graph.links.flatMap((l) => [l.source, l.target]));
  const inner = graph.nodes
    .filter((n) => connected.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const outer = graph.nodes
    .filter((n) => !connected.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const positions = new Map<string, Point>();
  inner.forEach((node, i) => {
    const angle = i * 2.399963;
    const r = 65 * Math.sqrt(i + 1);
    positions.set(node.id, { x: Math.cos(angle) * r, y: Math.sin(angle) * r * 0.75 });
  });
  for (let iteration = 0; iteration < 180; iteration++) {
    const forces = new Map(inner.map((n) => [n.id, { x: 0, y: 0 }]));
    for (let i = 0; i < inner.length; i++) {
      const a = inner[i]!;
      const p = positions.get(a.id)!;
      for (let j = i + 1; j < inner.length; j++) {
        const b = inner[j]!;
        const q = positions.get(b.id)!;
        const dx = p.x - q.x || 0.1;
        const dy = p.y - q.y || 0.1;
        const distance = Math.max(1, Math.hypot(dx, dy));
        const strength = Math.min(12, 16000 / (distance * distance));
        const f = forces.get(a.id)!;
        const g = forces.get(b.id)!;
        f.x += (dx / distance) * strength;
        f.y += (dy / distance) * strength;
        g.x -= (dx / distance) * strength;
        g.y -= (dy / distance) * strength;
      }
    }
    for (const link of graph.links) {
      const p = positions.get(link.source);
      const q = positions.get(link.target);
      if (!p || !q) continue;
      const dx = q.x - p.x;
      const dy = q.y - p.y;
      const distance = Math.max(1, Math.hypot(dx, dy));
      const strength = (distance - 175) * 0.015;
      const f = forces.get(link.source)!;
      const g = forces.get(link.target)!;
      f.x += (dx / distance) * strength;
      f.y += (dy / distance) * strength;
      g.x -= (dx / distance) * strength;
      g.y -= (dy / distance) * strength;
    }
    for (const n of inner) {
      const p = positions.get(n.id)!;
      const f = forces.get(n.id)!;
      p.x += Math.max(-10, Math.min(10, f.x - p.x * 0.004));
      p.y += Math.max(-10, Math.min(10, f.y - p.y * 0.004));
    }
  }
  const extent = Math.max(280, ...[...positions.values()].map((p) => Math.hypot(p.x, p.y)));
  outer.forEach((n, i) => {
    const angle = i * 2.399963 + 0.7;
    const radius = extent + 150 + (i % 4) * 90;
    positions.set(n.id, {
      x: Math.cos(angle) * radius * 1.25,
      y: Math.sin(angle) * radius * 0.83,
    });
  });
  return positions;
}
