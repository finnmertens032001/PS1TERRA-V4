/**
 * Persistent user Options stored in localStorage: graphics quality, mouse sensitivity, volume.
 */

export type GraphicsQuality = 'low' | 'medium' | 'high';

export interface GameOptions {
  quality: GraphicsQuality;
  mouseSensitivity: number; // 0.3 .. 2.5 multiplier (1.0 default)
  volume: number;           // 0.0 .. 1.0
}

const STORAGE_KEY = 'rtw_psx_options_v1';

export const DEFAULT_OPTIONS: GameOptions = {
  quality: 'medium',
  mouseSensitivity: 1.0,
  volume: 0.45,
};

export function loadOptions(): GameOptions {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<GameOptions>;
    const quality: GraphicsQuality =
      parsed.quality === 'low' || parsed.quality === 'high' || parsed.quality === 'medium'
        ? parsed.quality
        : DEFAULT_OPTIONS.quality;
    const mouseSensitivity =
      typeof parsed.mouseSensitivity === 'number' && Number.isFinite(parsed.mouseSensitivity)
        ? Math.max(0.3, Math.min(2.5, parsed.mouseSensitivity))
        : DEFAULT_OPTIONS.mouseSensitivity;
    const volume =
      typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
        ? Math.max(0, Math.min(1, parsed.volume))
        : DEFAULT_OPTIONS.volume;
    return { quality, mouseSensitivity, volume };
  } catch {
    return { ...DEFAULT_OPTIONS };
  }
}

export function saveOptions(opts: GameOptions): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(opts));
  } catch {
    // Ignore storage quota errors
  }
}
