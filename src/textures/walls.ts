/**
 * Procedural gritty masonry & facade wall textures: brick, stone block, plaster,
 * concrete, and weathered wood planks (128x128 NearestFilter, baked seam AO).
 */

import * as THREE from 'three';
import { hash2D, tileableNoise2D } from '../core/noise';
import { BRICK_PALETTE, STONE_PALETTE, WOOD_PALETTE } from '../style/palettes';
import { applyGrime, applySeamAO, finalizePixelTexture, makeCanvas } from './texUtils';

export interface WallTextureSet {
  brick: THREE.CanvasTexture;
  stoneBlock: THREE.CanvasTexture;
  plaster: THREE.CanvasTexture;
  concrete: THREE.CanvasTexture;
  woodPlanks: THREE.CanvasTexture;
  dispose: () => void;
}

function buildBrick(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const bh = 16;
  const bw = 32;
  for (let y = 0; y < size; y++) {
    const row = Math.floor(y / bh);
    const ly = y % bh;
    const xOff = (row & 1) * (bw >> 1);
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const sx = (x + xOff) % size;
      const col = Math.floor(sx / bw);
      const lx = sx % bw;
      const mortar = ly < 2 || lx < 2;
      const brickTint = (hash2D(col, row, 801) - 0.5) * 32;
      const n = (tileableNoise2D((x / size) * 16, (y / size) * 16, 16, 16, 809) - 0.5) * 26;
      const bottomDirt = y > size * 0.72 ? -((y - size * 0.72) / (size * 0.28)) * 34 : 0;
      if (mortar) {
        const m = 66 + n * 0.5 + bottomDirt * 0.6;
        d[idx] = Math.max(0, m);
        d[idx + 1] = Math.max(0, m - 4);
        d[idx + 2] = Math.max(0, m - 10);
      } else {
        const bevel = ly === 2 || lx === 2 ? 12 : ly === bh - 1 || lx === bw - 1 ? -14 : 0;
        d[idx] = Math.max(0, Math.min(255, 96 + brickTint + n + bevel + bottomDirt));
        d[idx + 1] = Math.max(0, Math.min(255, 48 + brickTint * 0.45 + n * 0.6 + bevel + bottomDirt));
        d[idx + 2] = Math.max(0, Math.min(255, 36 + brickTint * 0.35 + n * 0.5 + bevel + bottomDirt));
      }
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 821, 0.38);
  applySeamAO(d, size, size, 8, 0.42);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, BRICK_PALETTE, 0.45, 38, true);
}

function buildStoneBlock(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const bh = 32;
  const bw = 64;
  for (let y = 0; y < size; y++) {
    const row = Math.floor(y / bh);
    const ly = y % bh;
    const xOff = (row & 1) * 32;
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const sx = (x + xOff) % size;
      const col = Math.floor(sx / bw);
      const lx = sx % bw;
      const seam = ly < 2 || lx < 2;
      const blockVar = (hash2D(col, row, 907) - 0.5) * 28;
      const crack =
        Math.abs(tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 919) - 0.5) < 0.025 ? -26 : 0;
      const bevel = ly < 4 || lx < 4 ? 14 : ly > bh - 4 || lx > bw - 4 ? -16 : 0;
      const moss = tileableNoise2D((x / size) * 6, (y / size) * 6, 6, 6, 929) > 0.68 ? 16 : 0;
      const base = seam ? 26 : 84 + blockVar + bevel + crack;
      d[idx] = Math.max(0, Math.min(255, base - moss * 0.4));
      d[idx + 1] = Math.max(0, Math.min(255, base - 3 + moss));
      d[idx + 2] = Math.max(0, Math.min(255, base - 10 - moss * 0.4));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 941, 0.36);
  applySeamAO(d, size, size, 7, 0.45);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.48, 38, true);
}

function buildPlaster(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const n = tileableNoise2D((x / size) * 6, (y / size) * 6, 6, 6, 967);
      const chip = n > 0.72 ? -36 : 0;
      const damp = y > size * 0.68 ? -((y - size * 0.68) / (size * 0.32)) * 34 : 0;
      const base = 114 + (n - 0.5) * 28 + chip + damp;
      d[idx] = Math.max(0, Math.min(255, base + 4));
      d[idx + 1] = Math.max(0, Math.min(255, base - 4));
      d[idx + 2] = Math.max(0, Math.min(255, base - 16));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 977, 0.4);
  applySeamAO(d, size, size, 8, 0.42);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.46, 36, true);
}

function buildConcrete(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const seam = x % 64 < 2 || y % 64 < 2;
      const n = tileableNoise2D((x / size) * 12, (y / size) * 12, 12, 12, 991);
      const tie = x % 32 === 16 && y % 32 === 16;
      const base = seam ? 38 : tie ? 32 : 88 + (n - 0.5) * 32;
      d[idx] = Math.max(0, Math.min(255, base));
      d[idx + 1] = Math.max(0, Math.min(255, base - 1));
      d[idx + 2] = Math.max(0, Math.min(255, base - 4));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 997, 0.42);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.48, 36, true);
}

function buildWoodPlanks(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const pw = 16;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const plank = Math.floor(x / pw);
      const lx = x % pw;
      const seam = lx < 1;
      const grain = tileableNoise2D((x / size) * 20, (y / size) * 3, 20, 3, 1009);
      const shade = (hash2D(plank, 2, 1019) - 0.5) * 28;
      const base = seam ? 24 : 74 + shade + (grain - 0.5) * 24;
      d[idx] = Math.max(0, Math.min(255, base + 10));
      d[idx + 1] = Math.max(0, Math.min(255, base - 2));
      d[idx + 2] = Math.max(0, Math.min(255, base - 16));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 1021, 0.36);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, WOOD_PALETTE, 0.45, 34, true);
}

export function createWallTextures(): WallTextureSet {
  const brick = buildBrick(128);
  const stoneBlock = buildStoneBlock(128);
  const plaster = buildPlaster(128);
  const concrete = buildConcrete(128);
  const woodPlanks = buildWoodPlanks(128);
  return {
    brick,
    stoneBlock,
    plaster,
    concrete,
    woodPlanks,
    dispose: () => {
      brick.dispose();
      stoneBlock.dispose();
      plaster.dispose();
      concrete.dispose();
      woodPlanks.dispose();
    },
  };
}
