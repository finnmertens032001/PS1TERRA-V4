/**
 * In-world game clock with date rollover and preset time scales.
 * Default: 10:30 AM, today's date, 60x speed (24 real min = 1 game day).
 */

export const TIME_SCALES = [0, 1, 10, 60, 300, 1500] as const;

export interface ClockState {
  hour: number;
  formattedTime: string;
  formattedDate: string;
  scale: number;
  scaleIndex: number;
  paused: boolean;
  dayOfYear: number;
  date: Date;
}

export class GameClock {
  private hour: number;
  private date: Date;
  private scaleIndex: number;
  private lastActiveScaleIndex: number;

  constructor(startHour = 10.5, startDate: Date = new Date(), scaleIndex = 3) {
    this.hour = ((startHour % 24) + 24) % 24;
    this.date = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    this.scaleIndex = Math.max(0, Math.min(TIME_SCALES.length - 1, scaleIndex));
    this.lastActiveScaleIndex = this.scaleIndex === 0 ? 3 : this.scaleIndex;
  }

  update(dtSeconds: number): void {
    const scale = TIME_SCALES[this.scaleIndex];
    if (scale <= 0 || dtSeconds <= 0) return;
    this.hour += (dtSeconds * scale) / 3600;
    while (this.hour >= 24) {
      this.hour -= 24;
      this.date = new Date(this.date.getFullYear(), this.date.getMonth(), this.date.getDate() + 1);
    }
    while (this.hour < 0) {
      this.hour += 24;
      this.date = new Date(this.date.getFullYear(), this.date.getMonth(), this.date.getDate() - 1);
    }
  }

  setTime(hour: number): void {
    if (!Number.isFinite(hour)) return;
    this.hour = ((hour % 24) + 24) % 24;
  }

  setTimeString(hhmm: string): boolean {
    const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return false;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return false;
    this.hour = h + min / 60;
    return true;
  }

  setDate(date: Date): void {
    this.date = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  stepScale(dir: -1 | 1): number {
    this.scaleIndex = Math.max(0, Math.min(TIME_SCALES.length - 1, this.scaleIndex + dir));
    if (this.scaleIndex > 0) this.lastActiveScaleIndex = this.scaleIndex;
    return TIME_SCALES[this.scaleIndex];
  }

  togglePause(): boolean {
    if (this.scaleIndex === 0) {
      this.scaleIndex = this.lastActiveScaleIndex || 3;
      return false;
    }
    this.lastActiveScaleIndex = this.scaleIndex;
    this.scaleIndex = 0;
    return true;
  }

  getState(): ClockState {
    const hh = Math.floor(this.hour) % 24;
    const mm = Math.floor((this.hour - Math.floor(this.hour)) * 60);
    const startOfYear = new Date(this.date.getFullYear(), 0, 0);
    const diff = this.date.getTime() - startOfYear.getTime();
    const dayOfYear = Math.floor(diff / 86_400_000);
    const y = this.date.getFullYear();
    const mo = String(this.date.getMonth() + 1).padStart(2, '0');
    const da = String(this.date.getDate()).padStart(2, '0');
    return {
      hour: this.hour,
      formattedTime: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
      formattedDate: `${y}-${mo}-${da}`,
      scale: TIME_SCALES[this.scaleIndex],
      scaleIndex: this.scaleIndex,
      paused: this.scaleIndex === 0,
      dayOfYear,
      date: this.date,
    };
  }
}
