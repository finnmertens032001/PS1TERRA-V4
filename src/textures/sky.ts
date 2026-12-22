/**
 * Procedural pixel sky assets: scrolling dithered clouds, pixel sun, pixel moon, lamp glow.
 */

import * as THREE from 'three';
import { tileableNoise2D } from '../core/noise';
import { bayerThreshold } from '../style/dither';
import { makeCanvas, makeNearestTexture } from './texUtils';

export interface SkyTextureSet {
  clouds: THREE.CanvasTexture;
  sun: THREE.CanvasTexture;
  moon: THREE.CanvasTexture;
  lampGlow: THREE.CanvasTexture;
  dispose: () => void;
}

export function createLampGlowTexture(): THREE.CanvasTexture {
  const size = 64;
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const c = size * 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - c) / c;
      const dy = (y + 0.5 - c) / c;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const raw = Math.max(0, 1 - dist);
      const glow = raw * raw;
      const dither = bayerThreshold(x, y) * 0.16;
      const alpha = glow + dither > 0.08 ? Math.round(Math.min(1, glow * 1.15) * 255) : 0;
      const idx = (y * size + x) * 4;
      d[idx] = 248;
      d[idx + 1] = Math.round(166 + glow * 64);
      d[idx + 2] = Math.round(78 + glow * 80);
      d[idx + 3] = alpha;
    }
  }
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

function buildCloudsTexture(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const n1 = tileableNoise2D((x / size) * 4, (y / size) * 4, 4, 4, 3001);
      const n2 = tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 3011);
      const c = n1 * 0.68 + n2 * 0.32;
      const density = Math.max(0, (c - 0.5) * 2.4);
      const dith = bayerThreshold(x, y) * 0.35;
      const idx = (y * size + x) * 4;
      if (density + dith > 0.25) {
        const shade = density > 0.58 ? 204 : 156;
        d[idx] = shade;
        d[idx + 1] = Math.round(shade * 0.98);
        d[idx + 2] = Math.round(shade * 0.93);
        d[idx + 3] = density > 0.5 ? 200 : 120;
      } else {
        d[idx + 3] = 0;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, true, true);
}

function buildCelestialDisc(isMoon: boolean, size = 32): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const c = size * 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - c) / c;
      const dy = (y + 0.5 - c) / c;
      const r = Math.hypot(dx, dy);
      const idx = (y * size + x) * 4;
      if (r < 0.56) {
        const crater = isMoon && ((x * 7 + y * 13) & 31) < 5 ? -28 : 0;
        d[idx] = Math.max(0, Math.min(255, (isMoon ? 196 : 238) + crater));
        d[idx + 1] = Math.max(0, Math.min(255, (isMoon ? 202 : 204) + crater));
        d[idx + 2] = Math.max(0, Math.min(255, (isMoon ? 198 : 134) + crater));
        d[idx + 3] = 255;
      } else if (r < 0.98) {
        const halo = (1 - (r - 0.56) / 0.42);
        const on = halo * halo + bayerThreshold(x, y) * 0.4 > 0.34;
        d[idx] = isMoon ? 132 : 226;
        d[idx + 1] = isMoon ? 148 : 174;
        d[idx + 2] = isMoon ? 168 : 98;
        d[idx + 3] = on ? 165 : 0;
      } else {
        d[idx + 3] = 0;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

export function createSkyTextures(): SkyTextureSet {
  const clouds = buildCloudsTexture(128);
  const sun = buildCelestialDisc(false, 32);
  const moon = buildCelestialDisc(true, 32);
  const lampGlow = createLampGlowTexture();
  return {
    clouds,
    sun,
    moon,
    lampGlow,
    dispose: () => {
      clouds.dispose();
      sun.dispose();
      moon.dispose();
      lampGlow.dispose();
    },
  };
}
