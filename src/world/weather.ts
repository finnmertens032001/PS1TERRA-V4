/**
 * Global weather state: slowly turning wind direction, gusting speed,
 * drifting cloud coverage (default 0.4). Zero Three.js imports (unit-testable).
 */

import { clamp } from '../core/math';

export interface WeatherState {
  windDirX: number;
  windDirZ: number;
  windSpeed: number; // ~0.4 .. 2.2 normalized strength
  gust: number; // 0 .. 1 instantaneous gust pulse
  cloudCoverage: number; // 0 .. 1
  cloudOffsetX: number;
  cloudOffsetZ: number;
}

export class WeatherSystem {
  private elapsed = 0;
  private readonly baseCoverage: number;
  private overrideCoverage: number | null = null;
  private state: WeatherState;

  constructor(defaultCoverage = 0.4) {
    this.baseCoverage = clamp(defaultCoverage, 0, 1);
    this.state = {
      windDirX: 0.86,
      windDirZ: 0.51,
      windSpeed: 0.9,
      gust: 0.2,
      cloudCoverage: this.baseCoverage,
      cloudOffsetX: 0,
      cloudOffsetZ: 0,
    };
  }

  setCoverageOverride(cov: number | null): void {
    this.overrideCoverage = cov === null ? null : clamp(cov, 0, 1);
    if (this.overrideCoverage !== null) this.state.cloudCoverage = this.overrideCoverage;
  }

  update(dtSeconds: number): WeatherState {
    if (dtSeconds > 0 && dtSeconds < 1.0) this.elapsed += dtSeconds;
    const t = this.elapsed;

    // Slow wind direction drift across minutes
    const angle = 0.52 + Math.sin(t * 0.008) * 0.65 + Math.cos(t * 0.0031) * 0.35;
    this.state.windDirX = Math.cos(angle);
    this.state.windDirZ = Math.sin(angle);

    // Smooth breeze + occasional stronger gusts
    const gustWave = Math.max(0, Math.sin(t * 0.21) * Math.sin(t * 0.073 + 1.1));
    this.state.gust = clamp(gustWave * 1.2, 0, 1);
    this.state.windSpeed = 0.65 + Math.sin(t * 0.05) * 0.25 + this.state.gust * 0.95;

    // Slowly drifting cloud coverage around base default
    if (this.overrideCoverage === null) {
      const drift = Math.sin(t * 0.011 + 0.4) * 0.14 + Math.cos(t * 0.0047) * 0.08;
      this.state.cloudCoverage = clamp(this.baseCoverage + drift, 0.12, 0.82);
    } else {
      this.state.cloudCoverage = this.overrideCoverage;
    }

    // World-space cloud scroll offset (shared by cloud planes & ground cloud shadows)
    const speedMetersPerSec = 18 * this.state.windSpeed;
    this.state.cloudOffsetX += this.state.windDirX * speedMetersPerSec * Math.min(dtSeconds, 0.25);
    this.state.cloudOffsetZ += this.state.windDirZ * speedMetersPerSec * Math.min(dtSeconds, 0.25);
    return this.state;
  }

  getState(): WeatherState {
    return this.state;
  }
}
