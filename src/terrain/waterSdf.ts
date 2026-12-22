/**
 * Exact sub-cell analytic river SDF combined with mask-based EDT lake/pond/sea SDF via min().
 * - Rivers NEVER pass through a binary mask before distance computation, so narrow creeks
 *   never turn into disconnected blobs even on coarse preview grids.
 * - Lakes, ponds, and sea level remain mask-based with exact Felzenszwalb-Huttenlocher EDT.
 * - Enforces a minimum visible width (default 8 m; preview passes >= 1.5 grid cells).
 * ZERO Three.js or DOM imports.
 */

import { clamp, lerp } from '../core/math';
import type { ComputedLakeMesh, MapRiverPath, Vec2 } from './mapTypes';

export const WATER_SDF_INF = 1e12;
const INF = WATER_SDF_INF;

/** 1D squared Euclidean distance transform (Felzenszwalb & Huttenlocher). */
function edt1d(
  f: Float32Array,
  d: Float32Array,
  v: Int32Array,
  z: Float32Array,
  n: number,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dx = q - v[k];
    d[q] = dx * dx + f[v[k]];
  }
}

/** Exact 2D Euclidean distance transform over binary target mask (target==targetVal -> dist 0). */
export function computeEdt2d(
  binary: Uint8Array,
  targetVal: number,
  size: number,
  outDistCells: Float32Array,
): void {
  const f = new Float32Array(size);
  const d = new Float32Array(size);
  const v = new Int32Array(size);
  const z = new Float32Array(size + 1);
  const tmp = new Float32Array(size * size);

  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) {
      f[y] = binary[y * size + x] === targetVal ? 0 : INF;
    }
    edt1d(f, d, v, z, size);
    for (let y = 0; y < size; y++) tmp[y * size + x] = d[y];
  }
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) f[x] = tmp[row + x];
    edt1d(f, d, v, z, size);
    for (let x = 0; x < size; x++) outDistCells[row + x] = Math.sqrt(d[x]);
  }
}

export function pointInPoly(px: number, pz: number, poly: ReadonlyArray<Vec2>): boolean {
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

export interface UnifiedWaterField {
  size: number;
  sizeM: number;
  spacingM: number;
  /** Signed distance in metres: <0 inside water, 0 shoreline, >0 land. */
  sdf: Float32Array;
  /** Smooth water surface elevation across water + shore margin. */
  level: Float32Array;
  /** Target river/water depth (metres) used for gentle bed carving. */
  depth: Float32Array;
  /** Flow speed (m/s proxy) for bank material selection. */
  speed: Float32Array;
  /** Local bend depth bias (-1..+1, positive = deeper outer bend). */
  bendBias: Float32Array;
  /** Reference half-width of the controlling water feature for valley/bank scaling. */
  halfWidth: Float32Array;
  /** Terrain binary mask inside any water body (1 = water). */
  waterMask: Uint8Array;
}

/**
 * Evaluates exact analytic capsule river SDF & water levels onto an arbitrary rectangular grid
 * `[minX, minX + spanX] x [minZ, minZ + spanZ]`. Never rasterizes rivers to a binary mask.
 */
export function evaluateRiverAnalyticSdf(
  rivers: ReadonlyArray<MapRiverPath>,
  minX: number,
  minZ: number,
  spanX: number,
  spanZ: number,
  nx: number,
  nz: number,
  minWidthM: number,
  outSdf: Float32Array,
  outLevel: Float32Array,
  outDepth?: Float32Array,
  outSpeed?: Float32Array,
  outBendBias?: Float32Array,
  outHalfWidth?: Float32Array,
  levelPadM?: number,
  smoothPasses = 10,
): boolean {
  const stepX = spanX / Math.max(1, nx - 1);
  const stepZ = spanZ / Math.max(1, nz - 1);
  const spacing = Math.max(stepX, stepZ);
  const pad = levelPadM ?? Math.max(spacing * 2.5, 16);
  const maxXBound = minX + spanX;
  const maxZBound = minZ + spanZ;
  const minHalfW = Math.max(0.5, minWidthM * 0.5);
  const smoothstep = (e0: number, e1: number, x: number) => {
    const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };

  let touched = false;
  outSdf.fill(INF);
  outLevel.fill(NaN);
  const total = nx * nz;
  const blendWSum = new Float32Array(total);
  const blendYSum = new Float32Array(total);
  const dryMinSd = new Float32Array(total).fill(INF);
  const dryWSum = new Float32Array(total);
  const dryYSum = new Float32Array(total);
  const bestEff = new Float32Array(total).fill(INF);

  for (let ri = 0; ri < rivers.length; ri++) {
    const pts = rivers[ri].points;
    for (let si = 0; si < pts.length - 1; si++) {
      const a = pts[si];
      const b = pts[si + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const segLenSq = dx * dx + dz * dz;
      if (segLenSq < 1e-4) continue;
      const segLen = Math.sqrt(segLenSq);
      const normX = -dz / segLen; // left normal
      const normZ = dx / segLen;

      const maxHalfW = Math.max(a.widthM * 0.5, b.widthM * 0.5, minHalfW);
      const maxFadeR = Math.min(28, Math.max(8, maxHalfW * 0.45));
      const rBound = maxHalfW + Math.max(pad, maxFadeR);
      const segMinX = Math.min(a.x, b.x) - rBound;
      const segMaxX = Math.max(a.x, b.x) + rBound;
      const segMinZ = Math.min(a.z, b.z) - rBound;
      const segMaxZ = Math.max(a.z, b.z) + rBound;
      if (segMaxX < minX || segMinX > maxXBound || segMaxZ < minZ || segMinZ > maxZBound) continue;

      const ix0 = Math.max(0, Math.floor((segMinX - minX) / stepX));
      const ix1 = Math.min(nx - 1, Math.ceil((segMaxX - minX) / stepX));
      const iz0 = Math.max(0, Math.floor((segMinZ - minZ) / stepZ));
      const iz1 = Math.min(nz - 1, Math.ceil((segMaxZ - minZ) / stepZ));

      const ka = a.curvature ?? 0;
      const kb = b.curvature ?? 0;

      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = minZ + iz * stepZ;
        const row = iz * nx;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = minX + ix * stepX;
          const rawT = ((wx - a.x) * dx + (wz - a.z) * dz) / segLenSq;
          const t = clamp(rawT, 0, 1);
          const px = a.x + dx * t;
          const pz = a.z + dz * t;
          const ox = wx - px;
          const oz = wz - pz;
          const dist = Math.hypot(ox, oz);
          const hw = Math.max(minHalfW, lerp(a.widthM, b.widthM, t) * 0.5);
          const sd = dist - hw;
          const fadeR = Math.min(28, Math.max(8, hw * 0.45));
          if (sd > Math.max(pad, fadeR)) continue;

          const idx = row + ix;
          const surfY = lerp(a.y, b.y, t);

          // Exact silhouette SDF stays min(dist - hw) so junctions never pinch or gap
          if (sd < outSdf[idx]) outSdf[idx] = sd;
          if (sd <= 0) touched = true;

          // Smooth bank-fade & width-independent rational endcap decay so overlapping
          // reaches at bends & confluences blend seamlessly with zero circular cliffs,
          // while wide rivers stay tightly pinned to their local slope at slope breaks.
          const beyond = rawT < 0 ? -rawT * segLen : rawT > 1 ? (rawT - 1) * segLen : 0;
          const effDist = dist + beyond * 4.0;
          const endcapW = 1 / Math.pow(1.0 + beyond * 0.35, 4);
          const distW = 1 / Math.pow(1.0 + dist * 0.02, 2);
          const invW = endcapW * distW;

          if (sd <= fadeR) {
            const sdFade = sd <= 0 ? 1.0 : 1.0 - smoothstep(0, fadeR, sd);
            const w = sdFade * invW;
            blendWSum[idx] += w;
            blendYSum[idx] += w * surfY;
          }

          if (sd > 0 && sd <= pad) {
            if (sd < dryMinSd[idx] - 8) {
              dryMinSd[idx] = sd;
              dryWSum[idx] = invW;
              dryYSum[idx] = invW * surfY;
            } else if (sd <= dryMinSd[idx] + 8) {
              if (sd < dryMinSd[idx]) dryMinSd[idx] = sd;
              dryWSum[idx] += invW;
              dryYSum[idx] += invW * surfY;
            }
          }

          if (sd <= pad && effDist < bestEff[idx]) {
            bestEff[idx] = effDist;
            if (outDepth) outDepth[idx] = lerp(a.depthM, b.depthM, t);
            if (outSpeed) outSpeed[idx] = lerp(a.speed, b.speed, t);
            if (outHalfWidth) outHalfWidth[idx] = hw;
            if (outBendBias) {
              const k = lerp(ka, kb, t);
              const signedSide = (ox * normX + oz * normZ) / Math.max(1, hw);
              outBendBias[idx] = clamp(-k * hw * 2.8 * signedSide, -0.45, 0.55);
            }
          }
        }
      }
    }
  }

  for (let i = 0; i < total; i++) {
    if (blendWSum[i] > 0) {
      outLevel[i] = blendYSum[i] / blendWSum[i];
    } else if (outSdf[i] <= pad && dryWSum[i] > 0) {
      outLevel[i] = dryYSum[i] / dryWSum[i];
    }
  }

  // Smooth connected wet surface cells (eliminates any crease at bends/confluences
  // while never bridging across dry land between separate rivers).
  if (touched && smoothPasses > 0) {
    const smoothLim = Math.max(4.0, spacing * 1.1);
    const buf = new Float32Array(total);
    for (let pass = 0; pass < smoothPasses; pass++) {
      buf.set(outLevel);
      for (let iz = 1; iz < nz - 1; iz++) {
        const row = iz * nx;
        for (let ix = 1; ix < nx - 1; ix++) {
          const i = row + ix;
          if (outSdf[i] > smoothLim) continue;
          const cur = outLevel[i];
          if (Number.isNaN(cur)) continue;
          let sum = 0;
          let cnt = 0;
          const nL = i - 1;
          const nR = i + 1;
          const nU = i - nx;
          const nD = i + nx;
          if (outSdf[nL] <= smoothLim && !Number.isNaN(outLevel[nL])) { sum += outLevel[nL]; cnt++; }
          if (outSdf[nR] <= smoothLim && !Number.isNaN(outLevel[nR])) { sum += outLevel[nR]; cnt++; }
          if (outSdf[nU] <= smoothLim && !Number.isNaN(outLevel[nU])) { sum += outLevel[nU]; cnt++; }
          if (outSdf[nD] <= smoothLim && !Number.isNaN(outLevel[nD])) { sum += outLevel[nD]; cnt++; }
          if (cnt > 0) buf[i] = (cur + sum) / (cnt + 1);
        }
      }
      outLevel.set(buf);
    }
  }

  return touched;
}

/**
 * Builds one unified Water SDF & level grid combining:
 * - Direct analytic sub-cell SDF for ALL rivers (never binarized -> continuous creeks!)
 * - Mask-based EDT SDF for filled lakes, drawn ponds, and optional sea level
 * Combined via min(riverSdf, lakeSdf).
 */
export function buildUnifiedWaterField(
  rivers: ReadonlyArray<MapRiverPath>,
  lakes: ReadonlyArray<ComputedLakeMesh>,
  heights: Float32Array,
  heightGridSize: number,
  sizeM: number,
  sdfSize: number,
  seaLevelY: number | null,
  minWidthM = 8,
): UnifiedWaterField {
  const n = sdfSize;
  const total = n * n;
  const half = sizeM * 0.5;
  const spacingM = sizeM / Math.max(1, n - 1);

  const riverSdf = new Float32Array(total);
  const riverLevel = new Float32Array(total);
  const depth = new Float32Array(total);
  const speed = new Float32Array(total);
  const bendBias = new Float32Array(total);
  const halfWidth = new Float32Array(total);

  // 1. Direct analytic capsule SDF for rivers (zero binary-mask blobbing!)
  const hasRivers = evaluateRiverAnalyticSdf(
    rivers,
    -half,
    -half,
    sizeM,
    sizeM,
    n,
    n,
    minWidthM,
    riverSdf,
    riverLevel,
    depth,
    speed,
    bendBias,
    halfWidth,
    Math.max(spacingM * 2.5, minWidthM * 1.2 + 8),
  );

  // 2. Mask-based EDT for lakes, ponds, and sea level
  const lakeMask = new Uint8Array(total);
  const lakeLevel = new Float32Array(total).fill(NaN);
  const lakeSpeed = new Float32Array(total);

  for (const lake of lakes) {
    const lv = lake.levelM;
    if (lake.type === 'fillLake' && lake.mask && lake.maskBounds) {
      const mb = lake.maskBounds;
      for (let iz = 0; iz < n; iz++) {
        const wz = -half + iz * spacingM;
        const mz = clamp(Math.round(((wz - mb.minZ) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
        const row = iz * n;
        for (let ix = 0; ix < n; ix++) {
          const wx = -half + ix * spacingM;
          const mx = clamp(Math.round(((wx - mb.minX) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
          if (lake.mask[mz * mb.gridSize + mx] === 1) {
            const idx = row + ix;
            lakeMask[idx] = 1;
            if (Number.isNaN(lakeLevel[idx]) || lv > lakeLevel[idx]) {
              lakeLevel[idx] = lv;
              lakeSpeed[idx] = 0.2;
            }
            halfWidth[idx] = Math.max(halfWidth[idx], 40);
          }
        }
      }
    } else if (lake.type === 'pond' && lake.outline.length >= 3) {
      let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
      for (const p of lake.outline) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      const ix0 = Math.max(0, Math.floor(((minX + half) / sizeM) * (n - 1)) - 1);
      const ix1 = Math.min(n - 1, Math.ceil(((maxX + half) / sizeM) * (n - 1)) + 1);
      const iz0 = Math.max(0, Math.floor(((minZ + half) / sizeM) * (n - 1)) - 1);
      const iz1 = Math.min(n - 1, Math.ceil(((maxZ + half) / sizeM) * (n - 1)) + 1);
      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = -half + iz * spacingM;
        const row = iz * n;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = -half + ix * spacingM;
          if (pointInPoly(wx, wz, lake.outline)) {
            const idx = row + ix;
            lakeMask[idx] = 1;
            if (Number.isNaN(lakeLevel[idx]) || lv > lakeLevel[idx]) {
              lakeLevel[idx] = lv;
              lakeSpeed[idx] = 0.16;
            }
            halfWidth[idx] = Math.max(halfWidth[idx], 24);
          }
        }
      }
    }
  }

  if (seaLevelY !== null) {
    for (let iz = 0; iz < n; iz++) {
      const hz = Math.min(heightGridSize - 1, Math.round((iz / (n - 1)) * (heightGridSize - 1))) * heightGridSize;
      const row = iz * n;
      for (let ix = 0; ix < n; ix++) {
        const hx = Math.min(heightGridSize - 1, Math.round((ix / (n - 1)) * (heightGridSize - 1)));
        if (heights[hz + hx] <= seaLevelY) {
          const idx = row + ix;
          lakeMask[idx] = 1;
          if (Number.isNaN(lakeLevel[idx]) || seaLevelY > lakeLevel[idx]) {
            lakeLevel[idx] = seaLevelY;
            lakeSpeed[idx] = 0.22;
          }
          halfWidth[idx] = Math.max(halfWidth[idx], 60);
        }
      }
    }
  }

  let anyLake = false;
  let anyDryLake = false;
  for (let i = 0; i < total; i++) {
    if (lakeMask[i] === 1) anyLake = true;
    else anyDryLake = true;
  }

  const lakeSdf = new Float32Array(total).fill(INF);
  if (anyLake) {
    if (!anyDryLake) {
      lakeSdf.fill(-sizeM * 0.5);
    } else {
      const distToWater = new Float32Array(total);
      const distToLand = new Float32Array(total);
      computeEdt2d(lakeMask, 1, n, distToWater);
      computeEdt2d(lakeMask, 0, n, distToLand);
      for (let i = 0; i < total; i++) {
        lakeSdf[i] = lakeMask[i] === 1 ? -(distToLand[i] - 0.5) * spacingM : (distToWater[i] - 0.5) * spacingM;
      }
    }
  }

  // 3. Combine exact river SDF and mask-based lake/sea SDF via min()
  const sdf = new Float32Array(total);
  const level = new Float32Array(total).fill(NaN);
  const waterMask = new Uint8Array(total);

  for (let i = 0; i < total; i++) {
    const rd = riverSdf[i];
    const ld = lakeSdf[i];
    const d = Math.min(rd, ld);
    sdf[i] = d;
    if (d <= 0) waterMask[i] = 1;

    if (ld < rd) {
      level[i] = !Number.isNaN(lakeLevel[i]) ? lakeLevel[i] : riverLevel[i];
      if (lakeSpeed[i] > speed[i]) speed[i] = lakeSpeed[i];
    } else {
      level[i] = !Number.isNaN(riverLevel[i]) ? riverLevel[i] : lakeLevel[i];
    }
  }

  if (!hasRivers && !anyLake) {
    return { size: n, sizeM, spacingM, sdf, level, depth, speed, bendBias, halfWidth, waterMask };
  }

  // 4. Propagate valid water levels out a few cells via BFS so shoreline triangles never hit NaN
  const queue = new Int32Array(total);
  const visited = new Uint8Array(total);
  let head = 0;
  let tail = 0;
  for (let z = 0; z < n; z++) {
    const row = z * n;
    for (let x = 0; x < n; x++) {
      const idx = row + x;
      if (!Number.isNaN(level[idx])) {
        visited[idx] = 1;
        if (
          (x > 0 && Number.isNaN(level[idx - 1])) ||
          (x + 1 < n && Number.isNaN(level[idx + 1])) ||
          (z > 0 && Number.isNaN(level[idx - n])) ||
          (z + 1 < n && Number.isNaN(level[idx + n]))
        ) {
          queue[tail++] = idx;
        }
      }
    }
  }
  while (head < tail) {
    const u = queue[head++];
    const ux = u % n;
    const uz = (u / n) | 0;
    const lv = level[u];
    const tryFill = (v: number) => {
      if (visited[v]) return;
      if (sdf[v] > spacingM * 5) return;
      visited[v] = 1;
      level[v] = lv;
      speed[v] = speed[u];
      queue[tail++] = v;
    };
    if (ux > 0) tryFill(u - 1);
    if (ux + 1 < n) tryFill(u + 1);
    if (uz > 0) tryFill(u - n);
    if (uz + 1 < n) tryFill(u + n);
  }

  // 5. Gentle Jacobi level smoothing ONLY inside lake-river junctions so confluences blend seamlessly
  const smoothedLv = new Float32Array(level);
  for (let pass = 0; pass < 2; pass++) {
    for (let z = 1; z < n - 1; z++) {
      const row = z * n;
      for (let x = 1; x < n - 1; x++) {
        const idx = row + x;
        if (waterMask[idx] !== 1) continue;
        let sum = level[idx] * 2;
        let cnt = 2;
        const n1 = level[idx - 1];
        const n2 = level[idx + 1];
        const n3 = level[idx - n];
        const n4 = level[idx + n];
        if (!Number.isNaN(n1)) { sum += n1; cnt++; }
        if (!Number.isNaN(n2)) { sum += n2; cnt++; }
        if (!Number.isNaN(n3)) { sum += n3; cnt++; }
        if (!Number.isNaN(n4)) { sum += n4; cnt++; }
        smoothedLv[idx] = sum / cnt;
      }
    }
    for (let i = 0; i < total; i++) {
      if (waterMask[i] === 1) level[i] = smoothedLv[i];
    }
  }

  return { size: n, sizeM, spacingM, sdf, level, depth, speed, bendBias, halfWidth, waterMask };
}

/** Bilinearly samples the unified SDF (metres) at world coordinates (wx, wz). */
export function sampleWaterSdfWorld(
  sdf: Float32Array,
  size: number,
  sizeM: number,
  wx: number,
  wz: number,
): number {
  const half = sizeM * 0.5;
  const fx = clamp(((wx + half) / sizeM) * (size - 1), 0, size - 1.0001);
  const fz = clamp(((wz + half) / sizeM) * (size - 1), 0, size - 1.0001);
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const tx = fx - x0;
  const tz = fz - z0;
  const row0 = z0 * size;
  const row1 = row0 + size;
  const a = lerp(sdf[row0 + x0], sdf[row0 + x0 + 1], tx);
  const b = lerp(sdf[row1 + x0], sdf[row1 + x0 + 1], tx);
  return lerp(a, b, tz);
}
