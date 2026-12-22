/**
 * Pure automatic hydrology engine on a ~35x35 km coarse analysis grid:
 * - Priority-flood depression filling (min-heap, zero GC churn)
 * - D8 flow direction & local slope
 * - Topological O(N) flow accumulation (counts water entering from outside the map)
 * - Smooth vector river paths with clean tributary junctions, meandering on flat ground,
 *   and strictly downhill water surfaces (no gaps at chunk or map edges)
 * - Simplified stream-power erosion (steep: narrow V-shaped, flat: wider meandering)
 * - Smooth beaches & banks chosen from slope, altitude, biome, and water speed
 * ZERO Three.js or DOM imports.
 */

import type { WorldOrigin } from '../core/geo';
import { clamp, lerp } from '../core/math';
import { fbm2D } from '../core/noise';
import type { DemTile } from '../data/types';
import { sampleDemMosaic, sampleHeightfieldWorld, transformElevWithSliders } from './heightfield';
import {
  ANALYSIS_GRID_SIZE,
  BANK_GRAVEL,
  BANK_MUD,
  BANK_NONE,
  BANK_REEDS,
  BANK_ROCK,
  BANK_SAND,
  BIOME_SAND,
  type ComputedLakeMesh,
  type MapRiverPath,
  type MapSliderParams,
  type RiverClass,
  type RiverClassOverride,
  type RiverPathPoint,
  type UserEditMeta,
  type UserFillLakeEdit,
  type UserPondEdit,
  type UserWaterEdit,
  type WaterTile,
  type WaterTileMeta,
} from './mapTypes';
import {
  classifyRiver,
  defaultWidthForClass,
  depthFromWidth,
  measureRealRiverWidth,
  sampleRiverProfile,
  smoothRiverPath,
  type ImageryWaterGrid,
} from './riverGeometry';
import {
  computeFillLake,
  computePondLake,
  computeUserRiverPath,
  markAndCarveLakeBeds,
  shapeLakeBanks,
} from './waterEdits';
import { buildUnifiedWaterField } from './waterSdf';
import { buildSparseWaterTiles, MIN_VISIBLE_RIVER_WIDTH_M, WATER_EDGE_TUCK_M } from './waterTiles';

// 8-connected D8 neighbor offsets (index 0..7)
const DX8 = new Int8Array([1, 1, 0, -1, -1, -1, 0, 1]);
const DZ8 = new Int8Array([0, 1, 1, 1, 0, -1, -1, -1]);
const DIST8 = new Float32Array([1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2]);

export interface FlowAnalysis {
  size: number;
  spanM: number;
  cellSizeM: number;
  rawDem: Float32Array;
  filledDem: Float32Array;
  flowDir: Int8Array;      // 0..7 index into DX8/DZ8, or -1 at border outlet
  slope: Float32Array;     // tan(slope)
  accumCells: Float32Array; // upstream drainage cell count (includes self)
  cellAreaKm2: number;
}

export interface RiverCarveResult {
  rivers: MapRiverPath[];
  lakes: ComputedLakeMesh[];
  editMetas: UserEditMeta[];
  heights: Float32Array;
  waterDepth: Float32Array;
  waterSurface: Float32Array;
  waterSdfSize: number;
  waterSdf: Float32Array;
  waterSdfLevel: Float32Array;
  waterTileMeta?: WaterTileMeta;
  waterTiles?: WaterTile[];
  bankMask: Uint8Array;
  bankWeight: Float32Array; // 0..1 float for preview, caller packs to Uint8 if needed
  outMin: number;
  outMax: number;
  seaLevelY: number | null;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Compact binary min-heap for Barnes priority-flood depression filling. */
class MinHeap {
  private readonly ids: Int32Array;
  private readonly keys: Float32Array;
  private len = 0;

  constructor(cap: number) {
    this.ids = new Int32Array(cap);
    this.keys = new Float32Array(cap);
  }

  get size(): number {
    return this.len;
  }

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
    const ti = this.ids[a];
    this.ids[a] = this.ids[b];
    this.ids[b] = ti;
    const tk = this.keys[a];
    this.keys[a] = this.keys[b];
    this.keys[b] = tk;
  }
}

/**
 * Runs priority-flood depression filling, D8 flow direction, and O(N) flow accumulation
 * over the ~35x35 km coarse DEM centered on the map.
 */
export function buildFlowAnalysis(
  coarseDemTiles: Map<string, DemTile>,
  coarseOrigin: WorldOrigin,
  coarseSpanM: number,
  analysisSize = ANALYSIS_GRID_SIZE,
  onProgress?: (frac: number) => void,
): FlowAnalysis {
  const n = analysisSize;
  const total = n * n;
  const cellSizeM = coarseSpanM / (n - 1);
  const half = coarseSpanM * 0.5;
  const rawDem = new Float32Array(total);

  for (let z = 0; z < n; z++) {
    const wz = -half + z * cellSizeM;
    const row = z * n;
    for (let x = 0; x < n; x++) {
      const wx = -half + x * cellSizeM;
      rawDem[row + x] = sampleDemMosaic(coarseDemTiles, coarseOrigin, wx, wz);
    }
    if (onProgress && (z & 31) === 0) onProgress(0.35 * (z / n));
  }

  return buildFlowAnalysisFromGrid(rawDem, n, coarseSpanM, onProgress);
}

/** Pure grid-only entry point (also used directly in unit tests). */
export function buildFlowAnalysisFromGrid(
  rawDem: Float32Array,
  n: number,
  spanM: number,
  onProgress?: (frac: number) => void,
): FlowAnalysis {
  const total = n * n;
  const cellSizeM = spanM / Math.max(1, n - 1);
  const cellAreaKm2 = (cellSizeM * cellSizeM) / 1e6;

  // 1. Priority-flood depression filling (epsilon ensures flat regions drain deterministically)
  const filledDem = new Float32Array(total);
  const visited = new Uint8Array(total);
  const heap = new MinHeap(total);
  const eps = 0.002;

  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      if (x === 0 || z === 0 || x === n - 1 || z === n - 1) {
        const idx = z * n + x;
        filledDem[idx] = rawDem[idx];
        visited[idx] = 1;
        heap.push(idx, filledDem[idx]);
      }
    }
  }

  while (heap.size > 0) {
    const u = heap.pop();
    const ux = u % n;
    const uz = (u / n) | 0;
    const uh = filledDem[u];
    for (let d = 0; d < 8; d++) {
      const nx = ux + DX8[d];
      const nz = uz + DZ8[d];
      if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
      const v = nz * n + nx;
      if (visited[v]) continue;
      visited[v] = 1;
      const rh = rawDem[v];
      filledDem[v] = rh > uh + eps ? rh : uh + eps;
      heap.push(v, filledDem[v]);
    }
  }
  onProgress?.(0.65);

  // 2. D8 flow direction & local slope
  const flowDir = new Int8Array(total).fill(-1);
  const slope = new Float32Array(total);
  const indegree = new Int32Array(total);

  for (let z = 0; z < n; z++) {
    const row = z * n;
    for (let x = 0; x < n; x++) {
      const u = row + x;
      if (x === 0 || z === 0 || x === n - 1 || z === n - 1) {
        flowDir[u] = -1;
        continue;
      }
      const uh = filledDem[u];
      let bestDir = -1;
      let bestDrop = 0;
      for (let d = 0; d < 8; d++) {
        const v = (z + DZ8[d]) * n + (x + DX8[d]);
        const drop = (uh - filledDem[v]) / (DIST8[d] * cellSizeM);
        if (drop > bestDrop) {
          bestDrop = drop;
          bestDir = d;
        }
      }
      flowDir[u] = bestDir;
      slope[u] = bestDrop;
      if (bestDir >= 0) {
        const v = (z + DZ8[bestDir]) * n + (x + DX8[bestDir]);
        indegree[v]++;
      }
    }
  }
  onProgress?.(0.82);

  // 3. Topological O(N) flow accumulation (guarantees exact upstream sums)
  const accumCells = new Float32Array(total).fill(1);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < total; i++) {
    if (indegree[i] === 0) queue[tail++] = i;
  }
  while (head < tail) {
    const u = queue[head++];
    const d = flowDir[u];
    if (d < 0) continue;
    const ux = u % n;
    const uz = (u / n) | 0;
    const v = (uz + DZ8[d]) * n + (ux + DX8[d]);
    accumCells[v] += accumCells[u];
    if (--indegree[v] === 0) queue[tail++] = v;
  }

  onProgress?.(1.0);
  return {
    size: n,
    spanM,
    cellSizeM,
    rawDem,
    filledDem,
    flowDir,
    slope,
    accumCells,
    cellAreaKm2,
  };
}

function analysisToWorld(ax: number, az: number, a: FlowAnalysis): { x: number; z: number } {
  const half = a.spanM * 0.5;
  return {
    x: -half + ax * a.cellSizeM,
    z: -half + az * a.cellSizeM,
  };
}

/**
 * Extracts smooth vector river reaches from the cached 35x35 km FlowAnalysis.
 * Tributaries terminate on exact shared junction nodes so joins have zero gaps.
 * Water surface elevations are strictly downhill across every reach and junction.
 */
export function extractRiverPaths(
  analysis: FlowAnalysis,
  innerSizeM: number,
  originalHeights: Float32Array,
  origGridSize: number,
  minElev: number,
  maxElev: number,
  sliders: MapSliderParams,
  imageryWater?: ImageryWaterGrid,
  riverOverrides?: Record<number, RiverClassOverride>,
): MapRiverPath[] {
  if (sliders.riverDensity <= 0.02) return [];

  const n = analysis.size;
  const halfInner = innerSizeM * 0.5;
  const marginM = Math.max(420, analysis.cellSizeM * 2.5);
  const boundHalf = halfInner + marginM;

  // Determine accumulation threshold inside the inner map area
  let maxAccumInner = 1;
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      const wp = analysisToWorld(x, z, analysis);
      if (Math.abs(wp.x) <= halfInner && Math.abs(wp.z) <= halfInner) {
        const a = analysis.accumCells[z * n + x];
        if (a > maxAccumInner) maxAccumInner = a;
      }
    }
  }

  // Lower threshold -> higher density. Scaled smoothly against basin catchment.
  const densityNorm = clamp(sliders.riverDensity, 0.05, 2.0);
  const baseFrac = lerp(0.22, 0.018, clamp(densityNorm / 2.0, 0, 1));
  const threshold = Math.max(
    4 / Math.max(0.01, analysis.cellAreaKm2 * 20),
    Math.min(maxAccumInner * 0.35, maxAccumInner * baseFrac),
  );

  // Mark stream cells inside expanded bounds (includes rivers entering from outside!)
  const isStream = new Uint8Array(n * n);
  const streamInDeg = new Int16Array(n * n);
  for (let z = 0; z < n; z++) {
    const row = z * n;
    for (let x = 0; x < n; x++) {
      const idx = row + x;
      if (analysis.accumCells[idx] < threshold) continue;
      const wp = analysisToWorld(x, z, analysis);
      if (Math.abs(wp.x) <= boundHalf && Math.abs(wp.z) <= boundHalf) {
        isStream[idx] = 1;
      }
    }
  }

  for (let z = 0; z < n; z++) {
    const row = z * n;
    for (let x = 0; x < n; x++) {
      const u = row + x;
      if (!isStream[u]) continue;
      const d = analysis.flowDir[u];
      if (d < 0) continue;
      const v = (z + DZ8[d]) * n + (x + DX8[d]);
      if (isStream[v]) streamInDeg[v]++;
    }
  }

  const sampleScaledElev = (wx: number, wz: number): number => {
    const rawH =
      Math.abs(wx) <= halfInner && Math.abs(wz) <= halfInner
        ? sampleHeightfieldWorld(originalHeights, origGridSize, innerSizeM, wx, wz)
        : sampleHeightfieldWorld(analysis.filledDem, n, analysis.spanM, wx, wz);
    return transformElevWithSliders(rawH, minElev, maxElev, sliders);
  };

  // Build reaches between sources/junctions and downstream junctions/outlets
  interface RawReach {
    id: number;
    nodes: number[]; // analysis grid indices
    startKey: number;
    endKey: number;
    riverClass: RiverClass;
    detectedWidthM?: number;
    rawPts: RiverPathPoint[];
    points: RiverPathPoint[];
    rawCenterElev: Float32Array;
    rerouted: boolean;
  }

  const reaches: RawReach[] = [];
  const started = new Uint8Array(n * n);

  // Starts are source cells (streamInDeg === 0) or confluence cells (streamInDeg >= 2)
  const starts: number[] = [];
  for (let i = 0; i < n * n; i++) {
    if (!isStream[i]) continue;
    if (streamInDeg[i] === 0 || streamInDeg[i] >= 2) starts.push(i);
  }

  // Sort starts highest-first so upstream reaches initialize cleanly
  starts.sort((a, b) => analysis.filledDem[b] - analysis.filledDem[a]);

  for (const s of starts) {
    if (started[s]) continue;
    started[s] = 1;
    const nodes: number[] = [s];
    let curr = s;
    for (let guard = 0; guard < n * 4; guard++) {
      const d = analysis.flowDir[curr];
      if (d < 0) break;
      const cx = curr % n;
      const cz = (curr / n) | 0;
      const next = (cz + DZ8[d]) * n + (cx + DX8[d]);
      if (!isStream[next]) {
        nodes.push(next);
        break;
      }
      nodes.push(next);
      if (streamInDeg[next] >= 2) break;
      curr = next;
    }
    if (nodes.length < 2) continue;

    // Convert nodes to raw world points with class-based width/depth + optional real imagery width
    const rawPts: RiverPathPoint[] = [];
    let reachMaxAccum = 1;
    let reachMaxAreaKm2 = 0.05;
    for (let i = 0; i < nodes.length; i++) {
      const idx = nodes[i];
      const ax = idx % n;
      const az = (idx / n) | 0;
      const wp = analysisToWorld(ax, az, analysis);
      const accum = analysis.accumCells[idx];
      const areaKm2 = Math.max(0.05, accum * analysis.cellAreaKm2);
      if (accum > reachMaxAccum) reachMaxAccum = accum;
      if (areaKm2 > reachMaxAreaKm2) reachMaxAreaKm2 = areaKm2;
      const sl = analysis.slope[idx];
      const speed = clamp(Math.sqrt(Math.max(0.0005, sl)) * 12 + Math.pow(areaKm2, 0.12) * 0.35, 0.15, 10);
      rawPts.push({
        x: wp.x,
        z: wp.z,
        y: sampleScaledElev(wp.x, wp.z),
        widthM: 8,
        depthM: 1,
        speed,
        slope: sl,
      });
    }

    // Stable deterministic reach ID tied to the source/junction cell in FlowAnalysis
    // so deleted & overridden auto rivers stay persistent when sliders regenerate the network.
    const reachId = nodes[0] + 1;
    const override = riverOverrides?.[reachId];
    if (override?.deleted) continue;
    const detectedWidthM = imageryWater ? measureRealRiverWidth(rawPts, imageryWater) : undefined;
    const autoClass = classifyRiver(
      reachMaxAccum / Math.max(1, maxAccumInner),
      reachMaxAreaKm2,
      sliders.matchRealWidth ? detectedWidthM : undefined,
    );
    const riverClass: RiverClass = override?.riverClass ?? autoClass;

    // Assign natural downstream-widening class widths & depth = clamp(0.3*w^0.55, 0.5, 20)*slider
    for (let i = 0; i < nodes.length; i++) {
      const idx = nodes[i];
      const accumFrac = clamp(
        (analysis.accumCells[idx] - threshold) / Math.max(1, maxAccumInner - threshold),
        0,
        1,
      );
      let widthM: number;
      if (override?.widthM !== undefined) {
        widthM = clamp(override.widthM, 2, 2000);
      } else if (sliders.matchRealWidth && detectedWidthM !== undefined && detectedWidthM > 0) {
        const taper = lerp(0.88, 1.08, i / Math.max(1, nodes.length - 1));
        widthM = clamp(detectedWidthM * taper * clamp(sliders.riverWidth, 0.15, 4.0), 2, 2000);
      } else {
        widthM = defaultWidthForClass(riverClass, accumFrac, sliders.riverWidth, sliders.mainRiverWidthM);
      }
      const depthM =
        override?.depthM !== undefined
          ? clamp(override.depthM, 0.25, 40)
          : depthFromWidth(widthM, riverClass, sliders.riverDepth);
      rawPts[i].widthM = widthM;
      rawPts[i].depthM = depthM;
      rawPts[i].y = sampleScaledElev(rawPts[i].x, rawPts[i].z) - 0.4;
    }

    reaches.push({
      id: reachId,
      nodes,
      startKey: nodes[0],
      endKey: nodes[nodes.length - 1],
      riverClass,
      detectedWidthM,
      rawPts: rawPts.map((p) => ({ ...p })),
      points: rawPts,
      rawCenterElev: new Float32Array(rawPts.length),
      rerouted: false,
    });
  }

  // STEP 1: Finalize all XZ paths first (valley-guarded meandering -> spline -> bend radius).
  // Reject any lateral displacement that pushes a river up a valley side or across a ridge.
  const finalizeReachPath = (r: RawReach, allowMeander: boolean): void => {
    let pts = r.rawPts.map((p) => ({ ...p }));

    if (allowMeander && sliders.meandering > 0.01 && pts.length >= 4) {
      let totalLen = 0;
      const cumLen = new Float32Array(pts.length);
      for (let i = 1; i < pts.length; i++) {
        totalLen += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
        cumLen[i] = totalLen;
      }
      const displaced: RiverPathPoint[] = pts.map((p) => ({ ...p }));
      for (let i = 1; i < pts.length - 1; i++) {
        const prev = pts[i - 1];
        const next = pts[i + 1];
        const dx = next.x - prev.x;
        const dz = next.z - prev.z;
        const len = Math.hypot(dx, dz);
        if (len < 1e-3) continue;
        const nx = -dz / len;
        const nz = dx / len;
        const p = pts[i];
        const origH = sampleScaledElev(p.x, p.z);
        const t = totalLen > 0 ? cumLen[i] / totalLen : 0;
        const endFade = Math.sin(t * Math.PI); // 0 at both endpoints/junctions
        const flatFade = smoothstep(0.14, 0.012, p.slope);
        const edgeDist = boundHalf - Math.max(Math.abs(p.x), Math.abs(p.z));
        const edgeFade = smoothstep(0, 120, edgeDist);
        const wave = Math.sin(cumLen[i] / Math.max(90, p.widthM * 8.5) + r.id * 1.7);
        const noise = (fbm2D(p.x * 0.0022, p.z * 0.0022, 2, 709) - 0.5) * 2;
        const amp = Math.min(260, p.widthM * 1.45 * sliders.meandering) * flatFade * endFade * edgeFade;
        const offset = (wave * 0.72 + noise * 0.28) * amp;
        const maxRise = Math.max(1.0, p.depthM * 0.55);

        // Shrink offset if it climbs a valley side or crosses a ridge
        for (const scale of [1.0, 0.65, 0.35, 0.0]) {
          if (scale === 0) break;
          const cx = p.x + nx * offset * scale;
          const cz = p.z + nz * offset * scale;
          const candH = sampleScaledElev(cx, cz);
          const midH1 = sampleScaledElev((prev.x + cx) * 0.5, (prev.z + cz) * 0.5);
          const midH2 = sampleScaledElev((next.x + cx) * 0.5, (next.z + cz) * 0.5);
          const refPrev = Math.max(origH, sampleScaledElev(prev.x, prev.z));
          const refNext = Math.max(origH, sampleScaledElev(next.x, next.z));
          if (candH <= origH + maxRise && midH1 <= refPrev + maxRise * 1.2 && midH2 <= refNext + maxRise * 1.2) {
            displaced[i].x = cx;
            displaced[i].z = cz;
            break;
          }
        }
      }
      pts = displaced;
    }

    const smoothedXz = smoothRiverPath(pts, allowMeander ? 2.5 : 1.5, sampleScaledElev);

    // STEP 2: Sample terrain along the finalized XZ path at center and both banks every <= 8 m.
    // Water level = lowest of these minus 0.4 m. Rapid subdivision avoids flat shelves on steep drops.
    const profiled = sampleRiverProfile(
      smoothedXz,
      sampleScaledElev,
      MIN_VISIBLE_RIVER_WIDTH_M,
      halfInner,
      8,
    );
    r.points = profiled.points;
    r.rawCenterElev = profiled.rawCenterElev;
  };

  for (const r of reaches) finalizeReachPath(r, true);

  // STEP 3: Enforce strictly non-increasing downstream levels across the entire network
  // (including confluences) using fixed-point convergence. No forced trenching on flat plains.
  const enforceNetworkNonIncreasing = (): void => {
    const nodeWaterY = new Map<number, number>();
    const maxIters = Math.max(6, reaches.length + 4);
    for (let iter = 0; iter < maxIters; iter++) {
      let changed = false;
      for (const r of reaches) {
        const pts = r.points;
        if (pts.length === 0) continue;

        const startCap = nodeWaterY.get(r.startKey);
        if (startCap !== undefined && pts[0].y > startCap + 1e-4) {
          pts[0].y = startCap;
          changed = true;
        }
        for (let i = 1; i < pts.length; i++) {
          if (pts[i].y > pts[i - 1].y) {
            pts[i].y = pts[i - 1].y;
            changed = true;
          }
        }

        const endIdx = pts.length - 1;
        const curEnd = nodeWaterY.get(r.endKey);
        if (curEnd === undefined || pts[endIdx].y < curEnd - 1e-4) {
          nodeWaterY.set(r.endKey, pts[endIdx].y);
          changed = true;
        } else if (pts[endIdx].y > curEnd + 1e-4) {
          pts[endIdx].y = curEnd;
          changed = true;
        }

        const curStart = nodeWaterY.get(r.startKey);
        if (curStart === undefined || pts[0].y < curStart - 1e-4) {
          nodeWaterY.set(r.startKey, pts[0].y);
          changed = true;
        }
      }
      if (!changed) break;
    }
  };

  enforceNetworkNonIncreasing();

  // Pull tributary points that already lie inside a wider receiving river's channel
  // down to the receiving river's local water level so the creek meets the water cleanly
  // at the shoreline instead of floating above the main river as a wedge inside the confluence.
  const clampTributariesToReceivingChannels = (): void => {
    const reachesByNode = new Map<number, RawReach[]>();
    for (const r of reaches) {
      for (const key of [r.startKey, r.endKey]) {
        let list = reachesByNode.get(key);
        if (!list) {
          list = [];
          reachesByNode.set(key, list);
        }
        list.push(r);
      }
    }

    for (const trib of reaches) {
      if (trib.points.length < 2) continue;
      const connected = reachesByNode.get(trib.endKey);
      if (!connected) continue;
      const tribEndW = trib.points[trib.points.length - 1].widthM;
      const wideNeighbors = connected.filter((m) => {
        if (m === trib || m.points.length < 2) return false;
        const maxMW = m.points.reduce((acc, p) => Math.max(acc, p.widthM), 0);
        return maxMW > tribEndW * 1.25;
      });
      if (wideNeighbors.length === 0) continue;

      let changed = false;
      for (let i = 0; i < trib.points.length; i++) {
        const tp = trib.points[i];
        let bestMainY: number | null = null;
        let bestEff = Infinity;
        for (const m of wideNeighbors) {
          const mPts = m.points;
          for (let si = 0; si < mPts.length - 1; si++) {
            const a = mPts[si];
            const b = mPts[si + 1];
            const dx = b.x - a.x;
            const dz = b.z - a.z;
            const segLenSq = dx * dx + dz * dz;
            if (segLenSq < 1e-4) continue;
            const rawT = ((tp.x - a.x) * dx + (tp.z - a.z) * dz) / segLenSq;
            const t = clamp(rawT, 0, 1);
            const dist = Math.hypot(tp.x - (a.x + dx * t), tp.z - (a.z + dz * t));
            const hw = lerp(a.widthM, b.widthM, t) * 0.5;
            if (dist <= hw + 8.0) {
              const segLen = Math.sqrt(segLenSq);
              const beyond = rawT < 0 ? -rawT * segLen : rawT > 1 ? (rawT - 1) * segLen : 0;
              const eff = dist + beyond * 4.0;
              if (eff < bestEff) {
                bestEff = eff;
                bestMainY = lerp(a.y, b.y, t);
              }
            }
          }
        }
        if (bestMainY !== null && tp.y > bestMainY) {
          tp.y = bestMainY;
          changed = true;
        }
      }

      if (changed) {
        for (let i = 1; i < trib.points.length; i++) {
          if (trib.points[i].y > trib.points[i - 1].y) {
            trib.points[i].y = trib.points[i - 1].y;
          }
        }
      }
    }
  };

  clampTributariesToReceivingChannels();

  // STEP 5: If keeping water downhill requires a cut deeper than max(6 m, 2 * depth),
  // reroute auto rivers along the un-meandered flow-direction path instead of digging a trench.
  let anyRerouted = false;
  for (const r of reaches) {
    let worstCut = 0;
    let worstLimit = 6;
    for (let i = 0; i < r.points.length; i++) {
      const cut = r.rawCenterElev[i] - r.points[i].y;
      const limit = Math.max(6.0, r.points[i].depthM * 2.0);
      if (cut > limit && cut - limit > worstCut - worstLimit) {
        worstCut = cut;
        worstLimit = limit;
      }
    }
    if (worstCut > worstLimit && !r.rerouted) {
      r.rerouted = true;
      finalizeReachPath(r, false);
      anyRerouted = true;
    }
  }
  if (anyRerouted) {
    enforceNetworkNonIncreasing();
    clampTributariesToReceivingChannels();
  }

  return reaches.map((r) => ({
    id: r.id,
    riverClass: r.riverClass,
    detectedWidthM: r.detectedWidthM,
    points: r.points,
  }));
}

/**
 * Applies non-cumulative height sliders, simplified stream-power river/valley erosion,
 * and computes smooth beaches & banks (gravel, sand, mud, rock, reeds) for ALL water types.
 */
export function buildRiversAndCarve(
  analysis: FlowAnalysis | null,
  originalHeights: Float32Array,
  biomeMask: Uint8Array,
  gridSize: number,
  sizeM: number,
  spacingM: number,
  minElev: number,
  maxElev: number,
  sliders: MapSliderParams,
  precomputedRivers?: MapRiverPath[],
  onProgress?: (frac: number) => void,
  waterEdits: UserWaterEdit[] = [],
  precomputedLakes?: ComputedLakeMesh[],
  imageryWater?: ImageryWaterGrid,
  riverOverrides?: Record<number, RiverClassOverride>,
): RiverCarveResult {
  const total = gridSize * gridSize;
  const half = sizeM * 0.5;
  const span = Math.max(1, maxElev - minElev);
  const heights = new Float32Array(total);
  const waterDepth = new Float32Array(total);
  const waterSurface = new Float32Array(total).fill(NaN);
  const waterSpeed = new Float32Array(total);
  const bankMask = new Uint8Array(total);
  const bankWeight = new Float32Array(total);
  const seaLevelY = sliders.seaLevelEnabled ? minElev + sliders.seaLevelOffsetM : null;

  // 1. Base non-cumulative slider transform from immutable originalHeights
  let outMin = Infinity;
  let outMax = -Infinity;
  for (let i = 0; i < total; i++) {
    const h = transformElevWithSliders(originalHeights[i], minElev, maxElev, sliders);
    heights[i] = h;
    if (h < outMin) outMin = h;
    if (h > outMax) outMax = h;
  }
  onProgress?.(0.15);

  // 2. Reuse exact river & lake paths if provided (so preview & final world match identically)
  let rivers: MapRiverPath[];
  const lakes: ComputedLakeMesh[] = [];
  const editMetas: UserEditMeta[] = [];
  const editsById = new Map<string, UserPondEdit | UserFillLakeEdit>();
  for (const e of waterEdits) {
    if (e.type === 'pond' || e.type === 'fillLake') editsById.set(e.id, e);
  }

  if (precomputedRivers && precomputedLakes) {
    rivers = precomputedRivers;
    lakes.push(...precomputedLakes);
  } else {
    const autoRivers =
      precomputedRivers ??
      (analysis
        ? extractRiverPaths(
            analysis,
            sizeM,
            originalHeights,
            gridSize,
            minElev,
            maxElev,
            sliders,
            imageryWater,
            riverOverrides,
          )
        : []);
    rivers = [...autoRivers];
    let nextRiverId = 1_000_000;

    for (const edit of waterEdits) {
      if (edit.type === 'river' && analysis) {
        const res = computeUserRiverPath(
          edit,
          analysis,
          originalHeights,
          gridSize,
          sizeM,
          minElev,
          maxElev,
          sliders,
          autoRivers,
          nextRiverId++,
        );
        if (res.river) rivers.push(res.river);
        editMetas.push(res.meta);
      } else if (edit.type === 'fillLake' && analysis) {
        const res = computeFillLake(edit, analysis, minElev, maxElev, sliders, nextRiverId++);
        if (res.lake) lakes.push(res.lake);
        if (res.outflow) rivers.push(res.outflow);
        editMetas.push(res.meta);
      } else if (edit.type === 'pond') {
        const res = computePondLake(edit, originalHeights, gridSize, sizeM, minElev, maxElev, sliders);
        if (res.lake) lakes.push(res.lake);
        editMetas.push(res.meta);
      }
    }
    if (precomputedLakes) {
      lakes.length = 0;
      lakes.push(...precomputedLakes);
    }
  }
  onProgress?.(0.32);

  // 3. TWO-PASS CARVING & BANK SHAPING (Pass A: ALL water beds first; Pass B: dry banks ONLY)
  const erosion = clamp(sliders.erosionStrength, 0, 2.5);
  const beachMult = clamp(sliders.beachWidth, 0, 3.0);
  const isWet = new Uint8Array(total);
  const wetRiverId = new Int32Array(total).fill(-1);
  const wetBestDist = new Float32Array(total).fill(Infinity);
  const bedTargetY = new Float32Array(total).fill(Infinity);
  const riverSurfY = new Float32Array(total).fill(Infinity);
  const riverSpdAt = new Float32Array(total);

  // Closest-river dry-bank tracking (prevents upstream/downstream segments fighting each other)
  const dryRiverId = new Int32Array(total).fill(-1);
  const dryBestShore = new Float32Array(total).fill(Infinity);
  const dryBestSurfY = new Float32Array(total).fill(Infinity);
  const dryBestHalfW = new Float32Array(total);
  const dryBestFloorMult = new Float32Array(total).fill(1.0);
  const dryBestApronMult = new Float32Array(total).fill(1.0);
  const dryBestCoreY = new Float32Array(total).fill(-Infinity);
  const dryAltCoreY = new Float32Array(total).fill(-Infinity);
  const bankRaiseY = new Float32Array(total).fill(-Infinity);
  const bankDistBest = new Float32Array(total).fill(Infinity);
  const bankMaxWidth = new Float32Array(total);
  const bankRefSpeed = new Float32Array(total);
  const drySmoothMask = new Uint8Array(total);

  // Enforce minimum visible width for carving & mesh: 8 m in final world, >= 1.5 cells in coarser preview
  const isCoarsePreview = spacingM > 6;
  const minVisibleWidthM = isCoarsePreview
    ? Math.max(MIN_VISIBLE_RIVER_WIDTH_M, spacingM * 1.5)
    : MIN_VISIBLE_RIVER_WIDTH_M;
  const interiorShoreM = Math.max(spacingM * 0.95, 3.8);
  const bankCoreM = Math.max(spacingM * 1.65, 6.0);
  const bankEdgeClearM = 0.34;

  // Network-wide non-increasing alignment for lake inlets/outlets & user rivers
  const isInsideLake = (lake: ComputedLakeMesh, wx: number, wz: number): boolean => {
    if (lake.type === 'fillLake' && lake.mask && lake.maskBounds) {
      const mb = lake.maskBounds;
      const mx = Math.round(((wx - mb.minX) / mb.sizeM) * (mb.gridSize - 1));
      const mz = Math.round(((wz - mb.minZ) / mb.sizeM) * (mb.gridSize - 1));
      return mx >= 0 && mz >= 0 && mx < mb.gridSize && mz < mb.gridSize && lake.mask[mz * mb.gridSize + mx] === 1;
    }
    if (lake.type === 'pond' && lake.outline.length >= 3) {
      let inside = false;
      const poly = lake.outline;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i];
        const b = poly[j];
        if ((a.z > wz) !== (b.z > wz) && wx < ((b.x - a.x) * (wz - a.z)) / (b.z - a.z + 1e-9) + a.x) {
          inside = !inside;
        }
      }
      return inside;
    }
    return false;
  };

  for (let pass = 0; pass < 2; pass++) {
    for (const lake of lakes) {
      for (const r of rivers) {
        const pts = r.points;
        if (pts.length === 0) continue;
        // Inlet: river ends inside lake while starting outside -> lake cannot sit above its inlet
        const endPt = pts[pts.length - 1];
        const startPt = pts[0];
        if (r.editId !== lake.editId && isInsideLake(lake, endPt.x, endPt.z) && !isInsideLake(lake, startPt.x, startPt.z)) {
          if (endPt.y < lake.levelM) lake.levelM = endPt.y;
        }
        // Outlet: starts near overflow point -> start <= lake.levelM
        if (
          lake.overflowPoint &&
          Math.hypot(startPt.x - lake.overflowPoint.x, startPt.z - lake.overflowPoint.z) <= spacingM * 6
        ) {
          startPt.y = Math.min(startPt.y, lake.levelM);
          for (let i = 1; i < pts.length; i++) {
            if (pts[i].y > pts[i - 1].y) pts[i].y = pts[i - 1].y;
          }
        }
      }
    }
  }
  for (const r of rivers) {
    for (let i = 1; i < r.points.length; i++) {
      if (r.points[i].y > r.points[i - 1].y) r.points[i].y = r.points[i - 1].y;
    }
  }

  // ---- PASS A: Identify ALL wet cells & carve ALL river/lake/pond/sea beds FIRST ----
  for (let ri = 0; ri < rivers.length; ri++) {
    const r = rivers[ri];
    const pts = r.points;
    for (let si = 0; si < pts.length - 1; si++) {
      const a = pts[si];
      const b = pts[si + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const segLenSq = dx * dx + dz * dz;
      if (segLenSq < 1e-4) continue;
      const segLen = Math.sqrt(segLenSq);
      const nx = -dz / segLen;
      const nz = dx / segLen;

      const maxW = Math.max(a.widthM, b.widthM, minVisibleWidthM);
      const avgSlope = (a.slope + b.slope) * 0.5;
      const slopeFactor = clamp(avgSlope / 0.16, 0, 1);
      const rPad = maxW * 0.5 + spacingM * 0.5;

      const minX = Math.min(a.x, b.x) - rPad;
      const maxX = Math.max(a.x, b.x) + rPad;
      const minZ = Math.min(a.z, b.z) - rPad;
      const maxZ = Math.max(a.z, b.z) + rPad;
      if (maxX < -half || minX > half || maxZ < -half || minZ > half) continue;

      const ix0 = Math.max(0, Math.floor(((minX + half) / sizeM) * (gridSize - 1)));
      const ix1 = Math.min(gridSize - 1, Math.ceil(((maxX + half) / sizeM) * (gridSize - 1)));
      const iz0 = Math.max(0, Math.floor(((minZ + half) / sizeM) * (gridSize - 1)));
      const iz1 = Math.min(gridSize - 1, Math.ceil(((maxZ + half) / sizeM) * (gridSize - 1)));

      const ka = a.curvature ?? 0;
      const kb = b.curvature ?? 0;

      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = -half + (iz / (gridSize - 1)) * sizeM;
        const row = iz * gridSize;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = -half + (ix / (gridSize - 1)) * sizeM;
          const rawT = ((wx - a.x) * dx + (wz - a.z) * dz) / segLenSq;
          const t = clamp(rawT, 0, 1);
          const ox = wx - (a.x + dx * t);
          const oz = wz - (a.z + dz * t);
          const dist = Math.hypot(ox, oz);

          const w = Math.max(minVisibleWidthM, lerp(a.widthM, b.widthM, t));
          const halfW = w * 0.5;
          if (dist > halfW) continue;

          const beyond = rawT < 0 ? -rawT * segLen : rawT > 1 ? (rawT - 1) * segLen : 0;
          const effDist = dist + beyond * 4.0;

          const idx = row + ix;
          const d = lerp(a.depthM, b.depthM, t);
          const surfY = lerp(a.y, b.y, t);
          const spd = lerp(a.speed, b.speed, t);

          // Deepest in middle and on outside of bends; shallow near edges; real bed even with erosion=0
          const u = dist / Math.max(1e-3, halfW);
          const k = lerp(ka, kb, t);
          const signedSide = (ox * nx + oz * nz) / Math.max(1e-3, halfW);
          const bendBias = clamp(-k * halfW * 3.0 * signedSide, -0.35, 0.55);
          const bedProfile = Math.pow(Math.max(0, 1 - u * u), lerp(0.82, 0.62, slopeFactor));
          const rawDepth = d * bedProfile * clamp(1 + bendBias * (1 - u * 0.45), 0.55, 1.45);
          const shoreInsetM = halfW - dist;
          // Ensure every interior wet point sits >= 0.35 m below water (smooth taper at immediate shoreline)
          const minBedDepth = shoreInsetM >= interiorShoreM ? 0.38 : lerp(0.18, 0.38, clamp(shoreInsetM / interiorShoreM, 0, 1));
          const localDepth = Math.max(minBedDepth, rawDepth);
          const targetY = surfY - localDepth;

          const prevRid = wetRiverId[idx];
          if (prevRid === -1) {
            isWet[idx] = 1;
            wetRiverId[idx] = ri;
            wetBestDist[idx] = effDist;
            bedTargetY[idx] = targetY;
            riverSurfY[idx] = surfY;
            riverSpdAt[idx] = spd;
          } else if (effDist < wetBestDist[idx] - 1e-4) {
            // Prefer non-endcap interior projections across both same-river bends and split confluence reaches
            wetRiverId[idx] = ri;
            wetBestDist[idx] = effDist;
            bedTargetY[idx] = ri === prevRid ? targetY : Math.min(bedTargetY[idx], targetY);
            riverSurfY[idx] = surfY;
            riverSpdAt[idx] = spd;
          } else if (ri !== prevRid && targetY < bedTargetY[idx] && beyond < 1.0) {
            bedTargetY[idx] = targetY;
          }
        }
      }
    }
    if (onProgress && (ri & 15) === 0) onProgress(0.32 + 0.24 * (ri / Math.max(1, rivers.length)));
  }

  // Apply river bed carvings FIRST (always lowers bed below water, even with erosion=0)
  for (let i = 0; i < total; i++) {
    if (bedTargetY[i] < Infinity && bedTargetY[i] < heights[i]) {
      waterDepth[i] = Math.max(waterDepth[i], heights[i] - bedTargetY[i]);
      heights[i] = bedTargetY[i];
    }
    if (riverSurfY[i] < Infinity) {
      waterSurface[i] = riverSurfY[i];
      waterSpeed[i] = riverSpdAt[i];
      waterDepth[i] = Math.max(waterDepth[i], Math.max(0, riverSurfY[i] - heights[i]));
    }
  }

  // Mark & carve lake/pond beds (Pass A)
  if (lakes.length > 0) {
    markAndCarveLakeBeds(
      lakes,
      editsById,
      heights,
      waterDepth,
      waterSurface,
      waterSpeed,
      isWet,
      gridSize,
      sizeM,
      spacingM,
    );
  }

  // Mark & carve sea level bed (Pass A)
  if (seaLevelY !== null) {
    for (let z = 0; z < gridSize; z++) {
      const row = z * gridSize;
      for (let x = 0; x < gridSize; x++) {
        const idx = row + x;
        if (heights[idx] <= seaLevelY) {
          isWet[idx] = 1;
          if (Number.isNaN(waterSurface[idx]) || seaLevelY > waterSurface[idx]) {
            waterSurface[idx] = seaLevelY;
            waterSpeed[idx] = 0.25;
          }
        }
      }
    }
    // Ensure interior wet sea cells sit at least 0.35 m below seaLevelY
    for (let z = 1; z < gridSize - 1; z++) {
      const row = z * gridSize;
      for (let x = 1; x < gridSize - 1; x++) {
        const idx = row + x;
        if (!isWet[idx] || waterSurface[idx] !== seaLevelY) continue;
        const interior =
          isWet[idx - 1] && isWet[idx + 1] && isWet[idx - gridSize] && isWet[idx + gridSize];
        if (interior && heights[idx] > seaLevelY - 0.38) {
          waterDepth[idx] = Math.max(waterDepth[idx], heights[idx] - (seaLevelY - 0.38));
          heights[idx] = seaLevelY - 0.38;
        }
      }
    }
  }

  onProgress?.(0.62);

  // ---- PASS B: Closest-river bank & valley apron shaping for DRY cells ONLY ----
  for (let ri = 0; ri < rivers.length; ri++) {
    const r = rivers[ri];
    const pts = r.points;
    for (let si = 0; si < pts.length - 1; si++) {
      const a = pts[si];
      const b = pts[si + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const segLenSq = dx * dx + dz * dz;
      if (segLenSq < 1e-4) continue;

      const maxW = Math.max(a.widthM, b.widthM, minVisibleWidthM);
      const avgSlope = (a.slope + b.slope) * 0.5;
      const slopeFactor = clamp(avgSlope / 0.16, 0, 1);

      const floorMult = erosion > 0.01 ? lerp(1.32, 1.12, slopeFactor) : 1.06;
      const slopeApronMult = erosion > 0.01 ? lerp(2.6, 1.45, slopeFactor) * (0.45 + erosion * 0.55) : 0.9;
      const beachPad = Math.max(spacingM * 1.4, (7.0 + maxW * 0.24) * beachMult);
      const smoothPad = Math.max(24, Math.min(68, maxW * 0.45));
      const influenceR = Math.max(maxW * 0.5 * (floorMult + slopeApronMult) + beachPad, maxW * 0.5 + smoothPad);

      const minX = Math.min(a.x, b.x) - influenceR;
      const maxX = Math.max(a.x, b.x) + influenceR;
      const minZ = Math.min(a.z, b.z) - influenceR;
      const maxZ = Math.max(a.z, b.z) + influenceR;
      if (maxX < -half || minX > half || maxZ < -half || minZ > half) continue;

      const ix0 = Math.max(0, Math.floor(((minX + half) / sizeM) * (gridSize - 1)));
      const ix1 = Math.min(gridSize - 1, Math.ceil(((maxX + half) / sizeM) * (gridSize - 1)));
      const iz0 = Math.max(0, Math.floor(((minZ + half) / sizeM) * (gridSize - 1)));
      const iz1 = Math.min(gridSize - 1, Math.ceil(((maxZ + half) / sizeM) * (gridSize - 1)));

      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = -half + (iz / (gridSize - 1)) * sizeM;
        const row = iz * gridSize;
        for (let ix = ix0; ix <= ix1; ix++) {
          const idx = row + ix;
          if (isWet[idx]) continue; // STRICT: never raise ground inside any river, lake, pond, or sea!
          const wx = -half + (ix / (gridSize - 1)) * sizeM;
          const t = clamp(((wx - a.x) * dx + (wz - a.z) * dz) / segLenSq, 0, 1);
          const dist = Math.hypot(wx - (a.x + dx * t), wz - (a.z + dz * t));

          const w = Math.max(minVisibleWidthM, lerp(a.widthM, b.widthM, t));
          const halfW = w * 0.5;
          const shoreDist = dist - halfW;
          if (shoreDist <= 0) continue;

          const surfY = lerp(a.y, b.y, t);
          const spd = lerp(a.speed, b.speed, t);
          const floorR = halfW * floorMult;
          const outerR = floorR + Math.max(12, halfW * slopeApronMult);
          const bPad = Math.max(spacingM * 1.2, (5.5 + halfW * 0.42) * beachMult);
          const smoothBandM = Math.max(24, Math.min(68, halfW * 0.9));
          if (dist > outerR + bPad && shoreDist > Math.max(bankCoreM, smoothBandM)) continue;

          if (shoreDist <= smoothBandM) {
            drySmoothMask[idx] = 1;
          }

          // Track nearest shoreline distance for smooth river beaches & banks
          if (shoreDist <= bPad && shoreDist < bankDistBest[idx]) {
            bankDistBest[idx] = shoreDist;
            bankMaxWidth[idx] = bPad;
            bankRefSpeed[idx] = spd;
          }

          const prevRid = dryRiverId[idx];
          if (shoreDist < dryBestShore[idx] - 1e-4) {
            // Preserve the old closest river's bank minimum if it came from a DIFFERENT river
            // (so two close rivers at different heights both keep their tucked edges buried).
            if (prevRid !== -1 && prevRid !== ri && dryBestCoreY[idx] > dryAltCoreY[idx]) {
              dryAltCoreY[idx] = dryBestCoreY[idx];
            }
            dryRiverId[idx] = ri;
            dryBestShore[idx] = shoreDist;
            dryBestSurfY[idx] = surfY;
            dryBestHalfW[idx] = halfW;
            dryBestFloorMult[idx] = floorMult;
            dryBestApronMult[idx] = slopeApronMult;
            dryBestCoreY[idx] = shoreDist <= bankCoreM ? surfY + bankEdgeClearM : -Infinity;
          } else if (ri !== prevRid && shoreDist <= bankCoreM) {
            const reqY = surfY + bankEdgeClearM;
            if (reqY > dryAltCoreY[idx]) dryAltCoreY[idx] = reqY;
          }
        }
      }
    }
    if (onProgress && (ri & 15) === 0) onProgress(0.62 + 0.16 * (ri / Math.max(1, rivers.length)));
  }

  // Lake & pond dry banks (Pass B)
  if (lakes.length > 0) {
    shapeLakeBanks(
      lakes,
      editsById,
      heights,
      isWet,
      bankRaiseY,
      bankDistBest,
      bankMaxWidth,
      bankRefSpeed,
      gridSize,
      sizeM,
      spacingM,
      beachMult,
      drySmoothMask,
    );
  }

  // Sea-level dry shoreline banks (guarantee edges tuck under terrain smoothly)
  if (seaLevelY !== null) {
    for (let z = 0; z < gridSize; z++) {
      const row = z * gridSize;
      for (let x = 0; x < gridSize; x++) {
        const idx = row + x;
        if (isWet[idx]) continue;
        const adjSea =
          (x > 0 && isWet[idx - 1] && waterSurface[idx - 1] === seaLevelY) ||
          (x + 1 < gridSize && isWet[idx + 1] && waterSurface[idx + 1] === seaLevelY) ||
          (z > 0 && isWet[idx - gridSize] && waterSurface[idx - gridSize] === seaLevelY) ||
          (z + 1 < gridSize && isWet[idx + gridSize] && waterSurface[idx + gridSize] === seaLevelY);
        if (adjSea && seaLevelY + bankEdgeClearM > bankRaiseY[idx]) {
          bankRaiseY[idx] = seaLevelY + bankEdgeClearM;
          drySmoothMask[idx] = 1;
        }
      }
    }
  }

  // Combine closest-river valley apron lowering & strict edge minimums on DRY cells ONLY
  const minBankClamp = new Float32Array(total).fill(-Infinity);
  for (let i = 0; i < total; i++) {
    if (isWet[i]) continue;
    let h = heights[i];

    if (dryRiverId[i] !== -1) {
      const hw = dryBestHalfW[i];
      const sd = dryBestShore[i];
      const surfY = dryBestSurfY[i];
      const dist = sd + hw;
      const floorR = hw * dryBestFloorMult[i];
      const outerR = floorR + Math.max(12, hw * dryBestApronMult[i]);

      // Gentle valley-wall lowering purely from the CLOSEST river reach (no upstream/downstream fighting,
      // and never creating an artificial raised dyke/levee crest!).
      if (dist < outerR) {
        const apronTop = surfY + Math.min(1.6, bankEdgeClearM + hw * 0.012);
        let targetLower = h;
        if (dist <= floorR) {
          const u = (dist - hw) / Math.max(1e-3, floorR - hw);
          targetLower = Math.min(h, lerp(surfY + bankEdgeClearM, apronTop, smoothstep(0, 1, u)));
        } else {
          const u = (dist - floorR) / Math.max(1e-3, outerR - floorR);
          const incise = lerp(apronTop, h, smoothstep(0, 1, u));
          targetLower = lerp(h, incise, clamp(0.5 + erosion * 0.45, 0.35, 0.95));
        }
        if (targetLower < h) h = targetLower;
      }
    }

    const reqMin = Math.max(bankRaiseY[i], dryBestCoreY[i], dryAltCoreY[i]);
    if (reqMin > -Infinity) {
      minBankClamp[i] = reqMin;
      if (reqMin > h) h = reqMin;
    }
    heights[i] = h;
  }

  // 3-pass masked Laplacian smoothing on dry bank cells so slope breaks, bends, confluences,
  // and raised low banks blend seamlessly into surrounding terrain (while staying >= minBankClamp!).
  const smoothBuf = new Float32Array(total);
  for (let pass = 0; pass < 3; pass++) {
    smoothBuf.set(heights);
    for (let z = 1; z < gridSize - 1; z++) {
      const row = z * gridSize;
      for (let x = 1; x < gridSize - 1; x++) {
        const idx = row + x;
        if (isWet[idx] || !drySmoothMask[idx]) continue;
        let sum = heights[idx] * 1.5;
        let wt = 1.5;
        const nL = idx - 1;
        const nR = idx + 1;
        const nU = idx - gridSize;
        const nD = idx + gridSize;
        if (!isWet[nL]) { sum += heights[nL]; wt += 1; }
        if (!isWet[nR]) { sum += heights[nR]; wt += 1; }
        if (!isWet[nU]) { sum += heights[nU]; wt += 1; }
        if (!isWet[nD]) { sum += heights[nD]; wt += 1; }
        let nextH = sum / wt;
        if (minBankClamp[idx] > nextH) nextH = minBankClamp[idx];
        smoothBuf[idx] = nextH;
      }
    }
    heights.set(smoothBuf);
  }

  outMin = Infinity;
  outMax = -Infinity;
  for (let i = 0; i < total; i++) {
    const h = heights[i];
    if (h < outMin) outMin = h;
    if (h > outMax) outMax = h;
  }
  onProgress?.(0.8);

  // 4. Beaches & Banks for ALL water types (rivers, streams, AND sea level shorelines)
  const seaBandM = Math.max(spacingM * 1.4, 9.5 * beachMult);
  const seaVertBand = Math.max(1.2, 4.2 * beachMult);

  for (let z = 0; z < gridSize; z++) {
    const row = z * gridSize;
    const zn = Math.max(0, z - 1);
    const zs = Math.min(gridSize - 1, z + 1);
    for (let x = 0; x < gridSize; x++) {
      const idx = row + x;
      const xw = Math.max(0, x - 1);
      const xe = Math.min(gridSize - 1, x + 1);
      const dhdx = (heights[row + xe] - heights[row + xw]) / Math.max(1, (xe - xw) * spacingM);
      const dhdz = (heights[zs * gridSize + x] - heights[zn * gridSize + x]) / Math.max(1, (zs - zn) * spacingM);
      const slopeDeg = (Math.atan(Math.hypot(dhdx, dhdz)) * 180) / Math.PI;
      const altNorm = clamp((heights[idx] - minElev) / span, 0, 1);

      let bestW = 0;
      let spd = 0.3;

      // River/stream bank weight
      if (beachMult > 0.02 && bankDistBest[idx] < bankMaxWidth[idx] && bankMaxWidth[idx] > 0) {
        const w = 1 - smoothstep(0, bankMaxWidth[idx], bankDistBest[idx]);
        if (w > bestW) {
          bestW = w;
          spd = bankRefSpeed[idx];
        }
      }

      // Sea/lake shoreline weight
      if (seaLevelY !== null && beachMult > 0.02) {
        const dh = heights[idx] - seaLevelY;
        if (dh >= -seaVertBand * 0.8 && dh <= seaVertBand) {
          const w = 1 - smoothstep(0, seaVertBand, Math.abs(dh));
          if (w > bestW) {
            bestW = w;
            spd = 0.25;
          }
        }
        // Subtle calm-water edge reeds check along direct neighbor contact
        if (bestW < 0.25 && dh > 0 && dh < seaBandM * 0.4) {
          if (
            (x > 0 && !Number.isNaN(waterSurface[idx - 1])) ||
            (x + 1 < gridSize && !Number.isNaN(waterSurface[idx + 1])) ||
            (z > 0 && !Number.isNaN(waterSurface[idx - gridSize])) ||
            (z + 1 < gridSize && !Number.isNaN(waterSurface[idx + gridSize]))
          ) {
            bestW = Math.max(bestW, 0.72);
            spd = 0.2;
          }
        }
      }

      // Wet channel beds under water also get matching bed material
      if (!Number.isNaN(waterSurface[idx])) {
        bestW = Math.max(bestW, 0.92);
        spd = waterSpeed[idx];
      }

      if (bestW <= 0.02) continue;

      const b = biomeMask[idx];
      let bank: number;
      if (slopeDeg > 23) {
        bank = BANK_ROCK;
      } else if (spd > 1.75 || (altNorm > 0.48 && spd > 0.95)) {
        bank = BANK_GRAVEL;
      } else if (spd < 0.72 && slopeDeg < 9.5 && altNorm < 0.55 && bestW > 0.52) {
        bank = BANK_REEDS;
      } else if (b === BIOME_SAND || altNorm < 0.16) {
        bank = BANK_SAND;
      } else {
        bank = BANK_MUD;
      }

      bankMask[idx] = bank;
      bankWeight[idx] = bestW;
    }
  }

  // 5. Build exact analytic river SDF + mask-based lake/sea SDF (no binary-mask river blobbing!)
  const sdfSize = Math.min(gridSize, 320);
  const waterField = buildUnifiedWaterField(
    rivers,
    lakes,
    heights,
    gridSize,
    sizeM,
    sdfSize,
    seaLevelY,
    minVisibleWidthM,
  );

  // 6. For full-resolution worlds, also build sparse 4 m water tiles containing ONLY wet regions
  let waterTileMeta: WaterTileMeta | undefined;
  let waterTiles: WaterTile[] | undefined;
  if (!isCoarsePreview) {
    const sparse = buildSparseWaterTiles(
      rivers,
      lakes,
      heights,
      gridSize,
      sizeM,
      seaLevelY,
      MIN_VISIBLE_RIVER_WIDTH_M,
    );
    waterTileMeta = sparse.meta;
    waterTiles = sparse.tiles;

    // Reconcile bed & dry shoreline heights with the final smoothed 4 m water tiles
    // so bends, confluences, and steep slope breaks NEVER expose shallow beds or floating edges.
    if (waterTiles.length > 0 && Math.abs(sparse.meta.cellSizeM - spacingM) < 1e-3) {
      const dryEdgeR = Math.max(bankCoreM, spacingM * 1.5, WATER_EDGE_TUCK_M + spacingM * 0.6);
      const interiorCutM = 0.42;
      const edgeTuckClearM = Math.max(bankEdgeClearM, 0.52);
      const touchedDry = new Uint8Array(total);
      const dryFloor = new Float32Array(minBankClamp);
      let anyDryTouched = false;
      let anyChanged = false;

      // Exact heightfield index lookup helper
      const worldToIdx = (wx: number, wz: number): number => {
        const hx = Math.round(((wx + half) / sizeM) * (gridSize - 1));
        const hz = Math.round(((wz + half) / sizeM) * (gridSize - 1));
        if (hx < 0 || hx >= gridSize || hz < 0 || hz >= gridSize) return -1;
        return hz * gridSize + hx;
      };

      // Pass 1: carve any wet interior below water and raise immediate dry shoreline cells NOW
      // so edge-tuck checks below see updated dry bank heights (never stale pre-lift heights).
      for (let ti = 0; ti < waterTiles.length; ti++) {
        const tile = waterTiles[ti];
        const tn = tile.gridSize;
        const step = tile.sizeM / Math.max(1, tn - 1);
        const wetInteriorSdf = -Math.max(step, 4.0);

        for (let iz = 0; iz < tn; iz++) {
          const wz = tile.minZ + iz * step;
          const hz = Math.round(((wz + half) / sizeM) * (gridSize - 1));
          if (hz < 0 || hz >= gridSize) continue;
          const tRow = iz * tn;
          const hRow = hz * gridSize;

          for (let ix = 0; ix < tn; ix++) {
            const i = tRow + ix;
            const sd = tile.sdf[i];
            if (sd > dryEdgeR) continue;
            const wy = tile.level[i];
            if (Number.isNaN(wy)) continue;

            const wx = tile.minX + ix * step;
            const hx = Math.round(((wx + half) / sizeM) * (gridSize - 1));
            if (hx < 0 || hx >= gridSize) continue;
            const hi = hRow + hx;

            if (sd <= 0) {
              const minClear = sd <= wetInteriorSdf ? interiorCutM : Math.max(0.22, lerp(0.22, interiorCutM, clamp(-sd / Math.abs(wetInteriorSdf), 0, 1)));
              const targetBed = wy - minClear;
              if (heights[hi] > targetBed) {
                heights[hi] = targetBed;
                waterDepth[hi] = Math.max(waterDepth[hi], wy - targetBed);
                waterSurface[hi] = wy;
                anyChanged = true;
              }
            } else if (!isWet[hi]) {
              const reqY = wy + edgeTuckClearM;
              if (reqY > dryFloor[hi]) dryFloor[hi] = reqY;
              if (reqY > heights[hi]) {
                heights[hi] = reqY;
                anyChanged = true;
              }
              touchedDry[hi] = 1;
              anyDryTouched = true;
            }
          }
        }
      }

      // Pass 2: ensure exact WATER_EDGE_TUCK_M iso-edge crossings on tile grids sit at or below terrain
      // without 1/tiny_w amplification spikes (when both endpoints are dry, distribute along the crossing gradient;
      // when one is wet, clamp weight safely >= 0.35 and apply immediately so consecutive edges converge smoothly).
      const liftDryVertex = (idx: number, req: number) => {
        if (req > dryFloor[idx]) dryFloor[idx] = req;
        if (req > heights[idx]) {
          heights[idx] = req;
          anyChanged = true;
        }
        touchedDry[idx] = 1;
        anyDryTouched = true;
      };

      const checkEdgeTuck = (
        ax: number, az: number, ad: number, ay: number,
        bx: number, bz: number, bd: number, by: number,
      ) => {
        const inA = ad <= WATER_EDGE_TUCK_M;
        const inB = bd <= WATER_EDGE_TUCK_M;
        if (inA === inB) return;
        if (Number.isNaN(ay) || Number.isNaN(by)) return;
        const denom = bd - ad;
        const t = Math.abs(denom) > 1e-6 ? clamp((WATER_EDGE_TUCK_M - ad) / denom, 0, 1) : 0.5;
        const iy = ay + (by - ay) * t;
        const idxA = worldToIdx(ax, az);
        const idxB = worldToIdx(bx, bz);
        if (idxA < 0 || idxB < 0) return;
        const hA = heights[idxA];
        const hB = heights[idxB];
        const wA = 1 - t;
        const wB = t;
        const ih = hA * wA + hB * wB;
        if (iy <= ih - 0.04) return;

        const deficit = iy + 0.08 - ih;
        const wetA = isWet[idxA] === 1;
        const wetB = isWet[idxB] === 1;

        if (!wetA && !wetB) {
          // Minimum-norm distribution along (wA, wB): denom wA^2 + wB^2 >= 0.5 always,
          // so neither dry vertex can ever blow up by 1/tiny_w when t is near 0 or 1.
          const normSq = Math.max(0.5, wA * wA + wB * wB);
          liftDryVertex(idxA, hA + (deficit * wA) / normSq);
          liftDryVertex(idxB, hB + (deficit * wB) / normSq);
        } else if (!wetA && wetB) {
          const w = Math.max(0.35, wA);
          liftDryVertex(idxA, hA + deficit / w);
        } else if (wetA && !wetB) {
          const w = Math.max(0.35, wB);
          liftDryVertex(idxB, hB + deficit / w);
        }
      };

      for (let edgePass = 0; edgePass < 2; edgePass++) {
        for (let ti = 0; ti < waterTiles.length; ti++) {
          const tile = waterTiles[ti];
          const tn = tile.gridSize;
          const step = tile.sizeM / Math.max(1, tn - 1);
          for (let iz = 0; iz < tn - 1; iz++) {
            const z0 = tile.minZ + iz * step;
            const z1 = z0 + step;
            const r0 = iz * tn;
            const r1 = r0 + tn;
            for (let ix = 0; ix < tn - 1; ix++) {
              const i00 = r0 + ix;
              const i10 = i00 + 1;
              const i01 = r1 + ix;
              const i11 = i01 + 1;
              const d00 = tile.sdf[i00];
              const d10 = tile.sdf[i10];
              const d01 = tile.sdf[i01];
              const d11 = tile.sdf[i11];
              if (d00 > WATER_EDGE_TUCK_M && d10 > WATER_EDGE_TUCK_M && d01 > WATER_EDGE_TUCK_M && d11 > WATER_EDGE_TUCK_M) continue;
              if (d00 <= WATER_EDGE_TUCK_M && d10 <= WATER_EDGE_TUCK_M && d01 <= WATER_EDGE_TUCK_M && d11 <= WATER_EDGE_TUCK_M) continue;
              const x0 = tile.minX + ix * step;
              const x1 = x0 + step;
              const y00 = tile.level[i00];
              const y10 = tile.level[i10];
              const y01 = tile.level[i01];
              const y11 = tile.level[i11];
              checkEdgeTuck(x0, z0, d00, y00, x1, z0, d10, y10);
              checkEdgeTuck(x0, z0, d00, y00, x0, z1, d01, y01);
              checkEdgeTuck(x1, z0, d10, y10, x0, z1, d01, y01);
              checkEdgeTuck(x1, z0, d10, y10, x1, z1, d11, y11);
              checkEdgeTuck(x0, z1, d01, y01, x1, z1, d11, y11);
            }
          }
        }
      }

      if (anyDryTouched) {
        // Dilate the dry smooth mask by 1 ring outward so raised shorelines taper smoothly into banks
        const smoothDry = new Uint8Array(touchedDry);
        for (let z = 1; z < gridSize - 1; z++) {
          const row = z * gridSize;
          for (let x = 1; x < gridSize - 1; x++) {
            const i = row + x;
            if (!touchedDry[i]) continue;
            if (!isWet[i - 1]) smoothDry[i - 1] = 1;
            if (!isWet[i + 1]) smoothDry[i + 1] = 1;
            if (!isWet[i - gridSize]) smoothDry[i - gridSize] = 1;
            if (!isWet[i + gridSize]) smoothDry[i + gridSize] = 1;
          }
        }
        const rBuf = new Float32Array(total);
        for (let pass = 0; pass < 3; pass++) {
          rBuf.set(heights);
          for (let z = 1; z < gridSize - 1; z++) {
            const row = z * gridSize;
            for (let x = 1; x < gridSize - 1; x++) {
              const i = row + x;
              if (!smoothDry[i] || isWet[i]) continue;
              let sum = heights[i] * 2;
              let wt = 2;
              if (!isWet[i - 1]) { sum += heights[i - 1]; wt += 1; }
              if (!isWet[i + 1]) { sum += heights[i + 1]; wt += 1; }
              if (!isWet[i - gridSize]) { sum += heights[i - gridSize]; wt += 1; }
              if (!isWet[i + gridSize]) { sum += heights[i + gridSize]; wt += 1; }
              let nextH = sum / wt;
              if (dryFloor[i] > nextH) nextH = dryFloor[i];
              rBuf[i] = nextH;
            }
          }
          heights.set(rBuf);
        }
        anyChanged = true;
      }

      if (anyChanged) {
        outMin = Infinity;
        outMax = -Infinity;
        for (let i = 0; i < total; i++) {
          const h = heights[i];
          if (h < outMin) outMin = h;
          if (h > outMax) outMax = h;
        }
      }
    }
  }

  onProgress?.(1.0);
  return {
    rivers,
    lakes,
    editMetas,
    heights,
    waterDepth,
    waterSurface,
    waterSdfSize: waterField.size,
    waterSdf: waterField.sdf,
    waterSdfLevel: waterField.level,
    waterTileMeta,
    waterTiles,
    bankMask,
    bankWeight,
    outMin: Number.isFinite(outMin) ? outMin : minElev,
    outMax: Number.isFinite(outMax) ? outMax : maxElev,
    seaLevelY,
  };
}
