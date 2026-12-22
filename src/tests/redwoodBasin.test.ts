import { describe, expect, it } from 'vitest';
import { FOREST_TYPE_REDWOOD_BASIN } from '../world/biomeEcology';
import { generateCellInstances, SPECIES_NONE, type ForestSample } from '../world/forestField';
import {
  classifyRedwoodRegion,
  findRedwoodBasinSites,
  generateRedwoodLogs,
  generateRedwoodPillars,
  getRedwoodEntryView,
  sampleRedwoodBasinBlend,
  type RedwoodBasinSite,
} from '../world/redwoodBasin';
import { findBiomeTeleportTarget } from '../world/sunnyGlade';

describe('Real-world Redwood region tracking & placement', () => {
  it('guarantees multi-basin Redwood forests at Henry Cowell / Santa Cruz Mountains (user location)', () => {
    const lat = 37.02169535557105;
    const lon = -122.10268137782721;
    const match = classifyRedwoodRegion(lat, lon, 4.0);
    expect(match.tier).toBe('native');
    expect(match.regionName).toContain('Santa Cruz');
    expect(match.spawnChance).toBe(1.0);
    expect(match.targetCount).toBeGreaterThanOrEqual(2);

    const sites = findRedwoodBasinSites({
      halfM: 2000,
      seedLat: lat,
      seedLon: lon,
      treeLineM: 1800,
      getHeight: () => 220,
      getWaterDistM: () => 160,
      getSlopeDeg: () => 8,
      isForestOrGrass: () => true,
      ensureOneFallback: false,
    });
    expect(sites.length).toBeGreaterThanOrEqual(2);
    expect(sites.every((s) => s.organic)).toBe(true);
  });

  it('recognizes other native redwood/sequoia belts and close-type rainforest environments', () => {
    expect(classifyRedwoodRegion(37.90, -122.62, 4).tier).toBe('native'); // Muir Woods
    expect(classifyRedwoodRegion(41.45, -124.04, 4).tier).toBe('native'); // Redwood National Park
    expect(classifyRedwoodRegion(36.57, -118.75, 4).tier).toBe('native'); // Sequoia NP
    expect(classifyRedwoodRegion(47.82, -123.95, 4).tier).toBe('closeEnv'); // Olympic Peninsula
    expect(classifyRedwoodRegion(30.35, 130.52, 4).tier).toBe('closeEnv'); // Yakushima
    expect(classifyRedwoodRegion(-40.20, -72.80, 4).tier).toBe('closeEnv'); // Valdivian rainforest
    expect(classifyRedwoodRegion(24.0, 12.0, 4).spawnChance).toBe(0); // Sahara desert
  });

  it('keeps close-type environments sporadic while respecting water and fallback', () => {
    const wet = findRedwoodBasinSites({
      halfM: 1000,
      seedLat: 37.0217,
      seedLon: -122.1027,
      treeLineM: 1800,
      getHeight: () => 200,
      getWaterDistM: () => 5,
      getSlopeDeg: () => 3,
      ensureOneFallback: true,
    });
    expect(wet).toHaveLength(0);

    let closeEnvSpawns = 0;
    const trials = 16;
    for (let i = 0; i < trials; i++) {
      const sites = findRedwoodBasinSites({
        halfM: 1500,
        seedLat: 47.7 + i * 0.04,
        seedLon: -123.8 + i * 0.04,
        treeLineM: 1800,
        getHeight: () => 240,
        getWaterDistM: () => 200,
        getSlopeDeg: () => 6,
        isForestOrGrass: () => true,
        ensureOneFallback: false,
      });
      if (sites.length > 0) closeEnvSpawns++;
    }
    expect(closeEnvSpawns).toBeGreaterThan(0);
    expect(closeEnvSpawns).toBeLessThan(trials);

    const fallback = findRedwoodBasinSites({
      halfM: 1000,
      seedLat: 24.0,
      seedLon: 12.0,
      treeLineM: 1800,
      getHeight: () => 200,
      getWaterDistM: () => 200,
      getSlopeDeg: () => 4,
      ensureOneFallback: true,
    });
    expect(fallback.length).toBeGreaterThanOrEqual(1);
    expect(fallback[0].organic).toBe(false);
  });

  it('blends needle-duff floor and misty sanctuary aura smoothly', () => {
    const basin: RedwoodBasinSite = { id: 1, cx: 0, cz: 0, radiusM: 105, aspect: 1.2, angle: 0, organic: true };
    const center = sampleRedwoodBasinBlend(0, 0, [basin]);
    const far = sampleRedwoodBasinBlend(380, 0, [basin]);
    expect(center.floor).toBeGreaterThan(0.95);
    expect(center.aura).toBeGreaterThan(0.95);
    expect(far.floor).toBe(0);
    expect(far.aura).toBe(0);
    expect(far.site).toBeNull();
  });
});

describe('Ancient Redwood Basin pillars, logs, and open fern floor', () => {
  it('generates towering wide pillars with walkable spacing and fallen logs clear of trunks', () => {
    const basin: RedwoodBasinSite = { id: 1, cx: 40, cz: -30, radiusM: 108, aspect: 1.25, angle: 0.4, organic: true };
    const pillars = generateRedwoodPillars(basin);
    expect(pillars.length).toBeGreaterThanOrEqual(12);
    expect(pillars.some((p) => p.isAncient && p.baseRadiusM >= 3.2 && p.heightM >= 80)).toBe(true);
    for (let i = 0; i < pillars.length; i++) {
      for (let j = i + 1; j < pillars.length; j++) {
        const dist = Math.hypot(pillars[i].x - pillars[j].x, pillars[i].z - pillars[j].z);
        expect(dist).toBeGreaterThan(pillars[i].baseRadiusM + pillars[j].baseRadiusM + 3.0);
      }
    }

    const logs = generateRedwoodLogs(basin, pillars);
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) {
      for (const p of pillars) {
        expect(Math.hypot(l.x - p.x, l.z - p.z)).toBeGreaterThan(p.baseRadiusM + 5.0);
      }
    }
  });

  it('spawns fern/shrub patches and zero small canopy trees inside the basin floor', () => {
    const sample: ForestSample = {
      density: 0,
      species: SPECIES_NONE,
      heightM: 40,
      shrubDensity: 0.72,
      forestType: FOREST_TYPE_REDWOOD_BASIN,
    };
    const foundKinds = new Set<string>();
    let canopyTrees = 0;
    for (let cz = -2; cz <= 2; cz++) {
      for (let cx = -2; cx <= 2; cx++) {
        const res = generateCellInstances({
          cellX: cx,
          cellZ: cz,
          cellSizeM: 28,
          band: 'near',
          sampleAt: () => sample,
          densityScale: 1,
          maxInstances: 64,
        });
        canopyTrees += res.filter((i) => !i.isUndergrowth).length;
        for (const inst of res) {
          if (inst.groundKind) foundKinds.add(inst.groundKind);
        }
      }
    }
    expect(canopyTrees).toBe(0);
    expect(foundKinds.has('fern')).toBe(true);
  });

  it('teleports player down the central cathedral aisle looking past twin ancient giants', () => {
    const basin: RedwoodBasinSite = { id: 1, cx: -140, cz: 90, radiusM: 105, aspect: 1.2, angle: 0.2, organic: true };
    const view = getRedwoodEntryView(basin);
    const target = findBiomeTeleportTarget('redwoodBasin', {
      halfM: 500,
      playerX: 0,
      playerZ: 0,
      glades: [],
      redwoodBasins: [basin],
      getHeight: () => 150,
      isInWater: () => false,
      getWaterDistM: () => 120,
    });
    expect(target).not.toBeNull();
    expect(target!.x).toBeCloseTo(view.x, 3);
    expect(target!.z).toBeCloseTo(view.z, 3);
    expect(target!.lookX).toBeCloseTo(view.lookX, 3);
    expect(target!.lookZ).toBeCloseTo(view.lookZ, 3);
  });
});
