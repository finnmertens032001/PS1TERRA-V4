import { describe, expect, it } from 'vitest';
import {
  MASK_AGRICULTURAL,
  MASK_ARTIFICIAL,
  MASK_CLOUD,
  MASK_CLOUD_SHADOW,
  MASK_NATURAL,
  naturalizeSatelliteBuffer,
} from '../data/naturalize';
import { parseOverpassJson } from '../data/overpass';
import { stitchTileGrid } from '../data/imagery';
import { tileToLatLon } from '../core/geo';
import { hash2D } from '../core/noise';
import type { DemTile, OsmChunkData, RgbaImage } from '../data/types';

function makeGreenTile(size: number): RgbaImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const n = (hash2D(x, y, 101) - 0.5) * 14;
      data[i] = Math.round(52 + n);
      data[i + 1] = Math.round(92 + n);
      data[i + 2] = Math.round(42 + n * 0.7);
      data[i + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

function makeFlatDem(x: number, y: number, elevM: number): DemTile {
  const size = 16;
  const heights = new Float32Array(size * size);
  heights.fill(elevM);
  return { key: `13/${x}/${y}`, x, y, z: 13, width: size, height: size, heights };
}

describe('naturalizeSatelliteBuffer', () => {
  it('detects and removes a gray building rectangle and a white cloud blob on green ground', () => {
    const size = 64;
    const img = makeGreenTile(size);

    // Gray rectangle (building / concrete roof) at [8..22, 10..24]
    for (let y = 10; y <= 24; y++) {
      for (let x = 8; x <= 22; x++) {
        const i = (y * size + x) * 4;
        img.data[i] = 132;
        img.data[i + 1] = 132;
        img.data[i + 2] = 132;
      }
    }

    // Smooth white blob (cloud) centered at (44, 40), radius 9
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x - 44, y - 40);
        if (d <= 9) {
          const i = (y * size + x) * 4;
          img.data[i] = 246;
          img.data[i + 1] = 246;
          img.data[i + 2] = 246;
        }
      }
    }

    const res = naturalizeSatelliteBuffer(img, {
      tile: { z: 13, x: 4665, y: 2900 },
      dem: makeFlatDem(4665, 2900, 650),
      cloudStrength: 0.75,
      urbanStrength: 0.7,
    });

    // Center of gray rectangle must be MASK_ARTIFICIAL
    expect(res.mask[17 * size + 15]).toBe(MASK_ARTIFICIAL);
    // Center of white blob must be MASK_CLOUD
    expect(res.mask[40 * size + 44]).toBe(MASK_CLOUD);
    expect(res.stats.artificialPixels).toBeGreaterThan(150);
    expect(res.stats.cloudPixels).toBeGreaterThan(150);

    // No gray or white pixels left in the entire output image
    let badGrayOrWhite = 0;
    for (let i = 0; i < size * size; i++) {
      const o = i * 4;
      const r = res.image.data[o];
      const g = res.image.data[o + 1];
      const b = res.image.data[o + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = (maxC - minC) / Math.max(1, maxC);
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      if (lum > 180 || (sat < 0.08 && lum > 105)) {
        badGrayOrWhite++;
      }
    }
    expect(badGrayOrWhite).toBe(0);
  });

  it('leaves a natural green tile with a snow patch unchanged (high-altitude DEM)', () => {
    const size = 64;
    const img = makeGreenTile(size);

    // Snow patch at alpine elevation
    for (let y = 20; y <= 38; y++) {
      for (let x = 22; x <= 42; x++) {
        if (Math.hypot(x - 32, y - 29) <= 9) {
          const i = (y * size + x) * 4;
          img.data[i] = 228;
          img.data[i + 1] = 232;
          img.data[i + 2] = 238;
        }
      }
    }

    const res = naturalizeSatelliteBuffer(img, {
      tile: { z: 13, x: 4665, y: 2900 },
      dem: makeFlatDem(4665, 2900, 2250),
      treeLineM: 1800,
    });

    expect(res.stats.cloudPixels).toBe(0);
    expect(res.stats.artificialPixels).toBe(0);
    expect(res.stats.shadowPixels).toBe(0);
    expect(res.mask[29 * size + 32]).toBe(MASK_NATURAL);
    expect(Array.from(res.image.data)).toEqual(Array.from(img.data));
  });

  it('protects cool textured snow patch even without DEM', () => {
    const size = 64;
    const img = makeGreenTile(size);

    for (let y = 20; y <= 38; y++) {
      for (let x = 22; x <= 42; x++) {
        if (Math.hypot(x - 32, y - 29) <= 9) {
          const i = (y * size + x) * 4;
          const jitter = (hash2D(x, y, 777) - 0.5) * 44;
          img.data[i] = Math.min(255, Math.max(165, Math.round(212 + jitter)));
          img.data[i + 1] = Math.min(255, Math.max(170, Math.round(218 + jitter)));
          img.data[i + 2] = Math.min(255, Math.max(180, Math.round(228 + jitter)));
        }
      }
    }

    const res = naturalizeSatelliteBuffer(img, {
      cloudStrength: 0.75,
      urbanStrength: 0.7,
    });

    expect(res.stats.cloudPixels).toBe(0);
    expect(res.stats.artificialPixels).toBe(0);
    expect(res.mask[29 * size + 32]).toBe(MASK_NATURAL);
  });

  it('detects dark bluish cloud shadow next to a white cloud', () => {
    const size = 64;
    const img = makeGreenTile(size);

    // Cloud at (24, 24)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (Math.hypot(x - 24, y - 24) <= 7) {
          const i = (y * size + x) * 4;
          img.data[i] = 245;
          img.data[i + 1] = 245;
          img.data[i + 2] = 245;
        } else if (Math.hypot(x - 36, y - 34) <= 6) {
          // Dark bluish shadow offset from cloud
          const i = (y * size + x) * 4;
          img.data[i] = 22;
          img.data[i + 1] = 28;
          img.data[i + 2] = 36;
        }
      }
    }

    const res = naturalizeSatelliteBuffer(img, { cloudStrength: 0.8 });
    expect(res.mask[24 * size + 24]).toBe(MASK_CLOUD);
    expect(res.mask[34 * size + 36]).toBe(MASK_CLOUD_SHADOW);
    expect(res.stats.shadowPixels).toBeGreaterThan(20);
  });

  it('rasterizes OSM buildings, roads, and artificial landuse areas into the mask', () => {
    const tile = { z: 13, x: 4665, y: 2900 };
    const size = 64;
    const img = makeGreenTile(size);
    const pt = (u: number, v: number) => tileToLatLon(tile.x + u, tile.y + v, tile.z);

    const osm: OsmChunkData = {
      key: `13/${tile.x}/${tile.y}`,
      water: [],
      buildings: [
        {
          id: 1,
          polygon: [pt(0.2, 0.2), pt(0.4, 0.2), pt(0.4, 0.4), pt(0.2, 0.4), pt(0.2, 0.2)],
        },
      ],
      roads: [
        {
          id: 2,
          kind: 'secondary',
          points: [pt(0.05, 0.75), pt(0.95, 0.75)],
        },
      ],
      areas: [
        {
          id: 3,
          kind: 'parking',
          polygon: [pt(0.6, 0.15), pt(0.85, 0.15), pt(0.85, 0.35), pt(0.6, 0.35), pt(0.6, 0.15)],
        },
      ],
    };

    const res = naturalizeSatelliteBuffer(img, { tile, osm });
    // Inside building polygon
    expect(res.mask[Math.floor(0.3 * size) * size + Math.floor(0.3 * size)]).toBe(MASK_ARTIFICIAL);
    // On road centerline
    expect(res.mask[Math.floor(0.75 * size) * size + Math.floor(0.5 * size)]).toBe(MASK_ARTIFICIAL);
    // Inside parking polygon
    expect(res.mask[Math.floor(0.25 * size) * size + Math.floor(0.72 * size)]).toBe(MASK_ARTIFICIAL);
  });

  it('falls back to varied procedural ground when a tile is mostly masked', () => {
    const size = 32;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      data[i * 4] = 244;
      data[i * 4 + 1] = 244;
      data[i * 4 + 2] = 244;
      data[i * 4 + 3] = 255;
    }

    const res = naturalizeSatelliteBuffer({ width: size, height: size, data }, {
      tile: { z: 13, x: 100, y: 200 },
      dem: makeFlatDem(100, 200, 450),
    });

    expect(res.stats.maskedRatio).toBeGreaterThan(0.95);
    // Output must be varied natural ground, not solid flat color or white
    const uniqueLums = new Set<number>();
    for (let i = 0; i < size * size; i++) {
      const o = i * 4;
      expect(res.image.data[o]).toBeLessThan(180);
      uniqueLums.add(res.image.data[o + 1]);
    }
    expect(uniqueLums.size).toBeGreaterThan(6);
  });

  it('removes a gray rectangular town patch surrounded by dark green forest', () => {
    const size = 128;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const n = (hash2D(x, y, 202) - 0.5) * 18;
        data[i] = Math.round(38 + n);
        data[i + 1] = Math.round(68 + n);
        data[i + 2] = Math.round(30 + n * 0.6);
        data[i + 3] = 255;
      }
    }

    // Rectangular town block with mixed gray concrete & terracotta roofs
    for (let y = 36; y <= 84; y++) {
      for (let x = 38; x <= 90; x++) {
        const i = (y * size + x) * 4;
        const checker = ((x >> 2) + (y >> 2)) & 1;
        if (checker === 0) {
          data[i] = 126; data[i + 1] = 124; data[i + 2] = 120;
        } else {
          data[i] = 152; data[i + 1] = 74; data[i + 2] = 54;
        }
      }
    }

    const res = naturalizeSatelliteBuffer({ width: size, height: size, data }, {
      tile: { z: 13, x: 4665, y: 2900 },
      dem: makeFlatDem(4665, 2900, 420),
      urbanStrength: 0.75,
    });

    expect(res.mask[60 * size + 64]).toBe(MASK_ARTIFICIAL);
    expect(res.stats.artificialPixels).toBeGreaterThan(1500);
    expect(res.stats.heuristicMaskPixels).toBeGreaterThan(1500);

    // Town center should now have natural green dominance (g > r)
    let greenTown = 0;
    let totalTown = 0;
    for (let y = 44; y <= 76; y++) {
      for (let x = 46; x <= 82; x++) {
        const o = (y * size + x) * 4;
        if (res.image.data[o + 1] > res.image.data[o]) greenTown++;
        totalTown++;
      }
    }
    expect(greenTown / totalTown).toBeGreaterThan(0.85);
  });

  it('detects and rewilds a patchwork of brown, tan, and bright-green rectangular fields', () => {
    const size = 128;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const n = (hash2D(x, y, 303) - 0.5) * 18;
        // Dark textured forest background
        data[i] = Math.round(36 + n);
        data[i + 1] = Math.round(64 + n);
        data[i + 2] = Math.round(28 + n * 0.6);
        data[i + 3] = 255;
      }
    }

    const paintField = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const i = (y * size + x) * 4;
          const jitter = (hash2D(x, y, 404) - 0.5) * 6;
          data[i] = Math.round(r + jitter);
          data[i + 1] = Math.round(g + jitter);
          data[i + 2] = Math.round(b + jitter);
        }
      }
    };

    // Plowed brown, harvested tan, and bright uniform crop-green rectangular fields
    paintField(16, 16, 52, 46, 118, 86, 54);   // brown plowed soil
    paintField(64, 16, 108, 48, 176, 152, 102); // tan wheat/stubble
    paintField(24, 62, 74, 102, 86, 162, 58);   // bright uniform crop green

    const res = naturalizeSatelliteBuffer({ width: size, height: size, data }, {
      tile: { z: 13, x: 4665, y: 2900 },
      dem: makeFlatDem(4665, 2900, 320),
      farmlandEnabled: true,
      farmlandStrength: 0.85,
    });

    // Centers of all three rectangular fields must be classified as MASK_AGRICULTURAL
    expect(res.mask[30 * size + 34]).toBe(MASK_AGRICULTURAL);
    expect(res.mask[32 * size + 86]).toBe(MASK_AGRICULTURAL);
    expect(res.mask[82 * size + 49]).toBe(MASK_AGRICULTURAL);
    expect(res.stats.agriculturalPixels).toBeGreaterThan(2500);

    // Output must no longer contain bright-crop green or tan/brown rectangular plateaus
    let tanOrBrightLeft = 0;
    for (let y = 18; y <= 44; y++) {
      for (let x = 66; x <= 106; x++) {
        const o = (y * size + x) * 4;
        if (res.image.data[o] > 130 && res.image.data[o + 1] > 120) tanOrBrightLeft++;
      }
    }
    expect(tanOrBrightLeft).toBe(0);

    let brightCropLeft = 0;
    for (let y = 66; y <= 98; y++) {
      for (let x = 28; x <= 70; x++) {
        const o = (y * size + x) * 4;
        if (res.image.data[o + 1] > 135) brightCropLeft++;
      }
    }
    expect(brightCropLeft).toBe(0);
  });

  it('preserves an organic irregular meadow, snow patch, lake, and bare rock face', () => {
    const size = 128;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const n = (hash2D(x, y, 505) - 0.5) * 18;
        data[i] = Math.round(38 + n);
        data[i + 1] = Math.round(66 + n);
        data[i + 2] = Math.round(30 + n * 0.6);
        data[i + 3] = 255;
      }
    }

    // Irregular organic meadow blob (noisy boundary)
    for (let y = 12; y <= 48; y++) {
      for (let x = 12; x <= 48; x++) {
        const ang = Math.atan2(y - 30, x - 30);
        const rad = 12 + Math.sin(ang * 3) * 4 + Math.cos(ang * 5) * 3;
        if (Math.hypot(x - 30, y - 30) <= rad) {
          const i = (y * size + x) * 4;
          const n = (hash2D(x, y, 506) - 0.5) * 26;
          data[i] = Math.round(78 + n);
          data[i + 1] = Math.round(104 + n);
          data[i + 2] = Math.round(48 + n * 0.7);
        }
      }
    }

    // Lake (blue water)
    for (let y = 70; y <= 104; y++) {
      for (let x = 18; x <= 56; x++) {
        if (Math.hypot(x - 37, y - 87) <= 13) {
          const i = (y * size + x) * 4;
          data[i] = 36; data[i + 1] = 62; data[i + 2] = 98;
        }
      }
    }

    // Cool textured alpine snow patch
    for (let y = 18; y <= 48; y++) {
      for (let x = 78; x <= 112; x++) {
        if (Math.hypot(x - 95, y - 33) <= 12) {
          const i = (y * size + x) * 4;
          const j = (hash2D(x, y, 507) - 0.5) * 42;
          data[i] = Math.max(165, Math.min(255, Math.round(212 + j)));
          data[i + 1] = Math.max(170, Math.min(255, Math.round(218 + j)));
          data[i + 2] = Math.max(180, Math.min(255, Math.round(228 + j)));
        }
      }
    }

    // Steep bare rock face on right-bottom quadrant via DEM slope > 28°
    const heights = new Float32Array(16 * 16).fill(1100);
    for (let dy = 8; dy < 16; dy++) {
      for (let dx = 8; dx < 16; dx++) {
        heights[dy * 16 + dx] = 1100 + (dx - 8) * 180;
      }
    }
    const dem: DemTile = { key: '13/4665/2900', x: 4665, y: 2900, z: 13, width: 16, height: 16, heights };
    for (let y = 72; y <= 112; y++) {
      for (let x = 76; x <= 114; x++) {
        const i = (y * size + x) * 4;
        const j = (hash2D(x, y, 508) - 0.5) * 20;
        data[i] = Math.round(118 + j);
        data[i + 1] = Math.round(116 + j);
        data[i + 2] = Math.round(114 + j);
      }
    }

    const res = naturalizeSatelliteBuffer({ width: size, height: size, data }, {
      tile: { z: 13, x: 4665, y: 2900 },
      dem,
      treeLineM: 1800,
      farmlandEnabled: true,
      farmlandStrength: 0.8,
    });

    expect(res.mask[30 * size + 30]).toBe(MASK_NATURAL); // meadow center
    expect(res.mask[87 * size + 37]).toBe(MASK_NATURAL); // lake center
    expect(res.mask[33 * size + 95]).toBe(MASK_NATURAL); // snow center
    expect(res.mask[92 * size + 98]).toBe(MASK_NATURAL); // steep rock center
  });

  it('keeps rewilded fill luminance close to surrounding natural median (no dark blobs)', () => {
    const size = 128;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const n = (hash2D(x, y, 606) - 0.5) * 18;
        // Mid-bright sunlit meadow & forest mix (lum ~98-115)
        data[i] = Math.round(92 + n);
        data[i + 1] = Math.round(118 + n);
        data[i + 2] = Math.round(62 + n * 0.7);
        data[i + 3] = 255;
      }
    }

    // Two bright rectangular crop fields (lum ~115-132)
    for (let y = 20; y <= 54; y++) {
      for (let x = 18; x <= 58; x++) {
        const i = (y * size + x) * 4;
        data[i] = 148; data[i + 1] = 124; data[i + 2] = 74;
      }
    }
    for (let y = 66; y <= 104; y++) {
      for (let x = 60; x <= 108; x++) {
        const i = (y * size + x) * 4;
        data[i] = 98; data[i + 1] = 146; data[i + 2] = 68;
      }
    }

    const res = naturalizeSatelliteBuffer({ width: size, height: size, data }, {
      tile: { z: 13, x: 4665, y: 2900 },
      dem: makeFlatDem(4665, 2900, 320),
      farmlandEnabled: true,
      farmlandStrength: 0.85,
    });

    const natMed = res.stats.naturalMedianLum ?? 100;
    const fillMean = res.stats.fillMeanLum ?? 0;
    expect(fillMean).toBeGreaterThanOrEqual(natMed * 0.80);
    expect(fillMean).toBeLessThanOrEqual(natMed * 1.28);

    // Check individual center pixels are not dark patches
    const sampleLum = (x: number, y: number) => {
      const o = (y * size + x) * 4;
      return res.image.data[o] * 0.299 + res.image.data[o + 1] * 0.587 + res.image.data[o + 2] * 0.114;
    };
    expect(sampleLum(38, 36)).toBeGreaterThan(75);
    expect(sampleLum(84, 84)).toBeGreaterThan(75);
  });

  it('removes both regular farmland fields and a town street grid in one tile', () => {
    const size = 256;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const n = (hash2D(x, y, 707) - 0.5) * 20;
        data[i] = Math.round(52 + n);
        data[i + 1] = Math.round(84 + n);
        data[i + 2] = Math.round(38 + n * 0.7);
        data[i + 3] = 255;
      }
    }

    // Town street grid with gray roads & terracotta/concrete buildings
    for (let y = 24; y <= 112; y++) {
      for (let x = 24; x <= 116; x++) {
        const i = (y * size + x) * 4;
        const onStreet = x % 16 < 4 || y % 16 < 4;
        if (onStreet) {
          data[i] = 136; data[i + 1] = 136; data[i + 2] = 132;
        } else if (((x >> 4) + (y >> 4)) & 1) {
          data[i] = 158; data[i + 1] = 82; data[i + 2] = 56;
        } else {
          data[i] = 148; data[i + 1] = 144; data[i + 2] = 136;
        }
      }
    }

    // Regular brown/tan/yellow crop fields on right & bottom
    const paint = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const i = (y * size + x) * 4;
          const j = (hash2D(x, y, 808) - 0.5) * 6;
          data[i] = Math.round(r + j);
          data[i + 1] = Math.round(g + j);
          data[i + 2] = Math.round(b + j);
        }
      }
    };
    paint(136, 28, 224, 96, 174, 146, 94);
    paint(36, 140, 128, 222, 118, 86, 54);
    paint(144, 136, 228, 224, 102, 162, 62);

    const res = naturalizeSatelliteBuffer({ width: size, height: size, data }, {
      tile: { z: 13, x: 4665, y: 2900 },
      dem: makeFlatDem(4665, 2900, 320),
      urbanStrength: 0.78,
      farmlandEnabled: true,
      farmlandStrength: 0.85,
    });

    expect(res.mask[68 * size + 68]).toBe(MASK_ARTIFICIAL);
    expect(res.mask[60 * size + 180]).toBe(MASK_AGRICULTURAL);
    expect(res.mask[180 * size + 82]).toBe(MASK_AGRICULTURAL);
    expect(res.mask[180 * size + 186]).toBe(MASK_AGRICULTURAL);

    // No bright tan, concrete gray, or terracotta pixels should survive inside town or fields
    let residualStructure = 0;
    const checkBox = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const o = (y * size + x) * 4;
          const r = res.image.data[o];
          const g = res.image.data[o + 1];
          const b = res.image.data[o + 2];
          if (r > g + 22 && r > b + 30) residualStructure++; // terracotta left
          if (Math.abs(r - g) < 5 && Math.abs(g - b) < 5 && r > 110) residualStructure++; // gray concrete left
        }
      }
    };
    checkBox(30, 30, 110, 106);
    checkBox(142, 34, 218, 90);
    expect(residualStructure).toBe(0);
  });
});

describe('overpass multipolygons & z15 tile stitching', () => {
  it('parses multipolygon relations with outer/inner rings, agricultural meadow, and railways', () => {
    const outer = [
      { lat: 46.60, lon: 25.00 },
      { lat: 46.60, lon: 25.04 },
      { lat: 46.64, lon: 25.04 },
      { lat: 46.64, lon: 25.00 },
      { lat: 46.60, lon: 25.00 },
    ];
    const inner = [
      { lat: 46.61, lon: 25.01 },
      { lat: 46.61, lon: 25.03 },
      { lat: 46.63, lon: 25.03 },
      { lat: 46.63, lon: 25.01 },
      { lat: 46.61, lon: 25.01 },
    ];
    const json = {
      elements: [
        {
          type: 'relation',
          id: 20,
          tags: { type: 'multipolygon', landuse: 'farmland' },
          members: [
            { type: 'way', ref: 10, role: 'outer', geometry: outer },
            { type: 'way', ref: 11, role: 'inner', geometry: inner },
          ],
        },
        {
          type: 'way',
          id: 30,
          geometry: outer,
          tags: { landuse: 'meadow', meadow: 'agricultural' },
        },
        {
          type: 'way',
          id: 31,
          geometry: outer,
          tags: { natural: 'grassland' },
        },
        {
          type: 'way',
          id: 40,
          geometry: [outer[0], outer[1]],
          tags: { railway: 'rail' },
        },
      ],
    };

    const parsed = parseOverpassJson('13/4665/2900', json);
    expect(parsed.agricultural?.length).toBe(2);
    expect(parsed.agricultural?.[0].innerPolygons?.length).toBe(1);
    expect(parsed.railways?.length).toBe(1);
    expect(parsed.areas?.length ?? 0).toBe(0);
  });

  it('stitches a 4x4 grid of equal tiles into the expected pixel layout', () => {
    const tiles: RgbaImage[] = [];
    for (let i = 0; i < 16; i++) {
      const data = new Uint8ClampedArray(2 * 2 * 4);
      for (let p = 0; p < 4; p++) {
        data[p * 4] = i * 10;
        data[p * 4 + 1] = i;
        data[p * 4 + 2] = 255 - i * 10;
        data[p * 4 + 3] = 255;
      }
      tiles.push({ width: 2, height: 2, data });
    }
    const stitched = stitchTileGrid(tiles, 4);
    expect(stitched.width).toBe(8);
    expect(stitched.height).toBe(8);
    // Tile (gx=2, gy=1) is index 6 -> pixel (4, 2)
    const idx = (2 * 8 + 4) * 4;
    expect(stitched.data[idx]).toBe(60);
    expect(stitched.data[idx + 1]).toBe(6);
    expect(stitched.data[idx + 2]).toBe(195);
  });
});
