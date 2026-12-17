import { renderPlanetPixels, type PlanetPreset, type PlanetTexture } from './planetMaterial';

type OutputFormat = 'bitmap' | 'blob';

interface Request {
  preset: PlanetPreset;
  resolution: number;
  format?: OutputFormat;
}

interface Response {
  key: string;
  format: OutputFormat;
  bitmap?: ImageBitmap;
  blob?: Blob;
  error?: string;
}

const port = self as unknown as {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage: (message: Response, transfer?: Transferable[]) => void;
};

const sources = new Map<string, Promise<PlanetTexture>>();

function loadTexture(path: string): Promise<PlanetTexture> {
  const cached = sources.get(path);
  if (cached) return cached;
  const promise = (async () => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`Planet texture unavailable: ${path}`);
    const image = await createImageBitmap(await response.blob());
    const canvas = new OffscreenCanvas(1, 1);
    try {
      const width = Math.min(1024, image.width);
      const height = Math.round(image.height * width / image.width);
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Unable to read planet source map');
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, width, height);
      return { width, height, pixels: context.getImageData(0, 0, width, height).data };
    } finally {
      image.close();
      // Release transient OffscreenCanvas backing store immediately after pixel extraction.
      canvas.width = 0;
      canvas.height = 0;
    }
  })().catch((error) => {
    sources.delete(path);
    throw error;
  });
  sources.set(path, promise);
  return promise;
}

port.onmessage = async ({ data }) => {
  const format: OutputFormat = data.format ?? 'blob';
  try {
    const [texture, clouds] = await Promise.all([
      loadTexture(data.preset.texturePath),
      data.preset.cloudPath ? loadTexture(data.preset.cloudPath) : Promise.resolve(undefined),
    ]);
    const pixels = renderPlanetPixels(data.preset, data.resolution, texture, clouds);
    const imageData = new ImageData(pixels, data.resolution, data.resolution);

    if (format === 'bitmap' && typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(imageData);
      try {
        port.postMessage({ key: data.preset.key, format, bitmap }, [bitmap]);
      } catch (error) {
        bitmap.close();
        throw error;
      }
      return;
    }

    const canvas = new OffscreenCanvas(data.resolution, data.resolution);
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Unable to create planet texture canvas');
      context.putImageData(imageData, 0, 0);
      port.postMessage({
        key: data.preset.key,
        format,
        blob: await canvas.convertToBlob({ type: 'image/png' }),
      });
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch (error) {
    port.postMessage({
      key: data.preset.key,
      format,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
