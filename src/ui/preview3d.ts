/**
 * Standalone 3D terrain preview for the Map Generator screen.
 * - Orbit 360°, zoom with wheel
 * - ~256x256 mesh colored with flat biome colors + water overlay (no satellite imagery)
 * - Clear North (N) marker at -Z
 * - Live non-cumulative slider updates using applyHeightSliders on MapPreviewData
 */

import * as THREE from 'three';
import { clamp } from '../core/math';
import { applyHeightSliders } from '../terrain/heightfield';
import {
  BIOME_FLAT_COLORS,
  BIOME_WATER,
  type BiomeCode,
  type MapPreviewData,
  type MapSliderParams,
} from '../terrain/mapTypes';

export class Preview3D {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly resizeObserver: ResizeObserver;
  private readonly northLabel: HTMLElement;

  private terrainMesh: THREE.Mesh | null = null;
  private waterMesh: THREE.Mesh | null = null;
  private northGroup: THREE.Group | null = null;
  private preview: MapPreviewData | null = null;
  private scratchHeights: Float32Array | null = null;
  private scratchWaterSurf: Float32Array | null = null;

  private yaw = 0.55;
  private pitch = 0.68;
  private distNorm = 1.25;
  private sizeM = 7000;
  private centerY = 0;
  private dragging = false;
  private lastX = 0;
  private lastY = 0;
  private rafId = 0;
  private disposed = false;

  private readonly onPointerDown: (e: PointerEvent) => void;
  private readonly onPointerMove: (e: PointerEvent) => void;
  private readonly onPointerUp: () => void;
  private readonly onWheel: (e: WheelEvent) => void;

  constructor(container: HTMLElement) {
    this.container = container;
    this.container.classList.add('relative', 'overflow-hidden', 'select-none');

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'default' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.domElement.className = 'block h-full w-full cursor-grab active:cursor-grabbing';
    this.container.appendChild(this.renderer.domElement);

    // Floating crisp N marker projected over the -Z edge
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

  setPreviewData(preview: MapPreviewData, sliders: MapSliderParams): void {
    this.clearMeshes();
    this.preview = preview;
    this.sizeM = preview.sizeM;

    const n = preview.gridSize;
    const total = n * n;
    this.scratchHeights = new Float32Array(total);
    this.scratchWaterSurf = new Float32Array(total);

    const positions = new Float32Array(total * 3);
    const colors = new Float32Array(total * 3);
    const half = preview.sizeM * 0.5;

    for (let iz = 0; iz < n; iz++) {
      const wz = -half + (iz / (n - 1)) * preview.sizeM;
      for (let ix = 0; ix < n; ix++) {
        const wx = -half + (ix / (n - 1)) * preview.sizeM;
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

    const mat = new THREE.MeshLambertMaterial({
      vertexColors: true,
      flatShading: false,
      side: THREE.DoubleSide,
    });
    this.terrainMesh = new THREE.Mesh(geo, mat);
    this.scene.add(this.terrainMesh);

    // Optional flat sea-level preview plane
    const waterGeo = new THREE.PlaneGeometry(preview.sizeM, preview.sizeM, 1, 1);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMat = new THREE.MeshBasicMaterial({
      color: 0x2e628e,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
    });
    this.waterMesh = new THREE.Mesh(waterGeo, waterMat);
    this.waterMesh.visible = false;
    this.scene.add(this.waterMesh);

    // North arrow marker positioned beyond -Z border
    this.northGroup = new THREE.Group();
    const arrowMat = new THREE.MeshBasicMaterial({ color: 0xe8be78 });
    const shaft = new THREE.Mesh(new THREE.BoxGeometry(preview.sizeM * 0.015, preview.sizeM * 0.01, preview.sizeM * 0.08), arrowMat);
    const head = new THREE.Mesh(new THREE.ConeGeometry(preview.sizeM * 0.035, preview.sizeM * 0.08, 4), arrowMat);
    head.rotation.x = -Math.PI / 2;
    head.position.z = -preview.sizeM * 0.075;
    this.northGroup.add(shaft, head);
    this.northGroup.position.set(0, 0, -half - preview.sizeM * 0.06);
    this.scene.add(this.northGroup);

    this.updateSliders(sliders);
    this.resetCamera();
  }

  updateSliders(sliders: MapSliderParams): void {
    const p = this.preview;
    if (!p || !this.terrainMesh || !this.scratchHeights || !this.scratchWaterSurf) return;

    const res = applyHeightSliders(
      p.originalHeights,
      p.waterDepth,
      p.waterSurface,
      p.minElev,
      p.maxElev,
      sliders,
      this.scratchHeights,
      this.scratchWaterSurf,
    );

    const geo = this.terrainMesh.geometry;
    const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
    const colAttr = geo.getAttribute('color') as THREE.BufferAttribute;
    const posArr = posAttr.array as Float32Array;
    const colArr = colAttr.array as Float32Array;

    const total = p.gridSize * p.gridSize;
    const waterCol = BIOME_FLAT_COLORS[BIOME_WATER];

    for (let i = 0; i < total; i++) {
      const h = this.scratchHeights[i];
      const wSurf = this.scratchWaterSurf[i];
      const isWater = !Number.isNaN(wSurf);
      posArr[i * 3 + 1] = isWater ? Math.max(h, wSurf) : h;

      const rgb = isWater
        ? waterCol
        : BIOME_FLAT_COLORS[(p.biomeMask[i] as BiomeCode) ?? 0] ?? BIOME_FLAT_COLORS[0];
      colArr[i * 3] = rgb[0] / 255;
      colArr[i * 3 + 1] = rgb[1] / 255;
      colArr[i * 3 + 2] = rgb[2] / 255;
    }

    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    this.centerY = (res.outMin + res.outMax) * 0.5;
    if (this.waterMesh) {
      if (res.seaLevelY !== null) {
        this.waterMesh.visible = true;
        this.waterMesh.position.y = res.seaLevelY;
      } else {
        this.waterMesh.visible = false;
      }
    }
    if (this.northGroup) {
      this.northGroup.position.y = res.outMin + (res.outMax - res.outMin) * 0.12;
    }
  }

  resetCamera(): void {
    this.yaw = 0.55;
    this.pitch = 0.68;
    this.distNorm = 1.25;
  }

  private readonly _projVec = new THREE.Vector3();

  private startLoop(): void {
    const tick = () => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);

      const radius = this.sizeM * this.distNorm;
      const cosP = Math.cos(this.pitch);
      this.camera.position.set(
        Math.sin(this.yaw) * cosP * radius,
        this.centerY + Math.sin(this.pitch) * radius,
        Math.cos(this.yaw) * cosP * radius,
      );
      this.camera.lookAt(0, this.centerY, 0);
      this.renderer.render(this.scene, this.camera);

      // Update floating N label screen position
      if (this.northGroup && this.preview) {
        this._projVec.set(0, this.northGroup.position.y + this.sizeM * 0.04, -this.sizeM * 0.5 - this.sizeM * 0.14);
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
    if (this.waterMesh) {
      this.scene.remove(this.waterMesh);
      this.waterMesh.geometry.dispose();
      (this.waterMesh.material as THREE.Material).dispose();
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
    this.preview = null;
    this.scratchHeights = null;
    this.scratchWaterSurf = null;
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
    this.clearMeshes();
    this.northLabel.remove();
    dom.remove();
    this.renderer.dispose();
  }
}
