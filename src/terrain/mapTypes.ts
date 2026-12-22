/**
 * Shared pure types & constants for generated bounded maps, biomes, and preview data.
 * ZERO Three.js or DOM imports.
 */

import type { OsmChunkData } from '../data/types';

export const BIOME_UNKNOWN = 0;
export const BIOME_FOREST = 1;
export const BIOME_GRASS = 2;
export const BIOME_ROCK = 3;
export const BIOME_SOIL = 4;
export const BIOME_SAND = 5;
export const BIOME_WATER = 6;

export type BiomeCode =
  | typeof BIOME_UNKNOWN
  | typeof BIOME_FOREST
  | typeof BIOME_GRASS
  | typeof BIOME_ROCK
  | typeof BIOME_SOIL
  | typeof BIOME_SAND
  | typeof BIOME_WATER;

export const BIOME_FLAT_COLORS: Readonly<Record<BiomeCode, readonly [number, number, number]>> = {
  [BIOME_UNKNOWN]: [110, 108, 96],
  [BIOME_FOREST]: [42, 84, 46],
  [BIOME_GRASS]: [96, 128, 62],
  [BIOME_ROCK]: [122, 118, 112],
  [BIOME_SOIL]: [118, 92, 66],
  [BIOME_SAND]: [192, 174, 124],
  [BIOME_WATER]: [46, 98, 142],
};

export const HEIGHTFIELD_SPACING_M = 4;
export const PREVIEW_GRID_SIZE = 256;
export const MAX_MAP_SIZE_KM = 7;
export const MIN_MAP_SIZE_KM = 1;

export interface MapSliderParams {
  /** Sea level offset in metres above the lowest point of the map (when enabled). */
  seaLevelEnabled: boolean;
  seaLevelOffsetM: number;
  /** Overall terrain height multiplier applied to height above minElev. */
  heightScale: number;
  /** Extra height multiplier affecting only high ground with a smooth transition. */
  mountainHeight: number;
}

export interface MapGenerationParams extends MapSliderParams {
  lat: number;
  lon: number;
  /** Square map side length in km (1..7, default 7). */
  mapSizeKm: number;
}

export interface MapWaterPoly {
  id: number;
  /** Local world coordinates (centered at 0,0, +X east, +Z south) */
  points: Array<{ x: number; z: number }>;
  levelM: number;
  isSea?: boolean;
}

export interface MapRiverPath {
  id: number;
  kind: 'river' | 'stream';
  widthM: number;
  /** Ordered strictly downhill (x, z, waterSurfaceY). */
  points: Array<{ x: number; z: number; y: number }>;
}

/** Compact 256x256 snapshot for instant live 3D preview & slider updates. */
export interface MapPreviewData {
  gridSize: number;
  sizeM: number;
  minElev: number;
  maxElev: number;
  /** Original resampled elevations before sliders (immutable). */
  originalHeights: Float32Array;
  /** Carved bed depth (>= 0) per cell. */
  waterDepth: Float32Array;
  /** Base water surface elevation (NaN where dry). */
  waterSurface: Float32Array;
  /** Biome code per cell (BIOME_*). */
  biomeMask: Uint8Array;
}

/** Full editable 4m heightfield map payload used by both preview (via preview) and gameplay. */
export interface GeneratedMapData {
  params: MapGenerationParams;
  /** Exact square world size in metres (mapSizeKm * 1000). */
  sizeM: number;
  /** Half world extent (world spans [-halfM, +halfM]). */
  halfM: number;
  /** Grid resolution per side (Math.round(sizeM / spacingM) + 1). */
  gridSize: number;
  /** Fixed 4m spacing between samples. */
  spacingM: number;
  minElev: number;
  maxElev: number;
  /** Original resampled heights before sliders (never mutated). */
  originalHeights: Float32Array;
  /** Current heights with sliders + hydrology carved (derived from originalHeights). */
  heights: Float32Array;
  /** Carved bed depth (>= 0) per cell for lakes, rivers, streams, sea. */
  waterDepth: Float32Array;
  /** Base water surface elevation (NaN where dry, flat per lake, downhill per river). */
  waterSurface: Float32Array;
  /** Water surface after sea-level slider (NaN where dry). */
  activeWaterSurface: Float32Array;
  /** Biome code per cell (BIOME_*). */
  biomeMask: Uint8Array;
  /** Flat lake / sea polygons for crisp water plane rendering. */
  lakes: MapWaterPoly[];
  /** Downhill-ordered river/stream ribbons. */
  rivers: MapRiverPath[];
  /** 256x256 snapshot derived from the exact same data for instant preview sliders. */
  preview: MapPreviewData;
  /** Optional raw OSM subset kept for non-baked living features (mist/birds). */
  osmWaterCount: number;
}

export interface SavedMapMeta {
  id: string;
  name: string;
  createdAt: number;
  params: MapGenerationParams;
  sizeM: number;
  gridSize: number;
  spacingM: number;
  minElev: number;
  maxElev: number;
}

export interface MapAreaOsmData {
  water: OsmChunkData['water'];
  woodland: NonNullable<OsmChunkData['woodland']>;
  areas: NonNullable<OsmChunkData['areas']>;
  agricultural: NonNullable<OsmChunkData['agricultural']>;
  coastlines: Array<{ id: number; points: Array<{ lat: number; lon: number }> }>;
  naturalBiomes: Array<{
    id: number;
    kind: 'sand' | 'beach' | 'rock' | 'scree' | 'grass' | 'meadow' | 'soil';
    polygon: Array<{ lat: number; lon: number }>;
    innerPolygons?: Array<Array<{ lat: number; lon: number }>>;
  }>;
}
