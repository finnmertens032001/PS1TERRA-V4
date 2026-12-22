/**
 * Single fullscreen PSX post-process pass (retuned for bright warm PS2-era day):
 * - Nearest-neighbor upscale from low-res render target
 * - Dynamic exposure + gamma lift so midtones pop & nights stay readable
 * - Saturation boost (~1.2x) keeping colors warm & alive (no grey washout)
 * - Subtle film noise (<=3%), Bayer 4x4 dither (~28%), 6-bit quantization, NO vignette
 */

import * as THREE from 'three';
import type { AppConfig } from '../config';
import type { LowResTarget } from './renderTarget';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tDiffuse;
uniform vec2 uInternalRes;
uniform float uDitherStrength;
uniform float uQuantSteps;
uniform float uExposureLift;
uniform float uGammaLift;
uniform float uSaturation;
uniform float uGrainStrength;
uniform float uTime;
uniform float uUnderwater;
uniform float uUnderwaterDepth;
uniform float uUnderwaterNight;
uniform float uUnderwaterWobble;
uniform float uUnderwaterAbsorbDepth;
uniform float uGladeAura;
varying vec2 vUv;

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

float grainHash(vec2 p, float t) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031 + t * 0.0173);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z) - 0.5;
}

void main() {
  vec2 uv = vUv;
  if (uUnderwater > 0.001) {
    float w = uUnderwaterWobble * uUnderwater;
    uv.x += sin(uv.y * 14.0 + uTime * 2.1) * w + sin(uv.y * 29.0 - uTime * 1.4) * (w * 0.35);
    uv.y += cos(uv.x * 11.0 + uTime * 1.7) * (w * 0.85);
    uv = clamp(uv, vec2(0.001), vec2(0.999));
  }
  vec2 px = floor(uv * uInternalRes) + 0.5;
  vec3 col = texture2D(tDiffuse, px / uInternalRes).rgb;

  // Underwater Beer-Lambert red-first absorption & depth/night darkening
  if (uUnderwater > 0.001) {
    float dNorm = max(0.0, uUnderwaterDepth) / max(1.0, uUnderwaterAbsorbDepth);
    vec3 absorb = exp(-vec3(2.35, 0.72, 0.34) * dNorm * 1.25);
    vec3 deepTint = mix(vec3(0.06, 0.23, 0.28), vec3(0.012, 0.04, 0.07), clamp(uUnderwaterNight, 0.0, 1.0));
    float tintMix = clamp(1.0 - exp(-dNorm * 0.9), 0.0, 0.78);
    vec3 uwCol = col * mix(vec3(1.0), absorb, 0.85);
    uwCol = mix(uwCol, deepTint, tintMix * 0.55);
    float depthDark = mix(0.96, 0.50, clamp(dNorm * 0.65, 0.0, 1.0));
    float nightDark = mix(1.0, 0.55, clamp(uUnderwaterNight, 0.0, 1.0));
    uwCol *= depthDark * nightDark;
    col = mix(col, uwCol, uUnderwater);
  }

  // Exposure + linear-to-display gamma lift so sunny days feel bright and nights readable
  col = max(col * uExposureLift, vec3(0.0));
  col = pow(clamp(col, 0.0, 1.0), vec3(0.4545 * uGammaLift));

  // Restore lively warmth & color separation without losing earthy feel
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  float effSat = uSaturation * (1.0 + uGladeAura * 0.24);
  col = clamp(mix(vec3(lum), col, effSat), 0.0, 1.0);

  // Sunny Glade Golden Hour nostalgic glow (strictly dormant outside glade or outside Golden Hour)
  if (uGladeAura > 0.005) {
    vec3 warmGold = vec3(1.04, 0.96, 0.80);
    col = clamp(col * mix(vec3(1.0), warmGold, uGladeAura * 0.42), 0.0, 1.0);
    // Soft nostalgic sun-bloom lift on bright sunlit highlights
    float hi = smoothstep(0.55, 1.0, lum);
    col = clamp(col + vec3(0.11, 0.09, 0.03) * hi * uGladeAura, 0.0, 1.0);
  }

  // Subtle film noise (capped <= 3%)
  col += grainHash(px, floor(uTime * 16.0)) * uGrainStrength;

  // Ordered Bayer 4x4 dither + 6-bit quantization
  float dither = bayer4(px) * (uDitherStrength / uQuantSteps);
  col = floor((clamp(col + dither, 0.0, 1.0)) * uQuantSteps + 0.5) / uQuantSteps;

  gl_FragColor = vec4(col, 1.0);
}
`;

export class PostProcessPass {
  private readonly target: LowResTarget;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;

  constructor(target: LowResTarget, cfg: AppConfig) {
    this.target = target;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: target.target.texture },
        uInternalRes: { value: new THREE.Vector2(target.width, target.height) },
        uDitherStrength: { value: cfg.DITHER_STRENGTH },
        uQuantSteps: { value: (1 << cfg.QUANTIZE_BITS) - 1 },
        uExposureLift: { value: cfg.EXPOSURE_LIFT },
        uGammaLift: { value: cfg.GAMMA_LIFT },
        uSaturation: { value: cfg.SATURATION },
        uGrainStrength: { value: cfg.FILM_GRAIN_STRENGTH },
        uTime: { value: 0 },
        uUnderwater: { value: 0 },
        uUnderwaterDepth: { value: 0 },
        uUnderwaterNight: { value: 0 },
        uUnderwaterWobble: { value: cfg.UNDERWATER_WOBBLE_STRENGTH },
        uUnderwaterAbsorbDepth: { value: cfg.UNDERWATER_ABSORPTION_DEPTH_M },
        uGladeAura: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.scene.add(this.quad);
  }

  setFrameExposure(exposure: number): void {
    this.material.uniforms.uExposureLift.value = exposure;
  }

  updateConfig(cfg: AppConfig): void {
    this.material.uniforms.uInternalRes.value.set(this.target.width, this.target.height);
    this.material.uniforms.uDitherStrength.value = cfg.DITHER_STRENGTH;
    this.material.uniforms.uQuantSteps.value = (1 << cfg.QUANTIZE_BITS) - 1;
    this.material.uniforms.uExposureLift.value = cfg.EXPOSURE_LIFT;
    this.material.uniforms.uGammaLift.value = cfg.GAMMA_LIFT;
    this.material.uniforms.uSaturation.value = cfg.SATURATION;
    this.material.uniforms.uGrainStrength.value = cfg.FILM_GRAIN_STRENGTH;
    this.material.uniforms.uUnderwaterWobble.value = cfg.UNDERWATER_WOBBLE_STRENGTH;
    this.material.uniforms.uUnderwaterAbsorbDepth.value = cfg.UNDERWATER_ABSORPTION_DEPTH_M;
  }

  setUnderwater(amount: number, depthM: number, nightFactor: number, cfg: AppConfig): void {
    const u = Math.max(0, Math.min(1, amount));
    this.material.uniforms.uUnderwater.value = u;
    this.material.uniforms.uUnderwaterDepth.value = u > 0 ? Math.max(0, depthM) : 0;
    this.material.uniforms.uUnderwaterNight.value = u > 0 ? Math.max(0, Math.min(1, nightFactor)) : 0;
    this.material.uniforms.uUnderwaterWobble.value = cfg.UNDERWATER_WOBBLE_STRENGTH;
    this.material.uniforms.uUnderwaterAbsorbDepth.value = cfg.UNDERWATER_ABSORPTION_DEPTH_M;
  }

  setGladeAura(aura01: number): void {
    this.material.uniforms.uGladeAura.value = Math.max(0, Math.min(1, aura01));
  }

  setTime(t: number): void {
    this.material.uniforms.uTime.value = t;
  }

  render(renderer: THREE.WebGLRenderer, canvasW: number, canvasH: number): void {
    const vp = this.target.computeLetterboxViewport(canvasW, canvasH);
    renderer.setRenderTarget(null);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, canvasW, canvasH);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, true, false);
    renderer.setViewport(vp.x, vp.y, vp.w, vp.h);
    renderer.render(this.scene, this.camera);
    renderer.setViewport(0, 0, canvasW, canvasH);
  }

  dispose(): void {
    this.quad.geometry.dispose();
    this.material.dispose();
  }
}
