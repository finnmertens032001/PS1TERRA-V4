/**
 * Web Worker running pure pixel + OSM naturalization, satellite PSX stylization,
 * and ForestField computation off the main thread.
 * Uses transferable ArrayBuffers so tiles stay fast with minimal copying.
 */

import type { RGB } from '../style/palettes';
import { computeForestField, type ForestField, type ForestFieldOptions } from '../world/forestField';
import { naturalizeSatelliteBuffer, type NaturalizeOptions, type NaturalizeResult } from './naturalize';
import { stylizeSatelliteBuffer, type SatNeighbors } from './satStyle';
import type { RgbaImage } from './types';

export type NaturalizeWorkerRequest =
  | {
      id: number;
      type: 'ping';
    }
  | {
      id: number;
      type: 'naturalize';
      image: RgbaImage;
      opts: NaturalizeOptions;
    }
  | {
      id: number;
      type: 'stylize';
      image: RgbaImage;
      outSize: number;
      palette: ReadonlyArray<RGB>;
      ditherStrength: number;
      desaturate: number;
      neighbors?: SatNeighbors;
    }
  | {
      id: number;
      type: 'forest';
      opts: ForestFieldOptions;
    };

export type NaturalizeWorkerResponse =
  | {
      id: number;
      type: 'pong';
    }
  | {
      id: number;
      type: 'naturalize';
      result?: NaturalizeResult;
      error?: string;
    }
  | {
      id: number;
      type: 'stylize';
      result?: RgbaImage;
      error?: string;
    }
  | {
      id: number;
      type: 'forest';
      result?: ForestField;
      error?: string;
    };

const ctx = self as unknown as {
  onmessage: ((ev: MessageEvent<NaturalizeWorkerRequest>) => void) | null;
  postMessage: (msg: NaturalizeWorkerResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = (ev: MessageEvent<NaturalizeWorkerRequest>) => {
  const req = ev.data;
  if (req.type === 'ping') {
    ctx.postMessage({ id: req.id, type: 'pong' });
    return;
  }

  try {
    if (req.type === 'naturalize') {
      const result = naturalizeSatelliteBuffer(req.image, req.opts);
      ctx.postMessage(
        { id: req.id, type: 'naturalize', result },
        [result.image.data.buffer, result.mask.buffer],
      );
      return;
    }

    if (req.type === 'stylize') {
      const result = stylizeSatelliteBuffer(
        req.image,
        req.outSize,
        req.palette,
        req.ditherStrength,
        req.desaturate,
        req.neighbors,
      );
      ctx.postMessage(
        { id: req.id, type: 'stylize', result },
        [result.data.buffer],
      );
      return;
    }

    if (req.type === 'forest') {
      const result = computeForestField(req.opts);
      ctx.postMessage(
        { id: req.id, type: 'forest', result },
        [
          result.density.buffer,
          result.species.buffer,
          result.heightScale.buffer,
          result.shrubDensity.buffer,
        ],
      );
      return;
    }
  } catch (err) {
    ctx.postMessage({
      id: req.id,
      type: req.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
