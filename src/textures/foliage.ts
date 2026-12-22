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
  pine: THREE.CanvasTexture;
  willow: THREE.CanvasTexture;
  autumnBroadleaf: THREE.CanvasTexture;
  deadTree: THREE.CanvasTexture;
  bush: THREE.CanvasTexture;
  fern: THREE.CanvasTexture;
  grassTuft: THREE.CanvasTexture;
  tallGrass: THREE.CanvasTexture;
  wildflower: THREE.CanvasTexture;
  mushroom: THREE.CanvasTexture;
  shoreReed: THREE.CanvasTexture;
  sedge: THREE.CanvasTexture;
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

function buildPineTexture(): THREE.CanvasTexture {
  const outW = 112;
  const outH = 224;
  const { canvas: hi, ctx } = makeCanvas(outW * 4, outH * 4);
  const w = hi.width;
  const h = hi.height;
  const cx = w * 0.5;
  // Tall bare reddish-brown pine trunk with high open canopy pads
  ctx.fillStyle = 'rgb(76,52,32)';
  ctx.beginPath();
  ctx.moveTo(cx - 18, h);
  ctx.lineTo(cx - 8, h * 0.24);
  ctx.lineTo(cx + 8, h * 0.24);
  ctx.lineTo(cx + 18, h);
  ctx.closePath();
  ctx.fill();

  // Horizontal spreading bough pads in upper 48%
  const pads = [
    { x: 0.5, y: 0.14, rx: 0.24, ry: 0.065 },
    { x: 0.34, y: 0.26, rx: 0.22, ry: 0.06 },
    { x: 0.66, y: 0.28, rx: 0.23, ry: 0.06 },
    { x: 0.48, y: 0.36, rx: 0.34, ry: 0.075 },
    { x: 0.28, y: 0.46, rx: 0.2, ry: 0.055 },
    { x: 0.72, y: 0.44, rx: 0.2, ry: 0.055 },
  ];
  for (let p = 0; p < pads.length; p++) {
    const pad = pads[p];
    const px = pad.x * w;
    const py = pad.y * h;
    // Branch limb connecting to trunk
    ctx.strokeStyle = 'rgb(64,44,26)';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(cx, py + 24);
    ctx.lineTo(px, py + 4);
    ctx.stroke();

    for (let i = 0; i < 36; i++) {
      const a = hash1D(p * 89 + i * 17, 2503) * Math.PI * 2;
      const r = Math.sqrt(hash1D(p * 53 + i * 29, 2521));
      const lx = px + Math.cos(a) * r * w * pad.rx;
      const ly = py + Math.sin(a) * r * h * pad.ry;
      const shade = hash1D(p * 37 + i * 43, 2539) - (ly > py ? 0.18 : -0.06);
      ctx.fillStyle = shade > 0.7 ? 'rgb(64,86,38)' : shade > 0.3 ? 'rgb(44,64,30)' : 'rgb(28,44,22)';
      ctx.beginPath();
      ctx.ellipse(lx, ly, 24, 12, a * 0.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  return downscaleAlphaCut(hi, outW, outH);
}

function buildWillowTexture(): THREE.CanvasTexture {
  const out = 128;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  const cx = w * 0.5;
  // Slightly leaning trunk
  ctx.fillStyle = 'rgb(68,58,42)';
  ctx.beginPath();
  ctx.moveTo(cx - 22, h);
  ctx.quadraticCurveTo(cx - 12, h * 0.6, cx - 6, h * 0.34);
  ctx.lineTo(cx + 12, h * 0.34);
  ctx.quadraticCurveTo(cx + 14, h * 0.6, cx + 22, h);
  ctx.closePath();
  ctx.fill();

  // Drooping curtain fronds radiating from upper arch
  for (let i = 0; i < 64; i++) {
    const r1 = hash1D(i * 19, 2609);
    const r2 = hash1D(i * 37, 2621);
    const topX = w * (0.14 + r1 * 0.72);
    const archDist = Math.abs(r1 - 0.5) * 2;
    const topY = h * (0.12 + archDist * 0.24 + r2 * 0.08);
    const len = h * (0.34 + (1 - archDist * 0.4) * 0.28 + r2 * 0.14);
    const sway = (r1 - 0.5) * 28;
    ctx.strokeStyle = r2 > 0.78 ? 'rgb(98,118,52)' : r2 > 0.36 ? 'rgb(68,90,42)' : 'rgb(44,64,30)';
    ctx.lineWidth = 7 + r2 * 6;
    ctx.beginPath();
    ctx.moveTo(topX, topY);
    ctx.quadraticCurveTo(topX + sway, topY + len * 0.5, topX + sway * 1.1, Math.min(h * 0.94, topY + len));
    ctx.stroke();
  }
  return downscaleAlphaCut(hi, out, out);
}

function buildAutumnBroadleafTexture(): THREE.CanvasTexture {
  const out = 128;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  const cx = w * 0.5;
  const cy = h * 0.46;
  const palette = [
    'rgb(122,74,28)',
    'rgb(138,94,32)',
    'rgb(96,62,24)',
    'rgb(104,84,32)',
    'rgb(72,62,24)',
  ];
  for (let i = 0; i < 34; i++) {
    const a = hash1D(i * 23, 2711) * Math.PI * 2;
    const rad = Math.sqrt(hash1D(i * 41, 2719)) * w * 0.34;
    const lx = cx + Math.cos(a) * rad;
    const ly = cy + Math.sin(a) * rad * 0.92;
    const baseR = w * (0.08 + hash1D(i * 59, 2729) * 0.06);
    for (let k = 0; k < 14; k++) {
      const ka = hash1D(i * 101 + k * 7, 2741) * Math.PI * 2;
      const kd = hash1D(i * 73 + k * 13, 2753) * baseR;
      const x = lx + Math.cos(ka) * kd;
      const y = ly + Math.sin(ka) * kd;
      const roll = hash1D(i * 137 + k * 29, 2767);
      ctx.fillStyle = palette[Math.floor(roll * palette.length) % palette.length];
      ctx.beginPath();
      ctx.ellipse(x, y, 16 + roll * 12, 10 + roll * 8, ka, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const { canvas, ctx: outCtx } = makeCanvas(out, out);
  const src = hi.getContext('2d')!.getImageData(0, 0, w, h).data;
  const img = outCtx.createImageData(out, out);
  const dst = img.data;
  for (let y = 0; y < out; y++) {
    const sy = Math.min(h - 1, y * 4);
    for (let x = 0; x < out; x++) {
      const sx = Math.min(w - 1, x * 4);
      const si = (sy * w + sx) * 4;
      const di = (y * out + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3] >= 128 ? 255 : 0;
    }
  }
  outCtx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

function buildDeadTreeTexture(): THREE.CanvasTexture {
  const outW = 96;
  const outH = 192;
  const { canvas: hi, ctx } = makeCanvas(outW * 4, outH * 4);
  const w = hi.width;
  const h = hi.height;
  const cx = w * 0.5;
  ctx.strokeStyle = 'rgb(88,80,68)';
  ctx.lineCap = 'round';
  // Weathered crooked main snag trunk
  ctx.lineWidth = 24;
  ctx.beginPath();
  ctx.moveTo(cx - 4, h);
  ctx.lineTo(cx + 8, h * 0.62);
  ctx.lineTo(cx - 10, h * 0.34);
  ctx.lineTo(cx + 4, h * 0.08);
  ctx.stroke();

  // Bare snapped branches
  const limbs = [
    [cx + 4, h * 0.72, cx + 92, h * 0.58, 12],
    [cx + 2, h * 0.56, cx - 88, h * 0.42, 11],
    [cx - 6, h * 0.44, cx + 82, h * 0.28, 10],
    [cx - 8, h * 0.30, cx - 72, h * 0.16, 8],
    [cx + 2, h * 0.22, cx + 54, h * 0.10, 7],
    [cx + 46, h * 0.64, cx + 104, h * 0.48, 6],
    [cx - 46, h * 0.49, cx - 96, h * 0.32, 6],
  ];
  for (let i = 0; i < limbs.length; i++) {
    const [x0, y0, x1, y1, lw] = limbs[i];
    ctx.strokeStyle = i % 2 === 0 ? 'rgb(96,86,72)' : 'rgb(68,62,54)';
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo((x0 + x1) * 0.5 + (i % 2 === 0 ? -12 : 12), (y0 + y1) * 0.5 + 8);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }
  const { canvas, ctx: outCtx } = makeCanvas(outW, outH);
  const src = hi.getContext('2d')!.getImageData(0, 0, w, h).data;
  const img = outCtx.createImageData(outW, outH);
  const dst = img.data;
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(h - 1, y * 4);
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(w - 1, x * 4);
      const si = (sy * w + sx) * 4;
      const di = (y * outW + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3] >= 128 ? 255 : 0;
    }
  }
  outCtx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

function buildTallGrassTexture(): THREE.CanvasTexture {
  const out = 64;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  for (let i = 0; i < 32; i++) {
    const r1 = hash1D(i * 23, 2819);
    const r2 = hash1D(i * 41, 2833);
    const x0 = w * (0.1 + r1 * 0.8);
    const lean = (r2 - 0.5) * w * 0.5;
    const tipY = h * (0.04 + (1 - r2) * 0.24);
    ctx.fillStyle = r1 > 0.78 ? 'rgb(108,112,52)' : r1 > 0.36 ? 'rgb(74,88,38)' : 'rgb(44,64,26)';
    ctx.beginPath();
    ctx.moveTo(x0 - 7, h);
    ctx.quadraticCurveTo(x0 + lean * 0.35, h * 0.45, x0 + lean, tipY);
    ctx.quadraticCurveTo(x0 + lean * 0.35 + 6, h * 0.5, x0 + 7, h);
    ctx.closePath();
    ctx.fill();
  }
  return downscaleAlphaCut(hi, out, out);
}

function buildWildflowerTexture(): THREE.CanvasTexture {
  const out = 64;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  // Soft green grass stems backing the blossoms
  for (let i = 0; i < 24; i++) {
    const r1 = hash1D(i * 19, 3109);
    const r2 = hash1D(i * 37, 3121);
    const x0 = w * (0.10 + r1 * 0.80);
    const lean = (r2 - 0.5) * w * 0.36;
    const tipY = h * (0.28 + (1 - r2) * 0.34);
    ctx.fillStyle = r1 > 0.72 ? 'rgb(98,128,46)' : r1 > 0.32 ? 'rgb(64,92,34)' : 'rgb(42,68,26)';
    ctx.beginPath();
    ctx.moveTo(x0 - 7, h);
    ctx.quadraticCurveTo(x0 + lean * 0.4, h * 0.62, x0 + lean, tipY);
    ctx.quadraticCurveTo(x0 + lean * 0.4 + 6, h * 0.64, x0 + 7, h);
    ctx.closePath();
    ctx.fill();
  }
  // Delicate white daisies, golden buttercups, and soft cream meadow flowers
  const flowers = 12;
  for (let i = 0; i < flowers; i++) {
    const r1 = hash1D(i * 29, 3163);
    const r2 = hash1D(i * 43, 3181);
    const r3 = hash1D(i * 61, 3191);
    const x0 = w * (0.14 + r1 * 0.72);
    const fx = x0 + (r2 - 0.5) * 32;
    const fy = h * (0.16 + r3 * 0.46);
    // Thin flower stalk
    ctx.strokeStyle = 'rgb(74,104,38)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(x0, h);
    ctx.quadraticCurveTo((x0 + fx) * 0.5, (h + fy) * 0.5, fx, fy);
    ctx.stroke();
    // Petals (mostly crisp white daisies & warm yellow buttercups matching ref image 4)
    const isYellow = r1 > 0.68;
    const petalCol = isYellow ? 'rgb(240,206,74)' : r2 > 0.8 ? 'rgb(242,226,188)' : 'rgb(238,240,224)';
    const petalR = 6 + r3 * 4;
    const petals = isYellow ? 5 : 6;
    ctx.fillStyle = petalCol;
    for (let p = 0; p < petals; p++) {
      const a = (p / petals) * Math.PI * 2 + r2;
      ctx.beginPath();
      ctx.ellipse(fx + Math.cos(a) * petalR, fy + Math.sin(a) * petalR * 0.82, petalR * 0.72, petalR * 0.46, a, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = isYellow ? 'rgb(198,136,28)' : 'rgb(228,184,52)';
    ctx.beginPath();
    ctx.arc(fx, fy, petalR * 0.48, 0, Math.PI * 2);
    ctx.fill();
  }
  const { canvas, ctx: outCtx } = makeCanvas(out, out);
  const src = hi.getContext('2d')!.getImageData(0, 0, w, h).data;
  const img = outCtx.createImageData(out, out);
  const dst = img.data;
  for (let y = 0; y < out; y++) {
    const sy = Math.min(h - 1, y * 4);
    for (let x = 0; x < out; x++) {
      const sx = Math.min(w - 1, x * 4);
      const si = (sy * w + sx) * 4;
      const di = (y * out + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3] >= 128 ? 255 : 0;
    }
  }
  outCtx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

function buildMushroomTexture(): THREE.CanvasTexture {
  const out = 48;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  const caps = [
    { x: 0.30, y: 0.54, rx: 0.16, ry: 0.10, red: true },
    { x: 0.62, y: 0.42, rx: 0.22, ry: 0.13, red: false },
    { x: 0.74, y: 0.68, rx: 0.13, ry: 0.08, red: true },
    { x: 0.44, y: 0.72, rx: 0.12, ry: 0.08, red: false },
  ];
  for (const c of caps) {
    const cx = c.x * w;
    const cy = c.y * h;
    // Pale stem
    ctx.fillStyle = 'rgb(206,194,168)';
    ctx.fillRect(cx - w * 0.04, cy, w * 0.08, h - cy);
    // Mushroom cap
    ctx.fillStyle = c.red ? 'rgb(156,48,34)' : 'rgb(122,88,52)';
    ctx.beginPath();
    ctx.ellipse(cx, cy, c.rx * w, c.ry * h, 0, Math.PI, Math.PI * 2);
    ctx.closePath();
    ctx.fill();
    if (c.red) {
      ctx.fillStyle = 'rgb(226,216,196)';
      ctx.beginPath();
      ctx.arc(cx - c.rx * w * 0.35, cy - c.ry * h * 0.35, 6, 0, Math.PI * 2);
      ctx.arc(cx + c.rx * w * 0.25, cy - c.ry * h * 0.52, 5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const { canvas, ctx: outCtx } = makeCanvas(out, out);
  const src = hi.getContext('2d')!.getImageData(0, 0, w, h).data;
  const img = outCtx.createImageData(out, out);
  const dst = img.data;
  for (let y = 0; y < out; y++) {
    const sy = Math.min(h - 1, y * 4);
    for (let x = 0; x < out; x++) {
      const sx = Math.min(w - 1, x * 4);
      const si = (sy * w + sx) * 4;
      const di = (y * out + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3] >= 128 ? 255 : 0;
    }
  }
  outCtx.putImageData(img, 0, 0);
  return makeNearestTexture(canvas, false, true);
}

function buildShoreReedTexture(): THREE.CanvasTexture {
  const outW = 64;
  const outH = 112;
  const { canvas: hi, ctx } = makeCanvas(outW * 4, outH * 4);
  const w = hi.width;
  const h = hi.height;
  for (let i = 0; i < 16; i++) {
    const r1 = hash1D(i * 17, 2909);
    const r2 = hash1D(i * 31, 2917);
    const x0 = w * (0.14 + r1 * 0.72);
    const tipX = x0 + (r2 - 0.5) * w * 0.28;
    const tipY = h * (0.04 + r2 * 0.28);
    ctx.strokeStyle = r2 > 0.55 ? 'rgb(96,108,48)' : 'rgb(66,82,36)';
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.moveTo(x0, h);
    ctx.quadraticCurveTo((x0 + tipX) * 0.5, h * 0.45, tipX, tipY);
    ctx.stroke();

    // Brown cattail heads on half of the taller stalks
    if (i % 2 === 0 && tipY < h * 0.22) {
      ctx.strokeStyle = 'rgb(88,52,28)';
      ctx.lineWidth = 18;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(tipX, tipY + 18);
      ctx.lineTo(tipX - (tipX - x0) * 0.08, tipY + 64);
      ctx.stroke();
      ctx.lineCap = 'butt';
    }
  }
  return downscaleAlphaCut(hi, outW, outH);
}

function buildSedgeTexture(): THREE.CanvasTexture {
  const out = 64;
  const { canvas: hi, ctx } = makeCanvas(out * 4, out * 4);
  const w = hi.width;
  const h = hi.height;
  for (let i = 0; i < 28; i++) {
    const r1 = hash1D(i * 29, 3001);
    const r2 = hash1D(i * 47, 3011);
    const x0 = w * (0.28 + r1 * 0.44);
    const side = (i % 2 === 0 ? -1 : 1) * (0.2 + r2 * 0.34) * w;
    const tipY = h * (0.2 + r2 * 0.34);
    ctx.fillStyle = r2 > 0.7 ? 'rgb(112,118,54)' : r2 > 0.3 ? 'rgb(78,94,44)' : 'rgb(52,70,34)';
    ctx.beginPath();
    ctx.moveTo(x0 - 6, h);
    ctx.quadraticCurveTo(x0 + side * 0.45, h * 0.38, x0 + side, tipY + 24);
    ctx.quadraticCurveTo(x0 + side * 0.4 + 6, h * 0.48, x0 + 6, h);
    ctx.closePath();
    ctx.fill();
  }
  return downscaleAlphaCut(hi, out, out);
}

export function createFoliageTextures(): FoliageTextureSet {
  const conifer = buildConiferTexture();
  const broadleaf = buildLeafCrown(128, 1701, false);
  const birch = buildLeafCrown(128, 1801, true);
  const dwarfPine = buildDwarfPineTexture();
  const pine = buildPineTexture();
  const willow = buildWillowTexture();
  const autumnBroadleaf = buildAutumnBroadleafTexture();
  const deadTree = buildDeadTreeTexture();
  const bush = buildBushTexture();
  const fern = buildFernTexture();
  const grassTuft = buildGrassTuftTexture();
  const tallGrass = buildTallGrassTexture();
  const wildflower = buildWildflowerTexture();
  const mushroom = buildMushroomTexture();
  const shoreReed = buildShoreReedTexture();
  const sedge = buildSedgeTexture();
  const coniferClump = buildClumpTexture('conifer');
  const broadleafClump = buildClumpTexture('broadleaf');
  const mixedClump = buildClumpTexture('mixed');
  return {
    conifer,
    broadleaf,
    birch,
    dwarfPine,
    pine,
    willow,
    autumnBroadleaf,
    deadTree,
    bush,
    fern,
    grassTuft,
    tallGrass,
    wildflower,
    mushroom,
    shoreReed,
    sedge,
    coniferClump,
    broadleafClump,
    mixedClump,
    dispose: () => {
      conifer.dispose();
      broadleaf.dispose();
      birch.dispose();
      dwarfPine.dispose();
      pine.dispose();
      willow.dispose();
      autumnBroadleaf.dispose();
      deadTree.dispose();
      bush.dispose();
      fern.dispose();
      grassTuft.dispose();
      tallGrass.dispose();
      wildflower.dispose();
      mushroom.dispose();
      shoreReed.dispose();
      sedge.dispose();
      coniferClump.dispose();
      broadleafClump.dispose();
      mixedClump.dispose();
    },
  };
}
