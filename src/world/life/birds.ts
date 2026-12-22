/**
 * Instanced pixel-sprite flock (max ~18): circling soaring birds during the day,
 * dark fluttering bats during dusk/early night. Single draw call, negligible GPU cost.
 */

import * as THREE from 'three';
import { hash1D } from '../../core/noise';
import type { WeatherState } from '../weather';

const BIRD_VERT = /* glsl */ `
attribute float aSeed;
uniform float uTime;
uniform float uFlapSpeed;
varying vec2 vUv;
void main() {
  vUv = uv;
  vec3 p = position;
  float wing = abs(p.x) / 1.1;
  p.y += sin(uTime * uFlapSpeed + aSeed * 19.0) * wing * 0.55;
  vec4 wp = instanceMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const BIRD_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uColor;
varying vec2 vUv;
void main() {
  // Crisp V-shaped pixel silhouette
  vec2 d = vec2(abs(vUv.x - 0.5) * 2.0, vUv.y - 0.5);
  float wingLine = abs(d.y - (d.x * 0.25 - 0.08));
  float body = step(length(vec2(d.x * 1.4, d.y * 2.6)), 0.28);
  float wings = step(wingLine, 0.22 * (1.0 - d.x * 0.65)) * step(d.x, 0.98);
  if (max(body, wings) < 0.5) discard;
  gl_FragColor = vec4(uColor, 1.0);
}
`;

interface BirdOrbit {
  angle: number;
  speed: number;
  radius: number;
  alt: number;
  bobPhase: number;
  scale: number;
}

const _dummy = new THREE.Object3D();

export class BirdFlock {
  private readonly mesh: THREE.InstancedMesh;
  private readonly mat: THREE.ShaderMaterial;
  private readonly orbits: BirdOrbit[] = [];
  private readonly count: number;

  constructor(scene: THREE.Scene, maxBirds = 18) {
    this.count = Math.max(4, Math.min(24, maxBirds));
    const geo = new THREE.PlaneGeometry(2.2, 1.0, 4, 1);
    geo.rotateX(-Math.PI / 2);

    const seeds = new Float32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      seeds[i] = hash1D(i, 7103);
      this.orbits.push({
        angle: hash1D(i, 7121) * Math.PI * 2,
        speed: 0.14 + hash1D(i, 7129) * 0.16,
        radius: 36 + hash1D(i, 7151) * 95,
        alt: 22 + hash1D(i, 7159) * 44,
        bobPhase: hash1D(i, 7177) * Math.PI * 2,
        scale: 0.72 + hash1D(i, 7187) * 0.55,
      });
    }
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 1));

    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uFlapSpeed: { value: 7.5 },
        uColor: { value: new THREE.Color(0x232120) },
      },
      vertexShader: BIRD_VERT,
      fragmentShader: BIRD_FRAG,
      side: THREE.DoubleSide,
    });

    this.mesh = new THREE.InstancedMesh(geo, this.mat, this.count);
    this.mesh.frustumCulled = false;
    this.mesh.name = 'life-birds';
    scene.add(this.mesh);
  }

  update(
    dt: number,
    elapsed: number,
    enabled: boolean,
    playerPos: THREE.Vector3,
    sunElevDeg: number,
    weather: WeatherState,
  ): void {
    // Active during bright day (birds) and dusk/twilight (bats); sleep in deep night
    const isBats = sunElevDeg < 4 && sunElevDeg > -14;
    const isDay = sunElevDeg >= 4;
    this.mesh.visible = enabled && (isDay || isBats);
    if (!this.mesh.visible) return;

    this.mat.uniforms.uTime.value = elapsed;
    this.mat.uniforms.uFlapSpeed.value = isBats ? 15.0 : 6.8 + weather.windSpeed * 2.0;
    this.mat.uniforms.uColor.value.setHex(isBats ? 0x16141f : 0x2a2520);

    const driftX = weather.windDirX * weather.windSpeed * 4;
    const driftZ = weather.windDirZ * weather.windSpeed * 4;
    const activeCount = isBats ? Math.min(this.count, 10) : this.count;

    for (let i = 0; i < activeCount; i++) {
      const o = this.orbits[i];
      o.angle += o.speed * (isBats ? 1.55 : 1.0) * dt;
      const x = playerPos.x + Math.cos(o.angle) * o.radius + driftX * Math.sin(elapsed * 0.4 + i);
      const z = playerPos.z + Math.sin(o.angle) * o.radius + driftZ * Math.cos(elapsed * 0.4 + i);
      const alt = isBats ? o.alt * 0.35 + 4 : o.alt;
      const y = playerPos.y + alt + Math.sin(elapsed * 0.8 + o.bobPhase) * (isBats ? 2.4 : 4.2);

      _dummy.position.set(x, y, z);
      _dummy.rotation.set(0, -o.angle, Math.sin(elapsed + i) * 0.14);
      const sc = isBats ? o.scale * 0.68 : o.scale;
      _dummy.scale.set(sc, sc, sc);
      _dummy.updateMatrix();
      this.mesh.setMatrixAt(i, _dummy.matrix);
    }
    this.mesh.count = activeCount;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
