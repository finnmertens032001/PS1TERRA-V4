/**
 * Map Generator screen (New Map). No embedded 2D map window.
 * Left top: Coordinate box, Enter-only Nominatim place search, Load Area button.
 * Left main: Large 3D preview (orbit, zoom, flat biomes + water, north marker).
 * Right side: ONLY map size (1-7 km), sea level (off by default), terrain height scale, mountain height.
 * Bottom right: Generate & Start, Save (inline dialog), Back.
 */

import { parseCoordinates } from '../core/geo';
import { downloadSquareArea } from '../data/areaLoader';
import { searchPlaceNominatim, type PlaceSearchResult } from '../data/nominatim';
import { saveMapToDb } from '../storage/mapStore';
import { buildBiomeMask } from '../terrain/biomeMask';
import {
  applyHeightSliders,
  createCenteredOrigin,
  downsampleByteGrid,
  downsampleFloatGrid,
  downsampleWaterSurfacePreview,
  resampleHeightfield,
} from '../terrain/heightfield';
import { buildHydrology } from '../terrain/hydrology';
import {
  HEIGHTFIELD_SPACING_M,
  MAX_MAP_SIZE_KM,
  MIN_MAP_SIZE_KM,
  PREVIEW_GRID_SIZE,
  type GeneratedMapData,
  type MapGenerationParams,
  type MapSliderParams,
} from '../terrain/mapTypes';
import type { MapWorkerRequest, MapWorkerResponse } from '../terrain/mapWorker';
import { Preview3D } from './preview3d';

export interface MapGeneratorCallbacks {
  onStartGame: (data: GeneratedMapData) => void;
  onBack: () => void;
}

export class MapGeneratorScreen {
  private readonly el: HTMLElement;
  private readonly coordInput: HTMLInputElement;
  private readonly searchInput: HTMLInputElement;
  private readonly searchResultsEl: HTMLElement;
  private readonly loadAreaBtn: HTMLButtonElement;
  private readonly previewHost: HTMLElement;
  private readonly emptyHint: HTMLElement;
  private readonly progressWrap: HTMLElement;
  private readonly progressBar: HTMLElement;
  private readonly progressText: HTMLElement;
  private readonly errorEl: HTMLElement;

  // Exactly the 4 requested controls
  private readonly sizeSlider: HTMLInputElement;
  private readonly sizeVal: HTMLElement;
  private readonly seaToggle: HTMLInputElement;
  private readonly seaSlider: HTMLInputElement;
  private readonly seaVal: HTMLElement;
  private readonly heightSlider: HTMLInputElement;
  private readonly heightVal: HTMLElement;
  private readonly mountainSlider: HTMLInputElement;
  private readonly mountainVal: HTMLElement;

  private readonly startBtn: HTMLButtonElement;
  private readonly saveBtn: HTMLButtonElement;

  // Inline save dialog (no window.prompt)
  private readonly saveModal: HTMLElement;
  private readonly saveNameInput: HTMLInputElement;
  private readonly saveMsgEl: HTMLElement;

  private readonly zoom: number;
  private readonly cb: MapGeneratorCallbacks;
  private preview: Preview3D | null = null;
  private generatedData: GeneratedMapData | null = null;
  private busy = false;
  private abortCtrl: AbortController | null = null;
  private searchAbort: AbortController | null = null;
  private worker: Worker | null = null;
  private workerReqId = 0;

  private sliders: MapSliderParams = {
    seaLevelEnabled: false,
    seaLevelOffsetM: 12,
    heightScale: 1.0,
    mountainHeight: 1.0,
  };
  private mapSizeKm = MAX_MAP_SIZE_KM;

  constructor(
    parent: HTMLElement,
    defaultLat: number,
    defaultLon: number,
    zoom: number,
    cb: MapGeneratorCallbacks,
  ) {
    this.zoom = zoom;
    this.cb = cb;

    this.el = document.createElement('div');
    this.el.className = 'hidden pointer-events-auto fixed inset-0 z-30 flex flex-col bg-[#0d0c0a] text-[12px] text-[#dcd4c0] md:flex-row';
    this.el.setAttribute('aria-label', 'Map Generator');

    // ================= LEFT COLUMN =================
    const left = document.createElement('div');
    left.className = 'flex min-h-0 flex-1 flex-col gap-2.5 p-3';

    // Top bar: Coordinates + Place search (Enter only) + Load Area
    const topBar = document.createElement('div');
    topBar.className = 'relative flex flex-col gap-2 border border-[#5f5848] bg-[#171511] p-2.5';

    const inputRow = document.createElement('div');
    inputRow.className = 'flex flex-wrap items-end gap-2';

    const coordWrap = document.createElement('label');
    coordWrap.className = 'flex min-w-[190px] flex-1 flex-col gap-1 text-[10px] uppercase tracking-wider text-[#9b9380]';
    coordWrap.textContent = 'Coordinates (lat, lon)';
    this.coordInput = document.createElement('input');
    this.coordInput.type = 'text';
    this.coordInput.value = `${defaultLat.toFixed(6)}, ${defaultLon.toFixed(6)}`;
    this.coordInput.placeholder = '46.5422, 7.9821 or Google Maps URL';
    this.coordInput.className = 'w-full border border-[#4f483b] bg-[#0f0e0b] px-2.5 py-1.5 font-mono text-[11px] text-[#e6dec9] placeholder-[#6c6658] focus:border-[#d8a760] focus:outline-none';
    this.coordInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void this.handleLoadArea();
      e.stopPropagation();
    });
    coordWrap.appendChild(this.coordInput);

    const searchWrap = document.createElement('label');
    searchWrap.className = 'flex min-w-[190px] flex-1 flex-col gap-1 text-[10px] uppercase tracking-wider text-[#9b9380]';
    searchWrap.textContent = 'Place Search (press Enter)';
    this.searchInput = document.createElement('input');
    this.searchInput.type = 'text';
    this.searchInput.placeholder = 'Search city, peak, lake... (Enter)';
    this.searchInput.autocomplete = 'off';
    this.searchInput.className = 'w-full border border-[#4f483b] bg-[#0f0e0b] px-2.5 py-1.5 text-[11px] text-[#e6dec9] placeholder-[#6c6658] focus:border-[#d8a760] focus:outline-none';
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.handlePlaceSearch();
      }
      e.stopPropagation();
    });
    searchWrap.appendChild(this.searchInput);

    this.loadAreaBtn = document.createElement('button');
    this.loadAreaBtn.type = 'button';
    this.loadAreaBtn.textContent = 'Load Area';
    this.loadAreaBtn.className = 'h-[31px] shrink-0 cursor-pointer border border-[#a88246] bg-[#2f2414] px-4 text-[11px] font-bold uppercase tracking-wider text-[#f2cf8e] hover:bg-[#3f301b] disabled:cursor-not-allowed disabled:opacity-50';
    this.loadAreaBtn.addEventListener('click', () => void this.handleLoadArea());

    inputRow.append(coordWrap, searchWrap, this.loadAreaBtn);
    topBar.appendChild(inputRow);

    this.searchResultsEl = document.createElement('div');
    this.searchResultsEl.className = 'hidden max-h-40 flex-col gap-1 overflow-y-auto border-t border-[#3b362b] pt-2';
    topBar.appendChild(this.searchResultsEl);

    this.errorEl = document.createElement('div');
    this.errorEl.className = 'hidden text-[11px] text-[#d97862]';
    this.errorEl.setAttribute('role', 'alert');
    topBar.appendChild(this.errorEl);

    left.appendChild(topBar);

    // Main 3D preview pane
    const previewWrap = document.createElement('div');
    previewWrap.className = 'relative min-h-[280px] flex-1 border border-[#5f5848] bg-[#10110f]';

    this.previewHost = document.createElement('div');
    this.previewHost.className = 'h-full w-full';
    previewWrap.appendChild(this.previewHost);

    this.emptyHint = document.createElement('div');
    this.emptyHint.className = 'pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[#10110f]/80 p-6 text-center text-[#9b9380]';
    this.emptyHint.innerHTML =
      '<div class="text-xs font-bold uppercase tracking-widest text-[#c7bfa8]">3D Terrain Preview</div>' +
      '<div class="text-[11px]">Paste coordinates or search a place and press Enter, then click <span class="text-[#e8be78]">Load Area</span>.</div>';
    previewWrap.appendChild(this.emptyHint);

    const previewHint = document.createElement('div');
    previewHint.className = 'pointer-events-none absolute bottom-2 left-2 border border-[#3b362b] bg-[#14120e]/85 px-2 py-0.5 text-[10px] text-[#9b9380]';
    previewHint.textContent = 'Drag to orbit 360° · Scroll to zoom · Flat biome colors';
    previewWrap.appendChild(previewHint);

    // Progress bar overlay
    this.progressWrap = document.createElement('div');
    this.progressWrap.className = 'hidden pointer-events-auto absolute inset-0 flex flex-col items-center justify-center bg-[#0d0c0a]/85 p-6';
    const progBox = document.createElement('div');
    progBox.className = 'flex w-full max-w-md flex-col gap-2 border border-[#7c6138] bg-[#171511] p-4';
    this.progressText = document.createElement('div');
    this.progressText.className = 'text-[11px] uppercase tracking-wider text-[#f2cf8e]';
    this.progressText.textContent = 'Working...';
    const track = document.createElement('div');
    track.className = 'h-3 w-full border border-[#5f5848] bg-[#0f0e0b]';
    this.progressBar = document.createElement('div');
    this.progressBar.className = 'h-full bg-[#d8a760] transition-[width] duration-100';
    this.progressBar.style.width = '0%';
    track.appendChild(this.progressBar);
    progBox.append(this.progressText, track);
    this.progressWrap.appendChild(progBox);
    previewWrap.appendChild(this.progressWrap);

    left.appendChild(previewWrap);

    // ================= RIGHT COLUMN (ONLY 4 CONTROLS + 3 BUTTONS) =================
    const right = document.createElement('aside');
    right.className = 'flex w-full shrink-0 flex-col justify-between gap-4 border-t border-[#5f5848] bg-[#171511] p-4 md:w-72 md:border-l md:border-t-0';

    const controlsGroup = document.createElement('div');
    controlsGroup.className = 'flex flex-col gap-5';

    const heading = document.createElement('h2');
    heading.className = 'border-b border-[#3b362b] pb-2 text-sm font-bold uppercase tracking-widest text-[#e8be78]';
    heading.textContent = 'Map Generator';
    controlsGroup.appendChild(heading);

    // 1. Map Size (1-7 km, default 7; applied on Load Area)
    const sizeGroup = document.createElement('label');
    sizeGroup.className = 'flex flex-col gap-1.5';
    const sizeHead = document.createElement('div');
    sizeHead.className = 'flex items-center justify-between text-[11px] uppercase tracking-wider text-[#c7bfa8]';
    const sizeTitle = document.createElement('span');
    sizeTitle.textContent = 'Map Size';
    this.sizeVal = document.createElement('span');
    this.sizeVal.className = 'font-mono text-[#e8be78] tabular-nums';
    sizeHead.append(sizeTitle, this.sizeVal);
    this.sizeSlider = document.createElement('input');
    this.sizeSlider.type = 'range';
    this.sizeSlider.min = String(MIN_MAP_SIZE_KM);
    this.sizeSlider.max = String(MAX_MAP_SIZE_KM);
    this.sizeSlider.step = '1';
    this.sizeSlider.value = String(this.mapSizeKm);
    this.sizeSlider.className = 'w-full cursor-pointer accent-[#d8a760]';
    this.sizeSlider.addEventListener('input', () => {
      this.mapSizeKm = Number(this.sizeSlider.value);
      this.syncSliderLabels();
    });
    const sizeNote = document.createElement('div');
    sizeNote.className = 'text-[10px] text-[#7c7566]';
    sizeNote.textContent = 'Applied on Load Area (hard square border)';
    sizeGroup.append(sizeHead, this.sizeSlider, sizeNote);
    controlsGroup.appendChild(sizeGroup);

    // 2. Sea Level (metres above lowest point, default OFF)
    const seaGroup = document.createElement('div');
    seaGroup.className = 'flex flex-col gap-1.5';
    const seaHead = document.createElement('div');
    seaHead.className = 'flex items-center justify-between text-[11px] uppercase tracking-wider text-[#c7bfa8]';
    const seaLeft = document.createElement('label');
    seaLeft.className = 'flex cursor-pointer items-center gap-1.5';
    this.seaToggle = document.createElement('input');
    this.seaToggle.type = 'checkbox';
    this.seaToggle.checked = this.sliders.seaLevelEnabled;
    this.seaToggle.className = 'cursor-pointer accent-[#d8a760]';
    this.seaToggle.addEventListener('change', () => {
      this.sliders.seaLevelEnabled = this.seaToggle.checked;
      this.seaSlider.disabled = !this.sliders.seaLevelEnabled;
      this.syncSliderLabels();
      this.onSlidersChanged();
    });
    const seaTitle = document.createElement('span');
    seaTitle.textContent = 'Sea Level';
    seaLeft.append(this.seaToggle, seaTitle);
    this.seaVal = document.createElement('span');
    this.seaVal.className = 'font-mono text-[#e8be78] tabular-nums';
    seaHead.append(seaLeft, this.seaVal);
    this.seaSlider = document.createElement('input');
    this.seaSlider.type = 'range';
    this.seaSlider.min = '0';
    this.seaSlider.max = '400';
    this.seaSlider.step = '1';
    this.seaSlider.value = String(this.sliders.seaLevelOffsetM);
    this.seaSlider.disabled = !this.sliders.seaLevelEnabled;
    this.seaSlider.className = 'w-full cursor-pointer accent-[#d8a760] disabled:opacity-40';
    this.seaSlider.addEventListener('input', () => {
      this.sliders.seaLevelOffsetM = Number(this.seaSlider.value);
      this.syncSliderLabels();
      this.onSlidersChanged();
    });
    const seaNote = document.createElement('div');
    seaNote.className = 'text-[10px] text-[#7c7566]';
    seaNote.textContent = 'Metres above lowest point of the map';
    seaGroup.append(seaHead, this.seaSlider, seaNote);
    controlsGroup.appendChild(seaGroup);

    // 3. Terrain Height Scale
    const hGroup = document.createElement('label');
    hGroup.className = 'flex flex-col gap-1.5';
    const hHead = document.createElement('div');
    hHead.className = 'flex items-center justify-between text-[11px] uppercase tracking-wider text-[#c7bfa8]';
    const hTitle = document.createElement('span');
    hTitle.textContent = 'Terrain Height Scale';
    this.heightVal = document.createElement('span');
    this.heightVal.className = 'font-mono text-[#e8be78] tabular-nums';
    hHead.append(hTitle, this.heightVal);
    this.heightSlider = document.createElement('input');
    this.heightSlider.type = 'range';
    this.heightSlider.min = '0.2';
    this.heightSlider.max = '3.0';
    this.heightSlider.step = '0.05';
    this.heightSlider.value = String(this.sliders.heightScale);
    this.heightSlider.className = 'w-full cursor-pointer accent-[#d8a760]';
    this.heightSlider.addEventListener('input', () => {
      this.sliders.heightScale = Number(this.heightSlider.value);
      this.syncSliderLabels();
      this.onSlidersChanged();
    });
    hGroup.append(hHead, this.heightSlider);
    controlsGroup.appendChild(hGroup);

    // 4. Mountain Height (high ground only, smooth transition)
    const mGroup = document.createElement('label');
    mGroup.className = 'flex flex-col gap-1.5';
    const mHead = document.createElement('div');
    mHead.className = 'flex items-center justify-between text-[11px] uppercase tracking-wider text-[#c7bfa8]';
    const mTitle = document.createElement('span');
    mTitle.textContent = 'Mountain Height';
    this.mountainVal = document.createElement('span');
    this.mountainVal.className = 'font-mono text-[#e8be78] tabular-nums';
    mHead.append(mTitle, this.mountainVal);
    this.mountainSlider = document.createElement('input');
    this.mountainSlider.type = 'range';
    this.mountainSlider.min = '0.5';
    this.mountainSlider.max = '3.0';
    this.mountainSlider.step = '0.05';
    this.mountainSlider.value = String(this.sliders.mountainHeight);
    this.mountainSlider.className = 'w-full cursor-pointer accent-[#d8a760]';
    this.mountainSlider.addEventListener('input', () => {
      this.sliders.mountainHeight = Number(this.mountainSlider.value);
      this.syncSliderLabels();
      this.onSlidersChanged();
    });
    const mNote = document.createElement('div');
    mNote.className = 'text-[10px] text-[#7c7566]';
    mNote.textContent = 'High ground only (smooth transition)';
    mGroup.append(mHead, this.mountainSlider, mNote);
    controlsGroup.appendChild(mGroup);

    right.appendChild(controlsGroup);

    // Bottom right buttons: Generate & Start, Save, Back
    const btnGroup = document.createElement('div');
    btnGroup.className = 'flex flex-col gap-2 border-t border-[#3b362b] pt-3';

    this.startBtn = document.createElement('button');
    this.startBtn.type = 'button';
    this.startBtn.textContent = 'Generate & Start';
    this.startBtn.disabled = true;
    this.startBtn.className = 'w-full cursor-pointer border border-[#a88246] bg-[#2f2414] py-2.5 text-xs font-bold uppercase tracking-wider text-[#f2cf8e] hover:bg-[#3f301b] disabled:cursor-not-allowed disabled:opacity-45';
    this.startBtn.addEventListener('click', () => this.handleGenerateAndStart());

    const secondaryRow = document.createElement('div');
    secondaryRow.className = 'grid grid-cols-2 gap-2';

    this.saveBtn = document.createElement('button');
    this.saveBtn.type = 'button';
    this.saveBtn.textContent = 'Save';
    this.saveBtn.disabled = true;
    this.saveBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] py-2 text-[11px] uppercase tracking-wider text-[#dcd4c0] hover:bg-[#312c22] disabled:cursor-not-allowed disabled:opacity-45';
    this.saveBtn.addEventListener('click', () => this.openSaveModal());

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.textContent = 'Back';
    backBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] py-2 text-[11px] uppercase tracking-wider text-[#dcd4c0] hover:bg-[#312c22]';
    backBtn.addEventListener('click', () => {
      this.cancelActiveWork();
      this.cb.onBack();
    });

    secondaryRow.append(this.saveBtn, backBtn);
    btnGroup.append(this.startBtn, secondaryRow);
    right.appendChild(btnGroup);

    this.el.append(left, right);

    // Inline save name modal
    this.saveModal = document.createElement('div');
    this.saveModal.className = 'hidden fixed inset-0 z-50 flex items-center justify-center bg-[#0d0c0a]/85 p-4';
    const saveCard = document.createElement('div');
    saveCard.className = 'flex w-full max-w-sm flex-col gap-3 border border-[#7c6138] bg-[#171511] p-5';
    const saveTitle = document.createElement('h3');
    saveTitle.className = 'text-sm font-bold uppercase tracking-widest text-[#e8be78]';
    saveTitle.textContent = 'Save Map';
    this.saveNameInput = document.createElement('input');
    this.saveNameInput.type = 'text';
    this.saveNameInput.placeholder = 'Enter map name...';
    this.saveNameInput.className = 'w-full border border-[#4f483b] bg-[#0f0e0b] px-2.5 py-2 text-xs text-[#e6dec9] focus:border-[#d8a760] focus:outline-none';
    this.saveNameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void this.confirmSave();
      e.stopPropagation();
    });
    this.saveMsgEl = document.createElement('div');
    this.saveMsgEl.className = 'hidden text-[11px]';
    const saveActions = document.createElement('div');
    saveActions.className = 'flex justify-end gap-2';
    const cancelSaveBtn = document.createElement('button');
    cancelSaveBtn.type = 'button';
    cancelSaveBtn.textContent = 'Cancel';
    cancelSaveBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] px-3 py-1.5 text-[11px] uppercase tracking-wider text-[#c7bfa8] hover:bg-[#312c22]';
    cancelSaveBtn.addEventListener('click', () => this.saveModal.classList.add('hidden'));
    const confirmSaveBtn = document.createElement('button');
    confirmSaveBtn.type = 'button';
    confirmSaveBtn.textContent = 'Save Map';
    confirmSaveBtn.className = 'cursor-pointer border border-[#a88246] bg-[#2f2414] px-4 py-1.5 text-[11px] font-bold uppercase tracking-wider text-[#f2cf8e] hover:bg-[#3f301b]';
    confirmSaveBtn.addEventListener('click', () => void this.confirmSave());
    saveActions.append(cancelSaveBtn, confirmSaveBtn);
    saveCard.append(saveTitle, this.saveNameInput, this.saveMsgEl, saveActions);
    this.saveModal.appendChild(saveCard);
    this.el.appendChild(this.saveModal);

    parent.appendChild(this.el);
    this.syncSliderLabels();
  }

  private syncSliderLabels(): void {
    this.sizeVal.textContent = `${this.mapSizeKm}×${this.mapSizeKm} km`;
    this.seaVal.textContent = this.sliders.seaLevelEnabled ? `+${Math.round(this.sliders.seaLevelOffsetM)} m` : 'OFF';
    this.heightVal.textContent = `${this.sliders.heightScale.toFixed(2)}×`;
    this.mountainVal.textContent = `${this.sliders.mountainHeight.toFixed(2)}×`;
  }

  private onSlidersChanged(): void {
    if (!this.generatedData || !this.preview) return;
    this.preview.updateSliders(this.sliders);
  }

  private setError(msg: string | null): void {
    this.errorEl.textContent = msg ?? '';
    this.errorEl.classList.toggle('hidden', !msg);
  }

  private setProgress(active: boolean, frac = 0, text = ''): void {
    this.busy = active;
    this.loadAreaBtn.disabled = active;
    this.progressWrap.classList.toggle('hidden', !active);
    if (active) {
      this.progressBar.style.width = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
      this.progressText.textContent = text;
    }
    this.startBtn.disabled = active || !this.generatedData;
    this.saveBtn.disabled = active || !this.generatedData;
  }

  private async handlePlaceSearch(): Promise<void> {
    const query = this.searchInput.value.trim();
    if (!query) return;
    this.searchAbort?.abort();
    this.searchAbort = new AbortController();
    this.setError(null);
    this.searchResultsEl.classList.remove('hidden');
    this.searchResultsEl.innerHTML = '<div class="px-1 py-1 text-[10px] text-[#9b9380]">Searching Nominatim...</div>';

    try {
      const results = await searchPlaceNominatim(query, this.searchAbort.signal);
      this.renderSearchResults(results);
    } catch (err) {
      if (this.searchAbort.signal.aborted) return;
      this.searchResultsEl.classList.add('hidden');
      this.setError(err instanceof Error ? err.message : 'Place search failed.');
    }
  }

  private renderSearchResults(results: PlaceSearchResult[]): void {
    this.searchResultsEl.innerHTML = '';
    if (results.length === 0) {
      this.searchResultsEl.innerHTML = '<div class="px-1 py-1 text-[10px] text-[#9b9380]">No places found.</div>';
      return;
    }
    for (const r of results) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'w-full cursor-pointer border border-[#3b362b] bg-[#0f0e0b] px-2 py-1.5 text-left text-[11px] text-[#dcd4c0] hover:border-[#7c6138] hover:bg-[#1f1b14]';
      btn.innerHTML = `<div class="truncate">${escapeHtml(r.displayName)}</div><div class="font-mono text-[9px] text-[#9b9380]">${r.lat.toFixed(5)}, ${r.lon.toFixed(5)}</div>`;
      btn.addEventListener('click', () => {
        this.coordInput.value = `${r.lat.toFixed(6)}, ${r.lon.toFixed(6)}`;
        this.searchResultsEl.classList.add('hidden');
        this.setError(null);
      });
      this.searchResultsEl.appendChild(btn);
    }
  }

  private async handleLoadArea(): Promise<void> {
    if (this.busy) return;
    const parsed = parseCoordinates(this.coordInput.value);
    if (!parsed) {
      this.setError('Invalid coordinates. Paste "lat, lon" from Google Maps.');
      return;
    }
    this.setError(null);
    this.searchResultsEl.classList.add('hidden');
    this.cancelActiveWork();

    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    const params: MapGenerationParams = {
      lat: parsed.lat,
      lon: parsed.lon,
      mapSizeKm: this.mapSizeKm,
      ...this.sliders,
    };

    // Update sea level slider max nicely once elevation is loaded
    this.setProgress(true, 0.02, 'Preparing area download...');
    try {
      const area = await downloadSquareArea(
        parsed.lat,
        parsed.lon,
        this.mapSizeKm,
        this.zoom,
        (frac, stage) => this.setProgress(true, frac * 0.45, stage),
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;

      const data = await this.buildMapInWorker(area, params, ctrl.signal);
      if (ctrl.signal.aborted) return;

      this.generatedData = data;
      const elevSpan = Math.max(50, Math.round(data.maxElev - data.minElev));
      this.seaSlider.max = String(Math.min(2000, Math.max(200, elevSpan)));
      this.emptyHint.classList.add('hidden');
      this.preview?.setPreviewData(data.preview, this.sliders);
      this.setProgress(false);

      if (area.usedFallbackDem) {
        this.setError('Some elevation tiles were unavailable; flat fallback data was used.');
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      this.setProgress(false);
      this.setError(err instanceof Error ? err.message : 'Failed to load area.');
    }
  }

  private async buildMapInWorker(
    area: Awaited<ReturnType<typeof downloadSquareArea>>,
    params: MapGenerationParams,
    signal: AbortSignal,
  ): Promise<GeneratedMapData> {
    try {
      if (!this.worker) {
        this.worker = new Worker(new URL('../terrain/mapWorker.ts', import.meta.url), { type: 'module' });
      }
      const id = ++this.workerReqId;
      return await new Promise<GeneratedMapData>((resolve, reject) => {
        const w = this.worker!;
        const onAbort = () => {
          cleanup();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const onMessage = (ev: MessageEvent<MapWorkerResponse>) => {
          const msg = ev.data;
          if (msg.id !== id) return;
          if (msg.type === 'progress') {
            this.setProgress(true, 0.45 + msg.frac * 0.55, msg.stage);
          } else if (msg.type === 'done') {
            cleanup();
            resolve(msg.data);
          } else if (msg.type === 'error') {
            cleanup();
            reject(new Error(msg.error));
          }
        };
        const onError = (ev: ErrorEvent) => {
          cleanup();
          reject(new Error(ev.message || 'Map worker failed'));
        };
        const cleanup = () => {
          w.removeEventListener('message', onMessage);
          w.removeEventListener('error', onError);
          signal.removeEventListener('abort', onAbort);
        };
        w.addEventListener('message', onMessage);
        w.addEventListener('error', onError);
        signal.addEventListener('abort', onAbort, { once: true });

        const req: MapWorkerRequest = {
          id,
          type: 'generate',
          zoom: area.zoom,
          params,
          demTiles: area.demTiles,
          imageryTiles: area.imageryTiles,
          osm: area.osm,
        };
        w.postMessage(req);
      });
    } catch (workerErr) {
      if (signal.aborted) throw workerErr;
      console.warn('[MapGenerator] Map Web Worker unavailable, falling back to main thread:', workerErr);
      return this.buildMapFallback(area, params);
    }
  }

  private buildMapFallback(
    area: Awaited<ReturnType<typeof downloadSquareArea>>,
    params: MapGenerationParams,
  ): GeneratedMapData {
    const sizeM = params.mapSizeKm * 1000;
    const origin = createCenteredOrigin(params.lat, params.lon, area.zoom);
    const demMap = new Map(area.demTiles.map((e) => [e.key, e.tile]));
    const imgMap = new Map(area.imageryTiles.map((e) => [e.key, e.image]));
    const resampled = resampleHeightfield(demMap, origin, sizeM, HEIGHTFIELD_SPACING_M);
    const hydro = buildHydrology(resampled.heights, resampled.gridSize, sizeM, HEIGHTFIELD_SPACING_M, origin, area.osm);
    const biomeMask = buildBiomeMask(
      imgMap, resampled.heights, hydro.waterMask, resampled.gridSize, sizeM,
      HEIGHTFIELD_SPACING_M, resampled.minElev, resampled.maxElev, origin, area.osm,
    );
    const heights = new Float32Array(resampled.heights.length);
    const activeWaterSurface = new Float32Array(hydro.waterSurface.length);
    applyHeightSliders(
      resampled.heights, hydro.waterDepth, hydro.waterSurface,
      resampled.minElev, resampled.maxElev, params, heights, activeWaterSurface,
    );
    return {
      params,
      sizeM,
      halfM: sizeM * 0.5,
      gridSize: resampled.gridSize,
      spacingM: HEIGHTFIELD_SPACING_M,
      minElev: resampled.minElev,
      maxElev: resampled.maxElev,
      originalHeights: resampled.heights,
      heights,
      waterDepth: hydro.waterDepth,
      waterSurface: hydro.waterSurface,
      activeWaterSurface,
      biomeMask,
      lakes: hydro.lakes,
      rivers: hydro.rivers,
      preview: {
        gridSize: PREVIEW_GRID_SIZE,
        sizeM,
        minElev: resampled.minElev,
        maxElev: resampled.maxElev,
        originalHeights: downsampleFloatGrid(resampled.heights, resampled.gridSize, PREVIEW_GRID_SIZE),
        waterDepth: downsampleFloatGrid(hydro.waterDepth, resampled.gridSize, PREVIEW_GRID_SIZE),
        waterSurface: downsampleWaterSurfacePreview(hydro.waterSurface, resampled.gridSize, PREVIEW_GRID_SIZE),
        biomeMask: downsampleByteGrid(biomeMask, resampled.gridSize, PREVIEW_GRID_SIZE),
      },
      osmWaterCount: area.osm.water.length,
    };
  }

  /** Non-cumulatively recomputes full-resolution heights from originalHeights using current sliders. */
  private materializeCurrentSliders(): GeneratedMapData | null {
    const d = this.generatedData;
    if (!d) return null;
    d.params = {
      ...d.params,
      ...this.sliders,
    };
    applyHeightSliders(
      d.originalHeights,
      d.waterDepth,
      d.waterSurface,
      d.minElev,
      d.maxElev,
      this.sliders,
      d.heights,
      d.activeWaterSurface,
    );
    return d;
  }

  private handleGenerateAndStart(): void {
    const data = this.materializeCurrentSliders();
    if (!data) return;
    this.cb.onStartGame(data);
  }

  private openSaveModal(): void {
    if (!this.generatedData) return;
    const p = this.generatedData.params;
    this.saveNameInput.value = `Map ${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}`;
    this.saveMsgEl.classList.add('hidden');
    this.saveModal.classList.remove('hidden');
    this.saveNameInput.focus();
    this.saveNameInput.select();
  }

  private async confirmSave(): Promise<void> {
    const data = this.materializeCurrentSliders();
    if (!data) return;
    const name = this.saveNameInput.value.trim() || `Map ${data.params.lat.toFixed(3)}, ${data.params.lon.toFixed(3)}`;
    this.saveMsgEl.className = 'text-[11px] text-[#c7bfa8]';
    this.saveMsgEl.textContent = 'Saving to IndexedDB...';
    this.saveMsgEl.classList.remove('hidden');
    try {
      await saveMapToDb(name, data);
      this.saveMsgEl.className = 'text-[11px] text-[#9ec47c]';
      this.saveMsgEl.textContent = `Saved "${name}".`;
      window.setTimeout(() => this.saveModal.classList.add('hidden'), 650);
    } catch (err) {
      this.saveMsgEl.className = 'text-[11px] text-[#d97862]';
      this.saveMsgEl.textContent = err instanceof Error ? err.message : 'Failed to save map.';
    }
  }

  private cancelActiveWork(): void {
    this.abortCtrl?.abort();
    this.abortCtrl = null;
    this.searchAbort?.abort();
    this.searchAbort = null;
    this.setProgress(false);
  }

  show(): void {
    this.el.classList.remove('hidden');
    if (!this.preview) {
      this.preview = new Preview3D(this.previewHost);
      if (this.generatedData) {
        this.preview.setPreviewData(this.generatedData.preview, this.sliders);
      }
    }
  }

  hide(): void {
    this.cancelActiveWork();
    this.saveModal.classList.add('hidden');
    this.el.classList.add('hidden');
    // Free WebGL context while in Main Menu / Gameplay
    this.preview?.dispose();
    this.preview = null;
  }

  dispose(): void {
    this.hide();
    this.worker?.terminate();
    this.worker = null;
    this.el.remove();
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
