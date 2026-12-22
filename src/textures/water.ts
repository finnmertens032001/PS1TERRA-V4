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
      const w1 = Math.sin((y / size) * Math.PI * 6 + tileableNoise2D((x / size) * 4, (y / size) * 4, 4, 4, 3201) * 2.2);
      const w2 = tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 3217);
      const crest = w1 * 0.5 + w2 * 0.5 + bayerThreshold(x, y) * 0.25;
      if (crest > 0.72) {
        d[idx] = 88;
        d[idx + 1] = 116;
        d[idx + 2] = 122;
      } else if (crest > 0.42) {
        d[idx] = 44;
        d[idx + 1] = 68;
        d[idx + 2] = 74;
      } else {
        d[idx] = 24;
        d[idx + 1] = 40;
        d[idx + 2] = 46;
      }
      d[idx + 3] = 225;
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
