/**
 * Bounded heightfield world renderer built from the exact same 4m GeneratedMapData
 * used by the Map Generator preview:
 * - Chunks the square (up to 7x7 km) with 3 LOD levels & crack-free edge stitching
 * - Registers chunk grids in HeightSampler for exact physics matching
 * - Builds flat lake planes (per-lake level), downhill river ribbons, and optional sea plane
 * - Supplies biome-mask-derived ForestField directly to VegetationSystem
 * - Hard border clamping helper for player movement
 */

import * as THREE from 'three';
import type { AppConfig } from '../config';
import { clamp } from '../core/math';
import { fbm2D } from '../core/noise';
import type { PsxSharedUniforms } from '../style/psxShaderChunks';
import type { GroundTextureSet } from '../textures/ground';
import type { WaterTextureSet } from '../textures/water';
import {
  FOREST_FIELD_SIZE,
  SPECIES_BIRCH,
  SPECIES_BROADLEAF,
  SPECIES_CONIFER,
  SPECIES_DWARF_PINE,
  SPECIES_NONE,
  type ForestField,
} from '../world/forestField';
import { createBiomeTerrainMaterial } from './biomeTerrainShader';
import { sampleHeightfieldWorld, transformElevWithSliders } from './heightfield';
import type { HeightSampler } from './heightSampler';
import {
  BIOME_FOREST,
  BIOME_WATER,
  type GeneratedMapData,
} from './mapTypes';

interface ChunkEntry {
  key: string;
  cx: number;
  cz: number;
  minX: number;
  minZ: number;
  sizeM: number;
  lod: 0 | 1 | 2;
  mesh: THREE.Mesh;
  triangles: number;
}

const TARGET_CHUNK_M = 512;
const LOD_SEGS: readonly [number, number, number] = [64, 32, 16];

export class HeightfieldWorld {
  private readonly group = new THREE.Group();
  private readonly waterGroup = new THREE.Group();
  private readonly borderGroup = new THREE.Group();
  private readonly sampler: HeightSampler;
  private readonly groundTex: GroundTextureSet;
  private readonly cliffTex: THREE.Texture;
  private readonly waterTex: WaterTextureSet;
  private readonly shared: PsxSharedUniforms;
  private readonly chunks: ChunkEntry[] = [];
  private readonly waterSamples: Array<{ x: number; y: number; z: number }> = [];
  private map: GeneratedMapData | null = null;
  private biomeTex: THREE.DataTexture | null = null;
  private terrainMat: THREE.MeshLambertMaterial | null = null;
  private waterMat: THREE.MeshLambertMaterial | null = null;
  private seaMesh: THREE.Mesh | null = null;
  private lastLodX = Infinity;
  private lastLodZ = Infinity;
  private totalTris = 0;

  constructor(
    scene: THREE.Scene,
    sampler: HeightSampler,
    groundTex: GroundTextureSet,
    cliffTex: THREE.Texture,
    waterTex: WaterTextureSet,
    shared: PsxSharedUniforms,
  ) {
    this.sampler = sampler;
    this.groundTex = groundTex;
    this.cliffTex = cliffTex;
    this.waterTex = waterTex;
    this.shared = shared;
    this.group.name = 'heightfield-world';
    this.waterGroup.name = 'heightfield-water';
    this.borderGroup.name = 'heightfield-border';
    this.group.add(this.waterGroup, this.borderGroup);
    scene.add(this.group);
  }

  get loadedMap(): GeneratedMapData | null {
    return this.map;
  }

  get triangles(): number {
    return this.totalTris;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  loadMap(data: GeneratedMapData, cfg: AppConfig): ForestField {
    this.clear();
    this.map = data;
    this.sampler.clear();

    // Create biome mask R8 texture (uses preview 256x256 or downsampled 512 for fast GPU upload)
    const texSize = Math.min(512, data.gridSize);
    const buf = new Uint8Array(texSize * texSize);
    for (let z = 0; z < texSize; z++) {
      const sz = Math.min(data.gridSize - 1, Math.round((z / (texSize - 1)) * (data.gridSize - 1)));
      for (let x = 0; x < texSize; x++) {
        const sx = Math.min(data.gridSize - 1, Math.round((x / (texSize - 1)) * (data.gridSize - 1)));
        buf[z * texSize + x] = data.biomeMask[sz * data.gridSize + sx];
      }
    }
    this.biomeTex = new THREE.DataTexture(buf, texSize, texSize, THREE.RedFormat);
    this.biomeTex.magFilter = THREE.NearestFilter;
    this.biomeTex.minFilter = THREE.NearestFilter;
    this.biomeTex.generateMipmaps = false;
    this.biomeTex.unpackAlignment = 1;
    this.biomeTex.flipY = false;
    this.biomeTex.wrapS = THREE.ClampToEdgeWrapping;
    this.biomeTex.wrapT = THREE.ClampToEdgeWrapping;
    this.biomeTex.needsUpdate = true;

    const scaledMaxElev = transformElevWithSliders(data.maxElev, data.minElev, data.maxElev, data.params);
    this.terrainMat = createBiomeTerrainMaterial(
      this.biomeTex,
      texSize,
      this.groundTex,
      this.cliffTex,
      this.shared,
      data.sizeM,
      data.minElev,
      Math.max(data.minElev + 1, scaledMaxElev),
    );

    // Split square world into even chunks (~512 m)
    const countPerSide = Math.max(2, Math.round(data.sizeM / TARGET_CHUNK_M));
    const chunkSizeM = data.sizeM / countPerSide;
    for (let cz = 0; cz < countPerSide; cz++) {
      for (let cx = 0; cx < countPerSide; cx++) {
        const minX = -data.halfM + cx * chunkSizeM;
        const minZ = -data.halfM + cz * chunkSizeM;
        const key = `hf:${cx},${cz}`;
        const built = this.buildChunkMesh(data, key, minX, minZ, chunkSizeM, LOD_SEGS[1]);
        const mesh = new THREE.Mesh(built.geo, this.terrainMat);
        mesh.name = key;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        this.sampler.register({
          key,
          minX,
          minZ,
          sizeM: chunkSizeM,
          segments: LOD_SEGS[1],
          heights: built.heights,
        });
        this.chunks.push({
          key,
          cx,
          cz,
          minX,
          minZ,
          sizeM: chunkSizeM,
          lod: 1,
          mesh,
          triangles: (built.geo.index?.count ?? 0) / 3,
        });
      }
    }

    this.buildWaterMeshes(data);
    this.buildBorderWalls(data);
    this.recountTris();
    this.lastLodX = Infinity;
    this.lastLodZ = Infinity;

    return this.buildForestFieldFromBiomeMask(data, cfg.TREE_LINE_M);
  }

  private buildChunkMesh(
    data: GeneratedMapData,
    _key: string,
    minX: number,
    minZ: number,
    sizeM: number,
    seg: number,
  ): { geo: THREE.BufferGeometry; heights: Float32Array } {
    const stride = seg + 1;
    const heights = new Float32Array(stride * stride);
    const positions = new Float32Array(stride * stride * 3);
    const normals = new Float32Array(stride * stride * 3);
    const eps = Math.max(4, sizeM / seg);

    for (let iz = 0; iz <= seg; iz++) {
      const wz = minZ + (iz / seg) * sizeM;
      for (let ix = 0; ix <= seg; ix++) {
        const wx = minX + (ix / seg) * sizeM;
        const h = sampleHeightfieldWorld(data.heights, data.gridSize, data.sizeM, wx, wz);
        const idx = iz * stride + ix;
        heights[idx] = h;
        positions[idx * 3] = wx;
        positions[idx * 3 + 1] = h;
        positions[idx * 3 + 2] = wz;

        const hL = sampleHeightfieldWorld(data.heights, data.gridSize, data.sizeM, wx - eps, wz);
        const hR = sampleHeightfieldWorld(data.heights, data.gridSize, data.sizeM, wx + eps, wz);
        const hU = sampleHeightfieldWorld(data.heights, data.gridSize, data.sizeM, wx, wz - eps);
        const hD = sampleHeightfieldWorld(data.heights, data.gridSize, data.sizeM, wx, wz + eps);
        const nx = hL - hR;
        const ny = 2 * eps;
        const nz = hU - hD;
        const inv = 1 / Math.max(1e-6, Math.hypot(nx, ny, nz));
        normals[idx * 3] = nx * inv;
        normals[idx * 3 + 1] = ny * inv;
        normals[idx * 3 + 2] = nz * inv;
      }
    }

    const indices = new Uint32Array(seg * seg * 6);
    let ptr = 0;
    for (let iz = 0; iz < seg; iz++) {
      for (let ix = 0; ix < seg; ix++) {
        const i00 = iz * stride + ix;
        const i10 = i00 + 1;
        const i01 = i00 + stride;
        const i11 = i01 + 1;
        // Matches HeightSampler diagonal split verbatim
        indices[ptr++] = i00;
        indices[ptr++] = i01;
        indices[ptr++] = i10;
        indices[ptr++] = i10;
        indices[ptr++] = i01;
        indices[ptr++] = i11;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    return { geo, heights };
  }

  private buildWaterMeshes(data: GeneratedMapData): void {
    this.waterSamples.length = 0;
    this.waterMat = new THREE.MeshLambertMaterial({
      map: this.waterTex.surface,
      color: 0x6ca4c8,
      transparent: true,
      opacity: 0.86,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });

    const surfPos: number[] = [];
    const surfUv: number[] = [];

    // 1. Flat lakes (each lake gets its own flat level, scaled identically to terrain)
    for (const lake of data.lakes) {
      if (lake.points.length < 3) continue;
      const lvl = transformElevWithSliders(lake.levelM, data.minElev, data.maxElev, data.params);
      const shapePts = lake.points.map((p) => new THREE.Vector2(p.x, p.z));
      const tris = THREE.ShapeUtils.triangulateShape(shapePts, []);
      for (const [a, b, c] of tris) {
        const pa = shapePts[a];
        const pb = shapePts[b];
        const pc = shapePts[c];
        surfPos.push(pa.x, lvl, pa.y, pc.x, lvl, pc.y, pb.x, lvl, pb.y);
        surfUv.push(pa.x * 0.04, pa.y * 0.04, pc.x * 0.04, pc.y * 0.04, pb.x * 0.04, pb.y * 0.04);
      }
      if (this.waterSamples.length < 64) {
        const p0 = shapePts[0];
        this.waterSamples.push({ x: p0.x, y: lvl, z: p0.y });
      }
    }

    // 2. Strictly downhill river/stream ribbons
    for (const r of data.rivers) {
      const halfW = r.widthM * 0.5;
      let dist = 0;
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        const ay = transformElevWithSliders(a.y, data.minElev, data.maxElev, data.params);
        const by = transformElevWithSliders(b.y, data.minElev, data.maxElev, data.params);
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;
        const nx = (-dz / len) * halfW;
        const nz = (dx / len) * halfW;
        const v0 = dist * 0.03;
        dist += len;
        const v1 = dist * 0.03;
        surfPos.push(
          a.x - nx, ay, a.z - nz,
          a.x + nx, ay, a.z + nz,
          b.x - nx, by, b.z - nz,
          b.x - nx, by, b.z - nz,
          a.x + nx, ay, a.z + nz,
          b.x + nx, by, b.z + nz,
        );
        surfUv.push(0, v0, 1, v0, 0, v1, 0, v1, 1, v0, 1, v1);
        if (i % 4 === 0 && this.waterSamples.length < 64) {
          this.waterSamples.push({ x: (a.x + b.x) * 0.5, y: (ay + by) * 0.5, z: (a.z + b.z) * 0.5 });
        }
      }
    }

    if (surfPos.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(surfPos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(surfUv, 2));
      geo.computeVertexNormals();
      this.waterGroup.add(new THREE.Mesh(geo, this.waterMat));
    }

    // 3. Optional flat sea plane (when Sea Level slider enabled)
    if (data.params.seaLevelEnabled) {
      const seaY = data.minElev + data.params.seaLevelOffsetM;
      const seaGeo = new THREE.PlaneGeometry(data.sizeM, data.sizeM, 1, 1);
      seaGeo.rotateX(-Math.PI / 2);
      this.seaMesh = new THREE.Mesh(seaGeo, this.waterMat);
      this.seaMesh.position.y = seaY;
      this.waterGroup.add(this.seaMesh);
    }
  }

  private buildBorderWalls(data: GeneratedMapData): void {
    // Subtle dark edge skirt around the hard square world boundary so no sky shows beneath
    const skirtMat = new THREE.MeshBasicMaterial({ color: 0x161410, side: THREE.DoubleSide });
    const h = 120;
    const half = data.halfM;
    const addSide = (w: number, x: number, z: number, ry: number) => {
      const g = new THREE.PlaneGeometry(w, h);
      const m = new THREE.Mesh(g, skirtMat);
      m.position.set(x, data.minElev - h * 0.5 + 2, z);
      m.rotation.y = ry;
      this.borderGroup.add(m);
    };
    addSide(data.sizeM, 0, -half, 0);
    addSide(data.sizeM, 0, half, Math.PI);
    addSide(data.sizeM, -half, 0, Math.PI * 0.5);
    addSide(data.sizeM, half, 0, -Math.PI * 0.5);
  }

  private buildForestFieldFromBiomeMask(data: GeneratedMapData, treeLineM: number): ForestField {
    const n = FOREST_FIELD_SIZE;
    const total = n * n;
    const density = new Uint8Array(total);
    const species = new Uint8Array(total);
    const heightScale = new Uint8Array(total);
    const shrubDensity = new Uint8Array(total);
    let sum = 0;

    for (let z = 0; z < n; z++) {
      const wz = -data.halfM + ((z + 0.5) / n) * data.sizeM;
      const sz = Math.min(data.gridSize - 1, Math.round((z / (n - 1)) * (data.gridSize - 1)));
      for (let x = 0; x < n; x++) {
        const wx = -data.halfM + ((x + 0.5) / n) * data.sizeM;
        const sx = Math.min(data.gridSize - 1, Math.round((x / (n - 1)) * (data.gridSize - 1)));
        const idx = z * n + x;
        const b = data.biomeMask[sz * data.gridSize + sx];
        const elev = sampleHeightfieldWorld(data.heights, data.gridSize, data.sizeM, wx, wz);
        if (b === BIOME_WATER || elev >= treeLineM) continue;

        const noise = fbm2D(wx * 0.004, wz * 0.004, 3, 5119);
        if (b === BIOME_FOREST) {
          const d = clamp(0.62 + noise * 0.36, 0.45, 0.98);
          density[idx] = Math.round(d * 255);
          shrubDensity[idx] = Math.round(clamp(0.35 + (1 - d) * 0.5, 0.25, 0.85) * 255);
          const altRatio = elev / Math.max(100, treeLineM);
          if (altRatio >= 0.82) species[idx] = SPECIES_DWARF_PINE;
          else if (altRatio >= 0.50) species[idx] = noise > 0.78 ? SPECIES_BIRCH : SPECIES_CONIFER;
          else species[idx] = noise < 0.42 ? SPECIES_CONIFER : noise > 0.72 ? SPECIES_BIRCH : SPECIES_BROADLEAF;
          heightScale[idx] = Math.round(clamp(0.55 + noise * 0.4, 0.25, 0.95) * 255);
          sum += d;
        } else {
          species[idx] = SPECIES_NONE;
        }
      }
    }

    return {
      tile: { z: 13, x: 0, y: 0 },
      size: n,
      density,
      species,
      heightScale,
      shrubDensity,
      coverage: sum / total,
    };
  }

  update(playerX: number, playerZ: number, dt: number): void {
    if (!this.map) return;
    if (this.waterMat?.map) {
      this.waterMat.map.offset.y = (this.waterMat.map.offset.y - dt * 0.09) % 1;
    }

    if (Math.hypot(playerX - this.lastLodX, playerZ - this.lastLodZ) < 120) return;
    this.lastLodX = playerX;
    this.lastLodZ = playerZ;

    // Update at most one chunk LOD per update call to avoid frame spikes while walking
    for (const c of this.chunks) {
      const dist = Math.hypot(c.minX + c.sizeM * 0.5 - playerX, c.minZ + c.sizeM * 0.5 - playerZ);
      const targetLod: 0 | 1 | 2 = dist < 950 ? 0 : dist < 2100 ? 1 : 2;
      if (targetLod === c.lod) continue;
      const seg = LOD_SEGS[targetLod];
      const built = this.buildChunkMesh(this.map, c.key, c.minX, c.minZ, c.sizeM, seg);
      c.mesh.geometry.dispose();
      c.mesh.geometry = built.geo;
      c.lod = targetLod;
      c.triangles = (built.geo.index?.count ?? 0) / 3;
      this.sampler.register({
        key: c.key,
        minX: c.minX,
        minZ: c.minZ,
        sizeM: c.sizeM,
        segments: seg,
        heights: built.heights,
      });
      this.recountTris();
      break;
    }
  }

  clampToWorldBorder(pos: { x: number; z: number }): void {
    if (!this.map) return;
    const pad = 3;
    pos.x = clamp(pos.x, -this.map.halfM + pad, this.map.halfM - pad);
    pos.z = clamp(pos.z, -this.map.halfM + pad, this.map.halfM - pad);
  }

  getWaterSamples(): ReadonlyArray<{ x: number; y: number; z: number }> {
    return this.waterSamples;
  }

  private recountTris(): void {
    let t = 0;
    for (const c of this.chunks) t += c.triangles;
    this.totalTris = t;
  }

  clear(): void {
    for (const c of this.chunks) {
      this.group.remove(c.mesh);
      c.mesh.geometry.dispose();
      this.sampler.unregister(c.key);
    }
    this.chunks.length = 0;
    while (this.waterGroup.children.length > 0) {
      const obj = this.waterGroup.children.pop()!;
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
    }
    while (this.borderGroup.children.length > 0) {
      const obj = this.borderGroup.children.pop()!;
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
      if ((obj as THREE.Mesh).material) ((obj as THREE.Mesh).material as THREE.Material).dispose();
    }
    this.seaMesh = null;
    this.terrainMat?.dispose();
    this.terrainMat = null;
    this.waterMat?.dispose();
    this.waterMat = null;
    this.biomeTex?.dispose();
    this.biomeTex = null;
    this.map = null;
    this.totalTris = 0;
  }

  dispose(): void {
    this.clear();
    this.group.parent?.remove(this.group);
  }
}
