/**
 * OSM road ribbons draped on terrain via heightAt, merged per chunk by road class.
 * When paved 3D roads are disabled (nature-only mode), only dirt tracks/paths render
 * as faint, overgrown dirt trails with zero asphalt or markings.
 */

import * as THREE from 'three';
import { latLonToWorld, type WorldOrigin } from '../core/geo';
import type { OsmChunkData, RoadFeature } from '../data/types';
import type { HeightSampler } from '../terrain/heightSampler';
import type { RoadTextureSet } from '../textures/roads';

function isDirtClass(kind: string): boolean {
  return kind === 'track' || kind === 'path' || kind === 'footway' || kind === 'bridleway' || kind === 'cycleway';
}

function roadHalfWidth(kind: string, faintTrail: boolean): number {
  if (faintTrail) {
    return kind === 'track' ? 1.25 : 0.85;
  }
  switch (kind) {
    case 'motorway':
    case 'trunk':
      return 6.0;
    case 'primary':
    case 'secondary':
      return 4.5;
    case 'tertiary':
    case 'residential':
    case 'unclassified':
      return 3.2;
    case 'service':
      return 2.4;
    default:
      return 1.8;
  }
}

export class RoadSystem {
  private readonly group = new THREE.Group();
  private readonly chunkGroups = new Map<string, THREE.Group>();
  private readonly asphaltMat: THREE.MeshLambertMaterial;
  private readonly dirtMat: THREE.MeshLambertMaterial;
  private readonly faintTrailMat: THREE.MeshLambertMaterial;
  private readonly sampler: HeightSampler;

  constructor(scene: THREE.Scene, tex: RoadTextureSet, sampler: HeightSampler) {
    this.sampler = sampler;
    this.asphaltMat = new THREE.MeshLambertMaterial({
      map: tex.asphalt,
      color: 0xffffff,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    this.dirtMat = new THREE.MeshLambertMaterial({
      map: tex.dirtTrack,
      color: 0xffffff,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -3,
    });
    this.faintTrailMat = new THREE.MeshLambertMaterial({
      map: tex.dirtTrack,
      color: 0x9aa07a,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    this.group.name = 'osm-roads';
    scene.add(this.group);
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  setChunkData(
    key: string,
    osm: OsmChunkData,
    origin: WorldOrigin,
    includePaved = false,
  ): { lampAnchors: THREE.Vector3[] } {
    this.removeChunk(key);
    const lampAnchors: THREE.Vector3[] = [];
    if (osm.roads.length === 0) return { lampAnchors };

    const aPos: number[] = [];
    const aUv: number[] = [];
    const dPos: number[] = [];
    const dUv: number[] = [];

    const addRoad = (road: RoadFeature) => {
      const dirt = isDirtClass(road.kind);
      if (!includePaved && !dirt) return; // Nature mode: skip paved asphalt roads & lamps

      const halfW = roadHalfWidth(road.kind, !includePaved && dirt);
      const pos = dirt ? dPos : aPos;
      const uv = dirt ? dUv : aUv;
      let dist = 0;

      for (let i = 0; i < road.points.length - 1; i++) {
        const p0 = latLonToWorld(road.points[i].lat, road.points[i].lon, origin);
        const p1 = latLonToWorld(road.points[i + 1].lat, road.points[i + 1].lon, origin);
        const h0 = this.sampler.heightAt(p0.x, p0.z);
        const h1 = this.sampler.heightAt(p1.x, p1.z);
        if (h0 === null || h1 === null) continue;
        const dx = p1.x - p0.x;
        const dz = p1.z - p0.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;
        const nx = (-dz / len) * halfW;
        const nz = (dx / len) * halfW;
        const lift = includePaved ? 0.35 : 0.14;
        const y0 = h0 + lift;
        const y1 = h1 + lift;
        const v0 = dist * 0.08;
        dist += len;
        const v1 = dist * 0.08;

        pos.push(
          p0.x - nx, y0, p0.z - nz,
          p0.x + nx, y0, p0.z + nz,
          p1.x - nx, y1, p1.z - nz,
          p1.x - nx, y1, p1.z - nz,
          p0.x + nx, y0, p0.z + nz,
          p1.x + nx, y1, p1.z + nz,
        );
        uv.push(0, v0, 1, v0, 0, v1, 0, v1, 1, v0, 1, v1);

        if (includePaved && !dirt && lampAnchors.length < 40 && i % 4 === 0) {
          lampAnchors.push(new THREE.Vector3(p0.x + nx * 1.35, h0, p0.z + nz * 1.35));
        }
      }
    };

    for (const r of osm.roads) addRoad(r);

    const cg = new THREE.Group();
    if (aPos.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(aPos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(aUv, 2));
      g.computeVertexNormals();
      cg.add(new THREE.Mesh(g, this.asphaltMat));
    }
    if (dPos.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(dPos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(dUv, 2));
      g.computeVertexNormals();
      cg.add(new THREE.Mesh(g, includePaved ? this.dirtMat : this.faintTrailMat));
    }
    if (cg.children.length > 0) {
      this.group.add(cg);
      this.chunkGroups.set(key, cg);
    }
    return { lampAnchors };
  }

  removeChunk(key: string): void {
    const cg = this.chunkGroups.get(key);
    if (!cg) return;
    cg.traverse((o) => {
      if ((o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose();
    });
    this.group.remove(cg);
    this.chunkGroups.delete(key);
  }

  clear(): void {
    for (const k of [...this.chunkGroups.keys()]) this.removeChunk(k);
  }

  dispose(): void {
    this.clear();
    this.asphaltMat.dispose();
    this.dirtMat.dispose();
    this.faintTrailMat.dispose();
    this.group.parent?.remove(this.group);
  }
}
