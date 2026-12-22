import { describe, expect, it } from 'vitest';
import { createFallbackDemTile } from '../data/elevation';
import { buildChunkGeometry } from '../terrain/meshBuilder';

describe('fallback DEM placeholder', () => {
  it('stays flat near the local ground level instead of becoming a mountain', () => {
    const t = createFallbackDemTile({ z: 13, x: 4804, y: 3380 }, 64, 55);
    expect(t.isFallback).toBe(true);
    let min = Infinity;
    let max = -Infinity;
    for (const h of t.heights) { min = Math.min(min, h); max = Math.max(max, h); }
    expect(min).toBeGreaterThan(55 - 6);
    expect(max).toBeLessThan(55 + 6);
  });

  it('a placeholder tile built as a chunk stays within a few metres of its base', () => {
    const t = createFallbackDemTile({ z: 13, x: 1, y: 1 }, 64, 40);
    const r = buildChunkGeometry('t', 0, 0, 3300, 32, t, 85, 1, 40);
    expect(r.maxY - r.minY).toBeLessThan(12);
  });
});
