/**
 * Procedural foliage textures painted at 4x resolution, nearest-downscaled, and
 * alpha-cut at 50% (alpha is strictly 0 or 255). Dark desaturated early-2000s palette.
 * Target mean ~RGB(43, 57, 28), sat ~0.5, only ~5% sparse highlight pixels.
 */

import * as THREE from 'three';
import { hash1D } from '../core/noise';
import { TREE_FOLIAGE_PALETTE } from '../style/palettes';
import { ditherBufferToPalette } from '../style/dither';
import { makeCanvas, makeNearestTexture } from './texUtils';

export interface FoliageTextureSet {
  conifer: THREE.CanvasTexture;
  broadleaf: THREE.CanvasTexture;
  birch: THREE.CanvasTexture;
  dwarfPine: THREE.CanvasTexture;
  bush: THREE.CanvasTexture;
  fern: THREE.CanvasTexture;
  grassTuft: THREE.CanvasTexture;
  coniferClump: THREE.CanvasTexture;
  broadleafClump: THREE.CanvasTexture;
  mixedClump: THREE.CanvasTexture;
  dispose: () => void;
}

function pickFoliageColor(roll: number): string {
  if (roll > 0.95) return 'rgb(82,96,42)';
  if (roll > 0.84) return 'rgb(60,84,36)';
  if (roll > 0.50) return 'rgb(48,56,26)';
  if (roll > 0.24) return 'rgb(36,60,36)';
  return 'rgb(36,36,12)';
}

function downscaleAlphaCut(hi: HTMLCanvasElement, outW: number, outH: number): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(outW, outH);
  const src = hi.getContext('2d')!.getImageData(0, 0, hi.width, hi.height).data;
  const out = ctx.createImageData(outW, outH);
  const dst = out.data;
  const sx = hi.width / outW;
  const sy = hi.height / outH;

  for (let y = 0; y < outH; y++) {
    const srcY = Math.min(hi.height - 1, Math.floor(y * sy));
    for (let x = 0; x < outW; x++) {
      const srcX = Math.min(hi.width - 1, Math.floor(x * sx));
      const si = (srcY * hi.width + srcX) * 4;
      const di = (y * outW + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3] >= 128 ? 255 : 0;
    }
  }
  ditherBufferToPalette(dst, outW, outH, TREE_FOLIAGE_PALETTE, 0.35, 28);
  ctx.putImageData(out, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

function buildConiferTexture(): THREE.CanvasTexture {
  const outW = 128;
  const outH = 256;
  const { canvas: hi, ctx } = makeCanvas(outW * 4, outH * 4);
  const w = hi.width;
  const h = hi.height;
  const cx = w * 0.5;
  const tiers = 14;

  for (let t = 0; t < tiers; t++) {
    const frac = t / (tiers - 1);
    const yBase = h * (0.08 + frac * 0.8);
    const halfSpan = w * (0.07 + Math.pow(frac, 0.82) * 0.41);

    ctx.fillStyle = t < 3 ? 'rgb(36,60,36)' : 'rgb(36,36,12)';
    ctx.beginPath();
    ctx.moveTo(cx, yBase - 46 - frac * 18);
    ctx.lineTo(cx - halfSpan * 0.76, yBase + 26);
    ctx.lineTo(cx + halfSpan * 0.76, yBase + 26);
    ctx.closePath();
    ctx.fill();

    const branches = 18 + Math.floor(frac * 24);
    for (let b = 0; b < branches; b++) {
      const bf = b / Math.max(1, branches - 1);
      const side = bf * 2 - 1;
      const r1 = hash1D(t * 97 + b * 13, 1401);
      const r2 = hash1D(t * 53 + b * 31, 1409);
      const bx = cx + side * halfSpan * (0.14 + r1 * 0.88);
      const by = yBase + Math.abs(side) * (10 + r2 * 24);
      const col = pickFoliageColor(hash1D(t * 17 + b * 41, 1423));
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(cx + side * halfSpan * 0.04, yBase - 28 - r2 * 14);
      ctx.lineTo(bx + (r1 - 0.5) * 26, by + 26);
      ctx.lineTo(bx - side * 24, by + 4 + r1 * 12);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = col;
      ctx.lineWidth = 4;
      for (let k = 0; k < 4; k++) {
        const kr = hash1D(t * 311 + b * 19 + k, 1433);
        ctx.beginPath();
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + (kr - 0.5) * 34, by + 10 + kr * 18);
        ctx.stroke();
      }
    }
  }
  return downscaleAlphaCut(hi, outW, outH);
}

function buildLeafCrown(size: number, seed: number, slender: boolean): THREE.CanvasTexture {
  const { canvas: hi, ctx } = makeCanvas(size * 4, size * 4);
  const w = hi.width;
  const h = hi.height;
  const cx = w * 0.5;
  const cy = h * 0.46;
  const clusters = slender ? 28 : 34;

  for (let i = 0; i < clusters; i++) {
    const a = hash1D(i * 23, seed) * Math.PI * 2;
    const rad = Math.sqrt(hash1D(i * 41, seed + 7)) * w * (slender ? 0.28 : 0.34);
    const lx = cx + Math.cos(a) * rad;
    const ly = cy + Math.sin(a) * rad * (slender ? 1.2 : 0.92);
    const baseR = w * (0.08 + hash1D(i * 59, seed + 19) * 0.06);

    for (let k = 0; k < 14; k++) {
      const ka = hash1D(i * 101 + k * 7, seed + 31) * Math.PI * 2;
      const kd = hash1D(i * 73 + k * 13, seed + 43) * baseR;
      const x = lx + Math.cos(ka) * kd;
      const y = ly + Math.sin(ka) * kd;
      const shade = hash1D(i * 137 + k * 29, seed + 61);
      // Darken underside slightly for baked crown volume
      const bias = y > cy ? -0.18 : 0.04;
      ctx.fillStyle = pickFoliageColor(Math.max(0, Math.min(1, shade + bias)));
      ctx.beginPath();
      ctx.ellipse(x, y, 16 + shade * 12, 10 + shade * 8, ka, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  return downscaleAlphaCut(hi, size, size);
}

function buildBushTexture(): THREE.CanvasTexture {
  const out = 64;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  for (let i = 0; i < 65; i++) {
    const r1 = hash1D(i * 17, 1601);
    const r2 = hash1D(i * 31, 1609);
    const x = w * (0.14 + r1 * 0.72);
    const y = h * (0.36 + r2 * 0.58);
    ctx.fillStyle = pickFoliageColor(hash1D(i * 47, 1621) - (y > h * 0.7 ? 0.18 : 0));
    ctx.beginPath();
    ctx.ellipse(x, y, 18 + r1 * 12, 12 + r2 * 10, r1 * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  return downscaleAlphaCut(hi, out, out);
}

function buildGrassTuftTexture(): THREE.CanvasTexture {
  const out = 64;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  for (let i = 0; i < 26; i++) {
    const r1 = hash1D(i * 19, 1511);
    const r2 = hash1D(i * 37, 1523);
    const x0 = w * (0.14 + r1 * 0.72);
    const lean = (r2 - 0.5) * w * 0.44;
    const tipY = h * (0.14 + (1 - r2) * 0.34);
    ctx.fillStyle = r1 > 0.88 ? 'rgb(82,96,42)' : r1 > 0.45 ? 'rgb(60,60,36)' : 'rgb(36,60,12)';
    ctx.beginPath();
    ctx.moveTo(x0 - 8, h);
    ctx.quadraticCurveTo(x0 + lean * 0.35, h * 0.55, x0 + lean, tipY);
    ctx.quadraticCurveTo(x0 + lean * 0.35 + 6, h * 0.6, x0 + 8, h);
    ctx.closePath();
    ctx.fill();
  }
  return downscaleAlphaCut(hi, out, out);
}

function buildDwarfPineTexture(): THREE.CanvasTexture {
  const out = 96;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  // Sprawling low krummholz pine cushions
  for (let i = 0; i < 42; i++) {
    const r1 = hash1D(i * 23, 1901);
    const r2 = hash1D(i * 41, 1907);
    const cx = w * (0.1 + r1 * 0.8);
    const cy = h * (0.38 + r2 * 0.56);
    const span = w * (0.09 + r1 * 0.11);
    const height = h * (0.08 + r2 * 0.1);
    const shade = hash1D(i * 59, 1913) - (cy > h * 0.72 ? 0.22 : 0.04);
    ctx.fillStyle = pickFoliageColor(Math.max(0, Math.min(1, shade)));
    ctx.beginPath();
    ctx.moveTo(cx, cy - height);
    ctx.lineTo(cx - span, cy + height * 0.6);
    ctx.lineTo(cx + span, cy + height * 0.6);
    ctx.closePath();
    ctx.fill();
  }
  return downscaleAlphaCut(hi, out, out);
}

function buildFernTexture(): THREE.CanvasTexture {
  const out = 64;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  for (let i = 0; i < 16; i++) {
    const r1 = hash1D(i * 29, 1931);
    const r2 = hash1D(i * 43, 1949);
    const baseX = w * (0.42 + (r1 - 0.5) * 0.22);
    const tipX = w * (0.08 + (i / 15) * 0.84);
    const tipY = h * (0.16 + r2 * 0.34);
    ctx.fillStyle = r2 > 0.78 ? 'rgb(60,84,36)' : r2 > 0.35 ? 'rgb(48,56,26)' : 'rgb(36,60,36)';
    ctx.beginPath();
    ctx.moveTo(baseX - 10, h);
    ctx.quadraticCurveTo((baseX + tipX) * 0.5, h * 0.45, tipX, tipY);
    ctx.quadraticCurveTo((baseX + tipX) * 0.5 + 14, h * 0.52, baseX + 10, h);
    ctx.closePath();
    ctx.fill();
  }
  return downscaleAlphaCut(hi, out, out);
}

function drawSpruceSilhouette(
  ctx: CanvasRenderingContext2D,
  cx: number,
  topY: number,
  botY: number,
  halfW: number,
  seed: number,
  darkBias: number,
): void {
  const tiers = 9;
  for (let t = 0; t < tiers; t++) {
    const frac = t / (tiers - 1);
    const y = topY + (botY - topY) * frac;
    const span = halfW * (0.16 + Math.pow(frac, 0.85) * 0.84);
    const shade = hash1D(seed + t * 17, 2111) + darkBias - frac * 0.16;
    ctx.fillStyle = pickFoliageColor(Math.max(0, Math.min(1, shade)));
    ctx.beginPath();
    ctx.moveTo(cx, y - (botY - topY) * 0.16);
    ctx.lineTo(cx - span, y + (botY - topY) * 0.08);
    ctx.lineTo(cx + span, y + (botY - topY) * 0.08);
    ctx.closePath();
    ctx.fill();
  }
}

function drawLeafSilhouette(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  seed: number,
  darkBias: number,
): void {
  for (let i = 0; i < 18; i++) {
    const r1 = hash1D(seed + i * 23, 2203);
    const r2 = hash1D(seed + i * 41, 2213);
    const ang = r1 * Math.PI * 2;
    const dist = Math.sqrt(r2);
    const x = cx + Math.cos(ang) * rx * dist * 0.72;
    const y = cy + Math.sin(ang) * ry * dist * 0.72;
    const shade = hash1D(seed + i * 53, 2221) + darkBias + (y < cy ? 0.12 : -0.18);
    ctx.fillStyle = pickFoliageColor(Math.max(0, Math.min(1, shade)));
    ctx.beginPath();
    ctx.ellipse(x, y, rx * 0.36, ry * 0.34, ang, 0, Math.PI * 2);
    ctx.fill();
  }
}

function buildClumpTexture(kind: 'conifer' | 'broadleaf' | 'mixed'): THREE.CanvasTexture {
  const outW = 192;
  const outH = 128;
  const { canvas: hi, ctx } = makeCanvas(outW * 2, outH * 2);
  const w = hi.width;
  const h = hi.height;
  const count = 8;

  // Paint back row (darker) then front row (richer/lighter crown tops) for depth
  for (let pass = 0; pass < 2; pass++) {
    const darkBias = pass === 0 ? -0.18 : 0.06;
    const treesInPass = pass === 0 ? 4 : count - 4;
    for (let i = 0; i < treesInPass; i++) {
      const idx = pass * 4 + i;
      const r1 = hash1D(idx * 37, 2309 + (kind === 'conifer' ? 1 : kind === 'broadleaf' ? 7 : 13));
      const r2 = hash1D(idx * 61, 2333);
      const cx = w * (0.14 + ((i + 0.25 + r1 * 0.5) / treesInPass) * 0.72);
      const treeTop = h * (pass === 0 ? 0.06 + r2 * 0.14 : 0.16 + r2 * 0.16);
      const botY = h * 0.98;
      const isConifer = kind === 'conifer' || (kind === 'mixed' && idx % 2 === 0);

      if (isConifer) {
        drawSpruceSilhouette(ctx, cx, treeTop, botY, w * (0.11 + r1 * 0.05), idx * 97, darkBias);
      } else {
        const crownY = treeTop + (botY - treeTop) * 0.42;
        drawLeafSilhouette(ctx, cx, crownY, w * (0.13 + r1 * 0.05), (botY - treeTop) * 0.42, idx * 113, darkBias);
      }
    }
  }
  return downscaleAlphaCut(hi, outW, outH);
}

export function createFoliageTextures(): FoliageTextureSet {
  const conifer = buildConiferTexture();
  const broadleaf = buildLeafCrown(128, 1701, false);
  const birch = buildLeafCrown(128, 1801, true);
  const dwarfPine = buildDwarfPineTexture();
  const bush = buildBushTexture();
  const fern = buildFernTexture();
  const grassTuft = buildGrassTuftTexture();
  const coniferClump = buildClumpTexture('conifer');
  const broadleafClump = buildClumpTexture('broadleaf');
  const mixedClump = buildClumpTexture('mixed');
  return {
    conifer,
    broadleaf,
    birch,
    dwarfPine,
    bush,
    fern,
    grassTuft,
    coniferClump,
    broadleafClump,
    mixedClump,
    dispose: () => {
      conifer.dispose();
      broadleaf.dispose();
      birch.dispose();
      dwarfPine.dispose();
      bush.dispose();
      fern.dispose();
      grassTuft.dispose();
      coniferClump.dispose();
      broadleafClump.dispose();
      mixedClump.dispose();
    },
  };
}
