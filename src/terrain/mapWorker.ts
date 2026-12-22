/**
 * Stateful Web Worker for heightmap-only automatic hydrology + interactive water edits:
 * 1. initArea: builds coarse 35x35 km FlowAnalysis, resamples fine 4m heightfield,
 *    filters satellite imagery for biome & colour template, returns initial preview +
 *    CoarseReliefData for the top-down 2D map editor.
 * 2. recomputePreview: fast live preview update (<300ms target) for slider OR water edit changes.
 * 3. materializeFull: applies the EXACT SAME rivers, lakes, and water levels to the full 4m world.
 */

import type { DemTile, RgbaImage } from '../data/types';
import { buildBiomeAndColorTemplate } from './biomeMask';
import { buildFlowAnalysis, buildRiversAndCarve, type FlowAnalysis } from './flowHydrology';
import {
  createCenteredOrigin,
  downsampleByteGrid,
  downsampleFloatGrid,
  resampleHeightfield,
} from './heightfield';
import {
  ANALYSIS_GRID_SIZE,
  HEIGHTFIELD_SPACING_M,
  MAP_DATA_VERSION,
  PREVIEW_GRID_SIZE,
  type CoarseReliefData,
  type ComputedLakeMesh,
  type GeneratedMapData,
  type MapGenerationParams,
  type MapPreviewData,
  type MapRiverPath,
  type MapSliderParams,
  type RiverClassOverride,
  type UserWaterEdit,
} from './mapTypes';
import type { ImageryWaterGrid } from './riverGeometry';

export type MapWorkerRequest =
  | {
      id: number;
      type: 'initArea';
      zoom: number;
      coarseZoom: number;
      coarseSpanM: number;
      params: MapGenerationParams;
      demTiles: Array<{ key: string; tile: DemTile }>;
      coarseDemTiles: Array<{ key: string; tile: DemTile }>;
      imageryTiles: Array<{ key: string; image: RgbaImage }>;
    }
  | {
      id: number;
      type: 'recomputePreview';
      sliders: MapSliderParams;
      waterEdits: UserWaterEdit[];
      riverOverrides?: Record<number, RiverClassOverride>;
    }
  | {
      id: number;
      type: 'materializeFull';
      sliders: MapSliderParams;
      waterEdits: UserWaterEdit[];
      riverOverrides?: Record<number, RiverClassOverride>;
    };

export type MapWorkerResponse =
  | { id: number; type: 'progress'; frac: number; stage: string }
  | {
      id: number;
      type: 'preview';
      preview: MapPreviewData;
      minElev: number;
      maxElev: number;
      coarseRelief?: CoarseReliefData;
    }
  | { id: number; type: 'full'; data: GeneratedMapData }
  | { id: number; type: 'error'; error: string };

interface CachedArea {
  params: MapGenerationParams;
  sizeM: number;
  halfM: number;
  gridSize: number;
  spacingM: number;
  minElev: number;
  maxElev: number;
  originalHeights: Float32Array;
  biomeMask: Uint8Array;
  colorTintSize: number;
  colorTintRgb: Uint8Array;
  imageryWater: ImageryWaterGrid;
  previewOriginalHeights: Float32Array;
  previewBiomeMask: Uint8Array;
  flowAnalysis: FlowAnalysis;
  lastRivers: MapRiverPath[];
  lastLakes: ComputedLakeMesh[];
}

let cached: CachedArea | null = null;

function buildPreview(
  area: CachedArea,
  sliders: MapSliderParams,
  waterEdits: UserWaterEdit[],
  riverOverrides?: Record<number, RiverClassOverride>,
): MapPreviewData {
  const prevSpacingM = area.sizeM / (PREVIEW_GRID_SIZE - 1);
  const res = buildRiversAndCarve(
    area.flowAnalysis,
    area.previewOriginalHeights,
    area.previewBiomeMask,
    PREVIEW_GRID_SIZE,
    area.sizeM,
    prevSpacingM,
    area.minElev,
    area.maxElev,
    sliders,
    undefined,
    undefined,
    waterEdits,
    undefined,
    area.imageryWater,
    riverOverrides,
  );
  area.lastRivers = res.rivers;
  area.lastLakes = res.lakes;

  return {
    gridSize: PREVIEW_GRID_SIZE,
    sizeM: area.sizeM,
    minElev: res.outMin,
    maxElev: res.outMax,
    heights: res.heights,
    waterSurface: res.waterSurface,
    waterSdf: res.waterSdf,
    waterSdfLevel: res.waterSdfLevel,
    biomeMask: area.previewBiomeMask.slice(),
    bankMask: res.bankMask,
    bankWeight: res.bankWeight,
    colorTintRgb: area.colorTintRgb.slice(),
    rivers: res.rivers,
    lakes: res.lakes,
    editMetas: res.editMetas,
    seaLevelY: res.seaLevelY,
  };
}

const ctx = self as unknown as {
  onmessage: ((ev: MessageEvent<MapWorkerRequest>) => void) | null;
  postMessage: (msg: MapWorkerResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = (ev: MessageEvent<MapWorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.type === 'initArea') {
      const { id, zoom, coarseZoom, coarseSpanM, params, demTiles, coarseDemTiles, imageryTiles } = req;
      const sizeM = params.mapSizeKm * 1000;
      const halfM = sizeM * 0.5;
      const origin = createCenteredOrigin(params.lat, params.lon, zoom);
      const coarseOrigin = createCenteredOrigin(params.lat, params.lon, coarseZoom);

      const demMap = new Map<string, DemTile>();
      for (const e of demTiles) demMap.set(e.key, e.tile);
      const coarseMap = new Map<string, DemTile>();
      for (const e of coarseDemTiles) coarseMap.set(e.key, e.tile);
      const imgMap = new Map<string, RgbaImage>();
      for (const e of imageryTiles) imgMap.set(e.key, e.image);

      ctx.postMessage({ id, type: 'progress', frac: 0.05, stage: 'Analyzing 35×35km basin hydrology...' });
      const flowAnalysis = buildFlowAnalysis(coarseMap, coarseOrigin, coarseSpanM, ANALYSIS_GRID_SIZE, (f) => {
        ctx.postMessage({ id, type: 'progress', frac: 0.05 + f * 0.35, stage: 'Analyzing 35×35km basin hydrology...' });
      });

      ctx.postMessage({ id, type: 'progress', frac: 0.42, stage: 'Resampling 4m heightfield...' });
      const resampled = resampleHeightfield(demMap, origin, sizeM, HEIGHTFIELD_SPACING_M, (f) => {
        ctx.postMessage({ id, type: 'progress', frac: 0.42 + f * 0.28, stage: 'Resampling 4m heightfield...' });
      });

      ctx.postMessage({ id, type: 'progress', frac: 0.72, stage: 'Filtering imagery into biome & colour template...' });
      const tpl = buildBiomeAndColorTemplate(
        imgMap,
        resampled.heights,
        resampled.gridSize,
        sizeM,
        resampled.minElev,
        resampled.maxElev,
        origin,
        (f) => {
          ctx.postMessage({ id, type: 'progress', frac: 0.72 + f * 0.18, stage: 'Filtering imagery into biome & colour template...' });
        },
      );

      const previewOriginalHeights = downsampleFloatGrid(resampled.heights, resampled.gridSize, PREVIEW_GRID_SIZE);
      const previewBiomeMask = downsampleByteGrid(tpl.biomeMask, resampled.gridSize, PREVIEW_GRID_SIZE);

      cached = {
        params,
        sizeM,
        halfM,
        gridSize: resampled.gridSize,
        spacingM: HEIGHTFIELD_SPACING_M,
        minElev: resampled.minElev,
        maxElev: resampled.maxElev,
        originalHeights: resampled.heights,
        biomeMask: tpl.biomeMask,
        colorTintSize: tpl.colorTintSize,
        colorTintRgb: tpl.colorTintRgb,
        imageryWater: {
          size: tpl.colorTintSize,
          sizeM,
          mask: tpl.waterDetectMask,
        },
        previewOriginalHeights,
        previewBiomeMask,
        flowAnalysis,
        lastRivers: [],
        lastLakes: [],
      };

      ctx.postMessage({ id, type: 'progress', frac: 0.92, stage: 'Carving rivers, erosion & banks...' });
      const preview = buildPreview(cached, params, []);

      let cMin = Infinity;
      let cMax = -Infinity;
      for (let i = 0; i < flowAnalysis.rawDem.length; i++) {
        const h = flowAnalysis.rawDem[i];
        if (h < cMin) cMin = h;
        if (h > cMax) cMax = h;
      }
      const coarseRelief: CoarseReliefData = {
        size: flowAnalysis.size,
        spanM: flowAnalysis.spanM,
        minElev: Number.isFinite(cMin) ? cMin : 0,
        maxElev: Number.isFinite(cMax) ? cMax : 1,
        heights: flowAnalysis.rawDem.slice(),
      };

      ctx.postMessage(
        { id, type: 'preview', preview, minElev: cached.minElev, maxElev: cached.maxElev, coarseRelief },
        [
          preview.heights.buffer,
          preview.waterSurface.buffer,
          preview.waterSdf.buffer,
          preview.waterSdfLevel.buffer,
          preview.biomeMask.buffer,
          preview.bankMask.buffer,
          preview.bankWeight.buffer,
          preview.colorTintRgb.buffer,
          coarseRelief.heights.buffer,
        ],
      );
      return;
    }

    if (req.type === 'recomputePreview') {
      if (!cached) {
        ctx.postMessage({ id: req.id, type: 'error', error: 'No area loaded in worker' });
        return;
      }
      const preview = buildPreview(cached, req.sliders, req.waterEdits, req.riverOverrides);
      ctx.postMessage(
        { id: req.id, type: 'preview', preview, minElev: cached.minElev, maxElev: cached.maxElev },
        [
          preview.heights.buffer,
          preview.waterSurface.buffer,
          preview.waterSdf.buffer,
          preview.waterSdfLevel.buffer,
          preview.biomeMask.buffer,
          preview.bankMask.buffer,
          preview.bankWeight.buffer,
          preview.colorTintRgb.buffer,
        ],
      );
      return;
    }

    if (req.type === 'materializeFull') {
      if (!cached) {
        ctx.postMessage({ id: req.id, type: 'error', error: 'No area loaded in worker' });
        return;
      }
      const area = cached;
      const sliders = req.sliders;
      const waterEdits = req.waterEdits;

      ctx.postMessage({ id: req.id, type: 'progress', frac: 0.1, stage: 'Computing rivers, lakes & preview...' });
      const preview = buildPreview(area, sliders, waterEdits, req.riverOverrides);

      ctx.postMessage({ id: req.id, type: 'progress', frac: 0.25, stage: 'Carving full 4m terrain, lakes & beaches...' });
      const fullRes = buildRiversAndCarve(
        area.flowAnalysis,
        area.originalHeights,
        area.biomeMask,
        area.gridSize,
        area.sizeM,
        area.spacingM,
        area.minElev,
        area.maxElev,
        sliders,
        area.lastRivers,
        (f) => {
          ctx.postMessage({ id: req.id, type: 'progress', frac: 0.25 + f * 0.72, stage: 'Carving full 4m terrain, lakes & beaches...' });
        },
        waterEdits,
        area.lastLakes,
        area.imageryWater,
        req.riverOverrides,
      );

      const bankWeightU8 = new Uint8Array(fullRes.bankWeight.length);
      for (let i = 0; i < bankWeightU8.length; i++) {
        bankWeightU8[i] = Math.min(255, Math.max(0, Math.round(fullRes.bankWeight[i] * 255)));
      }

      const data: GeneratedMapData = {
        version: MAP_DATA_VERSION,
        params: { ...area.params, ...sliders },
        sizeM: area.sizeM,
        halfM: area.halfM,
        gridSize: area.gridSize,
        spacingM: area.spacingM,
        minElev: area.minElev,
        maxElev: area.maxElev,
        originalHeights: area.originalHeights.slice(),
        heights: fullRes.heights,
        waterDepth: fullRes.waterDepth,
        activeWaterSurface: fullRes.waterSurface,
        waterSdfSize: fullRes.waterSdfSize,
        waterSdf: fullRes.waterSdf,
        waterSdfLevel: fullRes.waterSdfLevel,
        waterTileMeta: fullRes.waterTileMeta,
        waterTiles: fullRes.waterTiles,
        biomeMask: area.biomeMask.slice(),
        bankMask: fullRes.bankMask,
        bankWeight: bankWeightU8,
        colorTintSize: area.colorTintSize,
        colorTintRgb: area.colorTintRgb.slice(),
        rivers: area.lastRivers,
        lakes: area.lastLakes,
        waterEdits,
        riverOverrides: req.riverOverrides,
        preview,
      };

      const transfers: Transferable[] = [
        data.originalHeights.buffer,
        data.heights.buffer,
        data.waterDepth.buffer,
        data.activeWaterSurface.buffer,
        data.waterSdf.buffer,
        data.waterSdfLevel.buffer,
        data.biomeMask.buffer,
        data.bankMask.buffer,
        data.bankWeight.buffer,
        data.colorTintRgb.buffer,
        preview.heights.buffer,
        preview.waterSurface.buffer,
        preview.waterSdf.buffer,
        preview.waterSdfLevel.buffer,
        preview.biomeMask.buffer,
        preview.bankMask.buffer,
        preview.bankWeight.buffer,
        preview.colorTintRgb.buffer,
      ];
      if (data.waterTiles) {
        for (const t of data.waterTiles) {
          transfers.push(t.sdf.buffer, t.level.buffer);
        }
      }
      ctx.postMessage({ id: req.id, type: 'full', data }, transfers);
    }
  } catch (err) {
    ctx.postMessage({
      id: req.id,
      type: 'error',
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
