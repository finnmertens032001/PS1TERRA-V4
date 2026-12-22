/**
 * Extruded OSM building footprints merged per chunk (wall + roof buckets = 2 draw calls
 * per chunk) with baked vertex-color corner AO and lit night windows via emissiveMap.
 */

import * as THREE from 'three';
import { latLonToWorld, type WorldOrigin } from '../core/geo';
import { hash1D } from '../core/noise';
import type { OsmChunkData } from '../data/types';
import type { HeightSampler } from '../terrain/heightSampler';
import type { WallTextureSet } from '../textures/walls';
import type { RoofTextureSet } from '../textures/roofs';
import type { FacadeTextureSet } from '../textures/facades';

export interface BuildingAnchor {
  x: number;
  y: number; // roof y
  groundY: number;
  z: number;
  radius: number;
}

export class BuildingSystem {
  private readonly group = new THREE.Group();
  private readonly chunkGroups = new Map<string, THREE.Group>();
  private readonly chunkAnchors = new Map<string, BuildingAnchor[]>();
  private readonly wallMat: THREE.MeshLambertMaterial;
  private readonly roofMat: THREE.MeshLambertMaterial;
  private readonly sampler: HeightSampler;

  constructor(
    scene: THREE.Scene,
    walls: WallTextureSet,
    roofs: RoofTextureSet,
    facades: FacadeTextureSet,
    sampler: HeightSampler,
  ) {
    this.sampler = sampler;
    this.wallMat = new THREE.MeshLambertMaterial({
      map: walls.plaster,
      emissiveMap: facades.windowsEmissive,
      emissive: new THREE.Color(0xffc070),
      emissiveIntensity: 0.0,
      color: 0xffffff,
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    this.roofMat = new THREE.MeshLambertMaterial({
      map: roofs.tiles,
      color: 0xffffff,
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    this.group.name = 'osm-buildings';
    scene.add(this.group);
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  setNightFactor(nightFactor: number): void {
    this.wallMat.emissiveIntensity = Math.max(0, Math.min(1, nightFactor)) * 0.95;
  }

  setChunkData(key: string, osm: OsmChunkData, origin: WorldOrigin): void {
    this.removeChunk(key);
    if (osm.buildings.length === 0) return;

    const wPos: number[] = [];
    const wUv: number[] = [];
    const wCol: number[] = [];
    const rPos: number[] = [];
    const rUv: number[] = [];
    const rCol: number[] = [];
    const anchors: BuildingAnchor[] = [];

    for (const b of osm.buildings) {
      const pts: THREE.Vector2[] = [];
      let baseY = Infinity;
      let valid = true;
      for (const p of b.polygon) {
        const wp = latLonToWorld(p.lat, p.lon, origin);
        pts.push(new THREE.Vector2(wp.x, wp.z));
        const h = this.sampler.heightAt(wp.x, wp.z);
        if (h === null) {
          valid = false;
          break;
        }
        if (h < baseY) baseY = h;
      }
      if (!valid || pts.length < 3) continue;

      const levels = b.levels ?? (1 + Math.floor(hash1D(b.id, 5003) * 3));
      const heightM = Math.max(3.6, Math.min(48, b.heightM ?? levels * 3.1 + 1.4));
      const foundationY = baseY - 2.5; // bury foundation so hillside buildings never float
      const topY = baseY + heightM;
      const wallTint = 0.78 + hash1D(b.id, 5011) * 0.28;
      const roofTint = 0.72 + hash1D(b.id, 5021) * 0.34;

      // Extrude walls
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const c = pts[i + 1];
        const segLen = Math.hypot(c.x - a.x, c.y - a.y);
        if (segLen < 0.3) continue;
        const u1 = segLen / 8;
        const v1 = heightM / 8;
        const bot = 0.62 * wallTint;
        const top = 1.0 * wallTint;

        wPos.push(
          a.x, foundationY, a.y,
          c.x, foundationY, c.y,
          a.x, topY, a.y,
          a.x, topY, a.y,
          c.x, foundationY, c.y,
          c.x, topY, c.y,
        );
        wUv.push(0, 0, u1, 0, 0, v1, 0, v1, u1, 0, u1, v1);
        wCol.push(
          bot, bot * 0.96, bot * 0.92,
          bot, bot * 0.96, bot * 0.92,
          top, top * 0.98, top * 0.94,
          top, top * 0.98, top * 0.94,
          bot, bot * 0.96, bot * 0.92,
          top, top * 0.98, top * 0.94,
        );
      }

      // Roof cap triangulated from footprint
      const ring = pts.slice(0, -1);
      if (ring.length >= 3) {
        const tris = THREE.ShapeUtils.triangulateShape(ring, []);
        for (const [i0, i1, i2] of tris) {
          const p0 = ring[i0];
          const p1 = ring[i1];
          const p2 = ring[i2];
          rPos.push(p0.x, topY, p0.y, p2.x, topY, p2.y, p1.x, topY, p1.y);
          rUv.push(p0.x * 0.14, p0.y * 0.14, p2.x * 0.14, p2.y * 0.14, p1.x * 0.14, p1.y * 0.14);
          rCol.push(
            roofTint, roofTint * 0.96, roofTint * 0.92,
            roofTint, roofTint * 0.96, roofTint * 0.92,
            roofTint, roofTint * 0.96, roofTint * 0.92,
          );
        }
      }
      if (ring.length >= 3 && anchors.length < 32) {
        let cx = 0;
        let cz = 0;
        for (const p of ring) {
          cx += p.x;
          cz += p.y;
        }
        cx /= ring.length;
        cz /= ring.length;
        let maxR = 4;
        for (const p of ring) maxR = Math.max(maxR, Math.hypot(p.x - cx, p.y - cz));
        anchors.push({ x: cx, y: topY, groundY: baseY, z: cz, radius: Math.min(22, maxR) });
      }
    }

    const cg = new THREE.Group();
    if (wPos.length > 0) {
      const wg = new THREE.BufferGeometry();
      wg.setAttribute('position', new THREE.Float32BufferAttribute(wPos, 3));
      wg.setAttribute('uv', new THREE.Float32BufferAttribute(wUv, 2));
      wg.setAttribute('color', new THREE.Float32BufferAttribute(wCol, 3));
      wg.computeVertexNormals();
      const wm = new THREE.Mesh(wg, this.wallMat);
      wm.castShadow = true;
      wm.receiveShadow = true;
      cg.add(wm);
    }
    if (rPos.length > 0) {
      const rg = new THREE.BufferGeometry();
      rg.setAttribute('position', new THREE.Float32BufferAttribute(rPos, 3));
      rg.setAttribute('uv', new THREE.Float32BufferAttribute(rUv, 2));
      rg.setAttribute('color', new THREE.Float32BufferAttribute(rCol, 3));
      rg.computeVertexNormals();
      const rm = new THREE.Mesh(rg, this.roofMat);
      rm.castShadow = true;
      rm.receiveShadow = true;
      cg.add(rm);
    }
    if (cg.children.length > 0) {
      this.group.add(cg);
      this.chunkGroups.set(key, cg);
      this.chunkAnchors.set(key, anchors);
    }
  }

  collectNearbyAnchors(px: number, pz: number, maxDist: number, limit: number, out: BuildingAnchor[]): void {
    const maxSq = maxDist * maxDist;
    for (const list of this.chunkAnchors.values()) {
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        const dx = a.x - px;
        const dz = a.z - pz;
        if (dx * dx + dz * dz <= maxSq) {
          out.push(a);
          if (out.length >= limit) return;
        }
      }
    }
  }

  removeChunk(key: string): void {
    const cg = this.chunkGroups.get(key);
    if (!cg) return;
    cg.traverse((o) => {
      if ((o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose();
    });
    this.group.remove(cg);
    this.chunkGroups.delete(key);
    this.chunkAnchors.delete(key);
  }

  clear(): void {
    for (const k of [...this.chunkGroups.keys()]) this.removeChunk(k);
  }

  dispose(): void {
    this.clear();
    this.wallMat.dispose();
    this.roofMat.dispose();
    this.group.parent?.remove(this.group);
  }
}
