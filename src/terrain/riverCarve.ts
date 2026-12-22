/**
 * Pure river canyon carving helper: computes vertical carving depth (meters)
 * from world XZ distance to OSM river/stream centerlines so rendered terrain
 * mesh and exact heightAt stay 100% identical. ZERO Three.js imports.
 */

import { latLonToWorld, type WorldOrigin } from '../core/geo';
import type { OsmChunkData } from '../data/types';

export interface RiverCarveSeg {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  widthM: number;
}

export function extractRiverSegments(osm: OsmChunkData, origin: WorldOrigin): RiverCarveSeg[] {
  const segs: RiverCarveSeg[] = [];
  for (const w of osm.water) {
    if (w.isArea) continue;
    const widthM = w.kind === 'river' ? 58 : 26;
    for (let i = 0; i < w.points.length - 1; i++) {
      const a = latLonToWorld(w.points[i].lat, w.points[i].lon, origin);
      const b = latLonToWorld(w.points[i + 1].lat, w.points[i + 1].lon, origin);
      segs.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z, widthM });
    }
  }
  return segs;
}

export function computeRiverCarveDepth(
  wx: number,
  wz: number,
  segs: ReadonlyArray<RiverCarveSeg>,
  maxDepthM: number,
): number {
  if (segs.length === 0 || maxDepthM <= 0) return 0;
  let maxCarve = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const abx = s.bx - s.ax;
    const abz = s.bz - s.az;
    const lenSq = abx * abx + abz * abz;
    let t = 0;
    if (lenSq > 1e-6) {
      t = ((wx - s.ax) * abx + (wz - s.az) * abz) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const cx = s.ax + abx * t;
    const cz = s.az + abz * t;
    const d = Math.hypot(wx - cx, wz - cz);
    if (d < s.widthM) {
      const norm = 1 - d / s.widthM;
      const carve = norm * norm * (3 - 2 * norm) * maxDepthM;
      if (carve > maxCarve) maxCarve = carve;
    }
  }
  return maxCarve;
}
