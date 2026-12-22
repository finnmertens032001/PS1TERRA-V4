/**
 * Real-world solar and lunar position math (declination, hour angle, elevation,
 * azimuth, and lunar phase) in world coords (+X east, +Y up, +Z south).
 * ZERO Three.js imports (unit-testable).
 */

import { clamp, degToRad, radToDeg, smoothstep } from '../core/math';

export interface CelestialState {
  sunDir: { x: number; y: number; z: number };
  moonDir: { x: number; y: number; z: number };
  sunElevationDeg: number;
  sunAzimuthDeg: number;
  moonPhase: number; // 0 = new, 0.5 = full, 1 = new
  nightFactor: number; // 0 = full day, 1 = deep night
  lampFactor: number; // fades lamps/windows on when sun below lampOnDeg
}

function dayOfYearOf(date: Date): number {
  const start = new Date(date.getFullYear(), 0, 0);
  return Math.max(1, Math.min(366, Math.floor((date.getTime() - start.getTime()) / 86_400_000)));
}

/** Computes approximate synodic lunar phase in [0, 1). */
export function computeMoonPhase(date: Date): number {
  const refNewMoonMs = Date.UTC(2000, 0, 6, 18, 14, 0);
  const synodicDays = 29.53058867;
  const days = (date.getTime() - refNewMoonMs) / 86_400_000;
  return (((days / synodicDays) % 1) + 1) % 1;
}

export function computeCelestialState(
  latDeg: number,
  lonDeg: number,
  date: Date,
  hourLocal: number,
  lampOnElevationDeg = -2,
): CelestialState {
  const doy = dayOfYearOf(date);
  const gamma = ((2 * Math.PI) / 365) * (doy - 1 + (hourLocal - 12) / 24);

  // Solar declination & equation of time (radians)
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  const eqTimeMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));

  // Local solar time using longitude offset relative to nearest 15-deg meridian
  const tzOffsetHours = Math.round(lonDeg / 15);
  const timeOffsetMin = eqTimeMin + 4 * (lonDeg - tzOffsetHours * 15);
  const trueSolarMin = (((hourLocal * 60 + timeOffsetMin) % 1440) + 1440) % 1440;
  const haDeg = trueSolarMin / 4 - 180;
  const ha = degToRad(haDeg);
  const lat = degToRad(clamp(latDeg, -89, 89));

  const sinEl = clamp(Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha), -1, 1);
  const el = Math.asin(sinEl);
  const cosAz = clamp((Math.sin(decl) - Math.sin(el) * Math.sin(lat)) / Math.max(1e-5, Math.cos(el) * Math.cos(lat)), -1, 1);
  let az = Math.acos(cosAz);
  if (Math.sin(ha) > 0) az = 2 * Math.PI - az;

  // World frame: +X east, +Y up, +Z south (north = -Z)
  const cosEl = Math.cos(el);
  const sx = cosEl * Math.sin(az);
  const sy = Math.sin(el);
  const sz = -cosEl * Math.cos(az);

  const sunElevationDeg = radToDeg(el);
  const sunAzimuthDeg = radToDeg(az);
  const moonPhase = computeMoonPhase(date);

  // Opposite-ish lunar arc subtly offset by phase
  const phaseTilt = (moonPhase - 0.5) * 0.3;
  const mx = -sx;
  const my = -sy + phaseTilt * 0.15;
  const mz = -sz;
  const mLen = Math.max(1e-5, Math.hypot(mx, my, mz));

  // Smooth night transition: 0 at >= +6 deg, 1 at <= -12 deg
  const nightFactor = smoothstep(6, -12, sunElevationDeg);
  const lampFactor = smoothstep(lampOnElevationDeg + 4, lampOnElevationDeg - 3, sunElevationDeg);

  return {
    sunDir: { x: sx, y: sy, z: sz },
    moonDir: { x: mx / mLen, y: my / mLen, z: mz / mLen },
    sunElevationDeg,
    sunAzimuthDeg,
    moonPhase,
    nightFactor,
    lampFactor,
  };
}
