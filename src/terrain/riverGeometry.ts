/**
 * Pure river path smoothing, spline resampling, minimum bend radius enforcement,
 * river class ranking, width/depth scaling, and imagery water-width measurement.
 * ZERO Three.js or DOM imports.
 */

import { clamp, lerp } from '../core/math';
import type { RiverClass, RiverPathPoint } from './mapTypes';

export interface ImageryWaterGrid {
  size: number;
  sizeM: number;
  mask: Uint8Array; // 1 = detected open water, 0 = land
}

/** Ranks a river reach into stream / river / main based on catchment and detected real width. */
export function classifyRiver(
  accumRatio: number,
  areaKm2: number,
  detectedWidthM?: number,
): RiverClass {
  if (detectedWidthM !== undefined && detectedWidthM >= 130) return 'main';
  if (detectedWidthM !== undefined && detectedWidthM >= 15) return 'river';
  if (accumRatio >= 0.42 || areaKm2 >= 28) return 'main';
  if (accumRatio >= 0.09 || areaKm2 >= 4.5) return 'river';
  return 'stream';
}

/** Default width range for a river class (metres) before global scale/real-width overrides. */
export function defaultWidthForClass(
  riverClass: RiverClass,
  sizeFrac01: number,
  widthScale: number,
  mainRiverWidthM: number,
): number {
  const t = clamp(sizeFrac01, 0, 1);
  let base: number;
  if (riverClass === 'stream') {
    base = lerp(2, 10, t);
  } else if (riverClass === 'river') {
    base = lerp(15, 80, t);
  } else {
    // Main river scales around the dedicated 200..600m (up to 2000m) main width setting
    const target = clamp(mainRiverWidthM, 80, 2000);
    base = lerp(Math.max(120, target * 0.55), target, t);
  }
  return clamp(base * clamp(widthScale, 0.15, 4.0), 2, 2000);
}

/**
 * River depth formula:
 * clamp(0.3 * width^0.55, 0.5, 20) * depthScale.
 */
export function depthFromWidth(
  widthM: number,
  _riverClass: RiverClass,
  depthScale: number,
): number {
  const w = Math.max(1.5, widthM);
  const base = clamp(0.3 * Math.pow(w, 0.55), 0.5, 20.0);
  return clamp(base * clamp(depthScale, 0.2, 3.0), 0.2, 40);
}

function sampleWaterMask(grid: ImageryWaterGrid, wx: number, wz: number): number {
  const half = grid.sizeM * 0.5;
  if (Math.abs(wx) > half || Math.abs(wz) > half) return 0;
  const gx = clamp(Math.round(((wx + half) / grid.sizeM) * (grid.size - 1)), 0, grid.size - 1);
  const gz = clamp(Math.round(((wz + half) / grid.sizeM) * (grid.size - 1)), 0, grid.size - 1);
  return grid.mask[gz * grid.size + gx];
}

/**
 * Measures real river width (metres) perpendicular to a river centerline using
 * the imagery water-detection mask (never displayed). Bridges small 1-cell gaps.
 */
export function measureRealRiverWidth(
  pts: ReadonlyArray<RiverPathPoint>,
  grid: ImageryWaterGrid,
): number | undefined {
  if (pts.length < 2) return undefined;
  const stepM = grid.sizeM / Math.max(1, grid.size - 1);
  const maxProbeM = Math.min(1100, grid.sizeM * 0.32);
  const snapRangeM = Math.min(360, grid.sizeM * 0.12);
  const widths: number[] = [];

  const stride = Math.max(1, Math.floor(pts.length / 10));
  for (let i = 0; i < pts.length; i += stride) {
    const p = pts[i];
    if (Math.abs(p.x) > grid.sizeM * 0.48 || Math.abs(p.z) > grid.sizeM * 0.48) continue;
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const tx = next.x - prev.x;
    const tz = next.z - prev.z;
    const tLen = Math.hypot(tx, tz);
    if (tLen < 1e-3) continue;
    const nx = -tz / tLen;
    const nz = tx / tLen;

    // Locate nearby water center (handles coarse DEM offset on wide rivers like the Danube)
    let centerOff = 0;
    if (!sampleWaterMask(grid, p.x, p.z)) {
      let found = false;
      for (let off = stepM; off <= snapRangeM; off += stepM) {
        if (sampleWaterMask(grid, p.x + nx * off, p.z + nz * off)) {
          centerOff = off;
          found = true;
          break;
        }
        if (sampleWaterMask(grid, p.x - nx * off, p.z - nz * off)) {
          centerOff = -off;
          found = true;
          break;
        }
      }
      if (!found) continue;
    }

    const cx = p.x + nx * centerOff;
    const cz = p.z + nz * centerOff;

    const traceSide = (sign: number): number => {
      let lastWater = 0;
      let dryStreak = 0;
      for (let d = stepM; d <= maxProbeM; d += stepM) {
        if (sampleWaterMask(grid, cx + nx * d * sign, cz + nz * d * sign)) {
          lastWater = d;
          dryStreak = 0;
        } else if (++dryStreak >= 2) {
          break;
        }
      }
      return lastWater;
    };

    const wTotal = traceSide(1) + traceSide(-1) + stepM;
    if (wTotal >= stepM * 1.5 && wTotal <= 2000) {
      widths.push(wTotal);
    }
  }

  if (widths.length < 2) return undefined;
  widths.sort((a, b) => a - b);
  return Math.round(widths[Math.floor(widths.length * 0.55)]);
}

/** Prunes tiny zigzags, self-crossing micro-loops, and redundant collinear points. */
function pruneTinyLoopsAndZigzags(pts: RiverPathPoint[]): RiverPathPoint[] {
  if (pts.length <= 3) return pts.map((p) => ({ ...p }));

  // 1. Prune short hairpin backtracking loops
  const out: RiverPathPoint[] = [{ ...pts[0] }];
  let i = 0;
  while (i < pts.length - 1) {
    let jumpTo = i + 1;
    const p = pts[i];
    const loopThresh = Math.max(24, p.widthM * 0.9);
    const maxLook = Math.min(pts.length - 1, i + 8);
    for (let k = maxLook; k > i + 2; k--) {
      const q = pts[k];
      if (Math.hypot(q.x - p.x, q.z - p.z) < loopThresh) {
        jumpTo = k;
        break;
      }
    }
    out.push({ ...pts[jumpTo] });
    i = jumpTo;
  }

  // 2. Remove sharp 1-point spike zigzags smaller than width
  if (out.length >= 4) {
    const cleaned: RiverPathPoint[] = [out[0]];
    for (let j = 1; j < out.length - 1; j++) {
      const a = cleaned[cleaned.length - 1];
      const b = out[j];
      const c = out[j + 1];
      const abx = b.x - a.x;
      const abz = b.z - a.z;
      const bcx = c.x - b.x;
      const bcz = c.z - b.z;
      const lab = Math.hypot(abx, abz);
      const lbc = Math.hypot(bcx, bcz);
      if (lab < 1e-3 || lbc < 1e-3) continue;
      const cosA = (abx * bcx + abz * bcz) / (lab * lbc);
      if (cosA < -0.55 && Math.min(lab, lbc) < Math.max(40, b.widthM * 1.4)) {
        continue; // drop spike reversal
      }
      cleaned.push(b);
    }
    cleaned.push(out[out.length - 1]);
    return cleaned;
  }
  return out;
}

function lerpPoint(a: RiverPathPoint, b: RiverPathPoint, t: number): RiverPathPoint {
  return {
    x: lerp(a.x, b.x, t),
    z: lerp(a.z, b.z, t),
    y: lerp(a.y, b.y, t),
    widthM: lerp(a.widthM, b.widthM, t),
    depthM: lerp(a.depthM, b.depthM, t),
    speed: lerp(a.speed, b.speed, t),
    slope: lerp(a.slope, b.slope, t),
  };
}

/** Resamples a polyline to roughly uniform arc-length spacing while pinning endpoints. */
function resampleUniform(pts: RiverPathPoint[], targetSpacingM: number): RiverPathPoint[] {
  if (pts.length < 2) return pts.map((p) => ({ ...p }));
  const cum = new Float32Array(pts.length);
  for (let i = 1; i < pts.length; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  }
  const totalLen = cum[pts.length - 1];
  if (totalLen < 1e-3) return [pts[0], pts[pts.length - 1]];

  const segs = Math.max(2, Math.min(180, Math.round(totalLen / Math.max(6, targetSpacingM))));
  const out: RiverPathPoint[] = [{ ...pts[0] }];
  let cursor = 0;
  for (let s = 1; s < segs; s++) {
    const dist = (s / segs) * totalLen;
    while (cursor < pts.length - 2 && cum[cursor + 1] < dist) cursor++;
    const segLen = Math.max(1e-6, cum[cursor + 1] - cum[cursor]);
    const t = clamp((dist - cum[cursor]) / segLen, 0, 1);
    out.push(lerpPoint(pts[cursor], pts[cursor + 1], t));
  }
  out.push({ ...pts[pts.length - 1] });
  return out;
}

/** Catmull-Rom spline evaluation with pinned start/end points and optional valley guard. */
function evalCatmullRom(
  pts: RiverPathPoint[],
  samplesPerSeg: number,
  sampleElev?: (wx: number, wz: number) => number,
): RiverPathPoint[] {
  if (pts.length < 3) return pts.map((p) => ({ ...p }));
  const out: RiverPathPoint[] = [];
  const n = pts.length;

  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(n - 1, i + 2)];
    const steps = samplesPerSeg;
    const h1 = sampleElev ? sampleElev(p1.x, p1.z) : 0;
    const h2 = sampleElev ? sampleElev(p2.x, p2.z) : 0;
    const maxRise = Math.max(1.2, Math.max(p1.depthM, p2.depthM) * 0.55);

    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const cr = (a: number, b: number, c: number, d: number) =>
        0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      let x = cr(p0.x, p1.x, p2.x, p3.x);
      let z = cr(p0.z, p1.z, p2.z, p3.z);
      if (sampleElev && s > 0) {
        const lx = lerp(p1.x, p2.x, t);
        const lz = lerp(p1.z, p2.z, t);
        const baseH = lerp(h1, h2, t);
        const candH = sampleElev(x, z);
        const midH = sampleElev((x + lx) * 0.5, (z + lz) * 0.5);
        // Reject/pull back spline overshoot that pushes up a valley side or across a ridge
        if (candH > baseH + maxRise || midH > baseH + maxRise) {
          const allow = (candH - baseH) > 0 ? clamp(maxRise / Math.max(0.01, candH - baseH), 0, 1) * 0.5 : 0;
          x = lerp(lx, x, allow);
          z = lerp(lz, z, allow);
          if (sampleElev(x, z) > baseH + maxRise) {
            x = lx;
            z = lz;
          }
        }
      }
      out.push({
        x,
        z,
        y: lerp(p1.y, p2.y, t),
        widthM: Math.max(1.5, lerp(p1.widthM, p2.widthM, t)),
        depthM: Math.max(0.2, lerp(p1.depthM, p2.depthM, t)),
        speed: lerp(p1.speed, p2.speed, t),
        slope: lerp(p1.slope, p2.slope, t),
      });
    }
  }
  out.push({ ...pts[n - 1] });
  return out;
}

/** Computes signed turning curvature (1/m): positive = turning left, negative = turning right. */
export function computePathCurvature(pts: RiverPathPoint[]): void {
  if (pts.length === 0) return;
  pts[0].curvature = 0;
  pts[pts.length - 1].curvature = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const c = pts[i + 1];
    const abx = b.x - a.x;
    const abz = b.z - a.z;
    const bcx = c.x - b.x;
    const bcz = c.z - b.z;
    const lab = Math.hypot(abx, abz);
    const lbc = Math.hypot(bcx, bcz);
    if (lab < 1e-3 || lbc < 1e-3) {
      b.curvature = 0;
      continue;
    }
    const cross = abx * bcz - abz * bcx;
    const dot = abx * bcx + abz * bcz;
    const turn = Math.atan2(cross, dot); // signed angle [-PI, PI]
    const arc = (lab + lbc) * 0.5;
    b.curvature = clamp(turn / Math.max(1e-3, arc), -0.08, 0.08);
  }
}

/**
 * Checks whether moving a point from (ox, oz) to (cx, cz) climbs a valley wall or crosses a ridge
 * relative to neighbors (ax, az) and (bx, bz).
 */
function moveClimbsTerrainOrRidge(
  sampleElev: (wx: number, wz: number) => number,
  ox: number,
  oz: number,
  cx: number,
  cz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  maxClimbM: number,
): boolean {
  const oldH = sampleElev(ox, oz);
  const candH = sampleElev(cx, cz);
  const refH = Math.max(oldH, Math.min(sampleElev(ax, az), sampleElev(bx, bz)));
  if (candH > oldH + maxClimbM && candH > refH + maxClimbM * 0.5) return true;
  // Also reject moves that push the connecting segments across a ridge
  for (const t of [0.33, 0.67]) {
    const hPrev = sampleElev(lerp(ax, cx, t), lerp(az, cz, t));
    const hNext = sampleElev(lerp(cx, bx, t), lerp(cz, bz, t));
    const oPrev = sampleElev(lerp(ax, ox, t), lerp(az, oz, t));
    const oNext = sampleElev(lerp(ox, bx, t), lerp(oz, bz, t));
    if (hPrev > Math.max(oPrev, oldH) + maxClimbM * 1.35) return true;
    if (hNext > Math.max(oNext, oldH) + maxClimbM * 1.35) return true;
  }
  return false;
}

/**
 * Full XZ smoothing pipeline:
 * 1. Prune tiny loops & zigzags
 * 2. Resample uniformly
 * 3. Fit smooth Catmull-Rom spline (endpoints pinned for clean confluences, valley-guarded)
 * 4. Iteratively enforce minimum bend radius >= minBendMult * widthM (rejecting moves that climb valley sides/ridges)
 * 5. Compute signed curvature for outer-bend bed deepening
 * 6. Keep water surface non-increasing (callers should re-sample terrain along finalized XZ after this)
 */
export function smoothRiverPath(
  rawPts: RiverPathPoint[],
  minBendMult = 2.5,
  sampleElev?: (wx: number, wz: number) => number,
): RiverPathPoint[] {
  if (rawPts.length < 2) return rawPts.map((p) => ({ ...p }));

  const pruned = pruneTinyLoopsAndZigzags(rawPts);
  let maxW = 10;
  for (const p of pruned) {
    if (p.widthM > maxW) maxW = p.widthM;
  }
  // Keep vertex density compact for fast SDF rasterization while buttery smooth on curves
  const spacingM = clamp(maxW * 0.55, 14, 140);
  const resampled = resampleUniform(pruned, spacingM);
  const splined = evalCatmullRom(resampled, resampled.length > 40 ? 2 : 3, sampleElev);

  // Iterative bend-radius relaxation (Laplacian smoothing triggered wherever R < 2.5 * width)
  const n = splined.length;
  if (n >= 4) {
    const tmpX = new Float32Array(n);
    const tmpZ = new Float32Array(n);
    const maxPasses = maxW > 120 ? 18 : 10;

    for (let pass = 0; pass < maxPasses; pass++) {
      let adjusted = false;
      for (let i = 0; i < n; i++) {
        tmpX[i] = splined[i].x;
        tmpZ[i] = splined[i].z;
      }
      for (let i = 1; i < n - 1; i++) {
        const a = splined[i - 1];
        const b = splined[i];
        const c = splined[i + 1];
        const abx = b.x - a.x;
        const abz = b.z - a.z;
        const bcx = c.x - b.x;
        const bcz = c.z - b.z;
        const lab = Math.hypot(abx, abz);
        const lbc = Math.hypot(bcx, bcz);
        if (lab < 1e-3 || lbc < 1e-3) continue;

        const cosA = clamp((abx * bcx + abz * bcz) / (lab * lbc), -1, 1);
        const turnAngle = Math.acos(cosA);
        const sinHalf = Math.sin(turnAngle * 0.5);
        const arc = (lab + lbc) * 0.5;
        const radius = sinHalf > 1e-4 ? arc / (2 * sinHalf) : Infinity;
        const minR = clamp(b.widthM * minBendMult, 8, 950);

        if (radius < minR) {
          const endFade = clamp(Math.min(i, n - 1 - i) / 3, 0.25, 1.0);
          const alpha = clamp(0.45 * (1 - radius / minR) + 0.14, 0.1, 0.52) * endFade;
          const nx = lerp(b.x, (a.x + c.x) * 0.5, alpha);
          const nz = lerp(b.z, (a.z + c.z) * 0.5, alpha);
          if (sampleElev) {
            const maxClimb = Math.max(1.0, b.depthM * 0.5);
            if (moveClimbsTerrainOrRidge(sampleElev, b.x, b.z, nx, nz, a.x, a.z, c.x, c.z, maxClimb)) {
              // Try a smaller nudge; if that still climbs, reject completely
              const hx = lerp(b.x, nx, 0.35);
              const hz = lerp(b.z, nz, 0.35);
              if (moveClimbsTerrainOrRidge(sampleElev, b.x, b.z, hx, hz, a.x, a.z, c.x, c.z, maxClimb)) {
                continue;
              }
              tmpX[i] = hx;
              tmpZ[i] = hz;
              adjusted = true;
              continue;
            }
          }
          tmpX[i] = nx;
          tmpZ[i] = nz;
          adjusted = true;
        }
      }
      if (!adjusted) break;
      for (let i = 1; i < n - 1; i++) {
        splined[i].x = tmpX[i];
        splined[i].z = tmpZ[i];
      }
    }
  }

  // Final compact uniform resample so SDF capsule passes & 2D overlays stay crisp and fast
  const finalPts = resampleUniform(splined, clamp(maxW * 0.45, 12, 95));
  computePathCurvature(finalPts);

  // Enforce non-increasing water surface (no artificial trenching on flat plains)
  for (let i = 1; i < finalPts.length; i++) {
    if (finalPts[i].y > finalPts[i - 1].y) {
      finalPts[i].y = finalPts[i - 1].y;
    }
  }
  return finalPts;
}

export interface RiverProfileResult {
  points: RiverPathPoint[];
  /** Raw sampled center elevation at each final point, for cut-depth detection. */
  rawCenterElev: Float32Array;
  /** Maximum cut (centerElev - waterY) across the reach. */
  maxCutM: number;
}

/**
 * Samples terrain along a finalized river XZ path at center and both banks every <= 8 m
 * (plus intermediate samples for wide rivers up to 2000 m). Sets water level to min(samples) - 0.4 m.
 * Inserts intermediate points wherever steep slopes or dips deviate from linear interpolation
 * so steep reaches follow the slope as rapids with no flat shelves sticking out in the air.
 */
export function sampleRiverProfile(
  pts: ReadonlyArray<RiverPathPoint>,
  sampleElev: (wx: number, wz: number) => number,
  minVisibleWidthM = 8,
  innerHalfM = Infinity,
  sampleStepM = 8,
): RiverProfileResult {
  if (pts.length === 0) {
    return { points: [], rawCenterElev: new Float32Array(0), maxCutM: 0 };
  }
  if (pts.length === 1) {
    const p = pts[0];
    const ch = sampleElev(p.x, p.z);
    return {
      points: [{ ...p, y: ch - 0.4 }],
      rawCenterElev: new Float32Array([ch]),
      maxCutM: 0.4,
    };
  }

  const crossMin = (wx: number, wz: number, nx: number, nz: number, widthM: number): { minH: number; centerH: number } => {
    const hw = Math.max(minVisibleWidthM, widthM) * 0.5;
    const centerH = sampleElev(wx, wz);
    let minH = centerH;
    const lH = sampleElev(wx + nx * hw, wz + nz * hw);
    const rH = sampleElev(wx - nx * hw, wz - nz * hw);
    if (lH < minH) minH = lH;
    if (rH < minH) minH = rH;
    if (hw > 36) {
      const mL = sampleElev(wx + nx * hw * 0.5, wz + nz * hw * 0.5);
      const mR = sampleElev(wx - nx * hw * 0.5, wz - nz * hw * 0.5);
      if (mL < minH) minH = mL;
      if (mR < minH) minH = mR;
    }
    if (hw > 160) {
      for (const f of [-0.75, -0.25, 0.25, 0.75]) {
        const sH = sampleElev(wx + nx * hw * f, wz + nz * hw * f);
        if (sH < minH) minH = sH;
      }
    }
    return { minH, centerH };
  };

  const densePts: RiverPathPoint[] = [];
  const rawCenters: number[] = [];
  const padBound = Number.isFinite(innerHalfM) ? innerHalfM + 120 : Infinity;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 1e-4) continue;
    const nx = -dz / segLen;
    const nz = dx / segLen;

    const nearInner =
      Math.max(Math.abs(a.x), Math.abs(b.x)) <= padBound + Math.max(a.widthM, b.widthM) * 0.5 &&
      Math.max(Math.abs(a.z), Math.abs(b.z)) <= padBound + Math.max(a.widthM, b.widthM) * 0.5;
    const step = nearInner ? Math.min(8, Math.max(2, sampleStepM)) : Math.max(32, segLen / 4);
    const numSteps = Math.max(1, Math.ceil(segLen / step));

    // Sample all <= 8 m points along this segment
    const segSamples: Array<{ t: number; y: number; centerH: number }> = [];
    for (let s = 0; s <= numSteps; s++) {
      const t = s / numSteps;
      const wx = lerp(a.x, b.x, t);
      const wz = lerp(a.z, b.z, t);
      const w = lerp(a.widthM, b.widthM, t);
      const { minH, centerH } = crossMin(wx, wz, nx, nz, w);
      segSamples.push({ t, y: minH - 0.4, centerH });
    }

    // Keep endpoints and greedily split wherever interior samples drop below linear or diverge strongly on rapids
    const keepIdx: number[] = [0];
    const splitStack: Array<[number, number]> = [[0, segSamples.length - 1]];

    while (splitStack.length > 0) {
      const [lo, hi] = splitStack.pop()!;
      if (hi - lo <= 1) continue;
      const yLo = segSamples[lo].y;
      const yHi = segSamples[hi].y;
      let worstIdx = -1;
      let worstErr = 0;
      for (let k = lo + 1; k < hi; k++) {
        const u = (k - lo) / (hi - lo);
        const linY = lerp(yLo, yHi, u);
        const err = Math.abs(segSamples[k].y - linY);
        // Stricter when terrain dips below linear chord (prevents water floating over dips/steep drops)
        const threshold = segSamples[k].y < linY ? 0.08 : 0.35;
        if (err > threshold && err > worstErr) {
          worstErr = err;
          worstIdx = k;
        }
      }
      if (worstIdx >= 0) {
        keepIdx.push(worstIdx);
        splitStack.push([lo, worstIdx], [worstIdx, hi]);
      }
    }

    keepIdx.push(segSamples.length - 1);
    keepIdx.sort((p, q) => p - q);

    for (let ki = 0; ki < keepIdx.length; ki++) {
      const k = keepIdx[ki];
      if (i > 0 && ki === 0) {
        // Merge with previous endpoint by taking the lower level
        const prevIdx = densePts.length - 1;
        if (segSamples[k].y < densePts[prevIdx].y) densePts[prevIdx].y = segSamples[k].y;
        if (segSamples[k].centerH < rawCenters[prevIdx]) rawCenters[prevIdx] = segSamples[k].centerH;
        continue;
      }
      const sm = segSamples[k];
      const base = lerpPoint(a, b, sm.t);
      base.y = sm.y;
      const prevH = segSamples[Math.max(0, k - 1)].centerH;
      const nextH = segSamples[Math.min(segSamples.length - 1, k + 1)].centerH;
      base.slope = Math.max(base.slope, Math.abs(nextH - prevH) / Math.max(1e-3, step * 2));
      densePts.push(base);
      rawCenters.push(sm.centerH);
    }
  }

  // Recompute curvature after any rapid subdivisions
  computePathCurvature(densePts);

  let maxCutM = 0;
  for (let i = 0; i < densePts.length; i++) {
    const cut = rawCenters[i] - densePts[i].y;
    if (cut > maxCutM) maxCutM = cut;
  }

  return {
    points: densePts,
    rawCenterElev: Float32Array.from(rawCenters),
    maxCutM,
  };
}
