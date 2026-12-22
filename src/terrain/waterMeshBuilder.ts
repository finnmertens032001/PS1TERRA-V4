/**
 * Builds a single, seamless, non-overlapping Three.js water surface mesh directly from
 * the unified water SDF & water-level field using exact per-triangle SDF clipping.
 * - Zero overlapping faces on bends or confluences
 * - Exact interpolated shorelines (crisp curves, islands only where truly above water)
 * - Clean world-space UVs with zero stretched strip seams
 */

import * as THREE from 'three';

export interface SdfWaterMeshResult {
  geometry: THREE.BufferGeometry;
  samples: Array<{ x: number; y: number; z: number }>;
}

interface ClipV {
  x: number;
  y: number;
  z: number;
  d: number;
}

function interpV(a: ClipV, b: ClipV, iso: number): ClipV {
  const denom = b.d - a.d;
  const t = Math.abs(denom) > 1e-6 ? Math.max(0, Math.min(1, (iso - a.d) / denom)) : 0.5;
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
    d: iso,
  };
}

function pushTri(
  pos: number[],
  uv: number[],
  a: ClipV,
  b: ClipV,
  c: ClipV,
  uvScale: number,
): void {
  pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
  uv.push(
    a.x * uvScale, a.z * uvScale,
    b.x * uvScale, b.z * uvScale,
    c.x * uvScale, c.z * uvScale,
  );
}

function clipAndEmitTriangle(
  pos: number[],
  uv: number[],
  v0: ClipV,
  v1: ClipV,
  v2: ClipV,
  iso: number,
  uvScale: number,
): void {
  const in0 = v0.d <= iso;
  const in1 = v1.d <= iso;
  const in2 = v2.d <= iso;
  const count = (in0 ? 1 : 0) + (in1 ? 1 : 0) + (in2 ? 1 : 0);
  if (count === 0) return;
  if (count === 3) {
    pushTri(pos, uv, v0, v1, v2, uvScale);
    return;
  }

  // Rotate vertices so the odd-one-out is first
  let a = v0;
  let b = v1;
  let c = v2;
  if (count === 1) {
    if (in1) { a = v1; b = v2; c = v0; }
    else if (in2) { a = v2; b = v0; c = v1; }
    const ab = interpV(a, b, iso);
    const ac = interpV(a, c, iso);
    pushTri(pos, uv, a, ab, ac, uvScale);
  } else {
    // count === 2: put the single OUTSIDE vertex first
    if (!in1) { a = v1; b = v2; c = v0; }
    else if (!in2) { a = v2; b = v0; c = v1; }
    const ab = interpV(a, b, iso);
    const ac = interpV(a, c, iso);
    pushTri(pos, uv, ab, b, c, uvScale);
    pushTri(pos, uv, ab, c, ac, uvScale);
  }
}

export function buildWaterMeshFromSdf(
  sdf: Float32Array,
  level: Float32Array,
  size: number,
  sizeM: number,
  yLift = 0,
  uvScale = 0.018,
  /** Positive small tuck pushes water slightly beneath sloping banks so no gap appears. */
  isoBiasM = 0.8,
  originX?: number,
  originZ?: number,
): SdfWaterMeshResult | null {
  const minX = originX ?? -sizeM * 0.5;
  const minZ = originZ ?? -sizeM * 0.5;
  const step = sizeM / Math.max(1, size - 1);
  const pos: number[] = [];
  const uv: number[] = [];
  const samples: Array<{ x: number; y: number; z: number }> = [];
  let sampleCounter = 0;

  for (let iz = 0; iz < size - 1; iz++) {
    const z0 = minZ + iz * step;
    const z1 = z0 + step;
    const r0 = iz * size;
    const r1 = r0 + size;

    for (let ix = 0; ix < size - 1; ix++) {
      const i00 = r0 + ix;
      const i10 = i00 + 1;
      const i01 = r1 + ix;
      const i11 = i01 + 1;

      const d00 = sdf[i00];
      const d10 = sdf[i10];
      const d01 = sdf[i01];
      const d11 = sdf[i11];
      if (d00 > isoBiasM && d10 > isoBiasM && d01 > isoBiasM && d11 > isoBiasM) continue;

      const y00 = level[i00];
      const y10 = level[i10];
      const y01 = level[i01];
      const y11 = level[i11];
      // Skip cells without a valid interpolated water level
      if (Number.isNaN(y00) && Number.isNaN(y10) && Number.isNaN(y01) && Number.isNaN(y11)) continue;
      const fallback =
        !Number.isNaN(y00) ? y00 :
        !Number.isNaN(y10) ? y10 :
        !Number.isNaN(y01) ? y01 : y11;

      const x0 = minX + ix * step;
      const x1 = x0 + step;

      const v00: ClipV = { x: x0, y: (Number.isNaN(y00) ? fallback : y00) + yLift, z: z0, d: d00 };
      const v10: ClipV = { x: x1, y: (Number.isNaN(y10) ? fallback : y10) + yLift, z: z0, d: d10 };
      const v01: ClipV = { x: x0, y: (Number.isNaN(y01) ? fallback : y01) + yLift, z: z1, d: d01 };
      const v11: ClipV = { x: x1, y: (Number.isNaN(y11) ? fallback : y11) + yLift, z: z1, d: d11 };

      clipAndEmitTriangle(pos, uv, v00, v01, v10, isoBiasM, uvScale);
      clipAndEmitTriangle(pos, uv, v10, v01, v11, isoBiasM, uvScale);

      if ((d00 <= 0 || d11 <= 0) && sampleCounter++ % 28 === 0 && samples.length < 96) {
        samples.push({ x: (x0 + x1) * 0.5, y: fallback, z: (z0 + z1) * 0.5 });
      }
    }
  }

  if (pos.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.computeVertexNormals();
  return { geometry: geo, samples };
}
