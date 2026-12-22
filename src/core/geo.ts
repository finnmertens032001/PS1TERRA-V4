/**
 * Coordinate parsing, Web Mercator tile math, and floating-origin world conversion.
 * Pure TypeScript — zero Three.js dependencies.
 */

import { clamp, degToRad, radToDeg } from './math';

export interface LatLon {
  lat: number;
  lon: number;
}

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

export interface WorldOrigin {
  lat: number;
  lon: number;
  z: number;
  originTileX: number;
  originTileY: number;
  metersPerPixel: number;
  tileSizeM: number;
}

export interface TileBoundsWorld {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  sizeM: number;
}

const MAX_MERCATOR_LAT = 85.05112878;
const EARTH_CIRCUMFERENCE_MPP_Z0 = 156543.03392;
const TILE_PX = 256;

function isValidLatLon(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -MAX_MERCATOR_LAT &&
    lat <= MAX_MERCATOR_LAT &&
    lon >= -180 &&
    lon <= 180
  );
}

function parseDmsPart(
  deg: string,
  min: string,
  sec: string,
  hemi: string,
): number {
  const abs = Number(deg) + Number(min) / 60 + Number(sec) / 3600;
  const h = hemi.toUpperCase();
  return h === 'S' || h === 'W' ? -abs : abs;
}

/**
 * Parses Google Maps copied formats:
 * - Decimal: "46.6535098, 25.0293113"
 * - DMS: 46°39'12.6"N 25°01'45.6"E
 * - Google Maps URLs containing @lat,lon (or !3dlat!4dlon, ?q=lat,lon)
 */
export function parseCoordinates(input: string): LatLon | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. Google Maps URL @lat,lon
  const atMatch = trimmed.match(/@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/);
  if (atMatch) {
    const lat = Number(atMatch[1]);
    const lon = Number(atMatch[2]);
    if (isValidLatLon(lat, lon)) return { lat, lon };
  }

  // 2. Google Maps !3dlat!4dlon or ?q=lat,lon
  const dataMatch = trimmed.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (dataMatch) {
    const lat = Number(dataMatch[1]);
    const lon = Number(dataMatch[2]);
    if (isValidLatLon(lat, lon)) return { lat, lon };
  }
  const qMatch = trimmed.match(/[?&](?:q|ll)=(-?\d+(?:\.\d+)?)(?:%2C|,)\s*(-?\d+(?:\.\d+)?)/i);
  if (qMatch) {
    const lat = Number(qMatch[1]);
    const lon = Number(qMatch[2]);
    if (isValidLatLon(lat, lon)) return { lat, lon };
  }

  // 3. DMS: 46°39'12.6"N 25°01'45.6"E (accept flexible quote/degree symbols)
  const dmsRegex =
    /(\d{1,3})\s*[°º]\s*(\d{1,2})\s*['’′]\s*(\d{1,2}(?:\.\d+)?)\s*["”″]?\s*([NSEW])/gi;
  const dmsMatches = [...trimmed.matchAll(dmsRegex)];
  if (dmsMatches.length === 2) {
    const first = dmsMatches[0];
    const second = dmsMatches[1];
    const h1 = first[4].toUpperCase();
    const h2 = second[4].toUpperCase();
    const v1 = parseDmsPart(first[1], first[2], first[3], h1);
    const v2 = parseDmsPart(second[1], second[2], second[3], h2);
    let lat = v1;
    let lon = v2;
    if ((h1 === 'E' || h1 === 'W') && (h2 === 'N' || h2 === 'S')) {
      lat = v2;
      lon = v1;
    }
    if (isValidLatLon(lat, lon)) return { lat, lon };
  }

  // 4. Plain decimal pair: "46.6535098, 25.0293113" or "46.6535098 25.0293113"
  const decMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (decMatch) {
    const lat = Number(decMatch[1]);
    const lon = Number(decMatch[2]);
    if (isValidLatLon(lat, lon)) return { lat, lon };
  }

  return null;
}

export function latLonToTileFloat(
  lat: number,
  lon: number,
  z: number,
): { x: number; y: number } {
  const safeLat = clamp(lat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
  const n = Math.pow(2, z);
  const latRad = degToRad(safeLat);
  const x = ((lon + 180) / 360) * n;
  const y =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { x, y };
}

export function tileToLatLon(x: number, y: number, z: number): LatLon {
  const n = Math.pow(2, z);
  const lon = (x / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  const lat = radToDeg(latRad);
  return { lat, lon };
}

export function metersPerPixel(lat: number, z: number): number {
  const safeLat = clamp(lat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
  return (EARTH_CIRCUMFERENCE_MPP_Z0 * Math.cos(degToRad(safeLat))) / Math.pow(2, z);
}

/**
 * Anchors the floating origin at the requested location's tile floor so world
 * coordinates remain small near the player (1 unit = 1 meter, +X east, +Z south).
 */
export function createWorldOrigin(lat: number, lon: number, z: number): WorldOrigin {
  const safeLat = clamp(lat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
  const f = latLonToTileFloat(safeLat, lon, z);
  const mpp = metersPerPixel(safeLat, z);
  return {
    lat: safeLat,
    lon,
    z,
    originTileX: Math.floor(f.x),
    originTileY: Math.floor(f.y),
    metersPerPixel: mpp,
    tileSizeM: mpp * TILE_PX,
  };
}

export function latLonToWorld(
  lat: number,
  lon: number,
  origin: WorldOrigin,
): { x: number; z: number } {
  const f = latLonToTileFloat(lat, lon, origin.z);
  return {
    x: (f.x - origin.originTileX) * origin.tileSizeM,
    z: (f.y - origin.originTileY) * origin.tileSizeM,
  };
}

export function worldToLatLon(
  wx: number,
  wz: number,
  origin: WorldOrigin,
): LatLon {
  const tx = origin.originTileX + wx / origin.tileSizeM;
  const ty = origin.originTileY + wz / origin.tileSizeM;
  return tileToLatLon(tx, ty, origin.z);
}

export function tileBoundsWorld(tile: TileCoord, origin: WorldOrigin): TileBoundsWorld {
  const minX = (tile.x - origin.originTileX) * origin.tileSizeM;
  const minZ = (tile.y - origin.originTileY) * origin.tileSizeM;
  return {
    minX,
    maxX: minX + origin.tileSizeM,
    minZ,
    maxZ: minZ + origin.tileSizeM,
    sizeM: origin.tileSizeM,
  };
}

export function worldToTile(wx: number, wz: number, origin: WorldOrigin): TileCoord {
  return {
    z: origin.z,
    x: Math.floor(origin.originTileX + wx / origin.tileSizeM),
    y: Math.floor(origin.originTileY + wz / origin.tileSizeM),
  };
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}
