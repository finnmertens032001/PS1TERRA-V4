/**
 * Ordered Bayer 4x4 dithering and color quantization utilities.
 * Pure TypeScript — zero Three.js dependencies.
 */

import type { RGB } from './palettes';
import { clamp } from '../core/math';

/** Normalized 4x4 Bayer threshold matrix in [-0.5, +0.5). */
export const BAYER_4X4: ReadonlyArray<number> = [
  0 / 16 - 0.5,  8 / 16 - 0.5,  2 / 16 - 0.5, 10 / 16 - 0.5,
  12 / 16 - 0.5, 4 / 16 - 0.5, 14 / 16 - 0.5,  6 / 16 - 0.5,
  3 / 16 - 0.5, 11 / 16 - 0.5,  1 / 16 - 0.5,  9 / 16 - 0.5,
  15 / 16 - 0.5, 7 / 16 - 0.5, 13 / 16 - 0.5,  5 / 16 - 0.5,
];

export function bayerThreshold(x: number, y: number): number {
  const bx = ((x | 0) & 3);
  const by = ((y | 0) & 3);
  return BAYER_4X4[(by << 2) | bx];
}

export function quantizeChannel(v: number, bits: number): number {
  const levels = (1 << bits) - 1;
  return Math.round(clamp(v, 0, 1) * levels) / levels;
}

/** Squared-distance nearest palette lookup weighted slightly toward luminance perception. */
export function nearestPaletteColor(
  r: number,
  g: number,
  b: number,
  palette: ReadonlyArray<RGB>,
): RGB {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const p = palette[i];
    const dr = r - p[0];
    const dg = g - p[1];
    const db = b - p[2];
    const d = dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return palette[bestIdx];
}

/** Applies ordered Bayer 4x4 dithering and palette quantization in-place on an RGBA buffer. */
export function ditherBufferToPalette(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  palette: ReadonlyArray<RGB>,
  ditherStrength: number,
  spread = 42,
): void {
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const idx = rowOffset + x * 4;
      const a = data[idx + 3];
      if (a === 0) continue;
      const t = bayerThreshold(x, y) * spread * ditherStrength;
      const r = clamp(data[idx] + t, 0, 255);
      const g = clamp(data[idx + 1] + t, 0, 255);
      const b = clamp(data[idx + 2] + t, 0, 255);
      const c = nearestPaletteColor(r, g, b, palette);
      data[idx] = c[0];
      data[idx + 1] = c[1];
      data[idx + 2] = c[2];
    }
  }
}
