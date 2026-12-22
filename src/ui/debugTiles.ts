/**
 * Tile debug inspector overlay: shows decoded Terrarium elevation heightmap,
 * raw Esri imagery (with Before / After / Mask overlay toggle), naturalization mask,
 * PSX-stylized dithered tile, per-tile OSM status, and PNG export buttons for fixtures.
 */

import {
  MASK_AGRICULTURAL,
  MASK_ARTIFICIAL,
  MASK_CLOUD,
  MASK_CLOUD_SHADOW,
  type NaturalizeStats,
} from '../data/naturalize';
import type { OsmTileStatus } from '../data/overpass';
import type { DemTile, RgbaImage } from '../data/types';
import {
  SPECIES_BIRCH,
  SPECIES_BROADLEAF,
  SPECIES_CONIFER,
  SPECIES_DWARF_PINE,
  type ForestField,
} from '../world/forestField';

type PreviewMode = 'overlay' | 'before' | 'after' | 'forest';

const PREVIEW_MODES: ReadonlyArray<PreviewMode> = ['overlay', 'before', 'after', 'forest'];
const PREVIEW_LABELS: Record<PreviewMode, string> = {
  overlay: 'View: Mask Overlay',
  before: 'View: Before (Raw)',
  after: 'View: After (Clean)',
  forest: 'View: Forest Density',
};

function drawRgbaToCanvas(canvas: HTMLCanvasElement, img: RgbaImage): void {
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
}

function drawOverlayToCanvas(canvas: HTMLCanvasElement, raw: RgbaImage, mask: Uint8Array | null): void {
  canvas.width = raw.width;
  canvas.height = raw.height;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  const out = new Uint8ClampedArray(raw.data);
  if (mask && mask.length === raw.width * raw.height) {
    const a = 0.48;
    const inv = 1 - a;
    for (let i = 0; i < mask.length; i++) {
      const cls = mask[i];
      if (cls === 0) continue;
      let mr = 0, mg = 0, mb = 0;
      if (cls === MASK_ARTIFICIAL) { mr = 224; mg = 90; mb = 58; }
      else if (cls === MASK_AGRICULTURAL) { mr = 245; mg = 158; mb = 11; }
      else if (cls === MASK_CLOUD) { mr = 216; mg = 244; mb = 255; }
      else if (cls === MASK_CLOUD_SHADOW) { mr = 90; mg = 104; mb = 232; }
      const o = i * 4;
      out[o] = Math.round(out[o] * inv + mr * a);
      out[o + 1] = Math.round(out[o + 1] * inv + mg * a);
      out[o + 2] = Math.round(out[o + 2] * inv + mb * a);
    }
  }
  ctx.putImageData(new ImageData(out, raw.width, raw.height), 0, 0);
}

function drawDemToCanvas(canvas: HTMLCanvasElement, dem: DemTile): { min: number; max: number } {
  canvas.width = dem.width;
  canvas.height = dem.height;
  const ctx = canvas.getContext('2d')!;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < dem.heights.length; i++) {
    const h = dem.heights[i];
    if (h < min) min = h;
    if (h > max) max = h;
  }
  const span = Math.max(1, max - min);
  const out = new Uint8ClampedArray(dem.width * dem.height * 4);
  for (let i = 0; i < dem.heights.length; i++) {
    const t = Math.round(((dem.heights[i] - min) / span) * 255);
    const o = i * 4;
    out[o] = t;
    out[o + 1] = Math.round(t * 0.96);
    out[o + 2] = Math.round(t * 0.85);
    out[o + 3] = 255;
  }
  ctx.putImageData(new ImageData(out, dem.width, dem.height), 0, 0);
  return { min, max };
}

function drawMaskToCanvas(
  canvas: HTMLCanvasElement,
  mask: Uint8Array | null,
  width: number,
  height: number,
): { art: number; agri: number; cld: number; shd: number } {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  const out = new Uint8ClampedArray(width * height * 4);
  let art = 0, agri = 0, cld = 0, shd = 0;
  if (!mask || mask.length !== width * height) {
    for (let i = 0; i < width * height; i++) {
      const o = i * 4;
      out[o] = 36; out[o + 1] = 40; out[o + 2] = 28; out[o + 3] = 255;
    }
  } else {
    for (let i = 0; i < mask.length; i++) {
      const cls = mask[i];
      const o = i * 4;
      if (cls === MASK_ARTIFICIAL) {
        out[o] = 224; out[o + 1] = 90; out[o + 2] = 58; art++;
      } else if (cls === MASK_AGRICULTURAL) {
        out[o] = 245; out[o + 1] = 158; out[o + 2] = 11; agri++;
      } else if (cls === MASK_CLOUD) {
        out[o] = 216; out[o + 1] = 244; out[o + 2] = 255; cld++;
      } else if (cls === MASK_CLOUD_SHADOW) {
        out[o] = 90; out[o + 1] = 104; out[o + 2] = 232; shd++;
      } else {
        out[o] = 36; out[o + 1] = 40; out[o + 2] = 28;
      }
      out[o + 3] = 255;
    }
  }
  ctx.putImageData(new ImageData(out, width, height), 0, 0);
  return { art, agri, cld, shd };
}

function downloadRgbaPng(img: RgbaImage, filename: string): void {
  const cv = document.createElement('canvas');
  drawRgbaToCanvas(cv, img);
  cv.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
}

function downloadMaskPng(mask: Uint8Array, width: number, height: number, filename: string): void {
  const cv = document.createElement('canvas');
  drawMaskToCanvas(cv, mask, width, height);
  cv.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
}

function drawForestFieldToCanvas(canvas: HTMLCanvasElement, field: ForestField | null): void {
  const size = field?.size ?? 128;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  const out = new Uint8ClampedArray(size * size * 4);
  if (!field) {
    for (let i = 0; i < size * size; i++) {
      const o = i * 4;
      out[o] = 24; out[o + 1] = 26; out[o + 2] = 22; out[o + 3] = 255;
    }
  } else {
    for (let i = 0; i < size * size; i++) {
      const d = field.density[i] / 255;
      const sh = field.shrubDensity[i] / 255;
      const sp = field.species[i];
      const o = i * 4;
      if (d <= 0.03 && sh <= 0.2) {
        out[o] = 24; out[o + 1] = 26; out[o + 2] = 24;
      } else {
        let cr = 46, cg = 136, cb = 62;
        if (sp === SPECIES_CONIFER) { cr = 24; cg = 96; cb = 52; }
        else if (sp === SPECIES_BROADLEAF) { cr = 68; cg = 166; cb = 64; }
        else if (sp === SPECIES_BIRCH) { cr = 134; cg = 186; cb = 82; }
        else if (sp === SPECIES_DWARF_PINE) { cr = 64; cg = 118; cb = 92; }
        const k = Math.max(d, sh * 0.45);
        out[o] = Math.round(22 + cr * k);
        out[o + 1] = Math.round(24 + cg * k);
        out[o + 2] = Math.round(22 + cb * k);
      }
      out[o + 3] = 255;
    }
  }
  ctx.putImageData(new ImageData(out, size, size), 0, 0);
}

interface LastTileState {
  key: string;
  dem: DemTile;
  raw: RgbaImage;
  styled: RgbaImage;
  clean: RgbaImage;
  mask: Uint8Array | null;
  stats: NaturalizeStats | null;
  forestField: ForestField | null;
}

export class TileDebugOverlay {
  private readonly panel: HTMLElement;
  private readonly labelEl: HTMLElement;
  private readonly modeBtn: HTMLButtonElement;
  private readonly demCanvas: HTMLCanvasElement;
  private readonly rawCanvas: HTMLCanvasElement;
  private readonly rawCapEl: HTMLElement;
  private readonly maskCanvas: HTMLCanvasElement;
  private readonly psxCanvas: HTMLCanvasElement;
  private readonly statsEl: HTMLElement;
  private readonly osmEl: HTMLElement;
  private readonly osmStatuses = new Map<string, OsmTileStatus>();
  private previewMode: PreviewMode = 'overlay';
  private lastTile: LastTileState | null = null;
  private dirty = false;
  private visible = false;

  constructor(root: HTMLElement) {
    this.panel = document.createElement('div');
    this.panel.className =
      'pointer-events-auto fixed left-2.5 top-12 z-20 hidden w-[520px] max-w-[95vw] border border-[#6e6452] bg-[#14120e]/95 p-2 text-[10px] text-[#d8d0be]';
    this.panel.setAttribute('aria-label', 'Tile data debug inspector');

    const head = document.createElement('div');
    head.className = 'mb-1.5 flex items-center justify-between gap-2 border-b border-[#3b362b] pb-1';
    this.labelEl = document.createElement('span');
    this.labelEl.className = 'truncate font-bold text-[#e8be78]';
    this.labelEl.textContent = 'Tile Debug — Waiting for chunk...';

    const controls = document.createElement('div');
    controls.className = 'flex items-center gap-1';

    this.modeBtn = document.createElement('button');
    this.modeBtn.type = 'button';
    this.modeBtn.textContent = PREVIEW_LABELS[this.previewMode];
    this.modeBtn.className =
      'cursor-pointer border border-[#544d3e] bg-[#221f19] px-1.5 py-0.5 text-[9px] text-[#e8be78] hover:bg-[#312c22]';
    this.modeBtn.addEventListener('click', () => this.cyclePreviewMode());

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'X';
    closeBtn.setAttribute('aria-label', 'Close tile debug inspector');
    closeBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] px-1.5 py-0.5 hover:bg-[#312c22]';
    closeBtn.addEventListener('click', () => this.setVisible(false));
    controls.append(this.modeBtn, closeBtn);
    head.append(this.labelEl, controls);
    this.panel.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'grid grid-cols-4 gap-1.5';

    const makeSlot = (caption: string) => {
      const wrap = document.createElement('div');
      wrap.className = 'flex flex-col items-center gap-0.5';
      const cv = document.createElement('canvas');
      cv.className = 'aspect-square w-full border border-[#443f33] bg-black [image-rendering:pixelated]';
      const cap = document.createElement('span');
      cap.className = 'text-[#9e9580]';
      cap.textContent = caption;
      wrap.append(cv, cap);
      grid.appendChild(wrap);
      return { cv, cap };
    };

    this.demCanvas = makeSlot('Terrarium DEM').cv;
    const rawSlot = makeSlot('Esri + Mask');
    this.rawCanvas = rawSlot.cv;
    this.rawCapEl = rawSlot.cap;
    this.maskCanvas = makeSlot('Nat. Mask').cv;
    this.psxCanvas = makeSlot('PSX Dithered').cv;
    this.panel.appendChild(grid);

    const legendRow = document.createElement('div');
    legendRow.className = 'mt-1 flex flex-wrap items-center justify-between gap-2';

    const legend = document.createElement('div');
    legend.className = 'flex flex-wrap gap-2 text-[9px] text-[#9e9580]';
    const items: ReadonlyArray<readonly [string, string]> = [
      ['#e05a3a', 'Artificial'],
      ['#f59e0b', 'Agricultural'],
      ['#d8f4ff', 'Cloud'],
      ['#5a68e8', 'Shadow'],
      ['#4b5538', 'Natural'],
    ];
    for (const [color, label] of items) {
      const span = document.createElement('span');
      const sw = document.createElement('b');
      sw.textContent = '■ ';
      sw.style.color = color;
      span.append(sw, document.createTextNode(label));
      legend.appendChild(span);
    }

    const exportBtns = document.createElement('div');
    exportBtns.className = 'flex items-center gap-1';
    const mkExportBtn = (text: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] px-1.5 py-0.5 text-[9px] text-[#d8d0be] hover:bg-[#312c22]';
      b.addEventListener('click', onClick);
      return b;
    };
    exportBtns.append(
      mkExportBtn('Save Raw PNG', () => {
        if (!this.lastTile) return;
        const safe = this.lastTile.key.replace(/\//g, '_');
        downloadRgbaPng(this.lastTile.raw, `tile_${safe}_raw.png`);
      }),
      mkExportBtn('Save Mask PNG', () => {
        if (!this.lastTile || !this.lastTile.mask) return;
        const safe = this.lastTile.key.replace(/\//g, '_');
        downloadMaskPng(this.lastTile.mask, this.lastTile.raw.width, this.lastTile.raw.height, `tile_${safe}_mask.png`);
      }),
    );

    legendRow.append(legend, exportBtns);
    this.panel.appendChild(legendRow);

    this.statsEl = document.createElement('div');
    this.statsEl.className = 'mt-1 font-mono text-[9px] text-[#aba28d]';
    this.statsEl.textContent = 'Press T to toggle inspector.';
    this.panel.appendChild(this.statsEl);

    this.osmEl = document.createElement('div');
    this.osmEl.className = 'mt-0.5 font-mono text-[9px] text-[#9ec48e]';
    this.osmEl.textContent = 'OSM: pending';
    this.panel.appendChild(this.osmEl);

    root.appendChild(this.panel);
  }

  private cyclePreviewMode(): void {
    const idx = (PREVIEW_MODES.indexOf(this.previewMode) + 1) % PREVIEW_MODES.length;
    this.previewMode = PREVIEW_MODES[idx];
    this.modeBtn.textContent = PREVIEW_LABELS[this.previewMode];
    if (this.visible) this.renderRawPreview();
  }

  private renderRawPreview(): void {
    if (!this.lastTile) return;
    if (this.previewMode === 'before') {
      drawRgbaToCanvas(this.rawCanvas, this.lastTile.raw);
      this.rawCapEl.textContent = 'Esri Before';
    } else if (this.previewMode === 'after') {
      drawRgbaToCanvas(this.rawCanvas, this.lastTile.clean);
      this.rawCapEl.textContent = 'Clean After';
    } else if (this.previewMode === 'forest') {
      drawForestFieldToCanvas(this.rawCanvas, this.lastTile.forestField);
      this.rawCapEl.textContent = 'Forest Density';
    } else {
      drawOverlayToCanvas(this.rawCanvas, this.lastTile.raw, this.lastTile.mask);
      this.rawCapEl.textContent = 'Esri + Mask';
    }
  }

  private renderOsmStatus(key: string): void {
    const st = this.osmStatuses.get(key);
    if (!st) {
      this.osmEl.className = 'mt-0.5 font-mono text-[9px] text-[#9e9580]';
      this.osmEl.textContent = 'OSM: pending';
      return;
    }
    if (st.state === 'ok') {
      this.osmEl.className = 'mt-0.5 font-mono text-[9px] text-[#9ec48e]';
      this.osmEl.textContent =
        `OSM ok (${st.source ?? 'net'}): ${st.roads ?? 0} rds · ${st.buildings ?? 0} blds · ` +
        `${st.areas ?? 0} areas · ${st.agricultural ?? 0} agri · ${st.railways ?? 0} rail · ${st.water ?? 0} water`;
    } else if (st.state === 'failed') {
      this.osmEl.className = 'mt-0.5 font-mono text-[9px] text-[#d97862]';
      this.osmEl.textContent =
        `OSM failed (HTTP ${st.httpStatus ?? 'err'}, retries ${st.retries}): ${st.error ?? 'error'}`;
    } else {
      this.osmEl.className = 'mt-0.5 font-mono text-[9px] text-[#e8be78]';
      this.osmEl.textContent = `OSM: ${st.state}${st.retries > 0 ? ` (retry #${st.retries})` : ''}...`;
    }
  }

  setOsmStatus(key: string, status: OsmTileStatus): void {
    this.osmStatuses.set(key, status);
    if (this.visible && this.lastTile && this.lastTile.key === key) {
      this.renderOsmStatus(key);
    }
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.panel.classList.toggle('hidden', !v);
    if (v && this.dirty && this.lastTile) {
      this.renderLastTile();
    }
  }

  toggle(): boolean {
    this.setVisible(!this.visible);
    return this.visible;
  }

  private renderLastTile(): void {
    const t = this.lastTile;
    if (!t) return;
    this.dirty = false;
    this.labelEl.textContent = `Tile ${t.key} (${t.raw.width}px)${t.dem.isFallback ? ' (fallback)' : ''}`;
    const range = drawDemToCanvas(this.demCanvas, t.dem);
    this.renderRawPreview();
    const counts = drawMaskToCanvas(this.maskCanvas, t.mask, t.raw.width, t.raw.height);
    drawRgbaToCanvas(this.psxCanvas, t.styled);
    const tot = Math.max(1, t.raw.width * t.raw.height);
    const pct = (n: number) => `${((n / tot) * 100).toFixed(1)}%`;
    const osmPx = t.stats?.osmMaskPixels ?? 0;
    const heurPx = t.stats?.heuristicMaskPixels ?? 0;
    const lumNote =
      t.stats?.naturalMedianLum !== undefined && t.stats?.fillMeanLum !== undefined
        ? ` | Lum nat:${t.stats.naturalMedianLum.toFixed(0)} fill:${t.stats.fillMeanLum.toFixed(0)}`
        : '';
    const forestNote = t.forestField ? ` | For ${(t.forestField.coverage * 100).toFixed(0)}%` : '';
    this.statsEl.textContent =
      `DEM ${range.min.toFixed(0)}–${range.max.toFixed(0)}m | ` +
      `Art ${pct(counts.art)} · Agri ${pct(counts.agri)} · Cld ${pct(counts.cld)} · Shd ${pct(counts.shd)} | ` +
      `OSM ${osmPx}px / Heur ${heurPx}px${lumNote}${forestNote}`;
    this.renderOsmStatus(t.key);
  }

  showTile(
    key: string,
    dem: DemTile,
    raw: RgbaImage,
    styled: RgbaImage,
    mask: Uint8Array | null = null,
    clean?: RgbaImage,
    stats?: NaturalizeStats | null,
    osmStatus?: OsmTileStatus,
    forestField?: ForestField | null,
  ): void {
    if (osmStatus) this.osmStatuses.set(key, osmStatus);
    this.lastTile = {
      key,
      dem,
      raw,
      styled,
      clean: clean ?? raw,
      mask,
      stats: stats ?? null,
      forestField: forestField ?? null,
    };
    this.dirty = true;
    if (!this.visible) return;
    this.renderLastTile();
  }

  dispose(): void {
    this.panel.remove();
  }
}
