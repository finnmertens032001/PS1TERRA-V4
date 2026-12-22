import { describe, expect, it } from 'vitest';
import { clamp, damp, lerp, triangleHeight } from '../core/math';
import { fbm2D, hash2D, tileableNoise2D } from '../core/noise';
import { HeightSampler } from '../terrain/heightSampler';

describe('math & exact heightAt', () => {
  it('clamps, lerps, and damps correctly', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(lerp(10, 20, 0.25)).toBe(12.5);
    expect(damp(0, 10, 5, 1)).toBeGreaterThan(9.9);
  });

  it('computes exact barycentric triangle height', () => {
    const h = triangleHeight(0.5, 0.25, 0, 0, 0, 0, 10, 1, 1, 20, 0);
    // Plane equation: y = 20*x + 10*z
    expect(h).toBeCloseTo(20 * 0.5 + 10 * 0.25, 5);
  });

  it('HeightSampler matches both diagonal triangles and returns null outside loaded chunks', () => {
    const sampler = new HeightSampler();
    sampler.register({
      key: '13/0/0',
      minX: 0,
      minZ: 0,
      sizeM: 100,
      segments: 1,
      heights: new Float32Array([0, 10, 20, 100]),
    });
    expect(sampler.heightAt(-1, 50)).toBeNull();
    // Inside first triangle (fx+fz <= 1): (0,0)=0, (0,1)=20, (1,0)=10
    expect(sampler.heightAt(25, 25)).toBeCloseTo(0 * 0.5 + 10 * 0.25 + 20 * 0.25, 5);
    // Inside second triangle (fx+fz > 1): (1,0)=10, (0,1)=20, (1,1)=100
    expect(sampler.heightAt(75, 75)).toBeCloseTo(10 * 0.25 + 20 * 0.25 + 100 * 0.5, 5);
  });
});

describe('seeded noise', () => {
  it('hash2D is deterministic and bounded [0,1)', () => {
    const a = hash2D(12, 34, 99);
    const b = hash2D(12, 34, 99);
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(1);
  });

  it('tileable noise wraps cleanly at period boundaries', () => {
    expect(tileableNoise2D(0, 2.3, 8, 8, 42)).toBeCloseTo(tileableNoise2D(8, 2.3, 8, 8, 42), 6);
    expect(fbm2D(1.2, 3.4, 4, 7)).toBeGreaterThanOrEqual(0);
    expect(fbm2D(1.2, 3.4, 4, 7)).toBeLessThanOrEqual(1);
  });
});
