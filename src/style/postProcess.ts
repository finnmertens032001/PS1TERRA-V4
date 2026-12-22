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
  vec2 px = floor(vUv * uInternalRes) + 0.5;
  vec3 col = texture2D(tDiffuse, px / uInternalRes).rgb;

  // Exposure + linear-to-display gamma lift so sunny days feel bright and nights readable
  col = max(col * uExposureLift, vec3(0.0));
  col = pow(clamp(col, 0.0, 1.0), vec3(0.4545 * uGammaLift));

  // Restore lively warmth & color separation without losing earthy feel
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = clamp(mix(vec3(lum), col, uSaturation), 0.0, 1.0);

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
