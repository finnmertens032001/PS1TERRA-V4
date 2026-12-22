/**
 * Distance-based 3-band PSX VegetationSystem:
 * - Pure ForestField (128x128 per chunk) drives NEAR, MID, and terrain shader FAR bands
 * - NEAR (0..FOREST_NEAR_RADIUS_M): individual crossed-card trees, 4-sided trunks, and undergrowth
 * - MID (near..FOREST_MID_RADIUS_M): crossed-card multi-tree clump billboards (no trunks)
 * - Cross-fade via 4x4 Bayer screen-door dithering (zero popping)
 * - Pooled InstancedMeshes (~10 draw calls total), incremental cell build (<= 2.2ms/frame),
 *   per-cell frustum culling, nearest-trunk collision & undergrowth queries, and sparse blob casters
 */

import * as THREE from 'three';
import type { AppConfig } from '../config';
import { clamp } from '../core/math';
import { hash2D } from '../core/noise';
import type { HeightSampler } from '../terrain/heightSampler';
import type { FoliageTextureSet } from '../textures/foliage';
import type { BlobCaster } from './blobShadows';
import {
  generateCellInstances,
  sampleForestFieldUV,
  SPECIES_AUTUMN_BROADLEAF,
  SPECIES_BIRCH,
  SPECIES_BROADLEAF,
  SPECIES_CONIFER,
  SPECIES_DEAD_TREE,
  SPECIES_DWARF_PINE,
  SPECIES_NONE,
  SPECIES_PINE,
  SPECIES_WILLOW,
  type ForestField,
  type ForestSample,
} from './forestField';
import { FOREST_TYPE_REDWOOD_BASIN, FOREST_TYPE_SUNNY_GLADE } from './biomeEcology';
import {
  computeRedwoodNormDist,
  MAX_ACTIVE_REDWOOD_BASINS,
  type RedwoodBasinSite,
} from './redwoodBasin';
import {
  computeGladeNormDist,
  MAX_ACTIVE_GLADES,
  type SunnyGladeSite,
} from './sunnyGlade';
import type { WeatherState } from './weather';

export interface TrunkCollider {
  x: number;
  z: number;
  radius: number;
}

export interface VegetationCounts {
  nearTrees: number;
  midClumps: number;
  undergrowth: number;
}

const NEAR_CELL_M = 64;
const MID_CELL_M = 128;
const _slopeNorm = { x: 0, y: 1, z: 0 };

/**
 * Returns false if terrain at (wx, wz) is too steep for trees/shrubs or sits right on a sheer cliff lip.
 * Matches biomeTerrainShader cliff onset (slope = 1 - ny >= 0.18 => ny <= 0.82) with a clean margin.
 */
export function shouldPlaceOnTerrainSlope(
  sampler: HeightSampler,
  wx: number,
  wz: number,
  centerH: number,
  isUndergrowth: boolean,
  groundKind?: string,
): boolean {
  if (!sampler.normalAt(wx, wz, _slopeNorm)) return true;

  if (isUndergrowth) {
    const minNy = groundKind === 'fallenLog' ? 0.89 : 0.845;
    return _slopeNorm.y >= minNy;
  }

  // Full trees & mid clumps must stay off cracked cliff rock faces (<= ~31.2 deg)
  if (_slopeNorm.y < 0.855) return false;

  // Immediate root-zone cliff-lip guard (~32.6 deg max drop over 2.0 m)
  const lipR = 2.0;
  const maxDropM = 1.28;
  const hW = sampler.heightAt(wx - lipR, wz);
  if (hW !== null && Math.abs(centerH - hW) > maxDropM) return false;
  const hE = sampler.heightAt(wx + lipR, wz);
  if (hE !== null && Math.abs(centerH - hE) > maxDropM) return false;
  const hN = sampler.heightAt(wx, wz - lipR);
  if (hN !== null && Math.abs(centerH - hN) > maxDropM) return false;
  const hS = sampler.heightAt(wx, wz + lipR);
  if (hS !== null && Math.abs(centerH - hS) > maxDropM) return false;

  return true;
}

interface FieldBounds {
  minX: number;
  minZ: number;
  sizeM: number;
  field: ForestField;
}

interface PooledBucket {
  mesh: THREE.InstancedMesh;
  capacity: number;
  used: number;
}

interface CachedCell {
  key: string;
  cellX: number;
  cellZ: number;
  band: 'near' | 'mid';
  cx: number;
  cy: number;
  cz: number;
  radius: number;
  // Packed 4x4 matrices per bucket
  conifers: Float32Array;
  broads: Float32Array;
  birches: Float32Array;
  dwarves: Float32Array;
  pines: Float32Array;
  willows: Float32Array;
  autumns: Float32Array;
  deadTrees: Float32Array;
  trunks: Float32Array;
  fallenLogs: Float32Array;
  bushes: Float32Array;
  ferns: Float32Array;
  grass: Float32Array;
  tallGrass: Float32Array;
  wildflowers: Float32Array;
  mushrooms: Float32Array;
  coniferClumps: Float32Array;
  broadClumps: Float32Array;
  mixedClumps: Float32Array;
  trunksColl: TrunkCollider[];
  casters: BlobCaster[];
  treeCount: number;
  clumpCount: number;
  undergrowthCount: number;
  stale?: boolean;
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function forestDensityOrSpeciesEqual(a: ForestField, b: ForestField): boolean {
  if (a === b) return true;
  if (a.size !== b.size || a.coverage !== b.coverage) return false;
  return arraysEqual(a.density, b.density) && arraysEqual(a.species, b.species);
}

interface BandUniforms {
  uWindTime: THREE.IUniform<number>;
  uWindDir: THREE.IUniform<THREE.Vector2>;
  uWindStrength: THREE.IUniform<number>;
  uCameraPos: THREE.IUniform<THREE.Vector3>;
  uNearRadius: THREE.IUniform<number>;
  uMidRadius: THREE.IUniform<number>;
  uGladeGolden: THREE.IUniform<number>;
  uGladeCount: THREE.IUniform<number>;
  uGladeCenters: THREE.IUniform<THREE.Vector4[]>;
}

function buildUnitCrossedCardGeometry(): THREE.BufferGeometry {
  // Base sits at y = 0, top at y = 1, width 1 centered on x/z = 0
  const hw = 0.5;
  const positions = new Float32Array([
    -hw, 0, 0, hw, 0, 0, -hw, 1, 0,
    hw, 0, 0, hw, 1, 0, -hw, 1, 0,
    0, 0, -hw, 0, 0, hw, 0, 1, -hw,
    0, 0, hw, 0, 1, hw, 0, 1, -hw,
  ]);
  const uvs = new Float32Array([
    0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1,
    0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1,
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return geo;
}

const BAYER_GLSL = `
float bayer4Threshold(vec2 fragCoord) {
  int x = int(mod(fragCoord.x, 4.0));
  int y = int(mod(fragCoord.y, 4.0));
  int idx = x + y * 4;
  if (idx == 0) return 0.0 / 16.0;
  if (idx == 1) return 8.0 / 16.0;
  if (idx == 2) return 2.0 / 16.0;
  if (idx == 3) return 10.0 / 16.0;
  if (idx == 4) return 12.0 / 16.0;
  if (idx == 5) return 4.0 / 16.0;
  if (idx == 6) return 14.0 / 16.0;
  if (idx == 7) return 6.0 / 16.0;
  if (idx == 8) return 3.0 / 16.0;
  if (idx == 9) return 11.0 / 16.0;
  if (idx == 10) return 1.0 / 16.0;
  if (idx == 11) return 9.0 / 16.0;
  if (idx == 12) return 15.0 / 16.0;
  if (idx == 13) return 7.0 / 16.0;
  if (idx == 14) return 13.0 / 16.0;
  return 5.0 / 16.0;
}
`;

function makeFoliageBandMaterial(
  map: THREE.Texture,
  u: BandUniforms,
  swayAmp: number,
  fadeMode: 'near' | 'shrub' | 'mid' | 'trunk',
): THREE.MeshLambertMaterial {
  const isTrunk = fadeMode === 'trunk';
  const mat = new THREE.MeshLambertMaterial({
    map,
    color: 0xffffff,
    alphaTest: isTrunk ? 0.0 : 0.48,
    side: isTrunk ? THREE.FrontSide : THREE.DoubleSide,
  });
  mat.customProgramCacheKey = () => `psx-veg-${fadeMode}-${swayAmp.toFixed(2)}`;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = u.uWindTime;
    shader.uniforms.uWindDir = u.uWindDir;
    shader.uniforms.uWindStrength = u.uWindStrength;
    shader.uniforms.uCameraPos = u.uCameraPos;
    shader.uniforms.uNearRadius = u.uNearRadius;
    shader.uniforms.uMidRadius = u.uMidRadius;
    shader.uniforms.uGladeGolden = u.uGladeGolden;
    shader.uniforms.uGladeCount = u.uGladeCount;
    shader.uniforms.uGladeCenters = u.uGladeCenters;
    shader.uniforms.uSwayAmp = { value: swayAmp };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWindTime;
        uniform vec2 uWindDir;
        uniform float uWindStrength;
        uniform float uSwayAmp;
        varying vec3 vVegWorldPos;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        ${
          swayAmp > 0
            ? `
          float weight = clamp(uv.y, 0.0, 1.0);
          float phase = 0.0;
          #ifdef USE_INSTANCING
            phase = instanceMatrix[3].x * 0.11 + instanceMatrix[3].z * 0.15;
          #endif
          float gust = sin(uWindTime * 1.9 + phase) * 0.65 + sin(uWindTime * 3.8 + phase * 1.7) * 0.35;
          float sway = gust * weight * weight * uSwayAmp * uWindStrength;
          transformed.x += uWindDir.x * sway;
          transformed.z += uWindDir.y * sway;
        `
            : ''
        }`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        vec4 wPos4 = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          wPos4 = instanceMatrix * wPos4;
        #endif
        vVegWorldPos = (modelMatrix * wPos4).xyz;`,
      );

    const fadeSnippet =
      fadeMode === 'near' || fadeMode === 'trunk'
        ? `
          float camD = length(vVegWorldPos.xz - uCameraPos.xz);
          float fadeVis = 1.0 - smoothstep(uNearRadius * 0.78, uNearRadius * 1.04, camD);
          if (fadeVis <= bayer4Threshold(gl_FragCoord.xy) + 0.02) discard;
        `
        : fadeMode === 'shrub'
          ? `
          float camD = length(vVegWorldPos.xz - uCameraPos.xz);
          float fadeVis = 1.0 - smoothstep(uNearRadius * 0.48, uNearRadius * 0.74, camD);
          if (fadeVis <= bayer4Threshold(gl_FragCoord.xy) + 0.02) discard;
        `
          : `
          float camD = length(vVegWorldPos.xz - uCameraPos.xz);
          float visIn = smoothstep(uNearRadius * 0.70, uNearRadius * 0.98, camD);
          float visOut = 1.0 - smoothstep(uMidRadius * 0.80, uMidRadius * 1.04, camD);
          float fadeVis = visIn * visOut;
          if (fadeVis <= bayer4Threshold(gl_FragCoord.xy) + 0.02) discard;
        `;

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uCameraPos;
        uniform float uNearRadius;
        uniform float uMidRadius;
        uniform float uGladeGolden;
        uniform float uGladeCount;
        uniform vec4 uGladeCenters[${MAX_ACTIVE_GLADES}];
        varying vec3 vVegWorldPos;
        ${BAYER_GLSL}`,
      )
      .replace(
        '#include <alphatest_fragment>',
        `#include <alphatest_fragment>
        ${fadeSnippet}
        if (uGladeGolden > 0.005 && uGladeCount > 0.5) {
          float gWeight = 0.0;
          for (int gi = 0; gi < ${MAX_ACTIVE_GLADES}; gi++) {
            vec4 g = uGladeCenters[gi];
            if (g.w < 0.5) continue;
            float d = length(vVegWorldPos.xz - g.xy) / max(12.0, g.z * 1.25);
            float w = 1.0 - smoothstep(0.65, 1.48, d);
            gWeight = max(gWeight, w);
          }
          if (gWeight > 0.01) {
            float gm = gWeight * uGladeGolden;
            diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.36, 1.26, 0.78) + vec3(0.08, 0.07, 0.015), gm * ${isTrunk ? '0.45' : '0.72'});
          }
        }`,
      );
  };
  return mat;
}

function makeDepthMat(map: THREE.Texture): THREE.MeshDepthMaterial {
  return new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    map,
    alphaTest: 0.48,
    side: THREE.DoubleSide,
  });
}

const _m4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _euler = new THREE.Euler();
const _frustum = new THREE.Frustum();
const _projScreen = new THREE.Matrix4();
const _sphere = new THREE.Sphere();

export class VegetationSystem {
  private readonly group = new THREE.Group();
  private readonly fields = new Map<string, FieldBounds>();
  private lastFieldHit: FieldBounds | null = null;
  private readonly nearCells = new Map<string, CachedCell>();
  private readonly midCells = new Map<string, CachedCell>();
  private readonly buildQueue: Array<{ key: string; cellX: number; cellZ: number; band: 'near' | 'mid'; distSq: number }> = [];
  private readonly buildQueuedKeys = new Set<string>();
  private readonly sampler: HeightSampler;
  private cfg: AppConfig;
  private qualityDensityScale = 1.0;
  private qualityRadiusScale = 1.0;

  private readonly uniforms: BandUniforms = {
    uWindTime: { value: 0 },
    uWindDir: { value: new THREE.Vector2(0.86, 0.51) },
    uWindStrength: { value: 1.0 },
    uCameraPos: { value: new THREE.Vector3() },
    uNearRadius: { value: 150 },
    uMidRadius: { value: 700 },
    uGladeGolden: { value: 0 },
    uGladeCount: { value: 0 },
    uGladeCenters: {
      value: [
        new THREE.Vector4(0, 0, 1, 0),
        new THREE.Vector4(0, 0, 1, 0),
        new THREE.Vector4(0, 0, 1, 0),
        new THREE.Vector4(0, 0, 1, 0),
      ],
    },
  };
  private sunnyGlades: SunnyGladeSite[] = [];
  private redwoodBasins: RedwoodBasinSite[] = [];

  private readonly cardGeo: THREE.BufferGeometry;
  private readonly trunkGeo: THREE.CylinderGeometry;

  private readonly coniferMat: THREE.MeshLambertMaterial;
  private readonly broadMat: THREE.MeshLambertMaterial;
  private readonly birchMat: THREE.MeshLambertMaterial;
  private readonly dwarfMat: THREE.MeshLambertMaterial;
  private readonly pineMat: THREE.MeshLambertMaterial;
  private readonly willowMat: THREE.MeshLambertMaterial;
  private readonly autumnMat: THREE.MeshLambertMaterial;
  private readonly deadTreeMat: THREE.MeshLambertMaterial;
  private readonly trunkMat: THREE.MeshLambertMaterial;
  private readonly bushMat: THREE.MeshLambertMaterial;
  private readonly fernMat: THREE.MeshLambertMaterial;
  private readonly grassMat: THREE.MeshLambertMaterial;
  private readonly tallGrassMat: THREE.MeshLambertMaterial;
  private readonly wildflowerMat: THREE.MeshLambertMaterial;
  private readonly mushroomMat: THREE.MeshLambertMaterial;
  private readonly coniferClumpMat: THREE.MeshLambertMaterial;
  private readonly broadClumpMat: THREE.MeshLambertMaterial;
  private readonly mixedClumpMat: THREE.MeshLambertMaterial;

  private readonly coniferDepth: THREE.MeshDepthMaterial;
  private readonly broadDepth: THREE.MeshDepthMaterial;
  private readonly birchDepth: THREE.MeshDepthMaterial;
  private readonly dwarfDepth: THREE.MeshDepthMaterial;

  private nearConifers!: PooledBucket;
  private nearBroads!: PooledBucket;
  private nearBirches!: PooledBucket;
  private nearDwarves!: PooledBucket;
  private nearPines!: PooledBucket;
  private nearWillows!: PooledBucket;
  private nearAutumns!: PooledBucket;
  private nearDeadTrees!: PooledBucket;
  private nearTrunks!: PooledBucket;
  private nearFallenLogs!: PooledBucket;
  private nearBushes!: PooledBucket;
  private nearFerns!: PooledBucket;
  private nearGrass!: PooledBucket;
  private nearTallGrass!: PooledBucket;
  private nearWildflowers!: PooledBucket;
  private nearMushrooms!: PooledBucket;
  private midConiferClumps!: PooledBucket;
  private midBroadClumps!: PooledBucket;
  private midMixedClumps!: PooledBucket;

  private castShadows = false;
  private lastScanX = Infinity;
  private lastScanZ = Infinity;
  private lastScanTime = -10;
  private lastPackX = Infinity;
  private lastPackZ = Infinity;
  private lastPackYaw = Infinity;
  private lastPackPitch = Infinity;
  private packDirty = true;
  private activeCounts: VegetationCounts = { nearTrees: 0, midClumps: 0, undergrowth: 0 };

  constructor(
    scene: THREE.Scene,
    foliage: FoliageTextureSet,
    bark: THREE.Texture,
    sampler: HeightSampler,
    cfg: AppConfig,
  ) {
    this.sampler = sampler;
    this.cfg = cfg;
    this.uniforms.uNearRadius.value = cfg.FOREST_NEAR_RADIUS_M;
    this.uniforms.uMidRadius.value = cfg.FOREST_MID_RADIUS_M;

    this.cardGeo = buildUnitCrossedCardGeometry();
    // 4-sided open-ended cylinder = 8 triangles per trunk, base at y = 0, top at y = 1
    this.trunkGeo = new THREE.CylinderGeometry(0.4, 1.0, 1.0, 4, 1, true);
    this.trunkGeo.translate(0, 0.5, 0);

    this.coniferMat = makeFoliageBandMaterial(foliage.conifer, this.uniforms, 0.032, 'near');
    this.broadMat = makeFoliageBandMaterial(foliage.broadleaf, this.uniforms, 0.036, 'near');
    this.birchMat = makeFoliageBandMaterial(foliage.birch, this.uniforms, 0.04, 'near');
    this.dwarfMat = makeFoliageBandMaterial(foliage.dwarfPine, this.uniforms, 0.025, 'near');
    this.pineMat = makeFoliageBandMaterial(foliage.pine, this.uniforms, 0.028, 'near');
    this.willowMat = makeFoliageBandMaterial(foliage.willow, this.uniforms, 0.055, 'near');
    this.autumnMat = makeFoliageBandMaterial(foliage.autumnBroadleaf, this.uniforms, 0.036, 'near');
    this.deadTreeMat = makeFoliageBandMaterial(foliage.deadTree, this.uniforms, 0.008, 'near');
    this.trunkMat = makeFoliageBandMaterial(bark, this.uniforms, 0.0, 'trunk');
    this.bushMat = makeFoliageBandMaterial(foliage.bush, this.uniforms, 0.04, 'shrub');
    this.fernMat = makeFoliageBandMaterial(foliage.fern, this.uniforms, 0.045, 'shrub');
    this.grassMat = makeFoliageBandMaterial(foliage.grassTuft, this.uniforms, 0.06, 'shrub');
    this.tallGrassMat = makeFoliageBandMaterial(foliage.tallGrass, this.uniforms, 0.07, 'shrub');
    this.wildflowerMat = makeFoliageBandMaterial(foliage.wildflower, this.uniforms, 0.065, 'shrub');
    this.mushroomMat = makeFoliageBandMaterial(foliage.mushroom, this.uniforms, 0.0, 'shrub');

    this.coniferClumpMat = makeFoliageBandMaterial(foliage.coniferClump, this.uniforms, 0.015, 'mid');
    this.broadClumpMat = makeFoliageBandMaterial(foliage.broadleafClump, this.uniforms, 0.015, 'mid');
    this.mixedClumpMat = makeFoliageBandMaterial(foliage.mixedClump, this.uniforms, 0.015, 'mid');

    this.coniferDepth = makeDepthMat(foliage.conifer);
    this.broadDepth = makeDepthMat(foliage.broadleaf);
    this.birchDepth = makeDepthMat(foliage.birch);
    this.dwarfDepth = makeDepthMat(foliage.dwarfPine);

    this.allocatePools();

    this.group.name = 'vegetation';
    scene.add(this.group);
  }

  private makeBucket(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    capacity: number,
    depthMat?: THREE.MeshDepthMaterial,
    allowShadow = false,
  ): PooledBucket {
    const cap = Math.max(64, Math.round(capacity));
    const mesh = new THREE.InstancedMesh(geo, mat, cap);
    mesh.count = 0;
    mesh.frustumCulled = false; // Per-cell CPU frustum culling fills only visible instances
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if (depthMat) mesh.customDepthMaterial = depthMat;
    mesh.castShadow = allowShadow && this.castShadows;
    this.group.add(mesh);
    return { mesh, capacity: cap, used: 0 };
  }

  private disposeBucket(b: PooledBucket | undefined): void {
    if (!b) return;
    this.group.remove(b.mesh);
    b.mesh.dispose();
  }

  private allocatePools(): void {
    this.disposeBucket(this.nearConifers);
    this.disposeBucket(this.nearBroads);
    this.disposeBucket(this.nearBirches);
    this.disposeBucket(this.nearDwarves);
    this.disposeBucket(this.nearPines);
    this.disposeBucket(this.nearWillows);
    this.disposeBucket(this.nearAutumns);
    this.disposeBucket(this.nearDeadTrees);
    this.disposeBucket(this.nearTrunks);
    this.disposeBucket(this.nearFallenLogs);
    this.disposeBucket(this.nearBushes);
    this.disposeBucket(this.nearFerns);
    this.disposeBucket(this.nearGrass);
    this.disposeBucket(this.nearTallGrass);
    this.disposeBucket(this.nearWildflowers);
    this.disposeBucket(this.nearMushrooms);
    this.disposeBucket(this.midConiferClumps);
    this.disposeBucket(this.midBroadClumps);
    this.disposeBucket(this.midMixedClumps);

    const nearCap = Math.max(256, this.cfg.MAX_NEAR_TREES);
    const midCap = Math.max(256, this.cfg.MAX_MID_CLUMPS);

    this.nearConifers = this.makeBucket(this.cardGeo, this.coniferMat, nearCap, this.coniferDepth, true);
    this.nearBroads = this.makeBucket(this.cardGeo, this.broadMat, nearCap, this.broadDepth, true);
    this.nearBirches = this.makeBucket(this.cardGeo, this.birchMat, Math.ceil(nearCap * 0.65), this.birchDepth, true);
    this.nearDwarves = this.makeBucket(this.cardGeo, this.dwarfMat, Math.ceil(nearCap * 0.55), this.dwarfDepth, true);
    this.nearPines = this.makeBucket(this.cardGeo, this.pineMat, Math.ceil(nearCap * 0.45), this.coniferDepth, true);
    this.nearWillows = this.makeBucket(this.cardGeo, this.willowMat, Math.ceil(nearCap * 0.25), this.broadDepth, true);
    this.nearAutumns = this.makeBucket(this.cardGeo, this.autumnMat, Math.ceil(nearCap * 0.45), this.broadDepth, true);
    this.nearDeadTrees = this.makeBucket(this.cardGeo, this.deadTreeMat, Math.ceil(nearCap * 0.22));
    this.nearTrunks = this.makeBucket(this.trunkGeo, this.trunkMat, nearCap, undefined, true);
    this.nearFallenLogs = this.makeBucket(this.trunkGeo, this.trunkMat, Math.ceil(nearCap * 0.2));
    this.nearBushes = this.makeBucket(this.cardGeo, this.bushMat, Math.ceil(nearCap * 0.65));
    this.nearFerns = this.makeBucket(this.cardGeo, this.fernMat, Math.ceil(nearCap * 0.75));
    this.nearGrass = this.makeBucket(this.cardGeo, this.grassMat, Math.ceil(nearCap * 0.85));
    this.nearTallGrass = this.makeBucket(this.cardGeo, this.tallGrassMat, Math.ceil(nearCap * 0.85));
    this.nearWildflowers = this.makeBucket(this.cardGeo, this.wildflowerMat, Math.ceil(nearCap * 0.75));
    this.nearMushrooms = this.makeBucket(this.cardGeo, this.mushroomMat, Math.ceil(nearCap * 0.45));

    this.midConiferClumps = this.makeBucket(this.cardGeo, this.coniferClumpMat, midCap);
    this.midBroadClumps = this.makeBucket(this.cardGeo, this.broadClumpMat, midCap);
    this.midMixedClumps = this.makeBucket(this.cardGeo, this.mixedClumpMat, Math.ceil(midCap * 0.85));
  }

  applyConfig(cfg: AppConfig): void {
    const needRealloc =
      cfg.MAX_NEAR_TREES > this.nearConifers.capacity ||
      cfg.MAX_MID_CLUMPS > this.midConiferClumps.capacity;
    this.cfg = cfg;
    if (needRealloc) this.allocatePools();
    this.invalidateCells();
  }

  setQualityScale(densityScale: number, radiusScale: number): void {
    if (
      Math.abs(densityScale - this.qualityDensityScale) < 0.02 &&
      Math.abs(radiusScale - this.qualityRadiusScale) < 0.02
    ) {
      return;
    }
    this.qualityDensityScale = clamp(densityScale, 0.25, 1.0);
    this.qualityRadiusScale = clamp(radiusScale, 0.4, 1.0);
    this.invalidateCells();
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  setCastShadows(cast: boolean): void {
    if (this.castShadows === cast) return;
    this.castShadows = cast;
    this.nearConifers.mesh.castShadow = cast;
    this.nearBroads.mesh.castShadow = cast;
    this.nearBirches.mesh.castShadow = cast;
    this.nearDwarves.mesh.castShadow = cast;
    this.nearPines.mesh.castShadow = cast;
    this.nearWillows.mesh.castShadow = cast;
    this.nearAutumns.mesh.castShadow = cast;
    this.nearTrunks.mesh.castShadow = cast;
  }

  setChunkField(key: string, minX: number, minZ: number, sizeM: number, field: ForestField): void {
    const prev = this.fields.get(key);
    const entry = { minX, minZ, sizeM, field };
    this.fields.set(key, entry);
    this.lastFieldHit = entry;
    if (prev && prev.minX === minX && prev.minZ === minZ && prev.sizeM === sizeM && forestDensityOrSpeciesEqual(prev.field, field)) {
      return;
    }
    // Keep old cells visible until replacement cells finish building
    this.invalidateRegion(minX, minZ, sizeM, true);
  }

  private waterSdfFn: ((wx: number, wz: number) => number) | null = null;
  private waterMarginM = 6;

  setWaterExclusion(fn: ((wx: number, wz: number) => number) | null, marginM = 6): void {
    this.waterSdfFn = fn;
    this.waterMarginM = marginM;
    this.invalidateCells();
  }

  setSunnyGlades(sites: ReadonlyArray<SunnyGladeSite>): void {
    this.sunnyGlades = sites.slice(0, MAX_ACTIVE_GLADES);
    this.uniforms.uGladeCount.value = this.sunnyGlades.length;
    const arr = this.uniforms.uGladeCenters.value;
    for (let i = 0; i < MAX_ACTIVE_GLADES; i++) {
      const s = this.sunnyGlades[i];
      if (s) arr[i].set(s.cx, s.cz, s.radiusM * s.aspect * 0.92, 1);
      else arr[i].set(0, 0, 1, 0);
    }
    this.invalidateCells();
  }

  getSunnyGlades(): ReadonlyArray<SunnyGladeSite> {
    return this.sunnyGlades;
  }

  setGladeGoldenFactor(factor01: number): void {
    this.uniforms.uGladeGolden.value = clamp(factor01, 0, 1);
  }

  setRedwoodBasins(sites: ReadonlyArray<RedwoodBasinSite>): void {
    this.redwoodBasins = sites.slice(0, MAX_ACTIVE_REDWOOD_BASINS);
    this.invalidateCells();
  }

  getRedwoodBasins(): ReadonlyArray<RedwoodBasinSite> {
    return this.redwoodBasins;
  }

  removeChunk(key: string): void {
    const prev = this.fields.get(key);
    if (!prev) return;
    if (this.lastFieldHit === prev) this.lastFieldHit = null;
    this.fields.delete(key);
    this.invalidateRegion(prev.minX, prev.minZ, prev.sizeM, false);
  }

  invalidateCells(): void {
    this.nearCells.clear();
    this.midCells.clear();
    this.buildQueue.length = 0;
    this.buildQueuedKeys.clear();
    this.lastScanX = Infinity;
    this.packDirty = true;
  }

  private invalidateRegion(minX: number, minZ: number, sizeM: number, markStale: boolean): void {
    const maxX = minX + sizeM;
    const maxZ = minZ + sizeM;
    for (const [k, c] of this.nearCells.entries()) {
      const half = NEAR_CELL_M * 0.5;
      if (c.cx + half >= minX && c.cx - half <= maxX && c.cz + half >= minZ && c.cz - half <= maxZ) {
        if (markStale) c.stale = true;
        else this.nearCells.delete(k);
      }
    }
    for (const [k, c] of this.midCells.entries()) {
      const half = MID_CELL_M * 0.5;
      if (c.cx + half >= minX && c.cx - half <= maxX && c.cz + half >= minZ && c.cz - half <= maxZ) {
        if (markStale) c.stale = true;
        else this.midCells.delete(k);
      }
    }
    this.lastScanX = Infinity;
    if (!markStale) this.packDirty = true;
  }

  sampleForestAt(wx: number, wz: number): ForestSample | null {
    let base: ForestSample | null = null;
    const cached = this.lastFieldHit;
    if (
      cached &&
      wx >= cached.minX &&
      wx <= cached.minX + cached.sizeM &&
      wz >= cached.minZ &&
      wz <= cached.minZ + cached.sizeM
    ) {
      const u = (wx - cached.minX) / cached.sizeM;
      const v = (wz - cached.minZ) / cached.sizeM;
      base = sampleForestFieldUV(cached.field, u, v);
    } else {
      for (const entry of this.fields.values()) {
        if (
          wx >= entry.minX &&
          wx <= entry.minX + entry.sizeM &&
          wz >= entry.minZ &&
          wz <= entry.minZ + entry.sizeM
        ) {
          this.lastFieldHit = entry;
          const u = (wx - entry.minX) / entry.sizeM;
          const v = (wz - entry.minZ) / entry.sizeM;
          base = sampleForestFieldUV(entry.field, u, v);
          break;
        }
      }
    }

    if (this.sunnyGlades.length > 0) {
      for (let i = 0; i < this.sunnyGlades.length; i++) {
        const g = this.sunnyGlades[i];
        const nd = computeGladeNormDist(wx, wz, g);
        if (nd < 0.88) {
          // Wide open sunny meadow clearing with wildflowers & grass
          const shrubEdge = clamp((nd - 0.35) / 0.55, 0.25, 0.85);
          return {
            density: 0,
            species: SPECIES_BROADLEAF,
            heightM: 18,
            shrubDensity: shrubEdge,
            forestType: FOREST_TYPE_SUNNY_GLADE,
          };
        }
        if (nd < 1.38) {
          // Lush natural framing ring of tall conifers, broadleaf oaks & birches (matches ref images)
          const ringT = 1.0 - Math.abs((nd - 1.12) / 0.26);
          const ringD = clamp(0.62 + ringT * 0.34, 0.58, 0.96);
          const roll = hash2D(Math.floor(wx * 0.08), Math.floor(wz * 0.08), 9613 + g.id);
          const sp =
            roll > 0.62
              ? SPECIES_BROADLEAF
              : roll > 0.42
                ? SPECIES_BIRCH
                : roll > 0.22
                  ? SPECIES_CONIFER
                  : SPECIES_PINE;
          return {
            density: Math.max(base?.density ?? 0, ringD),
            species: sp,
            heightM: Math.max(base?.heightM ?? 20, 22 + roll * 9),
            shrubDensity: Math.max(base?.shrubDensity ?? 0.5, 0.72),
            forestType: base?.forestType ?? FOREST_TYPE_SUNNY_GLADE,
          };
        }
      }
    }

    if (this.redwoodBasins.length > 0) {
      for (let i = 0; i < this.redwoodBasins.length; i++) {
        const rw = this.redwoodBasins[i];
        const nd = computeRedwoodNormDist(wx, wz, rw);
        if (nd < 0.96) {
          // Clear regular small canopy trees so towering 3D redwoods keep wide cathedral sightlines
          return {
            density: 0,
            species: SPECIES_NONE,
            heightM: 40,
            shrubDensity: 0.72,
            forestType: FOREST_TYPE_REDWOOD_BASIN,
          };
        }
        if (nd < 1.38) {
          // Seamless tall conifer surround framing the outer slope of the basin
          const ringT = 1.0 - Math.abs((nd - 1.15) / 0.23);
          const ringD = clamp(0.54 + ringT * 0.34, 0.45, 0.90);
          return {
            density: Math.max(base?.density ?? 0, ringD),
            species: base?.species ?? SPECIES_CONIFER,
            heightM: Math.max(base?.heightM ?? 24, 28),
            shrubDensity: Math.max(base?.shrubDensity ?? 0.55, 0.70),
            forestType: base?.forestType ?? FOREST_TYPE_REDWOOD_BASIN,
          };
        }
      }
    }

    return base;
  }

  private buildCachedCell(cellX: number, cellZ: number, band: 'near' | 'mid'): CachedCell | null {
    const cellSize = band === 'near' ? NEAR_CELL_M : MID_CELL_M;
    const cx = (cellX + 0.5) * cellSize;
    const cz = (cellZ + 0.5) * cellSize;
    const centerH = this.sampler.heightAt(cx, cz);
    if (centerH === null) return null;

    const effDensity = clamp(this.cfg.FOREST_DENSITY_SCALE * this.qualityDensityScale, 0.1, 2.0);
    const maxPerCell = band === 'near' ? 1400 : 280;

    const instances = generateCellInstances({
      cellX,
      cellZ,
      cellSizeM: cellSize,
      band,
      densityScale: effDensity,
      maxInstances: maxPerCell,
      sampleAt: (wx, wz) => this.sampleForestAt(wx, wz),
    });

    const conifers: number[] = [];
    const broads: number[] = [];
    const birches: number[] = [];
    const dwarves: number[] = [];
    const pines: number[] = [];
    const willows: number[] = [];
    const autumns: number[] = [];
    const deadTrees: number[] = [];
    const trunks: number[] = [];
    const fallenLogs: number[] = [];
    const bushes: number[] = [];
    const ferns: number[] = [];
    const grass: number[] = [];
    const tallGrass: number[] = [];
    const wildflowers: number[] = [];
    const mushrooms: number[] = [];
    const coniferClumps: number[] = [];
    const broadClumps: number[] = [];
    const mixedClumps: number[] = [];
    const trunksColl: TrunkCollider[] = [];
    const casters: BlobCaster[] = [];

    let minY = centerH;
    let maxY = centerH;
    let treeCount = 0;
    let clumpCount = 0;
    let undergrowthCount = 0;

    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      // Block normal trees/clumps/flora on water & beaches; allow riparian willows slightly closer
      if (this.waterSdfFn) {
        const sdfDist = this.waterSdfFn(inst.wx, inst.wz);
        const clearance = inst.isUndergrowth
          ? Math.max(this.waterMarginM, 3.8)
          : inst.species === SPECIES_WILLOW
            ? Math.max(4.5, this.waterMarginM * 0.65)
            : band === 'mid'
              ? Math.max(this.waterMarginM, inst.widthM * 0.52 + 4.0)
              : Math.max(this.waterMarginM, inst.widthM * 0.58 + 3.5);
        if (sdfDist < clearance) continue;
      }
      const h = this.sampler.heightAt(inst.wx, inst.wz);
      if (h === null) continue;
      if (!shouldPlaceOnTerrainSlope(this.sampler, inst.wx, inst.wz, h, inst.isUndergrowth, inst.groundKind)) {
        continue;
      }
      if (h < minY) minY = h;
      if (h + inst.heightM > maxY) maxY = h + inst.heightM;

      if (band === 'mid') {
        _pos.set(inst.wx, h - 0.8, inst.wz);
        _euler.set(0, inst.yaw, 0);
        _quat.setFromEuler(_euler);
        _scale.set(inst.widthM, inst.heightM, inst.widthM);
        _m4.compose(_pos, _quat, _scale);
        const target =
          inst.species === SPECIES_CONIFER || inst.species === SPECIES_DWARF_PINE || inst.species === SPECIES_PINE
            ? coniferClumps
            : inst.species === SPECIES_BROADLEAF || inst.species === SPECIES_AUTUMN_BROADLEAF || inst.species === SPECIES_WILLOW
              ? broadClumps
              : mixedClumps;
        for (let k = 0; k < 16; k++) target.push(_m4.elements[k]);
        clumpCount++;
        continue;
      }

      if (inst.isUndergrowth) {
        const gk = inst.groundKind ?? (inst.species === SPECIES_BROADLEAF || hash2D(Math.round(inst.wx), Math.round(inst.wz), 8819) > 0.52 ? 'fern' : 'bush');
        if (gk === 'fallenLog') {
          // Horizontal fallen trunk resting naturally on forest floor
          const logLen = inst.widthM;
          const logRad = inst.heightM * 0.5;
          _pos.set(inst.wx, h + logRad * 0.48, inst.wz);
          _euler.set(0, inst.yaw, Math.PI * 0.5 + (inst.tilt ?? 0));
          _quat.setFromEuler(_euler);
          _scale.set(logRad, logLen, logRad);
          _m4.compose(_pos, _quat, _scale);
          for (let k = 0; k < 16; k++) fallenLogs.push(_m4.elements[k]);
          undergrowthCount++;
          continue;
        }
        _pos.set(inst.wx, h - (gk === 'mushroom' ? 0.04 : 0.14), inst.wz);
        _euler.set(0, inst.yaw, 0);
        _quat.setFromEuler(_euler);
        _scale.set(inst.widthM, inst.heightM, inst.widthM);
        _m4.compose(_pos, _quat, _scale);
        const target =
          gk === 'fern'
            ? ferns
            : gk === 'grass'
              ? grass
              : gk === 'tallGrass'
                ? tallGrass
                : gk === 'wildflower'
                  ? wildflowers
                  : gk === 'mushroom'
                    ? mushrooms
                    : bushes;
        for (let k = 0; k < 16; k++) target.push(_m4.elements[k]);
        undergrowthCount++;
        continue;
      }

      // Near individual tree (stays vertical on slopes)
      _euler.set(0, inst.yaw, 0);
      _quat.setFromEuler(_euler);

      const crownBaseFrac =
        inst.species === SPECIES_DWARF_PINE ||
        inst.species === SPECIES_PINE ||
        inst.species === SPECIES_WILLOW ||
        inst.species === SPECIES_DEAD_TREE
          ? 0.0
          : inst.species === SPECIES_CONIFER
            ? 0.14
            : 0.30;
      const crownH = inst.heightM * (1 - crownBaseFrac);
      _pos.set(inst.wx, h - 0.3 + inst.heightM * crownBaseFrac, inst.wz);
      _scale.set(inst.widthM, crownH, inst.widthM);
      _m4.compose(_pos, _quat, _scale);

      const crownTarget =
        inst.species === SPECIES_CONIFER
          ? conifers
          : inst.species === SPECIES_BROADLEAF
            ? broads
            : inst.species === SPECIES_BIRCH
              ? birches
              : inst.species === SPECIES_PINE
                ? pines
                : inst.species === SPECIES_WILLOW
                  ? willows
                  : inst.species === SPECIES_AUTUMN_BROADLEAF
                    ? autumns
                    : inst.species === SPECIES_DEAD_TREE
                      ? deadTrees
                      : dwarves;
      for (let k = 0; k < 16; k++) crownTarget.push(_m4.elements[k]);

      if (inst.species !== SPECIES_DWARF_PINE && inst.trunkRadiusM > 0) {
        // Pine, willow, and deadTree textures already draw their own trunk base; still register collision!
        if (
          inst.species !== SPECIES_PINE &&
          inst.species !== SPECIES_WILLOW &&
          inst.species !== SPECIES_DEAD_TREE
        ) {
          const trunkH = inst.heightM * (inst.species === SPECIES_CONIFER ? 0.68 : 0.60);
          _pos.set(inst.wx, h - 0.35, inst.wz);
          _scale.set(inst.trunkRadiusM, trunkH, inst.trunkRadiusM);
          _m4.compose(_pos, _quat, _scale);
          for (let k = 0; k < 16; k++) trunks.push(_m4.elements[k]);
        }
        trunksColl.push({ x: inst.wx, z: inst.wz, radius: inst.trunkRadiusM });
      }

      if (inst.species !== SPECIES_DEAD_TREE && casters.length < 18) {
        casters.push({ x: inst.wx, y: h, z: inst.wz, radius: clamp(inst.widthM * 0.42, 1.8, 5.4) });
      }
      treeCount++;
    }

    const cy = (minY + maxY) * 0.5;
    const radius = Math.hypot(cellSize * 0.72, (maxY - minY) * 0.5) + 12;

    return {
      key: `${band}:${cellX},${cellZ}`,
      cellX,
      cellZ,
      band,
      cx,
      cy,
      cz,
      radius,
      conifers: new Float32Array(conifers),
      broads: new Float32Array(broads),
      birches: new Float32Array(birches),
      dwarves: new Float32Array(dwarves),
      pines: new Float32Array(pines),
      willows: new Float32Array(willows),
      autumns: new Float32Array(autumns),
      deadTrees: new Float32Array(deadTrees),
      trunks: new Float32Array(trunks),
      fallenLogs: new Float32Array(fallenLogs),
      bushes: new Float32Array(bushes),
      ferns: new Float32Array(ferns),
      grass: new Float32Array(grass),
      tallGrass: new Float32Array(tallGrass),
      wildflowers: new Float32Array(wildflowers),
      mushrooms: new Float32Array(mushrooms),
      coniferClumps: new Float32Array(coniferClumps),
      broadClumps: new Float32Array(broadClumps),
      mixedClumps: new Float32Array(mixedClumps),
      trunksColl,
      casters,
      treeCount,
      clumpCount,
      undergrowthCount,
    };
  }

  private getEffectiveNearRadius(): number {
    return clamp(this.cfg.FOREST_NEAR_RADIUS_M * this.qualityRadiusScale, 45, 280);
  }

  private getEffectiveMidRadius(): number {
    return clamp(this.cfg.FOREST_MID_RADIUS_M * this.qualityRadiusScale, 150, 1200);
  }

  private scanNeededCells(px: number, pz: number): void {
    const nearR = this.getEffectiveNearRadius();
    const midR = Math.max(nearR + 60, this.getEffectiveMidRadius());
    const nearKeepR = nearR + NEAR_CELL_M * 1.15;
    const midKeepR = midR + MID_CELL_M * 1.1;

    for (const [k, c] of this.nearCells.entries()) {
      if (Math.hypot(c.cx - px, c.cz - pz) > nearKeepR) {
        this.nearCells.delete(k);
        this.packDirty = true;
      }
    }
    for (const [k, c] of this.midCells.entries()) {
      const dist = Math.hypot(c.cx - px, c.cz - pz);
      if (dist > midKeepR || dist < Math.max(0, nearR * 0.55 - MID_CELL_M)) {
        this.midCells.delete(k);
        this.packDirty = true;
      }
    }

    const queueMissing = (band: 'near' | 'mid', cellSize: number, minR: number, maxR: number, map: Map<string, CachedCell>) => {
      const gx0 = Math.floor((px - maxR) / cellSize);
      const gx1 = Math.floor((px + maxR) / cellSize);
      const gz0 = Math.floor((pz - maxR) / cellSize);
      const gz1 = Math.floor((pz + maxR) / cellSize);
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const cx = (gx + 0.5) * cellSize;
          const cz = (gz + 0.5) * cellSize;
          const d = Math.hypot(cx - px, cz - pz);
          if (d > maxR + cellSize * 0.6 || (minR > 0 && d < minR)) continue;
          const k = `${band}:${gx},${gz}`;
          const existingCell = map.get(k);
          if ((existingCell && !existingCell.stale) || this.buildQueuedKeys.has(k)) continue;
          if (this.sampler.heightAt(cx, cz) === null) continue;
          this.buildQueuedKeys.add(k);
          this.buildQueue.push({ key: k, cellX: gx, cellZ: gz, band, distSq: d * d });
        }
      }
    };

    queueMissing('near', NEAR_CELL_M, 0, nearR, this.nearCells);
    queueMissing('mid', MID_CELL_M, Math.max(0, nearR * 0.55 - MID_CELL_M), midR, this.midCells);

    // Nearest NEAR cells first, then nearest MID cells
    this.buildQueue.sort((a, b) => {
      if (a.band !== b.band) return a.band === 'near' ? -1 : 1;
      return a.distSq - b.distSq;
    });
  }

  private pumpCellBuilds(budgetMs = 2.2): void {
    if (this.buildQueue.length === 0) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let builtAny = false;

    while (this.buildQueue.length > 0) {
      const next = this.buildQueue.shift()!;
      this.buildQueuedKeys.delete(next.key);
      const cell = this.buildCachedCell(next.cellX, next.cellZ, next.band);
      if (cell) {
        if (next.band === 'near') this.nearCells.set(next.key, cell);
        else this.midCells.set(next.key, cell);
        this.packDirty = true;
      }
      builtAny = true;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (builtAny && now - t0 >= budgetMs) break;
    }
  }

  private appendBucket(bucket: PooledBucket, src: Float32Array, maxToKeep?: number): number {
    const srcCount = (src.length / 16) | 0;
    if (srcCount === 0) return 0;
    const capRemain = bucket.capacity - bucket.used;
    const allowed = maxToKeep !== undefined ? Math.min(capRemain, maxToKeep, srcCount) : Math.min(capRemain, srcCount);
    if (allowed <= 0) return 0;
    const dst = bucket.mesh.instanceMatrix.array as Float32Array;
    const floats = allowed * 16;
    dst.set(floats === src.length ? src : src.subarray(0, floats), bucket.used * 16);
    bucket.used += allowed;
    return allowed;
  }

  private resetBucket(b: PooledBucket): void {
    b.used = 0;
  }

  private finalizeBucket(b: PooledBucket): void {
    b.mesh.count = b.used;
    if (b.used > 0) {
      b.mesh.instanceMatrix.clearUpdateRanges();
      b.mesh.instanceMatrix.addUpdateRange(0, b.used * 16);
      b.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  private packVisibleInstances(camera: THREE.Camera, px: number, pz: number): void {
    this.resetBucket(this.nearConifers);
    this.resetBucket(this.nearBroads);
    this.resetBucket(this.nearBirches);
    this.resetBucket(this.nearDwarves);
    this.resetBucket(this.nearPines);
    this.resetBucket(this.nearWillows);
    this.resetBucket(this.nearAutumns);
    this.resetBucket(this.nearDeadTrees);
    this.resetBucket(this.nearTrunks);
    this.resetBucket(this.nearFallenLogs);
    this.resetBucket(this.nearBushes);
    this.resetBucket(this.nearFerns);
    this.resetBucket(this.nearGrass);
    this.resetBucket(this.nearTallGrass);
    this.resetBucket(this.nearWildflowers);
    this.resetBucket(this.nearMushrooms);
    this.resetBucket(this.midConiferClumps);
    this.resetBucket(this.midBroadClumps);
    this.resetBucket(this.midMixedClumps);

    camera.updateMatrixWorld();
    _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreen);

    const nearR = this.getEffectiveNearRadius();
    const midR = Math.max(nearR + 60, this.getEffectiveMidRadius());
    const maxNearTrees = this.cfg.MAX_NEAR_TREES;
    const maxMidClumps = this.cfg.MAX_MID_CLUMPS;

    // Order near cells nearest-first so instance cap keeps the closest canopy crisp
    const visibleNear: Array<{ cell: CachedCell; distSq: number }> = [];
    for (const c of this.nearCells.values()) {
      const dx = c.cx - px;
      const dz = c.cz - pz;
      const dSq = dx * dx + dz * dz;
      if (dSq > (nearR + NEAR_CELL_M * 0.85) ** 2) continue;
      if (dSq > 80 * 80) {
        _sphere.set(_pos.set(c.cx, c.cy, c.cz), c.radius);
        if (!_frustum.intersectsSphere(_sphere)) continue;
      }
      visibleNear.push({ cell: c, distSq: dSq });
    }
    visibleNear.sort((a, b) => a.distSq - b.distSq);

    let nearUsed = 0;
    let undergrowthUsed = 0;
    for (let i = 0; i < visibleNear.length; i++) {
      const c = visibleNear[i].cell;
      if (nearUsed < maxNearTrees) {
        let budget = maxNearTrees - nearUsed;
        const a1 = this.appendBucket(this.nearConifers, c.conifers, budget);
        budget -= a1;
        const a2 = this.appendBucket(this.nearBroads, c.broads, budget);
        budget -= a2;
        const a3 = this.appendBucket(this.nearBirches, c.birches, budget);
        budget -= a3;
        const a4 = this.appendBucket(this.nearDwarves, c.dwarves, budget);
        budget -= a4;
        const a5 = this.appendBucket(this.nearPines, c.pines, budget);
        budget -= a5;
        const a6 = this.appendBucket(this.nearWillows, c.willows, budget);
        budget -= a6;
        const a7 = this.appendBucket(this.nearAutumns, c.autumns, budget);
        budget -= a7;
        const a8 = this.appendBucket(this.nearDeadTrees, c.deadTrees, budget);
        nearUsed += a1 + a2 + a3 + a4 + a5 + a6 + a7 + a8;
        this.appendBucket(this.nearTrunks, c.trunks, maxNearTrees - this.nearTrunks.used);
      }
      undergrowthUsed += this.appendBucket(this.nearFallenLogs, c.fallenLogs);
      undergrowthUsed += this.appendBucket(this.nearBushes, c.bushes);
      undergrowthUsed += this.appendBucket(this.nearFerns, c.ferns);
      undergrowthUsed += this.appendBucket(this.nearGrass, c.grass);
      undergrowthUsed += this.appendBucket(this.nearTallGrass, c.tallGrass);
      undergrowthUsed += this.appendBucket(this.nearWildflowers, c.wildflowers);
      undergrowthUsed += this.appendBucket(this.nearMushrooms, c.mushrooms);
    }

    const visibleMid: Array<{ cell: CachedCell; distSq: number }> = [];
    for (const c of this.midCells.values()) {
      const dx = c.cx - px;
      const dz = c.cz - pz;
      const dSq = dx * dx + dz * dz;
      if (dSq > (midR + MID_CELL_M * 0.8) ** 2) continue;
      _sphere.set(_pos.set(c.cx, c.cy, c.cz), c.radius);
      if (!_frustum.intersectsSphere(_sphere)) continue;
      visibleMid.push({ cell: c, distSq: dSq });
    }
    visibleMid.sort((a, b) => a.distSq - b.distSq);

    let midUsed = 0;
    for (let i = 0; i < visibleMid.length && midUsed < maxMidClumps; i++) {
      const c = visibleMid[i].cell;
      let budget = maxMidClumps - midUsed;
      const m1 = this.appendBucket(this.midConiferClumps, c.coniferClumps, budget);
      budget -= m1;
      const m2 = this.appendBucket(this.midBroadClumps, c.broadClumps, budget);
      budget -= m2;
      const m3 = this.appendBucket(this.midMixedClumps, c.mixedClumps, budget);
      midUsed += m1 + m2 + m3;
    }

    this.finalizeBucket(this.nearConifers);
    this.finalizeBucket(this.nearBroads);
    this.finalizeBucket(this.nearBirches);
    this.finalizeBucket(this.nearDwarves);
    this.finalizeBucket(this.nearPines);
    this.finalizeBucket(this.nearWillows);
    this.finalizeBucket(this.nearAutumns);
    this.finalizeBucket(this.nearDeadTrees);
    this.finalizeBucket(this.nearTrunks);
    this.finalizeBucket(this.nearFallenLogs);
    this.finalizeBucket(this.nearBushes);
    this.finalizeBucket(this.nearFerns);
    this.finalizeBucket(this.nearGrass);
    this.finalizeBucket(this.nearTallGrass);
    this.finalizeBucket(this.nearWildflowers);
    this.finalizeBucket(this.nearMushrooms);
    this.finalizeBucket(this.midConiferClumps);
    this.finalizeBucket(this.midBroadClumps);
    this.finalizeBucket(this.midMixedClumps);

    this.activeCounts = {
      nearTrees: nearUsed,
      midClumps: midUsed,
      undergrowth: undergrowthUsed,
    };
  }

  update(
    elapsed: number,
    weather: WeatherState,
    camera: THREE.Camera,
    playerPos: THREE.Vector3,
    isTerrain: boolean,
  ): void {
    this.uniforms.uWindTime.value = elapsed;
    this.uniforms.uWindDir.value.set(weather.windDirX, weather.windDirZ);
    this.uniforms.uWindStrength.value = weather.windSpeed;
    this.uniforms.uCameraPos.value.copy(camera.position);
    this.uniforms.uNearRadius.value = this.getEffectiveNearRadius();
    this.uniforms.uMidRadius.value = this.getEffectiveMidRadius();

    if (!isTerrain || !this.cfg.ENABLE_DENSE_FOREST) {
      this.group.visible = false;
      this.activeCounts = { nearTrees: 0, midClumps: 0, undergrowth: 0 };
      return;
    }
    this.group.visible = true;

    const px = playerPos.x;
    const pz = playerPos.z;
    const needScan =
      !Number.isFinite(this.lastScanX) ||
      Math.hypot(px - this.lastScanX, pz - this.lastScanZ) > 20 ||
      (this.buildQueue.length === 0 && elapsed - this.lastScanTime > 1.2);
    if (needScan) {
      this.scanNeededCells(px, pz);
      this.lastScanX = px;
      this.lastScanZ = pz;
      this.lastScanTime = elapsed;
    }

    this.pumpCellBuilds(4.5);

    const yaw = camera.rotation.y;
    const pitch = camera.rotation.x;
    const camMoved = !Number.isFinite(this.lastPackX) ? Infinity : Math.hypot(px - this.lastPackX, pz - this.lastPackZ);
    const camTurned = Math.abs(yaw - this.lastPackYaw) + Math.abs(pitch - this.lastPackPitch);
    if (this.packDirty || camMoved > 1.5 || camTurned > 0.03) {
      this.packVisibleInstances(camera, px, pz);
      this.packDirty = false;
      this.lastPackX = px;
      this.lastPackZ = pz;
      this.lastPackYaw = yaw;
      this.lastPackPitch = pitch;
    }
  }

  getCounts(): VegetationCounts {
    return this.activeCounts;
  }

  collectNearbyTrunks(px: number, pz: number, radiusM: number, out: TrunkCollider[]): void {
    out.length = 0;
    if (!this.cfg.ENABLE_DENSE_FOREST) return;
    const gx0 = Math.floor((px - radiusM) / NEAR_CELL_M);
    const gx1 = Math.floor((px + radiusM) / NEAR_CELL_M);
    const gz0 = Math.floor((pz - radiusM) / NEAR_CELL_M);
    const gz1 = Math.floor((pz + radiusM) / NEAR_CELL_M);
    const maxSq = radiusM * radiusM;

    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const cell = this.nearCells.get(`near:${gx},${gz}`);
        if (!cell) continue;
        const list = cell.trunksColl;
        for (let i = 0; i < list.length; i++) {
          const t = list[i];
          const dx = t.x - px;
          const dz = t.z - pz;
          if (dx * dx + dz * dz <= maxSq) {
            out.push(t);
          }
        }
      }
    }
  }

  collectNearbyCasters(px: number, pz: number, maxDist: number, limit: number, out: BlobCaster[]): void {
    if (!this.cfg.ENABLE_DENSE_FOREST) return;
    const gx0 = Math.floor((px - maxDist) / NEAR_CELL_M);
    const gx1 = Math.floor((px + maxDist) / NEAR_CELL_M);
    const gz0 = Math.floor((pz - maxDist) / NEAR_CELL_M);
    const gz1 = Math.floor((pz + maxDist) / NEAR_CELL_M);
    const maxSq = maxDist * maxDist;

    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const cell = this.nearCells.get(`near:${gx},${gz}`);
        if (!cell) continue;
        const list = cell.casters;
        for (let i = 0; i < list.length; i++) {
          const c = list[i];
          const dx = c.x - px;
          const dz = c.z - pz;
          if (dx * dx + dz * dz <= maxSq) {
            out.push(c);
            if (out.length >= limit) return;
          }
        }
      }
    }
  }

  clear(): void {
    this.fields.clear();
    this.lastFieldHit = null;
    this.invalidateCells();
    this.activeCounts = { nearTrees: 0, midClumps: 0, undergrowth: 0 };
  }

  dispose(): void {
    this.clear();
    this.disposeBucket(this.nearConifers);
    this.disposeBucket(this.nearBroads);
    this.disposeBucket(this.nearBirches);
    this.disposeBucket(this.nearDwarves);
    this.disposeBucket(this.nearPines);
    this.disposeBucket(this.nearWillows);
    this.disposeBucket(this.nearAutumns);
    this.disposeBucket(this.nearDeadTrees);
    this.disposeBucket(this.nearTrunks);
    this.disposeBucket(this.nearFallenLogs);
    this.disposeBucket(this.nearBushes);
    this.disposeBucket(this.nearFerns);
    this.disposeBucket(this.nearGrass);
    this.disposeBucket(this.nearTallGrass);
    this.disposeBucket(this.nearWildflowers);
    this.disposeBucket(this.nearMushrooms);
    this.disposeBucket(this.midConiferClumps);
    this.disposeBucket(this.midBroadClumps);
    this.disposeBucket(this.midMixedClumps);
    this.cardGeo.dispose();
    this.trunkGeo.dispose();
    this.coniferMat.dispose();
    this.broadMat.dispose();
    this.birchMat.dispose();
    this.dwarfMat.dispose();
    this.pineMat.dispose();
    this.willowMat.dispose();
    this.autumnMat.dispose();
    this.deadTreeMat.dispose();
    this.trunkMat.dispose();
    this.bushMat.dispose();
    this.fernMat.dispose();
    this.grassMat.dispose();
    this.tallGrassMat.dispose();
    this.wildflowerMat.dispose();
    this.mushroomMat.dispose();
    this.coniferClumpMat.dispose();
    this.broadClumpMat.dispose();
    this.mixedClumpMat.dispose();
    this.coniferDepth.dispose();
    this.broadDepth.dispose();
    this.birchDepth.dispose();
    this.dwarfDepth.dispose();
    this.group.parent?.remove(this.group);
  }
}
