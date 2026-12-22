/**
 * Procedural 128x128 side-projected cliff strata texture: cracked stone, vertical
 * fracture seams, moss streaks, and baked shadow bands (NearestFilter).
 */

import * as THREE from 'three';
import { hash2D, tileableNoise2D } from '../core/noise';
import { STONE_PALETTE } from '../style/palettes';
import { applyGrime, finalizePixelTexture, makeCanvas } from './texUtils';

export function createCliffTexture(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const warp = (tileableNoise2D((x / size) * 4, (y / size) * 4, 4, 4, 2101) - 0.5) * 0.65;
      const strata = tileableNoise2D((x / size) * 3, (y / size) * 14 + warp, 3, 14, 2111);
      const fissure = tileableNoise2D((x / size) * 12, (y / size) * 4, 12, 4, 2129);
      const isCrack = Math.abs(fissure - 0.5) < 0.032 || Math.abs(strata - 0.38) < 0.024;
      const grit = (hash2D(x, y, 2137) - 0.5) * 20;
      const mossStreak = fissure > 0.72 && y < size * 0.45 ? 18 : 0;

      let base = isCrack ? 28 : 66 + strata * 46 + grit;
      if (y > size * 0.78) base -= ((y - size * 0.78) / (size * 0.22)) * 24;
      d[idx] = Math.max(0, Math.min(255, base - mossStreak * 0.35));
      d[idx + 1] = Math.max(0, Math.min(255, base - 2 + mossStreak));
      d[idx + 2] = Math.max(0, Math.min(255, base - 8 - mossStreak * 0.4));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 2143, 0.38);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.5, 40, true);
}
