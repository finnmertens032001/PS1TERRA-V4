/**
 * Fixed dynamic PointLight pool (max 8-10 allocated once at startup to prevent
 * shader recompiles) moving only the nearest lamp anchors to the player.
 * Also manages OFF / BLOB / REAL shadow modes:
 * - REAL uses a texel-snapped BasicShadowMap (512/1024/2048, 120m radius around player)
 * - Throttled updates: only re-bakes when player moves >20m or sun moves >~2.5 deg
 */

import * as THREE from 'three';
import type { AppConfig, ShadowMode } from '../config';

export function selectNearestIndices(
  px: number,
  pz: number,
  anchors: ReadonlyArray<{ x: number; z: number }>,
  limit: number,
): number[] {
  if (anchors.length === 0 || limit <= 0) return [];
  const scored: Array<{ idx: number; distSq: number }> = [];
  for (let i = 0; i < anchors.length; i++) {
    const dx = anchors[i].x - px;
    const dz = anchors[i].z - pz;
    scored.push({ idx: i, distSq: dx * dx + dz * dz });
  }
  scored.sort((a, b) => a.distSq - b.distSq);
  const count = Math.min(limit, scored.length);
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(scored[i].idx);
  return out;
}

export class LightPool {
  private readonly scene: THREE.Scene;
  private readonly lights: THREE.PointLight[] = [];
  private lightsAttached = false;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly renderer: THREE.WebGLRenderer;
  private shadowMode: ShadowMode = 'BLOB';
  private shadowMapSize = 1024;
  private shadowRadiusM = 120;
  private realActive = false;
  private lastSnapX = Infinity;
  private lastSnapZ = Infinity;
  private lastSunDir = new THREE.Vector3(0, -1, 0);
  private rebakeCount = 0;
  private lastInfo = 'BLOB';

  constructor(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    sunLight: THREE.DirectionalLight,
    maxLights: number,
  ) {
    this.scene = scene;
    this.renderer = renderer;
    this.sunLight = sunLight;
    const count = Math.max(1, Math.min(10, maxLights));

    for (let i = 0; i < count; i++) {
      const color = i % 4 === 3 ? 0x9ec4e8 : 0xffb15c;
      const l = new THREE.PointLight(color, 0, 56, 1.5);
      l.position.set(0, -9999, 0);
      this.lights.push(l);
    }

    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.type = THREE.BasicShadowMap;
    sunLight.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
    sunLight.shadow.camera.near = 15;
    sunLight.shadow.camera.far = 760;
    sunLight.shadow.camera.left = -this.shadowRadiusM;
    sunLight.shadow.camera.right = this.shadowRadiusM;
    sunLight.shadow.camera.top = this.shadowRadiusM;
    sunLight.shadow.camera.bottom = -this.shadowRadiusM;
    sunLight.shadow.bias = -0.0012;
  }

  configureShadows(cfg: AppConfig, isSoftwareGl: boolean): void {
    this.shadowMode = cfg.SHADOW_MODE;
    this.shadowRadiusM = cfg.SHADOW_RADIUS_M;
    if (this.shadowMapSize !== cfg.SHADOW_MAP_SIZE) {
      this.shadowMapSize = cfg.SHADOW_MAP_SIZE;
      this.sunLight.shadow.map?.dispose();
      this.sunLight.shadow.map = null;
      this.sunLight.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
    }
    const cam = this.sunLight.shadow.camera;
    cam.left = -this.shadowRadiusM;
    cam.right = this.shadowRadiusM;
    cam.top = this.shadowRadiusM;
    cam.bottom = -this.shadowRadiusM;
    cam.updateProjectionMatrix();

    const wantReal = cfg.SHADOW_MODE === 'REAL' && !isSoftwareGl;
    if (this.realActive !== wantReal) {
      this.realActive = wantReal;
      this.renderer.shadowMap.enabled = wantReal;
      this.sunLight.castShadow = wantReal;
      if (wantReal) {
        this.lastSnapX = Infinity;
        this.renderer.shadowMap.needsUpdate = true;
      }
    }
  }

  getShadowInfo(blobCount: number, nightFactor: number): string {
    if (this.shadowMode === 'OFF') return 'OFF';
    if (this.shadowMode === 'REAL') {
      if (!this.realActive) return 'BLOB(sw)';
      if (nightFactor > 0.85) return 'REAL(night)';
      return `REAL ${this.shadowMapSize} (#${this.rebakeCount})`;
    }
    this.lastInfo = `BLOB(${blobCount})`;
    return this.lastInfo;
  }

  update(
    playerPos: THREE.Vector3,
    sunDir: THREE.Vector3,
    anchors: ReadonlyArray<THREE.Vector3>,
    lampFactor: number,
    nightFactor: number,
    cfg: AppConfig,
  ): void {
    // Use sun direction in day, moon direction at night so directional relief stays readable
    const useMoon = sunDir.y < -0.05;
    const lx = useMoon ? -sunDir.x : sunDir.x;
    const ly = Math.max(0.24, useMoon ? -sunDir.y : sunDir.y);
    const lz = useMoon ? -sunDir.z : sunDir.z;
    const lLen = Math.hypot(lx, ly, lz);
    const dx = lx / lLen;
    const dy = ly / lLen;
    const dz = lz / lLen;

    if (this.realActive && nightFactor < 0.85) {
      this.sunLight.castShadow = true;
      const movedM = Math.hypot(playerPos.x - this.lastSnapX, playerPos.z - this.lastSnapZ);
      const sunDot = Math.max(-1, Math.min(1, dx * this.lastSunDir.x + dy * this.lastSunDir.y + dz * this.lastSunDir.z));
      const sunMovedDeg = (Math.acos(sunDot) * 180) / Math.PI;
      if (movedM >= cfg.SHADOW_UPDATE_MOVE_M || sunMovedDeg >= cfg.SHADOW_UPDATE_DEG) {
        // Texel-snap shadow center to prevent shimmering on low-res BasicShadowMap
        const texel = (this.shadowRadiusM * 2) / this.shadowMapSize;
        const sx = Math.round(playerPos.x / texel) * texel;
        const sz = Math.round(playerPos.z / texel) * texel;
        this.sunLight.target.position.set(sx, playerPos.y, sz);
        this.sunLight.target.updateMatrixWorld();
        this.sunLight.position.set(sx + dx * 320, playerPos.y + dy * 320, sz + dz * 320);
        this.lastSnapX = sx;
        this.lastSnapZ = sz;
        this.lastSunDir.set(dx, dy, dz);
        this.renderer.shadowMap.needsUpdate = true;
        this.rebakeCount += 1;
      }
    } else {
      if (this.realActive) this.sunLight.castShadow = false;
      this.sunLight.target.position.copy(playerPos);
      this.sunLight.target.updateMatrixWorld();
      this.sunLight.position.set(playerPos.x + dx * 320, playerPos.y + dy * 320, playerPos.z + dz * 320);
    }

    // Only attach PointLights to the scene when 3D OSM roads (street lamps) are enabled
    this.setPointLightsEnabled(cfg.ENABLE_OSM_ROADS_3D);
    if (!this.lightsAttached) return;

    // Lamps smoothly fade on when sun drops below LAMP_ON_ELEVATION_DEG
    const baseIntensity = lampFactor * 95;
    const chosen = baseIntensity > 0.5 ? selectNearestIndices(playerPos.x, playerPos.z, anchors, this.lights.length) : [];
    for (let i = 0; i < this.lights.length; i++) {
      const l = this.lights[i];
      if (i < chosen.length) {
        l.position.copy(anchors[chosen[i]]);
        l.intensity = baseIntensity;
      } else {
        l.intensity = 0;
      }
    }
  }

  setPointLightsEnabled(enabled: boolean): void {
    if (enabled === this.lightsAttached) return;
    if (enabled) {
      for (const l of this.lights) this.scene.add(l);
      this.lightsAttached = true;
    } else {
      for (const l of this.lights) {
        l.intensity = 0;
        l.parent?.remove(l);
      }
      this.lightsAttached = false;
    }
  }

  dispose(): void {
    this.sunLight.shadow.map?.dispose();
    for (const l of this.lights) {
      l.parent?.remove(l);
    }
    this.lightsAttached = false;
  }
}
