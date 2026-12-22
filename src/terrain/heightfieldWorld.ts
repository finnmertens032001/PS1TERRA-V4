/**
 * Bounded heightfield world renderer built from the exact same GeneratedMapData
 * as the Map Generator 3D preview (ZERO OSM):
 * - Chunks the square (up to 7x7 km) with 3 LOD levels & physics-matched HeightSampler
 * - Uploads R8 biome mask, RG bank/beach blend map, and blurred RGB regional tint template
 * - Renders exact shared smooth vector river ribbons (per-vertex width & downhill water level)
 * - Renders optional flat sea plane and lightweight instanced shoreline reed tufts
 * - Supplies biome-mask-derived ForestField directly to VegetationSystem
 * - Hard border clamping helper for player movement
 */

import * as THREE from 'three';
import type { AppConfig } from '../config';
import { clamp } from '../core/math';
import { fbm2D, hash2D } from '../core/noise';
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
import { buildLakesGeometry } from './lakeGeometry';
import { buildWaterMeshFromSdf } from './waterMeshBuilder';
import { sampleWaterSdfWorld } from './waterSdf';
import { indexWaterTiles, sampleWaterTilesWorld } from './waterTiles';
import {
  BANK_REEDS,
  BIOME_FOREST,
  BIOME_WATER,
  type GeneratedMapData,
  type WaterTile,
} from './mapTypes';

interface ChunkEntry {
  key: string;
  cx: number;
  cz: number;
  minX: number;
  minZ: number;
  sizeM: number;
  hasWater: boolean;
  lod: 0 | 1 | 2;
  mesh: THREE.Mesh;
  triangles: number;
}

interface WaterTileMeshEntry {
  centerX: number;
  centerZ: number;
  mesh: THREE.Mesh;
}

const TARGET_CHUNK_M = 512;
const LOD_SEGS_DRY: readonly [number, number, number] = [64, 32, 16];
const LOD_SEGS_WET: readonly [number, number, number] = [128, 64, 16]; // 4 m vertex spacing at LOD 0!
const WATER_LOD_LIFT: readonly [number, number, number] = [0.0, 0.55, 1.35];
const MAX_REED_TUFTS = 1600;

export class HeightfieldWorld {
  private readonly group = new THREE.Group();
  private readonly waterGroup = new THREE.Group();
  private readonly reedGroup = new THREE.Group();
  private readonly borderGroup = new THREE.Group();
  private readonly sampler: HeightSampler;
  private readonly groundTex: GroundTextureSet;
  private readonly cliffTex: THREE.Texture;
  private readonly waterTex: WaterTextureSet;
  private readonly shared: PsxSharedUniforms;
  private readonly chunks: ChunkEntry[] = [];
  private readonly waterTileMeshes: WaterTileMeshEntry[] = [];
  private readonly waterSamples: Array<{ x: number; y: number; z: number }> = [];
  private waterTileMap = new Map<number, WaterTile>();
  private map: GeneratedMapData | null = null;
  private biomeTex: THREE.DataTexture | null = null;
  private bankTex: THREE.DataTexture | null = null;
  private tintTex: THREE.DataTexture | null = null;
  private terrainMat: THREE.MeshLambertMaterial | null = null;
  private waterMat: THREE.MeshLambertMaterial | null = null;
  private reedMesh: THREE.InstancedMesh | null = null;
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
    this.reedGroup.name = 'heightfield-reeds';
    this.borderGroup.name = 'heightfield-border';
    this.group.add(this.waterGroup, this.reedGroup, this.borderGroup);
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
    if (data.waterTileMeta && data.waterTiles && data.waterTiles.length > 0) {
      this.waterTileMap = indexWaterTiles(data.waterTileMeta, data.waterTiles);
    } else {
      this.waterTileMap.clear();
    }

    // 1. Biome mask R8 texture + Bank/Beach RG texture (downsampled to <= 512 for fast upload)
    const texSize = Math.min(512, data.gridSize);
    const biomeBuf = new Uint8Array(texSize * texSize);
    const bankBuf = new Uint8Array(texSize * texSize * 2);
    for (let z = 0; z < texSize; z++) {
      const sz = Math.min(data.gridSize - 1, Math.round((z / (texSize - 1)) * (data.gridSize - 1)));
      for (let x = 0; x < texSize; x++) {
        const sx = Math.min(data.gridSize - 1, Math.round((x / (texSize - 1)) * (data.gridSize - 1)));
        const srcIdx = sz * data.gridSize + sx;
        const dstIdx = z * texSize + x;
        biomeBuf[dstIdx] = data.biomeMask[srcIdx];
        bankBuf[dstIdx * 2] = data.bankMask[srcIdx];
        bankBuf[dstIdx * 2 + 1] = data.bankWeight[srcIdx];
      }
    }

    this.biomeTex = new THREE.DataTexture(biomeBuf, texSize, texSize, THREE.RedFormat);
    this.biomeTex.magFilter = THREE.NearestFilter;
    this.biomeTex.minFilter = THREE.NearestFilter;
    this.biomeTex.generateMipmaps = false;
    this.biomeTex.unpackAlignment = 1;
    this.biomeTex.flipY = false;
    this.biomeTex.wrapS = THREE.ClampToEdgeWrapping;
    this.biomeTex.wrapT = THREE.ClampToEdgeWrapping;
    this.biomeTex.needsUpdate = true;

    this.bankTex = new THREE.DataTexture(bankBuf, texSize, texSize, THREE.RGFormat);
    this.bankTex.magFilter = THREE.NearestFilter;
    this.bankTex.minFilter = THREE.NearestFilter;
    this.bankTex.generateMipmaps = false;
    this.bankTex.unpackAlignment = 1;
    this.bankTex.flipY = false;
    this.bankTex.wrapS = THREE.ClampToEdgeWrapping;
    this.bankTex.wrapT = THREE.ClampToEdgeWrapping;
    this.bankTex.needsUpdate = true;

    // 2. Blurred natural RGB colour template texture (padded RGBA for universal WebGL2 compatibility)
    const tSize = data.colorTintSize;
    const tintRgba = new Uint8Array(tSize * tSize * 4);
    for (let i = 0; i < tSize * tSize; i++) {
      tintRgba[i * 4] = data.colorTintRgb[i * 3];
      tintRgba[i * 4 + 1] = data.colorTintRgb[i * 3 + 1];
      tintRgba[i * 4 + 2] = data.colorTintRgb[i * 3 + 2];
      tintRgba[i * 4 + 3] = 255;
    }
    this.tintTex = new THREE.DataTexture(tintRgba, tSize, tSize, THREE.RGBAFormat);
    this.tintTex.magFilter = THREE.LinearFilter;
    this.tintTex.minFilter = THREE.LinearFilter;
    this.tintTex.generateMipmaps = false;
    this.tintTex.unpackAlignment = 1;
    this.tintTex.flipY = false;
    this.tintTex.wrapS = THREE.ClampToEdgeWrapping;
    this.tintTex.wrapT = THREE.ClampToEdgeWrapping;
    this.tintTex.needsUpdate = true;

    const scaledMaxElev = transformElevWithSliders(data.maxElev, data.minElev, data.maxElev, data.params);
    this.terrainMat = createBiomeTerrainMaterial(
      this.biomeTex,
      texSize,
      this.bankTex,
      this.tintTex,
      this.groundTex,
      this.cliffTex,
      this.shared,
      data.sizeM,
      data.minElev,
      Math.max(data.minElev + 1, scaledMaxElev),
    );

    // 3. Split square world into even chunks (~512 m), marking chunks that contain water
    const countPerSide = Math.max(2, Math.round(data.sizeM / TARGET_CHUNK_M));
    const chunkSizeM = data.sizeM / countPerSide;
    for (let cz = 0; cz < countPerSide; cz++) {
      for (let cx = 0; cx < countPerSide; cx++) {
        const minX = -data.halfM + cx * chunkSizeM;
        const minZ = -data.halfM + cz * chunkSizeM;
        const hasWater = this.chunkContainsWater(data, minX, minZ, chunkSizeM);
        const initSeg = hasWater ? LOD_SEGS_WET[1] : LOD_SEGS_DRY[1];
        const key = `hf:${cx},${cz}`;
        const built = this.buildChunkMesh(data, minX, minZ, chunkSizeM, initSeg);
        const mesh = new THREE.Mesh(built.geo, this.terrainMat);
        mesh.name = key;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        this.sampler.register({
          key,
          minX,
          minZ,
          sizeM: chunkSizeM,
          segments: initSeg,
          heights: built.heights,
        });
        this.chunks.push({
          key,
          cx,
          cz,
          minX,
          minZ,
          sizeM: chunkSizeM,
          hasWater,
          lod: 1,
          mesh,
          triangles: (built.geo.index?.count ?? 0) / 3,
        });
      }
    }

    this.buildWaterMeshes(data);
    this.buildReedTufts(data);
    this.buildBorderWalls(data);
    this.updateWaterTileLifts();
    this.recountTris();
    this.lastLodX = Infinity;
    this.lastLodZ = Infinity;

    return this.buildForestFieldFromBiomeMask(data, cfg.TREE_LINE_M);
  }

  private buildChunkMesh(
    data: GeneratedMapData,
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

  private chunkContainsWater(data: GeneratedMapData, minX: number, minZ: number, sizeM: number): boolean {
    const maxX = minX + sizeM;
    const maxZ = minZ + sizeM;
    if (data.waterTiles && data.waterTiles.length > 0) {
      for (const t of data.waterTiles) {
        if (t.minX + t.sizeM >= minX && t.minX <= maxX && t.minZ + t.sizeM >= minZ && t.minZ <= maxZ) {
          return true;
        }
      }
      return false;
    }
    if (data.waterSdf && data.waterSdfSize >= 8) {
      const n = data.waterSdfSize;
      const ix0 = clamp(Math.floor(((minX + data.halfM) / data.sizeM) * (n - 1)), 0, n - 1);
      const ix1 = clamp(Math.ceil(((maxX + data.halfM) / data.sizeM) * (n - 1)), 0, n - 1);
      const iz0 = clamp(Math.floor(((minZ + data.halfM) / data.sizeM) * (n - 1)), 0, n - 1);
      const iz1 = clamp(Math.ceil(((maxZ + data.halfM) / data.sizeM) * (n - 1)), 0, n - 1);
      for (let iz = iz0; iz <= iz1; iz++) {
        const row = iz * n;
        for (let ix = ix0; ix <= ix1; ix++) {
          if (data.waterSdf[row + ix] <= 4) return true;
        }
      }
    }
    return false;
  }

  private buildWaterMeshes(data: GeneratedMapData): void {
    this.waterSamples.length = 0;
    this.waterTileMeshes.length = 0;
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

    // Preferred: sparse 4 m water tiles (exact analytic river SDF, low memory, frustum-culled!)
    if (data.waterTiles && data.waterTiles.length > 0) {
      for (const tile of data.waterTiles) {
        const built = buildWaterMeshFromSdf(
          tile.sdf,
          tile.level,
          tile.gridSize,
          tile.sizeM,
          0,
          0.018,
          0.35,
          tile.minX,
          tile.minZ,
        );
        if (!built) continue;
        const mesh = new THREE.Mesh(built.geometry, this.waterMat);
        mesh.name = `water-tile:${tile.tx},${tile.tz}`;
        this.waterGroup.add(mesh);
        this.waterTileMeshes.push({
          centerX: tile.minX + tile.sizeM * 0.5,
          centerZ: tile.minZ + tile.sizeM * 0.5,
          mesh,
        });
        for (const s of built.samples) {
          if (this.waterSamples.length < 96) this.waterSamples.push(s);
        }
      }
      return;
    }

    // Fallback: single dense unified SDF water surface mesh (older saved maps)
    if (data.waterSdf && data.waterSdfLevel && data.waterSdfSize >= 8) {
      const built = buildWaterMeshFromSdf(
        data.waterSdf,
        data.waterSdfLevel,
        data.waterSdfSize,
        data.sizeM,
        0,
        0.018,
        Math.max(0.8, (data.sizeM / data.waterSdfSize) * 0.2),
      );
      if (built) {
        this.waterGroup.add(new THREE.Mesh(built.geometry, this.waterMat));
        for (const s of built.samples) {
          if (this.waterSamples.length < 96) this.waterSamples.push(s);
        }
      }
      return;
    }

    // Legacy fallback for older v2/v3 saved maps lacking stored SDF arrays
    const builtLakes = buildLakesGeometry(data.lakes ?? [], data.sizeM, 0);
    if (builtLakes) {
      this.waterGroup.add(new THREE.Mesh(builtLakes.geometry, this.waterMat));
      for (const s of builtLakes.samples) {
        if (this.waterSamples.length < 96) this.waterSamples.push(s);
      }
    }
    if (data.params.seaLevelEnabled) {
      const seaY = data.minElev + data.params.seaLevelOffsetM;
      const seaGeo = new THREE.PlaneGeometry(data.sizeM, data.sizeM, 1, 1);
      seaGeo.rotateX(-Math.PI / 2);
      this.seaMesh = new THREE.Mesh(seaGeo, this.waterMat);
      this.seaMesh.position.y = seaY;
      this.waterGroup.add(this.seaMesh);
    }
  }

  private buildReedTufts(data: GeneratedMapData): void {
    // Scatter lightweight low-poly reed tufts along calm shallow BANK_REEDS cells
    const candidates: Array<{ x: number; y: number; z: number; s: number; r: number }> = [];
    const step = Math.max(2, Math.floor(data.gridSize / 160));
    const half = data.halfM;

    for (let iz = 1; iz < data.gridSize - 1; iz += step) {
      const wz = -half + (iz / (data.gridSize - 1)) * data.sizeM;
      const row = iz * data.gridSize;
      for (let ix = 1; ix < data.gridSize - 1; ix += step) {
        const idx = row + ix;
        if (data.bankMask[idx] !== BANK_REEDS || data.bankWeight[idx] < 140) continue;
        const n = hash2D(ix, iz, 9137);
        if (n < 0.35) continue;
        const wx = -half + (ix / (data.gridSize - 1)) * data.sizeM + (n - 0.5) * 4;
        const y = data.heights[idx];
        candidates.push({
          x: wx,
          y,
          z: wz + (hash2D(ix + 7, iz + 3, 9151) - 0.5) * 4,
          s: 0.75 + hash2D(ix, iz + 11, 9161) * 0.85,
          r: hash2D(ix + 5, iz, 9173) * Math.PI * 2,
        });
        if (candidates.length >= MAX_REED_TUFTS) break;
      }
      if (candidates.length >= MAX_REED_TUFTS) break;
    }

    if (candidates.length === 0) return;

    // Two crossed thin vertical blades per tuft (12 tris total -> super fast PS1 silhouette)
    const bladeGeo = new THREE.PlaneGeometry(0.9, 1.5, 1, 1);
    bladeGeo.translate(0, 0.72, 0);
    const bladeMat = new THREE.MeshLambertMaterial({
      color: 0x7a8a44,
      side: THREE.DoubleSide,
    });
    this.reedMesh = new THREE.InstancedMesh(bladeGeo, bladeMat, candidates.length * 2);
    const dummy = new THREE.Object3D();
    let ptr = 0;
    for (const c of candidates) {
      dummy.position.set(c.x, c.y, c.z);
      dummy.scale.set(c.s, c.s, c.s);
      dummy.rotation.set(0, c.r, 0);
      dummy.updateMatrix();
      this.reedMesh.setMatrixAt(ptr++, dummy.matrix);
      dummy.rotation.set(0, c.r + Math.PI * 0.5, 0);
      dummy.updateMatrix();
      this.reedMesh.setMatrixAt(ptr++, dummy.matrix);
    }
    this.reedMesh.instanceMatrix.needsUpdate = true;
    this.reedGroup.add(this.reedMesh);
  }

  private buildBorderWalls(data: GeneratedMapData): void {
    const skirtMat = new THREE.MeshBasicMaterial({ color: 0x161410, side: THREE.DoubleSide });
    const h = 140;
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
        const wSurf = data.activeWaterSurface[sz * data.gridSize + sx];
        const elev = sampleHeightfieldWorld(data.heights, data.gridSize, data.sizeM, wx, wz);
        const sdfD =
          data.waterTileMeta && this.waterTileMap.size > 0
            ? sampleWaterTilesWorld(data.waterTileMeta, this.waterTileMap, wx, wz)
            : data.waterSdf && data.waterSdfSize >= 8
              ? sampleWaterSdfWorld(data.waterSdf, data.waterSdfSize, data.sizeM, wx, wz)
              : Infinity;
        // Never spawn forest cells inside water, on beaches, or within canopy overhang margin
        if (
          b === BIOME_WATER ||
          !Number.isNaN(wSurf) ||
          sdfD < 10 ||
          data.bankWeight[sz * data.gridSize + sx] > 90 ||
          elev >= treeLineM
        ) {
          continue;
        }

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
      this.waterMat.map.offset.y = (this.waterMat.map.offset.y - dt * 0.12) % 1;
    }

    if (Math.hypot(playerX - this.lastLodX, playerZ - this.lastLodZ) < 120) return;
    this.lastLodX = playerX;
    this.lastLodZ = playerZ;

    // Update at most one chunk LOD per update call to avoid frame spikes while walking
    for (const c of this.chunks) {
      const dist = Math.hypot(c.minX + c.sizeM * 0.5 - playerX, c.minZ + c.sizeM * 0.5 - playerZ);
      const targetLod: 0 | 1 | 2 = dist < 950 ? 0 : dist < 2100 ? 1 : 2;
      if (targetLod === c.lod) continue;
      const seg = c.hasWater ? LOD_SEGS_WET[targetLod] : LOD_SEGS_DRY[targetLod];
      const built = this.buildChunkMesh(this.map, c.minX, c.minZ, c.sizeM, seg);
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
      this.updateWaterTileLifts();
      this.recountTris();
      break;
    }
  }

  /** Lifts distant water tile meshes slightly when overlapping low-LOD terrain spans narrow creeks. */
  private updateWaterTileLifts(): void {
    if (this.waterTileMeshes.length === 0 || this.chunks.length === 0) return;
    for (const wt of this.waterTileMeshes) {
      let chunkLod: 0 | 1 | 2 = 2;
      for (const c of this.chunks) {
        if (
          wt.centerX >= c.minX && wt.centerX <= c.minX + c.sizeM &&
          wt.centerZ >= c.minZ && wt.centerZ <= c.minZ + c.sizeM
        ) {
          chunkLod = c.lod;
          break;
        }
      }
      wt.mesh.position.y = WATER_LOD_LIFT[chunkLod];
    }
  }

  clampToWorldBorder(pos: { x: number; z: number }): void {
    if (!this.map) return;
    const pad = 3;
    pos.x = clamp(pos.x, -this.map.halfM + pad, this.map.halfM - pad);
    pos.z = clamp(pos.z, -this.map.halfM + pad, this.map.halfM - pad);
  }

  /** Returns signed distance in metres to nearest water (<0 inside, >0 on land). */
  getWaterSignedDistance(wx: number, wz: number): number {
    if (!this.map) return Infinity;
    const d = this.map;
    if (d.waterTileMeta && this.waterTileMap.size > 0) {
      const sd = sampleWaterTilesWorld(d.waterTileMeta, this.waterTileMap, wx, wz);
      const gx = clamp(Math.round(((wx + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
      const gz = clamp(Math.round(((wz + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
      if (d.bankWeight[gz * d.gridSize + gx] > 105) return Math.min(sd, -1);
      return sd;
    }
    if (d.waterSdf && d.waterSdfSize >= 8) {
      const sd = sampleWaterSdfWorld(d.waterSdf, d.waterSdfSize, d.sizeM, wx, wz);
      // Treat strong bank/beach zones as non-vegetated too
      const gx = clamp(Math.round(((wx + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
      const gz = clamp(Math.round(((wz + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
      if (d.bankWeight[gz * d.gridSize + gx] > 105) return Math.min(sd, -1);
      return sd;
    }
    const gx = clamp(Math.round(((wx + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
    const gz = clamp(Math.round(((wz + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
    const idx = gz * d.gridSize + gx;
    return !Number.isNaN(d.activeWaterSurface[idx]) || d.bankWeight[idx] > 105 ? -10 : Infinity;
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
    this.waterTileMeshes.length = 0;
    this.waterTileMap.clear();
    while (this.waterGroup.children.length > 0) {
      const obj = this.waterGroup.children.pop()!;
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
    }
    if (this.reedMesh) {
      this.reedGroup.remove(this.reedMesh);
      this.reedMesh.geometry.dispose();
      (this.reedMesh.material as THREE.Material).dispose();
      this.reedMesh = null;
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
    this.bankTex?.dispose();
    this.bankTex = null;
    this.tintTex?.dispose();
    this.tintTex = null;
    this.map = null;
    this.totalTris = 0;
  }

  dispose(): void {
    this.clear();
    this.group.parent?.remove(this.group);
  }
}
