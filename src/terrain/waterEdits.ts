/**
 * Pure user water editing algorithms operating on the shared ~35x35 km FlowAnalysis grid:
 * 1. River: least-cost lowest natural route (weighted Dijkstra/A*), automatic downhill end swap,
 *    ridge-cut detection & warning, merging with automatic rivers.
 * 2. Fill lake: basin BFS flood-fill from click point to target water level, exact overflow
 *    point detection, and automatic downhill outflow river along D8 flow direction.
 * 3. Pond/lake: circular radius or drawn outline polygon, perimeter rim leveling, and smooth
 *    bed deepening away from shore.
 * ZERO Three.js or DOM imports.
 */

import { clamp, lerp } from '../core/math';
import type { FlowAnalysis } from './flowHydrology';
import { sampleHeightfieldWorld, transformElevWithSliders } from './heightfield';
import type {
  ComputedLakeMesh,
  MapRiverPath,
  MapSliderParams,
  RiverPathPoint,
  UserEditMeta,
  UserFillLakeEdit,
  UserPondEdit,
  UserRiverEdit,
  Vec2,
} from './mapTypes';
import { depthFromWidth, sampleRiverProfile, smoothRiverPath } from './riverGeometry';
import { MIN_VISIBLE_RIVER_WIDTH_M } from './waterTiles';

const DX8 = new Int8Array([1, 1, 0, -1, -1, -1, 0, 1]);
const DZ8 = new Int8Array([0, 1, 1, 1, 0, -1, -1, -1]);
const DIST8 = new Float32Array([1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2]);

class MinHeap {
  private readonly ids: Int32Array;
  private readonly keys: Float32Array;
  private len = 0;

  constructor(cap: number) {
    this.ids = new Int32Array(cap);
    this.keys = new Float32Array(cap);
  }
  get size(): number { return this.len; }
  push(id: number, key: number): void {
    let i = this.len++;
    this.ids[i] = id;
    this.keys[i] = key;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      this.swap(i, p);
      i = p;
    }
  }
  pop(): number {
    const top = this.ids[0];
    const last = --this.len;
    if (last > 0) {
      this.ids[0] = this.ids[last];
      this.keys[0] = this.keys[last];
      let i = 0;
      for (;;) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let m = i;
        if (l < last && this.keys[l] < this.keys[m]) m = l;
        if (r < last && this.keys[r] < this.keys[m]) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }
  private swap(a: number, b: number): void {
    const ti = this.ids[a]; this.ids[a] = this.ids[b]; this.ids[b] = ti;
    const tk = this.keys[a]; this.keys[a] = this.keys[b]; this.keys[b] = tk;
  }
}

function worldToAnalysis(wx: number, wz: number, a: FlowAnalysis): { x: number; z: number } {
  const half = a.spanM * 0.5;
  return {
    x: clamp(Math.round(((wx + half) / a.spanM) * (a.size - 1)), 0, a.size - 1),
    z: clamp(Math.round(((wz + half) / a.spanM) * (a.size - 1)), 0, a.size - 1),
  };
}

function analysisToWorld(ax: number, az: number, a: FlowAnalysis): Vec2 {
  const half = a.spanM * 0.5;
  return { x: -half + ax * a.cellSizeM, z: -half + az * a.cellSizeM };
}

function sampleAnalysisElev(a: FlowAnalysis, wx: number, wz: number): number {
  return sampleHeightfieldWorld(a.rawDem, a.size, a.spanM, wx, wz);
}

/**
 * Finds the lowest natural route between two grid cells on the coarse analysis grid
 * using weighted A* (heavily favors low valleys & penalizes climbing ridges).
 */
function routeLeastCostGrid(a: FlowAnalysis, startIdx: number, endIdx: number): number[] {
  const n = a.size;
  const total = n * n;
  const gScore = new Float32Array(total).fill(Infinity);
  const cameFrom = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const heap = new MinHeap(total);

  const ex = endIdx % n;
  const ez = (endIdx / n) | 0;
  let minH = Infinity;
  let maxH = -Infinity;
  for (let i = 0; i < total; i++) {
    const h = a.rawDem[i];
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  const hSpan = Math.max(10, maxH - minH);

  gScore[startIdx] = 0;
  heap.push(startIdx, 0);

  let found = false;
  let guard = 0;
  while (heap.size > 0 && guard++ < total * 2) {
    const u = heap.pop();
    if (u === endIdx) {
      found = true;
      break;
    }
    if (closed[u]) continue;
    closed[u] = 1;
    const ux = u % n;
    const uz = (u / n) | 0;
    const uh = a.rawDem[u];

    for (let d = 0; d < 8; d++) {
      const nx = ux + DX8[d];
      const nz = uz + DZ8[d];
      if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
      const v = nz * n + nx;
      if (closed[v]) continue;
      const vh = a.rawDem[v];
      const climb = Math.max(0, vh - uh);
      const lowBias = (vh - minH) / hSpan;
      // Favor low ground & existing drainage channels; heavily penalize climbing ridges
      const drainDiscount = 1 / (1 + Math.log1p(a.accumCells[v]) * 0.14);
      const stepCost = DIST8[d] * (1.0 + lowBias * 3.5 + (climb * 0.16) * (climb * 0.16) + climb * 0.45) * drainDiscount;
      const tentG = gScore[u] + stepCost;
      if (tentG < gScore[v]) {
        cameFrom[v] = u;
        gScore[v] = tentG;
        const hDist = Math.hypot(ex - nx, ez - nz);
        heap.push(v, tentG + hDist * 0.9);
      }
    }
  }

  if (!found) return [startIdx, endIdx];
  const path: number[] = [];
  let curr = endIdx;
  while (curr !== -1) {
    path.push(curr);
    curr = cameFrom[curr];
  }
  path.reverse();
  return path;
}

export function computeUserRiverPath(
  edit: UserRiverEdit,
  analysis: FlowAnalysis,
  origHeights: Float32Array,
  origGridSize: number,
  innerSizeM: number,
  minElev: number,
  maxElev: number,
  sliders: MapSliderParams,
  autoRivers: ReadonlyArray<MapRiverPath>,
  riverId: number,
): { river: MapRiverPath | null; meta: UserEditMeta } {
  const wps = edit.waypoints;
  if (wps.length < 2) {
    return { river: null, meta: { id: edit.id, type: 'river' } };
  }

  // Always flow downhill: swap ends if end is higher than start
  const startRaw = sampleAnalysisElev(analysis, wps[0].x, wps[0].z);
  const endRaw = sampleAnalysisElev(analysis, wps[wps.length - 1].x, wps[wps.length - 1].z);
  const swappedEnds = endRaw > startRaw + 0.5;
  const orderedWps = swappedEnds ? [...wps].reverse() : wps;
  const highEndElev = Math.max(startRaw, endRaw);

  const halfInner = innerSizeM * 0.5;
  const sampleScaled = (wx: number, wz: number): number => {
    const raw =
      Math.abs(wx) <= halfInner && Math.abs(wz) <= halfInner
        ? sampleHeightfieldWorld(origHeights, origGridSize, innerSizeM, wx, wz)
        : sampleHeightfieldWorld(analysis.rawDem, analysis.size, analysis.spanM, wx, wz);
    return transformElevWithSliders(raw, minElev, maxElev, sliders);
  };

  // Stitch least-cost route through each consecutive waypoint pair
  const combinedNodes: number[] = [];
  let maxRawAlongPath = -Infinity;
  for (let i = 0; i < orderedWps.length - 1; i++) {
    const a = worldToAnalysis(orderedWps[i].x, orderedWps[i].z, analysis);
    const b = worldToAnalysis(orderedWps[i + 1].x, orderedWps[i + 1].z, analysis);
    const seg = routeLeastCostGrid(analysis, a.z * analysis.size + a.x, b.z * analysis.size + b.x);
    for (let k = i === 0 ? 0 : 1; k < seg.length; k++) {
      const idx = seg[k];
      combinedNodes.push(idx);
      const rh = analysis.rawDem[idx];
      if (rh > maxRawAlongPath) maxRawAlongPath = rh;
    }
  }

  // Detect ridge crossing (>18 m above higher endpoint; combined with maxCutM below)
  const ridgeCutM = Math.max(0, maxRawAlongPath - highEndElev);

  const widthM = clamp(edit.widthM, 2, 2000);
  const rClass = edit.riverClass ?? (widthM >= 130 ? 'main' : widthM >= 14 ? 'river' : 'stream');
  const depthM = clamp(edit.depthM || depthFromWidth(widthM, rClass, sliders.riverDepth), 0.35, 40);
  const pts: RiverPathPoint[] = [];

  for (let i = 0; i < combinedNodes.length; i++) {
    const idx = combinedNodes[i];
    const ax = idx % analysis.size;
    const az = (idx / analysis.size) | 0;
    const wp =
      i === 0
        ? orderedWps[0]
        : i === combinedNodes.length - 1
          ? orderedWps[orderedWps.length - 1]
          : analysisToWorld(ax, az, analysis);
    const sl = analysis.slope[idx];
    const speed = clamp(Math.sqrt(Math.max(0.0005, sl)) * 12 + Math.pow(widthM, 0.2) * 0.28, 0.2, 10);
    pts.push({
      x: wp.x,
      z: wp.z,
      y: sampleScaled(wp.x, wp.z) - 0.4,
      widthM,
      depthM,
      speed,
      slope: sl,
    });
  }

  // 1. Finalize XZ path first (valley-guarded smoothing)
  const smoothedXz = smoothRiverPath(pts, 2.5, sampleScaled);

  // 2. Sample terrain along final path at center and both banks every <= 8 m (waterY = min - 0.4 m)
  const profiled = sampleRiverProfile(smoothedXz, sampleScaled, MIN_VISIBLE_RIVER_WIDTH_M, halfInner, 8);
  const smoothed = profiled.points;

  // Merge check against automatic river segments (snap nearby endpoint/crossing water level cleanly)
  let mergedWithAuto = false;
  let mergeIdx = -1;
  let mergeWaterY = Infinity;
  const mergeSnapR = Math.max(55, widthM * 2.5, analysis.cellSizeM * 0.65);
  for (let i = 0; i < smoothed.length; i++) {
    const p = smoothed[i];
    for (const ar of autoRivers) {
      const apts = ar.points;
      for (let j = 0; j < apts.length - 1; j++) {
        const a = apts[j];
        const b = apts[j + 1];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lenSq = dx * dx + dz * dz;
        const t = lenSq > 1e-6 ? clamp(((p.x - a.x) * dx + (p.z - a.z) * dz) / lenSq, 0, 1) : 0;
        const dist = Math.hypot(p.x - (a.x + dx * t), p.z - (a.z + dz * t));
        if (dist <= mergeSnapR) {
          mergedWithAuto = true;
          const ay = lerp(a.y, b.y, t);
          if (i >= mergeIdx && ay < mergeWaterY) {
            mergeIdx = i;
            mergeWaterY = ay;
          }
        }
      }
    }
  }

  // 3. Enforce strictly non-increasing downstream water surface (no trenching on flat plains)
  for (let i = 1; i < smoothed.length; i++) {
    if (smoothed[i].y > smoothed[i - 1].y) {
      smoothed[i].y = smoothed[i - 1].y;
    }
  }

  // Tie merge point water surface down smoothly to auto river level
  if (mergedWithAuto && mergeIdx >= 0 && Number.isFinite(mergeWaterY)) {
    smoothed[mergeIdx].y = Math.min(smoothed[mergeIdx].y, mergeWaterY);
    for (let i = mergeIdx + 1; i < smoothed.length; i++) {
      smoothed[i].y = Math.min(smoothed[i].y, smoothed[i - 1].y);
    }
  }

  // Compute maximum required cut after non-increasing enforcement
  let maxCutM = 0;
  for (let i = 0; i < smoothed.length; i++) {
    const cut = profiled.rawCenterElev[i] - smoothed[i].y;
    if (cut > maxCutM) maxCutM = cut;
  }
  const maxAllowedCut = Math.max(6, depthM * 2);
  const cutsRidge = ridgeCutM > 18 || maxCutM > maxAllowedCut;

  return {
    river: { id: riverId, riverClass: rClass, points: smoothed, isUser: true, editId: edit.id },
    meta: {
      id: edit.id,
      type: 'river',
      swappedEnds,
      cutsRidge,
      ridgeCutM: Math.round(Math.max(ridgeCutM, maxCutM)),
      maxCutM: Math.round(maxCutM),
      mergedWithAuto,
    },
  };
}

/**
 * Floods a basin via BFS from the clicked seed point up to edit.waterLevelM,
 * identifies the exact overflow rim cell, and traces a downhill outflow river via D8.
 */
export function computeFillLake(
  edit: UserFillLakeEdit,
  analysis: FlowAnalysis,
  minElev: number,
  maxElev: number,
  sliders: MapSliderParams,
  riverId: number,
): { lake: ComputedLakeMesh | null; outflow: MapRiverPath | null; meta: UserEditMeta } {
  const n = analysis.size;
  const seedG = worldToAnalysis(edit.seed.x, edit.seed.z, analysis);
  const seedIdx = seedG.z * n + seedG.x;
  const seedH = analysis.rawDem[seedIdx];
  const levelRaw = Math.max(seedH + 0.5, edit.waterLevelM);
  const levelScaled = transformElevWithSliders(levelRaw, minElev, maxElev, sliders);

  // BFS flood up to levelRaw (capped safely so accidental ocean click doesn't stall)
  const flooded = new Uint8Array(n * n);
  const queue = new Int32Array(n * n);
  let head = 0;
  let tail = 0;
  flooded[seedIdx] = 1;
  queue[tail++] = seedIdx;

  let overflowIdx = -1;
  let overflowElev = Infinity;
  let floodedCount = 0;
  const maxCells = Math.floor(n * n * 0.45);

  while (head < tail && floodedCount < maxCells) {
    const u = queue[head++];
    floodedCount++;
    const ux = u % n;
    const uz = (u / n) | 0;

    for (let d = 0; d < 8; d++) {
      const nx = ux + DX8[d];
      const nz = uz + DZ8[d];
      if (nx < 0 || nz < 0 || nx >= n || nz >= n) {
        if (overflowElev > analysis.rawDem[u]) {
          overflowElev = analysis.rawDem[u];
          overflowIdx = u;
        }
        continue;
      }
      const v = nz * n + nx;
      if (flooded[v]) continue;
      const vh = analysis.rawDem[v];
      if (vh <= levelRaw) {
        flooded[v] = 1;
        queue[tail++] = v;
      } else if (vh < overflowElev) {
        overflowElev = vh;
        overflowIdx = v;
      }
    }
  }

  // Extract rough boundary ring points for quick 2D outline overlay
  const outline: Vec2[] = [];
  for (let z = 1; z < n - 1; z++) {
    const row = z * n;
    for (let x = 1; x < n - 1; x++) {
      const idx = row + x;
      if (!flooded[idx]) continue;
      if (!flooded[idx - 1] || !flooded[idx + 1] || !flooded[idx - n] || !flooded[idx + n]) {
        outline.push(analysisToWorld(x, z, analysis));
      }
    }
  }

  // Trace downhill outflow river from overflow point along D8 flow direction
  let overflowPoint: Vec2 | undefined;
  let outflow: MapRiverPath | null = null;
  if (overflowIdx >= 0) {
    const ox = overflowIdx % n;
    const oz = (overflowIdx / n) | 0;
    overflowPoint = analysisToWorld(ox, oz, analysis);
    const pts: RiverPathPoint[] = [];
    let curr = overflowIdx;
    let prevY = levelScaled;
    const widthM = clamp(8 + Math.sqrt(floodedCount) * 1.15, 6, 42) * sliders.riverWidth;
    const depthM = clamp(1.2 + Math.pow(floodedCount, 0.25) * 0.45, 0.9, 6.5) * sliders.riverDepth;

    const visited = new Uint8Array(n * n);
    for (let step = 0; step < n * 2; step++) {
      visited[curr] = 1;
      const cx = curr % n;
      const cz = (curr / n) | 0;
      const wp = analysisToWorld(cx, cz, analysis);
      const rawH = analysis.rawDem[curr];
      const scH = transformElevWithSliders(rawH, minElev, maxElev, sliders);
      const y = step === 0 ? levelScaled : Math.min(prevY - 0.05, scH - Math.min(depthM * 0.3, 1.2));
      prevY = y;
      const sl = analysis.slope[curr];
      pts.push({
        x: wp.x,
        z: wp.z,
        y,
        widthM,
        depthM,
        speed: clamp(Math.sqrt(Math.max(0.0005, sl)) * 12 + 0.6, 0.4, 10),
        slope: sl,
      });

      const d = analysis.flowDir[curr];
      let next = -1;
      if (d >= 0) {
        const cand = (cz + DZ8[d]) * n + (cx + DX8[d]);
        if (!flooded[cand] && !visited[cand]) next = cand;
      }
      // If D8 points back into the flooded lake (or stops), escape via lowest unvisited unflooded neighbor
      if (next < 0) {
        let bestH = Infinity;
        for (let k = 0; k < 8; k++) {
          const nx = cx + DX8[k];
          const nz = cz + DZ8[k];
          if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
          const v = nz * n + nx;
          if (flooded[v] || visited[v]) continue;
          if (analysis.rawDem[v] < bestH) {
            bestH = analysis.rawDem[v];
            next = v;
          }
        }
      }
      if (next < 0) break;
      curr = next;
    }

    if (pts.length >= 2) {
      const sampleScaled = (wx: number, wz: number) =>
        transformElevWithSliders(sampleAnalysisElev(analysis, wx, wz), minElev, maxElev, sliders);
      const outSmooth = smoothRiverPath(pts, 2.5, sampleScaled);
      const outProf = sampleRiverProfile(outSmooth, sampleScaled, MIN_VISIBLE_RIVER_WIDTH_M, Infinity, 8);
      const outPts = outProf.points;
      if (outPts.length > 0) {
        outPts[0].y = Math.min(outPts[0].y, levelScaled);
        for (let i = 1; i < outPts.length; i++) {
          if (outPts[i].y > outPts[i - 1].y) outPts[i].y = outPts[i - 1].y;
        }
      }
      outflow = {
        id: riverId,
        riverClass: widthM >= 130 ? 'main' : widthM >= 14 ? 'river' : 'stream',
        points: outPts,
        isUser: true,
        editId: edit.id,
      };
    }
  }

  return {
    lake: {
      editId: edit.id,
      type: 'fillLake',
      levelM: levelScaled,
      outline,
      maskBounds: { minX: -analysis.spanM * 0.5, minZ: -analysis.spanM * 0.5, sizeM: analysis.spanM, gridSize: n },
      mask: flooded,
      overflowPoint,
    },
    outflow,
    meta: {
      id: edit.id,
      type: 'fillLake',
      waterLevelM: Math.round(levelRaw * 10) / 10,
      floodedCells: floodedCount,
      overflowPoint,
    },
  };
}

function pointInPolygon(px: number, pz: number, poly: ReadonlyArray<Vec2>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if ((a.z > pz) !== (b.z > pz) && px < ((b.x - a.x) * (pz - a.z)) / (b.z - a.z + 1e-9) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

function distToPolygonEdge(px: number, pz: number, poly: ReadonlyArray<Vec2>): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j];
    const b = poly[i];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lenSq = dx * dx + dz * dz;
    const t = lenSq > 1e-6 ? clamp(((px - a.x) * dx + (pz - a.z) * dz) / lenSq, 0, 1) : 0;
    const d = Math.hypot(px - (a.x + dx * t), pz - (a.z + dz * t));
    if (d < best) best = d;
  }
  return best;
}

/** Computes a pond/lake outline & leveled rim elevation from either radius or drawn polygon. */
export function computePondLake(
  edit: UserPondEdit,
  origHeights: Float32Array,
  origGridSize: number,
  innerSizeM: number,
  minElev: number,
  maxElev: number,
  sliders: MapSliderParams,
): { lake: ComputedLakeMesh | null; meta: UserEditMeta } {
  let outline: Vec2[] = [];
  if (edit.mode === 'polygon' && edit.outline.length >= 3) {
    outline = edit.outline;
  } else {
    const segs = 28;
    const r = Math.max(8, edit.radiusM);
    for (let i = 0; i < segs; i++) {
      const ang = (i / segs) * Math.PI * 2;
      outline.push({ x: edit.center.x + Math.cos(ang) * r, z: edit.center.z + Math.sin(ang) * r });
    }
  }
  if (outline.length < 3) return { lake: null, meta: { id: edit.id, type: 'pond' } };

  // Sample ENTIRE perimeter rim every <= 8 m so a lake level can NEVER exceed its lowest rim
  let lowestRim = Infinity;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % outline.length];
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(segLen / 8));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const wx = lerp(a.x, b.x, t);
      const wz = lerp(a.z, b.z, t);
      const h = transformElevWithSliders(
        sampleHeightfieldWorld(origHeights, origGridSize, innerSizeM, wx, wz),
        minElev,
        maxElev,
        sliders,
      );
      if (h < lowestRim) lowestRim = h;
    }
  }
  const levelM = (Number.isFinite(lowestRim) ? lowestRim : minElev) - 0.4;

  return {
    lake: {
      editId: edit.id,
      type: 'pond',
      levelM,
      outline,
    },
    meta: {
      id: edit.id,
      type: 'pond',
      waterLevelM: Math.round(levelM * 10) / 10,
    },
  };
}

/**
 * Pass A for lakes & ponds: marks ALL wet lake/pond cells in `isWet`, writes waterSurface,
 * and carves real beds deepening with distance from shore (bigger lakes get deeper).
 * Always creates a bed even when erosion is 0.
 */
export function markAndCarveLakeBeds(
  lakes: ReadonlyArray<ComputedLakeMesh>,
  editsById: Map<string, UserPondEdit | UserFillLakeEdit>,
  heights: Float32Array,
  waterDepth: Float32Array,
  waterSurface: Float32Array,
  waterSpeed: Float32Array,
  isWet: Uint8Array,
  gridSize: number,
  sizeM: number,
  spacingM: number,
): void {
  const half = sizeM * 0.5;
  const interiorShoreM = Math.max(spacingM * 0.95, 3.8);

  for (const lake of lakes) {
    const edit = editsById.get(lake.editId);
    const levelM = lake.levelM;

    if (lake.type === 'fillLake' && lake.mask && lake.maskBounds) {
      const mb = lake.maskBounds;
      const lakeCells: number[] = [];
      let wetCount = 0;

      // Mark flooded cells
      for (let z = 0; z < gridSize; z++) {
        const wz = -half + (z / (gridSize - 1)) * sizeM;
        const mz = clamp(Math.round(((wz - mb.minZ) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
        const row = z * gridSize;
        for (let x = 0; x < gridSize; x++) {
          const wx = -half + (x / (gridSize - 1)) * sizeM;
          const mx = clamp(Math.round(((wx - mb.minX) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
          const idx = row + x;
          if (lake.mask[mz * mb.gridSize + mx] === 1) {
            lakeCells.push(idx);
            wetCount++;
          }
        }
      }
      if (wetCount === 0) continue;

      // Estimate approximate lake radius so bigger lakes get deeper
      const approxRadiusM = Math.sqrt((wetCount * spacingM * spacingM) / Math.PI);
      const maxLakeDepth = clamp(1.2 + Math.pow(approxRadiusM, 0.52) * 0.45, 0.8, 20.0);

      // Compute approximate BFS distance from shoreline inside flooded cells
      const inLake = new Uint8Array(gridSize * gridSize);
      const distCells = new Int32Array(gridSize * gridSize).fill(-1);
      for (let i = 0; i < lakeCells.length; i++) inLake[lakeCells[i]] = 1;
      const q = new Int32Array(lakeCells.length);
      let head = 0;
      let tail = 0;
      for (let i = 0; i < lakeCells.length; i++) {
        const idx = lakeCells[i];
        const x = idx % gridSize;
        const z = (idx / gridSize) | 0;
        const edge =
          x === 0 || x === gridSize - 1 || z === 0 || z === gridSize - 1 ||
          !inLake[idx - 1] || !inLake[idx + 1] || !inLake[idx - gridSize] || !inLake[idx + gridSize];
        if (edge) {
          distCells[idx] = 0;
          q[tail++] = idx;
        }
      }
      while (head < tail) {
        const u = q[head++];
        const ux = u % gridSize;
        const uz = (u / gridSize) | 0;
        const nd = distCells[u] + 1;
        const push = (v: number) => {
          if (inLake[v] && distCells[v] === -1) {
            distCells[v] = nd;
            q[tail++] = v;
          }
        };
        if (ux > 0) push(u - 1);
        if (ux + 1 < gridSize) push(u + 1);
        if (uz > 0) push(u - gridSize);
        if (uz + 1 < gridSize) push(u + gridSize);
      }

      for (let i = 0; i < lakeCells.length; i++) {
        const idx = lakeCells[i];
        const shoreDistM = Math.max(0, distCells[idx]) * spacingM;
        const normD = clamp(shoreDistM / Math.max(8, approxRadiusM * 0.65), 0, 1);
        const minInterior = shoreDistM >= interiorShoreM ? 0.38 : 0.18;
        const targetDepth = Math.max(minInterior, maxLakeDepth * Math.pow(normD, 0.72));
        const bedCapY = levelM - targetDepth;
        if (heights[idx] > bedCapY) {
          waterDepth[idx] = Math.max(waterDepth[idx], heights[idx] - bedCapY);
          heights[idx] = bedCapY;
        } else {
          waterDepth[idx] = Math.max(waterDepth[idx], levelM - heights[idx]);
        }
        isWet[idx] = 1;
        if (Number.isNaN(waterSurface[idx]) || levelM < waterSurface[idx]) {
          waterSurface[idx] = levelM;
          waterSpeed[idx] = 0.22;
        }
      }
      continue;
    }

    if (lake.type === 'pond' && edit && edit.type === 'pond') {
      const outline = lake.outline;
      let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
      for (const p of outline) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      const spanR = Math.max(12, Math.hypot(maxX - minX, maxZ - minZ) * 0.42);
      const refR = edit.mode === 'circle' ? edit.radiusM : spanR * 0.5;
      // Bigger ponds deepen automatically; user depth still respected
      const targetMaxDepth = clamp(Math.max(edit.depthM, 0.5 + Math.pow(refR, 0.48) * 0.45), 0.5, 20.0);

      const ix0 = Math.max(0, Math.floor(((minX - spacingM + half) / sizeM) * (gridSize - 1)));
      const ix1 = Math.min(gridSize - 1, Math.ceil(((maxX + spacingM + half) / sizeM) * (gridSize - 1)));
      const iz0 = Math.max(0, Math.floor(((minZ - spacingM + half) / sizeM) * (gridSize - 1)));
      const iz1 = Math.min(gridSize - 1, Math.ceil(((maxZ + spacingM + half) / sizeM) * (gridSize - 1)));

      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = -half + (iz / (gridSize - 1)) * sizeM;
        const row = iz * gridSize;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = -half + (ix / (gridSize - 1)) * sizeM;
          const idx = row + ix;
          const inside = pointInPolygon(wx, wz, outline);
          if (!inside) continue;

          const edgeDist = distToPolygonEdge(wx, wz, outline);
          const normD = clamp(edgeDist / Math.max(8, refR), 0, 1);
          const minInterior = edgeDist >= interiorShoreM ? 0.38 : 0.18;
          const carveD = Math.max(minInterior, targetMaxDepth * Math.pow(normD, 0.72));
          const target = levelM - carveD;
          if (heights[idx] > target) {
            waterDepth[idx] = Math.max(waterDepth[idx], heights[idx] - target);
            heights[idx] = target;
          } else {
            waterDepth[idx] = Math.max(waterDepth[idx], levelM - heights[idx]);
          }
          isWet[idx] = 1;
          if (Number.isNaN(waterSurface[idx]) || levelM < waterSurface[idx]) {
            waterSurface[idx] = levelM;
            waterSpeed[idx] = 0.18;
          }
        }
      }
    }
  }
}

/**
 * Pass B for lakes & ponds: shapes dry banks ONLY (`isWet[idx] === 0`).
 * Raises or lowers banks to sit >= 0.35 m above water with a smooth natural slope.
 * Never raises ground inside another river, lake, pond, or sea.
 */
export function shapeLakeBanks(
  lakes: ReadonlyArray<ComputedLakeMesh>,
  editsById: Map<string, UserPondEdit | UserFillLakeEdit>,
  heights: Float32Array,
  isWet: Uint8Array,
  bankRaiseY: Float32Array,
  bankDistBest: Float32Array,
  bankMaxWidth: Float32Array,
  bankRefSpeed: Float32Array,
  gridSize: number,
  sizeM: number,
  spacingM: number,
  beachMult: number,
  drySmoothMask?: Uint8Array,
): void {
  const half = sizeM * 0.5;
  const smoothstep = (e0: number, e1: number, x: number) => {
    const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const coreRimM = Math.max(spacingM * 1.5, 6.0);
  const edgeClearM = 0.34;

  for (const lake of lakes) {
    const edit = editsById.get(lake.editId);
    const levelM = lake.levelM;
    const bPad = Math.max(spacingM * 1.3, 10.5 * beachMult);

    if (lake.type === 'fillLake' && lake.mask && lake.maskBounds) {
      const mb = lake.maskBounds;
      const outPt = lake.overflowPoint;
      for (let z = 0; z < gridSize; z++) {
        const wz = -half + (z / (gridSize - 1)) * sizeM;
        const mz = clamp(Math.round(((wz - mb.minZ) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
        const row = z * gridSize;
        for (let x = 0; x < gridSize; x++) {
          const idx = row + x;
          if (isWet[idx]) continue;
          const wx = -half + (x / (gridSize - 1)) * sizeM;
          const mx = clamp(Math.round(((wx - mb.minX) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
          const nearFlood =
            (mx > 0 && lake.mask[mz * mb.gridSize + (mx - 1)] === 1) ||
            (mx + 1 < mb.gridSize && lake.mask[mz * mb.gridSize + (mx + 1)] === 1) ||
            (mz > 0 && lake.mask[(mz - 1) * mb.gridSize + mx] === 1) ||
            (mz + 1 < mb.gridSize && lake.mask[(mz + 1) * mb.gridSize + mx] === 1);
          if (nearFlood) {
            const isOutflowNotch = outPt !== undefined && Math.hypot(wx - outPt.x, wz - outPt.z) <= spacingM * 4;
            if (!isOutflowNotch) {
              const reqY = levelM + edgeClearM;
              if (reqY > bankRaiseY[idx]) bankRaiseY[idx] = reqY;
            }
            if (drySmoothMask) drySmoothMask[idx] = 1;
          }
          if (beachMult > 0.02 && Math.abs(heights[idx] - levelM) <= bPad * 0.45) {
            const dh = Math.abs(heights[idx] - levelM);
            if (dh < bankDistBest[idx]) {
              bankDistBest[idx] = dh * 1.6;
              bankMaxWidth[idx] = bPad;
              bankRefSpeed[idx] = 0.22;
            }
          }
        }
      }
      continue;
    }

    if (lake.type === 'pond' && edit && edit.type === 'pond') {
      const outline = lake.outline;
      let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
      for (const p of outline) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      const spanR = Math.max(12, Math.hypot(maxX - minX, maxZ - minZ) * 0.42);
      const rimWidthM = Math.max(18, spanR * 0.48);
      const pad = rimWidthM + bPad;
      const ix0 = Math.max(0, Math.floor(((minX - pad + half) / sizeM) * (gridSize - 1)));
      const ix1 = Math.min(gridSize - 1, Math.ceil(((maxX + pad + half) / sizeM) * (gridSize - 1)));
      const iz0 = Math.max(0, Math.floor(((minZ - pad + half) / sizeM) * (gridSize - 1)));
      const iz1 = Math.min(gridSize - 1, Math.ceil(((maxZ + pad + half) / sizeM) * (gridSize - 1)));

      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = -half + (iz / (gridSize - 1)) * sizeM;
        const row = iz * gridSize;
        for (let ix = ix0; ix <= ix1; ix++) {
          const idx = row + ix;
          if (isWet[idx]) continue; // Never raise/shape inside any water body!
          const wx = -half + (ix / (gridSize - 1)) * sizeM;
          const edgeDist = distToPolygonEdge(wx, wz, outline);
          if (edgeDist > rimWidthM) continue;

          if (drySmoothMask) drySmoothMask[idx] = 1;

          if (edgeDist <= coreRimM) {
            const reqY = levelM + edgeClearM;
            if (reqY > bankRaiseY[idx]) bankRaiseY[idx] = reqY;
          }
          // Smoothly lower overly steep rim down toward natural lake bank (no artificial raised berm)
          if (heights[idx] > levelM + edgeClearM) {
            const t = smoothstep(0, rimWidthM, edgeDist);
            const lowered = lerp(levelM + edgeClearM, heights[idx], t);
            heights[idx] = Math.max(lowered, bankRaiseY[idx] > -Infinity ? bankRaiseY[idx] : lowered);
          }

          if (beachMult > 0.02 && edgeDist <= bPad && edgeDist < bankDistBest[idx]) {
            bankDistBest[idx] = edgeDist;
            bankMaxWidth[idx] = bPad;
            bankRefSpeed[idx] = 0.2;
          }
        }
      }
    }
  }
}

/**
 * Convenience wrapper running both Pass A (beds) and Pass B (dry banks) for lakes & ponds.
 */
export function applyLakesToGrid(
  lakes: ReadonlyArray<ComputedLakeMesh>,
  editsById: Map<string, UserPondEdit | UserFillLakeEdit>,
  heights: Float32Array,
  waterDepth: Float32Array,
  waterSurface: Float32Array,
  waterSpeed: Float32Array,
  bankDistBest: Float32Array,
  bankMaxWidth: Float32Array,
  bankRefSpeed: Float32Array,
  gridSize: number,
  sizeM: number,
  spacingM: number,
  beachMult: number,
): void {
  const isWet = new Uint8Array(gridSize * gridSize);
  const bankRaiseY = new Float32Array(gridSize * gridSize).fill(-Infinity);
  markAndCarveLakeBeds(lakes, editsById, heights, waterDepth, waterSurface, waterSpeed, isWet, gridSize, sizeM, spacingM);
  shapeLakeBanks(lakes, editsById, heights, isWet, bankRaiseY, bankDistBest, bankMaxWidth, bankRefSpeed, gridSize, sizeM, spacingM, beachMult);
  for (let i = 0; i < heights.length; i++) {
    if (!isWet[i] && bankRaiseY[i] > heights[i]) heights[i] = bankRaiseY[i];
  }
}
