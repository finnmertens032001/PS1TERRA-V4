/**
 * Muted, earthy PS1/early-2000s palettes (no neon, no pure white/clean grays).
 * Pure TypeScript — zero Three.js dependencies.
 */

export type RGB = [number, number, number];

/** Earthy palette used to quantize Esri satellite terrain tiles. */
export const EARTHY_TERRAIN_PALETTE: ReadonlyArray<RGB> = [
  // Deep shadows & dark forest floor
  [28, 32, 24],
  [34, 40, 26],
  [36, 36, 16],
  [36, 48, 26],
  [36, 60, 36],
  [42, 66, 30],
  // Mid olives, moss, muted meadow & scrub
  [48, 56, 30],
  [52, 64, 34],
  [60, 60, 36],
  [54, 70, 34],
  [60, 82, 38],
  [66, 86, 48],
  [72, 74, 44],
  [76, 98, 46],
  [84, 92, 50],
  [96, 108, 60],
  // Lighter meadow, sun-lit grass, scrub & dry grass (luminance ~90-140)
  [84, 110, 52],
  [98, 122, 62],
  [108, 134, 68],
  [120, 142, 78],
  [112, 124, 66],
  [128, 134, 78],
  [138, 136, 86],
  [148, 142, 96],
  // Dirt, mud, clay, bare earth, dry grass
  [54, 42, 30],
  [74, 58, 40],
  [94, 76, 52],
  [112, 92, 66],
  [124, 108, 76],
  [138, 118, 86],
  // Stone, slate, scree, gravel
  [46, 48, 48],
  [66, 68, 66],
  [88, 88, 84],
  [110, 108, 100],
  [132, 128, 118],
  // Muted dusty snow / limestone highlights (never pure white)
  [154, 150, 140],
  [178, 174, 164],
  // Muted water slates
  [24, 38, 44],
  [36, 56, 62],
  [52, 74, 80],
  // Warm rustic roof / earth accents
  [92, 52, 38],
  [118, 68, 46],
  [70, 44, 36],
  // Shadowed canyon blue-brown
  [40, 46, 50],
  [62, 64, 58],
];

/**
 * Exact target foliage palette (mean ~RGB(43,57,28), low saturation ~0.5,
 * sparse highlight pixels only).
 */
export const TREE_FOLIAGE_PALETTE: ReadonlyArray<RGB> = [
  [22, 26, 12],
  [36, 36, 12], // dark olive
  [36, 60, 12], // moss
  [36, 60, 36], // forest green
  [48, 56, 26], // muted pine
  [60, 60, 36], // mid olive
  [60, 84, 36], // sparse highlight
  [82, 96, 42], // rare yellow-green accent
];

export const STONE_PALETTE: ReadonlyArray<RGB> = [
  [26, 25, 22],
  [42, 40, 36],
  [62, 58, 52],
  [84, 79, 70],
  [108, 101, 88],
  [128, 120, 104],
  [68, 64, 46], // mossy stone
  [52, 58, 42],
];

export const BRICK_PALETTE: ReadonlyArray<RGB> = [
  [36, 24, 20],
  [66, 34, 26],
  [92, 44, 32],
  [114, 56, 38],
  [84, 56, 42],
  [58, 54, 48], // mortar shadow
  [116, 108, 92], // dirty mortar
  [46, 38, 28],
];

export const RUST_METAL_PALETTE: ReadonlyArray<RGB> = [
  [28, 24, 22],
  [52, 46, 44],
  [78, 72, 68],
  [102, 96, 90],
  [76, 40, 26],
  [106, 52, 30],
  [132, 68, 36],
  [58, 32, 22],
];

export const WOOD_PALETTE: ReadonlyArray<RGB> = [
  [30, 22, 16],
  [52, 36, 24],
  [74, 52, 34],
  [96, 68, 44],
  [114, 84, 54],
  [64, 50, 36],
  [42, 34, 24],
];

export interface TimeOfDayPalette {
  skyTop: number;
  skyHorizon: number;
  fog: number;
  sunColor: number;
  ambient: number;
  ambientIntensity: number;
  sunIntensity: number;
  nightFactor: number;
}

/** Simple earthy overcast late-90s daylight default. */
export const DEFAULT_DAY_PALETTE: TimeOfDayPalette = {
  skyTop: 0x262f33,
  skyHorizon: 0x4f554c,
  fog: 0x3f433d,
  sunColor: 0xe6cfa4,
  ambient: 0x62707a,
  ambientIntensity: 0.96,
  sunIntensity: 1.48,
  nightFactor: 0,
};

interface Keyframe {
  hour: number;
  p: TimeOfDayPalette;
}

const TOD_KEYFRAMES: Keyframe[] = [
  {
    hour: 0,
    p: { skyTop: 0x0b0f16, skyHorizon: 0x1c242d, fog: 0x161c22, sunColor: 0x6a7c99, ambient: 0x3b485c, ambientIntensity: 0.44, sunIntensity: 0.34, nightFactor: 1 },
  },
  {
    hour: 5,
    p: { skyTop: 0x171b24, skyHorizon: 0x48382e, fog: 0x2f2826, sunColor: 0xd0895c, ambient: 0x565460, ambientIntensity: 0.62, sunIntensity: 0.68, nightFactor: 0.65 },
  },
  {
    hour: 7.5,
    p: { skyTop: 0x2d383f, skyHorizon: 0x7c6148, fog: 0x595143, sunColor: 0xe9b078, ambient: 0x6f7576, ambientIntensity: 0.86, sunIntensity: 1.32, nightFactor: 0.1 },
  },
  {
    hour: 12,
    p: DEFAULT_DAY_PALETTE,
  },
  {
    hour: 17.5,
    p: { skyTop: 0x2b3138, skyHorizon: 0x7e543a, fog: 0x564639, sunColor: 0xe89a5a, ambient: 0x69686e, ambientIntensity: 0.82, sunIntensity: 1.28, nightFactor: 0.15 },
  },
  {
    hour: 20,
    p: { skyTop: 0x141720, skyHorizon: 0x3e2d2c, fog: 0x262124, sunColor: 0x9b6e68, ambient: 0x474c5c, ambientIntensity: 0.56, sunIntensity: 0.52, nightFactor: 0.78 },
  },
  {
    hour: 24,
    p: { skyTop: 0x0b0f16, skyHorizon: 0x1c242d, fog: 0x161c22, sunColor: 0x6a7c99, ambient: 0x3b485c, ambientIntensity: 0.44, sunIntensity: 0.34, nightFactor: 1 },
  },
];

function lerpColor(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 255;
  const ag = (a >> 8) & 255;
  const ab = a & 255;
  const br = (b >> 16) & 255;
  const bg = (b >> 8) & 255;
  const bb = b & 255;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return (r << 16) | (g << 8) | bl;
}

export function sampleTimeOfDay(hourRaw: number): TimeOfDayPalette {
  const hour = ((hourRaw % 24) + 24) % 24;
  let k0 = TOD_KEYFRAMES[0];
  let k1 = TOD_KEYFRAMES[TOD_KEYFRAMES.length - 1];
  for (let i = 0; i < TOD_KEYFRAMES.length - 1; i++) {
    if (hour >= TOD_KEYFRAMES[i].hour && hour <= TOD_KEYFRAMES[i + 1].hour) {
      k0 = TOD_KEYFRAMES[i];
      k1 = TOD_KEYFRAMES[i + 1];
      break;
    }
  }
  const span = Math.max(0.0001, k1.hour - k0.hour);
  const t = (hour - k0.hour) / span;
  return {
    skyTop: lerpColor(k0.p.skyTop, k1.p.skyTop, t),
    skyHorizon: lerpColor(k0.p.skyHorizon, k1.p.skyHorizon, t),
    fog: lerpColor(k0.p.fog, k1.p.fog, t),
    sunColor: lerpColor(k0.p.sunColor, k1.p.sunColor, t),
    ambient: lerpColor(k0.p.ambient, k1.p.ambient, t),
    ambientIntensity: k0.p.ambientIntensity + (k1.p.ambientIntensity - k0.p.ambientIntensity) * t,
    sunIntensity: k0.p.sunIntensity + (k1.p.sunIntensity - k0.p.sunIntensity) * t,
    nightFactor: k0.p.nightFactor + (k1.p.nightFactor - k0.p.nightFactor) * t,
  };
}
