/**
 * Pure editable heightfield resampling & non-cumulative slider transform.
 * ZERO Three.js or DOM imports.
 */

import { metersPerPixel, latLonToTileFloat, tileKey, tileToLatLon, type WorldOrigin } from '../core/geo';
import { clamp, lerp } from '../core/math';
import { sampleDemBilinear } from '../data/elevation';
import type { DemTile, RgbaImage } from '../data/types';
import { HEIGHTFIELD_SPACING_M, type MapSliderParams } from './mapTypes';

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Creates a floating origin anchored at the exact map center (lat, lon).
 * World x = east (m), z = south (m); the map spans [-halfM, +halfM].
 */
export function createCenteredOrigin(lat: number, lon: number, zoom: number): WorldOrigin {
  const f = latLonToTileFloat(lat, lon, zoom);
  const mpp = metersPerPixel(lat, zoom);
  return {
    lat,
    lon,
    z: zoom,
    originTileX: f.x,
    originTileY: f.y,
    metersPerPixel: mpp,
    tileSizeM: mpp * 256,
  };
}

/** Sample a tile mosaic of DemTiles at a world (wx, wz) relative to a centered origin. */
export function sampleDemMosaic(
  tiles: Map<string, DemTile>,
  origin: WorldOrigin,
  wx: number,
  wz: number,
): number {
  const txF = origin.originTileX + wx / origin.tileSizeM;
  const tyF = origin.originTileY + wz / origin.tileSizeM;
  const maxTiles = Math.pow(2, origin.z);
  const tx = ((Math.floor(txF) % maxTiles) + maxTiles) % maxTiles;
  const ty = clamp(Math.floor(tyF), 0, maxTiles - 1);
  const u = txF - Math.floor(txF);
  const v = tyF - Math.floor(tyF);
  const tile = tiles.get(tileKey(origin.z, tx, ty));
  if (!tile) return 0;
  return sampleDemBilinear(tile, u, v);
}

/** Sample a tile mosaic of RGBA imagery at a world (wx, wz) relative to a centered origin. */
export function sampleImageryMosaic(
  tiles: Map<string, RgbaImage>,
  origin: WorldOrigin,
  wx: number,
  wz: number,
  out: [number, number, number],
): boolean {
  const txF = origin.originTileX + wx / origin.tileSizeM;
  const tyF = origin.originTileY + wz / origin.tileSizeM;
  const maxTiles = Math.pow(2, origin.z);
  const tx = ((Math.floor(txF) % maxTiles) + maxTiles) % maxTiles;
  const ty = clamp(Math.floor(tyF), 0, maxTiles - 1);
  const u = clamp(txF - Math.floor(txF), 0, 0.999999);
  const v = clamp(tyF - Math.floor(tyF), 0, 0.999999);
  const img = tiles.get(tileKey(origin.z, tx, ty));
  if (!img) return false;
  const px = Math.min(img.width - 1, Math.floor(u * img.width));
  const py = Math.min(img.height - 1, Math.floor(v * img.height));
  const o = (py * img.width + px) * 4;
  out[0] = img.data[o];
  out[1] = img.data[o + 1];
  out[2] = img.data[o + 2];
  return true;
}

/** Returns all zoom-level tiles intersecting the square [lat,lon] +/- sizeM/2. */
export function tilesCoveringSquare(lat: number, lon: number, sizeM: number, zoom: number): Array<{ z: number; x: number; y: number }> {
  const origin = createCenteredOrigin(lat, lon, zoom);
  const half = sizeM * 0.5;
  const minTxF = origin.originTileX - half / origin.tileSizeM;
  const maxTxF = origin.originTileX + half / origin.tileSizeM;
  const minTyF = origin.originTileY - half / origin.tileSizeM;
  const maxTyF = origin.originTileY + half / origin.tileSizeM;
  const maxTiles = Math.pow(2, zoom);

  const tx0 = Math.floor(minTxF);
  const tx1 = Math.floor(maxTxF);
  const ty0 = Math.max(0, Math.floor(minTyF));
  const ty1 = Math.min(maxTiles - 1, Math.floor(maxTyF));

  const out: Array<{ z: number; x: number; y: number }> = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const wrappedX = ((tx % maxTiles) + maxTiles) % maxTiles;
      out.push({ z: zoom, x: wrappedX, y: ty });
    }
  }
  return out;
}

/** Computes geographic bounding box covering the square [lat,lon] +/- sizeM/2 (with small pad). */
export function boundsCoveringSquare(lat: number, lon: number, sizeM: number, zoom: number): {
  north: number;
  south: number;
  west: number;
  east: number;
} {
  const origin = createCenteredOrigin(lat, lon, zoom);
  const half = sizeM * 0.5 + 24;
  const nw = tileToLatLon(origin.originTileX - half / origin.tileSizeM, origin.originTileY - half / origin.tileSizeM, zoom);
  const se = tileToLatLon(origin.originTileX + half / origin.tileSizeM, origin.originTileY + half / origin.tileSizeM, zoom);
  return { north: nw.lat, south: se.lat, west: nw.lon, east: se.lon };
}

/** Resamples DEM mosaic into a square 4m grid cropped cleanly to sizeM x sizeM. */
export function resampleHeightfield(
  demTiles: Map<string, DemTile>,
  origin: WorldOrigin,
  sizeM: number,
  spacingM = HEIGHTFIELD_SPACING_M,
  onProgress?: (frac: number) => void,
): { gridSize: number; heights: Float32Array; minElev: number; maxElev: number } {
  const gridSize = Math.round(sizeM / spacingM) + 1;
  const heights = new Float32Array(gridSize * gridSize);
  const half = sizeM * 0.5;
  let minElev = Infinity;
  let maxElev = -Infinity;

  for (let iz = 0; iz < gridSize; iz++) {
    const wz = -half + (iz / (gridSize - 1)) * sizeM;
    const row = iz * gridSize;
    for (let ix = 0; ix < gridSize; ix++) {
      const wx = -half + (ix / (gridSize - 1)) * sizeM;
      const h = sampleDemMosaic(demTiles, origin, wx, wz);
      heights[row + ix] = h;
      if (h < minElev) minElev = h;
      if (h > maxElev) maxElev = h;
    }
    if (onProgress && (iz & 63) === 0) onProgress(iz / gridSize);
  }

  if (!Number.isFinite(minElev)) minElev = 0;
  if (!Number.isFinite(maxElev)) maxElev = minElev + 1;
  return { gridSize, heights, minElev, maxElev };
}

/** Transforms a single unscaled elevation using the exact same non-cumulative slider formula. */
export function transformElevWithSliders(
  elev: number,
  minElev: number,
  maxElev: number,
  sliders: MapSliderParams,
): number {
  const span = Math.max(1, maxElev - minElev);
  const hScale = clamp(sliders.heightScale, 0.2, 4.0);
  const mMult = clamp(sliders.mountainHeight, 0.5, 3.5);
  const rel = elev - minElev;
  const mMask = smoothstep(0.42, 0.88, rel / span);
  return minElev + rel * hScale + (mMult - 1.0) * rel * mMask;
}

/**
 * Pure non-cumulative slider transform.
 * Always computes `outHeights` and `outWaterSurface` freshly from `originalHeights`
 * and the immutable base hydrology arrays (`waterDepth`, `baseWaterSurface`).
 */
export function applyHeightSliders(
  originalHeights: Float32Array,
  waterDepth: Float32Array,
  baseWaterSurface: Float32Array,
  minElev: number,
  maxElev: number,
  sliders: MapSliderParams,
  outHeights: Float32Array,
  outWaterSurface: Float32Array,
): { seaLevelY: number | null; outMin: number; outMax: number } {
  const span = Math.max(1, maxElev - minElev);
  const hScale = clamp(sliders.heightScale, 0.2, 4.0);
  const mMult = clamp(sliders.mountainHeight, 0.5, 3.5);
  const seaLevelY = sliders.seaLevelEnabled ? minElev + sliders.seaLevelOffsetM : null;

  let outMin = Infinity;
  let outMax = -Infinity;
  const n = originalHeights.length;

  for (let i = 0; i < n; i++) {
    const orig = originalHeights[i];
    const rel = orig - minElev;
    const normH = rel / span;
    // Smooth mountain mask affecting only high ground (transition 0.42 -> 0.88)
    const mMask = smoothstep(0.42, 0.88, normH);
    const mBoost = (mMult - 1.0) * rel * mMask;
    const adj = minElev + rel * hScale + mBoost;
    const d = waterDepth[i];
    const h = d > 0 ? adj - d : adj;
    outHeights[i] = h;
    if (h < outMin) outMin = h;
    if (h > outMax) outMax = h;

    const baseSurf = baseWaterSurface[i];
    let surf = Number.isNaN(baseSurf) ? NaN : transformElevWithSliders(baseSurf, minElev, maxElev, sliders);
    if (seaLevelY !== null && h < seaLevelY) {
      if (Number.isNaN(surf) || seaLevelY > surf) {
        surf = seaLevelY;
      }
    }
    outWaterSurface[i] = surf;
  }

  return { seaLevelY, outMin: Number.isFinite(outMin) ? outMin : minElev, outMax: Number.isFinite(outMax) ? outMax : maxElev };
}

/** Downsamples a Float32Array square grid using bilinear interpolation. */
export function downsampleFloatGrid(src: Float32Array, srcSize: number, dstSize: number): Float32Array {
  const out = new Float32Array(dstSize * dstSize);
  for (let y = 0; y < dstSize; y++) {
    const fy = (y / (dstSize - 1)) * (srcSize - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(srcSize - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < dstSize; x++) {
      const fx = (x / (dstSize - 1)) * (srcSize - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(srcSize - 1, x0 + 1);
      const tx = fx - x0;
      const a = src[y0 * srcSize + x0];
      const b = src[y0 * srcSize + x1];
      const c = src[y1 * srcSize + x0];
      const d = src[y1 * srcSize + x1];
      if (Number.isNaN(a) && Number.isNaN(b) && Number.isNaN(c) && Number.isNaN(d)) {
        out[y * dstSize + x] = NaN;
      } else {
        const pick = (v: number) => (Number.isNaN(v) ? (Number.isNaN(a) ? (Number.isNaN(b) ? (Number.isNaN(c) ? d : c) : b) : a) : v);
        out[y * dstSize + x] = lerp(lerp(pick(a), pick(b), tx), lerp(pick(c), pick(d), tx), ty);
      }
    }
  }
  return out;
}

/** Nearest-neighbor downsample preserving NaN semantics for waterSurface mask preview. */
export function downsampleWaterSurfacePreview(src: Float32Array, srcSize: number, dstSize: number): Float32Array {
  const out = new Float32Array(dstSize * dstSize);
  for (let y = 0; y < dstSize; y++) {
    const sy = Math.min(srcSize - 1, Math.round((y / (dstSize - 1)) * (srcSize - 1)));
    for (let x = 0; x < dstSize; x++) {
      const sx = Math.min(srcSize - 1, Math.round((x / (dstSize - 1)) * (srcSize - 1)));
      out[y * dstSize + x] = src[sy * srcSize + sx];
    }
  }
  return out;
}

/** Downsamples a Uint8Array biome grid with nearest-neighbor preserving exact biome codes. */
export function downsampleByteGrid(src: Uint8Array, srcSize: number, dstSize: number): Uint8Array {
  const out = new Uint8Array(dstSize * dstSize);
  for (let y = 0; y < dstSize; y++) {
    const sy = Math.min(srcSize - 1, Math.round((y / (dstSize - 1)) * (srcSize - 1)));
    for (let x = 0; x < dstSize; x++) {
      const sx = Math.min(srcSize - 1, Math.round((x / (dstSize - 1)) * (srcSize - 1)));
      out[y * dstSize + x] = src[sy * srcSize + sx];
    }
  }
  return out;
}

/** Bilinearly samples a heightfield grid at world (wx, wz) centered at (0,0). */
export function sampleHeightfieldWorld(
  heights: Float32Array,
  gridSize: number,
  sizeM: number,
  wx: number,
  wz: number,
): number {
  const half = sizeM * 0.5;
  const u = clamp((wx + half) / sizeM, 0, 1);
  const v = clamp((wz + half) / sizeM, 0, 1);
  const fx = u * (gridSize - 1);
  const fy = v * (gridSize - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(gridSize - 1, x0 + 1);
  const y1 = Math.min(gridSize - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  return lerp(
    lerp(heights[y0 * gridSize + x0], heights[y0 * gridSize + x1], tx),
    lerp(heights[y1 * gridSize + x0], heights[y1 * gridSize + x1], tx),
    ty,
  );
}
