/**
 * Exact triangle-matched height lookup: matches rendered chunk mesh diagonals verbatim.
 * Returns null if no chunk is loaded at (x, z) so player holds until loaded.
 * Pure TypeScript — zero Three.js dependencies.
 */

import { triangleHeight } from '../core/math';

export interface TerrainGridSource {
  key: string;
  minX: number;
  minZ: number;
  sizeM: number;
  segments: number;
  heights: Float32Array; // length = (segments + 1) * (segments + 1)
}

export class HeightSampler {
  private readonly grids = new Map<string, TerrainGridSource>();
  private lastGrid: TerrainGridSource | null = null;

  register(grid: TerrainGridSource): void {
    this.grids.set(grid.key, grid);
  }

  unregister(key: string): void {
    const removed = this.grids.get(key);
    if (removed && removed === this.lastGrid) this.lastGrid = null;
    this.grids.delete(key);
  }

  clear(): void {
    this.grids.clear();
    this.lastGrid = null;
  }

  private findGrid(x: number, z: number): TerrainGridSource | null {
    const cached = this.lastGrid;
    if (
      cached &&
      x >= cached.minX &&
      x <= cached.minX + cached.sizeM &&
      z >= cached.minZ &&
      z <= cached.minZ + cached.sizeM
    ) {
      return cached;
    }
    for (const g of this.grids.values()) {
      if (x >= g.minX && x <= g.minX + g.sizeM && z >= g.minZ && z <= g.minZ + g.sizeM) {
        this.lastGrid = g;
        return g;
      }
    }
    return null;
  }

  heightAt(x: number, z: number): number | null {
    const g = this.findGrid(x, z);
    if (!g) return null;

    const seg = g.segments;
    const stride = seg + 1;
    const cellSize = g.sizeM / seg;
    const lx = x - g.minX;
    const lz = z - g.minZ;

    const ix = Math.max(0, Math.min(seg - 1, Math.floor(lx / cellSize)));
    const iz = Math.max(0, Math.min(seg - 1, Math.floor(lz / cellSize)));

    const fx = lx / cellSize - ix;
    const fz = lz / cellSize - iz;

    const h00 = g.heights[iz * stride + ix];
    const h10 = g.heights[iz * stride + (ix + 1)];
    const h01 = g.heights[(iz + 1) * stride + ix];
    const h11 = g.heights[(iz + 1) * stride + (ix + 1)];

    // Matches meshBuilder diagonal split: (i00, i01, i10) and (i10, i01, i11)
    if (fx + fz <= 1) {
      return triangleHeight(fx, fz, 0, h00, 0, 0, h01, 1, 1, h10, 0);
    }
    return triangleHeight(fx, fz, 1, h10, 0, 0, h01, 1, 1, h11, 1);
  }

  normalAt(x: number, z: number, out: { x: number; y: number; z: number }): boolean {
    const eps = 1.25;
    const hL = this.heightAt(x - eps, z);
    const hR = this.heightAt(x + eps, z);
    const hD = this.heightAt(x, z - eps);
    const hU = this.heightAt(x, z + eps);
    if (hL === null || hR === null || hD === null || hU === null) {
      out.x = 0;
      out.y = 1;
      out.z = 0;
      return false;
    }
    const nx = hL - hR;
    const ny = 2 * eps;
    const nz = hD - hU;
    const invLen = 1 / Math.max(1e-6, Math.hypot(nx, ny, nz));
    out.x = nx * invLen;
    out.y = ny * invLen;
    out.z = nz * invLen;
    return true;
  }
}
