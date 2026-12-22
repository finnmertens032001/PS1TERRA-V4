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
  smoothRiverPath,
  type ImageryWaterGrid,
} from './riverGeometry';
import {
  applyLakesToGrid,
  computeFillLake,
  computePondLake,
  computeUserRiverPath,
} from './waterEdits';
import { buildUnifiedWaterField } from './waterSdf';
import { buildSparseWaterTiles, MIN_VISIBLE_RIVER_WIDTH_M } from './waterTiles';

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
    points: RiverPathPoint[];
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

    // Assign natural downstream-widening class widths & slowly growing depths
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
        // Taper gently along reach around measured real width
        const taper = lerp(0.88, 1.08, i / Math.max(1, nodes.length - 1));
        widthM = clamp(detectedWidthM * taper * clamp(sliders.riverWidth, 0.15, 4.0), 2, 2000);
      } else {
        widthM = defaultWidthForClass(riverClass, accumFrac, sliders.riverWidth, sliders.mainRiverWidthM);
      }
      const depthM =
        override?.depthM !== undefined
          ? clamp(override.depthM, 0.25, 28)
          : depthFromWidth(widthM, riverClass, sliders.riverDepth);
      rawPts[i].widthM = widthM;
      rawPts[i].depthM = depthM;
      rawPts[i].y = sampleScaledElev(rawPts[i].x, rawPts[i].z) - Math.min(depthM * 0.28, 1.2);
    }

    reaches.push({
      id: reachId,
      nodes,
      startKey: nodes[0],
      endKey: nodes[nodes.length - 1],
      riverClass,
      detectedWidthM,
      points: rawPts,
    });
  }

  // Smooth reaches: gentle flat meandering -> spline resampling -> loop pruning -> min 2.5x bend radius!
  for (const r of reaches) {
    let pts = r.points;

    // Add gentle meandering on flat ground before final spline & bend-radius pass
    if (sliders.meandering > 0.01 && pts.length >= 4) {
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
        const t = totalLen > 0 ? cumLen[i] / totalLen : 0;
        const endFade = Math.sin(t * Math.PI); // 0 at both endpoints/junctions
        const flatFade = smoothstep(0.14, 0.012, p.slope);
        const edgeDist = boundHalf - Math.max(Math.abs(p.x), Math.abs(p.z));
        const edgeFade = smoothstep(0, 120, edgeDist);
        const wave = Math.sin(cumLen[i] / Math.max(90, p.widthM * 8.5) + r.id * 1.7);
        const noise = (fbm2D(p.x * 0.0022, p.z * 0.0022, 2, 709) - 0.5) * 2;
        const amp = Math.min(260, p.widthM * 1.45 * sliders.meandering) * flatFade * endFade * edgeFade;
        const offset = (wave * 0.72 + noise * 0.28) * amp;
        displaced[i].x += nx * offset;
        displaced[i].z += nz * offset;
        const sampledY = sampleScaledElev(displaced[i].x, displaced[i].z) - Math.min(p.depthM * 0.28, 1.2);
        displaced[i].y = Math.min(p.y + 0.5, sampledY);
      }
      pts = displaced;
    }

    // Spline resample, remove tiny loops/zigzags, enforce minimum bend radius >= 2.5x width, compute curvature
    r.points = smoothRiverPath(pts, 2.5);
  }

  // Enforce strictly downhill water surfaces across every reach AND at every tributary junction.
  // First build node water-surface map (min across all touches) sorted upstream->downstream.
  const reachOrder = [...reaches].sort((a, b) => b.points[0].y - a.points[0].y);
  const nodeWaterY = new Map<number, number>();

  for (let pass = 0; pass < 2; pass++) {
    for (const r of reachOrder) {
      const pts = r.points;
      const startCap = nodeWaterY.get(r.startKey);
      if (startCap !== undefined) pts[0].y = Math.min(pts[0].y, startCap);

      for (let i = 1; i < pts.length; i++) {
        const segLen = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
        const minDrop = Math.max(0.002, segLen * 0.0012);
        if (pts[i].y > pts[i - 1].y - minDrop) {
          pts[i].y = pts[i - 1].y - minDrop;
        }
      }

      const endIdx = pts.length - 1;
      const existingEnd = nodeWaterY.get(r.endKey);
      if (existingEnd === undefined || pts[endIdx].y < existingEnd) {
        nodeWaterY.set(r.endKey, pts[endIdx].y);
      } else {
        pts[endIdx].y = existingEnd;
      }

      const existingStart = nodeWaterY.get(r.startKey);
      if (existingStart === undefined || pts[0].y < existingStart) {
        nodeWaterY.set(r.startKey, pts[0].y);
      }
    }
  }

  // Lock incoming tributary ends precisely to the shared junction water level
  for (const r of reaches) {
    const endY = nodeWaterY.get(r.endKey);
    if (endY !== undefined) {
      const pts = r.points;
      pts[pts.length - 1].y = Math.min(pts[pts.length - 1].y, endY);
      // Smoothly clamp back if junction dropped below penultimate point
      for (let i = pts.length - 2; i >= 0; i--) {
        if (pts[i].y < pts[i + 1].y) {
          pts[i].y = pts[i + 1].y;
        }
      }
    }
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

  // 3. Stream-power channel + valley erosion pass
  const erosion = clamp(sliders.erosionStrength, 0, 2.5);
  const beachMult = clamp(sliders.beachWidth, 0, 3.0);
  const carveTargetY = new Float32Array(total).fill(Infinity);
  const riverSurfY = new Float32Array(total).fill(Infinity);
  const riverSpdAt = new Float32Array(total);
  const bankDistBest = new Float32Array(total).fill(Infinity);
  const bankMaxWidth = new Float32Array(total);
  const bankRefSpeed = new Float32Array(total);

  // Enforce minimum visible width for carving & mesh: 8 m in final world, >= 1.5 cells in coarser preview
  const isCoarsePreview = spacingM > 6;
  const minVisibleWidthM = isCoarsePreview
    ? Math.max(MIN_VISIBLE_RIVER_WIDTH_M, spacingM * 1.5)
    : MIN_VISIBLE_RIVER_WIDTH_M;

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

      // Sweeping cliff-free valley floor + gentle slope apron scaling smoothly with river width
      const floorMult = erosion > 0.01 ? lerp(1.38, 1.15, slopeFactor) : 1.08;
      const slopeApronMult = erosion > 0.01 ? lerp(3.1, 1.65, slopeFactor) * (0.45 + erosion * 0.55) : 0.9;
      const beachPad = Math.max(spacingM * 1.4, (7.0 + maxW * 0.24) * beachMult);
      const influenceR = maxW * 0.5 * (floorMult + slopeApronMult) + beachPad;

      const minX = Math.min(a.x, b.x) - influenceR;
      const maxX = Math.max(a.x, b.x) + influenceR;
      const minZ = Math.min(a.z, b.z) - influenceR;
      const maxZ = Math.max(a.z, b.z) + influenceR;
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
          const t = clamp(((wx - a.x) * dx + (wz - a.z) * dz) / segLenSq, 0, 1);
          const px = a.x + dx * t;
          const pz = a.z + dz * t;
          const ox = wx - px;
          const oz = wz - pz;
          const dist = Math.hypot(ox, oz);

          const w = Math.max(minVisibleWidthM, lerp(a.widthM, b.widthM, t));
          const halfW = w * 0.5;
          const d = lerp(a.depthM, b.depthM, t);
          const surfY = lerp(a.y, b.y, t);
          const spd = lerp(a.speed, b.speed, t);
          const floorR = halfW * floorMult;
          const outerR = floorR + Math.max(12, halfW * slopeApronMult);
          const bPad = Math.max(spacingM * 1.2, (5.5 + halfW * 0.42) * beachMult);
          if (dist > outerR + bPad) continue;

          const idx = row + ix;

          if (dist < outerR) {
            let targetY = heights[idx];
            if (dist <= halfW) {
              // Natural gentle slope from shoreline -> deeper center, biased deeper on OUTSIDE of bends
              const u = dist / Math.max(1e-3, halfW);
              const k = lerp(ka, kb, t);
              const signedSide = (ox * nx + oz * nz) / Math.max(1e-3, halfW);
              // Positive curvature turns left, so outside bank is right (-normal)
              const bendBias = clamp(-k * halfW * 3.0 * signedSide, -0.4, 0.55);
              const bedProfile = Math.pow(Math.max(0, 1 - u * u), lerp(0.85, 0.65, slopeFactor));
              const localDepth = d * bedProfile * clamp(1 + bendBias * (1 - u * 0.45), 0.55, 1.45);
              // Taper gently right at the bank so banks never drop as cliffs
              targetY = surfY - Math.max(0.08 * (1 - u), localDepth);
              if (surfY < riverSurfY[idx]) {
                riverSurfY[idx] = surfY;
                riverSpdAt[idx] = spd;
              }
            } else if (dist <= floorR) {
              // Gentle flat valley floor / beach apron (no vertical wall when widened!)
              const u = (dist - halfW) / Math.max(1e-3, floorR - halfW);
              const apronRise = lerp(0.08, Math.min(2.2, 0.45 + halfW * 0.015), smoothstep(0, 1, u));
              targetY = Math.min(heights[idx], surfY + apronRise);
            } else {
              // Sweeping S-curve valley wall blending smoothly into surrounding hills (zero cliffs)
              const u = (dist - floorR) / Math.max(1e-3, outerR - floorR);
              const apronTop = surfY + Math.min(2.2, 0.45 + halfW * 0.015);
              const blend = smoothstep(0, 1, u);
              const incise = lerp(apronTop, heights[idx], blend);
              targetY = lerp(heights[idx], incise, clamp(0.55 + erosion * 0.45, 0.4, 1.0));
            }
            if (targetY < carveTargetY[idx]) carveTargetY[idx] = targetY;
          }

          // Track nearest shoreline distance for smooth river beaches & banks
          if (dist >= halfW * 0.78 && dist <= halfW + bPad) {
            const shoreDist = Math.max(0, dist - halfW);
            if (shoreDist < bankDistBest[idx]) {
              bankDistBest[idx] = shoreDist;
              bankMaxWidth[idx] = bPad;
              bankRefSpeed[idx] = spd;
            }
          }
        }
      }
    }
    if (onProgress && (ri & 15) === 0) onProgress(0.32 + 0.42 * (ri / Math.max(1, rivers.length)));
  }

  // Apply carved heights & populate waterSurface / waterSpeed
  outMin = Infinity;
  outMax = -Infinity;
  for (let i = 0; i < total; i++) {
    const origH = heights[i];
    if (carveTargetY[i] < origH) {
      waterDepth[i] = origH - carveTargetY[i];
      heights[i] = carveTargetY[i];
    }
    const h = heights[i];
    if (h < outMin) outMin = h;
    if (h > outMax) outMax = h;

    if (riverSurfY[i] < Infinity) {
      waterSurface[i] = riverSurfY[i];
      waterSpeed[i] = riverSpdAt[i];
    }
    if (seaLevelY !== null && h <= seaLevelY) {
      if (Number.isNaN(waterSurface[i]) || seaLevelY > waterSurface[i]) {
        waterSurface[i] = seaLevelY;
        waterSpeed[i] = 0.25; // calm sea/lake water
      }
    }
  }
  // 3b. Apply user fill-lakes & drawn ponds/lakes (rim leveling + natural bed deepening + bank feed)
  if (lakes.length > 0) {
    applyLakesToGrid(
      lakes,
      editsById,
      heights,
      waterDepth,
      waterSurface,
      waterSpeed,
      bankDistBest,
      bankMaxWidth,
      bankRefSpeed,
      gridSize,
      sizeM,
      spacingM,
      beachMult,
    );
    outMin = Infinity;
    outMax = -Infinity;
    for (let i = 0; i < total; i++) {
      const h = heights[i];
      if (h < outMin) outMin = h;
      if (h > outMax) outMax = h;
    }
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
