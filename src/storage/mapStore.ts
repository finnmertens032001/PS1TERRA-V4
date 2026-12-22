/**
 * IndexedDB saved map store plus JSON/base64 .psxmap export & import.
 * Stores coordinates, slider values, and generated heightfield/biome/water data.
 */

import type { GeneratedMapData, MapPreviewData, SavedMapMeta } from '../terrain/mapTypes';

const DB_NAME = 'psx-saved-maps';
const DB_VERSION = 1;
const META_STORE = 'meta';
const DATA_STORE = 'data';

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(DATA_STORE)) db.createObjectStore(DATA_STORE);
      };
      req.onerror = () => resolve(null);
      req.onsuccess = () => resolve(req.result);
    } catch {
      resolve(null);
    }
  });
}

function makeMapId(): string {
  return `map_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function listSavedMaps(): Promise<SavedMapMeta[]> {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(META_STORE, 'readonly');
      const req = tx.objectStore(META_STORE).getAll();
      req.onsuccess = () => {
        const items = (req.result as SavedMapMeta[] | undefined) ?? [];
        items.sort((a, b) => b.createdAt - a.createdAt);
        resolve(items);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function saveMapToDb(name: string, data: GeneratedMapData, existingId?: string): Promise<SavedMapMeta> {
  const id = existingId ?? makeMapId();
  const meta: SavedMapMeta = {
    id,
    name: name.trim() || `${data.params.lat.toFixed(3)}, ${data.params.lon.toFixed(3)}`,
    createdAt: Date.now(),
    params: { ...data.params },
    sizeM: data.sizeM,
    gridSize: data.gridSize,
    spacingM: data.spacingM,
    minElev: data.minElev,
    maxElev: data.maxElev,
  };
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is unavailable in this browser');
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([META_STORE, DATA_STORE], 'readwrite');
    tx.objectStore(META_STORE).put(meta);
    tx.objectStore(DATA_STORE).put(data, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save map'));
  });
  return meta;
}

export async function loadMapFromDb(id: string): Promise<{ meta: SavedMapMeta; data: GeneratedMapData } | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([META_STORE, DATA_STORE], 'readonly');
      const metaReq = tx.objectStore(META_STORE).get(id);
      const dataReq = tx.objectStore(DATA_STORE).get(id);
      tx.oncomplete = () => {
        const meta = metaReq.result as SavedMapMeta | undefined;
        const data = dataReq.result as GeneratedMapData | undefined;
        resolve(meta && data ? { meta, data } : null);
      };
      tx.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function deleteMapFromDb(id: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction([META_STORE, DATA_STORE], 'readwrite');
    tx.objectStore(META_STORE).delete(id);
    tx.objectStore(DATA_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function f32ToB64(arr: Float32Array): string {
  return bytesToBase64(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
}

function u8ToB64(arr: Uint8Array): string {
  return bytesToBase64(arr);
}

function b64ToF32(b64: string): Float32Array {
  const bytes = base64ToBytes(b64);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

interface ExportedMapFile {
  format: 'psx-terrain-map-v1';
  meta: SavedMapMeta;
  data: {
    params: GeneratedMapData['params'];
    sizeM: number;
    halfM: number;
    gridSize: number;
    spacingM: number;
    minElev: number;
    maxElev: number;
    originalHeights: string;
    heights: string;
    waterDepth: string;
    waterSurface: string;
    activeWaterSurface: string;
    biomeMask: string;
    lakes: GeneratedMapData['lakes'];
    rivers: GeneratedMapData['rivers'];
    osmWaterCount: number;
    preview: {
      gridSize: number;
      sizeM: number;
      minElev: number;
      maxElev: number;
      originalHeights: string;
      waterDepth: string;
      waterSurface: string;
      biomeMask: string;
    };
  };
}

export function serializeMapToBlob(meta: SavedMapMeta, data: GeneratedMapData): Blob {
  const payload: ExportedMapFile = {
    format: 'psx-terrain-map-v1',
    meta,
    data: {
      params: data.params,
      sizeM: data.sizeM,
      halfM: data.halfM,
      gridSize: data.gridSize,
      spacingM: data.spacingM,
      minElev: data.minElev,
      maxElev: data.maxElev,
      originalHeights: f32ToB64(data.originalHeights),
      heights: f32ToB64(data.heights),
      waterDepth: f32ToB64(data.waterDepth),
      waterSurface: f32ToB64(data.waterSurface),
      activeWaterSurface: f32ToB64(data.activeWaterSurface),
      biomeMask: u8ToB64(data.biomeMask),
      lakes: data.lakes,
      rivers: data.rivers,
      osmWaterCount: data.osmWaterCount,
      preview: {
        gridSize: data.preview.gridSize,
        sizeM: data.preview.sizeM,
        minElev: data.preview.minElev,
        maxElev: data.preview.maxElev,
        originalHeights: f32ToB64(data.preview.originalHeights),
        waterDepth: f32ToB64(data.preview.waterDepth),
        waterSurface: f32ToB64(data.preview.waterSurface),
        biomeMask: u8ToB64(data.preview.biomeMask),
      },
    },
  };
  return new Blob([JSON.stringify(payload)], { type: 'application/json' });
}

export function triggerMapDownload(meta: SavedMapMeta, data: GeneratedMapData): void {
  const blob = serializeMapToBlob(meta, data);
  const url = URL.createObjectURL(blob);
  const safeName = meta.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'map';
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}.psxmap`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function importMapFile(file: File): Promise<SavedMapMeta> {
  const text = await file.text();
  const parsed = JSON.parse(text) as ExportedMapFile;
  if (!parsed || parsed.format !== 'psx-terrain-map-v1' || !parsed.meta || !parsed.data) {
    throw new Error('Invalid .psxmap file format');
  }
  const p = parsed.data.preview;
  const preview: MapPreviewData = {
    gridSize: p.gridSize,
    sizeM: p.sizeM,
    minElev: p.minElev,
    maxElev: p.maxElev,
    originalHeights: b64ToF32(p.originalHeights),
    waterDepth: b64ToF32(p.waterDepth),
    waterSurface: b64ToF32(p.waterSurface),
    biomeMask: base64ToBytes(p.biomeMask),
  };
  const data: GeneratedMapData = {
    params: parsed.data.params,
    sizeM: parsed.data.sizeM,
    halfM: parsed.data.halfM,
    gridSize: parsed.data.gridSize,
    spacingM: parsed.data.spacingM,
    minElev: parsed.data.minElev,
    maxElev: parsed.data.maxElev,
    originalHeights: b64ToF32(parsed.data.originalHeights),
    heights: b64ToF32(parsed.data.heights),
    waterDepth: b64ToF32(parsed.data.waterDepth),
    waterSurface: b64ToF32(parsed.data.waterSurface),
    activeWaterSurface: b64ToF32(parsed.data.activeWaterSurface),
    biomeMask: base64ToBytes(parsed.data.biomeMask),
    lakes: parsed.data.lakes ?? [],
    rivers: parsed.data.rivers ?? [],
    preview,
    osmWaterCount: parsed.data.osmWaterCount ?? 0,
  };
  return saveMapToDb(parsed.meta.name, data);
}
