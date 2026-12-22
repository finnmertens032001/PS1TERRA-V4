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
import { clamp } from './core/math';
import { QualityGuard } from './core/quality';
import { PostProcessPass } from './style/postProcess';
import { createPsxSharedUniforms } from './style/psxShaderChunks';
import { LowResTarget } from './style/renderTarget';
import { createTexturePack } from './textures/pack';
import { ChunkManager } from './terrain/chunkManager';
import { HeightSampler } from './terrain/heightSampler';
import { HeightfieldWorld } from './terrain/heightfieldWorld';
import type { GeneratedMapData } from './terrain/mapTypes';
import { loadOptions, saveOptions, type GameOptions } from './storage/optionsStore';
import { LightPool } from './world/lightPool';
import { createTestScene } from './world/testScene';
import { WorldManager } from './world/worldManager';
import { PlayerControls } from './player/controls';
import { stepPlayer, type ForestCollisionEnv, type PlayerState } from './player/collision';
import { HudOverlay } from './ui/hud';
import { TileDebugOverlay } from './ui/debugTiles';
import { TuningPanel, type TuningState } from './ui/tuningPanel';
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
);
heightfieldWorld.setVisible(false);

const world = new WorldManager(scene, chunkManager, sampler, tex, CONFIG);
sharedUniforms.uCloudShadowTex.value = world.sky.getCloudShadowTex();
sharedUniforms.uCloudShadowScale.value = world.sky.getCloudShadowScale();
sharedUniforms.uTreeLineM.value = CONFIG.TREE_LINE_M;
sharedUniforms.uForestMidRadiusM.value = CONFIG.FOREST_MID_RADIUS_M;
world.sky.setCloudDetailLevel(CONFIG.CLOUD_DETAIL_LEVEL);

const lightPool = new LightPool(scene, renderer, sun, CONFIG.MAX_POINT_LIGHTS);
lightPool.configureShadows(CONFIG, isSoftwareGl);
const testScene = createTestScene(scene, {
  ground: tex.ground, walls: tex.walls, props: tex.props, foliage: tex.foliage,
  bark: tex.bark, lampGlow: tex.sky.lampGlow, shared: sharedUniforms,
});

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
  onCycleShadows: () => {
    const idx = (SHADOW_ORDER.indexOf(CONFIG.SHADOW_MODE) + 1) % SHADOW_ORDER.length;
    CONFIG.SHADOW_MODE = SHADOW_ORDER[idx];
    lightPool.configureShadows(CONFIG, isSoftwareGl);
    hud.setShadowModeLabel(CONFIG.SHADOW_MODE);
  },
  onToggleCarve: () => {
    CONFIG.ENABLE_RIVER_CARVING = !CONFIG.ENABLE_RIVER_CARVING;
    hud.setCarveLabel(CONFIG.ENABLE_RIVER_CARVING);
    if (!playingGenerated) chunkManager.rebuildAllMeshes();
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
  onToggleRoads3d: () => {
    CONFIG.ENABLE_OSM_ROADS_3D = !CONFIG.ENABLE_OSM_ROADS_3D;
    hud.setRoads3dLabel(CONFIG.ENABLE_OSM_ROADS_3D);
    if (!playingGenerated) world.applyOsmVisibilityFlags();
  },
  onToggleBuildings3d: () => {
    CONFIG.ENABLE_OSM_BUILDINGS_3D = !CONFIG.ENABLE_OSM_BUILDINGS_3D;
    hud.setBuildings3dLabel(CONFIG.ENABLE_OSM_BUILDINGS_3D);
    if (!playingGenerated) world.applyOsmVisibilityFlags();
  },
});

const tuning = new TuningPanel(hudRoot, CONFIG, tuningState, {
  onChange: () => post.updateConfig(CONFIG),
  onNaturalizeChange: () => { if (!playingGenerated) chunkManager.refreshNaturalize(); },
  onForestChange: () => {
    sharedUniforms.uForestMidRadiusM.value = CONFIG.FOREST_MID_RADIUS_M;
    if (!playingGenerated) world.applyForestConfig();
  },
  onTimeJump: (h) => world.clock.setTime(h),
  onCloudCoverage: (cov) => world.weather.setCoverageOverride(cov),
  getTimeHour: () => world.clock.getState().hour,
  getCloudCoverage: () => world.weather.getState().cloudCoverage,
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

const loadMapPanel = new LoadMapPanel(document.body, {
  onLoadMap: (data) => {
    loadMapPanel.hide();
    startGeneratedMap(data);
  },
  onBack: () => {
    loadMapPanel.hide();
    if (appScreen === 'menu') mainMenu.show();
  },
});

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

  if (next === 'menu') {
    if (document.pointerLockElement) document.exitPointerLock?.();
    controls.enabled = false;
    controls.clearInputs();
    hud.setVisible(false);
    canvasRoot.classList.add('hidden');
    mapGenerator.hide();
    mainMenu.show();
  } else if (next === 'generator') {
    if (document.pointerLockElement) document.exitPointerLock?.();
    controls.enabled = false;
    controls.clearInputs();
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
  world.vegetation.setChunkField('hf', -data.halfM, -data.halfM, data.sizeM, forestField);

  const groundY = sampler.heightAt(0, 0) ?? data.minElev;
  player.x = 0;
  player.z = 0;
  player.y = groundY + CONFIG.PLAYER_EYE_HEIGHT_M + 0.5;
  player.vy = 0;
  player.grounded = false;
  player.waitingForTerrain = false;
  controls.yaw = 0.25;
  controls.pitch = -0.06;
  controls.flyMode = false;

  hud.setModeLabel(true);
  hud.setWaiting(false);
  hud.setCoordInputValue(`${data.params.lat.toFixed(6)}, ${data.params.lon.toFixed(6)}`);
  hud.setStatus(`${data.params.mapSizeKm}×${data.params.mapSizeKm} km map · ${data.lakes.length} lakes · ${data.rivers.length} rivers`);
  document.body.dataset.mode = 'generated';
  showScreen('game');
}

world.onOsmStatusChange((key, status) => tileDebug.setOsmStatus(key, status));

chunkManager.onChunkReady((info) => {
  if (playingGenerated) return;
  tileDebug.showTile(
    info.key, info.dem, info.raw, info.styled, info.mask, info.activeImage, info.stats,
    world.getOsmStatus(info.key), info.forestField,
  );
  world.onChunkReady(info.key, info.tile, info.activeImage, info.mask, info.forestField);
});
chunkManager.onChunkTextureUpdated((info) => {
  if (playingGenerated) return;
  tileDebug.showTile(
    info.key, info.dem, info.raw, info.styled, info.mask, info.activeImage, info.stats,
    world.getOsmStatus(info.key), info.forestField,
  );
  world.onChunkTextureUpdated(info.key, info.tile, info.activeImage, info.mask, info.forestField);
});

function setMode(next: 'terrain' | 'diorama'): void {
  mode = next;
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
    const sp = playingGenerated ? { x: 0, z: 0 } : latLonToWorld(origin.lat, origin.lon, origin);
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
  heightfieldWorld.clear();
  heightfieldWorld.setVisible(false);
  origin = createWorldOrigin(parsed.lat, parsed.lon, CONFIG.CHUNK_ZOOM);
  const start = latLonToWorld(parsed.lat, parsed.lon, origin);
  world.resetForOrigin();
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
hud.setCarveLabel(CONFIG.ENABLE_RIVER_CARVING);
hud.setNaturalizeLabel(CONFIG.ENABLE_NATURALIZE);
hud.setRoads3dLabel(CONFIG.ENABLE_OSM_ROADS_3D);
hud.setBuildings3dLabel(CONFIG.ENABLE_OSM_BUILDINGS_3D);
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
const _forestEnv: ForestCollisionEnv = {
  collectTrunks: (px, pz, rad, out) => world.vegetation.collectNearbyTrunks(px, pz, rad, out),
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
    stepPlayer(player, controls, sampler, CONFIG, dt, undefined, _forestEnv);
    if (playingGenerated) {
      heightfieldWorld.clampToWorldBorder(player);
      heightfieldWorld.update(player.x, player.z, dt);
      hud.setWaiting(false);
    } else {
      chunkManager.update(player.x, player.z);
      hud.setWaiting(player.waitingForTerrain);
    }
  } else {
    stepPlayer(player, controls, sampler, CONFIG, dt, 0);
    testScene.update(elapsed);
  }

  _playerVec.set(player.x, player.y + (player.bobOffsetY ?? 0), player.z);
  camera.position.copy(_playerVec);
  camera.rotation.y = controls.yaw;
  camera.rotation.x = controls.pitch;

  sharedUniforms.uCameraPos.value.copy(_playerVec);
  sharedUniforms.uTreeLineM.value = CONFIG.TREE_LINE_M;
  sharedUniforms.uBaseElevation.value = playingGenerated
    ? (heightfieldWorld.loadedMap?.minElev ?? 0)
    : chunkManager.getBaseElevation();
  sharedUniforms.uForestMidRadiusM.value = CONFIG.FOREST_MID_RADIUS_M;

  const wf = world.updateFrame(dt, elapsed, camera, _playerVec, origin, mode === 'terrain');
  const pal = wf.palette;
  const fogScale = Math.max(0.25, CONFIG.FOG_DENSITY);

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
  (scene.background as THREE.Color).copy(fog.color);
  hemi.color.setHex(pal.ambientSky);
  hemi.groundColor.setHex(pal.ambientGround);
  hemi.intensity = pal.ambientIntensity * tuningState.ambientScale * (1 - canopyDim * 0.24);
  sun.color.setHex(pal.lightColor);
  sun.intensity = pal.lightIntensity * tuningState.sunScale * (1 - canopyDim * 0.38);

  sharedUniforms.uCloudShadowOffset.value.copy(world.sky.getCloudShadowOffset());
  sharedUniforms.uCloudCoverage.value = wf.weather.cloudCoverage;
  sharedUniforms.uCloudShadowsOn.value = CONFIG.ENABLE_CLOUDS && CONFIG.ENABLE_CLOUD_SHADOWS ? 1.0 : 0.0;

  lightPool.update(
    _playerVec,
    world.sky.getSunDirection(),
    mode === 'terrain' && !playingGenerated ? world.getLampAnchors() : [],
    wf.celestial.lampFactor,
    wf.celestial.nightFactor,
    CONFIG,
  );
  audio.update(dt, wf.weather.windSpeed, wf.celestial.nightFactor, wf.waterDistM);
  if (player.stepEvent) {
    const surf: FootstepSurface = mode === 'diorama' ? 'asphalt' : player.slopeDeg > 28 ? 'rock' : 'grass';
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
    if (mode === 'terrain') {
      const ll = worldToLatLon(player.x, player.z, origin);
      if (playingGenerated && heightfieldWorld.loadedMap) {
        const m = heightfieldWorld.loadedMap;
        hud.setStatus(
          `${ll.lat.toFixed(5)}, ${ll.lon.toFixed(5)} · ${player.y.toFixed(0)}m · ${m.params.mapSizeKm}×${m.params.mapSizeKm}km (${heightfieldWorld.chunkCount} chunks)${controls.flyMode ? ' · FLY' : ''}`,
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
  testScene.dispose(); audio.dispose(); tuning.dispose(); tex.dispose();
  lowRes.dispose(); post.dispose(); hud.dispose(); tileDebug.dispose();
  renderer.dispose();
});
