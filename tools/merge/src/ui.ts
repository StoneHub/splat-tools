import type { ToolCommandRegistry } from '@splat-tools/contracts';
import { applySim3, byteSourceFromBlob } from '@splat-tools/io';
import {
  CanvasPreviewViewer,
  renderMinimapCanvas,
  type ResidualWhisker,
  type ViewerLayer,
  type ViewerPin
} from '@splat-tools/viewer';
import { createMergeCommandRegistry } from './commands';
import { createMergeController, type MergeSnapshot } from './controller';

export interface MergeHostContext {
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
  registerToolCommands(toolId: string, registry: ToolCommandRegistry): () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function triggerDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

export function mountMergeTool(container: HTMLElement, host: MergeHostContext): () => void {
  const controller = createMergeController();
  const commands = createMergeCommandRegistry(controller);
  const unregisterCommands = host.registerToolCommands('merge', commands);

  container.innerHTML = `
    <div class="tool-merge">
      <div class="merge-toolbar">
        <div class="btn-group" role="group" aria-label="View mode">
          <button type="button" data-view="pick" class="active">Dual Pick</button>
          <button type="button" data-view="overlay">Overlay Preview</button>
        </div>
        <div class="btn-group">
          <button type="button" data-action="synthetic">Load Synthetic</button>
          <button type="button" data-action="synthetic-solved">Demo Solved</button>
          <label class="btn-file">Import Session<input type="file" accept=".json" data-import-session /></label>
        </div>
        <div class="btn-group">
          <button type="button" data-action="undo" disabled>Undo</button>
          <button type="button" data-action="redo" disabled>Redo</button>
        </div>
      </div>

      <div class="merge-grid">
        <section class="merge-stage" data-stage>
          <div class="viewport-card" data-card="target">
            <header>
              <div><strong>Target</strong> <span class="muted" data-meta="target">No file</span></div>
              <div class="btn-group">
                <button type="button" data-frame="target">Frame</button>
                <label class="btn-file">Load .ply<input type="file" accept=".ply" data-load="target" /></label>
              </div>
            </header>
            <canvas data-canvas="target"></canvas>
          </div>

          <div class="viewport-card" data-card="source">
            <header>
              <div><strong>Source</strong> <span class="muted" data-meta="source">No file</span></div>
              <div class="btn-group">
                <button type="button" data-frame="source">Frame</button>
                <label class="btn-file">Load .ply<input type="file" accept=".ply" data-load="source" /></label>
              </div>
            </header>
            <canvas data-canvas="source"></canvas>
          </div>

          <div class="viewport-card full hidden" data-card="overlay">
            <header>
              <div><strong>Aligned Overlay</strong> <span class="muted">Cyan Target + Magenta Source</span></div>
              <div class="btn-group">
                <button type="button" data-frame="overlay">Frame</button>
              </div>
            </header>
            <canvas data-canvas="overlay"></canvas>
          </div>
        </section>

        <aside class="merge-rail">
          <div class="card">
            <canvas class="minimap-canvas" width="300" height="190" data-minimap></canvas>
            <div class="status-banner" data-status></div>
          </div>

          <div class="card">
            <div class="card-head">
              <strong>Landmarks</strong>
              <button type="button" data-action="add-pair">+ Pair</button>
            </div>
            <div class="landmark-rows" data-landmarks></div>
          </div>

          <div class="card">
            <div class="card-head"><strong>Refine &amp; Export</strong></div>
            <div class="btn-stack">
              <button type="button" data-action="refine-icp" disabled>Trimmed ICP Refine</button>
              <button type="button" data-action="toggle-transform" disabled>Use Coarse Sim3</button>
              <button type="button" class="primary" data-action="export-ply" disabled>Export Merged PLY (Chunked + SH)</button>
              <button type="button" data-action="export-session" disabled>Export Session v2 JSON</button>
            </div>
            <div class="progress-track hidden" data-progress-wrap><div class="progress-bar" data-progress></div></div>
          </div>
        </aside>
      </div>
    </div>
  `;

  const targetCanvas = container.querySelector<HTMLCanvasElement>('[data-canvas="target"]')!;
  const sourceCanvas = container.querySelector<HTMLCanvasElement>('[data-canvas="source"]')!;
  const overlayCanvas = container.querySelector<HTMLCanvasElement>('[data-canvas="overlay"]')!;
  const minimapCanvas = container.querySelector<HTMLCanvasElement>('[data-minimap]')!;

  const targetViewer = new CanvasPreviewViewer(targetCanvas);
  const sourceViewer = new CanvasPreviewViewer(sourceCanvas);
  const overlayViewer = new CanvasPreviewViewer(overlayCanvas);

  const unsubPickTarget = targetViewer.onPick(res => {
    const snap = controller.getSnapshot();
    if (!snap.pickArmed || snap.activeSide !== 'target' || !res.hit) return;
    controller.setLandmark(snap.activePairId, 'target', res.position, true);
  });

  const unsubPickSource = sourceViewer.onPick(res => {
    const snap = controller.getSnapshot();
    if (!snap.pickArmed || snap.activeSide !== 'source' || !res.hit) return;
    controller.setLandmark(snap.activePairId, 'source', res.position, true);
  });

  const syncViewers = (snap: MergeSnapshot) => {
    const loaded = controller.getLoadedSplats();
    const targetPins: ViewerPin[] = [];
    const sourcePins: ViewerPin[] = [];
    const overlayPins: ViewerPin[] = [];
    const whiskers: ResidualWhisker[] = [];

    for (const p of snap.pairs) {
      if (p.target) {
        const pin: ViewerPin = {
          id: p.id,
          position: p.target,
          color: '#22d3ee',
          selected: p.id === snap.activePairId,
          outlier: p.quality === 'outlier',
          disabled: !p.enabled
        };
        targetPins.push(pin);
        overlayPins.push(pin);
      }
      if (p.source) {
        sourcePins.push({
          id: p.id,
          position: p.source,
          color: '#e879f9',
          selected: p.id === snap.activePairId,
          outlier: p.quality === 'outlier',
          disabled: !p.enabled
        });
        if (snap.activeTransform) {
          const moved = applySim3(snap.activeTransform, p.source);
          overlayPins.push({
            id: p.id,
            position: moved,
            color: '#e879f9',
            selected: p.id === snap.activePairId,
            outlier: p.quality === 'outlier',
            disabled: !p.enabled
          });
          if (p.target && p.enabled) {
            whiskers.push({ from: p.target, to: moved, outlier: p.quality === 'outlier' });
          }
        }
      }
    }

    targetViewer.setLayers(loaded.target ? [{ id: 'target', cloud: loaded.target.cloud }] : []);
    targetViewer.setPins(targetPins);
    targetViewer.setPickMode(snap.viewMode === 'pick' && snap.pickArmed && snap.activeSide === 'target');

    sourceViewer.setLayers(loaded.source ? [{ id: 'source', cloud: loaded.source.cloud }] : []);
    sourceViewer.setPins(sourcePins);
    sourceViewer.setPickMode(snap.viewMode === 'pick' && snap.pickArmed && snap.activeSide === 'source');

    const overlayLayers: ViewerLayer[] = [];
    if (loaded.target) {
      overlayLayers.push({ id: 'target', cloud: loaded.target.cloud, tint: [0.05, 0.85, 0.98], opacity: 0.9 });
    }
    if (loaded.source && snap.activeTransform) {
      overlayLayers.push({
        id: 'source',
        cloud: loaded.source.cloud,
        transform: snap.activeTransform,
        tint: [0.95, 0.2, 0.85],
        opacity: 0.9
      });
    }
    overlayViewer.setLayers(overlayLayers);
    overlayViewer.setPins(overlayPins);

    // Minimap renders overlay when solved, otherwise target cloud + target pins
    const mapLayers = overlayLayers.length > 0 ? overlayLayers : loaded.source ? [{ id: 'source', cloud: loaded.source.cloud }] : [];
    renderMinimapCanvas(minimapCanvas, mapLayers, snap.activeTransform ? overlayPins : targetPins, whiskers);
  };

  const renderUi = (snap: MergeSnapshot) => {
    container.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === snap.viewMode);
    });
    const isOverlay = snap.viewMode === 'overlay';
    container.querySelector('[data-card="target"]')?.classList.toggle('hidden', isOverlay);
    container.querySelector('[data-card="source"]')?.classList.toggle('hidden', isOverlay);
    container.querySelector('[data-card="overlay"]')?.classList.toggle('hidden', !isOverlay);

    const tMeta = container.querySelector('[data-meta="target"]')!;
    const sMeta = container.querySelector('[data-meta="source"]')!;
    tMeta.textContent = snap.target
      ? `${snap.target.name} · ${snap.target.vertexCount.toLocaleString()} splats · SH${snap.target.shDegree} (${formatBytes(snap.target.sizeBytes)})`
      : 'No file';
    sMeta.textContent = snap.source
      ? `${snap.source.name} · ${snap.source.vertexCount.toLocaleString()} splats · SH${snap.source.shDegree} (${formatBytes(snap.source.sizeBytes)})`
      : 'No file';

    container.querySelector('[data-status]')!.textContent = snap.status;

    const undoBtn = container.querySelector<HTMLButtonElement>('[data-action="undo"]')!;
    const redoBtn = container.querySelector<HTMLButtonElement>('[data-action="redo"]')!;
    const icpBtn = container.querySelector<HTMLButtonElement>('[data-action="refine-icp"]')!;
    const toggleTxBtn = container.querySelector<HTMLButtonElement>('[data-action="toggle-transform"]')!;
    const exportPlyBtn = container.querySelector<HTMLButtonElement>('[data-action="export-ply"]')!;
    const exportJsonBtn = container.querySelector<HTMLButtonElement>('[data-action="export-session"]')!;

    undoBtn.disabled = !snap.canUndo;
    redoBtn.disabled = !snap.canRedo;
    icpBtn.disabled = !snap.coarse;
    toggleTxBtn.disabled = !snap.icp;
    toggleTxBtn.textContent =
      snap.activeTransformKind === 'refined' ? 'Switch to Coarse Sim3' : 'Switch to ICP Refined';
    exportPlyBtn.disabled = !snap.canExport;
    exportJsonBtn.disabled = !snap.canExport;

    const listEl = container.querySelector('[data-landmarks]')!;
    listEl.innerHTML = snap.pairs
      .map(p => {
        const isActiveTarget = snap.pickArmed && snap.activePairId === p.id && snap.activeSide === 'target';
        const isActiveSource = snap.pickArmed && snap.activePairId === p.id && snap.activeSide === 'source';
        const residual = p.residual !== undefined ? `err ${p.residual.toFixed(3)}` : '—';
        return `
          <div class="lm-row ${p.quality}">
            <input type="checkbox" data-lm-toggle="${p.id}" ${p.enabled ? 'checked' : ''} aria-label="Enable ${p.id}" />
            <span class="lm-id">${p.id}</span>
            <button type="button" class="lm-btn ${isActiveTarget ? 'armed' : ''}" data-arm="${p.id}:target">${p.target ? 'T ✓' : 'Pick T'}</button>
            <button type="button" class="lm-btn ${isActiveSource ? 'armed' : ''}" data-arm="${p.id}:source">${p.source ? 'S ✓' : 'Pick S'}</button>
            <span class="lm-err">${residual}</span>
          </div>
        `;
      })
      .join('');

    requestAnimationFrame(() => {
      targetViewer.resize();
      sourceViewer.resize();
      overlayViewer.resize();
      syncViewers(snap);
    });
  };

  const unsubState = controller.subscribe(renderUi);

  const onClick = async (e: Event) => {
    const targetEl = e.target as HTMLElement;
    const viewBtn = targetEl.closest<HTMLElement>('[data-view]');
    if (viewBtn?.dataset.view) {
      controller.setViewMode(viewBtn.dataset.view as 'pick' | 'overlay');
      if (viewBtn.dataset.view === 'overlay') overlayViewer.frameScene();
      return;
    }

    const frameBtn = targetEl.closest<HTMLElement>('[data-frame]');
    if (frameBtn?.dataset.frame === 'target') targetViewer.frameScene();
    if (frameBtn?.dataset.frame === 'source') sourceViewer.frameScene();
    if (frameBtn?.dataset.frame === 'overlay') overlayViewer.frameScene();

    const armBtn = targetEl.closest<HTMLElement>('[data-arm]');
    if (armBtn?.dataset.arm) {
      const [id, side] = armBtn.dataset.arm.split(':');
      controller.armPick(id, side as 'target' | 'source');
      return;
    }

    const action = targetEl.closest<HTMLElement>('[data-action]')?.dataset.action;
    if (!action) return;

    if (action === 'synthetic') {
      await controller.loadSynthetic({ populateLandmarks: false, shDegree: 1 });
      targetViewer.frameScene();
      sourceViewer.frameScene();
    } else if (action === 'synthetic-solved') {
      await controller.loadSynthetic({ populateLandmarks: true, shDegree: 1 });
      controller.setViewMode('overlay');
      targetViewer.frameScene();
      sourceViewer.frameScene();
      overlayViewer.frameScene();
    } else if (action === 'add-pair') {
      controller.addPair();
    } else if (action === 'undo') {
      controller.undo();
    } else if (action === 'redo') {
      controller.redo();
    } else if (action === 'refine-icp') {
      controller.runIcpRefine();
    } else if (action === 'toggle-transform') {
      const snap = controller.getSnapshot();
      controller.setActiveTransformKind(snap.activeTransformKind === 'refined' ? 'coarse' : 'refined');
    } else if (action === 'export-session') {
      const json = controller.exportSessionJson();
      triggerDownload('alignment-session.v2.json', new Blob([json], { type: 'application/json' }));
    } else if (action === 'export-ply') {
      const wrap = container.querySelector('[data-progress-wrap]')!;
      const bar = container.querySelector<HTMLElement>('[data-progress]')!;
      wrap.classList.remove('hidden');
      bar.style.width = '0%';
      const parts: BlobPart[] = [];
      for await (const chunk of controller.streamMergedPly({
        onProgress: frac => {
          bar.style.width = `${Math.round(frac * 100)}%`;
        }
      })) {
        parts.push(new Uint8Array(chunk));
      }
      triggerDownload('merged-splat.ply', new Blob(parts, { type: 'application/octet-stream' }));
      setTimeout(() => wrap.classList.add('hidden'), 800);
    }
  };

  const onChange = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.lmToggle) {
      controller.toggleLandmark(input.dataset.lmToggle, input.checked);
      return;
    }
    if (input.dataset.load && input.files?.[0]) {
      const file = input.files[0];
      host.addTrayFile(file);
      await controller.loadSplat(input.dataset.load as 'target' | 'source', file.name, byteSourceFromBlob(file));
      if (input.dataset.load === 'target') targetViewer.frameScene();
      else sourceViewer.frameScene();
      return;
    }
    if (input.hasAttribute('data-import-session') && input.files?.[0]) {
      const text = await input.files[0].text();
      controller.importSessionJson(text);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') controller.disarmPick();
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) controller.redo();
      else controller.undo();
    }
  };

  const onResize = () => {
    targetViewer.resize();
    sourceViewer.resize();
    overlayViewer.resize();
    syncViewers(controller.getSnapshot());
  };

  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onResize);

  // Auto-bind first 2 PLY files from the Hub's shared File Tray if present
  const trayPlys = host.getTrayFiles().filter(f => f.name.toLowerCase().endsWith('.ply'));
  if (trayPlys[0]) {
    void controller.loadSplat('target', trayPlys[0].name, byteSourceFromBlob(trayPlys[0])).then(() => targetViewer.frameScene());
  }
  if (trayPlys[1]) {
    void controller.loadSplat('source', trayPlys[1].name, byteSourceFromBlob(trayPlys[1])).then(() => sourceViewer.frameScene());
  }

  renderUi(controller.getSnapshot());

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('change', onChange);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', onResize);
    unsubPickTarget();
    unsubPickSource();
    unsubState();
    unregisterCommands();
    targetViewer.dispose();
    sourceViewer.dispose();
    overlayViewer.dispose();
  };
}
