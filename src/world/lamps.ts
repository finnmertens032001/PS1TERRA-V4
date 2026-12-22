/**
 * Instanced street lamp posts placed along OSM paved roads with emissive glow sprites.
 * Feeds anchor positions into LightPool so max 8-10 nearest lamps cast dynamic light.
 */

import * as THREE from 'three';

const _mat = new THREE.Matrix4();

export class LampSystem {
  private readonly group = new THREE.Group();
  private readonly postGeo: THREE.CylinderGeometry;
  private readonly postMat: THREE.MeshLambertMaterial;
  private readonly glowMat: THREE.SpriteMaterial;
  private readonly chunkGroups = new Map<string, { group: THREE.Group; anchors: THREE.Vector3[] }>();

  constructor(scene: THREE.Scene, metalTex: THREE.Texture, glowTex: THREE.Texture) {
    this.postGeo = new THREE.CylinderGeometry(0.11, 0.16, 4.6, 5);
    this.postGeo.translate(0, 2.3, 0);
    this.postMat = new THREE.MeshLambertMaterial({ map: metalTex, color: 0xffffff });
    this.glowMat = new THREE.SpriteMaterial({
      map: glowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.25,
    });
    this.group.name = 'osm-lamps';
    scene.add(this.group);
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  setNightFactor(n: number): void {
    this.glowMat.opacity = Math.max(0, Math.min(1, 0.12 + n * 0.88));
  }

  setChunkLamps(key: string, positions: THREE.Vector3[]): void {
    this.removeChunk(key);
    if (positions.length === 0) return;

    const cg = new THREE.Group();
    const inst = new THREE.InstancedMesh(this.postGeo, this.postMat, positions.length);
    const anchors: THREE.Vector3[] = [];
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      _mat.makeTranslation(p.x, p.y, p.z);
      inst.setMatrixAt(i, _mat);
      const glowPos = new THREE.Vector3(p.x, p.y + 4.65, p.z);
      anchors.push(glowPos);

      const sp = new THREE.Sprite(this.glowMat);
      sp.position.copy(glowPos);
      sp.scale.set(3.2, 3.2, 1);
      cg.add(sp);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    cg.add(inst);
    this.group.add(cg);
    this.chunkGroups.set(key, { group: cg, anchors });
  }

  collectAnchors(out: THREE.Vector3[]): void {
    out.length = 0;
    for (const entry of this.chunkGroups.values()) {
      for (const a of entry.anchors) out.push(a);
    }
  }

  removeChunk(key: string): void {
    const entry = this.chunkGroups.get(key);
    if (!entry) return;
    this.group.remove(entry.group);
    this.chunkGroups.delete(key);
  }

  clear(): void {
    for (const k of [...this.chunkGroups.keys()]) this.removeChunk(k);
  }

  dispose(): void {
    this.clear();
    this.postGeo.dispose();
    this.postMat.dispose();
    this.glowMat.dispose();
    this.group.parent?.remove(this.group);
  }
}
