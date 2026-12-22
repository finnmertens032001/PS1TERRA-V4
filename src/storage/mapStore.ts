/**
 * IndexedDB saved map store plus JSON/base64 .psxmap export & import (v4, versioned hydrology).
 * Backward-compatible reading of v2/v3 saved maps (flags old saves for automatic regeneration).
 */

import { MAP_DATA_VERSION, type GeneratedMapData, type MapPreviewData, type SavedMapMeta } from '../terrain/mapTypes';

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

export async function saveMapToDb(name: string, data: GeneratedMapData, existingId?: string, overrideVersion?: number): Promise<SavedMapMeta> {
  const id = existingId ?? makeMapId();
  const version = overrideVersion ?? data.version ?? MAP_DATA_VERSION;
  data.version = version;
  const meta: SavedMapMeta = {
    id,
    name: name.trim() || `${data.params.lat.toFixed(3)}, ${data.params.lon.toFixed(3)}`,
    createdAt: Date.now(),
    version,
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

export async function loadMapFromDb(
  id: string,
): Promise<{ meta: SavedMapMeta; data: GeneratedMapData; needsRegenerate: boolean } | null> {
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
        if (meta && data && data.colorTintRgb && data.bankMask && data.bankWeight) {
          data.lakes = data.lakes ?? [];
          data.waterEdits = data.waterEdits ?? [];
          data.riverOverrides = data.riverOverrides ?? {};
          data.preview.lakes = data.preview.lakes ?? [];
          data.preview.editMetas = data.preview.editMetas ?? [];
          const ver = data.version ?? meta.version ?? 3;
          resolve({ meta, data, needsRegenerate: ver < MAP_DATA_VERSION });
        } else {
          resolve(null);
        }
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

interface SerializedLake {
  editId: string;
  type: 'fillLake' | 'pond';
  levelM: number;
  outline: Array<{ x: number; z: number }>;
  maskBounds?: { minX: number; minZ: number; sizeM: number; gridSize: number };
  maskB64?: string;
  overflowPoint?: { x: number; z: number };
}

function serializeLakes(lakes: GeneratedMapData['lakes']): SerializedLake[] {
  return lakes.map((l) => ({
    editId: l.editId,
    type: l.type,
    levelM: l.levelM,
    outline: l.outline,
    maskBounds: l.maskBounds,
    maskB64: l.mask ? u8ToB64(l.mask) : undefined,
    overflowPoint: l.overflowPoint,
  }));
}

function deserializeLakes(arr: SerializedLake[] | undefined): GeneratedMapData['lakes'] {
  if (!Array.isArray(arr)) return [];
  return arr.map((l) => ({
    editId: l.editId,
    type: l.type,
    levelM: l.levelM,
    outline: l.outline ?? [],
    maskBounds: l.maskBounds,
    mask: l.maskB64 ? base64ToBytes(l.maskB64) : undefined,
    overflowPoint: l.overflowPoint,
  }));
}

interface SerializedWaterTile {
  tx: number;
  tz: number;
  minX: number;
  minZ: number;
  sizeM: number;
  gridSize: number;
  sdf: string;
  level: string;
}

interface ExportedMapFileV4 {
  format: 'psx-terrain-map-v4' | 'psx-terrain-map-v3' | 'psx-terrain-map-v2';
  meta: SavedMapMeta;
  data: {
    version?: number;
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
    activeWaterSurface: string;
    waterSdfSize?: number;
    waterSdf?: string;
    waterSdfLevel?: string;
    waterTileMeta?: GeneratedMapData['waterTileMeta'];
    waterTiles?: SerializedWaterTile[];
    biomeMask: string;
    bankMask: string;
    bankWeight: string;
    colorTintSize: number;
    colorTintRgb: string;
    rivers: GeneratedMapData['rivers'];
    lakes?: SerializedLake[];
    waterEdits?: GeneratedMapData['waterEdits'];
    riverOverrides?: GeneratedMapData['riverOverrides'];
    preview: {
      gridSize: number;
      sizeM: number;
      minElev: number;
      maxElev: number;
      heights: string;
      waterSurface: string;
      waterSdf?: string;
      waterSdfLevel?: string;
      biomeMask: string;
      bankMask: string;
      bankWeight: string;
      colorTintRgb: string;
      rivers: GeneratedMapData['rivers'];
      lakes?: SerializedLake[];
      editMetas?: GeneratedMapData['preview']['editMetas'];
      seaLevelY: number | null;
    };
  };
}

export function serializeMapToBlob(meta: SavedMapMeta, data: GeneratedMapData): Blob {
  const sLakes = serializeLakes(data.lakes ?? []);
  const pLakes = serializeLakes(data.preview.lakes ?? []);
  const version = data.version ?? meta.version ?? MAP_DATA_VERSION;
  const payload: ExportedMapFileV4 = {
    format: 'psx-terrain-map-v4',
    meta: { ...meta, version },
    data: {
      version,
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
      activeWaterSurface: f32ToB64(data.activeWaterSurface),
      waterSdfSize: data.waterSdfSize,
      waterSdf: data.waterSdf ? f32ToB64(data.waterSdf) : undefined,
      waterSdfLevel: data.waterSdfLevel ? f32ToB64(data.waterSdfLevel) : undefined,
      waterTileMeta: data.waterTileMeta,
      waterTiles: data.waterTiles?.map((t) => ({
        tx: t.tx,
        tz: t.tz,
        minX: t.minX,
        minZ: t.minZ,
        sizeM: t.sizeM,
        gridSize: t.gridSize,
        sdf: f32ToB64(t.sdf),
        level: f32ToB64(t.level),
      })),
      biomeMask: u8ToB64(data.biomeMask),
      bankMask: u8ToB64(data.bankMask),
      bankWeight: u8ToB64(data.bankWeight),
      colorTintSize: data.colorTintSize,
      colorTintRgb: u8ToB64(data.colorTintRgb),
      rivers: data.rivers,
      lakes: sLakes,
      waterEdits: data.waterEdits ?? [],
      riverOverrides: data.riverOverrides ?? {},
      preview: {
        gridSize: data.preview.gridSize,
        sizeM: data.preview.sizeM,
        minElev: data.preview.minElev,
        maxElev: data.preview.maxElev,
        heights: f32ToB64(data.preview.heights),
        waterSurface: f32ToB64(data.preview.waterSurface),
        waterSdf: data.preview.waterSdf ? f32ToB64(data.preview.waterSdf) : undefined,
        waterSdfLevel: data.preview.waterSdfLevel ? f32ToB64(data.preview.waterSdfLevel) : undefined,
        biomeMask: u8ToB64(data.preview.biomeMask),
        bankMask: u8ToB64(data.preview.bankMask),
        bankWeight: f32ToB64(data.preview.bankWeight),
        colorTintRgb: u8ToB64(data.preview.colorTintRgb),
        rivers: data.preview.rivers,
        lakes: pLakes,
        editMetas: data.preview.editMetas ?? [],
        seaLevelY: data.preview.seaLevelY,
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
  const parsed = JSON.parse(text) as ExportedMapFileV4;
  if (
    !parsed ||
    (parsed.format !== 'psx-terrain-map-v4' &&
      parsed.format !== 'psx-terrain-map-v3' &&
      parsed.format !== 'psx-terrain-map-v2') ||
    !parsed.meta ||
    !parsed.data
  ) {
    throw new Error('Invalid or outdated .psxmap file format');
  }
  const importedVersion =
    parsed.format === 'psx-terrain-map-v4'
      ? parsed.data.version ?? parsed.meta.version ?? MAP_DATA_VERSION
      : parsed.format === 'psx-terrain-map-v3'
        ? 3
        : 2;
  const p = parsed.data.preview;
  const preview: MapPreviewData = {
    gridSize: p.gridSize,
    sizeM: p.sizeM,
    minElev: p.minElev,
    maxElev: p.maxElev,
    heights: b64ToF32(p.heights),
    waterSurface: b64ToF32(p.waterSurface),
    waterSdf: p.waterSdf ? b64ToF32(p.waterSdf) : new Float32Array(p.gridSize * p.gridSize).fill(1e6),
    waterSdfLevel: p.waterSdfLevel ? b64ToF32(p.waterSdfLevel) : new Float32Array(p.gridSize * p.gridSize).fill(NaN),
    biomeMask: base64ToBytes(p.biomeMask),
    bankMask: base64ToBytes(p.bankMask),
    bankWeight: b64ToF32(p.bankWeight),
    colorTintRgb: base64ToBytes(p.colorTintRgb),
    rivers: p.rivers ?? [],
    lakes: deserializeLakes(p.lakes),
    editMetas: p.editMetas ?? [],
    seaLevelY: p.seaLevelY ?? null,
  };
  const data: GeneratedMapData = {
    version: importedVersion,
    params: {
      ...parsed.data.params,
      mainRiverWidthM: parsed.data.params.mainRiverWidthM ?? 400,
      matchRealWidth: parsed.data.params.matchRealWidth ?? true,
    },
    sizeM: parsed.data.sizeM,
    halfM: parsed.data.halfM,
    gridSize: parsed.data.gridSize,
    spacingM: parsed.data.spacingM,
    minElev: parsed.data.minElev,
    maxElev: parsed.data.maxElev,
    originalHeights: b64ToF32(parsed.data.originalHeights),
    heights: b64ToF32(parsed.data.heights),
    waterDepth: b64ToF32(parsed.data.waterDepth),
    activeWaterSurface: b64ToF32(parsed.data.activeWaterSurface),
    waterSdfSize: parsed.data.waterSdfSize ?? 0,
    waterSdf: parsed.data.waterSdf ? b64ToF32(parsed.data.waterSdf) : new Float32Array(0),
    waterSdfLevel: parsed.data.waterSdfLevel ? b64ToF32(parsed.data.waterSdfLevel) : new Float32Array(0),
    waterTileMeta: parsed.data.waterTileMeta,
    waterTiles: parsed.data.waterTiles?.map((t) => ({
      tx: t.tx,
      tz: t.tz,
      minX: t.minX,
      minZ: t.minZ,
      sizeM: t.sizeM,
      gridSize: t.gridSize,
      sdf: b64ToF32(t.sdf),
      level: b64ToF32(t.level),
    })),
    biomeMask: base64ToBytes(parsed.data.biomeMask),
    bankMask: base64ToBytes(parsed.data.bankMask),
    bankWeight: base64ToBytes(parsed.data.bankWeight),
    colorTintSize: parsed.data.colorTintSize,
    colorTintRgb: base64ToBytes(parsed.data.colorTintRgb),
    rivers: parsed.data.rivers ?? [],
    lakes: deserializeLakes(parsed.data.lakes),
    waterEdits: parsed.data.waterEdits ?? [],
    riverOverrides: parsed.data.riverOverrides ?? {},
    preview,
  };
  return saveMapToDb(parsed.meta.name, data, undefined, importedVersion);
}
