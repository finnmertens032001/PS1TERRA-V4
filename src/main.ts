/**
 * Bootstrapper wiring Real Terrain Walker PSX:
 * - Main Menu, Options, Load Map (IndexedDB), and Map Generator screens
 * - Bounded 4m heightfield worlds (up to 7x7 km) with procedural PS1 biome shader
 * - Preserves all performance fixes (staged streaming, dirty queue, worker offloading, GPU/task HUD)
 */

import * as THREE from 'three';
import './index.css';
import { AmbienceAudio, type FootstepSurface } from './audio/ambience';
import { CONFIG, type ShadowMode } from './config';
import { createWorldOrigin, latLonToWorld, parseCoordinates, worldToLatLon } from './core/geo';
import { clamp, lerp } from './core/math';
import { QualityGuard } from './core/quality';
import { PostProcessPass } from './style/postProcess';
import { createPsxSharedUniforms } from './style/psxShaderChunks';
import { LowResTarget } from './style/renderTarget';
import { createTexturePack } from './textures/pack';
import { ChunkManager } from './terrain/chunkManager';
import { HeightSampler } from './terrain/heightSampler';
import { HeightfieldWorld } from './terrain/heightfieldWorld';
import { BIOME_FOREST, BIOME_GRASS, type BiomeCode, type GeneratedMapData } from './terrain/mapTypes';
import { loadOptions, saveOptions, type GameOptions } from './storage/optionsStore';
import { LightPool } from './world/lightPool';
import { estimateTreeLineM, FOREST_TYPE_NONE, type ForestTypeCode } from './world/biomeEcology';
import {
  classifyRedwoodRegion,
  findRedwoodBasinSites,
  findStreamedRedwoodBasinNear,
  MAX_ACTIVE_REDWOOD_BASINS,
  type RedwoodBasinSite,
} from './world/redwoodBasin';
import {
  BIOME_TELEPORT_OPTIONS,
  findBiomeTeleportTarget,
  findGoldenHourHour,
  findStreamedSunnyGladeNear,
  findSunnyGladeSites,
  MAX_ACTIVE_GLADES,
  type BiomeSearchEnv,
  type BiomeTeleportId,
  type SunnyGladeSite,
} from './world/sunnyGlade';
import { createTestScene } from './world/testScene';
import { UnderwaterFx } from './world/underwaterFx';
import { WorldManager } from './world/worldManager';
import { PlayerControls } from './player/controls';
import { stepPlayer, type ForestCollisionEnv, type PlayerState } from './player/collision';
import { HudOverlay } from './ui/hud';
import { TileDebugOverlay } from './ui/debugTiles';
import { TuningPanel, type TuningState } from './ui/tuningPanel';
import { BiomeTeleportPanel } from './ui/biomeTeleportPanel';
import { MainMenu } from './ui/mainMenu';
import { OptionsPanel } from './ui/optionsPanel';
import { LoadMapPanel } from './ui/loadMapPanel';
import { MapGeneratorScreen } from './ui/mapGenerator';

type AppScreen = 'menu' | 'generator' | 'game';

const { isSoftwareGl, gpuRendererName } = (() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) return { isSoftwareGl: true, gpuRendererName: 'No WebGL2' };
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || 'Unknown GPU').trim();
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return {
    isSoftwareGl: /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu),
    gpuRendererName: gpu,
  };
})();

const canvasRoot = document.getElementById('canvas-root')!;
const hudRoot = document.getElementById('hud-root')!;

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.shadowMap.enabled = false;
canvasRoot.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const fog = new THREE.Fog(CONFIG.FOG_COLOR, CONFIG.FOG_START_M, CONFIG.FOG_END_M);
scene.background = new THREE.Color(CONFIG.FOG_COLOR);
scene.fog = fog;

const camera = new THREE.PerspectiveCamera(68, CONFIG.INTERNAL_W / CONFIG.INTERNAL_H, 0.3, 16000);
camera.rotation.order = 'YXZ';

const hemi = new THREE.HemisphereLight(0x9ab8e0, 0x6a6a4a, 0.84);
const sun = new THREE.DirectionalLight(0xffe2b0, 1.62);
scene.add(hemi, sun, sun.target);

const lowRes = new LowResTarget(CONFIG.INTERNAL_W, CONFIG.INTERNAL_H);
const post = new PostProcessPass(lowRes, CONFIG);
const sharedUniforms = createPsxSharedUniforms(
  CONFIG.INTERNAL_W, CONFIG.INTERNAL_H, CONFIG.FOG_COLOR, CONFIG.FOG_START_M, CONFIG.FOG_END_M,
  CONFIG.ENABLE_VERTEX_SNAP, CONFIG.ENABLE_AFFINE_WARP,
);

const tex = createTexturePack();

const sampler = new HeightSampler();
const chunkManager = new ChunkManager(
  scene,
  sampler,
  tex.ground.grimeOverlay,
  tex.cliff,
  tex.ground.forestCanopy,
  tex.ground.forestFloor,
  sharedUniforms,
  CONFIG,
);
const heightfieldWorld = new HeightfieldWorld(
  scene,
  sampler,
  tex.ground,
  tex.cliff,
  tex.water,
  sharedUniforms,
  tex.foliage,
);
heightfieldWorld.setVisible(false);

const world = new WorldManager(scene, chunkManager, sampler, tex, CONFIG);
sharedUniforms.uCloudShadowTex.value = world.sky.getCloudShadowTex();
sharedUniforms.uCloudShadowScale.value = world.sky.getCloudShadowScale();
sharedUniforms.uTreeLineM.value = estimateTreeLineM(CONFIG.DEFAULT_LAT);
sharedUniforms.uForestMidRadiusM.value = CONFIG.FOREST_MID_RADIUS_M;
world.sky.setCloudDetailLevel(CONFIG.CLOUD_DETAIL_LEVEL);

const lightPool = new LightPool(renderer, sun);
lightPool.configureShadows(CONFIG, isSoftwareGl);
const testScene = createTestScene(scene, {
  ground: tex.ground, walls: tex.walls, props: tex.props, foliage: tex.foliage,
  bark: tex.bark, lampGlow: tex.sky.lampGlow, shared: sharedUniforms,
});
const underwaterFx = new UnderwaterFx(scene);

const audio = new AmbienceAudio(CONFIG.ENABLE_AUDIO, CONFIG.AUDIO_VOLUME);
const unlockAudio = () => audio.unlock();
window.addEventListener('pointerdown', unlockAudio, { passive: true });
window.addEventListener('keydown', unlockAudio, { passive: true });

const controls = new PlayerControls(renderer.domElement, (locked) => hud.setLocked(locked));
const qualityGuard = new QualityGuard(
  CONFIG.DRAW_RADIUS_CHUNKS, CONFIG.FPS_FALLBACK_THRESHOLD, CONFIG.FPS_FALLBACK_SECONDS,
  CONFIG.SHADOW_MODE, CONFIG.CLOUD_DETAIL_LEVEL,
);

let userOptions: GameOptions = loadOptions();
let appScreen: AppScreen = 'menu';
let playingGenerated = false;
let mode: 'terrain' | 'diorama' = 'terrain';
let fpsVisible = true;
const tuningState: TuningState = { ambientScale: 1.0, sunScale: 1.0, cloudCoverageOverride: -1 };
let origin = createWorldOrigin(CONFIG.DEFAULT_LAT, CONFIG.DEFAULT_LON, CONFIG.CHUNK_ZOOM);
const player: PlayerState = { x: 0, y: 1200, z: 0, vy: 0, grounded: false, waitingForTerrain: true, slopeDeg: 0 };
const _playerVec = new THREE.Vector3();
let camUnderwater = false;
let camWaterSurfaceY = 0;

function resetPlayerWaterState(): void {
  player.swimming = false;
  player.wading = false;
  player.waterDepth = 0;
  player.waterSurfaceY = undefined;
  player.swimVx = 0;
  player.swimVz = 0;
  player.wasInWater = false;
  player.splashEvent = 0;
  player.strokeEvent = false;
}

function resetUnderwaterVisuals(): void {
  camUnderwater = false;
  camWaterSurfaceY = 0;
  sharedUniforms.uUnderwater.value = 0;
  sharedUniforms.uWaterSurfaceY.value = 0;
  sharedUniforms.uUnderwaterNight.value = 0;
  post.setUnderwater(0, 0, 0, CONFIG);
  underwaterFx.reset();
  audio.setUnderwater(false, 0);
}

function syncGladeUniforms(sites: ReadonlyArray<SunnyGladeSite>): void {
  const capped = sites.slice(0, MAX_ACTIVE_GLADES);
  world.setSunnyGlades(capped);
  sharedUniforms.uGladeCount.value = capped.length;
  const arr = sharedUniforms.uGladeCenters.value;
  for (let i = 0; i < MAX_ACTIVE_GLADES; i++) {
    if (i < capped.length) {
      const s = capped[i];
      arr[i].set(s.cx, s.cz, s.radiusM * s.aspect * 0.92, 1.0);
    } else {
      arr[i].set(0, 0, 1, 0);
    }
  }
}

function syncRedwoodUniforms(sites: ReadonlyArray<RedwoodBasinSite>): void {
  const capped = sites.slice(0, MAX_ACTIVE_REDWOOD_BASINS);
  world.setRedwoodBasins(capped);
  sharedUniforms.uRedwoodCount.value = capped.length;
  const arr = sharedUniforms.uRedwoodCenters.value;
  for (let i = 0; i < MAX_ACTIVE_REDWOOD_BASINS; i++) {
    if (i < capped.length) {
      const s = capped[i];
      arr[i].set(s.cx, s.cz, s.radiusM * s.aspect * 0.94, 1.0);
    } else {
      arr[i].set(0, 0, 1, 0);
    }
  }
}

function computeTerrainSlopeDeg(x: number, z: number): number {
  const e = 8;
  const hW = sampler.heightAt(x - e, z);
  const hE = sampler.heightAt(x + e, z);
  const hN = sampler.heightAt(x, z - e);
  const hS = sampler.heightAt(x, z + e);
  if (hW === null || hE === null || hN === null || hS === null) return 99;
  const gx = (hE - hW) / (2 * e);
  const gz = (hS - hN) / (2 * e);
  return (Math.atan(Math.hypot(gx, gz)) * 180) / Math.PI;
}

function buildBiomeSearchEnv(): BiomeSearchEnv {
  const loaded = playingGenerated ? heightfieldWorld.loadedMap : null;
  const halfM = loaded ? loaded.halfM : 1200;
  return {
    halfM,
    playerX: player.x,
    playerZ: player.z,
    glades: world.getSunnyGlades(),
    redwoodBasins: world.getRedwoodBasins(),
    getHeight: (x, z) => sampler.heightAt(x, z),
    isInWater: (x, z) => (playingGenerated ? heightfieldWorld.getWaterAt(x, z) !== null : false),
    getWaterDistM: (x, z) => (playingGenerated ? heightfieldWorld.getWaterSignedDistance(x, z) : Infinity),
    getBiomeCode: loaded
      ? (x, z) => {
          const gx = clamp(Math.round(((x + loaded.halfM) / loaded.sizeM) * (loaded.gridSize - 1)), 0, loaded.gridSize - 1);
          const gz = clamp(Math.round(((z + loaded.halfM) / loaded.sizeM) * (loaded.gridSize - 1)), 0, loaded.gridSize - 1);
          return loaded.biomeMask[gz * loaded.gridSize + gx] as BiomeCode;
        }
      : undefined,
    getForestType: (x, z) => (world.vegetation.sampleForestAt(x, z)?.forestType ?? FOREST_TYPE_NONE) as ForestTypeCode,
    getForestDensity: (x, z) => world.vegetation.sampleForestAt(x, z)?.density ?? 0,
  };
}

let lastGoldenHourFactor = 0;
let lastSunElevDeg = 0;
let lastActiveGladeId = -1;
let lastActiveRedwoodId = -1;
let pendingStreamedRedwoodCheck = false;

function refreshBiomePanelDistances(): void {
  const env = buildBiomeSearchEnv();
  const distances: Partial<Record<BiomeTeleportId, number | null>> = {};
  for (const opt of BIOME_TELEPORT_OPTIONS) {
    const target = findBiomeTeleportTarget(opt.id, env);
    distances[opt.id] = target ? target.distanceM : null;
  }
  const glades = world.getSunnyGlades();
  const organicGladeCount = glades.filter((g) => g.organic).length;
  const redwoods = world.getRedwoodBasins();
  const organicRedwoodCount = redwoods.filter((r) => r.organic).length;
  const { lat, lon } = getActiveCoords();
  const rwRegion = classifyRedwoodRegion(lat, lon);
  biomePanel.syncState({
    sunElevationDeg: lastSunElevDeg,
    goldenHourFactor: lastGoldenHourFactor,
    activeGladeId: lastActiveGladeId,
    organicGladeCount,
    totalGladeCount: glades.length,
    activeRedwoodId: lastActiveRedwoodId,
    organicRedwoodCount,
    totalRedwoodCount: redwoods.length,
    redwoodRegionLabel: rwRegion.regionName,
    distances,
  });
}

function getActiveCoords(): { lat: number; lon: number } {
  if (playingGenerated && heightfieldWorld.loadedMap) {
    return { lat: heightfieldWorld.loadedMap.params.lat, lon: heightfieldWorld.loadedMap.params.lon };
  }
  return { lat: origin.lat, lon: origin.lon };
}

const SHADOW_ORDER: ShadowMode[] = ['OFF', 'BLOB', 'REAL'];
const tileDebug = new TileDebugOverlay(hudRoot);
const hud = new HudOverlay(hudRoot, {
  onReturnToMenu: () => showScreen('menu'),
  onLoadCoordinates: (raw) => loadLocation(raw),
  onToggleSnapAffine: () => toggleSnapAffine(),
  onToggleMode: () => setMode(mode === 'terrain' ? 'diorama' : 'terrain'),
  onToggleDebug: () => hud.setDebugActive(tileDebug.toggle()),
  onToggleFps: () => { fpsVisible = !fpsVisible; hud.setPerfVisible(fpsVisible); },
  onToggleTuning: () => tuning.toggle(),
  onToggleBiomes: () => biomePanel.toggle(),
  onCycleShadows: () => {
    const idx = (SHADOW_ORDER.indexOf(CONFIG.SHADOW_MODE) + 1) % SHADOW_ORDER.length;
    CONFIG.SHADOW_MODE = SHADOW_ORDER[idx];
    lightPool.configureShadows(CONFIG, isSoftwareGl);
    hud.setShadowModeLabel(CONFIG.SHADOW_MODE);
  },
  onToggleHeadBob: () => {
    CONFIG.ENABLE_HEAD_BOB = !CONFIG.ENABLE_HEAD_BOB;
    hud.setBobLabel(CONFIG.ENABLE_HEAD_BOB);
  },
  onToggleAutoQuality: () => {
    CONFIG.ENABLE_AUTO_QUALITY = !CONFIG.ENABLE_AUTO_QUALITY;
    hud.setAutoQualityLabel(CONFIG.ENABLE_AUTO_QUALITY);
  },
  onResetQuality: () => {
    qualityGuard.reset(1, 'BLOB', 2);
    CONFIG.DRAW_RADIUS_CHUNKS = 1;
    CONFIG.ENABLE_LIFE = true;
    CONFIG.CLOUD_DETAIL_LEVEL = 2;
    CONFIG.SHADOW_MODE = 'BLOB';
    world.sky.setCloudDetailLevel(2);
    world.vegetation.setQualityScale(1.0, 1.0);
    lightPool.configureShadows(CONFIG, isSoftwareGl);
    lowRes.resize(CONFIG.INTERNAL_W, CONFIG.INTERNAL_H);
    sharedUniforms.uResolution.value.set(CONFIG.INTERNAL_W, CONFIG.INTERNAL_H);
    post.updateConfig(CONFIG);
    chunkManager.applyConfig(CONFIG);
    hud.setShadowModeLabel(CONFIG.SHADOW_MODE);
  },
  onTimeChange: (h) => world.clock.setTime(h),
  onTimeStringSubmit: (hhmm) => world.clock.setTimeString(hhmm),
  onTimeSpeedStep: (dir) => world.clock.stepScale(dir),
  onTimePauseToggle: () => world.clock.togglePause(),
  onReliefChange: (scale) => {
    CONFIG.ENABLE_RELIEF_BOOST = scale > 1.01;
    CONFIG.RELIEF_BOOST_SCALE = scale;
    if (!playingGenerated) chunkManager.rebuildAllMeshes();
  },
  onAudioToggle: () => toggleAudio(),
  onAudioVolume: (v) => {
    userOptions.volume = v;
    CONFIG.AUDIO_VOLUME = v;
    audio.setVolume(v);
    saveOptions(userOptions);
  },
  onToggleNaturalize: () => toggleNaturalize(),
});

const tuning = new TuningPanel(hudRoot, CONFIG, tuningState, {
  onChange: () => post.updateConfig(CONFIG),
  onNaturalizeChange: () => { if (!playingGenerated) chunkManager.refreshNaturalize(); },
  onForestChange: () => {
    sharedUniforms.uForestMidRadiusM.value = CONFIG.FOREST_MID_RADIUS_M;
    if (!playingGenerated) world.applyForestConfig();
  },
  onToggleWaterValidate: (show) => {
    if (!playingGenerated || !heightfieldWorld.loadedMap) return null;
    return heightfieldWorld.setViolationMarkersVisible(show).counts;
  },
  onTimeJump: (h) => world.clock.setTime(h),
  onCloudCoverage: (cov) => world.weather.setCoverageOverride(cov),
  getTimeHour: () => world.clock.getState().hour,
  getCloudCoverage: () => world.weather.getState().cloudCoverage,
});

const biomePanel = new BiomeTeleportPanel(hudRoot, {
  onOpenChange: (open) => {
    if (open) {
      if (document.pointerLockElement) document.exitPointerLock?.();
      refreshBiomePanelDistances();
    }
  },
  onJumpGoldenHour: (preferEvening) => {
    const { lat, lon } = getActiveCoords();
    const hour = findGoldenHourHour(lat, lon, world.clock.getState().date, preferEvening, 9.0);
    world.clock.setTime(hour);
    const label = preferEvening ? 'evening' : 'morning';
    biomePanel.setStatus(`Jumped to ${label} Golden Hour (${world.clock.getState().formattedTime}).`);
    refreshBiomePanelDistances();
  },
  onJumpNoon: () => {
    world.clock.setTime(12.5);
    biomePanel.setStatus('Jumped to midday (12:30) — Sunny Glade is a normal clearing.');
    refreshBiomePanelDistances();
  },
  onTeleport: (id) => {
    if (mode !== 'terrain') setMode('terrain');
    if (id === 'sunnyGlade' && world.getSunnyGlades().length === 0) {
      const { lat, lon } = getActiveCoords();
      const treeLineM = estimateTreeLineM(lat);
      if (playingGenerated && heightfieldWorld.loadedMap) {
        const m = heightfieldWorld.loadedMap;
        const fallbackSites = findSunnyGladeSites({
          halfM: m.halfM,
          seedLat: m.params.lat,
          seedLon: m.params.lon,
          treeLineM,
          getHeight: (x, z) => sampler.heightAt(x, z),
          getWaterDistM: (x, z) => heightfieldWorld.getWaterSignedDistance(x, z),
          getSlopeDeg: computeTerrainSlopeDeg,
          isForestOrGrass: (x, z) => {
            const gx = clamp(Math.round(((x + m.halfM) / m.sizeM) * (m.gridSize - 1)), 0, m.gridSize - 1);
            const gz = clamp(Math.round(((z + m.halfM) / m.sizeM) * (m.gridSize - 1)), 0, m.gridSize - 1);
            const b = m.biomeMask[gz * m.gridSize + gx];
            return b === BIOME_FOREST || b === BIOME_GRASS;
          },
          maxSites: 2,
          ensureOneFallback: true,
        });
        syncGladeUniforms(fallbackSites);
      } else {
        const site = findStreamedSunnyGladeNear(lat, lon, (x, z) => sampler.heightAt(x, z), treeLineM);
        if (site) syncGladeUniforms([site]);
      }
    }
    if (id === 'redwoodBasin' && world.getRedwoodBasins().length === 0) {
      const { lat, lon } = getActiveCoords();
      const treeLineM = estimateTreeLineM(lat);
      const avoid = world.getSunnyGlades().map((g) => ({ x: g.cx, z: g.cz }));
      if (playingGenerated && heightfieldWorld.loadedMap) {
        const m = heightfieldWorld.loadedMap;
        const fallbackBasins = findRedwoodBasinSites({
          halfM: m.halfM,
          seedLat: m.params.lat,
          seedLon: m.params.lon,
          treeLineM,
          getHeight: (x, z) => sampler.heightAt(x, z),
          getWaterDistM: (x, z) => heightfieldWorld.getWaterSignedDistance(x, z),
          getSlopeDeg: computeTerrainSlopeDeg,
          isForestOrGrass: (x, z) => {
            const gx = clamp(Math.round(((x + m.halfM) / m.sizeM) * (m.gridSize - 1)), 0, m.gridSize - 1);
            const gz = clamp(Math.round(((z + m.halfM) / m.sizeM) * (m.gridSize - 1)), 0, m.gridSize - 1);
            const b = m.biomeMask[gz * m.gridSize + gx];
            return b === BIOME_FOREST || b === BIOME_GRASS;
          },
          avoidCenters: avoid,
          maxSites: MAX_ACTIVE_REDWOOD_BASINS,
          ensureOneFallback: true,
        });
        syncRedwoodUniforms(fallbackBasins);
      } else {
        const sites = findStreamedRedwoodBasinNear(lat, lon, (x, z) => sampler.heightAt(x, z), treeLineM, avoid, true);
        if (sites.length > 0) syncRedwoodUniforms(sites);
      }
    }

    const target = findBiomeTeleportTarget(id, buildBiomeSearchEnv());
    if (!target) {
      const label = BIOME_TELEPORT_OPTIONS.find((o) => o.id === id)?.label ?? id;
      biomePanel.setStatus(`No ${label} biome found on this map.`, true);
      return;
    }

    const groundY = sampler.heightAt(target.x, target.z) ?? target.y;
    player.x = target.x;
    player.z = target.z;
    player.y = groundY + CONFIG.PLAYER_EYE_HEIGHT_M + 0.35;
    player.vy = 0;
    player.grounded = false;
    player.waitingForTerrain = false;
    controls.flyMode = false;
    resetPlayerWaterState();
    resetUnderwaterVisuals();
    if (target.lookX !== undefined && target.lookZ !== undefined) {
      controls.yaw = Math.atan2(-(target.lookX - target.x), -(target.lookZ - target.z));
      controls.pitch = 0.04;
    }
    if (!playingGenerated) chunkManager.update(player.x, player.z);
    const distTag = target.distanceM < 1000 ? `${Math.round(target.distanceM)}m` : `${(target.distanceM / 1000).toFixed(1)}km`;
    const extra = id === 'sunnyGlade' && lastGoldenHourFactor <= 0.08 ? ' — try Golden PM/AM!' : '';
    biomePanel.setStatus(`Teleported to ${target.label} (${distTag})${extra}`);
    refreshBiomePanelDistances();
  },
});

function applyOptions(opts: GameOptions): void {
  userOptions = { ...opts };
  saveOptions(userOptions);

  controls.sensitivity = userOptions.mouseSensitivity;
  CONFIG.AUDIO_VOLUME = userOptions.volume;
  audio.setVolume(userOptions.volume);

  let targetW = 640;
  let targetH = 360;
  let shadowMode: ShadowMode = 'BLOB';
  let cloudDetail: 0 | 1 | 2 = 2;
  let lifeOn = true;
  let forestDensity = 1.0;
  let forestRadius = 1.0;

  if (userOptions.quality === 'low') {
    targetW = 480;
    targetH = 270;
    shadowMode = 'OFF';
    cloudDetail = 1;
    lifeOn = false;
    forestDensity = 0.65;
    forestRadius = 0.75;
  } else if (userOptions.quality === 'high') {
    targetW = 640;
    targetH = 360;
    shadowMode = isSoftwareGl ? 'BLOB' : 'REAL';
    cloudDetail = 2;
    lifeOn = true;
  }

  CONFIG.SHADOW_MODE = shadowMode;
  CONFIG.CLOUD_DETAIL_LEVEL = cloudDetail;
  CONFIG.ENABLE_LIFE = lifeOn;
  lowRes.resize(targetW, targetH);
  sharedUniforms.uResolution.value.set(targetW, targetH);
  camera.aspect = lowRes.width / lowRes.height;
  camera.updateProjectionMatrix();
  world.sky.setCloudDetailLevel(cloudDetail);
  world.vegetation.setQualityScale(forestDensity, forestRadius);
  lightPool.configureShadows(CONFIG, isSoftwareGl);
  post.updateConfig(CONFIG);
  hud.setShadowModeLabel(CONFIG.SHADOW_MODE);
}

// Overlay screens mounted on document.body so hiding HUD in menu leaves overlays intact
const mainMenu = new MainMenu(document.body, {
  onNewMap: () => showScreen('generator'),
  onLoadMap: () => {
    mainMenu.hide();
    loadMapPanel.show();
  },
  onOptions: () => {
    mainMenu.hide();
    optionsPanel.show(userOptions);
  },
});

const optionsPanel = new OptionsPanel(document.body, userOptions, {
  onApply: (next) => applyOptions(next),
  onBack: () => {
    optionsPanel.hide();
    if (appScreen === 'menu') mainMenu.show();
  },
});

const loadMapPanel = new LoadMapPanel(
  document.body,
  {
    onLoadMap: (data) => {
      loadMapPanel.hide();
      startGeneratedMap(data);
    },
    onBack: () => {
      loadMapPanel.hide();
      if (appScreen === 'menu') mainMenu.show();
    },
  },
  CONFIG.CHUNK_ZOOM,
);

const mapGenerator = new MapGeneratorScreen(
  document.body,
  CONFIG.DEFAULT_LAT,
  CONFIG.DEFAULT_LON,
  CONFIG.CHUNK_ZOOM,
  {
    onStartGame: (data) => startGeneratedMap(data),
    onBack: () => showScreen('menu'),
  },
);

function showScreen(next: AppScreen): void {
  appScreen = next;
  document.body.dataset.screen = next;

  optionsPanel.hide();
  loadMapPanel.hide();
  if (next !== 'game') biomePanel.setOpen(false);

  if (next === 'menu') {
    if (document.pointerLockElement) document.exitPointerLock?.();
    controls.enabled = false;
    controls.clearInputs();
    resetUnderwaterVisuals();
    hud.setVisible(false);
    canvasRoot.classList.add('hidden');
    mapGenerator.hide();
    mainMenu.show();
  } else if (next === 'generator') {
    if (document.pointerLockElement) document.exitPointerLock?.();
    controls.enabled = false;
    controls.clearInputs();
    resetUnderwaterVisuals();
    hud.setVisible(false);
    canvasRoot.classList.add('hidden');
    mainMenu.hide();
    mapGenerator.show();
  } else {
    mainMenu.hide();
    mapGenerator.hide();
    canvasRoot.classList.remove('hidden');
    hud.setVisible(true);
    controls.enabled = true;
    handleResize();
    prevMs = performance.now();
  }
}

function startGeneratedMap(data: GeneratedMapData): void {
  playingGenerated = true;
  mode = 'terrain';
  origin = createWorldOrigin(data.params.lat, data.params.lon, CONFIG.CHUNK_ZOOM);

  chunkManager.setVisible(false);
  testScene.setVisible(false);
  world.resetForOrigin();
  world.setTerrainMode(true);
  world.vegetation.setVisible(true);

  const forestField = heightfieldWorld.loadMap(data, CONFIG);
  heightfieldWorld.setVisible(true);
  tuning.setWaterViolationCounts(heightfieldWorld.validateCurrentWater().counts);
  world.setWaterSampleProvider(() => heightfieldWorld.getWaterSamples());
  world.vegetation.setWaterExclusion((wx, wz) => heightfieldWorld.getWaterSignedDistance(wx, wz), 5);
  world.vegetation.setChunkField('hf', -data.halfM, -data.halfM, data.sizeM, forestField);

  // Roll rare organic Sunny Glade clearings (typically 0–2 across a 4–7 km map)
  const treeLineM = estimateTreeLineM(data.params.lat);
  const organicGlades = findSunnyGladeSites({
    halfM: data.halfM,
    seedLat: data.params.lat,
    seedLon: data.params.lon,
    treeLineM,
    getHeight: (x, z) => sampler.heightAt(x, z),
    getWaterDistM: (x, z) => heightfieldWorld.getWaterSignedDistance(x, z),
    getSlopeDeg: computeTerrainSlopeDeg,
    isForestOrGrass: (x, z) => {
      const gx = clamp(Math.round(((x + data.halfM) / data.sizeM) * (data.gridSize - 1)), 0, data.gridSize - 1);
      const gz = clamp(Math.round(((z + data.halfM) / data.sizeM) * (data.gridSize - 1)), 0, data.gridSize - 1);
      const b = data.biomeMask[gz * data.gridSize + gx];
      return b === BIOME_FOREST || b === BIOME_GRASS;
    },
    maxSites: 2,
    ensureOneFallback: false,
  });
  syncGladeUniforms(organicGlades);

  // Roll organic Ancient Redwood Basin landmarks using real-world redwood forest regions
  // (guaranteed multi-basin sanctuaries in native Coast Redwood / Giant Sequoia country!)
  pendingStreamedRedwoodCheck = false;
  const organicRedwoods = findRedwoodBasinSites({
    halfM: data.halfM,
    seedLat: data.params.lat,
    seedLon: data.params.lon,
    treeLineM,
    getHeight: (x, z) => sampler.heightAt(x, z),
    getWaterDistM: (x, z) => heightfieldWorld.getWaterSignedDistance(x, z),
    getSlopeDeg: computeTerrainSlopeDeg,
    isForestOrGrass: (x, z) => {
      const gx = clamp(Math.round(((x + data.halfM) / data.sizeM) * (data.gridSize - 1)), 0, data.gridSize - 1);
      const gz = clamp(Math.round(((z + data.halfM) / data.sizeM) * (data.gridSize - 1)), 0, data.gridSize - 1);
      const b = data.biomeMask[gz * data.gridSize + gx];
      return b === BIOME_FOREST || b === BIOME_GRASS;
    },
    avoidCenters: organicGlades.map((g) => ({ x: g.cx, z: g.cz })),
    maxSites: MAX_ACTIVE_REDWOOD_BASINS,
    ensureOneFallback: false,
  });
  syncRedwoodUniforms(organicRedwoods);

  const spawn = heightfieldWorld.getSafeSpawnPoint();
  const groundY = sampler.heightAt(spawn.x, spawn.z) ?? spawn.y ?? data.minElev;
  player.x = spawn.x;
  player.z = spawn.z;
  player.y = groundY + CONFIG.PLAYER_EYE_HEIGHT_M + 0.35;
  player.vy = 0;
  player.grounded = false;
  player.waitingForTerrain = false;
  resetPlayerWaterState();
  resetUnderwaterVisuals();
  controls.yaw = 0.25;
  controls.pitch = -0.06;
  controls.flyMode = false;

  hud.setModeLabel(true);
  hud.setWaiting(false);
  hud.setCoordInputValue(`${data.params.lat.toFixed(6)}, ${data.params.lon.toFixed(6)}`);
  hud.setStatus(`${data.params.mapSizeKm}×${data.params.mapSizeKm} km map · ${data.rivers.length} automatic rivers`);
  document.body.dataset.mode = 'generated';
  showScreen('game');
}

chunkManager.onChunkReady((info) => {
  if (playingGenerated) return;
  tileDebug.showTile(
    info.key, info.dem, info.raw, info.styled, info.mask, info.activeImage, info.stats,
    info.forestField,
  );
  world.onChunkReady(info.key, info.tile, info.activeImage, info.mask, info.forestField);
});
chunkManager.onChunkTextureUpdated((info) => {
  if (playingGenerated) return;
  tileDebug.showTile(
    info.key, info.dem, info.raw, info.styled, info.mask, info.activeImage, info.stats,
    info.forestField,
  );
  world.onChunkTextureUpdated(info.key, info.tile, info.activeImage, info.mask, info.forestField);
});

function setMode(next: 'terrain' | 'diorama'): void {
  mode = next;
  resetPlayerWaterState();
  resetUnderwaterVisuals();
  const isTerrain = mode === 'terrain';
  if (playingGenerated) {
    heightfieldWorld.setVisible(isTerrain);
    chunkManager.setVisible(false);
    world.setTerrainMode(isTerrain);
  } else {
    heightfieldWorld.setVisible(false);
    chunkManager.setVisible(isTerrain);
    world.setTerrainMode(isTerrain);
  }
  testScene.setVisible(!isTerrain);
  hud.setModeLabel(isTerrain);
  if (isTerrain) {
    const sp = playingGenerated ? heightfieldWorld.getSafeSpawnPoint() : latLonToWorld(origin.lat, origin.lon, origin);
    player.x = sp.x;
    player.z = sp.z;
    player.waitingForTerrain = sampler.heightAt(sp.x, sp.z) === null;
    if (!player.waitingForTerrain) player.y = (sampler.heightAt(sp.x, sp.z) ?? 0) + CONFIG.PLAYER_EYE_HEIGHT_M;
    controls.pitch = -0.05;
    controls.yaw = 0.4;
    if (!playingGenerated) chunkManager.update(player.x, player.z);
  } else {
    player.x = 0.8;
    player.y = CONFIG.PLAYER_EYE_HEIGHT_M + 0.1;
    player.z = -1.6;
    player.vy = 0;
    player.grounded = true;
    player.waitingForTerrain = false;
    controls.flyMode = false;
    controls.yaw = 0.08;
    controls.pitch = -0.05;
    hud.setWaiting(false);
    hud.setStatus('Diorama mode — inspect PS2-era daylight, shadows & dithering');
  }
  document.body.dataset.mode = mode;
}

function loadLocation(raw: string): void {
  const parsed = parseCoordinates(raw);
  if (!parsed) { hud.setError('Invalid coordinates'); return; }
  hud.setError(null);
  playingGenerated = false;
  resetPlayerWaterState();
  resetUnderwaterVisuals();
  world.setWaterSampleProvider(null);
  world.vegetation.setWaterExclusion(null);
  heightfieldWorld.clear();
  heightfieldWorld.setVisible(false);
  origin = createWorldOrigin(parsed.lat, parsed.lon, CONFIG.CHUNK_ZOOM);
  const start = latLonToWorld(parsed.lat, parsed.lon, origin);
  world.resetForOrigin();
  syncGladeUniforms([]);
  syncRedwoodUniforms([]);
  pendingStreamedRedwoodCheck = true;
  chunkManager.setOrigin(origin);
  player.x = start.x;
  player.z = start.z;
  player.vy = 0;
  player.waitingForTerrain = true;
  player.grounded = false;
  hud.setCoordInputValue(`${parsed.lat.toFixed(6)}, ${parsed.lon.toFixed(6)}`);
  if (mode !== 'terrain') setMode('terrain');
  else chunkManager.setVisible(true);
  chunkManager.update(player.x, player.z);
  hud.setStatus(`Loading ${parsed.lat.toFixed(5)}, ${parsed.lon.toFixed(5)}...`);
}

function toggleSnapAffine(): void {
  CONFIG.ENABLE_VERTEX_SNAP = !CONFIG.ENABLE_VERTEX_SNAP;
  CONFIG.ENABLE_AFFINE_WARP = CONFIG.ENABLE_VERTEX_SNAP;
  sharedUniforms.uSnapEnabled.value = CONFIG.ENABLE_VERTEX_SNAP ? 1.0 : 0.0;
  sharedUniforms.uAffineEnabled.value = CONFIG.ENABLE_AFFINE_WARP ? 1.0 : 0.0;
  hud.setSnapLabel(CONFIG.ENABLE_VERTEX_SNAP);
}

function toggleAudio(): void {
  CONFIG.ENABLE_AUDIO = !CONFIG.ENABLE_AUDIO;
  audio.setEnabled(CONFIG.ENABLE_AUDIO);
  hud.setAudioLabel(CONFIG.ENABLE_AUDIO);
}

function toggleNaturalize(): void {
  CONFIG.ENABLE_NATURALIZE = !CONFIG.ENABLE_NATURALIZE;
  hud.setNaturalizeLabel(CONFIG.ENABLE_NATURALIZE);
  if (!playingGenerated) chunkManager.refreshNaturalize();
}

controls.onToggle('snap', toggleSnapAffine);
controls.onToggle('fps', () => { fpsVisible = !fpsVisible; hud.setPerfVisible(fpsVisible); });
controls.onToggle('pause', () => world.clock.togglePause());
controls.onToggle('timeDown', () => world.clock.stepScale(-1));
controls.onToggle('timeUp', () => world.clock.stepScale(1));
controls.onToggle('tuning', () => tuning.toggle());
controls.onToggle('biomes', () => biomePanel.toggle());
controls.onToggle('mute', toggleAudio);
controls.onToggle('naturalize', toggleNaturalize);
controls.onToggle('debug', () => hud.setDebugActive(tileDebug.toggle()));
controls.onToggle('mode', () => setMode(mode === 'terrain' ? 'diorama' : 'terrain'));
controls.onToggle('hud', () => hud.toggleCollapsed());

function handleResize(): void {
  renderer.setSize(Math.max(1, window.innerWidth), Math.max(1, window.innerHeight), true);
  camera.aspect = lowRes.width / lowRes.height;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', handleResize);
handleResize();

hud.setCoordInputValue(`${CONFIG.DEFAULT_LAT.toFixed(6)}, ${CONFIG.DEFAULT_LON.toFixed(6)}`);
hud.setSnapLabel(CONFIG.ENABLE_VERTEX_SNAP);
hud.setShadowModeLabel(CONFIG.SHADOW_MODE);
hud.setNaturalizeLabel(CONFIG.ENABLE_NATURALIZE);
hud.setBobLabel(CONFIG.ENABLE_HEAD_BOB);
hud.setAudioLabel(CONFIG.ENABLE_AUDIO);
hud.setAutoQualityLabel(CONFIG.ENABLE_AUTO_QUALITY);

applyOptions(userOptions);
showScreen('menu');

let rafId = 0;
let disposed = false;
let prevMs = performance.now();
let elapsed = 0;
let hudAccum = 0;
let smoothedFps = 60;
let smoothedFrameMs = 16.7;

// Rolling 5-second window of main-thread task durations (PerformanceObserver longtask + frame tick timing)
const taskHistory: Array<{ t: number; dur: number }> = [];
function recordTaskDuration(nowMs: number, durMs: number): void {
  taskHistory.push({ t: nowMs, dur: durMs });
  const cutoff = nowMs - 5000;
  while (taskHistory.length > 0 && taskHistory[0].t < cutoff) {
    taskHistory.shift();
  }
}
function getLongestTaskMs5s(nowMs: number): number {
  const cutoff = nowMs - 5000;
  while (taskHistory.length > 0 && taskHistory[0].t < cutoff) {
    taskHistory.shift();
  }
  let maxDur = 0;
  for (let i = 0; i < taskHistory.length; i++) {
    if (taskHistory[i].dur > maxDur) maxDur = taskHistory[i].dur;
  }
  return maxDur;
}

let longTaskObserver: PerformanceObserver | null = null;
if (typeof PerformanceObserver !== 'undefined') {
  try {
    longTaskObserver = new PerformanceObserver((list) => {
      const nowMs = performance.now();
      for (const entry of list.getEntries()) {
        recordTaskDuration(nowMs, entry.duration);
      }
    });
    longTaskObserver.observe({ entryTypes: ['longtask'] });
  } catch {
    longTaskObserver = null;
  }
}

function afterDraw(cb: () => void): void {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    if (disposed) return;
    if (sync && gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.UNSIGNALED) {
      rafId = window.setTimeout(poll, 5);
    } else {
      if (sync) gl.deleteSync(sync);
      rafId = window.setTimeout(cb, 80);
    }
  };
  rafId = window.setTimeout(poll, 5);
}

const _forestFogTint = new THREE.Color(0x1f2d21);
const _gladeFogColor = new THREE.Color(0xf5d694);
const _gladeHemiSky = new THREE.Color(0xbfd9ff);
const _gladeHemiGround = new THREE.Color(0x9ea846);
const _gladeSunColor = new THREE.Color(0xffe49c);
const _redwoodFogColor = new THREE.Color(0x7d9699);
const _redwoodHemiSky = new THREE.Color(0xa6c0c8);
const _redwoodHemiGround = new THREE.Color(0x524030);
const _uwFogColor = new THREE.Color(CONFIG.UNDERWATER_FOG_COLOR);
const _uwDeepColor = new THREE.Color(0x061b24);
const _uwNightColor = new THREE.Color(0x02080e);
const _waterQuery = (wx: number, wz: number) => heightfieldWorld.getWaterAt(wx, wz);
const _forestEnv: ForestCollisionEnv = {
  collectTrunks: (px, pz, rad, out) => {
    world.vegetation.collectNearbyTrunks(px, pz, rad, out);
    world.collectRedwoodTrunks(px, pz, rad, out);
  },
  shrubDensityAt: (px, pz) => world.vegetation.sampleForestAt(px, pz)?.shrubDensity ?? 0,
};

function tick(): void {
  if (disposed) return;

  // Skip main game rendering when in Main Menu or Map Generator so preview gets full GPU headroom
  if (appScreen !== 'game') {
    prevMs = performance.now();
    rafId = window.setTimeout(tick, 120);
    return;
  }

  const now = performance.now();
  const rawFrameMs = Math.max(0.01, now - prevMs);
  const dt = Math.min(0.1, Math.max(0.001, rawFrameMs / 1000));
  prevMs = now;
  elapsed += dt;
  smoothedFps = smoothedFps * 0.9 + (1 / dt) * 0.1;
  smoothedFrameMs = smoothedFrameMs * 0.85 + rawFrameMs * 0.15;

  if (mode === 'terrain') {
    stepPlayer(
      player,
      controls,
      sampler,
      CONFIG,
      dt,
      undefined,
      _forestEnv,
      playingGenerated ? _waterQuery : undefined,
    );
    if (playingGenerated) {
      heightfieldWorld.clampToWorldBorder(player);
      heightfieldWorld.update(player.x, player.z, dt);
      hud.setWaiting(false);
    } else {
      chunkManager.update(player.x, player.z);
      hud.setWaiting(player.waitingForTerrain);
      if (pendingStreamedRedwoodCheck && sampler.heightAt(player.x, player.z) !== null) {
        pendingStreamedRedwoodCheck = false;
        const treeLineM = estimateTreeLineM(origin.lat);
        const sites = findStreamedRedwoodBasinNear(
          origin.lat,
          origin.lon,
          (x, z) => sampler.heightAt(x, z),
          treeLineM,
          world.getSunnyGlades().map((g) => ({ x: g.cx, z: g.cz })),
          false,
        );
        if (sites.length > 0) syncRedwoodUniforms(sites);
      }
    }
  } else {
    stepPlayer(player, controls, sampler, CONFIG, dt, 0);
    testScene.update(elapsed);
  }

  _playerVec.set(player.x, player.y + (player.bobOffsetY ?? 0), player.z);
  camera.position.copy(_playerVec);
  camera.rotation.y = controls.yaw;
  camera.rotation.x = controls.pitch;

  // Waterline transition with ±3 cm hysteresis so bobbing at the surface never flickers
  const wasCamUnderwater = camUnderwater;
  if (mode === 'terrain' && playingGenerated) {
    const camWater = heightfieldWorld.getWaterAt(_playerVec.x, _playerVec.z);
    if (camUnderwater) {
      if (!camWater || _playerVec.y > camWater.surfaceY + 0.03) {
        camUnderwater = false;
      } else {
        camWaterSurfaceY = camWater.surfaceY;
      }
    } else if (camWater && _playerVec.y < camWater.surfaceY - 0.03) {
      camUnderwater = true;
      camWaterSurfaceY = camWater.surfaceY;
    }
  } else {
    camUnderwater = false;
  }

  sharedUniforms.uCameraPos.value.copy(_playerVec);
  const activeLat = playingGenerated
    ? (heightfieldWorld.loadedMap?.params.lat ?? origin.lat)
    : origin.lat;
  sharedUniforms.uTreeLineM.value = estimateTreeLineM(activeLat);
  sharedUniforms.uBaseElevation.value = playingGenerated
    ? (heightfieldWorld.loadedMap?.minElev ?? 0)
    : chunkManager.getBaseElevation();
  sharedUniforms.uForestMidRadiusM.value = CONFIG.FOREST_MID_RADIUS_M;

  const wf = world.updateFrame(dt, elapsed, camera, _playerVec, origin, mode === 'terrain');
  const pal = wf.palette;
  const fogScale = Math.max(0.25, CONFIG.FOG_DENSITY);
  lastGoldenHourFactor = wf.goldenHourFactor;
  lastSunElevDeg = wf.celestial.sunElevationDeg;
  lastActiveGladeId = wf.activeGladeId;
  lastActiveRedwoodId = wf.activeRedwoodId;
  sharedUniforms.uGladeGolden.value = wf.goldenHourFactor;

  const groundAtPlayer = mode === 'terrain' ? sampler.heightAt(player.x, player.z) : null;
  const canopyHeightFade =
    groundAtPlayer !== null ? clamp(1 - (player.y - groundAtPlayer - 10) / 22, 0, 1) : 0;
  const canopyDim =
    mode === 'terrain' && CONFIG.ENABLE_DENSE_FOREST
      ? clamp((wf.forestCover - 0.30) / 0.60, 0, 1) * canopyHeightFade
      : 0;

  fog.color.setHex(pal.fog).lerp(_forestFogTint, canopyDim * 0.42 * (1 - wf.celestial.nightFactor * 0.6));
  const baseFogNear = (mode === 'terrain' ? CONFIG.FOG_START_M : 14) / fogScale;
  const baseFogFar = (mode === 'terrain' ? CONFIG.FOG_END_M : 68) / fogScale;
  fog.near = baseFogNear * (1 - canopyDim * 0.72);
  fog.far = baseFogFar * (1 - canopyDim * 0.48);
  hemi.color.setHex(pal.ambientSky);
  hemi.groundColor.setHex(pal.ambientGround);
  hemi.intensity = pal.ambientIntensity * tuningState.ambientScale * (1 - canopyDim * 0.24);
  sun.color.setHex(pal.lightColor);
  sun.intensity = pal.lightIntensity * tuningState.sunScale * (1 - canopyDim * 0.38);

  if (!camUnderwater && wf.redwoodAura > 0.005) {
    const rw = wf.redwoodAura;
    const dayMistFade = 1 - wf.celestial.nightFactor * 0.62;
    fog.color.lerp(_redwoodFogColor, rw * 0.44 * dayMistFade);
    fog.near = lerp(fog.near, Math.min(fog.near, 42), rw * 0.52);
    fog.far = lerp(fog.far, Math.min(fog.far, 285), rw * 0.40);
    hemi.color.lerp(_redwoodHemiSky, rw * 0.40 * dayMistFade);
    hemi.groundColor.lerp(_redwoodHemiGround, rw * 0.48);
    hemi.intensity *= 1 - rw * 0.08;
    sun.intensity *= 1 - rw * 0.14;
  }

  if (!camUnderwater && wf.gladeAura > 0.005) {
    const ga = wf.gladeAura;
    fog.color.lerp(_gladeFogColor, ga * 0.48);
    fog.near = lerp(fog.near, Math.max(fog.near, 110), ga * 0.45);
    fog.far = lerp(fog.far, Math.max(fog.far, 580), ga * 0.28);
    hemi.color.lerp(_gladeHemiSky, ga * 0.42);
    hemi.groundColor.lerp(_gladeHemiGround, ga * 0.55);
    hemi.intensity *= 1 + ga * 0.28;
    sun.color.lerp(_gladeSunColor, ga * 0.48);
    sun.intensity *= 1 + ga * 0.24;
    post.setGladeAura(ga);
  } else {
    post.setGladeAura(0);
  }
  (scene.background as THREE.Color).copy(fog.color);

  if (camUnderwater) {
    const camDepth = Math.max(0, camWaterSurfaceY - _playerVec.y);
    const depthT = clamp(camDepth / Math.max(1, CONFIG.UNDERWATER_ABSORPTION_DEPTH_M), 0, 1);
    _uwFogColor
      .setHex(CONFIG.UNDERWATER_FOG_COLOR)
      .lerp(_uwDeepColor, depthT * 0.78)
      .lerp(_uwNightColor, wf.celestial.nightFactor * 0.75);
    fog.color.copy(_uwFogColor);
    fog.near = CONFIG.UNDERWATER_FOG_NEAR_M * (1 - depthT * 0.42);
    fog.far = Math.max(8, CONFIG.UNDERWATER_FOG_FAR_M * (1 - depthT * 0.40 - wf.celestial.nightFactor * 0.26));
    (scene.background as THREE.Color).copy(_uwFogColor);
    hemi.intensity *= 0.85 - depthT * 0.28;
    sun.intensity *= 0.78 - depthT * 0.35;

    sharedUniforms.uUnderwater.value = 1.0;
    sharedUniforms.uWaterSurfaceY.value = camWaterSurfaceY;
    sharedUniforms.uUnderwaterTime.value = elapsed;
    sharedUniforms.uUnderwaterNight.value = wf.celestial.nightFactor;
    post.setUnderwater(1.0, camDepth, wf.celestial.nightFactor, CONFIG);
    audio.setUnderwater(true, camDepth);

    if (!wasCamUnderwater) {
      underwaterFx.spawnBubbles(_playerVec.x, _playerVec.y - 0.15, _playerVec.z, 18, 0.55);
    }
    underwaterFx.update(dt, elapsed, true, _playerVec, camWaterSurfaceY, player.moveSpeed ?? 0, wf.celestial.nightFactor);
  } else {
    if (wasCamUnderwater) {
      audio.playSurfaceGasp();
      resetUnderwaterVisuals();
    } else {
      sharedUniforms.uUnderwater.value = 0;
      post.setUnderwater(0, 0, 0, CONFIG);
      underwaterFx.update(dt, elapsed, false, _playerVec, 0, 0, 0);
    }
  }

  sharedUniforms.uCloudShadowOffset.value.copy(world.sky.getCloudShadowOffset());
  sharedUniforms.uCloudCoverage.value = wf.weather.cloudCoverage;
  sharedUniforms.uCloudShadowsOn.value = CONFIG.ENABLE_CLOUDS && CONFIG.ENABLE_CLOUD_SHADOWS ? 1.0 : 0.0;

  lightPool.update(
    _playerVec,
    world.sky.getSunDirection(),
    wf.celestial.nightFactor,
    CONFIG,
  );
  audio.update(dt, wf.weather.windSpeed, wf.celestial.nightFactor, wf.waterDistM, wf.gladeAura, wf.redwoodAura);
  if (player.splashEvent && player.splashEvent > 0) {
    audio.playSplash(player.splashEvent);
    if (camUnderwater || player.swimming) {
      underwaterFx.spawnBubbles(_playerVec.x, _playerVec.y - 0.25, _playerVec.z, Math.round(10 + player.splashEvent * 18), 0.65);
    }
  }
  if (player.strokeEvent) {
    audio.playSwimStroke();
    if (camUnderwater) {
      underwaterFx.spawnBubbles(_playerVec.x, _playerVec.y - 0.25, _playerVec.z, 6, 0.35);
    }
  }
  if (player.stepEvent) {
    const surf: FootstepSurface =
      mode === 'diorama'
        ? 'asphalt'
        : playingGenerated && player.wading
          ? 'splash'
          : player.slopeDeg > 28
            ? 'rock'
            : 'grass';
    audio.playFootstep(surf, controls.input.run);
  }

  const qChanged = qualityGuard.sample(dt, CONFIG.ENABLE_AUTO_QUALITY && !isSoftwareGl);
  if (qChanged) {
    CONFIG.ENABLE_LIFE = qChanged.lifeEnabled;
    CONFIG.CLOUD_DETAIL_LEVEL = qChanged.cloudDetailLevel;
    CONFIG.SHADOW_MODE = qChanged.shadowMode;
    CONFIG.DRAW_RADIUS_CHUNKS = qChanged.drawRadius;
    world.sky.setCloudDetailLevel(qChanged.cloudDetailLevel);
    world.vegetation.setQualityScale(qChanged.forestDensityScale, qChanged.forestRadiusScale);
    lightPool.configureShadows(CONFIG, isSoftwareGl);
    hud.setShadowModeLabel(CONFIG.SHADOW_MODE);
    const nw = Math.round(CONFIG.INTERNAL_W * qChanged.resScale);
    const nh = Math.round(CONFIG.INTERNAL_H * qChanged.resScale);
    lowRes.resize(nw, nh);
    sharedUniforms.uResolution.value.set(nw, nh);
    post.updateConfig(CONFIG);
    if (!playingGenerated) chunkManager.applyConfig(CONFIG);
  }

  post.setTime(elapsed);
  post.setFrameExposure(pal.exposure * CONFIG.EXPOSURE_LIFT);
  renderer.setRenderTarget(lowRes.target);
  renderer.clear();
  renderer.render(scene, camera);
  const sceneTris = renderer.info.render.triangles;
  const sceneCalls = renderer.info.render.calls;
  post.render(renderer, renderer.domElement.width, renderer.domElement.height);

  const tickEndMs = performance.now();
  recordTaskDuration(tickEndMs, tickEndMs - now);

  hudAccum += dt;
  if (hudAccum >= 0.25) {
    hudAccum = 0;
    const over = sceneTris > CONFIG.MAX_TRIANGLES_BUDGET || sceneCalls > CONFIG.MAX_DRAW_CALLS_BUDGET;
    const vc = wf.vegetationCounts;
    const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    const forestTag = mode === 'terrain' ? `tr:${fmtK(vc.nearTrees)}/${fmtK(vc.midClumps)}` : undefined;
    hud.setPerf(
      smoothedFps, sceneTris, sceneCalls, `${lowRes.width}x${lowRes.height}`,
      lightPool.getShadowInfo(wf.blobCount, wf.celestial.nightFactor), over, forestTag,
      {
        frameMs: smoothedFrameMs,
        maxTaskMs: getLongestTaskMs5s(tickEndMs),
        gpuName: gpuRendererName,
        isSoftwareGl,
      },
    );
    hud.setClockState(wf.clock);
    tuning.syncReadouts();
    if (biomePanel.isOpen()) refreshBiomePanelDistances();
    if (mode === 'terrain') {
      const ll = worldToLatLon(player.x, player.z, origin);
      if (playingGenerated && heightfieldWorld.loadedMap) {
        const m = heightfieldWorld.loadedMap;
        const stateTag = controls.flyMode
          ? ' · FLY'
          : player.swimming
            ? ' · SWIM'
            : player.wading
              ? ' · WADE'
              : '';
        hud.setStatus(
          `${ll.lat.toFixed(5)}, ${ll.lon.toFixed(5)} · ${player.y.toFixed(0)}m · ${m.params.mapSizeKm}×${m.params.mapSizeKm}km (${heightfieldWorld.chunkCount} chunks)${stateTag}`,
        );
      } else {
        const cs = chunkManager.stats;
        hud.setStatus(
          `${ll.lat.toFixed(5)}, ${ll.lon.toFixed(5)} · ${player.y.toFixed(0)}m · ${cs.loadedChunks} chunks (${cs.pendingChunks} loading)${controls.flyMode ? ' · FLY' : ''}${cs.fallbackUsed ? ' · fallback' : ''}`,
        );
      }
    }
    document.body.dataset.waiting = player.waitingForTerrain ? '1' : '0';
    document.body.dataset.chunks = String(playingGenerated ? heightfieldWorld.chunkCount : chunkManager.stats.loadedChunks);
    document.body.dataset.time = wf.clock.formattedTime;
  }

  if (isSoftwareGl) afterDraw(tick);
  else rafId = requestAnimationFrame(tick);
}

if (isSoftwareGl) afterDraw(tick);
else rafId = requestAnimationFrame(tick);

window.addEventListener('beforeunload', () => {
  disposed = true;
  cancelAnimationFrame(rafId);
  clearTimeout(rafId);
  longTaskObserver?.disconnect();
  window.removeEventListener('resize', handleResize);
  window.removeEventListener('pointerdown', unlockAudio);
  window.removeEventListener('keydown', unlockAudio);
  mainMenu.dispose(); optionsPanel.dispose(); loadMapPanel.dispose(); mapGenerator.dispose();
  controls.dispose(); world.dispose(); lightPool.dispose(); chunkManager.dispose();
  heightfieldWorld.dispose();
  underwaterFx.dispose();
  testScene.dispose(); audio.dispose(); tuning.dispose(); biomePanel.dispose(); tex.dispose();
  lowRes.dispose(); post.dispose(); hud.dispose(); tileDebug.dispose();
  renderer.dispose();
});
