/**
 * Pure pixel-buffer PSX satellite tile stylizer:
 * 1. Nearest-neighbor downscale to 128-256 px
 * 2. Desaturate toward muted earthy tones
 * 3. Ordered Bayer 4x4 dithering + quantization to limited palette
 * ZERO Three.js imports (fully unit-testable in Node).
 */

import { clamp, lerp } from '../core/math';
import { ditherBufferToPalette } from '../style/dither';
import type { RGB } from '../style/palettes';
import type { RgbaImage } from './types';

export interface SatNeighbors {
  north?: RgbaImage;
  south?: RgbaImage;
  west?: RgbaImage;
  east?: RgbaImage;
}

function sampleStylizedRgb(
  src: RgbaImage,
  outX: number,
  outY: number,
  outSize: number,
  desaturate: number,
): [number, number, number] {
  const sx = Math.min(src.width - 1, Math.floor((outX * src.width) / outSize));
  const sy = Math.min(src.height - 1, Math.floor((outY * src.height) / outSize));
  const si = (sy * src.width + sx) * 4;

  let r = src.data[si];
  let g = src.data[si + 1];
  let b = src.data[si + 2];

  const lum = r * 0.299 + g * 0.587 + b * 0.114;
  r = lerp(r, lum * 1.04, desaturate);
  g = lerp(g, lum * 0.99, desaturate);
  b = lerp(b, lum * 0.88, desaturate);

  r = clamp((r - 115) * 1.08 + 108, 0, 255);
  g = clamp((g - 115) * 1.06 + 106, 0, 255);
  b = clamp((b - 115) * 1.04 + 100, 0, 255);

  return [r, g, b];
}

export function stylizeSatelliteBuffer(
  src: RgbaImage,
  outSize: number,
  palette: ReadonlyArray<RGB>,
  ditherStrength: number,
  desaturate: number,
  neighbors?: SatNeighbors,
): RgbaImage {
  const size = Math.max(16, Math.round(outSize));
  const out = new Uint8ClampedArray(size * size * 4);
  const scaleX = src.width / size;
  const scaleY = src.height / size;

  for (let y = 0; y < size; y++) {
    const sy = Math.min(src.height - 1, Math.floor(y * scaleY));
    for (let x = 0; x < size; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x * scaleX));
      const si = (sy * src.width + sx) * 4;
      const di = (y * size + x) * 4;

      let r = src.data[si];
      let g = src.data[si + 1];
      let b = src.data[si + 2];

      // Push toward muted earthy desaturated tone with slight warm shadow tint
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      r = lerp(r, lum * 1.04, desaturate);
      g = lerp(g, lum * 0.99, desaturate);
      b = lerp(b, lum * 0.88, desaturate);

      // Gentle contrast grit
      r = clamp((r - 115) * 1.08 + 108, 0, 255);
      g = clamp((g - 115) * 1.06 + 106, 0, 255);
      b = clamp((b - 115) * 1.04 + 100, 0, 255);

      out[di] = r;
      out[di + 1] = g;
      out[di + 2] = b;
      out[di + 3] = 255;
    }
  }

  // Feather outermost 2 pixels along each border with adjacent tile edges before Bayer dithering
  if (neighbors) {
    const weights = [0.5, 0.2];
    const blendPixel = (di: number, nr: number, ng: number, nb: number, w: number) => {
      out[di] = Math.round(lerp(out[di], nr, w));
      out[di + 1] = Math.round(lerp(out[di + 1], ng, w));
      out[di + 2] = Math.round(lerp(out[di + 2], nb, w));
    };

    if (neighbors.west) {
      for (let y = 0; y < size; y++) {
        const [nr, ng, nb] = sampleStylizedRgb(neighbors.west, size - 1, y, size, desaturate);
        for (let d = 0; d < weights.length; d++) {
          blendPixel((y * size + d) * 4, nr, ng, nb, weights[d]);
        }
      }
    }
    if (neighbors.east) {
      for (let y = 0; y < size; y++) {
        const [nr, ng, nb] = sampleStylizedRgb(neighbors.east, 0, y, size, desaturate);
        for (let d = 0; d < weights.length; d++) {
          blendPixel((y * size + (size - 1 - d)) * 4, nr, ng, nb, weights[d]);
        }
      }
    }
    if (neighbors.north) {
      for (let x = 0; x < size; x++) {
        const [nr, ng, nb] = sampleStylizedRgb(neighbors.north, x, size - 1, size, desaturate);
        for (let d = 0; d < weights.length; d++) {
          blendPixel((d * size + x) * 4, nr, ng, nb, weights[d]);
        }
      }
    }
    if (neighbors.south) {
      for (let x = 0; x < size; x++) {
        const [nr, ng, nb] = sampleStylizedRgb(neighbors.south, x, 0, size, desaturate);
        for (let d = 0; d < weights.length; d++) {
          blendPixel(((size - 1 - d) * size + x) * 4, nr, ng, nb, weights[d]);
        }
      }
    }
  }

  ditherBufferToPalette(out, size, size, palette, ditherStrength, 42);
  return { width: size, height: size, data: out };
}
