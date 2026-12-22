import { describe, expect, it } from 'vitest';
import { sampleTimeOfDay } from '../style/palettes';
import { computeRiverCarveDepth } from '../terrain/riverCarve';

describe('time of day palettes', () => {
  it('interpolates night vs noon cleanly', () => {
    const night = sampleTimeOfDay(0);
    const noon = sampleTimeOfDay(12);
    expect(night.nightFactor).toBeGreaterThan(0.9);
    expect(noon.nightFactor).toBeLessThan(0.1);
    expect(noon.sunIntensity).toBeGreaterThan(night.sunIntensity);
  });
});

describe('river carving', () => {
  it('carves smoothly along centerline and zeroes outside bank width', () => {
    const segs = [{ ax: 0, az: 0, bx: 100, bz: 0, widthM: 40 }];
    expect(computeRiverCarveDepth(50, 0, segs, 30)).toBeCloseTo(30, 4);
    expect(computeRiverCarveDepth(50, 20, segs, 30)).toBeGreaterThan(0);
    expect(computeRiverCarveDepth(50, 45, segs, 30)).toBe(0);
  });
});
