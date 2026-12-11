import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  createCommandRegistry,
  validateColliderDocument,
  type ColliderDocumentV1,
  type ToolCommandRegistry
} from '@splat-tools/contracts';
import { DEFAULT_ATELIER_LAYOUT, type GaussianSplatScene } from './splat/types';
import { generateAtelierSplatStage } from './splat/proceduralStage';
import { parseDotSplat, parseSplatFile } from './splat/loaders';
import { WebGPUSplatMesh } from './splat/WebGPUSplatMesh';
import { NedoDynamicStage } from './stage/NedoDynamicStage';
import type { ProxyDebugMode } from './stage/ProxyColliderSystem';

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
.play-btn:hover{background:rgba(51,65,85,.85);border-color:rgba(56,189,248,.5)}
.play-btn.active,.play-btn.primary{background:rgba(14,165,233,.22);border-color:#38bdf8;color:#e0f2fe}
.play-btn.rec{background:rgba(239,68,68,.24);border-color:#f87171;color:#fecaca}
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
        <button type="button" class="play-btn primary" data-action="export-colliders">Export colliders.json</button>
        <button type="button" class="play-btn" data-action="record">Record WebM</button>
      </div>
    </div>
    <div class="play-status" data-play-status>Initializing WebGPU…</div>
  `;
  container.appendChild(shell);

  const canvas = shell.querySelector<HTMLCanvasElement>('[data-play-canvas]')!;
  const statusEl = shell.querySelector<HTMLElement>('[data-play-status]')!;
  const openInput = shell.querySelector<HTMLInputElement>('[data-open-splat]')!;
  const trayBtn = shell.querySelector<HTMLButtonElement>('[data-load-tray]')!;
  const windInput = shell.querySelector<HTMLInputElement>('[data-wind]')!;
  const pauseBtn = shell.querySelector<HTMLButtonElement>('[data-action="pause"]')!;
  const recordBtn = shell.querySelector<HTMLButtonElement>('[data-action="record"]')!;

  let disposed = false;
  let rafId = 0;
  let renderer: WebGPURenderer | null = null;
  let stage: NedoDynamicStage | null = null;
  let splatStage: WebGPUSplatMesh | null = null;
  let orbit: OrbitControls | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unregisterCommands: (() => void) | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let recordedChunks: Blob[] = [];

  let activeDemo: 'sr22' | 'atelier' | 'custom' = 'sr22';
  let activeSceneName = 'Cirrus SR-22';
  let activeSceneFile = 'sr-22.splat';
  let activeSplatCount = 0;
  let sr22Scene: GaussianSplatScene | null = null;
  let atelierScene: GaussianSplatScene | null = null;
  let debugMode: ProxyDebugMode = 'hidden';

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
      `${s.colliderCount} colliders`,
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

    const applySr22 = () => {
      if (!sr22Scene || !stage || !splatStage || !orbit || !renderer) return;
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
      stage.proxies.loadSr22Proxies(sr22Scene);
      stage.proxies.setDebugMode(debugMode);
      stage.populateSr22Showcase();
      updateStatus();
    };

    const applyAtelier = () => {
      if (!atelierScene || !stage || !splatStage || !orbit || !renderer) return;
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
      updateStatus();
    };

    const loadUserSplat = async (file: File) => {
      if (!stage || !splatStage || !orbit || !renderer) return;
      try {
        statusEl.textContent = `Parsing ${file.name}…`;
        const buf = await file.arrayBuffer();
        const parsed = parseSplatFile(buf, file.name, { normalize: true, flipY: true });
        activeDemo = 'custom';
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
        stage.proxies.loadAutoFittedSplatProxies(parsed);
        debugMode = 'wireframe';
        stage.proxies.setDebugMode(debugMode);
        setActiveButtons('[data-shell]', 'data-shell', debugMode);
        stage.dropSilkSheet([0, 1.55, 0], 1.2, 1.2);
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
      if (stage.tryStartGrab(raycaster, camera)) {
        orbit.enabled = false;
        canvas.setPointerCapture(ev.pointerId);
      }
    };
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
        case 'export-colliders':
          exportColliders(true);
          break;
        case 'record':
          toggleRecording();
          break;
      }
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

    windInput.addEventListener('input', () => {
      stage?.setWindStrength(Number(windInput.value));
    });

    // Register WebMCP/agent command bridge
    if (host) {
      unregisterCommands = host.registerToolCommands(
        'play',
        createCommandRegistry('play', [
          {
            name: 'getState',
            title: 'Get Play State',
            description: 'Return active scene, splat count, shell overlay mode, and NeDO stats.',
            readOnly: true,
            inputSchema: { type: 'object', properties: {} },
            run: () => ({
              scene: activeSceneName,
              splatCount: activeSplatCount,
              debugMode,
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
            name: 'exportColliders',
            title: 'Export colliders.json',
            description: 'Serialize active solid shell to colliders.json v1 and push to File Tray.',
            inputSchema: { type: 'object', properties: {} },
            run: () => {
              const doc = exportColliders(false);
              return { ok: Boolean(doc), colliders: doc?.colliders.length ?? 0 };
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
    unregisterCommands?.();
    orbit?.dispose();
    stage?.dispose();
    splatStage?.dispose();
    renderer?.dispose();
    container.innerHTML = '';
  };
}
