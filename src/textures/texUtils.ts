/**
 * Shared procedural CanvasTexture utilities: NearestFilter, no mipmaps,
 * grime/rust/soot streaks, scratches, and corner/seam baked AO.
 */

import * as THREE from 'three';
import { hash2D, tileableNoise2D } from '../core/noise';
import { ditherBufferToPalette } from '../style/dither';
import type { RGB } from '../style/palettes';

export function makeCanvas(w: number, h: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = false;
  return { canvas, ctx };
}

export function makeNearestTexture(
  canvas: HTMLCanvasElement,
  repeat = true,
  isColor = true,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Stamps baked-looking grime speckles, soot drips, and faint streaks across an RGBA buffer. */
export function applyGrime(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  seed: number,
  strength = 0.25,
): void {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const n1 = tileableNoise2D((x / w) * 8, (y / h) * 8, 8, 8, seed);
      const n2 = tileableNoise2D((x / w) * 16, (y / h) * 4, 16, 4, seed + 55); // vertical drip
      const speck = (hash2D(x, y, seed + 99) - 0.5) * 28;
      const drip = n2 > 0.72 ? -(n2 - 0.72) * 140 : 0;
      const mod = ((n1 - 0.5) * 85 + speck + drip) * strength;
      data[idx] = Math.max(0, Math.min(255, data[idx] + mod));
      data[idx + 1] = Math.max(0, Math.min(255, data[idx + 1] + mod * 0.96));
      data[idx + 2] = Math.max(0, Math.min(255, data[idx + 2] + mod * 0.88));
    }
  }
}

/** Darkens border pixels to emulate baked PS1 corner/seam ambient occlusion. */
export function applySeamAO(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  borderPx = 6,
  darkness = 0.45,
): void {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = Math.min(x, w - 1 - x);
      const dy = Math.min(y, h - 1 - y);
      const d = Math.min(dx, dy);
      if (d < borderPx) {
        const factor = 1 - (1 - d / borderPx) * darkness;
        const idx = (y * w + x) * 4;
        data[idx] *= factor;
        data[idx + 1] *= factor;
        data[idx + 2] *= factor;
      }
    }
  }
}

export function finalizePixelTexture(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  palette: ReadonlyArray<RGB>,
  ditherStrength: number,
  spread = 42,
  repeat = true,
): THREE.CanvasTexture {
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  ditherBufferToPalette(img.data, canvas.width, canvas.height, palette, ditherStrength, spread);
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, repeat, true);
}
