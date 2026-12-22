import { describe, expect, it } from 'vitest';
import {
  createWorldOrigin,
  latLonToTileFloat,
  latLonToWorld,
  metersPerPixel,
  parseCoordinates,
  tileBoundsWorld,
  tileToLatLon,
  worldToLatLon,
} from '../core/geo';

describe('coordinate parsing', () => {
  it('parses decimal pair with comma', () => {
    const r = parseCoordinates('46.6535098, 25.0293113');
    expect(r).not.toBeNull();
    expect(r!.lat).toBeCloseTo(46.6535098, 6);
    expect(r!.lon).toBeCloseTo(25.0293113, 6);
  });

  it('parses DMS string', () => {
    const r = parseCoordinates(`46°39'12.6"N 25°01'45.6"E`);
    expect(r).not.toBeNull();
    expect(r!.lat).toBeCloseTo(46.6535, 3);
    expect(r!.lon).toBeCloseTo(25.0293, 3);
  });

  it('parses Google Maps URL with @lat,lon', () => {
    const r = parseCoordinates('https://www.google.com/maps/@46.6535098,25.0293113,14z');
    expect(r).not.toBeNull();
    expect(r!.lat).toBeCloseTo(46.6535098, 6);
    expect(r!.lon).toBeCloseTo(25.0293113, 6);
  });

  it('rejects garbage and out-of-range coordinates', () => {
    expect(parseCoordinates('not coordinates')).toBeNull();
    expect(parseCoordinates('95.0, 25.0')).toBeNull();
    expect(parseCoordinates('46.0, 210.0')).toBeNull();
  });
});

describe('Web Mercator & floating origin', () => {
  it('round-trips tileFloat <-> latLon', () => {
    const lat = 46.6535;
    const lon = 25.0293;
    const tf = latLonToTileFloat(lat, lon, 13);
    const back = tileToLatLon(tf.x, tf.y, 13);
    expect(back.lat).toBeCloseTo(lat, 5);
    expect(back.lon).toBeCloseTo(lon, 5);
  });

  it('computes expected zoom-13 meters per pixel (~13m at lat 46.6)', () => {
    const mpp = metersPerPixel(46.6535, 13);
    expect(mpp).toBeGreaterThan(12);
    expect(mpp).toBeLessThan(14);
  });

  it('keeps floating-origin world coords inside start tile [0, tileSizeM)', () => {
    const origin = createWorldOrigin(46.6535, 25.0293, 13);
    const w = latLonToWorld(46.6535, 25.0293, origin);
    const b = tileBoundsWorld({ z: 13, x: origin.originTileX, y: origin.originTileY }, origin);
    expect(w.x).toBeGreaterThanOrEqual(b.minX);
    expect(w.x).toBeLessThanOrEqual(b.maxX);
    expect(w.z).toBeGreaterThanOrEqual(b.minZ);
    expect(w.z).toBeLessThanOrEqual(b.maxZ);
    const ll = worldToLatLon(w.x, w.z, origin);
    expect(ll.lat).toBeCloseTo(46.6535, 5);
    expect(ll.lon).toBeCloseTo(25.0293, 5);
  });
});
