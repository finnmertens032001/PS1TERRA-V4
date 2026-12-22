/**
 * Standalone 3D terrain preview for the Map Generator screen.
 * - Orbit 360°, zoom with wheel
 * - ~256x256 mesh colored with flat biome + smooth beach/bank colours
 * - Exact shared smooth vector river ribbons & optional sea-level plane
 * - Clear North (N) marker at -Z
 * - Receives precomputed MapPreviewData directly from mapWorker (<300 ms live updates)
 */

import * as THREE from 'three';
import { clamp } from '../core/math';
import { buildLakesGeometry } from '../terrain/lakeGeometry';
import { buildWaterMeshFromSdf } from '../terrain/waterMeshBuilder';
import {
  BANK_FLAT_COLORS,
  BIOME_FLAT_COLORS,
  BIOME_WATER,
  type BankCode,
  type BiomeCode,
  type MapPreviewData,
} from '../terrain/mapTypes';
import {
  computeMapEcology,
  getBiomeViewColor,
  type ForestTypeCode,
} from '../world/biomeEcology';

export class Preview3D {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly resizeObserver: ResizeObserver;
  private readonly northLabel: HTMLElement;

  private terrainMesh: THREE.Mesh | null = null;
  private riverMesh: THREE.Mesh | null = null;
  private lakeMesh: THREE.Mesh | null = null;
  private waterMesh: THREE.Mesh | null = null;
  private highlightGroup: THREE.Group;
  private highlightMat: THREE.MeshBasicMaterial;
  private northGroup: THREE.Group | null = null;
  private riverMat: THREE.MeshLambertMaterial;
  private seaMat: THREE.MeshBasicMaterial;
  private lastPreviewData: MapPreviewData | null = null;
  private viewMode: 'relief' | 'biome' = 'relief';
  private biomeLat = 45;
  private biomeTreeLineM = 1800;
  private selEditIds = new Set<string>();
  private selAutoRiverIds = new Set<number>();
  private currentSizeM = 0;
  private currentGridSize = 0;
  private centerY = 0;
  private yaw = 0.55;
  private pitch = 0.68;
  private distNorm = 1.25;
  private dragging = false;
  private lastX = 0;
  private lastY = 0;
  private rafId = 0;
  private disposed = false;

  private readonly onPointerDown: (e: PointerEvent) => void;
  private readonly onPointerMove: (e: PointerEvent) => void;
  private readonly onPointerUp: () => void;
  private readonly onWheel: (e: WheelEvent) => void;
  private readonly _projVec = new THREE.Vector3();

  constructor(container: HTMLElement) {
    this.container = container;
    this.container.classList.add('relative', 'overflow-hidden', 'select-none');

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'default' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.domElement.className = 'block h-full w-full cursor-grab active:cursor-grabbing';
    this.container.appendChild(this.renderer.domElement);

    this.northLabel = document.createElement('div');
    this.northLabel.textContent = 'N ▲';
    this.northLabel.className = 'hidden pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 border border-[#e8be78] bg-[#171511]/95 px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wider text-[#f2cf8e]';
    this.container.appendChild(this.northLabel);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x10110f);

    this.camera = new THREE.PerspectiveCamera(45, 1, 10, 40000);

    const hemi = new THREE.HemisphereLight(0xd9e4f5, 0x453f34, 1.15);
    const sun = new THREE.DirectionalLight(0xfff0d1, 1.35);
    sun.position.set(0.65, 1.0, -0.55);
    this.scene.add(hemi, sun);

    this.riverMat = new THREE.MeshLambertMaterial({
      color: 0x3b7fb5,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    this.seaMat = new THREE.MeshBasicMaterial({
      color: 0x2e628e,
      transparent: true,
      opacity: 0.80,
      side: THREE.DoubleSide,
    });
    this.highlightMat = new THREE.MeshBasicMaterial({
      color: 0xf2cf8e,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -6,
    });
    this.highlightGroup = new THREE.Group();
    this.scene.add(this.highlightGroup);

    this.onPointerDown = (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.renderer.domElement.setPointerCapture?.(e.pointerId);
    };
    this.onPointerMove = (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.yaw -= dx * 0.007;
      this.pitch = clamp(this.pitch + dy * 0.006, 0.18, 1.48);
    };
    this.onPointerUp = () => {
      this.dragging = false;
    };
    this.onWheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1.1 : 0.91;
      this.distNorm = clamp(this.distNorm * factor, 0.35, 2.8);
    };

    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    dom.addEventListener('wheel', this.onWheel, { passive: false });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
    this.startLoop();
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private ensureTerrainMesh(sizeM: number, n: number): void {
    if (this.terrainMesh && this.currentSizeM === sizeM && this.currentGridSize === n) return;
    this.clearMeshes();
    this.currentSizeM = sizeM;
    this.currentGridSize = n;

    const total = n * n;
    const positions = new Float32Array(total * 3);
    const colors = new Float32Array(total * 3);
    const half = sizeM * 0.5;
    for (let iz = 0; iz < n; iz++) {
      const wz = -half + (iz / (n - 1)) * sizeM;
      for (let ix = 0; ix < n; ix++) {
        const wx = -half + (ix / (n - 1)) * sizeM;
        const idx = iz * n + ix;
        positions[idx * 3] = wx;
        positions[idx * 3 + 1] = 0;
        positions[idx * 3 + 2] = wz;
      }
    }

    const seg = n - 1;
    const indices = new Uint32Array(seg * seg * 6);
    let ptr = 0;
    for (let iz = 0; iz < seg; iz++) {
      for (let ix = 0; ix < seg; ix++) {
        const i00 = iz * n + ix;
        const i10 = i00 + 1;
        const i01 = i00 + n;
        const i11 = i01 + 1;
        indices[ptr++] = i00;
        indices[ptr++] = i01;
        indices[ptr++] = i10;
        indices[ptr++] = i10;
        indices[ptr++] = i01;
        indices[ptr++] = i11;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    this.terrainMesh = new THREE.Mesh(geo, mat);
    this.scene.add(this.terrainMesh);

    const waterGeo = new THREE.PlaneGeometry(sizeM, sizeM, 1, 1);
    waterGeo.rotateX(-Math.PI / 2);
    this.waterMesh = new THREE.Mesh(waterGeo, this.seaMat);
    this.waterMesh.visible = false;
    this.scene.add(this.waterMesh);

    this.northGroup = new THREE.Group();
    const arrowMat = new THREE.MeshBasicMaterial({ color: 0xe8be78 });
    const shaft = new THREE.Mesh(new THREE.BoxGeometry(sizeM * 0.015, sizeM * 0.01, sizeM * 0.08), arrowMat);
    const head = new THREE.Mesh(new THREE.ConeGeometry(sizeM * 0.035, sizeM * 0.08, 4), arrowMat);
    head.rotation.x = -Math.PI / 2;
    head.position.z = -sizeM * 0.075;
    this.northGroup.add(shaft, head);
    this.northGroup.position.set(0, 0, -half - sizeM * 0.06);
    this.scene.add(this.northGroup);

    this.resetCamera();
  }

  setViewMode(mode: 'relief' | 'biome', lat?: number, treeLineM?: number): void {
    if (lat !== undefined) this.biomeLat = lat;
    if (treeLineM !== undefined) this.biomeTreeLineM = treeLineM;
    this.viewMode = mode;
    if (this.lastPreviewData) {
      this.applyPreviewData(this.lastPreviewData, this.biomeLat, this.biomeTreeLineM);
    }
  }

  /** Fast update from worker-computed MapPreviewData (terrain + banks + exact rivers). */
  applyPreviewData(preview: MapPreviewData, lat?: number, treeLineM?: number): void {
    if (lat !== undefined) this.biomeLat = lat;
    if (treeLineM !== undefined) this.biomeTreeLineM = treeLineM;
    this.ensureTerrainMesh(preview.sizeM, preview.gridSize);
    if (!this.terrainMesh) return;

    const geo = this.terrainMesh.geometry;
    const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
    const colAttr = geo.getAttribute('color') as THREE.BufferAttribute;
    const posArr = posAttr.array as Float32Array;
    const colArr = colAttr.array as Float32Array;

    const total = preview.gridSize * preview.gridSize;
    const waterCol = BIOME_FLAT_COLORS[BIOME_WATER];

    const eco = this.viewMode === 'biome'
      ? computeMapEcology({
          heights: preview.heights,
          gridSize: preview.gridSize,
          sizeM: preview.sizeM,
          biomeMask: preview.biomeMask,
          bankMask: preview.bankMask,
          bankWeight: new Uint8Array(preview.bankWeight.length).map((_, i) => Math.round(clamp(preview.bankWeight[i], 0, 1) * 255)),
          activeWaterSurface: preview.waterSurface,
          lat: this.biomeLat,
          treeLineM: this.biomeTreeLineM,
          outSize: Math.min(128, preview.gridSize),
        })
      : null;

    const gSize = preview.gridSize;
    for (let i = 0; i < total; i++) {
      const h = preview.heights[i];
      const wSurf = preview.waterSurface[i];
      posArr[i * 3 + 1] = h;

      let r: number;
      let g: number;
      let b: number;

      if (eco) {
        const ix = i % gSize;
        const iz = (i / gSize) | 0;
        const ex = Math.min(eco.size - 1, Math.round((ix / Math.max(1, gSize - 1)) * (eco.size - 1)));
        const ez = Math.min(eco.size - 1, Math.round((iz / Math.max(1, gSize - 1)) * (eco.size - 1)));
        const ei = ez * eco.size + ex;
        const rgb = getBiomeViewColor(
          preview.biomeMask[i] as BiomeCode,
          preview.bankMask[i] as BankCode,
          preview.bankWeight[i],
          eco.forestTypes[ei] as ForestTypeCode,
          eco.edgeFactor[ei] / 255,
          !Number.isNaN(wSurf),
        );
        r = rgb[0];
        g = rgb[1];
        b = rgb[2];
      } else {
        const base = BIOME_FLAT_COLORS[(preview.biomeMask[i] as BiomeCode) ?? 0] ?? BIOME_FLAT_COLORS[0];
        r = base[0];
        g = base[1];
        b = base[2];

        // Smooth bank/beach colour blend (gravel, sand, mud, rock, reeds)
        const bw = preview.bankWeight[i];
        const bk = preview.bankMask[i] as BankCode;
        if (bw > 0.02 && bk !== 0) {
          const bc = BANK_FLAT_COLORS[bk];
          r = r + (bc[0] - r) * bw;
          g = g + (bc[1] - g) * bw;
          b = b + (bc[2] - b) * bw;
        }

        if (!Number.isNaN(wSurf)) {
          r = r * 0.25 + waterCol[0] * 0.75;
          g = g * 0.25 + waterCol[1] * 0.75;
          b = b * 0.25 + waterCol[2] * 0.75;
        }
      }

      colArr[i * 3] = r / 255;
      colArr[i * 3 + 1] = g / 255;
      colArr[i * 3 + 2] = b / 255;
    }

    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    // Update single unified SDF water surface (zero overlap on bends, clean confluences!)
    if (this.riverMesh) {
      this.scene.remove(this.riverMesh);
      this.riverMesh.geometry.dispose();
      this.riverMesh = null;
    }
    if (this.lakeMesh) {
      this.scene.remove(this.lakeMesh);
      this.lakeMesh.geometry.dispose();
      this.lakeMesh = null;
    }
    this.centerY = (preview.minElev + preview.maxElev) * 0.5;

    this.lastPreviewData = preview;
    if (preview.waterSdf && preview.waterSdfLevel) {
      const previewCellM = preview.sizeM / Math.max(1, preview.gridSize - 1);
      const built = buildWaterMeshFromSdf(
        preview.waterSdf,
        preview.waterSdfLevel,
        preview.gridSize,
        preview.sizeM,
        0,
        0.02,
        Math.max(0.8, previewCellM * 0.65),
      );
      if (built) {
        this.riverMesh = new THREE.Mesh(built.geometry, this.riverMat);
        this.scene.add(this.riverMesh);
      }
      if (this.waterMesh) this.waterMesh.visible = false;
    } else {
      const builtLakes = buildLakesGeometry(preview.lakes ?? [], preview.sizeM, 0);
      if (builtLakes) {
        this.lakeMesh = new THREE.Mesh(builtLakes.geometry, this.seaMat);
        this.scene.add(this.lakeMesh);
      }
      if (this.waterMesh) {
        if (preview.seaLevelY !== null) {
          this.waterMesh.visible = true;
          this.waterMesh.position.y = preview.seaLevelY;
        } else {
          this.waterMesh.visible = false;
        }
      }
    }
    if (this.northGroup) {
      this.northGroup.position.y = preview.minElev + (preview.maxElev - preview.minElev) * 0.12;
    }
    this.rebuildSelectionHighlight();
  }

  /** Instantly highlights all selected automatic rivers, user rivers, fill-lakes & ponds in 3D. */
  setSelectedWater(editIds: ReadonlySet<string>, autoRiverIds: ReadonlySet<number>): void {
    this.selEditIds = new Set(editIds);
    this.selAutoRiverIds = new Set(autoRiverIds);
    this.rebuildSelectionHighlight();
  }

  private clearHighlightGroup(): void {
    while (this.highlightGroup.children.length > 0) {
      const obj = this.highlightGroup.children.pop() as THREE.Mesh;
      if (obj.geometry) obj.geometry.dispose();
    }
  }

  private rebuildSelectionHighlight(): void {
    this.clearHighlightGroup();
    const preview = this.lastPreviewData;
    if (!preview || (this.selEditIds.size === 0 && this.selAutoRiverIds.size === 0)) return;

    const half = preview.sizeM * 0.5;
    const minHalfW = Math.max(12, (preview.sizeM / Math.max(1, preview.gridSize - 1)) * 0.9);
    const pos: number[] = [];

    const pushRibbon = (pts: ReadonlyArray<{ x: number; y: number; z: number; hw: number }>, yLift: number, closed = false) => {
      const count = pts.length;
      if (count < 2) return;
      const segs = closed ? count : count - 1;
      for (let i = 0; i < segs; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % count];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 1e-3) continue;
        const nx = (-dz / len) * a.hw;
        const nz = (dx / len) * a.hw;
        const bx = (-dz / len) * b.hw;
        const bz = (dx / len) * b.hw;
        const ay = a.y + yLift;
        const by = b.y + yLift;
        pos.push(
          a.x + nx, ay, a.z + nz,
          a.x - nx, ay, a.z - nz,
          b.x + bx, by, b.z + bz,
          b.x + bx, by, b.z + bz,
          a.x - nx, ay, a.z - nz,
          b.x - bx, by, b.z - bz,
        );
      }
    };

    for (const r of preview.rivers) {
      const selected = r.isUser
        ? r.editId !== undefined && this.selEditIds.has(r.editId)
        : this.selAutoRiverIds.has(r.id);
      if (!selected || r.points.length < 2) continue;
      const rPts = r.points.map((p) => ({
        x: Math.max(-half, Math.min(half, p.x)),
        y: p.y,
        z: Math.max(-half, Math.min(half, p.z)),
        hw: Math.max(minHalfW, p.widthM * 0.56),
      }));
      pushRibbon(rPts, 2.4);
    }

    for (const lake of preview.lakes) {
      if (!this.selEditIds.has(lake.editId)) continue;
      if (lake.type === 'pond' && lake.outline.length >= 3) {
        const ring = lake.outline.map((p) => ({
          x: Math.max(-half, Math.min(half, p.x)),
          y: lake.levelM,
          z: Math.max(-half, Math.min(half, p.z)),
          hw: minHalfW * 0.75,
        }));
        pushRibbon(ring, 2.6, true);
      } else if (lake.type === 'fillLake' && lake.outline.length > 0) {
        const dotHalf = Math.max(14, minHalfW * 0.85);
        for (const p of lake.outline) {
          if (Math.abs(p.x) > half || Math.abs(p.z) > half) continue;
          const y = lake.levelM + 2.8;
          pos.push(
            p.x - dotHalf, y, p.z - dotHalf,
            p.x - dotHalf, y, p.z + dotHalf,
            p.x + dotHalf, y, p.z - dotHalf,
            p.x + dotHalf, y, p.z - dotHalf,
            p.x - dotHalf, y, p.z + dotHalf,
            p.x + dotHalf, y, p.z + dotHalf,
          );
        }
      }
    }

    if (pos.length === 0) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const mesh = new THREE.Mesh(geo, this.highlightMat);
    this.highlightGroup.add(mesh);
  }

  resetCamera(): void {
    this.yaw = 0.55;
    this.pitch = 0.68;
    this.distNorm = 1.25;
  }

  private startLoop(): void {
    const tick = () => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);
      const size = Math.max(1000, this.currentSizeM);
      const radius = size * this.distNorm;
      const cosP = Math.cos(this.pitch);
      this.camera.position.set(
        Math.sin(this.yaw) * cosP * radius,
        this.centerY + Math.sin(this.pitch) * radius,
        Math.cos(this.yaw) * cosP * radius,
      );
      this.camera.lookAt(0, this.centerY, 0);
      this.renderer.render(this.scene, this.camera);

      if (this.northGroup && this.currentSizeM > 0) {
        this._projVec.set(0, this.northGroup.position.y + size * 0.04, -size * 0.5 - size * 0.14);
        this._projVec.project(this.camera);
        if (this._projVec.z >= -1 && this._projVec.z <= 1) {
          const w = this.container.clientWidth;
          const h = this.container.clientHeight;
          this.northLabel.style.left = `${(this._projVec.x * 0.5 + 0.5) * w}px`;
          this.northLabel.style.top = `${(-this._projVec.y * 0.5 + 0.5) * h}px`;
          this.northLabel.classList.remove('hidden');
        } else {
          this.northLabel.classList.add('hidden');
        }
      } else {
        this.northLabel.classList.add('hidden');
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private clearMeshes(): void {
    if (this.terrainMesh) {
      this.scene.remove(this.terrainMesh);
      this.terrainMesh.geometry.dispose();
      (this.terrainMesh.material as THREE.Material).dispose();
      this.terrainMesh = null;
    }
    if (this.riverMesh) {
      this.scene.remove(this.riverMesh);
      this.riverMesh.geometry.dispose();
      this.riverMesh = null;
    }
    if (this.lakeMesh) {
      this.scene.remove(this.lakeMesh);
      this.lakeMesh.geometry.dispose();
      this.lakeMesh = null;
    }
    if (this.waterMesh) {
      this.scene.remove(this.waterMesh);
      this.waterMesh.geometry.dispose();
      this.waterMesh = null;
    }
    if (this.northGroup) {
      this.scene.remove(this.northGroup);
      this.northGroup.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        if (m.material) (m.material as THREE.Material).dispose();
      });
      this.northGroup = null;
    }
    this.currentSizeM = 0;
    this.currentGridSize = 0;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    const dom = this.renderer.domElement;
    dom.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    dom.removeEventListener('wheel', this.onWheel);
    this.clearHighlightGroup();
    this.clearMeshes();
    this.riverMat.dispose();
    this.seaMat.dispose();
    this.highlightMat.dispose();
    this.northLabel.remove();
    dom.remove();
    this.renderer.dispose();
  }
}
