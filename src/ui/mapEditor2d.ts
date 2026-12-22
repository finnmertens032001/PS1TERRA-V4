/**
 * Interactive top-down 2D shaded-relief map editor for the Map Generator screen.
 * Displays the ~35x35 km coarse basin relief with the hard inner map border drawn clearly,
 * live automatic & user rivers (with downhill direction arrows & ridge-cut warnings),
 * flooded fill-lake masks + overflow markers + outflow rivers, and drawn ponds/lakes.
 * Supports pan, zoom, select, drag control handles, and drawing all three water edit types.
 */

import { clamp, lerp } from '../core/math';
import type {
  BankCode,
  BiomeCode,
  CoarseReliefData,
  ComputedLakeMesh,
  MapPreviewData,
  MapRiverPath,
  UserEditMeta,
  UserFillLakeEdit,
  UserPondEdit,
  UserRiverEdit,
  UserWaterEdit,
  Vec2,
} from '../terrain/mapTypes';
import {
  BIOME_VIEW_LEGEND,
  computeMapEcology,
  getBiomeViewColor,
  type ForestTypeCode,
} from '../world/biomeEcology';

export type MapEditorTool = 'select' | 'river' | 'fillLake' | 'pondCircle' | 'pondPoly';
export type MapViewMode = 'relief' | 'biome';

export interface MapEditor2DCallbacks {
  onAddEdit: (edit: UserWaterEdit) => void;
  onUpdateEdit: (edit: UserWaterEdit, pushUndo: boolean) => void;
  onSelectionChange: (editIds: Set<string>, autoRiverIds: Set<number>) => void;
  onDraftChange?: (info: { tool: MapEditorTool; count: number }) => void;
}

interface DragState {
  editId: string;
  handleKind: 'waypoint' | 'seed' | 'center' | 'vertex';
  index: number;
  pushedUndo: boolean;
  startEdit: UserWaterEdit;
}

function makeEditId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function distToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq > 1e-6 ? clamp(((px - ax) * dx + (pz - az) * dz) / lenSq, 0, 1) : 0;
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function pointInPoly(px: number, pz: number, poly: ReadonlyArray<Vec2>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if ((a.z > pz) !== (b.z > pz) && px < ((b.x - a.x) * (pz - a.z)) / (b.z - a.z + 1e-9) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

function segmentIntersectsRect(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): boolean {
  const sMinX = Math.min(ax, bx);
  const sMaxX = Math.max(ax, bx);
  const sMinZ = Math.min(az, bz);
  const sMaxZ = Math.max(az, bz);
  if (sMaxX < minX || sMinX > maxX || sMaxZ < minZ || sMinZ > maxZ) return false;
  // Liang-Barsky exact clip test
  const dx = bx - ax;
  const dz = bz - az;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, ax - minX) &&
    clip(dx, maxX - ax) &&
    clip(-dz, az - minZ) &&
    clip(dz, maxZ - az)
  );
}

function cloneEdit<T extends UserWaterEdit>(edit: T): T {
  if (edit.type === 'river') {
    return { ...edit, waypoints: edit.waypoints.map((p) => ({ ...p })) };
  }
  if (edit.type === 'fillLake') {
    return { ...edit, seed: { ...edit.seed } };
  }
  return { ...edit, center: { ...edit.center }, outline: edit.outline.map((p) => ({ ...p })) };
}

export class MapEditor2D {
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly resizeObserver: ResizeObserver;
  private readonly cb: MapEditor2DCallbacks;

  private relief: CoarseReliefData | null = null;
  private reliefCanvas: HTMLCanvasElement | null = null;
  private biomeCanvas: HTMLCanvasElement | null = null;
  private viewMode: MapViewMode = 'relief';
  private innerSizeM = 7000;

  private rivers: ReadonlyArray<MapRiverPath> = [];
  private lakes: ReadonlyArray<ComputedLakeMesh> = [];
  private editMetas = new Map<string, UserEditMeta>();
  private lakeMaskCache = new Map<string, { canvas: HTMLCanvasElement; bounds: NonNullable<ComputedLakeMesh['maskBounds']> }>();

  private edits: ReadonlyArray<UserWaterEdit> = [];
  private selectedEditIds = new Set<string>();
  private selectedAutoRiverIds = new Set<number>();
  private tool: MapEditorTool = 'select';
  private draftPoints: Vec2[] = [];
  private hoverWorld: Vec2 | null = null;

  // Camera view state: world point at canvas center + pixels per meter
  private viewX = 0;
  private viewZ = 0;
  private pxPerM = 0.025;
  private width = 1;
  private height = 1;
  private dpr = 1;

  private panning = false;
  private panLastX = 0;
  private panLastY = 0;
  private drag: DragState | null = null;
  private boxStart: { sx: number; sy: number; wx: number; wz: number } | null = null;
  private boxCurr: { sx: number; sy: number; wx: number; wz: number } | null = null;
  private boxActive = false;
  private needsRender = true;
  private rafId = 0;
  private disposed = false;

  private readonly onPointerDownBound: (e: PointerEvent) => void;
  private readonly onPointerMoveBound: (e: PointerEvent) => void;
  private readonly onPointerUpBound: (e: PointerEvent) => void;
  private readonly onDoubleClickBound: (e: MouseEvent) => void;
  private readonly onWheelBound: (e: WheelEvent) => void;
  private readonly onContextMenuBound: (e: MouseEvent) => void;

  constructor(container: HTMLElement, cb: MapEditor2DCallbacks) {
    this.container = container;
    this.cb = cb;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'block h-full w-full cursor-crosshair select-none touch-none';
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Could not acquire 2D canvas context');
    this.ctx = ctx;
    this.container.appendChild(this.canvas);

    this.onPointerDownBound = (e) => this.handlePointerDown(e);
    this.onPointerMoveBound = (e) => this.handlePointerMove(e);
    this.onPointerUpBound = () => this.handlePointerUp();
    this.onDoubleClickBound = (e) => this.handleDoubleClick(e);
    this.onWheelBound = (e) => this.handleWheel(e);
    this.onContextMenuBound = (e) => e.preventDefault();

    this.canvas.addEventListener('pointerdown', this.onPointerDownBound);
    window.addEventListener('pointermove', this.onPointerMoveBound);
    window.addEventListener('pointerup', this.onPointerUpBound);
    this.canvas.addEventListener('dblclick', this.onDoubleClickBound);
    this.canvas.addEventListener('wheel', this.onWheelBound, { passive: false });
    this.canvas.addEventListener('contextmenu', this.onContextMenuBound);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
    this.startLoop();
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = w;
    this.height = h;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.needsRender = true;
  }

  setRelief(relief: CoarseReliefData, innerSizeM: number): void {
    this.relief = relief;
    this.innerSizeM = innerSizeM;
    this.reliefCanvas = this.buildShadedReliefCanvas(relief);
    this.resetView();
    this.needsRender = true;
  }

  setViewMode(mode: MapViewMode): void {
    if (this.viewMode === mode) return;
    this.viewMode = mode;
    this.needsRender = true;
  }

  setBiomePreview(preview: MapPreviewData, lat: number, treeLineM: number): void {
    const eco = computeMapEcology({
      heights: preview.heights,
      gridSize: preview.gridSize,
      sizeM: preview.sizeM,
      biomeMask: preview.biomeMask,
      bankMask: preview.bankMask,
      bankWeight: new Uint8Array(preview.bankWeight.length).map((_, i) => Math.round(clamp(preview.bankWeight[i], 0, 1) * 255)),
      activeWaterSurface: preview.waterSurface,
      waterSdf: preview.waterSdf,
      waterSdfSize: preview.waterSdf ? preview.gridSize : undefined,
      lat,
      treeLineM,
      outSize: Math.min(128, preview.gridSize),
    });

    const n = eco.size;
    const off = document.createElement('canvas');
    off.width = n;
    off.height = n;
    const octx = off.getContext('2d');
    if (octx) {
      const img = octx.createImageData(n, n);
      const d = img.data;
      const g = preview.gridSize;
      for (let z = 0; z < n; z++) {
        const sz = Math.min(g - 1, Math.round((z / Math.max(1, n - 1)) * (g - 1)));
        for (let x = 0; x < n; x++) {
          const sx = Math.min(g - 1, Math.round((x / Math.max(1, n - 1)) * (g - 1)));
          const si = sz * g + sx;
          const i = z * n + x;
          const rgb = getBiomeViewColor(
            preview.biomeMask[si] as BiomeCode,
            preview.bankMask[si] as BankCode,
            preview.bankWeight[si],
            eco.forestTypes[i] as ForestTypeCode,
            eco.edgeFactor[i] / 255,
            !Number.isNaN(preview.waterSurface[si]),
          );
          const o = i * 4;
          d[o] = rgb[0];
          d[o + 1] = rgb[1];
          d[o + 2] = rgb[2];
          d[o + 3] = 255;
        }
      }
      octx.putImageData(img, 0, 0);
      this.biomeCanvas = off;
      this.needsRender = true;
    }
  }

  setComputedWater(
    rivers: ReadonlyArray<MapRiverPath>,
    lakes: ReadonlyArray<ComputedLakeMesh>,
    editMetas: ReadonlyArray<UserEditMeta>,
  ): void {
    this.rivers = rivers;
    this.lakes = lakes;
    this.editMetas.clear();
    for (const m of editMetas) this.editMetas.set(m.id, m);

    // Rebuild lightweight offscreen mask canvases for filled lakes
    this.lakeMaskCache.clear();
    for (const lake of lakes) {
      if (lake.type !== 'fillLake' || !lake.mask || !lake.maskBounds) continue;
      const g = lake.maskBounds.gridSize;
      const off = document.createElement('canvas');
      off.width = g;
      off.height = g;
      const octx = off.getContext('2d');
      if (!octx) continue;
      const img = octx.createImageData(g, g);
      const d = img.data;
      const m = lake.mask;
      for (let i = 0; i < g * g; i++) {
        if (m[i] === 1) {
          d[i * 4] = 56;
          d[i * 4 + 1] = 152;
          d[i * 4 + 2] = 214;
          d[i * 4 + 3] = 165;
        }
      }
      octx.putImageData(img, 0, 0);
      this.lakeMaskCache.set(lake.editId, { canvas: off, bounds: lake.maskBounds });
    }
    this.needsRender = true;
  }

  setState(
    edits: ReadonlyArray<UserWaterEdit>,
    selectedEditIds: ReadonlySet<string>,
    selectedAutoRiverIds: ReadonlySet<number>,
  ): void {
    this.edits = edits;
    this.selectedEditIds = new Set(selectedEditIds);
    this.selectedAutoRiverIds = new Set(selectedAutoRiverIds);
    this.needsRender = true;
  }

  setTool(tool: MapEditorTool): void {
    if (this.tool === tool) return;
    this.tool = tool;
    this.draftPoints = [];
    this.canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
    this.cb.onDraftChange?.({ tool: this.tool, count: 0 });
    this.needsRender = true;
  }

  finishDraft(): void {
    if (this.tool === 'river' && this.draftPoints.length >= 2) {
      const edit: UserRiverEdit = {
        id: makeEditId('river'),
        type: 'river',
        waypoints: this.draftPoints.map((p) => ({ ...p })),
        widthM: 18,
        depthM: 4,
      };
      this.draftPoints = [];
      this.cb.onDraftChange?.({ tool: this.tool, count: 0 });
      this.cb.onAddEdit(edit);
      this.needsRender = true;
      return;
    }
    if (this.tool === 'pondPoly' && this.draftPoints.length >= 3) {
      let cx = 0;
      let cz = 0;
      for (const p of this.draftPoints) {
        cx += p.x;
        cz += p.z;
      }
      cx /= this.draftPoints.length;
      cz /= this.draftPoints.length;
      const edit: UserPondEdit = {
        id: makeEditId('pond'),
        type: 'pond',
        mode: 'polygon',
        center: { x: cx, z: cz },
        radiusM: 120,
        outline: this.draftPoints.map((p) => ({ ...p })),
        depthM: 6,
      };
      this.draftPoints = [];
      this.cb.onDraftChange?.({ tool: this.tool, count: 0 });
      this.cb.onAddEdit(edit);
      this.needsRender = true;
    }
  }

  cancelDraft(): void {
    if (this.draftPoints.length === 0) return;
    this.draftPoints = [];
    this.cb.onDraftChange?.({ tool: this.tool, count: 0 });
    this.needsRender = true;
  }

  resetView(): void {
    this.viewX = 0;
    this.viewZ = 0;
    // Frame ~2.7x inner map border so both inner terrain and outside basin are easy to edit
    const frameSpanM = this.relief
      ? Math.min(this.relief.spanM * 0.96, Math.max(this.innerSizeM * 2.7, 15000))
      : this.innerSizeM * 2.4;
    const minDim = Math.max(100, Math.min(this.width, this.height));
    this.pxPerM = minDim / Math.max(1000, frameSpanM);
    this.needsRender = true;
  }

  getReliefRange(): { min: number; max: number } {
    if (!this.relief) return { min: 0, max: 1000 };
    return { min: this.relief.minElev, max: this.relief.maxElev };
  }

  sampleElevAt(wx: number, wz: number): number {
    const r = this.relief;
    if (!r) return 0;
    const half = r.spanM * 0.5;
    const fx = clamp(((wx + half) / r.spanM) * (r.size - 1), 0, r.size - 1.0001);
    const fz = clamp(((wz + half) / r.spanM) * (r.size - 1), 0, r.size - 1.0001);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const tx = fx - x0;
    const tz = fz - z0;
    const h00 = r.heights[z0 * r.size + x0];
    const h10 = r.heights[z0 * r.size + x0 + 1];
    const h01 = r.heights[(z0 + 1) * r.size + x0];
    const h11 = r.heights[(z0 + 1) * r.size + x0 + 1];
    return lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), tz);
  }

  private buildShadedReliefCanvas(r: CoarseReliefData): HTMLCanvasElement {
    const n = r.size;
    const off = document.createElement('canvas');
    off.width = n;
    off.height = n;
    const octx = off.getContext('2d')!;
    const img = octx.createImageData(n, n);
    const d = img.data;
    const span = Math.max(1, r.maxElev - r.minElev);
    const cellM = r.spanM / Math.max(1, n - 1);

    // NW directional light (azimuth 315°, elevation 45°)
    const lx = -0.5;
    const ly = 0.7071;
    const lz = -0.5;

    for (let z = 0; z < n; z++) {
      const zn = Math.max(0, z - 1);
      const zs = Math.min(n - 1, z + 1);
      for (let x = 0; x < n; x++) {
        const xw = Math.max(0, x - 1);
        const xe = Math.min(n - 1, x + 1);
        const idx = z * n + x;
        const h = r.heights[idx];
        const dhdx = (r.heights[z * n + xe] - r.heights[z * n + xw]) / Math.max(1, (xe - xw) * cellM);
        const dhdz = (r.heights[zs * n + x] - r.heights[zn * n + x]) / Math.max(1, (zs - zn) * cellM);

        // Exaggerate vertical relief subtly so valleys & ridges read unmistakably top-down
        const nx = -dhdx * 2.2;
        const ny = 1.0;
        const nz = -dhdz * 2.2;
        const inv = 1 / Math.hypot(nx, ny, nz);
        const shade = clamp(0.28 + 0.85 * Math.max(0, (nx * lx + ny * ly + nz * lz) * inv), 0.22, 1.15);

        const t = clamp((h - r.minElev) / span, 0, 1);
        let br: number;
        let bg: number;
        let bb: number;
        if (t < 0.35) {
          const u = t / 0.35;
          br = lerp(42, 78, u);
          bg = lerp(56, 86, u);
          bb = lerp(40, 58, u);
        } else if (t < 0.72) {
          const u = (t - 0.35) / 0.37;
          br = lerp(78, 134, u);
          bg = lerp(86, 124, u);
          bb = lerp(58, 98, u);
        } else {
          const u = (t - 0.72) / 0.28;
          br = lerp(134, 204, u);
          bg = lerp(124, 198, u);
          bb = lerp(98, 186, u);
        }

        d[idx * 4] = clamp(Math.round(br * shade), 0, 255);
        d[idx * 4 + 1] = clamp(Math.round(bg * shade), 0, 255);
        d[idx * 4 + 2] = clamp(Math.round(bb * shade), 0, 255);
        d[idx * 4 + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    return off;
  }

  private worldToScreen(wx: number, wz: number): { sx: number; sy: number } {
    return {
      sx: this.width * 0.5 + (wx - this.viewX) * this.pxPerM,
      sy: this.height * 0.5 + (wz - this.viewZ) * this.pxPerM,
    };
  }

  private screenToWorld(sx: number, sy: number): Vec2 {
    const r = this.relief;
    const half = r ? r.spanM * 0.49 : this.innerSizeM * 2.5;
    return {
      x: clamp(this.viewX + (sx - this.width * 0.5) / this.pxPerM, -half, half),
      z: clamp(this.viewZ + (sy - this.height * 0.5) / this.pxPerM, -half, half),
    };
  }

  private getCanvasPos(ev: { clientX: number; clientY: number }): { sx: number; sy: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { sx: ev.clientX - rect.left, sy: ev.clientY - rect.top };
  }

  private clampToInner(p: Vec2): Vec2 {
    const h = this.innerSizeM * 0.495;
    return { x: clamp(p.x, -h, h), z: clamp(p.z, -h, h) };
  }

  private hitTestHandle(sx: number, sy: number): DragState | null {
    if (this.selectedEditIds.size !== 1 || this.selectedAutoRiverIds.size > 0) return null;
    const onlyId = this.selectedEditIds.values().next().value;
    if (!onlyId) return null;
    const edit = this.edits.find((e) => e.id === onlyId);
    if (!edit) return null;
    const rPx = 11;

    if (edit.type === 'river') {
      for (let i = 0; i < edit.waypoints.length; i++) {
        const sp = this.worldToScreen(edit.waypoints[i].x, edit.waypoints[i].z);
        if (Math.hypot(sx - sp.sx, sy - sp.sy) <= rPx) {
          return { editId: edit.id, handleKind: 'waypoint', index: i, pushedUndo: false, startEdit: cloneEdit(edit) };
        }
      }
    } else if (edit.type === 'fillLake') {
      const sp = this.worldToScreen(edit.seed.x, edit.seed.z);
      if (Math.hypot(sx - sp.sx, sy - sp.sy) <= rPx + 2) {
        return { editId: edit.id, handleKind: 'seed', index: 0, pushedUndo: false, startEdit: cloneEdit(edit) };
      }
    } else if (edit.type === 'pond') {
      if (edit.mode === 'circle') {
        const sp = this.worldToScreen(edit.center.x, edit.center.z);
        if (Math.hypot(sx - sp.sx, sy - sp.sy) <= rPx + 2) {
          return { editId: edit.id, handleKind: 'center', index: 0, pushedUndo: false, startEdit: cloneEdit(edit) };
        }
      } else {
        for (let i = 0; i < edit.outline.length; i++) {
          const sp = this.worldToScreen(edit.outline[i].x, edit.outline[i].z);
          if (Math.hypot(sx - sp.sx, sy - sp.sy) <= rPx) {
            return { editId: edit.id, handleKind: 'vertex', index: i, pushedUndo: false, startEdit: cloneEdit(edit) };
          }
        }
      }
    }
    return null;
  }

  private hitTestEdit(wx: number, wz: number): string | null {
    const pickTolM = 12 / Math.max(1e-5, this.pxPerM);

    // 1. Check user rivers & computed user river paths
    for (const r of this.rivers) {
      if (!r.isUser || !r.editId) continue;
      const pts = r.points;
      for (let i = 0; i < pts.length - 1; i++) {
        if (distToSegment(wx, wz, pts[i].x, pts[i].z, pts[i + 1].x, pts[i + 1].z) <= Math.max(pickTolM, pts[i].widthM * 0.7)) {
          return r.editId;
        }
      }
    }

    // 2. Check river control polylines directly (fallback if river too short)
    for (const e of this.edits) {
      if (e.type === 'river') {
        for (let i = 0; i < e.waypoints.length - 1; i++) {
          if (distToSegment(wx, wz, e.waypoints[i].x, e.waypoints[i].z, e.waypoints[i + 1].x, e.waypoints[i + 1].z) <= pickTolM) {
            return e.id;
          }
        }
      } else if (e.type === 'pond') {
        if (e.mode === 'circle') {
          if (Math.hypot(wx - e.center.x, wz - e.center.z) <= Math.max(e.radiusM, pickTolM)) return e.id;
        } else if (e.outline.length >= 3 && pointInPoly(wx, wz, e.outline)) {
          return e.id;
        }
      } else if (e.type === 'fillLake') {
        if (Math.hypot(wx - e.seed.x, wz - e.seed.z) <= pickTolM * 1.4) return e.id;
        const lake = this.lakes.find((l) => l.editId === e.id);
        if (lake?.mask && lake.maskBounds) {
          const mb = lake.maskBounds;
          const mx = Math.round(((wx - mb.minX) / mb.sizeM) * (mb.gridSize - 1));
          const mz = Math.round(((wz - mb.minZ) / mb.sizeM) * (mb.gridSize - 1));
          if (mx >= 0 && mz >= 0 && mx < mb.gridSize && mz < mb.gridSize && lake.mask[mz * mb.gridSize + mx] === 1) {
            return e.id;
          }
        }
      }
    }
    return null;
  }

  private hitTestAutoRiver(wx: number, wz: number): number | null {
    const pickTolM = 12 / Math.max(1e-5, this.pxPerM);
    for (const r of this.rivers) {
      if (r.isUser || r.points.length < 2) continue;
      const pts = r.points;
      for (let i = 0; i < pts.length - 1; i++) {
        if (distToSegment(wx, wz, pts[i].x, pts[i].z, pts[i + 1].x, pts[i + 1].z) <= Math.max(pickTolM, pts[i].widthM * 0.65)) {
          return r.id;
        }
      }
    }
    return null;
  }

  private collectInBox(a: Vec2, b: Vec2): { editIds: string[]; autoRiverIds: number[] } {
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    const minZ = Math.min(a.z, b.z);
    const maxZ = Math.max(a.z, b.z);
    const editIds = new Set<string>();
    const autoRiverIds = new Set<number>();

    for (const r of this.rivers) {
      const pts = r.points;
      let hit = false;
      for (let i = 0; i < pts.length - 1; i++) {
        if (segmentIntersectsRect(pts[i].x, pts[i].z, pts[i + 1].x, pts[i + 1].z, minX, minZ, maxX, maxZ)) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
      if (r.isUser && r.editId) editIds.add(r.editId);
      else if (!r.isUser) autoRiverIds.add(r.id);
    }

    for (const e of this.edits) {
      if (editIds.has(e.id)) continue;
      if (e.type === 'river') {
        for (let i = 0; i < e.waypoints.length - 1; i++) {
          if (segmentIntersectsRect(e.waypoints[i].x, e.waypoints[i].z, e.waypoints[i + 1].x, e.waypoints[i + 1].z, minX, minZ, maxX, maxZ)) {
            editIds.add(e.id);
            break;
          }
        }
      } else if (e.type === 'pond') {
        if (e.mode === 'circle') {
          const cx = clamp(e.center.x, minX, maxX);
          const cz = clamp(e.center.z, minZ, maxZ);
          if (Math.hypot(e.center.x - cx, e.center.z - cz) <= e.radiusM) editIds.add(e.id);
        } else if (e.outline.length >= 3) {
          let hit = false;
          for (let i = 0, j = e.outline.length - 1; i < e.outline.length; j = i++) {
            if (segmentIntersectsRect(e.outline[j].x, e.outline[j].z, e.outline[i].x, e.outline[i].z, minX, minZ, maxX, maxZ)) {
              hit = true;
              break;
            }
          }
          if (!hit && pointInPoly((minX + maxX) * 0.5, (minZ + maxZ) * 0.5, e.outline)) hit = true;
          if (hit) editIds.add(e.id);
        }
      } else if (e.type === 'fillLake') {
        if (e.seed.x >= minX && e.seed.x <= maxX && e.seed.z >= minZ && e.seed.z <= maxZ) {
          editIds.add(e.id);
          continue;
        }
        const lake = this.lakes.find((l) => l.editId === e.id);
        if (lake?.mask && lake.maskBounds) {
          const mb = lake.maskBounds;
          const x0 = clamp(Math.floor(((minX - mb.minX) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
          const x1 = clamp(Math.ceil(((maxX - mb.minX) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
          const z0 = clamp(Math.floor(((minZ - mb.minZ) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
          const z1 = clamp(Math.ceil(((maxZ - mb.minZ) / mb.sizeM) * (mb.gridSize - 1)), 0, mb.gridSize - 1);
          outer: for (let z = z0; z <= z1; z++) {
            for (let x = x0; x <= x1; x++) {
              if (lake.mask[z * mb.gridSize + x] === 1) {
                editIds.add(e.id);
                break outer;
              }
            }
          }
        }
      }
    }

    return { editIds: [...editIds], autoRiverIds: [...autoRiverIds] };
  }

  private handlePointerDown(e: PointerEvent): void {
    if (!this.relief) return;
    const { sx, sy } = this.getCanvasPos(e);

    // Right / middle / Shift+left pans
    if (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey)) {
      this.panning = true;
      this.panLastX = e.clientX;
      this.panLastY = e.clientY;
      this.canvas.setPointerCapture?.(e.pointerId);
      return;
    }
    if (e.button !== 0) return;

    const w = this.screenToWorld(sx, sy);

    if (this.tool === 'select') {
      const multiMod = e.ctrlKey || e.metaKey;
      if (multiMod) {
        this.boxStart = { sx, sy, wx: w.x, wz: w.z };
        this.boxCurr = { sx, sy, wx: w.x, wz: w.z };
        this.boxActive = false;
        this.canvas.setPointerCapture?.(e.pointerId);
        return;
      }

      const handle = this.hitTestHandle(sx, sy);
      if (handle) {
        this.drag = handle;
        this.canvas.setPointerCapture?.(e.pointerId);
        return;
      }
      const hitId = this.hitTestEdit(w.x, w.z);
      if (hitId) {
        this.cb.onSelectionChange(new Set([hitId]), new Set());
        return;
      }
      const hitAuto = this.hitTestAutoRiver(w.x, w.z);
      if (hitAuto !== null) {
        this.cb.onSelectionChange(new Set(), new Set([hitAuto]));
        return;
      }
      this.cb.onSelectionChange(new Set(), new Set());
      return;
    }

    if (this.tool === 'river') {
      // Both start & end may be OUTSIDE the map border on the 35x35 km basin
      this.draftPoints.push(w);
      this.cb.onDraftChange?.({ tool: this.tool, count: this.draftPoints.length });
      this.needsRender = true;
      return;
    }

    if (this.tool === 'fillLake') {
      const elev = this.sampleElevAt(w.x, w.z);
      const edit: UserFillLakeEdit = {
        id: makeEditId('lake'),
        type: 'fillLake',
        seed: w,
        waterLevelM: Math.round(Math.min(this.relief.maxElev, elev + 14)),
      };
      this.cb.onAddEdit(edit);
      return;
    }

    if (this.tool === 'pondCircle') {
      const inside = this.clampToInner(w);
      const defaultRadius = clamp(Math.round(this.innerSizeM * 0.045), 60, 420);
      const edit: UserPondEdit = {
        id: makeEditId('pond'),
        type: 'pond',
        mode: 'circle',
        center: inside,
        radiusM: defaultRadius,
        outline: [],
        depthM: 6,
      };
      this.cb.onAddEdit(edit);
      return;
    }

    if (this.tool === 'pondPoly') {
      const inside = this.clampToInner(w);
      if (this.draftPoints.length >= 3) {
        const first = this.worldToScreen(this.draftPoints[0].x, this.draftPoints[0].z);
        if (Math.hypot(sx - first.sx, sy - first.sy) <= 12) {
          this.finishDraft();
          return;
        }
      }
      this.draftPoints.push(inside);
      this.cb.onDraftChange?.({ tool: this.tool, count: this.draftPoints.length });
      this.needsRender = true;
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    if (this.panning) {
      const dx = e.clientX - this.panLastX;
      const dy = e.clientY - this.panLastY;
      this.panLastX = e.clientX;
      this.panLastY = e.clientY;
      this.viewX -= dx / this.pxPerM;
      this.viewZ -= dy / this.pxPerM;
      this.needsRender = true;
      return;
    }

    const { sx, sy } = this.getCanvasPos(e);
    if (this.boxStart) {
      const w = this.screenToWorld(sx, sy);
      this.boxCurr = { sx, sy, wx: w.x, wz: w.z };
      if (!this.boxActive && Math.hypot(sx - this.boxStart.sx, sy - this.boxStart.sy) > 4) {
        this.boxActive = true;
      }
      if (this.boxActive) this.needsRender = true;
      return;
    }

    if (sx >= 0 && sy >= 0 && sx <= this.width && sy <= this.height) {
      this.hoverWorld = this.screenToWorld(sx, sy);
      if (this.draftPoints.length > 0) this.needsRender = true;
    }

    if (!this.drag) return;
    const w = this.screenToWorld(sx, sy);
    const updated = cloneEdit(this.drag.startEdit);
    if (this.drag.handleKind === 'waypoint' && updated.type === 'river') {
      updated.waypoints[this.drag.index] = w;
    } else if (this.drag.handleKind === 'seed' && updated.type === 'fillLake') {
      updated.seed = w;
    } else if (this.drag.handleKind === 'center' && updated.type === 'pond') {
      updated.center = this.clampToInner(w);
    } else if (this.drag.handleKind === 'vertex' && updated.type === 'pond') {
      updated.outline[this.drag.index] = this.clampToInner(w);
    }

    const shouldPushUndo = !this.drag.pushedUndo;
    this.drag.pushedUndo = true;
    this.cb.onUpdateEdit(updated, shouldPushUndo);
  }

  private handlePointerUp(): void {
    if (this.boxStart) {
      const start = this.boxStart;
      const curr = this.boxCurr ?? start;
      const wasBox = this.boxActive;
      this.boxStart = null;
      this.boxCurr = null;
      this.boxActive = false;

      if (wasBox) {
        // Ctrl+drag box adds every intersecting river/lake/pond to the current selection
        const found = this.collectInBox({ x: start.wx, z: start.wz }, { x: curr.wx, z: curr.wz });
        const nextEdits = new Set(this.selectedEditIds);
        const nextAuto = new Set(this.selectedAutoRiverIds);
        for (const id of found.editIds) nextEdits.add(id);
        for (const rid of found.autoRiverIds) nextAuto.add(rid);
        this.cb.onSelectionChange(nextEdits, nextAuto);
      } else {
        // Ctrl+click toggles the hit river/lake/pond in or out of selection
        const nextEdits = new Set(this.selectedEditIds);
        const nextAuto = new Set(this.selectedAutoRiverIds);
        const hitId = this.hitTestEdit(start.wx, start.wz);
        if (hitId) {
          if (nextEdits.has(hitId)) nextEdits.delete(hitId);
          else nextEdits.add(hitId);
          this.cb.onSelectionChange(nextEdits, nextAuto);
        } else {
          const hitAuto = this.hitTestAutoRiver(start.wx, start.wz);
          if (hitAuto !== null) {
            if (nextAuto.has(hitAuto)) nextAuto.delete(hitAuto);
            else nextAuto.add(hitAuto);
            this.cb.onSelectionChange(nextEdits, nextAuto);
          }
        }
      }
      this.needsRender = true;
    }
    this.panning = false;
    this.drag = null;
  }

  private handleDoubleClick(e: MouseEvent): void {
    if (this.tool === 'river' && this.draftPoints.length >= 2) {
      e.preventDefault();
      // Remove duplicate point added by the second click of dblclick
      if (this.draftPoints.length > 2) {
        const a = this.draftPoints[this.draftPoints.length - 1];
        const b = this.draftPoints[this.draftPoints.length - 2];
        if (Math.hypot(a.x - b.x, a.z - b.z) < 25 / Math.max(1e-5, this.pxPerM)) {
          this.draftPoints.pop();
        }
      }
      this.finishDraft();
    } else if (this.tool === 'pondPoly' && this.draftPoints.length >= 3) {
      e.preventDefault();
      this.finishDraft();
    }
  }

  private handleWheel(e: WheelEvent): void {
    e.preventDefault();
    if (!this.relief) return;
    const { sx, sy } = this.getCanvasPos(e);
    const before = this.screenToWorld(sx, sy);
    const factor = e.deltaY > 0 ? 0.87 : 1.15;
    const minPx = Math.max(0.005, Math.min(this.width, this.height) / (this.relief.spanM * 1.15));
    const maxPx = 0.65;
    this.pxPerM = clamp(this.pxPerM * factor, minPx, maxPx);
    // Keep world point under cursor pinned
    this.viewX = before.x - (sx - this.width * 0.5) / this.pxPerM;
    this.viewZ = before.z - (sy - this.height * 0.5) / this.pxPerM;
    this.needsRender = true;
  }

  private startLoop(): void {
    const tick = () => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);
      if (!this.needsRender) return;
      this.needsRender = false;
      this.render();
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private render(): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    ctx.fillStyle = '#0e0d0a';
    ctx.fillRect(0, 0, this.width, this.height);

    if (!this.relief || !this.reliefCanvas) {
      ctx.fillStyle = '#9b9380';
      ctx.font = 'bold 11px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('2D SHADED RELIEF MAP', this.width * 0.5, this.height * 0.5 - 6);
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillText('Load an area to edit rivers, fill lakes & draw ponds', this.width * 0.5, this.height * 0.5 + 12);
      ctx.restore();
      return;
    }

    // 1. Shaded relief coarse basin image
    const halfSpan = this.relief.spanM * 0.5;
    const tl = this.worldToScreen(-halfSpan, -halfSpan);
    const br = this.worldToScreen(halfSpan, halfSpan);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.reliefCanvas, tl.sx, tl.sy, br.sx - tl.sx, br.sy - tl.sy);

    // Subtle dark vignette outside inner map border so inner square stands out cleanly
    const halfIn = this.innerSizeM * 0.5;
    const il = this.worldToScreen(-halfIn, -halfIn);
    const ir = this.worldToScreen(halfIn, halfIn);
    if (this.viewMode === 'biome' && this.biomeCanvas) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(this.biomeCanvas, il.sx, il.sy, ir.sx - il.sx, ir.sy - il.sy);
      ctx.imageSmoothingEnabled = true;
    }
    ctx.fillStyle = this.viewMode === 'biome' ? 'rgba(10, 9, 7, 0.52)' : 'rgba(10, 9, 7, 0.24)';
    ctx.fillRect(tl.sx, tl.sy, br.sx - tl.sx, Math.max(0, il.sy - tl.sy));
    ctx.fillRect(tl.sx, ir.sy, br.sx - tl.sx, Math.max(0, br.sy - ir.sy));
    ctx.fillRect(tl.sx, il.sy, Math.max(0, il.sx - tl.sx), Math.max(0, ir.sy - il.sy));
    ctx.fillRect(ir.sx, il.sy, Math.max(0, br.sx - ir.sx), Math.max(0, ir.sy - il.sy));

    // 2. Filled lake masks
    for (const lake of this.lakes) {
      const isSel = this.selectedEditIds.has(lake.editId);
      if (lake.type === 'fillLake') {
        const cached = this.lakeMaskCache.get(lake.editId);
        if (cached) {
          const mb = cached.bounds;
          const m0 = this.worldToScreen(mb.minX, mb.minZ);
          const m1 = this.worldToScreen(mb.minX + mb.sizeM, mb.minZ + mb.sizeM);
          ctx.drawImage(cached.canvas, m0.sx, m0.sy, m1.sx - m0.sx, m1.sy - m0.sy);
        }
        if (isSel && lake.outline.length > 0) {
          ctx.fillStyle = '#f2cf8e';
          for (const p of lake.outline) {
            const sp = this.worldToScreen(p.x, p.z);
            ctx.fillRect(sp.sx - 1.5, sp.sy - 1.5, 3, 3);
          }
        }
        if (lake.overflowPoint) {
          const op = this.worldToScreen(lake.overflowPoint.x, lake.overflowPoint.z);
          ctx.save();
          ctx.translate(op.sx, op.sy);
          ctx.fillStyle = '#f2cf8e';
          ctx.strokeStyle = '#14120e';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(0, -6);
          ctx.lineTo(5, 0);
          ctx.lineTo(0, 6);
          ctx.lineTo(-5, 0);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          ctx.font = 'bold 9px ui-monospace, monospace';
          ctx.fillStyle = '#f2cf8e';
          ctx.fillText('OVERFLOW', 8, 3);
          ctx.restore();
        }
      } else if (lake.type === 'pond' && lake.outline.length >= 3) {
        ctx.beginPath();
        const p0 = this.worldToScreen(lake.outline[0].x, lake.outline[0].z);
        ctx.moveTo(p0.sx, p0.sy);
        for (let i = 1; i < lake.outline.length; i++) {
          const pi = this.worldToScreen(lake.outline[i].x, lake.outline[i].z);
          ctx.lineTo(pi.sx, pi.sy);
        }
        ctx.closePath();
        ctx.fillStyle = isSel ? 'rgba(242, 207, 142, 0.38)' : 'rgba(56, 152, 214, 0.72)';
        ctx.fill();
        ctx.lineWidth = isSel ? 2.8 : 1.4;
        ctx.strokeStyle = isSel ? '#f2cf8e' : '#8ed9ff';
        ctx.stroke();
      }
    }

    // 3. Automatic rivers (slate blue, bright amber highlight when selected)
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const r of this.rivers) {
      if (r.isUser || r.points.length < 2) continue;
      const isSelAuto = this.selectedAutoRiverIds.has(r.id);
      ctx.beginPath();
      const s0 = this.worldToScreen(r.points[0].x, r.points[0].z);
      ctx.moveTo(s0.sx, s0.sy);
      for (let i = 1; i < r.points.length; i++) {
        const si = this.worldToScreen(r.points[i].x, r.points[i].z);
        ctx.lineTo(si.sx, si.sy);
      }
      const midW = r.points[Math.floor(r.points.length * 0.5)].widthM;
      const minPx = r.riverClass === 'main' ? 3.2 : r.riverClass === 'river' ? 2.0 : 1.1;
      const baseLw = clamp(midW * this.pxPerM * 1.05, minPx, 18);
      if (isSelAuto) {
        ctx.strokeStyle = 'rgba(242, 207, 142, 0.42)';
        ctx.lineWidth = baseLw + 5;
        ctx.stroke();
      }
      ctx.strokeStyle = isSelAuto ? '#f2cf8e' : 'rgba(72, 146, 206, 0.90)';
      ctx.lineWidth = baseLw + (isSelAuto ? 1.5 : 0);
      ctx.stroke();
    }

    // 4. User rivers & fill-lake outflows
    for (const r of this.rivers) {
      if (!r.isUser || r.points.length < 2) continue;
      const isSel = r.editId !== undefined && this.selectedEditIds.has(r.editId);
      const meta = r.editId ? this.editMetas.get(r.editId) : undefined;
      ctx.beginPath();
      const s0 = this.worldToScreen(r.points[0].x, r.points[0].z);
      ctx.moveTo(s0.sx, s0.sy);
      for (let i = 1; i < r.points.length; i++) {
        const si = this.worldToScreen(r.points[i].x, r.points[i].z);
        ctx.lineTo(si.sx, si.sy);
      }
      if (meta?.cutsRidge) {
        ctx.save();
        ctx.strokeStyle = 'rgba(224, 109, 83, 0.85)';
        ctx.lineWidth = isSel ? 7 : 5;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.restore();
      }
      ctx.strokeStyle = isSel ? '#f2cf8e' : '#5be2ff';
      ctx.lineWidth = isSel ? 3.4 : 2.3;
      ctx.stroke();

      // Downhill direction arrows along user river path
      const stride = Math.max(2, Math.floor(r.points.length / 4));
      for (let i = stride; i < r.points.length - 1; i += stride) {
        const a = this.worldToScreen(r.points[i - 1].x, r.points[i - 1].z);
        const b = this.worldToScreen(r.points[i].x, r.points[i].z);
        const ang = Math.atan2(b.sy - a.sy, b.sx - a.sx);
        ctx.save();
        ctx.translate(b.sx, b.sy);
        ctx.rotate(ang);
        ctx.fillStyle = isSel ? '#f2cf8e' : '#b8f4ff';
        ctx.beginPath();
        ctx.moveTo(4, 0);
        ctx.lineTo(-3, -3);
        ctx.lineTo(-3, 3);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }

    // 5. Inner hard map border
    ctx.strokeStyle = '#e8be78';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(il.sx, il.sy, ir.sx - il.sx, ir.sy - il.sy);
    ctx.font = 'bold 9px ui-monospace, monospace';
    ctx.fillStyle = '#e8be78';
    ctx.textAlign = 'left';
    ctx.fillText(`MAP BORDER (${Math.round(this.innerSizeM / 1000)}×${Math.round(this.innerSizeM / 1000)} km)`, il.sx + 4, Math.max(12, il.sy - 4));

    // 6. Selected edit draggable handles (shown when a single manual edit is selected)
    if (this.selectedEditIds.size === 1 && this.selectedAutoRiverIds.size === 0) {
      const onlyId = this.selectedEditIds.values().next().value;
      const sel = onlyId ? this.edits.find((e) => e.id === onlyId) : undefined;
      if (sel?.type === 'river') {
        sel.waypoints.forEach((p, idx) => {
          const sp = this.worldToScreen(p.x, p.z);
          this.drawHandle(sp.sx, sp.sy, idx === 0 || idx === sel.waypoints.length - 1 ? '#f2cf8e' : '#5be2ff');
        });
      } else if (sel?.type === 'fillLake') {
        const sp = this.worldToScreen(sel.seed.x, sel.seed.z);
        this.drawHandle(sp.sx, sp.sy, '#f2cf8e');
      } else if (sel?.type === 'pond') {
        if (sel.mode === 'circle') {
          const sp = this.worldToScreen(sel.center.x, sel.center.z);
          this.drawHandle(sp.sx, sp.sy, '#f2cf8e');
        } else {
          sel.outline.forEach((p) => {
            const sp = this.worldToScreen(p.x, p.z);
            this.drawHandle(sp.sx, sp.sy, '#f2cf8e');
          });
        }
      }
    }

    // 6b. Ctrl+drag selection marquee box
    if (this.boxActive && this.boxStart && this.boxCurr) {
      const bx = Math.min(this.boxStart.sx, this.boxCurr.sx);
      const by = Math.min(this.boxStart.sy, this.boxCurr.sy);
      const bw = Math.abs(this.boxCurr.sx - this.boxStart.sx);
      const bh = Math.abs(this.boxCurr.sy - this.boxStart.sy);
      ctx.save();
      ctx.fillStyle = 'rgba(232, 190, 120, 0.16)';
      ctx.strokeStyle = '#f2cf8e';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeRect(bx, by, bw, bh);
      ctx.restore();
    }

    // 7. In-progress draft river / pond polygon
    if (this.draftPoints.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#f2cf8e';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      const d0 = this.worldToScreen(this.draftPoints[0].x, this.draftPoints[0].z);
      ctx.moveTo(d0.sx, d0.sy);
      for (let i = 1; i < this.draftPoints.length; i++) {
        const di = this.worldToScreen(this.draftPoints[i].x, this.draftPoints[i].z);
        ctx.lineTo(di.sx, di.sy);
      }
      if (this.hoverWorld) {
        const hp = this.worldToScreen(this.hoverWorld.x, this.hoverWorld.z);
        ctx.lineTo(hp.sx, hp.sy);
      }
      if (this.tool === 'pondPoly' && this.draftPoints.length >= 2) {
        ctx.lineTo(d0.sx, d0.sy);
      }
      ctx.stroke();
      ctx.restore();
      for (const p of this.draftPoints) {
        const sp = this.worldToScreen(p.x, p.z);
        this.drawHandle(sp.sx, sp.sy, '#f2cf8e');
      }
    }

    // 7b. Compact biome legend overlay when Biome View is active
    if (this.viewMode === 'biome') {
      const cols = 2;
      const rowH = 13;
      const rows = Math.ceil(BIOME_VIEW_LEGEND.length / cols);
      const boxW = 208;
      const boxH = rows * rowH + 22;
      const lx = 8;
      const ly = Math.max(8, this.height - boxH - 8);
      ctx.fillStyle = 'rgba(16, 14, 11, 0.88)';
      ctx.strokeStyle = '#6e6552';
      ctx.lineWidth = 1;
      ctx.fillRect(lx, ly, boxW, boxH);
      ctx.strokeRect(lx, ly, boxW, boxH);
      ctx.fillStyle = '#e8be78';
      ctx.font = 'bold 9px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.fillText('BIOMES (LIGHT EDGE -> DARK CORE)', lx + 6, ly + 11);
      ctx.font = '9px ui-monospace, monospace';
      for (let i = 0; i < BIOME_VIEW_LEGEND.length; i++) {
        const item = BIOME_VIEW_LEGEND[i];
        const col = i >= rows ? 1 : 0;
        const row = i >= rows ? i - rows : i;
        const ix = lx + 6 + col * 100;
        const iy = ly + 22 + row * rowH;
        ctx.fillStyle = `rgb(${item.rgb[0]},${item.rgb[1]},${item.rgb[2]})`;
        ctx.fillRect(ix, iy - 7, 8, 8);
        ctx.fillStyle = '#d8d0ba';
        ctx.fillText(item.label, ix + 12, iy);
      }
    }

    // 8. North indicator badge (top-right)
    ctx.fillStyle = 'rgba(20, 18, 14, 0.88)';
    ctx.strokeStyle = '#e8be78';
    ctx.lineWidth = 1;
    ctx.fillRect(this.width - 34, 8, 26, 20);
    ctx.strokeRect(this.width - 34, 8, 26, 20);
    ctx.fillStyle = '#f2cf8e';
    ctx.font = 'bold 10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('N▲', this.width - 21, 21);

    ctx.restore();
  }

  private drawHandle(sx: number, sy: number, color: string): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.arc(sx, sy, 5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#0e0d0a';
    ctx.stroke();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('pointerdown', this.onPointerDownBound);
    window.removeEventListener('pointermove', this.onPointerMoveBound);
    window.removeEventListener('pointerup', this.onPointerUpBound);
    this.canvas.removeEventListener('dblclick', this.onDoubleClickBound);
    this.canvas.removeEventListener('wheel', this.onWheelBound);
    this.canvas.removeEventListener('contextmenu', this.onContextMenuBound);
    this.canvas.remove();
  }
}
