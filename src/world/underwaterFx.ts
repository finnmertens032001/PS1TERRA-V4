/**
 * Lightweight underwater visual FX (zero textures, 2 draw calls total, hidden above water):
 * - Drifting silt / plankton motes wrapping smoothly around the camera
 * - Rising bubbles spawned when moving, swimming strokes, or splashing in
 * Uses plain THREE.Points with square PS1-crisp sprites and vertex alpha/size.
 */

import * as THREE from 'three';

const MOTES_COUNT = 72;
const BUBBLES_MAX = 64;
const MOTES_BOX = 14;
const MOTES_HALF = MOTES_BOX * 0.5;

interface Bubble {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  phase: number;
}

export class UnderwaterFx {
  readonly group = new THREE.Group();

  private readonly moteGeo: THREE.BufferGeometry;
  private readonly moteMat: THREE.PointsMaterial;
  private readonly motePos: Float32Array;
  private readonly moteSeed: Float32Array;
  private readonly motes: THREE.Points;

  private readonly bubbleGeo: THREE.BufferGeometry;
  private readonly bubbleMat: THREE.PointsMaterial;
  private readonly bubblePos: Float32Array;
  private readonly bubbles: Bubble[] = [];
  private readonly bubblePoints: THREE.Points;
  private bubbleCursor = 0;
  private swimBubbleAccum = 0;

  constructor(scene: THREE.Scene) {
    this.group.name = 'underwater_fx';
    this.group.visible = false;

    // Drifting silt / plankton motes
    this.motePos = new Float32Array(MOTES_COUNT * 3);
    this.moteSeed = new Float32Array(MOTES_COUNT * 3);
    for (let i = 0; i < MOTES_COUNT; i++) {
      const i3 = i * 3;
      this.motePos[i3] = (Math.random() - 0.5) * MOTES_BOX;
      this.motePos[i3 + 1] = (Math.random() - 0.5) * MOTES_BOX * 0.7;
      this.motePos[i3 + 2] = (Math.random() - 0.5) * MOTES_BOX;
      this.moteSeed[i3] = Math.random() * Math.PI * 2;
      this.moteSeed[i3 + 1] = 0.2 + Math.random() * 0.5;
      this.moteSeed[i3 + 2] = Math.random() * Math.PI * 2;
    }
    this.moteGeo = new THREE.BufferGeometry();
    this.moteGeo.setAttribute('position', new THREE.BufferAttribute(this.motePos, 3));
    this.moteMat = new THREE.PointsMaterial({
      color: 0x9ed2cc,
      size: 0.085,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.48,
      depthWrite: false,
      fog: true,
    });
    this.motes = new THREE.Points(this.moteGeo, this.moteMat);
    this.motes.frustumCulled = false;

    // Rising bubbles
    this.bubblePos = new Float32Array(BUBBLES_MAX * 3);
    for (let i = 0; i < BUBBLES_MAX; i++) {
      this.bubblePos[i * 3 + 1] = -99999;
      this.bubbles.push({
        active: false, x: 0, y: -99999, z: 0,
        vx: 0, vy: 0, vz: 0, age: 0, life: 1, phase: 0,
      });
    }
    this.bubbleGeo = new THREE.BufferGeometry();
    this.bubbleGeo.setAttribute('position', new THREE.BufferAttribute(this.bubblePos, 3));
    this.bubbleMat = new THREE.PointsMaterial({
      color: 0xdff7f4,
      size: 0.14,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      fog: true,
    });
    this.bubblePoints = new THREE.Points(this.bubbleGeo, this.bubbleMat);
    this.bubblePoints.frustumCulled = false;

    this.group.add(this.motes, this.bubblePoints);
    scene.add(this.group);
  }

  spawnBubbles(x: number, y: number, z: number, count: number, spread = 0.45): void {
    const n = Math.min(BUBBLES_MAX, Math.max(0, Math.round(count)));
    for (let i = 0; i < n; i++) {
      const b = this.bubbles[this.bubbleCursor];
      this.bubbleCursor = (this.bubbleCursor + 1) % BUBBLES_MAX;
      b.active = true;
      b.x = x + (Math.random() - 0.5) * spread * 2;
      b.y = y + (Math.random() - 0.5) * spread * 0.8;
      b.z = z + (Math.random() - 0.5) * spread * 2;
      b.vx = (Math.random() - 0.5) * 0.25;
      b.vy = 0.55 + Math.random() * 0.85;
      b.vz = (Math.random() - 0.5) * 0.25;
      b.age = 0;
      b.life = 0.9 + Math.random() * 1.4;
      b.phase = Math.random() * Math.PI * 2;
    }
  }

  update(
    dt: number,
    elapsed: number,
    underwater: boolean,
    camPos: THREE.Vector3,
    surfaceY: number,
    moveSpeed: number,
    nightFactor: number,
  ): void {
    if (!underwater) {
      if (this.group.visible) this.group.visible = false;
      return;
    }

    this.group.visible = true;
    const bright = 1 - nightFactor * 0.65;
    this.moteMat.opacity = 0.46 * bright;
    this.bubbleMat.opacity = 0.72 * (0.45 + 0.55 * bright);

    // Wrap silt motes inside a box around the camera with gentle current drift
    const halfY = MOTES_HALF * 0.7;
    const boxY = halfY * 2;
    for (let i = 0; i < MOTES_COUNT; i++) {
      const i3 = i * 3;
      const s0 = this.moteSeed[i3];
      const s1 = this.moteSeed[i3 + 1];
      const s2 = this.moteSeed[i3 + 2];

      let x = this.motePos[i3] + Math.sin(elapsed * 0.35 + s0) * 0.08 * dt;
      let y = this.motePos[i3 + 1] + (Math.sin(elapsed * 0.28 + s2) * 0.05 - 0.02 * s1) * dt;
      let z = this.motePos[i3 + 2] + Math.cos(elapsed * 0.31 + s0) * 0.08 * dt;

      if (x - camPos.x > MOTES_HALF) x -= MOTES_BOX;
      else if (x - camPos.x < -MOTES_HALF) x += MOTES_BOX;
      if (z - camPos.z > MOTES_HALF) z -= MOTES_BOX;
      else if (z - camPos.z < -MOTES_HALF) z += MOTES_BOX;
      if (y - camPos.y > halfY) y -= boxY;
      else if (y - camPos.y < -halfY) y += boxY;

      // Clamp below water surface
      if (y > surfaceY - 0.05) y = surfaceY - 0.05 - Math.random() * 1.5;

      this.motePos[i3] = x;
      this.motePos[i3 + 1] = y;
      this.motePos[i3 + 2] = z;
    }
    this.moteGeo.attributes.position.needsUpdate = true;

    // Trail a few bubbles while swimming forward
    if (moveSpeed > 0.35) {
      this.swimBubbleAccum += dt * (2.5 + moveSpeed * 4.5);
      while (this.swimBubbleAccum >= 1) {
        this.swimBubbleAccum -= 1;
        this.spawnBubbles(camPos.x, camPos.y - 0.28, camPos.z, 1, 0.38);
      }
    }

    // Advance active bubbles
    let anyDirty = false;
    for (let i = 0; i < BUBBLES_MAX; i++) {
      const b = this.bubbles[i];
      const i3 = i * 3;
      if (!b.active) continue;
      anyDirty = true;
      b.age += dt;
      b.x += (b.vx + Math.sin(elapsed * 5.2 + b.phase) * 0.14) * dt;
      b.y += b.vy * dt;
      b.z += (b.vz + Math.cos(elapsed * 4.8 + b.phase) * 0.14) * dt;
      b.vx *= Math.max(0, 1 - 1.8 * dt);
      b.vz *= Math.max(0, 1 - 1.8 * dt);

      if (b.age >= b.life || b.y >= surfaceY - 0.03) {
        b.active = false;
        this.bubblePos[i3 + 1] = -99999;
      } else {
        this.bubblePos[i3] = b.x;
        this.bubblePos[i3 + 1] = b.y;
        this.bubblePos[i3 + 2] = b.z;
      }
    }
    if (anyDirty) this.bubbleGeo.attributes.position.needsUpdate = true;
  }

  reset(): void {
    this.group.visible = false;
    this.swimBubbleAccum = 0;
    for (let i = 0; i < BUBBLES_MAX; i++) {
      this.bubbles[i].active = false;
      this.bubblePos[i * 3 + 1] = -99999;
    }
    this.bubbleGeo.attributes.position.needsUpdate = true;
  }

  dispose(): void {
    this.group.parent?.remove(this.group);
    this.moteGeo.dispose();
    this.moteMat.dispose();
    this.bubbleGeo.dispose();
    this.bubbleMat.dispose();
  }
}
