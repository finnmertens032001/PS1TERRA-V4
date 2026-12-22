/**
 * Single helper creating and disposing the procedural PSX texture pack so main.ts stays tiny.
 */

import { createBarkTexture } from './bark';
import { createCliffTexture } from './cliff';
import { createFacadeTextures } from './facades';
import { createFoliageTextures } from './foliage';
import { createGroundTextures } from './ground';
import { createPropTextures } from './props';
import { createRoadTextures } from './roads';
import { createRoofTextures } from './roofs';
import { createSkyTextures } from './sky';
import { createWallTextures } from './walls';
import { createWaterTextures } from './water';

export function createTexturePack() {
  const ground = createGroundTextures();
  const cliff = createCliffTexture();
  const walls = createWallTextures();
  const roofs = createRoofTextures();
  const facades = createFacadeTextures();
  const roads = createRoadTextures();
  const water = createWaterTextures();
  const props = createPropTextures();
  const foliage = createFoliageTextures();
  const sky = createSkyTextures();
  const bark = createBarkTexture();

  return {
    ground,
    cliff,
    walls,
    roofs,
    facades,
    roads,
    water,
    props,
    foliage,
    sky,
    bark,
    dispose(): void {
      ground.dispose();
      cliff.dispose();
      walls.dispose();
      roofs.dispose();
      facades.dispose();
      roads.dispose();
      water.dispose();
      props.dispose();
      foliage.dispose();
      sky.dispose();
      bark.dispose();
    },
  };
}
