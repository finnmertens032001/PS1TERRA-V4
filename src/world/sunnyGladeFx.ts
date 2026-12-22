/**
 * Sunny Glade Golden Hour atmospheric FX (strictly dormant outside Golden Hour):
 * - Diagonal crepuscular sunbeams (god rays) aligned to the real sun direction
 *   pouring through the framing canopy into the meadow clearing
 * - Soft drifting golden light haze hovering low across the sunlit grass
 * - Luminous golden pollen motes & nostalgic butterflies drifting over the glade
 */

import * as THREE from 'three';
import { clamp } from '../core/math';
import { hash1D } from '../core/noise';
import type { HeightSampler } from '../terrain/heightSampler';
import { computeGladeNormDist, type SunnyGladeSite } from './sunnyGlade';

const RAY_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const RAY_FRAG = /* glsl */ `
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
  // Narrower bright core at the canopy top, spreading gently onto the sunny meadow
  float edge = 1.0 - abs(vUv.x * 2.0 - 1.0);
  float across = pow(clamp(edge, 0.0, 1.0), 2.1);
  // Internal dappled shafts inside each sunbeam curtain
  float stripe = 0.65 + 0.35 * sin(vUv.x * 18.0 + uPhase + sin(uTime * 0.28 + uPhase));
  float vertical = smoothstep(0.0, 0.22, vUv.y) * smoothstep(1.0, 0.42, vUv.y);
  float shimmer = 0.88 + 0.12 * sin(uTime * 0.55 + uPhase * 2.3);
  float alpha = across * stripe * vertical * shimmer * uIntensity * 0.24;
  // Subtle PSX ordered dither softness so additive rays feel native to the low-res target
  float b = (bayer4(gl_FragCoord.xy) - 0.5) * 0.035;
  alpha = clamp(alpha + b * smoothstep(0.02, 0.14, alpha), 0.0, 0.36);
  if (alpha < 0.008) discard;
  gl_FragColor = vec4(uColor * (0.95 + 0.28 * vUv.y), alpha);
}
`;

const MOTE_VERT = /* glsl */ `
attribute float aSeed;
attribute float aSize;
uniform float uTime;
uniform float uIntensity;
varying float vAlpha;
varying vec3 vColor;

void main() {
  vColor = color;
  float pulse = 0.55 + 0.45 * sin(uTime * (1.2 + aSeed * 1.8) + aSeed * 41.0);
  vAlpha = pulse * uIntensity * 0.82;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp(aSize * (34.0 / max(7.0, -mv.z)), 1.5, 4.2);
}
`;

const MOTE_FRAG = /* glsl */ `
precision highp float;
varying float vAlpha;
varying vec3 vColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r = length(c) * 2.0;
  float soft = smoothstep(1.0, 0.15, r);
  if (vAlpha * soft < 0.06) discard;
  gl_FragColor = vec4(vColor, vAlpha * soft);
}
`;

const HAZE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const HAZE_FRAG = /* glsl */ `
precision highp float;
uniform float uIntensity;
uniform float uTime;
uniform vec3 uColor;
varying vec2 vUv;

void main() {
  vec2 d = (vUv - 0.5) * 2.0;
  float dist = length(d);
  // Gentle luminous mist band concentrated in the sunlit basin & inner edge
  float radial = smoothstep(1.0, 0.18, dist);
  float wisp = 0.78 + 0.22 * sin(vUv.x * 12.0 + uTime * 0.22) * cos(vUv.y * 10.0 - uTime * 0.17);
  float alpha = radial * wisp * uIntensity * 0.15;
  if (alpha < 0.008) discard;
  gl_FragColor = vec4(uColor, alpha);
}
`;

interface RayEntry {
  group: THREE.Group;
  mat: THREE.ShaderMaterial;
  localOffsetX: number;
  localOffsetZ: number;
  height: number;
  width: number;
  phase: number;
}

interface MoteEntry {
  angle: number;
  radFrac: number;
  heightOffset: number;
  phase: number;
  speed: number;
  isButterfly: boolean;
}

const _up = new THREE.Vector3(0, 1, 0);
const _sunVec = new THREE.Vector3();
const _quat = new THREE.Quaternion();

export class SunnyGladeFx {
  private readonly root = new THREE.Group();
  private readonly rayGeo: THREE.BufferGeometry;
  private readonly rays: RayEntry[] = [];
  private readonly motePoints: THREE.Points;
  private readonly moteMat: THREE.ShaderMaterial;
  private readonly motePosAttr: THREE.BufferAttribute;
  private readonly motes: MoteEntry[] = [];
  private readonly hazeMesh: THREE.Mesh;
  private readonly hazeMat: THREE.ShaderMaterial;
  private readonly sampler: HeightSampler;
  private activeSiteId = -1;
  private readonly rayCount = 10;

  constructor(scene: THREE.Scene, sampler: HeightSampler) {
    this.sampler = sampler;
    this.root.name = 'sunny-glade-fx';
    this.root.visible = false;

    // Crossed soft sunbeam curtain planes (base at y = 0, canopy top at y = 1)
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
    this.rayGeo = new THREE.BufferGeometry();
    this.rayGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.rayGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

    for (let i = 0; i < this.rayCount; i++) {
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uIntensity: { value: 0 },
          uTime: { value: 0 },
          uPhase: { value: hash1D(i, 9719) * Math.PI * 2 },
          uColor: { value: new THREE.Color(0xffe3a0) },
        },
        vertexShader: RAY_VERT,
        fragmentShader: RAY_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(this.rayGeo, mat);
      const grp = new THREE.Group();
      grp.add(mesh);
      this.root.add(grp);

      const a = (i / this.rayCount) * Math.PI * 2 + hash1D(i, 9733) * 0.45;
      const distFrac = i < 4 ? 0.16 + hash1D(i, 9743) * 0.25 : 0.45 + hash1D(i, 9749) * 0.35;
      this.rays.push({
        group: grp,
        mat,
        localOffsetX: Math.cos(a) * distFrac,
        localOffsetZ: Math.sin(a) * distFrac,
        height: 44 + hash1D(i, 9767) * 26,
        width: 11 + hash1D(i, 9781) * 14,
        phase: hash1D(i, 9787) * Math.PI * 2,
      });
    }

    // Soft floating golden meadow haze sheet
    const hazeGeo = new THREE.PlaneGeometry(1, 1);
    hazeGeo.rotateX(-Math.PI / 2);
    this.hazeMat = new THREE.ShaderMaterial({
      uniforms: {
        uIntensity: { value: 0 },
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(0xffe5a8) },
      },
      vertexShader: HAZE_VERT,
      fragmentShader: HAZE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.hazeMesh = new THREE.Mesh(hazeGeo, this.hazeMat);
    this.root.add(this.hazeMesh);

    // Extra luminous golden dust motes & pastel butterflies drifting over the meadow
    const moteCount = 120;
    const pos = new Float32Array(moteCount * 3);
    const col = new Float32Array(moteCount * 3);
    const seeds = new Float32Array(moteCount);
    const sizes = new Float32Array(moteCount);

    for (let i = 0; i < moteCount; i++) {
      const isButterfly = i % 9 === 0;
      this.motes.push({
        angle: hash1D(i, 9811) * Math.PI * 2,
        radFrac: Math.sqrt(hash1D(i, 9817)) * 0.92,
        heightOffset: isButterfly ? 0.8 + hash1D(i, 9829) * 2.8 : 0.6 + hash1D(i, 9833) * 11.5,
        phase: hash1D(i, 9839) * Math.PI * 2,
        speed: isButterfly ? 0.25 + hash1D(i, 9851) * 0.28 : 0.04 + hash1D(i, 9857) * 0.09,
        isButterfly,
      });
      seeds[i] = hash1D(i, 9871);
      sizes[i] = isButterfly ? 2.8 : 1.7 + hash1D(i, 9883) * 1.4;
      if (isButterfly) {
        const tint = i % 2 === 0;
        col[i * 3] = tint ? 1.0 : 0.98;
        col[i * 3 + 1] = tint ? 0.92 : 0.86;
        col[i * 3 + 2] = tint ? 0.56 : 0.78;
      } else {
        // Warm luminous honey-gold floating pollen motes
        col[i * 3] = 1.0;
        col[i * 3 + 1] = 0.88;
        col[i * 3 + 2] = 0.50;
      }
    }

    const moteGeo = new THREE.BufferGeometry();
    this.motePosAttr = new THREE.BufferAttribute(pos, 3);
    moteGeo.setAttribute('position', this.motePosAttr);
    moteGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    moteGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    moteGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));

    this.moteMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uIntensity: { value: 0 } },
      vertexShader: MOTE_VERT,
      fragmentShader: MOTE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexColors: true,
    });
    this.motePoints = new THREE.Points(moteGeo, this.moteMat);
    this.motePoints.frustumCulled = false;
    this.root.add(this.motePoints);

    scene.add(this.root);
  }

  update(
    elapsed: number,
    goldenFactor: number,
    cameraPos: THREE.Vector3,
    sunDir: THREE.Vector3,
    sites: ReadonlyArray<SunnyGladeSite>,
    isTerrain: boolean,
  ): void {
    if (!isTerrain || goldenFactor <= 0.01 || sites.length === 0) {
      this.root.visible = false;
      return;
    }

    // Focus beams & motes on the closest Sunny Glade within ~380 m
    let best: SunnyGladeSite | null = null;
    let bestDist = 380;
    for (let i = 0; i < sites.length; i++) {
      const s = sites[i];
      const d = Math.hypot(s.cx - cameraPos.x, s.cz - cameraPos.z) - s.radiusM * s.aspect;
      if (d < bestDist) {
        bestDist = d;
        best = s;
      }
    }

    if (!best) {
      this.root.visible = false;
      return;
    }

    const nd = computeGladeNormDist(cameraPos.x, cameraPos.z, best);
    const proximity = 1.0 - clamp((nd - 1.2) / 2.2, 0, 1);
    const intensity = clamp(goldenFactor * proximity, 0, 1);
    if (intensity <= 0.01) {
      this.root.visible = false;
      return;
    }

    this.root.visible = true;

    // Align shafts smoothly along real sun direction (clamped so rays slant dramatically like ref image 1)
    _sunVec.set(sunDir.x, Math.max(0.24, sunDir.y), sunDir.z).normalize();
    _quat.setFromUnitVectors(_up, _sunVec);

    const spanX = best.radiusM * best.aspect;
    const spanZ = best.radiusM;
    const ca = Math.cos(best.angle);
    const sa = Math.sin(best.angle);

    for (let i = 0; i < this.rays.length; i++) {
      const r = this.rays[i];
      const lx = r.localOffsetX * spanX;
      const lz = r.localOffsetZ * spanZ;
      const wx = best.cx + lx * ca - lz * sa;
      const wz = best.cz + lx * sa + lz * ca;
      const gy = this.sampler.heightAt(wx, wz) ?? this.sampler.heightAt(best.cx, best.cz) ?? 0;
      r.group.position.set(wx, gy - 1.5, wz);
      r.group.quaternion.copy(_quat);
      r.group.scale.set(r.width, r.height, r.width);
      r.mat.uniforms.uIntensity.value = intensity;
      r.mat.uniforms.uTime.value = elapsed;
    }

    // Grounded soft golden mist hovering gently across the clearing basin
    const centerY = this.sampler.heightAt(best.cx, best.cz) ?? 0;
    this.hazeMesh.position.set(best.cx, centerY + 3.2, best.cz);
    this.hazeMesh.rotation.set(0, -best.angle, 0);
    this.hazeMesh.scale.set(spanX * 2.15, 1, spanZ * 2.15);
    this.hazeMat.uniforms.uIntensity.value = intensity;
    this.hazeMat.uniforms.uTime.value = elapsed;

    // Drifting golden dust motes & butterflies
    this.activeSiteId = best.id;
    const arr = this.motePosAttr.array as Float32Array;
    for (let i = 0; i < this.motes.length; i++) {
      const m = this.motes[i];
      const a = m.angle + elapsed * m.speed * (m.isButterfly ? 1.1 : 0.35);
      const radW = m.radFrac * (0.9 + 0.1 * Math.sin(elapsed * 0.4 + m.phase));
      const lx = Math.cos(a) * spanX * radW;
      const lz = Math.sin(a) * spanZ * radW;
      const wx = best.cx + lx * ca - lz * sa;
      const wz = best.cz + lx * sa + lz * ca;
      const gy = this.sampler.heightAt(wx, wz) ?? centerY;
      const bob = m.isButterfly
        ? Math.sin(elapsed * 3.8 + m.phase) * 0.55 + Math.cos(elapsed * 1.7 + m.phase) * 0.35
        : Math.sin(elapsed * 0.8 + m.phase) * 0.7;
      arr[i * 3] = wx;
      arr[i * 3 + 1] = gy + m.heightOffset + bob;
      arr[i * 3 + 2] = wz;
    }
    this.motePosAttr.needsUpdate = true;
    this.moteMat.uniforms.uTime.value = elapsed;
    this.moteMat.uniforms.uIntensity.value = intensity;
  }

  getActiveSiteId(): number {
    return this.activeSiteId;
  }

  dispose(): void {
    this.root.parent?.remove(this.root);
    this.rayGeo.dispose();
    for (const r of this.rays) r.mat.dispose();
    this.hazeMesh.geometry.dispose();
    this.hazeMat.dispose();
    this.motePoints.geometry.dispose();
    this.moteMat.dispose();
  }
}
