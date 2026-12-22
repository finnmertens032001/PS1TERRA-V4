/**
 * PSX-styled Main Menu screen: New Map, Load Map, Options.
 */

export interface MainMenuCallbacks {
  onNewMap: () => void;
  onLoadMap: () => void;
  onOptions: () => void;
}

export class MainMenu {
  private readonly el: HTMLElement;

  constructor(parent: HTMLElement, cb: MainMenuCallbacks) {
    this.el = document.createElement('div');
    this.el.className = 'pointer-events-auto fixed inset-0 z-30 flex flex-col items-center justify-center bg-[#0d0c0a] p-6 text-[#dcd4c0]';
    this.el.setAttribute('aria-label', 'Main Menu');

    // Subtle scanline grid aesthetic using pure CSS repeating-linear-gradient (no external assets)
    this.el.style.backgroundImage =
      'repeating-linear-gradient(0deg, rgba(255,244,214,0.025) 0px, rgba(255,244,214,0.025) 1px, transparent 1px, transparent 4px)';

    const panel = document.createElement('div');
    panel.className = 'flex w-full max-w-sm flex-col items-center gap-6 border border-[#5f5848] bg-[#171511] px-8 py-9';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'flex flex-col items-center gap-1.5 text-center';
    const eyebrow = document.createElement('div');
    eyebrow.className = 'text-[10px] uppercase tracking-[0.28em] text-[#9b9380]';
    eyebrow.textContent = '1:1 Terrain Explorer';
    const title = document.createElement('h1');
    title.className = 'text-xl font-bold uppercase tracking-[0.16em] text-[#e8be78]';
    title.textContent = 'Real Terrain Walker';
    const badge = document.createElement('div');
    badge.className = 'mt-1 border border-[#4f483b] bg-[#0f0e0b] px-2.5 py-0.5 text-[10px] tracking-[0.22em] text-[#c7bfa8]';
    badge.textContent = 'PSX EDITION';
    titleWrap.append(eyebrow, title, badge);
    panel.appendChild(titleWrap);

    const nav = document.createElement('div');
    nav.className = 'flex w-full flex-col gap-2.5';

    const makeBtn = (label: string, primary: boolean, onClick: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.className = primary
        ? 'w-full cursor-pointer border border-[#a88246] bg-[#2f2414] py-2.5 text-xs font-bold uppercase tracking-[0.18em] text-[#f2cf8e] hover:bg-[#3f301b] active:bg-[#4d3b21]'
        : 'w-full cursor-pointer border border-[#544d3e] bg-[#221f19] py-2.5 text-xs uppercase tracking-[0.18em] text-[#dcd4c0] hover:bg-[#312c22] active:bg-[#3d362a]';
      b.addEventListener('click', onClick);
      return b;
    };

    nav.append(
      makeBtn('New Map', true, cb.onNewMap),
      makeBtn('Load Map', false, cb.onLoadMap),
      makeBtn('Options', false, cb.onOptions),
    );
    panel.appendChild(nav);

    const hint = document.createElement('div');
    hint.className = 'text-center text-[10px] leading-relaxed text-[#7c7566]';
    hint.textContent = 'Build up to 7×7 km real-world maps with procedural PS1 biomes & offline IndexedDB saves.';
    panel.appendChild(hint);

    this.el.appendChild(panel);
    parent.appendChild(this.el);
  }

  show(): void {
    this.el.classList.remove('hidden');
  }

  hide(): void {
    this.el.classList.add('hidden');
  }

  dispose(): void {
    this.el.remove();
  }
}
