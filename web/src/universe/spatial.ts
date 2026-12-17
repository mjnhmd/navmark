import { galaxyLayout, hash, type Point, type SpaceGraph } from './model';

export interface Vector3 extends Point { z: number }
export interface SpatialCamera extends Point { zoom: number; yaw: number; pitch: number }

export function rotate3D(point: Vector3, yaw: number, pitch: number): Vector3 {
  const x = point.x * Math.cos(yaw) + point.z * Math.sin(yaw);
  const z = -point.x * Math.sin(yaw) + point.z * Math.cos(yaw);
  return { x, y: point.y * Math.cos(pitch) - z * Math.sin(pitch), z: point.y * Math.sin(pitch) + z * Math.cos(pitch) };
}
export function inverseRotation(point: Vector3, yaw: number, pitch: number): Vector3 {
  const y = point.y * Math.cos(pitch) + point.z * Math.sin(pitch);
  const z = -point.y * Math.sin(pitch) + point.z * Math.cos(pitch);
  return { x: point.x * Math.cos(yaw) - z * Math.sin(yaw), y, z: point.x * Math.sin(yaw) + z * Math.cos(yaw) };
}
export function project3D(point: Vector3, camera: SpatialCamera, width: number, height: number, fit: number) {
  const rotated = rotate3D(point, camera.yaw, camera.pitch);
  const perspective = 1600 / Math.max(500, 1600 - rotated.z);
  const scale = fit * camera.zoom * perspective;
  return { x: width / 2 + rotated.x * scale + camera.x, y: height / 2 + rotated.y * scale + camera.y, depth: rotated.z, scale, perspective };
}

/** Connected components occupy the inner volume; unrelated projects remain independent in the surrounding volume. */
export function spatialLayout(graph: SpaceGraph): Map<string, Vector3> {
  const seed = galaxyLayout(graph);
  const connected = new Set(graph.links.flatMap((l) => [l.source, l.target]));
  const inner = graph.nodes.filter((n) => connected.has(n.id));
  const outer = graph.nodes.filter((n) => !connected.has(n.id)).sort((a, b) => a.id.localeCompare(b.id));
  const result = new Map<string, Vector3>();
  for (const node of inner) result.set(node.id, { ...seed.get(node.id)!, z: (hash(node.id) % 1000 / 1000 - .5) * 480 });
  for (let iteration = 0; iteration < 130; iteration++) {
    const forces = new Map(inner.map((n) => [n.id, { x: 0, y: 0, z: 0 }]));
    for (let i = 0; i < inner.length; i++) for (let j = i + 1; j < inner.length; j++) {
      const a = result.get(inner[i]!.id)!; const b = result.get(inner[j]!.id)!;
      const dx = a.x - b.x; const dy = a.y - b.y; const dz = a.z - b.z;
      const d = Math.max(1, Math.hypot(dx, dy, dz));
      const repulsion = Math.min(9, 22000 / d / d) / d;
      const f = forces.get(inner[i]!.id)!; const g = forces.get(inner[j]!.id)!;
      f.x += dx * repulsion; f.y += dy * repulsion; f.z += dz * repulsion;
      g.x -= dx * repulsion; g.y -= dy * repulsion; g.z -= dz * repulsion;
    }
    for (const link of graph.links) {
      const a = result.get(link.source)!; const b = result.get(link.target)!;
      if (!a || !b) continue;
      const dx = b.x - a.x; const dy = b.y - a.y; const dz = b.z - a.z;
      const d = Math.max(1, Math.hypot(dx, dy, dz)); const spring = (d - 190) * .012 / d;
      const f = forces.get(link.source)!; const g = forces.get(link.target)!;
      f.x += dx * spring; f.y += dy * spring; f.z += dz * spring;
      g.x -= dx * spring; g.y -= dy * spring; g.z -= dz * spring;
    }
    for (const node of inner) {
      const p = result.get(node.id)!; const f = forces.get(node.id)!;
      p.x += f.x - p.x * .0025; p.y += f.y - p.y * .0025; p.z += f.z - p.z * .0025;
    }
  }
  const extent = Math.max(360, ...[...result.values()].map((p) => Math.hypot(p.x, p.y, p.z)));
  outer.forEach((node, i) => {
    const y = 1 - 2 * (i + .5) / Math.max(1, outer.length);
    const ring = Math.sqrt(1 - y * y); const angle = i * 2.399963;
    const r = extent + 150 + (hash(node.id) % 110);
    result.set(node.id, { x: Math.cos(angle) * ring * r, y: y * r * .8, z: Math.sin(angle) * ring * r });
  });
  return result;
}
