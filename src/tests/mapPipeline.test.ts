import { describe, expect, it } from 'vitest';
import { tileKey } from '../core/geo';
import type { RgbaImage } from '../data/types';
import { buildBiomeAndColorTemplate } from '../terrain/biomeMask';
import {
  buildFlowAnalysisFromGrid,
  buildRiversAndCarve,
} from '../terrain/flowHydrology';
import { applyHeightSliders, createCenteredOrigin } from '../terrain/heightfield';
import {
  BANK_GRAVEL,
  BANK_NONE,
  BANK_REEDS,
  BANK_ROCK,
  BANK_SAND,
  BIOME_FOREST,
  BIOME_GRASS,
  BIOME_UNKNOWN,
  DEFAULT_MAP_SLIDERS,
} from '../terrain/mapTypes';
import {
  classifyRiver,
  defaultWidthForClass,
  depthFromWidth,
  measureRealRiverWidth,
  smoothRiverPath,
} from '../terrain/riverGeometry';
import {
  computeFillLake,
  computePondLake,
  computeUserRiverPath,
} from '../terrain/waterEdits';
import { buildWaterMeshFromSdf } from '../terrain/waterMeshBuilder';
import { buildUnifiedWaterField, sampleWaterSdfWorld } from '../terrain/waterSdf';
import {
  buildSparseWaterTiles,
  indexWaterTiles,
  MIN_VISIBLE_RIVER_WIDTH_M,
  sampleWaterTilesWorld,
} from '../terrain/waterTiles';

describe('heightmap-only map pipeline & automatic hydrology', () => {
  it('applies height sliders non-cumulatively and boosts only high ground for mountainHeight', () => {
    const original = new Float32Array([100, 120, 160, 200]);
    const depth = new Float32Array([0, 0, 0, 0]);
    const baseWater = new Float32Array([NaN, NaN, NaN, NaN]);
    const outA = new Float32Array(4);
    const surfA = new Float32Array(4);
    const outB = new Float32Array(4);
    const surfB = new Float32Array(4);

    applyHeightSliders(
      original, depth, baseWater, 100, 200,
      { ...DEFAULT_MAP_SLIDERS, seaLevelEnabled: true, seaLevelOffsetM: 25, heightScale: 2.5, mountainHeight: 2.0 },
      outA, surfA,
    );
    applyHeightSliders(
      original, depth, baseWater, 100, 200,
      { ...DEFAULT_MAP_SLIDERS },
      outB, surfB,
    );
    for (let i = 0; i < 4; i++) {
      expect(outB[i]).toBeCloseTo(original[i], 4);
      expect(Number.isNaN(surfB[i])).toBe(true);
    }

    applyHeightSliders(
      original, depth, baseWater, 100, 200,
      { ...DEFAULT_MAP_SLIDERS, mountainHeight: 2.0 },
      outA, surfA,
    );
    expect(outA[0]).toBeCloseTo(100, 4);
    expect(outA[1]).toBeCloseTo(120, 4);
    expect(outA[2]).toBeGreaterThan(160);
    expect(outA[3]).toBeCloseTo(300, 4);
  });

  it('fills depressions, accumulates flow across a basin, carves downhill rivers & assigns banks', () => {
    // 64x64 synthetic coarse basin (35x35 km): V-shaped valley sloping north -> south with a depression trap
    const n = 64;
    const coarse = new Float32Array(n * n);
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const dx = Math.abs(x - n * 0.5);
        // Steep walls toward sides + gentle downward slope toward z=n-1
        let h = 900 - z * 11 + dx * dx * 0.55;
        // Put a deep artificial sinkhole inside the valley to verify priority-flood fills it
        if (Math.hypot(x - n * 0.5, z - 28) < 4) h -= 90;
        coarse[z * n + x] = h;
      }
    }

    const analysis = buildFlowAnalysisFromGrid(coarse, n, 35000);
    // Priority flood must eliminate sinkhole by raising filledDem to downstream rim (~548m vs raw ~502m)
    expect(analysis.filledDem[28 * n + (n >> 1)]).toBeGreaterThan(coarse[28 * n + (n >> 1)] + 40);
    // Flow must accumulate strongly along the valley center toward the south edge
    const outletAccum = analysis.accumCells[(n - 2) * n + (n >> 1)];
    expect(outletAccum).toBeGreaterThan(200);

    // Run river extraction + stream-power carving on a 129x129 inner map (4 km)
    const g = 129;
    const sizeM = 4000;
    const spacingM = sizeM / (g - 1);
    const orig = new Float32Array(g * g);
    const biome = new Uint8Array(g * g).fill(BIOME_GRASS);
    for (let z = 0; z < g; z++) {
      for (let x = 0; x < g; x++) {
        const wx = -sizeM * 0.5 + x * spacingM;
        const wz = -sizeM * 0.5 + z * spacingM;
        orig[z * g + x] = 600 - (wz / 1000) * 60 + Math.abs(wx) * 0.14;
      }
    }

    const res = buildRiversAndCarve(
      analysis, orig, biome, g, sizeM, spacingM, 420, 820,
      { ...DEFAULT_MAP_SLIDERS, riverDensity: 1.4, erosionStrength: 1.4, beachWidth: 1.6 },
    );
    expect(res.rivers.length).toBeGreaterThan(0);

    // Every extracted river surface must flow monotonically downhill
    for (const r of res.rivers) {
      for (let i = 1; i < r.points.length; i++) {
        expect(r.points[i].y).toBeLessThanOrEqual(r.points[i - 1].y + 1e-3);
      }
    }

    // Channels must carve downward into the terrain and create smooth banks
    let carvedCells = 0;
    const bankKinds = new Set<number>();
    for (let i = 0; i < g * g; i++) {
      if (res.waterDepth[i] > 0.2) carvedCells++;
      if (res.bankMask[i] !== BANK_NONE && res.bankWeight[i] > 0.2) bankKinds.add(res.bankMask[i]);
    }
    expect(carvedCells).toBeGreaterThan(50);
    expect(bankKinds.size).toBeGreaterThan(0);
    for (const bk of bankKinds) {
      expect([BANK_GRAVEL, BANK_SAND, BANK_ROCK, BANK_REEDS, 3]).toContain(bk);
    }

    // River density 0 turns off automatic rivers cleanly
    const offRes = buildRiversAndCarve(
      analysis, orig, biome, g, sizeM, spacingM, 420, 820,
      { ...DEFAULT_MAP_SLIDERS, riverDensity: 0 },
    );
    expect(offRes.rivers.length).toBe(0);
  });

  it('filters road-like lines & clouds from imagery and builds a blurred colour template with zero OSM', () => {
    const gridSize = 65;
    const sizeM = 256;
    const origin = createCenteredOrigin(46.5, 8.0, 13);
    const heights = new Float32Array(gridSize * gridSize).fill(300);

    // Deep forest background with a sharp gray road line across the middle + bright cloud square
    const imgSize = 64;
    const data = new Uint8ClampedArray(imgSize * imgSize * 4);
    for (let y = 0; y < imgSize; y++) {
      for (let x = 0; x < imgSize; x++) {
        const o = (y * imgSize + x) * 4;
        const isRoad = Math.abs(x - 32) <= 1;
        const isCloud = x > 8 && x < 20 && y > 8 && y < 20;
        if (isRoad) {
          data[o] = 152; data[o + 1] = 152; data[o + 2] = 150; data[o + 3] = 255;
        } else if (isCloud) {
          data[o] = 248; data[o + 1] = 248; data[o + 2] = 250; data[o + 3] = 255;
        } else {
          data[o] = 36; data[o + 1] = 84; data[o + 2] = 40; data[o + 3] = 255;
        }
      }
    }
    const img: RgbaImage = { width: imgSize, height: imgSize, data };
    const imgMap = new Map<string, RgbaImage>();
    const tx0 = Math.floor(origin.originTileX);
    const ty0 = Math.floor(origin.originTileY);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        imgMap.set(tileKey(origin.z, tx0 + dx, ty0 + dy), img);
      }
    }

    const res = buildBiomeAndColorTemplate(imgMap, heights, gridSize, sizeM, 300, 350, origin);
    for (let i = 0; i < res.biomeMask.length; i++) {
      expect(res.biomeMask[i]).not.toBe(BIOME_UNKNOWN);
    }
    // Both the filtered gray road and bright cloud should be replaced by surrounding forest
    expect(res.biomeMask[32 * gridSize + 32]).toBe(BIOME_FOREST);
    expect(res.biomeMask[14 * gridSize + 14]).toBe(BIOME_FOREST);
    expect(res.colorTintRgb.length).toBe(res.colorTintSize * res.colorTintSize * 3);
  });

  it('routes user rivers downhill, swaps uphill ends, detects ridge cuts, and merges with auto rivers', () => {
    // 48x48 coarse grid with a high ridge running vertically near x=0 separating west/east valleys
    const n = 48;
    const spanM = 24000;
    const coarse = new Float32Array(n * n);
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const wx = -spanM * 0.5 + (x / (n - 1)) * spanM;
        const wz = -spanM * 0.5 + (z / (n - 1)) * spanM;
        let h = 400 - (wz / 1000) * 14;
        if (Math.abs(wx) < 1800) h += 120 * (1 - Math.abs(wx) / 1800);
        coarse[z * n + x] = h;
      }
    }
    const analysis = buildFlowAnalysisFromGrid(coarse, n, spanM);
    const g = 65;
    const innerM = 4000;
    const orig = new Float32Array(g * g).fill(400);

    // 1. Uphill-to-downhill reversed input (south lower -> north higher) should swap ends automatically
    const swapped = computeUserRiverPath(
      { id: 'r1', type: 'river', waypoints: [{ x: -5000, z: 6000 }, { x: -5000, z: -6000 }], widthM: 22, depthM: 4 },
      analysis, orig, g, innerM, 200, 600, DEFAULT_MAP_SLIDERS, [], 100,
    );
    expect(swapped.meta.swappedEnds).toBe(true);
    expect(swapped.river).not.toBeNull();
    const pts = swapped.river!.points;
    expect(pts[0].z).toBeLessThan(pts[pts.length - 1].z);
    for (let i = 1; i < pts.length; i++) {
      expect(pts[i].y).toBeLessThanOrEqual(pts[i - 1].y + 1e-3);
    }

    // 2. Crossing the tall ridge from west valley to east valley triggers cutsRidge warning
    const ridgeRes = computeUserRiverPath(
      { id: 'r2', type: 'river', waypoints: [{ x: -4500, z: 0 }, { x: 4500, z: 2000 }], widthM: 18, depthM: 4 },
      analysis, orig, g, innerM, 200, 600, DEFAULT_MAP_SLIDERS, [], 101,
    );
    expect(ridgeRes.meta.cutsRidge).toBe(true);
    expect((ridgeRes.meta.ridgeCutM ?? 0)).toBeGreaterThan(18);

    // 3. Passing near an automatic river snaps and flags mergedWithAuto
    const fakeAuto = [{
      id: 1,
      points: [
        { x: -5000, z: 4000, y: 240, widthM: 20, depthM: 3, speed: 1.1, slope: 0.02 },
        { x: -5000, z: 6000, y: 220, widthM: 22, depthM: 3.2, speed: 1.1, slope: 0.02 },
      ],
    }];
    const merged = computeUserRiverPath(
      { id: 'r3', type: 'river', waypoints: [{ x: -5000, z: -2000 }, { x: -5000, z: 4500 }], widthM: 18, depthM: 3 },
      analysis, orig, g, innerM, 200, 600, DEFAULT_MAP_SLIDERS, fakeAuto, 102,
    );
    expect(merged.meta.mergedWithAuto).toBe(true);
  });

  it('floods a basin fill-lake with overflow outflow river and carves ponds with rim leveling & banks', () => {
    const n = 48;
    const spanM = 12000;
    const coarse = new Float32Array(n * n);
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const dx = (x - n * 0.5) / (n * 0.25);
        const dz = (z - n * 0.5) / (n * 0.25);
        const r = Math.hypot(dx, dz);
        // Bowl basin with a low spillway notch toward the south edge (+Z)
        let h = 300 + Math.min(200, r * r * 65);
        if (Math.abs(x - n * 0.5) <= 2 && z > n * 0.5) h = 300 + (z - n * 0.5) * 2.5 - Math.max(0, z - n * 0.7) * 5;
        coarse[z * n + x] = h;
      }
    }
    const analysis = buildFlowAnalysisFromGrid(coarse, n, spanM);
    const fillRes = computeFillLake(
      { id: 'lake1', type: 'fillLake', seed: { x: 0, z: 0 }, waterLevelM: 345 },
      analysis, 250, 550, DEFAULT_MAP_SLIDERS, 200,
    );
    expect(fillRes.lake).not.toBeNull();
    expect(fillRes.meta.floodedCells).toBeGreaterThan(20);
    expect(fillRes.lake!.overflowPoint).toBeDefined();
    expect(fillRes.outflow).not.toBeNull();
    const outPts = fillRes.outflow!.points;
    for (let i = 1; i < outPts.length; i++) {
      expect(outPts[i].y).toBeLessThanOrEqual(outPts[i - 1].y + 1e-3);
    }

    // Pond: rim leveled, center carved deeper than edge, shared bank mask generated
    const g = 65;
    const innerM = 1000;
    const orig = new Float32Array(g * g);
    const biome = new Uint8Array(g * g).fill(BIOME_GRASS);
    for (let z = 0; z < g; z++) {
      for (let x = 0; x < g; x++) {
        orig[z * g + x] = 200 + (x / (g - 1)) * 18; // gentle slope across pond site
      }
    }
    const pondEdit = {
      id: 'pond1',
      type: 'pond' as const,
      mode: 'circle' as const,
      center: { x: 0, z: 0 },
      radiusM: 120,
      outline: [],
      depthM: 8,
    };
    const pondMeta = computePondLake(pondEdit, orig, g, innerM, 200, 220, DEFAULT_MAP_SLIDERS);
    expect(pondMeta.lake).not.toBeNull();

    const carved = buildRiversAndCarve(
      null, orig, biome, g, innerM, innerM / (g - 1), 200, 220,
      { ...DEFAULT_MAP_SLIDERS, riverDensity: 0, beachWidth: 1.5 },
      undefined,
      undefined,
      [pondEdit],
    );
    const mid = (g >> 1) * g + (g >> 1);
    const nearShore = (g >> 1) * g + (g >> 1) + 6;
    expect(carved.lakes.length).toBe(1);
    expect(carved.heights[mid]).toBeLessThan(carved.heights[nearShore]);
    expect(Number.isNaN(carved.waterSurface[mid])).toBe(false);
    let bankCells = 0;
    for (let i = 0; i < g * g; i++) {
      if (carved.bankMask[i] !== BANK_NONE && carved.bankWeight[i] > 0.15) bankCells++;
    }
    expect(bankCells).toBeGreaterThan(20);
  });

  it('ranks river classes, scales widths up to 2000m, grows depth slowly, and detects real width from water mask', () => {
    // Class ranking from catchment and detected imagery width
    expect(classifyRiver(0.02, 1.0)).toBe('stream');
    expect(classifyRiver(0.15, 8.0)).toBe('river');
    expect(classifyRiver(0.55, 45.0)).toBe('main');
    expect(classifyRiver(0.02, 1.0, 320)).toBe('main');
    expect(classifyRiver(0.02, 1.0, 42)).toBe('river');

    // Default widths per class
    expect(defaultWidthForClass('stream', 0, 1, 400)).toBeCloseTo(2, 1);
    expect(defaultWidthForClass('stream', 1, 1, 400)).toBeCloseTo(10, 1);
    expect(defaultWidthForClass('river', 0, 1, 400)).toBeCloseTo(15, 1);
    expect(defaultWidthForClass('river', 1, 1, 400)).toBeCloseTo(80, 1);
    expect(defaultWidthForClass('main', 1, 1, 400)).toBeCloseTo(400, 1);
    expect(defaultWidthForClass('main', 1, 1, 2000)).toBeCloseTo(2000, 1);

    // Depth formula: clamp(0.3 * width^0.55, 0.5, 20) * depthSlider
    const streamDMin = depthFromWidth(2, 'stream', 1);
    const streamDMax = depthFromWidth(10, 'stream', 1);
    expect(streamDMin).toBeCloseTo(0.5, 2);
    expect(streamDMax).toBeCloseTo(0.3 * Math.pow(10, 0.55), 2);

    const riverDMin = depthFromWidth(15, 'river', 1);
    const riverDMax = depthFromWidth(80, 'river', 1);
    expect(riverDMin).toBeCloseTo(0.3 * Math.pow(15, 0.55), 2);
    expect(riverDMax).toBeCloseTo(0.3 * Math.pow(80, 0.55), 2);

    const mainDMin = depthFromWidth(200, 'main', 1);
    const mainDMax = depthFromWidth(2000, 'main', 1);
    expect(mainDMin).toBeCloseTo(0.3 * Math.pow(200, 0.55), 2);
    expect(mainDMax).toBeCloseTo(Math.min(20, 0.3 * Math.pow(2000, 0.55)), 2);
    // Width jumps 10x (200 -> 2000), depth grows < 4x
    expect(mainDMax / mainDMin).toBeLessThan(4.0);

    // Real river width detection from synthetic 360 m wide vertical river strip offset slightly from centerline
    const maskSize = 101;
    const sizeM = 2000; // 20 m per cell
    const mask = new Uint8Array(maskSize * maskSize);
    for (let z = 0; z < maskSize; z++) {
      for (let x = 0; x < maskSize; x++) {
        const wx = -sizeM * 0.5 + (x / (maskSize - 1)) * sizeM;
        if (Math.abs(wx - 60) <= 180) mask[z * maskSize + x] = 1; // ~360 m wide water channel
      }
    }
    const linePts = [
      { x: 0, z: -600, y: 10, widthM: 25, depthM: 2, speed: 1, slope: 0.01 },
      { x: 0, z: -200, y: 9, widthM: 25, depthM: 2, speed: 1, slope: 0.01 },
      { x: 0, z: 200, y: 8, widthM: 25, depthM: 2, speed: 1, slope: 0.01 },
      { x: 0, z: 600, y: 7, widthM: 25, depthM: 2, speed: 1, slope: 0.01 },
    ];
    const measured = measureRealRiverWidth(linePts, { size: maskSize, sizeM, mask });
    expect(measured).toBeDefined();
    expect(measured!).toBeGreaterThan(300);
    expect(measured!).toBeLessThan(440);
  });

  it('smooths zigzags & micro-loops, computes signed curvature, keeps downhill monotonicity, and deepens outer bends', () => {
    const raw = [
      { x: 0, z: -400, y: 100, widthM: 30, depthM: 3, speed: 1, slope: 0.01 },
      { x: 0, z: -260, y: 98, widthM: 30, depthM: 3, speed: 1, slope: 0.01 },
      // Tiny sharp zigzag spike
      { x: 25, z: -245, y: 97.5, widthM: 30, depthM: 3, speed: 1, slope: 0.01 },
      { x: 0, z: -230, y: 97, widthM: 30, depthM: 3, speed: 1, slope: 0.01 },
      // Smooth sweeping bend to the right (+X)
      { x: 180, z: 0, y: 94, widthM: 30, depthM: 3, speed: 1, slope: 0.01 },
      { x: 0, z: 260, y: 91, widthM: 30, depthM: 3, speed: 1, slope: 0.01 },
      { x: 0, z: 400, y: 90, widthM: 30, depthM: 3, speed: 1, slope: 0.01 },
    ];
    const smoothed = smoothRiverPath(raw, 2.5);
    expect(smoothed.length).toBeGreaterThan(raw.length);
    // Monotonic downhill water surface
    for (let i = 1; i < smoothed.length; i++) {
      expect(smoothed[i].y).toBeLessThanOrEqual(smoothed[i - 1].y + 1e-4);
    }
    // Non-zero curvature detected on the sweeping bend
    const maxAbsCurv = Math.max(...smoothed.map((p) => Math.abs(p.curvature ?? 0)));
    expect(maxAbsCurv).toBeGreaterThan(0.001);

    // Unified water field on two merging rivers + SDF clipping mesh produces zero NaN vertices
    const tributary = {
      id: 2,
      riverClass: 'river' as const,
      points: [
        { x: -350, z: -50, y: 96, widthM: 28, depthM: 3, speed: 1, slope: 0.01 },
        { x: 170, z: 0, y: 94, widthM: 28, depthM: 3, speed: 1, slope: 0.01 },
      ],
    };
    const main = { id: 1, riverClass: 'main' as const, points: smoothed };
    const flatGrid = 97;
    const sizeM = 1200;
    const flatHeights = new Float32Array(flatGrid * flatGrid).fill(95);
    const field = buildUnifiedWaterField([main, tributary], [], flatHeights, flatGrid, sizeM, 97, null);

    // Inside main channel SDF < 0; far land SDF > 0
    const midIdx = Math.round(((0 + 600) / sizeM) * 96) * 97 + Math.round(((170 + 600) / sizeM) * 96);
    const landIdx = 5 * 97 + 5;
    expect(field.sdf[midIdx]).toBeLessThan(0);
    expect(field.sdf[landIdx]).toBeGreaterThan(100);
    expect(Number.isNaN(field.level[midIdx])).toBe(false);

    // Verify outer-bend bias pushes deeper water on the outside (+X) of the curved bend apex
    const apexField = buildUnifiedWaterField([main], [], flatHeights, flatGrid, sizeM, 121, null);
    let apex = smoothed[0];
    for (const p of smoothed) {
      if (p.x > apex.x) apex = p;
    }
    const azIdx = Math.round(((apex.z + 600) / sizeM) * 120) * 121;
    const outBias = apexField.bendBias[azIdx + Math.round(((apex.x + 11 + 600) / sizeM) * 120)];
    const inBias = apexField.bendBias[azIdx + Math.round(((apex.x - 11 + 600) / sizeM) * 120)];
    expect(outBias).toBeGreaterThan(inBias);

    // Clipped water mesh contains valid finite vertices and normals
    const mesh = buildWaterMeshFromSdf(field.sdf, field.level, field.size, sizeM, 0, 0.02, 0.8);
    expect(mesh).not.toBeNull();
    const posArr = mesh!.geometry.getAttribute('position').array as Float32Array;
    expect(posArr.length).toBeGreaterThan(9);
    for (let i = 0; i < posArr.length; i++) {
      expect(Number.isFinite(posArr[i])).toBe(true);
    }
    mesh!.geometry.dispose();
  });

  it('keeps every stream continuous from source to confluence at river density 2.0 on a 7 km map (preview & sparse 4m tiles)', () => {
    // 64x64 synthetic multi-tributary mountain basin (35x35 km) with converging ridges
    const n = 64;
    const spanM = 35000;
    const coarse = new Float32Array(n * n);
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const nx = (x - n * 0.5) / (n * 0.5);
        const nz = (z - n * 0.5) / (n * 0.5);
        const mainValley = Math.abs(nx) * 260;
        const sideGroove = Math.sin(nz * Math.PI * 3.5) * 45 * Math.abs(nx);
        coarse[z * n + x] = 850 - (nz + 1) * 220 + mainValley + sideGroove;
      }
    }
    const analysis = buildFlowAnalysisFromGrid(coarse, n, spanM);

    // Run preview grid (256x256 across 7 km -> ~27.45 m per cell) at riverDensity 2.0
    const prevN = 256;
    const sizeM = 7000;
    const prevSpacing = sizeM / (prevN - 1);
    const origPrev = new Float32Array(prevN * prevN);
    const biomePrev = new Uint8Array(prevN * prevN).fill(BIOME_GRASS);
    for (let z = 0; z < prevN; z++) {
      for (let x = 0; x < prevN; x++) {
        const wx = -sizeM * 0.5 + x * prevSpacing;
        const wz = -sizeM * 0.5 + z * prevSpacing;
        origPrev[z * prevN + x] = 520 - (wz / 1000) * 35 + Math.abs(wx) * 0.08;
      }
    }

    const density2Sliders = { ...DEFAULT_MAP_SLIDERS, riverDensity: 2.0, riverWidth: 0.5, erosionStrength: 1.2 };
    const prevRes = buildRiversAndCarve(
      analysis, origPrev, biomePrev, prevN, sizeM, prevSpacing, 200, 900, density2Sliders,
    );
    expect(prevRes.rivers.length).toBeGreaterThan(2);

    // Verify EVERY single stream inside the 7 km map is continuously wet (sdf <= 0) from source to confluence
    const halfM = sizeM * 0.5;
    for (const r of prevRes.rivers) {
      const pts = r.points;
      let checked = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const segLen = Math.hypot(b.x - a.x, b.z - a.z);
        const steps = Math.max(2, Math.ceil(segLen / (prevSpacing * 0.45)));
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const wx = a.x + (b.x - a.x) * t;
          const wz = a.z + (b.z - a.z) * t;
          if (Math.abs(wx) > halfM - prevSpacing || Math.abs(wz) > halfM - prevSpacing) continue;
          const d = sampleWaterSdfWorld(prevRes.waterSdf, prevRes.waterSdfSize, sizeM, wx, wz);
          expect(d).toBeLessThanOrEqual(0.25); // strictly continuous, zero blob gaps!
          checked++;
        }
      }
      if (checked > 0) expect(checked).toBeGreaterThan(1);
    }

    // Verify sparse 4 m water tiles: allocate only wet tiles, preserve continuity for 8 m+ creeks
    const sparse = buildSparseWaterTiles(
      prevRes.rivers,
      prevRes.lakes,
      prevRes.heights,
      prevN,
      sizeM,
      null,
      MIN_VISIBLE_RIVER_WIDTH_M,
    );
    const totalPossible = sparse.meta.tilesPerSide * sparse.meta.tilesPerSide;
    expect(sparse.tiles.length).toBeGreaterThan(0);
    expect(sparse.tiles.length).toBeLessThan(totalPossible); // sparse! dry tiles skipped

    const tileMap = indexWaterTiles(sparse.meta, sparse.tiles);
    for (const r of prevRes.rivers) {
      const pts = r.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const segLen = Math.hypot(b.x - a.x, b.z - a.z);
        const steps = Math.max(2, Math.ceil(segLen / 3.5));
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const wx = a.x + (b.x - a.x) * t;
          const wz = a.z + (b.z - a.z) * t;
          if (Math.abs(wx) > halfM - 8 || Math.abs(wz) > halfM - 8) continue;
          const sd = sampleWaterTilesWorld(sparse.meta, tileMap, wx, wz);
          expect(sd).toBeLessThanOrEqual(0.1);
        }
      }
    }

    // Deleted automatic rivers must stay deleted when sliders regenerate the network
    const victimId = prevRes.rivers[0].id;
    const regen = buildRiversAndCarve(
      analysis, origPrev, biomePrev, prevN, sizeM, prevSpacing, 200, 900,
      { ...density2Sliders, riverWidth: 1.8, riverDepth: 1.6, meandering: 1.5, erosionStrength: 2.0 },
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      { [victimId]: { deleted: true } },
    );
    expect(regen.rivers.some((r) => r.id === victimId)).toBe(false);
    expect(regen.rivers.length).toBe(prevRes.rivers.length - 1);
  });
});
