/**
 * Pure synthesized Web Audio API ambience (zero external audio files):
 * - Wind noise band-passed & modulated by global wind speed
 * - River/water rushing noise scaling with distance to nearby water
 * - Subtle daytime birdsong chirps & nighttime cricket pulses
 * - Surface-aware footsteps (grass | dirt | rock | asphalt)
 * Unlocked strictly on user gesture; respects master volume and mute state.
 */

export type FootstepSurface = 'grass' | 'dirt' | 'rock' | 'asphalt' | 'splash';

export class AmbienceAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private envFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private waterGain: GainNode | null = null;
  private underwaterGain: GainNode | null = null;
  private gladePadGain: GainNode | null = null;
  private redwoodPadGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private enabled = true;
  private volume = 0.45;
  private unlocked = false;
  private isUnderwater = false;
  private birdTimer = 2.0;
  private cricketTimer = 0.6;

  constructor(enabled: boolean, volume: number) {
    this.enabled = enabled;
    this.volume = Math.max(0, Math.min(1, volume));
  }

  unlock(): void {
    if (this.unlocked) {
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return;
    }
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    try {
      const ctx = new AudioCtx();
      this.ctx = ctx;
      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = this.enabled ? this.volume : 0;
      this.masterGain.connect(ctx.destination);

      // Low-pass muffling filter for underwater ambience (20 kHz = transparent above water)
      const envFilter = ctx.createBiquadFilter();
      envFilter.type = 'lowpass';
      envFilter.frequency.value = 20000;
      envFilter.Q.value = 0.7;
      envFilter.connect(this.masterGain);
      this.envFilter = envFilter;

      // Shared 2-second white noise buffer
      const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      this.noiseBuffer = buf;

      // Looping filtered wind
      const windSrc = ctx.createBufferSource();
      windSrc.buffer = buf;
      windSrc.loop = true;
      const windFilter = ctx.createBiquadFilter();
      windFilter.type = 'bandpass';
      windFilter.frequency.value = 340;
      windFilter.Q.value = 0.85;
      const windGain = ctx.createGain();
      windGain.gain.value = 0.05;
      windSrc.connect(windFilter).connect(windGain).connect(envFilter);
      windSrc.start();
      this.windFilter = windFilter;
      this.windGain = windGain;

      // Looping river/stream noise
      const waterSrc = ctx.createBufferSource();
      waterSrc.buffer = buf;
      waterSrc.loop = true;
      const waterFilter = ctx.createBiquadFilter();
      waterFilter.type = 'lowpass';
      waterFilter.frequency.value = 950;
      const waterGain = ctx.createGain();
      waterGain.gain.value = 0;
      waterSrc.connect(waterFilter).connect(waterGain).connect(envFilter);
      waterSrc.start();
      this.waterGain = waterGain;

      // Looping low submerged rumble (only audible underwater)
      const uwSrc = ctx.createBufferSource();
      uwSrc.buffer = buf;
      uwSrc.loop = true;
      const uwFilter = ctx.createBiquadFilter();
      uwFilter.type = 'lowpass';
      uwFilter.frequency.value = 145;
      uwFilter.Q.value = 1.1;
      const uwGain = ctx.createGain();
      uwGain.gain.value = 0;
      uwSrc.connect(uwFilter).connect(uwGain).connect(this.masterGain);
      uwSrc.start();
      this.underwaterGain = uwGain;

      // Meditative warm harmonic pad (strictly faded in inside Sunny Glade at Golden Hour)
      const gladePadGain = ctx.createGain();
      gladePadGain.gain.value = 0;
      const padFilter = ctx.createBiquadFilter();
      padFilter.type = 'lowpass';
      padFilter.frequency.value = 620;
      padFilter.connect(gladePadGain).connect(envFilter);
      const freqs = [174.61, 261.63, 329.63]; // Soft F major calm open chord
      for (const f of freqs) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = f;
        const og = ctx.createGain();
        og.gain.value = f === 174.61 ? 0.38 : 0.22;
        osc.connect(og).connect(padFilter);
        osc.start();
      }
      this.gladePadGain = gladePadGain;

      // Quiet, awe-inspiring low wooden-cathedral resonance inside Ancient Redwood Basin
      const redwoodPadGain = ctx.createGain();
      redwoodPadGain.gain.value = 0;
      const rwFilter = ctx.createBiquadFilter();
      rwFilter.type = 'lowpass';
      rwFilter.frequency.value = 280;
      rwFilter.connect(redwoodPadGain).connect(envFilter);
      const rwFreqs = [65.41, 98.0, 130.81]; // Deep calm C2/G2/C3 sanctuary hum
      for (const f of rwFreqs) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = f;
        const og = ctx.createGain();
        og.gain.value = f === 65.41 ? 0.44 : 0.20;
        osc.connect(og).connect(rwFilter);
        osc.start();
      }
      this.redwoodPadGain = redwoodPadGain;

      this.unlocked = true;
    } catch {
      // Ignore blocked audio contexts gracefully
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(enabled ? this.volume : 0, this.ctx.currentTime, 0.08);
    }
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx && this.enabled) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.08);
    }
  }

  setUnderwater(underwater: boolean, depthM = 0): void {
    this.isUnderwater = underwater;
    if (!this.unlocked || !this.ctx) return;
    const now = this.ctx.currentTime;
    const dNorm = Math.max(0, Math.min(1, depthM / 10));
    if (this.envFilter) {
      const targetFreq = underwater ? 380 - dNorm * 170 : 20000;
      this.envFilter.frequency.setTargetAtTime(targetFreq, now, underwater ? 0.09 : 0.07);
    }
    if (this.underwaterGain) {
      this.underwaterGain.gain.setTargetAtTime(underwater ? 0.24 + dNorm * 0.14 : 0, now, 0.12);
    }
  }

  update(
    dt: number,
    windSpeed: number,
    nightFactor: number,
    waterDistM: number,
    gladeAura = 0,
    redwoodAura = 0,
  ): void {
    if (!this.unlocked || !this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const calm = Math.max(0, Math.min(1, gladeAura));
    const rw = Math.max(0, Math.min(1, redwoodAura));

    if (this.windGain && this.windFilter) {
      const calmWind = windSpeed * (1 - calm * 0.58) * (1 - rw * 0.48);
      const wg = Math.min(0.24, 0.04 + calmWind * 0.07);
      this.windGain.gain.setTargetAtTime(wg, now, 0.28);
      this.windFilter.frequency.setTargetAtTime(240 + calmWind * 210, now, 0.3);
    }

    if (this.gladePadGain) {
      this.gladePadGain.gain.setTargetAtTime(calm * (1 - nightFactor) * 0.042, now, 0.6);
    }

    if (this.redwoodPadGain) {
      this.redwoodPadGain.gain.setTargetAtTime(rw * 0.032, now, 0.7);
    }

    if (this.waterGain) {
      const near = waterDistM < 110 ? Math.max(0, 1 - waterDistM / 110) : 0;
      this.waterGain.gain.setTargetAtTime(near * near * 0.22, now, 0.2);
    }

    // Occasional birdsong during daylight (slightly warmer & livelier inside Sunny Glade at Golden Hour)
    if (nightFactor < 0.35) {
      this.birdTimer -= dt * (1 + calm * 0.65);
      if (this.birdTimer <= 0) {
        this.birdTimer = (calm > 0.3 ? 1.8 : 2.6) + Math.random() * (calm > 0.3 ? 3.2 : 5.2);
        this.playBirdChirp();
      }
    }

    // Soft rhythmic crickets at night
    if (nightFactor > 0.52) {
      this.cricketTimer -= dt;
      if (this.cricketTimer <= 0) {
        this.cricketTimer = 0.55 + Math.random() * 0.9;
        this.playCricketPulse();
      }
    }
  }

  playFootstep(surface: FootstepSurface, running: boolean): void {
    if (!this.unlocked || !this.ctx || !this.noiseBuffer || !this.masterGain || !this.enabled) return;
    if (this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const dest = this.envFilter ?? this.masterGain;

    if (surface === 'splash') {
      // Wet splashing footstep: bright short burst + lower slosh body
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1450 + Math.random() * 450, now);
      bp.frequency.exponentialRampToValueAtTime(520, now + 0.16);
      bp.Q.value = 0.85;
      const gain = this.ctx.createGain();
      const peak = running ? 0.22 : 0.14;
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(peak, now + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.19);
      src.connect(bp).connect(gain).connect(dest);
      src.start(now, Math.random() * 1.2, 0.22);
      return;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = surface === 'rock' || surface === 'asphalt' ? 'bandpass' : 'lowpass';
    filter.frequency.value =
      surface === 'grass' ? 700 : surface === 'dirt' ? 1100 : surface === 'rock' ? 1650 : 1900;
    filter.Q.value = surface === 'rock' || surface === 'asphalt' ? 1.8 : 0.9;

    const gain = this.ctx.createGain();
    const peak = (running ? 0.16 : 0.1) * (surface === 'grass' ? 0.75 : 1.0);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);

    src.connect(filter).connect(gain).connect(dest);
    src.start(now, Math.random() * 1.4, 0.11);
  }

  playSplash(intensity = 0.6): void {
    if (!this.unlocked || !this.ctx || !this.noiseBuffer || !this.masterGain || !this.enabled) return;
    if (this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const k = Math.max(0.15, Math.min(1, intensity));
    const dest = this.masterGain;

    // Surface spray burst
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1750 + k * 650, now);
    filter.frequency.exponentialRampToValueAtTime(280, now + 0.34 + k * 0.25);
    filter.Q.value = 0.7;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.18 + k * 0.22, now + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38 + k * 0.28);
    src.connect(filter).connect(gain).connect(dest);
    src.start(now, Math.random() * 1.0, 0.72);

    // Low plunge thump
    const osc = this.ctx.createOscillator();
    const thumpGain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(150 + k * 60, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.22);
    thumpGain.gain.setValueAtTime(0.001, now);
    thumpGain.gain.linearRampToValueAtTime(0.14 * k, now + 0.015);
    thumpGain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
    osc.connect(thumpGain).connect(dest);
    osc.start(now);
    osc.stop(now + 0.26);
  }

  playSwimStroke(): void {
    if (!this.unlocked || !this.ctx || !this.noiseBuffer || !this.masterGain || !this.enabled) return;
    if (this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const dest = this.isUnderwater ? this.masterGain : (this.envFilter ?? this.masterGain);

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(this.isUnderwater ? 260 : 620, now);
    filter.frequency.exponentialRampToValueAtTime(this.isUnderwater ? 140 : 280, now + 0.28);
    filter.Q.value = 1.0;

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(this.isUnderwater ? 0.14 : 0.12, now + 0.06);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.34);

    src.connect(filter).connect(gain).connect(dest);
    src.start(now, Math.random() * 1.2, 0.36);
  }

  playSurfaceGasp(): void {
    if (!this.unlocked || !this.ctx || !this.noiseBuffer || !this.masterGain || !this.enabled) return;
    if (this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(920, now);
    filter.frequency.exponentialRampToValueAtTime(2200, now + 0.16);
    filter.Q.value = 1.6;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.11, now + 0.035);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
    src.connect(filter).connect(gain).connect(this.masterGain);
    src.start(now, Math.random() * 1.2, 0.26);
  }

  private playBirdChirp(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    const base = 2200 + Math.random() * 1400;
    osc.frequency.setValueAtTime(base, now);
    osc.frequency.exponentialRampToValueAtTime(base * 1.32, now + 0.06);
    osc.frequency.exponentialRampToValueAtTime(base * 0.92, now + 0.12);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.032, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
    osc.connect(gain).connect(this.envFilter ?? this.masterGain);
    osc.start(now);
    osc.stop(now + 0.15);
  }

  private playCricketPulse(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = 3900 + Math.random() * 450;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.014, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
    osc.connect(gain).connect(this.envFilter ?? this.masterGain);
    osc.start(now);
    osc.stop(now + 0.06);
  }

  dispose(): void {
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.unlocked = false;
  }
}
