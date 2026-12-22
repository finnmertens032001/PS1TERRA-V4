/**
 * Options overlay panel: graphics quality, mouse sensitivity, volume.
 * Styled to match the existing PSX dark charcoal & amber monospace HUD.
 */

import type { GameOptions, GraphicsQuality } from '../storage/optionsStore';

export interface OptionsPanelCallbacks {
  onApply: (next: GameOptions) => void;
  onBack: () => void;
}

export class OptionsPanel {
  private readonly el: HTMLElement;
  private readonly qualityButtons = new Map<GraphicsQuality, HTMLButtonElement>();
  private readonly sensSlider: HTMLInputElement;
  private readonly sensLabel: HTMLElement;
  private readonly volSlider: HTMLInputElement;
  private readonly volLabel: HTMLElement;
  private current: GameOptions;

  constructor(parent: HTMLElement, initial: GameOptions, cb: OptionsPanelCallbacks) {
    this.current = { ...initial };

    this.el = document.createElement('div');
    this.el.className = 'hidden pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#0d0c0a]/95 p-4 text-[12px] text-[#dcd4c0]';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'Options');

    const card = document.createElement('div');
    card.className = 'flex w-full max-w-md flex-col gap-5 border border-[#5f5848] bg-[#171511] p-6';

    const header = document.createElement('div');
    header.className = 'flex items-baseline justify-between border-b border-[#3b362b] pb-3';
    const title = document.createElement('h2');
    title.className = 'text-base font-bold uppercase tracking-widest text-[#e8be78]';
    title.textContent = 'Options';
    const sub = document.createElement('span');
    sub.className = 'text-[10px] uppercase tracking-wider text-[#9b9380]';
    sub.textContent = 'Saved automatically';
    header.append(title, sub);
    card.appendChild(header);

    // Graphics quality
    const qGroup = document.createElement('div');
    qGroup.className = 'flex flex-col gap-2';
    const qLabel = document.createElement('div');
    qLabel.className = 'text-[11px] uppercase tracking-wider text-[#c7bfa8]';
    qLabel.textContent = 'Graphics Quality';
    const qRow = document.createElement('div');
    qRow.className = 'grid grid-cols-3 gap-2';
    const presets: Array<{ id: GraphicsQuality; label: string; hint: string }> = [
      { id: 'low', label: 'Low', hint: '480×270 · No shadows' },
      { id: 'medium', label: 'Medium', hint: '640×360 · Blob shadows' },
      { id: 'high', label: 'High', hint: '640×360 · Real shadows' },
    ];
    for (const p of presets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cursor-pointer border px-2 py-2 text-center transition-colors';
      btn.innerHTML = `<div class="font-bold uppercase tracking-wider">${p.label}</div><div class="mt-0.5 text-[9px] text-[#9b9380]">${p.hint}</div>`;
      btn.addEventListener('click', () => {
        this.current.quality = p.id;
        this.syncUi();
        cb.onApply({ ...this.current });
      });
      this.qualityButtons.set(p.id, btn);
      qRow.appendChild(btn);
    }
    qGroup.append(qLabel, qRow);
    card.appendChild(qGroup);

    // Mouse sensitivity
    const sGroup = document.createElement('label');
    sGroup.className = 'flex flex-col gap-1.5';
    const sHead = document.createElement('div');
    sHead.className = 'flex items-center justify-between text-[11px] uppercase tracking-wider text-[#c7bfa8]';
    const sTitle = document.createElement('span');
    sTitle.textContent = 'Mouse Sensitivity';
    this.sensLabel = document.createElement('span');
    this.sensLabel.className = 'font-mono text-[#e8be78] tabular-nums';
    sHead.append(sTitle, this.sensLabel);
    this.sensSlider = document.createElement('input');
    this.sensSlider.type = 'range';
    this.sensSlider.min = '0.3';
    this.sensSlider.max = '2.5';
    this.sensSlider.step = '0.05';
    this.sensSlider.className = 'w-full cursor-pointer accent-[#d8a760]';
    this.sensSlider.addEventListener('input', () => {
      this.current.mouseSensitivity = Number(this.sensSlider.value);
      this.syncUi();
      cb.onApply({ ...this.current });
    });
    sGroup.append(sHead, this.sensSlider);
    card.appendChild(sGroup);

    // Volume
    const vGroup = document.createElement('label');
    vGroup.className = 'flex flex-col gap-1.5';
    const vHead = document.createElement('div');
    vHead.className = 'flex items-center justify-between text-[11px] uppercase tracking-wider text-[#c7bfa8]';
    const vTitle = document.createElement('span');
    vTitle.textContent = 'Volume';
    this.volLabel = document.createElement('span');
    this.volLabel.className = 'font-mono text-[#e8be78] tabular-nums';
    vHead.append(vTitle, this.volLabel);
    this.volSlider = document.createElement('input');
    this.volSlider.type = 'range';
    this.volSlider.min = '0';
    this.volSlider.max = '1';
    this.volSlider.step = '0.05';
    this.volSlider.className = 'w-full cursor-pointer accent-[#d8a760]';
    this.volSlider.addEventListener('input', () => {
      this.current.volume = Number(this.volSlider.value);
      this.syncUi();
      cb.onApply({ ...this.current });
    });
    vGroup.append(vHead, this.volSlider);
    card.appendChild(vGroup);

    // Footer
    const footer = document.createElement('div');
    footer.className = 'flex justify-end border-t border-[#3b362b] pt-3';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.textContent = 'Back';
    backBtn.className = 'cursor-pointer border border-[#7c6138] bg-[#2a2114] px-5 py-1.5 text-[11px] font-bold uppercase tracking-wider text-[#e8be78] hover:bg-[#3a2d1b]';
    backBtn.addEventListener('click', () => cb.onBack());
    footer.appendChild(backBtn);
    card.appendChild(footer);

    this.el.appendChild(card);
    parent.appendChild(this.el);
    this.syncUi();
  }

  private syncUi(): void {
    for (const [id, btn] of this.qualityButtons.entries()) {
      const active = this.current.quality === id;
      btn.className = active
        ? 'cursor-pointer border border-[#e8be78] bg-[#2a2114] px-2 py-2 text-center text-[#f2cf8e]'
        : 'cursor-pointer border border-[#4f483b] bg-[#0f0e0b] px-2 py-2 text-center text-[#c7bfa8] hover:border-[#7c6138] hover:bg-[#1f1b14]';
    }
    this.sensSlider.value = String(this.current.mouseSensitivity);
    this.sensLabel.textContent = `${this.current.mouseSensitivity.toFixed(2)}×`;
    this.volSlider.value = String(this.current.volume);
    this.volLabel.textContent = `${Math.round(this.current.volume * 100)}%`;
  }

  show(opts?: GameOptions): void {
    if (opts) {
      this.current = { ...opts };
      this.syncUi();
    }
    this.el.classList.remove('hidden');
  }

  hide(): void {
    this.el.classList.add('hidden');
  }

  dispose(): void {
    this.el.remove();
  }
}
