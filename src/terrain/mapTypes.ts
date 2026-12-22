/**
 * Shared pure types & constants for heightmap-only bounded maps, automatic hydrology,
 * user water edits (rivers, fill-lakes, drawn ponds/lakes), biome/colour templates,
 * beaches & banks, and live preview data.
 * ZERO Three.js or DOM imports.
 */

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

export const BANK_NONE = 0;
export const BANK_GRAVEL = 1;
export const BANK_SAND = 2;
export const BANK_MUD = 3;
export const BANK_ROCK = 4;
export const BANK_REEDS = 5;

export type BankCode =
  | typeof BANK_NONE
  | typeof BANK_GRAVEL
  | typeof BANK_SAND
  | typeof BANK_MUD
  | typeof BANK_ROCK
  | typeof BANK_REEDS;

export const BIOME_FLAT_COLORS: Readonly<Record<BiomeCode, readonly [number, number, number]>> = {
  [BIOME_UNKNOWN]: [110, 108, 96],
  [BIOME_FOREST]: [42, 84, 46],
  [BIOME_GRASS]: [96, 128, 62],
  [BIOME_ROCK]: [122, 118, 112],
  [BIOME_SOIL]: [118, 92, 66],
  [BIOME_SAND]: [192, 174, 124],
  [BIOME_WATER]: [46, 98, 142],
};

export const BANK_FLAT_COLORS: Readonly<Record<BankCode, readonly [number, number, number]>> = {
  [BANK_NONE]: [0, 0, 0],
  [BANK_GRAVEL]: [136, 132, 124],
  [BANK_SAND]: [206, 188, 132],
  [BANK_MUD]: [98, 82, 60],
  [BANK_ROCK]: [96, 94, 92],
  [BANK_REEDS]: [112, 126, 68],
};

export const HEIGHTFIELD_SPACING_M = 4;
export const PREVIEW_GRID_SIZE = 256;
export const COLOR_TEMPLATE_SIZE = 256;
export const COARSE_AREA_SIZE_M = 35000;
export const COARSE_DEM_ZOOM = 10;
export const ANALYSIS_GRID_SIZE = 192;
export const MAX_MAP_SIZE_KM = 7;
export const MIN_MAP_SIZE_KM = 1;
export const MAP_DATA_VERSION = 5;

export type RiverClass = 'stream' | 'river' | 'main';

export interface RiverClassOverride {
  riverClass?: RiverClass;
  widthM?: number;
  depthM?: number;
  deleted?: boolean;
}

export interface MapSliderParams {
  seaLevelEnabled: boolean;
  seaLevelOffsetM: number;
  heightScale: number;
  mountainHeight: number;
  riverDensity: number;
  riverWidth: number;
  mainRiverWidthM: number;
  matchRealWidth: boolean;
  riverDepth: number;
  erosionStrength: number;
  meandering: number;
  beachWidth: number;
}

export const DEFAULT_MAP_SLIDERS: MapSliderParams = {
  seaLevelEnabled: false,
  seaLevelOffsetM: 12,
  heightScale: 1.0,
  mountainHeight: 1.0,
  riverDensity: 1.0,
  riverWidth: 1.0,
  mainRiverWidthM: 400,
  matchRealWidth: true,
  riverDepth: 1.0,
  erosionStrength: 1.0,
  meandering: 1.0,
  beachWidth: 1.0,
};

export interface MapGenerationParams extends MapSliderParams {
  lat: number;
  lon: number;
  mapSizeKm: number;
}

export interface Vec2 {
  x: number;
  z: number;
}

export interface RiverPathPoint {
  x: number;
  z: number;
  y: number;
  widthM: number;
  depthM: number;
  speed: number;
  slope: number;
  /** Signed turning curvature (1/m): positive = left turn, negative = right turn. */
  curvature?: number;
}

export interface MapRiverPath {
  id: number;
  points: RiverPathPoint[];
  riverClass?: RiverClass;
  /** Width measured from satellite imagery water detection (metres), if found. */
  detectedWidthM?: number;
  /** True when created by the user River tool or as a Fill-Lake outflow. */
  isUser?: boolean;
  editId?: string;
}

// ---------------- User Water Edits ----------------

export interface UserRiverEdit {
  id: string;
  type: 'river';
  /** Ordered control points in world coords (start, optional waypoints, end). May lie outside map border. */
  waypoints: Vec2[];
  riverClass?: RiverClass;
  widthM: number;
  depthM: number;
}

export interface UserFillLakeEdit {
  id: string;
  type: 'fillLake';
  /** Clicked seed point inside a valley/lowland. */
  seed: Vec2;
  /** Target flat water level in unscaled/base elevation metres (UI displays current scaled level too). */
  waterLevelM: number;
}

export interface UserPondEdit {
  id: string;
  type: 'pond';
  mode: 'circle' | 'polygon';
  center: Vec2;
  radiusM: number;
  /** Used when mode === 'polygon'. */
  outline: Vec2[];
  depthM: number;
}

export type UserWaterEdit = UserRiverEdit | UserFillLakeEdit | UserPondEdit;

export interface UserEditMeta {
  id: string;
  type: UserWaterEdit['type'];
  swappedEnds?: boolean;
  cutsRidge?: boolean;
  ridgeCutM?: number;
  maxCutM?: number;
  overflowPoint?: Vec2;
  waterLevelM?: number;
  floodedCells?: number;
  mergedWithAuto?: boolean;
}

export interface ComputedLakeMesh {
  editId: string;
  type: 'fillLake' | 'pond';
  levelM: number;
  /** Flat world polygon outline for crisp rendering in 2D and 3D. */
  outline: Vec2[];
  /** Compact binary grid mask for flooded basin lakes (covers inner map or coarse patch). */
  maskBounds?: { minX: number; minZ: number; sizeM: number; gridSize: number };
  mask?: Uint8Array;
  overflowPoint?: Vec2;
}

export interface CoarseReliefData {
  size: number;
  spanM: number;
  minElev: number;
  maxElev: number;
  heights: Float32Array;
}

/** Compact 256x256 snapshot for instant (<300ms) live 2D & 3D preview updates. */
export interface MapPreviewData {
  gridSize: number;
  sizeM: number;
  minElev: number;
  maxElev: number;
  heights: Float32Array;
  waterSurface: Float32Array;
  /** Unified signed distance field in metres (<0 water, 0 shore, >0 land). */
  waterSdf: Float32Array;
  /** Unified water level field extended smoothly across shore boundaries for clean meshing. */
  waterSdfLevel: Float32Array;
  biomeMask: Uint8Array;
  bankMask: Uint8Array;
  bankWeight: Float32Array;
  colorTintRgb: Uint8Array;
  rivers: MapRiverPath[];
  lakes: ComputedLakeMesh[];
  editMetas: UserEditMeta[];
  seaLevelY: number | null;
}

export interface WaterTileMeta {
  cellSizeM: number;
  tileCells: number;
  tilesPerSide: number;
  sizeM: number;
  halfM: number;
}

/** Sparse 4m-resolution water tile storing exact analytic river SDF + lake/sea SDF. */
export interface WaterTile {
  tx: number;
  tz: number;
  minX: number;
  minZ: number;
  sizeM: number;
  gridSize: number; // tileCells + 1 (shared edges across adjacent tiles)
  sdf: Float32Array;
  level: Float32Array;
}

/** Full editable 4m heightfield map payload used by both preview and gameplay. */
export interface GeneratedMapData {
  version?: number;
  params: MapGenerationParams;
  sizeM: number;
  halfM: number;
  gridSize: number;
  spacingM: number;
  minElev: number;
  maxElev: number;
  originalHeights: Float32Array;
  heights: Float32Array;
  waterDepth: Float32Array;
  activeWaterSurface: Float32Array;
  /** Unified signed distance field in metres (waterSdfSize x waterSdfSize, preview/fallback grid). */
  waterSdfSize: number;
  waterSdf: Float32Array;
  waterSdfLevel: Float32Array;
  /** Sparse 4m water tiles containing water (low memory, exact creek geometry). */
  waterTileMeta?: WaterTileMeta;
  waterTiles?: WaterTile[];
  biomeMask: Uint8Array;
  bankMask: Uint8Array;
  bankWeight: Uint8Array;
  colorTintSize: number;
  colorTintRgb: Uint8Array;
  rivers: MapRiverPath[];
  lakes: ComputedLakeMesh[];
  waterEdits: UserWaterEdit[];
  riverOverrides?: Record<number, RiverClassOverride>;
  preview: MapPreviewData;
}

export interface SavedMapMeta {
  version?: number;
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
