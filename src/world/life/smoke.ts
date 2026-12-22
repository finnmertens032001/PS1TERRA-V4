/**
 * Gentle pixel-style billowing chimney smoke puffs rising from nearby OSM houses
 * during evenings or winter months, drifting downwind with global WeatherSystem.
 */

import * as THREE from 'three';
import type { BuildingAnchor } from '../buildings';
import type { WeatherState } from '../weather';

const _dummy = new THREE.Object3D();

export class ChimneySmoke {
  private readonly mesh: THREE.InstancedMesh;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly maxPuffs = 48;

  constructor(scene: THREE.Scene) {
    const geo = new THREE.BoxGeometry(1.4, 1.4, 1.4);
    this.mat = new THREE.MeshBasicMaterial({
      color: 0xc8c6c2,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    this.mesh = new THREE.InstancedMesh(geo, this.mat, this.maxPuffs);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.name = 'life-smoke';
    scene.add(this.mesh);
  }

  update(
    elapsed: number,
    enabled: boolean,
    hour: number,
    monthIndex: number,
    buildings: ReadonlyArray<BuildingAnchor>,
    weather: WeatherState,
  ): void {
    const isWinter = monthIndex <= 2 || monthIndex >= 10;
    const isEvening = hour >= 16.5 || hour <= 7.5;
    this.mesh.visible = enabled && (isWinter || isEvening) && buildings.length > 0;
    if (!this.mesh.visible) {
      this.mesh.count = 0;
      return;
    }

    const puffsPerChimney = 4;
    const maxChimneys = Math.min(buildings.length, Math.floor(this.maxPuffs / puffsPerChimney));
    let idx = 0;
    for (let c = 0; c < maxChimneys; c++) {
      const b = buildings[c];
      for (let p = 0; p < puffsPerChimney; p++) {
        const life = ((elapsed * 0.28 + p / puffsPerChimney + c * 0.17) % 1);
        const rise = life * 14;
        const drift = life * life * 10 * weather.windSpeed;
        const sc = 0.55 + life * 1.45;
        _dummy.position.set(
          b.x + drift * weather.windDirX,
          b.y + 1.2 + rise,
          b.z + drift * weather.windDirZ,
        );
        _dummy.rotation.set(life * 0.6, elapsed * 0.2 + p, 0);
        _dummy.scale.set(sc, sc * 0.85, sc);
        _dummy.updateMatrix();
        this.mesh.setMatrixAt(idx++, _dummy.matrix);
      }
    }
    this.mesh.count = idx;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
