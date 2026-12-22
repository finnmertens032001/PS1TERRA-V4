/**
 * Rate-limited OpenStreetMap Nominatim place search client.
 * - Max 1 request per second
 * - Only triggered explicitly (Enter press, no autocomplete)
 */

export interface PlaceSearchResult {
  displayName: string;
  lat: number;
  lon: number;
}

const MIN_INTERVAL_MS = 1000;
let lastRequestAt = 0;

export async function searchPlaceNominatim(
  query: string,
  signal?: AbortSignal,
): Promise<PlaceSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const now = Date.now();
  const waitMs = MIN_INTERVAL_MS - (now - lastRequestAt);
  if (waitMs > 0) {
    await new Promise<void>((resolve, reject) => {
      const t = window.setTimeout(resolve, waitMs);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    });
  }
  lastRequestAt = Date.now();

  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(trimmed)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Place search failed (HTTP ${res.status})`);
  }
  const json = (await res.json()) as Array<{ display_name?: string; lat?: string; lon?: string }>;
  if (!Array.isArray(json)) return [];

  const out: PlaceSearchResult[] = [];
  for (const item of json) {
    const lat = Number(item.lat);
    const lon = Number(item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    out.push({
      displayName: item.display_name || `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
      lat,
      lon,
    });
  }
  return out;
}
