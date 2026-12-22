/**
 * Procedural scrolling dithered pixel water & shoreline foam textures (64x64 NearestFilter).
 */

import * as THREE from 'three';
import { tileableNoise2D } from '../core/noise';
import { bayerThreshold } from '../style/dither';
import { makeCanvas, makeNearestTexture } from './texUtils';

export interface WaterTextureSet {
  surface: THREE.CanvasTexture;
  foam: THREE.CanvasTexture;
  dispose: () => void;
}

function buildWaterSurface(size = 64): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const u = x / size;
      const v = y / size;
      // Organic multi-octave ripples with slight cross-stream stretch (zero parallel zebra stripes)
      const warp = tileableNoise2D(u * 4, v * 4, 4, 4, 3191) * 0.45;
      const n1 = tileableNoise2D((u + warp * 0.25) * 4, (v + warp * 0.15) * 6, 4, 6, 3201);
      const n2 = tileableNoise2D(u * 8, v * 12, 8, 12, 3217);
      const n3 = tileableNoise2D(u * 16, v * 16, 16, 16, 3229);
      const ripple = n1 * 0.5 + n2 * 0.32 + n3 * 0.18 + (bayerThreshold(x, y) - 0.5) * 0.08;
      if (ripple > 0.66) {
        d[idx] = 86;
        d[idx + 1] = 114;
        d[idx + 2] = 126;
      } else if (ripple > 0.52) {
        d[idx] = 66;
        d[idx + 1] = 94;
        d[idx + 2] = 106;
      } else if (ripple > 0.36) {
        d[idx] = 52;
        d[idx + 1] = 78;
        d[idx + 2] = 90;
      } else {
        d[idx] = 42;
        d[idx + 1] = 66;
        d[idx + 2] = 78;
      }
      d[idx + 3] = 220;
    }
  }
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, true, true);
}

function buildFoamTexture(size = 64): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const edge = 1 - Math.abs((x / size) * 2 - 1);
      const n = tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 3301);
      const on = edge * 0.7 + n * 0.55 + bayerThreshold(x, y) * 0.3 > 0.85;
      const idx = (y * size + x) * 4;
      d[idx] = 164;
      d[idx + 1] = 172;
      d[idx + 2] = 166;
      d[idx + 3] = on ? 190 : 0;
    }
  }
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, true, true);
}

export function createWaterTextures(): WaterTextureSet {
  const surface = buildWaterSurface(64);
  const foam = buildFoamTexture(64);
  return {
    surface,
    foam,
    dispose: () => {
      surface.dispose();
      foam.dispose();
    },
  };
}
