/**
 * Pure scalar and triangle geometry math helpers. No Three.js dependencies.
 */

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-12) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / denom, 0, 1);
  return t * t * (3 - 2 * t);
}

/** Frame-rate-independent exponential damping. */
export function damp(current: number, target: number, lambda: number, dt: number): number {
  return lerp(current, target, 1 - Math.exp(-lambda * Math.max(0, dt)));
}

/**
 * Exact barycentric height evaluation on a 3D triangle (XZ plane projection).
 * Matches the rendered mesh triangles verbatim when vertices share identical split order.
 */
export function triangleHeight(
  px: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): number {
  const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
  if (Math.abs(det) < 1e-12) return (ay + by + cy) / 3;
  const wA = ((bz - cz) * (px - cx) + (cx - bx) * (pz - cz)) / det;
  const wB = ((cz - az) * (px - cx) + (ax - cx) * (pz - cz)) / det;
  const wC = 1 - wA - wB;
  return wA * ay + wB * by + wC * cy;
}

export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}
