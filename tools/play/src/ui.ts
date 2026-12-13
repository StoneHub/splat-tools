import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  createCommandRegistry,
  validateColliderDocument,
  type ColliderDocumentV1,
  type ToolCommandRegistry,
  type Vec3
} from '@splat-tools/contracts';
import { DEFAULT_ATELIER_LAYOUT, type GaussianSplatScene } from './splat/types';
import { generateAtelierSplatStage } from './splat/proceduralStage';
import { parseDotSplat, parseSplatFile } from './splat/loaders';
import { WebGPUSplatMesh } from './splat/WebGPUSplatMesh';
import { NedoDynamicStage } from './stage/NedoDynamicStage';
import type { ProxyDebugMode } from './stage/ProxyColliderSystem';
import {
  buildOrientedPaneFromPoints,
  createSr22GlassPane,
  type Sr22GlassPresetKey
} from './stage/manualPanes';

export interface PlayHostContext {
  getTrayFiles: () => readonly File[];
  addTrayFile: (file: File) => void;
  registerToolCommands: (toolId: string, registry: ToolCommandRegistry) => () => void;
}

const PLAY_STYLES = `
.play-shell{position:relative;width:100%;height:calc(100vh - 54px);min-height:540px;background:#0b0f18;overflow:hidden;border-top:1px solid rgba(148,163,184,.16)}
.play-canvas{display:block;width:100%;height:100%;touch-action:none}
.play-hud{position:absolute;top:12px;left:12px;right:12px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;pointer-events:none;z-index:5}
.play-group{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 8px;border-radius:10px;background:rgba(11,15,24,.78);backdrop-filter:blur(10px);border:1px solid rgba(148,163,184,.2);pointer-events:auto}
.play-btn{appearance:none;border:1px solid rgba(148,163,184,.25);background:rgba(30,41,59,.72);color:#e2e8f0;font:500 12px/1 system-ui,sans-serif;padding:7px 10px;border-radius:7px;cursor:pointer;transition:background .15s,border-color .15s}
.play-btn[hidden]{display:none}
.play-btn:disabled{opacity:.42;cursor:not-allowed}
.play-btn:hover:not(:disabled){background:rgba(51,65,85,.85);border-color:rgba(56,189,248,.5)}
.play-btn.active,.play-btn.primary{background:rgba(14,165,233,.22);border-color:#38bdf8;color:#e0f2fe}
.play-btn.glass{background:rgba(34,211,238,.2);border-color:#22d3ee;color:#cffafe}
.play-btn.rec{background:rgba(239,68,68,.24);border-color:#f87171;color:#fecaca}
.play-canvas.picking{cursor:crosshair}
.play-label{font:500 12px/1 system-ui,sans-serif;color:#94a3b8;display:inline-flex;align-items:center;gap:6px;padding:0 4px}
.play-label input[type="range"]{width:76px;accent-color:#38bdf8}
.play-status{position:absolute;left:12px;bottom:12px;padding:6px 10px;border-radius:8px;background:rgba(11,15,24,.78);backdrop-filter:blur(8px);border:1px solid rgba(148,163,184,.18);font:500 11.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:#cbd5e1;pointer-events:none;z-index:5}
.play-error{max-width:520px;margin:64px auto;padding:20px;border-radius:12px;background:#111827;border:1px solid rgba(248,113,113,.35);color:#e2e8f0}
.play-error h2{margin:0 0 8px;font-size:16px}
.play-error p{margin:0;color:#94a3b8;font-size:13px;line-height:1.5}
`;

export function mountPlayTool(container: HTMLElement, host?: PlayHostContext): () => void {
  const styleEl = document.createElement('style');
  styleEl.textContent = PLAY_STYLES;
  container.innerHTML = '';
  container.appendChild(styleEl);

  if (typeof navigator === 'undefined' || !('gpu' in navigator)) {
    const err = document.createElement('div');
    err.className = 'play-error';
    err.innerHTML = `<h2>WebGPU Unavailable</h2><p>Requires Chrome, Edge, or Safari 26+ with WebGPU enabled.</p>`;
    container.appendChild(err);
    return () => {
      container.innerHTML = '';
    };
  }

  const shell = document.createElement('div');
  shell.className = 'play-shell';
  shell.innerHTML = `
    <canvas class="play-canvas" data-play-canvas></canvas>
    <div class="play-hud">
      <div class="play-group">
        <button type="button" class="play-btn active" data-scene="sr22">SR-22</button>
        <button type="button" class="play-btn" data-scene="atelier">Atelier</button>
        <label class="play-btn" style="display:inline-flex;align-items:center">Open .ply/.splat<input type="file" accept=".ply,.splat" data-open-splat hidden /></label>
        <button type="button" class="play-btn" data-load-tray hidden>Load Tray Splat</button>
      </div>
      <div class="play-group">
        <button type="button" class="play-btn primary" data-action="silk">Drop Silk</button>
        <button type="button" class="play-btn" data-action="linen">Drop Linen</button>
        <button type="button" class="play-btn" data-action="paper">Toss Paper</button>
        <button type="button" class="play-btn" data-action="reset">Reset</button>
        <button type="button" class="play-btn" data-action="pause">Pause</button>
        <label class="play-label">Wind<input type="range" min="0" max="1" step="0.05" value="0.35" data-wind /></label>
      </div>
      <div class="play-group">
        <button type="button" class="play-btn active" data-shell="hidden">Shell Off</button>
        <button type="button" class="play-btn" data-shell="wireframe">Shell Wire</button>
        <button type="button" class="play-btn" data-shell="solid">Shell Solid</button>
        <label class="play-label" title="Auto-seal small gaps via 3D morphological closing">Seal<input type="range" min="0" max="0.18" step="0.06" value="0" data-seal-radius /></label>
        <button type="button" class="play-btn" data-action="patch-3pt">Patch 3-Pt</button>
        <button type="button" class="play-btn" data-action="sr22-glass">SR-22 Glass</button>
        <button type="button" class="play-btn" data-action="undo-collider" disabled>Undo</button>
        <button type="button" class="play-btn" data-action="reset-panes" disabled>Reset Panes</button>
        <label class="play-btn" style="display:inline-flex;align-items:center">Import JSON<input type="file" accept=".json" data-import-colliders hidden /></label>
        <button type="button" class="play-btn primary" data-action="export-colliders">Export JSON</button>
        <button type="button" class="play-btn" data-action="record">Record WebM</button>
      </div>
    </div>
    <div class="play-status" data-play-status>Initializing WebGPU…</div>
  `;
  container.appendChild(shell);

  const canvas = shell.querySelector<HTMLCanvasElement>('[data-play-canvas]')!;
  const statusEl = shell.querySelector<HTMLElement>('[data-play-status]')!;
  const openInput = shell.querySelector<HTMLInputElement>('[data-open-splat]')!;
  const importCollidersInput = shell.querySelector<HTMLInputElement>('[data-import-colliders]')!;
  const trayBtn = shell.querySelector<HTMLButtonElement>('[data-load-tray]')!;
  const windInput = shell.querySelector<HTMLInputElement>('[data-wind]')!;
  const sealInput = shell.querySelector<HTMLInputElement>('[data-seal-radius]')!;
  const pauseBtn = shell.querySelector<HTMLButtonElement>('[data-action="pause"]')!;
  const recordBtn = shell.querySelector<HTMLButtonElement>('[data-action="record"]')!;
  const patch3PtBtn = shell.querySelector<HTMLButtonElement>('[data-action="patch-3pt"]')!;
  const sr22GlassBtn = shell.querySelector<HTMLButtonElement>('[data-action="sr22-glass"]')!;
  const undoBtn = shell.querySelector<HTMLButtonElement>('[data-action="undo-collider"]')!;
  const resetPanesBtn = shell.querySelector<HTMLButtonElement>('[data-action="reset-panes"]')!;

  let disposed = false;
  let rafId = 0;
  let renderer: WebGPURenderer | null = null;
  let stage: NedoDynamicStage | null = null;
  let splatStage: WebGPUSplatMesh | null = null;
  let orbit: OrbitControls | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unregisterCommands: (() => void) | null = null;
  let removeKeyDown: (() => void) | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let recordedChunks: Blob[] = [];

  let activeDemo: 'sr22' | 'atelier' | 'custom' = 'sr22';
  let activeSceneName = 'Cirrus SR-22';
  let activeSceneFile = 'sr-22.splat';
  let activeSplatCount = 0;
  let sr22Scene: GaussianSplatScene | null = null;
  let atelierScene: GaussianSplatScene | null = null;
  let customScene: GaussianSplatScene | null = null;
  let sealRadiusMeters = 0;
  let debugMode: ProxyDebugMode = 'hidden';
  let pickingPane = false;
  let pickedPoints: Vec3[] = [];
  let manualPaneCounter = 1;
  let pickMarkersGroup: THREE.Group | null = null;
  let pickMarkerGeom: THREE.SphereGeometry | null = null;
  let pickMarkerMat: THREE.MeshBasicMaterial | null = null;

  const syncPaneToolbar = () => {
    const paneCount = stage?.proxies.getManualPanes().length ?? 0;
    const canUndo = stage?.proxies.canUndo() ?? false;
    undoBtn.disabled = !canUndo;
    resetPanesBtn.disabled = paneCount === 0;
    sr22GlassBtn.hidden = activeDemo !== 'sr22';
    sr22GlassBtn.classList.toggle('glass', paneCount > 0 && activeDemo === 'sr22');
    sr22GlassBtn.textContent = paneCount > 0 ? `SR-22 Glass (${paneCount})` : 'SR-22 Glass';
    patch3PtBtn.classList.toggle('active', pickingPane);
    patch3PtBtn.textContent = pickingPane ? `Pick ${pickedPoints.length}/3 (Esc)` : 'Patch 3-Pt';
    canvas.classList.toggle('picking', pickingPane);
  };

  const clearPickMarkers = () => {
    pickedPoints = [];
    if (pickMarkersGroup) {
      while (pickMarkersGroup.children.length > 0) {
        pickMarkersGroup.remove(pickMarkersGroup.children[0]);
      }
    }
  };

  const setPickingMode = (enabled: boolean) => {
    pickingPane = enabled;
    clearPickMarkers();
    if (enabled && stage && debugMode === 'hidden') {
      debugMode = 'wireframe';
      stage.proxies.setDebugMode(debugMode);
      setActiveButtons('[data-shell]', 'data-shell', debugMode);
    }
    syncPaneToolbar();
    if (enabled) {
      statusEl.textContent = '3-Point Glass Patch: click 3 window-frame corners (Esc to cancel)';
    } else {
      updateStatus();
    }
  };

  const setActiveButtons = (selector: string, matchAttr: string, value: string) => {
    shell.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute(matchAttr) === value);
    });
  };

  const refreshTrayButton = () => {
    const splatFile = host?.getTrayFiles().find((f) => /\.(ply|splat)$/i.test(f.name));
    if (splatFile) {
      trayBtn.hidden = false;
      trayBtn.textContent = `Tray: ${splatFile.name}`;
    } else {
      trayBtn.hidden = true;
    }
  };
  refreshTrayButton();

  const updateStatus = (fpsText = '') => {
    if (!stage) return;
    const s = stage.getStats();
    const parts = [
      activeSceneName,
      `${(activeSplatCount / 1000).toFixed(0)}k splats`,
      `${s.colliderCount} colliders${s.manualPaneCount > 0 ? ` (${s.manualPaneCount} glass)` : ''}`,
      `${s.bodyCount} bodies`,
      `${s.backend.toUpperCase()} ${s.precision}`
    ];
    if (fpsText) parts.push(fpsText);
    statusEl.textContent = parts.join(' · ');
  };

  const exportColliders = (download = true): ColliderDocumentV1 | null => {
    if (!stage) return null;
    const slug = activeSceneName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scene';
    const doc = stage.proxies.exportColliderDocument(slug, activeSceneFile);
    const check = validateColliderDocument(doc);
    if (!check.ok) {
      statusEl.textContent = `Collider export invalid: ${check.errors[0]}`;
      return null;
    }
    const json = JSON.stringify(doc, null, 2);
    const filename = `${slug}.colliders.json`;
    const file = new File([json], filename, { type: 'application/json' });
    host?.addTrayFile(file);

    if (download) {
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    statusEl.textContent = `Exported ${filename} (${(json.length / 1024).toFixed(1)} KB) → File Tray`;
    return doc;
  };

  const toggleRecording = () => {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
      recordBtn.textContent = 'Record WebM';
      recordBtn.classList.remove('rec');
      return;
    }
    if (typeof MediaRecorder === 'undefined' || !canvas.captureStream) {
      statusEl.textContent = 'MediaRecorder unavailable in this browser.';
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
      const a = document.createElement('a');
      a.href = url;
      a.download = `${activeSceneName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-play.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      statusEl.textContent = `Saved WebM (${(blob.size / 1024).toFixed(0)} KB)`;
    };
    mediaRecorder.start();
    recordBtn.textContent = 'Stop Rec';
    recordBtn.classList.add('rec');
  };

  const boot = async () => {
    const width = Math.max(320, shell.clientWidth || window.innerWidth);
    const height = Math.max(320, shell.clientHeight || window.innerHeight - 54);

    renderer = new WebGPURenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance'
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    await renderer.init();
    if (disposed) {
      renderer.dispose();
      return;
    }

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b0f18);

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.05, 60);
    orbit = new OrbitControls(camera, canvas);
    orbit.enableDamping = true;
    orbit.dampingFactor = 0.06;
    orbit.minDistance = 0.7;
    orbit.maxDistance = 14;
    orbit.maxPolarAngle = Math.PI * 0.495;

    const hemiLight = new THREE.HemisphereLight(0xfef7ed, 0x3b4152, 0.95);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff4e0, 2.35);
    keyLight.position.set(3.2, 5.2, 2.6);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 14;
    const d = 3.2;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.015;
    keyLight.shadow.radius = 3;
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xc8dcf8, 0.65);
    fillLight.position.set(-3.4, 2.4, -1.8);
    scene.add(fillLight);

    statusEl.textContent = 'Loading Cirrus SR-22…';
    try {
      const res = await fetch('/demos/sr-22.splat');
      if (res.ok) {
        const buf = await res.arrayBuffer();
        sr22Scene = parseDotSplat(buf, 'Cirrus SR-22 · Flying Changes Farm', { normalize: false });
      }
    } catch {
      sr22Scene = null;
    }
    if (disposed) {
      renderer.dispose();
      return;
    }

    atelierScene = generateAtelierSplatStage(DEFAULT_ATELIER_LAYOUT, 28000);
    const initialScene = sr22Scene ?? atelierScene;
    activeDemo = sr22Scene ? 'sr22' : 'atelier';
    activeSceneName = sr22Scene ? 'Cirrus SR-22' : 'Atelier Room';
    activeSceneFile = sr22Scene ? 'sr-22.splat' : 'atelier-procedural.splat';
    activeSplatCount = initialScene.count;
    setActiveButtons('[data-scene]', 'data-scene', activeDemo);

    splatStage = new WebGPUSplatMesh(initialScene, {
      splatScale: 1.0,
      opacityScale: 1.0,
      depthBias: 0.00018,
      renderOrder: 20
    });
    scene.add(splatStage.mesh);

    statusEl.textContent = 'Building NeDO physics & solid shell…';
    stage = await NedoDynamicStage.create(renderer, DEFAULT_ATELIER_LAYOUT);
    if (disposed) {
      stage.dispose();
      splatStage.dispose();
      renderer.dispose();
      return;
    }
    scene.add(stage.dynamicsGroup);
    scene.add(stage.proxies.group);

    pickMarkersGroup = new THREE.Group();
    pickMarkersGroup.name = 'ManualPanePickMarkers';
    pickMarkerGeom = new THREE.SphereGeometry(0.022, 12, 10);
    pickMarkerMat = new THREE.MeshBasicMaterial({ color: 0x22d3ee, depthTest: false });
    scene.add(pickMarkersGroup);

    const applySr22 = () => {
      if (!sr22Scene || !stage || !splatStage || !orbit || !renderer) return;
      setPickingMode(false);
      activeDemo = 'sr22';
      activeSceneName = 'Cirrus SR-22';
      activeSceneFile = 'sr-22.splat';
      activeSplatCount = sr22Scene.count;
      setActiveButtons('[data-scene]', 'data-scene', 'sr22');
      camera.position.set(3.45, 1.72, 2.65);
      orbit.target.set(-0.12, 0.56, 0.38);
      orbit.update();
      splatStage.setScene(sr22Scene);
      splatStage.update(camera, canvas.clientWidth * renderer.getPixelRatio(), canvas.clientHeight * renderer.getPixelRatio(), true);
      stage.clearDynamics();
      stage.proxies.loadSr22Proxies(sr22Scene, sealRadiusMeters);
      stage.proxies.setDebugMode(debugMode);
      stage.populateSr22Showcase();
      syncPaneToolbar();
      updateStatus();
    };

    const applyAtelier = () => {
      if (!atelierScene || !stage || !splatStage || !orbit || !renderer) return;
      setPickingMode(false);
      activeDemo = 'atelier';
      activeSceneName = 'Atelier Room';
      activeSceneFile = 'atelier-procedural.splat';
      activeSplatCount = atelierScene.count;
      setActiveButtons('[data-scene]', 'data-scene', 'atelier');
      camera.position.set(-0.65, 1.72, 3.15);
      orbit.target.set(0.15, 0.92, -0.05);
      orbit.update();
      splatStage.setScene(atelierScene);
      splatStage.update(camera, canvas.clientWidth * renderer.getPixelRatio(), canvas.clientHeight * renderer.getPixelRatio(), true);
      stage.clearDynamics();
      stage.proxies.loadAtelierDefaultProxies(DEFAULT_ATELIER_LAYOUT);
      stage.proxies.setDebugMode(debugMode);
      stage.populateInitialShowcase();
      syncPaneToolbar();
      updateStatus();
    };

    const applySr22GlassPreset = (preset: Sr22GlassPresetKey | 'all') => {
      if (!stage) return [];
      const keys: Sr22GlassPresetKey[] =
        preset === 'all' ? ['right-door', 'left-door', 'windscreen'] : [preset];
      const added: string[] = [];
      for (const k of keys) {
        const entry = createSr22GlassPane(k);
        stage.proxies.addManualPane(entry, true);
        added.push(entry.id);
      }
      syncPaneToolbar();
      updateStatus();
      return added;
    };

    const importCollidersDoc = (doc: unknown) => {
      if (!stage) return { ok: false as const, errors: ['stage not ready'] };
      const res = stage.proxies.importColliderDocument(doc, true);
      if (res.ok) {
        stage.proxies.setDebugMode(debugMode);
        syncPaneToolbar();
        statusEl.textContent = `Imported ${res.colliderCount} colliders (${res.manualPaneCount} glass panes)`;
      } else {
        statusEl.textContent = `Collider import invalid: ${res.errors[0]}`;
      }
      return res;
    };

    const loadUserSplat = async (file: File) => {
      if (!stage || !splatStage || !orbit || !renderer) return;
      try {
        statusEl.textContent = `Parsing ${file.name}…`;
        const buf = await file.arrayBuffer();
        const parsed = parseSplatFile(buf, file.name, { normalize: true, flipY: true });
        activeDemo = 'custom';
        customScene = parsed;
        activeSceneName = file.name.replace(/\.(ply|splat)$/i, '');
        activeSceneFile = file.name;
        activeSplatCount = parsed.count;
        setActiveButtons('[data-scene]', 'data-scene', '');
        camera.position.set(2.4, 1.5, 2.4);
        orbit.target.set(0, 0.65, 0);
        orbit.update();
        splatStage.setScene(parsed);
        splatStage.update(camera, canvas.clientWidth * renderer.getPixelRatio(), canvas.clientHeight * renderer.getPixelRatio(), true);
        stage.clearDynamics();
        stage.proxies.loadAutoFittedSplatProxies(parsed, sealRadiusMeters);
        debugMode = 'wireframe';
        stage.proxies.setDebugMode(debugMode);
        setActiveButtons('[data-shell]', 'data-shell', debugMode);
        stage.dropSilkSheet([0, 1.55, 0], 1.2, 1.2);
        syncPaneToolbar();
        updateStatus();
      } catch (err) {
        statusEl.textContent = `Load error: ${err instanceof Error ? err.message : String(err)}`;
      }
    };

    if (activeDemo === 'sr22') {
      applySr22();
    } else {
      applyAtelier();
    }

    // Pointer grabbing for live NeDO silk/linen/paper
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const setRay = (ev: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      ndc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndc, camera);
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0 || !stage || !orbit) return;
      setRay(ev);
      if (pickingPane) {
        const hit = stage.proxies.raycastProxySurface(raycaster);
        if (!hit) {
          statusEl.textContent = 'Click directly on the solid shell / window frame to place a corner';
          return;
        }
        const pt: Vec3 = [hit.point.x, hit.point.y, hit.point.z];
        pickedPoints.push(pt);
        if (pickMarkersGroup && pickMarkerGeom && pickMarkerMat) {
          const marker = new THREE.Mesh(pickMarkerGeom, pickMarkerMat);
          marker.position.copy(hit.point);
          marker.renderOrder = 40;
          pickMarkersGroup.add(marker);
        }
        if (pickedPoints.length === 3) {
          try {
            const paneId = `pane-manual-${manualPaneCounter++}`;
            const entry = buildOrientedPaneFromPoints(pickedPoints[0], pickedPoints[1], pickedPoints[2], {
              id: paneId,
              label: `Glass Pane #${manualPaneCounter - 1}`
            });
            stage.proxies.addManualPane(entry, true);
            setPickingMode(false);
            statusEl.textContent = `Added ${entry.label} (Undo or Reset Panes to revert)`;
          } catch (err) {
            clearPickMarkers();
            syncPaneToolbar();
            statusEl.textContent = `Pane skipped: ${err instanceof Error ? err.message : String(err)}`;
          }
        } else {
          syncPaneToolbar();
          statusEl.textContent = `Picked corner ${pickedPoints.length}/3 — click next frame corner`;
        }
        return;
      }

      if (stage.tryStartGrab(raycaster, camera)) {
        orbit.enabled = false;
        canvas.setPointerCapture(ev.pointerId);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && pickingPane) {
        setPickingMode(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    removeKeyDown = () => window.removeEventListener('keydown', onKeyDown);
    const onPointerMove = (ev: PointerEvent) => {
      if (!stage || !stage.isGrabbing()) return;
      setRay(ev);
      stage.updateGrab(raycaster);
    };
    const onPointerUp = (ev: PointerEvent) => {
      if (!stage || !orbit) return;
      if (stage.isGrabbing()) {
        stage.releaseGrab();
        orbit.enabled = true;
        if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId);
      }
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);

    // UI button wiring
    shell.addEventListener('click', (ev) => {
      const target = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!target || !stage) return;

      const sceneKey = target.dataset.scene;
      if (sceneKey === 'sr22') {
        applySr22();
        return;
      }
      if (sceneKey === 'atelier') {
        applyAtelier();
        return;
      }

      const shellMode = target.dataset.shell as ProxyDebugMode | undefined;
      if (shellMode) {
        debugMode = shellMode;
        stage.proxies.setDebugMode(shellMode);
        setActiveButtons('[data-shell]', 'data-shell', shellMode);
        return;
      }

      if (target === trayBtn) {
        const trayFile = host?.getTrayFiles().find((f) => /\.(ply|splat)$/i.test(f.name));
        if (trayFile) void loadUserSplat(trayFile);
        return;
      }

      switch (target.dataset.action) {
        case 'silk':
          if (activeDemo === 'sr22') stage.dropSilkSheet([-0.15, 1.42, 0.56], 1.32, 1.32);
          else stage.dropSilkSheet();
          break;
        case 'linen':
          if (activeDemo === 'sr22') stage.dropLinenDrape([1.15, 0.92, 0.46]);
          else stage.dropLinenDrape();
          break;
        case 'paper':
          if (activeDemo === 'sr22') stage.tossPaperSheet([-1.1, 1.32, 0.35], [0.25, -0.06, 0.18]);
          else stage.tossPaperSheet();
          break;
        case 'reset':
          if (activeDemo === 'sr22') applySr22();
          else if (activeDemo === 'atelier') applyAtelier();
          else {
            stage.clearDynamics();
            stage.dropSilkSheet([0, 1.55, 0], 1.2, 1.2);
          }
          break;
        case 'pause': {
          const next = !stage.isPaused();
          stage.setPaused(next);
          pauseBtn.textContent = next ? 'Resume' : 'Pause';
          pauseBtn.classList.toggle('active', next);
          break;
        }
        case 'patch-3pt':
          setPickingMode(!pickingPane);
          break;
        case 'sr22-glass':
          if (stage.proxies.getManualPanes().length > 0) {
            stage.proxies.resetManualPanes();
            syncPaneToolbar();
            updateStatus();
          } else {
            applySr22GlassPreset('all');
            statusEl.textContent = 'Patched SR-22 door windows & windscreen (open doorways remain passable)';
          }
          break;
        case 'undo-collider':
          if (stage.proxies.undoLastEdit()) {
            syncPaneToolbar();
            updateStatus();
          }
          break;
        case 'reset-panes':
          stage.proxies.resetManualPanes();
          syncPaneToolbar();
          updateStatus();
          break;
        case 'export-colliders':
          exportColliders(true);
          break;
        case 'record':
          toggleRecording();
          break;
      }
    });

    importCollidersInput.addEventListener('change', () => {
      const f = importCollidersInput.files?.[0];
      if (f) {
        void f
          .text()
          .then((txt) => importCollidersDoc(JSON.parse(txt)))
          .catch((err) => {
            statusEl.textContent = `Import error: ${err instanceof Error ? err.message : String(err)}`;
          });
      }
      importCollidersInput.value = '';
    });

    openInput.addEventListener('change', () => {
      const f = openInput.files?.[0];
      if (f) {
        host?.addTrayFile(f);
        refreshTrayButton();
        void loadUserSplat(f);
      }
      openInput.value = '';
    });

    const applySealRadius = (meters: number) => {
      if (!stage) return;
      sealRadiusMeters = Math.max(0, Math.min(0.24, Number.isFinite(meters) ? meters : 0));
      sealInput.value = String(sealRadiusMeters);
      if (activeDemo === 'sr22' && sr22Scene) {
        stage.proxies.loadSr22Proxies(sr22Scene, sealRadiusMeters);
      } else if (activeDemo === 'custom' && customScene) {
        stage.proxies.loadAutoFittedSplatProxies(customScene, sealRadiusMeters);
      }
      stage.proxies.setDebugMode(debugMode);
      stage.world.wakeAll();
      syncPaneToolbar();
      updateStatus();
    };

    windInput.addEventListener('input', () => {
      stage?.setWindStrength(Number(windInput.value));
    });

    sealInput.addEventListener('change', () => {
      applySealRadius(Number(sealInput.value));
    });

    // Register WebMCP/agent command bridge
    if (host) {
      unregisterCommands = host.registerToolCommands(
        'play',
        createCommandRegistry('play', [
          {
            name: 'getState',
            title: 'Get Play State',
            description: 'Return active scene, splat count, shell overlay mode, manual glass panes, and NeDO stats.',
            readOnly: true,
            inputSchema: { type: 'object', properties: {} },
            run: () => ({
              scene: activeSceneName,
              activeDemo,
              splatCount: activeSplatCount,
              debugMode,
              sealRadiusMeters,
              pickingPane,
              canUndo: stage?.proxies.canUndo() ?? false,
              manualPanes: stage?.proxies.getManualPanes().map((p) => p.placement.id) ?? [],
              safariShimActive: stage?.safariShimActive ?? false,
              weightsSource: stage?.weightsSource ?? null,
              stats: stage?.getStats() ?? null
            })
          },
          {
            name: 'setDebugMode',
            title: 'Set Solid Shell Overlay',
            description: 'Toggle collider shell debug overlay (hidden, wireframe, solid).',
            inputSchema: {
              type: 'object',
              properties: { mode: { type: 'string', enum: ['hidden', 'wireframe', 'solid'] } }
            },
            run: (args) => {
              const m = (args?.mode as ProxyDebugMode) ?? 'wireframe';
              debugMode = m;
              stage?.proxies.setDebugMode(m);
              setActiveButtons('[data-shell]', 'data-shell', m);
              return { ok: true, mode: m };
            }
          },
          {
            name: 'setSealRadius',
            title: 'Set Auto-Seal Closing Radius',
            description: 'Rebuild the active splat BVH hull with 3D morphological closing radius in meters (0..0.24).',
            inputSchema: {
              type: 'object',
              properties: { meters: { type: 'number', minimum: 0, maximum: 0.24 } },
              required: ['meters']
            },
            run: (args) => {
              applySealRadius(Number(args?.meters ?? 0));
              return { ok: true, sealRadiusMeters };
            }
          },
          {
            name: 'patchGlassPane',
            title: 'Patch Glass Pane Collider',
            description:
              'Insert a reversible manual glass pane collider either from an SR-22 preset ("right-door", "left-door", "windscreen", "all") or 3 world points { p0, p1, p2 }.',
            inputSchema: {
              type: 'object',
              properties: {
                preset: { type: 'string', enum: ['right-door', 'left-door', 'windscreen', 'all'] },
                p0: { type: 'array', items: { type: 'number' } },
                p1: { type: 'array', items: { type: 'number' } },
                p2: { type: 'array', items: { type: 'number' } },
                id: { type: 'string' },
                label: { type: 'string' },
                thickness: { type: 'number' }
              }
            },
            run: (args) => {
              if (!stage) return { ok: false, error: 'stage not initialized' };
              const preset = args?.preset as Sr22GlassPresetKey | 'all' | undefined;
              if (preset) {
                const added = applySr22GlassPreset(preset);
                return { ok: true, added, manualPaneCount: stage.proxies.getManualPanes().length };
              }
              const p0 = args?.p0 as Vec3 | undefined;
              const p1 = args?.p1 as Vec3 | undefined;
              const p2 = args?.p2 as Vec3 | undefined;
              if (!p0 || !p1 || !p2) {
                return { ok: false, error: 'Provide either preset or { p0, p1, p2 }' };
              }
              const paneId = (args?.id as string | undefined) ?? `pane-manual-${manualPaneCounter++}`;
              const entry = buildOrientedPaneFromPoints(p0, p1, p2, {
                id: paneId,
                label: (args?.label as string | undefined) ?? `Glass Pane (${paneId})`,
                thickness: typeof args?.thickness === 'number' ? args.thickness : undefined
              });
              stage.proxies.addManualPane(entry, true);
              syncPaneToolbar();
              updateStatus();
              return { ok: true, id: entry.id, manualPaneCount: stage.proxies.getManualPanes().length };
            }
          },
          {
            name: 'removeCollider',
            title: 'Remove Collider',
            description: 'Remove an unlocked collider (such as a manual glass pane) with Undo support.',
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'string' } },
              required: ['id']
            },
            run: (args) => {
              if (!stage) return { ok: false };
              const removed = stage.proxies.removeProxyWithUndo(String(args?.id ?? ''));
              syncPaneToolbar();
              updateStatus();
              return { ok: removed, manualPaneCount: stage.proxies.getManualPanes().length };
            }
          },
          {
            name: 'undoColliderEdit',
            title: 'Undo Collider Edit',
            description: 'Revert the previous manual pane or collider import/removal.',
            inputSchema: { type: 'object', properties: {} },
            run: () => {
              if (!stage) return { ok: false };
              const undone = stage.proxies.undoLastEdit();
              syncPaneToolbar();
              updateStatus();
              return { ok: undone, canUndo: stage.proxies.canUndo(), manualPaneCount: stage.proxies.getManualPanes().length };
            }
          },
          {
            name: 'resetManualPanes',
            title: 'Reset Manual Glass Panes',
            description: 'Remove all manual glass pane patches (reversible via undoColliderEdit).',
            inputSchema: { type: 'object', properties: {} },
            run: () => {
              if (!stage) return { ok: false, removed: 0 };
              const removed = stage.proxies.resetManualPanes();
              syncPaneToolbar();
              updateStatus();
              return { ok: true, removed, canUndo: stage.proxies.canUndo() };
            }
          },
          {
            name: 'exportColliders',
            title: 'Export colliders.json',
            description: 'Serialize active solid shell and manual glass panes to colliders.json v1 and push to File Tray.',
            inputSchema: { type: 'object', properties: {} },
            run: () => {
              const doc = exportColliders(false);
              return { ok: Boolean(doc), colliders: doc?.colliders.length ?? 0, document: doc };
            }
          },
          {
            name: 'importColliders',
            title: 'Import colliders.json',
            description: 'Load a colliders.json v1 document (backward-compatible) into the active stage.',
            inputSchema: {
              type: 'object',
              properties: { document: { type: 'object' } },
              required: ['document']
            },
            run: (args) => importCollidersDoc(args?.document)
          },
          {
            name: 'spawnDynamic',
            title: 'Spawn Dynamic Cloth or Paper',
            description: 'Spawn a silk, linen, or paper sheet at optional center/velocity coordinates.',
            inputSchema: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['silk', 'linen', 'paper'] },
                center: { type: 'array', items: { type: 'number' } },
                velocity: { type: 'array', items: { type: 'number' } },
                width: { type: 'number' },
                height: { type: 'number' }
              }
            },
            run: (args) => {
              if (!stage) return { ok: false };
              const kind = (args?.kind as 'silk' | 'linen' | 'paper') ?? 'silk';
              const center = args?.center as [number, number, number] | undefined;
              const velocity = args?.velocity as [number, number, number] | undefined;
              const elem =
                kind === 'paper'
                  ? stage.tossPaperSheet(center, velocity)
                  : kind === 'linen'
                    ? stage.dropLinenDrape(center)
                    : stage.dropSilkSheet(
                        center,
                        typeof args?.width === 'number' ? args.width : 1.05,
                        typeof args?.height === 'number' ? args.height : 1.05
                      );
              return { ok: true, id: elem.id, bodyId: elem.body.id };
            }
          },
          {
            name: 'clearDynamics',
            title: 'Clear Dynamic Bodies',
            description: 'Remove all active cloth and paper bodies from the simulation.',
            inputSchema: { type: 'object', properties: {} },
            run: () => {
              stage?.clearDynamics();
              updateStatus();
              return { ok: true };
            }
          },
          {
            name: 'readTelemetry',
            title: 'Read Body Telemetry',
            description: 'Read live GPU-reduced telemetry (COM, AABB, contact counts) for active NeDO bodies.',
            readOnly: true,
            inputSchema: { type: 'object', properties: {} },
            run: async () => {
              if (!stage) return { bodies: [], diagnostics: null };
              const [bodies, diagnostics] = await Promise.all([
                stage.world.readTelemetry(),
                stage.world.readDiagnostics()
              ]);
              return {
                bodies,
                diagnostics: {
                  stepCount: diagnostics.stepCount,
                  nanDetected: diagnostics.nanDetected,
                  maxSpeed: diagnostics.maxSpeed
                }
              };
            }
          }
        ])
      );
    }

    resizeObserver = new ResizeObserver(() => {
      if (!renderer || disposed) return;
      const w = Math.max(320, shell.clientWidth);
      const h = Math.max(320, shell.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    });
    resizeObserver.observe(shell);

    let lastTime = performance.now();
    let frameCount = 0;
    let fpsClock = lastTime;

    const animate = (now: number) => {
      if (disposed || !renderer || !stage || !splatStage || !orbit) return;
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      orbit.update();
      stage.stepFrame(dt);
      splatStage.update(
        camera,
        canvas.clientWidth * renderer.getPixelRatio(),
        canvas.clientHeight * renderer.getPixelRatio(),
        false
      );
      renderer.render(scene, camera);

      frameCount++;
      if (now - fpsClock >= 600) {
        const fps = Math.round((frameCount * 1000) / (now - fpsClock));
        frameCount = 0;
        fpsClock = now;
        updateStatus(`${fps} fps`);
      }
    };
    rafId = requestAnimationFrame(animate);
  };

  void boot().catch((err) => {
    if (!disposed) {
      statusEl.textContent = `WebGPU init failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  return () => {
    disposed = true;
    cancelAnimationFrame(rafId);
    if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
    resizeObserver?.disconnect();
    removeKeyDown?.();
    unregisterCommands?.();
    pickMarkerGeom?.dispose();
    pickMarkerMat?.dispose();
    orbit?.dispose();
    stage?.dispose();
    splatStage?.dispose();
    renderer?.dispose();
    container.innerHTML = '';
  };
}
