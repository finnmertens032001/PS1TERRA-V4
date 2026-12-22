/**
 * Pure OSM-first hydrology carving:
 * - Each lake polygon gets its own flat water level
 * - Rivers and streams are ordered strictly downhill (monotonically non-increasing)
 * - Beds carve smoothly deeper away from shore with smooth banks
 * - Supports OSM coastlines / sea areas (right-hand rule: land left, water right)
 * ZERO Three.js or DOM imports.
 */

import { latLonToWorld, type WorldOrigin } from '../core/geo';
import { clamp } from '../core/math';
import { sampleHeightfieldWorld } from './heightfield';
import type { MapAreaOsmData, MapRiverPath, MapWaterPoly } from './mapTypes';

export interface HydrologyResult {
  /** Positive bed carve depth per cell (0 on dry land). */
  waterDepth: Float32Array;
  /** Base water surface elevation (NaN on dry land). */
  waterSurface: Float32Array;
  /** Binary water mask (1 = OSM water/sea, 0 = land). */
  waterMask: Uint8Array;
  lakes: MapWaterPoly[];
  rivers: MapRiverPath[];
}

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

function rasterizePolygonMask(
  mask: Uint8Array,
  gridSize: number,
  poly: ReadonlyArray<Pt2>,
  val: number,
): void {
  if (poly.length < 3) return;
  let minZ = gridSize;
  let maxZ = -1;
  for (let i = 0; i < poly.length; i++) {
    if (poly[i].z < minZ) minZ = poly[i].z;
    if (poly[i].z > maxZ) maxZ = poly[i].z;
  }
  const z0 = Math.max(0, Math.floor(minZ));
  const z1 = Math.min(gridSize - 1, Math.ceil(maxZ));

  for (let gz = z0; gz <= z1; gz++) {
    const sz = gz + 0.5;
    const xs: number[] = [];
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i];
      const b = poly[j];
      if ((a.z <= sz && b.z > sz) || (b.z <= sz && a.z > sz)) {
        xs.push(a.x + ((sz - a.z) * (b.x - a.x)) / (b.z - a.z));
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

function smoothBank(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

/** Computes a cheap bounded Chamfer distance from shore inside marked lake cells (in cells). */
function lakeDepthPass(
  lakeMask: Uint8Array,
  lakeLevel: Float32Array,
  gridSize: number,
  spacingM: number,
  waterDepth: Float32Array,
  waterSurface: Float32Array,
  waterMask: Uint8Array,
  maxDepthM: number,
  bankWidthM: number,
): void {
  const maxCells = Math.max(2, Math.ceil(bankWidthM / spacingM));
  // 2-pass approximate distance transform (fast, O(n))
  const dist = new Uint16Array(gridSize * gridSize);
  const INF = 65000;
  for (let i = 0; i < dist.length; i++) {
    dist[i] = lakeMask[i] ? INF : 0;
  }

  for (let z = 0; z < gridSize; z++) {
    const row = z * gridSize;
    for (let x = 0; x < gridSize; x++) {
      const idx = row + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, dist[idx - 1] + 1);
      if (z > 0) {
        d = Math.min(d, dist[idx - gridSize] + 1);
        if (x > 0) d = Math.min(d, dist[idx - gridSize - 1] + 1);
        if (x + 1 < gridSize) d = Math.min(d, dist[idx - gridSize + 1] + 1);
      }
      dist[idx] = d;
    }
  }
  for (let z = gridSize - 1; z >= 0; z--) {
    const row = z * gridSize;
    for (let x = gridSize - 1; x >= 0; x--) {
      const idx = row + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x + 1 < gridSize) d = Math.min(d, dist[idx + 1] + 1);
      if (z + 1 < gridSize) {
        d = Math.min(d, dist[idx + gridSize] + 1);
        if (x > 0) d = Math.min(d, dist[idx + gridSize - 1] + 1);
        if (x + 1 < gridSize) d = Math.min(d, dist[idx + gridSize + 1] + 1);
      }
      dist[idx] = d;
    }
  }

  for (let i = 0; i < lakeMask.length; i++) {
    if (!lakeMask[i]) continue;
    const t = smoothBank(dist[i] / maxCells);
    const depth = maxDepthM * t;
    if (depth > waterDepth[i]) waterDepth[i] = depth;
    const lvl = lakeLevel[i];
    if (!Number.isNaN(lvl)) {
      waterSurface[i] = lvl;
      waterMask[i] = 1;
    }
  }
}

/**
 * Flood-fills the sea side of OSM coastline segments (using the OSM right-hand rule:
 * land is on the LEFT of a directed coastline way, sea is on the RIGHT).
 */
function markCoastlineSea(
  osm: MapAreaOsmData,
  origin: WorldOrigin,
  originalHeights: Float32Array,
  gridSize: number,
  sizeM: number,
  spacingM: number,
  seaMask: Uint8Array,
  seaLevelGrid: Float32Array,
): boolean {
  if (!osm.coastlines || osm.coastlines.length === 0) return false;

  const barrier = new Uint8Array(gridSize * gridSize);
  const seeds: number[] = [];

  for (const c of osm.coastlines) {
    if (c.points.length < 2) continue;
    for (let i = 0; i < c.points.length - 1; i++) {
      const wa = latLonToWorld(c.points[i].lat, c.points[i].lon, origin);
      const wb = latLonToWorld(c.points[i + 1].lat, c.points[i + 1].lon, origin);
      const ga = worldToGrid(wa.x, wa.z, sizeM, gridSize);
      const gb = worldToGrid(wb.x, wb.z, sizeM, gridSize);
      const dx = gb.x - ga.x;
      const dz = gb.z - ga.z;
      const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) * 1.5));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const px = Math.round(ga.x + dx * t);
        const pz = Math.round(ga.z + dz * t);
        if (px >= 0 && px < gridSize && pz >= 0 && pz < gridSize) {
          barrier[pz * gridSize + px] = 1;
        }
      }
      // In (+X east, +Z south), right-hand normal of (dx, dz) is (-dz, dx)
      const len = Math.max(1e-4, Math.hypot(dx, dz));
      const rx = (-dz / len) * 2.5;
      const rz = (dx / len) * 2.5;
      const sx = Math.round((ga.x + gb.x) * 0.5 + rx);
      const sz = Math.round((ga.z + gb.z) * 0.5 + rz);
      if (sx >= 0 && sx < gridSize && sz >= 0 && sz < gridSize) {
        const sIdx = sz * gridSize + sx;
        if (!barrier[sIdx] && originalHeights[sIdx] <= 4.0) {
          seeds.push(sIdx);
        }
      }
    }
  }

  if (seeds.length === 0) return false;
  const visited = new Uint8Array(gridSize * gridSize);
  const stack: number[] = [];
  for (const idx of seeds) {
    if (!visited[idx]) {
      visited[idx] = 1;
      stack.push(idx);
    }
  }
  let count = 0;
  while (stack.length > 0) {
    const idx = stack.pop()!;
    if (originalHeights[idx] > 4.0) continue; // safety stop against inland leaks
    seaMask[idx] = 1;
    seaLevelGrid[idx] = 0.0;
    count++;
    const x = idx % gridSize;
    const z = (idx / gridSize) | 0;
    if (x > 0 && !visited[idx - 1] && !barrier[idx - 1]) { visited[idx - 1] = 1; stack.push(idx - 1); }
    if (x + 1 < gridSize && !visited[idx + 1] && !barrier[idx + 1]) { visited[idx + 1] = 1; stack.push(idx + 1); }
    if (z > 0 && !visited[idx - gridSize] && !barrier[idx - gridSize]) { visited[idx - gridSize] = 1; stack.push(idx - gridSize); }
    if (z + 1 < gridSize && !visited[idx + gridSize] && !barrier[idx + gridSize]) { visited[idx + gridSize] = 1; stack.push(idx + gridSize); }
  }
  return count > 0;
}

export function buildHydrology(
  originalHeights: Float32Array,
  gridSize: number,
  sizeM: number,
  spacingM: number,
  origin: WorldOrigin,
  osm: MapAreaOsmData,
  onProgress?: (frac: number) => void,
): HydrologyResult {
  const total = gridSize * gridSize;
  const waterDepth = new Float32Array(total);
  const waterSurface = new Float32Array(total);
  waterSurface.fill(NaN);
  const waterMask = new Uint8Array(total);
  const lakeMask = new Uint8Array(total);
  const lakeLevel = new Float32Array(total);
  lakeLevel.fill(NaN);
  const lakes: MapWaterPoly[] = [];
  const rivers: MapRiverPath[] = [];

  // 1. OSM Lakes & water areas — each lake gets its own flat level
  const half = sizeM * 0.5;
  const areaFeatures = osm.water.filter((w) => w.isArea && w.points.length >= 4);
  for (let i = 0; i < areaFeatures.length; i++) {
    const w = areaFeatures[i];
    const worldPts: Pt2[] = [];
    const shoreH: number[] = [];
    for (const pt of w.points) {
      const wp = latLonToWorld(pt.lat, pt.lon, origin);
      worldPts.push(wp);
      if (wp.x >= -half && wp.x <= half && wp.z >= -half && wp.z <= half) {
        shoreH.push(sampleHeightfieldWorld(originalHeights, gridSize, sizeM, wp.x, wp.z));
      }
    }
    if (shoreH.length === 0) continue;
    shoreH.sort((a, b) => a - b);
    // Low shoreline percentile keeps water nestled cleanly inside its basin
    const levelM = shoreH[Math.floor(shoreH.length * 0.2)] + 0.15;

    const gridPts = worldPts.map((p) => worldToGrid(p.x, p.z, sizeM, gridSize));
    const singleMask = new Uint8Array(total);
    rasterizePolygonMask(singleMask, gridSize, gridPts, 1);
    let anyInside = false;
    for (let k = 0; k < total; k++) {
      if (singleMask[k]) {
        lakeMask[k] = 1;
        lakeLevel[k] = levelM;
        anyInside = true;
      }
    }
    if (anyInside) {
      lakes.push({ id: w.id, points: worldPts, levelM });
    }
    if (onProgress && i % 8 === 0) onProgress(0.35 * (i / Math.max(1, areaFeatures.length)));
  }

  // Carve smooth lake beds deeper away from shore
  lakeDepthPass(lakeMask, lakeLevel, gridSize, spacingM, waterDepth, waterSurface, waterMask, 6.5, 22);

  // 2. OSM Coastline / Sea
  const seaMask = new Uint8Array(total);
  const seaLevelGrid = new Float32Array(total);
  seaLevelGrid.fill(NaN);
  const hasSea = markCoastlineSea(osm, origin, originalHeights, gridSize, sizeM, spacingM, seaMask, seaLevelGrid);
  if (hasSea) {
    lakeDepthPass(seaMask, seaLevelGrid, gridSize, spacingM, waterDepth, waterSurface, waterMask, 14.0, 48);
  }
  onProgress?.(0.55);

  // 3. OSM Rivers & Streams — strictly downhill monotonic surface + smooth carved beds
  const lineFeatures = osm.water.filter((w) => !w.isArea && w.points.length >= 2);
  for (let i = 0; i < lineFeatures.length; i++) {
    const w = lineFeatures[i];
    const kind: 'river' | 'stream' = w.kind === 'river' ? 'river' : 'stream';
    const halfWidthM = kind === 'river' ? 10.5 : 4.2;
    const bankPadM = kind === 'river' ? 10.0 : 5.0;
    const maxDepthM = kind === 'river' ? 3.8 : 1.6;

    const rawPts = w.points.map((pt) => {
      const wp = latLonToWorld(pt.lat, pt.lon, origin);
      const h = sampleHeightfieldWorld(originalHeights, gridSize, sizeM, wp.x, wp.z);
      return { x: wp.x, z: wp.z, h };
    });

    // Ensure rivers always flow strictly downhill: reverse if end is higher than start
    if (rawPts[rawPts.length - 1].h > rawPts[0].h) {
      rawPts.reverse();
    }

    // Enforce monotonic non-increasing water surface along flow direction
    let prevSurf = rawPts[0].h;
    const riverPts: Array<{ x: number; z: number; y: number }> = [];
    for (let p = 0; p < rawPts.length; p++) {
      const surf = Math.min(prevSurf, rawPts[p].h);
      prevSurf = surf;
      riverPts.push({ x: rawPts[p].x, z: rawPts[p].z, y: surf + 0.12 });
    }
    rivers.push({ id: w.id, kind, widthM: halfWidthM * 2, points: riverPts });

    // Carve smooth banks & bed along each segment
    const outerR = halfWidthM + bankPadM;
    const outerRCells = outerR / spacingM;

    for (let s = 0; s < riverPts.length - 1; s++) {
      const a = worldToGrid(riverPts[s].x, riverPts[s].z, sizeM, gridSize);
      const b = worldToGrid(riverPts[s + 1].x, riverPts[s + 1].z, sizeM, gridSize);
      const ya = riverPts[s].y;
      const yb = riverPts[s + 1].y;

      const minX = Math.max(0, Math.floor(Math.min(a.x, b.x) - outerRCells));
      const maxX = Math.min(gridSize - 1, Math.ceil(Math.max(a.x, b.x) + outerRCells));
      const minZ = Math.max(0, Math.floor(Math.min(a.z, b.z) - outerRCells));
      const maxZ = Math.min(gridSize - 1, Math.ceil(Math.max(a.z, b.z) + outerRCells));
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const lenSq = dx * dx + dz * dz;

      for (let gz = minZ; gz <= maxZ; gz++) {
        const row = gz * gridSize;
        for (let gx = minX; gx <= maxX; gx++) {
          let t = lenSq > 1e-6 ? ((gx - a.x) * dx + (gz - a.z) * dz) / lenSq : 0;
          t = clamp(t, 0, 1);
          const cx = a.x + dx * t;
          const cz = a.z + dz * t;
          const distM = Math.hypot(gx - cx, gz - cz) * spacingM;
          if (distM > outerR) continue;

          const idx = row + gx;
          // Smooth bank profile: 0 at outerR, 1 at centerline
          const bankT = smoothBank(1 - distM / outerR);
          const depth = maxDepthM * bankT;
          if (depth > waterDepth[idx]) waterDepth[idx] = depth;

          if (distM <= halfWidthM) {
            const surf = ya + (yb - ya) * t;
            if (Number.isNaN(waterSurface[idx]) || surf < waterSurface[idx]) {
              waterSurface[idx] = surf;
            }
            waterMask[idx] = 1;
          }
        }
      }
    }

    if (onProgress && i % 16 === 0) onProgress(0.55 + 0.45 * (i / Math.max(1, lineFeatures.length)));
  }

  onProgress?.(1.0);
  return { waterDepth, waterSurface, waterMask, lakes, rivers };
}
