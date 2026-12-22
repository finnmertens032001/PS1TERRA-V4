/**
 * Single-draw-call ambient particles (max ~180):
 * - Daytime: drifting sunlit dust/pollen + fluttering pastel butterflies
 * - Nighttime: warm blinking fireflies hovering near terrain & water
 */

import * as THREE from 'three';
import { hash1D } from '../../core/noise';
import type { WeatherState } from '../weather';

const PART_VERT = /* glsl */ `
attribute float aSeed;
attribute float aSize;
uniform float uTime;
uniform float uNightFactor;
varying float vAlpha;
varying vec3 vColor;

void main() {
  vColor = color;
  float pulse = 0.45 + 0.55 * sin(uTime * (2.0 + aSeed * 4.0) + aSeed * 37.0);
  vAlpha = mix(0.32, pulse * 0.85, uNightFactor);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp(aSize * (28.0 / max(10.0, -mv.z)), 1.0, mix(1.6, 2.2, uNightFactor));
}
`;

const PART_FRAG = /* glsl */ `
precision highp float;
varying float vAlpha;
varying vec3 vColor;
void main() {
  if (vAlpha < 0.08) discard;
  gl_FragColor = vec4(vColor, vAlpha);
}
`;

interface ParticleState {
  ox: number;
  oy: number;
  oz: number;
  phase: number;
  kind: 'pollen' | 'butterfly';
}

export class AmbientParticles {
  private readonly points: THREE.Points;
  private readonly mat: THREE.ShaderMaterial;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;
  private readonly items: ParticleState[] = [];
  private readonly count: number;
  private modeNight = false;

  constructor(scene: THREE.Scene, maxCount = 180) {
    this.count = Math.max(24, Math.min(200, maxCount));
    const pos = new Float32Array(this.count * 3);
    const col = new Float32Array(this.count * 3);
    const seeds = new Float32Array(this.count);
    const sizes = new Float32Array(this.count);

    for (let i = 0; i < this.count; i++) {
      const kind = i % 6 === 0 ? 'butterfly' : 'pollen';
      this.items.push({
        ox: (hash1D(i, 8101) - 0.5) * 66,
        oy: hash1D(i, 8111) * 14 - 1.5,
        oz: (hash1D(i, 8117) - 0.5) * 66,
        phase: hash1D(i, 8123) * Math.PI * 2,
        kind,
      });
      seeds[i] = hash1D(i, 8147);
      sizes[i] = kind === 'butterfly' ? 2.2 : 1.25;
    }

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(pos, 3);
    this.colAttr = new THREE.BufferAttribute(col, 3);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('color', this.colAttr);
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));

    this.mat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uNightFactor: { value: 0 } },
      vertexShader: PART_VERT,
      fragmentShader: PART_FRAG,
      transparent: true,
      depthWrite: false,
      vertexColors: true,
    });

    this.points = new THREE.Points(geo, this.mat);
    this.points.frustumCulled = false;
    this.points.name = 'life-particles';
    scene.add(this.points);
    this.recolor(false);
  }

  private recolor(night: boolean): void {
    this.modeNight = night;
    const arr = this.colAttr.array as Float32Array;
    for (let i = 0; i < this.count; i++) {
      const it = this.items[i];
      if (night) {
        // Warm yellow-lime fireflies
        arr[i * 3] = 0.85;
        arr[i * 3 + 1] = 1.0;
        arr[i * 3 + 2] = 0.42;
      } else if (it.kind === 'butterfly') {
        const hue = i % 3;
        arr[i * 3] = hue === 0 ? 0.98 : hue === 1 ? 0.95 : 0.72;
        arr[i * 3 + 1] = hue === 0 ? 0.82 : hue === 1 ? 0.95 : 0.88;
        arr[i * 3 + 2] = hue === 0 ? 0.35 : hue === 1 ? 0.85 : 1.0;
      } else {
        // Subtle sunlit warm pollen/dust motes
        arr[i * 3] = 0.86;
        arr[i * 3 + 1] = 0.82;
        arr[i * 3 + 2] = 0.62;
      }
    }
    this.colAttr.needsUpdate = true;
  }

  update(
    dt: number,
    elapsed: number,
    enabled: boolean,
    playerPos: THREE.Vector3,
    nightFactor: number,
    weather: WeatherState,
  ): void {
    this.points.visible = enabled;
    if (!enabled) return;

    const wantNight = nightFactor > 0.42;
    if (wantNight !== this.modeNight) this.recolor(wantNight);
    this.mat.uniforms.uTime.value = elapsed;
    this.mat.uniforms.uNightFactor.value = nightFactor;

    const arr = this.posAttr.array as Float32Array;
    const windStep = (wantNight ? 0.65 : 2.6) * weather.windSpeed * dt;
    const wx = weather.windDirX * windStep;
    const wz = weather.windDirZ * windStep;
    const span = 66;
    const half = span * 0.5;

    for (let i = 0; i < this.count; i++) {
      const it = this.items[i];
      it.ox += wx;
      it.oz += wz;
      if (it.ox > half) it.ox -= span;
      if (it.ox < -half) it.ox += span;
      if (it.oz > half) it.oz -= span;
      if (it.oz < -half) it.oz += span;

      const bob =
        it.kind === 'butterfly'
          ? Math.sin(elapsed * 4.5 + it.phase) * 0.65 + Math.cos(elapsed * 1.9 + it.phase) * 0.45
          : Math.sin(elapsed * 1.1 + it.phase) * 0.45;
      const flutterX = it.kind === 'butterfly' ? Math.sin(elapsed * 3.1 + it.phase) * 0.9 : 0;

      arr[i * 3] = playerPos.x + it.ox + flutterX;
      arr[i * 3 + 1] = playerPos.y + it.oy + bob;
      arr[i * 3 + 2] = playerPos.z + it.oz;
    }
    this.posAttr.needsUpdate = true;
  }

  dispose(): void {
    this.points.parent?.remove(this.points);
    this.points.geometry.dispose();
    this.mat.dispose();
  }
}
