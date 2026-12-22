/**
 * Procedural gritty road textures: cracked/stained asphalt & worn rutted dirt track.
 */

import * as THREE from 'three';
import { hash2D, tileableNoise2D } from '../core/noise';
import { EARTHY_TERRAIN_PALETTE, STONE_PALETTE } from '../style/palettes';
import { applyGrime, finalizePixelTexture, makeCanvas } from './texUtils';

export interface RoadTextureSet {
  asphalt: THREE.CanvasTexture;
  dirtTrack: THREE.CanvasTexture;
  dispose: () => void;
}

function buildAsphalt(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const grit = (hash2D(x, y, 4001) - 0.5) * 26;
      const patch = tileableNoise2D((x / size) * 6, (y / size) * 6, 6, 6, 4013);
      const crack = Math.abs(tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 4021) - 0.5) < 0.022 ? -24 : 0;
      const shoulder = x < 8 || x > size - 9 ? 14 : 0;
      const centerLine = Math.abs(x - size * 0.5) < 2 && (y & 31) < 18 && patch > 0.3 ? 46 : 0;
      const base = 46 + (patch - 0.5) * 22 + grit + crack + shoulder + centerLine;
      d[idx] = Math.max(0, Math.min(255, base + (centerLine > 0 ? 10 : 0)));
      d[idx + 1] = Math.max(0, Math.min(255, base + (centerLine > 0 ? 6 : 0)));
      d[idx + 2] = Math.max(0, Math.min(255, base - 4));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 4049, 0.35);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.48, 34, true);
}

function buildDirtTrack(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const u = x / size;
      const rut = Math.exp(-Math.pow((u - 0.3) * 8, 2)) + Math.exp(-Math.pow((u - 0.7) * 8, 2));
      const n = tileableNoise2D(u * 8, (y / size) * 8, 8, 8, 4111);
      const edgeGrass = u < 0.14 || u > 0.86 ? 18 : 0;
      d[idx] = Math.max(0, Math.min(255, 86 - rut * 22 + (n - 0.5) * 30 - edgeGrass * 0.6));
      d[idx + 1] = Math.max(0, Math.min(255, 68 - rut * 18 + (n - 0.5) * 26 + edgeGrass));
      d[idx + 2] = Math.max(0, Math.min(255, 44 - rut * 14 + (n - 0.5) * 18 - edgeGrass * 0.4));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 4129, 0.35);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, EARTHY_TERRAIN_PALETTE, 0.45, 38, true);
}

export function createRoadTextures(): RoadTextureSet {
  const asphalt = buildAsphalt(128);
  const dirtTrack = buildDirtTrack(128);
  return {
    asphalt,
    dirtTrack,
    dispose: () => {
      asphalt.dispose();
      dirtTrack.dispose();
    },
  };
}
