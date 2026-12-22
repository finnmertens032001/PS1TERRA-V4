/**
 * Sparse 4 m-resolution tiled water field builder & sampler.
 * Only tiles that actually contain rivers, lakes, ponds, or sea level are allocated and processed,
 * keeping memory low on 7x7 km maps while preserving silky continuous 8 m+ creeks at 4 m resolution.
 * ZERO Three.js or DOM imports.
 */

import { clamp, lerp } from '../core/math';
import type { ComputedLakeMesh, MapRiverPath, WaterTile, WaterTileMeta } from './mapTypes';
import {
  computeEdt2d,
  evaluateRiverAnalyticSdf,
  pointInPoly,
  WATER_SDF_INF,
} from './waterSdf';

export const WATER_TILE_CELL_SIZE_M = 4;
export const WATER_TILE_CELLS = 64; // 256 m x 256 m tiles at 4 m resolution
export const MIN_VISIBLE_RIVER_WIDTH_M = 8;
/** Small horizontal tuck pushing water mesh edges slightly into sloping banks so zero gaps appear. */
export const WATER_EDGE_TUCK_M = 2.4;

const TILE_EDT_PAD = 10; // 40 m border around each wet tile for seamless EDT & Jacobi smoothing at edges

interface SegBounds {
  ri: number;
  si: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function sampleHeightAt(
  heights: Float32Array,
  gridSize: number,
  sizeM: number,
  wx: number,
  wz: number,
): number {
  const half = sizeM * 0.5;
  const fx = clamp(((wx + half) / sizeM) * (gridSize - 1), 0, gridSize - 1.0001);
  const fz = clamp(((wz + half) / sizeM) * (gridSize - 1), 0, gridSize - 1.0001);
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const tx = fx - x0;
  const tz = fz - z0;
  const r0 = z0 * gridSize;
  const r1 = r0 + gridSize;
  return lerp(
    lerp(heights[r0 + x0], heights[r0 + x0 + 1], tx),
    lerp(heights[r1 + x0], heights[r1 + x0 + 1], tx),
    tz,
  );
}

/**
 * Builds sparse 4 m water tiles covering ONLY wet regions of the world.
 * Adjacent tiles share exact boundary vertices (gridSize = tileCells + 1).
 */
export function buildSparseWaterTiles(
  rivers: ReadonlyArray<MapRiverPath>,
  lakes: ReadonlyArray<ComputedLakeMesh>,
  heights: Float32Array,
  heightGridSize: number,
  sizeM: number,
  seaLevelY: number | null,
  minWidthM = MIN_VISIBLE_RIVER_WIDTH_M,
  cellSizeM = WATER_TILE_CELL_SIZE_M,
  tileCells = WATER_TILE_CELLS,
): { meta: WaterTileMeta; tiles: WaterTile[] } {
  const halfM = sizeM * 0.5;
  const tileSizeM = tileCells * cellSizeM;
  const tilesPerSide = Math.max(1, Math.ceil(sizeM / tileSizeM));
  const gridSize = tileCells + 1;
  const meta: WaterTileMeta = {
    cellSizeM,
    tileCells,
    tilesPerSide,
    sizeM,
    halfM,
  };

  // Precompute segment bounds for fast tile culling
  const minHalfW = Math.max(0.5, minWidthM * 0.5);
  const padM = Math.max(cellSizeM * TILE_EDT_PAD, 40);
  const segList: SegBounds[] = [];
  for (let ri = 0; ri < rivers.length; ri++) {
    const pts = rivers[ri].points;
    for (let si = 0; si < pts.length - 1; si++) {
      const a = pts[si];
      const b = pts[si + 1];
      const r = Math.max(a.widthM * 0.5, b.widthM * 0.5, minHalfW) + padM;
      segList.push({
        ri,
        si,
        minX: Math.min(a.x, b.x) - r,
        maxX: Math.max(a.x, b.x) + r,
        minZ: Math.min(a.z, b.z) - r,
        maxZ: Math.max(a.z, b.z) + r,
      });
    }
  }

  // Group candidate river segments by tile key (tx, tz)
  const tileRivers = new Map<number, Set<number>>();
  const addTileRiver = (tx: number, tz: number, ri: number) => {
    const key = tz * tilesPerSide + tx;
    let set = tileRivers.get(key);
    if (!set) {
      set = new Set();
      tileRivers.set(key, set);
    }
    set.add(ri);
  };
  for (const s of segList) {
    const tx0 = clamp(Math.floor((s.minX + halfM) / tileSizeM), 0, tilesPerSide - 1);
    const tx1 = clamp(Math.floor((s.maxX + halfM) / tileSizeM), 0, tilesPerSide - 1);
    const tz0 = clamp(Math.floor((s.minZ + halfM) / tileSizeM), 0, tilesPerSide - 1);
    const tz1 = clamp(Math.floor((s.maxZ + halfM) / tileSizeM), 0, tilesPerSide - 1);
    for (let tz = tz0; tz <= tz1; tz++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        addTileRiver(tx, tz, s.ri);
      }
    }
  }

  // Precompute pond bounding boxes
  const pondBounds = lakes
    .filter((l) => l.type === 'pond' && l.outline.length >= 3)
    .map((lake) => {
      let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
      for (const p of lake.outline) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      return { lake, minX: minX - padM, maxX: maxX + padM, minZ: minZ - padM, maxZ: maxZ + padM };
    });

  const fillLakes = lakes.filter((l) => l.type === 'fillLake' && l.mask && l.maskBounds);

  // Determine which tiles might touch any water body
  const candidateKeys = new Set<number>(tileRivers.keys());

  for (const pb of pondBounds) {
    const tx0 = clamp(Math.floor((pb.minX + halfM) / tileSizeM), 0, tilesPerSide - 1);
    const tx1 = clamp(Math.floor((pb.maxX + halfM) / tileSizeM), 0, tilesPerSide - 1);
    const tz0 = clamp(Math.floor((pb.minZ + halfM) / tileSizeM), 0, tilesPerSide - 1);
    const tz1 = clamp(Math.floor((pb.maxZ + halfM) / tileSizeM), 0, tilesPerSide - 1);
    for (let tz = tz0; tz <= tz1; tz++) {
      for (let tx = tx0; tx <= tx1; tx++) candidateKeys.add(tz * tilesPerSide + tx);
    }
  }

  if (fillLakes.length > 0 || seaLevelY !== null) {
    for (let tz = 0; tz < tilesPerSide; tz++) {
      const tMinZ = -halfM + tz * tileSizeM;
      const tMaxZ = tMinZ + tileSizeM;
      for (let tx = 0; tx < tilesPerSide; tx++) {
        const key = tz * tilesPerSide + tx;
        if (candidateKeys.has(key)) continue;
        const tMinX = -halfM + tx * tileSizeM;
        const tMaxX = tMinX + tileSizeM;
        let wet = false;

        if (seaLevelY !== null) {
          // Coarse stride probe inside tile + margin
          const step = cellSizeM * 4;
          for (let wz = tMinZ - step; wz <= tMaxZ + step && !wet; wz += step) {
            for (let wx = tMinX - step; wx <= tMaxX + step; wx += step) {
              if (sampleHeightAt(heights, heightGridSize, sizeM, wx, wz) <= seaLevelY) {
                wet = true;
                break;
              }
            }
          }
        }

        if (!wet && fillLakes.length > 0) {
          const step = cellSizeM * 6;
          for (const fl of fillLakes) {
            const mb = fl.maskBounds!;
            const m = fl.mask!;
            for (let wz = tMinZ - step; wz <= tMaxZ + step && !wet; wz += step) {
              const mz = Math.round(((wz - mb.minZ) / mb.sizeM) * (mb.gridSize - 1));
              if (mz < 0 || mz >= mb.gridSize) continue;
              for (let wx = tMinX - step; wx <= tMaxX + step; wx += step) {
                const mx = Math.round(((wx - mb.minX) / mb.sizeM) * (mb.gridSize - 1));
                if (mx >= 0 && mx < mb.gridSize && m[mz * mb.gridSize + mx] === 1) {
                  wet = true;
                  break;
                }
              }
            }
            if (wet) break;
          }
        }

        if (wet) candidateKeys.add(key);
      }
    }
  }

  const tiles: WaterTile[] = [];
  const total = gridSize * gridSize;
  const padGrid = gridSize + TILE_EDT_PAD * 2;
  const padTotal = padGrid * padGrid;
  const scratchMask = new Uint8Array(padTotal);
  const scratchLevel = new Float32Array(padTotal);
  const scratchDistW = new Float32Array(padTotal);
  const scratchDistL = new Float32Array(padTotal);
  const scratchRiverSdf = new Float32Array(total);
  const scratchRiverLv = new Float32Array(total);
  const scratchPadRiverSdf = new Float32Array(padTotal);
  const scratchPadRiverLv = new Float32Array(padTotal);

  for (const key of candidateKeys) {
    const tx = key % tilesPerSide;
    const tz = (key / tilesPerSide) | 0;
    const minX = -halfM + tx * tileSizeM;
    const minZ = -halfM + tz * tileSizeM;
    const padMinX = minX - TILE_EDT_PAD * cellSizeM;
    const padMinZ = minZ - TILE_EDT_PAD * cellSizeM;
    const padSpanM = (padGrid - 1) * cellSizeM;

    // 1. Direct exact analytic capsule SDF for rivers overlapping this tile (evaluated on padded grid
    // so wet-cell Jacobi smoothing matches seamlessly across adjacent water tile boundaries!)
    const riverIds = tileRivers.get(key);
    let hasRiverWater = false;
    if (riverIds && riverIds.size > 0) {
      const subset: MapRiverPath[] = [];
      for (const ri of riverIds) subset.push(rivers[ri]);
      evaluateRiverAnalyticSdf(
        subset,
        padMinX,
        padMinZ,
        padSpanM,
        padSpanM,
        padGrid,
        padGrid,
        minWidthM,
        scratchPadRiverSdf,
        scratchPadRiverLv,
        undefined,
        undefined,
        undefined,
        undefined,
        padM,
        10,
      );
      for (let iz = 0; iz < gridSize; iz++) {
        const dstRow = iz * gridSize;
        const srcRow = (iz + TILE_EDT_PAD) * padGrid + TILE_EDT_PAD;
        for (let ix = 0; ix < gridSize; ix++) {
          const sd = scratchPadRiverSdf[srcRow + ix];
          scratchRiverSdf[dstRow + ix] = sd;
          scratchRiverLv[dstRow + ix] = scratchPadRiverLv[srcRow + ix];
          if (sd <= 0) hasRiverWater = true;
        }
      }
    } else {
      scratchRiverSdf.fill(WATER_SDF_INF);
      scratchRiverLv.fill(NaN);
    }

    // 2. Mask-based padded EDT for lakes, ponds & sea level in this tile
    let anyLakeWater = false;
    let anyLakeDry = false;
    const localPonds = pondBounds.filter(
      (pb) => pb.maxX >= minX && pb.minX <= minX + tileSizeM && pb.maxZ >= minZ && pb.minZ <= minZ + tileSizeM,
    );
    const checkMaskBodies = localPonds.length > 0 || fillLakes.length > 0 || seaLevelY !== null;

    if (checkMaskBodies) {
      scratchMask.fill(0);
      scratchLevel.fill(NaN);

      for (let iz = 0; iz < padGrid; iz++) {
        const wz = padMinZ + iz * cellSizeM;
        const row = iz * padGrid;
        for (let ix = 0; ix < padGrid; ix++) {
          const wx = padMinX + ix * cellSizeM;
          const idx = row + ix;

          if (seaLevelY !== null) {
            if (sampleHeightAt(heights, heightGridSize, sizeM, wx, wz) <= seaLevelY) {
              scratchMask[idx] = 1;
              scratchLevel[idx] = seaLevelY;
            }
          }

          for (let fi = 0; fi < fillLakes.length; fi++) {
            const fl = fillLakes[fi];
            const mb = fl.maskBounds!;
            const mx = Math.round(((wx - mb.minX) / mb.sizeM) * (mb.gridSize - 1));
            const mz = Math.round(((wz - mb.minZ) / mb.sizeM) * (mb.gridSize - 1));
            if (mx >= 0 && mz >= 0 && mx < mb.gridSize && mz < mb.gridSize && fl.mask![mz * mb.gridSize + mx] === 1) {
              scratchMask[idx] = 1;
              if (Number.isNaN(scratchLevel[idx]) || fl.levelM > scratchLevel[idx]) scratchLevel[idx] = fl.levelM;
            }
          }

          for (let pi = 0; pi < localPonds.length; pi++) {
            const pl = localPonds[pi].lake;
            if (pointInPoly(wx, wz, pl.outline)) {
              scratchMask[idx] = 1;
              if (Number.isNaN(scratchLevel[idx]) || pl.levelM > scratchLevel[idx]) scratchLevel[idx] = pl.levelM;
            }
          }

          if (scratchMask[idx] === 1) anyLakeWater = true;
          else anyLakeDry = true;
        }
      }
    }

    if (!hasRiverWater && !anyLakeWater) continue; // skip truly dry tiles

    if (anyLakeWater) {
      if (!anyLakeDry) {
        scratchDistW.fill(0);
        scratchDistL.fill(TILE_EDT_PAD + 4);
      } else {
        computeEdt2d(scratchMask, 1, padGrid, scratchDistW);
        computeEdt2d(scratchMask, 0, padGrid, scratchDistL);
      }
    }

    const sdf = new Float32Array(total);
    const level = new Float32Array(total).fill(NaN);
    let anyWetInside = false;

    for (let iz = 0; iz < gridSize; iz++) {
      const row = iz * gridSize;
      const pRow = (iz + TILE_EDT_PAD) * padGrid;
      for (let ix = 0; ix < gridSize; ix++) {
        const idx = row + ix;
        const rd = scratchRiverSdf[idx];
        let ld = WATER_SDF_INF;
        let lLv = NaN;
        if (anyLakeWater) {
          const pIdx = pRow + ix + TILE_EDT_PAD;
          ld = scratchMask[pIdx] === 1
            ? -(scratchDistL[pIdx] - 0.5) * cellSizeM
            : (scratchDistW[pIdx] - 0.5) * cellSizeM;
          lLv = scratchLevel[pIdx];
        }
        const d = Math.min(rd, ld);
        sdf[idx] = d;
        if (d <= WATER_EDGE_TUCK_M) anyWetInside = true;

        if (ld < rd) {
          level[idx] = !Number.isNaN(lLv) ? lLv : scratchRiverLv[idx];
        } else {
          level[idx] = !Number.isNaN(scratchRiverLv[idx]) ? scratchRiverLv[idx] : lLv;
        }
      }
    }

    if (!anyWetInside) continue;

    // Quick local BFS level fill near shorelines so zero clipped triangles ever see NaN
    const q = new Int32Array(total);
    const vis = new Uint8Array(total);
    let head = 0;
    let tail = 0;
    for (let z = 0; z < gridSize; z++) {
      const r = z * gridSize;
      for (let x = 0; x < gridSize; x++) {
        const idx = r + x;
        if (!Number.isNaN(level[idx])) {
          vis[idx] = 1;
          if (
            (x > 0 && Number.isNaN(level[idx - 1])) ||
            (x + 1 < gridSize && Number.isNaN(level[idx + 1])) ||
            (z > 0 && Number.isNaN(level[idx - gridSize])) ||
            (z + 1 < gridSize && Number.isNaN(level[idx + gridSize]))
          ) {
            q[tail++] = idx;
          }
        }
      }
    }
    while (head < tail) {
      const u = q[head++];
      const ux = u % gridSize;
      const uz = (u / gridSize) | 0;
      const lv = level[u];
      const push = (v: number) => {
        if (vis[v] || sdf[v] > cellSizeM * 6) return;
        vis[v] = 1;
        level[v] = lv;
        q[tail++] = v;
      };
      if (ux > 0) push(u - 1);
      if (ux + 1 < gridSize) push(u + 1);
      if (uz > 0) push(u - gridSize);
      if (uz + 1 < gridSize) push(u + gridSize);
    }

    tiles.push({ tx, tz, minX, minZ, sizeM: tileSizeM, gridSize, sdf, level });
  }

  return { meta, tiles };
}

/** Builds an O(1) tile lookup map keyed by `tz * tilesPerSide + tx`. */
export function indexWaterTiles(
  meta: WaterTileMeta,
  tiles: ReadonlyArray<WaterTile>,
): Map<number, WaterTile> {
  const map = new Map<number, WaterTile>();
  for (const t of tiles) {
    map.set(t.tz * meta.tilesPerSide + t.tx, t);
  }
  return map;
}

/** Fast O(1) bilinear signed-distance query against sparse 4 m water tiles. */
export function sampleWaterTilesWorld(
  meta: WaterTileMeta,
  tileMap: Map<number, WaterTile>,
  wx: number,
  wz: number,
): number {
  const tileSizeM = meta.tileCells * meta.cellSizeM;
  const tx = Math.floor((wx + meta.halfM) / tileSizeM);
  const tz = Math.floor((wz + meta.halfM) / tileSizeM);
  if (tx < 0 || tz < 0 || tx >= meta.tilesPerSide || tz >= meta.tilesPerSide) return Infinity;
  const tile = tileMap.get(tz * meta.tilesPerSide + tx);
  if (tile) {
    const fx = clamp(((wx - tile.minX) / tile.sizeM) * (tile.gridSize - 1), 0, tile.gridSize - 1.0001);
    const fz = clamp(((wz - tile.minZ) / tile.sizeM) * (tile.gridSize - 1), 0, tile.gridSize - 1.0001);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const u = fx - x0;
    const v = fz - z0;
    const r0 = z0 * tile.gridSize;
    const r1 = r0 + tile.gridSize;
    return lerp(
      lerp(tile.sdf[r0 + x0], tile.sdf[r0 + x0 + 1], u),
      lerp(tile.sdf[r1 + x0], tile.sdf[r1 + x0 + 1], u),
      v,
    );
  }
  return Infinity;
}

/**
 * Neighbor-aware signed-distance query against sparse 4 m water tiles.
 * When a point sits in a dry tile close to a wet neighbor tile boundary, returns
 * the distance to the nearest wet tile edge so vegetation canopies never overhang rivers.
 */
export function sampleWaterTilesWithMargin(
  meta: WaterTileMeta,
  tileMap: Map<number, WaterTile>,
  wx: number,
  wz: number,
  marginM = 18,
): number {
  const direct = sampleWaterTilesWorld(meta, tileMap, wx, wz);
  if (direct <= marginM) return direct;
  const tileSizeM = meta.tileCells * meta.cellSizeM;
  const tx = Math.floor((wx + meta.halfM) / tileSizeM);
  const tz = Math.floor((wz + meta.halfM) / tileSizeM);
  let best = direct;
  for (let dz = -1; dz <= 1; dz++) {
    const nz = tz + dz;
    if (nz < 0 || nz >= meta.tilesPerSide) continue;
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dz === 0) continue;
      const nx = tx + dx;
      if (nx < 0 || nx >= meta.tilesPerSide) continue;
      const tile = tileMap.get(nz * meta.tilesPerSide + nx);
      if (!tile) continue;
      const cx = clamp(wx, tile.minX, tile.minX + tile.sizeM);
      const cz = clamp(wz, tile.minZ, tile.minZ + tile.sizeM);
      const edgeGap = Math.hypot(wx - cx, wz - cz);
      if (edgeGap > marginM) continue;
      const fx = clamp(((cx - tile.minX) / tile.sizeM) * (tile.gridSize - 1), 0, tile.gridSize - 1.0001);
      const fz = clamp(((cz - tile.minZ) / tile.sizeM) * (tile.gridSize - 1), 0, tile.gridSize - 1.0001);
      const x0 = Math.floor(fx);
      const z0 = Math.floor(fz);
      const u = fx - x0;
      const v = fz - z0;
      const r0 = z0 * tile.gridSize;
      const r1 = r0 + tile.gridSize;
      const edgeSdf = lerp(
        lerp(tile.sdf[r0 + x0], tile.sdf[r0 + x0 + 1], u),
        lerp(tile.sdf[r1 + x0], tile.sdf[r1 + x0 + 1], u),
        v,
      );
      const est = Math.max(0, edgeSdf) + edgeGap;
      if (est < best) best = est;
    }
  }
  return best;
}
