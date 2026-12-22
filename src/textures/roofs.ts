/**
 * Procedural gritty roof textures: terracotta tiles, worn slate shingles, rusted metal.
 */

import * as THREE from 'three';
import { hash2D, tileableNoise2D } from '../core/noise';
import { BRICK_PALETTE, RUST_METAL_PALETTE, STONE_PALETTE } from '../style/palettes';
import { applyGrime, finalizePixelTexture, makeCanvas } from './texUtils';

export interface RoofTextureSet {
  tiles: THREE.CanvasTexture;
  shingles: THREE.CanvasTexture;
  metal: THREE.CanvasTexture;
  dispose: () => void;
}

function buildTiles(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    const row = Math.floor(y / 16);
    const ly = y % 16;
    for (let x = 0; x < size; x++) {
      const col = Math.floor(x / 16);
      const lx = x % 16;
      const ridge = Math.sin((lx / 16) * Math.PI);
      const v = (hash2D(col, row, 4201) - 0.5) * 26;
      const shadow = ly > 13 ? -26 : 0;
      const moss = tileableNoise2D((x / size) * 6, (y / size) * 6, 6, 6, 4211) > 0.72 ? 16 : 0;
      const idx = (y * size + x) * 4;
      d[idx] = Math.max(0, Math.min(255, 86 + ridge * 26 + v + shadow - moss * 0.4));
      d[idx + 1] = Math.max(0, Math.min(255, 44 + ridge * 12 + v * 0.4 + shadow + moss));
      d[idx + 2] = Math.max(0, Math.min(255, 34 + ridge * 8 + v * 0.3 + shadow - moss * 0.3));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 4229, 0.35);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, BRICK_PALETTE, 0.45, 34, true);
}

function buildShingles(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    const row = Math.floor(y / 12);
    const ly = y % 12;
    const xOff = (row & 1) * 8;
    for (let x = 0; x < size; x++) {
      const sx = (x + xOff) % size;
      const col = Math.floor(sx / 16);
      const lx = sx % 16;
      const seam = ly > 10 || lx < 1;
      const v = (hash2D(col, row, 4301) - 0.5) * 28;
      const base = seam ? 26 : 64 + v + (ly < 3 ? 10 : 0);
      const idx = (y * size + x) * 4;
      d[idx] = Math.max(0, Math.min(255, base));
      d[idx + 1] = Math.max(0, Math.min(255, base - 1));
      d[idx + 2] = Math.max(0, Math.min(255, base + 2));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 4327, 0.35);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.48, 36, true);
}

function buildCorrugatedMetal(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const rib = Math.sin((x / size) * Math.PI * 24) * 14;
      const rust = tileableNoise2D((x / size) * 8, (y / size) * 4, 8, 4, 4409) > 0.6 ? 1 : 0;
      const idx = (y * size + x) * 4;
      d[idx] = Math.max(0, Math.min(255, (rust ? 96 : 76) + rib));
      d[idx + 1] = Math.max(0, Math.min(255, (rust ? 52 : 72) + rib));
      d[idx + 2] = Math.max(0, Math.min(255, (rust ? 30 : 68) + rib));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 4421, 0.38);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, RUST_METAL_PALETTE, 0.48, 34, true);
}

export function createRoofTextures(): RoofTextureSet {
  const tiles = buildTiles(128);
  const shingles = buildShingles(128);
  const metal = buildCorrugatedMetal(128);
  return {
    tiles,
    shingles,
    metal,
    dispose: () => {
      tiles.dispose();
      shingles.dispose();
      metal.dispose();
    },
  };
}
