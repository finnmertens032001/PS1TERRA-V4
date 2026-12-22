import { describe, expect, it } from 'vitest';
import { decodeTerrariumRgba, sampleDemBilinear, terrariumUrl } from '../data/elevation';
import { esriImageryUrl } from '../data/imagery';
import { stylizeSatelliteBuffer } from '../data/satStyle';
import { LruCache } from '../data/cache';
import { EARTHY_TERRAIN_PALETTE } from '../style/palettes';

describe('elevation & imagery clients', () => {
  it('decodes AWS Terrarium formula R*256 + G + B/256 - 32768', () => {
    // Sea level (0m) -> 32768 = 128*256 + 0 + 0
    // 1000.5m -> 33768.5 = 131*256 + 232 + 128/256
    const img = {
      width: 2,
      height: 1,
      data: new Uint8ClampedArray([128, 0, 0, 255, 131, 232, 128, 255]),
    };
    const h = decodeTerrariumRgba(img);
    expect(h[0]).toBeCloseTo(0, 4);
    expect(h[1]).toBeCloseTo(1000.5, 4);
  });

  it('uses correct URL order (terrarium z/x/y, esri z/y/x)', () => {
    expect(terrariumUrl(13, 4665, 2900)).toContain('/13/4665/2900.png');
    expect(esriImageryUrl(13, 4665, 2900)).toContain('/tile/13/2900/4665');
  });

  it('samples DEM bilinearly', () => {
    const dem = {
      key: '13/0/0',
      x: 0,
      y: 0,
      z: 13,
      width: 2,
      height: 2,
      heights: new Float32Array([0, 10, 20, 30]),
    };
    expect(sampleDemBilinear(dem, 0.5, 0.5)).toBeCloseTo(15, 5);
  });

  it('stylizes satellite buffer into target size using earthy palette', () => {
    const src = {
      width: 4,
      height: 4,
      data: new Uint8ClampedArray(4 * 4 * 4).fill(180),
    };
    const out = stylizeSatelliteBuffer(src, 16, EARTHY_TERRAIN_PALETTE, 0.4, 0.35);
    expect(out.width).toBe(16);
    expect(out.height).toBe(16);
    expect(out.data.length).toBe(16 * 16 * 4);
    const r = out.data[0];
    const g = out.data[1];
    const b = out.data[2];
    const matched = EARTHY_TERRAIN_PALETTE.some((p) => p[0] === r && p[1] === g && p[2] === b);
    expect(matched).toBe(true);
  });
});

describe('cache', () => {
  it('evicts least-recently-used entries in LruCache', () => {
    const c = new LruCache<number>(2);
    c.set('a', 1);
    c.set('b', 2);
    expect(c.get('a')).toBe(1);
    c.set('c', 3);
    expect(c.has('b')).toBe(false);
    expect(c.get('a')).toBe(1);
    expect(c.get('c')).toBe(3);
  });
});
