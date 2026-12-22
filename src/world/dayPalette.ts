/**
 * Elevation-driven day/night palette interpolation (never keyed by raw clock hour).
 * ZERO Three.js imports (unit-testable).
 */

import type { DayKeyframeConfig } from '../config';

function lerpColor(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 255;
  const ag = (a >> 8) & 255;
  const ab = a & 255;
  const br = (b >> 16) & 255;
  const bg = (b >> 8) & 255;
  const bb = b & 255;
  return (
    (Math.round(ar + (br - ar) * t) << 16) |
    (Math.round(ag + (bg - ag) * t) << 8) |
    Math.round(ab + (bb - ab) * t)
  );
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function samplePaletteByElevation(
  elevationDeg: number,
  keyframes: ReadonlyArray<DayKeyframeConfig>,
): DayKeyframeConfig {
  if (keyframes.length === 0) {
    throw new Error('DAY_KEYFRAMES must contain at least one keyframe');
  }
  if (elevationDeg <= keyframes[0].elevationDeg) return { ...keyframes[0] };
  const last = keyframes[keyframes.length - 1];
  if (elevationDeg >= last.elevationDeg) return { ...last };

  for (let i = 0; i < keyframes.length - 1; i++) {
    const k0 = keyframes[i];
    const k1 = keyframes[i + 1];
    if (elevationDeg >= k0.elevationDeg && elevationDeg <= k1.elevationDeg) {
      const span = Math.max(1e-4, k1.elevationDeg - k0.elevationDeg);
      const t = (elevationDeg - k0.elevationDeg) / span;
      return {
        elevationDeg,
        zenith: lerpColor(k0.zenith, k1.zenith, t),
        horizon: lerpColor(k0.horizon, k1.horizon, t),
        fog: lerpColor(k0.fog, k1.fog, t),
        lightColor: lerpColor(k0.lightColor, k1.lightColor, t),
        lightIntensity: lerpNum(k0.lightIntensity, k1.lightIntensity, t),
        ambientSky: lerpColor(k0.ambientSky, k1.ambientSky, t),
        ambientGround: lerpColor(k0.ambientGround, k1.ambientGround, t),
        ambientIntensity: lerpNum(k0.ambientIntensity, k1.ambientIntensity, t),
        exposure: lerpNum(k0.exposure, k1.exposure, t),
      };
    }
  }
  return { ...last };
}
