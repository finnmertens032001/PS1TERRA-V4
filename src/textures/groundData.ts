/**
 * Pure procedural ground RGBA generators shared between src/textures/ground.ts
 * and src/data/naturalize.ts. Zero Three.js or DOM dependencies.
 */

import { hash2D, tileableNoise2D } from '../core/noise';

export type GroundBiomeId = 'grass' | 'dirt' | 'mud' | 'gravel' | 'snow' | 'rock' | 'sand';

export interface GroundBiomePreset {
  baseRgb: [number, number, number];
  accentRgb: [number, number, number];
  seed: number;
  speckleChance: number;
  useStonePalette?: boolean;
}

export const GROUND_BIOME_PRESETS: Record<GroundBiomeId, GroundBiomePreset> = {
  grass: { baseRgb: [36, 48, 24], accentRgb: [68, 78, 38], seed: 11, speckleChance: 0.94 },
  dirt: { baseRgb: [58, 44, 30], accentRgb: [104, 82, 54], seed: 31, speckleChance: 0.9 },
  mud: { baseRgb: [44, 36, 26], accentRgb: [82, 68, 44], seed: 77, speckleChance: 0.92 },
  gravel: { baseRgb: [58, 56, 52], accentRgb: [116, 112, 102], seed: 103, speckleChance: 0.76, useStonePalette: true },
  snow: { baseRgb: [122, 124, 120], accentRgb: [176, 174, 164], seed: 137, speckleChance: 0.96 },
  rock: { baseRgb: [48, 48, 44], accentRgb: [104, 100, 92], seed: 163, speckleChance: 0.88, useStonePalette: true },
  sand: { baseRgb: [96, 82, 56], accentRgb: [136, 118, 82], seed: 191, speckleChance: 0.9 },
};

/** Samples a single pixel from a procedural ground preset (tileable over `size`). */
export function sampleGroundBiomePixel(
  biome: GroundBiomeId,
  x: number,
  y: number,
  size = 128,
  offsetX = 0,
  offsetY = 0,
): [number, number, number] {
  const p = GROUND_BIOME_PRESETS[biome];
  const wx = x + offsetX;
  const wy = y + offsetY;
  const n1 = tileableNoise2D((wx / size) * 6, (wy / size) * 6, 6, 6, p.seed);
  const n2 = tileableNoise2D((wx / size) * 16, (wy / size) * 16, 16, 16, p.seed + 17);
  const mix = n1 * 0.6 + n2 * 0.4;
  const sp = hash2D((wx | 0) >> 1, (wy | 0) >> 1, p.seed + 37) > p.speckleChance ? 22 : 0;
  const r = Math.max(0, Math.min(255, p.baseRgb[0] + (p.accentRgb[0] - p.baseRgb[0]) * mix + sp));
  const g = Math.max(0, Math.min(255, p.baseRgb[1] + (p.accentRgb[1] - p.baseRgb[1]) * mix + sp));
  const b = Math.max(0, Math.min(255, p.baseRgb[2] + (p.accentRgb[2] - p.baseRgb[2]) * mix + sp));
  return [r, g, b];
}

/** Fills an RGBA buffer using the exact procedural ground formula for the given biome. */
export function fillGroundBiomeBuffer(
  d: Uint8ClampedArray,
  size: number,
  biome: GroundBiomeId,
  offsetX = 0,
  offsetY = 0,
): void {
  const p = GROUND_BIOME_PRESETS[biome];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const wx = x + offsetX;
      const wy = y + offsetY;
      const n1 = tileableNoise2D((wx / size) * 6, (wy / size) * 6, 6, 6, p.seed);
      const n2 = tileableNoise2D((wx / size) * 16, (wy / size) * 16, 16, 16, p.seed + 17);
      const mix = n1 * 0.6 + n2 * 0.4;
      const sp = hash2D((wx | 0) >> 1, (wy | 0) >> 1, p.seed + 37) > p.speckleChance ? 22 : 0;
      d[idx] = Math.max(0, Math.min(255, p.baseRgb[0] + (p.accentRgb[0] - p.baseRgb[0]) * mix + sp));
      d[idx + 1] = Math.max(0, Math.min(255, p.baseRgb[1] + (p.accentRgb[1] - p.baseRgb[1]) * mix + sp));
      d[idx + 2] = Math.max(0, Math.min(255, p.baseRgb[2] + (p.accentRgb[2] - p.baseRgb[2]) * mix + sp));
      d[idx + 3] = 255;
    }
  }
}
