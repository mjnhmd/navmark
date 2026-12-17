import { useEffect, useState } from 'react';
import { hash, type SpaceNode } from './model';
import { PLANET_PRESETS } from './planetMaterial';

const PLANET_RENDER_RESOLUTION = 224;

export type PlanetBitmap = ImageBitmap | HTMLImageElement;

type OutputFormat = 'bitmap' | 'blob';

interface WorkerMessage {
  key: string;
  format?: OutputFormat;
  bitmap?: ImageBitmap;
  blob?: Blob;
  error?: string;
}

// Module-level caches so remounts and route transitions reuse rendered textures with 0ms latency.
const cachedUrls = new Map<string, string>();
const cachedBitmaps = new Map<string, PlanetBitmap>();
const urlListeners = new Set<() => void>();
const bitmapListeners = new Set<() => void>();

let activeWorker: Worker | null = null;
const pendingUrlKeys = new Set<string>();
const pendingBitmapKeys = new Set<string>();
let urlFlushScheduled = false;
let bitmapFlushScheduled = false;

function scheduleNotify(kind: OutputFormat): void {
  if (kind === 'bitmap') {
    if (bitmapFlushScheduled) return;
    bitmapFlushScheduled = true;
    const flush = () => {
      bitmapFlushScheduled = false;
      bitmapListeners.forEach((listener) => listener());
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
    else queueMicrotask(flush);
    return;
  }
  if (urlFlushScheduled) return;
  urlFlushScheduled = true;
  const flush = () => {
    urlFlushScheduled = false;
    urlListeners.forEach((listener) => listener());
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
  else queueMicrotask(flush);
}

function maybeTerminateWorker(worker: Worker): void {
  if (pendingUrlKeys.size === 0 && pendingBitmapKeys.size === 0 && activeWorker === worker) {
    // Reclaim decoded 1K source bitmaps once all requested preset spheres finish encoding.
    worker.terminate();
    activeWorker = null;
  }
}

function storeBitmap(key: string, bitmap: PlanetBitmap): void {
  const previous = cachedBitmaps.get(key);
  if (previous && previous !== bitmap && typeof ImageBitmap !== 'undefined' && previous instanceof ImageBitmap) {
    previous.close();
  }
  cachedBitmaps.set(key, bitmap);
  scheduleNotify('bitmap');
}

function decodeBlobToBitmap(blob: Blob): Promise<PlanetBitmap> {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob);
  }
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      const done = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      if (typeof img.decode === 'function') {
        img.decode().then(done, done);
      } else {
        done();
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode planet bitmap fallback'));
    };
    img.src = url;
  });
}

function ensureWorker(): Worker {
  if (activeWorker) return activeWorker;
  const worker = new Worker(new URL('./planetMaterial.worker.ts', import.meta.url), { type: 'module' });
  activeWorker = worker;
  worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
    const format: OutputFormat = data.format ?? (data.bitmap ? 'bitmap' : 'blob');
    if (format === 'bitmap') {
      pendingBitmapKeys.delete(data.key);
      if (data.bitmap) {
        storeBitmap(data.key, data.bitmap);
      } else if (data.blob) {
        void decodeBlobToBitmap(data.blob)
          .then((bitmap) => storeBitmap(data.key, bitmap))
          .catch((error) => console.error('Planet bitmap could not be decoded', error));
      } else {
        console.error('Planet bitmap could not be generated', data.error);
      }
    } else {
      pendingUrlKeys.delete(data.key);
      if (!data.blob) {
        console.error('Planet surface could not be generated', data.error);
      } else {
        const url = URL.createObjectURL(data.blob);
        const previous = cachedUrls.get(data.key);
        if (previous) URL.revokeObjectURL(previous);
        cachedUrls.set(data.key, url);
        scheduleNotify('blob');
      }
    }
    maybeTerminateWorker(worker);
  };
  worker.onerror = (event) => {
    console.error('Planet material worker failed', event.message);
    pendingUrlKeys.clear();
    pendingBitmapKeys.clear();
    if (activeWorker === worker) {
      worker.terminate();
      activeWorker = null;
    }
  };
  return worker;
}

function ensurePlanetAssets(format: OutputFormat): void {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return;
  const cache = format === 'bitmap' ? cachedBitmaps : cachedUrls;
  const pending = format === 'bitmap' ? pendingBitmapKeys : pendingUrlKeys;
  const missing = PLANET_PRESETS.filter((preset) => !cache.has(preset.key) && !pending.has(preset.key));
  if (missing.length === 0) return;

  const worker = ensureWorker();
  for (const preset of missing) {
    pending.add(preset.key);
    worker.postMessage({ preset, resolution: PLANET_RENDER_RESOLUTION, format });
  }
}

export function planetMaterialKey(node: SpaceNode): string {
  const variants = node.kind === 'project' ? 6 : 3;
  const match = node.kind === 'project' ? null : /^i:(?:REQ|BUG)-(\d+)$/.exec(node.id);
  const serial = match ? Number(match[1]) : NaN;
  const variant = Number.isSafeInteger(serial) && serial > 0 ? (serial - 1) % variants : hash(node.id) % variants;
  return `${node.kind}:${variant}`;
}

/** GPU-ready 224×224 Fresnel-shaded planet bitmaps for the single-canvas UniverseScene renderer. */
export function usePlanetBitmaps(): Map<string, PlanetBitmap> {
  const [bitmaps, setBitmaps] = useState<Map<string, PlanetBitmap>>(() => new Map(cachedBitmaps));
  useEffect(() => {
    const sync = () => setBitmaps(new Map(cachedBitmaps));
    bitmapListeners.add(sync);
    if (cachedBitmaps.size > bitmaps.size) sync();
    ensurePlanetAssets('bitmap');
    return () => {
      bitmapListeners.delete(sync);
    };
  }, []);
  return bitmaps;
}

/** ObjectURL map kept for backwards compatibility with CSS/image consumers. */
export function usePlanetMaterials(): Map<string, string> {
  const [materials, setMaterials] = useState<Map<string, string>>(() => new Map(cachedUrls));
  useEffect(() => {
    const sync = () => setMaterials(new Map(cachedUrls));
    urlListeners.add(sync);
    if (cachedUrls.size > materials.size) sync();
    ensurePlanetAssets('blob');
    return () => {
      urlListeners.delete(sync);
    };
  }, []);
  return materials;
}
