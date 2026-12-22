/**
 * Pure vegetation biome classification from satellite RGB, elevation, and slope.
 * ZERO Three.js imports (unit-testable in Node).
 */

export type TreeSpecies = 'none' | 'conifer' | 'broadleaf' | 'birch';

export function classifyVegetation(
  r: number,
  g: number,
  b: number,
  elevationM: number,
  slopeDeg: number,
  treeLineM: number,
): TreeSpecies {
  if (elevationM > treeLineM || slopeDeg > 42) return 'none';
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
  // Require greenish tint (not bare rock, snow, roofs, or dirt)
  const isGreen = g >= r * 0.94 && g >= b * 1.06 && maxC > 22 && maxC < 195 && sat > 0.08;
  if (!isGreen) return 'none';

  const lum = r * 0.299 + g * 0.587 + b * 0.114;
  // Dark green or high elevation favors conifers
  if (elevationM > treeLineM * 0.52 || lum < 62) {
    return 'conifer';
  }
  if (lum > 92 && r > 62) {
    return 'birch';
  }
  return 'broadleaf';
}

export function isPointNearPolyline(
  px: number,
  pz: number,
  segments: ReadonlyArray<{ ax: number; az: number; bx: number; bz: number; pad: number }>,
): boolean {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const abx = s.bx - s.ax;
    const abz = s.bz - s.az;
    const lenSq = abx * abx + abz * abz;
    let t = 0;
    if (lenSq > 1e-6) {
      t = ((px - s.ax) * abx + (pz - s.az) * abz) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const cx = s.ax + abx * t;
    const cz = s.az + abz * t;
    const dx = px - cx;
    const dz = pz - cz;
    if (dx * dx + dz * dz <= s.pad * s.pad) return true;
  }
  return false;
}
