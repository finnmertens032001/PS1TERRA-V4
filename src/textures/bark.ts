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

/**
 * Procedural 64x128 deeply furrowed cinnamon-red redwood bark texture (tileable).
 * Designed for towering colossal trunks where deep vertical shadows & warm russet ridges read boldly.
 */
export function createRedwoodBarkTexture(): THREE.CanvasTexture {
  const w = 64;
  const h = 128;
  const { canvas, ctx } = makeCanvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const u = x / w;
      const v = y / h;
      const warp = tileableNoise2D(u * 6, v * 4, 6, 4, 4129) * 0.42;
      const fine = tileableNoise2D(u * 18, v * 12, 18, 12, 4153);
      // Deeply incised vertical plates characteristic of ancient Sequoia / Coast Redwood bark
      const mainFurrow = Math.pow(Math.abs(Math.sin((u + warp * 0.08) * Math.PI * 10)), 0.72);
      const subFurrow = Math.abs(Math.sin((u * 20 - warp * 1.6) * Math.PI));
      const plate = mainFurrow * 0.78 + subFurrow * 0.22;
      // Subtle vertical charcoal/shadow variation & warm sunlit cinnamon highlights
      const deepShadow = plate < 0.26 ? 0.48 : 1.0;
      const ridgeLift = (plate * 0.75 + fine * 0.25) * deepShadow;

      d[idx] = Math.max(0, Math.min(255, Math.round(38 + ridgeLift * 126))); // warm cinnamon red
      d[idx + 1] = Math.max(0, Math.min(255, Math.round(20 + ridgeLift * 68))); // earthy russet
      d[idx + 2] = Math.max(0, Math.min(255, Math.round(13 + ridgeLift * 36))); // deep umber crease
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, w, h, 4177, 0.26);
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestMipmapLinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
