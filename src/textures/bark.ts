/**
 * Procedural 32x64 furrowed tree bark texture (NearestFilter, dark earthy palette).
 */

import * as THREE from 'three';
import { tileableNoise2D } from '../core/noise';
import { WOOD_PALETTE } from '../style/palettes';
import { applyGrime, finalizePixelTexture, makeCanvas } from './texUtils';

export function createBarkTexture(): THREE.CanvasTexture {
  const w = 32;
  const h = 64;
  const { canvas, ctx } = makeCanvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const ridge = tileableNoise2D((x / w) * 10, (y / h) * 3, 10, 3, 1301);
      const furrow = Math.abs(Math.sin((x / w) * Math.PI * 6 + ridge * 2.4));
      const base = 36 + furrow * 42 + (ridge - 0.5) * 18;
      d[idx] = Math.max(0, Math.min(255, base + 8));
      d[idx + 1] = Math.max(0, Math.min(255, base - 2));
      d[idx + 2] = Math.max(0, Math.min(255, base - 14));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, w, h, 1319, 0.32);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, WOOD_PALETTE, 0.45, 34, true);
}
