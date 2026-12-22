/**
 * Pure Sunny Glade biome logic, Golden Hour curve, rare site generation,
 * and biome teleport targeting. ZERO Three.js or DOM imports.
 */

import { clamp, lerp, smoothstep } from '../core/math';
import { hash2D } from '../core/noise';
import {
  BIOME_FOREST,
  BIOME_GRASS,
  BIOME_ROCK,
  BIOME_SAND,
  BIOME_WATER,
  type BiomeCode,
} from '../terrain/mapTypes';
import {
  FOREST_TYPE_ALPINE,
  FOREST_TYPE_BOREAL,
  FOREST_TYPE_BROADLEAF,
  FOREST_TYPE_MIXED,
  FOREST_TYPE_NONE,
  FOREST_TYPE_PINE_HEATH,
  FOREST_TYPE_REDWOOD_BASIN,
  FOREST_TYPE_RIPARIAN,
  FOREST_TYPE_SUNNY_GLADE,
  type ForestTypeCode,
} from './biomeEcology';
import { computeCelestialState } from './celestial';
import { getRedwoodEntryView, type RedwoodBasinSite } from './redwoodBasin';

export const MAX_ACTIVE_GLADES = 4;

export interface SunnyGladeSite {
  id: number;
  cx: number;
  cz: number;
  radiusM: number;
  /** Elongation ratio (1.0 = circle, >1.0 = organic meadow oval) */
  aspect: number;
  angle: number;
  /** True if spawned organically as a rare site; false if forced for teleport fallback */
  organic: boolean;
}

export interface SunnyGladeSample {
  /** 0..1 inside the open sunny meadow clearing */
  clearing: number;
  /** 0..1 along the framing forest rim / golden leaf edge */
  rim: number;
  /** 0..1 combined aura strength (1 inside clearing, smooth falloff outside framing trees) */
  aura: number;
  /** Closest active glade site, if within range */
  site: SunnyGladeSite | null;
}

/**
 * Returns 0..1 Golden Hour activation factor based on real solar elevation angle.
 * - Strictly 0 during midday (sun >= 22°), twilight below horizon (sun <= -2°), and night.
 * - Peaks at 1.0 during Golden Hour (sun ~3°..13°, both sunrise and sunset every day).
 */
export function computeGoldenHourFactor(sunElevationDeg: number): number {
  if (!Number.isFinite(sunElevationDeg)) return 0;
  const rise = smoothstep(-2.0, 3.0, sunElevationDeg);
  const fall = 1.0 - smoothstep(13.0, 22.0, sunElevationDeg);
  return clamp(rise * fall, 0, 1);
}

/**
 * Finds the exact local clock hour today closest to peak Golden Hour (~9° sun elevation).
 * Defaults to evening (afternoon) golden hour for maximum warm nostalgia, or morning if preferEvening = false.
 */
export function findGoldenHourHour(
  latDeg: number,
  lonDeg: number,
  date: Date,
  preferEvening = true,
  targetElevDeg = 9.0,
): number {
  const startH = preferEvening ? 12.0 : 0.0;
  const endH = preferEvening ? 23.75 : 12.0;
  let bestH = preferEvening ? 17.5 : 7.0;
  let bestErr = Infinity;

  for (let h = startH; h <= endH; h += 0.25) {
    const cel = computeCelestialState(latDeg, lonDeg, date, h);
    const err = Math.abs(cel.sunElevationDeg - targetElevDeg);
    if (err < bestErr) {
      bestErr = err;
      bestH = h;
    }
  }
  // Refine with small step around best coarse hour
  const refineStart = Math.max(startH, bestH - 0.35);
  const refineEnd = Math.min(endH, bestH + 0.35);
  for (let h = refineStart; h <= refineEnd; h += 0.02) {
    const cel = computeCelestialState(latDeg, lonDeg, date, h);
    const err = Math.abs(cel.sunElevationDeg - targetElevDeg);
    if (err < bestErr) {
      bestErr = err;
      bestH = h;
    }
  }
  return bestH;
}

/**
 * Normalized elliptical distance from glade center with gentle organic wobble.
 * < 1.0 is inside the open clearing; 1.0..1.45 is the framing forest rim.
 */
export function computeGladeNormDist(wx: number, wz: number, site: SunnyGladeSite): number {
  const dx = wx - site.cx;
  const dz = wz - site.cz;
  const ca = Math.cos(site.angle);
  const sa = Math.sin(site.angle);
  const lx = dx * ca + dz * sa;
  const lz = (-dx * sa + dz * ca) / Math.max(0.65, site.aspect);
  const theta = Math.atan2(lz, lx);
  // Deterministic soft organic lobe wobble so clearings look natural, never circular stamps
  const wobble =
    1.0 +
    0.11 * Math.sin(theta * 3.0 + site.id * 1.7) +
    0.06 * Math.cos(theta * 5.0 - site.id * 2.9);
  return Math.hypot(lx, lz) / Math.max(12, site.radiusM * wobble);
}

/**
 * Evaluates clearing, forest-rim leaf bed, and overall aura strength across active glades.
 */
export function sampleSunnyGladeBlend(
  wx: number,
  wz: number,
  sites: ReadonlyArray<SunnyGladeSite>,
): SunnyGladeSample {
  let bestClearing = 0;
  let bestRim = 0;
  let bestAura = 0;
  let bestSite: SunnyGladeSite | null = null;

  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    const nd = computeGladeNormDist(wx, wz, s);
    if (nd > 2.2) continue;

    // Wide flat-topped clearing floor fading gently at the framing trees
    const clearing = 1.0 - smoothstep(0.66, 1.08, nd);
    // Warm amber leaf-litter & sun-dappled ring right under the framing tree trunks
    const rimIn = smoothstep(0.58, 0.92, nd);
    const rimOut = 1.0 - smoothstep(1.06, 1.48, nd);
    const rim = rimIn * rimOut;
    // Calming golden aura felt throughout the clearing and just inside the surrounding trees
    const aura = 1.0 - smoothstep(0.85, 1.95, nd);

    if (aura > bestAura) {
      bestAura = aura;
      bestSite = s;
    }
    if (clearing > bestClearing) bestClearing = clearing;
    if (rim > bestRim) bestRim = rim;
  }

  return { clearing: bestClearing, rim: bestRim, aura: bestAura, site: bestSite };
}

export interface FindGladeSitesOptions {
  halfM: number;
  seedLat: number;
  seedLon: number;
  treeLineM: number;
  getHeight: (x: number, z: number) => number | null;
  getWaterDistM: (x: number, z: number) => number;
  getSlopeDeg: (x: number, z: number) => number;
  isForestOrGrass?: (x: number, z: number) => boolean;
  maxSites?: number;
  /** If true and no organic rare glade rolled on this map, guarantees one rare site exists for discovery/teleport */
  ensureOneFallback?: boolean;
}

/**
 * Deterministically places rare Sunny Glade clearings across a map.
 * Rarity rule: ~35% chance on a small 1-2km map, typically 0..2 glades across a 4-7km map.
 */
export function findSunnyGladeSites(opts: FindGladeSitesOptions): SunnyGladeSite[] {
  const maxSites = Math.min(MAX_ACTIVE_GLADES, opts.maxSites ?? 2);
  const seedA = Math.round(opts.seedLat * 1000);
  const seedB = Math.round(opts.seedLon * 1000);
  const margin = Math.min(220, opts.halfM * 0.25);
  const searchHalf = Math.max(40, opts.halfM - margin);
  const sizeKm = (opts.halfM * 2) / 1000;

  // Rarity gate scaled by map area so small maps often have 0 or 1, large maps rarely have >2
  const rarityRoll = hash2D(seedA, seedB, 9403);
  const spawnThreshold = clamp(0.32 + sizeKm * 0.08, 0.25, 0.85);
  const targetCount = rarityRoll <= spawnThreshold ? (sizeKm >= 4.5 && hash2D(seedA + 13, seedB + 7, 9419) > 0.58 ? 2 : 1) : 0;

  const sites: SunnyGladeSite[] = [];
  const candidates: Array<{ x: number; z: number; score: number; r1: number; r2: number; idx: number }> = [];
  const gridSteps = Math.max(7, Math.min(13, Math.round(sizeKm * 2.5)));

  for (let gz = 0; gz < gridSteps; gz++) {
    for (let gx = 0; gx < gridSteps; gx++) {
      const idx = gz * gridSteps + gx;
      const r1 = hash2D(seedA + gx * 17, seedB + gz * 29, 9431);
      const r2 = hash2D(seedA + gx * 31, seedB + gz * 13, 9443);
      const x = lerp(-searchHalf, searchHalf, (gx + 0.2 + r1 * 0.6) / gridSteps);
      const z = lerp(-searchHalf, searchHalf, (gz + 0.2 + r2 * 0.6) / gridSteps);

      const h = opts.getHeight(x, z);
      if (h === null || h >= opts.treeLineM * 0.84) continue;

      const wDist = opts.getWaterDistM(x, z);
      if (wDist < 34) continue;

      const slope = opts.getSlopeDeg(x, z);
      if (slope > 14.5) continue;

      // Prefer sheltered gentle hollows surrounded by forest/grass rather than bare peaks
      const forestBonus = opts.isForestOrGrass && opts.isForestOrGrass(x, z) ? 1.0 : 0.45;
      const centerPref = 1.0 - clamp(Math.hypot(x, z) / Math.max(100, opts.halfM), 0, 1) * 0.4;
      const score = (14.5 - slope) * 1.4 + forestBonus * 14 + centerPref * 8 + r1 * 6;
      candidates.push({ x, z, score, r1, r2, idx });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  const tryPlace = (c: { x: number; z: number; r1: number; r2: number; idx: number }, organic: boolean): SunnyGladeSite | null => {
    for (const existing of sites) {
      if (Math.hypot(existing.cx - c.x, existing.cz - c.z) < 420) return null;
    }
    const radiusM = lerp(52, 78, c.r1);
    const aspect = lerp(1.12, 1.52, c.r2);
    const angle = hash2D(seedA + c.idx, seedB - c.idx, 9473) * Math.PI;
    return {
      id: 1 + sites.length,
      cx: c.x,
      cz: c.z,
      radiusM,
      aspect,
      angle,
      organic,
    };
  };

  for (let i = 0; i < candidates.length && sites.length < Math.min(maxSites, targetCount); i++) {
    const s = tryPlace(candidates[i], true);
    if (s) sites.push(s);
  }

  // Fallback for biome teleport/preview: pick the single calmest flat site if rare roll produced 0
  if (sites.length === 0 && opts.ensureOneFallback && candidates.length > 0) {
    const fallback = tryPlace(candidates[0], false);
    if (fallback) sites.push(fallback);
  }

  return sites;
}

/**
 * Guaranteed Sunny Glade site for streamed world tiles (uses deterministic world seed near origin if none nearby).
 */
export function findStreamedSunnyGladeNear(
  originLat: number,
  originLon: number,
  getHeight: (x: number, z: number) => number | null,
  treeLineM: number,
): SunnyGladeSite | null {
  const sites = findSunnyGladeSites({
    halfM: 1200,
    seedLat: originLat,
    seedLon: originLon,
    treeLineM,
    getHeight,
    getWaterDistM: () => 200,
    getSlopeDeg: (x, z) => {
      const e = 8;
      const hW = getHeight(x - e, z);
      const hE = getHeight(x + e, z);
      const hN = getHeight(x, z - e);
      const hS = getHeight(x, z + e);
      if (hW === null || hE === null || hN === null || hS === null) return 99;
      const gx = (hE - hW) / (2 * e);
      const gz = (hS - hN) / (2 * e);
      return (Math.atan(Math.hypot(gx, gz)) * 180) / Math.PI;
    },
    maxSites: 1,
    ensureOneFallback: true,
  });
  return sites[0] ?? null;
}

export type BiomeTeleportId =
  | 'sunnyGlade'
  | 'redwoodBasin'
  | 'meadow'
  | 'broadleaf'
  | 'mixed'
  | 'pineHeath'
  | 'boreal'
  | 'alpine'
  | 'riparian'
  | 'shore'
  | 'rock';

export interface BiomeTeleportOption {
  id: BiomeTeleportId;
  label: string;
  subtitle: string;
  swatchHex: string;
  rare?: boolean;
}

export const BIOME_TELEPORT_OPTIONS: ReadonlyArray<BiomeTeleportOption> = [
  {
    id: 'sunnyGlade',
    label: 'Sunny Glade',
    subtitle: 'Rare clearing · transforms at Golden Hour',
    swatchHex: '#d8e068',
    rare: true,
  },
  {
    id: 'redwoodBasin',
    label: 'Ancient Redwood Basin',
    subtitle: 'Rare giant trunks · misty fern cathedral',
    swatchHex: '#9a4b2a',
    rare: true,
  },
  { id: 'meadow', label: 'Meadow / Clearing', subtitle: 'Open grassy ground', swatchHex: '#849a52' },
  { id: 'broadleaf', label: 'Broadleaf Forest', subtitle: 'Warm oak & birch woods', swatchHex: '#60762e' },
  { id: 'mixed', label: 'Mixed Woods', subtitle: 'Conifer & broadleaf canopy', swatchHex: '#406a34' },
  { id: 'pineHeath', label: 'Dry Pine Heath', subtitle: 'High-trunk sunlit pines', swatchHex: '#4c6638' },
  { id: 'boreal', label: 'Boreal Taiga', subtitle: 'Dense spruce & cold slopes', swatchHex: '#2e543a' },
  { id: 'alpine', label: 'Alpine Krummholz', subtitle: 'High treeline dwarf pines', swatchHex: '#486858' },
  { id: 'riparian', label: 'Riparian Fringe', subtitle: 'Willows & reeds by water', swatchHex: '#587e4c' },
  { id: 'shore', label: 'Beach / Shore', subtitle: 'Sand, gravel & water edge', swatchHex: '#c6b27e' },
  { id: 'rock', label: 'Rock / Ridge', subtitle: 'Exposed stone & high view', swatchHex: '#86827c' },
];

export interface BiomeTeleportTarget {
  id: BiomeTeleportId;
  label: string;
  x: number;
  z: number;
  y: number;
  distanceM: number;
  exactMatch: boolean;
  /** Optional suggested view direction toward glade center / open view */
  lookX?: number;
  lookZ?: number;
}

export interface BiomeSearchEnv {
  halfM: number;
  playerX: number;
  playerZ: number;
  glades: ReadonlyArray<SunnyGladeSite>;
  redwoodBasins?: ReadonlyArray<RedwoodBasinSite>;
  getHeight: (x: number, z: number) => number | null;
  isInWater: (x: number, z: number) => boolean;
  getWaterDistM: (x: number, z: number) => number;
  getBiomeCode?: (x: number, z: number) => BiomeCode;
  getForestType?: (x: number, z: number) => ForestTypeCode;
  getForestDensity?: (x: number, z: number) => number;
}

function matchesTeleportBiome(
  id: BiomeTeleportId,
  b: BiomeCode | undefined,
  fType: ForestTypeCode,
  fDens: number,
  wDist: number,
): boolean {
  switch (id) {
    case 'sunnyGlade':
      return fType === FOREST_TYPE_SUNNY_GLADE;
    case 'redwoodBasin':
      return fType === FOREST_TYPE_REDWOOD_BASIN;
    case 'meadow':
      return (b === undefined || b === BIOME_GRASS) && fType === FOREST_TYPE_NONE && fDens < 0.2 && wDist > 12;
    case 'broadleaf':
      return fType === FOREST_TYPE_BROADLEAF && fDens > 0.28;
    case 'mixed':
      return fType === FOREST_TYPE_MIXED && fDens > 0.28;
    case 'pineHeath':
      return fType === FOREST_TYPE_PINE_HEATH && fDens > 0.16;
    case 'boreal':
      return fType === FOREST_TYPE_BOREAL && fDens > 0.22;
    case 'alpine':
      return fType === FOREST_TYPE_ALPINE;
    case 'riparian':
      return fType === FOREST_TYPE_RIPARIAN || (wDist >= 4 && wDist <= 18 && b !== BIOME_WATER);
    case 'shore':
      return wDist >= 1.5 && wDist <= 9.5 && (b === undefined || b !== BIOME_WATER);
    case 'rock':
      return b === BIOME_ROCK || b === BIOME_SAND;
  }
}

/**
 * Finds the best dry, walkable teleport target for any biome id on the active map.
 */
export function findBiomeTeleportTarget(
  id: BiomeTeleportId,
  env: BiomeSearchEnv,
): BiomeTeleportTarget | null {
  const opt = BIOME_TELEPORT_OPTIONS.find((o) => o.id === id);
  const label = opt?.label ?? id;

  // Sunny Glade: spawn just inside the southern/outer edge looking across the sunny meadow
  if (id === 'sunnyGlade' && env.glades.length > 0) {
    let bestSite = env.glades[0];
    let bestD = Infinity;
    for (const s of env.glades) {
      const d = Math.hypot(s.cx - env.playerX, s.cz - env.playerZ);
      if (d < bestD) {
        bestD = d;
        bestSite = s;
      }
    }
    const spawnDist = bestSite.radiusM * 0.56;
    const sx = bestSite.cx - Math.cos(bestSite.angle) * spawnDist;
    const sz = bestSite.cz - Math.sin(bestSite.angle) * spawnDist;
    const y = env.getHeight(sx, sz) ?? env.getHeight(bestSite.cx, bestSite.cz) ?? 0;
    return {
      id,
      label,
      x: sx,
      z: sz,
      y,
      distanceM: Math.hypot(sx - env.playerX, sz - env.playerZ),
      exactMatch: true,
      lookX: bestSite.cx,
      lookZ: bestSite.cz,
    };
  }

  // Ancient Redwood Basin: spawn down the central cathedral aisle framing twin giant trunks
  if (id === 'redwoodBasin' && env.redwoodBasins && env.redwoodBasins.length > 0) {
    let bestSite = env.redwoodBasins[0];
    let bestD = Infinity;
    for (const s of env.redwoodBasins) {
      const d = Math.hypot(s.cx - env.playerX, s.cz - env.playerZ);
      if (d < bestD) {
        bestD = d;
        bestSite = s;
      }
    }
    const view = getRedwoodEntryView(bestSite);
    const y = env.getHeight(view.x, view.z) ?? env.getHeight(bestSite.cx, bestSite.cz) ?? 0;
    return {
      id,
      label,
      x: view.x,
      z: view.z,
      y,
      distanceM: Math.hypot(view.x - env.playerX, view.z - env.playerZ),
      exactMatch: true,
      lookX: view.lookX,
      lookZ: view.lookZ,
    };
  }

  const limit = Math.max(40, env.halfM - 32);
  const step = Math.max(24, Math.min(96, env.halfM / 22));
  let best: { x: number; z: number; y: number; dist: number; score: number } | null = null;

  for (let z = -limit; z <= limit; z += step) {
    for (let x = -limit; x <= limit; x += step) {
      if (env.isInWater(x, z)) continue;
      const y = env.getHeight(x, z);
      if (y === null || !Number.isFinite(y)) continue;
      const wDist = env.getWaterDistM(x, z);
      const b = env.getBiomeCode ? env.getBiomeCode(x, z) : undefined;
      const fType = env.getForestType ? env.getForestType(x, z) : FOREST_TYPE_NONE;
      const fDens = env.getForestDensity ? env.getForestDensity(x, z) : 0;

      if (!matchesTeleportBiome(id, b, fType, fDens, wDist)) continue;
      const dist = Math.hypot(x - env.playerX, z - env.playerZ);
      // Avoid teleporting right onto the exact same spot (<18m) if a better spot exists
      const tooClosePenalty = dist < 18 ? 4000 : 0;
      const score = dist + tooClosePenalty;
      if (!best || score < best.score) {
        best = { x, z, y, dist, score };
      }
    }
  }

  if (!best) return null;
  return {
    id,
    label,
    x: best.x,
    z: best.z,
    y: best.y,
    distanceM: best.dist,
    exactMatch: true,
  };
}
