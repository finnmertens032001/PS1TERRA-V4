/**
 * Pure biome, temperature/moisture, forest-type, edge-to-core distance transform,
 * and safe player spawn helpers. ZERO Three.js or DOM imports.
 */

import { clamp, lerp } from '../core/math';
import { fbm2D } from '../core/noise';
import {
  BANK_GRAVEL,
  BANK_MUD,
  BANK_REEDS,
  BANK_SAND,
  BIOME_FOREST,
  BIOME_GRASS,
  BIOME_ROCK,
  BIOME_SAND,
  BIOME_SOIL,
  BIOME_WATER,
  type BankCode,
  type BiomeCode,
} from '../terrain/mapTypes';

export const FOREST_TYPE_NONE = 0;
export const FOREST_TYPE_BOREAL = 1;
export const FOREST_TYPE_PINE_HEATH = 2;
export const FOREST_TYPE_MIXED = 3;
export const FOREST_TYPE_BROADLEAF = 4;
export const FOREST_TYPE_ALPINE = 5;
export const FOREST_TYPE_RIPARIAN = 6;
export const FOREST_TYPE_SUNNY_GLADE = 7;
export const FOREST_TYPE_REDWOOD_BASIN = 8;

export type ForestTypeCode =
  | typeof FOREST_TYPE_NONE
  | typeof FOREST_TYPE_BOREAL
  | typeof FOREST_TYPE_PINE_HEATH
  | typeof FOREST_TYPE_MIXED
  | typeof FOREST_TYPE_BROADLEAF
  | typeof FOREST_TYPE_ALPINE
  | typeof FOREST_TYPE_RIPARIAN
  | typeof FOREST_TYPE_SUNNY_GLADE
  | typeof FOREST_TYPE_REDWOOD_BASIN;

export interface ForestTypeMeta {
  code: ForestTypeCode;
  label: string;
  /** RGB for mid-density Biome View */
  rgb: readonly [number, number, number];
  /** RGB for sparse outer edge */
  edgeRgb: readonly [number, number, number];
  /** RGB for dense interior core */
  coreRgb: readonly [number, number, number];
}

export const FOREST_TYPE_META: Record<ForestTypeCode, ForestTypeMeta> = {
  [FOREST_TYPE_NONE]: {
    code: FOREST_TYPE_NONE,
    label: 'Open Ground',
    rgb: [130, 146, 92],
    edgeRgb: [130, 146, 92],
    coreRgb: [130, 146, 92],
  },
  [FOREST_TYPE_BOREAL]: {
    code: FOREST_TYPE_BOREAL,
    label: 'Boreal Taiga',
    rgb: [46, 84, 58],
    edgeRgb: [94, 128, 86],
    coreRgb: [22, 52, 34],
  },
  [FOREST_TYPE_PINE_HEATH]: {
    code: FOREST_TYPE_PINE_HEATH,
    label: 'Dry Pine Heath',
    rgb: [76, 102, 56],
    edgeRgb: [122, 138, 82],
    coreRgb: [46, 70, 34],
  },
  [FOREST_TYPE_MIXED]: {
    code: FOREST_TYPE_MIXED,
    label: 'Mixed Woods',
    rgb: [64, 106, 52],
    edgeRgb: [112, 144, 82],
    coreRgb: [34, 68, 28],
  },
  [FOREST_TYPE_BROADLEAF]: {
    code: FOREST_TYPE_BROADLEAF,
    label: 'Broadleaf Forest',
    rgb: [96, 118, 46],
    edgeRgb: [142, 152, 82],
    coreRgb: [58, 76, 24],
  },
  [FOREST_TYPE_ALPINE]: {
    code: FOREST_TYPE_ALPINE,
    label: 'Alpine Krummholz',
    rgb: [72, 104, 88],
    edgeRgb: [112, 134, 114],
    coreRgb: [44, 72, 60],
  },
  [FOREST_TYPE_RIPARIAN]: {
    code: FOREST_TYPE_RIPARIAN,
    label: 'Riparian Fringe',
    rgb: [88, 126, 76],
    edgeRgb: [124, 150, 100],
    coreRgb: [58, 92, 50],
  },
  [FOREST_TYPE_SUNNY_GLADE]: {
    code: FOREST_TYPE_SUNNY_GLADE,
    label: 'Sunny Glade',
    rgb: [198, 212, 86],
    edgeRgb: [148, 174, 72],
    coreRgb: [224, 228, 108],
  },
  [FOREST_TYPE_REDWOOD_BASIN]: {
    code: FOREST_TYPE_REDWOOD_BASIN,
    label: 'Ancient Redwood Basin',
    rgb: [132, 68, 38],
    edgeRgb: [96, 82, 46],
    coreRgb: [92, 42, 24],
  },
};

export interface BiomeLegendItem {
  label: string;
  rgb: readonly [number, number, number];
}

export const BIOME_VIEW_LEGEND: readonly BiomeLegendItem[] = [
  { label: 'Water', rgb: [44, 98, 156] },
  { label: 'Beach / Shore', rgb: [198, 178, 126] },
  { label: 'Reeds / Mud', rgb: [118, 128, 74] },
  { label: 'Meadow / Clearing', rgb: [132, 154, 82] },
  { label: 'Sunny Glade (Rare)', rgb: FOREST_TYPE_META[FOREST_TYPE_SUNNY_GLADE].rgb },
  { label: 'Redwood Basin (Rare)', rgb: FOREST_TYPE_META[FOREST_TYPE_REDWOOD_BASIN].rgb },
  { label: 'Riparian Fringe', rgb: FOREST_TYPE_META[FOREST_TYPE_RIPARIAN].rgb },
  { label: 'Broadleaf', rgb: FOREST_TYPE_META[FOREST_TYPE_BROADLEAF].rgb },
  { label: 'Mixed Woods', rgb: FOREST_TYPE_META[FOREST_TYPE_MIXED].rgb },
  { label: 'Pine Heath', rgb: FOREST_TYPE_META[FOREST_TYPE_PINE_HEATH].rgb },
  { label: 'Boreal Taiga', rgb: FOREST_TYPE_META[FOREST_TYPE_BOREAL].rgb },
  { label: 'Alpine Pine', rgb: FOREST_TYPE_META[FOREST_TYPE_ALPINE].rgb },
  { label: 'Rock / Scree', rgb: [134, 130, 124] },
  { label: 'Sand / Dry Ground', rgb: [204, 188, 138] },
];

/**
 * Smooth edge-to-core multiplier for forest canopy density.
 * Outer forest edge sits sparse (~0.16) so players can weave through openings,
 * deepening smoothly toward full density (1.0) well inside the stand.
 */
export function computeEdgeDensityFactor(distToEdgeM: number, fullCoreDistM = 68): number {
  if (distToEdgeM <= 0) return 0;
  const t = clamp(distToEdgeM / Math.max(8, fullCoreDistM), 0, 1);
  // Smoothstep blend + gentle sparse floor so immediate edge cells still spawn scattered trees
  const s = t * t * (3 - 2 * t);
  return lerp(0.16, 1.0, s);
}

/**
 * Two-pass chamfer distance transform on a square grid.
 * Returns distance in meters from each forest cell (mask[i] > 0) to the nearest non-forest cell.
 * O(N^2), ~1 ms for 128x128 in V8.
 */
export function computeForestEdgeDistanceM(
  isForest: Uint8Array,
  size: number,
  cellM: number,
): Float32Array {
  const total = size * size;
  const dist = new Float32Array(total);
  const INF = 1e6;
  const ortho = cellM;
  const diag = cellM * 1.41421356;

  // Treat map borders as slightly open forest edge only when non-forest is adjacent;
  // interior non-forest cells start at 0 distance.
  for (let i = 0; i < total; i++) {
    dist[i] = isForest[i] > 0 ? INF : 0;
  }

  // Forward pass (top-left -> bottom-right)
  for (let z = 0; z < size; z++) {
    const row = z * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x > 0) {
        const c = dist[i - 1] + ortho;
        if (c < d) d = c;
      }
      if (z > 0) {
        const c = dist[i - size] + ortho;
        if (c < d) d = c;
        if (x > 0) {
          const cd = dist[i - size - 1] + diag;
          if (cd < d) d = cd;
        }
        if (x + 1 < size) {
          const cd = dist[i - size + 1] + diag;
          if (cd < d) d = cd;
        }
      }
      dist[i] = d;
    }
  }

  // Backward pass (bottom-right -> top-left)
  for (let z = size - 1; z >= 0; z--) {
    const row = z * size;
    for (let x = size - 1; x >= 0; x--) {
      const i = row + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x + 1 < size) {
        const c = dist[i + 1] + ortho;
        if (c < d) d = c;
      }
      if (z + 1 < size) {
        const c = dist[i + size] + ortho;
        if (c < d) d = c;
        if (x + 1 < size) {
          const cd = dist[i + size + 1] + diag;
          if (cd < d) d = cd;
        }
        if (x > 0) {
          const cd = dist[i + size - 1] + diag;
          if (cd < d) d = cd;
        }
      }
      dist[i] = d;
    }
  }

  // Clamp maps that are 100% forest with no clearing cells so they don't stay at INF
  const maxReasonable = size * cellM * 0.5;
  for (let i = 0; i < total; i++) {
    if (dist[i] > maxReasonable) dist[i] = maxReasonable;
  }
  return dist;
}

export interface ClimateEstimateInput {
  absLat: number; // 0..90 degrees
  altRatio: number; // elev / treeLineM
  northFacing?: number; // -1..1 (1 = shaded pole-facing)
  waterDistM?: number; // meters to nearest water
  valley?: number; // -0.5..1.0 concavity
  slopeDeg?: number;
  noise?: number; // 0..1 regional variation
}

export interface ClimateEstimate {
  /** 0 = freezing cold, 1 = warm temperate/subtropical */
  tempNorm: number;
  /** 0 = arid/dry ridge, 1 = wet/riparian valley */
  moistureNorm: number;
}

export function estimateTemperatureAndMoisture(input: ClimateEstimateInput): ClimateEstimate {
  const latCool = clamp((input.absLat - 18) / 52, 0, 1);
  const altCool = clamp(input.altRatio * 0.85, 0, 1);
  const shadeCool = clamp((input.northFacing ?? 0) * 0.14, -0.1, 0.14);
  const n = input.noise ?? 0.5;
  const tempNorm = clamp(1.0 - latCool * 0.58 - altCool * 0.62 - shadeCool + (n - 0.5) * 0.14, 0, 1);

  const wDist = input.waterDistM ?? 999;
  const waterWet = wDist < 90 ? clamp(1 - wDist / 90, 0, 1) * 0.55 : 0;
  const valleyWet = clamp((input.valley ?? 0) * 0.25, -0.12, 0.25);
  const slopeDry = clamp(Math.max(0, (input.slopeDeg ?? 0) - 14) / 30, 0, 0.35);
  const moistureNorm = clamp(0.42 + waterWet + valleyWet - slopeDry + (n - 0.5) * 0.26, 0, 1);

  return { tempNorm, moistureNorm };
}

const TREELINE_CURVE: ReadonlyArray<readonly [number, number]> = [
  [0, 3900],
  [24, 3750],
  [35, 3400],
  [38, 3150],
  [42, 2550],
  [46.6, 1920],
  [55, 1300],
  [65, 800],
  [75, 350],
  [90, 150],
];

/**
 * Estimates real alpine timberline elevation (m) from latitude.
 * Keeps Sierra Nevada (~37.7°N) around ~3170 m while preserving ~1920 m in the Carpathians (~46.6°N).
 */
export function estimateTreeLineM(latDeg: number): number {
  const absLat = clamp(Math.abs(latDeg), 0, 90);
  for (let i = 1; i < TREELINE_CURVE.length; i++) {
    const [lat0, el0] = TREELINE_CURVE[i - 1];
    const [lat1, el1] = TREELINE_CURVE[i];
    if (absLat <= lat1) {
      const t = (absLat - lat0) / Math.max(1e-4, lat1 - lat0);
      return Math.round(lerp(el0, el1, t));
    }
  }
  return 150;
}

export interface ClassifyForestInput {
  tempNorm: number;
  moistureNorm: number;
  altRatio: number;
  waterDistM?: number;
  noise: number;
  bankType?: BankCode;
}

export function classifyForestType(input: ClassifyForestInput): ForestTypeCode {
  const { tempNorm, moistureNorm, altRatio, noise, bankType } = input;
  const wDist = input.waterDistM ?? 999;

  if (altRatio >= 0.82) return FOREST_TYPE_ALPINE;
  // Close to rivers/lakes (outside water margin) favors riparian willow/alder fringe
  if (wDist <= 22 && altRatio < 0.72 && (bankType === BANK_MUD || bankType === BANK_REEDS || moistureNorm > 0.56)) {
    return FOREST_TYPE_RIPARIAN;
  }
  if (altRatio >= 0.60 || tempNorm < 0.32) {
    return FOREST_TYPE_BOREAL;
  }
  if (moistureNorm < 0.34 && tempNorm >= 0.32) {
    return FOREST_TYPE_PINE_HEATH;
  }
  if (tempNorm >= 0.52 && moistureNorm >= 0.44 && noise > 0.38) {
    return FOREST_TYPE_BROADLEAF;
  }
  return FOREST_TYPE_MIXED;
}

/**
 * Computes the Biome View RGB color for a single cell (shared between 2D editor and 3D preview).
 */
export function getBiomeViewColor(
  biome: BiomeCode,
  bank: BankCode,
  bankWeight01: number,
  forestType: ForestTypeCode,
  edgeFactor01: number,
  isWater: boolean,
): readonly [number, number, number] {
  if (isWater || biome === BIOME_WATER) {
    return [44, 98, 156];
  }
  if (bankWeight01 > 0.42) {
    if (bank === BANK_SAND) return [202, 182, 128];
    if (bank === BANK_GRAVEL) return [152, 148, 138];
    if (bank === BANK_MUD) return [104, 92, 70];
    if (bank === BANK_REEDS) return [114, 132, 68];
  }
  if (biome === BIOME_SAND) return [204, 188, 138];
  if (biome === BIOME_ROCK) {
    if (forestType !== FOREST_TYPE_NONE) {
      const meta = FOREST_TYPE_META[forestType] ?? FOREST_TYPE_META[FOREST_TYPE_PINE_HEATH];
      const t = clamp(edgeFactor01, 0, 0.75);
      return [
        Math.round(lerp(134, meta.edgeRgb[0], t * 0.85)),
        Math.round(lerp(130, meta.edgeRgb[1], t * 0.85)),
        Math.round(lerp(124, meta.edgeRgb[2], t * 0.85)),
      ];
    }
    return [134, 130, 124];
  }
  if (biome === BIOME_SOIL) return [142, 118, 86];
  if (biome === BIOME_FOREST) {
    const meta = FOREST_TYPE_META[forestType] ?? FOREST_TYPE_META[FOREST_TYPE_MIXED];
    // Blend from sparse outer edge RGB -> deep dense core RGB so players read forest density at a glance
    const t = clamp(edgeFactor01, 0, 1);
    if (t < 0.5) {
      const k = t * 2;
      return [
        Math.round(lerp(meta.edgeRgb[0], meta.rgb[0], k)),
        Math.round(lerp(meta.edgeRgb[1], meta.rgb[1], k)),
        Math.round(lerp(meta.edgeRgb[2], meta.rgb[2], k)),
      ];
    }
    const k = (t - 0.5) * 2;
    return [
      Math.round(lerp(meta.rgb[0], meta.coreRgb[0], k)),
      Math.round(lerp(meta.rgb[1], meta.coreRgb[1], k)),
      Math.round(lerp(meta.rgb[2], meta.coreRgb[2], k)),
    ];
  }
  if (biome === BIOME_GRASS) {
    if (forestType === FOREST_TYPE_SUNNY_GLADE) {
      return FOREST_TYPE_META[FOREST_TYPE_SUNNY_GLADE].rgb;
    }
    return [132, 154, 82];
  }
  return [130, 146, 92];
}

export interface PreviewEcologyResult {
  size: number;
  forestTypes: Uint8Array;
  edgeFactor: Uint8Array; // 0..255
}

/**
 * Lightweight preview ecology pass computed directly from MapPreviewData / GeneratedMapData
 * so the Map Generator Biome View matches gameplay forest types and edge-to-core density 1:1.
 */
export function computeMapEcology(opts: {
  heights: Float32Array;
  gridSize: number;
  sizeM: number;
  biomeMask: Uint8Array;
  bankMask: Uint8Array;
  bankWeight: Uint8Array;
  activeWaterSurface?: Float32Array;
  waterSdf?: Float32Array;
  waterSdfSize?: number;
  lat: number;
  treeLineM: number;
  outSize?: number;
}): PreviewEcologyResult {
  const { heights, gridSize, sizeM, biomeMask, bankMask, bankWeight, activeWaterSurface, lat, treeLineM } = opts;
  const n = opts.outSize ?? Math.min(128, gridSize);
  const total = n * n;
  const cellM = sizeM / Math.max(1, n - 1);
  const isForest = new Uint8Array(total);
  const elevArr = new Float32Array(total);
  const bankArr = new Uint8Array(total);
  const waterDistArr = new Float32Array(total);
  const absLat = Math.abs(lat);
  const half = sizeM * 0.5;

  const slopeArr = new Float32Array(total);
  const northArr = new Float32Array(total);

  for (let z = 0; z < n; z++) {
    const sz = Math.min(gridSize - 1, Math.round((z / Math.max(1, n - 1)) * (gridSize - 1)));
    const rowS = sz * gridSize;
    for (let x = 0; x < n; x++) {
      const sx = Math.min(gridSize - 1, Math.round((x / Math.max(1, n - 1)) * (gridSize - 1)));
      const si = rowS + sx;
      const i = z * n + x;
      const b = biomeMask[si];
      const wSurf = activeWaterSurface ? activeWaterSurface[si] : NaN;
      const isWater = b === BIOME_WATER || !Number.isNaN(wSurf);
      elevArr[i] = heights[si];
      bankArr[i] = bankMask[si];
      waterDistArr[i] = isWater ? 0 : bankWeight[si] > 100 ? 6 : 999;
    }
  }

  for (let z = 0; z < n; z++) {
    const pzN = Math.max(0, z - 1);
    const pzS = Math.min(n - 1, z + 1);
    const dyM = Math.max(1, (pzS - pzN) * cellM);
    const sz = Math.min(gridSize - 1, Math.round((z / Math.max(1, n - 1)) * (gridSize - 1)));
    const rowS = sz * gridSize;
    for (let x = 0; x < n; x++) {
      const i = z * n + x;
      const sx = Math.min(gridSize - 1, Math.round((x / Math.max(1, n - 1)) * (gridSize - 1)));
      const si = rowS + sx;
      const b = biomeMask[si];
      const pxW = Math.max(0, x - 1);
      const pxE = Math.min(n - 1, x + 1);
      const dxM = Math.max(1, (pxE - pxW) * cellM);
      const dhdx = (elevArr[z * n + pxE] - elevArr[z * n + pxW]) / dxM;
      const dhdz = (elevArr[pzS * n + x] - elevArr[pzN * n + x]) / dyM;
      const gradMag = Math.hypot(dhdx, dhdz);
      const slopeDeg = (Math.atan(gradMag) * 180) / Math.PI;
      slopeArr[i] = slopeDeg;
      northArr[i] = gradMag > 0.08 ? clamp(dhdz / Math.max(0.08, gradMag), -1, 1) : 0;

      if (
        b === BIOME_FOREST &&
        waterDistArr[i] > 0 &&
        bankWeight[si] <= 90 &&
        elevArr[i] < treeLineM &&
        slopeDeg < 32
      ) {
        isForest[i] = 1;
      }
    }
  }

  // Compute approximate distance to nearest water cell in meters (cheap chamfer over isWater)
  const wDist = new Float32Array(total);
  const INF = 1e6;
  const diag = cellM * 1.41421356;
  for (let i = 0; i < total; i++) {
    wDist[i] = waterDistArr[i] === 0 ? 0 : INF;
  }
  for (let z = 0; z < n; z++) {
    const row = z * n;
    for (let x = 0; x < n; x++) {
      const i = row + x;
      let d = wDist[i];
      if (d === 0) continue;
      if (x > 0 && wDist[i - 1] + cellM < d) d = wDist[i - 1] + cellM;
      if (z > 0) {
        if (wDist[i - n] + cellM < d) d = wDist[i - n] + cellM;
        if (x > 0 && wDist[i - n - 1] + diag < d) d = wDist[i - n - 1] + diag;
        if (x + 1 < n && wDist[i - n + 1] + diag < d) d = wDist[i - n + 1] + diag;
      }
      wDist[i] = d;
    }
  }
  for (let z = n - 1; z >= 0; z--) {
    const row = z * n;
    for (let x = n - 1; x >= 0; x--) {
      const i = row + x;
      let d = wDist[i];
      if (d === 0) continue;
      if (x + 1 < n && wDist[i + 1] + cellM < d) d = wDist[i + 1] + cellM;
      if (z + 1 < n) {
        if (wDist[i + n] + cellM < d) d = wDist[i + n] + cellM;
        if (x + 1 < n && wDist[i + n + 1] + diag < d) d = wDist[i + n + 1] + diag;
        if (x > 0 && wDist[i + n - 1] + diag < d) d = wDist[i + n - 1] + diag;
      }
      wDist[i] = d;
    }
  }

  const edgeDistM = computeForestEdgeDistanceM(isForest, n, cellM);
  const forestTypes = new Uint8Array(total);
  const edgeFactor = new Uint8Array(total);

  for (let z = 0; z < n; z++) {
    const wz = -half + (z / Math.max(1, n - 1)) * sizeM;
    const sz = Math.min(gridSize - 1, Math.round((z / Math.max(1, n - 1)) * (gridSize - 1)));
    const rowS = sz * gridSize;
    for (let x = 0; x < n; x++) {
      const i = z * n + x;
      const sx = Math.min(gridSize - 1, Math.round((x / Math.max(1, n - 1)) * (gridSize - 1)));
      const si = rowS + sx;
      const b = biomeMask[si];
      const wx = -half + (x / Math.max(1, n - 1)) * sizeM;
      const slopeDeg = slopeArr[i];
      const northFacing = northArr[i];
      const altRatio = elevArr[i] / Math.max(100, treeLineM);

      if (slopeDeg >= 32) {
        continue;
      }

      if (!isForest[i]) {
        if (
          b === BIOME_ROCK &&
          wDist[i] >= 6 &&
          bankWeight[si] <= 90 &&
          elevArr[i] < treeLineM &&
          slopeDeg < 31
        ) {
          const pocket = fbm2D(wx * 0.0045, wz * 0.0045, 3, 7309);
          if (pocket > 0.34) {
            forestTypes[i] = altRatio > 0.80 ? FOREST_TYPE_ALPINE : (pocket > 0.56 ? FOREST_TYPE_BOREAL : FOREST_TYPE_PINE_HEATH);
            const f = clamp((pocket - 0.34) * 1.45 * clamp((31 - slopeDeg) / 18, 0, 1), 0.12, 0.72);
            edgeFactor[i] = Math.round(f * 255);
          }
        }
        continue;
      }

      const noise = fbm2D(wx * 0.0022, wz * 0.0022, 3, 5119);
      const climate = estimateTemperatureAndMoisture({
        absLat,
        altRatio,
        northFacing,
        waterDistM: wDist[i],
        slopeDeg,
        noise,
      });
      forestTypes[i] = classifyForestType({
        tempNorm: climate.tempNorm,
        moistureNorm: climate.moistureNorm,
        altRatio,
        waterDistM: wDist[i],
        noise,
        bankType: bankArr[i] as BankCode,
      });
      const slopeEase = slopeDeg > 24 ? clamp((32 - slopeDeg) / 8, 0, 1) : 1;
      edgeFactor[i] = Math.round(clamp(computeEdgeDensityFactor(edgeDistM[i], 68) * slopeEase, 0, 1) * 255);
    }
  }

  return { size: n, forestTypes, edgeFactor };
}

export interface SafeSpawnOptions {
  halfM: number;
  originX?: number;
  originZ?: number;
  stepM?: number;
  maxRadiusM?: number;
  minWaterDistM?: number;
  maxForestDensity?: number;
  maxSlopeDeg?: number;
  getHeight: (x: number, z: number) => number;
  isInWater: (x: number, z: number) => boolean;
  getWaterDistM: (x: number, z: number) => number;
  getForestDensity: (x: number, z: number) => number;
}

export interface SafeSpawnPoint {
  x: number;
  z: number;
  y: number;
  inClearing: boolean;
}

/**
 * Finds a deterministic safe player spawn point that is:
 * - dry (never in water and with buffer distance from shoreline)
 * - outside dense forest (prefers open meadow / sparse edge <= 0.15)
 * - on gentle walkable ground (slope <= maxSlopeDeg)
 */
export function findSafeSpawn(opts: SafeSpawnOptions): SafeSpawnPoint {
  const originX = opts.originX ?? 0;
  const originZ = opts.originZ ?? 0;
  const stepM = Math.max(8, opts.stepM ?? 16);
  const limit = Math.max(24, opts.halfM - 48);
  const maxRadiusM = Math.min(limit, opts.maxRadiusM ?? Math.max(400, opts.halfM * 0.85));
  const minWaterDistM = opts.minWaterDistM ?? 8;
  const maxForestDensity = opts.maxForestDensity ?? 0.28;
  const maxSlopeDeg = opts.maxSlopeDeg ?? 24;

  const slopeAt = (x: number, z: number): number => {
    const e = 3.0;
    const dhdx = (opts.getHeight(x + e, z) - opts.getHeight(x - e, z)) / (e * 2);
    const dhdz = (opts.getHeight(x, z + e) - opts.getHeight(x, z - e)) / (e * 2);
    return (Math.atan(Math.hypot(dhdx, dhdz)) * 180) / Math.PI;
  };

  let bestSafe: { x: number; z: number; y: number; score: number } | null = null;
  let bestFallbackDry: { x: number; z: number; y: number; score: number } | null = null;

  const evalCandidate = (x: number, z: number) => {
    if (Math.abs(x) > limit || Math.abs(z) > limit) return;
    if (opts.isInWater(x, z)) return;
    const y = opts.getHeight(x, z);
    if (!Number.isFinite(y)) return;
    const wDist = opts.getWaterDistM(x, z);
    const fDens = opts.getForestDensity(x, z);
    const slope = slopeAt(x, z);
    const distFromOrigin = Math.hypot(x - originX, z - originZ);

    // Track best dry fallback in case map is entirely dense forest or steep
    const fallbackScore =
      fDens * 120 +
      Math.max(0, minWaterDistM - wDist) * 18 +
      slope * 2.2 +
      distFromOrigin * 0.015;
    if (!bestFallbackDry || fallbackScore < bestFallbackDry.score) {
      bestFallbackDry = { x, z, y, score: fallbackScore };
    }

    // Strict spawn filter: never in water, never near edge under water buffer, never in dense forest, not steep
    if (wDist < minWaterDistM) return;
    if (fDens > maxForestDensity) return;
    if (slope > maxSlopeDeg) return;

    // Prefer open meadows/clearings (fDens near 0), gentle slopes, close to center, scenic proximity to water
    const scenicWaterPenalty = wDist > 180 ? 6 : 0;
    const score =
      fDens * 140 +
      slope * 1.4 +
      distFromOrigin * 0.035 +
      scenicWaterPenalty;
    if (!bestSafe || score < bestSafe.score) {
      bestSafe = { x, z, y, score };
    }
  };

  // Check origin first, then expand square rings outward deterministically
  evalCandidate(originX, originZ);
  const maxRing = Math.ceil(maxRadiusM / stepM);
  for (let ring = 1; ring <= maxRing; ring++) {
    const r = ring * stepM;
    for (let k = -ring; k <= ring; k++) {
      evalCandidate(originX + k * stepM, originZ - r);
      evalCandidate(originX + k * stepM, originZ + r);
    }
    for (let k = -ring + 1; k <= ring - 1; k++) {
      evalCandidate(originX - r, originZ + k * stepM);
      evalCandidate(originX + r, originZ + k * stepM);
    }
    // Early exit once we find an open clearing (density <= 0.12 & gentle slope) near center
    if (bestSafe && (bestSafe as { score: number }).score < 22 && ring >= 6) {
      break;
    }
  }

  if (bestSafe) {
    const s = bestSafe as { x: number; z: number; y: number };
    return { x: s.x, z: s.z, y: s.y, inClearing: true };
  }
  if (bestFallbackDry) {
    const s = bestFallbackDry as { x: number; z: number; y: number };
    return { x: s.x, z: s.z, y: s.y, inClearing: false };
  }
  return { x: originX, z: originZ, y: opts.getHeight(originX, originZ), inClearing: false };
}
