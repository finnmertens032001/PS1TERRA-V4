import { describe, expect, it } from 'vitest';
import { selectLodWithHysteresis } from '../terrain/lod';
import { QualityGuard } from '../core/quality';
import { buildChunkGeometry } from '../terrain/meshBuilder';
import { HeightSampler } from '../terrain/heightSampler';
import { stylizeSatelliteBuffer } from '../data/satStyle';
import { EARTHY_TERRAIN_PALETTE } from '../style/palettes';
import type { DemTile, RgbaImage } from '../data/types';

function makeDem(x: number, y: number, size: number, fn: (gx: number, gy: number) => number): DemTile {
  const heights = new Float32Array(size * size);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      heights[py * size + px] = fn(x * size + px, y * size + py);
    }
  }
  return {
    key: `13/${x}/${y}`,
    x,
    y,
    z: 13,
    width: size,
    height: size,
    heights,
  };
}

describe('LOD hysteresis', () => {
  it('holds current LOD inside hysteresis deadband', () => {
    expect(selectLodWithHysteresis(2900, 0, 2800, 5800, 350)).toBe(0);
    expect(selectLodWithHysteresis(3200, 0, 2800, 5800, 350)).toBe(1);
    expect(selectLodWithHysteresis(2600, 1, 2800, 5800, 350)).toBe(1);
    expect(selectLodWithHysteresis(2300, 1, 2800, 5800, 350)).toBe(0);
  });
});

describe('QualityGuard automatic fallback', () => {
  it('lowers draw distance before internal resolution after cheaper effects shed', () => {
    const guard = new QualityGuard(2, 45, 3, 'OFF', 0);
    // Step 1 sheds lifeEnabled; subsequent steps shed drawRadius then resScale
    const step = () => {
      for (let i = 0; i < 120; i++) {
        const r = guard.sample(0.035, true); // ~28.5 FPS
        if (r) return r;
      }
      return null;
    };
    const lifeDropped = step();
    expect(lifeDropped?.lifeEnabled).toBe(false);

    const dropped = step();
    expect(dropped).not.toBeNull();
    expect(dropped!.drawRadius).toBe(1);
    expect(dropped!.resScale).toBe(1.0);

    const resDropped = step();
    expect(resDropped).not.toBeNull();
    expect(resDropped!.resScale).toBeLessThan(1.0);
  });
});

describe('chunk border continuity & LOD stitching', () => {
  it('produces identical heights and normals across shared edges at the same LOD', () => {
    const demW = makeDem(10, 20, 32, (gx, gy) => 500 + Math.sin(gx * 0.17) * 45 + Math.cos(gy * 0.23) * 30);
    const demE = makeDem(11, 20, 32, (gx, gy) => 500 + Math.sin(gx * 0.17) * 45 + Math.cos(gy * 0.23) * 30);
    const sizeM = 1024;
    const seg = 32;

    const lookupW = (dx: number, dy: number) => (dx === 1 && dy === 0 ? demE : undefined);
    const lookupE = (dx: number, dy: number) => (dx === -1 && dy === 0 ? demW : undefined);

    const chunkW = buildChunkGeometry('13/10/20', 0, 0, sizeM, seg, demW, 4, 1.0, 500, undefined, {
      getNeighborDem: lookupW,
    });
    const chunkE = buildChunkGeometry('13/11/20', sizeM, 0, sizeM, seg, demE, 4, 1.0, 500, undefined, {
      getNeighborDem: lookupE,
    });

    const stride = seg + 1;
    const normW = chunkW.geometry.getAttribute('normal');
    const normE = chunkE.geometry.getAttribute('normal');

    for (let iz = 0; iz <= seg; iz++) {
      const idxW = iz * stride + seg; // East edge of W
      const idxE = iz * stride + 0;   // West edge of E
      expect(chunkW.grid.heights[idxW]).toBeCloseTo(chunkE.grid.heights[idxE], 6);
      expect(normW.getX(idxW)).toBeCloseTo(normE.getX(idxE), 5);
      expect(normW.getY(idxW)).toBeCloseTo(normE.getY(idxE), 5);
      expect(normW.getZ(idxW)).toBeCloseTo(normE.getZ(idxE), 5);
    }
  });

  it('stitches differing LOD edges so fine chunk matches coarse neighbor along the entire border', () => {
    // Non-linear heightfield where un-stitched intermediate vertices would bow away from coarse segments
    const demN = makeDem(10, 20, 64, (gx, gy) => 300 + Math.sin(gx * 0.25) * 60 + Math.cos(gy * 0.21) * 40);
    const demS = makeDem(10, 21, 64, (gx, gy) => 300 + Math.sin(gx * 0.25) * 60 + Math.cos(gy * 0.21) * 40);
    const sizeM = 1024;
    const fineSeg = 64;
    const coarseSeg = 16;

    const lookupN = (dx: number, dy: number) => (dx === 0 && dy === 1 ? demS : undefined);
    const lookupS = (dx: number, dy: number) => (dx === 0 && dy === -1 ? demN : undefined);

    const fineNorth = buildChunkGeometry('13/10/20', 0, 0, sizeM, fineSeg, demN, 4, 1.0, 300, undefined, {
      getNeighborDem: lookupN,
      edgeSegments: { south: coarseSeg },
    });
    const coarseSouth = buildChunkGeometry('13/10/21', 0, sizeM, sizeM, coarseSeg, demS, 4, 1.0, 300, undefined, {
      getNeighborDem: lookupS,
      edgeSegments: { north: fineSeg },
    });

    const samplerFine = new HeightSampler();
    samplerFine.register(fineNorth.grid);
    const samplerCoarse = new HeightSampler();
    samplerCoarse.register(coarseSouth.grid);

    // Every vertex along the fine chunk's south edge (including non-multiple-of-4 vertices)
    // must match the coarse chunk's north edge height at the same world X
    for (let ix = 0; ix <= fineSeg; ix++) {
      const wx = (ix / fineSeg) * sizeM;
      const hFineMesh = fineNorth.grid.heights[fineSeg * (fineSeg + 1) + ix];
      const hFineSampler = samplerFine.heightAt(wx, sizeM);
      const hCoarseSampler = samplerCoarse.heightAt(wx, sizeM);
      expect(hFineSampler).not.toBeNull();
      expect(hCoarseSampler).not.toBeNull();
      expect(hFineMesh).toBeCloseTo(hCoarseSampler!, 4);
      expect(hFineSampler!).toBeCloseTo(hCoarseSampler!, 4);
    }
  });

  it('blends satellite border pixels with neighbor tiles while keeping interior intact', () => {
    const makeImg = (r: number, g: number, b: number): RgbaImage => {
      const size = 16;
      const data = new Uint8ClampedArray(size * size * 4);
      for (let i = 0; i < size * size; i++) {
        data[i * 4] = r;
        data[i * 4 + 1] = g;
        data[i * 4 + 2] = b;
        data[i * 4 + 3] = 255;
      }
      return { width: size, height: size, data };
    };

    const dark = makeImg(30, 40, 25);
    const bright = makeImg(200, 190, 150);

    const noNeighbor = stylizeSatelliteBuffer(dark, 16, EARTHY_TERRAIN_PALETTE, 0, 0.14);
    const withEast = stylizeSatelliteBuffer(dark, 16, EARTHY_TERRAIN_PALETTE, 0, 0.14, { east: bright });
    const eastWithWest = stylizeSatelliteBuffer(bright, 16, EARTHY_TERRAIN_PALETTE, 0, 0.14, { west: dark });

    // Interior pixel unchanged
    const midIdx = (8 * 16 + 8) * 4;
    expect(withEast.data[midIdx]).toBe(noNeighbor.data[midIdx]);

    // Touching border pixels (east edge of dark vs west edge of bright) converge to the same quantized color
    const darkEdgeIdx = (8 * 16 + 15) * 4;
    const brightEdgeIdx = (8 * 16 + 0) * 4;
    expect(withEast.data[darkEdgeIdx]).toBe(eastWithWest.data[brightEdgeIdx]);
    expect(withEast.data[darkEdgeIdx + 1]).toBe(eastWithWest.data[brightEdgeIdx + 1]);
    expect(withEast.data[darkEdgeIdx + 2]).toBe(eastWithWest.data[brightEdgeIdx + 2]);
  });
});
