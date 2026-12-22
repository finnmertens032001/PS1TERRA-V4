import { describe, expect, it } from 'vitest';
import { FOREST_TYPE_BROADLEAF, FOREST_TYPE_NONE, FOREST_TYPE_SUNNY_GLADE } from '../world/biomeEcology';
import { computeCelestialState } from '../world/celestial';
import { generateCellInstances, type ForestSample } from '../world/forestField';
import {
  computeGoldenHourFactor,
  findBiomeTeleportTarget,
  findGoldenHourHour,
  findSunnyGladeSites,
  sampleSunnyGladeBlend,
  type SunnyGladeSite,
} from '../world/sunnyGlade';
import { BIOME_FOREST, BIOME_GRASS, BIOME_ROCK } from '../terrain/mapTypes';

describe('Sunny Glade Golden Hour activation', () => {
  it('is strictly dormant at night, deep twilight, and midday', () => {
    expect(computeGoldenHourFactor(-15)).toBe(0);
    expect(computeGoldenHourFactor(-4)).toBe(0);
    expect(computeGoldenHourFactor(-2)).toBe(0);
    expect(computeGoldenHourFactor(22)).toBe(0);
    expect(computeGoldenHourFactor(45)).toBe(0);
    expect(computeGoldenHourFactor(68)).toBe(0);
  });

  it('peaks at 1.0 during Golden Hour sun elevations (sunrise & sunset)', () => {
    expect(computeGoldenHourFactor(3)).toBeCloseTo(1, 5);
    expect(computeGoldenHourFactor(8)).toBeCloseTo(1, 5);
    expect(computeGoldenHourFactor(13)).toBeCloseTo(1, 5);
    expect(computeGoldenHourFactor(0.5)).toBeGreaterThan(0);
    expect(computeGoldenHourFactor(0.5)).toBeLessThan(1);
    expect(computeGoldenHourFactor(17.5)).toBeGreaterThan(0);
    expect(computeGoldenHourFactor(17.5)).toBeLessThan(1);
  });

  it('findGoldenHourHour locates morning and evening Golden Hour across latitudes', () => {
    const date = new Date('2026-06-21T12:00:00Z');
    for (const [lat, lon] of [
      [46.65, 11.98],
      [37.73, -119.57],
    ]) {
      const am = findGoldenHourHour(lat, lon, date, false, 9.0);
      const pm = findGoldenHourHour(lat, lon, date, true, 9.0);
      expect(am).toBeLessThan(12);
      expect(pm).toBeGreaterThan(12);
      const amElev = computeCelestialState(lat, lon, date, am).sunElevationDeg;
      const pmElev = computeCelestialState(lat, lon, date, pm).sunElevationDeg;
      expect(Math.abs(amElev - 9.0)).toBeLessThan(1.5);
      expect(Math.abs(pmElev - 9.0)).toBeLessThan(1.5);
      expect(computeGoldenHourFactor(amElev)).toBeCloseTo(1, 3);
      expect(computeGoldenHourFactor(pmElev)).toBeCloseTo(1, 3);
    }
  });
});

describe('Sunny Glade placement & spatial blend', () => {
  it('stays rare organically and respects ensureOneFallback', () => {
    let organicCount = 0;
    const trials = 16;
    for (let i = 0; i < trials; i++) {
      const sites = findSunnyGladeSites({
        halfM: 1000,
        seedLat: 40 + i * 0.37,
        seedLon: 8 + i * 0.53,
        treeLineM: 1800,
        getHeight: () => 400,
        getWaterDistM: () => 120,
        getSlopeDeg: () => 4,
        isForestOrGrass: () => true,
        maxSites: 2,
        ensureOneFallback: false,
      });
      if (sites.length > 0) organicCount++;
    }
    expect(organicCount).toBeGreaterThan(0);
    expect(organicCount).toBeLessThan(trials);

    const fallbackSites = findSunnyGladeSites({
      halfM: 1000,
      seedLat: 46.65,
      seedLon: 11.98,
      treeLineM: 1800,
      getHeight: () => 400,
      getWaterDistM: () => 120,
      getSlopeDeg: () => 4,
      ensureOneFallback: true,
    });
    expect(fallbackSites.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects water and steep cliff positions', () => {
    const wet = findSunnyGladeSites({
      halfM: 1000,
      seedLat: 46.65,
      seedLon: 11.98,
      treeLineM: 1800,
      getHeight: () => 400,
      getWaterDistM: () => 10,
      getSlopeDeg: () => 2,
      ensureOneFallback: true,
    });
    expect(wet).toHaveLength(0);

    const steep = findSunnyGladeSites({
      halfM: 1000,
      seedLat: 46.65,
      seedLon: 11.98,
      treeLineM: 1800,
      getHeight: () => 400,
      getWaterDistM: () => 200,
      getSlopeDeg: () => 30,
      ensureOneFallback: true,
    });
    expect(steep).toHaveLength(0);
  });

  it('blends clearing center, leaf rim, and calming aura cleanly', () => {
    const site: SunnyGladeSite = { id: 1, cx: 0, cz: 0, radiusM: 60, aspect: 1.0, angle: 0, organic: true };
    const center = sampleSunnyGladeBlend(0, 0, [site]);
    const edge = sampleSunnyGladeBlend(58, 0, [site]);
    const far = sampleSunnyGladeBlend(260, 0, [site]);

    expect(center.clearing).toBeGreaterThan(0.95);
    expect(center.aura).toBeGreaterThan(0.95);
    expect(edge.rim).toBeGreaterThan(0.35);
    expect(far.clearing).toBe(0);
    expect(far.rim).toBe(0);
    expect(far.aura).toBe(0);
    expect(far.site).toBeNull();
  });
});

describe('Sunny Glade wildflowers & biome teleporting', () => {
  it('spawns dense wildflowers and no canopy trees inside the glade clearing', () => {
    const sample: ForestSample = {
      density: 0,
      species: 0,
      heightM: 12,
      shrubDensity: 0.5,
      forestType: FOREST_TYPE_SUNNY_GLADE,
    };
    const res = generateCellInstances({
      cellX: 0,
      cellZ: 0,
      cellSizeM: 28,
      band: 'near',
      sampleAt: () => sample,
      densityScale: 1,
      maxInstances: 64,
    });
    expect(res.filter((i) => !i.isUndergrowth)).toHaveLength(0);
    expect(res.some((i) => i.groundKind === 'wildflower')).toBe(true);
  });

  it('teleports to Sunny Glade edge looking toward clearing center and finds other biomes', () => {
    const glade: SunnyGladeSite = { id: 1, cx: 120, cz: -80, radiusM: 60, aspect: 1.2, angle: 0, organic: true };
    const env = {
      halfM: 400,
      playerX: 0,
      playerZ: 0,
      glades: [glade],
      getHeight: () => 200,
      isInWater: () => false,
      getWaterDistM: () => 80,
      getBiomeCode: (x: number) => (x > 200 ? BIOME_ROCK : x < -100 ? BIOME_FOREST : BIOME_GRASS),
      getForestType: (x: number) => (x < -100 ? FOREST_TYPE_BROADLEAF : FOREST_TYPE_NONE),
      getForestDensity: (x: number) => (x < -100 ? 0.65 : 0.05),
    };

    const gTarget = findBiomeTeleportTarget('sunnyGlade', env);
    expect(gTarget).not.toBeNull();
    expect(gTarget!.lookX).toBe(120);
    expect(gTarget!.lookZ).toBe(-80);
    expect(Math.hypot(gTarget!.x - 120, gTarget!.z - -80)).toBeGreaterThan(20);

    const bTarget = findBiomeTeleportTarget('broadleaf', env);
    expect(bTarget).not.toBeNull();
    expect(bTarget!.x).toBeLessThan(-100);

    const rTarget = findBiomeTeleportTarget('rock', env);
    expect(rTarget).not.toBeNull();
    expect(rTarget!.x).toBeGreaterThan(200);
  });
});
