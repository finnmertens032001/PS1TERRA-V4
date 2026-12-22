/**
 * Player physics & terrain collision using exact heightAt(x, z):
 * - Gravity & jumping
 * - 1.7m eye height above ground
 * - Walk up slopes, slide on very steep slopes
 * - Holds player in place when chunk under feet is not yet loaded
 */

import type { AppConfig } from '../config';
import { clamp, degToRad, lerp } from '../core/math';
import type { HeightSampler } from '../terrain/heightSampler';
import type { PlayerControls } from './controls';

export interface TrunkCircle {
  x: number;
  z: number;
  radius: number;
}

export interface ForestCollisionEnv {
  collectTrunks?: (px: number, pz: number, radiusM: number, out: TrunkCircle[]) => void;
  shrubDensityAt?: (px: number, pz: number) => number;
}

export interface PlayerState {
  x: number;
  y: number; // eye position in world space
  z: number;
  vy: number;
  grounded: boolean;
  waitingForTerrain: boolean;
  slopeDeg: number;
  bobPhase?: number;
  bobOffsetY?: number;
  stepEvent?: boolean;
  moveSpeed?: number;
}

const GRAVITY = 24;
const JUMP_SPEED = 8.4;
const PLAYER_RADIUS_M = 0.42;
const _normal = { x: 0, y: 1, z: 0 };
const _trunksScratch: TrunkCircle[] = [];

export function stepPlayer(
  state: PlayerState,
  controls: PlayerControls,
  sampler: HeightSampler,
  cfg: AppConfig,
  dtRaw: number,
  flatGroundY?: number,
  forestEnv?: ForestCollisionEnv,
): void {
  const dt = clamp(dtRaw, 0, 0.05);
  const inp = controls.input;

  const groundHere = flatGroundY !== undefined ? flatGroundY : sampler.heightAt(state.x, state.z);
  if (groundHere === null) {
    state.waitingForTerrain = true;
    state.vy = 0;
    return;
  }

  // First frame settling onto freshly loaded real terrain
  if (state.waitingForTerrain) {
    state.waitingForTerrain = false;
    state.y = groundHere + cfg.PLAYER_EYE_HEIGHT_M;
    state.vy = 0;
    state.grounded = true;
  }

  const fwdX = -Math.sin(controls.yaw);
  const fwdZ = -Math.cos(controls.yaw);
  const rightX = Math.cos(controls.yaw);
  const rightZ = -Math.sin(controls.yaw);

  let moveX = 0;
  let moveZ = 0;
  if (inp.forward) {
    moveX += fwdX;
    moveZ += fwdZ;
  }
  if (inp.back) {
    moveX -= fwdX;
    moveZ -= fwdZ;
  }
  if (inp.right) {
    moveX += rightX;
    moveZ += rightZ;
  }
  if (inp.left) {
    moveX -= rightX;
    moveZ -= rightZ;
  }
  const mag = Math.hypot(moveX, moveZ);
  if (mag > 0) {
    moveX /= mag;
    moveZ /= mag;
  }

  if (controls.flyMode) {
    const speed = inp.run ? cfg.FLY_SPEED_MPS * 2.2 : cfg.FLY_SPEED_MPS;
    state.x += moveX * speed * dt;
    state.z += moveZ * speed * dt;
    let moveY = 0;
    if (inp.jump) moveY += 1;
    if (inp.descend) moveY -= 1;
    state.y += moveY * speed * 0.65 * dt;
    const minY = (flatGroundY !== undefined ? flatGroundY : sampler.heightAt(state.x, state.z) ?? groundHere) + 1.0;
    if (state.y < minY) state.y = minY;
    state.grounded = false;
    state.vy = 0;
    state.slopeDeg = 0;
    state.bobOffsetY = 0;
    state.stepEvent = false;
    state.moveSpeed = speed * mag;
    return;
  }

  // Walking/running speed with slope check & thick undergrowth slowdown
  let speed = inp.run ? cfg.RUN_SPEED_MPS : cfg.WALK_SPEED_MPS;
  if (cfg.ENABLE_TREE_COLLISION && cfg.ENABLE_DENSE_FOREST && forestEnv?.shrubDensityAt) {
    const shrub = forestEnv.shrubDensityAt(state.x, state.z);
    if (shrub > 0.25) {
      const slowT = clamp((shrub - 0.25) / 0.65, 0, 1);
      speed *= lerp(1.0, 0.74, slowT);
    }
  }
  const nextX = state.x + moveX * speed * dt;
  const nextZ = state.z + moveZ * speed * dt;
  const nextGround = flatGroundY !== undefined ? flatGroundY : sampler.heightAt(nextX, nextZ);

  if (nextGround !== null) {
    const rise = nextGround - groundHere;
    const horiz = Math.max(0.001, Math.hypot(nextX - state.x, nextZ - state.z));
    const maxClimb = Math.tan(degToRad(cfg.MAX_WALK_SLOPE_DEG));
    if (rise <= horiz * maxClimb || !state.grounded) {
      state.x = nextX;
      state.z = nextZ;
    }
  }

  // Circle-vs-circle push-out against nearby tree trunks
  if (cfg.ENABLE_TREE_COLLISION && cfg.ENABLE_DENSE_FOREST && forestEnv?.collectTrunks) {
    forestEnv.collectTrunks(state.x, state.z, 4.5, _trunksScratch);
    for (let pass = 0; pass < 2 && _trunksScratch.length > 0; pass++) {
      for (let i = 0; i < _trunksScratch.length; i++) {
        const t = _trunksScratch[i];
        const minD = PLAYER_RADIUS_M + t.radius;
        let dx = state.x - t.x;
        let dz = state.z - t.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < minD * minD) {
          let dist = Math.sqrt(dSq);
          if (dist < 1e-4) {
            dx = 1;
            dz = 0;
            dist = 1;
          }
          const push = minD - dist;
          state.x += (dx / dist) * push;
          state.z += (dz / dist) * push;
        }
      }
    }
  }

  // Slope sliding on very steep terrain
  let slopeDeg = 0;
  if (flatGroundY === undefined && sampler.normalAt(state.x, state.z, _normal)) {
    slopeDeg = (Math.acos(clamp(_normal.y, 0, 1)) * 180) / Math.PI;
    if (state.grounded && slopeDeg > cfg.SLIDE_SLOPE_DEG) {
      const slideStrength = (slopeDeg - cfg.SLIDE_SLOPE_DEG) * 0.55 + 6;
      const sx = _normal.x;
      const sz = _normal.z;
      const sLen = Math.max(1e-4, Math.hypot(sx, sz));
      state.x += (sx / sLen) * slideStrength * dt;
      state.z += (sz / sLen) * slideStrength * dt;
    }
  }
  state.slopeDeg = slopeDeg;

  const finalGround =
    flatGroundY !== undefined ? flatGroundY : sampler.heightAt(state.x, state.z) ?? groundHere;
  const eyeGround = finalGround + cfg.PLAYER_EYE_HEIGHT_M;

  if (state.grounded && inp.jump) {
    state.vy = JUMP_SPEED;
    state.grounded = false;
  }

  state.vy -= GRAVITY * dt;
  state.y += state.vy * dt;

  if (state.y <= eyeGround) {
    state.y = eyeGround;
    state.vy = 0;
    state.grounded = true;
  } else if (state.y - eyeGround > 0.35) {
    state.grounded = false;
  }

  // Subtle walking head-bob + footstep cycle event for ambient audio
  state.stepEvent = false;
  const movingSpeed = state.grounded ? speed * mag : 0;
  state.moveSpeed = movingSpeed;
  if (movingSpeed > 0.5) {
    const prevPhase = state.bobPhase ?? 0;
    const freq = inp.run ? 11.5 : 8.2;
    const nextPhase = prevPhase + dt * freq;
    state.bobPhase = nextPhase;
    state.bobOffsetY = cfg.ENABLE_HEAD_BOB ? Math.sin(nextPhase) * (inp.run ? 0.085 : 0.055) : 0;
    if (Math.sin(prevPhase) <= 0 && Math.sin(nextPhase) > 0) {
      state.stepEvent = true;
    }
  } else {
    state.bobOffsetY = (state.bobOffsetY ?? 0) * Math.max(0, 1 - dt * 10);
  }
}
