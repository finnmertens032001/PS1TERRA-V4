import { describe, expect, it } from 'vitest';
import { CONFIG } from '../config';
import { tileToLatLon, type TileCoord } from '../core/geo';
import { MASK_AGRICULTURAL, MASK_NATURAL } from '../data/naturalize';
import type { DemTile, OsmChunkData, RgbaImage } from '../data/types';
import { stepPlayer, type ForestCollisionEnv, type PlayerState } from '../player/collision';
import { PlayerControls } from '../player/controls';
import { HeightSampler } from '../terrain/heightSampler';
import {
  computeForestField,
  FOREST_FIELD_SIZE,
  generateCellInstances,
  sampleForestFieldUV,
  SPECIES_BROADLEAF,
  SPECIES_CONIFER,
  SPECIES_DWARF_PINE,
  SPECIES_NONE,
  type ForestField,
  type ForestSample,
} from '../world/forestField';

const TEST_TILE: TileCoord = { z: 13, x: 4687, y: 2823 };

function makeFlatDem(tile: TileCoord, elevM: number, size = 32): DemTile {
  const heights = new Float32Array(size * size);
  heights.fill(elevM);
  return { key: `${tile.z}/${tile.x}/${tile.y}`, x: tile.x, y: tile.y, z: tile.z, width: size, height: size, heights };
}

function makeTexturedSat(size: number, rBase: number, gBase: number, bBase: number, jitter = 12): RgbaImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const d = ((x * 7 + y * 13) % 5) - 2;
      data[o] = Math.max(0, Math.min(255, rBase + d * (jitter * 0.35)));
      data[o + 1] = Math.max(0, Math.min(255, gBase + d * (jitter * 0.5)));
      data[o + 2] = Math.max(0, Math.min(255, bBase + d * (jitter * 0.25)));
      data[o + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

function meanDensity(field: ForestField): number {
  let sum = 0;
  for (let i = 0; i < field.density.length; i++) sum += field.density[i] / 255;
  return sum / field.density.length;
}

function countSpecies(field: ForestField, sp: number): number {
  let c = 0;
  for (let i = 0; i < field.species.length; i++) if (field.species[i] === sp) c++;
  return c;
}

describe('computeForestField', () => {
  it('assigns high density and broadleaf/mixed species to dark lowland green imagery', () => {
    const field = computeForestField({
      tile: TEST_TILE,
      satActive: makeTexturedSat(128, 32, 62, 26, 16),
      dem: makeFlatDem(TEST_TILE, 420),
      treeLineM: 1800,
    });
    expect(field.size).toBe(FOREST_FIELD_SIZE);
    expect(meanDensity(field)).toBeGreaterThan(0.5);
    expect(countSpecies(field, SPECIES_BROADLEAF) + countSpecies(field, SPECIES_CONIFER)).toBeGreaterThan(
      field.species.length * 0.6,
    );
  });

  it('zeroes density above treeline and produces dwarf pine krummholz just below treeline', () => {
    const above = computeForestField({
      tile: TEST_TILE,
      satActive: makeTexturedSat(128, 34, 64, 28, 14),
      dem: makeFlatDem(TEST_TILE, 1900),
      treeLineM: 1800,
    });
    expect(meanDensity(above)).toBe(0);
    expect(countSpecies(above, SPECIES_NONE)).toBe(above.species.length);

    const krummholz = computeForestField({
      tile: TEST_TILE,
      satActive: makeTexturedSat(128, 36, 68, 30, 14),
      dem: makeFlatDem(TEST_TILE, 1620), // 0.90 * 1800
      treeLineM: 1800,
    });
    expect(countSpecies(krummholz, SPECIES_DWARF_PINE)).toBeGreaterThan(krummholz.species.length * 0.4);
  });

  it('excludes steep slopes >= 45 degrees', () => {
    const size = 32;
    const heights = new Float32Array(size * size);
    // Tile is ~3.3km across -> ~103m per DEM pixel. Raise 140m per pixel => ~53 deg slope everywhere.
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        heights[y * size + x] = 400 + x * 140;
      }
    }
    const cliffDem: DemTile = {
      key: `${TEST_TILE.z}/${TEST_TILE.x}/${TEST_TILE.y}`,
      x: TEST_TILE.x,
      y: TEST_TILE.y,
      z: TEST_TILE.z,
      width: size,
      height: size,
      heights,
    };
    const field = computeForestField({
      tile: TEST_TILE,
      satActive: makeTexturedSat(128, 34, 64, 28, 14),
      dem: cliffDem,
      treeLineM: 2500,
    });
    expect(meanDensity(field)).toBe(0);
  });

  it('keeps rewilded farmland sparse with higher shrub cover unless bordered by forest', () => {
    const size = 128;
    const sat = makeTexturedSat(size, 62, 106, 52, 8);
    const mask = new Uint8Array(size * size);
    mask.fill(MASK_AGRICULTURAL);
    const field = computeForestField({
      tile: TEST_TILE,
      satActive: sat,
      dem: makeFlatDem(TEST_TILE, 500),
      treeLineM: 1800,
      mask,
    });
    expect(meanDensity(field)).toBeLessThan(0.32);

    let shrubSum = 0;
    for (let i = 0; i < field.shrubDensity.length; i++) shrubSum += field.shrubDensity[i] / 255;
    expect(shrubSum / field.shrubDensity.length).toBeGreaterThan(0.35);

    // Compare against a pure natural forest tile with empty mask
    const natMask = new Uint8Array(size * size);
    natMask.fill(MASK_NATURAL);
    const naturalField = computeForestField({
      tile: TEST_TILE,
      satActive: makeTexturedSat(size, 32, 62, 26, 16),
      dem: makeFlatDem(TEST_TILE, 500),
      treeLineM: 1800,
      mask: natMask,
    });
    expect(meanDensity(naturalField)).toBeGreaterThan(meanDensity(field) + 0.3);
  });

  it('boosts OSM woodland polygons and clears OSM lake water polygons', () => {
    const nw = tileToLatLon(TEST_TILE.x, TEST_TILE.y, TEST_TILE.z);
    const se = tileToLatLon(TEST_TILE.x + 1, TEST_TILE.y + 1, TEST_TILE.z);
    const midLat = (nw.lat + se.lat) * 0.5;
    const midLon = (nw.lon + se.lon) * 0.5;

    const osm: OsmChunkData = {
      key: `${TEST_TILE.z}/${TEST_TILE.x}/${TEST_TILE.y}`,
      roads: [],
      buildings: [],
      water: [
        {
          id: 10,
          kind: 'lake',
          isArea: true,
          points: [
            { lat: nw.lat - (nw.lat - midLat) * 0.1, lon: nw.lon + (midLon - nw.lon) * 0.1 },
            { lat: nw.lat - (nw.lat - midLat) * 0.1, lon: midLon },
            { lat: midLat, lon: midLon },
            { lat: midLat, lon: nw.lon + (midLon - nw.lon) * 0.1 },
            { lat: nw.lat - (nw.lat - midLat) * 0.1, lon: nw.lon + (midLon - nw.lon) * 0.1 },
          ],
        },
      ],
      woodland: [
        {
          id: 20,
          kind: 'forest',
          polygon: [
            { lat: midLat, lon: midLon },
            { lat: midLat, lon: se.lon - (se.lon - midLon) * 0.1 },
            { lat: se.lat + (midLat - se.lat) * 0.1, lon: se.lon - (se.lon - midLon) * 0.1 },
            { lat: se.lat + (midLat - se.lat) * 0.1, lon: midLon },
          ],
        },
      ],
    };

    // Light tan/meadow imagery where only OSM forest should raise canopy
    const field = computeForestField({
      tile: TEST_TILE,
      satActive: makeTexturedSat(128, 115, 110, 82, 4),
      dem: makeFlatDem(TEST_TILE, 550),
      treeLineM: 1800,
      osm,
    });
    const lakeSample = sampleForestFieldUV(field, 0.25, 0.25);
    const forestSample = sampleForestFieldUV(field, 0.75, 0.75);
    expect(lakeSample.density).toBe(0);
    expect(forestSample.density).toBeGreaterThan(0.65);
  });
});

describe('generateCellInstances', () => {
  const sampleConifer = (): ForestSample => ({
    density: 0.85,
    species: SPECIES_CONIFER,
    heightM: 22,
    shrubDensity: 0.45,
  });
  const sampleDenseConifer = (): ForestSample => ({
    density: 0.92,
    species: SPECIES_CONIFER,
    heightM: 24,
    shrubDensity: 0.35,
  });

  it('is strictly deterministic across repeated invocations', () => {
    const a = generateCellInstances({
      cellX: 3,
      cellZ: -4,
      cellSizeM: 64,
      band: 'near',
      densityScale: 1.0,
      maxInstances: 1400,
      sampleAt: sampleConifer,
    });
    const b = generateCellInstances({
      cellX: 3,
      cellZ: -4,
      cellSizeM: 64,
      band: 'near',
      densityScale: 1.0,
      maxInstances: 1400,
      sampleAt: sampleConifer,
    });
    expect(a).toEqual(b);
  });

  it('produces dense realistic stands in NEAR band (~1 tree per 4-7 m^2) and respects caps', () => {
    const near = generateCellInstances({
      cellX: 0,
      cellZ: 0,
      cellSizeM: 64,
      band: 'near',
      densityScale: 1.0,
      maxInstances: 1400,
      sampleAt: sampleDenseConifer,
    });
    const trees = near.filter((i) => !i.isUndergrowth);
    // 64x64 = 4096 m^2 -> ~650-850 trees (~1 tree per 5-6 m^2)
    expect(trees.length).toBeGreaterThan(550);

    const capped = generateCellInstances({
      cellX: 0,
      cellZ: 0,
      cellSizeM: 64,
      band: 'near',
      densityScale: 1.0,
      maxInstances: 50,
      sampleAt: sampleDenseConifer,
    });
    expect(capped.length).toBeLessThanOrEqual(50);

    const mid = generateCellInstances({
      cellX: 0,
      cellZ: 0,
      cellSizeM: 128,
      band: 'mid',
      densityScale: 1.0,
      maxInstances: 300,
      sampleAt: sampleDenseConifer,
    });
    expect(mid.every((m) => !m.isUndergrowth && m.trunkRadiusM === 0)).toBe(true);
    expect(mid.length).toBeGreaterThan(40);
    expect(mid.length).toBeLessThan(120);
  });
});

describe('forest collision & undergrowth slowdown', () => {
  it('pushes player out of tree trunks and slows walking in thick undergrowth', () => {
    const sampler = new HeightSampler();
    const controls = {
      yaw: 0,
      pitch: 0,
      flyMode: false,
      input: {
        forward: true,
        back: false,
        left: false,
        right: false,
        run: false,
        jump: false,
        descend: false,
      },
    } as unknown as PlayerControls;

    const envClear: ForestCollisionEnv = {
      collectTrunks: (_px, _pz, _r, out) => {
        out.length = 0;
        out.push({ x: 0, z: -0.3, radius: 0.45 });
      },
      shrubDensityAt: () => 0,
    };
    const envThick: ForestCollisionEnv = {
      collectTrunks: (_px, _pz, _r, out) => {
        out.length = 0;
      },
      shrubDensityAt: () => 0.9,
    };

    const p1: PlayerState = {
      x: 0,
      y: CONFIG.PLAYER_EYE_HEIGHT_M,
      z: 0,
      vy: 0,
      grounded: true,
      waitingForTerrain: false,
      slopeDeg: 0,
    };
    stepPlayer(p1, controls, sampler, CONFIG, 0.05, 0, envClear);
    // Trunk at (0, -0.3) with radius 0.45 + player 0.42 = 0.87m min distance
    const distFromTrunk = Math.hypot(p1.x - 0, p1.z - -0.3);
    expect(distFromTrunk).toBeGreaterThanOrEqual(0.86);

    const pOpen: PlayerState = {
      x: 10,
      y: CONFIG.PLAYER_EYE_HEIGHT_M,
      z: 0,
      vy: 0,
      grounded: true,
      waitingForTerrain: false,
      slopeDeg: 0,
    };
    const pBrush: PlayerState = { ...pOpen };
    stepPlayer(pOpen, controls, sampler, CONFIG, 0.05, 0);
    stepPlayer(pBrush, controls, sampler, CONFIG, 0.05, 0, envThick);
    expect(Math.abs(pBrush.z)).toBeLessThan(Math.abs(pOpen.z));
  });
});
