import { describe, expect, it } from 'vitest';
import { QualityGuard } from '../core/quality';
import { WeatherSystem } from '../world/weather';

describe('WeatherSystem', () => {
  it('drifts wind direction, gusts, and cloud offset around base coverage', () => {
    const w = new WeatherSystem(0.4);
    const s0 = w.getState();
    expect(s0.cloudCoverage).toBeCloseTo(0.4, 2);
    for (let i = 0; i < 60; i++) w.update(0.25);
    const s1 = w.getState();
    expect(Math.hypot(s1.windDirX, s1.windDirZ)).toBeCloseTo(1.0, 4);
    expect(s1.cloudCoverage).toBeGreaterThanOrEqual(0.12);
    expect(s1.cloudCoverage).toBeLessThanOrEqual(0.82);
    expect(Math.hypot(s1.cloudOffsetX, s1.cloudOffsetZ)).toBeGreaterThan(10);
  });

  it('respects explicit tuning coverage override', () => {
    const w = new WeatherSystem(0.4);
    w.setCoverageOverride(0.75);
    const s = w.update(0.5);
    expect(s.cloudCoverage).toBeCloseTo(0.75, 4);
  });
});

describe('QualityGuard extended fallback order', () => {
  it('sheds life -> cloud detail -> shadows -> draw radius -> resolution', () => {
    const q = new QualityGuard(2, 50, 0.5, 'REAL', 2);
    const feedLowFps = () => {
      for (let i = 0; i < 20; i++) {
        const res = q.sample(0.05, true); // 20 FPS < 50 threshold
        if (res) return res;
      }
      return null;
    };

    const s1 = feedLowFps();
    expect(s1?.lifeEnabled).toBe(false);

    const s2 = feedLowFps();
    expect(s2?.cloudDetailLevel).toBe(1);

    const s3 = feedLowFps();
    expect(s3?.cloudDetailLevel).toBe(0);

    const s4 = feedLowFps();
    expect(s4?.shadowMode).toBe('BLOB');

    const s5 = feedLowFps();
    expect(s5?.shadowMode).toBe('OFF');

    const s6 = feedLowFps();
    expect(s6?.drawRadius).toBe(1);

    const s7 = feedLowFps();
    expect(s7?.resScale).toBeLessThan(1.0);
  });
});
