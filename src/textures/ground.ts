/**
 * Procedural gritty ground textures & neutral tiling grime detail overlay.
 * Variants (grass, dirt, mud, gravel, snow, rock, sand) derive from shared noise
 * generators + palette tints so startup stays well under 1 second.
 */

import * as THREE from 'three';
import { hash2D, tileableNoise2D } from '../core/noise';
import { EARTHY_TERRAIN_PALETTE, STONE_PALETTE } from '../style/palettes';
import { fillGroundBiomeBuffer, GROUND_BIOME_PRESETS, type GroundBiomeId } from './groundData';
import { applyGrime, finalizePixelTexture, makeCanvas, makeNearestTexture } from './texUtils';

export interface GroundTextureSet {
  grimeOverlay: THREE.CanvasTexture;
  forestCanopy: THREE.CanvasTexture;
  forestFloor: THREE.CanvasTexture;
  grass: THREE.CanvasTexture;
  dirt: THREE.CanvasTexture;
  mud: THREE.CanvasTexture;
  gravel: THREE.CanvasTexture;
  snow: THREE.CanvasTexture;
  rock: THREE.CanvasTexture;
  sand: THREE.CanvasTexture;
  stoneFloor: THREE.CanvasTexture;
  dispose: () => void;
}

function buildGrimeOverlay(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const coarse = tileableNoise2D((x / size) * 6, (y / size) * 6, 6, 6, 201);
      const med = tileableNoise2D((x / size) * 16, (y / size) * 16, 16, 16, 307);
      const fine = hash2D(x, y, 409);
      const crack = Math.abs(tileableNoise2D((x / size) * 12, (y / size) * 12, 12, 12, 511) - 0.5) < 0.03 ? -0.18 : 0;
      const lum = Math.max(0.56, Math.min(1.0, 0.8 + (coarse - 0.5) * 0.24 + (med - 0.5) * 0.2 + (fine - 0.5) * 0.14 + crack));
      d[idx] = Math.round(lum * 252);
      d[idx + 1] = Math.round(lum * 246);
      d[idx + 2] = Math.round(lum * 234);
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, true, true);
}

function buildBiomeGround(biome: GroundBiomeId, size = 128): THREE.CanvasTexture {
  const preset = GROUND_BIOME_PRESETS[biome];
  const palette = preset.useStonePalette ? STONE_PALETTE : EARTHY_TERRAIN_PALETTE;
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  fillGroundBiomeBuffer(img.data, size, biome);
  applyGrime(img.data, size, size, preset.seed + 71, 0.3);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, palette, 0.45, 42, true);
}

function buildStoneFloor(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const tile = 32;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const gx = Math.floor(x / tile);
      const gy = Math.floor(y / tile);
      const lx = x % tile;
      const ly = y % tile;
      const edge = lx < 2 || ly < 2 || lx > tile - 2 || ly > tile - 2;
      const mossMask = tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 601);
      const slabVar = (hash2D(gx, gy, 613) - 0.5) * 24;
      const grit = (tileableNoise2D((x / size) * 16, (y / size) * 16, 16, 16, 619) - 0.5) * 32;
      const bevel = (lx < 4 || ly < 4) && !edge ? 16 : (lx > tile - 5 || ly > tile - 5) && !edge ? -18 : 0;
      const base = edge ? 30 : 78 + slabVar + grit + bevel;
      const moss = edge && mossMask > 0.48 ? 22 : mossMask > 0.72 ? 12 : 0;
      d[idx] = Math.max(0, Math.min(255, base - moss * 0.4));
      d[idx + 1] = Math.max(0, Math.min(255, base - 4 + moss));
      d[idx + 2] = Math.max(0, Math.min(255, base - 10 - moss * 0.5));
      d[idx + 3] = 255;
    }
  }
  applyGrime(d, size, size, 631, 0.35);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, STONE_PALETTE, 0.5, 40, true);
}

function buildForestCanopyTexture(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  // Deep self-shadowed canopy base
  ctx.fillStyle = 'rgb(20, 32, 16)';
  ctx.fillRect(0, 0, size, size);

  // Tileable overlapping tree crowns (3x3 wrapped stamps) with upper highlight & lower shadow relief
  const crownCount = 96;
  for (let i = 0; i < crownCount; i++) {
    const cx = hash2D(i, 1, 7411) * size;
    const cy = hash2D(i, 2, 7417) * size;
    const rad = 5 + hash2D(i, 3, 7433) * 7;
    const tint = hash2D(i, 4, 7451);
    const darkR = Math.round(22 + tint * 16);
    const darkG = Math.round(36 + tint * 22);
    const darkB = Math.round(18 + tint * 10);
    const litR = Math.round(42 + tint * 24);
    const litG = Math.round(64 + tint * 28);
    const litB = Math.round(28 + tint * 14);

    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const px = cx + ox * size;
        const py = cy + oy * size;
        if (px < -rad * 2 || px > size + rad * 2 || py < -rad * 2 || py > size + rad * 2) continue;
        // Shadow drop underneath crown for vertical fake relief
        ctx.fillStyle = 'rgb(14, 22, 11)';
        ctx.beginPath();
        ctx.arc(px + 1.5, py + 2.5, rad * 1.05, 0, Math.PI * 2);
        ctx.fill();
        // Crown body
        ctx.fillStyle = `rgb(${darkR},${darkG},${darkB})`;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fill();
        // Sunlit top-left tuft highlight
        ctx.fillStyle = `rgb(${litR},${litG},${litB})`;
        ctx.beginPath();
        ctx.arc(px - rad * 0.22, py - rad * 0.25, rad * 0.56, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  const img = ctx.getImageData(0, 0, size, size);
  applyGrime(img.data, size, size, 7477, 0.28);
  ctx.putImageData(img, 0, 0);
  return finalizePixelTexture(canvas, ctx, EARTHY_TERRAIN_PALETTE, 0.35, 24, true);
}

function buildForestFloorTexture(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const humus = tileableNoise2D((x / size) * 6, (y / size) * 6, 6, 6, 7507);
      const moss = tileableNoise2D((x / size) * 10, (y / size) * 10, 10, 10, 7517);
      const litter = tileableNoise2D((x / size) * 8, (y / size) * 8, 8, 8, 7529);
      const needle = hash2D(x, y, 7523);
      const isMoss = moss > 0.60;
      const isLeafPatch = !isMoss && litter > 0.44;
      const r = isMoss
        ? 34 + humus * 18 + needle * 10
        : isLeafPatch
          ? 74 + litter * 28 + needle * 14
          : 44 + humus * 20 + needle * 12;
      const g = isMoss
        ? 52 + moss * 24 + needle * 8
        : isLeafPatch
          ? 48 + litter * 18 + needle * 10
          : 38 + humus * 16 + needle * 8;
      const b = isMoss
        ? 24 + humus * 8
        : isLeafPatch
          ? 24 + humus * 10 + needle * 6
          : 22 + humus * 10 + needle * 6;
      d[idx] = Math.round(r);
      d[idx + 1] = Math.round(g);
      d[idx + 2] = Math.round(b);
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // Stamp scattered packed fallen leaves & pine needles wrapped seamlessly
  for (let i = 0; i < 240; i++) {
    const lx = hash2D(i, 1, 7541) * size;
    const ly = hash2D(i, 2, 7547) * size;
    const ang = hash2D(i, 3, 7559) * Math.PI * 2;
    const tone = hash2D(i, 4, 7561);
    ctx.fillStyle = tone > 0.72
      ? 'rgb(106,68,34)'
      : tone > 0.42
        ? 'rgb(84,54,28)'
        : tone > 0.18
          ? 'rgb(64,44,24)'
          : 'rgb(52,58,28)';
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const px = lx + ox * size;
        const py = ly + oy * size;
        if (px < -4 || px > size + 4 || py < -4 || py > size + 4) continue;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(ang);
        ctx.fillRect(-2, -1, 4, 2);
        ctx.restore();
      }
    }
  }

  const out = ctx.getImageData(0, 0, size, size);
  applyGrime(out.data, size, size, 7537, 0.32);
  ctx.putImageData(out, 0, 0);
  return finalizePixelTexture(canvas, ctx, EARTHY_TERRAIN_PALETTE, 0.4, 28, true);
}

export function createGroundTextures(): GroundTextureSet {
  const grimeOverlay = buildGrimeOverlay(128);
  const forestCanopy = buildForestCanopyTexture(128);
  const forestFloor = buildForestFloorTexture(128);
  const grass = buildBiomeGround('grass');
  const dirt = buildBiomeGround('dirt');
  const mud = buildBiomeGround('mud');
  const gravel = buildBiomeGround('gravel');
  const snow = buildBiomeGround('snow');
  const rock = buildBiomeGround('rock');
  const sand = buildBiomeGround('sand');
  const stoneFloor = buildStoneFloor(128);

  return {
    grimeOverlay,
    forestCanopy,
    forestFloor,
    grass,
    dirt,
    mud,
    gravel,
    snow,
    rock,
    sand,
    stoneFloor,
    dispose: () => {
      grimeOverlay.dispose();
      forestCanopy.dispose();
      forestFloor.dispose();
      grass.dispose();
      dirt.dispose();
      mud.dispose();
      gravel.dispose();
      snow.dispose();
      rock.dispose();
      sand.dispose();
      stoneFloor.dispose();
    },
  };
}
