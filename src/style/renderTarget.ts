/**
 * Low-resolution NearestFilter WebGLRenderTarget with aspect-preserving letterbox calculation.
 */

import * as THREE from 'three';

export interface LetterboxViewport {
  x: number;
  y: number;
  w: number;
  h: number;
}

export class LowResTarget {
  readonly target: THREE.WebGLRenderTarget;
  width: number;
  height: number;

  constructor(internalW: number, internalH: number) {
    this.width = Math.max(160, Math.round(internalW));
    this.height = Math.max(90, Math.round(internalH));
    this.target = new THREE.WebGLRenderTarget(this.width, this.height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    this.target.texture.colorSpace = THREE.NoColorSpace;
  }

  resize(internalW: number, internalH: number): void {
    const w = Math.max(160, Math.round(internalW));
    const h = Math.max(90, Math.round(internalH));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.target.setSize(w, h);
  }

  computeLetterboxViewport(canvasW: number, canvasH: number): LetterboxViewport {
    const targetAspect = this.width / this.height;
    const screenAspect = canvasW / Math.max(1, canvasH);
    if (screenAspect > targetAspect) {
      const h = canvasH;
      const w = Math.round(h * targetAspect);
      return { x: Math.floor((canvasW - w) * 0.5), y: 0, w, h };
    }
    const w = canvasW;
    const h = Math.round(w / targetAspect);
    return { x: 0, y: Math.floor((canvasH - h) * 0.5), w, h };
  }

  dispose(): void {
    this.target.dispose();
  }
}
