/**
 * Low Bayer-dithered dawn mist billboards hovering above valleys and rivers.
 * Smoothly burns off as the morning sun climbs above ~12 deg.
 */

import * as THREE from 'three';
import type { WeatherState } from '../weather';

const MIST_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  vec4 wp = instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const MIST_FRAG = /* glsl */ `
precision highp float;
uniform float uOpacity;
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
  vec2 d = (vUv - 0.5) * 2.0;
  float mask = smoothstep(1.0, 0.1, length(d)) * uOpacity;
  if (mask <= bayer4(gl_FragCoord.xy) * 0.85 + 0.04) discard;
  gl_FragColor = vec4(uColor, 0.42);
}
`;

const _dummy = new THREE.Object3D();

export class MorningMist {
  private readonly mesh: THREE.InstancedMesh;
  private readonly mat: THREE.ShaderMaterial;
  private readonly maxCount = 24;

  constructor(scene: THREE.Scene) {
    const geo = new THREE.PlaneGeometry(58, 58);
    geo.rotateX(-Math.PI / 2);

    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0 },
        uColor: { value: new THREE.Color(0xdce6f0) },
      },
      vertexShader: MIST_VERT,
      fragmentShader: MIST_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    this.mesh = new THREE.InstancedMesh(geo, this.mat, this.maxCount);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.name = 'life-mist';
    scene.add(this.mesh);
  }

  update(
    elapsed: number,
    enabled: boolean,
    sunElevDeg: number,
    hour: number,
    fogHex: number,
    waterPoints: ReadonlyArray<{ x: number; y: number; z: number }>,
    weather: WeatherState,
  ): void {
    // Strongest around dawn / early morning (4:30 - 9:30), burns off above ~14 deg sun
    const morningMask = hour >= 3.5 && hour <= 10.5 ? 1 - Math.abs(hour - 6.5) / 4.0 : 0;
    const elevFade = Math.max(0, Math.min(1, (16 - sunElevDeg) / 14));
    const opacity = Math.max(0, Math.min(0.62, morningMask * elevFade * 0.72));

    this.mesh.visible = enabled && opacity > 0.03 && waterPoints.length > 0;
    if (!this.mesh.visible) {
      this.mesh.count = 0;
      return;
    }

    this.mat.uniforms.uOpacity.value = opacity;
    this.mat.uniforms.uColor.value.setHex(fogHex).lerp(new THREE.Color(0xeaf0f6), 0.4);

    let count = 0;
    const stride = Math.max(1, Math.floor(waterPoints.length / this.maxCount));
    for (let i = 0; i < waterPoints.length && count < this.maxCount; i += stride) {
      const p = waterPoints[i];
      const drift = Math.sin(elapsed * 0.2 + i) * 6 * weather.windSpeed;
      _dummy.position.set(p.x + drift * weather.windDirX, p.y + 4.5 + (i % 3) * 2.2, p.z + drift * weather.windDirZ);
      _dummy.rotation.set(0, i * 0.7, 0);
      const s = 0.85 + (i % 4) * 0.35;
      _dummy.scale.set(s, 1, s * 0.8);
      _dummy.updateMatrix();
      this.mesh.setMatrixAt(count, _dummy.matrix);
      count += 1;
    }
    this.mesh.count = count;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
