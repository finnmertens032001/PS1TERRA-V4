/**
 * Pure pixel + OSM naturalizer: removes baked-in cities, buildings, roads, rail,
 * rooftops, farmland/crop fields, clouds, and cloud shadows from raw satellite imagery
 * and rewilds them into brightness-matched natural ground mosaics.
 * ZERO Three.js or DOM imports (unit-testable in Node & runs in a Web Worker).
 */

import { latLonToTileFloat, metersPerPixel, tileToLatLon, type TileCoord } from '../core/geo';
import { clamp, lerp } from '../core/math';
import { fbm2D, hash2D } from '../core/noise';
import { sampleGroundBiomePixel, type GroundBiomeId } from '../textures/groundData';
import { sampleDemBilinear } from './elevation';
import type { DemTile, OsmChunkData, RgbaImage } from './types';

export const MASK_NATURAL = 0;
export const MASK_ARTIFICIAL = 1;
export const MASK_CLOUD = 2;
export const MASK_CLOUD_SHADOW = 3;
export const MASK_AGRICULTURAL = 4;

export interface NaturalizeOptions {
  tile?: TileCoord;
  osm?: OsmChunkData;
  dem?: DemTile;
  treeLineM?: number;
  cloudStrength?: number;
  urbanStrength?: number;
  farmlandEnabled?: boolean;
  farmlandStrength?: number;
}

export interface NaturalizeStats {
  totalPixels: number;
  artificialPixels: number;
  agriculturalPixels: number;
  cloudPixels: number;
  shadowPixels: number;
  osmMaskPixels: number;
  heuristicMaskPixels: number;
  maskedRatio: number;
  biome: GroundBiomeId;
  naturalMedianLum?: number;
  fillMeanLum?: number;
}

export interface NaturalizeResult {
  image: RgbaImage;
  mask: Uint8Array;
  stats: NaturalizeStats;
}

// Mosaic palette matching EARTHY_TERRAIN_PALETTE entries (forest -> scrub -> meadow -> dry grass)
const FOREST_TONES: ReadonlyArray<readonly [number, number, number]> = [
  [48, 72, 34],
  [56, 80, 40],
  [60, 82, 38],
];
const SCRUB_TONES: ReadonlyArray<readonly [number, number, number]> = [
  [66, 86, 48],
  [76, 98, 46],
  [84, 92, 50],
];
const MEADOW_TONES: ReadonlyArray<readonly [number, number, number]> = [
  [84, 110, 52],
  [98, 122, 62],
  [108, 134, 68],
  [120, 142, 78],
];
const DRY_EARTH_TONES: ReadonlyArray<readonly [number, number, number]> = [
  [112, 124, 66],
  [128, 134, 78],
  [138, 136, 86],
  [138, 118, 86],
];

function rgbLum(r: number, g: number, b: number): number {
  return r * 0.299 + g * 0.587 + b * 0.114;
}

function roadWidthMeters(kind: string): number {
  switch (kind) {
    case 'motorway':
    case 'motorway_link':
      return 26;
    case 'trunk':
    case 'trunk_link':
      return 22;
    case 'primary':
    case 'primary_link':
      return 18;
    case 'secondary':
    case 'secondary_link':
      return 14;
    case 'tertiary':
    case 'tertiary_link':
      return 11;
    case 'residential':
    case 'unclassified':
    case 'living_street':
      return 9;
    case 'service':
      return 7;
    default:
      return 5.5;
  }
}

function rgbHueDeg(r: number, g: number, b: number): number {
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const d = maxC - minC;
  if (d < 1e-4) return 0;
  let h = 0;
  if (maxC === r) h = ((g - b) / d) % 6;
  else if (maxC === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

function percentileFromSample(samples: Float32Array, count: number, p: number, fallback: number): number {
  if (count <= 0) return fallback;
  const view = samples.subarray(0, count);
  view.sort();
  const idx = clamp(Math.floor(p * (count - 1)), 0, count - 1);
  return view[idx];
}

/** Rasterizes a polyline into a byte mask with radius `halfWidthPx`. */
function rasterizePolyline(
  mask: Uint8Array,
  w: number,
  h: number,
  pts: ReadonlyArray<{ x: number; y: number }>,
  halfWidthPx: number,
  value: number,
  originMask?: Uint8Array,
): void {
  const r = Math.max(0.8, halfWidthPx);
  const rSq = r * r;
  const rCeil = Math.ceil(r);
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i].x;
    const ay = pts[i].y;
    const bx = pts[i + 1].x;
    const by = pts[i + 1].y;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx) - rCeil));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(ax, bx) + rCeil));
    const minY = Math.max(0, Math.floor(Math.min(ay, by) - rCeil));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(ay, by) + rCeil));
    const abx = bx - ax;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby;

    for (let py = minY; py <= maxY; py++) {
      const cy = py + 0.5;
      const row = py * w;
      for (let px = minX; px <= maxX; px++) {
        const cx = px + 0.5;
        let t = 0;
        if (lenSq > 1e-6) {
          t = ((cx - ax) * abx + (cy - ay) * aby) / lenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
        }
        const dx = cx - (ax + abx * t);
        const dy = cy - (ay + aby * t);
        if (dx * dx + dy * dy <= rSq) {
          mask[row + px] = value;
          if (originMask) originMask[row + px] = 1;
        }
      }
    }
  }
}

/** Scanline even-odd fill supporting outer ring + optional inner hole rings. */
function rasterizeMultiPolygon(
  mask: Uint8Array,
  w: number,
  h: number,
  outer: ReadonlyArray<{ x: number; y: number }>,
  inners: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>> | undefined,
  value: number,
  intersections: number[],
  originMask?: Uint8Array,
): void {
  if (outer.length < 3) return;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < outer.length; i++) {
    if (outer[i].y < minY) minY = outer[i].y;
    if (outer[i].y > maxY) maxY = outer[i].y;
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(h - 1, Math.ceil(maxY));

  const collectRing = (pts: ReadonlyArray<{ x: number; y: number }>, sy: number) => {
    const n = pts.length;
    if (n < 3) return;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const yi = pts[i].y;
      const yj = pts[j].y;
      if ((yi > sy) !== (yj > sy)) {
        const xi = pts[i].x;
        const xj = pts[j].x;
        intersections.push(xi + ((sy - yi) * (xj - xi)) / (yj - yi));
      }
    }
  };

  for (let py = y0; py <= y1; py++) {
    const sy = py + 0.5;
    intersections.length = 0;
    collectRing(outer, sy);
    if (inners) {
      for (let r = 0; r < inners.length; r++) collectRing(inners[r], sy);
    }
    if (intersections.length < 2) continue;
    intersections.sort((a, b) => a - b);
    const row = py * w;
    for (let k = 0; k + 1 < intersections.length; k += 2) {
      const xStart = Math.max(0, Math.floor(intersections[k]));
      const xEnd = Math.min(w - 1, Math.ceil(intersections[k + 1]));
      for (let px = xStart; px <= xEnd; px++) {
        mask[row + px] = value;
        if (originMask) originMask[row + px] = 1;
      }
    }
  }
}

/** Fast separable box-sum integral image query over [x-r..x+r, y-r..y+r]. */
function integralBoxSum(
  sat: Float64Array,
  satW: number,
  w: number,
  h: number,
  x: number,
  y: number,
  rad: number,
): number {
  const x0 = Math.max(0, x - rad);
  const y0 = Math.max(0, y - rad);
  const x1 = Math.min(w - 1, x + rad) + 1;
  const y1 = Math.min(h - 1, y + rad) + 1;
  return (
    sat[y1 * satW + x1] -
    sat[y0 * satW + x1] -
    sat[y1 * satW + x0] +
    sat[y0 * satW + x0]
  );
}

function integralBoxMean(
  sat: Float64Array,
  satW: number,
  w: number,
  h: number,
  x: number,
  y: number,
  rad: number,
): number {
  const x0 = Math.max(0, x - rad);
  const y0 = Math.max(0, y - rad);
  const x1 = Math.min(w - 1, x + rad) + 1;
  const y1 = Math.min(h - 1, y + rad) + 1;
  const area = (x1 - x0) * (y1 - y0);
  return integralBoxSum(sat, satW, w, h, x, y, rad) / Math.max(1, area);
}

/** Fast 2-pass chamfer distance transform (and optional nearest-seed index propagation). */
function computeDistanceField(
  seedMask: Uint8Array,
  w: number,
  h: number,
  maxDist: number,
  nearestIdxOut?: Int32Array,
): Float32Array {
  const total = w * h;
  const dist = new Float32Array(total);
  const INF = maxDist + 1000;
  for (let i = 0; i < total; i++) {
    if (seedMask[i]) {
      dist[i] = 0;
      if (nearestIdxOut) nearestIdxOut[i] = i;
    } else {
      dist[i] = INF;
      if (nearestIdxOut) nearestIdxOut[i] = -1;
    }
  }

  const dOrth = 1.0;
  const dDiag = 1.41421356;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      let best = dist[i];
      let bestSrc = nearestIdxOut ? nearestIdxOut[i] : -1;
      if (x > 0) {
        const d = dist[i - 1] + dOrth;
        if (d < best) { best = d; if (nearestIdxOut) bestSrc = nearestIdxOut[i - 1]; }
      }
      if (y > 0) {
        const d = dist[i - w] + dOrth;
        if (d < best) { best = d; if (nearestIdxOut) bestSrc = nearestIdxOut[i - w]; }
        if (x > 0) {
          const d2 = dist[i - w - 1] + dDiag;
          if (d2 < best) { best = d2; if (nearestIdxOut) bestSrc = nearestIdxOut[i - w - 1]; }
        }
        if (x + 1 < w) {
          const d3 = dist[i - w + 1] + dDiag;
          if (d3 < best) { best = d3; if (nearestIdxOut) bestSrc = nearestIdxOut[i - w + 1]; }
        }
      }
      dist[i] = best;
      if (nearestIdxOut) nearestIdxOut[i] = bestSrc;
    }
  }

  for (let y = h - 1; y >= 0; y--) {
    const row = y * w;
    for (let x = w - 1; x >= 0; x--) {
      const i = row + x;
      let best = dist[i];
      let bestSrc = nearestIdxOut ? nearestIdxOut[i] : -1;
      if (x + 1 < w) {
        const d = dist[i + 1] + dOrth;
        if (d < best) { best = d; if (nearestIdxOut) bestSrc = nearestIdxOut[i + 1]; }
      }
      if (y + 1 < h) {
        const d = dist[i + w] + dOrth;
        if (d < best) { best = d; if (nearestIdxOut) bestSrc = nearestIdxOut[i + w]; }
        if (x + 1 < w) {
          const d2 = dist[i + w + 1] + dDiag;
          if (d2 < best) { best = d2; if (nearestIdxOut) bestSrc = nearestIdxOut[i + w + 1]; }
        }
        if (x > 0) {
          const d3 = dist[i + w - 1] + dDiag;
          if (d3 < best) { best = d3; if (nearestIdxOut) bestSrc = nearestIdxOut[i + w - 1]; }
        }
      }
      dist[i] = best;
      if (nearestIdxOut) nearestIdxOut[i] = bestSrc;
    }
  }

  return dist;
}

function dilate1(src: Uint8Array, dst: Uint8Array, w: number, h: number): void {
  dst.set(src);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (src[row + x]) continue;
      if (
        (x > 0 && src[row + x - 1]) ||
        (x + 1 < w && src[row + x + 1]) ||
        (y > 0 && src[row - w + x]) ||
        (y + 1 < h && src[row + w + x])
      ) {
        dst[row + x] = 1;
      }
    }
  }
}

function erode1(src: Uint8Array, dst: Uint8Array, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (!src[i]) { dst[i] = 0; continue; }
      const keep =
        (x === 0 || src[i - 1]) &&
        (x + 1 === w || src[i + 1]) &&
        (y === 0 || src[i - w]) &&
        (y + 1 === h || src[i + w]);
      dst[i] = keep ? 1 : 0;
    }
  }
}

function despeckle(src: Uint8Array, dst: Uint8Array, w: number, h: number, minNeighbors: number): void {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (!src[i]) { dst[i] = 0; continue; }
      let count = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        const nrow = ny * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          if (src[nrow + nx]) count++;
        }
      }
      dst[i] = count >= minNeighbors ? 1 : 0;
    }
  }
}

/**
 * Traces narrow linear road-like ridges (high local contrast on a darker or green background,
 * consistent along one axis, connected across multiple pixels).
 */
function traceLinearRoads(
  lum: Float32Array,
  sat: Float32Array,
  exg: Float32Array,
  satLum: Float64Array,
  satW: number,
  blocked: Uint8Array,
  w: number,
  h: number,
  pxPerMeter: number,
  strength: number,
): Uint8Array {
  const total = w * h;
  const out = new Uint8Array(total);
  if (w < 48 || strength <= 0.05) return out;

  const bgRad = clamp(Math.round(pxPerMeter * 16), 3, 14);
  const contrastMin = lerp(22, 11, strength);
  const raw = new Uint8Array(total);
  const ridgeSpan = Math.max(2, Math.min(4, Math.round(pxPerMeter * 7)));

  for (let y = ridgeSpan; y < h - ridgeSpan; y++) {
    const row = y * w;
    for (let x = ridgeSpan; x < w - ridgeSpan; x++) {
      const i = row + x;
      if (blocked[i]) continue;
      const l = lum[i];
      if (l < 52 || l > 216) continue;
      // Skip clearly saturated vegetation
      if (exg[i] > 26 && sat[i] > 0.22) continue;

      const bg = integralBoxMean(satLum, satW, w, h, x, y, bgRad);
      const diff = l - bg;
      if (diff < contrastMin && !(sat[i] < 0.16 && Math.abs(diff) >= contrastMin + 4)) continue;

      // Measure narrow ridge along H, V, and both diagonals (bright/distinct vs both sides)
      const hSide = 0.5 * (lum[i - ridgeSpan * w] + lum[i + ridgeSpan * w]);
      const hAlong = 0.5 * (lum[i - 1] + lum[i + 1]);
      const vSide = 0.5 * (lum[i - ridgeSpan] + lum[i + ridgeSpan]);
      const vAlong = 0.5 * (lum[i - w] + lum[i + w]);
      const d1Side = 0.5 * (lum[i - ridgeSpan * w + ridgeSpan] + lum[i + ridgeSpan * w - ridgeSpan]);
      const d1Along = 0.5 * (lum[i - w - 1] + lum[i + w + 1]);
      const d2Side = 0.5 * (lum[i - ridgeSpan * w - ridgeSpan] + lum[i + ridgeSpan * w + ridgeSpan]);
      const d2Along = 0.5 * (lum[i - w + 1] + lum[i + w - 1]);

      const ridgeScore = (along: number, side: number) =>
        Math.abs(l - along) < 16 && l - side > contrastMin * 0.72;

      if (
        ridgeScore(hAlong, hSide) ||
        ridgeScore(vAlong, vSide) ||
        ridgeScore(d1Along, d1Side) ||
        ridgeScore(d2Along, d2Side)
      ) {
        raw[i] = 1;
      }
    }
  }

  // Keep only connected elongated components (true paths/roads, not isolated roof specks)
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const members: number[] = [];
  const minLen = Math.max(12, Math.round(pxPerMeter * 45));

  for (let seed = 0; seed < total; seed++) {
    if (!raw[seed] || visited[seed]) continue;
    visited[seed] = 1;
    let qH = 0, qT = 0;
    queue[qT++] = seed;
    members.length = 0;
    let minX = w, maxX = -1, minY = h, maxY = -1;

    while (qH < qT) {
      const cur = queue[qH++];
      members.push(cur);
      const cx = cur % w;
      const cy = (cur / w) | 0;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        const nRow = ny * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const ni = nRow + nx;
          if (raw[ni] && !visited[ni]) {
            visited[ni] = 1;
            queue[qT++] = ni;
          }
        }
      }
    }

    const span = Math.hypot(maxX - minX, maxY - minY);
    const bboxArea = Math.max(1, (maxX - minX + 1) * (maxY - minY + 1));
    const fillRatio = members.length / bboxArea;
    if (members.length >= minLen && span >= minLen * 0.75 && fillRatio <= 0.48) {
      for (let k = 0; k < members.length; k++) out[members[k]] = 1;
    }
  }

  return out;
}

function chooseFallbackBiome(
  naturalCount: number,
  meanR: number,
  meanG: number,
  meanB: number,
  meanSat: number,
  meanLum: number,
  avgElev: number,
  avgSlopeDeg: number,
  hasDem: boolean,
  treeLineM: number,
  absLat: number,
): GroundBiomeId {
  if (hasDem) {
    if (avgElev >= treeLineM * 0.96) return 'snow';
    if (avgSlopeDeg >= 22) return 'rock';
  }
  if (naturalCount >= 16) {
    if (meanG > meanR + 3 && meanG > meanB + 5) return 'grass';
    if (meanR > meanG + 10 && meanG > meanB + 12 && meanLum > 96 && absLat < 42) return 'sand';
    if (meanSat < 0.14 && meanLum > 102) return 'gravel';
    return 'grass';
  }
  if (absLat < 32 && meanR > meanG + 14) return 'sand';
  return 'grass';
}

/**
 * Connected-component farmland region detector informed by candidate mask and per-tile stats.
 * Runs native res <= 256 px, and downsampled 256×256 for 1024×1024 tiles.
 */
function detectFarmlandRegions(
  data: Uint8ClampedArray,
  lum: Float32Array,
  sat: Float32Array,
  exg: Float32Array,
  axisEdge: Uint8Array,
  slopeDeg: Float32Array | null,
  blocked: Uint8Array,
  candidateMask: Uint8Array,
  w: number,
  h: number,
  tileSizeM: number,
  strength: number,
  tileMedLum: number,
  tileMedTex: number,
): Uint8Array {
  const segW = w > 256 ? 256 : w;
  const segH = h > 256 ? 256 : h;
  const scaleX = w / segW;
  const scaleY = h / segH;
  const segTotal = segW * segH;

  const sR = new Float32Array(segTotal);
  const sG = new Float32Array(segTotal);
  const sB = new Float32Array(segTotal);
  const sLum = new Float32Array(segTotal);
  const sSat = new Float32Array(segTotal);
  const sExg = new Float32Array(segTotal);
  const sSlope = slopeDeg ? new Float32Array(segTotal) : null;
  const sBlocked = new Uint8Array(segTotal);
  const sCand = new Float32Array(segTotal);
  const sAxis = new Float32Array(segTotal);

  if (segW === w && segH === h) {
    for (let i = 0; i < segTotal; i++) {
      const o = i * 4;
      sR[i] = data[o];
      sG[i] = data[o + 1];
      sB[i] = data[o + 2];
      sLum[i] = lum[i];
      sSat[i] = sat[i];
      sExg[i] = exg[i];
      if (sSlope && slopeDeg) sSlope[i] = slopeDeg[i];
      sBlocked[i] = blocked[i];
      sCand[i] = candidateMask[i];
      sAxis[i] = axisEdge[i];
    }
  } else {
    for (let sy = 0; sy < segH; sy++) {
      const y0 = Math.floor(sy * scaleY);
      const y1 = Math.min(h, Math.max(y0 + 1, Math.floor((sy + 1) * scaleY)));
      for (let sx = 0; sx < segW; sx++) {
        const x0 = Math.floor(sx * scaleX);
        const x1 = Math.min(w, Math.max(x0 + 1, Math.floor((sx + 1) * scaleX)));
        let rSum = 0, gSum = 0, bSum = 0, lSum = 0, saSum = 0, exSum = 0, slSum = 0, axSum = 0;
        let blk = 0, cand = 0, cnt = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) {
            const idx = row + x;
            const o = idx * 4;
            rSum += data[o];
            gSum += data[o + 1];
            bSum += data[o + 2];
            lSum += lum[idx];
            saSum += sat[idx];
            exSum += exg[idx];
            if (slopeDeg) slSum += slopeDeg[idx];
            axSum += axisEdge[idx];
            if (blocked[idx]) blk++;
            if (candidateMask[idx]) cand++;
            cnt++;
          }
        }
        const si = sy * segW + sx;
        const inv = 1 / Math.max(1, cnt);
        sR[si] = rSum * inv;
        sG[si] = gSum * inv;
        sB[si] = bSum * inv;
        sLum[si] = lSum * inv;
        sSat[si] = saSum * inv;
        sExg[si] = exSum * inv;
        if (sSlope) sSlope[si] = slSum * inv;
        sAxis[si] = axSum * inv;
        sCand[si] = cand * inv;
        sBlocked[si] = blk * 2 >= cnt ? 1 : 0;
      }
    }
  }

  const cellM = tileSizeM / segW;
  const cellAreaM2 = cellM * cellM;
  const minAreaPx = w <= 128
    ? Math.max(36, Math.round(segTotal * 0.01))
    : Math.max(14, Math.min(220, Math.round(3000 / Math.max(1, cellAreaM2))));

  const maxAreaPx = Math.floor(segTotal * 0.85);
  const colorTol = lerp(24, 42, strength);
  const visited = new Uint8Array(segTotal);
  const segAgri = new Uint8Array(segTotal);
  const queue = new Int32Array(segTotal);
  const members: number[] = [];

  const rowBias = new Float32Array(segTotal);
  for (let y = 1; y < segH - 1; y++) {
    const row = y * segW;
    for (let x = 1; x < segW - 1; x++) {
      const i = row + x;
      const gx = Math.abs(sLum[i + 1] - sLum[i - 1]);
      const gy = Math.abs(sLum[i + segW] - sLum[i - segW]);
      rowBias[i] = gx - gy;
    }
  }

  const inRegionTag = new Int32Array(segTotal);
  inRegionTag.fill(-1);
  let regionId = 0;

  for (let seed = 0; seed < segTotal; seed++) {
    if (visited[seed] || sBlocked[seed]) continue;
    if (sSlope && sSlope[seed] > 25) {
      visited[seed] = 1;
      continue;
    }

    const r0 = sR[seed];
    const g0 = sG[seed];
    const b0 = sB[seed];
    visited[seed] = 1;
    let qHead = 0, qTail = 0;
    queue[qTail++] = seed;
    members.length = 0;
    regionId++;

    let minX = segW, maxX = -1, minY = segH, maxY = -1;
    let sumR = 0, sumG = 0, sumB = 0, sumLum = 0, sumLum2 = 0, sumSat = 0, sumExg = 0, sumSlope = 0, sumCand = 0;
    let touchesEdge = false;

    while (qHead < qTail) {
      const cur = queue[qHead++];
      inRegionTag[cur] = regionId;
      members.push(cur);

      const cx = cur % segW;
      const cy = (cur / segW) | 0;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;
      if (cx === 0 || cy === 0 || cx === segW - 1 || cy === segH - 1) touchesEdge = true;

      sumR += sR[cur];
      sumG += sG[cur];
      sumB += sB[cur];
      const l = sLum[cur];
      sumLum += l;
      sumLum2 += l * l;
      sumSat += sSat[cur];
      sumExg += sExg[cur];
      sumCand += sCand[cur];
      if (sSlope) sumSlope += sSlope[cur];

      const checkNeighbor = (ni: number) => {
        if (visited[ni] || sBlocked[ni]) return;
        if (sSlope && sSlope[ni] > 25) return;
        const dr = Math.abs(sR[ni] - r0);
        const dg = Math.abs(sG[ni] - g0);
        const db = Math.abs(sB[ni] - b0);
        if (dr <= colorTol && dg <= colorTol && db <= colorTol && (dr + dg + db) <= colorTol * 2.2) {
          visited[ni] = 1;
          queue[qTail++] = ni;
        }
      };

      if (cx > 0) checkNeighbor(cur - 1);
      if (cx + 1 < segW) checkNeighbor(cur + 1);
      if (cy > 0) checkNeighbor(cur - segW);
      if (cy + 1 < segH) checkNeighbor(cur + segW);
    }

    const count = members.length;
    if (count < minAreaPx || count > maxAreaPx) continue;

    const inv = 1 / count;
    const meanR = sumR * inv;
    const meanG = sumG * inv;
    const meanB = sumB * inv;
    const meanLum = sumLum * inv;
    const meanSat = sumSat * inv;
    const meanExg = sumExg * inv;
    const meanSlope = sSlope ? sumSlope * inv : 0;
    const candShare = sumCand * inv;
    const stdLum = Math.sqrt(Math.max(0, sumLum2 * inv - meanLum * meanLum));

    if (meanSlope > 25) continue;

    const bboxW = maxX - minX + 1;
    const bboxH = maxY - minY + 1;
    const bboxFillRatio = count / Math.max(1, bboxW * bboxH);

    let borderTotal = 0;
    let straightBorder = 0;
    let sumAbsBias = 0;
    let sumSignedBias = 0;
    let rowEnergy = 0;

    const isOnEdge = (x: number, y: number, side: 0 | 1 | 2 | 3): boolean => {
      if (x < 0 || x >= segW || y < 0 || y >= segH) return false;
      const p = y * segW + x;
      if (inRegionTag[p] !== regionId) return false;
      if (side === 0) return y === 0 || inRegionTag[p - segW] !== regionId; // top
      if (side === 1) return y === segH - 1 || inRegionTag[p + segW] !== regionId; // bottom
      if (side === 2) return x === 0 || inRegionTag[p - 1] !== regionId; // left
      return x === segW - 1 || inRegionTag[p + 1] !== regionId; // right
    };

    const hasStraightRun = (cx: number, cy: number, side: 0 | 1 | 2 | 3, minLen: number): boolean => {
      const dx = side <= 1 ? 1 : 0;
      const dy = side <= 1 ? 0 : 1;
      let run = 1;
      for (let s = 1; s < minLen; s++) {
        if (!isOnEdge(cx - dx * s, cy - dy * s, side)) break;
        run++;
      }
      for (let s = 1; s < minLen && run < minLen; s++) {
        if (!isOnEdge(cx + dx * s, cy + dy * s, side)) break;
        run++;
      }
      return run >= minLen;
    };

    for (let m = 0; m < count; m++) {
      const idx = members[m];
      const cx = idx % segW;
      const cy = (idx / segW) | 0;
      const outL = cx === 0 || inRegionTag[idx - 1] !== regionId;
      const outR = cx === segW - 1 || inRegionTag[idx + 1] !== regionId;
      const outU = cy === 0 || inRegionTag[idx - segW] !== regionId;
      const outD = cy === segH - 1 || inRegionTag[idx + segW] !== regionId;

      if (outL || outR || outU || outD) {
        borderTotal++;
        const straightRun =
          (outU && hasStraightRun(cx, cy, 0, 4)) ||
          (outD && hasStraightRun(cx, cy, 1, 4)) ||
          (outL && hasStraightRun(cx, cy, 2, 4)) ||
          (outR && hasStraightRun(cx, cy, 3, 4));
        if (straightRun || sAxis[idx] > 0.35) {
          straightBorder++;
        }
      } else {
        const b = rowBias[idx];
        sumAbsBias += Math.abs(b);
        sumSignedBias += b;
        rowEnergy += 1;
      }
    }

    const straightEdgeShare = borderTotal > 0 ? straightBorder / borderTotal : 0;
    const stripeScore = rowEnergy > 12 && sumAbsBias > 4 * rowEnergy
      ? Math.abs(sumSignedBias) / Math.max(1, sumAbsBias)
      : 0;

    // Protect dense dark textured forest
    const isDarkDenseForest =
      meanExg > 10 &&
      meanLum < Math.min(96, tileMedLum + 4) &&
      stdLum > 6 &&
      stripeScore < 0.25 &&
      !(bboxFillRatio > 0.88 && straightEdgeShare > 0.72 && stdLum < 8);
    if (isDarkDenseForest) continue;

    if (meanLum < 42 && meanSat < 0.22) continue;

    // Protect bare rock (cool gray, low exg, irregular)
    const isBareRockTone = meanSat < 0.14 && meanExg < 8 && meanLum > 60 && meanLum < 168 && bboxFillRatio < 0.76 && stripeScore < 0.28;
    if (isBareRockTone) continue;

    const isSoilOrCropHue =
      (meanR >= meanG - 10 && meanG >= meanB - 6 && meanSat >= 0.07 && meanLum >= 48 && meanLum <= 220) ||
      (meanExg >= 20 && meanLum >= 72);

    const rectThresh = lerp(0.74, 0.58, strength) - (touchesEdge ? 0.08 : 0);
    const straightThresh = lerp(0.52, 0.34, strength);
    const varMax = Math.max(lerp(13, 24, strength), tileMedTex * 1.45);

    const isRectField =
      bboxFillRatio >= rectThresh &&
      straightEdgeShare >= straightThresh &&
      stdLum <= varMax &&
      isSoilOrCropHue;

    const isRowPeriodicField =
      stripeScore >= lerp(0.42, 0.26, strength) &&
      stdLum <= varMax + 6 &&
      meanLum >= 48 &&
      (isSoilOrCropHue || meanExg >= 12);

    const isUniformBrightCrop =
      meanExg >= lerp(64, 36, strength) &&
      meanLum >= Math.max(88, tileMedLum * 1.15) &&
      stdLum <= lerp(10, 15, strength) &&
      (bboxFillRatio >= 0.60 || straightEdgeShare >= 0.36 || (candShare >= 0.78 && stdLum <= 4.5));

    const isFlatSoilField =
      meanR > meanG - 6 &&
      meanR > meanB + 12 &&
      meanLum >= 60 &&
      meanLum <= 212 &&
      stdLum <= lerp(11, 20, strength) &&
      (bboxFillRatio >= 0.56 || straightEdgeShare >= 0.36 || candShare >= 0.68);

    // Large uniform candidate-dominated patch (catches real-world olive/khaki/hay fields, protects irregular meadows)
    const isLargeCandidatePatch =
      candShare >= 0.72 &&
      count >= minAreaPx * 2 &&
      stdLum <= Math.min(varMax, 16) &&
      (bboxFillRatio >= 0.60 || straightEdgeShare >= 0.36 || stripeScore >= 0.24);

    if (isRectField || isRowPeriodicField || isUniformBrightCrop || isFlatSoilField || isLargeCandidatePatch) {
      for (let m = 0; m < count; m++) {
        segAgri[members[m]] = 1;
      }
    }
  }

  if (segW === w && segH === h) return segAgri;

  const fullAgri = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(segH - 1, Math.floor(y / scaleY));
    const sRow = sy * segW;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(segW - 1, Math.floor(x / scaleX));
      if (segAgri[sRow + sx]) fullAgri[row + x] = 1;
    }
  }
  return fullAgri;
}

export function naturalizeSatelliteBuffer(
  src: RgbaImage,
  opts: NaturalizeOptions = {},
): NaturalizeResult {
  const w = src.width;
  const h = src.height;
  const total = w * h;
  const data = src.data;

  const cloudStrength = clamp(opts.cloudStrength ?? 0.75, 0, 1);
  const urbanStrength = clamp(opts.urbanStrength ?? 0.75, 0, 1);
  const farmlandEnabled = opts.farmlandEnabled ?? true;
  const farmlandStrength = clamp(opts.farmlandStrength ?? 0.8, 0, 1);
  const treeLineM = opts.treeLineM ?? 1800;
  const tile = opts.tile;
  const osm = opts.osm;
  const dem = opts.dem;
  const hasDem = dem !== undefined;

  const seedX = tile ? tile.x * w : 0;
  const seedY = tile ? tile.y * h : 0;
  const tileSeed = tile ? ((tile.x * 73856093) ^ (tile.y * 19349663) ^ (tile.z * 83492791)) & 0xffff : 4242;

  const tileCenterLat = tile ? tileToLatLon(tile.x + 0.5, tile.y + 0.5, tile.z).lat : 45;
  const absLat = Math.abs(tileCenterLat);
  const tileSizeM = tile ? metersPerPixel(tileCenterLat, tile.z) * 256 : 3400;
  const pxPerMeter = w / Math.max(100, tileSizeM);
  const resScale = clamp(w / 256, 1, 3);

  // 1. Per-pixel luminance, saturation, excess green, and integral luminance
  const lum = new Float32Array(total);
  const sat = new Float32Array(total);
  const exg = new Float32Array(total);
  const satW = w + 1;
  const satLum = new Float64Array(satW * (h + 1));

  for (let y = 0; y < h; y++) {
    let rowLum = 0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const o = i * 4;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      const l = rgbLum(r, g, b);
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      lum[i] = l;
      sat[i] = (maxC - minC) / Math.max(1, maxC);
      exg[i] = 2 * g - r - b;
      rowLum += l;
      satLum[(y + 1) * satW + (x + 1)] = satLum[y * satW + (x + 1)] + rowLum;
    }
  }

  // Sobel axis-aligned edge density + local 3x3 texture energy
  const axisEdge = new Uint8Array(total);
  const localTex = new Float32Array(total);
  const satAxis = new Float64Array(satW * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowAx = 0;
    const yU = Math.max(0, y - 1) * w;
    const yC = y * w;
    const yD = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) {
      const xL = Math.max(0, x - 1);
      const xR = Math.min(w - 1, x + 1);
      const tl = lum[yU + xL], tc = lum[yU + x], tr = lum[yU + xR];
      const ml = lum[yC + xL], mc = lum[yC + x], mr = lum[yC + xR];
      const bl = lum[yD + xL], bc = lum[yD + x], br = lum[yD + xR];
      const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const gy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      const agx = Math.abs(gx);
      const agy = Math.abs(gy);
      const mag = agx + agy;
      const ratio = mag > 1 ? Math.abs(agx - agy) / mag : 0;
      const isAx = mag > 40 && ratio > 0.62 ? 1 : 0;
      axisEdge[yC + x] = isAx;
      rowAx += isAx;
      satAxis[(y + 1) * satW + (x + 1)] = satAxis[y * satW + (x + 1)] + rowAx;

      localTex[yC + x] =
        (Math.abs(tl - mc) + Math.abs(tc - mc) + Math.abs(tr - mc) +
         Math.abs(ml - mc) + Math.abs(mr - mc) +
         Math.abs(bl - mc) + Math.abs(bc - mc) + Math.abs(br - mc)) * 0.125;
    }
  }

  // Optional elevation & slope per pixel from DEM
  const elev = hasDem ? new Float32Array(total) : null;
  const slopeDeg = hasDem ? new Float32Array(total) : null;
  let avgElev = 0;
  let avgSlopeDeg = 0;
  if (dem && elev && slopeDeg) {
    const cellM = Math.max(1, tileSizeM / w);
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const u = (x + 0.5) / w;
        const e = sampleDemBilinear(dem, u, v);
        elev[y * w + x] = e;
        avgElev += e;
      }
    }
    avgElev /= Math.max(1, total);
    for (let y = 0; y < h; y++) {
      const yU = Math.max(0, y - 1) * w;
      const yD = Math.min(h - 1, y + 1) * w;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const xL = Math.max(0, x - 1);
        const xR = Math.min(w - 1, x + 1);
        const dzdx = (elev[row + xR] - elev[row + xL]) / (2 * cellM);
        const dzdy = (elev[yD + x] - elev[yU + x]) / (2 * cellM);
        const s = (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
        slopeDeg[row + x] = s;
        avgSlopeDeg += s;
      }
    }
    avgSlopeDeg /= Math.max(1, total);
  }

  // 2. Rasterize OSM vector data
  const osmArtificial = new Uint8Array(total);
  const osmAgricultural = new Uint8Array(total);
  const osmOriginMask = new Uint8Array(total);
  const waterMask = new Uint8Array(total);

  if (osm && tile) {
    const scratch: number[] = [];
    const proj = (pts: ReadonlyArray<{ lat: number; lon: number }>) =>
      pts.map((p) => {
        const f = latLonToTileFloat(p.lat, p.lon, tile.z);
        return { x: (f.x - tile.x) * w, y: (f.y - tile.y) * h };
      });

    for (const wf of osm.water) {
      const pts = proj(wf.points);
      if (wf.isArea && pts.length >= 3) {
        rasterizeMultiPolygon(waterMask, w, h, pts, undefined, 1, scratch);
      } else {
        const halfPx = (wf.kind === 'river' ? 14 : 6) * pxPerMeter;
        rasterizePolyline(waterMask, w, h, pts, Math.max(1, halfPx), 1);
      }
    }

    if (osm.agricultural && farmlandEnabled) {
      for (const ag of osm.agricultural) {
        const outer = proj(ag.polygon);
        const inners = ag.innerPolygons?.map(proj);
        rasterizeMultiPolygon(osmAgricultural, w, h, outer, inners, 1, scratch, osmOriginMask);
      }
    }

    if (osm.areas) {
      for (const area of osm.areas) {
        const outer = proj(area.polygon);
        const inners = area.innerPolygons?.map(proj);
        rasterizeMultiPolygon(osmArtificial, w, h, outer, inners, 1, scratch, osmOriginMask);
      }
    }

    for (const bld of osm.buildings) {
      const pts = proj(bld.polygon);
      rasterizeMultiPolygon(osmArtificial, w, h, pts, undefined, 1, scratch, osmOriginMask);
    }

    for (const rd of osm.roads) {
      const pts = proj(rd.points);
      const halfPx = Math.max(1.25, roadWidthMeters(rd.kind) * 0.5 * pxPerMeter);
      rasterizePolyline(osmArtificial, w, h, pts, halfPx, 1, osmOriginMask);
    }

    if (osm.railways) {
      for (const rl of osm.railways) {
        const pts = proj(rl.points);
        const halfPx = Math.max(1.2, 4.0 * pxPerMeter);
        rasterizePolyline(osmArtificial, w, h, pts, halfPx, 1, osmOriginMask);
      }
    }
  }

  // Water protection
  const isWater = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (waterMask[i]) { isWater[i] = 1; continue; }
    const o = i * 4;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    if (b - r > 12 && b >= g - 4 && lum[i] < 155) {
      isWater[i] = 1;
    }
  }

  // 3. Snow protection
  const isSnow = new Uint8Array(total);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const l = lum[i];
      if (l < 165 || sat[i] > 0.28) continue;

      if (elev && elev[i] >= treeLineM * 0.88) {
        isSnow[i] = 1;
        continue;
      }

      let sumAbsDiff = 0, nCount = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const ni = ny * w + nx;
          if (lum[ni] >= 150) {
            sumAbsDiff += Math.abs(lum[ni] - l);
            nCount++;
          }
        }
      }
      const brightTex = nCount > 0 ? sumAbsDiff / nCount : 0;
      const coolTint = data[i * 4 + 2] - data[i * 4];
      if (brightTex >= 9.5 || (coolTint >= 5 && brightTex >= 4.0)) {
        isSnow[i] = 1;
      }
    }
  }

  // Per-tile adaptive statistics from non-water, non-snow pixels
  const sampleStep = Math.max(1, Math.floor(total / 4096));
  const maxSamples = Math.ceil(total / sampleStep);
  const lumSamples = new Float32Array(maxSamples);
  const exgSamples = new Float32Array(maxSamples);
  const texSamples = new Float32Array(maxSamples);
  let sCount = 0;
  for (let i = 0; i < total; i += sampleStep) {
    if (isWater[i] || isSnow[i]) continue;
    lumSamples[sCount] = lum[i];
    exgSamples[sCount] = exg[i];
    texSamples[sCount] = localTex[i];
    sCount++;
  }
  const tileMedLum = percentileFromSample(lumSamples, sCount, 0.5, 92);
  const tileP75Lum = percentileFromSample(lumSamples, sCount, 0.75, 118);
  const tileMedExg = percentileFromSample(exgSamples, sCount, 0.5, 22);
  const tileMedTex = percentileFromSample(texSamples, sCount, 0.5, 9);

  // 4. Cloud detection
  const cloudRaw = new Uint8Array(total);
  const cloudMask = new Uint8Array(total);
  let cloudCoreCount = 0;

  if (cloudStrength > 0.01) {
    const coreLumMin = lerp(224, 182, cloudStrength);
    const coreSatMax = lerp(0.10, 0.20, cloudStrength);
    const coreTexMax = lerp(5.5, 11.5, cloudStrength);
    const rimLumMin = lerp(185, 145, cloudStrength);
    const rimSatMax = lerp(0.15, 0.26, cloudStrength);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const i = row + x;
        if (isSnow[i] || isWater[i] || osmArtificial[i]) continue;
        const l = lum[i];
        const s = sat[i];
        if (l < coreLumMin || s > coreSatMax) continue;

        let sumDiff = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const ni = ny * w + nx;
            if (lum[ni] >= 145) {
              sumDiff += Math.abs(lum[ni] - l);
              cnt++;
            }
          }
        }
        if ((cnt > 0 ? sumDiff / cnt : 0) <= coreTexMax) {
          cloudRaw[i] = 1;
        }
      }
    }

    despeckle(cloudRaw, cloudMask, w, h, 2);
    for (let i = 0; i < total; i++) if (cloudMask[i]) cloudCoreCount++;

    if (cloudCoreCount > 0) {
      const cloudDist = computeDistanceField(cloudMask, w, h, 5);
      for (let i = 0; i < total; i++) {
        if (cloudMask[i] || isSnow[i] || isWater[i] || osmArtificial[i]) continue;
        if (cloudDist[i] <= 3.0 && lum[i] >= rimLumMin && sat[i] <= rimSatMax) cloudRaw[i] = 1;
        else cloudRaw[i] = 0;
      }
      for (let i = 0; i < total; i++) if (cloudRaw[i]) cloudMask[i] = 1;
      dilate1(cloudMask, cloudRaw, w, h);
      for (let i = 0; i < total; i++) {
        if (cloudRaw[i] && !isSnow[i] && !isWater[i]) cloudMask[i] = 1;
      }
    }
  }

  // 5. Positive "natural cover" mask & human land-use candidates
  const isNaturalCover = new Uint8Array(total);
  const isCandidate = new Uint8Array(total);
  const edgeRad = Math.max(2, Math.min(7, Math.round(w * 0.025)));

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (isWater[i] || isSnow[i]) {
        isNaturalCover[i] = 1;
        continue;
      }
      if (cloudMask[i] || osmArtificial[i] || osmAgricultural[i]) continue;

      const sl = slopeDeg ? slopeDeg[i] : 0;
      if (sl >= 18) {
        isNaturalCover[i] = 1; // Steep rock / mountain face
        continue;
      }

      const l = lum[i];
      const ex = exg[i];
      const tx = localTex[i];
      const axDen = integralBoxMean(satAxis, satW, w, h, x, y, edgeRad);

      const isWildForest =
        ex >= Math.max(8, tileMedExg * 0.42) &&
        tx >= Math.max(4.5, tileMedTex * 0.62) &&
        l <= Math.min(118, tileMedLum + 10) &&
        axDen < 0.22;

      const isWildScrubOrWetland =
        ex >= 12 &&
        sat[i] >= 0.16 &&
        l <= Math.min(114, tileP75Lum) &&
        tx >= 6.0 &&
        axDen < 0.18;

      if (isWildForest || isWildScrubOrWetland) {
        isNaturalCover[i] = 1;
      } else if (sl < 15) {
        isCandidate[i] = 1;
      }
    }
  }

  // 6. Artificial surface detection (gray/beige/terracotta/bright roofs, thin road tracing, density blocks)
  const artRaw = new Uint8Array(total);
  const artMask = new Uint8Array(total);

  if (urbanStrength > 0.01) {
    const graySatMax = lerp(0.12, 0.25, urbanStrength);
    const flatSatMax = lerp(0.09, 0.17, urbanStrength);
    const beigeSatMax = lerp(0.18, 0.31, urbanStrength);
    const axisThreshGray = lerp(0.20, 0.08, urbanStrength);
    const axisThreshBeige = lerp(0.26, 0.12, urbanStrength);
    const axisThreshRoof = lerp(0.20, 0.08, urbanStrength);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const i = row + x;
        if (isWater[i] || isSnow[i] || cloudMask[i]) continue;

        const l = lum[i];
        if (l < 36 || l > 226) continue;
        const s = sat[i];
        const o = i * 4;
        const r = data[o];
        const g = data[o + 1];
        const b = data[o + 2];

        const ex = exg[i];
        if (ex > 22 && g > r + 4 && g > b + 4) continue;
        if (slopeDeg && slopeDeg[i] > 20 && ex < 15) continue;

        const axDen = integralBoxMean(satAxis, satW, w, h, x, y, edgeRad);

        // Terracotta / red / orange roof detection
        const hue = rgbHueDeg(r, g, b);
        const isTerracottaRoof =
          r > g + 14 &&
          r > b + 20 &&
          hue >= 4 &&
          hue <= 34 &&
          s >= 0.22 &&
          s <= 0.74 &&
          l >= 62 &&
          l <= 204 &&
          ex < -10 &&
          (axDen >= axisThreshRoof || localTex[i] <= 12);

        if (isTerracottaRoof) {
          artRaw[i] = 1;
          continue;
        }

        // Isolated bright flat roofs (warehouse/industrial/corrugated metal)
        const isBrightRoof =
          l >= Math.max(158, tileP75Lum + 32) &&
          s <= 0.22 &&
          localTex[i] <= 10 &&
          (axDen >= axisThreshRoof || isCandidate[i]);
        if (isBrightRoof) {
          artRaw[i] = 1;
          continue;
        }

        if (s > beigeSatMax) continue;
        if (r > g + 8 && g > b + 12 && axDen < axisThreshBeige) continue;

        let diffSum = 0, diffCnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const ni = ny * w + nx;
            if (sat[ni] < 0.30) {
              diffSum += Math.abs(lum[ni] - l);
              diffCnt++;
            }
          }
        }
        const sameClassDiff = diffCnt > 0 ? diffSum / diffCnt : 0;

        const isGray = s <= graySatMax && (
          (s <= flatSatMax && sameClassDiff <= 14) ||
          axDen >= axisThreshGray
        );
        const isBeigeBlocky =
          r >= g && g >= b && (r - b) <= 44 && l >= 98 &&
          axDen >= axisThreshBeige && sameClassDiff <= 12;

        if (isGray || isBeigeBlocky) {
          artRaw[i] = 1;
        }
      }
    }

    // Add thin linear road tracer hits
    const roadBlocked = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (isWater[i] || isSnow[i] || cloudMask[i]) roadBlocked[i] = 1;
    }
    const tracedRoads = traceLinearRoads(lum, sat, exg, satLum, satW, roadBlocked, w, h, pxPerMeter, urbanStrength);
    for (let i = 0; i < total; i++) {
      if (tracedRoads[i]) artRaw[i] = 1;
    }

    despeckle(artRaw, artMask, w, h, 2);
    const tmp = new Uint8Array(total);
    dilate1(artMask, tmp, w, h);
    erode1(tmp, artMask, w, h);

    // Overlay OSM artificial vectors verbatim
    for (let i = 0; i < total; i++) {
      if (osmArtificial[i]) artMask[i] = 1;
    }

    // Settlement density expansion: swallow gardens, courtyards, and alleys between buildings
    const blockSize = w >= 512 ? 24 : w >= 256 ? 16 : 0;
    if (blockSize > 0) {
      for (let by = 0; by < h; by += blockSize) {
        const yEnd = Math.min(h, by + blockSize);
        for (let bx = 0; bx < w; bx += blockSize) {
          const xEnd = Math.min(w, bx + blockSize);
          let artHits = 0, candHits = 0, valid = 0;
          for (let y = by; y < yEnd; y++) {
            const row = y * w;
            for (let x = bx; x < xEnd; x++) {
              const idx = row + x;
              if (isWater[idx] || isSnow[idx] || cloudMask[idx]) continue;
              valid++;
              if (artMask[idx]) artHits++;
              if (isCandidate[idx]) candHits++;
            }
          }
          const artShare = valid > 0 ? artHits / valid : 0;
          const candShare = valid > 0 ? candHits / valid : 0;
          if (artShare >= 0.24 || (artShare >= 0.11 && candShare >= 0.56)) {
            for (let y = by; y < yEnd; y++) {
              const row = y * w;
              for (let x = bx; x < xEnd; x++) {
                const idx = row + x;
                if (isWater[idx] || isSnow[idx] || cloudMask[idx]) continue;
                if (slopeDeg && slopeDeg[idx] > 22 && exg[idx] < 15) continue;
                if (!osmArtificial[idx] && exg[idx] > 38 && lum[idx] < 80) continue;
                artMask[idx] = 1;
              }
            }
          }
        }
      }
    }

    // Resolution-scaled close & dilate to cover road verges & eaves
    const closePasses = Math.max(1, Math.round(resScale * 0.75));
    for (let p = 0; p < closePasses; p++) {
      dilate1(artMask, tmp, w, h);
      artMask.set(tmp);
    }
    for (let p = 0; p < closePasses; p++) {
      erode1(artMask, tmp, w, h);
      artMask.set(tmp);
    }
    const dilatePasses = Math.max(1, Math.round(resScale * 0.85));
    for (let p = 0; p < dilatePasses; p++) {
      dilate1(artMask, tmp, w, h);
      for (let i = 0; i < total; i++) {
        if (tmp[i] && !isWater[i] && !isSnow[i] && !cloudMask[i]) artMask[i] = 1;
      }
    }
  } else {
    artMask.set(osmArtificial);
  }

  // 7. Farmland detection (OSM agricultural + region segmentation over candidates)
  const agriMask = new Uint8Array(total);
  if (farmlandEnabled) {
    if (farmlandStrength > 0.01) {
      const blocked = new Uint8Array(total);
      for (let i = 0; i < total; i++) {
        if (isWater[i] || isSnow[i] || cloudMask[i] || artMask[i]) blocked[i] = 1;
      }
      const heurAgri = detectFarmlandRegions(
        data, lum, sat, exg, axisEdge, slopeDeg, blocked, isCandidate,
        w, h, tileSizeM, farmlandStrength, tileMedLum, tileMedTex,
      );
      const tmpA = new Uint8Array(total);
      dilate1(heurAgri, tmpA, w, h);
      erode1(tmpA, agriMask, w, h);
    }

    for (let i = 0; i < total; i++) {
      if (osmAgricultural[i]) agriMask[i] = 1;
    }

    const agDil = new Uint8Array(total);
    dilate1(agriMask, agDil, w, h);
    for (let i = 0; i < total; i++) {
      if (agDil[i] && !isWater[i] && !isSnow[i] && !cloudMask[i] && !artMask[i]) {
        if (!slopeDeg || slopeDeg[i] <= 25 || osmAgricultural[i]) agriMask[i] = 1;
      }
    }
  }

  // 8. Cloud shadow detection
  const shadowMask = new Uint8Array(total);
  if (cloudCoreCount > 0 && cloudStrength > 0.01) {
    let lumSum = 0, lumCnt = 0;
    for (let i = 0; i < total; i++) {
      if (!cloudMask[i] && !artMask[i] && !isWater[i] && !isSnow[i]) {
        lumSum += lum[i];
        lumCnt++;
      }
    }
    const refLum = lumCnt > 16 ? lumSum / lumCnt : tileMedLum;
    const shadowLumMax = refLum * lerp(0.48, 0.72, cloudStrength);
    const maxShadowDist = Math.max(10, Math.round(Math.max(w, h) * 0.30));
    const distToCloud = computeDistanceField(cloudMask, w, h, maxShadowDist);

    const shRaw = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (cloudMask[i] || artMask[i] || waterMask[i] || isSnow[i]) continue;
      if (distToCloud[i] <= 0 || distToCloud[i] > maxShadowDist) continue;
      const o = i * 4;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      const greenExcess = g - 0.5 * (r + b);
      if (lum[i] <= shadowLumMax && b >= r - 6 && sat[i] <= 0.42 && greenExcess < 12) {
        shRaw[i] = 1;
      }
    }
    despeckle(shRaw, shadowMask, w, h, 2);
    const shDil = new Uint8Array(total);
    dilate1(shadowMask, shDil, w, h);
    for (let i = 0; i < total; i++) {
      if (shDil[i] && !cloudMask[i] && !artMask[i] && !waterMask[i] && !isSnow[i]) {
        shadowMask[i] = 1;
      }
    }
  }

  // 9. Combine final 5-class mask + OSM vs heuristic counts
  const mask = new Uint8Array(total);
  let artCount = 0, agriCount = 0, cldCount = 0, shdCount = 0;
  let osmMaskPixels = 0, heuristicMaskPixels = 0;

  for (let i = 0; i < total; i++) {
    let cls = MASK_NATURAL;
    if (cloudMask[i]) { cls = MASK_CLOUD; cldCount++; }
    else if (artMask[i]) { cls = MASK_ARTIFICIAL; artCount++; }
    else if (agriMask[i]) { cls = MASK_AGRICULTURAL; agriCount++; }
    else if (shadowMask[i]) { cls = MASK_CLOUD_SHADOW; shdCount++; }
    mask[i] = cls;

    if (cls !== MASK_NATURAL) {
      if (osmOriginMask[i]) osmMaskPixels++;
      else heuristicMaskPixels++;
    }
  }

  const maskedTotal = artCount + agriCount + cldCount + shdCount;
  const maskedRatio = maskedTotal / Math.max(1, total);

  if (maskedTotal === 0) {
    return {
      image: { width: w, height: h, data: new Uint8ClampedArray(data) },
      mask,
      stats: {
        totalPixels: total,
        artificialPixels: 0,
        agriculturalPixels: 0,
        cloudPixels: 0,
        shadowPixels: 0,
        osmMaskPixels: 0,
        heuristicMaskPixels: 0,
        maskedRatio: 0,
        biome: hasDem && avgElev >= treeLineM * 0.96 ? 'snow' : avgSlopeDeg >= 22 ? 'rock' : 'grass',
        naturalMedianLum: tileMedLum,
        fillMeanLum: tileMedLum,
      },
    };
  }

  // 10. Estimate natural statistics & median luminance ONLY from confident natural pixels
  let sumR = 0, sumG = 0, sumB = 0, sumSat = 0, sumLum = 0;
  let natCount = 0;
  const sourceSeed = new Uint8Array(total);
  const satNatLum = new Float64Array(satW * (h + 1));
  const satNatCnt = new Float64Array(satW * (h + 1));
  const natLumSamples = new Float32Array(Math.ceil(total / Math.max(1, Math.floor(total / 4096))));
  const natStep = Math.max(1, Math.floor(total / 4096));
  let natSampleCount = 0;

  for (let i = 0; i < total; i++) {
    if (mask[i] === MASK_NATURAL && !isWater[i] && !isSnow[i] && exg[i] > 8 && lum[i] < 175) {
      const o = i * 4;
      sumR += data[o]; sumG += data[o + 1]; sumB += data[o + 2];
      sumSat += sat[i]; sumLum += lum[i];
      natCount++;
      sourceSeed[i] = 1;
      if (i % natStep === 0 && natSampleCount < natLumSamples.length) {
        natLumSamples[natSampleCount++] = lum[i];
      }
    }
  }

  // Fallback for rocky/arid tiles with minimal green vegetation
  if (natCount < 16) {
    natSampleCount = 0;
    for (let i = 0; i < total; i++) {
      if (mask[i] === MASK_NATURAL && !isWater[i] && !isSnow[i]) {
        if (!sourceSeed[i]) {
          const o = i * 4;
          sumR += data[o]; sumG += data[o + 1]; sumB += data[o + 2];
          sumSat += sat[i]; sumLum += lum[i];
          natCount++;
          sourceSeed[i] = 1;
        }
        if (i % natStep === 0 && natSampleCount < natLumSamples.length) {
          natLumSamples[natSampleCount++] = lum[i];
        }
      }
    }
  }

  // Integral tables for fast ~64 px local surrounding natural-luminance queries
  for (let y = 0; y < h; y++) {
    let rowNL = 0, rowNC = 0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (sourceSeed[i]) {
        rowNL += lum[i];
        rowNC += 1;
      }
      satNatLum[(y + 1) * satW + (x + 1)] = satNatLum[y * satW + (x + 1)] + rowNL;
      satNatCnt[(y + 1) * satW + (x + 1)] = satNatCnt[y * satW + (x + 1)] + rowNC;
    }
  }

  const meanR = natCount > 0 ? sumR / natCount : 88;
  const meanG = natCount > 0 ? sumG / natCount : 110;
  const meanB = natCount > 0 ? sumB / natCount : 56;
  const meanSat = natCount > 0 ? sumSat / natCount : 0.30;
  const meanLum = natCount > 0 ? sumLum / natCount : 96;
  const natMedLum = natSampleCount > 0
    ? percentileFromSample(natLumSamples, natSampleCount, 0.5, meanLum)
    : Math.max(82, tileMedLum);

  const biome = chooseFallbackBiome(
    natCount, meanR, meanG, meanB, meanSat, meanLum,
    avgElev, avgSlopeDeg, hasDem, treeLineM, absLat,
  );

  // 11. Distance fields & mosaic brightness-matched rewilding fill
  const searchRadiusPx = 64;
  const localNatRad = Math.min(64, Math.max(16, Math.round(w * 0.22)));
  const localOrigRad = Math.min(28, Math.max(8, Math.round(w * 0.10)));

  const isMaskedBin = new Uint8Array(total);
  for (let i = 0; i < total; i++) if (mask[i] !== MASK_NATURAL) isMaskedBin[i] = 1;
  const distToMask = computeDistanceField(isMaskedBin, w, h, 4);

  const out = new Uint8ClampedArray(data);
  const fbmScale = w >= 512 ? 0.012 : w >= 256 ? 0.024 : 0.05;
  let fillLumSum = 0;
  let fillLumCnt = 0;

  const pickTone = (palette: ReadonlyArray<readonly [number, number, number]>, t: number): readonly [number, number, number] => {
    const pos = clamp(t, 0, 1) * (palette.length - 1);
    const i0 = Math.floor(pos);
    const i1 = Math.min(palette.length - 1, i0 + 1);
    const f = pos - i0;
    return [
      lerp(palette[i0][0], palette[i1][0], f),
      lerp(palette[i0][1], palette[i1][1], f),
      lerp(palette[i0][2], palette[i1][2], f),
    ];
  };

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const cls = mask[i];
      let alpha = 0;
      if (cls !== MASK_NATURAL) alpha = 1.0;
      else if (distToMask[i] <= 1.05 && !isWater[i] && !isSnow[i]) alpha = 0.45;
      else if (distToMask[i] <= 2.25 && !isWater[i] && !isSnow[i]) alpha = 0.18;
      if (alpha <= 0) continue;

      const o = i * 4;
      const wx = seedX + x;
      const wy = seedY + y;

      // Multi-scale organic mosaic: mixes forest (dark), scrub (mid), meadow (mid-light), and dry-grass/earth patches
      const macro = fbm2D(wx * fbmScale, wy * fbmScale, 3, tileSeed + 17);
      const mid = fbm2D(wx * fbmScale * 2.9, wy * fbmScale * 2.9, 2, tileSeed + 71);
      const dryNoise = fbm2D(wx * fbmScale * 1.9, wy * fbmScale * 1.9, 2, tileSeed + 193);
      const grain = (hash2D(wx, wy, tileSeed + 53) - 0.5) * 14;

      // Compute blurred surrounding natural luminance & blurred original luminance
      const nCnt = integralBoxSum(satNatCnt, satW, w, h, x, y, localNatRad);
      const localNatLum = nCnt >= 12 ? integralBoxSum(satNatLum, satW, w, h, x, y, localNatRad) / nCnt : natMedLum;
      const origBlurLum = integralBoxMean(satLum, satW, w, h, x, y, localOrigRad);

      // Avoid copying bright cloud whiteness or dark shadow blackness into targetLum
      let targetLum = localNatLum;
      if (cls === MASK_AGRICULTURAL || cls === MASK_ARTIFICIAL) {
        const saneOrig = clamp(origBlurLum, Math.max(68, natMedLum * 0.85), Math.min(148, Math.max(122, natMedLum * 1.35)));
        targetLum = nCnt >= 12 ? lerp(localNatLum, saneOrig, 0.42) : saneOrig;
      } else if (cls === MASK_CLOUD_SHADOW) {
        targetLum = Math.max(localNatLum, natMedLum);
      }

      // Never crush fill darker than natural median unless surroundings are genuinely dense dark forest
      const isDarkForestHood = nCnt >= 24 && localNatLum < Math.min(72, natMedLum * 0.88);
      const minAllowedLum = isDarkForestHood ? Math.max(52, localNatLum * 0.92) : Math.max(68, natMedLum * 0.92);
      targetLum = clamp(targetLum, minAllowedLum, 146);

      // Build organic biome mosaic base
      let fillR = 0, fillG = 0, fillB = 0;
      if (biome === 'grass') {
        const forestW = clamp((0.36 - macro) * 3.8, 0, 1);
        const dryW = clamp((dryNoise - 0.62) * 3.0, 0, 0.82);
        const scrubW = clamp(1 - Math.abs(macro - 0.46) * 4.5, 0, 1);

        const fC = pickTone(FOREST_TONES, mid);
        const sC = pickTone(SCRUB_TONES, mid);
        const mC = pickTone(MEADOW_TONES, macro * 0.55 + mid * 0.45);
        const dC = pickTone(DRY_EARTH_TONES, mid);

        // Start from bright/mid meadow, blend in scrub, forest patches, and dry-grass/earth accents
        fillR = lerp(mC[0], sC[0], scrubW * 0.55);
        fillG = lerp(mC[1], sC[1], scrubW * 0.55);
        fillB = lerp(mC[2], sC[2], scrubW * 0.55);

        fillR = lerp(fillR, fC[0], forestW * 0.72);
        fillG = lerp(fillG, fC[1], forestW * 0.72);
        fillB = lerp(fillB, fC[2], forestW * 0.72);

        fillR = lerp(fillR, dC[0], dryW * 0.68);
        fillG = lerp(fillG, dC[1], dryW * 0.68);
        fillB = lerp(fillB, dC[2], dryW * 0.68);
      } else {
        const [pr0, pg0, pb0] = sampleGroundBiomePixel(biome, x, y, Math.max(w, h), seedX * 0.5, seedY * 0.5);
        fillR = pr0;
        fillG = pg0;
        fillB = pb0;
      }

      // Scale mosaic color smoothly to match local surrounding brightness (eliminates dark spots!)
      const curLum = Math.max(18, rgbLum(fillR, fillG, fillB));
      const gain = clamp(targetLum / curLum, 0.65, 1.75);
      fillR = clamp(fillR * gain + grain, 0, 255);
      fillG = clamp(fillG * gain + grain * 1.05, 0, 255);
      fillB = clamp(fillB * gain + grain * 0.75, 0, 255);

      // Keep subtle hue harmony toward natural tile mean when surroundings are lush
      if (natCount >= 24 && biome === 'grass') {
        const tintGain = clamp(targetLum / Math.max(20, meanLum), 0.7, 1.6);
        const harmR = clamp(meanR * tintGain, 0, 255);
        const harmG = clamp(meanG * tintGain, 0, 255);
        const harmB = clamp(meanB * tintGain, 0, 255);
        fillR = lerp(fillR, harmR, 0.16);
        fillG = lerp(fillG, harmG, 0.16);
        fillB = lerp(fillB, harmB, 0.16);
      }

      // For cloud shadow, brighten original texture toward target median so ground detail survives cleanly
      if (cls === MASK_CLOUD_SHADOW) {
        const liftGain = clamp(targetLum / Math.max(12, lum[i]), 1.0, 3.2);
        const liftR = clamp(data[o] * liftGain * 1.04, 0, 255);
        const liftG = clamp(data[o + 1] * liftGain * 1.02, 0, 255);
        const liftB = clamp(data[o + 2] * liftGain * 0.90, 0, 255);
        fillR = lerp(fillR, liftR, 0.55);
        fillG = lerp(fillG, liftG, 0.55);
        fillB = lerp(fillB, liftB, 0.55);
      }

      // Suppress unused searchRadiusPx warning while documenting radius intent
      void searchRadiusPx;

      const rr = clamp(Math.round(lerp(data[o], fillR, alpha)), 0, 255);
      const gg = clamp(Math.round(lerp(data[o + 1], fillG, alpha)), 0, 255);
      const bb = clamp(Math.round(lerp(data[o + 2], fillB, alpha)), 0, 255);
      out[o] = rr;
      out[o + 1] = gg;
      out[o + 2] = bb;
      out[o + 3] = 255;

      if (cls !== MASK_NATURAL) {
        fillLumSum += rgbLum(rr, gg, bb);
        fillLumCnt++;
      }
    }
  }

  return {
    image: { width: w, height: h, data: out },
    mask,
    stats: {
      totalPixels: total,
      artificialPixels: artCount,
      agriculturalPixels: agriCount,
      cloudPixels: cldCount,
      shadowPixels: shdCount,
      osmMaskPixels,
      heuristicMaskPixels,
      maskedRatio,
      biome,
      naturalMedianLum: natMedLum,
      fillMeanLum: fillLumCnt > 0 ? fillLumSum / fillLumCnt : natMedLum,
    },
  };
}
