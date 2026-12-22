/**
 * Pure imagery-only biome mask & natural colour template builder (ZERO OSM).
 * - Never displays satellite imagery; uses it strictly as a colour & ground-type template.
 * - Filters out clouds, shadows, buildings, and road-like linear strips -> UNKNOWN.
 * - Fills all UNKNOWN cells smoothly from valid natural neighbors (O(N) BFS frontier)
 *   for both biome codes and the smoothed regional RGB colour tint template.
 * ZERO Three.js or DOM imports.
 */

import type { WorldOrigin } from '../core/geo';
import { clamp } from '../core/math';
import type { RgbaImage } from '../data/types';
import { sampleImageryMosaic } from './heightfield';
import {
  BIOME_FOREST,
  BIOME_GRASS,
  BIOME_ROCK,
  BIOME_SAND,
  BIOME_SOIL,
  BIOME_UNKNOWN,
  COLOR_TEMPLATE_SIZE,
  type BiomeCode,
} from './mapTypes';

export interface BiomeTemplateResult {
  biomeMask: Uint8Array;      // gridSize x gridSize
  colorTintSize: number;      // COLOR_TEMPLATE_SIZE (256)
  colorTintRgb: Uint8Array;   // 256 x 256 x 3 smoothed natural palette tint
  /** Water detection mask strictly for measuring real river width (NEVER displayed). */
  waterDetectMask: Uint8Array; // 256 x 256 (1 = open water)
}

function isRoadLikeLine(
  imgLums: Float32Array,
  imgSats: Float32Array,
  size: number,
  x: number,
  z: number,
): boolean {
  if (x < 2 || z < 2 || x >= size - 2 || z >= size - 2) return false;
  const idx = z * size + x;
  const sat = imgSats[idx];
  const lum = imgLums[idx];
  // Roads/pavements are usually low-saturation and noticeably lighter/flatter than natural ground
  if (sat > 0.16 || lum < 62 || lum > 220) return false;

  // Opposite-side high-contrast ridge test in 4 directions (H, V, Diag1, Diag2)
  const checkAxis = (dx: number, dz: number): boolean => {
    const a = (z - dz) * size + (x - dx);
    const b = (z + dz) * size + (x + dx);
    const d1 = lum - imgLums[a];
    const d2 = lum - imgLums[b];
    const a2 = (z - dz * 2) * size + (x - dx * 2);
    const b2 = (z + dz * 2) * size + (x + dx * 2);
    const contrast = Math.min(Math.abs(d1), Math.abs(d2));
    const wideContrast = Math.min(Math.abs(lum - imgLums[a2]), Math.abs(lum - imgLums[b2]));
    const sameSign = (d1 > 10 && d2 > 10) || (d1 < -12 && d2 < -12);
    return sameSign && (contrast > 14 || wideContrast > 18);
  };

  return checkAxis(1, 0) || checkAxis(0, 1) || checkAxis(1, 1) || checkAxis(1, -1);
}

function isBuildingLikePatch(
  r: number,
  g: number,
  b: number,
  lum: number,
  sat: number,
  slopeDeg: number,
  localVar: number,
): boolean {
  if (slopeDeg > 17) return false;
  // Bright gray concrete roofs or stark white flats with crisp local contrast
  if (sat < 0.12 && lum > 110 && lum < 235 && localVar > 16) return true;
  // Terracotta / red-tiled urban roofs on flat ground
  if (r > g + 34 && r > b + 42 && lum > 78 && lum < 178 && localVar > 12) return true;
  return false;
}

function classifyLandPixel(r: number, g: number, b: number, slopeDeg: number): BiomeCode {
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const lum = r * 0.299 + g * 0.587 + b * 0.114;
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

  // Clouds (bright & desaturated) -> UNKNOWN
  if (lum > 185 && sat < 0.24) return BIOME_UNKNOWN;
  // Dark shadowed evergreen vegetation (e.g. mountain pines) should stay forest before shadow reject
  const exg = 2 * g - r - b;
  if (lum >= 16 && lum < 92 && g >= r * 0.94 && g >= b * 1.01 && exg > 2.5) {
    return slopeDeg > 31 ? BIOME_ROCK : BIOME_FOREST;
  }
  // Deep shadows -> UNKNOWN
  if (lum < 34 && sat < 0.45) return BIOME_UNKNOWN;
  // Do NOT extract water from imagery — water comes strictly from heightmap hydrology
  if (b > g + 8 && b > r + 16 && lum < 138) return BIOME_UNKNOWN;

  // Steep slopes -> rock
  if (slopeDeg > 30) return BIOME_ROCK;

  // Neutral gray rock only on sloped/rugged ground (flat gray is likely road/roof)
  if (sat < 0.14 && lum >= 65 && lum <= 180) {
    return slopeDeg > 16 ? BIOME_ROCK : BIOME_UNKNOWN;
  }

  // Green vegetation (sunlit meadow/forest)
  if (g >= r * 0.93 && g >= b * 1.02 && exg > 3) {
    return lum < 94 ? BIOME_FOREST : BIOME_GRASS;
  }

  // Warm bright tan -> sand
  if (lum > 140 && r >= g && g > b + 14 && sat > 0.14) return BIOME_SAND;

  // Brown/ochre -> soil
  if (r > g * 1.02 && g > b * 1.04 && lum < 148) return BIOME_SOIL;

  return BIOME_UNKNOWN;
}

/** O(N) BFS frontier majority fill for biome codes AND smoothed natural RGB tint. */
function fillUnknownBiomeAndTint(
  biome: Uint8Array,
  tintRgb: Uint8Array,
  heights: Float32Array,
  size: number,
  spacingM: number,
  minElev: number,
  maxElev: number,
): void {
  const total = size * size;
  const counts = new Int32Array(7);
  const queued = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  for (let z = 0; z < size; z++) {
    const row = z * size;
    for (let x = 0; x < size; x++) {
      const idx = row + x;
      if (biome[idx] !== BIOME_UNKNOWN) continue;
      if (
        (x > 0 && biome[idx - 1] !== BIOME_UNKNOWN) ||
        (x + 1 < size && biome[idx + 1] !== BIOME_UNKNOWN) ||
        (z > 0 && biome[idx - size] !== BIOME_UNKNOWN) ||
        (z + 1 < size && biome[idx + size] !== BIOME_UNKNOWN)
      ) {
        queued[idx] = 1;
        queue[tail++] = idx;
      }
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    if (biome[idx] !== BIOME_UNKNOWN) continue;
    const x = idx % size;
    const z = (idx / size) | 0;
    counts.fill(0);
    let found = 0;
    let sr = 0;
    let sg = 0;
    let sb = 0;

    for (let dz = -1; dz <= 1; dz++) {
      const nz = z + dz;
      if (nz < 0 || nz >= size) continue;
      const nRow = nz * size;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dz === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= size) continue;
        const ni = nRow + nx;
        const c = biome[ni];
        if (c !== BIOME_UNKNOWN) {
          counts[c]++;
          sr += tintRgb[ni * 3];
          sg += tintRgb[ni * 3 + 1];
          sb += tintRgb[ni * 3 + 2];
          found++;
        }
      }
    }

    if (found > 0) {
      let bestCode = BIOME_GRASS;
      let bestCnt = -1;
      for (let c = 1; c <= 5; c++) {
        if (counts[c] > bestCnt) {
          bestCnt = counts[c];
          bestCode = c;
        }
      }
      biome[idx] = bestCode;
      tintRgb[idx * 3] = Math.round(sr / found);
      tintRgb[idx * 3 + 1] = Math.round(sg / found);
      tintRgb[idx * 3 + 2] = Math.round(sb / found);

      if (x > 0 && biome[idx - 1] === BIOME_UNKNOWN && !queued[idx - 1]) { queued[idx - 1] = 1; queue[tail++] = idx - 1; }
      if (x + 1 < size && biome[idx + 1] === BIOME_UNKNOWN && !queued[idx + 1]) { queued[idx + 1] = 1; queue[tail++] = idx + 1; }
      if (z > 0 && biome[idx - size] === BIOME_UNKNOWN && !queued[idx - size]) { queued[idx - size] = 1; queue[tail++] = idx - size; }
      if (z + 1 < size && biome[idx + size] === BIOME_UNKNOWN && !queued[idx + size]) { queued[idx + size] = 1; queue[tail++] = idx + size; }
    }
  }

  // Fallback for any huge cloud-covered/missing area using slope + altitude
  const span = Math.max(1, maxElev - minElev);
  for (let z = 0; z < size; z++) {
    const row = z * size;
    const zn = Math.max(0, z - 1);
    const zs = Math.min(size - 1, z + 1);
    for (let x = 0; x < size; x++) {
      const idx = row + x;
      if (biome[idx] !== BIOME_UNKNOWN) continue;
      const xw = Math.max(0, x - 1);
      const xe = Math.min(size - 1, x + 1);
      const dhdx = (heights[row + xe] - heights[row + xw]) / Math.max(1, (xe - xw) * spacingM);
      const dhdz = (heights[zs * size + x] - heights[zn * size + x]) / Math.max(1, (zs - zn) * spacingM);
      const slopeDeg = (Math.atan(Math.hypot(dhdx, dhdz)) * 180) / Math.PI;
      const altNorm = (heights[idx] - minElev) / span;
      if (slopeDeg > 26 || (altNorm > 0.92 && slopeDeg > 16)) {
        biome[idx] = BIOME_ROCK;
        tintRgb[idx * 3] = 128; tintRgb[idx * 3 + 1] = 124; tintRgb[idx * 3 + 2] = 118;
      } else if (altNorm < 0.04) {
        biome[idx] = BIOME_SAND;
        tintRgb[idx * 3] = 186; tintRgb[idx * 3 + 1] = 172; tintRgb[idx * 3 + 2] = 132;
      } else {
        biome[idx] = BIOME_GRASS;
        tintRgb[idx * 3] = 104; tintRgb[idx * 3 + 1] = 126; tintRgb[idx * 3 + 2] = 72;
      }
    }
  }
}

/** 2-pass box blur on the colour tint template so satellite details are completely erased. */
function blurTintRgb(rgb: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  let src: Uint8Array<ArrayBuffer> = new Uint8Array(rgb);
  let dst: Uint8Array<ArrayBuffer> = new Uint8Array(rgb.length);
  for (let pass = 0; pass < 3; pass++) {
    for (let z = 0; z < size; z++) {
      const z0 = Math.max(0, z - 2);
      const z1 = Math.min(size - 1, z + 2);
      for (let x = 0; x < size; x++) {
        const x0 = Math.max(0, x - 2);
        const x1 = Math.min(size - 1, x + 2);
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let cnt = 0;
        for (let nz = z0; nz <= z1; nz++) {
          const row = nz * size;
          for (let nx = x0; nx <= x1; nx++) {
            const o = (row + nx) * 3;
            sr += src[o];
            sg += src[o + 1];
            sb += src[o + 2];
            cnt++;
          }
        }
        const di = (z * size + x) * 3;
        dst[di] = Math.round(sr / cnt);
        dst[di + 1] = Math.round(sg / cnt);
        dst[di + 2] = Math.round(sb / cnt);
      }
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  return src;
}

/**
 * Builds the filtered biome mask (upsampled to gridSize) and smoothed regional RGB tint
 * template (256x256) strictly from satellite imagery + heightmap slope (zero OSM).
 */
export function buildBiomeAndColorTemplate(
  imageryTiles: Map<string, RgbaImage>,
  heights: Float32Array,
  gridSize: number,
  sizeM: number,
  minElev: number,
  maxElev: number,
  origin: WorldOrigin,
  onProgress?: (frac: number) => void,
): BiomeTemplateResult {
  const tplSize = COLOR_TEMPLATE_SIZE;
  const tplTotal = tplSize * tplSize;
  const tplSpacingM = sizeM / (tplSize - 1);
  const half = sizeM * 0.5;

  const tplHeights = new Float32Array(tplTotal);
  const tplRawRgb = new Uint8Array(tplTotal * 3);
  const tplLum = new Float32Array(tplTotal);
  const tplSat = new Float32Array(tplTotal);
  const tplBiome = new Uint8Array(tplTotal);
  const rgb: [number, number, number] = [0, 0, 0];

  // 1. Sample imagery & elevation onto the 256x256 template grid
  for (let z = 0; z < tplSize; z++) {
    const wz = -half + (z / (tplSize - 1)) * sizeM;
    const hRow = Math.min(gridSize - 1, Math.round((z / (tplSize - 1)) * (gridSize - 1))) * gridSize;
    for (let x = 0; x < tplSize; x++) {
      const wx = -half + (x / (tplSize - 1)) * sizeM;
      const hx = Math.min(gridSize - 1, Math.round((x / (tplSize - 1)) * (gridSize - 1)));
      const idx = z * tplSize + x;
      tplHeights[idx] = heights[hRow + hx];
      if (sampleImageryMosaic(imageryTiles, origin, wx, wz, rgb)) {
        const r = rgb[0];
        const g = rgb[1];
        const b = rgb[2];
        tplRawRgb[idx * 3] = r;
        tplRawRgb[idx * 3 + 1] = g;
        tplRawRgb[idx * 3 + 2] = b;
        const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
        tplLum[idx] = r * 0.299 + g * 0.587 + b * 0.114;
        tplSat[idx] = maxC > 0 ? (maxC - minC) / maxC : 0;
      } else {
        tplBiome[idx] = BIOME_UNKNOWN;
      }
    }
  }
  onProgress?.(0.35);

  const waterDetectMask = new Uint8Array(tplTotal);

  // 2. Classify pixels while filtering road-like lines & building-like patches
  for (let z = 0; z < tplSize; z++) {
    const row = z * tplSize;
    const zn = Math.max(0, z - 1);
    const zs = Math.min(tplSize - 1, z + 1);
    for (let x = 0; x < tplSize; x++) {
      const idx = row + x;
      const xw = Math.max(0, x - 1);
      const xe = Math.min(tplSize - 1, x + 1);
      const dhdx = (tplHeights[row + xe] - tplHeights[row + xw]) / Math.max(1, (xe - xw) * tplSpacingM);
      const dhdz = (tplHeights[zs * tplSize + x] - tplHeights[zn * tplSize + x]) / Math.max(1, (zs - zn) * tplSpacingM);
      const slopeDeg = (Math.atan(Math.hypot(dhdx, dhdz)) * 180) / Math.PI;

      const lum = tplLum[idx];
      const sat = tplSat[idx];
      const r = tplRawRgb[idx * 3];
      const g = tplRawRgb[idx * 3 + 1];
      const b = tplRawRgb[idx * 3 + 2];

      // Local luminance variation (helps detect crisp building rooftops & flat open water)
      const localVar =
        Math.abs(lum - tplLum[row + xw]) +
        Math.abs(lum - tplLum[row + xe]) +
        Math.abs(lum - tplLum[zn * tplSize + x]) +
        Math.abs(lum - tplLum[zs * tplSize + x]);

      // Water detection strictly for measuring real river width (e.g. wide rivers like the Danube)
      if (slopeDeg < 9 && lum > 10 && lum < 168) {
        const isBlueWater = b > r + 10 && b >= g * 0.92 && lum < 158;
        const isMurkyRiver = lum < 96 && sat < 0.34 && g >= r * 0.86 && b >= r * 0.78 && localVar * 0.5 < 16;
        const isSlateWater = b > r + 4 && sat < 0.28 && lum < 135 && slopeDeg < 6;
        if (isBlueWater || isMurkyRiver || isSlateWater) {
          waterDetectMask[idx] = 1;
        }
      }

      if (isRoadLikeLine(tplLum, tplSat, tplSize, x, z) || isBuildingLikePatch(r, g, b, lum, sat, slopeDeg, localVar * 0.5)) {
        tplBiome[idx] = BIOME_UNKNOWN;
      } else {
        tplBiome[idx] = classifyLandPixel(r, g, b, slopeDeg);
      }
    }
  }
  // Remove isolated 1-pixel water-detection speckles (keep genuine rivers & lakes)
  const cleanWater = new Uint8Array(waterDetectMask);
  for (let z = 1; z < tplSize - 1; z++) {
    const row = z * tplSize;
    for (let x = 1; x < tplSize - 1; x++) {
      const idx = row + x;
      if (waterDetectMask[idx] !== 1) continue;
      const nb =
        waterDetectMask[idx - 1] +
        waterDetectMask[idx + 1] +
        waterDetectMask[idx - tplSize] +
        waterDetectMask[idx + tplSize];
      if (nb < 2) cleanWater[idx] = 0;
    }
  }
  waterDetectMask.set(cleanWater);
  onProgress?.(0.6);

  // 3. Dilate UNKNOWN mask by 1 cell around detected roads/buildings so edges fade cleanly
  const dil = new Uint8Array(tplBiome);
  for (let z = 1; z < tplSize - 1; z++) {
    const row = z * tplSize;
    for (let x = 1; x < tplSize - 1; x++) {
      const idx = row + x;
      if (tplBiome[idx] === BIOME_UNKNOWN) {
        dil[idx - 1] = BIOME_UNKNOWN;
        dil[idx + 1] = BIOME_UNKNOWN;
        dil[idx - tplSize] = BIOME_UNKNOWN;
        dil[idx + tplSize] = BIOME_UNKNOWN;
      }
    }
  }
  tplBiome.set(dil);

  // 4. Fill UNKNOWN biome & colour template cells from valid natural neighbors
  fillUnknownBiomeAndTint(tplBiome, tplRawRgb, tplHeights, tplSize, tplSpacingM, minElev, maxElev);
  onProgress?.(0.8);

  // 5. Heavily blur RGB tint so NO imagery shapes/lines ever survive — only regional colour palette
  const colorTintRgb = blurTintRgb(tplRawRgb, tplSize);

  // Slightly normalize saturation/brightness so procedural PS1 textures stay crisp & gritty
  for (let i = 0; i < tplTotal; i++) {
    const o = i * 3;
    const avg = (colorTintRgb[o] + colorTintRgb[o + 1] + colorTintRgb[o + 2]) / 3;
    colorTintRgb[o] = clamp(Math.round(avg + (colorTintRgb[o] - avg) * 0.85), 42, 235);
    colorTintRgb[o + 1] = clamp(Math.round(avg + (colorTintRgb[o + 1] - avg) * 0.85), 42, 235);
    colorTintRgb[o + 2] = clamp(Math.round(avg + (colorTintRgb[o + 2] - avg) * 0.85), 42, 235);
  }

  // 6. Nearest-upsample 256x256 biome mask to full gridSize
  const biomeMask = new Uint8Array(gridSize * gridSize);
  for (let z = 0; z < gridSize; z++) {
    const sz = Math.min(tplSize - 1, Math.round((z / (gridSize - 1)) * (tplSize - 1))) * tplSize;
    const row = z * gridSize;
    for (let x = 0; x < gridSize; x++) {
      const sx = Math.min(tplSize - 1, Math.round((x / (gridSize - 1)) * (tplSize - 1)));
      biomeMask[row + x] = tplBiome[sz + sx];
    }
  }

  onProgress?.(1.0);
  return {
    biomeMask,
    colorTintSize: tplSize,
    colorTintRgb,
    waterDetectMask,
  };
}
