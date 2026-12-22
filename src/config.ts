/**
 * Central configuration for Real Terrain Walker PSX.
 * Every visual feature, budget limit, and tunable constant lives here with a one-line perf comment.
 */

export type ShadowMode = 'OFF' | 'BLOB' | 'REAL';

export interface DayKeyframeConfig {
  elevationDeg: number;
  zenith: number;
  horizon: number;
  fog: number;
  lightColor: number;
  lightIntensity: number;
  ambientSky: number;
  ambientGround: number;
  ambientIntensity: number;
  exposure: number;
}

export interface AppConfig {
  INTERNAL_W: number;                  // Low-res framebuffer width (px). Lower = faster fillrate.
  INTERNAL_H: number;                  // Low-res framebuffer height (px). Lower = faster fillrate.
  CHUNK_ZOOM: number;                  // Web Mercator zoom for terrain chunks (~3.4 km at z=13).
  DRAW_RADIUS_CHUNKS: number;          // Streaming radius in tiles. Quadratic vertex/fetch cost.
  LOD_NEAR_M: number;                  // High-LOD cutoff (m). Higher = more triangles.
  LOD_MID_M: number;                   // Medium-LOD cutoff (m). Higher = more triangles.
  LOD_HYSTERESIS_M: number;            // Deadband (m) stopping LOD flapping. Free.
  LOD_SEGMENTS: [number, number, number]; // Grid subdivisions per LOD. Quadratic tri cost.
  CHUNK_SKIRT_DEPTH_M: number;         // Downward edge skirt depth (m). Negligible vertex cost.
  SAT_TEX_SIZE: number;                // Stylized satellite tile size (px). One-time CPU cost.
  ENABLE_HIRES_IMAGERY: boolean;       // 4x4 z15 imagery upgrade (~3 m/px). Heavy network/CPU cost.
  DITHER_STRENGTH: number;             // Ordered Bayer 4x4 strength (0..1). Free (1 quad pass).
  QUANTIZE_BITS: number;               // Color quantization bits/channel (6 = smooth PS2/PS1). Free.
  EXPOSURE_LIFT: number;               // Extra multiplier on top of palette exposure. Free.
  GAMMA_LIFT: number;                  // Display gamma lift (<1 brightens midtones). Free.
  SATURATION: number;                  // Post-process saturation boost (1.2 = +20% lively color). Free.
  FILM_GRAIN_STRENGTH: number;         // Subtle film noise amplitude (<=0.03). Free.
  FOG_DENSITY: number;                 // Multiplier on fog reach (1.0 = default aerial haze). Free.
  FOG_START_M: number;                 // Distance fog start (m). Free.
  FOG_END_M: number;                   // Distance fog end (m). Free.
  FOG_COLOR: number;                   // Runtime fallback fog hex. Free.
  ENABLE_VERTEX_SNAP: boolean;         // PS1 clip-space vertex snapping toggle. Negligible.
  ENABLE_AFFINE_WARP: boolean;         // PS1 affine UV warping toggle. Negligible.
  ENABLE_AUTO_QUALITY: boolean;        // Auto-quality shedding when FPS drops. Free.
  ENABLE_RELIEF_BOOST: boolean;        // Vertical exaggeration toggle. Build-time only.
  RELIEF_BOOST_SCALE: number;          // Relief multiplier when enabled. Build-time only.
  ENABLE_RIVER_CARVING: boolean;       // OSM river gorge carving toggle. Rebuild-time only.
  RIVER_CARVE_DEPTH_M: number;         // Max river carve depth (m). Rebuild-time only.
  FPS_FALLBACK_THRESHOLD: number;      // FPS threshold for shedding quality. Free.
  FPS_FALLBACK_SECONDS: number;        // Sustained low-FPS duration before shedding. Free.
  TREE_LINE_M: number;                 // Alpine treeline elevation (m). Free.
  PLAYER_EYE_HEIGHT_M: number;         // Camera eye height (m). Free.
  WALK_SPEED_MPS: number;              // Walking speed (m/s). Free.
  RUN_SPEED_MPS: number;               // Sprint speed (m/s). Free.
  FLY_SPEED_MPS: number;               // Free-fly speed (m/s). Free.
  MAX_WALK_SLOPE_DEG: number;          // Max directly walkable slope. Free.
  SLIDE_SLOPE_DEG: number;             // Steep slope slide threshold. Free.
  DEFAULT_LAT: number;                 // Default start latitude. Free.
  DEFAULT_LON: number;                 // Default start longitude. Free.
  MAX_TRIANGLES_BUDGET: number;        // HUD budget warning threshold. Free.
  MAX_DRAW_CALLS_BUDGET: number;       // HUD budget warning threshold. Free.
  SAT_DESATURATE: number;              // Satellite desaturation (lower = greener/warmer). One-time.
  SAT_DITHER_STRENGTH: number;         // Satellite Bayer dither strength. One-time.
  ENABLE_NATURALIZE: boolean;          // Remove baked cities, roads, clouds & shadows from satellite tiles. One-time CPU cost.
  ENABLE_NATURALIZE_FARMLAND: boolean; // Remove rectangular farmland/crop fields & rewild into natural biomes. One-time CPU cost.
  NATURALIZE_CLOUD_STRENGTH: number;   // Cloud/shadow detection sensitivity (0..1). One-time CPU cost.
  NATURALIZE_URBAN_STRENGTH: number;   // Artificial surface heuristic sensitivity (0..1). One-time CPU cost.
  NATURALIZE_FARMLAND_STRENGTH: number; // Farmland region heuristic sensitivity (0..1). One-time CPU cost.
  ENABLE_OSM_ROADS_3D: boolean;        // Render 3D paved OSM roads & street lamps (default false).
  ENABLE_OSM_BUILDINGS_3D: boolean;    // Render 3D OSM buildings & chimney smoke (default false).

  // Dense 3-band streamed forest LOD
  ENABLE_DENSE_FOREST: boolean;        // Enable high-density 3-band streamed forests (near + mid + terrain shader).
  FOREST_DENSITY_SCALE: number;        // Forest density multiplier (0.2..1.8). Quadratic near-band tree count.
  FOREST_NEAR_RADIUS_M: number;        // Individual crossed-card tree + trunk cutoff (m). High vert/fill cost.
  FOREST_MID_RADIUS_M: number;         // Multi-tree clump billboard outer cutoff (m). Medium vert cost.
  MAX_NEAR_TREES: number;              // Hard cap on pooled near-band trees (~15-25k). Caps CPU/GPU cost.
  MAX_MID_CLUMPS: number;              // Hard cap on pooled mid-band clumps (~20-30k). Caps CPU/GPU cost.
  ENABLE_TREE_COLLISION: boolean;      // Trunk push-out & thick undergrowth movement slowdown. Free.

  // Phase A — Time of Day & Lighting
  DEFAULT_START_HOUR: number;          // Initial clock time (10:30 sunny morning). Free.
  DEFAULT_TIME_SCALE_INDEX: number;    // Index into [0,1,10,60,300,1500] (3 => 60x). Free.
  LAMP_ON_ELEVATION_DEG: number;       // Sun angle (deg) where street lamps/windows fade on. Free.
  DAY_KEYFRAMES: ReadonlyArray<DayKeyframeConfig>; // Elevation-driven lighting/sky palette. Free.

  // Phase B — Sky, Clouds, Stars, Water Glints
  ENABLE_CLOUDS: boolean;              // Toggle dual cumulus/cirrus sky planes. Low (2 planes).
  CLOUD_COVERAGE: number;              // Default drifting cloud coverage (0..1). Free.
  ENABLE_CLOUD_SHADOWS: boolean;       // Ground cloud-shadow multiply in terrain shader. Very low.
  ENABLE_STARS: boolean;               // Night starfield + Milky Way points. Very low (~700 pts).
  ENABLE_MILKY_WAY: boolean;           // Optional faint dithered Milky Way band. Very low.
  CLOUD_DETAIL_LEVEL: 0 | 1 | 2;       // 2=cumulus+cirrus+morph, 1=cumulus+cirrus, 0=off. Low.

  // Phase C — Shadows
  SHADOW_MODE: ShadowMode;             // OFF / BLOB / REAL (default BLOB). REAL is GPU-heavy.
  SHADOW_MAP_SIZE: 512 | 1024 | 2048;  // Hard directional shadow map res. Quadratic GPU cost.
  SHADOW_RADIUS_M: number;             // Shadow camera half-extent around player (m). Free.
  SHADOW_UPDATE_MOVE_M: number;        // Min player movement before re-baking shadow map. Saves GPU.
  SHADOW_UPDATE_DEG: number;           // Min sun move (deg) before re-baking shadow map. Saves GPU.
  MAX_BLOB_SHADOWS: number;            // Max instanced dithered ellipse blob decals. Very low.

  // Phase D — Life & Head-bob
  ENABLE_LIFE: boolean;                // Master toggle for birds, particles, mist, smoke. Low.
  ENABLE_BIRDS: boolean;               // Instanced pixel-sprite flocks/bats (<=20). Very low.
  MAX_BIRDS: number;                   // Cap on active birds/bats. Very low.
  ENABLE_PARTICLES: boolean;           // Butterflies/fireflies/pollen (<=200). Very low.
  MAX_PARTICLES: number;               // Cap on active ambient particles. Very low.
  ENABLE_MORNING_MIST: boolean;        // Low dawn valley/river mist billboards. Low.
  ENABLE_HEAD_BOB: boolean;            // Subtle walking camera bob. Free.

  // Phase E — Ambient Audio
  ENABLE_AUDIO: boolean;               // Synthesized Web Audio ambience toggle. Negligible CPU.
  AUDIO_VOLUME: number;                // Master ambience volume (0..1). Free.

  // Swimming, Wading & Underwater Visuals (generated maps)
  WADE_ANKLE_DEPTH_M: number;          // Ankle-deep threshold (m). Free.
  WADE_KNEE_DEPTH_M: number;           // Knee-deep threshold (m, ~70% speed). Free.
  WADE_WAIST_DEPTH_M: number;          // Waist-deep threshold (m, ~45% speed). Free.
  SWIM_ENTER_DEPTH_M: number;          // Water depth to begin swimming (m). Free.
  SWIM_EXIT_DEPTH_M: number;           // Water depth to return to wading (m, hysteresis). Free.
  SWIM_MAX_SPEED_MPS: number;          // Top default horizontal swim speed (m/s). Free.
  SWIM_FAST_SPEED_MPS: number;         // Fast swim speed when double-tapping W (m/s). Free.
  SWIM_VERTICAL_SPEED_MPS: number;     // Vertical swim speed (Space up / Shift down). Free.
  SWIM_ACCEL: number;                  // Swim acceleration responsiveness (m/s²). Free.
  SWIM_DRAG: number;                   // Water drag (1/s) controlling glide distance. Free.
  SWIM_BUOYANCY: number;               // Gentle upward buoyancy spring toward surface. Free.
  SWIM_HEAD_ABOVE_M: number;           // Idle eye height above surface (m). Free.
  SWIM_BOB_AMPLITUDE_M: number;        // Idle surface bob amplitude (m). Free.
  SWIM_BOB_SPEED: number;              // Idle surface bob frequency (rad/s). Free.
  SWIM_ENTRY_DAMP: number;             // Vertical speed retention on falling splashdown. Free.
  SWIM_FLOW_SCALE: number;             // River current push multiplier. Free.
  UNDERWATER_FOG_COLOR: number;        // Shallow blue-green underwater fog hex. Free.
  UNDERWATER_FOG_NEAR_M: number;       // Underwater fog start distance (m). Free.
  UNDERWATER_FOG_FAR_M: number;        // Underwater fog end distance (m). Free.
  UNDERWATER_WOBBLE_STRENGTH: number;  // Subtle underwater post-process UV wobble. Free.
  UNDERWATER_ABSORPTION_DEPTH_M: number; // Depth scale (m) for Beer-Lambert red-first fade. Free.
}

/** Sun-elevation keyframes matching sunny PS2-era daytime & readable blue night. */
export const DEFAULT_DAY_KEYFRAMES: ReadonlyArray<DayKeyframeConfig> = [
  {
    elevationDeg: -22,
    zenith: 0x0a1230, horizon: 0x1b2d56, fog: 0x1b2d56,
    lightColor: 0x9cb8ff, lightIntensity: 1.15,
    ambientSky: 0x5c7ec4, ambientGround: 0x334264, ambientIntensity: 1.45,
    exposure: 1.55,
  },
  {
    elevationDeg: -4,
    zenith: 0x2c4278, horizon: 0xda8456, fog: 0xc08262,
    lightColor: 0xffb070, lightIntensity: 1.05,
    ambientSky: 0x8ea4d6, ambientGround: 0x5e5244, ambientIntensity: 1.08,
    exposure: 1.32,
  },
  {
    elevationDeg: 3,
    zenith: 0x3f6cb4, horizon: 0xf0a668, fog: 0xdca67c,
    lightColor: 0xffc684, lightIntensity: 1.55,
    ambientSky: 0x9eb8e4, ambientGround: 0x6f624c, ambientIntensity: 1.08,
    exposure: 1.24,
  },
  {
    elevationDeg: 11,
    zenith: 0x4a88dc, horizon: 0xc4ddf2, fog: 0xc8deee,
    lightColor: 0xffe8c2, lightIntensity: 2.05,
    ambientSky: 0xb6d2f4, ambientGround: 0x82845e, ambientIntensity: 1.12,
    exposure: 1.20,
  },
  {
    elevationDeg: 26,
    zenith: 0x3f82df, horizon: 0xb6d6f2, fog: 0xc2daf0,
    lightColor: 0xfff0d2, lightIntensity: 2.25,
    ambientSky: 0xbad6f6, ambientGround: 0x8a8c62, ambientIntensity: 1.18,
    exposure: 1.18,
  },
  {
    elevationDeg: 58,
    zenith: 0x3578d8, horizon: 0xaad0f2, fog: 0xb8d6ee,
    lightColor: 0xfff6e2, lightIntensity: 2.40,
    ambientSky: 0xc0dcf8, ambientGround: 0x909266, ambientIntensity: 1.22,
    exposure: 1.16,
  },
];

export const DEFAULT_CONFIG: AppConfig = {
  INTERNAL_W: 640,
  INTERNAL_H: 360,
  CHUNK_ZOOM: 13,
  DRAW_RADIUS_CHUNKS: 1,
  LOD_NEAR_M: 2800,
  LOD_MID_M: 5800,
  LOD_HYSTERESIS_M: 350,
  LOD_SEGMENTS: [64, 32, 16],
  CHUNK_SKIRT_DEPTH_M: 4,
  SAT_TEX_SIZE: 256,
  ENABLE_HIRES_IMAGERY: false,
  DITHER_STRENGTH: 0.28,
  QUANTIZE_BITS: 6,
  EXPOSURE_LIFT: 1.04,
  GAMMA_LIFT: 0.90,
  SATURATION: 1.24,
  FILM_GRAIN_STRENGTH: 0.025,
  FOG_DENSITY: 1.0,
  FOG_START_M: 400,
  FOG_END_M: 3300,
  FOG_COLOR: 0xc8d8e4,
  ENABLE_VERTEX_SNAP: false,
  ENABLE_AFFINE_WARP: false,
  ENABLE_AUTO_QUALITY: true,
  ENABLE_RELIEF_BOOST: false,
  RELIEF_BOOST_SCALE: 1.45,
  ENABLE_RIVER_CARVING: false,
  RIVER_CARVE_DEPTH_M: 28,
  FPS_FALLBACK_THRESHOLD: 45,
  FPS_FALLBACK_SECONDS: 3,
  TREE_LINE_M: 1800,
  PLAYER_EYE_HEIGHT_M: 1.7,
  WALK_SPEED_MPS: 11,
  RUN_SPEED_MPS: 28,
  FLY_SPEED_MPS: 140,
  MAX_WALK_SLOPE_DEG: 42,
  SLIDE_SLOPE_DEG: 56,
  DEFAULT_LAT: 46.6535098,
  DEFAULT_LON: 25.0293113,
  // Pooled instanced forest (NEAR + MID bands, frustum-culled by 64m/128m cells) keeps draw calls ~10
  // while dense visible stands typically render 160k-260k triangles at 640x360.
  MAX_TRIANGLES_BUDGET: 280_000,
  MAX_DRAW_CALLS_BUDGET: 150,
  SAT_DESATURATE: 0.14,
  SAT_DITHER_STRENGTH: 0.28,
  ENABLE_NATURALIZE: true,
  ENABLE_NATURALIZE_FARMLAND: true,
  NATURALIZE_CLOUD_STRENGTH: 0.75,
  NATURALIZE_URBAN_STRENGTH: 0.75,
  NATURALIZE_FARMLAND_STRENGTH: 0.8,
  ENABLE_OSM_ROADS_3D: false,
  ENABLE_OSM_BUILDINGS_3D: false,
  ENABLE_DENSE_FOREST: true,
  FOREST_DENSITY_SCALE: 1.0,
  FOREST_NEAR_RADIUS_M: 150,
  FOREST_MID_RADIUS_M: 700,
  MAX_NEAR_TREES: 6_000,
  MAX_MID_CLUMPS: 8_000,
  ENABLE_TREE_COLLISION: true,

  DEFAULT_START_HOUR: 10.5,
  DEFAULT_TIME_SCALE_INDEX: 3, // 60x => full day in 24 real minutes
  LAMP_ON_ELEVATION_DEG: -2,
  DAY_KEYFRAMES: DEFAULT_DAY_KEYFRAMES,

  ENABLE_CLOUDS: true,
  CLOUD_COVERAGE: 0.4,
  ENABLE_CLOUD_SHADOWS: true,
  ENABLE_STARS: true,
  ENABLE_MILKY_WAY: true,
  CLOUD_DETAIL_LEVEL: 2,

  SHADOW_MODE: 'BLOB',
  SHADOW_MAP_SIZE: 1024,
  SHADOW_RADIUS_M: 120,
  SHADOW_UPDATE_MOVE_M: 20,
  SHADOW_UPDATE_DEG: 2.5,
  MAX_BLOB_SHADOWS: 48,

  ENABLE_LIFE: true,
  ENABLE_BIRDS: true,
  MAX_BIRDS: 18,
  ENABLE_PARTICLES: true,
  MAX_PARTICLES: 180,
  ENABLE_MORNING_MIST: true,
  ENABLE_HEAD_BOB: true,

  ENABLE_AUDIO: true,
  AUDIO_VOLUME: 0.45,

  WADE_ANKLE_DEPTH_M: 0.18,
  WADE_KNEE_DEPTH_M: 0.55,
  WADE_WAIST_DEPTH_M: 1.1,
  SWIM_ENTER_DEPTH_M: 1.35,
  SWIM_EXIT_DEPTH_M: 1.15,
  SWIM_MAX_SPEED_MPS: 2.3,
  SWIM_FAST_SPEED_MPS: 3.6,
  SWIM_VERTICAL_SPEED_MPS: 1.25,
  SWIM_ACCEL: 5.5,
  SWIM_DRAG: 3.4,
  SWIM_BUOYANCY: 10.5,
  SWIM_HEAD_ABOVE_M: 0.14,
  SWIM_BOB_AMPLITUDE_M: 0.045,
  SWIM_BOB_SPEED: 1.9,
  SWIM_ENTRY_DAMP: 0.28,
  SWIM_FLOW_SCALE: 0.55,
  UNDERWATER_FOG_COLOR: 0x164a52,
  UNDERWATER_FOG_NEAR_M: 1.5,
  UNDERWATER_FOG_FAR_M: 28,
  UNDERWATER_WOBBLE_STRENGTH: 0.0045,
  UNDERWATER_ABSORPTION_DEPTH_M: 14,
};

export const CONFIG: AppConfig = {
  ...DEFAULT_CONFIG,
  LOD_SEGMENTS: [...DEFAULT_CONFIG.LOD_SEGMENTS],
};
