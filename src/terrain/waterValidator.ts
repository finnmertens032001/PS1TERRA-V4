/**
 * Pure automated water-geometry validator (ZERO Three.js or DOM imports).
 * Verifies the 3 core hydrology invariants against any terrain height sampler (LOD 0/1/2):
 * 1. uphill:        no river segment flows uphill (pts[i].y <= pts[i - 1].y)
 * 2. shallow_bed:   every interior wet sample sits >= 0.3 m above the terrain bed
 * 3. floating_edge: every water mesh iso-edge point is at or below the terrain surface
 */

import type { MapRiverPath, WaterTile } from './mapTypes';
import { WATER_EDGE_TUCK_M } from './waterTiles';

export type WaterViolationKind = 'floating_edge' | 'shallow_bed' | 'uphill';

export interface WaterViolation {
  kind: WaterViolationKind;
  x: number;
  y: number;
  z: number;
  /** Positive magnitude of the violation in metres. */
  deltaM: number;
}

export interface WaterValidationResult {
  violations: WaterViolation[];
  counts: {
    total: number;
    floatingEdge: number;
    shallowBed: number;
    uphill: number;
  };
}

export interface WaterValidateOptions {
  /** Tolerance for floating-point noise (default 1e-3 m). */
  epsilonM?: number;
  /** Minimum interior water depth in metres (default 0.3 m). */
  minInteriorDepthM?: number;
  /** Water edge tuck iso-distance used when building water meshes (default WATER_EDGE_TUCK_M). */
  isoBiasM?: number;
  /** Cap stored violation markers to avoid memory spikes on huge broken maps. */
  maxViolations?: number;
}

interface IsoPt {
  x: number;
  y: number;
  z: number;
  d: number;
}

function interpIso(a: IsoPt, b: IsoPt, iso: number): IsoPt {
  const denom = b.d - a.d;
  const t = Math.abs(denom) > 1e-6 ? Math.max(0, Math.min(1, (iso - a.d) / denom)) : 0.5;
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
    d: iso,
  };
}

function checkSdfGrid(
  sdf: Float32Array,
  level: Float32Array,
  gridSize: number,
  sizeM: number,
  originX: number,
  originZ: number,
  terrainHeightAt: (wx: number, wz: number) => number,
  isoBiasM: number,
  minInteriorDepthM: number,
  eps: number,
  violations: WaterViolation[],
  counts: WaterValidationResult['counts'],
  maxViolations: number,
): void {
  const step = sizeM / Math.max(1, gridSize - 1);
  // Interior wet threshold: strictly inside the shoreline margin
  const interiorSdf = -Math.max(step * 1.0, 4.0);

  const record = (kind: WaterViolationKind, x: number, y: number, z: number, deltaM: number) => {
    counts.total++;
    if (kind === 'floating_edge') counts.floatingEdge++;
    else if (kind === 'shallow_bed') counts.shallowBed++;
    else counts.uphill++;
    if (violations.length < maxViolations) {
      violations.push({ kind, x, y, z, deltaM });
    }
  };

  // 1. Check interior wet points have >= minInteriorDepthM clearance above the bed
  for (let iz = 0; iz < gridSize; iz++) {
    const wz = originZ + iz * step;
    const row = iz * gridSize;
    for (let ix = 0; ix < gridSize; ix++) {
      const idx = row + ix;
      const d = sdf[idx];
      if (d > interiorSdf) continue;
      const wy = level[idx];
      if (Number.isNaN(wy)) continue;
      const wx = originX + ix * step;
      const th = terrainHeightAt(wx, wz);
      const depth = wy - th;
      if (depth < minInteriorDepthM - eps) {
        record('shallow_bed', wx, wy, wz, minInteriorDepthM - depth);
      }
    }
  }

  // 2. Check every water mesh iso-edge crossing is at or below terrain
  const checkTriEdges = (v0: IsoPt, v1: IsoPt, v2: IsoPt) => {
    const in0 = v0.d <= isoBiasM;
    const in1 = v1.d <= isoBiasM;
    const in2 = v2.d <= isoBiasM;
    const insideCount = (in0 ? 1 : 0) + (in1 ? 1 : 0) + (in2 ? 1 : 0);
    if (insideCount === 0 || insideCount === 3) return;

    let a = v0;
    let b = v1;
    let c = v2;
    if (insideCount === 1) {
      if (in1) { a = v1; b = v2; c = v0; }
      else if (in2) { a = v2; b = v0; c = v1; }
    } else {
      if (!in1) { a = v1; b = v2; c = v0; }
      else if (!in2) { a = v2; b = v0; c = v1; }
    }
    const p1 = interpIso(a, b, isoBiasM);
    const p2 = interpIso(a, c, isoBiasM);

    const h1 = terrainHeightAt(p1.x, p1.z);
    if (p1.y > h1 + eps) {
      record('floating_edge', p1.x, p1.y, p1.z, p1.y - h1);
    }
    const h2 = terrainHeightAt(p2.x, p2.z);
    if (p2.y > h2 + eps) {
      record('floating_edge', p2.x, p2.y, p2.z, p2.y - h2);
    }
  };

  for (let iz = 0; iz < gridSize - 1; iz++) {
    const z0 = originZ + iz * step;
    const z1 = z0 + step;
    const r0 = iz * gridSize;
    const r1 = r0 + gridSize;
    for (let ix = 0; ix < gridSize - 1; ix++) {
      const i00 = r0 + ix;
      const i10 = i00 + 1;
      const i01 = r1 + ix;
      const i11 = i01 + 1;
      const d00 = sdf[i00];
      const d10 = sdf[i10];
      const d01 = sdf[i01];
      const d11 = sdf[i11];
      if (d00 > isoBiasM && d10 > isoBiasM && d01 > isoBiasM && d11 > isoBiasM) continue;
      if (d00 <= isoBiasM && d10 <= isoBiasM && d01 <= isoBiasM && d11 <= isoBiasM) continue;

      const y00 = level[i00];
      const y10 = level[i10];
      const y01 = level[i01];
      const y11 = level[i11];
      if (Number.isNaN(y00) && Number.isNaN(y10) && Number.isNaN(y01) && Number.isNaN(y11)) continue;
      const fb = !Number.isNaN(y00) ? y00 : !Number.isNaN(y10) ? y10 : !Number.isNaN(y01) ? y01 : y11;

      const x0 = originX + ix * step;
      const x1 = x0 + step;
      const v00: IsoPt = { x: x0, y: Number.isNaN(y00) ? fb : y00, z: z0, d: d00 };
      const v10: IsoPt = { x: x1, y: Number.isNaN(y10) ? fb : y10, z: z0, d: d10 };
      const v01: IsoPt = { x: x0, y: Number.isNaN(y01) ? fb : y01, z: z1, d: d01 };
      const v11: IsoPt = { x: x1, y: Number.isNaN(y11) ? fb : y11, z: z1, d: d11 };

      checkTriEdges(v00, v01, v10);
      checkTriEdges(v10, v01, v11);
    }
  }
}

/**
 * Validates all river reaches and water tiles (or fallback unified SDF) against
 * an arbitrary terrain height function (e.g. exact 4 m grid or LOD 0/1/2 mesh).
 */
export function validateWater(
  rivers: ReadonlyArray<MapRiverPath>,
  terrainHeightAt: (wx: number, wz: number) => number,
  waterTiles: ReadonlyArray<WaterTile> | undefined,
  fallbackSdf?: { sdf: Float32Array; level: Float32Array; size: number; sizeM: number },
  options?: WaterValidateOptions,
): WaterValidationResult {
  const eps = options?.epsilonM ?? 1e-3;
  const minInteriorDepthM = options?.minInteriorDepthM ?? 0.3;
  const isoBiasM = options?.isoBiasM ?? WATER_EDGE_TUCK_M;
  const maxViolations = options?.maxViolations ?? 2000;

  const violations: WaterViolation[] = [];
  const counts: WaterValidationResult['counts'] = {
    total: 0,
    floatingEdge: 0,
    shallowBed: 0,
    uphill: 0,
  };

  // 1. Uphill river flow check
  for (const r of rivers) {
    const pts = r.points;
    for (let i = 1; i < pts.length; i++) {
      const diff = pts[i].y - pts[i - 1].y;
      if (diff > eps) {
        counts.total++;
        counts.uphill++;
        if (violations.length < maxViolations) {
          violations.push({
            kind: 'uphill',
            x: pts[i].x,
            y: pts[i].y,
            z: pts[i].z,
            deltaM: diff,
          });
        }
      }
    }
  }

  // 2. Water edge & interior depth check over sparse 4 m water tiles (or fallback SDF)
  if (waterTiles && waterTiles.length > 0) {
    for (const tile of waterTiles) {
      checkSdfGrid(
        tile.sdf,
        tile.level,
        tile.gridSize,
        tile.sizeM,
        tile.minX,
        tile.minZ,
        terrainHeightAt,
        isoBiasM,
        minInteriorDepthM,
        eps,
        violations,
        counts,
        maxViolations,
      );
    }
  } else if (fallbackSdf && fallbackSdf.size >= 2) {
    const half = fallbackSdf.sizeM * 0.5;
    checkSdfGrid(
      fallbackSdf.sdf,
      fallbackSdf.level,
      fallbackSdf.size,
      fallbackSdf.sizeM,
      -half,
      -half,
      terrainHeightAt,
      isoBiasM,
      minInteriorDepthM,
      eps,
      violations,
      counts,
      maxViolations,
    );
  }

  return { violations, counts };
}
