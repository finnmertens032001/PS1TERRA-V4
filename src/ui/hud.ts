/**
 * Compact plain-DOM PSX HUD with coordinates input (auto-loads on paste),
 * live clock/date/speed widget with HH:MM jump input & slider, collapsible control
 * bar (Mode, Snap, Shadows OFF/BLOB/REAL, Carve, Bob, Audio, Auto-Q, Tiles, FPS),
 * shadow cost readout, and permanent Esri attribution. Zero backdrop-filter blur.
 */

import type { ShadowMode } from '../config';
import { ESRI_ATTRIBUTION } from '../data/imagery';
import type { ClockState } from '../world/timeOfDay';

export interface HudCallbacks {
  onLoadCoordinates: (raw: string) => void;
  onToggleSnapAffine: () => void;
  onToggleMode: () => void;
  onToggleDebug: () => void;
  onToggleFps: () => void;
  onToggleTuning: () => void;
  onCycleShadows: () => void;
  onToggleCarve: () => void;
  onToggleHeadBob: () => void;
  onToggleAutoQuality: () => void;
  onResetQuality: () => void;
  onTimeChange: (hour: number) => void;
  onTimeStringSubmit: (hhmm: string) => void;
  onTimeSpeedStep: (dir: -1 | 1) => void;
  onTimePauseToggle: () => void;
  onReliefChange: (scale: number) => void;
  onAudioToggle: () => void;
  onAudioVolume: (vol: number) => void;
  onToggleNaturalize: () => void;
  onToggleRoads3d: () => void;
  onToggleBuildings3d: () => void;
  onReturnToMenu?: () => void;
}

export class HudOverlay {
  private readonly root: HTMLElement;
  private readonly bottomDock: HTMLElement;
  private readonly collapseBtn: HTMLButtonElement;
  private readonly coordInput: HTMLInputElement;
  private readonly statusEl: HTMLElement;
  private readonly perfEl: HTMLElement;
  private readonly perfLineEl: HTMLElement;
  private readonly perfGpuEl: HTMLElement;
  private readonly clockTimeEl: HTMLElement;
  private readonly clockDateEl: HTMLElement;
  private readonly clockSpeedBtn: HTMLButtonElement;
  private readonly timeJumpInput: HTMLInputElement;
  private readonly todSlider: HTMLInputElement;
  private readonly waitingBanner: HTMLElement;
  private readonly modeBtn: HTMLButtonElement;
  private readonly snapBtn: HTMLButtonElement;
  private readonly shadowBtn: HTMLButtonElement;
  private readonly carveBtn: HTMLButtonElement;
  private readonly natBtn: HTMLButtonElement;
  private readonly roadsBtn: HTMLButtonElement;
  private readonly bldsBtn: HTMLButtonElement;
  private readonly bobBtn: HTMLButtonElement;
  private readonly audioBtn: HTMLButtonElement;
  private readonly debugBtn: HTMLButtonElement;
  private readonly qualityBtn: HTMLButtonElement;
  private readonly lockHint: HTMLElement;
  private readonly errorEl: HTMLElement;
  private readonly reliefLabel: HTMLElement;
  private collapsed = false;
  private userEditingTime = false;

  constructor(root: HTMLElement, cb: HudCallbacks) {
    this.root = root;
    this.root.className = 'pointer-events-none fixed inset-0 z-10 flex flex-col justify-between p-2.5 text-[11px] leading-tight text-[#dcd4c0]';

    const topBar = document.createElement('div');
    topBar.className = 'flex flex-wrap items-start justify-between gap-2';

    const leftGroup = document.createElement('div');
    leftGroup.className = 'pointer-events-auto flex flex-wrap items-center gap-1.5 border border-[#5f5848] bg-[#171511]/90 px-2 py-1.5';

    if (cb.onReturnToMenu) {
      const menuBtn = this.makeBtn('Menu', 'Return to main menu', cb.onReturnToMenu);
      menuBtn.className += ' mr-1 border-[#7c6138] bg-[#241c12] text-[#e8be78] hover:bg-[#342819]';
      leftGroup.appendChild(menuBtn);
    }

    const title = document.createElement('span');
    title.className = 'mr-1 font-bold uppercase tracking-wider text-[#e8be78]';
    title.textContent = 'RTW-PSX';
    leftGroup.appendChild(title);

    const label = document.createElement('label');
    label.htmlFor = 'coord-input';
    label.className = 'sr-only';
    label.textContent = 'Coordinates or Google Maps URL';
    leftGroup.appendChild(label);

    this.coordInput = document.createElement('input');
    this.coordInput.id = 'coord-input';
    this.coordInput.type = 'text';
    this.coordInput.placeholder = 'Paste lat,lon / DMS / Maps URL...';
    this.coordInput.className = 'w-48 sm:w-56 border border-[#4f483b] bg-[#0f0e0b] px-2 py-1 text-[11px] text-[#e6dec9] placeholder-[#756e5f] focus:border-[#d8a760] focus:outline-none';
    this.coordInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') cb.onLoadCoordinates(this.coordInput.value);
      e.stopPropagation();
    });
    this.coordInput.addEventListener('paste', () => {
      window.setTimeout(() => cb.onLoadCoordinates(this.coordInput.value), 0);
    });
    leftGroup.appendChild(this.coordInput);

    const loadBtn = this.makeBtn('GO', 'Load coordinates', () => cb.onLoadCoordinates(this.coordInput.value));
    loadBtn.className += ' border-[#7c6138] bg-[#2a2114] text-[#e8be78] hover:bg-[#3a2d1b]';
    leftGroup.appendChild(loadBtn);

    this.errorEl = document.createElement('span');
    this.errorEl.className = 'hidden px-1 text-[#d97862]';
    this.errorEl.setAttribute('role', 'alert');
    leftGroup.appendChild(this.errorEl);
    topBar.appendChild(leftGroup);

    const rightGroup = document.createElement('div');
    rightGroup.className = 'flex flex-wrap items-center justify-end gap-1.5';

    // Compact live clock + date + speed widget
    const clockBox = document.createElement('div');
    clockBox.className = 'pointer-events-auto flex items-center gap-1.5 border border-[#5f5848] bg-[#171511]/90 px-2 py-1 font-mono text-[10px] text-[#e6dec9] tabular-nums';
    this.clockTimeEl = document.createElement('span');
    this.clockTimeEl.className = 'font-bold text-[#f2cf8e]';
    this.clockTimeEl.textContent = '10:30';
    this.clockDateEl = document.createElement('span');
    this.clockDateEl.className = 'text-[#9b9380]';
    this.clockDateEl.textContent = '2026-06-21';
    const slowBtn = this.makeMiniBtn('[', 'Slower time', () => cb.onTimeSpeedStep(-1));
    this.clockSpeedBtn = this.makeMiniBtn('60x', 'Pause/resume clock [P]', cb.onTimePauseToggle);
    const fastBtn = this.makeMiniBtn(']', 'Faster time', () => cb.onTimeSpeedStep(1));
    clockBox.append(this.clockTimeEl, this.clockDateEl, slowBtn, this.clockSpeedBtn, fastBtn);
    rightGroup.appendChild(clockBox);

    this.perfEl = document.createElement('div');
    this.perfEl.className = 'pointer-events-auto flex flex-col items-end gap-0.5 border border-[#5f5848] bg-[#171511]/90 px-2 py-1 font-mono text-[10px] text-[#c7bfa8] tabular-nums';
    this.perfEl.setAttribute('aria-label', 'Performance metrics');
    this.perfLineEl = document.createElement('div');
    this.perfLineEl.textContent = '-- FPS (--ms) | max5s: --ms | -- tris | -- dc | 640x360 | sh:BLOB';
    this.perfGpuEl = document.createElement('div');
    this.perfGpuEl.className = 'text-[9px] text-[#9b9380]';
    this.perfGpuEl.textContent = 'GPU: detecting...';
    this.perfEl.append(this.perfLineEl, this.perfGpuEl);
    rightGroup.appendChild(this.perfEl);
    topBar.appendChild(rightGroup);
    this.root.appendChild(topBar);

    const mid = document.createElement('div');
    mid.className = 'flex flex-col items-center justify-center';
    this.waitingBanner = document.createElement('div');
    this.waitingBanner.className = 'hidden border border-[#7c6138] bg-[#171511]/95 px-3 py-1.5 text-[11px] uppercase tracking-wider text-[#e8be78]';
    this.waitingBanner.textContent = 'Streaming terrain chunk...';
    mid.appendChild(this.waitingBanner);
    this.root.appendChild(mid);

    const bottomWrap = document.createElement('div');
    bottomWrap.className = 'flex flex-col items-center gap-1';

    this.lockHint = document.createElement('div');
    this.lockHint.className = 'border border-[#474236] bg-[#14120e]/85 px-2.5 py-0.5 text-[10px] text-[#aba28d]';
    this.lockHint.textContent = 'Click viewport to look · WASD move · Shift run · F fly · [ ] time · P pause · ` tune';
    bottomWrap.appendChild(this.lockHint);

    this.collapseBtn = this.makeBtn('▾ Hide Controls [H]', 'Toggle control bar', () => this.setCollapsed(!this.collapsed));
    this.collapseBtn.className += ' pointer-events-auto py-0.5 px-2 text-[10px]';
    bottomWrap.appendChild(this.collapseBtn);

    this.bottomDock = document.createElement('div');
    this.bottomDock.className = 'pointer-events-auto flex max-w-[96vw] flex-col gap-1.5 border border-[#5f5848] bg-[#171511]/92 px-2.5 py-1.5';

    const btnRow = document.createElement('div');
    btnRow.className = 'flex flex-wrap items-center justify-center gap-1.5';
    this.modeBtn = this.makeBtn('Mode: Terrain [M]', 'Switch between real terrain and diorama', cb.onToggleMode);
    this.snapBtn = this.makeBtn('Snap: OFF [V]', 'Toggle PS1 vertex snapping and affine warping', cb.onToggleSnapAffine);
    this.shadowBtn = this.makeBtn('Shd: BLOB', 'Cycle shadows OFF / BLOB / REAL', cb.onCycleShadows);
    this.carveBtn = this.makeBtn('Carve: OFF', 'Toggle OSM river canyon carving', cb.onToggleCarve);
    this.natBtn = this.makeBtn('Nat: ON [G]', 'Toggle artificial/cloud removal from satellite tiles', cb.onToggleNaturalize);
    this.roadsBtn = this.makeBtn('Rds: OFF', 'Toggle 3D paved OSM roads and street lamps', cb.onToggleRoads3d);
    this.bldsBtn = this.makeBtn('Bld: OFF', 'Toggle 3D OSM buildings and chimney smoke', cb.onToggleBuildings3d);
    this.bobBtn = this.makeBtn('Bob: ON', 'Toggle walking head-bob', cb.onToggleHeadBob);
    this.audioBtn = this.makeBtn('Snd: ON [N]', 'Mute or unmute ambient audio', cb.onAudioToggle);
    this.debugBtn = this.makeBtn('Tiles [T]', 'Toggle elevation and imagery tile inspector', cb.onToggleDebug);
    const tuneBtn = this.makeBtn('Tune [`]', 'Toggle live tuning panel', cb.onToggleTuning);
    this.qualityBtn = this.makeBtn('Auto-Q: ON', 'Toggle automatic FPS quality fallback', cb.onToggleAutoQuality);
    const resetQBtn = this.makeBtn('Reset Q', 'Reset quality fallback', cb.onResetQuality);
    const fpsBtn = this.makeBtn('FPS [O]', 'Toggle FPS readout', cb.onToggleFps);
    btnRow.append(
      this.modeBtn, this.snapBtn, this.shadowBtn, this.carveBtn, this.natBtn, this.roadsBtn, this.bldsBtn,
      this.bobBtn, this.audioBtn, this.debugBtn, tuneBtn, this.qualityBtn, resetQBtn, fpsBtn,
    );

    const sliderRow = document.createElement('div');
    sliderRow.className = 'flex flex-wrap items-center justify-center gap-3 border-t border-[#3b362b] pt-1 text-[10px] text-[#c7bfa8]';

    const todWrap = document.createElement('div');
    todWrap.className = 'flex items-center gap-1.5';
    const todTag = document.createElement('span');
    todTag.className = 'whitespace-nowrap';
    todTag.textContent = 'Time';
    this.timeJumpInput = document.createElement('input');
    this.timeJumpInput.type = 'text';
    this.timeJumpInput.value = '10:30';
    this.timeJumpInput.placeholder = 'HH:MM';
    this.timeJumpInput.setAttribute('aria-label', 'Jump to time HH:MM');
    this.timeJumpInput.className = 'w-12 border border-[#4f483b] bg-[#0f0e0b] px-1 py-0.5 text-center font-mono text-[10px] text-[#f2cf8e] focus:border-[#d8a760] focus:outline-none';
    this.timeJumpInput.addEventListener('focus', () => { this.userEditingTime = true; });
    this.timeJumpInput.addEventListener('blur', () => { this.userEditingTime = false; });
    this.timeJumpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        cb.onTimeStringSubmit(this.timeJumpInput.value);
        this.timeJumpInput.blur();
      }
      e.stopPropagation();
    });

    this.todSlider = document.createElement('input');
    this.todSlider.type = 'range';
    this.todSlider.min = '0';
    this.todSlider.max = '24';
    this.todSlider.step = '0.1';
    this.todSlider.value = '10.5';
    this.todSlider.setAttribute('aria-label', 'Time of day');
    this.todSlider.className = 'w-24 cursor-pointer accent-[#d8a760]';
    this.todSlider.addEventListener('input', () => cb.onTimeChange(Number(this.todSlider.value)));
    todWrap.append(todTag, this.timeJumpInput, this.todSlider);

    const relWrap = document.createElement('label');
    relWrap.className = 'flex items-center gap-1.5';
    this.reliefLabel = document.createElement('span');
    this.reliefLabel.className = 'w-20 whitespace-nowrap tabular-nums';
    this.reliefLabel.textContent = 'Relief 1.0x';
    const relSlider = document.createElement('input');
    relSlider.type = 'range';
    relSlider.min = '1';
    relSlider.max = '2.5';
    relSlider.step = '0.1';
    relSlider.value = '1';
    relSlider.setAttribute('aria-label', 'Terrain relief boost');
    relSlider.className = 'w-20 cursor-pointer accent-[#d8a760]';
    relSlider.addEventListener('input', () => {
      const s = Number(relSlider.value);
      this.reliefLabel.textContent = `Relief ${s.toFixed(1)}x`;
      cb.onReliefChange(s);
    });
    relWrap.append(this.reliefLabel, relSlider);

    const volWrap = document.createElement('label');
    volWrap.className = 'flex items-center gap-1.5';
    const volTag = document.createElement('span');
    volTag.className = 'whitespace-nowrap';
    volTag.textContent = 'Vol';
    const volSlider = document.createElement('input');
    volSlider.type = 'range';
    volSlider.min = '0';
    volSlider.max = '1';
    volSlider.step = '0.05';
    volSlider.value = '0.45';
    volSlider.setAttribute('aria-label', 'Ambient audio volume');
    volSlider.className = 'w-16 cursor-pointer accent-[#d8a760]';
    volSlider.addEventListener('input', () => cb.onAudioVolume(Number(volSlider.value)));
    volWrap.append(volTag, volSlider);

    sliderRow.append(todWrap, relWrap, volWrap);

    const metaRow = document.createElement('div');
    metaRow.className = 'flex w-full flex-wrap items-center justify-between gap-2 border-t border-[#3b362b] pt-1 text-[10px] text-[#9b9380]';
    this.statusEl = document.createElement('span');
    this.statusEl.textContent = 'Ready';
    const attrEl = document.createElement('span');
    attrEl.textContent = ESRI_ATTRIBUTION;
    metaRow.append(this.statusEl, attrEl);

    this.bottomDock.append(btnRow, sliderRow, metaRow);
    bottomWrap.appendChild(this.bottomDock);
    this.root.appendChild(bottomWrap);
  }

  private makeBtn(text: string, ariaLabel: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.setAttribute('aria-label', ariaLabel);
    b.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] px-2 py-1 text-[10px] uppercase tracking-wide text-[#d8d0be] hover:bg-[#312c22] active:bg-[#3e3729]';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  private makeMiniBtn(text: string, ariaLabel: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.setAttribute('aria-label', ariaLabel);
    b.className = 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-1 py-0 text-[10px] text-[#e8be78] hover:bg-[#342e23]';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  setClockState(st: ClockState): void {
    this.clockTimeEl.textContent = st.formattedTime;
    this.clockDateEl.textContent = st.formattedDate;
    this.clockSpeedBtn.textContent = st.paused ? 'PAUSED' : `${st.scale}x`;
    this.clockSpeedBtn.classList.toggle('text-[#d97862]', st.paused);
    if (!this.userEditingTime) {
      this.timeJumpInput.value = st.formattedTime;
      this.todSlider.value = st.hour.toFixed(2);
    }
  }

  setCollapsed(c: boolean): void {
    this.collapsed = c;
    this.bottomDock.classList.toggle('hidden', c);
    this.collapseBtn.textContent = c ? '▴ Show Controls [H]' : '▾ Hide Controls [H]';
  }
  toggleCollapsed(): void { this.setCollapsed(!this.collapsed); }
  setCoordInputValue(v: string): void { this.coordInput.value = v; }
  setError(msg: string | null): void {
    this.errorEl.textContent = msg ?? '';
    this.errorEl.classList.toggle('hidden', !msg);
  }
  setStatus(text: string): void { this.statusEl.textContent = text; }
  setModeLabel(isTerrain: boolean): void { this.modeBtn.textContent = isTerrain ? 'Mode: Terrain [M]' : 'Mode: Diorama [M]'; }
  setSnapLabel(on: boolean): void {
    this.snapBtn.textContent = on ? 'Snap: ON [V]' : 'Snap: OFF [V]';
    this.snapBtn.classList.toggle('text-[#e8be78]', on);
  }
  setShadowModeLabel(mode: ShadowMode): void {
    this.shadowBtn.textContent = `Shd: ${mode}`;
    this.shadowBtn.classList.toggle('text-[#e8be78]', mode !== 'OFF');
  }
  setCarveLabel(on: boolean): void {
    this.carveBtn.textContent = on ? 'Carve: ON' : 'Carve: OFF';
    this.carveBtn.classList.toggle('text-[#e8be78]', on);
  }
  setNaturalizeLabel(on: boolean): void {
    this.natBtn.textContent = on ? 'Nat: ON [G]' : 'Nat: OFF [G]';
    this.natBtn.classList.toggle('text-[#e8be78]', on);
  }
  setRoads3dLabel(on: boolean): void {
    this.roadsBtn.textContent = on ? 'Rds: ON' : 'Rds: OFF';
    this.roadsBtn.classList.toggle('text-[#e8be78]', on);
  }
  setBuildings3dLabel(on: boolean): void {
    this.bldsBtn.textContent = on ? 'Bld: ON' : 'Bld: OFF';
    this.bldsBtn.classList.toggle('text-[#e8be78]', on);
  }
  setBobLabel(on: boolean): void {
    this.bobBtn.textContent = on ? 'Bob: ON' : 'Bob: OFF';
    this.bobBtn.classList.toggle('text-[#e8be78]', on);
  }
  setAudioLabel(enabled: boolean): void {
    this.audioBtn.textContent = enabled ? 'Snd: ON [N]' : 'Snd: OFF [N]';
    this.audioBtn.classList.toggle('text-[#e8be78]', enabled);
  }
  setDebugActive(on: boolean): void { this.debugBtn.classList.toggle('text-[#e8be78]', on); }
  setAutoQualityLabel(on: boolean): void { this.qualityBtn.textContent = on ? 'Auto-Q: ON' : 'Auto-Q: OFF'; }
  setPerf(
    fps: number,
    tris: number,
    dc: number,
    res: string,
    shadowInfo: string,
    over: boolean,
    forestInfo?: string,
    extra?: {
      frameMs?: number;
      maxTaskMs?: number;
      gpuName?: string;
      isSoftwareGl?: boolean;
    },
  ): void {
    const fTag = forestInfo ? ` | ${forestInfo}` : '';
    const frameTag = extra?.frameMs !== undefined ? ` (${extra.frameMs.toFixed(1)}ms)` : '';
    const taskTag = extra?.maxTaskMs !== undefined ? ` | max5s:${extra.maxTaskMs.toFixed(0)}ms` : '';
    this.perfLineEl.textContent = `${Math.round(fps)} FPS${frameTag}${taskTag} | ${(tris / 1000).toFixed(1)}k tris | ${dc} dc | ${res} | sh:${shadowInfo}${fTag}`;
    this.perfLineEl.classList.toggle('text-[#d97862]', over);
    if (extra?.gpuName !== undefined) {
      if (extra.isSoftwareGl) {
        this.perfGpuEl.textContent = `GPU: ${extra.gpuName} · SOFTWARE RENDERING`;
        this.perfGpuEl.className = 'text-[9px] font-bold text-[#ff7355]';
      } else {
        this.perfGpuEl.textContent = `GPU: ${extra.gpuName}`;
        this.perfGpuEl.className = 'text-[9px] text-[#9b9380]';
      }
    }
  }
  setPerfVisible(v: boolean): void { this.perfEl.classList.toggle('hidden', !v); }
  setVisible(v: boolean): void { this.root.classList.toggle('hidden', !v); }
  setWaiting(v: boolean): void { this.waitingBanner.classList.toggle('hidden', !v); }
  setLocked(v: boolean): void { this.lockHint.classList.toggle('hidden', v); }
  dispose(): void { this.root.innerHTML = ''; }
}
