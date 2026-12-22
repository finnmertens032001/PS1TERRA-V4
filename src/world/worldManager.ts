/**
 * Orchestrates living-world systems (ZERO OSM / Overpass calls):
 * - GameClock, WeatherSystem, SkySystem, Vegetation, BlobShadowSystem,
 *   BirdFlock, AmbientParticles, MorningMist
 */

import * as THREE from 'three';
import type { AppConfig, DayKeyframeConfig } from '../config';
import { tileBoundsWorld, type TileCoord, type WorldOrigin } from '../core/geo';
import type { RgbaImage } from '../data/types';
import type { ChunkManager } from '../terrain/chunkManager';
import type { HeightSampler } from '../terrain/heightSampler';
import type { FacadeTextureSet } from '../textures/facades';
import type { FoliageTextureSet } from '../textures/foliage';
import type { PropTextureSet } from '../textures/props';
import type { RoadTextureSet } from '../textures/roads';
import type { RoofTextureSet } from '../textures/roofs';
import type { SkyTextureSet } from '../textures/sky';
import type { WallTextureSet } from '../textures/walls';
import type { WaterTextureSet } from '../textures/water';
import { BlobShadowSystem, type BlobCaster } from './blobShadows';
import { computeCelestialState, type CelestialState } from './celestial';
import { samplePaletteByElevation } from './dayPalette';
import type { ForestField } from './forestField';
import { BirdFlock } from './life/birds';
import { MorningMist } from './life/mist';
import { AmbientParticles } from './life/particles';
import { SkySystem } from './sky';
import { GameClock, type ClockState } from './timeOfDay';
import { VegetationSystem, type VegetationCounts } from './vegetation';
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
  readonly vegetation: VegetationSystem;
  readonly blobShadows: BlobShadowSystem;
  private readonly birds: BirdFlock;
  private readonly particles: AmbientParticles;
  private readonly mist: MorningMist;
  private readonly chunkManager: ChunkManager;
  private readonly sampler: HeightSampler;
  private readonly cfg: AppConfig;
  private readonly castersScratch: BlobCaster[] = [];
  private readonly emptyAnchors: THREE.Vector3[] = [];
  private waterSampleProvider: (() => ReadonlyArray<{ x: number; y: number; z: number }>) | null = null;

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
    this.sky = new SkySystem(scene, tex.sky);
    this.vegetation = new VegetationSystem(scene, tex.foliage, tex.bark, sampler, cfg);
    this.blobShadows = new BlobShadowSystem(scene, cfg.MAX_BLOB_SHADOWS);
    this.birds = new BirdFlock(scene, cfg.MAX_BIRDS);
    this.particles = new AmbientParticles(scene, cfg.MAX_PARTICLES);
    this.mist = new MorningMist(scene);

    this.chunkManager.onChunkDisposed((key) => {
      this.vegetation.removeChunk(key);
    });
  }

  setWaterSampleProvider(fn: (() => ReadonlyArray<{ x: number; y: number; z: number }>) | null): void {
    this.waterSampleProvider = fn;
  }

  setTerrainMode(isTerrain: boolean): void {
    this.vegetation.setVisible(isTerrain);
    this.mist.update(0, false, 90, 12, 0, [], this.weather.getState());
  }

  resetForOrigin(): void {
    this.vegetation.clear();
  }

  applyForestConfig(): void {
    this.vegetation.applyConfig(this.cfg);
    this.chunkManager.refreshForestFields();
  }

  onChunkReady(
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

    this.sky.update(dt, elapsed, cameraPos, pal, cel, weather, this.cfg);
    this.vegetation.update(elapsed, weather, camera, cameraPos, isTerrain);
    this.vegetation.setCastShadows(this.cfg.SHADOW_MODE === 'REAL');

    let blobCount = 0;
    if (this.cfg.SHADOW_MODE === 'BLOB') {
      this.castersScratch.length = 0;
      if (isTerrain) {
        this.vegetation.collectNearbyCasters(cameraPos.x, cameraPos.z, 95, this.cfg.MAX_BLOB_SHADOWS, this.castersScratch);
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

    const lifeOn = this.cfg.ENABLE_LIFE;
    this.birds.update(dt, elapsed, lifeOn && this.cfg.ENABLE_BIRDS, cameraPos, cel.sunElevationDeg, weather);
    this.particles.update(dt, elapsed, lifeOn && this.cfg.ENABLE_PARTICLES, cameraPos, cel.nightFactor, weather);

    const waterPts = isTerrain && this.waterSampleProvider ? this.waterSampleProvider() : [];
    if (isTerrain && lifeOn && waterPts.length > 0) {
      this.mist.update(elapsed, this.cfg.ENABLE_MORNING_MIST, cel.sunElevationDeg, clock.hour, pal.fog, waterPts, weather);
    } else {
      this.mist.update(elapsed, false, 90, 12, pal.fog, [], weather);
    }

    let waterDistM = Infinity;
    if (isTerrain && waterPts.length > 0) {
      let bestSq = Infinity;
      for (let i = 0; i < waterPts.length; i++) {
        const dx = waterPts[i].x - cameraPos.x;
        const dz = waterPts[i].z - cameraPos.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < bestSq) bestSq = dSq;
      }
      waterDistM = Math.sqrt(bestSq);
    }

    const fSample = isTerrain && this.cfg.ENABLE_DENSE_FOREST
      ? this.vegetation.sampleForestAt(cameraPos.x, cameraPos.z)
      : null;
    const forestCover = fSample ? fSample.density : 0;
    const vegetationCounts = this.vegetation.getCounts();
    return { clock, celestial: cel, palette: pal, weather, blobCount, waterDistM, forestCover, vegetationCounts };
  }

  getLampAnchors(): ReadonlyArray<THREE.Vector3> {
    return this.emptyAnchors;
  }

  dispose(): void {
    this.sky.dispose();
    this.vegetation.dispose();
    this.blobShadows.dispose();
    this.birds.dispose();
    this.particles.dispose();
    this.mist.dispose();
  }
}
