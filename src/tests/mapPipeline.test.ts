import { describe, expect, it } from 'vitest';
import { tileKey, worldToLatLon } from '../core/geo';
import type { RgbaImage } from '../data/types';
import { buildBiomeMask } from '../terrain/biomeMask';
import { applyHeightSliders, createCenteredOrigin } from '../terrain/heightfield';
import { buildHydrology } from '../terrain/hydrology';
import {
  BIOME_FOREST,
  BIOME_UNKNOWN,
  BIOME_WATER,
  type MapAreaOsmData,
} from '../terrain/mapTypes';

function emptyOsm(): MapAreaOsmData {
  return {
    water: [],
    woodland: [],
    areas: [],
    agricultural: [],
    coastlines: [],
    naturalBiomes: [],
  };
}

describe('map pipeline', () => {
  it('applies height sliders non-cumulatively and boosts only high ground for mountainHeight', () => {
    const original = new Float32Array([100, 120, 160, 200]);
    const depth = new Float32Array([0, 0, 0, 0]);
    const baseWater = new Float32Array([NaN, NaN, NaN, NaN]);
    const outA = new Float32Array(4);
    const surfA = new Float32Array(4);
    const outB = new Float32Array(4);
    const surfB = new Float32Array(4);

    // Apply extreme values first, then revert to neutral — must match original exactly
    applyHeightSliders(
      original, depth, baseWater, 100, 200,
      { seaLevelEnabled: true, seaLevelOffsetM: 25, heightScale: 2.5, mountainHeight: 2.0 },
      outA, surfA,
    );
    applyHeightSliders(
      original, depth, baseWater, 100, 200,
      { seaLevelEnabled: false, seaLevelOffsetM: 0, heightScale: 1.0, mountainHeight: 1.0 },
      outB, surfB,
    );
    for (let i = 0; i < 4; i++) {
      expect(outB[i]).toBeCloseTo(original[i], 4);
      expect(Number.isNaN(surfB[i])).toBe(true);
    }

    // mountainHeight affects high ground while leaving low ground untouched
    applyHeightSliders(
      original, depth, baseWater, 100, 200,
      { seaLevelEnabled: false, seaLevelOffsetM: 0, heightScale: 1.0, mountainHeight: 2.0 },
      outA, surfA,
    );
    expect(outA[0]).toBeCloseTo(100, 4);
    expect(outA[1]).toBeCloseTo(120, 4); // normH = 0.2 < 0.42
    expect(outA[2]).toBeGreaterThan(160); // normH = 0.6 in transition
    expect(outA[3]).toBeCloseTo(300, 4); // normH = 1.0 => full boost
  });

  it('gives each lake a flat level and keeps rivers flowing strictly downhill', () => {
    const gridSize = 41;
    const sizeM = 160;
    const spacingM = 4;
    const origin = createCenteredOrigin(46.5, 8.0, 13);
    const heights = new Float32Array(gridSize * gridSize);
    for (let iz = 0; iz < gridSize; iz++) {
      for (let ix = 0; ix < gridSize; ix++) {
        // Slopes downward from north (-Z, iz=0) toward south (+Z, iz=40)
        heights[iz * gridSize + ix] = 500 - iz * 2;
      }
    }

    // Square lake in the upper-west quadrant
    const lakePts = [
      worldToLatLon(-60, -60, origin),
      worldToLatLon(-12, -60, origin),
      worldToLatLon(-12, -12, origin),
      worldToLatLon(-60, -12, origin),
      worldToLatLon(-60, -60, origin),
    ];

    // River provided UPHILL (south -> north); hydrology must reverse it to flow downhill
    const riverPts = [
      worldToLatLon(36, 60, origin),
      worldToLatLon(36, 0, origin),
      worldToLatLon(36, -60, origin),
    ];

    const osm = emptyOsm();
    osm.water = [
      { id: 1, kind: 'lake', isArea: true, points: lakePts },
      { id: 2, kind: 'river', isArea: false, points: riverPts },
    ];

    const hydro = buildHydrology(heights, gridSize, sizeM, spacingM, origin, osm);
    expect(hydro.lakes.length).toBe(1);
    const lakeLevel = hydro.lakes[0].levelM;

    // All rasterized cells inside lake should be carved and share the exact flat level
    let maxLakeDepth = 0;
    let lakeCells = 0;
    for (let iz = 7; iz <= 15; iz++) {
      for (let ix = 7; ix <= 15; ix++) {
        const idx = iz * gridSize + ix;
        if (hydro.waterMask[idx] === 1 && !Number.isNaN(hydro.waterSurface[idx])) {
          expect(hydro.waterSurface[idx]).toBeCloseTo(lakeLevel, 3);
          if (hydro.waterDepth[idx] > maxLakeDepth) maxLakeDepth = hydro.waterDepth[idx];
          lakeCells++;
        }
      }
    }
    expect(lakeCells).toBeGreaterThan(0);
    expect(maxLakeDepth).toBeGreaterThan(0);

    // River must be ordered strictly downhill (non-increasing y)
    expect(hydro.rivers.length).toBe(1);
    const rPts = hydro.rivers[0].points;
    expect(rPts.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < rPts.length; i++) {
      expect(rPts[i].y).toBeLessThanOrEqual(rPts[i - 1].y + 1e-4);
    }
  });

  it('lets OSM win over imagery and fills cloud/shadow unknowns from neighbors', () => {
    const gridSize = 33;
    const sizeM = 128;
    const spacingM = 4;
    const origin = createCenteredOrigin(46.5, 8.0, 13);
    const heights = new Float32Array(gridSize * gridSize).fill(300);
    const waterMask = new Uint8Array(gridSize * gridSize);

    // Synthetic tile covering the whole square: mostly deep forest green, with a bright white cloud patch
    const imgSize = 64;
    const data = new Uint8ClampedArray(imgSize * imgSize * 4);
    for (let y = 0; y < imgSize; y++) {
      for (let x = 0; x < imgSize; x++) {
        const o = (y * imgSize + x) * 4;
        const isCloud = x > 20 && x < 44 && y > 20 && y < 44;
        if (isCloud) {
          data[o] = 245;
          data[o + 1] = 246;
          data[o + 2] = 248;
          data[o + 3] = 255;
        } else {
          data[o] = 38;
          data[o + 1] = 88;
          data[o + 2] = 42;
          data[o + 3] = 255;
        }
      }
    }
    const img: RgbaImage = { width: imgSize, height: imgSize, data };
    const imgMap = new Map<string, RgbaImage>();
    // Cover center tile + immediate neighbors to guarantee mosaic hits
    const tx0 = Math.floor(origin.originTileX);
    const ty0 = Math.floor(origin.originTileY);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        imgMap.set(tileKey(origin.z, tx0 + dx, ty0 + dy), img);
      }
    }

    // Mark a small center patch as OSM water
    for (let iz = 14; iz <= 18; iz++) {
      for (let ix = 14; ix <= 18; ix++) {
        waterMask[iz * gridSize + ix] = 1;
      }
    }

    const mask = buildBiomeMask(
      imgMap, heights, waterMask, gridSize, sizeM, spacingM, 300, 350, origin, emptyOsm(),
    );

    // No UNKNOWN cells remain
    for (let i = 0; i < mask.length; i++) {
      expect(mask[i]).not.toBe(BIOME_UNKNOWN);
    }
    // OSM water wins
    expect(mask[16 * gridSize + 16]).toBe(BIOME_WATER);
    // Cloud region filled from surrounding forest (not water)
    expect(mask[16 * gridSize + 10]).toBe(BIOME_FOREST);
    expect(mask[10 * gridSize + 16]).toBe(BIOME_FOREST);
  });
});
