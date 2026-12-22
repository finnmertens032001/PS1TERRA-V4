/**
 * 3-tier LOD selection with hysteresis and nearest-first chunk ring planner.
 * Pure TypeScript — zero Three.js dependencies.
 */

import type { AppConfig } from '../config';
import type { WorldOrigin } from '../core/geo';
import { tileBoundsWorld, tileKey, worldToTile } from '../core/geo';

export type LodLevel = 0 | 1 | 2;

export interface PlannedChunk {
  key: string;
  x: number;
  y: number;
  z: number;
  distM: number;
  lod: LodLevel;
}

/**
 * Selects LOD 0 (high), 1 (medium), or 2 (low) with hysteresis margin so chunks
 * do not flip back and forth when walking along an LOD boundary.
 */
export function selectLodWithHysteresis(
  distM: number,
  prevLod: LodLevel | undefined,
  nearM: number,
  midM: number,
  hysteresisM: number,
): LodLevel {
  if (prevLod === undefined) {
    if (distM <= nearM) return 0;
    if (distM <= midM) return 1;
    return 2;
  }

  if (prevLod === 0) {
    if (distM > midM + hysteresisM) return 2;
    if (distM > nearM + hysteresisM) return 1;
    return 0;
  }

  if (prevLod === 1) {
    if (distM < nearM - hysteresisM) return 0;
    if (distM > midM + hysteresisM) return 2;
    return 1;
  }

  // prevLod === 2
  if (distM < nearM - hysteresisM) return 0;
  if (distM < midM - hysteresisM) return 1;
  return 2;
}

export function planChunkRing(
  playerX: number,
  playerZ: number,
  origin: WorldOrigin,
  radius: number,
  prevLods: Map<string, LodLevel>,
  cfg: AppConfig,
): PlannedChunk[] {
  const center = worldToTile(playerX, playerZ, origin);
  const maxTiles = Math.pow(2, origin.z);
  const out: PlannedChunk[] = [];

  for (let dy = -radius; dy <= radius; dy++) {
    const ty = center.y + dy;
    if (ty < 0 || ty >= maxTiles) continue;
    for (let dx = -radius; dx <= radius; dx++) {
      const tx = ((center.x + dx) % maxTiles + maxTiles) % maxTiles;
      const key = tileKey(origin.z, tx, ty);
      const b = tileBoundsWorld({ z: origin.z, x: tx, y: ty }, origin);
      // Distance from player to nearest point on chunk AABB (0 for current chunk)
      const cx = Math.max(b.minX, Math.min(playerX, b.maxX));
      const cz = Math.max(b.minZ, Math.min(playerZ, b.maxZ));
      const distM = Math.hypot(playerX - cx, playerZ - cz);
      // Guarantee player's current chunk always stays at high LOD (0)
      const lod =
        distM === 0
          ? 0
          : selectLodWithHysteresis(
              distM,
              prevLods.get(key),
              cfg.LOD_NEAR_M,
              cfg.LOD_MID_M,
              cfg.LOD_HYSTERESIS_M,
            );
      out.push({ key, x: tx, y: ty, z: origin.z, distM, lod });
    }
  }

  out.sort((a, b) => a.distM - b.distM);
  return out;
}
