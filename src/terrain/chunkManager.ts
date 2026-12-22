/**
 * Streams zoom-13 terrain chunks around the player with:
 * - Center-tile-first staged loading (player tile loads first, then neighbors one at a time)
 * - Optional low-priority 4x4 z15 child imagery upgrade gated by ENABLE_HIRES_IMAGERY
 * - LRU tile cache (DEM + z13 raw + z15 child tiles + naturalized results)
 * - Off-main-thread Web Worker for naturalize, stylizeSatelliteBuffer, and computeForestField
 *   with visible warning if falling back to main thread
 * - Deduplicated dirty queue processing at most one heavy job per frame
 * - 3 LOD levels with hysteresis and stitched borders (only rebuilt when stitching/neighbor DEM changes)
 */

import * as THREE from 'three';
import type { AppConfig } from '../config';
import type { TileCoord, WorldOrigin } from '../core/geo';
import { tileBoundsWorld, tileKey } from '../core/geo';
import { LruCache } from '../data/cache';
import { createFallbackDemTile, fetchDemTile } from '../data/elevation';
import { PriorityFetchQueue } from '../data/fetcher';
import {
  childTilesFor,
  createBrowserImageDecoder,
  createFallbackImageryTile,
  fetchImageryTile,
  stitchTileGrid,
} from '../data/imagery';
import {
  naturalizeSatelliteBuffer,
  type NaturalizeOptions,
  type NaturalizeResult,
  type NaturalizeStats,
} from '../data/naturalize';
import type { NaturalizeWorkerRequest, NaturalizeWorkerResponse } from '../data/naturalizeWorker';
import { stylizeSatelliteBuffer, type SatNeighbors } from '../data/satStyle';
import type { DemTile, ImageDecoder, OsmChunkData, RgbaImage } from '../data/types';
import { EARTHY_TERRAIN_PALETTE } from '../style/palettes';
import type { PsxSharedUniforms } from '../style/psxShaderChunks';
import { estimateTreeLineM } from '../world/biomeEcology';
import { computeForestField, FOREST_FIELD_SIZE, type ForestField, type ForestFieldOptions } from '../world/forestField';
import type { HeightSampler } from './heightSampler';
import type { LodLevel, PlannedChunk } from './lod';
import { planChunkRing } from './lod';
import { buildChunkGeometry, type EdgeNeighborSegments } from './meshBuilder';
import { createTerrainMaterial } from './terrainShader';

interface CachedCleanEntry {
  sig: string;
  result: NaturalizeResult;
}

interface LoadedChunk {
  key: string;
  tile: TileCoord;
  lod: LodLevel;
  edgeSegments: EdgeNeighborSegments;
  neighborDemSig: string;
  meshConfigSig: string;
  satNeighborSig: string;
  appliedNatSig: string;
  appliedForestSig: string;
  dem: DemTile;
  satRaw: RgbaImage;
  satHiRes: RgbaImage | null;
  satClean: RgbaImage;
  natMask: Uint8Array | null;
  natStats: NaturalizeStats | null;
  satStyled: RgbaImage;
  osm?: OsmChunkData;
  forestField: ForestField;
  forestDensityTex: THREE.DataTexture;
  texture: THREE.DataTexture;
  material: THREE.MeshLambertMaterial;
  mesh: THREE.Mesh;
  triangles: number;
  natEpoch: number;
  stylizeEpoch: number;
  forestEpoch: number;
}

export interface ChunkReadyInfo {
  key: string;
  tile: TileCoord;
  dem: DemTile;
  raw: RgbaImage;
  activeImage: RgbaImage;
  styled: RgbaImage;
  mask: Uint8Array | null;
  stats: NaturalizeStats | null;
  forestField: ForestField;
}

export interface ChunkTextureUpdateInfo {
  key: string;
  tile: TileCoord;
  dem: DemTile;
  raw: RgbaImage;
  activeImage: RgbaImage;
  styled: RgbaImage;
  mask: Uint8Array | null;
  stats: NaturalizeStats | null;
  forestField: ForestField;
}

interface PendingWorkerJob {
  resolve: (res: unknown) => void;
  reject: (err: Error) => void;
}

// Monotonic object IDs for cheap, exact neighbor/image change detection
let _nextObjId = 1;
const _demIds = new WeakMap<DemTile, number>();
const _imgIds = new WeakMap<RgbaImage, number>();
const _maskIds = new WeakMap<Uint8Array, number>();

function getDemId(dem: DemTile | undefined): number {
  if (!dem) return 0;
  let id = _demIds.get(dem);
  if (!id) {
    id = _nextObjId++;
    _demIds.set(dem, id);
  }
  return id;
}

function getImgId(img: RgbaImage | undefined): number {
  if (!img) return 0;
  let id = _imgIds.get(img);
  if (!id) {
    id = _nextObjId++;
    _imgIds.set(img, id);
  }
  return id;
}

function getMaskId(mask: Uint8Array | null | undefined): number {
  if (!mask) return 0;
  let id = _maskIds.get(mask);
  if (!id) {
    id = _nextObjId++;
    _maskIds.set(mask, id);
  }
  return id;
}

function checksumIds(items: ReadonlyArray<{ id: number }> | undefined): number {
  if (!items || items.length === 0) return 0;
  let h = items.length | 0;
  for (let i = 0; i < items.length; i++) {
    h = (Math.imul(h, 31) + (items[i].id | 0)) | 0;
  }
  return h >>> 0;
}

function osmNaturalizeSig(osm?: OsmChunkData): string {
  if (!osm) return 'no-osm';
  const bLen = osm.buildings.length;
  const rLen = osm.roads.length;
  const wLen = osm.water.length;
  const aLen = osm.areas?.length ?? 0;
  const gLen = osm.agricultural?.length ?? 0;
  const rlLen = osm.railways?.length ?? 0;
  if (bLen === 0 && rLen === 0 && wLen === 0 && aLen === 0 && gLen === 0 && rlLen === 0) {
    return 'no-osm';
  }
  return `osm:${bLen}/${checksumIds(osm.buildings)}:${rLen}/${checksumIds(osm.roads)}:${wLen}/${checksumIds(osm.water)}:${aLen}/${checksumIds(osm.areas)}:${gLen}/${checksumIds(osm.agricultural)}:${rlLen}/${checksumIds(osm.railways)}`;
}

function osmForestSig(osm: OsmChunkData | undefined, excludeRoads: boolean, excludeBuildings: boolean): string {
  if (!osm) return 'no-osm';
  const woodLen = osm.woodland?.length ?? 0;
  const wLen = osm.water.length;
  const rLen = excludeRoads ? osm.roads.length : 0;
  const bLen = excludeBuildings ? osm.buildings.length : 0;
  if (woodLen === 0 && wLen === 0 && rLen === 0 && bLen === 0) {
    return 'no-osm';
  }
  return `fosm:${woodLen}/${checksumIds(osm.woodland)}:${wLen}/${checksumIds(osm.water)}:${rLen}/${excludeRoads ? checksumIds(osm.roads) : 0}:${bLen}/${excludeBuildings ? checksumIds(osm.buildings) : 0}`;
}

export class ChunkManager {
  private readonly group = new THREE.Group();
  private readonly sampler: HeightSampler;
  private readonly grimeMap: THREE.Texture;
  private readonly cliffMap: THREE.Texture;
  private readonly forestCanopyMap: THREE.Texture;
  private readonly forestFloorMap: THREE.Texture;
  private readonly sharedUniforms: PsxSharedUniforms;
  private readonly decoder: ImageDecoder;
  private readonly queue: PriorityFetchQueue;
  private readonly demCache = new LruCache<DemTile>(96);
  private readonly satRawCache = new LruCache<RgbaImage>(96);
  private readonly satZ15Cache = new LruCache<RgbaImage>(256);
  private readonly satCleanCache = new LruCache<CachedCleanEntry>(96);
  private readonly chunks = new Map<string, LoadedChunk>();
  private readonly inFlight = new Set<string>();
  private readonly inFlightZ15 = new Map<string, string[]>();
  private readonly prevLods = new Map<string, LodLevel>();
  private plannedChunks: PlannedChunk[] = [];
  private cfg: AppConfig;
  private origin: WorldOrigin | null = null;
  private baseElevation = 0;
  private hasBaseElevation = false;
  private lastFallbackRetryMs = 0;
  private readonly demRetrying = new Set<string>();
  private lastPlanX = Infinity;
  private lastPlanZ = Infinity;
  private lastPlanRadius = -1;
  private onReadyCb?: (info: ChunkReadyInfo) => void;
  private onTextureUpdatedCb?: (info: ChunkTextureUpdateInfo) => void;
  private onDisposeCb?: (key: string) => void;
  private riverCarveProvider?: (key: string) => ((wx: number, wz: number) => number) | undefined;
  private originVersion = 0;
  private totalTriangles = 0;

  // Deduplicated dirty queues (at most one heavy job processed per frame)
  private readonly dirtyMesh = new Set<string>();
  private readonly dirtyNaturalize = new Set<string>();
  private readonly dirtyRestylize = new Set<string>();
  private readonly dirtyForest = new Set<string>();
  private dirtyWorkerBusy = false;

  // Main-thread fallback work queue
  private natQueue: Array<() => void> = [];
  private natScheduled = false;

  // Web Worker state
  private worker: Worker | null = null;
  private workerDisabled = false;
  private workerWarned = false;
  private workerPongReceived = false;
  private nextJobId = 1;
  private readonly workerJobs = new Map<number, PendingWorkerJob>();

  constructor(
    scene: THREE.Scene,
    sampler: HeightSampler,
    grimeMap: THREE.Texture,
    cliffMap: THREE.Texture,
    forestCanopyMap: THREE.Texture,
    forestFloorMap: THREE.Texture,
    sharedUniforms: PsxSharedUniforms,
    cfg: AppConfig,
  ) {
    this.sampler = sampler;
    this.grimeMap = grimeMap;
    this.cliffMap = cliffMap;
    this.forestCanopyMap = forestCanopyMap;
    this.forestFloorMap = forestFloorMap;
    this.sharedUniforms = sharedUniforms;
    this.cfg = cfg;
    this.decoder = createBrowserImageDecoder();
    // Staged loading fetches one chunk at a time so the player tile finishes fast
    this.queue = new PriorityFetchQueue(1);
    scene.add(this.group);
    // Warm up & verify the worker immediately so any fallback warning appears early
    this.ensureWorker();
  }

  onChunkReady(cb: (info: ChunkReadyInfo) => void): void {
    this.onReadyCb = cb;
  }

  onChunkTextureUpdated(cb: (info: ChunkTextureUpdateInfo) => void): void {
    this.onTextureUpdatedCb = cb;
  }

  onChunkDisposed(cb: (key: string) => void): void {
    this.onDisposeCb = cb;
  }

  setRiverCarveProvider(fn: (key: string) => ((wx: number, wz: number) => number) | undefined): void {
    this.riverCarveProvider = fn;
  }

  getChunkData(key: string): {
    tile: TileCoord;
    dem: DemTile;
    satRaw: RgbaImage;
    satActive: RgbaImage;
    mask: Uint8Array | null;
    stats: NaturalizeStats | null;
    forestField: ForestField;
  } | null {
    const c = this.chunks.get(key);
    return c
      ? {
          tile: c.tile,
          dem: c.dem,
          satRaw: this.getSourceImage(c),
          satActive: this.getActiveImage(c),
          mask: this.cfg.ENABLE_NATURALIZE ? c.natMask : null,
          stats: this.cfg.ENABLE_NATURALIZE ? c.natStats : null,
          forestField: c.forestField,
        }
      : null;
  }

  isUsingWorker(): boolean {
    return this.worker !== null && !this.workerDisabled && this.workerPongReceived;
  }

  hasAllPlannedTerrain(): boolean {
    if (this.plannedChunks.length === 0) return false;
    if (this.inFlight.size > 0) return false;
    for (let i = 0; i < this.plannedChunks.length; i++) {
      if (!this.chunks.has(this.plannedChunks[i].key)) return false;
    }
    return true;
  }

  private warnWorkerFallback(reason: string): void {
    if (this.workerWarned) return;
    this.workerWarned = true;
    console.warn(
      `[ChunkManager] WARNING: Terrain Web Worker unavailable (${reason}). Falling back to main thread — expect higher frame times during tile processing.`,
    );
  }

  private ensureWorker(): Worker | null {
    if (this.workerDisabled) return null;
    if (typeof Worker === 'undefined') {
      this.workerDisabled = true;
      this.warnWorkerFallback('Worker API undefined');
      return null;
    }
    if (this.worker) return this.worker;
    try {
      const w = new Worker(new URL('../data/naturalizeWorker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (ev: MessageEvent<NaturalizeWorkerResponse>) => {
        const msg = ev.data;
        if (msg.type === 'pong') {
          this.workerPongReceived = true;
          return;
        }
        const job = this.workerJobs.get(msg.id);
        if (!job) return;
        this.workerJobs.delete(msg.id);
        if (msg.result !== undefined) job.resolve(msg.result);
        else job.reject(new Error(msg.error ?? `Worker job ${msg.type} failed`));
      };
      w.onerror = (ev) => {
        this.workerDisabled = true;
        const msg = ev instanceof ErrorEvent && ev.message ? ev.message : 'worker script error';
        this.warnWorkerFallback(msg);
        for (const job of this.workerJobs.values()) job.reject(new Error(msg));
        this.workerJobs.clear();
        w.terminate();
        this.worker = null;
      };
      w.onmessageerror = () => {
        this.workerDisabled = true;
        this.warnWorkerFallback('worker message deserialization error');
        for (const job of this.workerJobs.values()) job.reject(new Error('Worker message error'));
        this.workerJobs.clear();
        w.terminate();
        this.worker = null;
      };
      this.worker = w;
      // Probe worker startup
      w.postMessage({ id: 0, type: 'ping' } satisfies NaturalizeWorkerRequest);
      return w;
    } catch (err) {
      this.workerDisabled = true;
      this.warnWorkerFallback(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  private postWorkerJob<T>(req: NaturalizeWorkerRequest, transfer: Transferable[]): Promise<T> {
    const worker = this.ensureWorker();
    if (!worker) {
      return Promise.reject(new Error('Worker unavailable'));
    }
    return new Promise<T>((resolve, reject) => {
      this.workerJobs.set(req.id, {
        resolve: resolve as (res: unknown) => void,
        reject,
      });
      worker.postMessage(req, transfer);
    });
  }

  private scheduleWork(fn: () => void): void {
    this.natQueue.push(fn);
    if (this.natScheduled) return;
    this.natScheduled = true;
    const pump = () => {
      const task = this.natQueue.shift();
      if (task) task();
      if (this.natQueue.length > 0) {
        window.setTimeout(pump, 0);
      } else {
        this.natScheduled = false;
      }
    };
    window.setTimeout(pump, 0);
  }

  private runNaturalizeAsync(
    key: string,
    tile: TileCoord,
    raw: RgbaImage,
    dem: DemTile,
    osm?: OsmChunkData,
  ): Promise<NaturalizeResult> {
    const sig = this.naturalizeSig(raw, osm);
    const cached = this.satCleanCache.get(key);
    if (cached && cached.sig === sig) {
      return Promise.resolve(cached.result);
    }

    const opts: NaturalizeOptions = {
      tile,
      osm,
      dem,
      treeLineM: this.getTreeLineM(),
      cloudStrength: this.cfg.NATURALIZE_CLOUD_STRENGTH,
      urbanStrength: this.cfg.NATURALIZE_URBAN_STRENGTH,
      farmlandEnabled: this.cfg.ENABLE_NATURALIZE_FARMLAND,
      farmlandStrength: this.cfg.NATURALIZE_FARMLAND_STRENGTH,
    };

    const worker = this.ensureWorker();
    if (worker) {
      const id = this.nextJobId++;
      const imgCopy: RgbaImage = {
        width: raw.width,
        height: raw.height,
        data: new Uint8ClampedArray(raw.data),
      };
      const req: NaturalizeWorkerRequest = { id, type: 'naturalize', image: imgCopy, opts };
      return this.postWorkerJob<NaturalizeResult>(req, [imgCopy.data.buffer])
        .then((res) => {
          this.satCleanCache.set(key, { sig, result: res });
          return res;
        })
        .catch(() => this.runNaturalizeMainThread(key, sig, raw, opts));
    }

    return this.runNaturalizeMainThread(key, sig, raw, opts);
  }

  private runNaturalizeMainThread(
    key: string,
    sig: string,
    raw: RgbaImage,
    opts: NaturalizeOptions,
  ): Promise<NaturalizeResult> {
    return new Promise<NaturalizeResult>((resolve) => {
      this.scheduleWork(() => {
        const cached = this.satCleanCache.get(key);
        if (cached && cached.sig === sig) {
          resolve(cached.result);
          return;
        }
        const res = naturalizeSatelliteBuffer(raw, opts);
        this.satCleanCache.set(key, { sig, result: res });
        resolve(res);
      });
    });
  }

  private cloneRgba(src: RgbaImage): RgbaImage {
    return {
      width: src.width,
      height: src.height,
      data: new Uint8ClampedArray(src.data),
    };
  }

  private runStylizeAsync(src: RgbaImage, neighbors: SatNeighbors): Promise<RgbaImage> {
    const outSize = this.cfg.SAT_TEX_SIZE;
    const dither = this.cfg.SAT_DITHER_STRENGTH;
    const desat = this.cfg.SAT_DESATURATE;
    const worker = this.ensureWorker();
    if (worker) {
      const id = this.nextJobId++;
      const imgCopy = this.cloneRgba(src);
      const transfer: Transferable[] = [imgCopy.data.buffer];
      const nCopy: SatNeighbors = {};
      if (neighbors.north) {
        nCopy.north = this.cloneRgba(neighbors.north);
        transfer.push(nCopy.north.data.buffer);
      }
      if (neighbors.south) {
        nCopy.south = this.cloneRgba(neighbors.south);
        transfer.push(nCopy.south.data.buffer);
      }
      if (neighbors.west) {
        nCopy.west = this.cloneRgba(neighbors.west);
        transfer.push(nCopy.west.data.buffer);
      }
      if (neighbors.east) {
        nCopy.east = this.cloneRgba(neighbors.east);
        transfer.push(nCopy.east.data.buffer);
      }
      const req: NaturalizeWorkerRequest = {
        id,
        type: 'stylize',
        image: imgCopy,
        outSize,
        palette: EARTHY_TERRAIN_PALETTE,
        ditherStrength: dither,
        desaturate: desat,
        neighbors: nCopy,
      };
      return this.postWorkerJob<RgbaImage>(req, transfer).catch(
        () => this.runStylizeMainThread(src, outSize, dither, desat, neighbors),
      );
    }
    return this.runStylizeMainThread(src, outSize, dither, desat, neighbors);
  }

  private runStylizeMainThread(
    src: RgbaImage,
    outSize: number,
    dither: number,
    desat: number,
    neighbors: SatNeighbors,
  ): Promise<RgbaImage> {
    return new Promise<RgbaImage>((resolve) => {
      this.scheduleWork(() => {
        resolve(stylizeSatelliteBuffer(src, outSize, EARTHY_TERRAIN_PALETTE, dither, desat, neighbors));
      });
    });
  }

  private runForestAsync(
    tile: TileCoord,
    activeImage: RgbaImage,
    dem: DemTile,
    mask: Uint8Array | null,
    osm?: OsmChunkData,
  ): Promise<ForestField> {
    const opts: ForestFieldOptions = {
      tile,
      satActive: activeImage,
      dem,
      treeLineM: this.getTreeLineM(),
      mask: this.cfg.ENABLE_NATURALIZE ? mask : null,
      osm,
      excludeRoads: this.cfg.ENABLE_OSM_ROADS_3D,
      excludeBuildings: this.cfg.ENABLE_OSM_BUILDINGS_3D,
    };

    const worker = this.ensureWorker();
    if (worker) {
      const id = this.nextJobId++;
      const imgCopy = this.cloneRgba(activeImage);
      const workerOpts: ForestFieldOptions = { ...opts, satActive: imgCopy };
      const req: NaturalizeWorkerRequest = { id, type: 'forest', opts: workerOpts };
      return this.postWorkerJob<ForestField>(req, [imgCopy.data.buffer]).catch(
        () => this.runForestMainThread(opts),
      );
    }
    return this.runForestMainThread(opts);
  }

  private runForestMainThread(opts: ForestFieldOptions): Promise<ForestField> {
    return new Promise<ForestField>((resolve) => {
      this.scheduleWork(() => {
        resolve(computeForestField(opts));
      });
    });
  }

  private writeForestDensityBuffer(dst: Uint8Array, field: ForestField, enabled: boolean): void {
    if (!enabled) {
      dst.fill(0);
      return;
    }
    const n = FOREST_FIELD_SIZE;
    // flipY=false: GL t=1 (uv.y=1, north) reads row n-1, so flip rows in JS
    for (let y = 0; y < n; y++) {
      const srcOff = y * n;
      const dstOff = (n - 1 - y) * n;
      dst.set(field.density.subarray(srcOff, srcOff + n), dstOff);
    }
  }

  private makeForestDensityTex(field: ForestField): THREE.DataTexture {
    const buf = new Uint8Array(FOREST_FIELD_SIZE * FOREST_FIELD_SIZE);
    this.writeForestDensityBuffer(buf, field, this.cfg.ENABLE_DENSE_FOREST);
    const tex = new THREE.DataTexture(buf, FOREST_FIELD_SIZE, FOREST_FIELD_SIZE, THREE.RedFormat);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.unpackAlignment = 1;
    tex.flipY = false;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return tex;
  }

  private applyStyledTexture(chunk: LoadedChunk, styled: RgbaImage, neighborSig: string): void {
    chunk.satStyled = styled;
    chunk.satNeighborSig = neighborSig;
    const img = chunk.texture.image as { data: Uint8ClampedArray; width: number; height: number };
    if (img.width === styled.width && img.height === styled.height) {
      img.data.set(styled.data);
    } else {
      chunk.texture.image = { data: styled.data, width: styled.width, height: styled.height };
    }
    chunk.texture.needsUpdate = true;
  }

  private applyForestField(chunk: LoadedChunk, field: ForestField, forestSig: string): void {
    chunk.forestField = field;
    chunk.appliedForestSig = forestSig;
    const img = chunk.forestDensityTex.image as { data: Uint8Array };
    this.writeForestDensityBuffer(img.data, field, this.cfg.ENABLE_DENSE_FOREST);
    chunk.forestDensityTex.needsUpdate = true;
  }

  private emitTextureUpdated(chunk: LoadedChunk): void {
    this.onTextureUpdatedCb?.({
      key: chunk.key,
      tile: chunk.tile,
      dem: chunk.dem,
      raw: this.getSourceImage(chunk),
      activeImage: this.getActiveImage(chunk),
      styled: chunk.satStyled,
      mask: this.cfg.ENABLE_NATURALIZE ? chunk.natMask : null,
      stats: this.cfg.ENABLE_NATURALIZE ? chunk.natStats : null,
      forestField: chunk.forestField,
    });
  }

  private getSourceImage(c: LoadedChunk): RgbaImage {
    return c.satHiRes ?? c.satRaw;
  }

  private getActiveImage(c: LoadedChunk): RgbaImage {
    return this.cfg.ENABLE_NATURALIZE ? c.satClean : this.getSourceImage(c);
  }

  private getTreeLineM(): number {
    return estimateTreeLineM(this.origin?.lat ?? this.cfg.DEFAULT_LAT);
  }

  private naturalizeSig(src: RgbaImage, osm?: OsmChunkData): string {
    return `img:${getImgId(src)}:${src.width}x${src.height}|${osmNaturalizeSig(osm)}|c:${this.cfg.NATURALIZE_CLOUD_STRENGTH.toFixed(2)}|u:${this.cfg.NATURALIZE_URBAN_STRENGTH.toFixed(2)}|fe:${this.cfg.ENABLE_NATURALIZE_FARMLAND ? 1 : 0}|fs:${this.cfg.NATURALIZE_FARMLAND_STRENGTH.toFixed(2)}|t:${this.getTreeLineM()}`;
  }

  private forestFieldSig(
    activeImage: RgbaImage,
    dem: DemTile,
    mask: Uint8Array | null,
    osm?: OsmChunkData,
  ): string {
    const activeMask = this.cfg.ENABLE_NATURALIZE ? mask : null;
    return `i:${getImgId(activeImage)}|d:${getDemId(dem)}|m:${getMaskId(activeMask)}|t:${this.getTreeLineM()}|er:${this.cfg.ENABLE_OSM_ROADS_3D ? 1 : 0}|eb:${this.cfg.ENABLE_OSM_BUILDINGS_3D ? 1 : 0}|df:${this.cfg.ENABLE_DENSE_FOREST ? 1 : 0}|${osmForestSig(osm, this.cfg.ENABLE_OSM_ROADS_3D, this.cfg.ENABLE_OSM_BUILDINGS_3D)}`;
  }

  private getSatNeighbors(tile: TileCoord): SatNeighbors {
    const satFor = (dx: number, dy: number): RgbaImage | undefined => {
      const nKey = this.neighborTileKey(tile, dx, dy);
      if (!nKey) return undefined;
      const nc = this.chunks.get(nKey);
      if (nc) return this.getActiveImage(nc);
      return this.satRawCache.get(nKey);
    };
    return {
      north: satFor(0, -1),
      south: satFor(0, 1),
      west: satFor(-1, 0),
      east: satFor(1, 0),
    };
  }

  private computeSatNeighborSig(activeImg: RgbaImage, neighbors: SatNeighbors): string {
    return `${getImgId(activeImg)}|n:${getImgId(neighbors.north)}|s:${getImgId(neighbors.south)}|w:${getImgId(neighbors.west)}|e:${getImgId(neighbors.east)}|sz:${this.cfg.SAT_TEX_SIZE}|ds:${this.cfg.SAT_DESATURATE.toFixed(2)}|dt:${this.cfg.SAT_DITHER_STRENGTH.toFixed(2)}`;
  }

  private computeNeighborDemSig(tile: TileCoord): string {
    const ids: number[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        ids.push(getDemId(this.getNeighborDem(tile, dx, dy)));
      }
    }
    return ids.join(',');
  }

  private computeMeshConfigSig(lod: LodLevel, satTexWidth: number): string {
    const relief = this.cfg.ENABLE_RELIEF_BOOST ? this.cfg.RELIEF_BOOST_SCALE.toFixed(2) : '1';
    const carve = this.cfg.ENABLE_RIVER_CARVING ? this.cfg.RIVER_CARVE_DEPTH_M.toFixed(1) : '0';
    return `l:${lod}|r:${relief}|c:${carve}|b:${this.baseElevation.toFixed(1)}|s:${satTexWidth}`;
  }

  private enqueueCardinalRestylize(tile: TileCoord): void {
    const dirs: Array<[number, number]> = [[0, -1], [0, 1], [-1, 0], [1, 0]];
    for (const [dx, dy] of dirs) {
      const nKey = this.neighborTileKey(tile, dx, dy);
      if (nKey && this.chunks.has(nKey)) this.dirtyRestylize.add(nKey);
    }
  }

  private enqueueNeighborMeshes(tile: TileCoord): void {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nKey = this.neighborTileKey(tile, dx, dy);
        if (nKey && this.chunks.has(nKey)) this.dirtyMesh.add(nKey);
      }
    }
  }

  /**
   * Processes at most ONE real heavy job per frame from the deduplicated dirty queues.
   * No-op entries whose signatures have not changed are skipped without consuming the slot.
   */
  private processOneDirtyJob(): void {
    // 1. Mesh stitching / neighbor DEM rebuilds (main thread, cheap skip check)
    while (this.dirtyMesh.size > 0) {
      const key = this.dirtyMesh.values().next().value!;
      this.dirtyMesh.delete(key);
      const c = this.chunks.get(key);
      if (!c) continue;
      if (this.rebuildChunkGeometryIfNeeded(c, c.lod, false)) {
        this.recountTriangles();
        return; // Consumed this frame's heavy job slot
      }
    }

    // Wait for any in-flight dirty worker job so worker stays responsive
    if (this.dirtyWorkerBusy) return;

    // 2. Naturalize jobs (worker)
    while (this.dirtyNaturalize.size > 0) {
      const key = this.dirtyNaturalize.values().next().value!;
      this.dirtyNaturalize.delete(key);
      const c = this.chunks.get(key);
      if (!c) continue;

      if (!this.cfg.ENABLE_NATURALIZE) {
        this.dirtyRestylize.add(key);
        this.dirtyForest.add(key);
        continue;
      }

      const src = this.getSourceImage(c);
      const sig = this.naturalizeSig(src, c.osm);
      if (sig === c.appliedNatSig) continue;

      const ver = this.originVersion;
      const epoch = ++c.natEpoch;
      this.dirtyWorkerBusy = true;
      this.runNaturalizeAsync(key, c.tile, src, c.dem, c.osm)
        .then((nat) => {
          if (ver !== this.originVersion) return;
          const cur = this.chunks.get(key);
          if (!cur || cur.natEpoch !== epoch) return;
          cur.satClean = nat.image;
          cur.natMask = nat.mask;
          cur.natStats = nat.stats;
          cur.appliedNatSig = sig;
          this.dirtyRestylize.add(key);
          this.dirtyForest.add(key);
          this.enqueueCardinalRestylize(cur.tile);
        })
        .finally(() => {
          if (ver === this.originVersion) this.dirtyWorkerBusy = false;
        });
      return;
    }

    // 3. Stylize jobs (worker)
    while (this.dirtyRestylize.size > 0) {
      const key = this.dirtyRestylize.values().next().value!;
      this.dirtyRestylize.delete(key);
      const c = this.chunks.get(key);
      if (!c) continue;

      const active = this.getActiveImage(c);
      const neighbors = this.getSatNeighbors(c.tile);
      const sig = this.computeSatNeighborSig(active, neighbors);
      if (sig === c.satNeighborSig) continue;

      const ver = this.originVersion;
      const epoch = ++c.stylizeEpoch;
      this.dirtyWorkerBusy = true;
      this.runStylizeAsync(active, neighbors)
        .then((styled) => {
          if (ver !== this.originVersion) return;
          const cur = this.chunks.get(key);
          if (!cur || cur.stylizeEpoch !== epoch) return;
          this.applyStyledTexture(cur, styled, sig);
          this.emitTextureUpdated(cur);
        })
        .finally(() => {
          if (ver === this.originVersion) this.dirtyWorkerBusy = false;
        });
      return;
    }

    // 4. Forest field jobs (worker)
    while (this.dirtyForest.size > 0) {
      const key = this.dirtyForest.values().next().value!;
      this.dirtyForest.delete(key);
      const c = this.chunks.get(key);
      if (!c) continue;

      const active = this.getActiveImage(c);
      const sig = this.forestFieldSig(active, c.dem, c.natMask, c.osm);
      if (sig === c.appliedForestSig) continue;

      const ver = this.originVersion;
      const epoch = ++c.forestEpoch;
      this.dirtyWorkerBusy = true;
      this.runForestAsync(c.tile, active, c.dem, c.natMask, c.osm)
        .then((field) => {
          if (ver !== this.originVersion) return;
          const cur = this.chunks.get(key);
          if (!cur || cur.forestEpoch !== epoch) return;
          this.applyForestField(cur, field, sig);
          this.emitTextureUpdated(cur);
        })
        .finally(() => {
          if (ver === this.originVersion) this.dirtyWorkerBusy = false;
        });
      return;
    }
  }

  applyOsmData(key: string, osm: OsmChunkData): void {
    const c = this.chunks.get(key);
    if (!c) return;
    c.osm = osm;

    if (this.cfg.ENABLE_NATURALIZE) {
      const nextNatSig = this.naturalizeSig(this.getSourceImage(c), osm);
      if (nextNatSig !== c.appliedNatSig) {
        this.dirtyNaturalize.add(key);
      }
    }

    const nextForestSig = this.forestFieldSig(this.getActiveImage(c), c.dem, c.natMask, osm);
    if (nextForestSig !== c.appliedForestSig) {
      this.dirtyForest.add(key);
    }
  }

  refreshNaturalize(): void {
    for (const chunk of this.chunks.values()) {
      chunk.appliedNatSig = '';
      this.dirtyNaturalize.add(chunk.key);
    }
  }

  refreshForestFields(): void {
    for (const chunk of this.chunks.values()) {
      chunk.appliedForestSig = '';
      this.dirtyForest.add(chunk.key);
    }
  }

  rebuildChunk(key: string): void {
    const c = this.chunks.get(key);
    if (!c) return;
    this.rebuildChunkGeometryIfNeeded(c, c.lod, true);
    this.recountTriangles();
  }

  rebuildChunkAndNeighbors(key: string): void {
    const c = this.chunks.get(key);
    if (!c) return;
    this.rebuildChunkGeometryIfNeeded(c, c.lod, true);
    this.enqueueNeighborMeshes(c.tile);
    this.recountTriangles();
  }

  getOrigin(): WorldOrigin | null {
    return this.origin;
  }

  getBaseElevation(): number {
    return this.baseElevation;
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  setOrigin(origin: WorldOrigin): void {
    this.clearChunks();
    this.origin = origin;
    this.originVersion += 1;
    this.hasBaseElevation = false;
    this.baseElevation = 0;
    this.lastPlanX = Infinity;
    this.lastPlanZ = Infinity;
    this.lastPlanRadius = -1;
  }

  applyConfig(cfg: AppConfig): void {
    this.cfg = cfg;
    this.lastPlanRadius = -1;
  }

  rebuildAllMeshes(): void {
    if (!this.origin) return;
    for (const chunk of this.chunks.values()) {
      this.rebuildChunkGeometryIfNeeded(chunk, chunk.lod, true);
    }
    this.recountTriangles();
  }

  /**
   * Staged loader:
   * 1. Player's center tile (plannedChunks[0]) loads FIRST, alone.
   * 2. Remaining planned tiles load ONE AT A TIME, nearest first.
   */
  private pumpNextTileFetch(): void {
    if (!this.origin || this.plannedChunks.length === 0) return;
    if (this.inFlight.size > 0) return;

    const center = this.plannedChunks[0];
    if (!this.chunks.has(center.key)) {
      this.startChunkFetch(center.key, { z: center.z, x: center.x, y: center.y }, center.distM, center.lod);
      return;
    }

    for (let i = 1; i < this.plannedChunks.length; i++) {
      const p = this.plannedChunks[i];
      if (!this.chunks.has(p.key)) {
        this.startChunkFetch(p.key, { z: p.z, x: p.x, y: p.y }, p.distM, p.lod);
        return;
      }
    }
  }

  update(playerX: number, playerZ: number): void {
    if (!this.origin) return;
    this.retryFallbackChunks();

    // Always process at most one dirty job per frame & advance staged tile loading
    this.processOneDirtyJob();
    this.pumpNextTileFetch();

    const moved = Math.hypot(playerX - this.lastPlanX, playerZ - this.lastPlanZ);
    if (moved < 60 && this.lastPlanRadius === this.cfg.DRAW_RADIUS_CHUNKS) {
      return;
    }
    this.lastPlanX = playerX;
    this.lastPlanZ = playerZ;
    this.lastPlanRadius = this.cfg.DRAW_RADIUS_CHUNKS;

    const planned = planChunkRing(
      playerX,
      playerZ,
      this.origin,
      this.cfg.DRAW_RADIUS_CHUNKS,
      this.prevLods,
      this.cfg,
    );
    // Ensure nearest tile (player's tile) is strictly first
    planned.sort((a, b) => a.distM - b.distM);
    this.plannedChunks = planned;

    const keep = new Set<string>();
    for (const p of planned) {
      keep.add(p.key);
      this.prevLods.set(p.key, p.lod);
    }

    for (const key of [...this.chunks.keys()]) {
      if (!keep.has(key)) {
        this.disposeChunk(key);
        this.prevLods.delete(key);
      }
    }
    // Cancel any queued z15 upgrades for chunks that scrolled out before base loaded
    for (const [k, keys] of [...this.inFlightZ15.entries()]) {
      if (!keep.has(k)) {
        for (const zk of keys) this.queue.cancel(zk);
        this.inFlightZ15.delete(k);
      }
    }

    for (const p of planned) {
      const existing = this.chunks.get(p.key);
      if (existing) {
        const nextEdgeSegs = this.getEdgeSegments(existing.tile);
        const nextDemSig = this.computeNeighborDemSig(existing.tile);
        if (
          existing.lod !== p.lod ||
          existing.edgeSegments.north !== nextEdgeSegs.north ||
          existing.edgeSegments.south !== nextEdgeSegs.south ||
          existing.edgeSegments.west !== nextEdgeSegs.west ||
          existing.edgeSegments.east !== nextEdgeSegs.east ||
          existing.neighborDemSig !== nextDemSig
        ) {
          this.dirtyMesh.add(p.key);
        }
        continue;
      }
      if (this.inFlight.has(p.key)) {
        this.queue.updatePriority(p.key, p.distM);
      }
    }

    this.pumpNextTileFetch();
  }

  isChunkLoadedAt(x: number, z: number): boolean {
    return this.sampler.heightAt(x, z) !== null;
  }

  get stats(): { loadedChunks: number; pendingChunks: number; triangles: number; fallbackUsed: boolean } {
    let fallbackUsed = false;
    for (const c of this.chunks.values()) {
      if (c.dem.isFallback) {
        fallbackUsed = true;
        break;
      }
    }
    return {
      loadedChunks: this.chunks.size,
      pendingChunks: Math.max(this.inFlight.size, Math.max(0, this.plannedChunks.length - this.chunks.size)),
      triangles: this.totalTriangles,
      fallbackUsed,
    };
  }

  private neighborTileKey(tile: TileCoord, dx: number, dy: number): string | null {
    const maxTiles = Math.pow(2, tile.z);
    const ny = tile.y + dy;
    if (ny < 0 || ny >= maxTiles) return null;
    const nx = ((tile.x + dx) % maxTiles + maxTiles) % maxTiles;
    return tileKey(tile.z, nx, ny);
  }

  private getNeighborDem(tile: TileCoord, dx: number, dy: number): DemTile | undefined {
    const nKey = this.neighborTileKey(tile, dx, dy);
    if (!nKey) return undefined;
    const dem = this.chunks.get(nKey)?.dem ?? this.demCache.get(nKey);
    // Placeholder DEMs must never leak into neighbors' edge heights (they would raise walls/ramps)
    return dem && !dem.isFallback ? dem : undefined;
  }

  /** Best guess of local ground level for a placeholder tile: neighbors' mean, else known base, else 0. */
  private fallbackBaseElevation(tile: TileCoord): number {
    let sum = 0;
    let n = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const d = this.getNeighborDem(tile, dx, dy);
        if (!d) continue;
        let m = 0;
        for (let i = 0; i < d.heights.length; i += 7) m += d.heights[i];
        sum += m / Math.ceil(d.heights.length / 7);
        n++;
      }
    }
    if (n > 0) return sum / n;
    return this.hasBaseElevation ? this.baseElevation : 0;
  }

  /** Fetches a DEM tile with a few spaced retries before giving up (transient S3 errors are common). */
  private async fetchDemWithRetry(tile: TileCoord, signal: AbortSignal): Promise<DemTile | null> {
    const delays = [0, 600, 1800];
    for (let i = 0; i < delays.length; i++) {
      if (delays[i] > 0) await new Promise((r) => setTimeout(r, delays[i]));
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        return await fetchDemTile(tile, this.decoder, signal);
      } catch (err) {
        if (signal.aborted) throw err;
      }
    }
    return null;
  }

  /** Periodically replaces placeholder elevation with real data once the tile becomes reachable. */
  private retryFallbackChunks(): void {
    const now = performance.now();
    if (now - this.lastFallbackRetryMs < 10000) return;
    this.lastFallbackRetryMs = now;
    const ver = this.originVersion;
    for (const chunk of this.chunks.values()) {
      if (!chunk.dem.isFallback || this.demRetrying.has(chunk.key)) continue;
      this.demRetrying.add(chunk.key);
      const ctrl = new AbortController();
      fetchDemTile(chunk.tile, this.decoder, ctrl.signal)
        .then((real) => {
          this.demRetrying.delete(chunk.key);
          if (ver !== this.originVersion) return;
          const cur = this.chunks.get(chunk.key);
          if (!cur || !cur.dem.isFallback) return;
          cur.dem = real;
          this.demCache.set(chunk.key, real);
          if (!this.hasBaseElevation) {
            this.baseElevation = real.heights[Math.floor(real.heights.length * 0.5)];
            this.hasBaseElevation = true;
          }
          this.rebuildChunkGeometryIfNeeded(cur, cur.lod, true);
          this.enqueueNeighborMeshes(cur.tile);
          cur.appliedNatSig = '';
          this.dirtyNaturalize.add(cur.key);
          this.dirtyForest.add(cur.key);
          this.recountTriangles();
        })
        .catch(() => {
          this.demRetrying.delete(chunk.key);
        });
    }
  }

  private getEdgeSegments(tile: TileCoord): EdgeNeighborSegments {
    const segFor = (dx: number, dy: number): number | undefined => {
      const nKey = this.neighborTileKey(tile, dx, dy);
      if (!nKey) return undefined;
      const lod = this.prevLods.get(nKey) ?? this.chunks.get(nKey)?.lod;
      return lod !== undefined ? this.cfg.LOD_SEGMENTS[lod] : undefined;
    };
    return {
      north: segFor(0, -1),
      south: segFor(0, 1),
      west: segFor(-1, 0),
      east: segFor(1, 0),
    };
  }

  private startZ15Upgrade(chunkKey: string, tile: TileCoord, basePriority: number, ver: number): void {
    if (!this.cfg.ENABLE_HIRES_IMAGERY) return;
    if (this.inFlightZ15.has(chunkKey)) return;
    const { gridSize, tiles } = childTilesFor(tile, 2); // 4x4 at z15 (~3 m/px)
    const fetchKeys: string[] = [];
    const promises = tiles.map((ct, idx) => {
      const ck = `z15:${tileKey(ct.z, ct.x, ct.y)}`;
      const cached = this.satZ15Cache.get(ck);
      if (cached) return Promise.resolve(cached);
      fetchKeys.push(ck);
      return this.queue
        .enqueue(
          ck,
          basePriority + 50000 + idx, // Low priority so base z13 terrain always streams first
          async (signal) => {
            const img = await fetchImageryTile(ct, this.decoder, signal);
            this.satZ15Cache.set(ck, img);
            return img;
          },
          1,
        );
    });

    if (fetchKeys.length > 0) this.inFlightZ15.set(chunkKey, fetchKeys);

    Promise.all(promises)
      .then((children) => {
        this.inFlightZ15.delete(chunkKey);
        if (ver !== this.originVersion) return;
        const chunk = this.chunks.get(chunkKey);
        if (!chunk) return;
        let stitched: RgbaImage;
        try {
          stitched = stitchTileGrid(children, gridSize);
        } catch {
          return; // Keep z13 fallback silently on stitch mismatch
        }
        chunk.satHiRes = stitched;
        this.dirtyNaturalize.add(chunkKey);
        this.dirtyForest.add(chunkKey);
      })
      .catch(() => {
        this.inFlightZ15.delete(chunkKey);
        // Silent fallback to z13 tile if any z15 child fails or aborts
      });
  }

  private startChunkFetch(key: string, tile: TileCoord, priority: number, targetLod: LodLevel): void {
    const ver = this.originVersion;
    this.inFlight.add(key);

    this.queue
      .enqueue(
        key,
        priority,
        async (signal) => {
          let dem = this.demCache.get(key);
          if (!dem) {
            const real = await this.fetchDemWithRetry(tile, signal);
            if (real) {
              dem = real;
              this.demCache.set(key, dem);
            } else {
              // Flat placeholder at local ground level; not cached, so it is retried later
              dem = createFallbackDemTile(tile, 64, this.fallbackBaseElevation(tile));
            }
          }

          let raw = this.satRawCache.get(key);
          if (!raw) {
            try {
              raw = await fetchImageryTile(tile, this.decoder, signal);
            } catch (err) {
              if (signal.aborted) throw err;
              raw = createFallbackImageryTile(tile, 128);
            }
            this.satRawCache.set(key, raw);
          }
          return { dem, raw };
        },
        1,
      )
      .then(async ({ dem, raw }) => {
        if (ver !== this.originVersion || !this.origin || !this.prevLods.has(key)) return;

        if (!this.hasBaseElevation && !dem.isFallback) {
          this.baseElevation = dem.heights[Math.floor(dem.heights.length * 0.5)];
          this.hasBaseElevation = true;
        }

        let satClean = raw;
        let natMask: Uint8Array | null = null;
        let natStats: NaturalizeStats | null = null;
        const appliedNatSig = this.cfg.ENABLE_NATURALIZE ? this.naturalizeSig(raw) : '';
        if (this.cfg.ENABLE_NATURALIZE) {
          const nat = await this.runNaturalizeAsync(key, tile, raw, dem);
          if (ver !== this.originVersion || !this.origin || !this.prevLods.has(key)) return;
          satClean = nat.image;
          natMask = nat.mask;
          natStats = nat.stats;
        }

        const curLod = this.prevLods.get(key) ?? targetLod;
        const activeImage = this.cfg.ENABLE_NATURALIZE ? satClean : raw;

        const neighbors = this.getSatNeighbors(tile);
        const satNeighborSig = this.computeSatNeighborSig(activeImage, neighbors);
        const styled = await this.runStylizeAsync(activeImage, neighbors);
        if (ver !== this.originVersion || !this.origin || !this.prevLods.has(key)) return;

        const forestSig = this.forestFieldSig(activeImage, dem, natMask);
        const forestField = await this.runForestAsync(tile, activeImage, dem, natMask);
        if (ver !== this.originVersion || !this.origin || !this.prevLods.has(key)) return;

        const tex = new THREE.DataTexture(styled.data, styled.width, styled.height, THREE.RGBAFormat);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.flipY = true;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.needsUpdate = true;

        const forestDensityTex = this.makeForestDensityTex(forestField);
        if (!this.cfg.ENABLE_DENSE_FOREST) {
          (forestDensityTex.image as { data: Uint8Array }).data.fill(0);
          forestDensityTex.needsUpdate = true;
        }

        const mat = createTerrainMaterial(
          tex,
          this.grimeMap,
          this.cliffMap,
          this.sharedUniforms,
          forestDensityTex,
          this.forestCanopyMap,
          this.forestFloorMap,
        );
        const b = tileBoundsWorld(tile, this.origin);
        const seg = this.cfg.LOD_SEGMENTS[curLod];
        const edgeSegments = this.getEdgeSegments(tile);
        const neighborDemSig = this.computeNeighborDemSig(tile);
        const meshConfigSig = this.computeMeshConfigSig(curLod, styled.width);
        const built = buildChunkGeometry(
          key,
          b.minX,
          b.minZ,
          b.sizeM,
          seg,
          dem,
          this.cfg.CHUNK_SKIRT_DEPTH_M,
          this.cfg.ENABLE_RELIEF_BOOST ? this.cfg.RELIEF_BOOST_SCALE : 1.0,
          this.baseElevation,
          this.riverCarveProvider?.(key),
          {
            getNeighborDem: (dx, dy) => this.getNeighborDem(tile, dx, dy),
            edgeSegments,
            satTexSize: styled.width,
          },
        );
        const mesh = new THREE.Mesh(built.geometry, mat);
        mesh.name = `chunk:${key}`;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        this.sampler.register(built.grid);

        const loaded: LoadedChunk = {
          key,
          tile,
          lod: curLod,
          edgeSegments,
          neighborDemSig,
          meshConfigSig,
          satNeighborSig,
          appliedNatSig,
          appliedForestSig: forestSig,
          dem,
          satRaw: raw,
          satHiRes: null,
          satClean,
          natMask,
          natStats,
          satStyled: styled,
          forestField,
          forestDensityTex,
          texture: tex,
          material: mat,
          mesh,
          triangles: (built.geometry.index?.count ?? 0) / 3,
          natEpoch: 1,
          stylizeEpoch: 1,
          forestEpoch: 1,
        };
        this.chunks.set(key, loaded);

        // Queue neighbor updates instead of synchronously rebuilding 8 meshes & 4 textures
        this.enqueueCardinalRestylize(tile);
        this.enqueueNeighborMeshes(tile);

        this.recountTriangles();
        this.onReadyCb?.({ key, tile, dem, raw, activeImage, styled, mask: natMask, stats: natStats, forestField });

        // Kick off low-priority 4x4 z15 imagery upgrade only when enabled
        this.startZ15Upgrade(key, tile, priority, ver);
      })
      .catch(() => {
        // Ignore fetch errors; next planned tile proceeds
      })
      .finally(() => {
        this.inFlight.delete(key);
        if (ver === this.originVersion) {
          this.pumpNextTileFetch();
        }
      });
  }

  private rebuildChunkGeometryIfNeeded(chunk: LoadedChunk, newLod: LodLevel, force: boolean): boolean {
    if (!this.origin) return false;
    const edgeSegments = this.getEdgeSegments(chunk.tile);
    const neighborDemSig = this.computeNeighborDemSig(chunk.tile);
    const meshConfigSig = this.computeMeshConfigSig(newLod, chunk.satStyled.width);

    if (
      !force &&
      chunk.lod === newLod &&
      chunk.edgeSegments.north === edgeSegments.north &&
      chunk.edgeSegments.south === edgeSegments.south &&
      chunk.edgeSegments.west === edgeSegments.west &&
      chunk.edgeSegments.east === edgeSegments.east &&
      chunk.neighborDemSig === neighborDemSig &&
      chunk.meshConfigSig === meshConfigSig
    ) {
      return false;
    }

    const b = tileBoundsWorld(chunk.tile, this.origin);
    const seg = this.cfg.LOD_SEGMENTS[newLod];
    const built = buildChunkGeometry(
      chunk.key,
      b.minX,
      b.minZ,
      b.sizeM,
      seg,
      chunk.dem,
      this.cfg.CHUNK_SKIRT_DEPTH_M,
      this.cfg.ENABLE_RELIEF_BOOST ? this.cfg.RELIEF_BOOST_SCALE : 1.0,
      this.baseElevation,
      this.riverCarveProvider?.(chunk.key),
      {
        getNeighborDem: (dx, dy) => this.getNeighborDem(chunk.tile, dx, dy),
        edgeSegments,
        satTexSize: chunk.satStyled.width,
      },
    );
    chunk.mesh.geometry.dispose();
    chunk.mesh.geometry = built.geometry;
    chunk.lod = newLod;
    chunk.edgeSegments = edgeSegments;
    chunk.neighborDemSig = neighborDemSig;
    chunk.meshConfigSig = meshConfigSig;
    chunk.triangles = (built.geometry.index?.count ?? 0) / 3;
    this.sampler.register(built.grid);
    return true;
  }

  private disposeChunk(key: string): void {
    this.dirtyMesh.delete(key);
    this.dirtyNaturalize.delete(key);
    this.dirtyRestylize.delete(key);
    this.dirtyForest.delete(key);

    const z15Keys = this.inFlightZ15.get(key);
    if (z15Keys) {
      for (const zk of z15Keys) this.queue.cancel(zk);
      this.inFlightZ15.delete(key);
    }
    const c = this.chunks.get(key);
    if (!c) return;
    this.group.remove(c.mesh);
    c.mesh.geometry.dispose();
    c.material.dispose();
    c.texture.dispose();
    c.forestDensityTex.dispose();
    this.sampler.unregister(key);
    this.chunks.delete(key);
    this.onDisposeCb?.(key);
  }

  private clearChunks(): void {
    this.queue.clear();
    this.inFlight.clear();
    this.inFlightZ15.clear();
    this.plannedChunks = [];
    this.dirtyMesh.clear();
    this.dirtyNaturalize.clear();
    this.dirtyRestylize.clear();
    this.dirtyForest.clear();
    this.dirtyWorkerBusy = false;
    this.natQueue.length = 0;
    for (const key of [...this.chunks.keys()]) {
      this.disposeChunk(key);
    }
    this.prevLods.clear();
    this.sampler.clear();
    this.totalTriangles = 0;
  }

  private recountTriangles(): void {
    let tris = 0;
    for (const c of this.chunks.values()) tris += c.triangles;
    this.totalTriangles = tris;
  }

  dispose(): void {
    this.clearChunks();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.workerJobs.clear();
    this.group.parent?.remove(this.group);
  }
}
