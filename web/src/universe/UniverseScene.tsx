import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useI18n } from '../i18n';
import { useTheme, type ThemeMode } from '../theme';
import { firstNeighbors, hash, type Point, type SpaceGraph, type SpaceNode } from './model';
import { anchoredPlanetSize } from './planetSize';
import { planetMaterialKey, usePlanetBitmaps, type PlanetBitmap } from './usePlanetMaterials';
import { inverseRotation, project3D, spatialLayout, type SpatialCamera, type Vector3 } from './spatial';

type Camera = SpatialCamera;

interface ClipInfo {
  left: number;
  top: number;
  right: number;
  bottom: number;
  clipsX: boolean;
  clipsY: boolean;
}

interface SpriteBank {
  shadow: HTMLCanvasElement;
  shadowAnchored: HTMLCanvasElement;
  aura: [HTMLCanvasElement, HTMLCanvasElement, HTMLCanvasElement];
  ringBack: HTMLCanvasElement;
  ringFront: HTMLCanvasElement;
  fallback: [HTMLCanvasElement, HTMLCanvasElement, HTMLCanvasElement];
}

interface LabelMetrics {
  title: string;
  sub: string;
  pillW: number;
  pillH: number;
}

interface RectBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface NodeStore {
  count: number;
  nodes: SpaceNode[];
  ids: string[];
  idToIndex: Map<string, number>;
  materialKeys: string[];
  kindCode: Uint8Array; // 0: project, 1: requirement, 2: bug
  hasRing: Uint8Array;
  connectedFlag: Uint8Array;
  itemOpen: Int32Array;
  worldX: Float32Array;
  worldY: Float32Array;
  worldZ: Float32Array;
  baseSize: Float32Array;
  curX: Float32Array;
  curY: Float32Array;
  curSize: Float32Array;
  curOp: Float32Array;
  curDepth: Float32Array;
  vx: Float32Array;
  vy: Float32Array;
  vSize: Float32Array;
  vOp: Float32Array;
  vDepth: Float32Array;
  tgtX: Float32Array;
  tgtY: Float32Array;
  tgtSize: Float32Array;
  tgtOp: Float32Array;
  tgtDepth: Float32Array;
  anchored: Uint8Array;
  tgtAnchored: Uint8Array;
  inFlight: Uint8Array;
  arcNx: Float32Array;
  arcNy: Float32Array;
  arcMag: Float32Array;
  arcElapsed: Float32Array;
  arcDuration: Float32Array;
  stagger: Float32Array;
  renderX: Float32Array;
  renderY: Float32Array;
  renderSize: Float32Array;
  renderDepth: Float32Array;
  renderOp: Float32Array;
  drawOrder: Int32Array;
  clipX: Float32Array;
  clipY: Float32Array;
  clipW: Float32Array;
  clipH: Float32Array;
  hasClip: Uint8Array;
  // Flat links
  linkCount: number;
  linkSrc: Int32Array;
  linkDst: Int32Array;
  linkKind: Uint8Array; // 0: membership, 1: dependency, 2: implementation, 3: attribution
  linkTentative: Uint8Array;
}

const FLIGHT_OMEGA = 8.6;
const SIZE_OMEGA = 9.8;
const OPACITY_OMEGA = 11.5;
const SELECT_OPACITY_OMEGA = 15.0;
const CAMERA_OMEGA = 11.5;
const MAX_STAGGER = 0.045;
const ARC_DURATION = 0.72;
const BITMAP_LIMB_SCALE = 1 / 0.978; // Aligns 0.489*224 shaded sphere limb 1:1 with radius size/2
const RING_DRAW_SCALE = 256 / 108; // Matches planet sphere R=54px inside 256x256 pre-baked ring canvas
const MAX_NEIGHBOR_LABELS = 6;

const TITLE_FONT = '600 13px "IBM Plex Sans", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", -apple-system, sans-serif';
const SUB_FONT = '500 11px "JetBrains Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

// Precomputed Fibonacci-sphere 3D dust coordinates (zero trig per frame!)
const DUST_COUNT = 240;
const DUST_X = new Float32Array(DUST_COUNT);
const DUST_Y = new Float32Array(DUST_COUNT);
const DUST_Z = new Float32Array(DUST_COUNT);
for (let i = 0; i < DUST_COUNT; i++) {
  const angle = i * 2.399963;
  const y = 1 - (2 * (i + 0.5)) / DUST_COUNT;
  const ring = Math.sqrt(1 - y * y);
  DUST_X[i] = Math.cos(angle) * ring * 1300;
  DUST_Y[i] = y * 1100;
  DUST_Z[i] = Math.sin(angle) * ring * 1300;
}

const spriteBankCache = new Map<ThemeMode, SpriteBank>();

function createOffscreen(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  return [c, ctx];
}

function buildRingHalf(theme: ThemeMode, half: 'back' | 'front'): HTMLCanvasElement {
  const size = 256;
  const [canvas, ctx] = createOffscreen(size);
  const cx = size / 2;
  const cy = size / 2;
  const isDark = theme === 'dark';

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-0.4189); // -24 deg graceful Saturnian tilt

  // Split cleanly along ring equator: y <= 0 passes behind sphere, y >= 0 passes in front
  ctx.beginPath();
  if (half === 'back') {
    ctx.rect(-cx, -cy, size, cy);
  } else {
    ctx.rect(-cx, 0, size, cy);
  }
  ctx.clip();

  ctx.scale(1, 0.30);

  const innerR = 62;
  const outerR = 119;
  const grad = ctx.createRadialGradient(0, 0, innerR, 0, 0, outerR);
  if (isDark) {
    // Natural NASA Cassini pale champagne-ivory & pearl-gold planetary ring
    grad.addColorStop(0.0, 'rgba(232, 218, 192, 0)');
    grad.addColorStop(0.11, 'rgba(226, 212, 184, 0.16)');
    grad.addColorStop(0.24, 'rgba(244, 232, 206, 0.46)');
    grad.addColorStop(0.46, 'rgba(250, 240, 218, 0.60)');
    grad.addColorStop(0.57, 'rgba(226, 210, 182, 0.36)');
    // Cassini Division gap
    grad.addColorStop(0.615, 'rgba(16, 18, 22, 0.03)');
    grad.addColorStop(0.655, 'rgba(16, 18, 22, 0.04)');
    // A-ring (pale pearl-champagne outer band)
    grad.addColorStop(0.70, 'rgba(232, 222, 200, 0.40)');
    grad.addColorStop(0.85, 'rgba(216, 206, 188, 0.25)');
    grad.addColorStop(0.93, 'rgba(240, 232, 214, 0.12)');
    grad.addColorStop(1.0, 'rgba(224, 214, 194, 0)');
  } else {
    // Crisp daylight champagne-sand & pearl-gold Cassini ring on #F1F4F8
    grad.addColorStop(0.0, 'rgba(168, 148, 114, 0)');
    grad.addColorStop(0.11, 'rgba(168, 148, 114, 0.16)');
    grad.addColorStop(0.24, 'rgba(186, 162, 122, 0.46)');
    grad.addColorStop(0.46, 'rgba(198, 174, 134, 0.56)');
    grad.addColorStop(0.57, 'rgba(164, 144, 110, 0.34)');
    // Cassini Division gap
    grad.addColorStop(0.615, 'rgba(28, 24, 18, 0.02)');
    grad.addColorStop(0.655, 'rgba(28, 24, 18, 0.03)');
    // A-ring (refined warm pearl-champagne)
    grad.addColorStop(0.70, 'rgba(176, 158, 126, 0.38)');
    grad.addColorStop(0.85, 'rgba(158, 142, 114, 0.24)');
    grad.addColorStop(0.93, 'rgba(142, 128, 104, 0.10)');
    grad.addColorStop(1.0, 'rgba(158, 142, 114, 0)');
  }

  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(0, 0, outerR, 0, Math.PI * 2);
  ctx.arc(0, 0, innerR, 0, Math.PI * 2, true);
  ctx.fill();

  // Subtle sunlit sheen on upper-left azimuth
  const sheen = ctx.createLinearGradient(-outerR, -outerR * 0.4, outerR, outerR * 0.4);
  sheen.addColorStop(0, isDark ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.22)');
  sheen.addColorStop(0.55, 'rgba(255,255,255,0)');
  sheen.addColorStop(1, isDark ? 'rgba(0,0,0,0.24)' : 'rgba(15,23,42,0.14)');
  ctx.globalCompositeOperation = 'source-atop';
  ctx.fillStyle = sheen;
  ctx.fillRect(-outerR, -outerR, outerR * 2, outerR * 2);

  ctx.restore();
  return canvas;
}

function buildSpriteBank(theme: ThemeMode): SpriteBank {
  const isDark = theme === 'dark';

  // 1. Studio grounding shadow (128x128)
  const [shadow, sCtx] = createOffscreen(128);
  const sGrad = sCtx.createRadialGradient(64, 64, 14, 64, 64, 62);
  if (isDark) {
    sGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0.56)');
    sGrad.addColorStop(0.55, 'rgba(4, 8, 16, 0.22)');
    sGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
  } else {
    sGrad.addColorStop(0.0, 'rgba(15, 23, 42, 0.24)');
    sGrad.addColorStop(0.52, 'rgba(15, 23, 42, 0.09)');
    sGrad.addColorStop(1.0, 'rgba(15, 23, 42, 0)');
  }
  sCtx.fillStyle = sGrad;
  sCtx.fillRect(0, 0, 128, 128);

  // 2. Tighter crisp contact shadow for 16-26px anchored planets (64x64)
  const [shadowAnchored, saCtx] = createOffscreen(64);
  const saGrad = saCtx.createRadialGradient(32, 32, 8, 32, 32, 30);
  if (isDark) {
    saGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0.44)');
    saGrad.addColorStop(0.6, 'rgba(0, 0, 0, 0.14)');
    saGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
  } else {
    saGrad.addColorStop(0.0, 'rgba(15, 23, 42, 0.22)');
    saGrad.addColorStop(0.56, 'rgba(15, 23, 42, 0.07)');
    saGrad.addColorStop(1.0, 'rgba(15, 23, 42, 0)');
  }
  saCtx.fillStyle = saGrad;
  saCtx.fillRect(0, 0, 64, 64);

  // 3. Semantic entity Fresnel aura sprites (hovered / selected only — planets stay 100% natural undyed)
  const auraColors: [string, string, string] = isDark
    ? ['77,163,255', '61,220,151', '242,123,99']
    : ['29,91,255', '5,138,83', '229,72,31'];
  const aura = auraColors.map((rgb) => {
    const [ac, actx] = createOffscreen(128);
    const ag = actx.createRadialGradient(64, 64, 28, 64, 64, 63);
    ag.addColorStop(0.0, `rgba(${rgb}, ${isDark ? 0.05 : 0.025})`);
    ag.addColorStop(0.45, `rgba(${rgb}, ${isDark ? 0.28 : 0.16})`);
    ag.addColorStop(0.76, `rgba(${rgb}, ${isDark ? 0.08 : 0.04})`);
    ag.addColorStop(1.0, `rgba(${rgb}, 0)`);
    actx.fillStyle = ag;
    actx.fillRect(0, 0, 128, 128);
    return ac;
  }) as [HTMLCanvasElement, HTMLCanvasElement, HTMLCanvasElement];

  // 4. Shaded fallback spheres (instant paint during Worker warm-up — true natural NASA solar system)
  const fallbackSpecs: [[string, string, string], [string, string, string], [string, string, string]] = [
    ['#8CC0EE', '#3B6FA8', '#172E4F'], // project: Natural Earth / Neptune sapphire-ocean
    ['#F4E9D4', '#CBB590', '#6B5A42'], // requirement: Natural Saturn / Jupiter creamy champagne-ivory
    ['#ECEFF4', '#B9C0CC', '#5A616D'], // bug: Pristine natural silvery-white lunar stone
  ];
  const fallback = fallbackSpecs.map(([hi, mid, lo]) => {
    const [fc, fctx] = createOffscreen(128);
    const fg = fctx.createRadialGradient(44, 42, 6, 64, 64, 62);
    fg.addColorStop(0, hi);
    fg.addColorStop(0.52, mid);
    fg.addColorStop(1, lo);
    fctx.fillStyle = fg;
    fctx.beginPath();
    fctx.arc(64, 64, 61, 0, Math.PI * 2);
    fctx.fill();
    return fc;
  }) as [HTMLCanvasElement, HTMLCanvasElement, HTMLCanvasElement];

  return {
    shadow,
    shadowAnchored,
    aura,
    ringBack: buildRingHalf(theme, 'back'),
    ringFront: buildRingHalf(theme, 'front'),
    fallback,
  };
}

function getSpriteBank(theme: ThemeMode): SpriteBank | null {
  if (typeof document === 'undefined') return null;
  let bank = spriteBankCache.get(theme);
  if (!bank) {
    bank = buildSpriteBank(theme);
    spriteBankCache.set(theme, bank);
  }
  return bank;
}

/** Analytical critically-damped spring step (exact, unconditionally stable, velocity-preserving). */
function stepSpring(value: number, velocity: number, target: number, omega: number, dt: number): [number, number] {
  const delta = value - target;
  const exp = Math.exp(-omega * dt);
  const temp = (velocity + omega * delta) * dt;
  return [target + (delta + temp) * exp, (velocity - omega * temp) * exp];
}

function defaultZoom(): number {
  return typeof window !== 'undefined' && window.innerWidth < 640 ? 1.65 : 1;
}

function makeInitialCamera(): Camera {
  return { x: 0, y: 0, zoom: defaultZoom(), yaw: -0.35, pitch: 0.14 };
}

function drawRoundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function rectsOverlap(a: RectBox, b: RectBox, pad = 0): boolean {
  return (
    a.x < b.x + b.w + pad
    && a.x + a.w + pad > b.x
    && a.y < b.y + b.h + pad
    && a.y + a.h + pad > b.y
  );
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxW: number): { text: string; width: number } {
  const full = ctx.measureText(text).width;
  if (full <= maxW) return { text, width: full };
  const ellipsis = '…';
  const ellW = ctx.measureText(ellipsis).width;
  const budget = Math.max(12, maxW - ellW);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid)).width <= budget) lo = mid;
    else hi = mid - 1;
  }
  const out = `${text.slice(0, lo)}${ellipsis}`;
  return { text: out, width: ctx.measureText(out).width };
}

function buildNodeStore(graph: SpaceGraph, layout: Map<string, Vector3>, prev: NodeStore | null): NodeStore {
  const count = graph.nodes.length;
  const ids = new Array<string>(count);
  const idToIndex = new Map<string, number>();
  const materialKeys = new Array<string>(count);
  const kindCode = new Uint8Array(count);
  const hasRing = new Uint8Array(count);
  const connectedFlag = new Uint8Array(count);
  const itemOpen = new Int32Array(count);
  const worldX = new Float32Array(count);
  const worldY = new Float32Array(count);
  const worldZ = new Float32Array(count);
  const baseSize = new Float32Array(count);

  const curX = new Float32Array(count);
  const curY = new Float32Array(count);
  const curSize = new Float32Array(count);
  const curOp = new Float32Array(count);
  const curDepth = new Float32Array(count);
  const vx = new Float32Array(count);
  const vy = new Float32Array(count);
  const vSize = new Float32Array(count);
  const vOp = new Float32Array(count);
  const vDepth = new Float32Array(count);
  const tgtX = new Float32Array(count);
  const tgtY = new Float32Array(count);
  const tgtSize = new Float32Array(count);
  const tgtOp = new Float32Array(count);
  const tgtDepth = new Float32Array(count);
  const anchored = new Uint8Array(count);
  const tgtAnchored = new Uint8Array(count);
  const inFlight = new Uint8Array(count);
  const arcNx = new Float32Array(count);
  const arcNy = new Float32Array(count);
  const arcMag = new Float32Array(count);
  const arcElapsed = new Float32Array(count);
  const arcDuration = new Float32Array(count);
  const stagger = new Float32Array(count);
  const renderX = new Float32Array(count);
  const renderY = new Float32Array(count);
  const renderSize = new Float32Array(count);
  const renderDepth = new Float32Array(count);
  const renderOp = new Float32Array(count);
  const drawOrder = new Int32Array(count);
  const clipX = new Float32Array(count);
  const clipY = new Float32Array(count);
  const clipW = new Float32Array(count);
  const clipH = new Float32Array(count);
  const hasClip = new Uint8Array(count);

  for (let i = 0; i < count; i++) {
    const node = graph.nodes[i]!;
    ids[i] = node.id;
    idToIndex.set(node.id, i);
    const mKey = planetMaterialKey(node);
    materialKeys[i] = mKey;
    kindCode[i] = node.kind === 'project' ? 0 : node.kind === 'requirement' ? 1 : 2;
    // Saturn preset ('requirement:1') or explicit node.ring carries the 2-pass Cassini ring in 3D star mode
    hasRing[i] = node.ring || mKey === 'requirement:1' ? 1 : 0;
    itemOpen[i] = node.project?.itemOpen ?? 0;
    const pt = layout.get(node.id);
    worldX[i] = pt ? pt.x : 0;
    worldY[i] = pt ? pt.y : 0;
    worldZ[i] = pt ? pt.z : 0;
    baseSize[i] = node.size;
    drawOrder[i] = i;
    arcDuration[i] = ARC_DURATION;
    arcElapsed[i] = ARC_DURATION;

    // Preserve live physical state across 30s data refreshes (zero visual jumps!)
    const prevIdx = prev?.idToIndex.get(node.id);
    if (prev && prevIdx !== undefined) {
      curX[i] = prev.curX[prevIdx]!;
      curY[i] = prev.curY[prevIdx]!;
      curSize[i] = prev.curSize[prevIdx]!;
      curOp[i] = prev.curOp[prevIdx]!;
      curDepth[i] = prev.curDepth[prevIdx]!;
      vx[i] = prev.vx[prevIdx]!;
      vy[i] = prev.vy[prevIdx]!;
      vSize[i] = prev.vSize[prevIdx]!;
      vOp[i] = prev.vOp[prevIdx]!;
      vDepth[i] = prev.vDepth[prevIdx]!;
      anchored[i] = prev.anchored[prevIdx]!;
      inFlight[i] = prev.inFlight[prevIdx]!;
      arcNx[i] = prev.arcNx[prevIdx]!;
      arcNy[i] = prev.arcNy[prevIdx]!;
      arcMag[i] = prev.arcMag[prevIdx]!;
      arcElapsed[i] = prev.arcElapsed[prevIdx]!;
      arcDuration[i] = prev.arcDuration[prevIdx]!;
      stagger[i] = prev.stagger[prevIdx]!;
    } else {
      curSize[i] = -1; // Sentinel for brand-new node initialization on first target compute
    }
  }

  // Flatten links to integer index arrays (zero Map lookups during draw)
  const rawSrc: number[] = [];
  const rawDst: number[] = [];
  const rawKind: number[] = [];
  const rawTent: number[] = [];
  for (let k = 0; k < graph.links.length; k++) {
    const link = graph.links[k]!;
    const si = idToIndex.get(link.source);
    const di = idToIndex.get(link.target);
    if (si === undefined || di === undefined) continue;
    connectedFlag[si] = 1;
    connectedFlag[di] = 1;
    rawSrc.push(si);
    rawDst.push(di);
    rawKind.push(
      link.kind === 'dependency'
        ? 1
        : link.kind === 'implementation'
          ? 2
          : link.kind === 'attribution'
            ? 3
            : 0,
    );
    rawTent.push(link.tentative ? 1 : 0);
  }

  return {
    count,
    nodes: graph.nodes,
    ids,
    idToIndex,
    materialKeys,
    kindCode,
    hasRing,
    connectedFlag,
    itemOpen,
    worldX,
    worldY,
    worldZ,
    baseSize,
    curX,
    curY,
    curSize,
    curOp,
    curDepth,
    vx,
    vy,
    vSize,
    vOp,
    vDepth,
    tgtX,
    tgtY,
    tgtSize,
    tgtOp,
    tgtDepth,
    anchored,
    tgtAnchored,
    inFlight,
    arcNx,
    arcNy,
    arcMag,
    arcElapsed,
    arcDuration,
    stagger,
    renderX,
    renderY,
    renderSize,
    renderDepth,
    renderOp,
    drawOrder,
    clipX,
    clipY,
    clipW,
    clipH,
    hasClip,
    linkCount: rawSrc.length,
    linkSrc: Int32Array.from(rawSrc),
    linkDst: Int32Array.from(rawDst),
    linkKind: Uint8Array.from(rawKind),
    linkTentative: Uint8Array.from(rawTent),
  };
}

export function UniverseScene({
  graph,
  routeKey,
  universe,
  visible = universe,
  selectedId,
  onSelect,
  onOpen,
  zoomRequest,
  autoRotate,
  focusRequest,
}: {
  graph: SpaceGraph;
  routeKey: string;
  universe: boolean;
  visible?: boolean;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onOpen: (id: string) => void;
  zoomRequest: { action: 'in' | 'out' | 'reset'; serial: number };
  autoRotate: boolean;
  focusRequest: { id: string; serial: number };
}) {
  const root = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const { t, locale, pick } = useI18n();
  const { theme } = useTheme();
  const bitmaps = usePlanetBitmaps();
  const [reducedMotion, setReducedMotion] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );

  const layout = useMemo(() => spatialLayout(graph), [graph]);
  const neighbors = useMemo(() => firstNeighbors(graph, selectedId), [graph, selectedId]);

  // Persistent flat TypedArray store (0 allocations per frame!)
  const storeRef = useRef<NodeStore | null>(null);
  const labelCacheRef = useRef(new Map<string, LabelMetrics>());

  // Live camera & interaction refs (ZERO React state per frame!)
  const cameraRef = useRef<Camera>(makeInitialCamera());
  const cameraTargetRef = useRef<Camera | null>(null);
  const cameraVelRef = useRef({ x: 0, y: 0, zoom: 0, yaw: 0, pitch: 0 });
  const inertiaVelRef = useRef({ yaw: 0, pitch: 0 });
  const overridesRef = useRef(new Map<string, Vector3>());
  const boundsRef = useRef({ width: 1200, height: 800, left: 0, top: 0 });
  const anchorsRef = useRef(
    new Map<string, { cx: number; cy: number; size: number; clipX: number; clipY: number; clipW: number; clipH: number; hasClip: boolean; visible: boolean }>(),
  );
  const orbitAlphaRef = useRef({ value: universe ? 1 : 0, velocity: 0 });
  const hoveredIdxRef = useRef(-1);
  const draggedIdxRef = useRef(-1);
  const neighborMaskRef = useRef(new Uint8Array(0));
  const selectedIdxRef = useRef(-1);

  // Coalesced scheduler flags
  const measurementDirtyRef = useRef(true);
  const scrollSnapRef = useRef(false);
  const pendingRouteFlightRef = useRef(false);
  const cameraDirtyRef = useRef(true);
  const targetsDirtyRef = useRef(true);
  const clearedRef = useRef(false);
  const rafIdRef = useRef(0);
  const lastTickRef = useRef(0);
  const routeStartedAtRef = useRef(0);
  const ignoredUntilRef = useRef(0);
  const tickRef = useRef<(now: number) => void>(() => undefined);

  // Pointer & pinch tracking
  const dragRef = useRef<{ idx: number; x: number; y: number; moved: boolean; pan: boolean } | null>(null);
  const pointersRef = useRef(new Map<number, Point>());
  const pinchRef = useRef<number | null>(null);
  const pinchCenterRef = useRef<Point | null>(null);

  // Mirror discrete props into refs so RAF callback never goes stale
  const bitmapsRef = useRef<Map<string, PlanetBitmap>>(bitmaps);
  bitmapsRef.current = bitmaps;
  const universeRef = useRef(universe);
  universeRef.current = universe;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const themeRef = useRef<ThemeMode>(theme);
  themeRef.current = theme;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  const ensureTick = () => {
    if (rafIdRef.current) return;
    lastTickRef.current = performance.now();
    rafIdRef.current = requestAnimationFrame((now) => tickRef.current(now));
  };

  const stopTick = () => {
    if (!rafIdRef.current) return;
    cancelAnimationFrame(rafIdRef.current);
    rafIdRef.current = 0;
  };

  // Rebuild flat NodeStore when graph or layout changes
  useMemo(() => {
    storeRef.current = buildNodeStore(graph, layout, storeRef.current);
    labelCacheRef.current.clear();
  }, [graph, layout, locale]);

  // Sync neighbor bitmask & selectedIdx whenever graph, layout, or selectedId changes
  useMemo(() => {
    const store = storeRef.current;
    if (!store) return;
    const mask = new Uint8Array(store.count);
    neighbors.forEach((id) => {
      const idx = store.idToIndex.get(id);
      if (idx !== undefined) mask[idx] = 1;
    });
    neighborMaskRef.current = mask;
    selectedIdxRef.current = selectedId ? (store.idToIndex.get(selectedId) ?? -1) : -1;
  }, [graph, layout, neighbors, selectedId]);

  const computeFit = (store: NodeStore, width: number, height: number): number => {
    let radius = 500;
    for (let i = 0; i < store.count; i++) {
      if (store.connectedFlag[i] === 0) continue;
      const r = Math.hypot(store.worldX[i]!, store.worldY[i]!, store.worldZ[i]!);
      if (r > radius) radius = r;
    }
    return Math.min(width / (radius * 1.55), Math.max(120, height - 100) / (radius * 1.5));
  };

  // Phase 1: Coalesced anchor & stage measurement (ONE read pass, zero layout thrash)
  const runCoalescedMeasurement = () => {
    const el = root.current;
    if (!el) return;
    const stageRect = el.getBoundingClientRect();
    if (stageRect.width > 0 && stageRect.height > 0) {
      boundsRef.current = {
        width: stageRect.width,
        height: stageRect.height,
        left: stageRect.left,
        top: stageRect.top,
      };
    }

    const nextAnchors = new Map<
      string,
      { cx: number; cy: number; size: number; clipX: number; clipY: number; clipW: number; clipH: number; hasClip: boolean; visible: boolean }
    >();

    if (!universeRef.current && stageRect.width > 0 && stageRect.height > 0) {
      const surfaceEl = document.querySelector<HTMLElement>('.route-surface');
      const clipCache = new Map<HTMLElement, ClipInfo | null>();

      const getAncestorClip = (parent: HTMLElement): ClipInfo | null => {
        let cached = clipCache.get(parent);
        if (cached !== undefined) return cached;
        const rect = parent.getBoundingClientRect();
        // Skip tiny single-row chips/buttons so we don't slice a 2px planet grounding shadow
        const canScrollY = parent.scrollHeight > parent.clientHeight + 1;
        const canScrollX = parent.scrollWidth > parent.clientWidth + 1;
        if (!canScrollY && !canScrollX) {
          clipCache.set(parent, null);
          return null;
        }
        const cs = window.getComputedStyle(parent);
        const ovY = cs.overflowY;
        const ovX = cs.overflowX;
        const clipsY =
          (ovY === 'auto' || ovY === 'scroll')
          || ((ovY === 'hidden' || ovY === 'clip') && canScrollY && rect.height >= 48);
        const clipsX =
          (ovX === 'auto' || ovX === 'scroll')
          || ((ovX === 'hidden' || ovX === 'clip') && canScrollX && rect.width >= 64);
        cached =
          clipsX || clipsY
            ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, clipsX, clipsY }
            : null;
        clipCache.set(parent, cached);
        return cached;
      };

      const elements = document.querySelectorAll<HTMLElement>('[data-planet-anchor]');
      for (let eIdx = 0; eIdx < elements.length; eIdx++) {
        const anchorEl = elements[eIdx]!;
        const id = anchorEl.dataset.planetAnchor;
        if (!id) continue;
        const r = anchorEl.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;

        let clipLeft = stageRect.left;
        let clipTop = stageRect.top;
        let clipRight = stageRect.right;
        let clipBottom = stageRect.bottom;
        let clippedByScroll = false;

        let parent = anchorEl.parentElement;
        while (parent && parent !== document.body) {
          const info = getAncestorClip(parent);
          if (info) {
            if (info.clipsX) {
              if (info.left > clipLeft) clipLeft = info.left;
              if (info.right < clipRight) clipRight = info.right;
              clippedByScroll = true;
            }
            if (info.clipsY) {
              if (info.top > clipTop) clipTop = info.top;
              if (info.bottom < clipBottom) clipBottom = info.bottom;
              clippedByScroll = true;
            }
          }
          if (parent === surfaceEl) break;
          parent = parent.parentElement;
        }

        const clipW = Math.max(0, clipRight - clipLeft);
        const clipH = Math.max(0, clipBottom - clipTop);
        const size = anchoredPlanetSize(r);
        const half = size * 0.5 + 3; // Include shadow margin for smooth slide-under clipping
        const absCx = r.left + r.width * 0.5;
        const absCy = r.top + r.height * 0.5;
        const visibleInClip =
          clipW > 0
          && clipH > 0
          && absCx + half > clipLeft
          && absCx - half < clipRight
          && absCy + half > clipTop
          && absCy - half < clipBottom;

        const existing = nextAnchors.get(id);
        if (!existing || (!existing.visible && visibleInClip)) {
          nextAnchors.set(id, {
            cx: absCx - stageRect.left,
            cy: absCy - stageRect.top,
            size,
            clipX: clipLeft - stageRect.left,
            clipY: clipTop - stageRect.top,
            clipW,
            clipH,
            hasClip: clippedByScroll,
            visible: visibleInClip,
          });
        }
      }
    }

    anchorsRef.current = nextAnchors;
    measurementDirtyRef.current = false;
    targetsDirtyRef.current = true;
  };

  // Phase 2a: Recompute target positions (inline 3D projection, zero allocations!)
  const recomputeTargets = (store: NodeStore, now: number, directCameraMove: boolean) => {
    const cam = cameraRef.current;
    const b = boundsRef.current;
    const fit = computeFit(store, b.width, b.height);
    const inUniverse = universeRef.current;
    const selIdx = selectedIdxRef.current;
    const neighMask = neighborMaskRef.current;
    const anchors = anchorsRef.current;
    const overrides = overridesRef.current;
    const reduced = reducedMotionRef.current;
    const isRouteWindow = pendingRouteFlightRef.current || now - routeStartedAtRef.current < 950;
    const snapScroll = scrollSnapRef.current;
    scrollSnapRef.current = false;

    const cosY = Math.cos(cam.yaw);
    const sinY = Math.sin(cam.yaw);
    const cosP = Math.cos(cam.pitch);
    const sinP = Math.sin(cam.pitch);
    const originX = b.width * 0.5 + cam.x;
    const originY = b.height * 0.5 + cam.y;
    const fitZoom = fit * cam.zoom;
    const sizeBaseScale = Math.max(0.9, fit * 1.35) * Math.min(1.35, cam.zoom);

    let minDepth = Infinity;
    let maxDepth = -Infinity;

    // First pass: write targets into typed arrays
    for (let i = 0; i < store.count; i++) {
      const ov = overrides.size > 0 ? overrides.get(store.ids[i]!) : undefined;
      const wx = ov ? ov.x : store.worldX[i]!;
      const wy = ov ? ov.y : store.worldY[i]!;
      const wz = ov ? ov.z : store.worldZ[i]!;

      const rx = wx * cosY + wz * sinY;
      const rz0 = -wx * sinY + wz * cosY;
      const ry = wy * cosP - rz0 * sinP;
      const rz = wy * sinP + rz0 * cosP;
      const denom = 1600 - rz;
      const persp = 1600 / (denom > 500 ? denom : 500);
      const scale = fitZoom * persp;
      const px = originX + rx * scale;
      const py = originY + ry * scale;

      const entry = !inUniverse ? anchors.get(store.ids[i]!) : undefined;
      if (entry) {
        store.tgtX[i] = entry.cx;
        store.tgtY[i] = entry.cy;
        store.tgtSize[i] = entry.size;
        store.tgtOp[i] = entry.visible ? 1 : 0;
        store.tgtDepth[i] = 0;
        store.tgtAnchored[i] = 1;
        store.clipX[i] = entry.clipX;
        store.clipY[i] = entry.clipY;
        store.clipW[i] = entry.clipW;
        store.clipH[i] = entry.clipH;
        store.hasClip[i] = entry.hasClip ? 1 : 0;
      } else {
        const rawSize = store.baseSize[i]! * sizeBaseScale * persp;
        const clampedSize = rawSize < 22 ? 22 : rawSize > 96 ? 96 : rawSize;
        const baseOp = 0.82 + rz / 1900;
        const clampedOp = baseOp < 0.55 ? 0.55 : baseOp > 1 ? 1 : baseOp;
        store.tgtX[i] = px;
        store.tgtY[i] = py;
        store.tgtSize[i] = clampedSize;
        store.tgtOp[i] = inUniverse ? (selIdx >= 0 ? (neighMask[i] === 1 ? 1 : 0.12) : clampedOp) : 0;
        store.tgtDepth[i] = rz;
        store.tgtAnchored[i] = 0;
        store.hasClip[i] = 0;
      }

      const d = store.tgtDepth[i]!;
      if (d < minDepth) minDepth = d;
      if (d > maxDepth) maxDepth = d;
    }

    const depthRange = Math.max(1, maxDepth - minDepth);
    const draggedIdx = draggedIdxRef.current;

    // Second pass: reconcile current spring state with new targets
    for (let i = 0; i < store.count; i++) {
      const tx = store.tgtX[i]!;
      const ty = store.tgtY[i]!;
      const ts = store.tgtSize[i]!;
      const to = store.tgtOp[i]!;
      const td = store.tgtDepth[i]!;
      const ta = store.tgtAnchored[i]!;

      // Brand-new node initialization
      if (store.curSize[i]! < 0) {
        if (reduced || to <= 0.01) {
          store.curX[i] = tx;
          store.curY[i] = ty;
          store.curSize[i] = ts;
          store.curOp[i] = to;
          store.curDepth[i] = td;
          store.inFlight[i] = 0;
          store.stagger[i] = 0;
        } else {
          store.curX[i] = tx;
          store.curY[i] = ta === 1 ? ty + 8 : ty;
          store.curSize[i] = ts * 0.55;
          store.curOp[i] = 0;
          store.curDepth[i] = td;
          store.inFlight[i] = 1;
          store.stagger[i] = inUniverse ? MAX_STAGGER * ((maxDepth - td) / depthRange) : 0;
        }
        store.anchored[i] = ta;
        store.arcMag[i] = 0;
        store.arcElapsed[i] = ARC_DURATION;
        continue;
      }

      // Reduced motion, scroll-snap, or actively dragged planet -> zero-lag pixel lock
      if (reduced || snapScroll || draggedIdx === i) {
        store.curX[i] = tx;
        store.curY[i] = ty;
        store.curSize[i] = ts;
        store.curOp[i] = to;
        store.curDepth[i] = td;
        store.vx[i] = 0;
        store.vy[i] = 0;
        store.vSize[i] = 0;
        store.vOp[i] = 0;
        store.vDepth[i] = 0;
        store.arcMag[i] = 0;
        store.arcElapsed[i] = ARC_DURATION;
        store.stagger[i] = 0;
        store.inFlight[i] = 0;
        store.anchored[i] = ta;
        continue;
      }

      // Direct 3D camera interaction (drag/wheel/pinch/autoRotate/coast) when not mid-flight
      if (directCameraMove && inUniverse && store.inFlight[i] === 0) {
        store.curX[i] = tx;
        store.curY[i] = ty;
        store.curSize[i] = ts;
        store.curDepth[i] = td;
        store.vx[i] = 0;
        store.vy[i] = 0;
        store.vSize[i] = 0;
        store.vDepth[i] = 0;
        store.anchored[i] = ta;
        continue;
      }

      const anchoredFlipped = store.anchored[i] !== ta;
      const curOp = store.curOp[i]!;

      // Invisible node appearing at a fresh anchor (outside route-flight): gentle rise near destination
      if (curOp < 0.02 && to > 0.02 && !inUniverse && ta === 1 && !isRouteWindow) {
        store.curX[i] = tx;
        store.curY[i] = ty + 6;
        store.curSize[i] = ts * 0.6;
        store.vx[i] = 0;
        store.vy[i] = 0;
        store.vSize[i] = 0;
        store.arcMag[i] = 0;
        store.arcElapsed[i] = ARC_DURATION;
        store.stagger[i] = 0;
        store.inFlight[i] = 1;
        store.anchored[i] = ta;
        continue;
      }

      const dx = tx - store.curX[i]!;
      const dy = ty - store.curY[i]!;
      const travelDist = Math.hypot(dx, dy);
      const shouldStartArc =
        !directCameraMove
        && (pendingRouteFlightRef.current || anchoredFlipped || (isRouteWindow && store.inFlight[i] === 0))
        && travelDist > 40
        && (curOp > 0.02 || to > 0.02);

      if (shouldStartArc) {
        let nx = -dy / travelDist;
        let ny = dx / travelDist;
        if (ny > 0.15) {
          nx = -nx;
          ny = -ny;
        }
        const variation = 0.78 + ((hash(store.ids[i]!) % 37) / 100);
        store.arcNx[i] = nx;
        store.arcNy[i] = ny;
        store.arcMag[i] = Math.min(44, travelDist * 0.085) * variation;
        store.arcElapsed[i] = 0;
        store.arcDuration[i] = ARC_DURATION;
        const depthNorm = inUniverse ? (maxDepth - td) / depthRange : (hash(store.ids[i]!) % 100) / 100;
        store.stagger[i] = MAX_STAGGER * Math.max(0, Math.min(1, depthNorm));
        store.inFlight[i] = 1;
      } else if (travelDist > 2 && store.inFlight[i] === 0 && !directCameraMove) {
        store.inFlight[i] = 1;
      }

      store.anchored[i] = ta;
    }

    pendingRouteFlightRef.current = false;
    targetsDirtyRef.current = false;
  };

  // Single Unified High-DPI Canvas Render Pass (Layers 1 → 4)
  const renderCanvas = (store: NodeStore, now: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const b = boundsRef.current;
    if (b.width <= 0 || b.height <= 0) return;

    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(b.width * ratio);
    const ph = Math.round(b.height * ratio);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, b.width, b.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const inUniverse = universeRef.current;
    const orbitAlpha = orbitAlphaRef.current.value;
    const currentTheme = themeRef.current;
    const isDark = currentTheme === 'dark';
    const reduced = reducedMotionRef.current;
    const selIdx = selectedIdxRef.current;
    const hovIdx = hoveredIdxRef.current;
    const cam = cameraRef.current;
    const sprites = getSpriteBank(currentTheme);
    const bmps = bitmapsRef.current;

    // ── Layer 1: 3D Spatial Dust (precomputed Float32Arrays, zero allocations!) ──
    if (inUniverse && orbitAlpha > 0.05) {
      const fit = computeFit(store, b.width, b.height);
      const cosY = Math.cos(cam.yaw);
      const sinY = Math.sin(cam.yaw);
      const cosP = Math.cos(cam.pitch);
      const sinP = Math.sin(cam.pitch);
      const originX = b.width * 0.5 + cam.x;
      const originY = b.height * 0.5 + cam.y;
      const fitZoom = fit * cam.zoom;
      const dustRgb = isDark ? '152,180,213' : '71,85,105';
      const maxA = (isDark ? 0.44 : 0.32) * orbitAlpha;
      const scaleA = (isDark ? 0.12 : 0.10) * orbitAlpha;

      for (let i = 0; i < DUST_COUNT; i++) {
        const wx = DUST_X[i]!;
        const wy = DUST_Y[i]!;
        const wz = DUST_Z[i]!;
        const rx = wx * cosY + wz * sinY;
        const rz0 = -wx * sinY + wz * cosY;
        const ry = wy * cosP - rz0 * sinP;
        const rz = wy * sinP + rz0 * cosP;
        const denom = 1600 - rz;
        const persp = 1600 / (denom > 500 ? denom : 500);
        const s = fitZoom * persp;
        const px = originX + rx * s;
        const py = originY + ry * s;
        if (px < 0 || py < 0 || px > b.width || py > b.height) continue;
        const a = Math.min(maxA, scaleA * persp);
        const r = persp * 0.45;
        ctx.fillStyle = `rgba(${dustRgb},${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(px, py, r > 0.35 ? r : 0.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // ── Layer 2: Curved Quadratic Bézier Constellation Arcs + Active Pulse Beads ──
    if (orbitAlpha > 0.01 && store.linkCount > 0) {
      const halfW = b.width * 0.5;
      const halfH = b.height * 0.5;
      const lightBoost = isDark ? 0 : 0.08;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      for (let k = 0; k < store.linkCount; k++) {
        const si = store.linkSrc[k]!;
        const di = store.linkDst[k]!;
        const ax = store.renderX[si]!;
        const ay = store.renderY[si]!;
        const bx = store.renderX[di]!;
        const by = store.renderY[di]!;
        const dx = bx - ax;
        const dy = by - ay;
        const dist = Math.hypot(dx, dy);
        if (dist < 2) continue;

        const active = si === selIdx || di === selIdx;
        const depthSum = store.renderDepth[si]! + store.renderDepth[di]!;
        const rawDepthA = 0.36 + depthSum / 4000;
        const depthAlpha = (rawDepthA < 0.16 ? 0.16 : rawDepthA > 0.58 ? 0.58 : rawDepthA) + lightBoost;
        const linkAlpha = (selIdx >= 0 ? (active ? 0.88 : 0.035) : depthAlpha) * orbitAlpha;
        if (linkAlpha < 0.01) continue;

        const mx = (ax + bx) * 0.5;
        const my = (ay + by) * 0.5;
        let px = -dy / dist;
        let py = dx / dist;
        const bend = dist * 0.1 < 34 ? dist * 0.1 : 34;
        const dPlus = (mx + px * bend - halfW) ** 2 + (my + py * bend - halfH) ** 2;
        const dMinus = (mx - px * bend - halfW) ** 2 + (my - py * bend - halfH) ** 2;
        if (dMinus > dPlus) {
          px = -px;
          py = -py;
        }
        const cx = mx + px * bend;
        const cy = my + py * bend;

        const kind = store.linkKind[k]!;
        let rgb: string;
        let pulseRgb: string;
        let lineW: number;
        if (isDark) {
          if (kind === 1) {
            rgb = '77,163,255';
            pulseRgb = '148,205,255';
            lineW = 1.25;
          } else if (kind === 2) {
            rgb = '242,184,75';
            pulseRgb = '252,217,138';
            lineW = 1.15;
          } else if (kind === 3) {
            rgb = '242,109,91';
            pulseRgb = '255,155,140';
            lineW = 1.2;
          } else {
            rgb = '124,138,158';
            pulseRgb = '186,204,226';
            lineW = 1.0;
          }
        } else {
          if (kind === 1) {
            rgb = '29,91,255';
            pulseRgb = '29,91,255';
            lineW = 1.3;
          } else if (kind === 2) {
            rgb = '5,138,83';
            pulseRgb = '5,138,83';
            lineW = 1.2;
          } else if (kind === 3) {
            rgb = '229,72,31';
            pulseRgb = '229,72,31';
            lineW = 1.25;
          } else {
            rgb = '100,116,139';
            pulseRgb = '51,65,85';
            lineW = 1.05;
          }
        }

        ctx.strokeStyle = `rgba(${rgb},${(linkAlpha > 1 ? 1 : linkAlpha).toFixed(3)})`;
        ctx.lineWidth = active ? lineW + 0.5 : lineW;
        if (store.linkTentative[k] === 1) ctx.setLineDash([3, 6]);
        else if (kind === 2) ctx.setLineDash([4, 6]);
        else ctx.setLineDash([]);

        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.quadraticCurveTo(cx, cy, bx, by);
        ctx.stroke();

        // Subtle tangent-aligned chevron on dependency links
        const dstSize = store.renderSize[di]!;
        const srcSize = store.renderSize[si]!;
        if (kind === 1 && linkAlpha > 0.08 && dist > (srcSize + dstSize) * 0.5 + 16) {
          const tRaw = 1 - (dstSize * 0.5 + 7) / dist;
          const tArrow = tRaw < 0.58 ? 0.58 : tRaw > 0.94 ? 0.94 : tRaw;
          const om = 1 - tArrow;
          const tipX = om * om * ax + 2 * om * tArrow * cx + tArrow * tArrow * bx;
          const tipY = om * om * ay + 2 * om * tArrow * cy + tArrow * tArrow * by;
          const tx = 2 * om * (cx - ax) + 2 * tArrow * (bx - cx);
          const ty = 2 * om * (cy - ay) + 2 * tArrow * (by - cy);
          const angle = Math.atan2(ty, tx);
          const arrowLen = active ? 7 : 5.8;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(tipX - Math.cos(angle - 0.44) * arrowLen, tipY - Math.sin(angle - 0.44) * arrowLen);
          ctx.lineTo(tipX, tipY);
          ctx.lineTo(tipX - Math.cos(angle + 0.44) * arrowLen, tipY - Math.sin(angle + 0.44) * arrowLen);
          ctx.stroke();
        }

        // Traveling light-pulse bead along active selected links
        if (active && !reduced && inUniverse && linkAlpha > 0.25) {
          const phase = (now * 0.00042 + ((k * 0.37) % 1)) % 1;
          const om = 1 - phase;
          const pxBead = om * om * ax + 2 * om * phase * cx + phase * phase * bx;
          const pyBead = om * om * ay + 2 * om * phase * cy + phase * phase * by;

          ctx.fillStyle = `rgba(${pulseRgb},${(0.26 * orbitAlpha).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(pxBead, pyBead, 5.2, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = `rgba(${pulseRgb},${(0.92 * orbitAlpha).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(pxBead, pyBead, 2.0, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = `rgba(255,255,255,${(0.9 * orbitAlpha).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(pxBead, pyBead, 0.85, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.setLineDash([]);
    }

    // ── Layer 3: Back-to-Front Depth-Sorted Planets (O(N) insertion sort on Int32Array!) ──
    const order = store.drawOrder;
    const depths = store.renderDepth;
    for (let i = 1; i < store.count; i++) {
      const idx = order[i]!;
      const d = idx === selIdx ? 1e6 : idx === hovIdx ? 9e5 : depths[idx]!;
      let j = i - 1;
      while (j >= 0) {
        const prevIdx = order[j]!;
        const pd = prevIdx === selIdx ? 1e6 : prevIdx === hovIdx ? 9e5 : depths[prevIdx]!;
        if (pd <= d) break;
        order[j + 1] = prevIdx;
        j--;
      }
      order[j + 1] = idx;
    }

    const reticleSelColors: [string, string, string] = isDark
      ? ['rgba(77,163,255,0.90)', 'rgba(61,220,151,0.88)', 'rgba(242,123,99,0.90)']
      : ['rgba(29,91,255,0.86)', 'rgba(5,138,83,0.84)', 'rgba(229,72,31,0.86)'];
    const reticleHoverColors: [string, string, string] = isDark
      ? ['rgba(124,192,255,0.62)', 'rgba(92,232,172,0.60)', 'rgba(248,150,126,0.62)']
      : ['rgba(29,91,255,0.52)', 'rgba(5,138,83,0.50)', 'rgba(229,72,31,0.52)'];
    const satHaloColors: [string, string, string] = isDark
      ? ['rgba(77,163,255,0.32)', 'rgba(61,220,151,0.30)', 'rgba(242,123,99,0.32)']
      : ['rgba(29,91,255,0.24)', 'rgba(5,138,83,0.22)', 'rgba(229,72,31,0.24)'];
    const satCoreColors: [string, string, string] = isDark
      ? ['#7CC0FF', '#5CE8AC', '#F8967E']
      : ['#1D5BFF', '#058A53', '#E5481F'];
    const satAngle = now * 0.00055;

    for (let k = 0; k < store.count; k++) {
      const i = order[k]!;
      const op = store.renderOp[i]!;
      if (op < 0.006) continue;
      const size = store.renderSize[i]!;
      if (size < 1) continue;
      const x = store.renderX[i]!;
      const y = store.renderY[i]!;
      const half = size * 0.5;

      // Coarse stage cull
      if (x + half * 2.5 < -24 || x - half * 2.5 > b.width + 24 || y + half * 2.5 < -24 || y - half * 2.5 > b.height + 24) {
        continue;
      }

      // True zero-drift scrollable-container clipping when settled on non-star pages
      const applyClip = !inUniverse && store.inFlight[i] === 0 && store.hasClip[i] === 1;
      if (applyClip) {
        const cw = store.clipW[i]!;
        const ch = store.clipH[i]!;
        if (cw <= 0 || ch <= 0) continue;
        ctx.save();
        ctx.beginPath();
        ctx.rect(store.clipX[i]!, store.clipY[i]!, cw, ch);
        ctx.clip();
      }

      ctx.globalAlpha = op;

      const isSel = inUniverse && i === selIdx;
      const isHov = inUniverse && i === hovIdx;
      const kind = store.kindCode[i]!;
      const showRing = inUniverse && store.hasRing[i] === 1 && size >= 24;

      if (sprites) {
        // 3a. Grounding drop shadow (tighter for small anchored chips, fuller in 3D star space)
        if (!inUniverse && size <= 30) {
          const shSize = size * 1.24;
          ctx.drawImage(sprites.shadowAnchored, x - shSize * 0.5 + size * 0.05, y - shSize * 0.5 + size * 0.1, shSize, shSize);
        } else {
          const shSize = size * 1.48;
          ctx.drawImage(sprites.shadow, x - shSize * 0.5 + size * 0.06, y - shSize * 0.5 + size * 0.13, shSize, shSize);
        }

        // 3b. Subtle atmospheric Fresnel aura for hovered / selected nodes
        if (isSel || isHov) {
          const auraSize = size * (isSel ? 1.85 : 1.62);
          ctx.drawImage(sprites.aura[kind]!, x - auraSize * 0.5, y - auraSize * 0.5, auraSize, auraSize);
        }

        // 3c. Back half of 2-pass Multi-Band Cassini ring (occluded behind sphere!)
        if (showRing) {
          const ringSize = size * RING_DRAW_SCALE;
          ctx.drawImage(sprites.ringBack, x - ringSize * 0.5, y - ringSize * 0.5, ringSize, ringSize);
        }

        // 3d. 224x224 Fresnel-shaded GPU ImageBitmap sphere (exact 1:1 limb alignment)
        const bmp = bmps.get(store.materialKeys[i]!);
        if (bmp) {
          const drawSize = size * BITMAP_LIMB_SCALE;
          ctx.drawImage(bmp, x - drawSize * 0.5, y - drawSize * 0.5, drawSize, drawSize);
        } else {
          ctx.drawImage(sprites.fallback[kind]!, x - half, y - half, size, size);
        }

        // 3e. Front half of 2-pass Multi-Band Cassini ring (sweeps cleanly in front of sphere!)
        if (showRing) {
          const ringSize = size * RING_DRAW_SCALE;
          ctx.drawImage(sprites.ringFront, x - ringSize * 0.5, y - ringSize * 0.5, ringSize, ringSize);
        }
      }

      // 3f. Horology Dial Reticle (semantic accent per entity kind: project / requirement / bug)
      if (isSel || isHov) {
        const rRing = half + (isSel ? 7.5 : 5.5);
        ctx.strokeStyle = isSel ? reticleSelColors[kind]! : reticleHoverColors[kind]!;
        ctx.lineWidth = isSel ? 1.15 : 0.9;
        ctx.beginPath();
        ctx.arc(x, y, rRing, 0, Math.PI * 2);
        ctx.stroke();

        // 4 Swiss horology cardinal ticks (N / E / S / W)
        const tickLen = isSel ? 4.0 : 3.0;
        const innerTick = rRing - 1.5;
        const outerTick = rRing + tickLen;
        ctx.beginPath();
        ctx.moveTo(x, y - innerTick);
        ctx.lineTo(x, y - outerTick);
        ctx.moveTo(x, y + innerTick);
        ctx.lineTo(x, y + outerTick);
        ctx.moveTo(x - innerTick, y);
        ctx.lineTo(x - outerTick, y);
        ctx.moveTo(x + innerTick, y);
        ctx.lineTo(x + outerTick, y);
        ctx.stroke();

        // Smoothly orbiting micro-satellite dot on selected planet
        if (isSel) {
          const sx = x + Math.cos(satAngle) * rRing;
          const sy = y + Math.sin(satAngle) * rRing;
          ctx.fillStyle = satHaloColors[kind]!;
          ctx.beginPath();
          ctx.arc(sx, sy, 4.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = satCoreColors[kind]!;
          ctx.beginPath();
          ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#FFFFFF';
          ctx.beginPath();
          ctx.arc(sx, sy, 0.9, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (applyClip) {
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;

    // ── Layer 4: Crisp Retina Canvas Pill Labels (Real ctx.measureText + Exact Exclusion Zones) ──
    if (inUniverse && orbitAlpha > 0.25 && (selIdx >= 0 || hovIdx >= 0)) {
      const getLabelMetrics = (idx: number, isHero: boolean): LabelMetrics => {
        const node = store.nodes[idx]!;
        const cacheKey = `${localeRef.current}:${node.id}:${isHero ? '1' : '0'}`;
        let cached = labelCacheRef.current.get(cacheKey);
        if (cached) return cached;

        const maxTextW = isHero ? 204 : 150;
        ctx.font = TITLE_FONT;
        const t = truncateText(ctx, node.title, maxTextW);

        const hasSub = node.kind !== 'project' || Boolean(node.project?.itemOpen) || node.title !== node.subtitle;
        const rawSub = hasSub
          ? (node.kind === 'project' && node.project?.itemOpen
              ? pickRef.current(
                  `${node.project.itemOpen} open`,
                  `${node.project.itemOpen} 项在办`,
                )
              : node.subtitle)
          : '';
        let subText = '';
        let subW = 0;
        if (rawSub) {
          ctx.font = SUB_FONT;
          const s = truncateText(ctx, rawSub, maxTextW);
          subText = s.text;
          subW = s.width;
        }
        const padX = 10;
        const pillW = Math.ceil(Math.max(t.width, subW) + padX * 2);
        const pillH = subText ? 39 : 25;
        cached = { title: t.text, sub: subText, pillW, pillH };
        labelCacheRef.current.set(cacheKey, cached);
        return cached;
      };

      const placedRects: RectBox[] = [];
      // UI overlay exclusion rects
      const headingRect: RectBox = { x: 0, y: 0, w: 340, h: 315 };
      const indexRect: RectBox = { x: b.width - 395, y: 0, w: 395, h: 150 };
      const bottomControlsRect: RectBox = { x: 0, y: b.height - 82, w: b.width, h: 82 };
      const inspectorRect: RectBox | null =
        selIdx >= 0 ? { x: b.width * 0.5 - 275, y: b.height - 205, w: 550, h: 205 } : null;

      // Reserve visible active planet spheres so neighbor pills NEVER land on/behind any planet!
      const sphereExclusions: RectBox[] = [];
      const neighMask = neighborMaskRef.current;
      if (selIdx >= 0) {
        for (let i = 0; i < store.count; i++) {
          if (neighMask[i] !== 1) continue;
          if (store.renderOp[i]! < 0.3) continue;
          const pad = i === selIdx ? 15 : 5;
          const rad = store.renderSize[i]! * 0.5 + pad;
          sphereExclusions.push({
            x: store.renderX[i]! - rad,
            y: store.renderY[i]! - rad,
            w: rad * 2,
            h: rad * 2,
          });
        }
      }

      const drawPill = (idx: number, rect: RectBox, metrics: LabelMetrics, isHero: boolean) => {
        ctx.save();
        ctx.globalAlpha = orbitAlpha;

        // Subtle crisp shadow
        ctx.fillStyle = isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(15, 23, 42, 0.10)';
        drawRoundedRectPath(ctx, rect.x, rect.y + 2, rect.w, rect.h, 6);
        ctx.fill();

        // Frosted horology pill surface
        ctx.fillStyle = isDark ? 'rgba(22, 24, 26, 0.90)' : 'rgba(255, 255, 255, 0.94)';
        drawRoundedRectPath(ctx, rect.x, rect.y, rect.w, rect.h, 6);
        ctx.fill();

        // Crisp 1px hairline border (semantic kind tint on hero hover/selected pill)
        const pillKind = store.kindCode[idx]!;
        ctx.strokeStyle = isHero
          ? reticleHoverColors[pillKind]!
          : (isDark ? 'rgba(240, 242, 245, 0.16)' : 'rgba(15, 23, 42, 0.14)');
        ctx.lineWidth = isHero ? 1.15 : 1;
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.font = TITLE_FONT;
        ctx.fillStyle = isDark ? '#F0F2F5' : '#0F172A';
        ctx.fillText(metrics.title, rect.x + rect.w * 0.5, rect.y + (metrics.sub ? 5 : 6));

        if (metrics.sub) {
          ctx.font = SUB_FONT;
          ctx.fillStyle = isDark ? '#9AA3AE' : '#475569';
          ctx.fillText(metrics.sub, rect.x + rect.w * 0.5, rect.y + 22);
        }
        ctx.restore();
      };

      const computeLabelBox = (idx: number, metrics: LabelMetrics, preferAbove: boolean): RectBox => {
        const px = store.renderX[idx]!;
        const py = store.renderY[idx]!;
        const rad = store.renderSize[idx]! * 0.5;
        const margin = idx === selIdx ? 12 : 9;
        const clampedX = Math.max(10, Math.min(b.width - 10 - metrics.pillW, px - metrics.pillW * 0.5));
        const y = preferAbove ? py - rad - margin - metrics.pillH : py + rad + margin;
        return { x: clampedX, y, w: metrics.pillW, h: metrics.pillH };
      };

      const hasCollision = (box: RectBox, ownSphereSkipIdx: number): boolean => {
        if (box.y < 10 || box.y + box.h > b.height - 10) return true;
        if (rectsOverlap(box, headingRect)) return true;
        if (rectsOverlap(box, indexRect)) return true;
        if (rectsOverlap(box, bottomControlsRect)) return true;
        if (inspectorRect && rectsOverlap(box, inspectorRect, 4)) return true;
        for (let p = 0; p < placedRects.length; p++) {
          if (rectsOverlap(box, placedRects[p]!, 8)) return true;
        }
        // Check against all active planet spheres (except own sphere if barely touching gap)
        let sIdx = 0;
        for (let i = 0; i < store.count; i++) {
          if (neighMask[i] !== 1 || store.renderOp[i]! < 0.3) continue;
          const sBox = sphereExclusions[sIdx++]!;
          if (i !== ownSphereSkipIdx && rectsOverlap(box, sBox, 2)) return true;
        }
        return false;
      };

      const pillsToDraw: { idx: number; rect: RectBox; metrics: LabelMetrics; isHero: boolean }[] = [];

      // 1. Place selected node label first (always shown if on screen; tries below then above)
      if (selIdx >= 0 && store.renderOp[selIdx]! > 0.3) {
        const metrics = getLabelMetrics(selIdx, true);
        const nearBottom = store.renderY[selIdx]! > b.height - 220;
        const primary = computeLabelBox(selIdx, metrics, nearBottom);
        const alt = computeLabelBox(selIdx, metrics, !nearBottom);
        const primaryBad =
          primary.y < 10
          || primary.y + primary.h > b.height - 10
          || (inspectorRect !== null && rectsOverlap(primary, inspectorRect, 4));
        const chosen = primaryBad && alt.y >= 10 && alt.y + alt.h <= b.height - 10 ? alt : primary;
        placedRects.push(chosen);
        pillsToDraw.push({ idx: selIdx, rect: chosen, metrics, isHero: true });
      }

      // 2. Place up to MAX_NEIGHBOR_LABELS clean non-colliding neighbor pills
      if (selIdx >= 0) {
        const candidates: number[] = [];
        for (let i = 0; i < store.count; i++) {
          if (i === selIdx || i === hovIdx || neighMask[i] !== 1) continue;
          if (store.renderOp[i]! < 0.3) continue;
          candidates.push(i);
        }
        candidates.sort((a, c) => (store.itemOpen[c]! - store.itemOpen[a]!) || (store.renderDepth[c]! - store.renderDepth[a]!));

        let placedNeighbors = 0;
        for (let ci = 0; ci < candidates.length && placedNeighbors < MAX_NEIGHBOR_LABELS; ci++) {
          const idx = candidates[ci]!;
          const metrics = getLabelMetrics(idx, false);
          const preferAbove = store.renderY[idx]! > b.height - 190;
          const box1 = computeLabelBox(idx, metrics, preferAbove);
          if (!hasCollision(box1, idx)) {
            placedRects.push(box1);
            pillsToDraw.push({ idx, rect: box1, metrics, isHero: false });
            placedNeighbors++;
            continue;
          }
          const box2 = computeLabelBox(idx, metrics, !preferAbove);
          if (!hasCollision(box2, idx)) {
            placedRects.push(box2);
            pillsToDraw.push({ idx, rect: box2, metrics, isHero: false });
            placedNeighbors++;
          }
        }
      }

      // 3. Draw neighbor pills first, selected pill above them, hovered pill ALWAYS on very top
      for (let p = pillsToDraw.length - 1; p >= 0; p--) {
        const item = pillsToDraw[p]!;
        if (item.idx === hovIdx) continue;
        drawPill(item.idx, item.rect, item.metrics, item.isHero);
      }

      if (hovIdx >= 0 && store.renderOp[hovIdx]! > 0.3) {
        const metrics = getLabelMetrics(hovIdx, true);
        const preferAbove = store.renderY[hovIdx]! > b.height - 150;
        let box = computeLabelBox(hovIdx, metrics, preferAbove);
        if (box.y < 10) box = computeLabelBox(hovIdx, metrics, false);
        drawPill(hovIdx, box, metrics, true);
      }
    }

    clearedRef.current = false;
  };

  // Unified Single-RAF 120FPS Engine Tick
  tickRef.current = (now: number) => {
    rafIdRef.current = 0;

    if (!visibleRef.current) {
      const canvas = canvasRef.current;
      if (canvas && !clearedRef.current) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
        }
        clearedRef.current = true;
      }
      orbitAlphaRef.current = { value: 0, velocity: 0 };
      return;
    }

    const store = storeRef.current;
    if (!store) return;

    const rawDt = lastTickRef.current ? (now - lastTickRef.current) / 1000 : 1 / 60;
    const dt = rawDt > 0.05 ? 0.05 : rawDt < 0.001 ? 0.001 : rawDt;
    lastTickRef.current = now;

    // 1. Coalesced DOM measurement phase (only when dirty, strictly before any writes)
    if (measurementDirtyRef.current) {
      runCoalescedMeasurement();
    }

    // 2. Advance camera (spring target / inertia coast / autoRotate)
    let cameraMoved = cameraDirtyRef.current;
    cameraDirtyRef.current = false;
    const cam = cameraRef.current;
    const reduced = reducedMotionRef.current;
    const inUniverse = universeRef.current;
    let cameraActive = false;

    if (cameraTargetRef.current && inUniverse) {
      const target = cameraTargetRef.current;
      if (reduced) {
        cam.x = target.x;
        cam.y = target.y;
        cam.zoom = target.zoom;
        cam.yaw = target.yaw;
        cam.pitch = target.pitch;
        cameraTargetRef.current = null;
        cameraVelRef.current = { x: 0, y: 0, zoom: 0, yaw: 0, pitch: 0 };
        cameraMoved = true;
      } else {
        const vel = cameraVelRef.current;
        [cam.x, vel.x] = stepSpring(cam.x, vel.x, target.x, CAMERA_OMEGA, dt);
        [cam.y, vel.y] = stepSpring(cam.y, vel.y, target.y, CAMERA_OMEGA, dt);
        [cam.zoom, vel.zoom] = stepSpring(cam.zoom, vel.zoom, target.zoom, CAMERA_OMEGA, dt);
        [cam.yaw, vel.yaw] = stepSpring(cam.yaw, vel.yaw, target.yaw, CAMERA_OMEGA, dt);
        [cam.pitch, vel.pitch] = stepSpring(cam.pitch, vel.pitch, target.pitch, CAMERA_OMEGA, dt);
        cameraMoved = true;
        if (
          Math.abs(cam.x - target.x) < 0.2
          && Math.abs(cam.y - target.y) < 0.2
          && Math.abs(cam.zoom - target.zoom) < 0.001
          && Math.abs(cam.yaw - target.yaw) < 0.0005
          && Math.abs(cam.pitch - target.pitch) < 0.0005
        ) {
          cam.x = target.x;
          cam.y = target.y;
          cam.zoom = target.zoom;
          cam.yaw = target.yaw;
          cam.pitch = target.pitch;
          cameraTargetRef.current = null;
          cameraVelRef.current = { x: 0, y: 0, zoom: 0, yaw: 0, pitch: 0 };
        } else {
          cameraActive = true;
        }
      }
    }

    const iv = inertiaVelRef.current;
    if (inUniverse && !reduced && (Math.abs(iv.yaw) > 0.004 || Math.abs(iv.pitch) > 0.004)) {
      cam.yaw += iv.yaw * dt;
      cam.pitch = Math.max(-1.45, Math.min(1.45, cam.pitch + iv.pitch * dt));
      const decay = Math.exp(-dt * 6.8);
      iv.yaw *= decay;
      iv.pitch *= decay;
      cameraMoved = true;
      cameraActive = true;
    } else if (iv.yaw !== 0 || iv.pitch !== 0) {
      iv.yaw = 0;
      iv.pitch = 0;
    }

    const shouldAutoRotate =
      inUniverse
      && autoRotateRef.current
      && selectedIdxRef.current < 0
      && !reduced
      && !document.hidden
      && pointersRef.current.size === 0
      && !cameraTargetRef.current;
    if (shouldAutoRotate && now - routeStartedAtRef.current > 1100) {
      cam.yaw += dt * 0.025;
      cameraMoved = true;
    }

    if (cameraMoved) {
      targetsDirtyRef.current = true;
      if (root.current) {
        root.current.dataset.cameraYaw = String(cam.yaw);
        root.current.dataset.cameraPitch = String(cam.pitch);
        root.current.dataset.cameraZoom = String(cam.zoom);
      }
    }

    // 3. Recompute targets if measurement, camera, or props changed
    if (targetsDirtyRef.current) {
      recomputeTargets(store, now, cameraMoved && !pendingRouteFlightRef.current);
    }

    // 4. Advance critically-damped springs for orbital alpha & all nodes
    const orbitTarget = inUniverse ? 1 : 0;
    let orbitMoving = false;
    if (reduced) {
      orbitAlphaRef.current = { value: orbitTarget, velocity: 0 };
    } else if (Math.abs(orbitAlphaRef.current.value - orbitTarget) > 0.004 || Math.abs(orbitAlphaRef.current.velocity) > 0.01) {
      const [nv, nvel] = stepSpring(orbitAlphaRef.current.value, orbitAlphaRef.current.velocity, orbitTarget, inUniverse ? 7.5 : 14.0, dt);
      orbitAlphaRef.current = { value: nv < 0 ? 0 : nv > 1 ? 1 : nv, velocity: nvel };
      orbitMoving = true;
    } else {
      orbitAlphaRef.current = { value: orbitTarget, velocity: 0 };
    }

    let anySpringActive = false;
    for (let i = 0; i < store.count; i++) {
      const cx = store.curX[i]!;
      const cy = store.curY[i]!;
      const cs = store.curSize[i]!;
      const co = store.curOp[i]!;
      const cd = store.curDepth[i]!;
      const tx = store.tgtX[i]!;
      const ty = store.tgtY[i]!;
      const ts = store.tgtSize[i]!;
      const to = store.tgtOp[i]!;
      const td = store.tgtDepth[i]!;

      const isActiveNode = inUniverse || co > 0.004 || to > 0.004;
      if (!reduced && isActiveNode) {
        const stag = store.stagger[i]!;
        if (stag > 0) {
          store.stagger[i] = stag > dt ? stag - dt : 0;
          anySpringActive = true;
        } else {
          const flying = store.inFlight[i] === 1;
          const posOmega = flying ? FLIGHT_OMEGA : 14.0;
          const opOmega = inUniverse && !flying ? SELECT_OPACITY_OMEGA : OPACITY_OMEGA;
          const needsPos =
            Math.abs(cx - tx) > 0.12
            || Math.abs(cy - ty) > 0.12
            || Math.abs(store.vx[i]!) > 0.05
            || Math.abs(store.vy[i]!) > 0.05;
          const needsSize = Math.abs(cs - ts) > 0.08 || Math.abs(store.vSize[i]!) > 0.05;
          const needsOp = Math.abs(co - to) > 0.004 || Math.abs(store.vOp[i]!) > 0.01;
          const needsDepth = Math.abs(cd - td) > 0.5 || Math.abs(store.vDepth[i]!) > 0.2;
          const needsArc = store.arcMag[i]! > 0.1 && store.arcElapsed[i]! < store.arcDuration[i]!;

          if (needsPos) {
            const [nx, nvx] = stepSpring(cx, store.vx[i]!, tx, posOmega, dt);
            const [ny, nvy] = stepSpring(cy, store.vy[i]!, ty, posOmega, dt);
            store.curX[i] = nx;
            store.vx[i] = nvx;
            store.curY[i] = ny;
            store.vy[i] = nvy;
          } else {
            store.curX[i] = tx;
            store.curY[i] = ty;
            store.vx[i] = 0;
            store.vy[i] = 0;
          }

          if (needsSize) {
            const [ns, nvs] = stepSpring(cs, store.vSize[i]!, ts, SIZE_OMEGA, dt);
            store.curSize[i] = ns;
            store.vSize[i] = nvs;
          } else {
            store.curSize[i] = ts;
            store.vSize[i] = 0;
          }

          if (needsOp) {
            const [no, nvo] = stepSpring(co, store.vOp[i]!, to, opOmega, dt);
            store.curOp[i] = no < 0 ? 0 : no > 1 ? 1 : no;
            store.vOp[i] = nvo;
          } else {
            store.curOp[i] = to;
            store.vOp[i] = 0;
          }

          if (needsDepth) {
            const [nd, nvd] = stepSpring(cd, store.vDepth[i]!, td, FLIGHT_OMEGA, dt);
            store.curDepth[i] = nd;
            store.vDepth[i] = nvd;
          } else {
            store.curDepth[i] = td;
            store.vDepth[i] = 0;
          }

          if (needsArc) {
            const nextE = store.arcElapsed[i]! + dt;
            const dur = store.arcDuration[i]!;
            store.arcElapsed[i] = nextE < dur ? nextE : dur;
          } else if (store.arcMag[i]! > 0) {
            store.arcMag[i] = 0;
            store.arcElapsed[i] = store.arcDuration[i]!;
          }

          if (needsPos || needsSize || needsOp || needsDepth || needsArc) {
            anySpringActive = true;
          } else {
            store.inFlight[i] = 0;
          }
        }
      } else if (!isActiveNode) {
        store.curX[i] = tx;
        store.curY[i] = ty;
        store.curSize[i] = ts;
        store.curOp[i] = to;
        store.curDepth[i] = td;
        store.vx[i] = 0;
        store.vy[i] = 0;
        store.vSize[i] = 0;
        store.vOp[i] = 0;
        store.vDepth[i] = 0;
        store.arcMag[i] = 0;
        store.stagger[i] = 0;
        store.inFlight[i] = 0;
      }

      // Compute final visual coords with smooth C1 sin²(π·p) flight loft
      let rx = store.curX[i]!;
      let ry = store.curY[i]!;
      const arcMag = store.arcMag[i]!;
      const arcEl = store.arcElapsed[i]!;
      const arcDur = store.arcDuration[i]!;
      if (arcMag > 0.1 && arcEl < arcDur) {
        const s = Math.sin(Math.PI * (arcEl / arcDur));
        const loft = s * s * arcMag;
        rx += store.arcNx[i]! * loft;
        ry += store.arcNy[i]! * loft;
      }
      store.renderX[i] = rx;
      store.renderY[i] = ry;
      store.renderSize[i] = store.curSize[i]!;
      store.renderDepth[i] = store.curDepth[i]!;
      store.renderOp[i] = store.curOp[i]!;
    }

    // 5. Render all 4 layers onto the single high-DPI GPU canvas
    renderCanvas(store, now);

    // 6. 0% CPU Hibernation: stop RAF immediately once settled & idle
    const needsPulseLoop = inUniverse && selectedIdxRef.current >= 0 && !reduced && !document.hidden;
    const needsAutoRotateLoop = shouldAutoRotate;
    if (
      anySpringActive
      || cameraActive
      || orbitMoving
      || needsPulseLoop
      || needsAutoRotateLoop
      || measurementDirtyRef.current
    ) {
      rafIdRef.current = requestAnimationFrame((t) => tickRef.current(t));
    }
  };

  // Reverse-depth O(N) Canvas hit-testing (topmost visible sphere wins)
  const hitTest = (clientX: number, clientY: number): number => {
    const store = storeRef.current;
    if (!store || !universeRef.current) return -1;
    const b = boundsRef.current;
    const mx = clientX - b.left;
    const my = clientY - b.top;
    const order = store.drawOrder;
    for (let k = store.count - 1; k >= 0; k--) {
      const i = order[k]!;
      if (store.renderOp[i]! <= 0.3) continue;
      const dx = mx - store.renderX[i]!;
      const dy = my - store.renderY[i]!;
      const hr = store.renderSize[i]! * 0.5 + 4;
      if (dx * dx + dy * dy <= hr * hr) return i;
    }
    return -1;
  };

  // Clear hover on route / view change
  useEffect(() => {
    hoveredIdxRef.current = -1;
    if (canvasRef.current) canvasRef.current.style.cursor = universe ? 'grab' : '';
    ensureTick();
  }, [universe, routeKey]);

  // Listen to prefers-reduced-motion & tab visibility (0% CPU when hidden)
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMotionChange = () => {
      setReducedMotion(media.matches);
      if (media.matches) {
        inertiaVelRef.current = { yaw: 0, pitch: 0 };
        cameraTargetRef.current = null;
      }
      targetsDirtyRef.current = true;
      ensureTick();
    };
    const onVisibility = () => {
      if (document.hidden) stopTick();
      else ensureTick();
    };
    media.addEventListener('change', onMotionChange);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      media.removeEventListener('change', onMotionChange);
      document.removeEventListener('visibilitychange', onVisibility);
      stopTick();
    };
  }, []);

  // Re-trigger unified tick when discrete visual props or decoded ImageBitmaps update
  useEffect(() => {
    if (!visible) {
      inertiaVelRef.current = { yaw: 0, pitch: 0 };
      cameraTargetRef.current = null;
    }
    targetsDirtyRef.current = true;
    ensureTick();
  }, [graph, layout, selectedId, autoRotate, theme, visible, reducedMotion, bitmaps]);

  // Coalesced DOM observers & capture-phase scroll listener
  useLayoutEffect(() => {
    inertiaVelRef.current = { yaw: 0, pitch: 0 };
    cameraTargetRef.current = null;
    scrollSnapRef.current = false;
    pendingRouteFlightRef.current = true;
    routeStartedAtRef.current = performance.now();
    measurementDirtyRef.current = true;
    targetsDirtyRef.current = true;

    const element = root.current;
    if (element) {
      element.dataset.cameraYaw = String(cameraRef.current.yaw);
      element.dataset.cameraPitch = String(cameraRef.current.pitch);
      element.dataset.cameraZoom = String(cameraRef.current.zoom);
    }

    const scheduleMeasure = (snap: boolean) => {
      measurementDirtyRef.current = true;
      if (snap) scrollSnapRef.current = true;
      ensureTick();
    };

    const observer = new ResizeObserver(() => scheduleMeasure(false));
    if (element) observer.observe(element);
    const surface = document.querySelector('.route-surface');
    if (surface) observer.observe(surface);

    const mutation = new MutationObserver(() => scheduleMeasure(false));
    if (surface) {
      mutation.observe(surface, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden', 'open', 'class'],
      });
    }

    const onScroll = () => {
      const snap = performance.now() - routeStartedAtRef.current > 950;
      scheduleMeasure(snap);
    };
    surface?.addEventListener('scroll', onScroll, { passive: true, capture: true });

    ensureTick();

    return () => {
      observer.disconnect();
      mutation.disconnect();
      surface?.removeEventListener('scroll', onScroll, true);
    };
  }, [routeKey, visible, universe]);

  // Smooth spring camera glide for zoom / reset buttons
  useEffect(() => {
    if (!zoomRequest.serial) return;
    inertiaVelRef.current = { yaw: 0, pitch: 0 };
    const base = cameraTargetRef.current ?? cameraRef.current;
    if (zoomRequest.action === 'reset') {
      overridesRef.current.clear();
      cameraTargetRef.current = { ...base, x: 0, y: 0, zoom: defaultZoom() };
      targetsDirtyRef.current = true;
    } else {
      const factor = zoomRequest.action === 'in' ? 1.2 : 1 / 1.2;
      cameraTargetRef.current = { ...base, zoom: Math.min(4, Math.max(0.4, base.zoom * factor)) };
    }
    ensureTick();
  }, [zoomRequest]);

  // Smooth spring camera glide for spatial search focus
  useEffect(() => {
    if (!universeRef.current || !focusRequest.serial) return;
    const store = storeRef.current;
    if (!store) return;
    const idx = store.idToIndex.get(focusRequest.id);
    if (idx === undefined) return;
    const ov = overridesRef.current.get(focusRequest.id);
    const point: Vector3 = ov ?? { x: store.worldX[idx]!, y: store.worldY[idx]!, z: store.worldZ[idx]! };
    const b = boundsRef.current;
    const fit = computeFit(store, b.width, b.height);
    const cam = cameraRef.current;
    const p = project3D(point, cam, b.width, b.height, fit);
    inertiaVelRef.current = { yaw: 0, pitch: 0 };
    cameraTargetRef.current = {
      ...cam,
      x: cam.x + b.width / 2 - p.x,
      y: cam.y + b.height / 2 - p.y,
    };
    ensureTick();
  }, [focusRequest]);

  // Wheel zoom directly into cameraRef (zero React re-renders)
  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!universeRef.current) return;
      event.preventDefault();
      cameraTargetRef.current = null;
      inertiaVelRef.current = { yaw: 0, pitch: 0 };
      const b = boundsRef.current;
      const px = event.clientX - b.left - b.width / 2;
      const py = event.clientY - b.top - b.height / 2;
      const c = cameraRef.current;
      const nextZoom = Math.max(0.4, Math.min(4, c.zoom * Math.exp(-event.deltaY * 0.0015)));
      c.x = px - ((px - c.x) * nextZoom) / c.zoom;
      c.y = py - ((py - c.y) * nextZoom) / c.zoom;
      c.zoom = nextZoom;
      cameraDirtyRef.current = true;
      ensureTick();
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  const pointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!universeRef.current || (event.button !== 0 && event.button !== 2)) return;
    cameraTargetRef.current = null;
    inertiaVelRef.current = { yaw: 0, pitch: 0 };
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      pinchRef.current = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      pinchCenterRef.current = { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 };
      dragRef.current = null;
    } else {
      const hitIdx = hitTest(event.clientX, event.clientY);
      dragRef.current = {
        idx: hitIdx,
        x: event.clientX,
        y: event.clientY,
        moved: false,
        pan: event.shiftKey || event.button === 2,
      };
    }
  };

  const pointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!universeRef.current) return;

    // Hover hit-testing when no pointer button is held (ZERO React setState!)
    if (!pointersRef.current.has(event.pointerId)) {
      const hitIdx = hitTest(event.clientX, event.clientY);
      if (canvasRef.current) {
        canvasRef.current.style.cursor = hitIdx >= 0 ? 'pointer' : 'grab';
      }
      if (hoveredIdxRef.current !== hitIdx) {
        hoveredIdxRef.current = hitIdx;
        ensureTick();
      }
      return;
    }

    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      const distance = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      const factor = distance / (pinchRef.current || distance);
      const center = { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 };
      const dx = center.x - (pinchCenterRef.current?.x ?? center.x);
      const dy = center.y - (pinchCenterRef.current?.y ?? center.y);
      pinchRef.current = distance;
      pinchCenterRef.current = center;
      const c = cameraRef.current;
      c.x += dx;
      c.y += dy;
      c.zoom = Math.max(0.4, Math.min(4, c.zoom * factor));
      cameraDirtyRef.current = true;
      ignoredUntilRef.current = Date.now() + 400;
      ensureTick();
      return;
    }

    const d = dragRef.current;
    if (!d) return;
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    d.x = event.clientX;
    d.y = event.clientY;
    if (canvasRef.current) canvasRef.current.style.cursor = 'grabbing';

    const store = storeRef.current;
    if (d.idx >= 0 && store) {
      draggedIdxRef.current = d.idx;
      const id = store.ids[d.idx]!;
      const previous = overridesRef.current.get(id) ?? {
        x: store.worldX[d.idx]!,
        y: store.worldY[d.idx]!,
        z: store.worldZ[d.idx]!,
      };
      const b = boundsRef.current;
      const fit = computeFit(store, b.width, b.height);
      const cam = cameraRef.current;
      const projection = project3D(previous, cam, b.width, b.height, fit);
      const delta = inverseRotation({ x: dx / projection.scale, y: dy / projection.scale, z: 0 }, cam.yaw, cam.pitch);
      overridesRef.current.set(id, {
        x: previous.x + delta.x,
        y: previous.y + delta.y,
        z: previous.z + delta.z,
      });
      targetsDirtyRef.current = true;
      ensureTick();
    } else if (d.pan) {
      cameraRef.current.x += dx;
      cameraRef.current.y += dy;
      cameraDirtyRef.current = true;
      ensureTick();
    } else {
      const c = cameraRef.current;
      const dYaw = dx * 0.0045;
      const dPitch = dy * 0.0045;
      c.yaw += dYaw;
      c.pitch = Math.max(-1.45, Math.min(1.45, c.pitch + dPitch));
      inertiaVelRef.current.yaw = inertiaVelRef.current.yaw * 0.45 + dYaw * 60 * 0.55;
      inertiaVelRef.current.pitch = inertiaVelRef.current.pitch * 0.45 + dPitch * 60 * 0.55;
      cameraDirtyRef.current = true;
      ensureTick();
    }
  };

  const pointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    pointersRef.current.delete(event.pointerId);
    const d = dragRef.current;
    draggedIdxRef.current = -1;
    if (d?.moved) ignoredUntilRef.current = Date.now() + 350;
    if (d?.moved && d.idx < 0 && !d.pan && !reducedMotionRef.current) {
      ensureTick();
    } else {
      inertiaVelRef.current = { yaw: 0, pitch: 0 };
    }
    dragRef.current = null;
    pinchRef.current = null;
    pinchCenterRef.current = null;
    if (canvasRef.current && universeRef.current) {
      const hitIdx = hitTest(event.clientX, event.clientY);
      canvasRef.current.style.cursor = hitIdx >= 0 ? 'pointer' : 'grab';
    }
  };

  const pointerLeave = () => {
    if (pointersRef.current.size === 0 && hoveredIdxRef.current !== -1) {
      hoveredIdxRef.current = -1;
      ensureTick();
    }
  };

  const handleClick = (event: ReactPointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement>) => {
    if (!universeRef.current || Date.now() <= ignoredUntilRef.current) return;
    const store = storeRef.current;
    if (!store) return;
    const hitIdx = hitTest(event.clientX, event.clientY);
    onSelectRef.current(hitIdx >= 0 ? store.ids[hitIdx]! : null);
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    if (!universeRef.current || Date.now() <= ignoredUntilRef.current) return;
    const store = storeRef.current;
    if (!store) return;
    const hitIdx = hitTest(event.clientX, event.clientY);
    if (hitIdx >= 0) onOpenRef.current(store.ids[hitIdx]!);
  };

  return (
    <div
      ref={root}
      className={`universe-scene${universe ? ' universe-scene-live' : ''}`}
      hidden={!visible}
      aria-label={t('universe.aria')}
      tabIndex={universe ? 0 : -1}
      onContextMenu={(e) => {
        if (universeRef.current) e.preventDefault();
      }}
      onKeyDown={(e) => {
        if (!universeRef.current) return;
        if (e.key === 'Enter' && selectedIdRef.current) {
          e.preventDefault();
          onOpenRef.current(selectedIdRef.current);
          return;
        }
        if (e.key === 'Escape' && selectedIdRef.current) {
          onSelectRef.current(null);
          return;
        }
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        cameraTargetRef.current = null;
        inertiaVelRef.current = { yaw: 0, pitch: 0 };
        const dx = e.key === 'ArrowLeft' ? -0.1 : e.key === 'ArrowRight' ? 0.1 : 0;
        const dy = e.key === 'ArrowUp' ? -0.1 : e.key === 'ArrowDown' ? 0.1 : 0;
        const c = cameraRef.current;
        if (e.shiftKey) {
          c.x += dx * 300;
          c.y += dy * 300;
        } else {
          c.yaw += dx;
          c.pitch = Math.max(-1.45, Math.min(1.45, c.pitch + dy));
        }
        cameraDirtyRef.current = true;
        ensureTick();
      }}
    >
      <canvas
        ref={canvasRef}
        className="universe-canvas"
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
        onPointerLeave={pointerLeave}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
      />
    </div>
  );
}
