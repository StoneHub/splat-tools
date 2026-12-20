import * as THREE from 'three';
import {
  validateColliderDocument,
  type ColliderDocumentV1,
  type Vec3
} from '@splat-tools/contracts';
import { DEFAULT_GAP_FILL_RADIUS_METERS } from '@splat-tools/io';
import {
  createCancelledController,
  type PlayModeController,
  type PlayModeHost
} from '../runtime/modeTypes';
import { DEFAULT_ATELIER_LAYOUT, type GaussianSplatScene } from '../splat/types';
import { generateAtelierSplatStage } from '../splat/proceduralStage';
import { parseDotSplat, parseSplatFile } from '../splat/loaders';
import { WebGPUSplatMesh } from '../splat/WebGPUSplatMesh';
import { NedoDynamicStage } from '../stage/NedoDynamicStage';
import type { ProxyDebugMode } from '../stage/ProxyColliderSystem';
import {
  buildOrientedPaneFromPoints,
  createSr22GlassPane,
  type Sr22GlassPresetKey
} from '../stage/manualPanes';

let cachedSr22Scene: GaussianSplatScene | null | undefined;
let cachedAtelierScene: GaussianSplatScene | null = null;

/**
 * Deterministically decimates a splat scene to at most `maxCount` splats by visual weight
 * (`opacity * max(scale)`), keeping mobile WebGPU and WebGL2 fill-rate / CPU sorting fast
 * without altering the full-resolution scene used for collision hull extraction.
 */
export function decimateSplatScene(
  scene: GaussianSplatScene,
  maxCount: number
): GaussianSplatScene {
  if (scene.count <= maxCount || maxCount <= 0) return scene;
  const n = scene.count;
  const indices = new Uint32Array(n);
  const weights = new Float32Array(n);
  const { scales, opacities } = scene;
  for (let i = 0; i < n; i++) {
    indices[i] = i;
    const i3 = i * 3;
    const maxS = Math.max(scales[i3], scales[i3 + 1], scales[i3 + 2]);
    weights[i] = opacities[i] * Math.min(maxS, 0.4);
  }
  indices.sort((a, b) => weights[b] - weights[a]);

  const positions = new Float32Array(maxCount * 3);
  const outScales = new Float32Array(maxCount * 3);
  const rotations = new Float32Array(maxCount * 4);
  const colors = new Float32Array(maxCount * 3);
  const outOpacities = new Float32Array(maxCount);

  for (let k = 0; k < maxCount; k++) {
    const src = indices[k];
    const d3 = k * 3;
    const s3 = src * 3;
    const d4 = k * 4;
    const s4 = src * 4;
    positions[d3] = scene.positions[s3];
    positions[d3 + 1] = scene.positions[s3 + 1];
    positions[d3 + 2] = scene.positions[s3 + 2];
    outScales[d3] = scales[s3];
    outScales[d3 + 1] = scales[s3 + 1];
    outScales[d3 + 2] = scales[s3 + 2];
    rotations[d4] = scene.rotations[s4];
    rotations[d4 + 1] = scene.rotations[s4 + 1];
    rotations[d4 + 2] = scene.rotations[s4 + 2];
    rotations[d4 + 3] = scene.rotations[s4 + 3];
    colors[d3] = scene.colors[s3];
    colors[d3 + 1] = scene.colors[s3 + 1];
    colors[d3 + 2] = scene.colors[s3 + 2];
    outOpacities[k] = opacities[src];
  }

  return {
    name: scene.name,
    sourceFormat: scene.sourceFormat,
    count: maxCount,
    positions,
    scales: outScales,
    rotations,
    colors,
    opacities: outOpacities,
    bounds: scene.bounds
  };
}

async function getSr22Scene(): Promise<GaussianSplatScene | null> {
  if (cachedSr22Scene !== undefined) return cachedSr22Scene;
  try {
    const res = await fetch('/demos/sr-22.splat', { credentials: 'same-origin' });
    if (res.ok) {
      const buf = await res.arrayBuffer();
      cachedSr22Scene = parseDotSplat(buf, 'Cirrus SR-22 · Flying Changes Farm', {
        normalize: false
      });
      return cachedSr22Scene;
    }
  } catch {
    // Fall back to procedural Atelier scene when demo asset is unavailable
  }
  cachedSr22Scene = null;
  return null;
}

function getAtelierScene(): GaussianSplatScene {
  if (!cachedAtelierScene) {
    cachedAtelierScene = generateAtelierSplatStage(DEFAULT_ATELIER_LAYOUT, 28000);
  }
  return cachedAtelierScene;
}

export async function createStageMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, hudContainer } = host;
  const { scene, camera, orbit, renderer, canvas } = runtime;

  host.setStatus('Loading Cirrus SR-22…');
  const sr22Scene = await getSr22Scene();
  if (host.isCancelled()) {
    return createCancelledController('stage', 'Stage');
  }

  const maxDisplaySplats =
    runtime.backendKind === 'webgl2'
      ? 36000
      : runtime.gpuProfile === 'mobile'
        ? 60000
        : Infinity;
  const maxSplatRadiusPx =
    runtime.backendKind === 'webgl2'
      ? 150
      : runtime.gpuProfile === 'mobile'
        ? 180
        : 420;
  const toDisplayScene = (s: GaussianSplatScene): GaussianSplatScene =>
    decimateSplatScene(s, maxDisplaySplats);

  const initialScene = sr22Scene ?? getAtelierScene();
  const initialDisplayScene = toDisplayScene(initialScene);
  let activeDemo: 'sr22' | 'atelier' | 'custom' = sr22Scene ? 'sr22' : 'atelier';
  let activeSceneName = sr22Scene ? 'Cirrus SR-22' : 'Atelier Room';
  let activeSceneFile = sr22Scene ? 'sr-22.splat' : 'atelier-procedural.splat';
  let activeSplatCount = initialDisplayScene.count;
  let customScene: GaussianSplatScene | null = null;
  let sealRadiusMeters = DEFAULT_GAP_FILL_RADIUS_METERS;
  let debugMode: ProxyDebugMode = 'hidden';
  let pickingPane = false;
  let pickedPoints: Vec3[] = [];
  let manualPaneCounter = 1;
  /** Next free hand-placed pane number, skipping ids already taken by an imported set. */
  const nextManualPaneNumber = (): number => {
    while (stage.proxies.getProxy(`pane-manual-${manualPaneCounter}`)) manualPaneCounter++;
    return manualPaneCounter++;
  };
  let disposed = false;

  const splatStage = new WebGPUSplatMesh(initialDisplayScene, {
    splatScale: 1.0,
    opacityScale: 1.0,
    depthBias: 0.00018,
    renderOrder: 20,
    maxRadiusPx: maxSplatRadiusPx
  });
  splatStage.onSort = (sortMs, uploadBytes, thread) => {
    runtime.perf.add(thread === 'worker' ? 'sortWorker' : 'sort', sortMs);
    runtime.perf.count('sorts');
    runtime.perf.count('sortUploadBytes', uploadBytes);
  };

  host.setStatus('Building NeDO stage physics…');
  let stage: NedoDynamicStage;
  try {
    stage = await NedoDynamicStage.create(renderer, DEFAULT_ATELIER_LAYOUT, {
      safariShimActive: runtime.safariShimActive,
      weightsAsset: runtime.weightsAsset,
      gpuProfile: runtime.gpuProfile
    });
  } catch (err) {
    splatStage.dispose();
    throw err;
  }
  if (host.isCancelled()) {
    stage.dispose();
    splatStage.dispose();
    return createCancelledController('stage', 'Stage');
  }

  const pickMarkersGroup = new THREE.Group();
  pickMarkersGroup.name = 'ManualPanePickMarkers';
  const pickMarkerGeom = new THREE.SphereGeometry(0.022, 12, 10);
  const pickMarkerMat = new THREE.MeshBasicMaterial({ color: 0x22d3ee, depthTest: false });

  scene.add(splatStage.mesh);
  scene.add(stage.dynamicsGroup);
  scene.add(stage.proxies.group);
  scene.add(pickMarkersGroup);

  hudContainer.innerHTML = `
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn" data-scene="sr22">SR-22</button>
      <button type="button" class="play-btn" data-scene="atelier">Atelier</button>
    </div>
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn primary" data-action="silk">Drop Silk</button>
      <button type="button" class="play-btn" data-action="linen">Drop Linen</button>
      <button type="button" class="play-btn" data-action="paper">Toss Paper</button>
      <button type="button" class="play-btn" data-action="reset">Reset</button>
      <button type="button" class="play-btn" data-action="pause">Pause</button>
      <label class="ui-inline play-label">Wind<input type="range" min="0" max="1" step="0.05" value="0.35" data-wind /></label>
    </div>
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn active" data-shell="hidden">Shell Off</button>
      <button type="button" class="play-btn" data-shell="wireframe">Shell Wire</button>
      <button type="button" class="play-btn" data-shell="solid">Shell Solid</button>
      <label class="ui-inline play-label" title="Closes openings in the collision shell, such as windows. Higher fills larger gaps; lowest leaves the scan as captured.">Fill Gaps<input type="range" min="0" max="0.18" step="0.06" value="${DEFAULT_GAP_FILL_RADIUS_METERS}" data-seal-radius /></label>
      <button type="button" class="play-btn" data-action="patch-3pt">Patch 3-Pt</button>
      <button type="button" class="play-btn" data-action="sr22-glass">SR-22 Glass</button>
      <button type="button" class="play-btn" data-action="undo-collider" disabled>Undo</button>
      <button type="button" class="play-btn" data-action="reset-panes" disabled>Reset Panes</button>
      <button type="button" class="play-btn tray-io" data-action="tray-colliders" hidden>Tray Colliders</button>
      <label class="btn play-btn">Import JSON<input type="file" accept=".json" data-import-colliders hidden /></label>
      <button type="button" class="play-btn primary tray-io" data-action="export-colliders" title="Save colliders.json to the File Tray and download">Export JSON</button>
    </div>
  `;

  const importCollidersInput = hudContainer.querySelector<HTMLInputElement>('[data-import-colliders]')!;
  const windInput = hudContainer.querySelector<HTMLInputElement>('[data-wind]')!;
  const sealInput = hudContainer.querySelector<HTMLInputElement>('[data-seal-radius]')!;
  const pauseBtn = hudContainer.querySelector<HTMLButtonElement>('[data-action="pause"]')!;
  const patch3PtBtn = hudContainer.querySelector<HTMLButtonElement>('[data-action="patch-3pt"]')!;
  const sr22GlassBtn = hudContainer.querySelector<HTMLButtonElement>('[data-action="sr22-glass"]')!;
  const undoBtn = hudContainer.querySelector<HTMLButtonElement>('[data-action="undo-collider"]')!;
  const resetPanesBtn = hudContainer.querySelector<HTMLButtonElement>('[data-action="reset-panes"]')!;
  const trayCollidersBtn = hudContainer.querySelector<HTMLButtonElement>('[data-action="tray-colliders"]')!;

  const findTrayCollidersFile = (): File | undefined => {
    // The Tray lists newest first; a Flight path is JSON too but is never a collider set.
    const files = host.getTrayFiles();
    return (
      files.find((f) => /\.colliders\.json$/i.test(f.name)) ??
      files.find((f) => /\.json$/i.test(f.name) && !/\.flight\.json$/i.test(f.name))
    );
  };

  const syncTrayCollidersButton = () => {
    const file = findTrayCollidersFile();
    trayCollidersBtn.hidden = !file;
    trayCollidersBtn.title = file ? `Import ${file.name} from File Tray` : '';
  };

  const setActiveButtons = (selector: string, matchAttr: string, value: string) => {
    hudContainer.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute(matchAttr) === value);
    });
  };

  const getStatusParts = (): string[] => {
    const s = stage.getStats();
    const backendLabel =
      runtime.backendKind === 'webgl2'
        ? runtime.fallbackReason
          ? `WEBGL2 CPU (${runtime.fallbackReason})`
          : 'WEBGL2 CPU'
        : `${s.backend.toUpperCase()} ${s.precision}`;
    return [
      'Stage',
      activeSceneName,
      `${(activeSplatCount / 1000).toFixed(0)}k splats`,
      `${s.colliderCount} colliders${s.manualPaneCount > 0 ? ` (${s.manualPaneCount} glass)` : ''}`,
      `${s.bodyCount} bodies`,
      backendLabel
    ];
  };

  const refreshStatus = () => {
    if (!disposed) host.setStatus(getStatusParts().join(' · '));
  };

  const syncPaneToolbar = () => {
    const paneCount = stage.proxies.getManualPanes().filter(m=>m.placement.id.startsWith('pane-sr22-')).length;
    const canUndo = stage.proxies.canUndo();
    undoBtn.disabled = !canUndo;
    resetPanesBtn.disabled = stage.proxies.getManualPanes().length === 0;
    sr22GlassBtn.hidden = activeDemo !== 'sr22';
    sr22GlassBtn.classList.toggle('glass', paneCount > 0 && activeDemo === 'sr22');
    sr22GlassBtn.textContent = paneCount > 0 ? `SR-22 Glass (${paneCount})` : 'SR-22 Glass';
    patch3PtBtn.classList.toggle('active', pickingPane);
    patch3PtBtn.textContent = pickingPane ? `Pick ${pickedPoints.length}/3 (Esc)` : 'Patch 3-Pt';
    canvas.classList.toggle('picking', pickingPane);
    syncTrayCollidersButton();
  };

  const clearPickMarkers = () => {
    pickedPoints = [];
    while (pickMarkersGroup.children.length > 0) {
      pickMarkersGroup.remove(pickMarkersGroup.children[0]);
    }
  };

  let pickStart: PointerEvent | undefined;
  const setPickingMode = (enabled: boolean) => {
    pickingPane = enabled;
    pickStart = undefined;
    clearPickMarkers();
    if (enabled && debugMode === 'hidden') {
      debugMode = 'wireframe';
      stage.proxies.setDebugMode(debugMode);
      setActiveButtons('[data-shell]', 'data-shell', debugMode);
    }
    syncPaneToolbar();
    if (enabled) {
      host.setStatus('3-Point Glass Patch: click 3 window-frame corners (Esc to cancel)');
    } else {
      refreshStatus();
    }
  };

  const exportColliders = (download = true): ColliderDocumentV1 | null => {
    const slug =
      activeSceneName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'scene';
    const doc = stage.proxies.exportColliderDocument(slug, activeSceneFile);
    const check = validateColliderDocument(doc);
    if (!check.ok) {
      host.setStatus(`Collider export invalid: ${check.errors[0]}`);
      return null;
    }
    const json = JSON.stringify(doc, null, 2);
    const filename = `${slug}.colliders.json`;
    const file = new File([json], filename, { type: 'application/json' });
    host.addTrayFile(file);

    if (download) {
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    host.setStatus(`Exported ${filename} (${(json.length / 1024).toFixed(1)} KB) → File Tray`);
    return doc;
  };

  const applySr22 = () => {
    if (!sr22Scene) return;
    const displayScene = toDisplayScene(sr22Scene);
    setPickingMode(false);
    activeDemo = 'sr22';
    activeSceneName = 'Cirrus SR-22';
    activeSceneFile = 'sr-22.splat';
    activeSplatCount = displayScene.count;
    setActiveButtons('[data-scene]', 'data-scene', 'sr22');
    runtime.configureCamera([3.45, 1.72, 2.65], [-0.12, 0.56, 0.38], {
      fov: 45,
      near: 0.05,
      far: 60,
      minDistance: 0.7,
      maxDistance: 14,
      maxPolarAngle: Math.PI * 0.495,
      dampingFactor: 0.06
    });
    splatStage.setScene(displayScene);
    splatStage.update(camera, runtime.viewportWidth, runtime.viewportHeight, true);
    stage.clearDynamics();
    stage.proxies.loadSr22Proxies(sr22Scene, sealRadiusMeters);
    stage.proxies.setDebugMode(debugMode);
    stage.populateSr22Showcase();
    syncPaneToolbar();
    refreshStatus();
  };

  const applyAtelier = () => {
    const atelierScene = getAtelierScene();
    const displayScene = toDisplayScene(atelierScene);
    setPickingMode(false);
    activeDemo = 'atelier';
    activeSceneName = 'Atelier Room';
    activeSceneFile = 'atelier-procedural.splat';
    activeSplatCount = displayScene.count;
    setActiveButtons('[data-scene]', 'data-scene', 'atelier');
    runtime.configureCamera([-0.65, 1.72, 3.15], [0.15, 0.92, -0.05], {
      fov: 45,
      near: 0.05,
      far: 60,
      minDistance: 0.7,
      maxDistance: 14,
      maxPolarAngle: Math.PI * 0.495,
      dampingFactor: 0.06
    });
    splatStage.setScene(displayScene);
    splatStage.update(camera, runtime.viewportWidth, runtime.viewportHeight, true);
    stage.clearDynamics();
    stage.proxies.loadAtelierDefaultProxies(DEFAULT_ATELIER_LAYOUT);
    stage.proxies.setDebugMode(debugMode);
    stage.populateInitialShowcase();
    syncPaneToolbar();
    refreshStatus();
  };

  const applySr22GlassPreset = (preset: Sr22GlassPresetKey | 'all') => {
    const keys: Sr22GlassPresetKey[] =
      preset === 'all' ? ['right-door', 'left-door', 'windscreen'] : [preset];
    const added: string[] = [];
    for (const k of keys) {
      const entry = createSr22GlassPane(k);
      stage.proxies.addManualPane(entry, added.length === 0);
      added.push(entry.id);
    }
    syncPaneToolbar();
    refreshStatus();
    return added;
  };

  const importCollidersDoc = (doc: unknown) => {
    const res = stage.proxies.importColliderDocument(doc, true);
    if (res.ok) {
      stage.proxies.setDebugMode(debugMode);
      syncPaneToolbar();
      host.setStatus(`Imported ${res.colliderCount} colliders (${res.manualPaneCount} glass panes)`);
    } else {
      host.setStatus(`Collider import invalid: ${res.errors[0]}`);
    }
    return res;
  };

  const applySealRadius = (meters: number) => {
    sealRadiusMeters = Math.max(0, Math.min(0.24, Number.isFinite(meters) ? meters : 0));
    sealInput.value = String(sealRadiusMeters);
    if (activeDemo === 'sr22' && sr22Scene) {
      stage.proxies.loadSr22Proxies(sr22Scene, sealRadiusMeters, true);
    } else if (activeDemo === 'custom' && customScene) {
      stage.proxies.loadAutoFittedSplatProxies(customScene, sealRadiusMeters, true);
    }
    stage.proxies.setDebugMode(debugMode);
    stage.world.wakeAll();
    syncPaneToolbar();
    refreshStatus();
  };

  const loadSplatFile = async (file: File): Promise<void> => {
    if (disposed) return;
    host.setStatus(`Parsing ${file.name}…`);
    const buf = await file.arrayBuffer();
    if (disposed) return;
    const parsed = parseSplatFile(buf, file.name, { normalize: true, flipY: true });
    const displayScene = toDisplayScene(parsed);
    setPickingMode(false);
    activeDemo = 'custom';
    customScene = parsed;
    activeSceneName = file.name.replace(/\.(ply|splat)$/i, '');
    activeSceneFile = file.name;
    activeSplatCount = displayScene.count;
    setActiveButtons('[data-scene]', 'data-scene', '');
    runtime.configureCamera([2.4, 1.5, 2.4], [0, 0.65, 0], {
      fov: 45,
      near: 0.05,
      far: 60,
      minDistance: 0.7,
      maxDistance: 14,
      maxPolarAngle: Math.PI * 0.495,
      dampingFactor: 0.06
    });
    splatStage.setScene(displayScene);
    splatStage.update(camera, runtime.viewportWidth, runtime.viewportHeight, true);
    stage.clearDynamics();
    stage.proxies.loadAutoFittedSplatProxies(parsed, sealRadiusMeters);
    debugMode = 'wireframe';
    stage.proxies.setDebugMode(debugMode);
    setActiveButtons('[data-shell]', 'data-shell', debugMode);
    stage.dropSilkSheet([0, 1.55, 0], 1.2, 1.2);
    syncPaneToolbar();
    refreshStatus();
  };

  const setPaused = (paused: boolean): boolean => {
    stage.setPaused(paused);
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    pauseBtn.classList.toggle('active', paused);
    return stage.isPaused();
  };

  if (activeDemo === 'sr22') {
    applySr22();
  } else {
    applyAtelier();
  }

  // Pointer grabbing & 3-point glass pane picking
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const setRay = (ev: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    ndc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
  };

  const pickCorner = (ev: PointerEvent) => {
    setRay(ev);
    if (pickingPane) {
      const hit = stage.proxies.raycastProxySurface(raycaster);
      if (!hit) {
        host.setStatus('Click directly on the solid shell / window frame to place a corner');
        return;
      }
      const pt: Vec3 = [hit.point.x, hit.point.y, hit.point.z];
      pickedPoints.push(pt);
      const marker = new THREE.Mesh(pickMarkerGeom, pickMarkerMat);
      marker.position.copy(hit.point);
      marker.renderOrder = 40;
      pickMarkersGroup.add(marker);

      if (pickedPoints.length === 3) {
        try {
          const paneNumber = nextManualPaneNumber();
          const entry = buildOrientedPaneFromPoints(pickedPoints[0], pickedPoints[1], pickedPoints[2], {
            id: `pane-manual-${paneNumber}`,
            label: `Glass Pane #${paneNumber}`
          });
          stage.proxies.addManualPane(entry, true);
          setPickingMode(false);
          host.setStatus(`Added ${entry.label} (Undo or Reset Panes to revert)`);
        } catch (err) {
          clearPickMarkers();
          syncPaneToolbar();
          host.setStatus(`Pane skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        syncPaneToolbar();
        host.setStatus(`Picked corner ${pickedPoints.length}/3 — click next frame corner`);
      }
      return;
    }

  };
  const onPointerDown = (ev: PointerEvent) => {
    if (disposed || ev.button !== 0) return;
    setRay(ev);
    if (pickingPane) {
      if (ev.isPrimary) pickStart = ev;
      return;
    }
    if (stage.tryStartGrab(raycaster, camera)) {
      orbit.enabled = false;
      canvas.setPointerCapture(ev.pointerId);
    }
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (disposed || !stage.isGrabbing()) return;
    setRay(ev);
    stage.updateGrab(raycaster);
  };

  const onPointerUp = (ev: PointerEvent) => {
    const start = pickStart;
    pickStart = undefined;
    // A corner is a primary-button click that stayed put; a drag is an orbit.
    if (
      !disposed &&
      pickingPane &&
      ev.type === 'pointerup' &&
      ev.button === 0 &&
      start?.pointerId === ev.pointerId &&
      Math.hypot(ev.clientX - start.clientX, ev.clientY - start.clientY) < 5
    ) {
      pickCorner(ev);
    }
    if (disposed) return;
    if (stage.isGrabbing()) {
      stage.releaseGrab();
      orbit.enabled = true;
      if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId);
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (disposed) return;
    if (ev.key === 'Escape' && pickingPane) {
      setPickingMode(false);
    }
  };

  const resetStage = () => {
    if (activeDemo === 'sr22') applySr22();
    else if (activeDemo === 'atelier') applyAtelier();
    else {
      stage.clearDynamics();
      stage.dropSilkSheet([0, 1.55, 0], 1.2, 1.2);
    }
  };

  const onHudClick = (ev: MouseEvent) => {
    if (disposed) return;
    const target = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!target) return;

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

    switch (target.dataset.action) {
      case 'silk':
        if (activeDemo === 'sr22') stage.dropSilkSheet([-0.15, 1.42, 0.56], 1.32, 1.32);
        else stage.dropSilkSheet();
        refreshStatus();
        break;
      case 'linen':
        if (activeDemo === 'sr22') stage.dropLinenDrape([1.15, 0.92, 0.46]);
        else stage.dropLinenDrape();
        refreshStatus();
        break;
      case 'paper':
        if (activeDemo === 'sr22') stage.tossPaperSheet([-1.1, 1.32, 0.35], [0.25, -0.06, 0.18]);
        else stage.tossPaperSheet();
        refreshStatus();
        break;
      case 'reset':
        resetStage();
        break;
      case 'pause':
        setPaused(!stage.isPaused());
        break;
      case 'patch-3pt':
        setPickingMode(!pickingPane);
        break;
      case 'sr22-glass':
        if (stage.proxies.getManualPanes().filter(m=>m.placement.id.startsWith('pane-sr22-')).length === 3) {
          stage.proxies.resetManualPanes(true);
          syncPaneToolbar();
          refreshStatus();
        } else {
          applySr22GlassPreset('all');
          host.setStatus('Patched SR-22 door windows & windscreen (open doorways remain passable)');
        }
        break;
      case 'undo-collider':
        if (stage.proxies.undoLastEdit()) {
          syncPaneToolbar();
          refreshStatus();
        }
        break;
      case 'reset-panes':
        stage.proxies.resetManualPanes();
        syncPaneToolbar();
        refreshStatus();
        break;
      case 'tray-colliders': {
        const file = findTrayCollidersFile();
        if (file) {
          void file
            .text()
            .then((txt) => {
              if (!disposed) importCollidersDoc(JSON.parse(txt));
            })
            .catch((err) => {
              if (disposed) return;
              host.setStatus(`Import error: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
        break;
      }
      case 'export-colliders':
        exportColliders(true);
        syncTrayCollidersButton();
        break;
    }
  };

  const onImportColliders = () => {
    const f = importCollidersInput.files?.[0];
    if (f) {
      void f
        .text()
        .then((txt) => {
          if (!disposed) importCollidersDoc(JSON.parse(txt));
        })
        .catch((err) => {
          if (disposed) return;
          host.setStatus(`Import error: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    importCollidersInput.value = '';
  };

  const onWindInput = () => {
    stage.setWindStrength(Number(windInput.value));
  };

  const onSealChange = () => {
    applySealRadius(Number(sealInput.value));
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('keydown', onKeyDown);
  hudContainer.addEventListener('click', onHudClick);
  importCollidersInput.addEventListener('change', onImportColliders);
  windInput.addEventListener('input', onWindInput);
  sealInput.addEventListener('change', onSealChange);

  return {
    modeId: 'stage',
    label: 'Stage',
    stepFrame(dt, viewportWidth, viewportHeight) {
      if (disposed) return;
      stage.stepFrame(dt);
      splatStage.update(camera, viewportWidth, viewportHeight, false);
    },
    loadSplatFile,
    getStatusParts,
    onTrayUpdated: syncTrayCollidersButton,
    getSceneSlug() {
      return (
        activeSceneName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'stage'
      );
    },
    getState() {
      return {
        scene: activeSceneName,
        activeDemo,
        splatCount: activeSplatCount,
        debugMode,
        sealRadiusMeters,
        pickingPane,
        paused: stage.isPaused(),
        canUndo: stage.proxies.canUndo(),
        manualPanes: stage.proxies.getManualPanes().map((p) => p.placement.id),
        stats: stage.getStats()
      };
    },
    setPaused,
    async readTelemetry() {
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
    },
    runCommand(name, args) {
      switch (name) {
        case 'selectScene': {
          const target = String(args?.scene ?? 'sr22');
          if (target === 'sr22') {
            if (!sr22Scene) return { ok: false, error: 'SR-22 demo splat unavailable' };
            applySr22();
            return { ok: true, scene: activeSceneName, activeDemo };
          }
          if (target === 'atelier') {
            applyAtelier();
            return { ok: true, scene: activeSceneName, activeDemo };
          }
          return { ok: false, error: `Unknown stage scene "${target}"` };
        }
        case 'setDebugMode': {
          const m = (args?.mode as ProxyDebugMode) ?? 'wireframe';
          debugMode = m;
          stage.proxies.setDebugMode(m);
          setActiveButtons('[data-shell]', 'data-shell', m);
          return { ok: true, mode: m };
        }
        case 'setSealRadius': {
          applySealRadius(Number(args?.meters ?? 0));
          return { ok: true, sealRadiusMeters };
        }
        case 'patchGlassPane': {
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
          const paneId = (args?.id as string | undefined) ?? `pane-manual-${nextManualPaneNumber()}`;
          const entry = buildOrientedPaneFromPoints(p0, p1, p2, {
            id: paneId,
            label: (args?.label as string | undefined) ?? `Glass Pane (${paneId})`,
            thickness: typeof args?.thickness === 'number' ? args.thickness : undefined
          });
          stage.proxies.addManualPane(entry, true);
          syncPaneToolbar();
          refreshStatus();
          return { ok: true, id: entry.id, manualPaneCount: stage.proxies.getManualPanes().length };
        }
        case 'removeCollider': {
          const removed = stage.proxies.removeProxyWithUndo(String(args?.id ?? ''));
          syncPaneToolbar();
          refreshStatus();
          return { ok: removed, manualPaneCount: stage.proxies.getManualPanes().length };
        }
        case 'undoColliderEdit': {
          const undone = stage.proxies.undoLastEdit();
          syncPaneToolbar();
          refreshStatus();
          return {
            ok: undone,
            canUndo: stage.proxies.canUndo(),
            manualPaneCount: stage.proxies.getManualPanes().length
          };
        }
        case 'resetManualPanes': {
          const removed = stage.proxies.resetManualPanes();
          syncPaneToolbar();
          refreshStatus();
          return { ok: true, removed, canUndo: stage.proxies.canUndo() };
        }
        case 'exportColliders': {
          const doc = exportColliders(false);
          return { ok: Boolean(doc), colliders: doc?.colliders.length ?? 0, document: doc };
        }
        case 'importColliders':
          return importCollidersDoc(args?.document);
        case 'spawnDynamic': {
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
          refreshStatus();
          return { ok: true, id: elem.id, bodyId: elem.body.id };
        }
        case 'clearDynamics':
          stage.clearDynamics();
          refreshStatus();
          return { ok: true };
        case 'resetStage':
          resetStage();
          refreshStatus();
          return { ok: true };
        case 'setStageWind': {
          const raw = Number(args?.strength);
          const strength = Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 0));
          windInput.value = String(strength);
          stage.setWindStrength(strength);
          return { ok: true, strength };
        }
        default:
          return { ok: false, error: `Unsupported stage command "${name}"` };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      hudContainer.removeEventListener('click', onHudClick);
      importCollidersInput.removeEventListener('change', onImportColliders);
      windInput.removeEventListener('input', onWindInput);
      sealInput.removeEventListener('change', onSealChange);

      canvas.classList.remove('picking');
      orbit.enabled = true;

      scene.remove(splatStage.mesh);
      scene.remove(stage.dynamicsGroup);
      scene.remove(stage.proxies.group);
      scene.remove(pickMarkersGroup);

      clearPickMarkers();
      pickMarkerGeom.dispose();
      pickMarkerMat.dispose();
      stage.dispose();
      splatStage.dispose();
      hudContainer.innerHTML = '';
    }
  };
}
