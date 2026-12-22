/**
 * Single helper creating and disposing the procedural PSX texture pack so main.ts stays tiny.
 */

import { createBarkTexture } from './bark';
import { createCliffTexture } from './cliff';
import { createFoliageTextures } from './foliage';
import { createGroundTextures } from './ground';
import { createPropTextures } from './props';
import { createSkyTextures } from './sky';
import { createWallTextures } from './walls';
import { createWaterTextures } from './water';

export function createTexturePack() {
  const ground = createGroundTextures();
  const cliff = createCliffTexture();
  const walls = createWallTextures();
  const water = createWaterTextures();
  const props = createPropTextures();
  const foliage = createFoliageTextures();
  const sky = createSkyTextures();
  const bark = createBarkTexture();

  return {
    ground,
    cliff,
    walls,
    water,
    props,
    foliage,
    sky,
    bark,
    dispose(): void {
      ground.dispose();
      cliff.dispose();
      walls.dispose();
      water.dispose();
      props.dispose();
      foliage.dispose();
      sky.dispose();
      bark.dispose();
    },
  };
}
