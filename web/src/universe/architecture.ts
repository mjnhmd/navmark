import type { Item, ItemStatus, UniverseData } from '../api';
import { pickText } from '../i18n';

export type ArchitectureEdgeKind =
  | 'membership'
  | 'dependency'
  | 'implementation'
  | 'workspace_package'
  | 'attribution';

export interface ArchitectureEdge {
  id: string;
  source: string;
  target: string;
  kind: ArchitectureEdgeKind;
  label: string;
}

export interface ArchitectureCluster {
  id: string;
  projectKeys: string[];
  items: Item[];
  edges: ArchitectureEdge[];
  relationCount: number;
}

export interface ArchitectureView {
  clusters: ArchitectureCluster[];
  isolatedProjectKeys: string[];
  emptyProjectKeys: string[];
  crossProjectItemIds: string[];
  bridgeItemIds: string[];
}

export interface ArchitectureProjectGroup {
  id: string;
  label: string;
  projectKeys: string[];
}

export interface ArchitectureRegion extends Box {
  id: string;
  label: string;
  implementation: boolean;
  projectKeys: string[];
}

export interface ArchitectureLayout {
  width: number;
  height: number;
  projects: Map<string, Box>;
  items: Map<string, Box>;
  regions: ArchitectureRegion[];
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface EdgeGeometry {
  d: string;
  labelX: number;
  labelY: number;
}

export const architectureProjectNode = (key: string) => `project:${key}`;
export const architectureItemNode = (id: string) => `item:${id}`;

/** Keep every project visible, grouped cleanly by repository host/owner without hardcoded domains. */
export function architectureProjectGroups(data: UniverseData): ArchitectureProjectGroup[] {
  const groups = new Map<string, ArchitectureProjectGroup>();
  const ownerCounts = new Map<string, number>();

  for (const project of data.projects) {
    const owner = project.projectKey.split('/').slice(0, 2).join('/');
    ownerCounts.set(owner, (ownerCounts.get(owner) ?? 0) + 1);
  }

  for (const project of data.projects) {
    const parts = project.projectKey.split('/').filter(Boolean);
    const owner = parts.slice(0, 2).join('/');
    const hasOwnerScope = parts.length >= 3 && (ownerCounts.get(owner) ?? 0) > 1;
    const id = hasOwnerScope ? owner : parts[0] ?? 'local';
    const label = hasOwnerScope
      ? `${parts[0]} / ${parts[1]}`
      : parts[0] ?? pickText('Local Workspace', '本地仓库');
    const group = groups.get(id) ?? { id, label, projectKeys: [] };
    group.projectKeys.push(project.projectKey);
    groups.set(id, group);
  }

  return [...groups.values()]
    .map((group) => ({ ...group, projectKeys: group.projectKeys.sort() }))
    .sort(
      (a, b) =>
        b.projectKeys.length - a.projectKeys.length || a.label.localeCompare(b.label),
    );
}

export function architectureLayout(
  view: ArchitectureView,
  expanded: ReadonlySet<string>,
  data: UniverseData,
): ArchitectureLayout {
  const nodeWidth = 292;
  const baseHeight = 128;
  const groupWidth = nodeWidth + 64;
  const columnGap = 180;
  const projects = new Map<string, Box>();
  const items = new Map<string, Box>();
  const regions: ArchitectureRegion[] = [];
  let clusterTop = 42;
  let totalWidth = 400;
  const lifted = new Set(view.bridgeItemIds);

  const heightOf = (key: string) => {
    if (!expanded.has(key)) return baseHeight;
    const count = data.items.filter(
      (item) => item.projectKeys?.includes(key) && !lifted.has(item.id),
    ).length;
    return baseHeight + 48 + Math.min(count, 4) * 88;
  };

  for (const cluster of view.clusters) {
    const parent = new Map(cluster.projectKeys.map((key) => [key, key]));
    const root = (key: string): string => {
      let current = key;
      while (parent.get(current) !== current) current = parent.get(current)!;
      return current;
    };
    for (const edge of cluster.edges.filter(
      (edge) => edge.kind === 'implementation' || edge.kind === 'workspace_package',
    )) {
      const from = edge.source.slice(8);
      const to = edge.target.slice(8);
      parent.set(root(to), root(from));
    }
    const members = new Map<string, string[]>();
    for (const key of [...cluster.projectKeys].sort()) {
      const id = root(key);
      if (!members.has(id)) members.set(id, []);
      members.get(id)!.push(key);
    }
    const groups = [...members].map(([id, keys]) => ({ id, keys }));
    const owner = new Map(
      groups.flatMap((group) => group.keys.map((key) => [key, group.id] as const)),
    );
    const dependencies = cluster.edges.filter((edge) => edge.kind === 'dependency');
    const ranks = new Map(groups.map((group) => [group.id, 0]));
    const remaining = new Set(groups.map((group) => group.id));
    const visited = new Set<string>();

    while (remaining.size) {
      const ready = groups.filter(
        (group) =>
          remaining.has(group.id) &&
          dependencies.every(
            (edge) =>
              owner.get(edge.target.slice(8)) !== group.id ||
              owner.get(edge.source.slice(8)) === group.id ||
              visited.has(owner.get(edge.source.slice(8))!),
          ),
      );
      const next = ready.length ? ready : [groups.find((group) => remaining.has(group.id))!];
      for (const group of next) {
        remaining.delete(group.id);
        visited.add(group.id);
        for (const edge of dependencies) {
          if (owner.get(edge.source.slice(8)) !== group.id) continue;
          const target = owner.get(edge.target.slice(8))!;
          if (target !== group.id && !visited.has(target)) {
            ranks.set(target, Math.max(ranks.get(target) ?? 0, (ranks.get(group.id) ?? 0) + 1));
          }
        }
      }
    }

    const columns = new Map<number, typeof groups>();
    for (const group of groups) {
      const rank = ranks.get(group.id) ?? 0;
      if (!columns.has(rank)) columns.set(rank, []);
      columns.get(rank)!.push(group);
    }

    const width =
      Math.max(1, columns.size) * groupWidth + Math.max(0, columns.size - 1) * columnGap + 48;
    const perRow = Math.max(1, Math.floor((width - 48) / 316));
    const itemRows = Math.ceil(cluster.items.length / perRow);
    const contentTop = clusterTop + (itemRows ? itemRows * 142 + 26 : 0);

    cluster.items.forEach((item, index) =>
      items.set(item.id, {
        left: 24 + (index % perRow) * 316,
        top: clusterTop + Math.floor(index / perRow) * 142,
        width: 292,
        height: 120,
      }),
    );

    let bottom = contentTop;
    for (const [rank, column] of [...columns].sort(([a], [b]) => a - b)) {
      let top = contentTop;
      for (const group of column.sort(
        (a, b) => b.keys.length - a.keys.length || a.id.localeCompare(b.id),
      )) {
        const labels = [
          ...new Set(
            cluster.edges
              .filter(
                (edge) =>
                  (edge.kind === 'implementation' || edge.kind === 'workspace_package') &&
                  group.keys.includes(edge.source.slice(8)) &&
                  group.keys.includes(edge.target.slice(8)),
              )
              .map((edge) => edge.label),
          ),
        ];
        const incoming = dependencies.some((edge) => group.keys.includes(edge.target.slice(8)));
        const label = labels.length
          ? `${labels.join(' / ')} · ${pickText('Shared Workspace', '共享工作区')}`
          : incoming
            ? pickText('Upstream Dependency', '依赖组件')
            : pickText('Connected Repo', '关联项目');
        const left = 24 + rank * (groupWidth + columnGap);
        const height =
          58 +
          group.keys.reduce((sum, key) => sum + heightOf(key), 0) +
          (group.keys.length - 1) * 20 +
          18;
        regions.push({
          id: `${cluster.id}:${group.id}`,
          label,
          implementation: labels.length > 0,
          projectKeys: group.keys,
          left,
          top,
          width: groupWidth,
          height,
        });

        let nodeTop = top + 58;
        const ordered = [...group.keys].sort(
          (a, b) =>
            dependencies.filter((edge) => edge.source === architectureProjectNode(b)).length -
              dependencies.filter((edge) => edge.source === architectureProjectNode(a)).length ||
            a.localeCompare(b),
        );
        for (const key of ordered) {
          projects.set(key, {
            left: left + 46,
            top: nodeTop,
            width: nodeWidth,
            height: heightOf(key),
          });
          nodeTop += heightOf(key) + 20;
        }
        top += height + 26;
      }
      bottom = Math.max(bottom, top);
    }
    clusterTop = bottom + 42;
    totalWidth = Math.max(totalWidth, width);
  }

  return { width: totalWidth, height: Math.max(180, clusterTop), projects, items, regions };
}

const STATUS_ORDER: Record<ItemStatus, number> = {
  developing: 0,
  testing: 1,
  pending_test: 2,
  pending_release: 3,
  released: 4,
};

function isBlocked(item: Item): boolean {
  return (item.blockedReason ?? '').trim().length > 0;
}

export function architectureItemOrder(a: Item, b: Item): number {
  return (
    Number(isBlocked(b)) - Number(isBlocked(a)) ||
    STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
    b.updatedAt.localeCompare(a.updatedAt) ||
    a.id.localeCompare(b.id)
  );
}

export function buildArchitecture(data: UniverseData): ArchitectureView {
  const projects = new Map(data.projects.map((project) => [project.projectKey, project]));
  const knownKeys = (item: Item) => (item.projectKeys ?? []).filter((key) => projects.has(key));
  const crossItems = data.items
    .filter((item) => knownKeys(item).length > 1)
    .sort(architectureItemOrder);
  const attributedIds = new Set(
    data.attributions.flatMap((attribution) =>
      [attribution.bugItemId, attribution.candidateItemId].filter((id): id is string =>
        Boolean(id),
      ),
    ),
  );
  const bridgeItems = data.items
    .filter((item) => knownKeys(item).length > 1 || attributedIds.has(item.id))
    .sort(architectureItemOrder);

  const adjacency = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    if (!projects.has(a) || !projects.has(b)) return;
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    if (!adjacency.has(b)) adjacency.set(b, new Set());
    if (a === b) return;
    adjacency.get(a)!.add(b);
    adjacency.get(b)!.add(a);
  };

  for (const relation of data.relations) {
    connect(relation.sourceProjectKey, relation.targetProjectKey);
  }
  for (const item of bridgeItems) {
    const keys = knownKeys(item);
    for (let index = 1; index < keys.length; index++) connect(keys[0]!, keys[index]!);
  }
  for (const attribution of data.attributions) {
    const bug = data.items.find((item) => item.id === attribution.bugItemId);
    const candidate = attribution.candidateItemId
      ? data.items.find((item) => item.id === attribution.candidateItemId)
      : undefined;
    if (!bug || !candidate) continue;
    const bugKeys = knownKeys(bug);
    const candidateKeys = knownKeys(candidate);
    if (bugKeys[0] && candidateKeys[0]) connect(bugKeys[0], candidateKeys[0]);
  }

  const seen = new Set<string>();
  const clusters: ArchitectureCluster[] = [];
  for (const start of [...adjacency.keys()].sort()) {
    if (seen.has(start)) continue;
    const queue = [start];
    const projectKeys: string[] = [];
    seen.add(start);
    while (queue.length > 0) {
      const key = queue.shift()!;
      projectKeys.push(key);
      for (const next of adjacency.get(key) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    const members = new Set(projectKeys);
    const items = bridgeItems.filter((item) => knownKeys(item).some((key) => members.has(key)));
    const edges: ArchitectureEdge[] = [];
    const relations = data.relations.filter(
      (relation) =>
        members.has(relation.sourceProjectKey) && members.has(relation.targetProjectKey),
    );
    for (const relation of relations) {
      edges.push({
        id: `relation:${relation.id}`,
        source: architectureProjectNode(relation.sourceProjectKey),
        target: architectureProjectNode(relation.targetProjectKey),
        kind: relation.kind,
        label: relation.label,
      });
    }
    for (const attribution of data.attributions) {
      const bug = data.items.find((item) => item.id === attribution.bugItemId);
      if (!bug || knownKeys(bug).length < 1) continue;
      const bugInCluster = knownKeys(bug).some((key) => members.has(key));
      if (!bugInCluster || !attribution.candidateItemId) continue;
      const candidate = data.items.find((item) => item.id === attribution.candidateItemId);
      if (!candidate || knownKeys(candidate).length < 1) continue;
      if (!knownKeys(candidate).some((key) => members.has(key))) continue;
      edges.push({
        id: `attribution:${attribution.bugItemId}:${attribution.candidateItemId}`,
        source: architectureItemNode(attribution.candidateItemId),
        target: architectureItemNode(attribution.bugItemId),
        kind: 'attribution',
        label:
          attribution.level === 'confirmed'
            ? pickText('Confirmed Root Cause', '已确认根因')
            : attribution.level === 'supported'
              ? pickText('Evidence Supported', '有证据支持')
              : pickText('Candidate Cause', '候选来源'),
      });
    }
    for (const item of items) {
      for (const key of knownKeys(item)) {
        edges.push({
          id: `${item.id}:${key}`,
          source: architectureItemNode(item.id),
          target: architectureProjectNode(key),
          kind: 'membership',
          label: pickText('Cross-repo item', '跨项目事项'),
        });
      }
    }
    const sortedKeys = projectKeys.sort((a, b) => {
      const left = projects.get(a)!;
      const right = projects.get(b)!;
      return (
        right.itemOpen - left.itemOpen ||
        right.itemTotal - left.itemTotal ||
        (left.alias || left.repo).localeCompare(right.alias || right.repo)
      );
    });
    clusters.push({
      id: `cluster:${sortedKeys[0]}`,
      projectKeys: sortedKeys,
      items,
      edges,
      relationCount: relations.length,
    });
  }

  clusters.sort(
    (a, b) =>
      b.projectKeys.length - a.projectKeys.length ||
      b.items.length - a.items.length ||
      a.id.localeCompare(b.id),
  );

  const linked = new Set(clusters.flatMap((cluster) => cluster.projectKeys));
  return {
    clusters,
    isolatedProjectKeys: data.projects
      .filter((project) => !linked.has(project.projectKey) && project.itemTotal > 0)
      .sort(
        (a, b) =>
          b.itemOpen - a.itemOpen ||
          b.itemTotal - a.itemTotal ||
          a.repo.localeCompare(b.repo),
      )
      .map((project) => project.projectKey),
    emptyProjectKeys: data.projects
      .filter((project) => !linked.has(project.projectKey) && project.itemTotal === 0)
      .sort((a, b) => a.repo.localeCompare(b.repo))
      .map((project) => project.projectKey),
    crossProjectItemIds: crossItems.map((item) => item.id),
    bridgeItemIds: bridgeItems.map((item) => item.id),
  };
}

function center(box: Box): { x: number; y: number } {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function edgePoints(
  from: Box,
  to: Box,
): { a: { x: number; y: number }; b: { x: number; y: number }; horizontal: boolean } {
  const a = center(from);
  const b = center(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  if (horizontal) {
    return {
      a: { x: dx >= 0 ? from.left + from.width : from.left, y: a.y },
      b: { x: dx >= 0 ? to.left : to.left + to.width, y: b.y },
      horizontal,
    };
  }
  return {
    a: { x: a.x, y: dy >= 0 ? from.top + from.height : from.top },
    b: { x: b.x, y: dy >= 0 ? to.top : to.top + to.height },
    horizontal,
  };
}

export function architectureEdgePath(from: Box, to: Box, offset = 0): EdgeGeometry {
  const { a, b, horizontal } = edgePoints(from, to);
  const distance = horizontal ? (b.x - a.x) * 0.48 : (b.y - a.y) * 0.48;
  const c1 = horizontal
    ? { x: a.x + distance, y: a.y + offset }
    : { x: a.x + offset, y: a.y + distance };
  const c2 = horizontal
    ? { x: b.x - distance, y: b.y + offset }
    : { x: b.x + offset, y: b.y - distance };
  const midpoint = (t: number) => {
    const u = 1 - t;
    return {
      x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
      y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
    };
  };
  const label = midpoint(0.5);
  return {
    d: `M ${a.x} ${a.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${b.x} ${b.y}`,
    labelX: label.x,
    labelY: label.y - 5,
  };
}
