/**
 * Bayer-dithered sky gradient dome plus crisp pixel sun disc (with soft dithered glow)
 * and pixel moon disc masked by real synodic moon phase.
 */

import * as THREE from 'three';
import type { DayKeyframeConfig } from '../../config';
import type { CelestialState } from '../celestial';

const DOME_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const DOME_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uFog;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uMoonDir;
uniform float uMoonPhase;
uniform float uNightFactor;
varying vec3 vDir;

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

void main() {
  vec3 dir = normalize(vDir);
  float b = bayer4(gl_FragCoord.xy);
  float h = clamp(dir.y, 0.0, 1.0);

  // PS2-era crisp sky dome gradient with subtle ordered dithering to prevent harsh banding
  float grad = clamp(pow(h, 0.62) + b * 0.045, 0.0, 1.0);
  grad = floor(grad * 14.0 + 0.5) / 14.0;
  vec3 sky = mix(uHorizon, uZenith, grad);

  // Warm atmospheric horizon scatter only near true sunrise/sunset
  float sunCos = max(dot(dir, normalize(uSunDir)), 0.0);
  float horizonBand = pow(1.0 - h, 3.6);
  float lowSunGlow = (1.0 - smoothstep(0.0, 0.28, max(uSunDir.y, 0.0))) * (1.0 - uNightFactor * 0.85);
  sky += uSunColor * pow(sunCos, 6.0) * horizonBand * (0.10 + lowSunGlow * 0.38);

  // Crisp pixel sun disc + dithered outer halo
  float sunVis = smoothstep(-0.06, 0.04, uSunDir.y);
  float sunHalo = pow(sunCos, 42.0) * 0.45 * sunVis;
  float sunDisc = step(0.9985, dot(dir, normalize(uSunDir)) + b * 0.0005) * sunVis;
  sky += uSunColor * (sunHalo + sunDisc * 1.45);

  // Crisp pixel moon disc with synodic phase shadow
  vec3 mDir = normalize(uMoonDir);
  float mDot = dot(dir, mDir);
  float moonVis = smoothstep(-0.05, 0.08, mDir.y) * smoothstep(0.08, 0.55, uNightFactor + 0.25);
  if (mDot > 0.9974 && moonVis > 0.01) {
    vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), mDir));
    vec3 up = cross(mDir, right);
    vec2 lp = vec2(dot(dir - mDir, right), dot(dir - mDir, up)) / 0.052;
    float r2 = dot(lp, lp);
    if (r2 < 1.0) {
      float z = sqrt(max(0.0, 1.0 - r2));
      float pa = (uMoonPhase - 0.5) * 6.2831853;
      vec3 litDir = vec3(sin(pa), 0.08, cos(pa));
      float lit = dot(normalize(vec3(lp.x, lp.y, z)), normalize(litDir));
      float craters = 0.86 + 0.14 * sin(lp.x * 11.0) * cos(lp.y * 9.0 + lp.x * 5.0);
      vec3 moonCol = vec3(0.84, 0.90, 1.0) * craters;
      float phaseMask = smoothstep(-0.08, 0.12, lit + b * 0.08);
      vec3 earthshine = sky * 0.85 + vec3(0.04, 0.06, 0.12);
      sky = mix(sky, mix(earthshine, moonCol, phaseMask), moonVis);
    }
  } else if (mDot > 0.97 && moonVis > 0.01) {
    sky += vec3(0.35, 0.45, 0.72) * pow(max(mDot, 0.0), 64.0) * 0.22 * moonVis;
  }

  // Blend cleanly below the horizon into palette fog
  float below = smoothstep(0.05, -0.05, dir.y);
  sky = mix(sky, uFog, below);

  gl_FragColor = vec4(sky, 1.0);
}
`;

export class SkyDome {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;

  constructor() {
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uZenith: { value: new THREE.Color(0x4a86d0) },
        uHorizon: { value: new THREE.Color(0xbcd4e8) },
        uFog: { value: new THREE.Color(0xc8d8e4) },
        uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.3) },
        uSunColor: { value: new THREE.Color(0xffe2b0) },
        uMoonDir: { value: new THREE.Vector3(-0.4, -0.7, -0.3) },
        uMoonPhase: { value: 0.5 },
        uNightFactor: { value: 0 },
      },
      vertexShader: DOME_VERT,
      fragmentShader: DOME_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(9800, 20, 12), this.mat);
    this.mesh.renderOrder = -12;
  }

  update(pal: DayKeyframeConfig, cel: CelestialState): void {
    this.mat.uniforms.uZenith.value.setHex(pal.zenith);
    this.mat.uniforms.uHorizon.value.setHex(pal.horizon);
    this.mat.uniforms.uFog.value.setHex(pal.fog);
    this.mat.uniforms.uSunColor.value.setHex(pal.lightColor);
    this.mat.uniforms.uSunDir.value.set(cel.sunDir.x, cel.sunDir.y, cel.sunDir.z);
    this.mat.uniforms.uMoonDir.value.set(cel.moonDir.x, cel.moonDir.y, cel.moonDir.z);
    this.mat.uniforms.uMoonPhase.value = cel.moonPhase;
    this.mat.uniforms.uNightFactor.value = cel.nightFactor;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
