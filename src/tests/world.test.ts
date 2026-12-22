import { describe, expect, it } from 'vitest';
import { sampleTimeOfDay } from '../style/palettes';
import { computeRiverCarveDepth } from '../terrain/riverCarve';
import { selectNearestIndices } from '../world/lightPool';
import { classifyVegetation, isPointNearPolyline } from '../world/vegetationClassifier';

describe('time of day palettes', () => {
  it('interpolates night vs noon cleanly', () => {
    const night = sampleTimeOfDay(0);
    const noon = sampleTimeOfDay(12);
    expect(night.nightFactor).toBeGreaterThan(0.9);
    expect(noon.nightFactor).toBeLessThan(0.1);
    expect(noon.sunIntensity).toBeGreaterThan(night.sunIntensity);
  });
});

describe('vegetation classifier & exclusions', () => {
  it('classifies conifer, broadleaf, birch, and respects treeline & slope', () => {
    expect(classifyVegetation(36, 56, 28, 1200, 12, 1800)).toBe('conifer');
    expect(classifyVegetation(56, 86, 40, 600, 10, 1800)).toBe('broadleaf');
    expect(classifyVegetation(95, 118, 60, 400, 8, 1800)).toBe('birch');
    expect(classifyVegetation(36, 56, 28, 1950, 10, 1800)).toBe('none'); // above treeline
    expect(classifyVegetation(36, 56, 28, 600, 50, 1800)).toBe('none'); // too steep
    expect(classifyVegetation(120, 118, 115, 600, 5, 1800)).toBe('none'); // rock/urban gray
  });

  it('detects proximity to road/water exclusion polylines', () => {
    const segs = [{ ax: 0, az: 0, bx: 100, bz: 0, pad: 8 }];
    expect(isPointNearPolyline(50, 5, segs)).toBe(true);
    expect(isPointNearPolyline(50, 20, segs)).toBe(false);
  });
});

describe('river carving & dynamic light pool selection', () => {
  it('carves smoothly along centerline and zeroes outside bank width', () => {
    const segs = [{ ax: 0, az: 0, bx: 100, bz: 0, widthM: 40 }];
    expect(computeRiverCarveDepth(50, 0, segs, 30)).toBeCloseTo(30, 4);
    expect(computeRiverCarveDepth(50, 20, segs, 30)).toBeGreaterThan(0);
    expect(computeRiverCarveDepth(50, 45, segs, 30)).toBe(0);
  });

  it('selects nearest lamp anchors for fixed LightPool', () => {
    const anchors = [
      { x: 100, z: 0 },
      { x: 5, z: 0 },
      { x: 25, z: 0 },
      { x: 12, z: 0 },
    ];
    expect(selectNearestIndices(0, 0, anchors, 2)).toEqual([1, 3]);
  });
});
