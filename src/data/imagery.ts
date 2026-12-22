/**
 * Esri World Imagery tile client (note URL order: z/y/x) and CORS-safe browser decoder.
 * Always displays Esri attribution in the HUD.
 * ZERO Three.js imports.
 */

import type { TileCoord } from '../core/geo';
import { hash2D, valueNoise2D } from '../core/noise';
import type { ImageDecoder, RgbaImage } from './types';

export const ESRI_ATTRIBUTION = 'Imagery: Esri, Maxar, Earthstar Geographics, USDA, USGS';

export function esriImageryUrl(z: number, x: number, y: number): string {
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
}

function loadCorsImage(url: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      img.src = '';
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    img.onload = () => {
      cleanup();
      resolve(img);
    };
    img.onerror = () => {
      cleanup();
      reject(new Error(`Failed to load image: ${url}`));
    };
    img.src = url;
  });
}

function extractRgba(source: CanvasImageSource, width: number, height: number): RgbaImage {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not create 2D context for tile decode');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(source, 0, 0, width, height);
  const id = ctx.getImageData(0, 0, width, height);
  return { width: id.width, height: id.height, data: id.data };
}

export function createBrowserImageDecoder(): ImageDecoder {
  return {
    async decodeImage(blob: Blob): Promise<RgbaImage> {
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        try {
          return extractRgba(bmp, bmp.width, bmp.height);
        } finally {
          bmp.close();
        }
      }
      const url = URL.createObjectURL(blob);
      try {
        const img = await loadCorsImage(url);
        return extractRgba(img, img.naturalWidth, img.naturalHeight);
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    async decodeUrl(url: string, signal?: AbortSignal): Promise<RgbaImage> {
      try {
        const res = await fetch(url, { mode: 'cors', signal });
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        const blob = await res.blob();
        return await this.decodeImage(blob);
      } catch (err) {
        if (signal?.aborted) throw err;
        // Fallback to crossOrigin Image element
        const img = await loadCorsImage(url, signal);
        return extractRgba(img, img.naturalWidth, img.naturalHeight);
      }
    },
  };
}

/** Deterministic gritty earthy placeholder imagery when offline or tile blocked. */
export function createFallbackImageryTile(tile: TileCoord, size = 128): RgbaImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const wx = tile.x + x / size;
      const wy = tile.y + y / size;
      const n1 = valueNoise2D(wx * 5, wy * 5, 7001);
      const n2 = hash2D(x, y, 7013) * 0.16;
      const idx = (y * size + x) * 4;
      const isRock = n1 > 0.62;
      const r = isRock ? 92 + n2 * 60 : 48 + n1 * 48 + n2 * 30;
      const g = isRock ? 88 + n2 * 56 : 56 + n1 * 56 + n2 * 30;
      const b = isRock ? 80 + n2 * 50 : 34 + n1 * 30 + n2 * 24;
      data[idx] = Math.min(255, r);
      data[idx + 1] = Math.min(255, g);
      data[idx + 2] = Math.min(255, b);
      data[idx + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

export async function fetchImageryTile(
  tile: TileCoord,
  decoder: ImageDecoder,
  signal?: AbortSignal,
): Promise<RgbaImage> {
  return decoder.decodeUrl(esriImageryUrl(tile.z, tile.x, tile.y), signal);
}

/** Returns child tile coordinates `deltaZoom` levels deeper (e.g. 4x4 at z+2). */
export function childTilesFor(tile: TileCoord, deltaZoom = 2): { gridSize: number; tiles: TileCoord[] } {
  const gridSize = 1 << deltaZoom;
  const z = tile.z + deltaZoom;
  const tiles: TileCoord[] = [];
  for (let dy = 0; dy < gridSize; dy++) {
    for (let dx = 0; dx < gridSize; dx++) {
      tiles.push({ z, x: tile.x * gridSize + dx, y: tile.y * gridSize + dy });
    }
  }
  return { gridSize, tiles };
}

/** Stitches a row-major `gridSize x gridSize` array of equal-sized RGBA tiles into one image. */
export function stitchTileGrid(tiles: ReadonlyArray<RgbaImage>, gridSize: number): RgbaImage {
  if (tiles.length !== gridSize * gridSize || tiles.length === 0) {
    throw new Error(`Expected ${gridSize * gridSize} tiles to stitch, got ${tiles.length}`);
  }
  const tw = tiles[0].width;
  const th = tiles[0].height;
  const outW = tw * gridSize;
  const outH = th * gridSize;
  const out = new Uint8ClampedArray(outW * outH * 4);
  const rowBytes = tw * 4;

  for (let gy = 0; gy < gridSize; gy++) {
    for (let gx = 0; gx < gridSize; gx++) {
      const tile = tiles[gy * gridSize + gx];
      if (tile.width !== tw || tile.height !== th) {
        throw new Error(`Tile size mismatch during stitch: expected ${tw}x${th}, got ${tile.width}x${tile.height}`);
      }
      const dstXOffset = gx * tw * 4;
      const dstYBase = gy * th;
      for (let y = 0; y < th; y++) {
        const srcStart = y * rowBytes;
        const dstStart = (dstYBase + y) * outW * 4 + dstXOffset;
        out.set(tile.data.subarray(srcStart, srcStart + rowBytes), dstStart);
      }
    }
  }

  return { width: outW, height: outH, data: out };
}

