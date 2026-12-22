/**
 * Downloads ONLY height maps (AWS Terrarium) and satellite imagery (strictly as a
 * colour/ground-type template — never displayed). ZERO OSM / Overpass calls.
 * - Fine DEM tiles covering the inner square (1-7 km, zoom 13)
 * - Coarse DEM tiles covering ~35x35 km centered on the map (zoom 10) for upstream flow
 * - Satellite imagery tiles covering the inner square
 */

import { tileKey } from '../core/geo';
import { tilesCoveringSquare } from '../terrain/heightfield';
import { COARSE_AREA_SIZE_M, COARSE_DEM_ZOOM } from '../terrain/mapTypes';
import { createFallbackDemTile, fetchDemTile } from './elevation';
import { createBrowserImageDecoder, createFallbackImageryTile, fetchImageryTile } from './imagery';
import type { DemTile, RgbaImage } from './types';

export interface DownloadedAreaData {
  zoom: number;
  coarseZoom: number;
  coarseSpanM: number;
  demTiles: Array<{ key: string; tile: DemTile }>;
  coarseDemTiles: Array<{ key: string; tile: DemTile }>;
  imageryTiles: Array<{ key: string; image: RgbaImage }>;
  usedFallbackDem: boolean;
}

export async function downloadSquareArea(
  lat: number,
  lon: number,
  mapSizeKm: number,
  zoom: number,
  onProgress: (frac: number, stage: string) => void,
  signal?: AbortSignal,
): Promise<DownloadedAreaData> {
  const sizeM = mapSizeKm * 1000;
  const fineTiles = tilesCoveringSquare(lat, lon, sizeM, zoom);
  const coarseTiles = tilesCoveringSquare(lat, lon, COARSE_AREA_SIZE_M, COARSE_DEM_ZOOM);
  const decoder = createBrowserImageDecoder();

  const demTiles: Array<{ key: string; tile: DemTile }> = [];
  const coarseDemTiles: Array<{ key: string; tile: DemTile }> = [];
  const imageryTiles: Array<{ key: string; image: RgbaImage }> = [];
  let usedFallbackDem = false;

  const totalSteps = coarseTiles.length + fineTiles.length * 2;
  let done = 0;
  const batchSize = 3;

  // 1. Coarse ~35x35 km DEM for upstream basin hydrology
  for (let i = 0; i < coarseTiles.length; i += batchSize) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const slice = coarseTiles.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (tc) => {
        const key = tileKey(tc.z, tc.x, tc.y);
        try {
          const dem = await fetchDemTile(tc, decoder, signal);
          coarseDemTiles.push({ key, tile: dem });
        } catch (err) {
          if (signal?.aborted) throw err;
          usedFallbackDem = true;
          coarseDemTiles.push({ key, tile: createFallbackDemTile(tc, 64, 0) });
        }
        done++;
        onProgress(done / totalSteps, `Downloading basin DEM 35×35km (${coarseDemTiles.length}/${coarseTiles.length})...`);
      }),
    );
  }

  // 2. Fine inner square DEM + imagery template
  for (let i = 0; i < fineTiles.length; i += batchSize) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const slice = fineTiles.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (tc) => {
        const key = tileKey(tc.z, tc.x, tc.y);
        try {
          const dem = await fetchDemTile(tc, decoder, signal);
          demTiles.push({ key, tile: dem });
        } catch (err) {
          if (signal?.aborted) throw err;
          usedFallbackDem = true;
          demTiles.push({ key, tile: createFallbackDemTile(tc, 64, 0) });
        }
        done++;
        onProgress(done / totalSteps, `Downloading elevation (${demTiles.length}/${fineTiles.length})...`);

        try {
          const img = await fetchImageryTile(tc, decoder, signal);
          imageryTiles.push({ key, image: img });
        } catch (err) {
          if (signal?.aborted) throw err;
          imageryTiles.push({ key, image: createFallbackImageryTile(tc, 128) });
        }
        done++;
        onProgress(done / totalSteps, `Downloading colour template (${imageryTiles.length}/${fineTiles.length})...`);
      }),
    );
  }

  onProgress(1.0, 'Height maps downloaded');
  return {
    zoom,
    coarseZoom: COARSE_DEM_ZOOM,
    coarseSpanM: COARSE_AREA_SIZE_M,
    demTiles,
    coarseDemTiles,
    imageryTiles,
    usedFallbackDem,
  };
}
