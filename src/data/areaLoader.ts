/**
 * Downloads only the AWS Terrarium elevation tiles, Esri imagery tiles (data only),
 * and OpenStreetMap Overpass vectors covering a bounded square (1-7 km).
 * Reports progress cleanly for the Map Generator progress bar.
 */

import { tileKey } from '../core/geo';
import { boundsCoveringSquare, tilesCoveringSquare } from '../terrain/heightfield';
import type { MapAreaOsmData } from '../terrain/mapTypes';
import { createFallbackDemTile, fetchDemTile } from './elevation';
import { createBrowserImageDecoder, createFallbackImageryTile, fetchImageryTile } from './imagery';
import { parseOverpassJson } from './overpass';
import type { DemTile, RgbaImage } from './types';

export interface DownloadedAreaData {
  zoom: number;
  demTiles: Array<{ key: string; tile: DemTile }>;
  imageryTiles: Array<{ key: string; image: RgbaImage }>;
  osm: MapAreaOsmData;
  usedFallbackDem: boolean;
}

const OVERPASS_MIRRORS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

function buildAreaOsmQuery(b: { south: number; west: number; north: number; east: number }): string {
  const bbox = `${b.south.toFixed(6)},${b.west.toFixed(6)},${b.north.toFixed(6)},${b.east.toFixed(6)}`;
  return (
    `[out:json][timeout:45];(` +
    `way["natural"~"^(water|coastline|wood|scrub|sand|beach|bare_rock|scree|grassland)$"](${bbox});` +
    `way["waterway"](${bbox});` +
    `way["landuse"~"^(forest|meadow|grass|farmland|farm|orchard|vineyard|residential|commercial|industrial|retail|construction|quarry|railway|cemetery)$"](${bbox});` +
    `way["amenity"~"^(parking|school|hospital)$"](${bbox});` +
    `relation["type"="multipolygon"]["natural"~"^(water|wood|scrub|sand|beach|bare_rock|scree|grassland)$"](${bbox});` +
    `relation["type"="multipolygon"]["landuse"~"^(forest|meadow|grass|farmland|residential|commercial|industrial|retail)$"](${bbox});` +
    `);out tags geom qt;`
  );
}

interface RawEl {
  type: string;
  id: number;
  tags?: Record<string, string>;
  geometry?: Array<{ lat: number; lon: number }>;
}

function parseAreaOsm(json: unknown): MapAreaOsmData {
  const base = parseOverpassJson('area', json);
  const coastlines: MapAreaOsmData['coastlines'] = [];
  const naturalBiomes: MapAreaOsmData['naturalBiomes'] = [];

  const elements = (json as { elements?: RawEl[] })?.elements;
  if (Array.isArray(elements)) {
    for (const el of elements) {
      if (el.type !== 'way' || !el.tags || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
      const tags = el.tags;
      const pts = el.geometry.map((p) => ({ lat: p.lat, lon: p.lon }));

      if (tags.natural === 'coastline') {
        coastlines.push({ id: el.id, points: pts });
        continue;
      }
      if (pts.length >= 4) {
        if (tags.natural === 'sand' || tags.natural === 'beach') {
          naturalBiomes.push({ id: el.id, kind: tags.natural, polygon: pts });
        } else if (tags.natural === 'bare_rock' || tags.natural === 'scree') {
          naturalBiomes.push({ id: el.id, kind: tags.natural === 'scree' ? 'scree' : 'rock', polygon: pts });
        } else if (tags.natural === 'grassland' || tags.landuse === 'grass' || tags.landuse === 'meadow') {
          naturalBiomes.push({ id: el.id, kind: 'grass', polygon: pts });
        }
      }
    }
  }

  return {
    water: base.water,
    woodland: base.woodland ?? [],
    areas: base.areas ?? [],
    agricultural: base.agricultural ?? [],
    coastlines,
    naturalBiomes,
  };
}

async function fetchAreaOsm(
  bounds: { south: number; west: number; north: number; east: number },
  signal?: AbortSignal,
): Promise<MapAreaOsmData> {
  const empty: MapAreaOsmData = {
    water: [],
    woodland: [],
    areas: [],
    agricultural: [],
    coastlines: [],
    naturalBiomes: [],
  };
  const body = `data=${encodeURIComponent(buildAreaOsmQuery(bounds))}`;
  for (const mirror of OVERPASS_MIRRORS) {
    try {
      const res = await fetch(mirror, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body,
        signal,
      });
      if (!res.ok) continue;
      const text = (await res.text()).trimStart();
      if (!text.startsWith('{')) continue;
      const json: unknown = JSON.parse(text);
      return parseAreaOsm(json);
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  return empty;
}

export async function downloadSquareArea(
  lat: number,
  lon: number,
  mapSizeKm: number,
  zoom: number,
  onProgress: (frac: number, stage: string) => void,
  signal?: AbortSignal,
): Promise<DownloadedAreaData> {
  const sizeM = mapSizeKm * 1000;
  const tiles = tilesCoveringSquare(lat, lon, sizeM, zoom);
  const decoder = createBrowserImageDecoder();
  const demTiles: Array<{ key: string; tile: DemTile }> = [];
  const imageryTiles: Array<{ key: string; image: RgbaImage }> = [];
  let usedFallbackDem = false;

  const totalSteps = tiles.length * 2 + 1;
  let done = 0;

  // Fetch elevation & imagery tiles in small bounded batches (3 concurrent)
  const batchSize = 3;
  for (let i = 0; i < tiles.length; i += batchSize) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const slice = tiles.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (tc) => {
        const key = tileKey(tc.z, tc.x, tc.y);
        try {
          const dem = await fetchDemTile(tc, decoder, signal);
          demTiles.push({ key, tile: dem });
        } catch (err) {
          if (signal?.aborted) throw err;
          usedFallbackDem = true;
          demTiles.push({ key, tile: createFallbackDemTile(tc, 64, 0) });
        }
        done++;
        onProgress((done / totalSteps) * 0.9, `Downloading elevation (${demTiles.length}/${tiles.length})...`);

        try {
          const img = await fetchImageryTile(tc, decoder, signal);
          imageryTiles.push({ key, image: img });
        } catch (err) {
          if (signal?.aborted) throw err;
          imageryTiles.push({ key, image: createFallbackImageryTile(tc, 128) });
        }
        done++;
        onProgress((done / totalSteps) * 0.9, `Downloading biome data (${imageryTiles.length}/${tiles.length})...`);
      }),
    );
  }

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress(0.92, 'Downloading OpenStreetMap water & biomes...');
  const bounds = boundsCoveringSquare(lat, lon, sizeM, zoom);
  const osm = await fetchAreaOsm(bounds, signal);
  onProgress(1.0, 'Area downloaded');

  return { zoom, demTiles, imageryTiles, osm, usedFallbackDem };
}
