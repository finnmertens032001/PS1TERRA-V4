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
import { buildAdaptiveChunkGeometry } from './chunkLodBuilder';
import { sampleHeightfieldWorld, transformElevWithSliders } from './heightfield';
import type { HeightSampler } from './heightSampler';
import { buildLakesGeometry } from './lakeGeometry';
import { buildWaterMeshFromSdf } from './waterMeshBuilder';
import { sampleWaterSdfWorld } from './waterSdf';
import { indexWaterTiles, sampleWaterTilesWithMargin, WATER_EDGE_TUCK_M } from './waterTiles';
import { validateWater, type WaterValidationResult } from './waterValidator';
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
  targetLod: 0 | 1 | 2;
  mesh: THREE.Mesh;
  triangles: number;
}

const TARGET_CHUNK_M = 512;
const LOD_SEGS: readonly [number, number, number] = [64, 32, 16];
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
  private readonly waterSamples: Array<{ x: number; y: number; z: number }> = [];
  private waterTileMap = new Map<number, WaterTile>();
  private map: GeneratedMapData | null = null;
  private biomeTex: THREE.DataTexture | null = null;
  private bankTex: THREE.DataTexture | null = null;
  private tintTex: THREE.DataTexture | null = null;
  private terrainMat: THREE.MeshLambertMaterial | null = null;
  private waterMat: THREE.MeshLambertMaterial | null = null;
  private reedMesh: THREE.InstancedMesh | null = null;
  private violationMesh: THREE.InstancedMesh | null = null;
  private violationsVisible = false;
  private lastValidation: WaterValidationResult | null = null;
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

    // 3. Register exact final 4 m heightfield as single source of truth for player/world collision
    this.sampler.register({
      key: 'hf:world',
      minX: -data.halfM,
      minZ: -data.halfM,
      sizeM: data.sizeM,
      segments: data.gridSize - 1,
      heights: data.heights,
    });

    // 4. Split square world into even chunks (~512 m) with shoreline-preserving adaptive LOD & skirts
    const countPerSide = Math.max(2, Math.round(data.sizeM / TARGET_CHUNK_M));
    const chunkSizeM = data.sizeM / countPerSide;
    for (let cz = 0; cz < countPerSide; cz++) {
      for (let cx = 0; cx < countPerSide; cx++) {
        const minX = -data.halfM + cx * chunkSizeM;
        const minZ = -data.halfM + cz * chunkSizeM;
        const hasWater = this.chunkContainsWater(data, minX, minZ, chunkSizeM);
        const initLod: 0 | 1 | 2 = 2;
        const key = `hf:${cx},${cz}`;
        const built = this.buildChunkMesh(data, minX, minZ, chunkSizeM, LOD_SEGS[initLod]);
        const mesh = new THREE.Mesh(built.geo, this.terrainMat);
        mesh.name = key;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        this.chunks.push({
          key,
          cx,
          cz,
          minX,
          minZ,
          sizeM: chunkSizeM,
          hasWater,
          lod: initLod,
          targetLod: initLod,
          mesh,
          triangles: built.triangles,
        });
      }
    }

    this.buildWaterMeshes(data);
    this.buildReedTufts(data);
    this.buildBorderWalls(data);
    this.recountTris();
    this.lastLodX = Infinity;
    this.lastLodZ = Infinity;
    if (this.violationsVisible) {
      this.refreshViolationMarkers();
    }

    return this.buildForestFieldFromBiomeMask(data, cfg.TREE_LINE_M);
  }

  private buildChunkMesh(
    data: GeneratedMapData,
    minX: number,
    minZ: number,
    sizeM: number,
    seg: number,
  ): { geo: THREE.BufferGeometry; triangles: number } {
    const built = buildAdaptiveChunkGeometry({
      heights: data.heights,
      gridSize: data.gridSize,
      worldSizeM: data.sizeM,
      minX,
      minZ,
      chunkSizeM: sizeM,
      coarseSeg: seg,
      waterTileMeta: data.waterTileMeta,
      waterTileMap: this.waterTileMap,
      fineStepM: data.spacingM,
      skirtDepthM: 12,
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(built.positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(built.normals, 3));
    geo.setIndex(new THREE.BufferAttribute(built.indices, 1));
    return { geo, triangles: built.triangles };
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
    this.waterMat = new THREE.MeshLambertMaterial({
      map: this.waterTex.surface,
      color: 0x8db2c4,
      transparent: true,
      opacity: 0.84,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    this.waterMat.customProgramCacheKey = () => 'psx-hf-water-fresnel-v1';
    this.waterMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vHfWaterWorldPos;`,
        )
        .replace(
          '#include <project_vertex>',
          `#include <project_vertex>
          vHfWaterWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vHfWaterWorldPos;`,
        )
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
          vec3 wViewDir = normalize(cameraPosition - vHfWaterWorldPos);
          float wFresnel = pow(1.0 - max(wViewDir.y, 0.0), 3.0);
          vec3 wSkyTint = vec3(0.58, 0.70, 0.79);
          diffuseColor.rgb = mix(diffuseColor.rgb, wSkyTint, clamp(0.14 + wFresnel * 0.45, 0.0, 0.58));`,
        );
    };

    // Preferred: sparse 4 m water tiles (exact analytic river SDF, low memory, frustum-culled!)
    if (data.waterTiles && data.waterTiles.length > 0) {
      for (const tile of data.waterTiles) {
        const built = buildWaterMeshFromSdf(
          tile.sdf,
          tile.level,
          tile.gridSize,
          tile.sizeM,
          0,
          0.065,
          WATER_EDGE_TUCK_M,
          tile.minX,
          tile.minZ,
        );
        if (!built) continue;
        const mesh = new THREE.Mesh(built.geometry, this.waterMat);
        mesh.name = `water-tile:${tile.tx},${tile.tz}`;
        this.waterGroup.add(mesh);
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
        0.065,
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
          data.waterTileMeta
            ? sampleWaterTilesWithMargin(data.waterTileMeta, this.waterTileMap, wx, wz, 16)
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

    // Recompute target LODs whenever player moves > 20 m (or immediately at spawn)
    if (Math.hypot(playerX - this.lastLodX, playerZ - this.lastLodZ) >= 20) {
      this.lastLodX = playerX;
      this.lastLodZ = playerZ;
      for (const c of this.chunks) {
        const dist = Math.hypot(c.minX + c.sizeM * 0.5 - playerX, c.minZ + c.sizeM * 0.5 - playerZ);
        c.targetLod = dist < 950 ? 0 : dist < 2100 ? 1 : 2;
      }
    }

    // Upgrade ONE mismatched chunk per frame (nearest to player first) until ALL match target LOD
    let best: ChunkEntry | null = null;
    let bestDistSq = Infinity;
    for (const c of this.chunks) {
      if (c.lod === c.targetLod) continue;
      const dx = c.minX + c.sizeM * 0.5 - playerX;
      const dz = c.minZ + c.sizeM * 0.5 - playerZ;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = c;
      }
    }
    if (!best) return;

    const seg = LOD_SEGS[best.targetLod];
    const built = this.buildChunkMesh(this.map, best.minX, best.minZ, best.sizeM, seg);
    best.mesh.geometry.dispose();
    best.mesh.geometry = built.geo;
    best.lod = best.targetLod;
    best.triangles = built.triangles;
    this.recountTris();
  }

  /** Runs automated water validation against exact final 4 m heights & active water tiles. */
  validateCurrentWater(): WaterValidationResult {
    const empty: WaterValidationResult = {
      violations: [],
      counts: { total: 0, floatingEdge: 0, shallowBed: 0, uphill: 0 },
    };
    if (!this.map) {
      this.lastValidation = empty;
      return empty;
    }
    const d = this.map;
    const terrainAt = (wx: number, wz: number) =>
      this.sampler.heightAt(wx, wz) ?? sampleHeightfieldWorld(d.heights, d.gridSize, d.sizeM, wx, wz);
    const fallback =
      d.waterSdf && d.waterSdfLevel && d.waterSdfSize >= 8
        ? { sdf: d.waterSdf, level: d.waterSdfLevel, size: d.waterSdfSize, sizeM: d.sizeM }
        : undefined;
    const res = validateWater(d.rivers, terrainAt, d.waterTiles, fallback, {
      isoBiasM: d.waterTiles && d.waterTiles.length > 0 ? WATER_EDGE_TUCK_M : Math.max(0.8, (d.sizeM / Math.max(1, d.waterSdfSize)) * 0.2),
    });
    this.lastValidation = res;
    return res;
  }

  private refreshViolationMarkers(): WaterValidationResult {
    if (this.violationMesh) {
      this.group.remove(this.violationMesh);
      this.violationMesh.geometry.dispose();
      (this.violationMesh.material as THREE.Material).dispose();
      this.violationMesh = null;
    }
    const res = this.validateCurrentWater();
    if (!this.violationsVisible || res.violations.length === 0) return res;

    const markerGeo = new THREE.OctahedronGeometry(1.1, 0);
    markerGeo.scale(0.8, 2.2, 0.8);
    const markerMat = new THREE.MeshBasicMaterial({
      color: 0xff1e1e,
      depthTest: false,
      transparent: true,
      opacity: 0.92,
    });
    const inst = new THREE.InstancedMesh(markerGeo, markerMat, res.violations.length);
    inst.renderOrder = 99;
    inst.name = 'water-violation-markers';
    const dummy = new THREE.Object3D();
    for (let i = 0; i < res.violations.length; i++) {
      const v = res.violations[i];
      dummy.position.set(v.x, v.y + 1.5, v.z);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    this.violationMesh = inst;
    this.group.add(inst);
    return res;
  }

  setViolationMarkersVisible(visible: boolean): WaterValidationResult {
    this.violationsVisible = visible;
    return this.refreshViolationMarkers();
  }

  getLastValidation(): WaterValidationResult | null {
    return this.lastValidation;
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
    // Strictly use 4 m water tiles whenever available (never fall back to coarse 320 grid)
    if (d.waterTileMeta) {
      const sd = sampleWaterTilesWithMargin(d.waterTileMeta, this.waterTileMap, wx, wz, 18);
      const gx = clamp(Math.round(((wx + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
      const gz = clamp(Math.round(((wz + d.halfM) / d.sizeM) * (d.gridSize - 1)), 0, d.gridSize - 1);
      if (d.bankWeight[gz * d.gridSize + gx] > 105) return Math.min(sd, -1);
      return sd;
    }
    if (d.waterSdf && d.waterSdfSize >= 8) {
      const sd = sampleWaterSdfWorld(d.waterSdf, d.waterSdfSize, d.sizeM, wx, wz);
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
    }
    this.chunks.length = 0;
    this.sampler.unregister('hf:world');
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
    if (this.violationMesh) {
      this.group.remove(this.violationMesh);
      this.violationMesh.geometry.dispose();
      (this.violationMesh.material as THREE.Material).dispose();
      this.violationMesh = null;
    }
    this.lastValidation = null;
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
