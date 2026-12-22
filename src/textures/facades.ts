/**
 * Procedural building facade window strip textures (unlit + emissive night mask) and worn doors.
 */

import * as THREE from 'three';
import { hash2D } from '../core/noise';
import { applyGrime, makeCanvas, makeNearestTexture } from './texUtils';

export interface FacadeTextureSet {
  windowsEmissive: THREE.CanvasTexture;
  door: THREE.CanvasTexture;
  dispose: () => void;
}

function buildWindowStrip(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, size, size);

  const cols = 4;
  const rows = 4;
  const cw = size / cols;
  const ch = size / rows;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const lit = hash2D(c, r, 4517) > 0.58;
      if (!lit) continue;
      const warm = hash2D(c, r, 4523) > 0.35;
      ctx.fillStyle = warm ? '#d8a454' : '#78929e';
      ctx.fillRect(c * cw + 8, r * ch + 6, cw - 16, ch - 12);
      // Mullion cross
      ctx.fillStyle = '#181410';
      ctx.fillRect(c * cw + cw * 0.5 - 1, r * ch + 6, 2, ch - 12);
      ctx.fillRect(c * cw + 8, r * ch + ch * 0.5 - 1, cw - 16, 2);
    }
  }
  return makeNearestTexture(canvas, true, true);
}

function buildDoor(size = 64): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  ctx.fillStyle = '#4a3422';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#2d1e14';
  ctx.fillRect(0, 0, size, 4);
  ctx.fillRect(0, 0, 4, size);
  ctx.fillRect(size - 4, 0, 4, size);
  ctx.fillRect(10, 10, size - 20, 20);
  ctx.fillRect(10, 36, size - 20, 22);
  ctx.fillStyle = '#7e705a';
  ctx.fillRect(size - 12, 32, 4, 4);
  const img = ctx.getImageData(0, 0, size, size);
  applyGrime(img.data, size, size, 4561, 0.35);
  ctx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

export function createFacadeTextures(): FacadeTextureSet {
  const windowsEmissive = buildWindowStrip(128);
  const door = buildDoor(64);
  return {
    windowsEmissive,
    door,
    dispose: () => {
      windowsEmissive.dispose();
      door.dispose();
    },
  };
}
