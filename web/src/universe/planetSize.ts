export function anchoredPlanetSize(rect: { width: number; height: number }): number {
  const size = Math.min(rect.width, rect.height);
  return Math.max(0, Math.min(96, size));
}
