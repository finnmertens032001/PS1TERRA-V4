/**
 * Nighttime starfield (~720 twinkling pixel points) plus an optional faint
 * dithered Milky Way band arching overhead. Hidden during full daylight.
 */

import * as THREE from 'three';
import { hash1D } from '../../core/noise';

const STAR_VERT = /* glsl */ `
attribute float aSeed;
attribute float aSize;
uniform float uTime;
uniform float uOpacity;
varying float vAlpha;
varying vec3 vColor;

void main() {
  vColor = color;
  float twinkle = 0.62 + 0.38 * sin(uTime * (1.2 + aSeed * 2.8) + aSeed * 43.0);
  vAlpha = twinkle * uOpacity;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize;
}
`;

const STAR_FRAG = /* glsl */ `
precision highp float;
varying float vAlpha;
varying vec3 vColor;
void main() {
  if (vAlpha < 0.03) discard;
  gl_FragColor = vec4(vColor, vAlpha);
}
`;

export class StarField {
  readonly group = new THREE.Group();
  private readonly starPoints: THREE.Points;
  private readonly starMat: THREE.ShaderMaterial;
  private readonly milkyPoints: THREE.Points;
  private readonly milkyMat: THREE.ShaderMaterial;

  constructor() {
    const count = 720;
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const seeds = new Float32Array(count);
    const sizes = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      const u = hash1D(i, 9001);
      const v = hash1D(i, 9013);
      const theta = u * Math.PI * 2;
      const y = 0.06 + Math.pow(v, 0.72) * 0.94;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const rad = 9100;
      pos[i * 3] = Math.cos(theta) * r * rad;
      pos[i * 3 + 1] = y * rad;
      pos[i * 3 + 2] = Math.sin(theta) * r * rad;

      const tint = hash1D(i, 9029);
      const c = tint < 0.25 ? [0.78, 0.88, 1.0] : tint > 0.82 ? [1.0, 0.91, 0.76] : [0.95, 0.96, 1.0];
      const bright = 0.65 + hash1D(i, 9043) * 0.35;
      col[i * 3] = c[0] * bright;
      col[i * 3 + 1] = c[1] * bright;
      col[i * 3 + 2] = c[2] * bright;
      seeds[i] = hash1D(i, 9059);
      sizes[i] = hash1D(i, 9067) > 0.88 ? 2.0 : 1.0;
    }

    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    starGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    starGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    starGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));

    this.starMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uOpacity: { value: 0 } },
      vertexShader: STAR_VERT,
      fragmentShader: STAR_FRAG,
      transparent: true,
      depthWrite: false,
      vertexColors: true,
      fog: false,
    });
    this.starPoints = new THREE.Points(starGeo, this.starMat);
    this.starPoints.renderOrder = -11;

    // Subtle arched Milky Way band made of soft faint pixel speckles
    const mCount = 340;
    const mPos = new Float32Array(mCount * 3);
    const mCol = new Float32Array(mCount * 3);
    const mSeeds = new Float32Array(mCount);
    const mSizes = new Float32Array(mCount);
    for (let i = 0; i < mCount; i++) {
      const t = (hash1D(i, 9203) - 0.5) * Math.PI;
      const spread = (hash1D(i, 9221) - 0.5) * 0.36;
      const x0 = Math.sin(t);
      const y0 = Math.cos(t);
      const z0 = spread;
      const len = Math.hypot(x0, y0, z0);
      // Tilt band diagonally across sky
      const rx = (x0 / len) * 0.84 - (z0 / len) * 0.54;
      const ry = Math.max(0.04, (y0 / len));
      const rz = (x0 / len) * 0.54 + (z0 / len) * 0.84;
      const rad = 9050;
      mPos[i * 3] = rx * rad;
      mPos[i * 3 + 1] = ry * rad;
      mPos[i * 3 + 2] = rz * rad;
      const dim = 0.22 + (1 - Math.abs(spread) / 0.18) * 0.26;
      mCol[i * 3] = 0.58 * dim;
      mCol[i * 3 + 1] = 0.68 * dim;
      mCol[i * 3 + 2] = 0.96 * dim;
      mSeeds[i] = hash1D(i, 9239);
      mSizes[i] = hash1D(i, 9257) > 0.65 ? 2.0 : 1.0;
    }

    const milkyGeo = new THREE.BufferGeometry();
    milkyGeo.setAttribute('position', new THREE.BufferAttribute(mPos, 3));
    milkyGeo.setAttribute('color', new THREE.BufferAttribute(mCol, 3));
    milkyGeo.setAttribute('aSeed', new THREE.BufferAttribute(mSeeds, 1));
    milkyGeo.setAttribute('aSize', new THREE.BufferAttribute(mSizes, 1));
    this.milkyMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uOpacity: { value: 0 } },
      vertexShader: STAR_VERT,
      fragmentShader: STAR_FRAG,
      transparent: true,
      depthWrite: false,
      vertexColors: true,
      fog: false,
    });
    this.milkyPoints = new THREE.Points(milkyGeo, this.milkyMat);
    this.milkyPoints.renderOrder = -11;

    this.group.add(this.milkyPoints, this.starPoints);
  }

  update(elapsed: number, nightFactor: number, enableStars: boolean, enableMilkyWay: boolean): void {
    const fade = Math.max(0, Math.min(1, (nightFactor - 0.18) / 0.7));
    this.group.visible = enableStars && fade > 0.01;
    if (!this.group.visible) return;
    this.starMat.uniforms.uTime.value = elapsed;
    this.starMat.uniforms.uOpacity.value = fade;
    this.milkyPoints.visible = enableMilkyWay;
    this.milkyMat.uniforms.uTime.value = elapsed * 0.4;
    this.milkyMat.uniforms.uOpacity.value = fade * 0.65;
  }

  dispose(): void {
    this.starPoints.geometry.dispose();
    this.starMat.dispose();
    this.milkyPoints.geometry.dispose();
    this.milkyMat.dispose();
  }
}
