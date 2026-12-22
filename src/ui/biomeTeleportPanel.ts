/**
 * PSX-styled Biome Teleport Menu toggled with [B].
 * Lets players jump straight to any biome (especially the rare Sunny Glade)
 * and test Golden Hour vs midday lighting directly. Zero backdrop-filter blur.
 */

import { BIOME_TELEPORT_OPTIONS, type BiomeTeleportId } from '../world/sunnyGlade';

export interface BiomePanelCallbacks {
  onTeleport: (id: BiomeTeleportId) => void;
  onJumpGoldenHour: (preferEvening: boolean) => void;
  onJumpNoon: () => void;
  onOpenChange?: (open: boolean) => void;
}

export interface BiomePanelSyncState {
  sunElevationDeg: number;
  goldenHourFactor: number;
  activeGladeId: number;
  organicGladeCount: number;
  totalGladeCount: number;
  activeRedwoodId?: number;
  organicRedwoodCount?: number;
  totalRedwoodCount?: number;
  redwoodRegionLabel?: string | null;
  distances: Partial<Record<BiomeTeleportId, number | null>>;
}

function fmtDist(
  distM: number | null | undefined,
  id: BiomeTeleportId,
  totalGlades: number,
  totalRedwoods: number,
): string {
  if (id === 'sunnyGlade' && totalGlades === 0) return 'visit';
  if (id === 'redwoodBasin' && totalRedwoods === 0) return 'visit';
  if (distM === undefined) return '...';
  if (distM === null) return 'none';
  if (distM < 1000) return `${Math.round(distM)}m`;
  return `${(distM / 1000).toFixed(1)}km`;
}

export class BiomeTeleportPanel {
  private readonly panel: HTMLElement;
  private readonly sunStatusEl: HTMLElement;
  private readonly gladeNoteEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly distBadges = new Map<BiomeTeleportId, HTMLElement>();
  private readonly cb: BiomePanelCallbacks;
  private readonly onWindowKeyDown: (e: KeyboardEvent) => void;
  private open = false;

  constructor(root: HTMLElement, cb: BiomePanelCallbacks) {
    this.cb = cb;

    this.panel = document.createElement('div');
    this.panel.id = 'biome-teleport-panel';
    this.panel.className =
      'pointer-events-auto fixed left-3 top-14 z-30 hidden max-h-[82vh] w-[312px] max-w-[92vw] flex-col border border-[#6e644f] bg-[#171511]/95 text-[11px] text-[#dcd4c0] shadow-lg';
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Biome Teleport Menu');

    const stop = (e: Event) => e.stopPropagation();
    this.panel.addEventListener('click', stop);
    this.panel.addEventListener('mousedown', stop);
    this.panel.addEventListener('pointerdown', stop);
    this.panel.addEventListener('keydown', (e) => {
      if (e.code === 'Escape' || e.code === 'KeyB') {
        e.preventDefault();
        this.setOpen(false);
      }
      e.stopPropagation();
    });
    this.panel.addEventListener('keyup', stop);

    // Header
    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-[#4a4335] bg-[#1e1b15] px-2.5 py-2';
    const title = document.createElement('span');
    title.className = 'font-bold uppercase tracking-wider text-[#e8be78]';
    title.textContent = 'Biome Teleport [B]';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close biome menu');
    closeBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] px-1.5 py-0 text-[12px] leading-tight text-[#d8d0be] hover:bg-[#312c22]';
    closeBtn.addEventListener('click', () => this.setOpen(false));
    header.append(title, closeBtn);
    this.panel.appendChild(header);

    // Golden Hour status + quick time jump bar
    const timeBox = document.createElement('div');
    timeBox.className = 'flex flex-col gap-1.5 border-b border-[#3b362b] bg-[#12100d] px-2.5 py-2';

    this.sunStatusEl = document.createElement('div');
    this.sunStatusEl.className = 'flex items-center justify-between text-[10px] font-mono tabular-nums text-[#aba28d]';
    this.sunStatusEl.textContent = 'Sun: --° · Normal Clearing';
    timeBox.appendChild(this.sunStatusEl);

    const timeBtns = document.createElement('div');
    timeBtns.className = 'grid grid-cols-3 gap-1';
    const makeTimeBtn = (label: string, titleText: string, onClick: () => void, accent: boolean) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = titleText;
      b.className = accent
        ? 'cursor-pointer border border-[#8d6f3b] bg-[#2d2313] px-1.5 py-1 text-[9px] uppercase tracking-wide text-[#f2cf8e] hover:bg-[#3d3019]'
        : 'cursor-pointer border border-[#4f483b] bg-[#211e18] px-1.5 py-1 text-[9px] uppercase tracking-wide text-[#c7bfa8] hover:bg-[#302b22]';
      b.addEventListener('click', onClick);
      return b;
    };
    timeBtns.append(
      makeTimeBtn('Golden AM', 'Jump to morning Golden Hour', () => this.cb.onJumpGoldenHour(false), true),
      makeTimeBtn('Golden PM', 'Jump to evening Golden Hour', () => this.cb.onJumpGoldenHour(true), true),
      makeTimeBtn('Noon', 'Jump to midday (normal clearing)', () => this.cb.onJumpNoon(), false),
    );
    timeBox.appendChild(timeBtns);

    this.gladeNoteEl = document.createElement('div');
    this.gladeNoteEl.className = 'text-[9px] leading-snug text-[#9b9380]';
    this.gladeNoteEl.textContent = 'Sunny Glade aura & sunbeams activate only at Golden Hour.';
    timeBox.appendChild(this.gladeNoteEl);
    this.panel.appendChild(timeBox);

    // Biome list
    const list = document.createElement('div');
    list.className = 'flex flex-1 flex-col gap-1 overflow-y-auto p-2';

    for (const opt of BIOME_TELEPORT_OPTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = opt.rare
        ? 'flex w-full cursor-pointer items-center justify-between gap-2 border border-[#8d6f3b] bg-[#241e12] px-2 py-1.5 text-left hover:bg-[#332917] active:bg-[#3f331c]'
        : 'flex w-full cursor-pointer items-center justify-between gap-2 border border-[#464034] bg-[#1e1b15] px-2 py-1.5 text-left hover:bg-[#2a261e] active:bg-[#353026]';
      btn.addEventListener('click', () => this.cb.onTeleport(opt.id));

      const left = document.createElement('div');
      left.className = 'flex items-center gap-2 min-w-0';

      const swatch = document.createElement('span');
      swatch.className = 'h-3.5 w-3.5 shrink-0 border border-[#0d0c0a]';
      swatch.style.backgroundColor = opt.swatchHex;

      const textWrap = document.createElement('div');
      textWrap.className = 'flex flex-col min-w-0';

      const nameRow = document.createElement('div');
      nameRow.className = 'flex items-center gap-1.5';
      const nameEl = document.createElement('span');
      nameEl.className = opt.rare ? 'font-bold text-[#f2cf8e]' : 'font-semibold text-[#e2dac6]';
      nameEl.textContent = opt.label;
      nameRow.appendChild(nameEl);

      if (opt.rare) {
        const rareTag = document.createElement('span');
        rareTag.className = 'border border-[#9b7a3f] bg-[#362912] px-1 py-0 text-[8px] font-bold uppercase tracking-wider text-[#f5d88e]';
        rareTag.textContent = 'RARE';
        nameRow.appendChild(rareTag);
      }

      const subEl = document.createElement('span');
      subEl.className = 'truncate text-[9px] text-[#9b9380]';
      subEl.textContent = opt.subtitle;

      textWrap.append(nameRow, subEl);
      left.append(swatch, textWrap);

      const distEl = document.createElement('span');
      distEl.className = 'shrink-0 font-mono text-[9px] tabular-nums text-[#aba28d]';
      distEl.textContent = '...';
      this.distBadges.set(opt.id, distEl);

      btn.append(left, distEl);
      list.appendChild(btn);
    }

    this.panel.appendChild(list);

    // Bottom status bar
    this.statusEl = document.createElement('div');
    this.statusEl.className = 'border-t border-[#3b362b] bg-[#12100d] px-2.5 py-1.5 text-[10px] text-[#c7bfa8]';
    this.statusEl.textContent = 'Pick a biome to teleport instantly.';
    this.panel.appendChild(this.statusEl);

    root.appendChild(this.panel);

    this.onWindowKeyDown = (e) => {
      if (this.open && e.code === 'Escape') {
        e.preventDefault();
        this.setOpen(false);
      }
    };
    window.addEventListener('keydown', this.onWindowKeyDown);
  }

  isOpen(): boolean {
    return this.open;
  }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    this.panel.classList.toggle('hidden', !open);
    this.panel.classList.toggle('flex', open);
    this.cb.onOpenChange?.(open);
  }

  toggle(): boolean {
    this.setOpen(!this.open);
    return this.open;
  }

  setStatus(msg: string, isError = false): void {
    this.statusEl.textContent = msg;
    this.statusEl.className = isError
      ? 'border-t border-[#3b362b] bg-[#12100d] px-2.5 py-1.5 text-[10px] text-[#d97862]'
      : 'border-t border-[#3b362b] bg-[#12100d] px-2.5 py-1.5 text-[10px] text-[#e8cf95]';
  }

  syncState(state: BiomePanelSyncState): void {
    const elevStr = `${state.sunElevationDeg.toFixed(1)}°`;
    const isGolden = state.goldenHourFactor > 0.08;
    const pct = Math.round(state.goldenHourFactor * 100);
    if (isGolden) {
      this.sunStatusEl.innerHTML = '';
      const s1 = document.createElement('span');
      s1.textContent = `Sun ${elevStr}`;
      const s2 = document.createElement('span');
      s2.className = 'font-bold text-[#f5cf74]';
      s2.textContent = `GOLDEN HOUR ${pct}%`;
      this.sunStatusEl.append(s1, s2);
    } else {
      this.sunStatusEl.innerHTML = '';
      const s1 = document.createElement('span');
      s1.textContent = `Sun ${elevStr}`;
      const s2 = document.createElement('span');
      s2.className = 'text-[#9b9380]';
      s2.textContent = 'Normal Clearing';
      this.sunStatusEl.append(s1, s2);
    }

    if ((state.activeRedwoodId ?? -1) > 0) {
      const reg = state.redwoodRegionLabel ? ` (${state.redwoodRegionLabel})` : '';
      this.gladeNoteEl.textContent = `Inside Ancient Redwood Basin${reg} · misty sanctuary active all day.`;
      this.gladeNoteEl.className = 'text-[9px] leading-snug text-[#d9a27c]';
    } else if (state.activeGladeId > 0 && isGolden) {
      this.gladeNoteEl.textContent = 'Inside Sunny Glade · Golden Hour glow & sunbeams active.';
      this.gladeNoteEl.className = 'text-[9px] leading-snug text-[#e8cf80]';
    } else if (state.redwoodRegionLabel && (state.organicRedwoodCount ?? 0) > 0) {
      this.gladeNoteEl.textContent = `${state.redwoodRegionLabel} · ${state.organicRedwoodCount} Redwood Basin${state.organicRedwoodCount === 1 ? '' : 's'} nearby.`;
      this.gladeNoteEl.className = 'text-[9px] leading-snug text-[#d9a27c]';
    } else if (state.organicGladeCount > 0 || (state.organicRedwoodCount ?? 0) > 0) {
      this.gladeNoteEl.textContent = `Organic rare rolls: ${state.organicGladeCount} Glade · ${state.organicRedwoodCount ?? 0} Redwood.`;
      this.gladeNoteEl.className = 'text-[9px] leading-snug text-[#a9a08a]';
    } else if (state.totalGladeCount > 0 || (state.totalRedwoodCount ?? 0) > 0) {
      this.gladeNoteEl.textContent = 'Visiting rare landmark biome · Sunny Glade shines at Golden Hour.';
      this.gladeNoteEl.className = 'text-[9px] leading-snug text-[#9b9380]';
    } else {
      this.gladeNoteEl.textContent = 'Rare rolls: none here. Click a rare biome to visit one.';
      this.gladeNoteEl.className = 'text-[9px] leading-snug text-[#9b9380]';
    }

    const totalRw = state.totalRedwoodCount ?? 0;
    for (const opt of BIOME_TELEPORT_OPTIONS) {
      const badge = this.distBadges.get(opt.id);
      if (!badge) continue;
      const dist = state.distances[opt.id];
      badge.textContent = fmtDist(dist, opt.id, state.totalGladeCount, totalRw);
      const isLazyVisit =
        (opt.id === 'sunnyGlade' && state.totalGladeCount === 0) ||
        (opt.id === 'redwoodBasin' && totalRw === 0);
      badge.className =
        dist === null && !isLazyVisit
          ? 'shrink-0 font-mono text-[9px] tabular-nums text-[#726b5c]'
          : opt.rare
            ? 'shrink-0 font-mono text-[9px] font-bold tabular-nums text-[#f2cf8e]'
            : 'shrink-0 font-mono text-[9px] tabular-nums text-[#aba28d]';
    }
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onWindowKeyDown);
    this.panel.remove();
  }
}
