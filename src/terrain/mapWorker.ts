/**
 * Web Worker for bounded map generation:
 * - Resamples DEM tiles into a 4m editable heightfield
 * - Runs OSM-first hydrology carving (flat lakes, downhill rivers, sea/coastline)
 * - Builds the biome mask (forest, grass, rock, soil, sand, water) with neighbor fill
 * - Applies non-cumulative height sliders and outputs a 256x256 preview snapshot
 */

import type { DemTile, RgbaImage } from '../data/types';
import { buildBiomeMask } from './biomeMask';
import {
  applyHeightSliders,
  createCenteredOrigin,
  downsampleByteGrid,
  downsampleFloatGrid,
  downsampleWaterSurfacePreview,
  resampleHeightfield,
} from './heightfield';
import { buildHydrology } from './hydrology';
import {
  HEIGHTFIELD_SPACING_M,
  PREVIEW_GRID_SIZE,
  type GeneratedMapData,
  type MapAreaOsmData,
  type MapGenerationParams,
  type MapPreviewData,
} from './mapTypes';

export type MapWorkerRequest = {
  id: number;
  type: 'generate';
  zoom: number;
  params: MapGenerationParams;
  demTiles: Array<{ key: string; tile: DemTile }>;
  imageryTiles: Array<{ key: string; image: RgbaImage }>;
  osm: MapAreaOsmData;
};

export type MapWorkerResponse =
  | { id: number; type: 'progress'; frac: number; stage: string }
  | { id: number; type: 'done'; data: GeneratedMapData }
  | { id: number; type: 'error'; error: string };

const ctx = self as unknown as {
  onmessage: ((ev: MessageEvent<MapWorkerRequest>) => void) | null;
  postMessage: (msg: MapWorkerResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = (ev: MessageEvent<MapWorkerRequest>) => {
  const req = ev.data;
  if (req.type !== 'generate') return;

  try {
    const { id, zoom, params, demTiles, imageryTiles, osm } = req;
    const sizeM = params.mapSizeKm * 1000;
    const halfM = sizeM * 0.5;
    const origin = createCenteredOrigin(params.lat, params.lon, zoom);

    const demMap = new Map<string, DemTile>();
    for (const entry of demTiles) demMap.set(entry.key, entry.tile);
    const imgMap = new Map<string, RgbaImage>();
    for (const entry of imageryTiles) imgMap.set(entry.key, entry.image);

    ctx.postMessage({ id, type: 'progress', frac: 0.05, stage: 'Resampling 4m heightfield...' });
    const resampled = resampleHeightfield(demMap, origin, sizeM, HEIGHTFIELD_SPACING_M, (f) => {
      ctx.postMessage({ id, type: 'progress', frac: 0.05 + f * 0.28, stage: 'Resampling 4m heightfield...' });
    });

    ctx.postMessage({ id, type: 'progress', frac: 0.35, stage: 'Carving lakes, rivers & coastline...' });
    const hydro = buildHydrology(
      resampled.heights,
      resampled.gridSize,
      sizeM,
      HEIGHTFIELD_SPACING_M,
      origin,
      osm,
      (f) => {
        ctx.postMessage({ id, type: 'progress', frac: 0.35 + f * 0.28, stage: 'Carving lakes, rivers & coastline...' });
      },
    );

    ctx.postMessage({ id, type: 'progress', frac: 0.65, stage: 'Building biome mask...' });
    const biomeMask = buildBiomeMask(
      imgMap,
      resampled.heights,
      hydro.waterMask,
      resampled.gridSize,
      sizeM,
      HEIGHTFIELD_SPACING_M,
      resampled.minElev,
      resampled.maxElev,
      origin,
      osm,
      (f) => {
        ctx.postMessage({ id, type: 'progress', frac: 0.65 + f * 0.25, stage: 'Building biome mask...' });
      },
    );

    ctx.postMessage({ id, type: 'progress', frac: 0.92, stage: 'Applying terrain sliders & preview...' });
    const heights = new Float32Array(resampled.heights.length);
    const activeWaterSurface = new Float32Array(hydro.waterSurface.length);
    applyHeightSliders(
      resampled.heights,
      hydro.waterDepth,
      hydro.waterSurface,
      resampled.minElev,
      resampled.maxElev,
      params,
      heights,
      activeWaterSurface,
    );

    const preview: MapPreviewData = {
      gridSize: PREVIEW_GRID_SIZE,
      sizeM,
      minElev: resampled.minElev,
      maxElev: resampled.maxElev,
      originalHeights: downsampleFloatGrid(resampled.heights, resampled.gridSize, PREVIEW_GRID_SIZE),
      waterDepth: downsampleFloatGrid(hydro.waterDepth, resampled.gridSize, PREVIEW_GRID_SIZE),
      waterSurface: downsampleWaterSurfacePreview(hydro.waterSurface, resampled.gridSize, PREVIEW_GRID_SIZE),
      biomeMask: downsampleByteGrid(biomeMask, resampled.gridSize, PREVIEW_GRID_SIZE),
    };

    const data: GeneratedMapData = {
      params,
      sizeM,
      halfM,
      gridSize: resampled.gridSize,
      spacingM: HEIGHTFIELD_SPACING_M,
      minElev: resampled.minElev,
      maxElev: resampled.maxElev,
      originalHeights: resampled.heights,
      heights,
      waterDepth: hydro.waterDepth,
      waterSurface: hydro.waterSurface,
      activeWaterSurface,
      biomeMask,
      lakes: hydro.lakes,
      rivers: hydro.rivers,
      preview,
      osmWaterCount: osm.water.length,
    };

    ctx.postMessage({ id, type: 'done', data }, [
      data.originalHeights.buffer,
      data.heights.buffer,
      data.waterDepth.buffer,
      data.waterSurface.buffer,
      data.activeWaterSurface.buffer,
      data.biomeMask.buffer,
      preview.originalHeights.buffer,
      preview.waterDepth.buffer,
      preview.waterSurface.buffer,
      preview.biomeMask.buffer,
    ]);
  } catch (err) {
    ctx.postMessage({
      id: req.id,
      type: 'error',
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
