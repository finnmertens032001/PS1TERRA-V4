/**
 * In-memory LRU tile cache + optional IndexedDB helper for offline/revisit speed.
 * ZERO Three.js imports.
 */

export class LruCache<V> {
  private readonly maxEntries: number;
  private readonly map = new Map<string, V>();

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: string): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export interface SimpleIdbCache {
  get<T>(store: string, key: string): Promise<T | undefined>;
  put<T>(store: string, key: string, value: T): Promise<void>;
}

export function openTileIdb(dbName = 'psx-terrain-cache'): Promise<SimpleIdbCache | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('dem')) db.createObjectStore('dem');
        if (!db.objectStoreNames.contains('sat')) db.createObjectStore('sat');
        if (!db.objectStoreNames.contains('osm')) db.createObjectStore('osm');
      };
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        resolve({
          get<T>(store: string, key: string): Promise<T | undefined> {
            return new Promise((res) => {
              try {
                const tx = db.transaction(store, 'readonly');
                const r = tx.objectStore(store).get(key);
                r.onsuccess = () => res(r.result as T | undefined);
                r.onerror = () => res(undefined);
              } catch {
                res(undefined);
              }
            });
          },
          put<T>(store: string, key: string, value: T): Promise<void> {
            return new Promise((res) => {
              try {
                const tx = db.transaction(store, 'readwrite');
                tx.objectStore(store).put(value, key);
                tx.oncomplete = () => res();
                tx.onerror = () => res();
              } catch {
                res();
              }
            });
          },
        });
      };
    } catch {
      resolve(null);
    }
  });
}
