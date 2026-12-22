/**
 * Frame-rate independent wading & swimming physics (ZERO Three.js or DOM imports).
 * - Smooth wading speed & jump damping from ankle -> knee -> waist depth
 * - Hysteresis enter/exit thresholds so water edge never flickers
 * - Acceleration + exponential water drag (glide to a stop, no instant starts)
 * - Gentle buoyancy floating the head just above the surface when idle + subtle bob
 * - Dampened vertical impact when falling into water
 * - Gentle river current push
 * - Never passes below the terrain bed; climbs smoothly out onto shallow banks
 */

import { clamp, lerp } from '../core/math';

export interface WaterInfo {
  surfaceY: number;
  depth: number;
  flow: { x: number; z: number };
}

export interface SwimInput {
  /** Normalized horizontal desired direction X (camera forward/right projected onto XZ). */
  moveX: number;
  /** Normalized horizontal desired direction Z. */
  moveZ: number;
  /** Space — swim upward / jump when wading. */
  up: boolean;
  /** Shift (or Q/C fallback) — swim downward. */
  down: boolean;
  /** Double-tap W — fast swim pace until forward is released. */
  fast?: boolean;
}

export interface SwimConfig {
  eyeHeightM: number;
  ankleDepthM: number;
  kneeDepthM: number;
  waistDepthM: number;
  enterDepthM: number;
  exitDepthM: number;
  maxSpeedMps: number;
  fastSpeedMps: number;
  verticalSpeedMps: number;
  accel: number;
  drag: number;
  buoyancy: number;
  headAboveM: number;
  bobAmplitudeM: number;
  bobSpeed: number;
  entryDamp: number;
  flowScale: number;
}

export const DEFAULT_SWIM_CONFIG: SwimConfig = {
  eyeHeightM: 1.7,
  ankleDepthM: 0.18,
  kneeDepthM: 0.55,
  waistDepthM: 1.1,
  enterDepthM: 1.35,
  exitDepthM: 1.15,
  maxSpeedMps: 2.3,
  fastSpeedMps: 3.6,
  verticalSpeedMps: 1.25,
  accel: 5.5,
  drag: 3.4,
  buoyancy: 10.5,
  headAboveM: 0.14,
  bobAmplitudeM: 0.045,
  bobSpeed: 1.9,
  entryDamp: 0.28,
  flowScale: 0.55,
};

export interface SwimState {
  x: number;
  y: number; // eye position in world space
  z: number;
  vx: number;
  vy: number;
  vz: number;
  swimming: boolean;
  wasInWater: boolean;
  swimBobPhase: number;
  strokeTimer: number;
}

export interface SwimStepResult {
  enteredWater: boolean;
  /** 0..1 splash strength on water entry. */
  splashIntensity: number;
  strokeEvent: boolean;
  /** Eye height above surface (<0 underwater). */
  headClearanceM: number;
  bobOffsetY: number;
  moveSpeed: number;
  /** True when transitioning out onto a shallow bank or dry ground. */
  exitedToLand: boolean;
  /** Final ground height sampled at (state.x, state.z). */
  groundY: number;
}

export interface WadeFactors {
  speedMult: number;
  jumpMult: number;
  isWading: boolean;
}

const MIN_BED_CLEARANCE_M = 0.45;
const SUB_STEP_DT = 1 / 120;
const STROKE_INTERVAL_S = 1.05;

/** Smoothly blends wading speed and jump multipliers from dry -> ankle -> knee -> waist. */
export function computeWadeFactors(depth: number, cfg: SwimConfig): WadeFactors {
  if (depth <= 0.02) {
    return { speedMult: 1.0, jumpMult: 1.0, isWading: false };
  }
  let speedMult = 1.0;
  if (depth <= cfg.ankleDepthM) {
    const t = clamp(depth / Math.max(0.01, cfg.ankleDepthM), 0, 1);
    speedMult = lerp(1.0, 0.94, t);
  } else if (depth <= cfg.kneeDepthM) {
    const t = clamp((depth - cfg.ankleDepthM) / Math.max(0.01, cfg.kneeDepthM - cfg.ankleDepthM), 0, 1);
    speedMult = lerp(0.94, 0.70, t);
  } else if (depth <= cfg.waistDepthM) {
    const t = clamp((depth - cfg.kneeDepthM) / Math.max(0.01, cfg.waistDepthM - cfg.kneeDepthM), 0, 1);
    speedMult = lerp(0.70, 0.45, t);
  } else {
    const t = clamp((depth - cfg.waistDepthM) / 0.4, 0, 1);
    speedMult = lerp(0.45, 0.40, t);
  }

  const jumpT = clamp(depth / Math.max(0.01, cfg.waistDepthM), 0, 1);
  const jumpMult = lerp(1.0, 0.52, jumpT);
  return {
    speedMult,
    jumpMult,
    isWading: depth >= 0.08,
  };
}

/**
 * Evaluates whether the player should be in swimming mode with hysteresis so
 * shallow shorelines never flicker between walking and swimming.
 */
export function updateSwimMode(currentlySwimming: boolean, water: WaterInfo | null, cfg: SwimConfig): boolean {
  if (!water || water.depth <= 0) return false;
  if (currentlySwimming) {
    return water.depth >= cfg.exitDepthM;
  }
  return water.depth > cfg.enterDepthM;
}

/**
 * Advances swimming physics by `dtRaw` seconds using fixed sub-steps so movement,
 * drag, buoyancy, and river drift remain consistent across 30/60/120+ FPS.
 */
export function stepSwimming(
  state: SwimState,
  input: SwimInput,
  cfg: SwimConfig,
  sampleGround: (x: number, z: number) => number | null,
  sampleWater: (x: number, z: number) => WaterInfo | null,
  dtRaw: number,
  maxClimbSlopeTan: number,
): SwimStepResult {
  const totalDt = clamp(dtRaw, 0, 0.05);
  let enteredWater = false;
  let splashIntensity = 0;
  let strokeEvent = false;
  let exitedToLand = false;

  const initGround = sampleGround(state.x, state.z) ?? state.y - cfg.eyeHeightM;
  const initWater = sampleWater(state.x, state.z);

  if (!state.wasInWater && initWater && initWater.depth > 0) {
    enteredWater = true;
    const fallSpeed = Math.max(0, -state.vy);
    splashIntensity = clamp(fallSpeed / 11 + 0.2, 0.2, 1.0);
    // Dampen downward splash impact while preserving feel of falling in
    if (state.vy < -1.0) {
      state.vy = Math.max(-2.6, state.vy * cfg.entryDamp);
    }
    state.wasInWater = true;
  }

  const steps = Math.max(1, Math.ceil(totalDt / SUB_STEP_DT));
  const dt = totalDt / steps;
  let lastGround = initGround;
  let lastWater = initWater;

  const moveMag = Math.min(1, Math.hypot(input.moveX, input.moveZ));
  const dirX = moveMag > 1e-4 ? input.moveX / Math.hypot(input.moveX, input.moveZ) : 0;
  const dirZ = moveMag > 1e-4 ? input.moveZ / Math.hypot(input.moveX, input.moveZ) : 0;

  for (let s = 0; s < steps; s++) {
    const waterHere = sampleWater(state.x, state.z);
    const groundHere = sampleGround(state.x, state.z) ?? lastGround;
    lastGround = groundHere;
    lastWater = waterHere;

    if (!waterHere || waterHere.depth < cfg.exitDepthM) {
      // Shallow bank or dry land — smoothly exit swimming without getting stuck
      state.swimming = false;
      state.wasInWater = Boolean(waterHere && waterHere.depth > 0);
      exitedToLand = true;
      break;
    }

    const flowX = waterHere.flow.x * cfg.flowScale;
    const flowZ = waterHere.flow.z * cfg.flowScale;

    // Exponential velocity blending: smooth acceleration when pressing keys, natural glide when releasing
    const targetSpeed = input.fast && moveMag > 0.01 ? cfg.fastSpeedMps : cfg.maxSpeedMps;
    const targetVx = dirX * moveMag * targetSpeed + flowX;
    const targetVz = dirZ * moveMag * targetSpeed + flowZ;
    const hRate = moveMag > 0.01 ? cfg.accel : cfg.drag;
    const hBlend = 1 - Math.exp(-hRate * dt);
    state.vx += (targetVx - state.vx) * hBlend;
    state.vz += (targetVz - state.vz) * hBlend;

    // Horizontal move with bank climb-out check
    const nextX = state.x + state.vx * dt;
    const nextZ = state.z + state.vz * dt;
    const nextGround = sampleGround(nextX, nextZ);
    const nextWater = sampleWater(nextX, nextZ);

    if (nextGround !== null) {
      const rise = nextGround - groundHere;
      const horiz = Math.max(0.001, Math.hypot(nextX - state.x, nextZ - state.z));
      const climbingOut = !nextWater || nextWater.depth < cfg.exitDepthM;
      // Allow climbing out onto any reasonable shallow bank without getting trapped at the edge
      if (rise <= horiz * maxClimbSlopeTan || (climbingOut && rise <= Math.max(0.95, horiz * 1.35)) || state.y - nextGround > 0.9) {
        state.x = nextX;
        state.z = nextZ;
      } else {
        state.vx *= 0.25;
        state.vz *= 0.25;
      }
    }

    const curWater = sampleWater(state.x, state.z);
    const curGround = sampleGround(state.x, state.z) ?? groundHere;
    lastGround = curGround;
    lastWater = curWater;

    if (!curWater || curWater.depth < cfg.exitDepthM) {
      state.swimming = false;
      state.wasInWater = Boolean(curWater && curWater.depth > 0);
      exitedToLand = true;
      break;
    }

    const surfaceY = curWater.surfaceY;
    const restEyeY = surfaceY + cfg.headAboveM;
    const minEyeY = curGround + MIN_BED_CLEARANCE_M;
    const maxEyeY = surfaceY + cfg.headAboveM + 0.16;

    // Vertical forces: Space swims up, Shift swims down, otherwise gentle buoyancy to float head just above surface
    let vertAccel = 0;
    if (input.up && !input.down) {
      vertAccel = (cfg.verticalSpeedMps - state.vy) * 6.5;
    } else if (input.down && !input.up) {
      vertAccel = (-cfg.verticalSpeedMps - state.vy) * 6.5;
    } else {
      // Gentle buoyancy: stronger when below rest height, soft damping above so idle head settles cleanly
      const err = restEyeY - state.y;
      if (err > 0) {
        vertAccel = clamp(err * cfg.buoyancy, 0, cfg.buoyancy * 1.15);
      } else {
        vertAccel = err * cfg.buoyancy * 1.4;
      }
      // Vertical water drag keeps bobbing natural without oscillating wildly
      vertAccel -= state.vy * (cfg.drag * 1.35);
    }

    state.vy += vertAccel * dt;
    state.y += state.vy * dt;

    // Never pass through the bed or launch above the water surface
    if (state.y < minEyeY) {
      state.y = minEyeY;
      if (state.vy < 0) state.vy = 0;
    } else if (state.y > maxEyeY) {
      state.y = maxEyeY;
      if (state.vy > 0) state.vy = 0;
    }

    // Subtle idle bob near the surface
    state.swimBobPhase += dt * cfg.bobSpeed * (1 + moveMag * 0.45);
  }

  const speedHoriz = Math.hypot(state.vx, state.vz);
  if (state.swimming && moveMag > 0.12) {
    state.strokeTimer -= totalDt;
    if (state.strokeTimer <= 0) {
      state.strokeTimer = input.fast ? STROKE_INTERVAL_S * 0.65 : STROKE_INTERVAL_S;
      strokeEvent = true;
    }
  } else {
    state.strokeTimer = Math.min(state.strokeTimer, 0.35);
  }

  const surfaceRef = lastWater?.surfaceY ?? state.y;
  const headClearanceM = state.y - surfaceRef;
  const nearSurfaceFade = clamp(1 - Math.abs(headClearanceM - cfg.headAboveM) / 0.85, 0, 1);
  const bobOffsetY = state.swimming ? Math.sin(state.swimBobPhase) * cfg.bobAmplitudeM * (0.35 + 0.65 * nearSurfaceFade) : 0;

  return {
    enteredWater,
    splashIntensity,
    strokeEvent,
    headClearanceM,
    bobOffsetY,
    moveSpeed: speedHoriz,
    exitedToLand,
    groundY: lastGround,
  };
}
