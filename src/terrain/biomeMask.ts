/**
 * Pure biome mask builder (forest, grass, rock, soil, sand, water).
 * - Never renders satellite imagery; uses imagery strictly as data with OSM vectors.
 * - OSM always wins over imagery.
 * - Shadows, clouds, roads, buildings, and farmland are treated as UNKNOWN and filled
 *   iteratively from nearest valid neighbors (fallback: altitude & slope).
 * ZERO Three.js or DOM imports.
 */

import { latLonToWorld, type WorldOrigin } from '../core/geo';
import { clamp } from '../core/math';
import { sampleImageryMosaic } from './heightfield';
import type { RgbaImage } from '../data/types';
import {
  BIOME_FOREST,
  BIOME_GRASS,
  BIOME_ROCK,
  BIOME_SAND,
  BIOME_SOIL,
  BIOME_UNKNOWN,
  BIOME_WATER,
  type BiomeCode,
  type MapAreaOsmData,
} from './mapTypes';

interface Pt2 {
  x: number;
  z: number;
}

function worldToGrid(wx: number, wz: number, sizeM: number, gridSize: number): Pt2 {
  const half = sizeM * 0.5;
  return {
    x: ((wx + half) / sizeM) * (gridSize - 1),
    z: ((wz + half) / sizeM) * (gridSize - 1),
  };
}

function rasterizePoly(
  mask: Uint8Array,
  gridSize: number,
  outer: ReadonlyArray<Pt2>,
  inners: ReadonlyArray<ReadonlyArray<Pt2>> | undefined,
  val: number,
): void {
  if (outer.length < 3) return;
  let minZ = gridSize;
  let maxZ = -1;
  for (let i = 0; i < outer.length; i++) {
    if (outer[i].z < minZ) minZ = outer[i].z;
    if (outer[i].z > maxZ) maxZ = outer[i].z;
  }
  const z0 = Math.max(0, Math.floor(minZ));
  const z1 = Math.min(gridSize - 1, Math.ceil(maxZ));
  const rings: ReadonlyArray<Pt2>[] = inners && inners.length > 0 ? [outer, ...inners] : [outer];

  for (let gz = z0; gz <= z1; gz++) {
    const sz = gz + 0.5;
    const xs: number[] = [];
    for (let r = 0; r < rings.length; r++) {
      const poly = rings[r];
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i];
        const b = poly[j];
        if ((a.z <= sz && b.z > sz) || (b.z <= sz && a.z > sz)) {
          xs.push(a.x + ((sz - a.z) * (b.x - a.x)) / (b.z - a.z));
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const row = gz * gridSize;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xStart = Math.max(0, Math.ceil(xs[k] - 0.5));
      const xEnd = Math.min(gridSize - 1, Math.floor(xs[k + 1] - 0.5));
      for (let gx = xStart; gx <= xEnd; gx++) {
        mask[row + gx] = val;
      }
    }
  }
}

function classifyImageryPixel(r: number, g: number, b: number, slopeDeg: number): BiomeCode {
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const lum = r * 0.299 + g * 0.587 + b * 0.114;
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

  // Clouds (bright & desaturated) -> unknown so neighbors fill naturally
  if (lum > 188 && sat < 0.22) return BIOME_UNKNOWN;
  // Deep shadows (very dark & low-to-mid saturation) -> unknown
  if (lum < 34 && sat < 0.45) return BIOME_UNKNOWN;

  // Open water
  if (b > g + 6 && b > r + 14 && lum < 140) return BIOME_WATER;

  // Steep slopes tend toward rock
  if (slopeDeg > 34) return BIOME_ROCK;

  // Neutral gray rock vs artificial pavement: only keep as rock when sloped or rugged
  if (sat < 0.14 && lum >= 70 && lum <= 175) {
    return slopeDeg > 16 ? BIOME_ROCK : BIOME_UNKNOWN;
  }

  // Green vegetation
  const exg = 2 * g - r - b;
  if (g >= r * 0.94 && g >= b * 1.04 && exg > 4) {
    // Darker greens -> forest; brighter/lighter greens -> grass
    if (lum < 92) return BIOME_FOREST;
    return BIOME_GRASS;
  }

  // Bright warm tan/yellow -> sand
  if (lum > 142 && r >= g && g > b + 14 && sat > 0.14) return BIOME_SAND;

  // Brown/ochre -> soil
  if (r > g * 1.02 && g > b * 1.04 && lum < 145) return BIOME_SOIL;

  return BIOME_UNKNOWN;
}

/**
 * Iterative neighbor majority fill so clouds, shadows, and suppressed artificial/farm
 * cells seamlessly inherit surrounding natural biomes without sharp artifacts.
 */
function fillUnknownFromNeighbors(
  biome: Uint8Array,
  heights: Float32Array,
  gridSize: number,
  spacingM: number,
  minElev: number,
  maxElev: number,
): void {
  const total = gridSize * gridSize;
  const counts = new Int32Array(7);
  const queued = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  // Seed queue with every UNKNOWN cell adjacent to at least one known land biome
  for (let z = 0; z < gridSize; z++) {
    const row = z * gridSize;
    for (let x = 0; x < gridSize; x++) {
      const idx = row + x;
      if (biome[idx] !== BIOME_UNKNOWN) continue;
      let touch = false;
      if (x > 0 && biome[idx - 1] !== BIOME_UNKNOWN && biome[idx - 1] !== BIOME_WATER) touch = true;
      else if (x + 1 < gridSize && biome[idx + 1] !== BIOME_UNKNOWN && biome[idx + 1] !== BIOME_WATER) touch = true;
      else if (z > 0 && biome[idx - gridSize] !== BIOME_UNKNOWN && biome[idx - gridSize] !== BIOME_WATER) touch = true;
      else if (z + 1 < gridSize && biome[idx + gridSize] !== BIOME_UNKNOWN && biome[idx + gridSize] !== BIOME_WATER) touch = true;
      if (touch) {
        queued[idx] = 1;
        queue[tail++] = idx;
      }
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    if (biome[idx] !== BIOME_UNKNOWN) continue;
    const x = idx % gridSize;
    const z = (idx / gridSize) | 0;
    counts.fill(0);
    let found = 0;
    for (let dz = -1; dz <= 1; dz++) {
      const nz = z + dz;
      if (nz < 0 || nz >= gridSize) continue;
      const nRow = nz * gridSize;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dz === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= gridSize) continue;
        const c = biome[nRow + nx];
        if (c !== BIOME_UNKNOWN && c !== BIOME_WATER) {
          counts[c]++;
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
      // Push unknown cardinal neighbors
      if (x > 0 && biome[idx - 1] === BIOME_UNKNOWN && !queued[idx - 1]) { queued[idx - 1] = 1; queue[tail++] = idx - 1; }
      if (x + 1 < gridSize && biome[idx + 1] === BIOME_UNKNOWN && !queued[idx + 1]) { queued[idx + 1] = 1; queue[tail++] = idx + 1; }
      if (z > 0 && biome[idx - gridSize] === BIOME_UNKNOWN && !queued[idx - gridSize]) { queued[idx - gridSize] = 1; queue[tail++] = idx - gridSize; }
      if (z + 1 < gridSize && biome[idx + gridSize] === BIOME_UNKNOWN && !queued[idx + gridSize]) { queued[idx + gridSize] = 1; queue[tail++] = idx + gridSize; }
    }
  }

  // Fallback for any huge completely masked region using slope + altitude
  const span = Math.max(1, maxElev - minElev);
  for (let z = 0; z < gridSize; z++) {
    const row = z * gridSize;
    const zn = Math.max(0, z - 1);
    const zs = Math.min(gridSize - 1, z + 1);
    for (let x = 0; x < gridSize; x++) {
      const idx = row + x;
      if (biome[idx] !== BIOME_UNKNOWN) continue;
      const xw = Math.max(0, x - 1);
      const xe = Math.min(gridSize - 1, x + 1);
      const dhdx = (heights[row + xe] - heights[row + xw]) / Math.max(1, (xe - xw) * spacingM);
      const dhdz = (heights[zs * gridSize + x] - heights[zn * gridSize + x]) / Math.max(1, (zs - zn) * spacingM);
      const slopeDeg = (Math.atan(Math.hypot(dhdx, dhdz)) * 180) / Math.PI;
      const altNorm = (heights[idx] - minElev) / span;
      if (slopeDeg > 28 || altNorm > 0.85) biome[idx] = BIOME_ROCK;
      else if (altNorm < 0.04) biome[idx] = BIOME_SAND;
      else biome[idx] = BIOME_GRASS;
    }
  }
}

export function buildBiomeMask(
  imageryTiles: Map<string, RgbaImage>,
  heights: Float32Array,
  waterMask: Uint8Array,
  gridSize: number,
  sizeM: number,
  spacingM: number,
  minElev: number,
  maxElev: number,
  origin: WorldOrigin,
  osm: MapAreaOsmData,
  onProgress?: (frac: number) => void,
): Uint8Array {
  const total = gridSize * gridSize;
  const biome = new Uint8Array(total);
  const rgb: [number, number, number] = [0, 0, 0];
  const half = sizeM * 0.5;

  // 1. First pass: imagery classification (strictly as data; shadows/clouds/pavement -> UNKNOWN)
  for (let z = 0; z < gridSize; z++) {
    const wz = -half + (z / (gridSize - 1)) * sizeM;
    const row = z * gridSize;
    const zn = Math.max(0, z - 1);
    const zs = Math.min(gridSize - 1, z + 1);
    for (let x = 0; x < gridSize; x++) {
      const idx = row + x;
      const wx = -half + (x / (gridSize - 1)) * sizeM;
      const xw = Math.max(0, x - 1);
      const xe = Math.min(gridSize - 1, x + 1);
      const dhdx = (heights[row + xe] - heights[row + xw]) / Math.max(1, (xe - xw) * spacingM);
      const dhdz = (heights[zs * gridSize + x] - heights[zn * gridSize + x]) / Math.max(1, (zs - zn) * spacingM);
      const slopeDeg = (Math.atan(Math.hypot(dhdx, dhdz)) * 180) / Math.PI;

      if (sampleImageryMosaic(imageryTiles, origin, wx, wz, rgb)) {
        biome[idx] = classifyImageryPixel(rgb[0], rgb[1], rgb[2], slopeDeg);
      } else {
        biome[idx] = BIOME_UNKNOWN;
      }
    }
    if (onProgress && (z & 63) === 0) onProgress(0.45 * (z / gridSize));
  }

  // 2. Suppress baked artificial & agricultural areas from OSM (treated as UNKNOWN so they rewild)
  const suppressMask = new Uint8Array(total);
  const project = (pts: ReadonlyArray<{ lat: number; lon: number }>) =>
    pts.map((p) => {
      const wp = latLonToWorld(p.lat, p.lon, origin);
      return worldToGrid(wp.x, wp.z, sizeM, gridSize);
    });

  for (const area of osm.areas) {
    rasterizePoly(suppressMask, gridSize, project(area.polygon), area.innerPolygons?.map(project), 1);
  }
  for (const agri of osm.agricultural) {
    rasterizePoly(suppressMask, gridSize, project(agri.polygon), agri.innerPolygons?.map(project), 1);
  }
  for (let i = 0; i < total; i++) {
    if (suppressMask[i]) biome[i] = BIOME_UNKNOWN;
  }

  // 3. OSM natural biomes & woodland WIN OVER imagery
  for (const w of osm.woodland) {
    const code = w.kind === 'scrub' ? BIOME_GRASS : BIOME_FOREST;
    rasterizePoly(biome, gridSize, project(w.polygon), w.innerPolygons?.map(project), code);
  }
  for (const nb of osm.naturalBiomes) {
    let code: BiomeCode = BIOME_GRASS;
    if (nb.kind === 'sand' || nb.kind === 'beach') code = BIOME_SAND;
    else if (nb.kind === 'rock' || nb.kind === 'scree') code = BIOME_ROCK;
    else if (nb.kind === 'soil') code = BIOME_SOIL;
    else code = BIOME_GRASS;
    rasterizePoly(biome, gridSize, project(nb.polygon), nb.innerPolygons?.map(project), code);
  }

  // 4. OSM water always wins
  for (let i = 0; i < total; i++) {
    if (waterMask[i]) biome[i] = BIOME_WATER;
  }

  onProgress?.(0.65);

  // 5. Fill unknown cells (clouds, shadows, suppressed artificial/farm zones) from neighbors
  fillUnknownFromNeighbors(biome, heights, gridSize, spacingM, minElev, maxElev);

  // 6. Keep waterMask cells authoritative after fill
  for (let i = 0; i < total; i++) {
    if (waterMask[i]) biome[i] = BIOME_WATER;
  }

  // 7. Gentle sandy shoreline ring immediately bordering water on flat ground
  const shoreCopy = new Uint8Array(biome);
  for (let z = 1; z < gridSize - 1; z++) {
    const row = z * gridSize;
    for (let x = 1; x < gridSize - 1; x++) {
      const idx = row + x;
      if (waterMask[idx] || biome[idx] === BIOME_ROCK || biome[idx] === BIOME_FOREST) continue;
      if (
        waterMask[idx - 1] || waterMask[idx + 1] ||
        waterMask[idx - gridSize] || waterMask[idx + gridSize]
      ) {
        const slope =
          Math.abs(heights[idx + 1] - heights[idx - 1]) +
          Math.abs(heights[idx + gridSize] - heights[idx - gridSize]);
        if (slope < spacingM * 1.1) {
          shoreCopy[idx] = BIOME_SAND;
        }
      }
    }
  }
  biome.set(shoreCopy);

  onProgress?.(1.0);
  return biome;
}
