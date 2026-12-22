/**
 * Pure Ancient Redwood Basin biome logic: real-world Coast Redwood & Giant Sequoia
 * geographic tracking, close-type environment matching, organic blend curve,
 * spacious cathedral pillar layout, fallen logs, and spawn sightline helpers.
 * ZERO Three.js or DOM imports.
 */

import { clamp, lerp, smoothstep } from '../core/math';
import { hash1D, hash2D } from '../core/noise';

export const MAX_ACTIVE_REDWOOD_BASINS = 4;

export interface RedwoodRegion {
  name: string;
  lat: number;
  lon: number;
  radiusKm: number;
  species: 'coast' | 'sequoia';
}

/**
 * Real-world native redwood & giant sequoia forest regions (North America).
 * Coast Redwoods (Sequoia sempervirens): Big Sur -> Santa Cruz Mountains -> Muir Woods ->
 * Sonoma/Mendocino -> Humboldt -> Redwood National Park -> SW Oregon.
 * Giant Sequoias (Sequoiadendron giganteum): Western Sierra Nevada groves.
 */
export const REDWOOD_REGIONS: ReadonlyArray<RedwoodRegion> = [
  // Coast Redwood Belt (Sequoia sempervirens)
  { name: 'Santa Cruz Mountains Redwoods', lat: 37.10, lon: -122.14, radiusKm: 34, species: 'coast' },
  { name: 'Big Sur Coast Redwoods', lat: 36.22, lon: -121.74, radiusKm: 28, species: 'coast' },
  { name: 'East Bay Redwoods', lat: 37.81, lon: -122.18, radiusKm: 16, species: 'coast' },
  { name: 'Muir Woods & Marin Redwoods', lat: 37.90, lon: -122.62, radiusKm: 22, species: 'coast' },
  { name: 'Sonoma & Armstrong Redwoods', lat: 38.54, lon: -123.02, radiusKm: 28, species: 'coast' },
  { name: 'Mendocino & Montgomery Redwoods', lat: 39.25, lon: -123.58, radiusKm: 42, species: 'coast' },
  { name: 'Humboldt Redwoods', lat: 40.32, lon: -123.95, radiusKm: 48, species: 'coast' },
  { name: 'Redwood National & State Parks', lat: 41.45, lon: -124.04, radiusKm: 52, species: 'coast' },
  { name: 'Southern Oregon Redwoods', lat: 42.08, lon: -124.22, radiusKm: 26, species: 'coast' },
  // Giant Sequoia Belt (Sequoiadendron giganteum)
  { name: 'Calaveras Big Trees', lat: 38.28, lon: -120.31, radiusKm: 18, species: 'sequoia' },
  { name: 'Yosemite Sequoia Groves', lat: 37.54, lon: -119.62, radiusKm: 26, species: 'sequoia' },
  { name: 'Sequoia & Kings Canyon', lat: 36.57, lon: -118.75, radiusKm: 36, species: 'sequoia' },
  { name: 'Giant Sequoia National Monument', lat: 36.12, lon: -118.62, radiusKm: 30, species: 'sequoia' },
];

/**
 * Temperate misty rainforest / old-growth conifer regions ("close-type environment")
 * where a few rare ancient redwood-like sanctuaries can appear organically.
 */
const CLOSE_ENV_REGIONS: ReadonlyArray<{ name: string; lat: number; lon: number; radiusKm: number }> = [
  { name: 'Olympic Peninsula Rainforest', lat: 47.82, lon: -123.95, radiusKm: 95 },
  { name: 'Pacific Northwest Cascades', lat: 45.65, lon: -122.15, radiusKm: 180 },
  { name: 'Vancouver Island Old Growth', lat: 49.30, lon: -125.45, radiusKm: 110 },
  { name: 'Oregon Coast Range', lat: 44.35, lon: -123.85, radiusKm: 165 },
  { name: 'Valdivian Temperate Rainforest', lat: -40.20, lon: -72.80, radiusKm: 180 },
  { name: 'Yakushima Cedar Forest', lat: 30.35, lon: 130.52, radiusKm: 35 },
  { name: 'Fiordland / West Coast NZ', lat: -43.90, lon: 169.30, radiusKm: 150 },
];

export type RedwoodMatchTier = 'native' | 'closeEnv' | 'rareOutlier';

export interface RedwoodRegionMatch {
  tier: RedwoodMatchTier;
  regionName: string | null;
  distanceKm: number;
  /** Probability 0..1 that an organic grove spawns here */
  spawnChance: number;
  /** Desired number of basins to roll on a map of this size */
  targetCount: number;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/**
 * Classifies how realistically a lat/lon coordinate belongs to a real-world Redwood forest
 * or a similar cool temperate mossy rainforest climate.
 */
export function classifyRedwoodRegion(
  latDeg: number,
  lonDeg: number,
  sizeKm = 4,
): RedwoodRegionMatch {
  // 1. Check real-life Coast Redwood & Giant Sequoia forests first
  let bestNative: RedwoodRegion | null = null;
  let bestNativeDist = Infinity;
  let bestRatio = Infinity;
  for (const r of REDWOOD_REGIONS) {
    const d = haversineKm(latDeg, lonDeg, r.lat, r.lon);
    const ratio = d / r.radiusKm;
    if (ratio < bestRatio) {
      bestRatio = ratio;
      bestNativeDist = d;
      bestNative = r;
    }
  }

  if (bestNative && bestRatio <= 1.0) {
    const core = bestRatio < 0.65;
    const count = clamp(
      Math.round((core ? 2.6 : 1.8) + Math.max(0, sizeKm - 2.0) * 0.45),
      2,
      MAX_ACTIVE_REDWOOD_BASINS,
    );
    return {
      tier: 'native',
      regionName: bestNative.name,
      distanceKm: bestNativeDist,
      spawnChance: 1.0,
      targetCount: count,
    };
  }

  // Slight buffer around native belts (e.g. nearby coastal fog corridors)
  if (bestNative && bestRatio <= 1.45) {
    return {
      tier: 'closeEnv',
      regionName: `Near ${bestNative.name}`,
      distanceKm: bestNativeDist,
      spawnChance: 0.72,
      targetCount: sizeKm >= 3.5 ? 2 : 1,
    };
  }

  // 2. Check close-type temperate rainforest / foggy old-growth environments worldwide
  let bestCloseName: string | null = null;
  let bestCloseDist = Infinity;
  let bestCloseRatio = Infinity;
  for (const c of CLOSE_ENV_REGIONS) {
    const d = haversineKm(latDeg, lonDeg, c.lat, c.lon);
    const ratio = d / c.radiusKm;
    if (ratio < bestCloseRatio) {
      bestCloseRatio = ratio;
      bestCloseDist = d;
      bestCloseName = c.name;
    }
  }

  if (bestCloseName && bestCloseRatio <= 1.0) {
    return {
      tier: 'closeEnv',
      regionName: bestCloseName,
      distanceKm: bestCloseDist,
      spawnChance: 0.58,
      targetCount: sizeKm >= 4.0 ? 2 : 1,
    };
  }

  // 3. Broad temperate latitude belt (cool coastal/mountain conifer habitats: 35°–54° N/S)
  // Very rare "here and there" sanctuary groves, zero in tropics/polar regions
  const absLat = Math.abs(latDeg);
  if (absLat >= 35 && absLat <= 54) {
    return {
      tier: 'rareOutlier',
      regionName: null,
      distanceKm: bestNativeDist,
      spawnChance: clamp(0.14 + sizeKm * 0.03, 0.12, 0.30),
      targetCount: 1,
    };
  }

  return {
    tier: 'rareOutlier',
    regionName: null,
    distanceKm: bestNativeDist,
    spawnChance: 0.0,
    targetCount: 0,
  };
}

export interface RedwoodBasinSite {
  id: number;
  cx: number;
  cz: number;
  radiusM: number;
  aspect: number;
  angle: number;
  organic: boolean;
}

export interface RedwoodPillar {
  id: number;
  x: number;
  z: number;
  baseRadiusM: number;
  collRadiusM: number;
  heightM: number;
  crownStartFrac: number;
  yaw: number;
  tint: number;
  isAncient: boolean;
}

export interface RedwoodLog {
  x: number;
  z: number;
  lenM: number;
  radM: number;
  yaw: number;
  tilt: number;
}

export interface RedwoodBasinSample {
  floor: number;
  rim: number;
  aura: number;
  site: RedwoodBasinSite | null;
}

export function computeRedwoodNormDist(wx: number, wz: number, site: RedwoodBasinSite): number {
  const dx = wx - site.cx;
  const dz = wz - site.cz;
  const ca = Math.cos(site.angle);
  const sa = Math.sin(site.angle);
  const lx = dx * ca + dz * sa;
  const lz = (-dx * sa + dz * ca) / Math.max(0.7, site.aspect);
  const theta = Math.atan2(lz, lx);
  const wobble =
    1.0 +
    0.09 * Math.sin(theta * 3.0 + site.id * 2.1) +
    0.05 * Math.cos(theta * 4.0 - site.id * 1.4);
  return Math.hypot(lx, lz) / Math.max(24, site.radiusM * wobble);
}

export function sampleRedwoodBasinBlend(
  wx: number,
  wz: number,
  sites: ReadonlyArray<RedwoodBasinSite>,
): RedwoodBasinSample {
  let bestFloor = 0;
  let bestRim = 0;
  let bestAura = 0;
  let bestSite: RedwoodBasinSite | null = null;

  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    const nd = computeRedwoodNormDist(wx, wz, s);
    if (nd > 2.1) continue;

    const floor = 1.0 - smoothstep(0.72, 1.12, nd);
    const rimIn = smoothstep(0.76, 1.02, nd);
    const rimOut = 1.0 - smoothstep(1.12, 1.48, nd);
    const rim = rimIn * rimOut;
    const aura = 1.0 - smoothstep(0.86, 1.85, nd);

    if (aura > bestAura) {
      bestAura = aura;
      bestSite = s;
    }
    if (floor > bestFloor) bestFloor = floor;
    if (rim > bestRim) bestRim = rim;
  }

  return { floor: bestFloor, rim: bestRim, aura: bestAura, site: bestSite };
}

export interface FindRedwoodBasinOptions {
  halfM: number;
  seedLat: number;
  seedLon: number;
  treeLineM: number;
  getHeight: (x: number, z: number) => number | null;
  getWaterDistM: (x: number, z: number) => number;
  getSlopeDeg: (x: number, z: number) => number;
  isForestOrGrass?: (x: number, z: number) => boolean;
  avoidCenters?: ReadonlyArray<{ x: number; z: number }>;
  maxSites?: number;
  ensureOneFallback?: boolean;
}

/**
 * Places Ancient Redwood Basins realistically:
 * - Guaranteed multi-basin sanctuary forests inside real-world Coast Redwood & Giant Sequoia belts
 * - Occasional rare groves in matching cool temperate mossy/coastal environments
 * - Zero in deserts/tropics/arctic unless ensureOneFallback is set (for Biome Teleport menu)
 */
export function findRedwoodBasinSites(opts: FindRedwoodBasinOptions): RedwoodBasinSite[] {
  const sizeKm = (opts.halfM * 2) / 1000;
  const match = classifyRedwoodRegion(opts.seedLat, opts.seedLon, sizeKm);
  const maxSites = Math.min(MAX_ACTIVE_REDWOOD_BASINS, opts.maxSites ?? match.targetCount);
  const seedA = Math.round(opts.seedLat * 1000);
  const seedB = Math.round(opts.seedLon * 1000);
  const margin = Math.min(200, opts.halfM * 0.20);
  const searchHalf = Math.max(60, opts.halfM - margin);

  const rarityRoll = hash2D(seedA + 31, seedB - 17, 11401);
  const organicAllowed = match.tier === 'native' || rarityRoll <= match.spawnChance;
  const targetCount = organicAllowed ? Math.min(maxSites, match.targetCount) : 0;

  if (targetCount === 0 && !opts.ensureOneFallback) return [];

  const sites: RedwoodBasinSite[] = [];
  const candidates: Array<{ x: number; z: number; score: number; r1: number; r2: number; idx: number }> = [];
  const gridSteps = Math.max(7, Math.min(13, Math.round(sizeKm * 2.5)));
  const maxSlopeDeg = match.tier === 'native' ? 24.0 : 17.5;
  const minWaterDistM = match.tier === 'native' ? 22 : 34;

  for (let gz = 0; gz < gridSteps; gz++) {
    for (let gx = 0; gx < gridSteps; gx++) {
      const idx = gz * gridSteps + gx;
      const r1 = hash2D(seedA + gx * 23, seedB + gz * 19, 11437);
      const r2 = hash2D(seedA + gx * 11, seedB + gz * 37, 11447);
      const x = lerp(-searchHalf, searchHalf, (gx + 0.2 + r1 * 0.6) / gridSteps);
      const z = lerp(-searchHalf, searchHalf, (gz + 0.2 + r2 * 0.6) / gridSteps);

      const h = opts.getHeight(x, z);
      if (h === null || h >= opts.treeLineM * 0.85) continue;

      const wDist = opts.getWaterDistM(x, z);
      if (wDist < minWaterDistM) continue;

      const slope = opts.getSlopeDeg(x, z);
      if (slope > maxSlopeDeg) continue;

      let tooCloseToAvoid = false;
      if (opts.avoidCenters) {
        for (const av of opts.avoidCenters) {
          if (Math.hypot(x - av.x, z - av.z) < 260) {
            tooCloseToAvoid = true;
            break;
          }
        }
      }
      if (tooCloseToAvoid) continue;

      const forestBonus = opts.isForestOrGrass && opts.isForestOrGrass(x, z) ? 1.0 : 0.4;
      const basinElevPref = 1.0 - clamp(h / Math.max(100, opts.treeLineM), 0, 1) * 0.35;
      // In real-life redwood country, gently prefer closer to player/origin for the first hero grove
      const centerBonus = match.tier === 'native' ? (1.0 - clamp(Math.hypot(x, z) / Math.max(100, opts.halfM), 0, 1)) * 12 : 0;
      const score = (maxSlopeDeg - slope) * 1.1 + forestBonus * 14 + basinElevPref * 10 + centerBonus + r1 * 5;
      candidates.push({ x, z, score, r1, r2, idx });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  const minSpacingM = match.tier === 'native' ? 300 : 480;
  const tryPlace = (
    c: { x: number; z: number; r1: number; r2: number; idx: number },
    organic: boolean,
  ): RedwoodBasinSite | null => {
    for (const existing of sites) {
      if (Math.hypot(existing.cx - c.x, existing.cz - c.z) < minSpacingM) return null;
    }
    const radiusM = match.tier === 'native' ? lerp(108, 148, c.r1) : lerp(92, 128, c.r1);
    const aspect = lerp(1.12, 1.42, c.r2);
    const angle = hash2D(seedA + c.idx, seedB - c.idx, 11471) * Math.PI;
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

  for (let i = 0; i < candidates.length && sites.length < targetCount; i++) {
    const s = tryPlace(candidates[i], true);
    if (s) sites.push(s);
  }

  if (sites.length === 0 && opts.ensureOneFallback && candidates.length > 0) {
    const fallback = tryPlace(candidates[0], false);
    if (fallback) sites.push(fallback);
  }

  return sites;
}

export function findStreamedRedwoodBasinNear(
  originLat: number,
  originLon: number,
  getHeight: (x: number, z: number) => number | null,
  treeLineM: number,
  avoidCenters?: ReadonlyArray<{ x: number; z: number }>,
  ensureOneFallback = true,
): RedwoodBasinSite[] {
  const match = classifyRedwoodRegion(originLat, originLon, 2.4);
  return findRedwoodBasinSites({
    halfM: match.tier === 'native' ? 950 : 1200,
    seedLat: originLat,
    seedLon: originLon,
    treeLineM,
    getHeight,
    getWaterDistM: () => 220,
    getSlopeDeg: (x, z) => {
      const e = 10;
      const hW = getHeight(x - e, z);
      const hE = getHeight(x + e, z);
      const hN = getHeight(x, z - e);
      const hS = getHeight(x, z + e);
      if (hW === null || hE === null || hN === null || hS === null) return 99;
      return (Math.atan(Math.hypot((hE - hW) / (2 * e), (hS - hN) / (2 * e))) * 180) / Math.PI;
    },
    avoidCenters,
    maxSites: match.tier === 'native' ? MAX_ACTIVE_REDWOOD_BASINS : 1,
    ensureOneFallback,
  });
}

export function generateRedwoodPillars(site: RedwoodBasinSite): RedwoodPillar[] {
  const pillars: RedwoodPillar[] = [];
  const ca = Math.cos(site.angle);
  const sa = Math.sin(site.angle);
  const maxSpan = site.radiusM * site.aspect * 1.16;
  const step = 17.5;

  const canPlace = (x: number, z: number, minGapM: number): boolean => {
    for (let i = 0; i < pillars.length; i++) {
      const p = pillars[i];
      if (Math.hypot(x - p.x, z - p.z) < minGapM + p.baseRadiusM) return false;
    }
    return true;
  };

  const heroDefs = [
    { lx: -24, lz: -8.8, baseR: 3.6, h: 86 },
    { lx: -16, lz: 9.6, baseR: 3.3, h: 82 },
    { lx: 10, lz: -11.4, baseR: 3.8, h: 90 },
    { lx: 18, lz: 10.4, baseR: 3.4, h: 84 },
    { lx: 38, lz: -9.5, baseR: 3.2, h: 78 },
  ];
  for (let i = 0; i < heroDefs.length; i++) {
    const d = heroDefs[i];
    const wx = site.cx + d.lx * ca - d.lz * sa;
    const wz = site.cz + d.lx * sa + d.lz * ca;
    pillars.push({
      id: pillars.length + 1,
      x: wx,
      z: wz,
      baseRadiusM: d.baseR,
      collRadiusM: d.baseR * 0.68,
      heightM: d.h,
      crownStartFrac: 0.56 + hash1D(i + site.id * 11, 12107) * 0.1,
      yaw: hash1D(i + site.id * 17, 12119) * Math.PI * 2,
      tint: hash1D(i + site.id * 23, 12143),
      isAncient: true,
    });
  }

  for (let gz = -maxSpan; gz <= maxSpan; gz += step) {
    for (let gx = -maxSpan; gx <= maxSpan; gx += step) {
      const ix = Math.round(gx / step);
      const iz = Math.round(gz / step);
      const jx = (hash2D(ix + site.id * 31, iz - site.id * 13, 12203) - 0.5) * step * 0.72;
      const jz = (hash2D(ix - site.id * 19, iz + site.id * 29, 12227) - 0.5) * step * 0.72;
      const wx = site.cx + gx + jx;
      const wz = site.cz + gz + jz;

      const nd = computeRedwoodNormDist(wx, wz, site);
      if (nd > 1.12) continue;

      const dx = wx - site.cx;
      const dz = wz - site.cz;
      const localForward = dx * ca + dz * sa;
      const localSide = -dx * sa + dz * ca;
      if (Math.abs(localForward) < site.radiusM * 0.72 && Math.abs(localSide) < 6.8) continue;

      const keepRoll = hash2D(ix + site.id * 7, iz + site.id * 11, 12251);
      const keepProb = nd < 0.78 ? 0.86 : lerp(0.84, 0.36, (nd - 0.78) / 0.34);
      if (keepRoll > keepProb) continue;

      const sizeRoll = hash2D(ix + site.id * 41, iz + site.id * 5, 12269);
      const isAncient = nd < 0.74 && sizeRoll > 0.58;
      const baseRadiusM = isAncient ? lerp(2.6, 3.65, sizeRoll) : lerp(1.55, 2.55, sizeRoll);
      const minGap = isAncient ? 11.2 : 9.4;
      if (!canPlace(wx, wz, minGap + baseRadiusM)) continue;

      const heightM = isAncient ? lerp(68, 90, sizeRoll) : lerp(48, 70, sizeRoll);
      pillars.push({
        id: pillars.length + 1,
        x: wx,
        z: wz,
        baseRadiusM,
        collRadiusM: baseRadiusM * 0.68,
        heightM,
        crownStartFrac: isAncient ? lerp(0.55, 0.66, sizeRoll) : lerp(0.46, 0.58, sizeRoll),
        yaw: hash2D(ix, iz, 12289) * Math.PI * 2,
        tint: hash2D(ix + 13, iz - 7, 12301),
        isAncient,
      });

      if (pillars.length >= 96) return pillars;
    }
  }

  return pillars;
}

export function generateRedwoodLogs(
  site: RedwoodBasinSite,
  pillars: ReadonlyArray<RedwoodPillar>,
): RedwoodLog[] {
  const logs: RedwoodLog[] = [];
  const count = 8;
  const ca = Math.cos(site.angle);
  const sa = Math.sin(site.angle);

  for (let i = 0; i < count * 4 && logs.length < count; i++) {
    const r1 = hash1D(i + site.id * 53, 12401);
    const r2 = hash1D(i + site.id * 71, 12413);
    const r3 = hash1D(i + site.id * 97, 12433);
    const dist = lerp(18, site.radiusM * 0.85, r1);
    const theta = r2 * Math.PI * 2;
    const x = site.cx + Math.cos(theta) * dist;
    const z = site.cz + Math.sin(theta) * dist;

    const dx = x - site.cx;
    const dz = z - site.cz;
    const localForward = dx * ca + dz * sa;
    const localSide = -dx * sa + dz * ca;
    if (localForward < -site.radiusM * 0.25 && localForward > -site.radiusM * 0.72 && Math.abs(localSide) < 9) {
      continue;
    }

    let blocked = false;
    for (let p = 0; p < pillars.length; p++) {
      if (Math.hypot(x - pillars[p].x, z - pillars[p].z) < pillars[p].baseRadiusM + 6.5) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    for (let l = 0; l < logs.length; l++) {
      if (Math.hypot(x - logs[l].x, z - logs[l].z) < 16) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;

    logs.push({
      x,
      z,
      lenM: lerp(10, 20, r3),
      radM: lerp(0.68, 1.25, r2),
      yaw: r1 * Math.PI,
      tilt: (r3 - 0.5) * 0.05,
    });
  }

  return logs;
}

export function getRedwoodEntryView(site: RedwoodBasinSite): {
  x: number;
  z: number;
  lookX: number;
  lookZ: number;
} {
  const ca = Math.cos(site.angle);
  const sa = Math.sin(site.angle);
  const spawnOffset = -site.radiusM * 0.54;
  return {
    x: site.cx + spawnOffset * ca,
    z: site.cz + spawnOffset * sa,
    lookX: site.cx + site.radiusM * 0.16 * ca,
    lookZ: site.cz + site.radiusM * 0.16 * sa,
  };
}
