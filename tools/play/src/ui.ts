import type { ToolCommandRegistry } from '@splat-tools/contracts';
import {
  normalizePlayModeId,
  PLAY_MODES,
  type PlayModeHost,
  type PlayModeId,
  type PlayModeLoader
} from './runtime/modeTypes';
import { PlayRuntime } from './runtime/playRuntime';
import { PlayModeManager } from './runtime/modeManager';
import { createPlayCommandRegistry } from './runtime/playCommands';
import { SPLAT_PASS_SERIES, type SplatPassSlot } from './runtime/gpuPassTimer';
import '@splat-tools/ui';

export interface PlayHostContext {
  getTrayFiles: () => readonly File[];
  addTrayFile: (file: File) => void;
  /** Notifies when the shared File Tray changes; returns an unsubscribe function. */
  subscribeTray?: (listener: () => void) => () => void;
  registerToolCommands: (toolId: string, registry: ToolCommandRegistry) => () => void;
  /** File the user sent here from the File Tray's "Open in"; consumed once. */
  takeHandoff?: () => File | undefined;
}

const PLAY_STYLES = `
.play-canvas{display:block;width:100%;height:100%;touch-action:none}
.play-canvas.picking{cursor:crosshair}
.play-bar-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.play-mode-hud{display:contents}
.play-mode-group{border-color:rgba(56,189,248,.34)}
.play-btn.glass{background:rgba(34,211,238,.2);border-color:#22d3ee;color:#cffafe}
.play-overlay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(5,8,14,.88);z-index:8}
.play-overlay[hidden]{display:none}
.play-error{max-width:460px;width:100%;padding:18px 20px;border-radius:12px;border-color:rgba(248,113,113,.38)}
.play-error h2{margin:0 0 8px;font-size:15px}
.play-error p{margin:0 0 12px;color:#94a3b8;font:12.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
.play-mobile-toggle{display:none}
@media (max-width: 760px){
  .play-mobile-toggle{display:inline-flex}
  .play-shell.mobile-hud-collapsed .play-mode-hud,
  .play-shell.mobile-hud-collapsed .play-actions-group{display:none}
}
`;

/**
 * Lazy dynamic import map for `/play` physics modes.
 * Neither the hub nor `/play` boot eagerly loads unselected modes.
 */
export const PLAY_MODE_LOADERS: Record<PlayModeId, PlayModeLoader> = {
  stage: async (host) => {
    const mod = await import('./modes/stageMode');
    return mod.createStageMode(host);
  },
  cloth: async (host) => {
    const mod = await import('./modes/cloth/clothMode');
    return mod.createClothMode(host);
  },
  tet: async (host) => {
    const mod = await import('./modes/tet/tetMode');
    return mod.createTetMode(host);
  }
};

export function mountPlayTool(container: HTMLElement, host?: PlayHostContext): () => void {
  const styleEl = document.createElement('style');
  styleEl.textContent = PLAY_STYLES;
  container.innerHTML = '';
  container.appendChild(styleEl);

  const initialMode: PlayModeId =
    (typeof window !== 'undefined'
      ? normalizePlayModeId(new URLSearchParams(window.location.search).get('mode'))
      : null) ?? 'stage';

  const modeButtonsHtml = PLAY_MODES.map(
    (m) =>
      `<button type="button" class="play-btn${m.id === initialMode ? ' active' : ''}" data-mode="${m.id}">${m.label}</button>`
  ).join('');

  const shell = document.createElement('div');
  shell.className = 'ui ui-stage play-shell mobile-hud-collapsed';
  shell.innerHTML = `
    <canvas class="play-canvas" data-play-canvas></canvas>
    <div class="ui-hud play-hud">
      <div class="play-bar-row">
        <div class="ui-group glass play-group play-mode-group" role="group" aria-label="Physics mode">${modeButtonsHtml}<button type="button" class="play-btn play-mobile-toggle" data-action="toggle-hud" aria-expanded="false">Controls</button></div>
        <div class="ui-group glass play-group play-actions-group">
          <label class="btn play-btn">Open .ply/.splat<input type="file" accept=".ply,.splat" data-open-splat hidden /></label>
          <button type="button" class="play-btn tray-io" data-load-tray hidden>Tray Splat</button>
          <button type="button" class="play-btn" data-action="record">Record WebM</button>
        </div>
      </div>
      <div class="play-mode-hud" data-mode-hud></div>
    </div>
    <div class="ui-readout glass play-status" data-play-status>Initializing…</div>
    <div class="play-overlay" data-play-overlay hidden>
      <div class="play-error glass">
        <h2 data-overlay-title>Graphics Error</h2>
        <p data-overlay-message></p>
        <div class="play-error-actions">
          <button type="button" class="play-btn primary" data-action="retry-boot">Retry</button>
        </div>
      </div>
    </div>
  `;
  container.appendChild(shell);

  let canvas = shell.querySelector<HTMLCanvasElement>('[data-play-canvas]')!;
  const statusEl = shell.querySelector<HTMLElement>('[data-play-status]')!;
  const modeHudEl = shell.querySelector<HTMLElement>('[data-mode-hud]')!;
  const openInput = shell.querySelector<HTMLInputElement>('[data-open-splat]')!;
  const trayBtn = shell.querySelector<HTMLButtonElement>('[data-load-tray]')!;
  const recordBtn = shell.querySelector<HTMLButtonElement>('[data-action="record"]')!;
  const overlayEl = shell.querySelector<HTMLElement>('[data-play-overlay]')!;
  const overlayTitleEl = shell.querySelector<HTMLElement>('[data-overlay-title]')!;
  const overlayMessageEl = shell.querySelector<HTMLElement>('[data-overlay-message]')!;

  let disposed = false;
  let bootEpoch = 0;
  let rafId = 0;
  let runtime: PlayRuntime | null = null;
  let modeManager: PlayModeManager | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unregisterCommands: (() => void) | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let recordedChunks: Blob[] = [];
  let lastFpsText = '';
  let recoveredToWebGL = false;

  const setStatus = (text: string) => {
    if (!disposed) statusEl.textContent = text;
  };

  const showOverlay = (title: string, message: string) => {
    if (disposed) return;
    overlayTitleEl.textContent = title;
    overlayMessageEl.textContent = message;
    overlayEl.hidden = false;
  };

  const hideOverlay = () => {
    if (!disposed) overlayEl.hidden = true;
  };

  const setActiveModeButtons = (modeId: PlayModeId) => {
    shell.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === modeId);
    });
  };

  const syncModeCapabilities = (backendKind: 'webgpu' | 'webgl2') => {
    const webgpuOnly = backendKind === 'webgl2';
    shell.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      const id = btn.dataset.mode;
      btn.disabled = webgpuOnly && id !== 'stage';
    });
  };

  const replaceCanvasElement = (): HTMLCanvasElement => {
    const fresh = document.createElement('canvas');
    fresh.className = 'play-canvas';
    fresh.setAttribute('data-play-canvas', '');
    canvas.replaceWith(fresh);
    canvas = fresh;
    return fresh;
  };

  const teardownSession = () => {
    cancelAnimationFrame(rafId);
    rafId = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    unregisterCommands?.();
    unregisterCommands = null;
    modeManager?.dispose();
    modeManager = null;
    runtime?.dispose();
    runtime = null;
    modeHudEl.innerHTML = '';
    lastFpsText = '';
  };

  const refreshTrayButton = () => {
    const splatFile = host?.getTrayFiles().find((f) => /\.(ply|splat)$/i.test(f.name));
    if (splatFile) {
      trayBtn.hidden = false;
      trayBtn.textContent = `Tray: ${splatFile.name}`;
    } else {
      trayBtn.hidden = true;
    }
    modeManager?.active?.onTrayUpdated?.();
  };
  refreshTrayButton();
  const unsubscribeTray = host?.subscribeTray?.(() => {
    if (!disposed) refreshTrayButton();
  });

  const updateStatusWithFps = (fpsText?: string) => {
    if (fpsText !== undefined) lastFpsText = fpsText;
    const active = modeManager?.active;
    if (!active) return;
    const parts = [...active.getStatusParts()];
    if (lastFpsText) parts.push(lastFpsText);
    if (runtime?.perfReadout) parts.push(...runtime.perf.summary());
    setStatus(parts.join(' · '));
  };

  const toggleRecording = () => {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
      recordBtn.textContent = 'Record WebM';
      recordBtn.classList.remove('rec');
      return;
    }
    if (typeof MediaRecorder === 'undefined' || !canvas.captureStream) {
      setStatus('MediaRecorder unavailable in this browser.');
      return;
    }
    const stream = canvas.captureStream(60);
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : 'video/webm';
    recordedChunks = [];
    mediaRecorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 6_000_000 });
    mediaRecorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) recordedChunks.push(ev.data);
    };
    mediaRecorder.onstop = () => {
      const blob = new Blob(recordedChunks, { type: mimeType });
      const url = URL.createObjectURL(blob);
      const slug = modeManager?.active?.getSceneSlug() ?? 'play';
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slug}-play.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(`Saved WebM (${(blob.size / 1024).toFixed(0)} KB)`);
    };
    mediaRecorder.start();
    recordBtn.textContent = 'Stop Rec';
    recordBtn.classList.add('rec');
  };

  const importSplatFileToActiveMode = async (file: File) => {
    const active = modeManager?.active;
    if (!active) return;
    try {
      await active.loadSplatFile(file);
    } catch (err) {
      setStatus(`Load error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onShellClick = (ev: MouseEvent) => {
    if (disposed) return;
    const target = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!target) return;

    const modeAttr = target.dataset.mode;
    if (modeAttr && modeManager) {
      const nextMode = normalizePlayModeId(modeAttr);
      if (nextMode) {
        setActiveModeButtons(nextMode);
        void modeManager.switchTo(nextMode).catch((err) => {
          if (!disposed) {
            setStatus(`Mode switch failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
      }
      return;
    }

    if (target === trayBtn) {
      const trayFile = host?.getTrayFiles().find((f) => /\.(ply|splat)$/i.test(f.name));
      if (trayFile) void importSplatFileToActiveMode(trayFile);
      return;
    }

    if (target.dataset.action === 'toggle-hud') {
      const collapsed = shell.classList.toggle('mobile-hud-collapsed');
      target.classList.toggle('active', !collapsed);
      target.setAttribute('aria-expanded', String(!collapsed));
      return;
    }

    if (target.dataset.action === 'record') {
      toggleRecording();
      return;
    }

    if (target.dataset.action === 'retry-boot') {
      hideOverlay();
      replaceCanvasElement();
      void startBoot({ forceWebGL: recoveredToWebGL, targetMode: 'stage' });
    }
  };

  const onOpenSplatChange = () => {
    const f = openInput.files?.[0];
    if (f) {
      host?.addTrayFile(f);
      refreshTrayButton();
      void importSplatFileToActiveMode(f);
    }
    openInput.value = '';
  };

  const onDragOver = (ev: DragEvent) => {
    ev.preventDefault();
  };

  const onDrop = (ev: DragEvent) => {
    const file = ev.dataTransfer?.files?.[0];
    if (!file || !/\.(ply|splat)$/i.test(file.name)) return;
    ev.preventDefault();
    ev.stopPropagation();
    host?.addTrayFile(file);
    refreshTrayButton();
    void importSplatFileToActiveMode(file);
  };

  shell.addEventListener('click', onShellClick);
  openInput.addEventListener('change', onOpenSplatChange);
  shell.addEventListener('dragover', onDragOver);
  shell.addEventListener('drop', onDrop);

  const recoverFromWebGpuFailure = (reason: string) => {
    if (disposed || recoveredToWebGL) return false;
    recoveredToWebGL = true;
    teardownSession();
    replaceCanvasElement();
    setStatus(`${reason} — switching to WebGL2…`);
    void startBoot({ forceWebGL: true, targetMode: 'stage' });
    return true;
  };

  const startBoot = async (opts?: { forceWebGL?: boolean; targetMode?: PlayModeId }) => {
    const epoch = ++bootEpoch;
    const isStale = () => disposed || epoch !== bootEpoch;
    teardownSession();
    hideOverlay();

    try {
      const width = Math.max(320, shell.clientWidth || window.innerWidth);
      const height = Math.max(320, shell.clientHeight || window.innerHeight - 44);

      const rt = await PlayRuntime.create(canvas, width, height, {
        forceWebGL: opts?.forceWebGL,
        onStatus: (msg) => {
          if (!isStale()) setStatus(msg);
        },
        isCancelled: isStale,
        onDeviceLost: (info) => {
          if (isStale()) return;
          if (info.api === 'webgpu' && recoverFromWebGpuFailure(`WebGPU lost (${info.reason})`)) {
            return;
          }
          teardownSession();
          setStatus(`Graphics context lost: ${info.message}`);
          showOverlay('Graphics Context Lost', `${info.api.toUpperCase()}: ${info.message}`);
        }
      });
      if (!rt || isStale()) {
        rt?.dispose();
        return;
      }
      runtime = rt;
      syncModeCapabilities(rt.backendKind);

      const createModeHost = (isCancelled: () => boolean): PlayModeHost => ({
        runtime: rt,
        hudContainer: modeHudEl,
        isCancelled: () => isCancelled() || isStale(),
        setStatus: (text) => {
          if (!isCancelled() && !isStale()) setStatus(text);
        },
        getTrayFiles: () => host?.getTrayFiles() ?? [],
        addTrayFile: (file) => {
          host?.addTrayFile(file);
          refreshTrayButton();
        },
        refreshTrayButton
      });

      modeManager = new PlayModeManager({
        loaders: PLAY_MODE_LOADERS,
        createHost: (_modeId, isCancelled) => createModeHost(isCancelled),
        onLoadingState: (modeId, loading) => {
          if (loading && !isStale()) {
            const label = PLAY_MODES.find((m) => m.id === modeId)?.label ?? modeId;
            setStatus(`Loading ${label} mode…`);
          }
        },
        onModeChanged: (modeId, controller) => {
          if (controller && !isStale()) {
            setActiveModeButtons(modeId);
            rt.perf.reset();
            updateStatusWithFps();
          }
        },
        onError: (modeId, err) => {
          if (!isStale()) {
            setStatus(`Failed to load ${modeId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      });

      const commands = createPlayCommandRegistry({
        getModeId: () => modeManager?.modeId ?? null,
        getActiveController: () => modeManager?.active ?? null,
        switchMode: async (modeId) => {
          if (!modeManager) return null;
          setActiveModeButtons(modeId);
          return await modeManager.switchTo(modeId);
        },
        getRuntimeMeta: () => ({
          safariShimActive: rt.safariShimActive,
          weightsSource: rt.weightsAsset.source,
          weightsPrecision: rt.weightsAsset.precision,
          backendKind: rt.backendKind,
          gpuProfile: rt.gpuProfile,
          fallbackReason: rt.fallbackReason
        }),
        getPerf: () => ({
          readout: rt.perfReadout,
          gpuPassTimings: rt.gpuTimer !== null,
          gpuDrawTimings: rt.tracksGpuDraw,
          msaaSamples: rt.renderer.samples,
          ...rt.perf.snapshot()
        }),
        resetPerf: () => rt.perf.reset(),
        setPerfReadout: (enabled) => {
          rt.perfReadout = enabled;
          updateStatusWithFps();
          return rt.perfReadout;
        },
        setAutoOrbit: (enabled, speed) => {
          rt.orbit.autoRotate = enabled;
          if (speed !== undefined) rt.orbit.autoRotateSpeed = speed;
          return { enabled: rt.orbit.autoRotate, speed: rt.orbit.autoRotateSpeed };
        }
      });
      if (host) unregisterCommands = host.registerToolCommands('play', commands);

      resizeObserver = new ResizeObserver(() => {
        if (!runtime || isStale()) return;
        const w = Math.max(320, shell.clientWidth);
        const h = Math.max(320, shell.clientHeight);
        runtime.resize(w, h);
        modeManager?.active?.onResize?.(w, h);
      });
      resizeObserver.observe(shell);

      const requestedMode = opts?.targetMode ?? initialMode;
      const bootMode: PlayModeId = rt.backendKind === 'webgl2' ? 'stage' : requestedMode;
      setActiveModeButtons(bootMode);
      try {
        await modeManager.switchTo(bootMode);
      } catch (modeErr) {
        if (isStale()) return;
        if (
          rt.backendKind === 'webgpu' &&
          recoverFromWebGpuFailure(
            modeErr instanceof Error ? modeErr.message : String(modeErr)
          )
        ) {
          return;
        }
        throw modeErr;
      }
      if (isStale()) return;

      // File Tray "Open in Play": load the file the user picked, through the same paths as the HUD.
      const handoff = host?.takeHandoff?.();
      if (handoff && /\.(ply|splat)$/i.test(handoff.name)) {
        void importSplatFileToActiveMode(handoff);
      } else if (handoff && /\.json$/i.test(handoff.name)) {
        void handoff
          .text()
          .then((txt) => commands.run('importColliders', { document: JSON.parse(txt) }))
          .catch((err) => setStatus(`Import error: ${err instanceof Error ? err.message : String(err)}`));
      }

      let lastTime = performance.now();
      let frameCount = 0;
      let fpsClock = lastTime;
      let drawResolvePending = false;
      const onGpuPass = (slot: SplatPassSlot, ms: number) => rt.perf.add(SPLAT_PASS_SERIES[slot], ms);

      const animate = (now: number) => {
        if (isStale() || !runtime) return;
        rafId = requestAnimationFrame(animate);
        const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;
        rt.perf.frame(now);
        const cpuStart = performance.now();

        try {
          runtime.orbit.update();
          const active = modeManager?.active;
          if (active) {
            active.stepFrame(dt, runtime.viewportWidth, runtime.viewportHeight);
          }
          const stepEnd = performance.now();
          runtime.renderer.render(runtime.scene, runtime.camera);
          const renderEnd = performance.now();
          // `step` is physics, sort and compute encoding; `render` is the renderer.render() call,
          // which also waits on the GPU when it is the bottleneck.
          rt.perf.add('step', stepEnd - cpuStart);
          rt.perf.add('render', renderEnd - stepEnd);
          rt.perf.add('cpu', renderEnd - cpuStart);
          rt.gpuTimer?.collect(onGpuPass);
          if (rt.tracksGpuDraw && !drawResolvePending) {
            // Resolves to the GPU time of the most recent frame's render passes.
            drawResolvePending = true;
            void runtime.renderer
              .resolveTimestampsAsync('render')
              .then((ms) => {
                if (typeof ms === 'number') rt.perf.add('gpuDraw', ms);
              })
              .catch(() => {})
              .finally(() => {
                drawResolvePending = false;
              });
          }
        } catch (frameErr) {
          cancelAnimationFrame(rafId);
          rafId = 0;
          const msg = frameErr instanceof Error ? frameErr.message : String(frameErr);
          if (runtime.backendKind === 'webgpu' && recoverFromWebGpuFailure(`Render error (${msg})`)) {
            return;
          }
          setStatus(`Render error: ${msg}`);
          showOverlay('Render Failed', msg);
          return;
        }

        frameCount++;
        if (now - fpsClock >= 600) {
          const fps = Math.round((frameCount * 1000) / (now - fpsClock));
          frameCount = 0;
          fpsClock = now;
          updateStatusWithFps(`${fps} fps`);
        }
      };
      rafId = requestAnimationFrame(animate);
    } catch (err) {
      if (isStale()) return;
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(`Graphics init failed: ${msg}`);
      showOverlay('Graphics Init Failed', msg);
    }
  };

  void startBoot();

  return () => {
    disposed = true;
    bootEpoch++;
    if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
    shell.removeEventListener('click', onShellClick);
    openInput.removeEventListener('change', onOpenSplatChange);
    shell.removeEventListener('dragover', onDragOver);
    shell.removeEventListener('drop', onDrop);
    unsubscribeTray?.();
    teardownSession();
    container.innerHTML = '';
  };
}
