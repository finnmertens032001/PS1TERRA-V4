/**
 * Dual-layer PS2-era clouds (no ray-marching, no volumetric cost):
 * - Two tileable 256x256 procedural noise DataTextures generated once at startup
 * - Low cumulus plane + high wispy cirrus plane at fixed altitude with perspective
 * - Crossfaded morphing, cheap sun-step directional self-shading, dusk/night tinting,
 *   and horizon fog fade. Exposes noise texture & UV offset for ground cloud shadows.
 */

import * as THREE from 'three';
import type { DayKeyframeConfig } from '../../config';
import { hash2D } from '../../core/noise';
import type { CelestialState } from '../celestial';
import type { WeatherState } from '../weather';

function tileableValueNoise(x: number, y: number, period: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const x0 = ((xi % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y0 = ((yi % period) + period) % period;
  const y1 = (y0 + 1) % period;
  const a = hash2D(x0, y0, seed);
  const b = hash2D(x1, y0, seed);
  const c = hash2D(x0, y1, seed);
  const d = hash2D(x1, y1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function buildTileableNoiseTex(size: number, seed: number, basePeriod: number): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0;
      let amp = 0.5;
      let norm = 0;
      let period = basePeriod;
      for (let o = 0; o < 4; o++) {
        sum += tileableValueNoise((x / size) * period, (y / size) * period, period, seed + o * 37) * amp;
        norm += amp;
        amp *= 0.5;
        period *= 2;
      }
      const n = Math.max(0, Math.min(255, Math.round((sum / norm) * 255)));
      const i = (y * size + x) * 4;
      data[i] = n;
      data[i + 1] = n;
      data[i + 2] = n;
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

const CLOUD_VERT = /* glsl */ `
varying vec2 vLocalXZ;
void main() {
  vLocalXZ = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const CLOUD_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uNoiseA;
uniform sampler2D uNoiseB;
uniform vec2 uOffset;
uniform vec2 uMorphOffset;
uniform float uScale;
uniform float uCoverage;
uniform float uMorphMix;
uniform float uSoftness;
uniform vec2 uSunStep;
uniform vec3 uLitColor;
uniform vec3 uShadowColor;
uniform vec3 uFogColor;
uniform float uOpacity;
uniform float uFadeRadius;
uniform float uUseMorph;
varying vec2 vLocalXZ;

float bayer4(vec2 p) {
  vec2 m = mod(floor(p), 4.0);
  int idx = int(m.y) * 4 + int(m.x);
  if (idx == 0) return 0.0 / 16.0 - 0.5;
  if (idx == 1) return 8.0 / 16.0 - 0.5;
  if (idx == 2) return 2.0 / 16.0 - 0.5;
  if (idx == 3) return 10.0 / 16.0 - 0.5;
  if (idx == 4) return 12.0 / 16.0 - 0.5;
  if (idx == 5) return 4.0 / 16.0 - 0.5;
  if (idx == 6) return 14.0 / 16.0 - 0.5;
  if (idx == 7) return 6.0 / 16.0 - 0.5;
  if (idx == 8) return 3.0 / 16.0 - 0.5;
  if (idx == 9) return 11.0 / 16.0 - 0.5;
  if (idx == 10) return 1.0 / 16.0 - 0.5;
  if (idx == 11) return 9.0 / 16.0 - 0.5;
  if (idx == 12) return 15.0 / 16.0 - 0.5;
  if (idx == 13) return 7.0 / 16.0 - 0.5;
  if (idx == 14) return 13.0 / 16.0 - 0.5;
  return 5.0 / 16.0 - 0.5;
}

float sampleDensity(vec2 uv) {
  float a = texture2D(uNoiseA, uv).r;
  if (uUseMorph < 0.5) return a;
  float b = texture2D(uNoiseB, uv * 1.15 + uMorphOffset).r;
  return mix(a, b, uMorphMix);
}

void main() {
  vec2 uv = vLocalXZ * uScale + uOffset;
  float thresh = mix(0.76, 0.24, clamp(uCoverage, 0.0, 1.0));
  float d = sampleDensity(uv);
  float alpha = smoothstep(thresh, thresh + uSoftness, d);
  if (alpha < 0.02) discard;

  // Cheap one-tap directional self-shading toward the sun
  float dSun = sampleDensity(uv + uSunStep);
  float shade = clamp(0.62 + (d - dSun) * 3.8, 0.0, 1.0);
  shade = clamp(shade + bayer4(gl_FragCoord.xy) * 0.09, 0.0, 1.0);
  vec3 col = mix(uShadowColor, uLitColor, shade);

  // Fade cleanly into horizon fog near plane rim
  float dist = length(vLocalXZ) / uFadeRadius;
  float hFade = 1.0 - smoothstep(0.45, 0.96, dist);
  col = mix(uFogColor, col, clamp(hFade * 1.2, 0.0, 1.0));
  gl_FragColor = vec4(col, alpha * hFade * uOpacity);
}
`;

export const CLOUD_SHADOW_WORLD_SCALE = 0.00024;

export class CloudLayers {
  readonly group = new THREE.Group();
  readonly shadowNoiseTex: THREE.DataTexture;
  readonly shadowOffset = new THREE.Vector2(0, 0);
  private readonly noiseB: THREE.DataTexture;
  private readonly cumulusMesh: THREE.Mesh;
  private readonly cumulusMat: THREE.ShaderMaterial;
  private readonly cirrusMesh: THREE.Mesh;
  private readonly cirrusMat: THREE.ShaderMaterial;
  private detailLevel: 0 | 1 | 2 = 2;
  private elapsed = 0;

  constructor() {
    this.shadowNoiseTex = buildTileableNoiseTex(256, 4111, 5);
    this.noiseB = buildTileableNoiseTex(256, 8297, 6);

    this.cumulusMat = this.makeMat(CLOUD_SHADOW_WORLD_SCALE, 0.22, 0.92, 6800);
    this.cumulusMesh = new THREE.Mesh(new THREE.PlaneGeometry(15000, 15000), this.cumulusMat);
    this.cumulusMesh.rotation.x = Math.PI / 2;
    this.cumulusMesh.position.y = 1350;
    this.cumulusMesh.renderOrder = -7;

    this.cirrusMat = this.makeMat(CLOUD_SHADOW_WORLD_SCALE * 0.62, 0.28, 0.42, 7400);
    this.cirrusMesh = new THREE.Mesh(new THREE.PlaneGeometry(16500, 16500), this.cirrusMat);
    this.cirrusMesh.rotation.x = Math.PI / 2;
    this.cirrusMesh.position.y = 2650;
    this.cirrusMesh.renderOrder = -8;

    this.group.add(this.cirrusMesh, this.cumulusMesh);
  }

  private makeMat(scale: number, softness: number, opacity: number, fadeRadius: number): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uNoiseA: { value: this.shadowNoiseTex },
        uNoiseB: { value: this.noiseB },
        uOffset: { value: new THREE.Vector2(0, 0) },
        uMorphOffset: { value: new THREE.Vector2(0, 0) },
        uScale: { value: scale },
        uCoverage: { value: 0.4 },
        uMorphMix: { value: 0.35 },
        uSoftness: { value: softness },
        uSunStep: { value: new THREE.Vector2(0.015, 0.01) },
        uLitColor: { value: new THREE.Color(0xfff4e0) },
        uShadowColor: { value: new THREE.Color(0x88a0bc) },
        uFogColor: { value: new THREE.Color(0xb8d4ea) },
        uOpacity: { value: opacity },
        uFadeRadius: { value: fadeRadius },
        uUseMorph: { value: 1.0 },
      },
      vertexShader: CLOUD_VERT,
      fragmentShader: CLOUD_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
  }

  setDetailLevel(level: 0 | 1 | 2): void {
    this.detailLevel = level;
    this.cumulusMesh.visible = level >= 1;
    this.cirrusMesh.visible = level >= 1;
    this.cumulusMat.uniforms.uUseMorph.value = level >= 2 ? 1.0 : 0.0;
    this.cirrusMat.uniforms.uUseMorph.value = level >= 2 ? 1.0 : 0.0;
  }

  update(
    dt: number,
    enabled: boolean,
    pal: DayKeyframeConfig,
    cel: CelestialState,
    weather: WeatherState,
  ): void {
    this.group.visible = enabled && this.detailLevel > 0;
    if (!this.group.visible) return;
    this.elapsed += dt;

    // Keep shadow offset synced with cumulus world-space UV scroll
    this.shadowOffset.set(
      (weather.cloudOffsetX * CLOUD_SHADOW_WORLD_SCALE) % 1,
      (weather.cloudOffsetZ * CLOUD_SHADOW_WORLD_SCALE) % 1,
    );

    const morphMix = 0.25 + 0.25 * (0.5 + 0.5 * Math.sin(this.elapsed * 0.06));
    const sunDx = cel.sunDir.x * 0.022;
    const sunDz = cel.sunDir.z * 0.022;

    // Lit cloud color tracks warm dusk/dawn light vs crisp noon white vs moonlit blue night
    const lit = new THREE.Color(pal.lightColor).lerp(new THREE.Color(0xffffff), Math.max(0, 0.55 - cel.nightFactor * 0.65));
    const shadow = new THREE.Color(pal.ambientSky).lerp(new THREE.Color(pal.horizon), 0.28).multiplyScalar(0.72 + (1 - cel.nightFactor) * 0.14);
    if (cel.nightFactor > 0.6) {
      lit.lerp(new THREE.Color(0x526898), 0.55);
      shadow.lerp(new THREE.Color(0x16223f), 0.65);
    }

    const cu = this.cumulusMat.uniforms;
    cu.uOffset.value.copy(this.shadowOffset);
    cu.uMorphOffset.value.set(this.elapsed * 0.004, -this.elapsed * 0.0025);
    cu.uCoverage.value = weather.cloudCoverage;
    cu.uMorphMix.value = morphMix;
    cu.uSunStep.value.set(sunDx, sunDz);
    cu.uLitColor.value.copy(lit);
    cu.uShadowColor.value.copy(shadow);
    cu.uFogColor.value.setHex(pal.fog);

    const ci = this.cirrusMat.uniforms;
    ci.uOffset.value.set(
      (this.shadowOffset.x * 0.48 + 0.27) % 1,
      (this.shadowOffset.y * 0.48 + 0.61) % 1,
    );
    ci.uMorphOffset.value.set(-this.elapsed * 0.002, this.elapsed * 0.003);
    ci.uCoverage.value = Math.min(0.65, weather.cloudCoverage * 0.85 + 0.08);
    ci.uMorphMix.value = 1 - morphMix;
    ci.uSunStep.value.set(sunDx * 0.7, sunDz * 0.7);
    ci.uLitColor.value.copy(lit).lerp(new THREE.Color(pal.horizon), 0.25);
    ci.uShadowColor.value.copy(shadow);
    ci.uFogColor.value.setHex(pal.fog);
  }

  dispose(): void {
    this.cumulusMesh.geometry.dispose();
    this.cumulusMat.dispose();
    this.cirrusMesh.geometry.dispose();
    this.cirrusMat.dispose();
    this.shadowNoiseTex.dispose();
    this.noiseB.dispose();
  }
}
