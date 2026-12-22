/**
 * Orchestrates Overpass OSM streaming plus living-world systems:
 * - GameClock, WeatherSystem, SkySystem, Water, Roads, Buildings, Lamps, Vegetation
 * - BlobShadowSystem, BirdFlock, AmbientParticles, MorningMist, ChimneySmoke
 * Keeps src/main.ts tiny and well below the 400-line ceiling.
 */

import * as THREE from 'three';
import type { AppConfig, DayKeyframeConfig } from '../config';
import { tileBoundsWorld, tileKey, tileToLatLon, type TileCoord, type WorldOrigin } from '../core/geo';
import { OverpassClient, type OsmTileStatus } from '../data/overpass';
import type { OsmChunkData, RgbaImage } from '../data/types';
import type { ChunkManager } from '../terrain/chunkManager';
import type { HeightSampler } from '../terrain/heightSampler';
import { computeRiverCarveDepth, extractRiverSegments, type RiverCarveSeg } from '../terrain/riverCarve';
import type { FacadeTextureSet } from '../textures/facades';
import type { FoliageTextureSet } from '../textures/foliage';
import type { PropTextureSet } from '../textures/props';
import type { RoadTextureSet } from '../textures/roads';
import type { RoofTextureSet } from '../textures/roofs';
import type { SkyTextureSet } from '../textures/sky';
import type { WallTextureSet } from '../textures/walls';
import type { WaterTextureSet } from '../textures/water';
import { BlobShadowSystem, type BlobCaster } from './blobShadows';
import { BuildingSystem, type BuildingAnchor } from './buildings';
import { computeCelestialState, type CelestialState } from './celestial';
import { samplePaletteByElevation } from './dayPalette';
import type { ForestField } from './forestField';
import { LampSystem } from './lamps';
import { BirdFlock } from './life/birds';
import { MorningMist } from './life/mist';
import { AmbientParticles } from './life/particles';
import { ChimneySmoke } from './life/smoke';
import { RoadSystem } from './roads';
import { SkySystem } from './sky';
import { GameClock, type ClockState } from './timeOfDay';
import { VegetationSystem, type VegetationCounts } from './vegetation';
import { WaterSystem } from './water';
import { WeatherSystem, type WeatherState } from './weather';

export interface WorldTextures {
  sky: SkyTextureSet;
  water: WaterTextureSet;
  roads: RoadTextureSet;
  walls: WallTextureSet;
  roofs: RoofTextureSet;
  facades: FacadeTextureSet;
  props: PropTextureSet;
  foliage: FoliageTextureSet;
  bark: THREE.CanvasTexture;
}

export interface WorldFrameState {
  clock: ClockState;
  celestial: CelestialState;
  palette: DayKeyframeConfig;
  weather: WeatherState;
  blobCount: number;
  waterDistM: number;
  forestCover: number;
  vegetationCounts: VegetationCounts;
}

export class WorldManager {
  readonly clock: GameClock;
  readonly weather: WeatherSystem;
  readonly sky: SkySystem;
  readonly water: WaterSystem;
  readonly roads: RoadSystem;
  readonly buildings: BuildingSystem;
  readonly lamps: LampSystem;
  readonly vegetation: VegetationSystem;
  readonly blobShadows: BlobShadowSystem;
  private readonly birds: BirdFlock;
  private readonly particles: AmbientParticles;
  private readonly mist: MorningMist;
  private readonly smoke: ChimneySmoke;
  private readonly overpass: OverpassClient;
  private readonly osmCache = new Map<string, OsmChunkData>();
  private readonly pendingOsmTiles = new Map<string, TileCoord>();
  private readonly riverSegs = new Map<string, RiverCarveSeg[]>();
  private readonly chunkManager: ChunkManager;
  private readonly sampler: HeightSampler;
  private readonly cfg: AppConfig;
  private readonly anchorsScratch: THREE.Vector3[] = [];
  private readonly castersScratch: BlobCaster[] = [];
  private readonly bldScratch: BuildingAnchor[] = [];
  private readonly waterScratch: Array<{ x: number; y: number; z: number }> = [];
  private originVersion = 0;

  constructor(
    scene: THREE.Scene,
    chunkManager: ChunkManager,
    sampler: HeightSampler,
    tex: WorldTextures,
    cfg: AppConfig,
  ) {
    this.chunkManager = chunkManager;
    this.sampler = sampler;
    this.cfg = cfg;
    this.clock = new GameClock(cfg.DEFAULT_START_HOUR, new Date(), cfg.DEFAULT_TIME_SCALE_INDEX);
    this.weather = new WeatherSystem(cfg.CLOUD_COVERAGE);
    this.overpass = new OverpassClient(Math.min(700, cfg.OVERPASS_PAUSE_MS), undefined, 2);
    this.sky = new SkySystem(scene, tex.sky);
    this.water = new WaterSystem(scene, tex.water, sampler);
    this.roads = new RoadSystem(scene, tex.roads, sampler);
    this.buildings = new BuildingSystem(scene, tex.walls, tex.roofs, tex.facades, sampler);
    this.lamps = new LampSystem(scene, tex.props.rustedMetal, tex.sky.lampGlow);
    this.vegetation = new VegetationSystem(scene, tex.foliage, tex.bark, sampler, cfg);
    this.blobShadows = new BlobShadowSystem(scene, cfg.MAX_BLOB_SHADOWS);
    this.birds = new BirdFlock(scene, cfg.MAX_BIRDS);
    this.particles = new AmbientParticles(scene, cfg.MAX_PARTICLES);
    this.mist = new MorningMist(scene);
    this.smoke = new ChimneySmoke(scene);

    this.chunkManager.setRiverCarveProvider((key) => {
      if (!this.cfg.ENABLE_RIVER_CARVING) return undefined;
      const parts = key.split('/');
      if (parts.length !== 3) return undefined;
      const z = Number(parts[0]);
      const tx = Number(parts[1]);
      const ty = Number(parts[2]);
      const maxTiles = Math.pow(2, z);
      const combined: RiverCarveSeg[] = [];
      for (let dy = -1; dy <= 1; dy++) {
        const ny = ty + dy;
        if (ny < 0 || ny >= maxTiles) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = ((tx + dx) % maxTiles + maxTiles) % maxTiles;
          const segs = this.riverSegs.get(tileKey(z, nx, ny));
          if (segs && segs.length > 0) combined.push(...segs);
        }
      }
      if (combined.length === 0) return undefined;
      const depth = this.cfg.RIVER_CARVE_DEPTH_M;
      return (wx, wz) => computeRiverCarveDepth(wx, wz, combined, depth);
    });

    this.chunkManager.onChunkDisposed((key) => {
      this.pendingOsmTiles.delete(key);
      this.water.removeChunk(key);
      this.roads.removeChunk(key);
      this.buildings.removeChunk(key);
      this.lamps.removeChunk(key);
      this.vegetation.removeChunk(key);
    });
  }

  setTerrainMode(isTerrain: boolean): void {
    this.water.setVisible(isTerrain);
    this.roads.setVisible(isTerrain);
    this.buildings.setVisible(isTerrain);
    this.lamps.setVisible(isTerrain);
    this.vegetation.setVisible(isTerrain);
    this.mist.update(0, false, 90, 12, 0, [], this.weather.getState());
    this.smoke.update(0, false, 12, 6, [], this.weather.getState());
  }

  resetForOrigin(): void {
    this.originVersion += 1;
    this.overpass.clearPending();
    this.pendingOsmTiles.clear();
    this.osmCache.clear();
    this.riverSegs.clear();
    this.water.clear();
    this.roads.clear();
    this.buildings.clear();
    this.lamps.clear();
    this.vegetation.clear();
  }

  onOsmStatusChange(cb: (key: string, status: OsmTileStatus) => void): void {
    this.overpass.onStatusChange(cb);
  }

  getOsmStatus(key: string): OsmTileStatus | undefined {
    return this.overpass.getStatus(key);
  }

  applyOsmVisibilityFlags(): void {
    const origin = this.chunkManager.getOrigin();
    if (!origin) return;
    for (const [key, osm] of this.osmCache.entries()) {
      const cd = this.chunkManager.getChunkData(key);
      if (!cd) continue;
      const { lampAnchors } = this.roads.setChunkData(key, osm, origin, this.cfg.ENABLE_OSM_ROADS_3D);
      if (this.cfg.ENABLE_OSM_ROADS_3D) this.lamps.setChunkLamps(key, lampAnchors);
      else this.lamps.removeChunk(key);

      if (this.cfg.ENABLE_OSM_BUILDINGS_3D) this.buildings.setChunkData(key, osm, origin);
      else this.buildings.removeChunk(key);
    }
    this.chunkManager.refreshForestFields();
  }

  applyForestConfig(): void {
    this.vegetation.applyConfig(this.cfg);
    this.chunkManager.refreshForestFields();
  }

  onChunkReady(
    key: string,
    tile: TileCoord,
    activeImage: RgbaImage,
    mask: Uint8Array | null = null,
    forestField?: ForestField,
  ): void {
    const origin = this.chunkManager.getOrigin();
    if (!origin) return;
    if (forestField) {
      const b = tileBoundsWorld(tile, origin);
      this.vegetation.setChunkField(key, b.minX, b.minZ, b.sizeM, forestField);
    }

    const cached = this.osmCache.get(key);
    if (cached) {
      this.applyOsmToChunk(key, tile, origin, cached);
      return;
    }

    // Defer network OSM requests until all planned terrain tiles are loaded
    this.pendingOsmTiles.set(key, tile);
  }

  private flushPendingOsmIfReady(): void {
    if (this.pendingOsmTiles.size === 0) return;
    if (!this.chunkManager.hasAllPlannedTerrain()) return;
    const origin = this.chunkManager.getOrigin();
    if (!origin) return;

    const ver = this.originVersion;
    const batch = [...this.pendingOsmTiles.entries()];
    this.pendingOsmTiles.clear();

    for (const [key, tile] of batch) {
      const cached = this.osmCache.get(key);
      if (cached) {
        this.applyOsmToChunk(key, tile, origin, cached);
        continue;
      }
      const nw = tileToLatLon(tile.x, tile.y, tile.z);
      const se = tileToLatLon(tile.x + 1, tile.y + 1, tile.z);
      const b = tileBoundsWorld(tile, origin);
      const priority = Math.hypot(b.minX + b.sizeM * 0.5, b.minZ + b.sizeM * 0.5);

      this.overpass
        .requestChunk(key, { north: nw.lat, south: se.lat, west: nw.lon, east: se.lon }, priority)
        .then((osm) => {
          if (ver !== this.originVersion) return;
          this.osmCache.set(key, osm);
          this.applyOsmToChunk(key, tile, origin, osm);
        })
        .catch((err) => {
          console.warn(`[WorldManager] OSM fetch exhausted for ${key}:`, err);
        });
    }
  }

  onChunkTextureUpdated(
    key: string,
    tile: TileCoord,
    _activeImage: RgbaImage,
    _mask: Uint8Array | null = null,
    forestField?: ForestField,
  ): void {
    const origin = this.chunkManager.getOrigin();
    if (!origin || !forestField) return;
    const b = tileBoundsWorld(tile, origin);
    this.vegetation.setChunkField(key, b.minX, b.minZ, b.sizeM, forestField);
  }

  private applyOsmToChunk(
    key: string,
    _tile: TileCoord,
    origin: WorldOrigin,
    osm: OsmChunkData,
  ): void {
    const segs = extractRiverSegments(osm, origin);
    this.riverSegs.set(key, segs);
    if (this.cfg.ENABLE_RIVER_CARVING && segs.length > 0) this.chunkManager.rebuildChunkAndNeighbors(key);

    this.water.setChunkData(key, osm, origin);
    const { lampAnchors } = this.roads.setChunkData(key, osm, origin, this.cfg.ENABLE_OSM_ROADS_3D);
    if (this.cfg.ENABLE_OSM_ROADS_3D) this.lamps.setChunkLamps(key, lampAnchors);
    else this.lamps.removeChunk(key);

    if (this.cfg.ENABLE_OSM_BUILDINGS_3D) this.buildings.setChunkData(key, osm, origin);
    else this.buildings.removeChunk(key);

    // Re-run naturalize & recompute forest field with OSM vectors
    this.chunkManager.applyOsmData(key, osm);
  }

  updateFrame(
    dt: number,
    elapsed: number,
    camera: THREE.Camera,
    cameraPos: THREE.Vector3,
    origin: WorldOrigin,
    isTerrain: boolean,
  ): WorldFrameState {
    this.clock.update(dt);
    const clock = this.clock.getState();
    const weather = this.weather.update(dt);
    const cel = computeCelestialState(origin.lat, origin.lon, clock.date, clock.hour, this.cfg.LAMP_ON_ELEVATION_DEG);
    const pal = samplePaletteByElevation(cel.sunElevationDeg, this.cfg.DAY_KEYFRAMES);

    if (isTerrain) {
      this.flushPendingOsmIfReady();
    }

    this.sky.update(dt, elapsed, cameraPos, pal, cel, weather, this.cfg);
    this.water.update(dt, elapsed, pal, cel, weather);
    this.vegetation.update(elapsed, weather, camera, cameraPos, isTerrain);
    this.vegetation.setCastShadows(this.cfg.SHADOW_MODE === 'REAL');
    this.buildings.setNightFactor(cel.lampFactor);
    this.lamps.setNightFactor(cel.lampFactor);

    // Blob shadows under nearby trees, buildings, and player when in BLOB mode
    let blobCount = 0;
    if (this.cfg.SHADOW_MODE === 'BLOB') {
      this.castersScratch.length = 0;
      this.bldScratch.length = 0;
      if (isTerrain) {
        this.vegetation.collectNearbyCasters(cameraPos.x, cameraPos.z, 95, this.cfg.MAX_BLOB_SHADOWS, this.castersScratch);
        this.buildings.collectNearbyAnchors(cameraPos.x, cameraPos.z, 120, 12, this.bldScratch);
        for (const b of this.bldScratch) {
          this.castersScratch.push({ x: b.x, y: b.groundY, z: b.z, radius: b.radius * 0.9 });
        }
        const nTmp = { x: 0, y: 1, z: 0 };
        for (const c of this.castersScratch) {
          if (this.sampler.normalAt(c.x, c.z, nTmp)) {
            c.nx = nTmp.x;
            c.ny = nTmp.y;
            c.nz = nTmp.z;
          }
        }
      }
      const gY = isTerrain ? (this.sampler.heightAt(cameraPos.x, cameraPos.z) ?? cameraPos.y - this.cfg.PLAYER_EYE_HEIGHT_M) : 0;
      blobCount = this.blobShadows.update(
        true,
        { x: cameraPos.x, y: gY, z: cameraPos.z },
        this.castersScratch,
        this.sky.getSunDirection(),
        cel.nightFactor,
      );
    } else {
      this.blobShadows.update(false, null, [], this.sky.getSunDirection(), cel.nightFactor);
    }

    // Living world details (birds/bats, pollen/butterflies/fireflies, dawn mist, chimney smoke)
    const lifeOn = this.cfg.ENABLE_LIFE;
    this.birds.update(dt, elapsed, lifeOn && this.cfg.ENABLE_BIRDS, cameraPos, cel.sunElevationDeg, weather);
    this.particles.update(dt, elapsed, lifeOn && this.cfg.ENABLE_PARTICLES, cameraPos, cel.nightFactor, weather);
    if (isTerrain && lifeOn) {
      this.water.collectSamplePoints(this.waterScratch, 64);
      this.mist.update(elapsed, this.cfg.ENABLE_MORNING_MIST, cel.sunElevationDeg, clock.hour, pal.fog, this.waterScratch, weather);
      if (this.cfg.ENABLE_OSM_BUILDINGS_3D && this.bldScratch.length === 0) {
        this.buildings.collectNearbyAnchors(cameraPos.x, cameraPos.z, 280, 12, this.bldScratch);
      }
      this.smoke.update(
        elapsed,
        this.cfg.ENABLE_CHIMNEY_SMOKE && this.cfg.ENABLE_OSM_BUILDINGS_3D,
        clock.hour,
        clock.date.getMonth(),
        this.bldScratch,
        weather,
      );
    } else {
      this.mist.update(elapsed, false, 90, 12, pal.fog, [], weather);
      this.smoke.update(elapsed, false, 12, 6, [], weather);
    }

    const waterDistM = isTerrain ? this.water.getNearbyWaterDistance(cameraPos.x, cameraPos.z) : Infinity;
    const fSample = isTerrain && this.cfg.ENABLE_DENSE_FOREST
      ? this.vegetation.sampleForestAt(cameraPos.x, cameraPos.z)
      : null;
    const forestCover = fSample ? fSample.density : 0;
    const vegetationCounts = this.vegetation.getCounts();
    return { clock, celestial: cel, palette: pal, weather, blobCount, waterDistM, forestCover, vegetationCounts };
  }

  getLampAnchors(): ReadonlyArray<THREE.Vector3> {
    this.lamps.collectAnchors(this.anchorsScratch);
    return this.anchorsScratch;
  }

  dispose(): void {
    this.overpass.clearPending();
    this.sky.dispose();
    this.water.dispose();
    this.roads.dispose();
    this.buildings.dispose();
    this.lamps.dispose();
    this.vegetation.dispose();
    this.blobShadows.dispose();
    this.birds.dispose();
    this.particles.dispose();
    this.mist.dispose();
    this.smoke.dispose();
  }
}
