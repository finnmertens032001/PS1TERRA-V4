/**
 * Load Map overlay panel backed by IndexedDB (mapStore.ts).
 * Lists saved maps with name & date; supports load, delete, export (.psxmap), and import.
 * Old saved maps (version < MAP_DATA_VERSION) automatically regenerate from coordinates,
 * sliders, and water edits before launching.
 */

import { downloadSquareArea } from '../data/areaLoader';
import {
  deleteMapFromDb,
  importMapFile,
  listSavedMaps,
  loadMapFromDb,
  saveMapToDb,
  triggerMapDownload,
} from '../storage/mapStore';
import { MAP_DATA_VERSION, type GeneratedMapData, type SavedMapMeta } from '../terrain/mapTypes';
import type { MapWorkerRequest, MapWorkerResponse } from '../terrain/mapWorker';

export interface LoadMapPanelCallbacks {
  onLoadMap: (data: GeneratedMapData, meta: SavedMapMeta) => void;
  onBack: () => void;
}

const DEFAULT_REGEN_ZOOM = 13;

export class LoadMapPanel {
  private readonly el: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly fileInput: HTMLInputElement;
  private readonly cb: LoadMapPanelCallbacks;
  private readonly zoom: number;
  private confirmDeleteId: string | null = null;
  private busy = false;

  constructor(parent: HTMLElement, cb: LoadMapPanelCallbacks, zoom = DEFAULT_REGEN_ZOOM) {
    this.cb = cb;
    this.zoom = zoom;

    this.el = document.createElement('div');
    this.el.className = 'hidden pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#0d0c0a]/95 p-4 text-[12px] text-[#dcd4c0]';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'Load Map');

    const card = document.createElement('div');
    card.className = 'flex max-h-[85vh] w-full max-w-2xl flex-col gap-4 border border-[#5f5848] bg-[#171511] p-5';

    // Header
    const header = document.createElement('div');
    header.className = 'flex flex-wrap items-center justify-between gap-2 border-b border-[#3b362b] pb-3';
    const title = document.createElement('h2');
    title.className = 'text-base font-bold uppercase tracking-widest text-[#e8be78]';
    title.textContent = 'Load Map';

    const headerActions = document.createElement('div');
    headerActions.className = 'flex items-center gap-2';

    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = '.psxmap,.json';
    this.fileInput.className = 'hidden';
    this.fileInput.addEventListener('change', () => {
      const f = this.fileInput.files?.[0];
      if (!f) return;
      void this.handleImport(f);
      this.fileInput.value = '';
    });

    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.textContent = 'Import File';
    importBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] px-3 py-1 text-[11px] uppercase tracking-wider text-[#e8be78] hover:bg-[#312c22]';
    importBtn.addEventListener('click', () => this.fileInput.click());

    headerActions.append(this.fileInput, importBtn);
    header.append(title, headerActions);
    card.appendChild(header);

    // List
    this.listEl = document.createElement('div');
    this.listEl.className = 'flex min-h-[220px] flex-1 flex-col gap-2 overflow-y-auto pr-1';
    card.appendChild(this.listEl);

    // Status + footer
    const footer = document.createElement('div');
    footer.className = 'flex flex-wrap items-center justify-between gap-2 border-t border-[#3b362b] pt-3';
    this.statusEl = document.createElement('span');
    this.statusEl.className = 'text-[11px] text-[#9b9380]';
    this.statusEl.textContent = '';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.textContent = 'Back';
    backBtn.className = 'cursor-pointer border border-[#7c6138] bg-[#2a2114] px-5 py-1.5 text-[11px] font-bold uppercase tracking-wider text-[#e8be78] hover:bg-[#3a2d1b]';
    backBtn.addEventListener('click', () => {
      if (!this.busy) cb.onBack();
    });

    footer.append(this.statusEl, backBtn);
    card.appendChild(footer);

    this.el.appendChild(card);
    parent.appendChild(this.el);
  }

  private async regenerateOutdatedMap(
    oldData: GeneratedMapData,
    onStatus: (msg: string) => void,
  ): Promise<GeneratedMapData> {
    const p = oldData.params;
    const downloaded = await downloadSquareArea(
      p.lat,
      p.lon,
      p.mapSizeKm,
      this.zoom,
      (_frac, stage) => onStatus(stage),
    );
    if (downloaded.usedFallbackDem && downloaded.demTiles.length === 0) {
      throw new Error('Could not download elevation data to regenerate this saved map.');
    }

    const worker = new Worker(new URL('../terrain/mapWorker.ts', import.meta.url), { type: 'module' });
    let reqId = 1;

    const callWorker = <T extends MapWorkerResponse>(
      msg: MapWorkerRequest,
      transfers: Transferable[],
      matchType: T['type'],
    ): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const onMsg = (ev: MessageEvent<MapWorkerResponse>) => {
          const m = ev.data;
          if (m.id !== msg.id) return;
          if (m.type === 'progress') {
            onStatus(m.stage);
          } else if (m.type === 'error') {
            worker.removeEventListener('message', onMsg);
            reject(new Error(m.error));
          } else if (m.type === matchType) {
            worker.removeEventListener('message', onMsg);
            resolve(m as T);
          }
        };
        worker.addEventListener('message', onMsg);
        worker.postMessage(msg, transfers);
      });

    try {
      const initTransfers: Transferable[] = [];
      for (const e of downloaded.demTiles) initTransfers.push(e.tile.heights.buffer);
      for (const e of downloaded.coarseDemTiles) initTransfers.push(e.tile.heights.buffer);
      for (const e of downloaded.imageryTiles) initTransfers.push(e.image.data.buffer);

      await callWorker<Extract<MapWorkerResponse, { type: 'preview' }>>(
        {
          id: reqId++,
          type: 'initArea',
          zoom: downloaded.zoom,
          coarseZoom: downloaded.coarseZoom,
          coarseSpanM: downloaded.coarseSpanM,
          params: p,
          demTiles: downloaded.demTiles,
          coarseDemTiles: downloaded.coarseDemTiles,
          imageryTiles: downloaded.imageryTiles,
        },
        initTransfers,
        'preview',
      );

      const fullResp = await callWorker<Extract<MapWorkerResponse, { type: 'full' }>>(
        {
          id: reqId++,
          type: 'materializeFull',
          sliders: p,
          waterEdits: oldData.waterEdits ?? [],
          riverOverrides: oldData.riverOverrides ?? {},
        },
        [],
        'full',
      );

      return fullResp.data;
    } finally {
      worker.terminate();
    }
  }

  private async handleImport(file: File): Promise<void> {
    this.statusEl.className = 'text-[11px] text-[#c7bfa8]';
    this.statusEl.textContent = `Importing ${file.name}...`;
    try {
      const meta = await importMapFile(file);
      const outdated = (meta.version ?? 3) < MAP_DATA_VERSION;
      this.statusEl.className = 'text-[11px] text-[#9ec47c]';
      this.statusEl.textContent = outdated
        ? `Imported "${meta.name}" (old format — will regenerate on load).`
        : `Imported "${meta.name}".`;
      await this.refresh();
    } catch (err) {
      this.statusEl.className = 'text-[11px] text-[#d97862]';
      this.statusEl.textContent = err instanceof Error ? err.message : 'Failed to import map file.';
    }
  }

  private async refresh(): Promise<void> {
    this.listEl.innerHTML = '';
    const loading = document.createElement('div');
    loading.className = 'py-8 text-center text-[11px] text-[#9b9380]';
    loading.textContent = 'Loading saved maps...';
    this.listEl.appendChild(loading);

    const maps = await listSavedMaps();
    this.listEl.innerHTML = '';

    if (maps.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'border border-dashed border-[#474236] py-10 text-center text-[11px] text-[#9b9380]';
      empty.textContent = 'No saved maps yet. Generate one from New Map or import a .psxmap file.';
      this.listEl.appendChild(empty);
      return;
    }

    for (const meta of maps) {
      const row = document.createElement('div');
      row.className = 'flex flex-wrap items-center justify-between gap-2 border border-[#474236] bg-[#12100d] px-3 py-2.5';

      const info = document.createElement('div');
      info.className = 'flex min-w-0 flex-col gap-0.5';
      const nameEl = document.createElement('div');
      nameEl.className = 'truncate font-bold text-[#f2cf8e]';
      const outdated = (meta.version ?? 3) < MAP_DATA_VERSION;
      nameEl.textContent = outdated ? `${meta.name} (v${meta.version ?? 3} → regenerate)` : meta.name;

      const dateStr = new Date(meta.createdAt).toLocaleString();
      const subEl = document.createElement('div');
      subEl.className = 'text-[10px] text-[#9b9380] tabular-nums';
      subEl.textContent = `${dateStr} · ${meta.params.mapSizeKm}×${meta.params.mapSizeKm} km · ${meta.params.lat.toFixed(4)}, ${meta.params.lon.toFixed(4)}`;
      info.append(nameEl, subEl);

      const actions = document.createElement('div');
      actions.className = 'flex shrink-0 items-center gap-1.5';

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.textContent = outdated ? 'Regenerate & Load' : 'Load';
      loadBtn.className = 'cursor-pointer border border-[#7c6138] bg-[#2a2114] px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-[#e8be78] hover:bg-[#3a2d1b]';
      loadBtn.addEventListener('click', () => {
        if (this.busy) return;
        void (async () => {
          this.busy = true;
          try {
            this.statusEl.className = 'text-[11px] text-[#c7bfa8]';
            this.statusEl.textContent = `Opening "${meta.name}"...`;
            const loaded = await loadMapFromDb(meta.id);
            if (!loaded) {
              this.statusEl.className = 'text-[11px] text-[#d97862]';
              this.statusEl.textContent = 'Failed to load map data from IndexedDB.';
              return;
            }
            if (loaded.needsRegenerate) {
              this.statusEl.textContent = `Upgrading "${meta.name}" to v${MAP_DATA_VERSION}...`;
              const regen = await this.regenerateOutdatedMap(loaded.data, (msg) => {
                this.statusEl.textContent = `Upgrading "${meta.name}": ${msg}`;
              });
              const updatedMeta = await saveMapToDb(loaded.meta.name, regen, loaded.meta.id, MAP_DATA_VERSION);
              this.statusEl.className = 'text-[11px] text-[#9ec47c]';
              this.statusEl.textContent = `Upgraded "${meta.name}" to v${MAP_DATA_VERSION}.`;
              this.cb.onLoadMap(regen, updatedMeta);
              return;
            }
            this.cb.onLoadMap(loaded.data, loaded.meta);
          } catch (err) {
            this.statusEl.className = 'text-[11px] text-[#d97862]';
            this.statusEl.textContent =
              err instanceof Error ? `Regeneration failed: ${err.message}` : 'Failed to regenerate old saved map.';
          } finally {
            this.busy = false;
          }
        })();
      });

      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.textContent = 'Export';
      exportBtn.className = 'cursor-pointer border border-[#544d3e] bg-[#221f19] px-2.5 py-1 text-[10px] uppercase tracking-wider text-[#d8d0be] hover:bg-[#312c22]';
      exportBtn.addEventListener('click', () => {
        if (this.busy) return;
        void (async () => {
          this.statusEl.className = 'text-[11px] text-[#c7bfa8]';
          this.statusEl.textContent = `Exporting "${meta.name}"...`;
          const loaded = await loadMapFromDb(meta.id);
          if (!loaded) {
            this.statusEl.className = 'text-[11px] text-[#d97862]';
            this.statusEl.textContent = 'Map data not found.';
            return;
          }
          triggerMapDownload(loaded.meta, loaded.data);
          this.statusEl.className = 'text-[11px] text-[#9ec47c]';
          this.statusEl.textContent = `Exported "${meta.name}.psxmap".`;
        })();
      });

      const isConfirming = this.confirmDeleteId === meta.id;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.textContent = isConfirming ? 'Confirm?' : 'Delete';
      delBtn.className = isConfirming
        ? 'cursor-pointer border border-[#d97862] bg-[#4a1e16] px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[#ffb8a6]'
        : 'cursor-pointer border border-[#5c3e36] bg-[#261a17] px-2.5 py-1 text-[10px] uppercase tracking-wider text-[#d99b8d] hover:bg-[#36231e]';
      delBtn.addEventListener('click', () => {
        if (this.busy) return;
        if (this.confirmDeleteId !== meta.id) {
          this.confirmDeleteId = meta.id;
          void this.refresh();
          return;
        }
        this.confirmDeleteId = null;
        void (async () => {
          await deleteMapFromDb(meta.id);
          this.statusEl.className = 'text-[11px] text-[#9b9380]';
          this.statusEl.textContent = `Deleted "${meta.name}".`;
          await this.refresh();
        })();
      });

      actions.append(loadBtn, exportBtn, delBtn);
      row.append(info, actions);
      this.listEl.appendChild(row);
    }
  }

  show(): void {
    this.confirmDeleteId = null;
    this.statusEl.textContent = '';
    this.el.classList.remove('hidden');
    void this.refresh();
  }

  hide(): void {
    this.confirmDeleteId = null;
    this.el.classList.add('hidden');
  }

  dispose(): void {
    this.el.remove();
  }
}
