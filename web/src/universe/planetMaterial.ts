export type PlanetKind = 'project' | 'requirement' | 'bug';
type PlanetName = 'earth' | 'moon' | 'mercury' | 'jupiter' | 'saturn' | 'neptune';

export interface PlanetPreset {
  key: string;
  kind: PlanetKind;
  variant: number;
  texturePath: string;
  cloudPath?: string;
  longitude: number;
  tilt: number;
  saturation: number;
}

export interface PlanetTexture {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
}

function preset(kind: PlanetKind, variant: number, name: PlanetName, longitude = 0, tilt = 0): PlanetPreset {
  return {
    key: `${kind}:${variant}`,
    kind,
    variant,
    texturePath: `/planets/2k_${name === 'earth' ? 'earth_daymap' : name}.jpg`,
    ...(name === 'earth' ? { cloudPath: '/planets/2k_earth_clouds.jpg' } : {}),
    longitude,
    tilt,
    // Keep true NASA / Apple Astronomy natural color fidelity across all bodies (within [0.82, 0.96]).
    saturation: name === 'earth' ? 0.94 : name === 'neptune' ? 0.92 : name === 'jupiter' ? 0.90 : name === 'saturn' ? 0.86 : 0.84,
  };
}

export const PLANET_PRESETS: PlanetPreset[] = [
  preset('project', 0, 'earth', -150, -8),
  preset('project', 1, 'neptune', -90, -12),
  preset('project', 2, 'earth', -30, 14),
  preset('project', 3, 'neptune', 30, -18),
  preset('project', 4, 'earth', 90, 9),
  preset('project', 5, 'neptune', 150, 6),
  preset('requirement', 0, 'jupiter', -95, 12),
  preset('requirement', 1, 'saturn', 25, -8),
  preset('requirement', 2, 'jupiter', 145, -14),
  preset('bug', 0, 'moon', -35, 10),
  preset('bug', 1, 'mercury', -25, -12),
  preset('bug', 2, 'moon', 100, 12),
];

const clamp = (n: number, low = 0, high = 1) => (n < low ? low : n > high ? high : n);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const INV_TWO_PI = 1 / (Math.PI * 2);
const INV_PI = 1 / Math.PI;

// Normalized upper-left front solar key light L.
const LX = -0.47;
const LY = -0.42;
const LZ = Math.sqrt(1 - LX * LX - LY * LY); // ~0.7763

// Blinn-Phong half vector H = normalize(L + V), V = (0, 0, 1).
const H_LEN = Math.hypot(LX, LY, LZ + 1);
const HX = LX / H_LEN;
const HY = LY / H_LEN;
const HZ = (LZ + 1) / H_LEN;

// Subtle opposite-hemisphere starlight bounce B so dark limbs remain sculptural on Light & Dark.
const B_LEN = Math.hypot(0.54, 0.58, 0.61);
const BX = 0.54 / B_LEN;
const BY = 0.58 / B_LEN;
const BZ = 0.61 / B_LEN;

type RGB = readonly [number, number, number];

interface BodyOptics {
  exposure: number;       // gentle natural albedo gain (never washes out shadows)
  contrast: number;       // local luminance contrast preserving crisp astronomical detail
  pivot: number;          // luminance pivot for contrast expansion
  sharpen: number;        // 4-tap unsharp micro-relief strength
  balance: RGB;           // whisper-subtle natural white balance (near [1,1,1], zero dyeing!)
  ambientTint: RGB;       // dark-hemisphere starlight/atmospheric bounce (linear)
  rimColor: RGB;          // natural atmospheric Rayleigh / lunar grazing rim (linear)
  rimPower: number;       // Fresnel falloff exponent (3.2 = thin realistic orbital atmosphere)
  rimStrength: number;    // limb scatter intensity
  darkRimFactor: number;  // subtle starlight separation on the night limb
  specStrength: number;   // Blinn-Phong specular glint (gentle on oceans/gas, matte on rock)
  specExponent: number;
}

/**
 * Natural True-Color NASA / Apple Watch Astronomy Optical Profiles:
 * - Zero artificial monochrome dyeing; each celestial body retains its authentic source palette.
 */
function bodyOptics(material: PlanetPreset): BodyOptics {
  const path = material.texturePath;
  if (path.includes('earth')) {
    return {
      exposure: 1.06,
      contrast: 1.08,
      pivot: 112,
      sharpen: 0.42,
      balance: [0.985, 0.995, 1.02],
      ambientTint: [0.042, 0.064, 0.118],
      rimColor: [0.40, 0.78, 1.0],
      rimPower: 3.2,
      rimStrength: 0.72,
      darkRimFactor: 0.16,
      specStrength: 0.14,
      specExponent: 18,
    };
  }
  if (path.includes('neptune')) {
    return {
      exposure: 1.14,
      contrast: 1.32,
      pivot: 98,
      sharpen: 0.48,
      balance: [0.985, 1.0, 1.025],
      ambientTint: [0.044, 0.076, 0.148],
      rimColor: [0.46, 0.84, 1.0],
      rimPower: 3.2,
      rimStrength: 0.68,
      darkRimFactor: 0.16,
      specStrength: 0.12,
      specExponent: 18,
    };
  }
  if (path.includes('saturn')) {
    return {
      exposure: 0.93,
      contrast: 1.46,
      pivot: 194,
      sharpen: 0.48,
      balance: [1.02, 1.0, 0.96],
      ambientTint: [0.082, 0.072, 0.058],
      rimColor: [1.0, 0.93, 0.80],
      rimPower: 3.2,
      rimStrength: 0.48,
      darkRimFactor: 0.16,
      specStrength: 0.10,
      specExponent: 18,
    };
  }
  if (path.includes('jupiter') || material.kind === 'requirement') {
    return {
      exposure: 1.01,
      contrast: 1.14,
      pivot: 156,
      sharpen: 0.44,
      balance: [1.02, 1.0, 0.96],
      ambientTint: [0.084, 0.072, 0.058],
      rimColor: [1.0, 0.92, 0.80],
      rimPower: 3.2,
      rimStrength: 0.46,
      darkRimFactor: 0.16,
      specStrength: 0.11,
      specExponent: 18,
    };
  }
  if (path.includes('mercury')) {
    return {
      exposure: 1.14,
      contrast: 1.24,
      pivot: 120,
      sharpen: 0.50,
      balance: [0.99, 0.998, 1.015],
      ambientTint: [0.072, 0.078, 0.090],
      rimColor: [0.88, 0.92, 0.98],
      rimPower: 3.2,
      rimStrength: 0.44,
      darkRimFactor: 0.18,
      specStrength: 0.045,
      specExponent: 18,
    };
  }
  // Moon (default for bug / rocky satellites): pristine silvery-white / cool pearl-grey lunar stone.
  return {
    exposure: 1.12,
    contrast: 1.16,
    pivot: 126,
    sharpen: 0.50,
    balance: [0.99, 0.998, 1.015],
    ambientTint: [0.074, 0.080, 0.092],
    rimColor: [0.90, 0.93, 0.99],
    rimPower: 3.2,
    rimStrength: 0.44,
    darkRimFactor: 0.18,
    specStrength: 0.045,
    specExponent: 18,
  };
}

// Precomputed sRGB <-> linear LUTs for physically-inspired linear-light shading.
const SRGB_TO_LIN = new Float32Array(257);
for (let i = 0; i <= 256; i++) {
  SRGB_TO_LIN[i] = Math.pow(Math.min(1, i / 255), 2.2);
}

function srgbToLinear(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 1;
  const idx = v | 0;
  return SRGB_TO_LIN[idx]! + (SRGB_TO_LIN[idx + 1]! - SRGB_TO_LIN[idx]!) * (v - idx);
}

const LIN_MAX = 2.0;
const LIN_LUT_SIZE = 4096;
const LIN_TO_SRGB = new Uint8Array(LIN_LUT_SIZE + 1);
for (let i = 0; i <= LIN_LUT_SIZE; i++) {
  const lin = (i / LIN_LUT_SIZE) * LIN_MAX;
  // Photographic soft highlight shoulder above 0.85 keeps bright clouds & lunar crests crisp without clipping flat.
  const toneMapped = lin <= 0.85 ? lin : 0.85 + 0.15 * (1 - Math.exp(-(lin - 0.85) / 0.26));
  LIN_TO_SRGB[i] = Math.round(clamp(Math.pow(toneMapped, 1 / 2.2)) * 255);
}

function linearToSrgbByte(lin: number): number {
  if (lin <= 0) return 0;
  if (lin >= LIN_MAX) return 255;
  return LIN_TO_SRGB[(lin * (LIN_LUT_SIZE / LIN_MAX) + 0.5) | 0]!;
}

function sample(texture: PlanetTexture, u: number, v: number, result: number[]): void {
  const px = (u - Math.floor(u)) * texture.width - 0.5;
  const py = clamp(v) * (texture.height - 1);
  const rawX = Math.floor(px);
  const x0 = (rawX + texture.width) % texture.width;
  const x1 = (x0 + 1) % texture.width;
  const y0 = Math.floor(py);
  const y1 = y0 + 1 < texture.height ? y0 + 1 : texture.height - 1;
  const tx = px - rawX;
  const ty = py - y0;
  const row0 = y0 * texture.width;
  const row1 = y1 * texture.width;
  const i00 = (row0 + x0) * 4;
  const i10 = (row0 + x1) * 4;
  const i01 = (row1 + x0) * 4;
  const i11 = (row1 + x1) * 4;
  const src = texture.pixels;
  for (let c = 0; c < 3; c++) {
    const top = src[i00 + c]! + (src[i10 + c]! - src[i00 + c]!) * tx;
    const bot = src[i01 + c]! + (src[i11 + c]! - src[i01 + c]!) * tx;
    result[c] = top + (bot - top) * ty;
  }
}

function sampleLuma(texture: PlanetTexture, u: number, v: number, scratch: number[]): number {
  sample(texture, u, v, scratch);
  return scratch[0]! * 0.2126 + scratch[1]! * 0.7152 + scratch[2]! * 0.0722;
}

/** Project the licensed source map onto an optically shaded natural true-color sphere in linear light. */
export function renderPlanetPixels(
  material: PlanetPreset,
  resolution: number,
  texture: PlanetTexture,
  clouds?: PlanetTexture,
): Uint8ClampedArray<ArrayBuffer> {
  if (!Number.isInteger(resolution) || resolution < 24 || resolution > 256) {
    throw new RangeError('Planet resolution must be an integer from 24 to 256');
  }
  if (texture.width < 1 || texture.height < 1 || texture.pixels.length !== texture.width * texture.height * 4) {
    throw new RangeError('Planet source texture is incomplete');
  }
  const pixels = new Uint8ClampedArray(resolution * resolution * 4);
  const rotation = material.longitude * Math.PI / 180;
  const tilt = material.tilt * Math.PI / 180;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const tc = Math.cos(tilt);
  const ts = Math.sin(tilt);
  const center = (resolution - 1) / 2;
  // Matches `.orb-texture { inset: -1.1% }` & `BITMAP_LIMB_SCALE = 1 / 0.978` for exact 1:1 limb alignment.
  const radius = resolution * 0.489;
  const radiusSq = radius * radius;
  const invRadius = 1 / radius;
  const featherPx = 1.5;

  const color = [0, 0, 0];
  const cloud = [0, 0, 0];
  const cloudShadow = [0, 0, 0];
  const neighbor = [0, 0, 0];
  const optics = bodyOptics(material);
  const isEarth = material.texturePath.includes('earth');
  const isRocky = material.kind === 'bug';
  const du = 1.25 / texture.width;
  const dv = 1.25 / texture.height;

  for (let py = 0; py < resolution; py++) {
    const dy = py - center;
    const dySq = dy * dy;
    const rowOffset = py * resolution;
    for (let px = 0; px < resolution; px++) {
      const dx = px - center;
      const distSq = dx * dx + dySq;
      if (distSq >= radiusSq) continue;

      const dist = Math.sqrt(distSq);
      const edgePx = radius - dist;
      let alpha = 255;
      if (edgePx < featherPx) {
        const t = edgePx / featherPx;
        alpha = Math.round(255 * t * t * (3 - 2 * t));
        if (alpha <= 0) continue;
      }

      const nx = dx * invRadius;
      const ny = dy * invRadius;
      const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));

      const tiltedX = nx * tc - ny * ts;
      const x = tiltedX * cos + nz * sin;
      const y = nx * ts + ny * tc;
      const z = nz * cos - tiltedX * sin;
      const u = Math.atan2(x, z) * INV_TWO_PI + 0.5;
      const v = Math.asin(clamp(y, -1, 1)) * INV_PI + 0.5;

      sample(texture, u, v, color);
      const rawR = color[0]!;
      const rawB = color[2]!;
      const baseLuma = color[0]! * 0.2126 + color[1]! * 0.7152 + color[2]! * 0.0722;

      // 4-tap unsharp micro-relief preserves crisp continents, gas bands, and lunar craters without altering hue.
      const avgNb = 0.25 * (
        sampleLuma(texture, u - du, v, neighbor)
        + sampleLuma(texture, u + du, v, neighbor)
        + sampleLuma(texture, u, v - dv, neighbor)
        + sampleLuma(texture, u, v + dv, neighbor)
      );
      const microBoost = (baseLuma - avgNb) * optics.sharpen;

      let cloudCoverage = 0;
      if (clouds) {
        sample(clouds, u + 0.012, v, cloud);
        const rawCloud = clamp((cloud[0]! + cloud[1]! + cloud[2]!) / 765);
        cloudCoverage = Math.pow(rawCloud, 0.88) * 0.84;
        if (rawCloud > 0.14) {
          // Subtle upper-left cloud drop shadow onto oceans & continents underneath for orbital depth.
          sample(clouds, u + 0.0072, v - 0.003, cloudShadow);
          const shadow = clamp((cloudShadow[0]! + cloudShadow[1]! + cloudShadow[2]!) / 765) * 0.22;
          const mul = 1 - shadow * (1 - cloudCoverage);
          color[0] = color[0]! * mul;
          color[1] = color[1]! * mul;
          color[2] = color[2]! * mul;
        }
        // Pure crisp white atmospheric cloud tops (zero blue tinting).
        color[0] = mix(color[0]!, 249, cloudCoverage);
        color[1] = mix(color[1]!, 250, cloudCoverage);
        color[2] = mix(color[2]!, 253, cloudCoverage);
      }

      // Natural luminance contrast + crisp micro-relief (preserves true native RGB hues!).
      const postCloudLuma = color[0]! * 0.2126 + color[1]! * 0.7152 + color[2]! * 0.0722;
      const liftedLuma = clamp(postCloudLuma * optics.exposure + microBoost * (1 - cloudCoverage * 0.5), 0, 255);
      const shapedLuma = clamp(optics.pivot + (liftedLuma - optics.pivot) * optics.contrast, 0, 255);
      const lumaDelta = shapedLuma - postCloudLuma;

      // Crisp solar key light + velvety wrapped terminator + gentle spherical limb darkening.
      const ndotl = nx * LX + ny * LY + nz * LZ;
      const wrap = clamp((ndotl + 0.16) / 1.16);
      const keyDiffuse = Math.pow(wrap, 1.24) * (0.87 + 0.13 * nz);

      // Subtle opposite-hemisphere starlight bounce keeps shadow-side craters & oceans legible.
      const bounce = Math.max(0, nx * BX + ny * BY + nz * BZ) * 0.055;

      // Delicate natural Fresnel atmospheric limb scatter: Math.pow(1 - nz, 3.2).
      const fresnel = Math.pow(1 - nz, optics.rimPower);
      const sunRim = clamp((ndotl + 0.34) / 1.04);
      const rimWeight = fresnel * (optics.darkRimFactor + (1 - optics.darkRimFactor) * sunRim * sunRim) * optics.rimStrength;

      // Blinn-Phong specular glint: smooth on Earth oceans/clouds & gas giants, restrained matte-stone on Moon/Mercury.
      let surfaceSpec = optics.specStrength;
      if (isEarth) {
        const oceanFactor = clamp((rawB - rawR - 8) / 52);
        surfaceSpec = mix(optics.specStrength * 0.32, optics.specStrength * 1.42, oceanFactor);
        if (cloudCoverage > 0) {
          surfaceSpec = mix(surfaceSpec, optics.specStrength * 0.85, cloudCoverage);
        }
      }
      const ndoth = Math.max(0, nx * HX + ny * HY + nz * HZ);
      const specSunMask = clamp((ndotl + 0.08) / 0.55);
      const spec = Math.pow(ndoth, optics.specExponent) * specSunMask * surfaceSpec;

      const offset = (rowOffset + px) * 4;
      for (let c = 0; c < 3; c++) {
        // Moon/Mercury stay neutral silvery-pearl even if raw JPG pixels have tiny warm compression noise.
        const rawChannel = isRocky ? mix(postCloudLuma, color[c]!, 0.35) : color[c]!;
        const exposed = clamp(rawChannel + lumaDelta, 0, 255);
        const satChannel = mix(shapedLuma, exposed, material.saturation);
        const balanced = clamp(satChannel * optics.balance[c]!, 0, 255);
        const albedoLin = srgbToLinear(balanced);
        const direct = keyDiffuse * 1.14;
        const ambient = optics.ambientTint[c]! + bounce * (0.72 + 0.28 * optics.rimColor[c]!);
        const rim = rimWeight * optics.rimColor[c]!;
        const radiance = albedoLin * (direct + ambient) + rim + spec;
        pixels[offset + c] = linearToSrgbByte(radiance);
      }
      pixels[offset + 3] = alpha;
    }
  }
  return pixels;
}
