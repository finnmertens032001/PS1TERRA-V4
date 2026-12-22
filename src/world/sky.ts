/**
 * Living sky orchestrator combining:
 * - SkyDome (Bayer-dithered gradient, pixel sun disc/glow, phase-masked moon)
 * - CloudLayers (dual-layer cumulus/cirrus with morphing & sun-step shading)
 * - StarField (twinkling night stars + faint Milky Way band)
 */

import * as THREE from 'three';
import type { AppConfig, DayKeyframeConfig } from '../config';
import type { SkyTextureSet } from '../textures/sky';
import type { CelestialState } from './celestial';
import { CLOUD_SHADOW_WORLD_SCALE, CloudLayers } from './sky/clouds';
import { SkyDome } from './sky/skyDome';
import { StarField } from './sky/stars';
import type { WeatherState } from './weather';

export class SkySystem {
  private readonly group = new THREE.Group();
  private readonly dome: SkyDome;
  private readonly clouds: CloudLayers;
  private readonly stars: StarField;
  private readonly sunDir = new THREE.Vector3(0.4, 0.7, 0.3);

  constructor(scene: THREE.Scene, _skyTex: SkyTextureSet) {
    this.dome = new SkyDome();
    this.clouds = new CloudLayers();
    this.stars = new StarField();
    this.group.add(this.dome.mesh, this.stars.group, this.clouds.group);
    scene.add(this.group);
  }

  getSunDirection(): THREE.Vector3 {
    return this.sunDir;
  }

  getCloudShadowTex(): THREE.DataTexture {
    return this.clouds.shadowNoiseTex;
  }

  getCloudShadowOffset(): THREE.Vector2 {
    return this.clouds.shadowOffset;
  }

  getCloudShadowScale(): number {
    return CLOUD_SHADOW_WORLD_SCALE;
  }

  setCloudDetailLevel(level: 0 | 1 | 2): void {
    this.clouds.setDetailLevel(level);
  }

  update(
    dt: number,
    elapsed: number,
    cameraPos: THREE.Vector3,
    pal: DayKeyframeConfig,
    cel: CelestialState,
    weather: WeatherState,
    cfg: AppConfig,
  ): void {
    this.group.position.copy(cameraPos);
    this.sunDir.set(cel.sunDir.x, cel.sunDir.y, cel.sunDir.z);
    this.dome.update(pal, cel);
    this.stars.update(elapsed, cel.nightFactor, cfg.ENABLE_STARS, cfg.ENABLE_MILKY_WAY);
    this.clouds.update(dt, cfg.ENABLE_CLOUDS, pal, cel, weather);
  }

  dispose(): void {
    this.group.parent?.remove(this.group);
    this.dome.dispose();
    this.clouds.dispose();
    this.stars.dispose();
  }
}
