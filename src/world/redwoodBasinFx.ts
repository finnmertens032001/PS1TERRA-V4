/**
 * Ancient Redwood Basin 3D landmark & atmosphere system:
 * - Colossal straight, deeply furrowed cinnamon-red trunks with flared fluted root buttresses
 * - High layered redwood canopy crowns (no low branches — pure walkable cathedral sightlines)
 * - Huge weathered fallen logs resting flush on the needle floor
 * - Tall, slender vertical dappled sunlight shafts filtering down between the pillars
 * - Cool, low-hanging blue-sage ground mist sheets & slow drifting airborne mist motes
 * - Exports exact solid trunk colliders so players walk naturally around the massive flared bases
 */

import * as THREE from 'three';
import { clamp } from '../core/math';
import { hash1D } from '../core/noise';
import type { HeightSampler } from '../terrain/heightSampler';
import { createRedwoodBarkTexture } from '../textures/bark';
import {
  computeRedwoodNormDist,
  generateRedwoodLogs,
  generateRedwoodPillars,
  type RedwoodBasinSite,
  type RedwoodLog,
  type RedwoodPillar,
} from './redwoodBasin';
import type { TrunkCollider } from './vegetation';

const SHAFT_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SHAFT_FRAG = /* glsl */ `
precision highp float;
uniform float uIntensity;
uniform float uTime;
uniform float uPhase;
uniform vec3 uColor;
varying vec2 vUv;

float bayer4(vec2 p) {
  vec2 m = mod(floor(p), 4.0);
  int idx = int(m.y) * 4 + int(m.x);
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

void main() {
  float edge = 1.0 - abs(vUv.x * 2.0 - 1.0);
  float across = pow(clamp(edge, 0.0, 1.0), 2.5);
  float dappled = 0.72 + 0.28 * sin(vUv.x * 16.0 + uPhase + sin(uTime * 0.16 + uPhase));
  float vertical = smoothstep(0.0, 0.16, vUv.y) * smoothstep(1.0, 0.35, vUv.y);
  float breathe = 0.90 + 0.10 * sin(uTime * 0.34 + uPhase * 1.9);
  float alpha = across * dappled * vertical * breathe * uIntensity * 0.20;
  float b = (bayer4(gl_FragCoord.xy) - 0.5) * 0.03;
  alpha = clamp(alpha + b * smoothstep(0.02, 0.12, alpha), 0.0, 0.30);
  if (alpha < 0.008) discard;
  gl_FragColor = vec4(uColor * (0.90 + 0.25 * vUv.y), alpha);
}
`;

const MIST_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const MIST_FRAG = /* glsl */ `
precision highp float;
uniform float uOpacity;
uniform float uTime;
uniform float uLayer;
uniform vec3 uColor;
varying vec2 vUv;

void main() {
  vec2 d = (vUv - 0.5) * 2.0;
  float radial = smoothstep(1.0, 0.18, length(d));
  float drift = 0.65 + 0.35 * sin(vUv.x * 10.0 + uTime * 0.14 + uLayer * 2.1) * cos(vUv.y * 9.0 - uTime * 0.11 + uLayer * 1.4);
  float patchiness = 0.60 + 0.40 * sin(vUv.x * 19.0 - vUv.y * 13.0 + uLayer * 3.7);
  float alpha = radial * drift * patchiness * uOpacity;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(uColor, alpha);
}
`;

const SPORE_VERT = /* glsl */ `
attribute float aSeed;
uniform float uTime;
uniform float uOpacity;
varying float vAlpha;
void main() {
  float pulse = 0.45 + 0.55 * sin(uTime * (0.65 + aSeed * 0.8) + aSeed * 37.0);
  vAlpha = pulse * uOpacity * 0.55;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp(2.0 * (30.0 / max(6.0, -mv.z)), 1.2, 3.2);
}
`;

const SPORE_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uColor;
varying float vAlpha;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  float soft = smoothstep(1.0, 0.2, r);
  if (vAlpha * soft < 0.04) discard;
  gl_FragColor = vec4(uColor, vAlpha * soft);
}
`;

/**
 * Builds a colossal straight redwood trunk column (normalized y = 0..1, base radius = 1):
 * - Massive fluted root buttress flare at bottom 22% (inspired by healthy2.jpg)
 * - Deep vertical organic ribs running straight up the column
 * - Clean straight taper up to the vanishing canopy
 */
function buildRedwoodTrunkGeometry(): THREE.BufferGeometry {
  const radSegs = 18;
  const hSegs = 12;
  const geo = new THREE.CylinderGeometry(0.46, 1.0, 1.0, radSegs, hSegs, false);
  geo.translate(0, 0.5, 0); // ground base at y = 0

  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r < 1e-4) continue;

    const theta = Math.atan2(z, x);
    // Dramatic flared buttress roots near base (smooth exponential curve up to y = 0.24)
    const flare = Math.pow(Math.max(0, 1.0 - y / 0.24), 2.35);
    // 6 organic root ribs strongest at the base, continuing faintly as vertical bark flutes
    const rootFlute =
      0.5 +
      0.5 * Math.cos(theta * 6.0 + Math.sin(theta * 2.0) * 0.55) * 0.68 +
      0.22 * Math.sin(theta * 11.0 + y * 2.4);
    const radiusScale = 1.0 + flare * (0.48 + rootFlute * 0.42) + (1.0 - y) * 0.03 * rootFlute;

    pos.setX(i, x * radiusScale);
    pos.setZ(i, z * radiusScale);
    // Repeat bark vertically so furrows look crisp even on 85m-tall pillars
    uv.setXY(i, uv.getX(i) * 3.0, y * 10.0);
  }
  geo.computeVertexNormals();
  return geo;
}

/**
 * High layered flat-spreading redwood evergreen crown cluster (placed way overhead at 50–66% height).
 */
function buildRedwoodCrownGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const tiers = [
    { y: 0.0, r: 1.0, h: 0.34 },
    { y: 0.22, r: 0.84, h: 0.34 },
    { y: 0.44, r: 0.66, h: 0.32 },
    { y: 0.65, r: 0.46, h: 0.30 },
    { y: 0.84, r: 0.25, h: 0.24 },
  ];
  let totalVerts = 0;
  let totalIdx = 0;
  for (const t of tiers) {
    const c = new THREE.ConeGeometry(t.r, t.h, 8, 1, false);
    c.translate(0, t.y + t.h * 0.5, 0);
    const nonIdx = c.toNonIndexed();
    c.dispose();
    parts.push(nonIdx);
    totalVerts += nonIdx.attributes.position.count;
    totalIdx += nonIdx.attributes.position.count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const p of parts) {
    positions.set(p.attributes.position.array as Float32Array, offset * 3);
    normals.set(p.attributes.normal.array as Float32Array, offset * 3);
    offset += p.attributes.position.count;
    p.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setDrawRange(0, totalIdx);
  return merged;
}

interface ShaftEntry {
  group: THREE.Group;
  mat: THREE.ShaderMaterial;
  localX: number;
  localZ: number;
  width: number;
  height: number;
}

interface MistLayer {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  heightOffset: number;
  scaleMult: number;
}

interface SporeEntry {
  angle: number;
  radFrac: number;
  heightOffset: number;
  phase: number;
  speed: number;
}

interface BuiltBasinData {
  site: RedwoodBasinSite;
  pillars: RedwoodPillar[];
  logs: RedwoodLog[];
}

const _up = new THREE.Vector3(0, 1, 0);
const _shaftDir = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _dummy = new THREE.Object3D();
const _colorTmp = new THREE.Color();

export class RedwoodBasinFx {
  private readonly root = new THREE.Group();
  private readonly staticGroup = new THREE.Group();
  private readonly fxGroup = new THREE.Group();
  private readonly sampler: HeightSampler;
  private readonly barkTex: THREE.CanvasTexture;
  private readonly trunkGeo: THREE.BufferGeometry;
  private readonly crownGeo: THREE.BufferGeometry;
  private readonly logGeo: THREE.BufferGeometry;
  private readonly trunkMat: THREE.MeshLambertMaterial;
  private readonly crownMat: THREE.MeshLambertMaterial;
  private readonly logMat: THREE.MeshLambertMaterial;
  private readonly shaftGeo: THREE.BufferGeometry;
  private readonly shafts: ShaftEntry[] = [];
  private readonly mistLayers: MistLayer[] = [];
  private readonly sporePoints: THREE.Points;
  private readonly sporeMat: THREE.ShaderMaterial;
  private readonly sporePosAttr: THREE.BufferAttribute;
  private readonly spores: SporeEntry[] = [];

  private builtBasins: BuiltBasinData[] = [];
  private trunkMesh: THREE.InstancedMesh | null = null;
  private crownMesh: THREE.InstancedMesh | null = null;
  private logMesh: THREE.InstancedMesh | null = null;
  private activeSiteId = -1;
  private lastGroundSig = '';

  constructor(scene: THREE.Scene, sampler: HeightSampler) {
    this.sampler = sampler;
    this.root.name = 'redwood-basin-system';
    this.staticGroup.name = 'redwood-basin-trunks';
    this.fxGroup.name = 'redwood-basin-fx';
    this.fxGroup.visible = false;
    this.root.add(this.staticGroup, this.fxGroup);

    this.barkTex = createRedwoodBarkTexture();
    this.trunkGeo = buildRedwoodTrunkGeometry();
    this.crownGeo = buildRedwoodCrownGeometry();
    this.logGeo = new THREE.CylinderGeometry(0.84, 1.0, 1.0, 10, 1, false);

    this.trunkMat = new THREE.MeshLambertMaterial({
      map: this.barkTex,
      color: 0xffffff,
    });
    this.crownMat = new THREE.MeshLambertMaterial({
      color: 0x264428,
      flatShading: true,
    });
    this.logMat = new THREE.MeshLambertMaterial({
      map: this.barkTex,
      color: 0xa4806c,
    });

    // 12 tall, narrow vertical sunlit cathedral shafts
    const positions = new Float32Array([
      -0.5, 0, 0, 0.5, 0, 0, -0.5, 1, 0,
      0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0,
      0, 0, -0.5, 0, 0, 0.5, 0, 1, -0.5,
      0, 0, 0.5, 0, 1, 0.5, 0, 1, -0.5,
    ]);
    const uvs = new Float32Array([
      0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1,
      0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1,
    ]);
    this.shaftGeo = new THREE.BufferGeometry();
    this.shaftGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.shaftGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

    for (let i = 0; i < 12; i++) {
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uIntensity: { value: 0 },
          uTime: { value: 0 },
          uPhase: { value: hash1D(i, 13109) * Math.PI * 2 },
          uColor: { value: new THREE.Color(0xf6ecd0) },
        },
        vertexShader: SHAFT_VERT,
        fragmentShader: SHAFT_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      const grp = new THREE.Group();
      grp.add(new THREE.Mesh(this.shaftGeo, mat));
      this.fxGroup.add(grp);

      const a = (i / 12) * Math.PI * 2 + hash1D(i, 13127) * 0.4;
      const distFrac = i < 5 ? 0.14 + hash1D(i, 13147) * 0.24 : 0.40 + hash1D(i, 13159) * 0.34;
      this.shafts.push({
        group: grp,
        mat,
        localX: Math.cos(a) * distFrac,
        localZ: Math.sin(a) * distFrac,
        width: 5.5 + hash1D(i, 13171) * 7.5,
        height: 58 + hash1D(i, 13183) * 28,
      });
    }

    // 3 layered low-hanging cool blue-sage ground mist sheets clinging to ferns
    const mistGeo = new THREE.PlaneGeometry(1, 1);
    mistGeo.rotateX(-Math.PI / 2);
    const layerDefs = [
      { h: 1.5, scale: 2.25, color: 0xb4c8c4 },
      { h: 3.4, scale: 2.05, color: 0xa2b8bc },
      { h: 6.2, scale: 1.85, color: 0x90a8b4 },
    ];
    for (let i = 0; i < layerDefs.length; i++) {
      const def = layerDefs[i];
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uOpacity: { value: 0 },
          uTime: { value: 0 },
          uLayer: { value: i + 1 },
          uColor: { value: new THREE.Color(def.color) },
        },
        vertexShader: MIST_VERT,
        fragmentShader: MIST_FRAG,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(mistGeo, mat);
      this.fxGroup.add(mesh);
      this.mistLayers.push({ mesh, mat, heightOffset: def.h, scaleMult: def.scale });
    }

    // Subtle cool silver-gold dust/spore motes drifting silently in the cathedral shafts
    const sporeCount = 96;
    const pos = new Float32Array(sporeCount * 3);
    const seeds = new Float32Array(sporeCount);
    for (let i = 0; i < sporeCount; i++) {
      this.spores.push({
        angle: hash1D(i, 13217) * Math.PI * 2,
        radFrac: Math.sqrt(hash1D(i, 13229)) * 0.9,
        heightOffset: 0.9 + hash1D(i, 13241) * 18.0,
        phase: hash1D(i, 13259) * Math.PI * 2,
        speed: 0.02 + hash1D(i, 13267) * 0.045,
      });
      seeds[i] = hash1D(i, 13291);
    }
    const sporeGeo = new THREE.BufferGeometry();
    this.sporePosAttr = new THREE.BufferAttribute(pos, 3);
    sporeGeo.setAttribute('position', this.sporePosAttr);
    sporeGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    this.sporeMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uOpacity: { value: 0 },
        uColor: { value: new THREE.Color(0xe3ebe0) },
      },
      vertexShader: SPORE_VERT,
      fragmentShader: SPORE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.sporePoints = new THREE.Points(sporeGeo, this.sporeMat);
    this.sporePoints.frustumCulled = false;
    this.fxGroup.add(this.sporePoints);

    scene.add(this.root);
  }

  private clearStaticMeshes(): void {
    if (this.trunkMesh) {
      this.staticGroup.remove(this.trunkMesh);
      this.trunkMesh.dispose();
      this.trunkMesh = null;
    }
    if (this.crownMesh) {
      this.staticGroup.remove(this.crownMesh);
      this.crownMesh.dispose();
      this.crownMesh = null;
    }
    if (this.logMesh) {
      this.staticGroup.remove(this.logMesh);
      this.logMesh.dispose();
      this.logMesh = null;
    }
  }

  setBasins(sites: ReadonlyArray<RedwoodBasinSite>): void {
    this.builtBasins = sites.map((site) => {
      const pillars = generateRedwoodPillars(site);
      const logs = generateRedwoodLogs(site, pillars);
      return { site, pillars, logs };
    });
    this.lastGroundSig = '';
    this.rebuildStaticGeometry();
  }

  getBasins(): ReadonlyArray<RedwoodBasinSite> {
    return this.builtBasins.map((b) => b.site);
  }

  private rebuildStaticGeometry(): void {
    this.clearStaticMeshes();
    let totalPillars = 0;
    let totalLogs = 0;
    for (const b of this.builtBasins) {
      totalPillars += b.pillars.length;
      totalLogs += b.logs.length;
    }
    if (totalPillars === 0) return;

    this.trunkMesh = new THREE.InstancedMesh(this.trunkGeo, this.trunkMat, totalPillars);
    this.crownMesh = new THREE.InstancedMesh(this.crownGeo, this.crownMat, totalPillars);
    this.trunkMesh.name = 'redwood-trunks-inst';
    this.crownMesh.name = 'redwood-crowns-inst';

    let pIdx = 0;
    for (const b of this.builtBasins) {
      const fallbackY = this.sampler.heightAt(b.site.cx, b.site.cz) ?? 0;
      for (const p of b.pillars) {
        // Sink flared root buttress slightly (-1.2m) so trunks sit rock-solid even on gentle slopes
        const gy = (this.sampler.heightAt(p.x, p.z) ?? fallbackY) - 1.2;

        _dummy.position.set(p.x, gy, p.z);
        _dummy.rotation.set(0, p.yaw, 0);
        _dummy.scale.set(p.baseRadiusM, p.heightM, p.baseRadiusM);
        _dummy.updateMatrix();
        this.trunkMesh.setMatrixAt(pIdx, _dummy.matrix);

        // Subtle warm cinnamon vs rich russet bark tint per ancient pillar
        _colorTmp.setRGB(
          0.90 + p.tint * 0.22,
          0.74 + p.tint * 0.16,
          0.66 + p.tint * 0.12,
        );
        this.trunkMesh.setColorAt(pIdx, _colorTmp);

        // High canopy boughs begin high overhead (no low clutter blocking cathedral sightlines)
        const crownY = gy + p.heightM * p.crownStartFrac;
        const crownH = p.heightM * (1.0 - p.crownStartFrac + 0.14);
        const crownR = p.isAncient ? p.baseRadiusM * 3.4 + 3.5 : p.baseRadiusM * 3.0 + 2.8;
        _dummy.position.set(p.x, crownY, p.z);
        _dummy.rotation.set(0, p.yaw + 0.5, 0);
        _dummy.scale.set(crownR, crownH, crownR);
        _dummy.updateMatrix();
        this.crownMesh.setMatrixAt(pIdx, _dummy.matrix);

        _colorTmp.setRGB(
          0.78 + p.tint * 0.26,
          0.92 + p.tint * 0.18,
          0.72 + p.tint * 0.20,
        );
        this.crownMesh.setColorAt(pIdx, _colorTmp);
        pIdx++;
      }
    }
    this.trunkMesh.instanceMatrix.needsUpdate = true;
    this.crownMesh.instanceMatrix.needsUpdate = true;
    if (this.trunkMesh.instanceColor) this.trunkMesh.instanceColor.needsUpdate = true;
    if (this.crownMesh.instanceColor) this.crownMesh.instanceColor.needsUpdate = true;
    this.trunkMesh.computeBoundingSphere();
    this.crownMesh.computeBoundingSphere();
    this.staticGroup.add(this.trunkMesh, this.crownMesh);

    if (totalLogs > 0) {
      this.logMesh = new THREE.InstancedMesh(this.logGeo, this.logMat, totalLogs);
      this.logMesh.name = 'redwood-fallen-logs';
      let lIdx = 0;
      for (const b of this.builtBasins) {
        const fallbackY = this.sampler.heightAt(b.site.cx, b.site.cz) ?? 0;
        for (const l of b.logs) {
          const gy = this.sampler.heightAt(l.x, l.z) ?? fallbackY;
          _dummy.position.set(l.x, gy + l.radM * 0.42, l.z);
          _dummy.rotation.set(l.tilt, l.yaw, Math.PI * 0.5);
          _dummy.scale.set(l.radM, l.lenM, l.radM);
          _dummy.updateMatrix();
          this.logMesh.setMatrixAt(lIdx++, _dummy.matrix);
        }
      }
      this.logMesh.instanceMatrix.needsUpdate = true;
      this.logMesh.computeBoundingSphere();
      this.staticGroup.add(this.logMesh);
    }
  }

  /**
   * Appends solid trunk colliders for nearby colossal redwood pillars so the player
   * cannot pass through giant trunks while walking freely around flared root buttresses.
   */
  collectNearbyTrunks(px: number, pz: number, radiusM: number, out: TrunkCollider[]): void {
    const pad = radiusM + 6;
    for (let bi = 0; bi < this.builtBasins.length; bi++) {
      const b = this.builtBasins[bi];
      const reach = b.site.radiusM * b.site.aspect * 1.3 + pad;
      if (Math.hypot(px - b.site.cx, pz - b.site.cz) > reach) continue;
      for (let pi = 0; pi < b.pillars.length; pi++) {
        const p = b.pillars[pi];
        const dx = p.x - px;
        const dz = p.z - pz;
        if (dx * dx + dz * dz <= pad * pad) {
          out.push({ x: p.x, z: p.z, radius: p.collRadiusM });
        }
      }
    }
  }

  update(
    elapsed: number,
    sunElevationDeg: number,
    cameraPos: THREE.Vector3,
    sunDir: THREE.Vector3,
    isTerrain: boolean,
  ): void {
    this.staticGroup.visible = isTerrain && this.builtBasins.length > 0;
    if (!isTerrain || this.builtBasins.length === 0) {
      this.fxGroup.visible = false;
      this.activeSiteId = -1;
      return;
    }

    // Re-seat streamed trunks when newly loaded DEM height becomes available beneath any basin
    if (this.builtBasins.length > 0) {
      let sig = `${this.builtBasins.length}`;
      let anyReady = false;
      for (let i = 0; i < this.builtBasins.length; i++) {
        const s = this.builtBasins[i].site;
        const h = this.sampler.heightAt(s.cx, s.cz);
        if (h !== null) anyReady = true;
        sig += `:${h === null ? 'n' : h.toFixed(1)}`;
      }
      if (anyReady && sig !== this.lastGroundSig) {
        this.lastGroundSig = sig;
        this.rebuildStaticGeometry();
      }
    }

    // Focus shafts & mist on closest basin within ~460m
    let best: BuiltBasinData | null = null;
    let bestDist = 460;
    for (let i = 0; i < this.builtBasins.length; i++) {
      const b = this.builtBasins[i];
      const d = Math.hypot(b.site.cx - cameraPos.x, b.site.cz - cameraPos.z) - b.site.radiusM * b.site.aspect;
      if (d < bestDist) {
        bestDist = d;
        best = b;
      }
    }

    if (!best) {
      this.fxGroup.visible = false;
      this.activeSiteId = -1;
      return;
    }

    const s = best.site;
    const nd = computeRedwoodNormDist(cameraPos.x, cameraPos.z, s);
    const proximity = 1.0 - clamp((nd - 1.15) / 2.2, 0, 1);
    if (proximity <= 0.01) {
      this.fxGroup.visible = false;
      this.activeSiteId = -1;
      return;
    }

    this.fxGroup.visible = true;
    this.activeSiteId = s.id;

    // Long, mostly vertical sunlit shafts active throughout daylight (softly fading to 0 at night)
    const dayShafts = clamp((sunElevationDeg + 2.0) / 14.0, 0, 1);
    const shaftIntensity = proximity * dayShafts;

    _shaftDir.set(sunDir.x * 0.25, Math.max(0.84, Math.abs(sunDir.y)), sunDir.z * 0.25).normalize();
    _quat.setFromUnitVectors(_up, _shaftDir);

    const spanX = s.radiusM * s.aspect;
    const spanZ = s.radiusM;
    const ca = Math.cos(s.angle);
    const sa = Math.sin(s.angle);
    const centerY = this.sampler.heightAt(s.cx, s.cz) ?? 0;

    for (let i = 0; i < this.shafts.length; i++) {
      const sh = this.shafts[i];
      const lx = sh.localX * spanX;
      const lz = sh.localZ * spanZ;
      const wx = s.cx + lx * ca - lz * sa;
      const wz = s.cz + lx * sa + lz * ca;
      const gy = this.sampler.heightAt(wx, wz) ?? centerY;
      sh.group.position.set(wx, gy - 1.0, wz);
      sh.group.quaternion.copy(_quat);
      sh.group.scale.set(sh.width, sh.height, sh.width);
      sh.mat.uniforms.uIntensity.value = shaftIntensity;
      sh.mat.uniforms.uTime.value = elapsed;
    }

    // Soft cool blue-sage mist clinging to ferns all day (heavier at dawn/dusk/cool air!)
    const mistStrength = proximity * clamp(0.11 + (1.0 - dayShafts * 0.35) * 0.06, 0.08, 0.17);
    for (let i = 0; i < this.mistLayers.length; i++) {
      const layer = this.mistLayers[i];
      layer.mesh.position.set(s.cx, centerY + layer.heightOffset, s.cz);
      layer.mesh.rotation.set(0, -s.angle + i * 0.7, 0);
      layer.mesh.scale.set(spanX * layer.scaleMult, 1, spanZ * layer.scaleMult);
      layer.mat.uniforms.uOpacity.value = mistStrength * (1.0 - i * 0.22);
      layer.mat.uniforms.uTime.value = elapsed;
    }

    // Slow drifting cool-silver forest spores
    const arr = this.sporePosAttr.array as Float32Array;
    for (let i = 0; i < this.spores.length; i++) {
      const sp = this.spores[i];
      const a = sp.angle + elapsed * sp.speed;
      const r = sp.radFrac * (0.92 + 0.08 * Math.sin(elapsed * 0.25 + sp.phase));
      const lx = Math.cos(a) * spanX * r;
      const lz = Math.sin(a) * spanZ * r;
      const wx = s.cx + lx * ca - lz * sa;
      const wz = s.cz + lx * sa + lz * ca;
      const gy = this.sampler.heightAt(wx, wz) ?? centerY;
      arr[i * 3] = wx;
      arr[i * 3 + 1] = gy + sp.heightOffset + Math.sin(elapsed * 0.5 + sp.phase) * 0.45;
      arr[i * 3 + 2] = wz;
    }
    this.sporePosAttr.needsUpdate = true;
    this.sporeMat.uniforms.uTime.value = elapsed;
    this.sporeMat.uniforms.uOpacity.value = proximity * (0.45 + 0.55 * dayShafts);
  }

  getActiveSiteId(): number {
    return this.activeSiteId;
  }

  dispose(): void {
    this.clearStaticMeshes();
    this.root.parent?.remove(this.root);
    this.barkTex.dispose();
    this.trunkGeo.dispose();
    this.crownGeo.dispose();
    this.logGeo.dispose();
    this.trunkMat.dispose();
    this.crownMat.dispose();
    this.logMat.dispose();
    this.shaftGeo.dispose();
    for (const sh of this.shafts) sh.mat.dispose();
    for (const m of this.mistLayers) {
      m.mesh.geometry.dispose();
      m.mat.dispose();
    }
    this.sporePoints.geometry.dispose();
    this.sporeMat.dispose();
  }
}
