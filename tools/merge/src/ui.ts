import type { AlignmentMode, ToolCommandRegistry } from '@splat-tools/contracts';
import { applySim3, byteSourceFromBlob } from '@splat-tools/io';
import {
  CanvasPreviewViewer,
  createPlayCanvasSplatViewer,
  renderMinimapCanvas,
  supportsWebGL2,
  type ResidualWhisker,
  type SplatViewerAdapter,
  type ViewerLayer,
  type ViewerPin
} from '@splat-tools/viewer';
import { createMergeCommandRegistry, type MergeViewerInfo } from './commands';
import { createMergeController, type MergeSide, type MergeSnapshot } from './controller';
import '@splat-tools/ui';
import './merge.css';

export interface MergeHostContext {
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
  /** File the user sent here from the File Tray's "Open in"; consumed once. */
  takeHandoff?(): File | undefined;
  registerToolCommands(toolId: string, registry: ToolCommandRegistry): () => void;
}

const TARGET_TINT: [number, number, number] = [0.05, 0.88, 1.0];
const SOURCE_TINT: [number, number, number] = [0.98, 0.16, 0.84];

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

const SHORT_KIND: Record<string, string> = {
  join: 'seam',
  direction: 'dir',
  plane: 'plane'
};

export function mountMergeTool(container: HTMLElement, host: MergeHostContext): () => void {
  const controller = createMergeController();
  let disposed = false;
  let overlayTint = true;
  let sourceOpacity = 0.88;
  let upSign: 1 | -1 = 1;
  let primaryViewer: SplatViewerAdapter | null = null;
  let sourceViewer: SplatViewerAdapter | null = null;
  let unsubPickPrimary: (() => void) | null = null;
  let unsubPickSource: (() => void) | null = null;
  let lastPrimaryFrameKey = '';
  let lastSourceFrameKey = '';

  const getViewerInfo = (): MergeViewerInfo => {
    const pBack = primaryViewer?.backend ?? 'loading';
    const sBack = sourceViewer?.backend ?? 'loading';
    const activeWebGLContexts =
      (pBack === 'playcanvas' ? 1 : 0) + (sBack === 'playcanvas' ? 1 : 0);
    return {
      primaryBackend: pBack,
      sourceBackend: sBack,
      activeWebGLContexts,
      overlayTint,
      sourceOpacity,
      upSign
    };
  };

  container.innerHTML = `
    <div class="ui ui-stage has-rail rail-docked tool-merge">
      <section class="ui-view merge-stage" data-stage>
        <div class="viewport-card" data-card="primary" data-drop-side="target">
          <div class="viewport-canvas-wrap">
            <canvas class="gl-canvas" data-canvas="primary"></canvas>
            <canvas class="hud-canvas" data-hud="primary"></canvas>
          </div>
          <div class="ui-group glass viewport-bar">
            <span class="viewport-title">
              <strong data-primary-label>Target</strong>
              <span class="muted" data-meta="primary">No file</span>
              <span class="viewport-badge" data-badge="primary">Init…</span>
            </span>
            <button type="button" class="active hidden" data-action="toggle-tint" data-overlay-ctrl>Tint</button>
            <label class="ui-inline hidden" data-overlay-ctrl>
              <span>Src</span>
              <input type="range" min="0.15" max="1" step="0.05" value="0.88" data-source-opacity />
            </label>
            <button type="button" data-frame="primary">Frame</button>
            <label class="btn" data-pick-ctrl>Load .ply<input type="file" accept=".ply" data-load="target" /></label>
          </div>
        </div>

        <div class="viewport-card" data-card="source" data-drop-side="source">
          <div class="viewport-canvas-wrap">
            <canvas class="gl-canvas" data-canvas="source"></canvas>
            <canvas class="hud-canvas" data-hud="source"></canvas>
          </div>
          <div class="ui-group glass viewport-bar">
            <span class="viewport-title">
              <strong>Source</strong>
              <span class="muted" data-meta="source">No file</span>
              <span class="viewport-badge" data-badge="source">Init…</span>
            </span>
            <button type="button" data-frame="source">Frame</button>
            <label class="btn">Load .ply<input type="file" accept=".ply" data-load="source" /></label>
          </div>
        </div>
      </section>

      <div class="ui-hud merge-toolbar">
        <div class="ui-group glass" role="group" aria-label="View mode">
          <button type="button" data-view="pick" class="active">Dual Pick</button>
          <button type="button" data-view="overlay">Overlay</button>
        </div>
        <div class="ui-group glass" role="group" aria-label="Alignment mode">
          <button type="button" data-align-mode="overlap" class="active">Overlap</button>
          <button type="button" data-align-mode="stitch">Stitch</button>
        </div>
        <div class="ui-group glass">
          <button type="button" data-action="synthetic">Synthetic</button>
          <button type="button" data-action="synthetic-stitch">Stitch Demo</button>
          <button type="button" data-action="synthetic-solved">Demo Solved</button>
          <label class="btn">Import JSON<input type="file" accept=".json" data-import-session /></label>
        </div>
        <div class="ui-group glass">
          <button type="button" data-action="flip-up" title="Flip camera up axis for Y-down PLY">+Y Up</button>
          <button type="button" data-action="undo" disabled>Undo</button>
          <button type="button" data-action="redo" disabled>Redo</button>
        </div>
      </div>

      <aside class="ui-rail glass merge-rail">
        <canvas class="minimap-canvas" width="300" height="190" data-minimap></canvas>
        <div class="status-banner" data-status></div>
        <hr>
        <div class="ui-row between">
          <h2 class="ui-label">Landmarks</h2>
          <button type="button" data-action="add-pair">+ Pair</button>
        </div>
        <div class="landmark-rows" data-landmarks></div>
        <hr>
        <h2 class="ui-label">Refine &amp; export</h2>
        <div class="ui-row fill">
          <button type="button" data-action="refine-icp" disabled>ICP Refine</button>
          <button type="button" data-action="toggle-transform" disabled>Use Coarse Sim3</button>
        </div>
        <button type="button" class="primary tray-io" data-action="export-ply" title="Save merged .ply to the File Tray and download" disabled>Export Merged .PLY</button>
        <button type="button" data-action="export-session" disabled>Export Session .JSON</button>
        <div class="progress-track hidden" data-progress-wrap><div class="progress-bar" data-progress></div></div>
      </aside>
    </div>
  `;

  const primaryCanvas = container.querySelector<HTMLCanvasElement>('[data-canvas="primary"]')!;
  const primaryHud = container.querySelector<HTMLCanvasElement>('[data-hud="primary"]')!;
  const sourceCanvas = container.querySelector<HTMLCanvasElement>('[data-canvas="source"]')!;
  const sourceHud = container.querySelector<HTMLCanvasElement>('[data-hud="source"]')!;
  const minimapCanvas = container.querySelector<HTMLCanvasElement>('[data-minimap]')!;
  const primaryBadge = container.querySelector<HTMLElement>('[data-badge="primary"]')!;
  const sourceBadge = container.querySelector<HTMLElement>('[data-badge="source"]')!;

  const updateBadges = () => {
    const pBack = primaryViewer?.backend;
    const sBack = sourceViewer?.backend;
    primaryBadge.textContent = pBack === 'playcanvas' ? 'WebGL' : pBack === 'canvas-2d' ? '2D' : 'Init…';
    primaryBadge.classList.toggle('webgl', pBack === 'playcanvas');
    sourceBadge.textContent = sBack === 'playcanvas' ? 'WebGL' : sBack === 'canvas-2d' ? '2D' : 'Init…';
    sourceBadge.classList.toggle('webgl', sBack === 'playcanvas');
  };

  const syncViewers = (snap: MergeSnapshot, forceFrame = false) => {
    const loaded = controller.getLoadedSplats();
    const isOverlay = snap.viewMode === 'overlay';

    const targetPins: ViewerPin[] = [];
    const sourcePins: ViewerPin[] = [];
    const overlayPins: ViewerPin[] = [];
    const whiskers: ResidualWhisker[] = [];

    for (const p of snap.pairs) {
      const selected = p.id === snap.activePairId;
      if (p.target) {
        const pin: ViewerPin = {
          id: p.id,
          position: p.target,
          color: '#22d3ee',
          selected,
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
          selected,
          outlier: p.quality === 'outlier',
          disabled: !p.enabled
        });
        if (snap.activeTransform) {
          const moved = applySim3(snap.activeTransform, p.source);
          overlayPins.push({
            id: p.id,
            position: moved,
            color: '#e879f9',
            selected,
            outlier: p.quality === 'outlier',
            disabled: !p.enabled
          });
          if (p.target && p.enabled) {
            whiskers.push({ from: p.target, to: moved, outlier: p.quality === 'outlier', selected });
          }
        }
      }
    }

    const overlayLayers: ViewerLayer[] = [];
    if (loaded.target) {
      overlayLayers.push({
        id: 'target',
        key: loaded.target.id,
        name: loaded.target.name,
        cloud: loaded.target.cloud,
        byteSource: loaded.target.byteSource,
        tint: overlayTint ? TARGET_TINT : undefined,
        tintStrength: overlayTint ? 0.64 : 0,
        opacity: overlayTint ? 0.88 : 1
      });
    }
    if (loaded.source && snap.activeTransform) {
      overlayLayers.push({
        id: 'source',
        key: loaded.source.id,
        name: loaded.source.name,
        cloud: loaded.source.cloud,
        byteSource: loaded.source.byteSource,
        transform: snap.activeTransform,
        tint: overlayTint ? SOURCE_TINT : undefined,
        tintStrength: overlayTint ? 0.68 : 0,
        opacity: sourceOpacity
      });
    }

    const targetSingleLayers: ViewerLayer[] = loaded.target
      ? [
          {
            id: 'target',
            key: loaded.target.id,
            name: loaded.target.name,
            cloud: loaded.target.cloud,
            byteSource: loaded.target.byteSource,
            opacity: 1
          }
        ]
      : [];

    const sourceSingleLayers: ViewerLayer[] = loaded.source
      ? [
          {
            id: 'source',
            key: loaded.source.id,
            name: loaded.source.name,
            cloud: loaded.source.cloud,
            byteSource: loaded.source.byteSource,
            opacity: 1
          }
        ]
      : [];

    if (primaryViewer) {
      primaryViewer.setUpSign?.(upSign);
      primaryViewer.setLayers(isOverlay ? overlayLayers : targetSingleLayers);
      primaryViewer.setPins(isOverlay ? overlayPins : targetPins);
      primaryViewer.setWhiskers?.(isOverlay ? whiskers : []);
      primaryViewer.setPickMode(!isOverlay && snap.pickArmed && snap.activeSide === 'target');

      const primaryKey = isOverlay
        ? `overlay:${loaded.target?.id ?? ''}:${loaded.source?.id ?? ''}:${Boolean(snap.activeTransform)}`
        : `target:${loaded.target?.id ?? ''}`;
      if (forceFrame || primaryKey !== lastPrimaryFrameKey) {
        lastPrimaryFrameKey = primaryKey;
        primaryViewer.frameScene();
      }
    }

    if (sourceViewer) {
      sourceViewer.setUpSign?.(upSign);
      sourceViewer.setLayers(sourceSingleLayers);
      sourceViewer.setPins(sourcePins);
      sourceViewer.setWhiskers?.([]);
      sourceViewer.setPickMode(!isOverlay && snap.pickArmed && snap.activeSide === 'source');

      const sourceKey = `source:${loaded.source?.id ?? ''}`;
      if (!isOverlay && (forceFrame || sourceKey !== lastSourceFrameKey)) {
        lastSourceFrameKey = sourceKey;
        sourceViewer.frameScene();
      }
    }

    // Minimap renders overlay when solved, otherwise target cloud + target pins
    const mapLayers: ViewerLayer[] =
      overlayLayers.length > 0
        ? [
            ...(loaded.target
              ? [{ id: 'target', cloud: loaded.target.cloud, tint: TARGET_TINT, opacity: 0.9 }]
              : []),
            ...(loaded.source && snap.activeTransform
              ? [
                  {
                    id: 'source',
                    cloud: loaded.source.cloud,
                    transform: snap.activeTransform,
                    tint: SOURCE_TINT,
                    opacity: 0.9
                  }
                ]
              : [])
          ]
        : loaded.source
          ? [{ id: 'source', cloud: loaded.source.cloud }]
          : [];
    renderMinimapCanvas(minimapCanvas, mapLayers, snap.activeTransform ? overlayPins : targetPins, whiskers);
  };

  const renderUi = (snap: MergeSnapshot) => {
    const isOverlay = snap.viewMode === 'overlay';

    container.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === snap.viewMode);
    });
    container.querySelectorAll<HTMLButtonElement>('[data-align-mode]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.alignMode === snap.alignmentMode);
    });

    const primaryCard = container.querySelector<HTMLElement>('[data-card="primary"]')!;
    const sourceCard = container.querySelector<HTMLElement>('[data-card="source"]')!;
    primaryCard.classList.toggle('full', isOverlay);
    primaryCard.classList.toggle('armed-card', !isOverlay && snap.pickArmed && snap.activeSide === 'target');
    sourceCard.classList.toggle('hidden', isOverlay);
    sourceCard.classList.toggle('armed-card', !isOverlay && snap.pickArmed && snap.activeSide === 'source');

    container.querySelectorAll<HTMLElement>('[data-overlay-ctrl]').forEach(el => {
      el.classList.toggle('hidden', !isOverlay);
    });
    container.querySelectorAll<HTMLElement>('[data-pick-ctrl]').forEach(el => {
      el.classList.toggle('hidden', isOverlay);
    });

    const tintBtn = container.querySelector<HTMLButtonElement>('[data-action="toggle-tint"]')!;
    tintBtn.classList.toggle('active', overlayTint);
    tintBtn.textContent = overlayTint ? 'Tint: On' : 'True Color';

    const opacityInput = container.querySelector<HTMLInputElement>('[data-source-opacity]')!;
    opacityInput.value = String(sourceOpacity);

    const flipBtn = container.querySelector<HTMLButtonElement>('[data-action="flip-up"]')!;
    flipBtn.textContent = upSign === 1 ? '+Y Up' : '-Y Up';

    const primaryLabel = container.querySelector<HTMLElement>('[data-primary-label]')!;
    const pMeta = container.querySelector<HTMLElement>('[data-meta="primary"]')!;
    const sMeta = container.querySelector<HTMLElement>('[data-meta="source"]')!;

    if (isOverlay) {
      primaryLabel.textContent = 'Overlay';
      pMeta.textContent = snap.activeTransform
        ? overlayTint
          ? 'Cyan Target + Magenta Source'
          : 'True Color'
        : 'Solve 3+ pairs to align Source';
    } else {
      primaryLabel.textContent = 'Target';
      pMeta.textContent = snap.target
        ? `${snap.target.name} · ${snap.target.vertexCount.toLocaleString()} · SH${snap.target.shDegree} (${formatBytes(snap.target.sizeBytes)})`
        : 'No file';
    }
    sMeta.textContent = snap.source
      ? `${snap.source.name} · ${snap.source.vertexCount.toLocaleString()} · SH${snap.source.shDegree} (${formatBytes(snap.source.sizeBytes)})`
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
      snap.activeTransformKind === 'refined' ? 'Use Coarse Sim3' : 'Use ICP Refined';
    exportPlyBtn.disabled = !snap.canExport;
    exportJsonBtn.disabled = !snap.canExport;

    const listEl = container.querySelector('[data-landmarks]')!;
    const minPairs = snap.alignmentMode === 'stitch' ? 4 : 3;
    listEl.innerHTML = snap.pairs
      .map(p => {
        const isActiveTarget = snap.pickArmed && snap.activePairId === p.id && snap.activeSide === 'target';
        const isActiveSource = snap.pickArmed && snap.activePairId === p.id && snap.activeSide === 'source';
        const residual = p.residual !== undefined ? p.residual.toFixed(3) : '—';
        const kindTag =
          snap.alignmentMode === 'stitch' && SHORT_KIND[p.kind]
            ? `<span class="lm-kind">${SHORT_KIND[p.kind]}</span>`
            : '';
        return `
          <div class="lm-row ${p.quality}">
            <input type="checkbox" data-lm-toggle="${p.id}" ${p.enabled ? 'checked' : ''} aria-label="Enable ${p.id}" />
            <span class="lm-id">${p.id}${kindTag}</span>
            <button type="button" class="lm-btn ${isActiveTarget ? 'armed' : ''}" data-arm="${p.id}:target">${p.target ? 'T ✓' : 'Pick T'}</button>
            <button type="button" class="lm-btn ${isActiveSource ? 'armed' : ''}" data-arm="${p.id}:source">${p.source ? 'S ✓' : 'Pick S'}</button>
            <span class="lm-err">${residual}</span>
            <button type="button" class="lm-del" data-remove-pair="${p.id}" ${snap.pairs.length <= minPairs ? 'disabled' : ''} aria-label="Remove ${p.id}">×</button>
          </div>
        `;
      })
      .join('');

    requestAnimationFrame(() => {
      if (disposed) return;
      primaryViewer?.resize();
      if (!isOverlay) sourceViewer?.resize();
      syncViewers(snap);
    });
  };

  const commands = createMergeCommandRegistry(controller, {
    getViewerInfo,
    setOverlayStyle: style => {
      if (style.tint !== undefined) overlayTint = style.tint;
      if (style.sourceOpacity !== undefined) {
        sourceOpacity = Math.max(0.1, Math.min(1, style.sourceOpacity));
      }
      renderUi(controller.getSnapshot());
      return getViewerInfo();
    },
    frameScene: viewport => {
      if (viewport === 'primary' || viewport === 'all') primaryViewer?.frameScene();
      if (viewport === 'source' || viewport === 'all') sourceViewer?.frameScene();
    },
    setUpSign: next => {
      upSign = next;
      renderUi(controller.getSnapshot());
      return getViewerInfo();
    }
  });
  const unregisterCommands = host.registerToolCommands('merge', commands);

  const wireViewerPicks = () => {
    unsubPickPrimary?.();
    unsubPickSource?.();
    if (primaryViewer) {
      unsubPickPrimary = primaryViewer.onPick(res => {
        const snap = controller.getSnapshot();
        if (snap.viewMode !== 'pick' || !snap.pickArmed || snap.activeSide !== 'target') return;
        if (!res.hit) {
          controller.notePickMiss('target');
          return;
        }
        controller.setLandmark(snap.activePairId, 'target', res.position, true);
      });
    }
    if (sourceViewer) {
      unsubPickSource = sourceViewer.onPick(res => {
        const snap = controller.getSnapshot();
        if (snap.viewMode !== 'pick' || !snap.pickArmed || snap.activeSide !== 'source') return;
        if (!res.hit) {
          controller.notePickMiss('source');
          return;
        }
        controller.setLandmark(snap.activePairId, 'source', res.position, true);
      });
    }
  };

  const initViewers = async () => {
    let nextPrimary: SplatViewerAdapter;
    let nextSource: SplatViewerAdapter;
    try {
      if (!supportsWebGL2()) throw new Error('WebGL2 unavailable');
      [nextPrimary, nextSource] = await Promise.all([
        createPlayCanvasSplatViewer(primaryCanvas, { overlayCanvas: primaryHud }),
        createPlayCanvasSplatViewer(sourceCanvas, { overlayCanvas: sourceHud })
      ]);
    } catch {
      nextPrimary = new CanvasPreviewViewer(primaryCanvas);
      nextSource = new CanvasPreviewViewer(sourceCanvas);
    }

    if (disposed) {
      nextPrimary.dispose();
      nextSource.dispose();
      return;
    }

    primaryViewer = nextPrimary;
    sourceViewer = nextSource;
    wireViewerPicks();
    updateBadges();
    primaryViewer.resize();
    sourceViewer.resize();
    syncViewers(controller.getSnapshot(), true);
  };

  const unsubState = controller.subscribe(renderUi);

  const loadFileForSide = async (side: MergeSide, file: File) => {
    host.addTrayFile(file);
    await controller.loadSplat(side, file.name, byteSourceFromBlob(file));
    if (side === 'target') primaryViewer?.frameScene();
    else sourceViewer?.frameScene();
  };

  const onClick = async (e: Event) => {
    const targetEl = e.target as HTMLElement;

    const viewBtn = targetEl.closest<HTMLElement>('[data-view]');
    if (viewBtn?.dataset.view) {
      controller.setViewMode(viewBtn.dataset.view as 'pick' | 'overlay');
      return;
    }

    const modeBtn = targetEl.closest<HTMLElement>('[data-align-mode]');
    if (modeBtn?.dataset.alignMode) {
      controller.setAlignmentMode(modeBtn.dataset.alignMode as AlignmentMode);
      return;
    }

    const frameBtn = targetEl.closest<HTMLElement>('[data-frame]');
    if (frameBtn?.dataset.frame === 'primary') {
      primaryViewer?.frameScene();
      return;
    }
    if (frameBtn?.dataset.frame === 'source') {
      sourceViewer?.frameScene();
      return;
    }

    const armBtn = targetEl.closest<HTMLElement>('[data-arm]');
    if (armBtn?.dataset.arm) {
      const [id, side] = armBtn.dataset.arm.split(':');
      controller.armPick(id, side as MergeSide);
      return;
    }

    const removeBtn = targetEl.closest<HTMLElement>('[data-remove-pair]');
    if (removeBtn?.dataset.removePair) {
      controller.removePair(removeBtn.dataset.removePair);
      return;
    }

    const action = targetEl.closest<HTMLElement>('[data-action]')?.dataset.action;
    if (!action) return;

    if (action === 'synthetic') {
      await controller.loadSynthetic({ populateLandmarks: false, shDegree: 1 });
      controller.setViewMode('pick');
    } else if (action === 'synthetic-stitch') {
      await controller.loadSyntheticStitch({ populateLandmarks: false, shDegree: 1 });
      controller.setViewMode('pick');
    } else if (action === 'synthetic-solved') {
      await controller.loadSynthetic({ populateLandmarks: true, shDegree: 1 });
      controller.setViewMode('overlay');
    } else if (action === 'toggle-tint') {
      overlayTint = !overlayTint;
      renderUi(controller.getSnapshot());
    } else if (action === 'flip-up') {
      upSign = upSign === 1 ? -1 : 1;
      renderUi(controller.getSnapshot());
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
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      const mergedFile = new File([blob], 'merged-splat.ply', { type: 'application/octet-stream' });
      host.addTrayFile(mergedFile);
      triggerDownload('merged-splat.ply', blob);
      setTimeout(() => wrap.classList.add('hidden'), 800);
    }
  };

  const onInput = (e: Event) => {
    const input = e.target as HTMLInputElement;
    if (input.hasAttribute('data-source-opacity')) {
      sourceOpacity = Math.max(0.1, Math.min(1, Number(input.value) || 0.88));
      syncViewers(controller.getSnapshot());
    }
  };

  const onChange = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.lmToggle) {
      controller.toggleLandmark(input.dataset.lmToggle, input.checked);
      return;
    }
    if (input.dataset.load && input.files?.[0]) {
      await loadFileForSide(input.dataset.load as MergeSide, input.files[0]);
      input.value = '';
      return;
    }
    if (input.hasAttribute('data-import-session') && input.files?.[0]) {
      const text = await input.files[0].text();
      controller.importSessionJson(text);
      input.value = '';
    }
  };

  const onDragOver = (e: DragEvent) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('[data-drop-side]');
    if (!card) return;
    e.preventDefault();
    card.classList.add('drag-over');
  };

  const onDragLeave = (e: DragEvent) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('[data-drop-side]');
    card?.classList.remove('drag-over');
  };

  const onDrop = async (e: DragEvent) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('[data-drop-side]');
    if (!card) return;
    e.preventDefault();
    e.stopPropagation();
    card.classList.remove('drag-over');
    const file = Array.from(e.dataTransfer?.files ?? []).find(f => f.name.toLowerCase().endsWith('.ply'));
    if (!file) return;
    await loadFileForSide(card.dataset.dropSide as MergeSide, file);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'Escape') {
      controller.disarmPick();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) controller.redo();
      else controller.undo();
      return;
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      const snap = controller.getSnapshot();
      const pair = snap.pairs[idx];
      if (pair) controller.armPick(pair.id, 'target');
    }
  };

  const onResize = () => {
    if (disposed) return;
    primaryViewer?.resize();
    if (controller.getSnapshot().viewMode === 'pick') sourceViewer?.resize();
    syncViewers(controller.getSnapshot());
  };

  container.addEventListener('click', onClick);
  container.addEventListener('input', onInput);
  container.addEventListener('change', onChange);
  container.addEventListener('dragover', onDragOver);
  container.addEventListener('dragleave', onDragLeave);
  container.addEventListener('drop', onDrop);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onResize);

  // File Tray "Open in Merge" with a session: replay it. A handed-off .ply is already first in the tray.
  const handoff = host.takeHandoff?.();
  if (handoff && /\.json$/i.test(handoff.name)) {
    void handoff.text().then(text => {
      if (!disposed) controller.importSessionJson(text);
    });
  }

  // Auto-bind first 2 PLY files from the Hub's shared File Tray if present
  const trayPlys = host.getTrayFiles().filter(f => f.name.toLowerCase().endsWith('.ply'));
  if (trayPlys[0]) {
    void controller.loadSplat('target', trayPlys[0].name, byteSourceFromBlob(trayPlys[0]));
  }
  if (trayPlys[1]) {
    void controller.loadSplat('source', trayPlys[1].name, byteSourceFromBlob(trayPlys[1]));
  }

  renderUi(controller.getSnapshot());
  void initViewers();

  return () => {
    disposed = true;
    container.removeEventListener('click', onClick);
    container.removeEventListener('input', onInput);
    container.removeEventListener('change', onChange);
    container.removeEventListener('dragover', onDragOver);
    container.removeEventListener('dragleave', onDragLeave);
    container.removeEventListener('drop', onDrop);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', onResize);
    unsubPickPrimary?.();
    unsubPickSource?.();
    unsubState();
    unregisterCommands();
    primaryViewer?.dispose();
    sourceViewer?.dispose();
    primaryViewer = null;
    sourceViewer = null;
  };
}
