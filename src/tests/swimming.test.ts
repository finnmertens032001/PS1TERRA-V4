import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SWIM_CONFIG,
  computeWadeFactors,
  stepSwimming,
  updateSwimMode,
  type SwimState,
  type WaterInfo,
} from '../player/swimming';

const cfg = DEFAULT_SWIM_CONFIG;
const maxClimbTan = Math.tan((42 * Math.PI) / 180);

function makeSwimState(overrides: Partial<SwimState> = {}): SwimState {
  return {
    x: 0,
    y: 10 + cfg.headAboveM,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    swimming: true,
    wasInWater: true,
    swimBobPhase: 0,
    strokeTimer: 0.35,
    ...overrides,
  };
}

function makePool(surfaceY = 10, depth = 3, flowX = 0, flowZ = 0) {
  const ground = () => surfaceY - depth;
  const water = (): WaterInfo => ({
    surfaceY,
    depth,
    flow: { x: flowX, z: flowZ },
  });
  return { ground, water };
}

describe('computeWadeFactors', () => {
  it('returns full speed on dry land and smoothly slows from ankle to waist', () => {
    const dry = computeWadeFactors(0, cfg);
    expect(dry.speedMult).toBe(1);
    expect(dry.jumpMult).toBe(1);
    expect(dry.isWading).toBe(false);

    const ankle = computeWadeFactors(cfg.ankleDepthM, cfg);
    expect(ankle.speedMult).toBeGreaterThan(0.9);
    expect(ankle.speedMult).toBeLessThan(1);
    expect(ankle.isWading).toBe(true);

    const knee = computeWadeFactors(cfg.kneeDepthM, cfg);
    expect(knee.speedMult).toBeCloseTo(0.7, 2);
    expect(knee.jumpMult).toBeLessThan(ankle.jumpMult);

    const waist = computeWadeFactors(cfg.waistDepthM, cfg);
    expect(waist.speedMult).toBeCloseTo(0.45, 2);
    expect(waist.jumpMult).toBeCloseTo(0.52, 2);
  });
});

describe('updateSwimMode hysteresis', () => {
  it('prevents flickering between 1.15m and 1.35m', () => {
    const shallow: WaterInfo = { surfaceY: 10, depth: 1.0, flow: { x: 0, z: 0 } };
    const band: WaterInfo = { surfaceY: 10, depth: 1.25, flow: { x: 0, z: 0 } };
    const deep: WaterInfo = { surfaceY: 10, depth: 1.5, flow: { x: 0, z: 0 } };

    expect(updateSwimMode(false, null, cfg)).toBe(false);
    expect(updateSwimMode(false, shallow, cfg)).toBe(false);
    expect(updateSwimMode(false, band, cfg)).toBe(false);
    expect(updateSwimMode(false, deep, cfg)).toBe(true);

    expect(updateSwimMode(true, band, cfg)).toBe(true);
    expect(updateSwimMode(true, shallow, cfg)).toBe(false);
    expect(updateSwimMode(true, null, cfg)).toBe(false);
  });
});

describe('stepSwimming physics', () => {
  it('accelerates smoothly, caps near default swim speed, and glides to a stop under drag', () => {
    const pool = makePool(10, 4);
    const s = makeSwimState();
    const input = { moveX: 0, moveZ: -1, up: false, down: false };

    // Single frame should not snap to top speed
    stepSwimming(s, input, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    expect(Math.abs(s.vz)).toBeGreaterThan(0);
    expect(Math.abs(s.vz)).toBeLessThan(0.4);

    // Accelerate to steady state
    for (let i = 0; i < 120; i++) {
      stepSwimming(s, input, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    }
    expect(Math.abs(s.vz)).toBeCloseTo(cfg.maxSpeedMps, 1);

    // Release input -> glides forward then slows down
    const releaseVz = s.vz;
    stepSwimming(s, { moveX: 0, moveZ: 0, up: false, down: false }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    expect(Math.abs(s.vz)).toBeLessThan(Math.abs(releaseVz));
    expect(Math.abs(s.vz)).toBeGreaterThan(Math.abs(releaseVz) * 0.8);

    for (let i = 0; i < 120; i++) {
      stepSwimming(s, { moveX: 0, moveZ: 0, up: false, down: false }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    }
    expect(Math.abs(s.vz)).toBeLessThan(0.05);
  });

  it('is frame-rate independent across 30, 60, and 120 FPS', () => {
    const run = (fps: number) => {
      const pool = makePool(10, 5);
      const s = makeSwimState({ y: 9.2 });
      const frames = fps * 2;
      const dt = 1 / fps;
      for (let i = 0; i < frames; i++) {
        stepSwimming(s, { moveX: 1, moveZ: 0, up: false, down: false }, cfg, pool.ground, pool.water, dt, maxClimbTan);
      }
      return s;
    };
    const s30 = run(30);
    const s60 = run(60);
    const s120 = run(120);
    expect(Math.abs(s30.x - s60.x)).toBeLessThan(0.03);
    expect(Math.abs(s60.x - s120.x)).toBeLessThan(0.03);
    expect(Math.abs(s30.y - s120.y)).toBeLessThan(0.02);
  });

  it('floats head gently above the surface when idle and produces subtle bob', () => {
    const pool = makePool(10, 5);
    const s = makeSwimState({ y: 7.5, vy: 0 });
    let lastBob = 0;
    for (let i = 0; i < 240; i++) {
      const res = stepSwimming(s, { moveX: 0, moveZ: 0, up: false, down: false }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
      lastBob = res.bobOffsetY;
    }
    expect(s.y).toBeGreaterThan(10.05);
    expect(s.y).toBeLessThan(10.35);
    expect(Math.abs(lastBob)).toBeLessThanOrEqual(cfg.bobAmplitudeM + 0.001);
  });

  it('dampens falling entry impact and reports splash intensity', () => {
    const pool = makePool(10, 5);
    const s = makeSwimState({ y: 10.1, vy: -12, wasInWater: false });
    const res = stepSwimming(s, { moveX: 0, moveZ: 0, up: false, down: false }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    expect(res.enteredWater).toBe(true);
    expect(res.splashIntensity).toBeGreaterThan(0.8);
    expect(s.vy).toBeGreaterThan(-3.5);
  });

  it('pushes swimmer gently with river current', () => {
    const pool = makePool(10, 4, 1.2, 0);
    const s = makeSwimState();
    for (let i = 0; i < 120; i++) {
      stepSwimming(s, { moveX: 0, moveZ: 0, up: false, down: false }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    }
    expect(s.x).toBeGreaterThan(0.7);
    expect(s.vx).toBeCloseTo(1.2 * cfg.flowScale, 1);
  });

  it('never passes through the terrain bed when diving downward', () => {
    const pool = makePool(10, 3);
    const bedY = 7;
    const s = makeSwimState({ y: 8.5, vy: -2 });
    for (let i = 0; i < 180; i++) {
      stepSwimming(s, { moveX: 0, moveZ: 0, up: false, down: true }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    }
    expect(s.y).toBeGreaterThanOrEqual(bedY + 0.45 - 1e-4);
  });

  it('climbs out onto shallow banks without getting stuck', () => {
    const surfaceY = 10;
    const groundAt = (x: number) => (x < 0 ? 7.5 : Math.min(10.5, 7.5 + x * 0.9));
    const waterAt = (x: number): WaterInfo | null => {
      const depth = surfaceY - groundAt(x);
      return depth > 0 ? { surfaceY, depth, flow: { x: 0, z: 0 } } : null;
    };
    const s = makeSwimState({ x: -0.2, y: surfaceY + cfg.headAboveM });
    let exited = false;
    for (let i = 0; i < 180; i++) {
      const res = stepSwimming(s, { moveX: 1, moveZ: 0, up: false, down: false }, cfg, groundAt, waterAt, 1 / 60, maxClimbTan);
      if (res.exitedToLand) {
        exited = true;
        break;
      }
    }
    expect(exited).toBe(true);
    expect(s.swimming).toBe(false);
    expect(s.x).toBeGreaterThan(1.2);
  });

  it('emits periodic stroke events while actively swimming', () => {
    const pool = makePool(10, 4);
    const s = makeSwimState();
    let strokes = 0;
    for (let i = 0; i < 180; i++) {
      const res = stepSwimming(s, { moveX: 0, moveZ: -1, up: false, down: false }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
      if (res.strokeEvent) strokes++;
    }
    expect(strokes).toBeGreaterThanOrEqual(2);
  });

  it('reaches fast swim speed when fast is active, strokes faster, and eases back to default pace', () => {
    const pool = makePool(10, 4);
    const s = makeSwimState();
    let fastStrokes = 0;
    for (let i = 0; i < 180; i++) {
      const res = stepSwimming(s, { moveX: 0, moveZ: -1, up: false, down: false, fast: true }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
      if (res.strokeEvent) fastStrokes++;
    }
    expect(Math.abs(s.vz)).toBeCloseTo(cfg.fastSpeedMps, 1);
    expect(fastStrokes).toBeGreaterThanOrEqual(4);

    // Returning to normal swimming eases back to default speed
    for (let i = 0; i < 120; i++) {
      stepSwimming(s, { moveX: 0, moveZ: -1, up: false, down: false, fast: false }, cfg, pool.ground, pool.water, 1 / 60, maxClimbTan);
    }
    expect(Math.abs(s.vz)).toBeCloseTo(cfg.maxSpeedMps, 1);
  });
});
