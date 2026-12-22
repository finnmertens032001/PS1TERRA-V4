/**
 * Map Generator screen (New Map, ZERO OSM, no embedded 2D map).
 * Left top: Coordinate box, Enter-only Nominatim place search, Load Area button.
 * Left main: Large 3D preview (orbit, zoom, flat biomes + banks + exact rivers, north marker).
 * Right side: Map Size, Sea Level, Terrain Height Scale, Mountain Height,
 *             River Density, Width, Depth, Erosion Strength, Meandering, Beach Width.
 * Live Web Worker preview updates (<300 ms) with request coalescing.
 */

import { CONFIG } from '../config';
import { parseCoordinates } from '../core/geo';
import { downloadSquareArea } from '../data/areaLoader';
import { searchPlaceNominatim, type PlaceSearchResult } from '../data/nominatim';
import { saveMapToDb } from '../storage/mapStore';
import {
  DEFAULT_MAP_SLIDERS,
  MAX_MAP_SIZE_KM,
  MIN_MAP_SIZE_KM,
  type CoarseReliefData,
  type GeneratedMapData,
  type MapGenerationParams,
  type MapPreviewData,
  type MapSliderParams,
  type RiverClass,
  type RiverClassOverride,
  type UserEditMeta,
  type UserWaterEdit,
} from '../terrain/mapTypes';
import type { MapWorkerRequest, MapWorkerResponse } from '../terrain/mapWorker';
import { estimateTreeLineM } from '../world/biomeEcology';
import { MapEditor2D, type MapEditorTool, type MapViewMode } from './mapEditor2d';
import { Preview3D } from './preview3d';

export interface MapGeneratorCallbacks {
  onStartGame: (data: GeneratedMapData) => void;
  onBack: () => void;
}

interface SliderControl {
  input: HTMLInputElement;
  valEl: HTMLElement;
}

export class MapGeneratorScreen {
  private readonly el: HTMLElement;
  private readonly coordInput: HTMLInputElement;
  private readonly searchInput: HTMLInputElement;
  private readonly searchResultsEl: HTMLElement;
  private readonly loadAreaBtn: HTMLButtonElement;
  private readonly previewHost: HTMLElement;
  private readonly editor2dHost: HTMLElement;
  private readonly toolBarEl: HTMLElement;
  private readonly toolButtons = new Map<MapEditorTool, HTMLButtonElement>();
  private readonly finishBtn: HTMLButtonElement;
  private readonly undoBtn: HTMLButtonElement;
  private readonly deleteBtn: HTMLButtonElement;
  private readonly resetViewBtn: HTMLButtonElement;
  private readonly biomeViewBtn: HTMLButtonElement;
  private readonly inspectorEl: HTMLElement;
  private readonly emptyHint: HTMLElement;
  private readonly progressWrap: HTMLElement;
  private readonly progressBar: HTMLElement;
  private readonly progressText: HTMLElement;
  private readonly previewTimingEl: HTMLElement;
  private readonly errorEl: HTMLElement;

  private readonly sizeCtrl: SliderControl;
  private readonly seaToggle: HTMLInputElement;
  private readonly seaCtrl: SliderControl;
  private readonly startBtn: HTMLButtonElement;
  private readonly saveBtn: HTMLButtonElement;

  private readonly saveModal: HTMLElement;
  private readonly saveNameInput: HTMLInputElement;
  private readonly saveMsgEl: HTMLElement;

  private readonly zoom: number;
  private readonly cb: MapGeneratorCallbacks;
  private preview: Preview3D | null = null;
  private editor2d: MapEditor2D | null = null;
  private areaReady = false;
  private currentLat = 0;
  private currentLon = 0;
  private mapSizeKm = MAX_MAP_SIZE_KM;
  private sliders: MapSliderParams = { ...DEFAULT_MAP_SLIDERS };
  private coarseRelief: CoarseReliefData | null = null;
  private lastPreview: MapPreviewData | null = null;
  private waterEdits: UserWaterEdit[] = [];
  private undoStack: Array<{ waterEdits: UserWaterEdit[]; riverOverrides: Record<number, RiverClassOverride> }> = [];
  private selectedEditIds = new Set<string>();
  private selectedAutoRiverIds = new Set<number>();
  private riverOverrides: Record<number, RiverClassOverride> = {};
  private editMetas: UserEditMeta[] = [];
  private activeTool: MapEditorTool = 'select';
  private viewMode: MapViewMode = 'relief';
  private draftCount = 0;
  private busy = false;
  private abortCtrl: AbortController | null = null;
  private searchAbort: AbortController | null = null;
  private worker: Worker | null = null;
  private workerReqId = 0;
  private readonly onKeyDownBound: (e: KeyboardEvent) => void;

  // Coalescing for silky <300ms live worker preview updates while dragging sliders or handles
  private previewInFlight = false;
  private previewQueued = false;
  private lastPreviewStartMs = 0;

  constructor(
    parent: HTMLElement,
    defaultLat: number,
    defaultLon: number,
    zoom: number,
    cb: MapGeneratorCallbacks,
  ) {
    this.zoom = zoom;
    this.cb = cb;
    this.currentLat = defaultLat;
    this.currentLon = defaultLon;

    this.el = document.createElement('div');
    this.el.className = 'hidden pointer-events-auto fixed inset-0 z-30 flex flex-col bg-[#0d0c0a] text-[12px] text-[#dcd4c0] md:flex-row';
    this.el.setAttribute('aria-label', 'Map Generator');

    // ================= LEFT COLUMN =================
    const left = document.createElement('div');
    left.className = 'flex min-h-0 flex-1 flex-col gap-2.5 p-3';

    const topBar = document.createElement('div');
    topBar.className = 'relative flex flex-col gap-2 border border-[#5f5848] bg-[#171511] p-2.5';

    const inputRow = document.createElement('div');
    inputRow.className = 'flex flex-wrap items-end gap-2';

    const coordWrap = document.createElement('label');
    coordWrap.className = 'flex min-w-[180px] flex-1 flex-col gap-1 text-[10px] uppercase tracking-wider text-[#9b9380]';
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
    searchWrap.className = 'flex min-w-[180px] flex-1 flex-col gap-1 text-[10px] uppercase tracking-wider text-[#9b9380]';
    searchWrap.textContent = 'Place Search (press Enter)';
    this.searchInput = document.createElement('input');
    this.searchInput.type = 'text';
    this.searchInput.placeholder = 'Search city, peak, valley... (Enter)';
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

    // Water editing toolbar + inspector strip
    this.toolBarEl = document.createElement('div');
    this.toolBarEl.className = 'flex flex-wrap items-center gap-1.5 border border-[#5f5848] bg-[#171511] px-2.5 py-1.5';
    const toolDefs: Array<{ id: MapEditorTool; label: string; title: string }> = [
      { id: 'select', label: 'Select', title: 'Select or drag rivers, lakes & ponds' },
      { id: 'river', label: 'River', title: 'Click start, optional waypoints & end (outside border allowed)' },
      { id: 'fillLake', label: 'Fill Lake', title: 'Click a valley or lowland to flood to a water level' },
      { id: 'pondCircle', label: 'Pond', title: 'Click to place a circular pond or lake' },
      { id: 'pondPoly', label: 'Outline', title: 'Click vertices to draw a pond/lake outline' },
    ];
    for (const def of toolDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = def.label;
      btn.title = def.title;
      btn.className = 'cursor-pointer border px-2 py-1 text-[10px] uppercase tracking-wider';
      btn.addEventListener('click', () => this.setTool(def.id));
      this.toolButtons.set(def.id, btn);
      this.toolBarEl.appendChild(btn);
    }

    const spacer = document.createElement('div');
    spacer.className = 'flex-1';
    this.toolBarEl.appendChild(spacer);

    this.finishBtn = document.createElement('button');
    this.finishBtn.type = 'button';
    this.finishBtn.textContent = 'Finish';
    this.finishBtn.className = 'hidden cursor-pointer border border-[#6ea862] bg-[#1e2d1a] px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-[#b7e2ad] hover:bg-[#2a3f24]';
    this.finishBtn.addEventListener('click', () => this.editor2d?.finishDraft());

    this.resetViewBtn = document.createElement('button');
    this.resetViewBtn.type = 'button';
    this.resetViewBtn.textContent = 'Fit 2D';
    this.resetViewBtn.className = 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-2 py-1 text-[10px] uppercase tracking-wider text-[#c7bfa8] hover:bg-[#312c22]';
    this.resetViewBtn.addEventListener('click', () => this.editor2d?.resetView());

    this.undoBtn = document.createElement('button');
    this.undoBtn.type = 'button';
    this.undoBtn.textContent = 'Undo';
    this.undoBtn.disabled = true;
    this.undoBtn.className = 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-2 py-1 text-[10px] uppercase tracking-wider text-[#dcd4c0] hover:bg-[#312c22] disabled:cursor-not-allowed disabled:opacity-40';
    this.undoBtn.addEventListener('click', () => this.handleUndo());

    this.deleteBtn = document.createElement('button');
    this.deleteBtn.type = 'button';
    this.deleteBtn.textContent = 'Delete';
    this.deleteBtn.disabled = true;
    this.deleteBtn.className = 'cursor-pointer border border-[#7c4134] bg-[#2b1a16] px-2 py-1 text-[10px] uppercase tracking-wider text-[#e8a192] hover:bg-[#3c241f] disabled:cursor-not-allowed disabled:opacity-40';
    this.deleteBtn.addEventListener('click', () => this.handleDeleteSelected());

    this.biomeViewBtn = document.createElement('button');
    this.biomeViewBtn.type = 'button';
    this.biomeViewBtn.textContent = 'Biome View';
    this.biomeViewBtn.title = 'Toggle Biome & Forest Density view (light edge -> dark core)';
    this.biomeViewBtn.className = 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-2 py-1 text-[10px] uppercase tracking-wider text-[#c7bfa8] hover:bg-[#312c22]';
    this.biomeViewBtn.addEventListener('click', () => {
      this.viewMode = this.viewMode === 'relief' ? 'biome' : 'relief';
      const active = this.viewMode === 'biome';
      this.biomeViewBtn.className = active
        ? 'cursor-pointer border border-[#7ea862] bg-[#22341b] px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-[#c4eab0]'
        : 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-2 py-1 text-[10px] uppercase tracking-wider text-[#c7bfa8] hover:bg-[#312c22]';
      this.editor2d?.setViewMode(this.viewMode);
      const treeLineM = estimateTreeLineM(this.currentLat);
      this.preview?.setViewMode(this.viewMode, this.currentLat, treeLineM);
      if (this.lastPreview) {
        this.editor2d?.setBiomePreview(this.lastPreview, this.currentLat, treeLineM);
      }
    });

    this.toolBarEl.append(this.finishBtn, this.biomeViewBtn, this.resetViewBtn, this.undoBtn, this.deleteBtn);
    left.appendChild(this.toolBarEl);

    this.inspectorEl = document.createElement('div');
    this.inspectorEl.className = 'hidden flex-wrap items-center gap-x-4 gap-y-1.5 border border-[#5f5848] bg-[#14120e] px-2.5 py-1.5 text-[10px]';
    left.appendChild(this.inspectorEl);

    // Side-by-side 2D relief editor + 3D preview
    const previewWrap = document.createElement('div');
    previewWrap.className = 'relative grid min-h-[280px] flex-1 grid-cols-1 gap-2 lg:grid-cols-2';

    const editorFrame = document.createElement('div');
    editorFrame.className = 'relative min-h-[220px] border border-[#5f5848] bg-[#0e0d0a]';
    this.editor2dHost = document.createElement('div');
    this.editor2dHost.className = 'h-full w-full';
    editorFrame.appendChild(this.editor2dHost);
    const editorHint = document.createElement('div');
    editorHint.className = 'pointer-events-none absolute bottom-1.5 left-1.5 border border-[#3b362b] bg-[#14120e]/85 px-1.5 py-0.5 text-[9px] text-[#9b9380]';
    editorHint.textContent = '2D Relief (35×35km) · Ctrl+click/drag multi-select · Ctrl+A all · Shift/Right-drag pan';
    editorFrame.appendChild(editorHint);

    const view3dFrame = document.createElement('div');
    view3dFrame.className = 'relative min-h-[220px] border border-[#5f5848] bg-[#10110f]';
    this.previewHost = document.createElement('div');
    this.previewHost.className = 'h-full w-full';
    view3dFrame.appendChild(this.previewHost);

    const previewHint = document.createElement('div');
    previewHint.className = 'pointer-events-none absolute bottom-1.5 left-1.5 border border-[#3b362b] bg-[#14120e]/85 px-1.5 py-0.5 text-[9px] text-[#9b9380]';
    previewHint.textContent = '3D Preview · Drag orbit · Scroll zoom';
    view3dFrame.appendChild(previewHint);

    this.previewTimingEl = document.createElement('div');
    this.previewTimingEl.className = 'hidden pointer-events-none absolute bottom-1.5 right-1.5 border border-[#3b362b] bg-[#14120e]/85 px-1.5 py-0.5 font-mono text-[9px] text-[#c7bfa8] tabular-nums';
    view3dFrame.appendChild(this.previewTimingEl);

    previewWrap.append(editorFrame, view3dFrame);

    this.emptyHint = document.createElement('div');
    this.emptyHint.className = 'pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[#10110f]/82 p-6 text-center text-[#9b9380]';
    this.emptyHint.innerHTML =
      '<div class="text-xs font-bold uppercase tracking-widest text-[#c7bfa8]">2D Water Editor & 3D Terrain Preview</div>' +
      '<div class="text-[11px]">Paste coordinates or search a place and press Enter, then click <span class="text-[#e8be78]">Load Area</span>.</div>';
    previewWrap.appendChild(this.emptyHint);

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

    // ================= RIGHT COLUMN =================
    const right = document.createElement('aside');
    right.className = 'flex w-full shrink-0 flex-col justify-between gap-3 border-t border-[#5f5848] bg-[#171511] p-3.5 md:w-72 md:border-l md:border-t-0';

    const scrollWrap = document.createElement('div');
    scrollWrap.className = 'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1';

    const heading = document.createElement('h2');
    heading.className = 'border-b border-[#3b362b] pb-1.5 text-sm font-bold uppercase tracking-widest text-[#e8be78]';
    heading.textContent = 'Map Generator';
    scrollWrap.appendChild(heading);

    // Terrain section
    this.sizeCtrl = this.makeSlider(scrollWrap, 'Map Size', MIN_MAP_SIZE_KM, MAX_MAP_SIZE_KM, 1, this.mapSizeKm, (v) => {
      this.mapSizeKm = v;
      return `${v}×${v} km`;
    }, 'Applied on Load Area');

    // Sea Level toggle + slider
    const seaGroup = document.createElement('div');
    seaGroup.className = 'flex flex-col gap-1';
    const seaHead = document.createElement('div');
    seaHead.className = 'flex items-center justify-between text-[10px] uppercase tracking-wider text-[#c7bfa8]';
    const seaLeft = document.createElement('label');
    seaLeft.className = 'flex cursor-pointer items-center gap-1.5';
    this.seaToggle = document.createElement('input');
    this.seaToggle.type = 'checkbox';
    this.seaToggle.checked = this.sliders.seaLevelEnabled;
    this.seaToggle.className = 'cursor-pointer accent-[#d8a760]';
    const seaTitle = document.createElement('span');
    seaTitle.textContent = 'Sea Level';
    seaLeft.append(this.seaToggle, seaTitle);
    const seaVal = document.createElement('span');
    seaVal.className = 'font-mono text-[#e8be78] tabular-nums';
    seaVal.textContent = 'OFF';
    seaHead.append(seaLeft, seaVal);
    const seaInput = document.createElement('input');
    seaInput.type = 'range';
    seaInput.min = '0';
    seaInput.max = '400';
    seaInput.step = '1';
    seaInput.value = String(this.sliders.seaLevelOffsetM);
    seaInput.disabled = !this.sliders.seaLevelEnabled;
    seaInput.className = 'w-full cursor-pointer accent-[#d8a760] disabled:opacity-40';
    this.seaCtrl = { input: seaInput, valEl: seaVal };
    this.seaToggle.addEventListener('change', () => {
      this.sliders.seaLevelEnabled = this.seaToggle.checked;
      seaInput.disabled = !this.sliders.seaLevelEnabled;
      seaVal.textContent = this.sliders.seaLevelEnabled ? `+${Math.round(this.sliders.seaLevelOffsetM)} m` : 'OFF';
      this.requestLivePreview();
    });
    seaInput.addEventListener('input', () => {
      this.sliders.seaLevelOffsetM = Number(seaInput.value);
      seaVal.textContent = this.sliders.seaLevelEnabled ? `+${Math.round(this.sliders.seaLevelOffsetM)} m` : 'OFF';
      this.requestLivePreview();
    });
    seaGroup.append(seaHead, seaInput);
    scrollWrap.appendChild(seaGroup);

    this.makeSlider(scrollWrap, 'Terrain Height Scale', 0.2, 3.0, 0.05, this.sliders.heightScale, (v) => {
      this.sliders.heightScale = v;
      this.requestLivePreview();
      return `${v.toFixed(2)}×`;
    });
    this.makeSlider(scrollWrap, 'Mountain Height', 0.5, 3.0, 0.05, this.sliders.mountainHeight, (v) => {
      this.sliders.mountainHeight = v;
      this.requestLivePreview();
      return `${v.toFixed(2)}×`;
    });

    // Rivers & Banks divider
    const rHead = document.createElement('div');
    rHead.className = 'mt-1 border-t border-[#3b362b] pt-2 text-[10px] font-bold uppercase tracking-widest text-[#8dbbe0]';
    rHead.textContent = 'Automatic Rivers & Banks';
    scrollWrap.appendChild(rHead);

    // Match real satellite water width toggle (water detection only, never displayed)
    const matchRow = document.createElement('label');
    matchRow.className = 'flex cursor-pointer items-center justify-between text-[10px] uppercase tracking-wider text-[#c7bfa8]';
    const matchLbl = document.createElement('span');
    matchLbl.textContent = 'Match Real Width';
    const matchChk = document.createElement('input');
    matchChk.type = 'checkbox';
    matchChk.checked = this.sliders.matchRealWidth;
    matchChk.className = 'cursor-pointer accent-[#d8a760]';
    matchChk.addEventListener('change', () => {
      this.sliders.matchRealWidth = matchChk.checked;
      this.requestLivePreview();
    });
    matchRow.append(matchLbl, matchChk);
    scrollWrap.appendChild(matchRow);

    this.makeSlider(scrollWrap, 'River Density', 0, 2.0, 0.05, this.sliders.riverDensity, (v) => {
      this.sliders.riverDensity = v;
      this.requestLivePreview();
      return v <= 0.02 ? 'OFF' : `${v.toFixed(2)}×`;
    });
    this.makeSlider(scrollWrap, 'Main River Width', 40, 2000, 10, this.sliders.mainRiverWidthM, (v) => {
      this.sliders.mainRiverWidthM = v;
      this.requestLivePreview();
      return `${Math.round(v)} m`;
    }, 'For main rivers (200–600 m default, up to 2000 m)');
    this.makeSlider(scrollWrap, 'River Width Scale', 0.2, 3.0, 0.05, this.sliders.riverWidth, (v) => {
      this.sliders.riverWidth = v;
      this.requestLivePreview();
      return `${v.toFixed(2)}×`;
    });
    this.makeSlider(scrollWrap, 'River Depth', 0.2, 3.0, 0.05, this.sliders.riverDepth, (v) => {
      this.sliders.riverDepth = v;
      this.requestLivePreview();
      return `${v.toFixed(2)}×`;
    });
    this.makeSlider(scrollWrap, 'Erosion Strength', 0, 2.5, 0.05, this.sliders.erosionStrength, (v) => {
      this.sliders.erosionStrength = v;
      this.requestLivePreview();
      return `${v.toFixed(2)}×`;
    });
    this.makeSlider(scrollWrap, 'Meandering', 0, 2.0, 0.05, this.sliders.meandering, (v) => {
      this.sliders.meandering = v;
      this.requestLivePreview();
      return `${v.toFixed(2)}×`;
    });
    this.makeSlider(scrollWrap, 'Beach Width', 0, 3.0, 0.05, this.sliders.beachWidth, (v) => {
      this.sliders.beachWidth = v;
      this.requestLivePreview();
      return v <= 0.02 ? 'OFF' : `${v.toFixed(2)}×`;
    });

    right.appendChild(scrollWrap);

    // Bottom buttons
    const btnGroup = document.createElement('div');
    btnGroup.className = 'flex flex-col gap-2 border-t border-[#3b362b] pt-2.5';
    this.startBtn = document.createElement('button');
    this.startBtn.type = 'button';
    this.startBtn.textContent = 'Generate & Start';
    this.startBtn.disabled = true;
    this.startBtn.className = 'w-full cursor-pointer border border-[#a88246] bg-[#2f2414] py-2 text-xs font-bold uppercase tracking-wider text-[#f2cf8e] hover:bg-[#3f301b] disabled:cursor-not-allowed disabled:opacity-45';
    this.startBtn.addEventListener('click', () => void this.handleGenerateAndStart());

    const secondaryRow = document.createElement('div');
    secondaryRow.className = 'grid grid-cols-2 gap-2';
    this.saveBtn = document.createElement('button');
    this.saveBtn.type = 'button';
    this.saveBtn.textContent = 'Save';
    this.saveBtn.disabled = true;
    this.saveBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] py-1.5 text-[11px] uppercase tracking-wider text-[#dcd4c0] hover:bg-[#312c22] disabled:cursor-not-allowed disabled:opacity-45';
    this.saveBtn.addEventListener('click', () => this.openSaveModal());
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.textContent = 'Back';
    backBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] py-1.5 text-[11px] uppercase tracking-wider text-[#dcd4c0] hover:bg-[#312c22]';
    backBtn.addEventListener('click', () => {
      this.cancelActiveWork();
      this.cb.onBack();
    });
    secondaryRow.append(this.saveBtn, backBtn);
    btnGroup.append(this.startBtn, secondaryRow);
    right.appendChild(btnGroup);

    this.el.append(left, right);

    // Inline save dialog (no window.prompt)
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

    this.onKeyDownBound = (e) => {
      if (this.el.classList.contains('hidden')) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        this.handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        if (!this.areaReady) return;
        e.preventDefault();
        this.handleSelectAll();
      } else if (e.key === 'Escape') {
        if (this.draftCount > 0) {
          this.editor2d?.cancelDraft();
        } else if (this.getSelectionCount() > 0) {
          this.handleSelectionChange(new Set(), new Set());
        } else {
          this.setTool('select');
        }
      } else if (e.key === 'Enter' && this.draftCount > 0) {
        this.editor2d?.finishDraft();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && this.getSelectionCount() > 0) {
        e.preventDefault();
        this.handleDeleteSelected();
      }
    };
    window.addEventListener('keydown', this.onKeyDownBound);
    this.updateToolButtons();
  }

  private makeSlider(
    parent: HTMLElement,
    label: string,
    min: number,
    max: number,
    step: number,
    initial: number,
    onChange: (val: number) => string,
    note?: string,
  ): SliderControl {
    const grp = document.createElement('label');
    grp.className = 'flex flex-col gap-1';
    const head = document.createElement('div');
    head.className = 'flex items-center justify-between text-[10px] uppercase tracking-wider text-[#c7bfa8]';
    const title = document.createElement('span');
    title.textContent = label;
    const valEl = document.createElement('span');
    valEl.className = 'font-mono text-[#e8be78] tabular-nums';
    head.append(title, valEl);
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(initial);
    input.className = 'w-full cursor-pointer accent-[#d8a760]';
    valEl.textContent = onChange(initial);
    input.addEventListener('input', () => {
      valEl.textContent = onChange(Number(input.value));
    });
    grp.append(head, input);
    if (note) {
      const n = document.createElement('div');
      n.className = 'text-[9px] text-[#7c7566]';
      n.textContent = note;
      grp.appendChild(n);
    }
    parent.appendChild(grp);
    return { input, valEl };
  }

  private setTool(tool: MapEditorTool): void {
    this.activeTool = tool;
    this.editor2d?.setTool(tool);
    this.updateToolButtons();
  }

  private updateToolButtons(): void {
    for (const [id, btn] of this.toolButtons) {
      const active = id === this.activeTool;
      btn.className = active
        ? 'cursor-pointer border border-[#e8be78] bg-[#3b2d18] px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-[#f2cf8e]'
        : 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-2 py-1 text-[10px] uppercase tracking-wider text-[#c7bfa8] hover:bg-[#312c22]';
    }
    const canFinish =
      (this.activeTool === 'river' && this.draftCount >= 2) ||
      (this.activeTool === 'pondPoly' && this.draftCount >= 3);
    this.finishBtn.classList.toggle('hidden', !canFinish);
    const selCount = this.getSelectionCount();
    this.undoBtn.disabled = this.undoStack.length === 0 || !this.areaReady;
    this.deleteBtn.disabled = selCount === 0 || !this.areaReady;
    this.deleteBtn.textContent = selCount > 1 ? `Delete (${selCount})` : 'Delete';
  }

  private getSelectionCount(): number {
    return this.selectedEditIds.size + this.selectedAutoRiverIds.size;
  }

  private cloneEdits(list: ReadonlyArray<UserWaterEdit>): UserWaterEdit[] {
    return list.map((e) => {
      if (e.type === 'river') return { ...e, waypoints: e.waypoints.map((p) => ({ ...p })) };
      if (e.type === 'fillLake') return { ...e, seed: { ...e.seed } };
      return { ...e, center: { ...e.center }, outline: e.outline.map((p) => ({ ...p })) };
    });
  }

  private cloneOverrides(ov: Record<number, RiverClassOverride>): Record<number, RiverClassOverride> {
    const out: Record<number, RiverClassOverride> = {};
    for (const [k, v] of Object.entries(ov)) {
      out[Number(k)] = { ...v };
    }
    return out;
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push({
      waterEdits: this.cloneEdits(this.waterEdits),
      riverOverrides: this.cloneOverrides(this.riverOverrides),
    });
    if (this.undoStack.length > 40) this.undoStack.shift();
    this.updateToolButtons();
  }

  private syncSelection(): void {
    this.editor2d?.setState(this.waterEdits, this.selectedEditIds, this.selectedAutoRiverIds);
    this.preview?.setSelectedWater(this.selectedEditIds, this.selectedAutoRiverIds);
    this.updateToolButtons();
    this.renderInspector();
  }

  private handleAddEdit(edit: UserWaterEdit): void {
    this.pushUndoSnapshot();
    this.waterEdits = [...this.waterEdits, edit];
    this.selectedEditIds = new Set([edit.id]);
    this.selectedAutoRiverIds = new Set();
    this.setTool('select');
    this.syncSelection();
    this.requestLivePreview();
  }

  private handleUpdateEdit(edit: UserWaterEdit, pushUndo: boolean): void {
    if (pushUndo) this.pushUndoSnapshot();
    this.waterEdits = this.waterEdits.map((e) => (e.id === edit.id ? edit : e));
    this.editor2d?.setState(this.waterEdits, this.selectedEditIds, this.selectedAutoRiverIds);
    this.requestLivePreview();
  }

  private handleSelectionChange(editIds: Set<string>, autoRiverIds: Set<number>): void {
    this.selectedEditIds = editIds;
    this.selectedAutoRiverIds = autoRiverIds;
    this.syncSelection();
  }

  private handleSelectAll(): void {
    const editIds = new Set(this.waterEdits.map((e) => e.id));
    const autoRiverIds = new Set<number>();
    if (this.lastPreview) {
      for (const r of this.lastPreview.rivers) {
        if (!r.isUser) autoRiverIds.add(r.id);
      }
    }
    this.handleSelectionChange(editIds, autoRiverIds);
  }

  private handleUndo(): void {
    if (this.undoStack.length === 0) return;
    const snap = this.undoStack.pop()!;
    this.waterEdits = snap.waterEdits;
    this.riverOverrides = snap.riverOverrides;
    const validEdits = new Set(this.waterEdits.map((e) => e.id));
    for (const id of [...this.selectedEditIds]) {
      if (!validEdits.has(id)) this.selectedEditIds.delete(id);
    }
    this.syncSelection();
    this.requestLivePreview();
  }

  private handleDeleteSelected(): void {
    if (this.getSelectionCount() === 0) return;
    this.pushUndoSnapshot();
    if (this.selectedEditIds.size > 0) {
      this.waterEdits = this.waterEdits.filter((e) => !this.selectedEditIds.has(e.id));
    }
    if (this.selectedAutoRiverIds.size > 0) {
      const nextOv = this.cloneOverrides(this.riverOverrides);
      for (const rid of this.selectedAutoRiverIds) {
        nextOv[rid] = { ...nextOv[rid], deleted: true };
      }
      this.riverOverrides = nextOv;
    }
    this.selectedEditIds = new Set();
    this.selectedAutoRiverIds = new Set();
    this.syncSelection();
    this.requestLivePreview();
  }

  private applyBulkClass(cls: RiverClass): void {
    const defaultW = cls === 'stream' ? 6 : cls === 'river' ? 40 : Math.min(2000, this.sliders.mainRiverWidthM);
    this.pushUndoSnapshot();
    if (this.selectedAutoRiverIds.size > 0) {
      const nextOv = this.cloneOverrides(this.riverOverrides);
      for (const rid of this.selectedAutoRiverIds) {
        nextOv[rid] = { ...nextOv[rid], riverClass: cls, widthM: defaultW };
      }
      this.riverOverrides = nextOv;
    }
    if (this.selectedEditIds.size > 0) {
      this.waterEdits = this.waterEdits.map((e) =>
        this.selectedEditIds.has(e.id) && e.type === 'river' ? { ...e, riverClass: cls, widthM: defaultW } : e,
      );
    }
    this.requestLivePreview();
  }

  private applyBulkWidth(widthM: number, pushUndo: boolean): void {
    if (pushUndo) this.pushUndoSnapshot();
    if (this.selectedAutoRiverIds.size > 0) {
      const nextOv = this.cloneOverrides(this.riverOverrides);
      for (const rid of this.selectedAutoRiverIds) {
        nextOv[rid] = { ...nextOv[rid], widthM };
      }
      this.riverOverrides = nextOv;
    }
    if (this.selectedEditIds.size > 0) {
      this.waterEdits = this.waterEdits.map((e) =>
        this.selectedEditIds.has(e.id) && e.type === 'river' ? { ...e, widthM } : e,
      );
    }
    this.requestLivePreview();
  }

  private applyBulkDepth(depthM: number, pushUndo: boolean): void {
    if (pushUndo) this.pushUndoSnapshot();
    if (this.selectedAutoRiverIds.size > 0) {
      const nextOv = this.cloneOverrides(this.riverOverrides);
      for (const rid of this.selectedAutoRiverIds) {
        nextOv[rid] = { ...nextOv[rid], depthM };
      }
      this.riverOverrides = nextOv;
    }
    if (this.selectedEditIds.size > 0) {
      this.waterEdits = this.waterEdits.map((e) =>
        this.selectedEditIds.has(e.id) && (e.type === 'river' || e.type === 'pond') ? { ...e, depthM } : e,
      );
    }
    this.requestLivePreview();
  }

  private renderInspector(): void {
    const selCount = this.getSelectionCount();
    const sel =
      selCount === 1 && this.selectedEditIds.size === 1
        ? this.waterEdits.find((e) => e.id === this.selectedEditIds.values().next().value) ?? null
        : null;
    const autoRiver =
      selCount === 1 && this.selectedAutoRiverIds.size === 1 && this.lastPreview
        ? this.lastPreview.rivers.find((r) => !r.isUser && r.id === this.selectedAutoRiverIds.values().next().value) ?? null
        : null;

    if (selCount === 0) {
      this.inspectorEl.innerHTML = '';
      this.inspectorEl.classList.add('hidden');
      this.inspectorEl.classList.remove('flex');
      return;
    }
    this.inspectorEl.classList.remove('hidden');
    this.inspectorEl.classList.add('flex');
    this.inspectorEl.innerHTML = '';

    const title = document.createElement('span');
    title.className = 'font-bold uppercase tracking-wider text-[#e8be78]';

    const addInlineSlider = (
      label: string,
      min: number,
      max: number,
      step: number,
      val: number,
      fmt: (v: number) => string,
      onInput: (v: number, firstMove: boolean) => void,
    ) => {
      const wrap = document.createElement('label');
      wrap.className = 'flex items-center gap-1.5 text-[#c7bfa8]';
      const lbl = document.createElement('span');
      lbl.textContent = label;
      const inp = document.createElement('input');
      inp.type = 'range';
      inp.min = String(min);
      inp.max = String(max);
      inp.step = String(step);
      inp.value = String(val);
      inp.className = 'w-24 cursor-pointer accent-[#d8a760]';
      const read = document.createElement('span');
      read.className = 'min-w-[44px] font-mono text-[#e8be78] tabular-nums';
      read.textContent = fmt(val);
      let pushed = false;
      inp.addEventListener('pointerdown', () => { pushed = false; });
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        read.textContent = fmt(v);
        onInput(v, !pushed);
        pushed = true;
      });
      wrap.append(lbl, inp, read);
      this.inspectorEl.appendChild(wrap);
    };

    const addBadge = (text: string, tone: 'info' | 'warn') => {
      const b = document.createElement('span');
      b.className =
        tone === 'warn'
          ? 'border border-[#c95e47] bg-[#361b15] px-1.5 py-0.5 font-bold text-[#ffac99]'
          : 'border border-[#466c8a] bg-[#16232e] px-1.5 py-0.5 text-[#9bd6ff]';
      b.textContent = text;
      this.inspectorEl.appendChild(b);
    };

    const addClassButtons = (curr: RiverClass, onPick: (c: RiverClass) => void) => {
      const grp = document.createElement('div');
      grp.className = 'flex items-center gap-0.5';
      (['stream', 'river', 'main'] as RiverClass[]).forEach((cls) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = cls === 'main' ? 'Main' : cls === 'river' ? 'River' : 'Stream';
        b.className =
          curr === cls
            ? 'cursor-pointer border border-[#e8be78] bg-[#3b2d18] px-1.5 py-0.5 text-[9px] font-bold uppercase text-[#f2cf8e]'
            : 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-1.5 py-0.5 text-[9px] uppercase text-[#c7bfa8] hover:bg-[#312c22]';
        b.addEventListener('click', () => onPick(cls));
        grp.appendChild(b);
      });
      this.inspectorEl.appendChild(grp);
    };

    // Multi-selection bulk inspector (applies Delete / Class / Width / Depth as one undo step)
    if (selCount > 1) {
      const selectedEdits = this.waterEdits.filter((e) => this.selectedEditIds.has(e.id));
      const riverEditCount = selectedEdits.filter((e) => e.type === 'river').length;
      const lakeEditCount = selectedEdits.filter((e) => e.type === 'pond' || e.type === 'fillLake').length;
      const pondCount = selectedEdits.filter((e) => e.type === 'pond').length;
      const totalRivers = this.selectedAutoRiverIds.size + riverEditCount;

      const parts: string[] = [];
      if (totalRivers > 0) parts.push(`${totalRivers} river${totalRivers === 1 ? '' : 's'}`);
      if (lakeEditCount > 0) parts.push(`${lakeEditCount} lake${lakeEditCount === 1 ? '' : 's'}`);
      title.textContent = `${selCount} selected${parts.length ? ` (${parts.join(', ')})` : ''}`;
      this.inspectorEl.appendChild(title);

      if (totalRivers > 0) {
        addClassButtons('river', (cls) => this.applyBulkClass(cls));
        addInlineSlider('Width', 2, 2000, 2, 40, (v) => `${Math.round(v)}m`, (v, first) => {
          this.applyBulkWidth(v, first);
        });
      }
      if (totalRivers > 0 || pondCount > 0) {
        addInlineSlider('Depth', 0.3, 25, 0.2, 3.0, (v) => `${v.toFixed(1)}m`, (v, first) => {
          this.applyBulkDepth(v, first);
        });
      }
      const clrBtn = document.createElement('button');
      clrBtn.type = 'button';
      clrBtn.textContent = 'Clear';
      clrBtn.className = 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-1.5 py-0.5 text-[9px] uppercase text-[#c7bfa8] hover:bg-[#312c22]';
      clrBtn.addEventListener('click', () => this.handleSelectionChange(new Set(), new Set()));
      this.inspectorEl.appendChild(clrBtn);
      return;
    }

    if (autoRiver) {
      const ov = this.riverOverrides[autoRiver.id] ?? {};
      const currCls: RiverClass = ov.riverClass ?? autoRiver.riverClass ?? 'river';
      const midPt = autoRiver.points[Math.floor(autoRiver.points.length * 0.5)] ?? autoRiver.points[0];
      const currW = ov.widthM ?? Math.round(midPt?.widthM ?? 20);
      const currD = ov.depthM ?? Math.round((midPt?.depthM ?? 2) * 10) / 10;

      title.textContent = '1 selected · River';
      this.inspectorEl.appendChild(title);
      addClassButtons(currCls, (cls) => this.applyBulkClass(cls));
      addInlineSlider('Width', 2, 2000, 2, currW, (v) => `${Math.round(v)}m`, (v, first) => {
        this.applyBulkWidth(v, first);
      });
      addInlineSlider('Depth', 0.3, 25, 0.2, currD, (v) => `${v.toFixed(1)}m`, (v, first) => {
        this.applyBulkDepth(v, first);
      });
      if (autoRiver.detectedWidthM) {
        addBadge(`Real width ~${autoRiver.detectedWidthM} m`, 'info');
      }
      if (this.riverOverrides[autoRiver.id]) {
        const rst = document.createElement('button');
        rst.type = 'button';
        rst.textContent = 'Auto';
        rst.className = 'cursor-pointer border border-[#4f483b] bg-[#221f19] px-1.5 py-0.5 text-[9px] uppercase text-[#c7bfa8] hover:bg-[#312c22]';
        rst.addEventListener('click', () => {
          this.pushUndoSnapshot();
          const next = this.cloneOverrides(this.riverOverrides);
          delete next[autoRiver.id];
          this.riverOverrides = next;
          this.requestLivePreview();
        });
        this.inspectorEl.appendChild(rst);
      }
      return;
    }

    if (!sel) return;
    const meta = this.editMetas.find((m) => m.id === sel.id);

    if (sel.type === 'river') {
      title.textContent = 'User River';
      this.inspectorEl.appendChild(title);
      const rCls: RiverClass = sel.riverClass ?? (sel.widthM >= 130 ? 'main' : sel.widthM >= 14 ? 'river' : 'stream');
      addClassButtons(rCls, (cls) => {
        const defaultW = cls === 'stream' ? 6 : cls === 'river' ? 40 : Math.min(2000, this.sliders.mainRiverWidthM);
        this.handleUpdateEdit({ ...sel, riverClass: cls, widthM: defaultW }, true);
      });
      addInlineSlider('Width', 2, 2000, 2, sel.widthM, (v) => `${Math.round(v)}m`, (v, first) => {
        this.handleUpdateEdit({ ...sel, widthM: v }, first);
      });
      addInlineSlider('Depth', 0.3, 25, 0.2, sel.depthM, (v) => `${v.toFixed(1)}m`, (v, first) => {
        this.handleUpdateEdit({ ...sel, depthM: v }, first);
      });
      if (meta?.swappedEnds) addBadge('Ends swapped downhill', 'info');
      if (meta?.mergedWithAuto) addBadge('Merged with auto river', 'info');
      if (meta?.cutsRidge) addBadge(`⚠ Cuts through ridge (+${meta.ridgeCutM ?? 0} m)`, 'warn');
    } else if (sel.type === 'fillLake') {
      title.textContent = 'Fill Lake';
      this.inspectorEl.appendChild(title);
      const range = this.editor2d?.getReliefRange() ?? { min: 0, max: 1500 };
      const lo = Math.floor(range.min);
      const hi = Math.ceil(range.max);
      addInlineSlider('Water Level', lo, Math.max(lo + 50, hi), 1, sel.waterLevelM, (v) => `${Math.round(v)}m`, (v, first) => {
        this.handleUpdateEdit({ ...sel, waterLevelM: v }, first);
      });
      if (meta?.floodedCells !== undefined) {
        addBadge(`${meta.floodedCells} basin cells`, 'info');
      }
      if (meta?.overflowPoint) {
        addBadge('Overflow river active', 'info');
      }
    } else if (sel.type === 'pond') {
      title.textContent = sel.mode === 'circle' ? 'Pond' : 'Lake Outline';
      this.inspectorEl.appendChild(title);
      if (sel.mode === 'circle') {
        addInlineSlider('Radius', 20, Math.round(this.mapSizeKm * 350), 5, sel.radiusM, (v) => `${Math.round(v)}m`, (v, first) => {
          this.handleUpdateEdit({ ...sel, radiusM: v }, first);
        });
      }
      addInlineSlider('Depth', 0.5, 20, 0.5, sel.depthM, (v) => `${v.toFixed(1)}m`, (v, first) => {
        this.handleUpdateEdit({ ...sel, depthM: v }, first);
      });
    }
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../terrain/mapWorker.ts', import.meta.url), { type: 'module' });
      this.worker.addEventListener('message', (ev: MessageEvent<MapWorkerResponse>) => {
        const msg = ev.data;
        if (msg.type === 'preview') {
          this.previewInFlight = false;
          this.lastPreview = msg.preview;
          this.editMetas = msg.preview.editMetas ?? [];
          const elapsedMs = Math.round(performance.now() - this.lastPreviewStartMs);
          this.previewTimingEl.textContent = `${msg.preview.rivers.length} rivers · ${msg.preview.lakes.length} lakes · ${elapsedMs}ms`;
          this.previewTimingEl.classList.remove('hidden');
          const treeLineM = estimateTreeLineM(this.currentLat);
          this.preview?.applyPreviewData(msg.preview, this.currentLat, treeLineM);
          this.editor2d?.setBiomePreview(msg.preview, this.currentLat, treeLineM);
          this.editor2d?.setComputedWater(msg.preview.rivers, msg.preview.lakes ?? [], this.editMetas);
          const active = document.activeElement as HTMLInputElement | null;
          const draggingInspectorSlider =
            active !== null && active.tagName === 'INPUT' && this.inspectorEl.contains(active);
          if (!draggingInspectorSlider) this.renderInspector();
          if (this.previewQueued) {
            this.previewQueued = false;
            this.sendPreviewRequest();
          }
        }
      });
    }
    return this.worker;
  }

  private requestLivePreview(): void {
    if (!this.areaReady || this.busy) return;
    if (this.previewInFlight) {
      this.previewQueued = true;
      return;
    }
    this.sendPreviewRequest();
  }

  private sendPreviewRequest(): void {
    if (!this.areaReady || !this.worker) return;
    this.previewInFlight = true;
    this.lastPreviewStartMs = performance.now();
    const req: MapWorkerRequest = {
      id: ++this.workerReqId,
      type: 'recomputePreview',
      sliders: { ...this.sliders },
      waterEdits: this.cloneEdits(this.waterEdits),
      riverOverrides: { ...this.riverOverrides },
    };
    this.worker.postMessage(req);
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
    this.startBtn.disabled = active || !this.areaReady;
    this.saveBtn.disabled = active || !this.areaReady;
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
    this.currentLat = parsed.lat;
    this.currentLon = parsed.lon;
    this.setError(null);
    this.searchResultsEl.classList.add('hidden');
    this.cancelActiveWork();
    this.areaReady = false;

    const ctrl = new AbortController();
    this.abortCtrl = ctrl;
    const params: MapGenerationParams = {
      lat: parsed.lat,
      lon: parsed.lon,
      mapSizeKm: this.mapSizeKm,
      ...this.sliders,
    };

    this.setProgress(true, 0.02, 'Downloading height maps (inner + 35×35km basin)...');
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

      const w = this.ensureWorker();
      const id = ++this.workerReqId;
      this.lastPreviewStartMs = performance.now();
      const res = await new Promise<{
        preview: MapPreviewData;
        minElev: number;
        maxElev: number;
        coarseRelief?: CoarseReliefData;
      }>(
        (resolve, reject) => {
          const onMsg = (ev: MessageEvent<MapWorkerResponse>) => {
            const m = ev.data;
            if (m.id !== id) return;
            if (m.type === 'progress') {
              this.setProgress(true, 0.45 + m.frac * 0.55, m.stage);
            } else if (m.type === 'preview') {
              cleanup();
              resolve({ preview: m.preview, minElev: m.minElev, maxElev: m.maxElev, coarseRelief: m.coarseRelief });
            } else if (m.type === 'error') {
              cleanup();
              reject(new Error(m.error));
            }
          };
          const onErr = (ev: ErrorEvent) => {
            cleanup();
            reject(new Error(ev.message || 'Map worker error'));
          };
          const onAbort = () => {
            cleanup();
            reject(new DOMException('Aborted', 'AbortError'));
          };
          const cleanup = () => {
            w.removeEventListener('message', onMsg);
            w.removeEventListener('error', onErr);
            ctrl.signal.removeEventListener('abort', onAbort);
          };
          w.addEventListener('message', onMsg);
          w.addEventListener('error', onErr);
          ctrl.signal.addEventListener('abort', onAbort, { once: true });

          const req: MapWorkerRequest = {
            id,
            type: 'initArea',
            zoom: area.zoom,
            coarseZoom: area.coarseZoom,
            coarseSpanM: area.coarseSpanM,
            params,
            demTiles: area.demTiles,
            coarseDemTiles: area.coarseDemTiles,
            imageryTiles: area.imageryTiles,
          };
          w.postMessage(req);
        },
      );
      if (ctrl.signal.aborted) return;

      this.areaReady = true;
      this.waterEdits = [];
      this.undoStack = [];
      this.selectedEditIds = new Set();
      this.selectedAutoRiverIds = new Set();
      this.riverOverrides = {};
      this.editMetas = res.preview.editMetas ?? [];
      this.lastPreview = res.preview;
      if (res.coarseRelief) this.coarseRelief = res.coarseRelief;

      const elevSpan = Math.max(50, Math.round(res.maxElev - res.minElev));
      this.seaCtrl.input.max = String(Math.min(2000, Math.max(200, elevSpan)));
      this.sizeCtrl.valEl.textContent = `${this.mapSizeKm}×${this.mapSizeKm} km`;
      this.emptyHint.classList.add('hidden');
      const treeLineM = estimateTreeLineM(this.currentLat);
      this.preview?.applyPreviewData(res.preview, this.currentLat, treeLineM);
      this.preview?.setSelectedWater(this.selectedEditIds, this.selectedAutoRiverIds);
      if (this.coarseRelief) this.editor2d?.setRelief(this.coarseRelief, this.mapSizeKm * 1000);
      this.editor2d?.setBiomePreview(res.preview, this.currentLat, treeLineM);
      this.editor2d?.setState(this.waterEdits, this.selectedEditIds, this.selectedAutoRiverIds);
      this.editor2d?.setComputedWater(res.preview.rivers, res.preview.lakes ?? [], this.editMetas);
      this.setTool('select');
      this.renderInspector();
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

  private async materializeFullInWorker(): Promise<GeneratedMapData> {
    if (!this.worker || !this.areaReady) throw new Error('Load an area first.');
    this.setProgress(true, 0.05, 'Building full 4m terrain & river channels...');
    const w = this.worker;
    const id = ++this.workerReqId;
    try {
      return await new Promise<GeneratedMapData>((resolve, reject) => {
        const onMsg = (ev: MessageEvent<MapWorkerResponse>) => {
          const m = ev.data;
          if (m.id !== id) return;
          if (m.type === 'progress') {
            this.setProgress(true, m.frac, m.stage);
          } else if (m.type === 'full') {
            cleanup();
            resolve(m.data);
          } else if (m.type === 'error') {
            cleanup();
            reject(new Error(m.error));
          }
        };
        const onErr = (ev: ErrorEvent) => {
          cleanup();
          reject(new Error(ev.message || 'Map worker error'));
        };
        const cleanup = () => {
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
        };
        w.addEventListener('message', onMsg);
        w.addEventListener('error', onErr);
        const req: MapWorkerRequest = {
          id,
          type: 'materializeFull',
          sliders: { ...this.sliders },
          waterEdits: this.cloneEdits(this.waterEdits),
          riverOverrides: { ...this.riverOverrides },
        };
        w.postMessage(req);
      });
    } finally {
      this.setProgress(false);
    }
  }

  private async handleGenerateAndStart(): Promise<void> {
    if (!this.areaReady || this.busy) return;
    try {
      const data = await this.materializeFullInWorker();
      this.cb.onStartGame(data);
    } catch (err) {
      this.setError(err instanceof Error ? err.message : 'Failed to generate world.');
    }
  }

  private openSaveModal(): void {
    if (!this.areaReady || this.busy) return;
    this.saveNameInput.value = `Map ${this.currentLat.toFixed(3)}, ${this.currentLon.toFixed(3)}`;
    this.saveMsgEl.classList.add('hidden');
    this.saveModal.classList.remove('hidden');
    this.saveNameInput.focus();
    this.saveNameInput.select();
  }

  private async confirmSave(): Promise<void> {
    if (!this.areaReady || this.busy) return;
    const name = this.saveNameInput.value.trim() || `Map ${this.currentLat.toFixed(3)}, ${this.currentLon.toFixed(3)}`;
    this.saveMsgEl.className = 'text-[11px] text-[#c7bfa8]';
    this.saveMsgEl.textContent = 'Generating & saving to IndexedDB...';
    this.saveMsgEl.classList.remove('hidden');
    try {
      const data = await this.materializeFullInWorker();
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
    this.previewQueued = false;
    this.setProgress(false);
  }

  show(): void {
    this.el.classList.remove('hidden');
    const treeLineM = estimateTreeLineM(this.currentLat);
    if (!this.preview) {
      this.preview = new Preview3D(this.previewHost);
      if (this.lastPreview) this.preview.applyPreviewData(this.lastPreview, this.currentLat, treeLineM);
      else if (this.areaReady) this.requestLivePreview();
      this.preview.setViewMode(this.viewMode, this.currentLat, treeLineM);
    }
    if (!this.editor2d) {
      this.editor2d = new MapEditor2D(this.editor2dHost, {
        onAddEdit: (edit) => this.handleAddEdit(edit),
        onUpdateEdit: (edit, pushUndo) => this.handleUpdateEdit(edit, pushUndo),
        onSelectionChange: (editIds, autoRiverIds) => this.handleSelectionChange(editIds, autoRiverIds),
        onDraftChange: ({ count }) => {
          this.draftCount = count;
          this.updateToolButtons();
        },
      });
      this.editor2d.setTool(this.activeTool);
      this.editor2d.setViewMode(this.viewMode);
      if (this.coarseRelief) this.editor2d.setRelief(this.coarseRelief, this.mapSizeKm * 1000);
      this.editor2d.setState(this.waterEdits, this.selectedEditIds, this.selectedAutoRiverIds);
      this.preview?.setSelectedWater(this.selectedEditIds, this.selectedAutoRiverIds);
      if (this.lastPreview) {
        this.editor2d.setBiomePreview(this.lastPreview, this.currentLat, treeLineM);
        this.editor2d.setComputedWater(this.lastPreview.rivers, this.lastPreview.lakes ?? [], this.editMetas);
      }
    }
  }

  hide(): void {
    this.cancelActiveWork();
    this.saveModal.classList.add('hidden');
    this.el.classList.add('hidden');
    this.preview?.dispose();
    this.preview = null;
    this.editor2d?.dispose();
    this.editor2d = null;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDownBound);
    this.hide();
    this.worker?.terminate();
    this.worker = null;
    this.el.remove();
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
