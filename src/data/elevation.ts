/**
 * AWS Terrarium PNG elevation tile client & decoder.
 * Formula: height (m) = R*256 + G + B/256 - 32768
 * ZERO Three.js imports.
 */

import type { TileCoord } from '../core/geo';
import { tileKey } from '../core/geo';
import { clamp, lerp } from '../core/math';
import { fbm2D } from '../core/noise';
import type { DemTile, ImageDecoder, RgbaImage } from './types';

export function terrariumUrl(z: number, x: number, y: number): string {
  return `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
}

export function decodeTerrariumRgba(img: RgbaImage): Float32Array {
  const count = img.width * img.height;
  const heights = new Float32Array(count);
  const d = img.data;
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    heights[i] = d[o] * 256 + d[o + 1] + d[o + 2] / 256 - 32768;
  }
  return heights;
}

export type DemNeighborLookup = (dx: number, dy: number) => DemTile | undefined;

/** Bilinear sample over normalized tile UV in [0, 1]. */
export function sampleDemBilinear(dem: DemTile, u: number, v: number): number {
  const fx = clamp(u, 0, 1) * (dem.width - 1);
  const fy = clamp(v, 0, 1) * (dem.height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(dem.width - 1, x0 + 1);
  const y1 = Math.min(dem.height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const h00 = dem.heights[y0 * dem.width + x0];
  const h10 = dem.heights[y0 * dem.width + x1];
  const h01 = dem.heights[y1 * dem.width + x0];
  const h11 = dem.heights[y1 * dem.width + x1];

  return lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), ty);
}

/**
 * Continuous bilinear DEM sample in pixel-center coordinates across neighboring tiles.
 * Supports u/v at and slightly beyond [0, 1] so shared edges and border normals match identically.
 */
export function sampleDemContinuous(
  dem: DemTile,
  u: number,
  v: number,
  getNeighbor?: DemNeighborLookup,
): number {
  const w = dem.width;
  const h = dem.height;
  const fx = u * w - 0.5;
  const fy = v * h - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = x0 + 1;
  const y1 = y0 + 1;
  const tx = fx - x0;
  const ty = fy - y0;

  const sampleFrom = (target: DemTile, lx: number, ly: number): number => {
    if (target.width === w && target.height === h) {
      return target.heights[ly * w + lx];
    }
    const nu = (lx + 0.5) / w;
    const nv = (ly + 0.5) / h;
    return sampleDemBilinear(target, nu, nv);
  };

  const readPixel = (gx: number, gy: number): number => {
    if (gx >= 0 && gx < w && gy >= 0 && gy < h) {
      return dem.heights[gy * w + gx];
    }
    const cx = Math.max(0, Math.min(w - 1, gx));
    const cy = Math.max(0, Math.min(h - 1, gy));

    if (getNeighbor) {
      const dx = Math.floor(gx / w);
      const dy = Math.floor(gy / h);
      const lx = gx - dx * w;
      const ly = gy - dy * h;

      if (dx !== 0 && dy !== 0) {
        const diag = getNeighbor(dx, dy);
        if (diag) return sampleFrom(diag, lx, ly);
        const nx = getNeighbor(dx, 0);
        const ny = getNeighbor(0, dy);
        if (nx && ny) {
          return 0.5 * (sampleFrom(nx, lx, cy) + sampleFrom(ny, cx, ly));
        }
        if (nx) return sampleFrom(nx, lx, cy);
        if (ny) return sampleFrom(ny, cx, ly);
        return dem.heights[cy * w + cx];
      }

      const nDem = getNeighbor(dx, dy);
      if (nDem) return sampleFrom(nDem, lx, ly);
    }

    return dem.heights[cy * w + cx];
  };

  const h00 = readPixel(x0, y0);
  const h10 = readPixel(x1, y0);
  const h01 = readPixel(x0, y1);
  const h11 = readPixel(x1, y1);

  return lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), ty);
}

/**
 * Deterministic placeholder DEM used only when elevation tiles cannot be fetched.
 * Flat at `baseElevationM` (the known local ground level) with a few metres of gentle undulation,
 * so a failed tile never becomes a floating mountain next to real terrain.
 */
export function createFallbackDemTile(tile: TileCoord, size = 64, baseElevationM = 0): DemTile {
  const heights = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const wx = tile.x + (x + 0.5) / size;
      const wy = tile.y + (y + 0.5) / size;
      const undulation = fbm2D(wx * 6.5, wy * 6.5, 3, 9191) - 0.5;
      heights[y * size + x] = baseElevationM + undulation * 6;
    }
  }
  return {
    key: tileKey(tile.z, tile.x, tile.y),
    x: tile.x,
    y: tile.y,
    z: tile.z,
    width: size,
    height: size,
    heights,
    isFallback: true,
  };
}

export async function fetchDemTile(
  tile: TileCoord,
  decoder: ImageDecoder,
  signal?: AbortSignal,
): Promise<DemTile> {
  const key = tileKey(tile.z, tile.x, tile.y);
  const url = terrariumUrl(tile.z, tile.x, tile.y);
  const img = await decoder.decodeUrl(url, signal);
  const heights = decodeTerrariumRgba(img);
  return {
    key,
    x: tile.x,
    y: tile.y,
    z: tile.z,
    width: img.width,
    height: img.height,
    heights,
  };
}
