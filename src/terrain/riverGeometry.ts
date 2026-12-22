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
 * Depth grows much more slowly than width:
 * - streams (2-10 m): 0.3 - 1.0 m
 * - rivers (15-80 m): 1.5 - 5.0 m
 * - main rivers (200-600..2000 m): 5.0 - 15.0 m
 */
export function depthFromWidth(
  widthM: number,
  riverClass: RiverClass,
  depthScale: number,
): number {
  const w = Math.max(1.5, widthM);
  let base: number;
  if (riverClass === 'stream') {
    base = clamp(0.18 + Math.pow(w / 10, 0.65) * 0.82, 0.3, 1.05);
  } else if (riverClass === 'river') {
    base = clamp(0.85 + Math.pow(w / 80, 0.55) * 4.15, 1.4, 5.2);
  } else {
    const t = clamp(Math.log10(w / 80) / Math.log10(2000 / 80), 0, 1.2);
    base = clamp(4.8 + Math.pow(Math.max(0, t), 0.8) * 10.2, 4.8, 16.0);
  }
  return clamp(base * clamp(depthScale, 0.2, 3.0), 0.25, 28);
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

/** Catmull-Rom spline evaluation with pinned start/end points. */
function evalCatmullRom(pts: RiverPathPoint[], samplesPerSeg: number): RiverPathPoint[] {
  if (pts.length < 3) return pts.map((p) => ({ ...p }));
  const out: RiverPathPoint[] = [];
  const n = pts.length;

  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(n - 1, i + 2)];
    const steps = i === n - 2 ? samplesPerSeg : samplesPerSeg;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const cr = (a: number, b: number, c: number, d: number) =>
        0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push({
        x: cr(p0.x, p1.x, p2.x, p3.x),
        z: cr(p0.z, p1.z, p2.z, p3.z),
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
 * Full smoothing pipeline:
 * 1. Prune tiny loops & zigzags
 * 2. Resample uniformly
 * 3. Fit smooth Catmull-Rom spline (endpoints pinned for clean confluences)
 * 4. Iteratively enforce minimum bend radius >= minBendMult * widthM (default 2.5x)
 * 5. Compute signed curvature for outer-bend bed deepening
 * 6. Re-enforce monotonic downhill water surface
 */
export function smoothRiverPath(
  rawPts: RiverPathPoint[],
  minBendMult = 2.5,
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
  const splined = evalCatmullRom(resampled, resampled.length > 40 ? 2 : 3);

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
          tmpX[i] = lerp(b.x, (a.x + c.x) * 0.5, alpha);
          tmpZ[i] = lerp(b.z, (a.z + c.z) * 0.5, alpha);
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

  // Enforce monotonic downhill water surface
  for (let i = 1; i < finalPts.length; i++) {
    const segLen = Math.hypot(finalPts[i].x - finalPts[i - 1].x, finalPts[i].z - finalPts[i - 1].z);
    const minDrop = Math.max(0.002, segLen * 0.0011);
    if (finalPts[i].y > finalPts[i - 1].y - minDrop) {
      finalPts[i].y = finalPts[i - 1].y - minDrop;
    }
  }
  return finalPts;
}
