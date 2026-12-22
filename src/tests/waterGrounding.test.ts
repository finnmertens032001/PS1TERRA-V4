/**
 * Data-level water grounding tests verifying ZERO validator violations at ALL LOD levels (0, 1, 2):
 * - Side slope (river traversing steep tilted valley wall)
 * - Sharp bend (outer bend deeper than inner bend, zero floating edges)
 * - Confluence (strictly non-increasing network across junctions)
 * - Two close rivers at different heights
 * - Erosion = 0 still carves real beds
 * - Flat plain avoids artificial trenching
 * - Narrow 8 m creek stays continuous across chunk/tile borders
 * - Pond/lake level never exceeds lowest rim & deepens away from shore
 * - 4 m water-tile vegetation exclusion across tile boundaries
 */

import { describe, expect, it } from 'vitest';
import { buildAdaptiveChunkGeometry, sampleAdaptiveChunkSurfaceHeight } from '../terrain/chunkLodBuilder';
import { buildRiversAndCarve } from '../terrain/flowHydrology';
import { sampleHeightfieldWorld } from '../terrain/heightfield';
import {
  BIOME_GRASS,
  DEFAULT_MAP_SLIDERS,
  type MapRiverPath,
  type UserPondEdit,
} from '../terrain/mapTypes';
import { depthFromWidth, sampleRiverProfile, smoothRiverPath } from '../terrain/riverGeometry';
import {
  indexWaterTiles,
  MIN_VISIBLE_RIVER_WIDTH_M,
  sampleWaterTilesWithMargin,
  WATER_EDGE_TUCK_M,
} from '../terrain/waterTiles';
import { validateWater } from '../terrain/waterValidator';

function makeWorld(sizeM = 512, spacingM = 4) {
  const gridSize = Math.round(sizeM / spacingM) + 1;
  return { sizeM, spacingM, gridSize, total: gridSize * gridSize };
}

function finalizeManualRiver(
  id: number,
  rawPts: Array<{ x: number; z: number; widthM: number; depthM?: number; speed?: number; slope?: number }>,
  sampleElev: (wx: number, wz: number) => number,
  sizeM: number,
  depthScale = 1.0,
): MapRiverPath {
  const riverClass = rawPts[0].widthM >= 130 ? 'main' : rawPts[0].widthM >= 14 ? 'river' : 'stream';
  const pts = rawPts.map((p) => ({
    x: p.x,
    z: p.z,
    y: sampleElev(p.x, p.z) - 0.4,
    widthM: p.widthM,
    depthM: p.depthM ?? depthFromWidth(p.widthM, riverClass, depthScale),
    speed: p.speed ?? 1.2,
    slope: p.slope ?? 0.02,
  }));
  const smoothed = smoothRiverPath(pts, 2.5, sampleElev);
  const profiled = sampleRiverProfile(smoothed, sampleElev, MIN_VISIBLE_RIVER_WIDTH_M, sizeM * 0.5, 8);
  const finalPts = profiled.points;
  for (let i = 1; i < finalPts.length; i++) {
    if (finalPts[i].y > finalPts[i - 1].y) finalPts[i].y = finalPts[i - 1].y;
  }
  return { id, riverClass, points: finalPts };
}

function assertZeroViolationsAtAllLods(
  res: ReturnType<typeof buildRiversAndCarve>,
  gridSize: number,
  sizeM: number,
): void {
  expect(res.waterTiles).toBeDefined();
  expect(res.waterTileMeta).toBeDefined();
  expect(res.waterTiles!.length).toBeGreaterThan(0);

  // 1. Validate against exact 4 m heightfield
  const exactRes = validateWater(
    res.rivers,
    (wx, wz) => sampleHeightfieldWorld(res.heights, gridSize, sizeM, wx, wz),
    res.waterTiles,
    undefined,
    { isoBiasM: WATER_EDGE_TUCK_M },
  );
  expect(exactRes.counts).toEqual({ total: 0, floatingEdge: 0, shallowBed: 0, uphill: 0 });

  // 2. Validate against rendered adaptive chunk mesh geometry at LOD 0, LOD 1, AND LOD 2
  const tileMap = indexWaterTiles(res.waterTileMeta!, res.waterTiles!);
  for (const coarseSeg of [64, 32, 16]) {
    const chunkGeo = buildAdaptiveChunkGeometry({
      heights: res.heights,
      gridSize,
      worldSizeM: sizeM,
      minX: -sizeM * 0.5,
      minZ: -sizeM * 0.5,
      chunkSizeM: sizeM,
      coarseSeg,
      waterTileMeta: res.waterTileMeta,
      waterTileMap: tileMap,
      fineStepM: 4,
      skirtDepthM: 12,
    });
    const lodTerrainAt = (wx: number, wz: number) =>
      sampleAdaptiveChunkSurfaceHeight(chunkGeo, wx, wz) ??
      sampleHeightfieldWorld(res.heights, gridSize, sizeM, wx, wz);

    const lodRes = validateWater(res.rivers, lodTerrainAt, res.waterTiles, undefined, {
      isoBiasM: WATER_EDGE_TUCK_M,
    });
    expect(lodRes.counts).toEqual({ total: 0, floatingEdge: 0, shallowBed: 0, uphill: 0 });
  }
}

describe('water grounding & validator', () => {
  it('grounds a river crossing a steep side slope with zero violations at LOD 0, 1, and 2', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total);
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    for (let z = 0; z < gridSize; z++) {
      const wz = -sizeM * 0.5 + z * spacingM;
      for (let x = 0; x < gridSize; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        // Strong cross-slope in X (18%) + gentle downhill drop in Z (4%)
        orig[z * gridSize + x] = 120 + wx * 0.18 - wz * 0.04;
      }
    }
    const sampleElev = (wx: number, wz: number) => sampleHeightfieldWorld(orig, gridSize, sizeM, wx, wz);
    const river = finalizeManualRiver(
      1,
      [
        { x: -10, z: -220, widthM: 16 },
        { x: 0, z: -70, widthM: 18 },
        { x: 10, z: 70, widthM: 18 },
        { x: 15, z: 220, widthM: 20 },
      ],
      sampleElev,
      sizeM,
    );

    const res = buildRiversAndCarve(
      null, orig, biome, gridSize, sizeM, spacingM, 50, 200,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 0 }, // erosion = 0 still requires real bed!
      [river],
    );

    assertZeroViolationsAtAllLods(res, gridSize, sizeM);
  });

  it('grounds a sharp bend, deepens the outside bank, and yields zero violations at LOD 0, 1, and 2', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total);
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    for (let z = 0; z < gridSize; z++) {
      const wz = -sizeM * 0.5 + z * spacingM;
      for (let x = 0; x < gridSize; x++) {
        orig[z * gridSize + x] = 100 - wz * 0.02;
      }
    }
    const sampleElev = (wx: number, wz: number) => sampleHeightfieldWorld(orig, gridSize, sizeM, wx, wz);
    const river = finalizeManualRiver(
      2,
      [
        { x: -120, z: -180, widthM: 28 },
        { x: -20, z: -120, widthM: 28 },
        { x: 90, z: 0, widthM: 28 },
        { x: -20, z: 120, widthM: 28 },
        { x: -120, z: 180, widthM: 28 },
      ],
      sampleElev,
      sizeM,
    );

    const res = buildRiversAndCarve(
      null, orig, biome, gridSize, sizeM, spacingM, 70, 130,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 0.4 },
      [river],
    );

    assertZeroViolationsAtAllLods(res, gridSize, sizeM);

    // Find rightmost bend apex and confirm outer (+X) side bed is deeper than inner (-X) side
    let apex = river.points[0];
    for (const p of river.points) {
      if (p.x > apex.x) apex = p;
    }
    const outerH = sampleHeightfieldWorld(res.heights, gridSize, sizeM, apex.x + 8, apex.z);
    const innerH = sampleHeightfieldWorld(res.heights, gridSize, sizeM, apex.x - 8, apex.z);
    expect(outerH).toBeLessThan(innerH);
  });

  it('grounds a confluence with strictly non-increasing levels and zero violations at LOD 0, 1, and 2', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total);
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    for (let z = 0; z < gridSize; z++) {
      const wz = -sizeM * 0.5 + z * spacingM;
      for (let x = 0; x < gridSize; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        orig[z * gridSize + x] = 90 - wz * 0.03 + Math.abs(wx) * 0.05;
      }
    }
    const sampleElev = (wx: number, wz: number) => sampleHeightfieldWorld(orig, gridSize, sizeM, wx, wz);

    const mainRiver = finalizeManualRiver(
      10,
      [
        { x: 0, z: -220, widthM: 24 },
        { x: 0, z: 0, widthM: 28 },
        { x: 0, z: 220, widthM: 34 },
      ],
      sampleElev,
      sizeM,
    );
    const junctionY = mainRiver.points.reduce((best, p) => (Math.abs(p.z) < Math.abs(best.z) ? p : best)).y;

    const tribLeft = finalizeManualRiver(
      11,
      [
        { x: -180, z: -120, widthM: 8 }, // narrow creek
        { x: -80, z: -50, widthM: 10 },
        { x: 0, z: 0, widthM: 12 },
      ],
      sampleElev,
      sizeM,
    );
    tribLeft.points[tribLeft.points.length - 1].y = Math.min(tribLeft.points[tribLeft.points.length - 1].y, junctionY);
    for (let i = tribLeft.points.length - 2; i >= 0; i--) {
      if (tribLeft.points[i].y < tribLeft.points[i + 1].y) {
        tribLeft.points[i].y = tribLeft.points[i + 1].y;
      }
    }

    const res = buildRiversAndCarve(
      null, orig, biome, gridSize, sizeM, spacingM, 50, 140,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 0 },
      [mainRiver, tribLeft],
    );

    assertZeroViolationsAtAllLods(res, gridSize, sizeM);
  });

  it('handles two close rivers at different heights without pulling the higher channel down', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total);
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    for (let z = 0; z < gridSize; z++) {
      for (let x = 0; x < gridSize; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        orig[z * gridSize + x] = wx < 0 ? 110 : 98;
      }
    }
    const sampleElev = (wx: number, wz: number) => sampleHeightfieldWorld(orig, gridSize, sizeM, wx, wz);

    const highRiver = finalizeManualRiver(
      20,
      [
        { x: -18, z: -200, widthM: 12 },
        { x: -18, z: 200, widthM: 12 },
      ],
      sampleElev,
      sizeM,
    );
    const lowRiver = finalizeManualRiver(
      21,
      [
        { x: 18, z: -200, widthM: 12 },
        { x: 18, z: 200, widthM: 12 },
      ],
      sampleElev,
      sizeM,
    );

    const res = buildRiversAndCarve(
      null, orig, biome, gridSize, sizeM, spacingM, 80, 130,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 0 },
      [highRiver, lowRiver],
    );

    assertZeroViolationsAtAllLods(res, gridSize, sizeM);
    // Confirm the higher river kept its elevated surface rather than collapsing to the lower river
    const tileMap = indexWaterTiles(res.waterTileMeta!, res.waterTiles!);
    expect(sampleWaterTilesWithMargin(res.waterTileMeta!, tileMap, -18, 0, 16)).toBeLessThan(0);
    expect(sampleWaterTilesWithMargin(res.waterTileMeta!, tileMap, 18, 0, 16)).toBeLessThan(0);
  });

  it('keeps flat plains free of forced trenching and enforces pond lowest rim & deepening', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total).fill(50);
    // Lower one rim point on the east edge of the pond to 46 m
    for (let z = 0; z < gridSize; z++) {
      const wz = -sizeM * 0.5 + z * spacingM;
      for (let x = 0; x < gridSize; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        const dRim = Math.hypot(wx - 48, wz);
        if (dRim < 18) orig[z * gridSize + x] = 46;
      }
    }
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    const sampleElev = (wx: number, wz: number) => sampleHeightfieldWorld(orig, gridSize, sizeM, wx, wz);

    // Narrow 8 m creek across flat plain must NOT dig a deep trench
    const creek = finalizeManualRiver(
      30,
      [
        { x: -180, z: -150, widthM: 8 },
        { x: 180, z: -150, widthM: 8 },
      ],
      sampleElev,
      sizeM,
    );
    expect(creek.points[creek.points.length - 1].y).toBeGreaterThanOrEqual(49.5);

    const pondEdit: UserPondEdit = {
      id: 'pond-rim',
      type: 'pond',
      mode: 'circle',
      center: { x: 0, z: 0 },
      radiusM: 48,
      outline: [],
      depthM: 2.5,
    };

    const res = buildRiversAndCarve(
      null, orig, biome, gridSize, sizeM, spacingM, 40, 60,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 0 },
      [creek],
      undefined,
      [pondEdit],
    );

    expect(res.lakes.length).toBe(1);
    // Pond water level must never exceed its lowest rim (46 m)
    expect(res.lakes[0].levelM).toBeLessThanOrEqual(46.0);
    // Pond deepens away from shore
    const centerH = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 0, 0);
    const edgeH = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 38, 0);
    expect(centerH).toBeLessThan(edgeH);
    assertZeroViolationsAtAllLods(res, gridSize, sizeM);

    // Neighbor-aware 4 m water-tile query detects the narrow creek near tile edges
    const tileMap = indexWaterTiles(res.waterTileMeta!, res.waterTiles!);
    expect(sampleWaterTilesWithMargin(res.waterTileMeta!, tileMap, 0, -148, 18)).toBeLessThan(4);
    expect(sampleWaterTilesWithMargin(res.waterTileMeta!, tileMap, 0, 220, 18)).toBeGreaterThan(18);
  });

  it('prevents levee walls, rock spires, underwater capsule steps, and tri bloat on a wide river slope break', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total);
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    // Flat-ish upstream plateau (z < 0), steep drop downstream (z > 0), gentle cross-slope in X
    for (let z = 0; z < gridSize; z++) {
      const wz = -sizeM * 0.5 + z * spacingM;
      for (let x = 0; x < gridSize; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        const longY = wz <= 0 ? 600 - wz * 0.01 : 600 - wz * 0.14;
        orig[z * gridSize + x] = longY + wx * 0.02;
      }
    }
    const sampleElev = (wx: number, wz: number) => sampleHeightfieldWorld(orig, gridSize, sizeM, wx, wz);
    const river = finalizeManualRiver(
      40,
      [
        { x: 0, z: -240, widthM: 320 },
        { x: 0, z: 0, widthM: 320 },
        { x: 0, z: 60, widthM: 320 },
        { x: 0, z: 240, widthM: 320 },
      ],
      sampleElev,
      sizeM,
    );

    const res = buildRiversAndCarve(
      null, orig, biome, gridSize, sizeM, spacingM, 550, 620,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 1.0 },
      [river],
    );

    // 1. Check cross-section right at z = 0 and z = 60 for NO sharp levee wall or rock spire
    for (const zCheck of [0, 60]) {
      const h164 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 164, zCheck);
      const h168 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 168, zCheck);
      const h172 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 172, zCheck);
      const h176 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 176, zCheck);
      expect(Math.abs(h168 - h164)).toBeLessThan(1.8);
      expect(Math.abs(h172 - h168)).toBeLessThan(1.8);
      expect(Math.abs(h176 - h172)).toBeLessThan(1.8);

      // No underwater capsule endcap cliff step inside the river edge
      const h152 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 152, zCheck);
      const h156 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 156, zCheck);
      const h160 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 160, zCheck);
      expect(Math.abs(h156 - h152)).toBeLessThan(2.0);
      expect(Math.abs(h160 - h156)).toBeLessThan(2.0);
    }

    // Confirm bank right at (164, 60) isn't pushed high above local water surface by upstream endcap
    const surf60 = river.points.reduce((best, p) => (Math.abs(p.z - 60) < Math.abs(best.z - 60) ? p : best)).y;
    const hBank60 = sampleHeightfieldWorld(res.heights, gridSize, sizeM, 164, 60);
    expect(hBank60 - surf60).toBeLessThan(2.0);

    // 2. Zero validator violations at LOD 0, 1, and 2
    assertZeroViolationsAtAllLods(res, gridSize, sizeM);

    // 3. Verify adaptive shoreline-only subdivision slashes wide-river chunk triangle counts
    const tileMap = indexWaterTiles(res.waterTileMeta!, res.waterTiles!);
    const lod1 = buildAdaptiveChunkGeometry({
      heights: res.heights,
      gridSize,
      worldSizeM: sizeM,
      minX: -sizeM * 0.5,
      minZ: -sizeM * 0.5,
      chunkSizeM: sizeM,
      coarseSeg: 32,
      waterTileMeta: res.waterTileMeta,
      waterTileMap: tileMap,
      fineStepM: 4,
      skirtDepthM: 12,
    });
    const lod2 = buildAdaptiveChunkGeometry({
      heights: res.heights,
      gridSize,
      worldSizeM: sizeM,
      minX: -sizeM * 0.5,
      minZ: -sizeM * 0.5,
      chunkSizeM: sizeM,
      coarseSeg: 16,
      waterTileMeta: res.waterTileMeta,
      waterTileMap: tileMap,
      fineStepM: 4,
      skirtDepthM: 12,
    });
    expect(lod1.triangles).toBeLessThan(6500);
    expect(lod2.triangles).toBeLessThan(6500);
  });

  it('produces smooth water across a 3-reach wide-river & narrow-tributary confluence with zero circular endcap cliffs', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total);
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    for (let z = 0; z < gridSize; z++) {
      const wz = -sizeM * 0.5 + z * spacingM;
      for (let x = 0; x < gridSize; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        orig[z * gridSize + x] = 700 - wz * 0.04 + Math.max(0, wx) * 0.03;
      }
    }
    const mainUp: MapRiverPath = {
      id: 50,
      riverClass: 'main',
      points: [
        { x: -160, z: -80, y: 702, widthM: 140, depthM: 4, speed: 1, slope: 0.04 },
        { x: -80, z: -40, y: 698, widthM: 140, depthM: 4, speed: 1, slope: 0.04 },
        { x: 0, z: 0, y: 694, widthM: 140, depthM: 4, speed: 1, slope: 0.04 },
      ],
    };
    const trib: MapRiverPath = {
      id: 51,
      riverClass: 'stream',
      points: [
        { x: 160, z: 10, y: 702, widthM: 18, depthM: 1.5, speed: 1, slope: 0.04 },
        { x: 120, z: 7.5, y: 698, widthM: 18, depthM: 1.5, speed: 1, slope: 0.04 },
        { x: 88, z: 5.5, y: 695.5, widthM: 18, depthM: 1.5, speed: 1, slope: 0.04 },
        { x: 80, z: 5, y: 694, widthM: 18, depthM: 1.5, speed: 1, slope: 0.04 },
        { x: 40, z: 2.5, y: 694, widthM: 18, depthM: 1.5, speed: 1, slope: 0.04 },
        { x: 0, z: 0, y: 694, widthM: 18, depthM: 1.5, speed: 1, slope: 0.04 },
      ],
    };
    const mainDown: MapRiverPath = {
      id: 52,
      riverClass: 'main',
      points: [
        { x: 0, z: 0, y: 694, widthM: 160, depthM: 4.5, speed: 1, slope: 0.04 },
        { x: -40, z: 80, y: 690, widthM: 160, depthM: 4.5, speed: 1, slope: 0.04 },
        { x: -80, z: 160, y: 686, widthM: 160, depthM: 4.5, speed: 1, slope: 0.04 },
      ],
    };

    const res = buildRiversAndCarve(
      null, orig, biome, gridSize, sizeM, spacingM, 660, 720,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 0.5 },
      [mainUp, trib, mainDown],
    );

    // Every adjacent wet pixel across ALL water tiles (including the bend & tributary mouth)
    // must transition smoothly — no 3.5 m circular endcap waterfalls!
    let maxAdjJump = 0;
    for (const tile of res.waterTiles!) {
      const n = tile.gridSize;
      for (let iz = 1; iz < n - 1; iz++) {
        for (let ix = 1; ix < n - 1; ix++) {
          const i = iz * n + ix;
          if (tile.sdf[i] > 0) continue;
          const y = tile.level[i];
          if (Number.isNaN(y)) continue;
          for (const ni of [i - 1, i + 1, i - n, i + n]) {
            if (tile.sdf[ni] > 0 || Number.isNaN(tile.level[ni])) continue;
            const d = Math.abs(y - tile.level[ni]);
            if (d > maxAdjJump) maxAdjJump = d;
          }
        }
      }
    }
    expect(maxAdjJump).toBeLessThan(0.75);

    // Zero validator violations at LOD 0, 1, and 2
    assertZeroViolationsAtAllLods(res, gridSize, sizeM);
  });

  it('never creates single-vertex shoreline spires when banks dip right around WATER_EDGE_TUCK_M', () => {
    const { sizeM, spacingM, gridSize, total } = makeWorld(512, 4);
    const orig = new Float32Array(total);
    const biome = new Uint8Array(total).fill(BIOME_GRASS);
    for (let z = 0; z < gridSize; z++) {
      const wz = -sizeM * 0.5 + z * spacingM;
      for (let x = 0; x < gridSize; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        // Sloping bank with localized dips along the river margin (classic edge-tuck trigger)
        const base = 620 - wz * 0.025 + Math.max(0, Math.abs(wx) - 18) * 0.08;
        const dip = Math.abs(Math.abs(wx) - 12.2) < 4.5 ? -1.4 : 0;
        orig[z * gridSize + x] = base + dip;
      }
    }
    const river: MapRiverPath = {
      id: 77,
      riverClass: 'river',
      points: [
        { x: 0, z: -200, y: 625.0, widthM: 20, depthM: 2.8, speed: 1.4, slope: 0.025 },
        { x: 0, z: -80, y: 622.0, widthM: 20, depthM: 2.8, speed: 1.4, slope: 0.025 },
        { x: 0, z: 0, y: 620.0, widthM: 20, depthM: 2.8, speed: 1.4, slope: 0.025 },
        { x: 0, z: 80, y: 618.0, widthM: 20, depthM: 2.8, speed: 1.4, slope: 0.025 },
        { x: 0, z: 200, y: 615.0, widthM: 20, depthM: 2.8, speed: 1.4, slope: 0.025 },
      ],
    };
    const pond: UserPondEdit = {
      id: 'pond-spike-check',
      type: 'pond',
      mode: 'circle',
      center: { x: 48, z: 20 },
      radiusM: 32,
      outline: [],
      depthM: 4.5,
    };

    const res = buildRiversAndCarve(
      null,
      orig,
      biome,
      gridSize,
      sizeM,
      spacingM,
      605,
      650,
      { ...DEFAULT_MAP_SLIDERS, erosionStrength: 0.5 },
      [river],
      undefined,
      [pond],
    );

    // Check every interior dry cell: prominence above its dry 4-neighbors must remain gentle
    // (never a +8..15 m 1-cell needle jutting above flat/sloping bank neighbors).
    let maxSpikeProminence = 0;
    for (let z = 2; z < gridSize - 2; z++) {
      const row = z * gridSize;
      for (let x = 2; x < gridSize - 2; x++) {
        const i = row + x;
        if (!Number.isNaN(res.waterSurface[i])) continue;
        const h = res.heights[i];
        let sum = 0;
        let cnt = 0;
        for (const ni of [i - 1, i + 1, i - gridSize, i + gridSize]) {
          if (Number.isNaN(res.waterSurface[ni])) {
            sum += res.heights[ni];
            cnt++;
          }
        }
        if (cnt >= 2) {
          const prom = h - sum / cnt;
          if (prom > maxSpikeProminence) maxSpikeProminence = prom;
        }
      }
    }
    expect(maxSpikeProminence).toBeLessThan(1.2);
    assertZeroViolationsAtAllLods(res, gridSize, sizeM);
  });
});
