/**
 * Shared Three.js geometry builder for flat user-created lakes & ponds:
 * - 'pond': triangulates the outline polygon cleanly via ShapeUtils.triangulateShape
 * - 'fillLake': emits compact quads from the flooded binary mask clipped to [-halfM, +halfM]
 */

import * as THREE from 'three';
import type { ComputedLakeMesh } from './mapTypes';

export interface BuiltLakeGeometry {
  geometry: THREE.BufferGeometry;
  samples: Array<{ x: number; y: number; z: number }>;
}

export function buildLakesGeometry(
  lakes: ReadonlyArray<ComputedLakeMesh>,
  sizeM: number,
  yLift = 0,
): BuiltLakeGeometry | null {
  if (!lakes || lakes.length === 0) return null;
  const half = sizeM * 0.5;
  const positions: number[] = [];
  const uvs: number[] = [];
  const samples: Array<{ x: number; y: number; z: number }> = [];

  for (const lake of lakes) {
    const y = lake.levelM + yLift;

    if (lake.type === 'pond' && lake.outline.length >= 3) {
      const contour = lake.outline.map((p) => new THREE.Vector2(p.x, p.z));
      const tris = THREE.ShapeUtils.triangulateShape(contour, []);
      for (const [ia, ib, ic] of tris) {
        const a = lake.outline[ia];
        const b = lake.outline[ib];
        const c = lake.outline[ic];
        positions.push(a.x, y, a.z, b.x, y, b.z, c.x, y, c.z);
        uvs.push(a.x * 0.02, a.z * 0.02, b.x * 0.02, b.z * 0.02, c.x * 0.02, c.z * 0.02);
      }
      if (samples.length < 64) {
        const p0 = lake.outline[0];
        if (Math.abs(p0.x) <= half && Math.abs(p0.z) <= half) {
          samples.push({ x: p0.x, y, z: p0.z });
        }
      }
      continue;
    }

    if (lake.type === 'fillLake' && lake.mask && lake.maskBounds) {
      const mb = lake.maskBounds;
      const g = mb.gridSize;
      const cell = mb.sizeM / Math.max(1, g - 1);
      const mask = lake.mask;
      let sampleStep = 0;

      for (let mz = 0; mz < g; mz++) {
        const cz = mb.minZ + mz * cell;
        const z0 = Math.max(-half, cz - cell * 0.55);
        const z1 = Math.min(half, cz + cell * 0.55);
        if (z1 <= z0) continue;
        const row = mz * g;
        for (let mx = 0; mx < g; mx++) {
          if (mask[row + mx] !== 1) continue;
          const cx = mb.minX + mx * cell;
          const x0 = Math.max(-half, cx - cell * 0.55);
          const x1 = Math.min(half, cx + cell * 0.55);
          if (x1 <= x0) continue;

          positions.push(
            x0, y, z0,
            x0, y, z1,
            x1, y, z0,
            x1, y, z0,
            x0, y, z1,
            x1, y, z1,
          );
          uvs.push(
            x0 * 0.02, z0 * 0.02,
            x0 * 0.02, z1 * 0.02,
            x1 * 0.02, z0 * 0.02,
            x1 * 0.02, z0 * 0.02,
            x0 * 0.02, z1 * 0.02,
            x1 * 0.02, z1 * 0.02,
          );
          if (sampleStep++ % 16 === 0 && samples.length < 64) {
            samples.push({ x: (x0 + x1) * 0.5, y, z: (z0 + z1) * 0.5 });
          }
        }
      }
    }
  }

  if (positions.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return { geometry: geo, samples };
}
