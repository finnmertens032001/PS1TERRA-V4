/**
 * Procedural gritty prop textures: rusted riveted metal, stenciled wooden crate, weathered boulder.
 */

import * as THREE from 'three';
import { hash2D, tileableNoise2D } from '../core/noise';
import { RUST_METAL_PALETTE, STONE_PALETTE, WOOD_PALETTE } from '../style/palettes';
import { applyGrime, applySeamAO, finalizePixelTexture, makeCanvas } from './texUtils';

export interface PropTextureSet {
  rustedMetal: THREE.CanvasTexture;
  crate: THREE.CanvasTexture;
  boulder: THREE.CanvasTexture;
  dispose: () => void;
}

function buildRustedMetal(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const n = tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 1013);
      const streak = tileableNoise2D((x / size) * 16, (y / size) * 3, 16, 3, 1021);
      const rust = n > 0.54 || streak > 0.7 ? Math.max(0, (n - 0.45) * 1.8) : 0;
      const seam = x < 3 || y < 3 || x > size - 4 || y > size - 4 || Math.abs(x - size / 2) < 2;
      const boltX = x % 32 === 6 || x % 32 === 26;
      const boltY = y % 32 === 6 || y % 32 === 26;
      const isBolt = boltX && boltY;
      let r = 82 + (n - 0.5) * 26;
      let g = 78 + (n - 0.5) * 24;
      let b = 74 + (n - 0.5) * 24;
      r = r * (1 - rust) + 124 * rust;
      g = g * (1 - rust) + 60 * rust;
      b = b * (1 - rust) + 32 * rust;
      if (seam) {
        r *= 0.48;
        g *= 0.48;
        b *= 0.48;
      }
      if (isBolt) {
        r += 34;
        g += 30;
        b += 26;
      }
      d[idx] = Math.max(0, Math.min(255, r));
      d[idx + 1] = Math.max(0, Math.min(255, g));
      d[idx + 2] = Math.max(0, Math.min(255, b));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 1031, 0.35);
  applySeamAO(d, size, size, 6, 0.4);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, RUST_METAL_PALETTE, 0.48, 36, true);
}

function buildCrate(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  ctx.fillStyle = '#5c4128';
  ctx.fillRect(0, 0, size, size);

  // Horizontal planks
  for (let i = 0; i < 6; i++) {
    const py = Math.floor((i * size) / 6);
    const shade = 68 + Math.round((hash2D(i, 3, 1103) - 0.5) * 26);
    ctx.fillStyle = `rgb(${shade + 12}, ${shade - 8}, ${shade - 26})`;
    ctx.fillRect(0, py + 2, size, Math.floor(size / 6) - 2);
    ctx.fillStyle = '#24180f';
    ctx.fillRect(0, py, size, 2);
  }

  // Framing beams + diagonal brace
  ctx.fillStyle = '#6c4d30';
  ctx.fillRect(0, 0, size, 12);
  ctx.fillRect(0, size - 12, size, 12);
  ctx.fillRect(0, 0, 12, size);
  ctx.fillRect(size - 12, 0, 12, size);

  ctx.strokeStyle = '#64462b';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(12, 12);
  ctx.lineTo(size - 12, size - 12);
  ctx.stroke();

  // Stenciled marking
  ctx.fillStyle = 'rgba(28, 22, 14, 0.72)';
  ctx.font = 'bold 20px monospace';
  ctx.fillText('07-A', 22, 42);
  ctx.fillRect(22, 48, 42, 3);

  // Corner nail heads
  ctx.fillStyle = '#2a221c';
  for (const [nx, ny] of [
    [6, 6], [size - 9, 6], [6, size - 9], [size - 9, size - 9],
  ]) {
    ctx.fillRect(nx, ny, 3, 3);
  }

  const img = ctx.getImageData(0, 0, size, size);
  applyGrime(img.data, size, size, 1117, 0.34);
  applySeamAO(img.data, size, size, 10, 0.45);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, WOOD_PALETTE, 0.42, 36, false);
}

function buildBoulder(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const strata = tileableNoise2D((x / size) * 4, (y / size) * 10, 4, 10, 1201);
      const pit = tileableNoise2D((x / size) * 16, (y / size) * 16, 16, 16, 1213);
      const lichen = strata > 0.68 && y < size * 0.55 ? 20 : 0;
      const base = 54 + strata * 52 + (pit - 0.5) * 32;
      d[idx] = Math.max(0, Math.min(255, base - lichen * 0.3));
      d[idx + 1] = Math.max(0, Math.min(255, base - 4 + lichen));
      d[idx + 2] = Math.max(0, Math.min(255, base - 10 - lichen * 0.3));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 1223, 0.35);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.48, 42, true);
}

export function createPropTextures(): PropTextureSet {
  const rustedMetal = buildRustedMetal(128);
  const crate = buildCrate(128);
  const boulder = buildBoulder(128);
  return {
    rustedMetal,
    crate,
    boulder,
    dispose: () => {
      rustedMetal.dispose();
      crate.dispose();
      boulder.dispose();
    },
  };
}
