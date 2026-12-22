/**
 * Pure forest density field & deterministic multi-band instance generator.
 * ZERO Three.js or DOM imports (unit-testable in Node).
 */

import { latLonToTileFloat, metersPerPixel, tileToLatLon, type TileCoord } from '../core/geo';
import { clamp, lerp } from '../core/math';
import { fbm2D, hash2D } from '../core/noise';
import { sampleDemBilinear } from '../data/elevation';
import { MASK_AGRICULTURAL, MASK_ARTIFICIAL } from '../data/naturalize';
import type { DemTile, OsmChunkData, RgbaImage } from '../data/types';
import {
  classifyForestType,
  computeEdgeDensityFactor,
  computeForestEdgeDistanceM,
  estimateTemperatureAndMoisture,
  FOREST_TYPE_NONE,
  FOREST_TYPE_REDWOOD_BASIN,
  FOREST_TYPE_SUNNY_GLADE,
  type ForestTypeCode,
} from './biomeEcology';

export const FOREST_FIELD_SIZE = 128;

export const SPECIES_NONE = 0;
export const SPECIES_CONIFER = 1;
export const SPECIES_BROADLEAF = 2;
export const SPECIES_BIRCH = 3;
export const SPECIES_DWARF_PINE = 4;
export const SPECIES_PINE = 5;
export const SPECIES_WILLOW = 6;
export const SPECIES_AUTUMN_BROADLEAF = 7;
export const SPECIES_DEAD_TREE = 8;

export type ForestSpeciesCode =
  | typeof SPECIES_NONE
  | typeof SPECIES_CONIFER
  | typeof SPECIES_BROADLEAF
  | typeof SPECIES_BIRCH
  | typeof SPECIES_DWARF_PINE
  | typeof SPECIES_PINE
  | typeof SPECIES_WILLOW
  | typeof SPECIES_AUTUMN_BROADLEAF
  | typeof SPECIES_DEAD_TREE;

export type GroundFloraKind =
  | 'bush'
  | 'fern'
  | 'grass'
  | 'tallGrass'
  | 'wildflower'
  | 'mushroom'
  | 'fallenLog';

export interface ForestField {
  tile: TileCoord;
  size: number;
  /** 0..255 canopy density likelihood */
  density: Uint8Array;
  /** SPECIES_* code */
  species: Uint8Array;
  /** 0..255 encoded target tree height (4..35 m) */
  heightScale: Uint8Array;
  /** 0..255 undergrowth / shrub / edge density */
  shrubDensity: Uint8Array;
  /** Optional FOREST_TYPE_* classification per cell */
  forestType?: Uint8Array;
  /** Average forest coverage 0..1 */
  coverage: number;
}

export interface ForestFieldOptions {
  tile: TileCoord;
  satActive: RgbaImage;
  dem: DemTile;
  treeLineM: number;
  mask?: Uint8Array | null;
  osm?: OsmChunkData;
  excludeRoads?: boolean;
  excludeBuildings?: boolean;
}

export interface ForestSample {
  density: number; // 0..1
  species: ForestSpeciesCode;
  heightM: number;
  shrubDensity: number; // 0..1
  forestType?: ForestTypeCode;
  /** Approximate distance to water in meters (used to allow riparian willows closer to banks) */
  waterDistM?: number;
}

export interface ForestInstance {
  wx: number;
  wz: number;
  species: ForestSpeciesCode;
  heightM: number;
  widthM: number;
  trunkRadiusM: number;
  yaw: number;
  isUndergrowth: boolean;
  groundKind?: GroundFloraKind;
  tilt?: number;
}

export function decodeTreeHeightM(code: number, species: ForestSpeciesCode): number {
  const t = clamp(code / 255, 0, 1);
  if (species === SPECIES_DWARF_PINE) {
    return lerp(2.8, 7.5, t);
  }
  if (species === SPECIES_BIRCH) {
    return lerp(8.0, 23.0, t);
  }
  if (species === SPECIES_WILLOW) {
    return lerp(7.5, 18.0, t);
  }
  if (species === SPECIES_PINE) {
    return lerp(11.0, 31.0, t);
  }
  if (species === SPECIES_DEAD_TREE) {
    return lerp(7.0, 22.0, t);
  }
  if (species === SPECIES_BROADLEAF || species === SPECIES_AUTUMN_BROADLEAF) {
    return lerp(10.0, 30.0, t);
  }
  return lerp(9.0, 35.0, t);
}

interface Pt2 {
  x: number;
  y: number;
}

function rasterizePolygon(
  grid: Uint8Array,
  size: number,
  outer: ReadonlyArray<Pt2>,
  inners: ReadonlyArray<ReadonlyArray<Pt2>> | undefined,
  value: number,
): void {
  if (outer.length < 3) return;
  let minY = size;
  let maxY = -1;
  for (let i = 0; i < outer.length; i++) {
    if (outer[i].y < minY) minY = outer[i].y;
    if (outer[i].y > maxY) maxY = outer[i].y;
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(size - 1, Math.ceil(maxY));
  const rings: ReadonlyArray<Pt2>[] = inners && inners.length > 0 ? [outer, ...inners] : [outer];

  for (let py = y0; py <= y1; py++) {
    const sy = py + 0.5;
    const xs: number[] = [];
    for (let r = 0; r < rings.length; r++) {
      const poly = rings[r];
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i];
        const b = poly[j];
        if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
          xs.push(a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y));
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const row = py * size;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xStart = Math.max(0, Math.ceil(xs[k] - 0.5));
      const xEnd = Math.min(size - 1, Math.floor(xs[k + 1] - 0.5));
      for (let px = xStart; px <= xEnd; px++) {
        grid[row + px] = value;
      }
    }
  }
}

function rasterizeThickLine(
  grid: Uint8Array,
  size: number,
  pts: ReadonlyArray<Pt2>,
  radiusCells: number,
  value: number,
): void {
  if (pts.length < 2) return;
  const r2 = radiusCells * radiusCells;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i].x;
    const ay = pts[i].y;
    const bx = pts[i + 1].x;
    const by = pts[i + 1].y;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx) - radiusCells));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(ax, bx) + radiusCells));
    const minY = Math.max(0, Math.floor(Math.min(ay, by) - radiusCells));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(ay, by) + radiusCells));
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;

    for (let py = minY; py <= maxY; py++) {
      const row = py * size;
      for (let px = minX; px <= maxX; px++) {
        let t = lenSq > 1e-6 ? ((px + 0.5 - ax) * dx + (py + 0.5 - ay) * dy) / lenSq : 0;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const cx = ax + dx * t;
        const cy = ay + dy * t;
        const ddx = px + 0.5 - cx;
        const ddy = py + 0.5 - cy;
        if (ddx * ddx + ddy * ddy <= r2) {
          grid[row + px] = value;
        }
      }
    }
  }
}

function projectToGrid(
  pts: ReadonlyArray<{ lat: number; lon: number }>,
  tile: TileCoord,
  size: number,
): Pt2[] {
  const out = new Array<Pt2>(pts.length);
  for (let i = 0; i < pts.length; i++) {
    const tf = latLonToTileFloat(pts[i].lat, pts[i].lon, tile.z);
    out[i] = {
      x: (tf.x - tile.x) * size,
      y: (tf.y - tile.y) * size,
    };
  }
  return out;
}

/**
 * Computes a 128x128 per-chunk forest canopy density, species, height, and shrub field.
 */
export function computeForestField(opts: ForestFieldOptions): ForestField {
  const size = FOREST_FIELD_SIZE;
  const total = size * size;
  const { tile, satActive, dem, treeLineM, mask, osm } = opts;
  const excludeRoads = opts.excludeRoads ?? false;
  const excludeBuildings = opts.excludeBuildings ?? false;

  const density = new Uint8Array(total);
  const species = new Uint8Array(total);
  const heightScale = new Uint8Array(total);
  const shrubDensity = new Uint8Array(total);
  const forestType = new Uint8Array(total);

  // 1. Pre-rasterize OSM woodland, water, and active road/building exclusions
  const osmWood = new Uint8Array(total); // 1 = forest/wood, 2 = scrub
  const osmExcl = new Uint8Array(total); // 1 = water / road / building
  const centerLat = tileToLatLon(tile.x + 0.5, tile.y + 0.5, tile.z).lat;
  const tileSizeM = metersPerPixel(centerLat, tile.z) * 256;
  const cellM = tileSizeM / size;

  if (osm) {
    if (osm.woodland) {
      for (const w of osm.woodland) {
        const val = w.kind === 'scrub' ? 2 : 1;
        const outer = projectToGrid(w.polygon, tile, size);
        const inners = w.innerPolygons?.map((r) => projectToGrid(r, tile, size));
        rasterizePolygon(osmWood, size, outer, inners, val);
      }
    }
    for (const water of osm.water) {
      const pts = projectToGrid(water.points, tile, size);
      if (water.isArea && pts.length >= 4) {
        rasterizePolygon(osmExcl, size, pts, undefined, 1);
      } else {
        const radCells = Math.max(0.55, (water.kind === 'river' ? 14 : 6) / cellM);
        rasterizeThickLine(osmExcl, size, pts, radCells, 1);
      }
    }
    if (excludeRoads) {
      for (const road of osm.roads) {
        if (road.kind === 'track' || road.kind === 'path' || road.kind === 'footway') continue;
        const pts = projectToGrid(road.points, tile, size);
        const radCells = Math.max(0.45, 7 / cellM);
        rasterizeThickLine(osmExcl, size, pts, radCells, 1);
      }
    }
    if (excludeBuildings) {
      for (const bld of osm.buildings) {
        const pts = projectToGrid(bld.polygon, tile, size);
        rasterizePolygon(osmExcl, size, pts, undefined, 1);
      }
    }
  }

  // 2. Sample elevation & compute local slope, north-facing aspect, and valley concavity
  const elevGrid = new Float32Array(total);
  for (let cy = 0; cy < size; cy++) {
    const v = (cy + 0.5) / size;
    for (let cx = 0; cx < size; cx++) {
      const u = (cx + 0.5) / size;
      elevGrid[cy * size + cx] = sampleDemBilinear(dem, u, v);
    }
  }

  const rawDensity = new Float32Array(total);
  const rewildedCell = new Uint8Array(total);
  const mw = satActive.width;
  const mh = satActive.height;
  const satData = satActive.data;
  const hasMask = Boolean(mask && mask.length === mw * mh);

  for (let cy = 0; cy < size; cy++) {
    const y0 = Math.floor((cy * mh) / size);
    const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * mh) / size));
    const pyN = Math.max(0, cy - 1);
    const pyS = Math.min(size - 1, cy + 1);
    const dyM = Math.max(1, (pyS - pyN) * cellM);
    const ny2 = Math.max(0, cy - 2);
    const sy2 = Math.min(size - 1, cy + 2);

    for (let cx = 0; cx < size; cx++) {
      const idx = cy * size + cx;
      const elev = elevGrid[idx];
      if (elev >= treeLineM || osmExcl[idx]) continue;

      const pxW = Math.max(0, cx - 1);
      const pxE = Math.min(size - 1, cx + 1);
      const dxM = Math.max(1, (pxE - pxW) * cellM);
      const dhdx = (elevGrid[cy * size + pxE] - elevGrid[cy * size + pxW]) / dxM;
      // Note: Web Mercator y increases southward, so south - north gives +dhdz toward south
      const dhdz = (elevGrid[pyS * size + cx] - elevGrid[pyN * size + cx]) / dyM;
      const gradMag = Math.hypot(dhdx, dhdz);
      const slopeDeg = (Math.atan(gradMag) * 180) / Math.PI;
      if (slopeDeg >= 34) continue;

      // North-facing shaded slope: elevation rises to the south (dhdz > 0)
      const northFacing = gradMag > 0.08 ? clamp(dhdz / Math.max(0.08, gradMag), -1, 1) : 0;

      // Local concavity / valley boost vs surrounding 2-cell ring
      const wx2 = Math.max(0, cx - 2);
      const ex2 = Math.min(size - 1, cx + 2);
      const ringElev =
        (elevGrid[ny2 * size + cx] + elevGrid[sy2 * size + cx] + elevGrid[cy * size + wx2] + elevGrid[cy * size + ex2]) * 0.25;
      const valley = clamp((ringElev - elev) / 18, -0.5, 1.0);

      // Average satellite block & micro-texture inside cell
      const x0 = Math.floor((cx * mw) / size);
      const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * mw) / size));
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let lumSum = 0;
      let lumSqSum = 0;
      let cnt = 0;
      let rewildVotes = 0;
      let waterVotes = 0;
      let snowVotes = 0;

      for (let sy = y0; sy < y1; sy++) {
        const sRow = sy * mw;
        for (let sx = x0; sx < x1; sx++) {
          const sIdx = sRow + sx;
          const o = sIdx * 4;
          const r = satData[o];
          const g = satData[o + 1];
          const b = satData[o + 2];
          const lum = r * 0.299 + g * 0.587 + b * 0.114;
          const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
          const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

          rSum += r;
          gSum += g;
          bSum += b;
          lumSum += lum;
          lumSqSum += lum * lum;
          cnt++;

          if (b > g + 5 && b > r + 12 && lum < 145) waterVotes++;
          if (lum > 180 && b >= r - 3 && sat < 0.19) snowVotes++;

          if (hasMask && mask) {
            const cls = mask[sIdx];
            if (cls === MASK_AGRICULTURAL || (cls === MASK_ARTIFICIAL && !excludeRoads && !excludeBuildings)) {
              rewildVotes++;
            } else if (cls === MASK_ARTIFICIAL) {
              waterVotes++; // blocked active urban footprint
            }
          }
        }
      }

      if (cnt === 0) continue;
      if (waterVotes / cnt > 0.4 || snowVotes / cnt > 0.45) continue;

      const inv = 1 / cnt;
      const r = rSum * inv;
      const g = gSum * inv;
      const b = bSum * inv;
      const lum = lumSum * inv;
      const texStd = Math.sqrt(Math.max(0, lumSqSum * inv - lum * lum));
      const exg = 2 * g - r - b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      const isRewilded = rewildVotes * inv > 0.45;
      if (isRewilded) rewildedCell[idx] = 1;

      // Global deterministic tile-continuous noise for natural clearings & stand patchiness
      const gnx = tile.x + (cx + 0.5) / size;
      const gny = tile.y + (cy + 0.5) / size;
      const standNoise = fbm2D(gnx * 9.5, gny * 9.5, 3, 4103);
      const clearingNoise = fbm2D(gnx * 16.0, gny * 16.0, 3, 4211);

      // Satellite forest likelihood
      let satCanopy = 0;
      const isGreenish = g >= r * 0.93 && g >= b * 1.03 && sat > 0.07;
      if (isGreenish && exg > 4) {
        const darknessScore = clamp((108 - lum) / 62, 0, 1);
        const greenScore = clamp((exg - 6) / 38, 0, 1);
        const texScore = clamp((texStd - 2.5) / 11, 0, 1);
        satCanopy = clamp(0.18 + darknessScore * 0.48 + greenScore * 0.24 + texScore * 0.16, 0, 1);
        // Lighter smooth green fields look more like meadow than closed forest
        if (lum > 106 && texStd < 6.5) satCanopy *= 0.35;
      }

      let d = satCanopy;
      let shrub = isGreenish ? clamp(0.22 + (1 - satCanopy) * 0.35, 0.1, 0.65) : 0.06;

      // OSM woodland overlay
      if (osmWood[idx] === 1) {
        d = Math.max(d, 0.72 + standNoise * 0.24);
      } else if (osmWood[idx] === 2) {
        d = Math.max(d * 0.6, 0.18 + standNoise * 0.22);
        shrub = Math.max(shrub, 0.68);
      }

      // Rewilded fields/towns start as scrubby meadow rather than solid forest
      if (isRewilded && osmWood[idx] !== 1) {
        d = clamp(0.08 + standNoise * 0.18, 0.04, 0.28);
        shrub = clamp(0.38 + clearingNoise * 0.42, 0.28, 0.85);
      }

      // Natural clearings inside dense stands (organic glades)
      if (d > 0.45 && clearingNoise < 0.22 && osmWood[idx] !== 1) {
        const gladeFade = clearingNoise / 0.22;
        d *= 0.15 + gladeFade * 0.65;
        shrub = Math.max(shrub, 0.58 * (1 - gladeFade));
      }

      // Aspect & valley modifiers
      if (d > 0.06) {
        d += northFacing * 0.10 + valley * 0.12;
      }

      // Slope thinning above 25 deg down to 0 at 34 deg
      if (slopeDeg > 25) {
        const slopeFade = clamp(1 - (slopeDeg - 25) / 9, 0, 1);
        d *= slopeFade;
        shrub *= clamp(1 - (slopeDeg - 26) / 8, 0, 1);
      }

      // Subalpine krummholz & treeline tapering
      const altRatio = elev / Math.max(1, treeLineM);
      if (altRatio > 0.82) {
        const treeFade = clamp(1 - (altRatio - 0.82) / 0.18, 0, 1);
        d *= 0.25 + treeFade * 0.75;
        shrub = Math.max(shrub, (1 - treeFade) * 0.55) * clamp(1 - (altRatio - 0.94) / 0.06, 0, 1);
      }

      rawDensity[idx] = clamp(d, 0, 1);
      shrubDensity[idx] = Math.round(clamp(shrub, 0, 1) * 255);

      // Species selection by climate (latitude + altitude + aspect + moisture) & coherent stand noise
      const altRatioClamped = clamp(altRatio, 0, 1.2);
      const climate = estimateTemperatureAndMoisture({
        absLat: Math.abs(centerLat),
        altRatio: altRatioClamped,
        northFacing,
        valley,
        slopeDeg,
        noise: standNoise,
      });
      const fType = rawDensity[idx] > 0.05
        ? classifyForestType({
            tempNorm: climate.tempNorm,
            moistureNorm: climate.moistureNorm,
            altRatio: altRatioClamped,
            noise: standNoise,
          })
        : FOREST_TYPE_NONE;
      forestType[idx] = fType;

      let sp: ForestSpeciesCode = SPECIES_NONE;
      if (rawDensity[idx] > 0.05 || shrub > 0.25) {
        if (altRatio >= 0.84) {
          sp = standNoise > 0.74 && altRatio < 0.92 ? SPECIES_CONIFER : SPECIES_DWARF_PINE;
        } else if (altRatio >= 0.54) {
          sp = standNoise > 0.84 && lum > 76 ? SPECIES_BIRCH : SPECIES_CONIFER;
        } else if (altRatio >= 0.30) {
          // Mid-altitude mixed forest
          if (northFacing > 0.28 || lum < 64 || standNoise < 0.42) sp = SPECIES_CONIFER;
          else if (standNoise > 0.72 || lum > 88) sp = SPECIES_BIRCH;
          else sp = SPECIES_BROADLEAF;
        } else {
          // Lowland broadleaf + birch groves + dark north-slope spruce pockets
          if ((northFacing > 0.35 && standNoise < 0.32) || lum < 52) sp = SPECIES_CONIFER;
          else if (standNoise > 0.68 || lum > 84) sp = SPECIES_BIRCH;
          else if (climate.moistureNorm < 0.32 && standNoise < 0.58) sp = SPECIES_PINE;
          else sp = SPECIES_BROADLEAF;
        }
      }
      species[idx] = sp;

      // Tree height variation (tallest in sheltered mid/low valleys, shorter near ridges & treeline)
      const siteFertility = clamp(0.55 + valley * 0.30 + standNoise * 0.28 - Math.max(0, slopeDeg - 18) * 0.015, 0.12, 1.0);
      const treelineClamp = altRatio > 0.72 ? clamp(1 - (altRatio - 0.72) / 0.28, 0.15, 1) : 1.0;
      const hNorm = clamp(siteFertility * treelineClamp, 0.05, 1.0);
      heightScale[idx] = Math.round(hNorm * 255);
    }
  }

  // 3. Second pass: bleed surrounding forest into small rewilded openings & boost forest-edge shrubs
  const smoothDensity = new Float32Array(rawDensity);
  let densitySum = 0;

  for (let cy = 0; cy < size; cy++) {
    for (let cx = 0; cx < size; cx++) {
      const idx = cy * size + cx;
      if (osmExcl[idx] || elevGrid[idx] >= treeLineM) continue;

      let nSum = 0;
      let nCnt = 0;
      let coniferVotes = 0;
      let broadVotes = 0;
      for (let dy = -3; dy <= 3; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= size) continue;
        for (let dx = -3; dx <= 3; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= size) continue;
          const ni = ny * size + nx;
          nSum += rawDensity[ni];
          nCnt++;
          if (species[ni] === SPECIES_CONIFER) coniferVotes++;
          else if (species[ni] === SPECIES_BROADLEAF) broadVotes++;
        }
      }
      const avgNeighbor = nCnt > 0 ? nSum / nCnt : 0;

      // If a rewilded clearing sits surrounded by dense natural woods, forest encroaches naturally
      if (rewildedCell[idx] && avgNeighbor > 0.44) {
        const bled = Math.max(rawDensity[idx], avgNeighbor * 0.78);
        smoothDensity[idx] = bled;
        if (species[idx] === SPECIES_NONE) {
          species[idx] = coniferVotes >= broadVotes ? SPECIES_CONIFER : SPECIES_BROADLEAF;
        }
      }

      // Irregular forest edges get extra undergrowth shrubs
      const curD = smoothDensity[idx];
      if (curD >= 0.14 && curD <= 0.48 && avgNeighbor > 0.35) {
        const edgeShrub = Math.min(255, Math.max(shrubDensity[idx], Math.round((0.55 + (0.48 - curD)) * 230)));
        shrubDensity[idx] = edgeShrub;
      }

      const byteD = Math.round(clamp(smoothDensity[idx], 0, 1) * 255);
      density[idx] = byteD;
    }
  }

  // 4. Edge-to-core distance transform: forests thin dynamically toward open edges
  const isForestMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    isForestMask[i] = density[i] >= 52 && !rewildedCell[i] ? 1 : 0;
  }
  const edgeDistM = computeForestEdgeDistanceM(isForestMask, size, cellM);
  for (let i = 0; i < total; i++) {
    if (isForestMask[i]) {
      const edgeMult = computeEdgeDensityFactor(edgeDistM[i], 68);
      const scaled = (density[i] / 255) * edgeMult;
      density[i] = Math.round(clamp(scaled, 0, 1) * 255);
      // Undergrowth stays rich in forest interiors and forms a shrubby skirt along edges
      if (edgeMult > 0.55) {
        shrubDensity[i] = Math.max(shrubDensity[i], Math.round(clamp(0.50 + edgeMult * 0.40, 0, 1) * 255));
      } else {
        shrubDensity[i] = Math.max(shrubDensity[i], Math.round(clamp(0.45 + (1 - edgeMult) * 0.28, 0, 1) * 255));
      }
    }
    densitySum += density[i] / 255;
  }

  return {
    tile,
    size,
    density,
    species,
    heightScale,
    shrubDensity,
    forestType,
    coverage: densitySum / total,
  };
}

/**
 * Samples a ForestField bilinearly for continuous density & nearest valid species at normalized chunk UVs.
 */
export function sampleForestFieldUV(field: ForestField, u: number, v: number): ForestSample {
  const n = field.size;
  const fx = clamp(u, 0, 1) * (n - 1);
  const fy = clamp(v, 0, 1) * (n - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(n - 1, x0 + 1);
  const y1 = Math.min(n - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const i00 = y0 * n + x0;
  const i10 = y0 * n + x1;
  const i01 = y1 * n + x0;
  const i11 = y1 * n + x1;

  const bilerp = (arr: Uint8Array) =>
    lerp(lerp(arr[i00], arr[i10], tx), lerp(arr[i01], arr[i11], tx), ty) / 255;

  const density = bilerp(field.density);
  const shrubDensity = bilerp(field.shrubDensity);
  const nx = Math.round(fx);
  const ny = Math.round(fy);
  const ni = ny * n + nx;

  let sp = field.species[ni] as ForestSpeciesCode;
  if (sp === SPECIES_NONE && density > 0.04) {
    const candidates = [field.species[i00], field.species[i10], field.species[i01], field.species[i11]];
    for (let k = 0; k < candidates.length; k++) {
      if (candidates[k] !== SPECIES_NONE) {
        sp = candidates[k] as ForestSpeciesCode;
        break;
      }
    }
  }
  const hCode = field.heightScale[ni] || 128;
  const fType = field.forestType ? (field.forestType[ni] as ForestTypeCode) : FOREST_TYPE_NONE;
  return {
    density,
    species: sp,
    heightM: decodeTreeHeightM(hCode, sp),
    shrubDensity,
    forestType: fType,
  };
}

export interface GenerateCellParams {
  cellX: number;
  cellZ: number;
  cellSizeM: number;
  band: 'near' | 'mid';
  densityScale: number;
  maxInstances: number;
  sampleAt: (wx: number, wz: number) => ForestSample | null;
}

/**
 * Deterministically generates NEAR individual trees/undergrowth or MID tree-clump billboards
 * for a world-aligned streaming cell using hash-jittered grids.
 */
export function generateCellInstances(params: GenerateCellParams): ForestInstance[] {
  const { cellX, cellZ, cellSizeM, band, densityScale, maxInstances, sampleAt } = params;
  if (densityScale <= 0.01 || maxInstances <= 0) return [];

  const out: ForestInstance[] = [];
  const minX = cellX * cellSizeM;
  const minZ = cellZ * cellSizeM;

  // Dense NEAR stand: ~2.1m base spacing (~1 tree per 4.4 m^2 at density=1), scaled smoothly with densityScale
  // MID band: ~14m clump spacing (each clump depicts 5-10 trees)
  const baseStep = band === 'near' ? 2.15 / Math.sqrt(clamp(densityScale, 0.25, 2.0)) : 14.0 / Math.sqrt(clamp(densityScale, 0.3, 1.8));
  const cols = Math.max(1, Math.round(cellSizeM / baseStep));
  const step = cellSizeM / cols;
  const seedBase = band === 'near' ? 7103 : 8209;

  for (let gz = 0; gz < cols; gz++) {
    for (let gx = 0; gx < cols; gx++) {
      if (out.length >= maxInstances) return out;

      const hx = cellX * 397 + gx;
      const hz = cellZ * 397 + gz;
      const jx = hash2D(hx, hz, seedBase + 1);
      const jz = hash2D(hx, hz, seedBase + 3);
      const wx = minX + (gx + 0.14 + jx * 0.72) * step;
      const wz = minZ + (gz + 0.14 + jz * 0.72) * step;

      const sample = sampleAt(wx, wz);
      if (!sample) continue;
      const isGladeClearing = sample.forestType === FOREST_TYPE_SUNNY_GLADE;
      const isRedwoodFloor = sample.forestType === FOREST_TYPE_REDWOOD_BASIN;
      if (sample.species === SPECIES_NONE && !isGladeClearing && !isRedwoodFloor) continue;

      const keepRoll = hash2D(hx, hz, seedBase + 7);
      const dTarget = band === 'near' ? sample.density : Math.min(1, sample.density * 1.15);
      // Steeper power curve makes sparse forest edges genuinely open (few trees) while
      // deep cores (d >= 0.85) stay thick and immersive.
      const prob = sample.species === SPECIES_NONE
        ? 0
        : clamp(Math.pow(dTarget, 1.38) * (band === 'near' ? 0.96 : 0.94), 0, 0.98);
      if (sample.species === SPECIES_NONE || keepRoll > prob) {
        // Near band spawns richer ground vegetation: denser inside forests, meadow grass/bushes outside
        if (band === 'near' && out.length < maxInstances) {
          const groundRoll = hash2D(hx, hz, seedBase + 17);
          const varS = hash2D(hx, hz, seedBase + 23);
          const varT = hash2D(hx, hz, seedBase + 29);
          const inGlade = isGladeClearing;
          const inForest = sample.density > 0.22;

          if (isRedwoodFloor) {
            // Walkable redwood floor alternates bare cinnamon needle dirt with lush bright green fern & shrub patches
            const patchNoise =
              Math.sin(wx * 0.085 + Math.sin(wz * 0.068)) * Math.cos(wz * 0.079) * 0.5 + 0.5;
            if (patchNoise > 0.44 && groundRoll < clamp((patchNoise - 0.30) * 1.25 * densityScale, 0.14, 0.72)) {
              let gk: GroundFloraKind = 'fern';
              let h = 0.85 + varS * 0.72;
              let w = 1.25 + varS * 0.95;
              if (varT > 0.36) {
                gk = 'fern';
                h = 0.90 + varS * 0.78;
                w = 1.35 + varS * 1.05;
              } else if (varT > 0.18) {
                gk = 'bush';
                h = 0.95 + varS * 0.85;
                w = 1.45 + varS * 1.05;
              } else if (varT > 0.08) {
                gk = 'grass';
                h = 0.52 + varS * 0.42;
                w = 0.95 + varS * 0.65;
              } else {
                gk = 'mushroom';
                h = 0.32 + varS * 0.26;
                w = 0.58 + varS * 0.42;
              }
              out.push({
                wx,
                wz,
                species: sample.species,
                heightM: h,
                widthM: w,
                trunkRadiusM: 0,
                yaw: varS * Math.PI * 2,
                isUndergrowth: true,
                groundKind: gk,
              });
            }
            continue;
          }

          if (inGlade) {
            // Sunny Glade: wide sunlit wildflower meadow with gentle grass clumps and rare low perimeter shrubs
            const gladeProb = clamp((0.56 + sample.shrubDensity * 0.26) * clamp(densityScale, 0.35, 1.5), 0.35, 0.88);
            if (groundRoll < gladeProb) {
              let gk: GroundFloraKind = 'wildflower';
              let h = 0.42 + varS * 0.34;
              let w = 0.78 + varS * 0.56;
              if (varT > 0.50) {
                gk = 'wildflower';
                h = 0.46 + varS * 0.38;
                w = 0.88 + varS * 0.62;
              } else if (varT > 0.22) {
                gk = 'grass';
                h = 0.44 + varS * 0.42;
                w = 0.86 + varS * 0.68;
              } else if (varT > 0.06) {
                gk = 'tallGrass';
                h = 0.66 + varS * 0.52;
                w = 1.02 + varS * 0.76;
              } else {
                gk = 'bush';
                h = 0.92 + varS * 0.75;
                w = 1.4 + varS * 1.1;
              }
              out.push({
                wx,
                wz,
                species: sample.species,
                heightM: h,
                widthM: w,
                trunkRadiusM: 0,
                yaw: varS * Math.PI * 2,
                isUndergrowth: true,
                groundKind: gk,
              });
            }
            continue;
          }

          const groundProb = clamp(
            (sample.shrubDensity * 0.52 + sample.density * 0.26) * clamp(densityScale, 0.25, 1.5),
            0.0,
            0.80,
          );
          if (sample.shrubDensity > 0.14 && groundRoll < groundProb) {
            let groundKind: GroundFloraKind = 'bush';
            let h = 1.2 + varS * 1.4;
            let w = 1.7 + varS * 1.5;

            if (inForest && sample.density > 0.50 && varT > 0.86) {
              // Fallen mossy log on forest floor
              groundKind = 'fallenLog';
              h = 0.34 + varS * 0.22; // log diameter
              w = 3.2 + varS * 3.8;   // log length
            } else if (inForest && varT > 0.72) {
              groundKind = 'mushroom';
              h = 0.32 + varS * 0.28;
              w = 0.55 + varS * 0.45;
            } else if (inForest && varT > 0.42) {
              groundKind = 'fern';
              h = 0.85 + varS * 0.85;
              w = 1.25 + varS * 1.1;
            } else if (varT > 0.22) {
              groundKind = inForest ? 'tallGrass' : 'grass';
              h = (inForest ? 0.8 : 0.55) + varS * 0.6;
              w = 1.0 + varS * 0.85;
            } else {
              groundKind = 'bush';
              h = 1.15 + varS * 1.35;
              w = 1.65 + varS * 1.45;
            }

            out.push({
              wx,
              wz,
              species: sample.species,
              heightM: h,
              widthM: w,
              trunkRadiusM: 0,
              yaw: varS * Math.PI * 2,
              isUndergrowth: true,
              groundKind,
              tilt: groundKind === 'fallenLog' ? (varS - 0.5) * 0.08 : 0,
            });
          } else if (!inForest && sample.shrubDensity > 0.06 && groundRoll < Math.max(0.24, sample.shrubDensity * 0.65)) {
            // Scattered meadow & rocky-bench grass tufts in open areas
            out.push({
              wx,
              wz,
              species: sample.species,
              heightM: 0.48 + varS * 0.5,
              widthM: 0.85 + varS * 0.7,
              trunkRadiusM: 0,
              yaw: varS * Math.PI * 2,
              isUndergrowth: true,
              groundKind: varT > 0.62 ? 'tallGrass' : 'grass',
            });
          }
        }
        continue;
      }

      const varA = hash2D(hx, hz, seedBase + 11);
      const varB = hash2D(hx, hz, seedBase + 13);
      const varC = hash2D(hx, hz, seedBase + 31);
      const yaw = varA * Math.PI * 2;

      // Per-instance species variation: autumn variants, deadwood snags, pine/birch mixing
      let instSpecies: ForestSpeciesCode = sample.species;
      if (band === 'near') {
        const deadChance = sample.density > 0.62 ? 0.065 : sample.density > 0.28 ? 0.032 : 0.015;
        if (varC < deadChance && sample.species !== SPECIES_DWARF_PINE) {
          instSpecies = SPECIES_DEAD_TREE;
        } else if (sample.species === SPECIES_BROADLEAF && varC > 0.72) {
          instSpecies = SPECIES_AUTUMN_BROADLEAF;
        } else if (sample.species === SPECIES_CONIFER && varC > 0.88 && (sample.waterDistM ?? 999) > 12) {
          instSpecies = SPECIES_PINE;
        }
      }

      if (band === 'mid') {
        const clumpH = sample.heightM * (0.95 + varB * 0.45);
        const clumpW = clumpH * (1.25 + varA * 0.45);
        out.push({
          wx,
          wz,
          species: instSpecies,
          heightM: clumpH,
          widthM: clumpW,
          trunkRadiusM: 0,
          yaw,
          isUndergrowth: false,
        });
      } else {
        const treeH = sample.heightM * (0.72 + varB * 0.56);
        const widthRatio =
          instSpecies === SPECIES_CONIFER
            ? 0.48
            : instSpecies === SPECIES_PINE
              ? 0.52
              : instSpecies === SPECIES_DWARF_PINE
                ? 1.08
                : instSpecies === SPECIES_BIRCH
                  ? 0.62
                  : instSpecies === SPECIES_WILLOW
                    ? 0.92
                    : instSpecies === SPECIES_DEAD_TREE
                      ? 0.56
                      : 0.78;
        const treeW = treeH * widthRatio * (0.86 + varA * 0.28);
        const trunkRadiusM = instSpecies === SPECIES_DWARF_PINE
          ? 0.16
          : instSpecies === SPECIES_DEAD_TREE
            ? clamp(treeH * 0.018, 0.18, 0.45)
            : clamp(treeH * 0.022, 0.22, 0.62);

        out.push({
          wx,
          wz,
          species: instSpecies,
          heightM: treeH,
          widthM: treeW,
          trunkRadiusM,
          yaw,
          isUndergrowth: false,
        });

        // Forest-floor undergrowth tucked near trunks (denser inside mature forest cores)
        if (sample.shrubDensity > 0.20 && varB > 0.48 && out.length < maxInstances) {
          let gk: GroundFloraKind = 'fern';
          let gh = 1.0 + varA * 1.1;
          let gw = 1.4 + varA * 1.2;
          if (sample.density > 0.52 && varC > 0.78) {
            gk = 'mushroom';
            gh = 0.28 + varA * 0.26;
            gw = 0.5 + varA * 0.42;
          } else if (varC > 0.55) {
            gk = 'tallGrass';
            gh = 0.7 + varA * 0.6;
            gw = 1.05 + varA * 0.85;
          } else if (varC < 0.26) {
            gk = 'bush';
            gh = 1.15 + varA * 1.2;
            gw = 1.65 + varA * 1.3;
          }
          out.push({
            wx: wx + (jx - 0.5) * 1.6,
            wz: wz + (jz - 0.5) * 1.6,
            species: sample.species,
            heightM: gh,
            widthM: gw,
            trunkRadiusM: 0,
            yaw: (yaw + 1.1) % (Math.PI * 2),
            isUndergrowth: true,
            groundKind: gk,
          });
        }
      }
    }
  }

  return out;
}
