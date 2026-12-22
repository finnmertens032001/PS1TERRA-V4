/**
 * OSM water system: scrolling pixel-wave ribbons for rivers/streams and flat
 * textured polygons for lakes with sky/horizon reflection tint, dithered sparkling
 * sun glints, and shoreline foam edges. Exposes sample points for mist/fireflies/audio.
 */

import * as THREE from 'three';
import type { DayKeyframeConfig } from '../config';
import { latLonToWorld, type WorldOrigin } from '../core/geo';
import type { OsmChunkData } from '../data/types';
import type { HeightSampler } from '../terrain/heightSampler';
import type { WaterTextureSet } from '../textures/water';
import type { CelestialState } from './celestial';
import type { WeatherState } from './weather';

interface WaterSamplePoint {
  x: number;
  y: number;
  z: number;
}

export class WaterSystem {
  private readonly group = new THREE.Group();
  private readonly chunkMeshes = new Map<string, THREE.Group>();
  private readonly chunkPoints = new Map<string, WaterSamplePoint[]>();
  private readonly surfaceMat: THREE.MeshLambertMaterial;
  private readonly foamMat: THREE.MeshBasicMaterial;
  private readonly sampler: HeightSampler;
  private readonly uSkyReflect = { value: new THREE.Color(0xbcd4e8) };
  private readonly uSunDir = { value: new THREE.Vector3(0.4, 0.7, 0.3) };
  private readonly uSunColor = { value: new THREE.Color(0xfff4dc) };
  private readonly uTime = { value: 0 };
  private readonly uGlintStrength = { value: 1.0 };

  constructor(scene: THREE.Scene, tex: WaterTextureSet, sampler: HeightSampler) {
    this.sampler = sampler;
    this.surfaceMat = new THREE.MeshLambertMaterial({
      map: tex.surface,
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    this.surfaceMat.customProgramCacheKey = () => 'psx-water-glints-v1';
    this.surfaceMat.onBeforeCompile = (shader) => {
      shader.uniforms.uSkyReflect = this.uSkyReflect;
      shader.uniforms.uSunDir = this.uSunDir;
      shader.uniforms.uSunColor = this.uSunColor;
      shader.uniforms.uWaterTime = this.uTime;
      shader.uniforms.uGlintStrength = this.uGlintStrength;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vWaterWorldPos;`,
        )
        .replace(
          '#include <project_vertex>',
          `#include <project_vertex>
          vWaterWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform vec3 uSkyReflect;
          uniform vec3 uSunDir;
          uniform vec3 uSunColor;
          uniform float uWaterTime;
          uniform float uGlintStrength;
          varying vec3 vWaterWorldPos;`,
        )
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
          vec3 vDir = normalize(cameraPosition - vWaterWorldPos);
          float fresnel = pow(1.0 - max(vDir.y, 0.0), 3.0);
          diffuseColor.rgb = mix(diffuseColor.rgb, uSkyReflect, clamp(0.18 + fresnel * 0.52, 0.0, 0.65));`,
        )
        .replace(
          '#include <opaque_fragment>',
          `vec3 viewDirW = normalize(cameraPosition - vWaterWorldPos);
          vec3 halfVec = normalize(normalize(uSunDir) + viewDirW);
          float spec = pow(max(halfVec.y, 0.0), 64.0);
          vec2 cell = floor(vWaterWorldPos.xz * 0.85);
          float sparkle = fract(sin(dot(cell + floor(uWaterTime * 6.0) * 0.37, vec2(12.9898, 78.233))) * 43758.5453);
          float glint = step(0.92 - spec * 0.38, sparkle) * step(0.08, spec) * uGlintStrength;
          outgoingLight += uSunColor * glint * 1.1;
          #include <opaque_fragment>`,
        );
    };

    this.foamMat = new THREE.MeshBasicMaterial({
      map: tex.foam,
      color: 0xd8dfd8,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -3,
    });
    this.group.name = 'osm-water';
    scene.add(this.group);
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  setChunkData(key: string, osm: OsmChunkData, origin: WorldOrigin): void {
    this.removeChunk(key);
    if (osm.water.length === 0) return;

    const cg = new THREE.Group();
    const surfPos: number[] = [];
    const surfUv: number[] = [];
    const foamPos: number[] = [];
    const foamUv: number[] = [];
    const samples: WaterSamplePoint[] = [];

    for (const w of osm.water) {
      if (w.isArea && w.points.length >= 4) {
        const shapePts: THREE.Vector2[] = [];
        let sumY = 0;
        let countY = 0;
        let minY = Infinity;
        for (const pt of w.points) {
          const wp = latLonToWorld(pt.lat, pt.lon, origin);
          shapePts.push(new THREE.Vector2(wp.x, wp.z));
          const h = this.sampler.heightAt(wp.x, wp.z);
          if (h !== null) {
            sumY += h;
            countY += 1;
            if (h < minY) minY = h;
          }
        }
        if (countY === 0) continue;
        const lakeY = Math.min(sumY / countY, minY + 4) + 0.65;
        const tris = THREE.ShapeUtils.triangulateShape(shapePts, []);
        for (const [a, b, c] of tris) {
          const pa = shapePts[a];
          const pb = shapePts[b];
          const pc = shapePts[c];
          surfPos.push(pa.x, lakeY, pa.y, pc.x, lakeY, pc.y, pb.x, lakeY, pb.y);
          surfUv.push(pa.x * 0.04, pa.y * 0.04, pc.x * 0.04, pc.y * 0.04, pb.x * 0.04, pb.y * 0.04);
        }
        for (let i = 0; i < shapePts.length - 1; i++) {
          const p0 = shapePts[i];
          const p1 = shapePts[i + 1];
          const dx = p1.x - p0.x;
          const dz = p1.y - p0.y;
          const len = Math.hypot(dx, dz);
          if (len < 0.5) continue;
          if (i % 3 === 0 && samples.length < 40) samples.push({ x: p0.x, y: lakeY, z: p0.y });
          const nx = (-dz / len) * 1.4;
          const nz = (dx / len) * 1.4;
          const v0 = i * 0.2;
          const v1 = v0 + len * 0.08;
          foamPos.push(
            p0.x - nx, lakeY + 0.08, p0.y - nz,
            p0.x + nx, lakeY + 0.08, p0.y + nz,
            p1.x - nx, lakeY + 0.08, p1.y - nz,
            p1.x - nx, lakeY + 0.08, p1.y - nz,
            p0.x + nx, lakeY + 0.08, p0.y + nz,
            p1.x + nx, lakeY + 0.08, p1.y + nz,
          );
          foamUv.push(0, v0, 1, v0, 0, v1, 0, v1, 1, v0, 1, v1);
        }
      } else {
        const halfW = w.kind === 'river' ? 6.5 : 2.8;
        let dist = 0;
        for (let i = 0; i < w.points.length - 1; i++) {
          const a = latLonToWorld(w.points[i].lat, w.points[i].lon, origin);
          const b = latLonToWorld(w.points[i + 1].lat, w.points[i + 1].lon, origin);
          const ha = this.sampler.heightAt(a.x, a.z);
          const hb = this.sampler.heightAt(b.x, b.z);
          if (ha === null || hb === null) continue;
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len = Math.hypot(dx, dz);
          if (len < 0.5) continue;
          if (i % 2 === 0 && samples.length < 40) samples.push({ x: (a.x + b.x) * 0.5, y: (ha + hb) * 0.5 + 0.55, z: (a.z + b.z) * 0.5 });
          const nx = (-dz / len) * halfW;
          const nz = (dx / len) * halfW;
          const ya = ha + 0.55;
          const yb = hb + 0.55;
          const v0 = dist * 0.03;
          dist += len;
          const v1 = dist * 0.03;

          surfPos.push(
            a.x - nx, ya, a.z - nz,
            a.x + nx, ya, a.z + nz,
            b.x - nx, yb, b.z - nz,
            b.x - nx, yb, b.z - nz,
            a.x + nx, ya, a.z + nz,
            b.x + nx, yb, b.z + nz,
          );
          surfUv.push(0, v0, 1, v0, 0, v1, 0, v1, 1, v0, 1, v1);
          foamPos.push(
            a.x - nx * 1.15, ya + 0.06, a.z - nz * 1.15,
            a.x + nx * 1.15, ya + 0.06, a.z + nz * 1.15,
            b.x - nx * 1.15, yb + 0.06, b.z - nz * 1.15,
            b.x - nx * 1.15, yb + 0.06, b.z - nz * 1.15,
            a.x + nx * 1.15, ya + 0.06, a.z + nz * 1.15,
            b.x + nx * 1.15, yb + 0.06, b.z + nz * 1.15,
          );
          foamUv.push(0, v0, 1, v0, 0, v1, 0, v1, 1, v0, 1, v1);
        }
      }
    }

    if (surfPos.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(surfPos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(surfUv, 2));
      geo.computeVertexNormals();
      cg.add(new THREE.Mesh(geo, this.surfaceMat));
    }
    if (foamPos.length > 0) {
      const fg = new THREE.BufferGeometry();
      fg.setAttribute('position', new THREE.Float32BufferAttribute(foamPos, 3));
      fg.setAttribute('uv', new THREE.Float32BufferAttribute(foamUv, 2));
      cg.add(new THREE.Mesh(fg, this.foamMat));
    }

    if (cg.children.length > 0) {
      this.group.add(cg);
      this.chunkMeshes.set(key, cg);
      this.chunkPoints.set(key, samples);
    }
  }

  getNearbyWaterDistance(px: number, pz: number): number {
    let bestSq = Infinity;
    for (const list of this.chunkPoints.values()) {
      for (const p of list) {
        const dx = p.x - px;
        const dz = p.z - pz;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestSq) bestSq = d2;
      }
    }
    return bestSq === Infinity ? Infinity : Math.sqrt(bestSq);
  }

  collectSamplePoints(out: Array<{ x: number; y: number; z: number }>, limit = 80): void {
    out.length = 0;
    for (const list of this.chunkPoints.values()) {
      for (const p of list) {
        out.push(p);
        if (out.length >= limit) return;
      }
    }
  }

  update(dt: number, elapsed: number, pal: DayKeyframeConfig, cel: CelestialState, weather: WeatherState): void {
    const tex = this.surfaceMat.map!;
    const speed = 0.1 + weather.windSpeed * 0.08;
    tex.offset.y = (tex.offset.y - dt * speed) % 1;
    tex.offset.x = (tex.offset.x + dt * 0.025 * weather.windDirX) % 1;
    this.uTime.value = elapsed;
    this.uSkyReflect.value.setHex(pal.horizon);
    this.uSunDir.value.set(cel.sunDir.x, cel.sunDir.y, cel.sunDir.z);
    this.uSunColor.value.setHex(pal.lightColor);
    this.uGlintStrength.value = Math.max(0, 1 - cel.nightFactor * 0.9);
  }

  removeChunk(key: string): void {
    const cg = this.chunkMeshes.get(key);
    if (!cg) return;
    cg.traverse((obj) => {
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
    });
    this.group.remove(cg);
    this.chunkMeshes.delete(key);
    this.chunkPoints.delete(key);
  }

  clear(): void {
    for (const k of [...this.chunkMeshes.keys()]) this.removeChunk(k);
  }

  dispose(): void {
    this.clear();
    this.surfaceMat.dispose();
    this.foamMat.dispose();
    this.group.parent?.remove(this.group);
  }
}
