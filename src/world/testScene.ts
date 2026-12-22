/**
 * Phase 1 gritty PS1 / early-2000s test diorama to judge texel density, dithering,
 * quantization, fog tint, warm/cool light contrast, and snap/affine quirks.
 */

import * as THREE from 'three';
import type { GroundTextureSet } from '../textures/ground';
import type { WallTextureSet } from '../textures/walls';
import type { PropTextureSet } from '../textures/props';
import type { FoliageTextureSet } from '../textures/foliage';
import { patchPsxMaterial, type PsxSharedUniforms } from '../style/psxShaderChunks';

export interface TestSceneDeps {
  ground: GroundTextureSet;
  walls: WallTextureSet;
  props: PropTextureSet;
  foliage: FoliageTextureSet;
  bark: THREE.CanvasTexture;
  lampGlow: THREE.CanvasTexture;
  shared: PsxSharedUniforms;
}

export interface TestSceneHandle {
  group: THREE.Group;
  update: (t: number) => void;
  setVisible: (visible: boolean) => void;
  dispose: () => void;
}

function applyCornerAo(geo: THREE.BufferGeometry, bottomDark = 0.62): void {
  geo.computeBoundingBox();
  const bb = geo.boundingBox!;
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const h = Math.max(0.001, bb.max.y - bb.min.y);
  for (let i = 0; i < pos.count; i++) {
    const ny = (pos.getY(i) - bb.min.y) / h;
    const ao = bottomDark + (1 - bottomDark) * Math.min(1, ny * 1.15);
    colors[i * 3] = ao;
    colors[i * 3 + 1] = ao * 0.98;
    colors[i * 3 + 2] = ao * 0.95;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
}

function makeConiferGroup(
  barkMat: THREE.Material,
  coniferMat: THREE.Material,
  scale: number,
  seed: number,
): THREE.Group {
  const g = new THREE.Group();
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.05 * scale, 0.28 * scale, 6.4 * scale, 6), barkMat);
  trunk.position.y = 3.2 * scale;
  g.add(trunk);

  const cardGeo = new THREE.PlaneGeometry(4.8 * scale, 8.6 * scale);
  const cardA = new THREE.Mesh(cardGeo, coniferMat);
  cardA.position.y = 5.1 * scale;
  cardA.rotation.y = seed;
  const cardB = new THREE.Mesh(cardGeo, coniferMat);
  cardB.position.y = 5.1 * scale;
  cardB.rotation.y = seed + Math.PI * 0.5;
  g.add(cardA, cardB);
  return g;
}

export function createTestScene(scene: THREE.Scene, deps: TestSceneDeps): TestSceneHandle {
  const group = new THREE.Group();
  group.name = 'test-diorama';
  const disposables: Array<{ dispose: () => void }> = [];
  const track = <T extends { dispose: () => void }>(r: T): T => {
    disposables.push(r);
    return r;
  };

  // Clone repeating UVs safely without mutating shared texture transforms
  const mudTex = track(deps.ground.mud.clone());
  mudTex.repeat.set(30, 30);
  mudTex.needsUpdate = true;
  const stoneTex = track(deps.ground.stoneFloor.clone());
  stoneTex.repeat.set(4, 4);
  stoneTex.needsUpdate = true;
  const brickTex = track(deps.walls.brick.clone());
  brickTex.repeat.set(2.5, 1.4);
  brickTex.needsUpdate = true;
  const blockTex = track(deps.walls.stoneBlock.clone());
  blockTex.repeat.set(1.5, 1);
  blockTex.needsUpdate = true;
  const metalTex = track(deps.props.rustedMetal.clone());
  metalTex.repeat.set(1, 2);
  metalTex.needsUpdate = true;

  const mkMat = (opts: THREE.MeshLambertMaterialParameters, affineScale = 1.0) =>
    track(patchPsxMaterial(new THREE.MeshLambertMaterial(opts), deps.shared, affineScale));

  const mudMat = mkMat({ map: mudTex, color: 0xffffff }, 0.35);
  const stoneFloorMat = mkMat({ map: stoneTex, color: 0xffffff, vertexColors: true }, 0.8);
  const brickMat = mkMat({ map: brickTex, color: 0xffffff, vertexColors: true }, 1.0);
  const blockMat = mkMat({ map: blockTex, color: 0xffffff, vertexColors: true }, 1.0);
  const metalMat = mkMat({ map: metalTex, color: 0xffffff }, 1.0);
  const crateMat = mkMat({ map: deps.props.crate, color: 0xffffff, vertexColors: true }, 1.0);
  const boulderMat = mkMat({ map: deps.props.boulder, color: 0xffffff, vertexColors: true }, 0.9);
  const barkMat = mkMat({ map: deps.bark, color: 0xffffff }, 1.0);
  const coniferMat = track(
    new THREE.MeshLambertMaterial({
      map: deps.foliage.conifer,
      color: 0xffffff,
      alphaTest: 0.5,
      side: THREE.DoubleSide,
    }),
  );
  const grassMat = track(
    new THREE.MeshLambertMaterial({
      map: deps.foliage.grassTuft,
      color: 0xffffff,
      alphaTest: 0.5,
      side: THREE.DoubleSide,
    }),
  );

  // Extended gritty mud ground fading into fog horizon
  const groundGeo = track(new THREE.PlaneGeometry(180, 180, 12, 12));
  groundGeo.rotateX(-Math.PI / 2);
  const groundMesh = new THREE.Mesh(groundGeo, mudMat);
  group.add(groundMesh);

  // Beveled stone courtyard pad (offset Y >= 0.04 against Z-fighting)
  const padGeo = track(new THREE.BoxGeometry(16, 0.22, 16));
  applyCornerAo(padGeo, 0.72);
  const pad = new THREE.Mesh(padGeo, stoneFloorMat);
  pad.position.set(0, 0.11, -12);
  group.add(pad);

  // Hero ruined brick wall with stone pilasters & coping cap
  const wallGroup = new THREE.Group();
  wallGroup.position.set(0, 0.22, -16);
  const mainWallGeo = track(new THREE.BoxGeometry(9.6, 3.8, 0.9));
  applyCornerAo(mainWallGeo, 0.58);
  const mainWall = new THREE.Mesh(mainWallGeo, brickMat);
  mainWall.position.y = 1.9;
  wallGroup.add(mainWall);

  const pilasterGeo = track(new THREE.BoxGeometry(1.15, 4.4, 1.3));
  applyCornerAo(pilasterGeo, 0.56);
  for (const px of [-4.6, 0, 4.6]) {
    const p = new THREE.Mesh(pilasterGeo, blockMat);
    p.position.set(px, 2.2, 0.05);
    wallGroup.add(p);
  }
  const capGeo = track(new THREE.BoxGeometry(10.8, 0.48, 1.45));
  applyCornerAo(capGeo, 0.76);
  const cap = new THREE.Mesh(capGeo, blockMat);
  cap.position.y = 4.1;
  wallGroup.add(cap);
  group.add(wallGroup);

  // Chunky rusted pipe rig + bolted collars mounted onto wall
  const pipeGroup = new THREE.Group();
  pipeGroup.position.set(-2.3, 0.22, -15.2);
  const vPipeGeo = track(new THREE.CylinderGeometry(0.22, 0.22, 3.6, 8));
  const vPipe = new THREE.Mesh(vPipeGeo, metalMat);
  vPipe.position.set(0, 1.8, 0);
  pipeGroup.add(vPipe);
  const hPipeGeo = track(new THREE.CylinderGeometry(0.18, 0.18, 3.4, 8));
  hPipeGeo.rotateZ(Math.PI / 2);
  const hPipe = new THREE.Mesh(hPipeGeo, metalMat);
  hPipe.position.set(1.7, 3.1, 0);
  pipeGroup.add(hPipe);
  const flangeGeo = track(new THREE.CylinderGeometry(0.34, 0.34, 0.18, 8));
  for (const fy of [0.8, 2.2, 3.1]) {
    const f = new THREE.Mesh(flangeGeo, metalMat);
    f.position.set(0, fy, 0);
    pipeGroup.add(f);
  }
  group.add(pipeGroup);

  // Stacked stenciled wooden crates
  const crateGeoLg = track(new THREE.BoxGeometry(1.35, 1.35, 1.35));
  applyCornerAo(crateGeoLg, 0.65);
  const crateGeoSm = track(new THREE.BoxGeometry(0.95, 0.95, 0.95));
  applyCornerAo(crateGeoSm, 0.7);
  const c1 = new THREE.Mesh(crateGeoLg, crateMat);
  c1.position.set(2.8, 0.22 + 0.675, -13.6);
  c1.rotation.y = 0.22;
  const c2 = new THREE.Mesh(crateGeoLg, crateMat);
  c2.position.set(4.1, 0.22 + 0.675, -12.6);
  c2.rotation.y = -0.18;
  const c3 = new THREE.Mesh(crateGeoSm, crateMat);
  c3.position.set(3.1, 0.22 + 1.35 + 0.475, -13.4);
  c3.rotation.y = 0.6;
  group.add(c1, c2, c3);

  // Beveled stone pedestal plinth (centerpiece)
  const plinthBaseGeo = track(new THREE.CylinderGeometry(1.15, 1.45, 0.6, 6));
  applyCornerAo(plinthBaseGeo, 0.6);
  const plinthShaftGeo = track(new THREE.CylinderGeometry(0.62, 0.78, 1.8, 6));
  applyCornerAo(plinthShaftGeo, 0.68);
  const plinthTopGeo = track(new THREE.CylinderGeometry(0.95, 0.72, 0.45, 6));
  applyCornerAo(plinthTopGeo, 0.8);
  const plinth = new THREE.Group();
  plinth.position.set(-0.6, 0.22, -10.5);
  const pb = new THREE.Mesh(plinthBaseGeo, blockMat);
  pb.position.y = 0.3;
  const ps = new THREE.Mesh(plinthShaftGeo, stoneFloorMat);
  ps.position.y = 1.4;
  const pt = new THREE.Mesh(plinthTopGeo, blockMat);
  pt.position.y = 2.45;
  plinth.add(pb, ps, pt);
  group.add(plinth);

  // Angular faceted boulder outcrop
  const rockGeo = track(new THREE.DodecahedronGeometry(1.45, 0));
  applyCornerAo(rockGeo, 0.56);
  const r1 = new THREE.Mesh(rockGeo, boulderMat);
  r1.position.set(-6.4, 0.9, -11.5);
  r1.scale.set(1.25, 0.85, 1.1);
  r1.rotation.set(0.2, 0.8, 0.1);
  const r2 = new THREE.Mesh(rockGeo, boulderMat);
  r2.position.set(-5.0, 0.45, -9.8);
  r2.scale.set(0.75, 0.55, 0.85);
  r2.rotation.set(0.4, 2.1, -0.2);
  group.add(r1, r2);

  // Gritty amber lamp post + dynamic warm pool contrasting cool fill light
  const lampGroup = new THREE.Group();
  lampGroup.position.set(-3.4, 0.22, -9.2);
  const post = new THREE.Mesh(track(new THREE.CylinderGeometry(0.09, 0.14, 4.1, 6)), metalMat);
  post.position.y = 2.05;
  const arm = new THREE.Mesh(track(new THREE.BoxGeometry(0.9, 0.12, 0.14)), metalMat);
  arm.position.set(0.38, 4.0, 0);
  const bulbMat = track(new THREE.MeshBasicMaterial({ color: 0xffc670 }));
  const bulb = new THREE.Mesh(track(new THREE.BoxGeometry(0.28, 0.34, 0.28)), bulbMat);
  bulb.position.set(0.76, 3.82, 0);
  const glowSprite = new THREE.Sprite(
    track(new THREE.SpriteMaterial({ map: deps.lampGlow, transparent: true, depthWrite: false })),
  );
  glowSprite.position.set(0.76, 3.82, 0);
  glowSprite.scale.set(2.2, 2.2, 1);
  const lampLight = new THREE.PointLight(0xffa44c, 48, 22, 1.6);
  lampLight.position.set(0.76, 3.6, 0);
  lampGroup.add(post, arm, bulb, glowSprite, lampLight);
  group.add(lampGroup);

  // Crossed-card PSX conifers framing the diorama silhouette
  const tree1 = makeConiferGroup(barkMat, coniferMat, 1.05, 0.3);
  tree1.position.set(7.8, 0, -16.5);
  const tree2 = makeConiferGroup(barkMat, coniferMat, 0.88, 1.1);
  tree2.position.set(-8.6, 0, -17.8);
  const tree3 = makeConiferGroup(barkMat, coniferMat, 1.2, 0.7);
  tree3.position.set(9.8, 0, -11.8);
  group.add(tree1, tree2, tree3);

  // Grass tufts around stone pad perimeter
  const tuftGeo = track(new THREE.PlaneGeometry(0.95, 0.9));
  for (const [gx, gz, rot] of [
    [-7.8, -8.5, 0.2], [-6.8, -7.8, 0.9], [7.4, -8.2, 0.5],
    [6.1, -9.2, 1.4], [-4.2, -4.4, 0.4], [4.6, -5.2, 1.1],
    [-8.2, -13.2, 0.6], [8.2, -14.2, 0.2],
  ]) {
    const tA = new THREE.Mesh(tuftGeo, grassMat);
    tA.position.set(gx, 0.44, gz);
    tA.rotation.y = rot;
    const tB = new THREE.Mesh(tuftGeo, grassMat);
    tB.position.set(gx, 0.44, gz);
    tB.rotation.y = rot + Math.PI * 0.5;
    group.add(tA, tB);
  }

  scene.add(group);

  return {
    group,
    update(t: number) {
      // Subtle early-2000s lamp flicker
      const flicker = 0.92 + Math.sin(t * 7.3) * 0.04 + Math.sin(t * 19.1) * 0.03;
      lampLight.intensity = 48 * flicker;
      const gs = 2.15 + (flicker - 0.92) * 2.2;
      glowSprite.scale.set(gs, gs, 1);
    },
    setVisible(visible: boolean) {
      group.visible = visible;
    },
    dispose() {
      scene.remove(group);
      for (const r of disposables) r.dispose();
    },
  };
}
