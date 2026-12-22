/**
 * Builds crack-free chunk BufferGeometry with exact diagonal split matching HeightSampler,
 * neighbor-continuous DEM & normal/AO evaluation, LOD edge stitching, half-texel UV inset,
 * and decoupled downward safety-net skirts.
 */

import * as THREE from 'three';
import type { DemTile } from '../data/types';
import { sampleDemContinuous, type DemNeighborLookup } from '../data/elevation';
import { lerp } from '../core/math';
import type { TerrainGridSource } from './heightSampler';

export interface EdgeNeighborSegments {
  north?: number;
  south?: number;
  west?: number;
  east?: number;
}

export interface ChunkBuildOptions {
  getNeighborDem?: DemNeighborLookup;
  edgeSegments?: EdgeNeighborSegments;
  satTexSize?: number;
}

export interface ChunkMeshResult {
  geometry: THREE.BufferGeometry;
  grid: TerrainGridSource;
  minY: number;
  maxY: number;
}

export function buildChunkGeometry(
  key: string,
  minX: number,
  minZ: number,
  sizeM: number,
  segments: number,
  dem: DemTile,
  skirtDepthM: number,
  reliefScale: number,
  baseElevation: number,
  riverCarveFn?: (wx: number, wz: number) => number,
  options?: ChunkBuildOptions,
): ChunkMeshResult {
  const stride = segments + 1;
  const extStride = segments + 3;
  const gridCount = stride * stride;
  const heights = new Float32Array(gridCount);
  const extHeights = new Float32Array(extStride * extStride);

  const cellSize = sizeM / segments;
  const getNeighborDem = options?.getNeighborDem;

  const sampleFinalHeight = (ix: number, iz: number): number => {
    const u = ix / segments;
    const v = iz / segments;
    const rawH = sampleDemContinuous(dem, u, v, getNeighborDem);
    let h = baseElevation + (rawH - baseElevation) * reliefScale;
    if (riverCarveFn) {
      const wx = minX + ix * cellSize;
      const wz = minZ + iz * cellSize;
      h -= riverCarveFn(wx, wz);
    }
    return h;
  };

  // Sample extended (segments + 3) x (segments + 3) height ring so border normals & AO match neighbors
  for (let iz = -1; iz <= segments + 1; iz++) {
    for (let ix = -1; ix <= segments + 1; ix++) {
      const h = sampleFinalHeight(ix, iz);
      extHeights[(iz + 1) * extStride + (ix + 1)] = h;
      if (ix >= 0 && ix <= segments && iz >= 0 && iz <= segments) {
        heights[iz * stride + ix] = h;
      }
    }
  }

  // Stitch edges when adjacent neighbor has coarser LOD so zero T-junction cracks occur
  const edgeSegments = options?.edgeSegments;
  const stitchEdge = (
    neighborSeg: number | undefined,
    coordFn: (i: number) => [number, number],
  ) => {
    if (
      neighborSeg === undefined ||
      neighborSeg <= 0 ||
      neighborSeg >= segments ||
      segments % neighborSeg !== 0
    ) {
      return;
    }
    const step = segments / neighborSeg;
    for (let i = 0; i <= segments; i++) {
      if (i % step === 0) continue;
      const i0 = Math.floor(i / step) * step;
      const i1 = i0 + step;
      const t = (i - i0) / step;
      const [x0, z0] = coordFn(i0);
      const [x1, z1] = coordFn(i1);
      const [xi, zi] = coordFn(i);
      const h = lerp(heights[z0 * stride + x0], heights[z1 * stride + x1], t);
      heights[zi * stride + xi] = h;
      extHeights[(zi + 1) * extStride + (xi + 1)] = h;
    }
  };

  if (edgeSegments) {
    stitchEdge(edgeSegments.north, (i) => [i, 0]);
    stitchEdge(edgeSegments.south, (i) => [i, segments]);
    stitchEdge(edgeSegments.west, (i) => [0, i]);
    stitchEdge(edgeSegments.east, (i) => [segments, i]);
  }

  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < gridCount; i++) {
    const h = heights[i];
    if (h < minY) minY = h;
    if (h > maxY) maxY = h;
  }

  // Decoupled skirt vertices (top + bottom row per edge) so skirt normals never pollute surface normals
  const skirtCount = stride * 8;
  const totalVerts = gridCount + skirtCount;
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const colors = new Float32Array(totalVerts * 3);

  // Half-texel UV inset prevents edge texel bleed and affine overshoot at tile borders
  const texSize = Math.max(16, options?.satTexSize ?? 256);
  const uvInset = 0.5 / texSize;
  const uvSpan = 1 - 1 / texSize;

  // Main surface grid
  for (let iz = 0; iz <= segments; iz++) {
    const v = iz / segments;
    const wz = minZ + iz * cellSize;
    for (let ix = 0; ix <= segments; ix++) {
      const u = ix / segments;
      const wx = minX + ix * cellSize;
      const idx = iz * stride + ix;
      const h = heights[idx];

      positions[idx * 3] = wx;
      positions[idx * 3 + 1] = h;
      positions[idx * 3 + 2] = wz;

      // Esri row 0 = north (minZ); flipY=true maps uv.y=1 to row 0
      uvs[idx * 2] = uvInset + u * uvSpan;
      uvs[idx * 2 + 1] = uvInset + (1 - v) * uvSpan;

      // Neighbor-continuous vertex AO and analytic central-difference normals
      const extIdx = (iz + 1) * extStride + (ix + 1);
      const hL = extHeights[extIdx - 1];
      const hR = extHeights[extIdx + 1];
      const hU = extHeights[extIdx - extStride];
      const hD = extHeights[extIdx + extStride];

      const nx = hL - hR;
      const ny = 2 * cellSize;
      const nz = hU - hD;
      const invLen = 1 / Math.max(1e-6, Math.hypot(nx, ny, nz));
      normals[idx * 3] = nx * invLen;
      normals[idx * 3 + 1] = ny * invLen;
      normals[idx * 3 + 2] = nz * invLen;

      const avg = (hL + hR + hU + hD) * 0.25;
      const concavity = Math.max(-1, Math.min(1, (h - avg) / Math.max(4, cellSize * 0.35)));
      const ao = Math.max(0.68, Math.min(1.04, 0.94 + concavity * 0.24));
      colors[idx * 3] = ao;
      colors[idx * 3 + 1] = ao * 0.99;
      colors[idx * 3 + 2] = ao * 0.96;
    }
  }

  // Main surface indices — exact diagonal split (i00, i01, i10) & (i10, i01, i11)
  const mainTriIndices = segments * segments * 6;
  const skirtTriIndices = segments * 4 * 6;
  const indices = new Uint32Array(mainTriIndices + skirtTriIndices);
  let ptr = 0;

  for (let iz = 0; iz < segments; iz++) {
    for (let ix = 0; ix < segments; ix++) {
      const i00 = iz * stride + ix;
      const i10 = i00 + 1;
      const i01 = i00 + stride;
      const i11 = i01 + 1;

      indices[ptr++] = i00;
      indices[ptr++] = i01;
      indices[ptr++] = i10;

      indices[ptr++] = i10;
      indices[ptr++] = i01;
      indices[ptr++] = i11;
    }
  }

  // Build 4 decoupled downward safety-net edge skirts (own top & bottom vertices)
  let skirtCursor = gridCount;
  const addSkirtEdge = (
    topIndexFn: (i: number) => number,
    flipWinding: boolean,
  ) => {
    const topStart = skirtCursor;
    for (let i = 0; i < stride; i++) {
      const src = topIndexFn(i);
      const sv = skirtCursor++;
      positions[sv * 3] = positions[src * 3];
      positions[sv * 3 + 1] = positions[src * 3 + 1];
      positions[sv * 3 + 2] = positions[src * 3 + 2];
      normals[sv * 3] = normals[src * 3];
      normals[sv * 3 + 1] = normals[src * 3 + 1];
      normals[sv * 3 + 2] = normals[src * 3 + 2];
      uvs[sv * 2] = uvs[src * 2];
      uvs[sv * 2 + 1] = uvs[src * 2 + 1];
      colors[sv * 3] = colors[src * 3] * 0.92;
      colors[sv * 3 + 1] = colors[src * 3 + 1] * 0.92;
      colors[sv * 3 + 2] = colors[src * 3 + 2] * 0.92;
    }
    const botStart = skirtCursor;
    for (let i = 0; i < stride; i++) {
      const src = topIndexFn(i);
      const sv = skirtCursor++;
      positions[sv * 3] = positions[src * 3];
      positions[sv * 3 + 1] = positions[src * 3 + 1] - skirtDepthM;
      positions[sv * 3 + 2] = positions[src * 3 + 2];
      normals[sv * 3] = normals[src * 3];
      normals[sv * 3 + 1] = normals[src * 3 + 1];
      normals[sv * 3 + 2] = normals[src * 3 + 2];
      uvs[sv * 2] = uvs[src * 2];
      uvs[sv * 2 + 1] = uvs[src * 2 + 1];
      colors[sv * 3] = colors[src * 3] * 0.55;
      colors[sv * 3 + 1] = colors[src * 3 + 1] * 0.55;
      colors[sv * 3 + 2] = colors[src * 3 + 2] * 0.55;
    }
    for (let i = 0; i < segments; i++) {
      const t0 = topStart + i;
      const t1 = topStart + i + 1;
      const b0 = botStart + i;
      const b1 = botStart + i + 1;
      if (flipWinding) {
        indices[ptr++] = t0;
        indices[ptr++] = t1;
        indices[ptr++] = b0;
        indices[ptr++] = t1;
        indices[ptr++] = b1;
        indices[ptr++] = b0;
      } else {
        indices[ptr++] = t0;
        indices[ptr++] = b0;
        indices[ptr++] = t1;
        indices[ptr++] = t1;
        indices[ptr++] = b0;
        indices[ptr++] = b1;
      }
    }
  };

  addSkirtEdge((i) => i, true); // North edge (z = minZ)
  addSkirtEdge((i) => segments * stride + i, false); // South edge (z = maxZ)
  addSkirtEdge((i) => i * stride, false); // West edge (x = minX)
  addSkirtEdge((i) => i * stride + segments, true); // East edge (x = maxX)

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();

  return {
    geometry,
    grid: { key, minX, minZ, sizeM, segments, heights },
    minY,
    maxY,
  };
}
