import { createContext, useContext } from 'react';
import type { UniverseData } from '../api';
import type { SpaceGraph } from './model';

export interface SpaceContextValue {
  data: UniverseData;
  /** 星图与架构图专用：只含本机有检出（或有事项）的项目，见 localUniverse。 */
  overview: UniverseData;
  graph: SpaceGraph;
  selectedId: string | null;
  select: (id: string | null) => void;
  open: (id: string) => void;
  navigate: (path: string) => void;
  refresh: () => void;
  /** Increments after a successful global refresh so route-level data reloads too. */
  revision: number;
  focusNode: (id: string) => void;
}
export const SpaceContext = createContext<SpaceContextValue | null>(null);
export function useSpace(): SpaceContextValue {
  const context = useContext(SpaceContext);
  if (!context) throw new Error('SpaceContext is required');
  return context;
}

/** A destination for the persistent planet, never a second planet image. */
export function PlanetAnchor({ id, size = 30 }: { id: string; size?: number }) {
  return <span className="planet-anchor" data-planet-anchor={id} style={{ width: size, height: size }} aria-hidden="true" />;
}
