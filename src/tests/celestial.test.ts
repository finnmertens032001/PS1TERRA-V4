import { describe, expect, it } from 'vitest';
import { DEFAULT_DAY_KEYFRAMES } from '../config';
import { computeCelestialState } from '../world/celestial';
import { samplePaletteByElevation } from '../world/dayPalette';
import { GameClock } from '../world/timeOfDay';

describe('GameClock', () => {
  it('advances time by preset scale and rolls over date cleanly', () => {
    const c = new GameClock(23.5, new Date(2026, 5, 1), 5); // 1500x
    c.update(2); // +3000s = +50 min => 00:20 next day
    const s = c.getState();
    expect(s.formattedDate).toBe('2026-06-02');
    expect(s.hour).toBeCloseTo(0.333, 2);
  });

  it('parses HH:MM and toggles pause properly', () => {
    const c = new GameClock(10.5, new Date(2026, 5, 1), 3);
    expect(c.setTimeString('17:30')).toBe(true);
    expect(c.getState().formattedTime).toBe('17:30');
    expect(c.setTimeString('29:00')).toBe(false);
    expect(c.togglePause()).toBe(true);
    expect(c.getState().paused).toBe(true);
    expect(c.togglePause()).toBe(false);
    expect(c.getState().scale).toBe(60);
  });
});

describe('computeCelestialState', () => {
  it('places sun high at summer noon and well below horizon at midnight', () => {
    const summer = new Date(2026, 5, 21);
    const noon = computeCelestialState(46.65, 25.03, summer, 12.5);
    const midnight = computeCelestialState(46.65, 25.03, summer, 0.5);
    expect(noon.sunElevationDeg).toBeGreaterThan(55);
    expect(noon.nightFactor).toBe(0);
    expect(noon.lampFactor).toBe(0);
    expect(midnight.sunElevationDeg).toBeLessThan(-10);
    expect(midnight.nightFactor).toBeGreaterThan(0.9);
    expect(midnight.lampFactor).toBe(1);
  });
});

describe('samplePaletteByElevation', () => {
  it('interpolates between bright noon and readable blue night', () => {
    const day = samplePaletteByElevation(55, DEFAULT_DAY_KEYFRAMES);
    const night = samplePaletteByElevation(-20, DEFAULT_DAY_KEYFRAMES);
    expect(day.lightIntensity).toBeGreaterThan(1.7);
    expect(night.exposure).toBeGreaterThan(day.exposure);
    expect(night.ambientIntensity).toBeGreaterThan(0.5);
  });
});
