import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  createCommandRegistry,
  evaluateFlightClearance,
  validateColliderDocument,
  validateFlightDocument,
  type ColliderDocumentV1,
  type FlightClearanceReport,
  type FlightDocumentV1,
  type ToolCommandRegistry,
  type Vec2,
  type Vec3
} from '@splat-tools/contracts';
import { buildColliderDocumentFromSplat } from '@splat-tools/io';
import { DEFAULT_ATELIER_LAYOUT, type GaussianSplatScene } from '../../play/src/splat/types';
import { generateAtelierSplatStage } from '../../play/src/splat/proceduralStage';
import { parseDotSplat, parseSplatFile } from '../../play/src/splat/loaders';
import { WebGPUSplatMesh } from '../../play/src/splat/WebGPUSplatMesh';
import {
  buildFlightDocumentFromDraft,
  buildPresetPoints,
  computeAutoLiftHeight,
  evaluateCameraPose,
  sampleClosedCatmullRomXZ,
  simplifyClosedStroke,
  type FlightPresetId
} from './flightPath';
import { FlightMapCanvas } from './mapCanvas';

export interface FlightHostContext {
  getTrayFiles: () => readonly File[];
  addTrayFile?: (file: File) => void;
  registerToolCommands?: (toolId: string, registry: ToolCommandRegistry) => () => void;
}

const FLIGHT_STYLES = `
.flight-studio{display:grid;grid-template-columns:minmax(0,1fr) 430px;height:calc(100vh - 54px);min-height:560px;background:#070b13;border-top:1px solid rgba(148,163,184,.16);overflow:hidden}
.flight-stage{position:relative;min-width:0;min-height:0;background:#070b13;overflow:hidden}
.flight-3d{display:block;width:100%;height:100%;touch-action:none}
.flight-stage-top{position:absolute;top:12px;left:12px;right:12px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;pointer-events:none;z-index:5}
.flight-stage-bot{position:absolute;left:12px;right:12px;bottom:12px;display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:11px;background:rgba(11,15,24,.82);backdrop-filter:blur(10px);border:1px solid rgba(148,163,184,.22);z-index:5}
.flight-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 8px;border-radius:10px;background:rgba(11,15,24,.82);backdrop-filter:blur(10px);border:1px solid rgba(148,163,184,.2);pointer-events:auto}
.fl-btn{appearance:none;border:1px solid rgba(148,163,184,.26);background:rgba(30,41,59,.74);color:#e2e8f0;font:500 12px/1 system-ui,sans-serif;padding:7px 10px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.fl-btn[hidden]{display:none}
.fl-btn:hover{background:rgba(51,65,85,.9);border-color:rgba(56,189,248,.55)}
.fl-btn.active,.fl-btn.primary{background:rgba(14,165,233,.24);border-color:#38bdf8;color:#e0f2fe}
.fl-btn.warn{background:rgba(239,68,68,.2);border-color:#f87171;color:#fecaca}
.fl-btn.ok{background:rgba(34,197,94,.2);border-color:#4ade80;color:#dcfce7}
.fl-scrub{flex:1;accent-color:#38bdf8;cursor:pointer}
.fl-time{font:500 11.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#cbd5e1;min-width:86px;text-align:right}
.flight-rail{display:flex;flex-direction:column;gap:10px;padding:12px;border-left:1px solid rgba(148,163,184,.16);background:#0b101b;overflow-y:auto}
.fl-section{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:11px;background:#0f1624;border:1px solid rgba(148,163,184,.15)}
.fl-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.fl-title{font:600 12.5px/1.2 system-ui,sans-serif;color:#f1f5f9;margin:0}
.fl-map-wrap{position:relative;border-radius:9px;overflow:hidden;border:1px solid rgba(148,163,184,.2);aspect-ratio:1/1;width:100%;max-height:360px}
.fl-map{display:block;width:100%;height:100%;touch-action:none}
.fl-sliders{display:grid;grid-template-columns:1fr;gap:7px}
.fl-slider-row{display:grid;grid-template-columns:72px 1fr 48px;align-items:center;gap:8px;font:500 12px/1 system-ui,sans-serif;color:#cbd5e1}
.fl-slider-row input[type="range"]{width:100%;accent-color:#38bdf8}
.fl-val{font:500 11.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#7dd3fc;text-align:right}
.fl-pill{font:500 11.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;padding:6px 8px;border-radius:7px;border:1px solid rgba(148,163,184,.2);background:#070b13;color:#cbd5e1}
.fl-pill.pass{border-color:rgba(74,222,128,.45);color:#bbf7d0}
.fl-pill.clip{border-color:rgba(248,113,113,.55);color:#fecaca}
.fl-details summary{cursor:pointer;font:500 12px/1.3 system-ui,sans-serif;color:#94a3b8;user-select:none}
.fl-details textarea{margin-top:8px;width:100%;font:11.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:#070b13;color:#cbd5e1;border:1px solid rgba(148,163,184,.2);border-radius:7px;padding:8px}
.fl-status-overlay{position:absolute;left:12px;top:60px;padding:5px 9px;border-radius:7px;background:rgba(11,15,24,.78);border:1px solid rgba(148,163,184,.18);font:500 11.5px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;color:#cbd5e1;pointer-events:none;z-index:4}
@media (max-width: 980px){.flight-studio{grid-template-columns:1fr;height:auto;overflow:visible}.flight-stage{height:56vh;min-height:360px}.flight-rail{border-left:none;border-top:1px solid rgba(148,163,184,.16)}}
`;

export function mountFlightTool(container: HTMLElement, host?: FlightHostContext): () => void {
  const styleEl = document.createElement('style');
  styleEl.textContent = FLIGHT_STYLES;
  container.innerHTML = '';
  container.appendChild(styleEl);

  const studio = document.createElement('div');
  studio.className = 'flight-studio';
  studio.innerHTML = `
    <section class="flight-stage">
      <canvas class="flight-3d" data-flight-3d></canvas>
      <div class="flight-stage-top">
        <div class="flight-bar">
          <button type="button" class="fl-btn active" data-demo="sr22">SR-22</button>
          <button type="button" class="fl-btn" data-demo="atelier">Atelier</button>
          <label class="fl-btn">Open .ply/.splat<input type="file" accept=".ply,.splat" data-open-splat hidden /></label>
          <button type="button" class="fl-btn" data-load-tray-splat hidden>Tray Splat</button>
        </div>
        <div class="flight-bar">
          <button type="button" class="fl-btn active" data-cam="pov">Ride Camera</button>
          <button type="button" class="fl-btn" data-cam="overview">Overview</button>
          <button type="button" class="fl-btn" data-action="record">Record WebM</button>
        </div>
      </div>
      <div class="fl-status-overlay" data-3d-status>Loading Cirrus SR-22…</div>
      <div class="flight-stage-bot">
        <button type="button" class="fl-btn primary" data-action="play-toggle">⏸ Pause</button>
        <input type="range" class="fl-scrub" min="0" max="1000" value="0" data-scrub />
        <span class="fl-time" data-time>0.0s / 12.0s</span>
      </div>
    </section>

    <aside class="flight-rail">
      <div class="fl-section">
        <div class="fl-row">
          <h2 class="fl-title">Draw Flight Path</h2>
          <div class="btn-group">
            <button type="button" class="fl-btn active" data-tool="draw">Draw Loop</button>
            <button type="button" class="fl-btn" data-tool="edit">Edit Points</button>
          </div>
        </div>
        <div class="fl-map-wrap">
          <canvas class="fl-map" width="420" height="420" data-flight-map></canvas>
        </div>
        <div class="fl-row">
          <div class="btn-group">
            <button type="button" class="fl-btn active" data-preset="orbit">Orbit</button>
            <button type="button" class="fl-btn" data-preset="figure8">Figure-8</button>
            <button type="button" class="fl-btn" data-preset="lowpass">Low Pass</button>
          </div>
          <button type="button" class="fl-btn warn" data-action="auto-lift" hidden>Auto-Lift Clear</button>
        </div>
        <div class="fl-pill" data-clearance-pill>Computing solid shell…</div>
      </div>

      <div class="fl-section">
        <div class="fl-row">
          <h2 class="fl-title">Camera &amp; Timing</h2>
          <div class="btn-group">
            <button type="button" class="fl-btn active" data-look="subject">Focus Target</button>
            <button type="button" class="fl-btn" data-look="ahead">Look Ahead</button>
          </div>
        </div>
        <div class="fl-sliders">
          <label class="fl-slider-row"><span>Height</span><input type="range" min="0.25" max="5.5" step="0.05" value="1.55" data-height /><span class="fl-val" data-height-val>1.55m</span></label>
          <label class="fl-slider-row"><span>Duration</span><input type="range" min="4" max="30" step="1" value="12" data-duration /><span class="fl-val" data-duration-val>12s</span></label>
          <label class="fl-slider-row"><span>FOV</span><input type="range" min="35" max="90" step="1" value="55" data-fov /><span class="fl-val" data-fov-val>55°</span></label>
        </div>
        <div class="fl-row">
          <button type="button" class="fl-btn primary" data-action="export-flight">Export .flight.json</button>
          <button type="button" class="fl-btn" data-use-tray-colliders hidden>Use Tray Colliders</button>
          <a class="fl-btn" href="https://splat-flight.monroesawesome.workers.dev/" target="_blank" rel="noreferrer">Hosted Bridge ↗</a>
        </div>
      </div>

      <details class="fl-section fl-details">
        <summary>Advanced JSON (flight.json &amp; colliders.json)</summary>
        <textarea rows="8" data-flight-json></textarea>
        <div class="fl-row" style="margin-top:6px">
          <button type="button" class="fl-btn" data-action="apply-json">Apply flight.json</button>
          <input type="file" accept=".json" data-collider-file />
        </div>
        <textarea rows="6" data-collider-json></textarea>
      </details>
    </aside>
  `;
  container.appendChild(studio);

  const canvas3d = studio.querySelector<HTMLCanvasElement>('[data-flight-3d]')!;
  const mapCanvasEl = studio.querySelector<HTMLCanvasElement>('[data-flight-map]')!;
  const status3dEl = studio.querySelector<HTMLElement>('[data-3d-status]')!;
  const clearanceEl = studio.querySelector<HTMLElement>('[data-clearance-pill]')!;
  const autoLiftBtn = studio.querySelector<HTMLButtonElement>('[data-action="auto-lift"]')!;
  const playToggleBtn = studio.querySelector<HTMLButtonElement>('[data-action="play-toggle"]')!;
  const scrubInput = studio.querySelector<HTMLInputElement>('[data-scrub]')!;
  const timeEl = studio.querySelector<HTMLElement>('[data-time]')!;
  const heightInput = studio.querySelector<HTMLInputElement>('[data-height]')!;
  const heightVal = studio.querySelector<HTMLElement>('[data-height-val]')!;
  const durationInput = studio.querySelector<HTMLInputElement>('[data-duration]')!;
  const durationVal = studio.querySelector<HTMLElement>('[data-duration-val]')!;
  const fovInput = studio.querySelector<HTMLInputElement>('[data-fov]')!;
  const fovVal = studio.querySelector<HTMLElement>('[data-fov-val]')!;
  const openSplatInput = studio.querySelector<HTMLInputElement>('[data-open-splat]')!;
  const traySplatBtn = studio.querySelector<HTMLButtonElement>('[data-load-tray-splat]')!;
  const trayCollidersBtn = studio.querySelector<HTMLButtonElement>('[data-use-tray-colliders]')!;
  const recordBtn = studio.querySelector<HTMLButtonElement>('[data-action="record"]')!;
  const flightJsonArea = studio.querySelector<HTMLTextAreaElement>('[data-flight-json]')!;
  const colliderJsonArea = studio.querySelector<HTMLTextAreaElement>('[data-collider-json]')!;
  const colliderFileInput = studio.querySelector<HTMLInputElement>('[data-collider-file]')!;

  // Draft flight state
  let points: Vec2[] = buildPresetPoints('orbit', 4.3);
  let lookTarget: Vec3 = [0, 0.72, 0.25];
  let lookMode: 'subject' | 'ahead' = 'subject';
  let heightMeters = 1.55;
  let durationSec = 12;
  let fovDeg = 55;
  let drawMode = true;
  let cameraMode: 'pov' | 'overview' = 'pov';
  let isPlaying = true;
  let playheadS = 0;

  let activeSceneName = 'Cirrus SR-22';
  let sr22Scene: GaussianSplatScene | null = null;
  let atelierScene: GaussianSplatScene | null = null;
  let activeColliders: ColliderDocumentV1 | null = null;
  let activeFlight: FlightDocumentV1 = buildFlightDocumentFromDraft({
    name: 'sr22-orbit',
    points,
    heightMeters,
    durationSec,
    lookMode,
    lookTarget,
    fov: fovDeg
  });
  let clearanceReport: FlightClearanceReport | null = null;

  let disposed = false;
  let rafId = 0;
  let renderer: WebGPURenderer | null = null;
  let splatMesh: WebGPUSplatMesh | null = null;
  let orbit: OrbitControls | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unregisterCommands: (() => void) | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let recordedChunks: Blob[] = [];
  let pathLine: THREE.Line | null = null;
  let camMarker: THREE.Mesh | null = null;
  let targetMarker: THREE.Mesh | null = null;
  let overviewCamPos = new THREE.Vector3(5.8, 4.4, 5.8);
  let overviewTarget = new THREE.Vector3(0, 0.7, 0.2);

  const setActiveBtn = (selector: string, attr: string, val: string) => {
    studio.querySelectorAll<HTMLButtonElement>(selector).forEach((b) => {
      b.classList.toggle('active', b.getAttribute(attr) === val);
    });
  };

  const refreshTrayButtons = () => {
    const files = host?.getTrayFiles() ?? [];
    const splatFile = files.find((f) => /\.(ply|splat)$/i.test(f.name));
    if (splatFile) {
      traySplatBtn.hidden = false;
      traySplatBtn.textContent = `Tray: ${splatFile.name}`;
    } else {
      traySplatBtn.hidden = true;
    }
    const colFile = files.find((f) => /colliders.*\.json$/i.test(f.name));
    if (colFile) {
      trayCollidersBtn.hidden = false;
      trayCollidersBtn.textContent = `Use Tray: ${colFile.name}`;
    } else {
      trayCollidersBtn.hidden = true;
    }
  };
  refreshTrayButtons();

  const updatePathRibbon3D = () => {
    if (!pathLine) return;
    const samples = 96;
    const positions = new Float32Array((samples + 1) * 3);
    const groundY = activeColliders?.colliders.find((c) => c.kind === 'plane')?.position[1] ?? 0;
    for (let i = 0; i <= samples; i++) {
      const s = (i % samples) / samples;
      const pose = evaluateCameraPose(activeFlight, s, groundY);
      positions[i * 3] = pose.position[0];
      positions[i * 3 + 1] = pose.position[1];
      positions[i * 3 + 2] = pose.position[2];
    }
    pathLine.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    pathLine.geometry.computeBoundingSphere();
    const mat = pathLine.material as THREE.LineBasicMaterial;
    mat.color.set(clearanceReport && !clearanceReport.ok ? 0xf87171 : 0x38bdf8);
    if (targetMarker) {
      targetMarker.position.set(lookTarget[0], lookTarget[1], lookTarget[2]);
      targetMarker.visible = lookMode === 'subject' && cameraMode === 'overview';
    }
  };

  const syncFlightState = () => {
    const slug = activeSceneName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scene';
    activeFlight = buildFlightDocumentFromDraft({
      name: `${slug}-flight`,
      points,
      heightMeters,
      durationSec,
      lookMode,
      lookTarget,
      fov: fovDeg
    });

    flightJsonArea.value = JSON.stringify(activeFlight, null, 2);

    if (activeColliders) {
      clearanceReport = evaluateFlightClearance(activeFlight, activeColliders, {
        minClearance: 0.35,
        samples: 96
      });
      if (clearanceReport.ok) {
        clearanceEl.className = 'fl-pill pass';
        clearanceEl.textContent = `Clear · min ${clearanceReport.minClearanceFound.toFixed(2)}m across ${clearanceReport.sampleCount} samples`;
        autoLiftBtn.hidden = true;
      } else {
        const hit = clearanceReport.violations[0];
        clearanceEl.className = 'fl-pill clip';
        clearanceEl.textContent = `Clip (${clearanceReport.violations.length} pts) · hits "${hit.colliderLabel}" · lift +${clearanceReport.suggestedHeightDelta.toFixed(2)}m`;
        autoLiftBtn.hidden = false;
      }
    } else {
      clearanceReport = null;
      clearanceEl.className = 'fl-pill';
      clearanceEl.textContent = 'No solid shell loaded.';
      autoLiftBtn.hidden = true;
    }

    mapCanvas.updateState({
      points,
      lookTarget,
      lookMode,
      playheadS,
      drawMode,
      clearance: clearanceReport,
      samplePath: sampleClosedCatmullRomXZ,
      simplifyStroke: simplifyClosedStroke
    });
    updatePathRibbon3D();
  };

  const mapCanvas = new FlightMapCanvas(mapCanvasEl, {
    onPointsChange: (nextPts) => {
      points = nextPts;
      setActiveBtn('[data-preset]', 'data-preset', '');
      syncFlightState();
    },
    onTargetChange: (nextTarget) => {
      lookTarget = nextTarget;
      syncFlightState();
    }
  });

  const exportFlightFile = (download = true): FlightDocumentV1 => {
    const json = JSON.stringify(activeFlight, null, 2);
    const filename = `${activeFlight.name ?? 'flight'}.flight.json`;
    const file = new File([json], filename, { type: 'application/json' });
    host?.addTrayFile?.(file);
    refreshTrayButtons();
    if (download) {
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    status3dEl.textContent = `Exported ${filename} → File Tray`;
    return activeFlight;
  };

  const toggleRecording = () => {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
      recordBtn.textContent = 'Record WebM';
      recordBtn.classList.remove('warn');
      return;
    }
    if (typeof MediaRecorder === 'undefined' || !canvas3d.captureStream) {
      status3dEl.textContent = 'MediaRecorder unavailable.';
      return;
    }
    const stream = canvas3d.captureStream(60);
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
      a.download = `${activeFlight.name ?? 'flight'}.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status3dEl.textContent = `Saved WebM (${(blob.size / 1024).toFixed(0)} KB)`;
    };
    mediaRecorder.start();
    recordBtn.textContent = 'Stop Rec';
    recordBtn.classList.add('warn');
  };

  const setSceneAndShell = (sceneData: GaussianSplatScene, name: string, file: string, demo: 'sr22' | 'atelier' | 'custom') => {
    activeSceneName = name;
    setActiveBtn('[data-demo]', 'data-demo', demo === 'custom' ? '' : demo);
    mapCanvas.setSplatFootprint(sceneData);

    const { document, hull } = buildColliderDocumentFromSplat(sceneData, {
      voxelSize: 0.14,
      minY: 0.12,
      maxRadiusXZ: 6.5,
      name: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      sceneFile: file,
      hullId: `${demo}-hull`,
      hullLabel: `${name} Hull`
    });
    activeColliders = document;
    colliderJsonArea.value = JSON.stringify(document, null, 2);

    if (splatMesh) {
      splatMesh.setScene(sceneData);
    }
    status3dEl.textContent = `${name} · ${(sceneData.count / 1000).toFixed(0)}k splats · ${hull.triangleCount} hull tris`;
    syncFlightState();
  };

  const boot3D = async () => {
    const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;

    // Load SR-22 demo splat first (works for top-down map even without WebGPU!)
    try {
      const res = await fetch('/demos/sr-22.splat');
      if (res.ok) {
        const buf = await res.arrayBuffer();
        sr22Scene = parseDotSplat(buf, 'Cirrus SR-22', { normalize: false });
      }
    } catch {
      sr22Scene = null;
    }
    if (disposed) return;

    atelierScene = generateAtelierSplatStage(DEFAULT_ATELIER_LAYOUT, 24000);
    const initialScene = sr22Scene ?? atelierScene;

    if (!hasGpu) {
      setSceneAndShell(
        initialScene,
        sr22Scene ? 'Cirrus SR-22' : 'Atelier Room',
        sr22Scene ? 'sr-22.splat' : 'atelier.splat',
        sr22Scene ? 'sr22' : 'atelier'
      );
      status3dEl.textContent = '2D Draw & Clearance active · 3D preview needs WebGPU (Chrome/Safari 26+)';
      return;
    }

    const stageEl = canvas3d.parentElement!;
    const width = Math.max(320, stageEl.clientWidth || 720);
    const height = Math.max(320, stageEl.clientHeight || 540);

    renderer = new WebGPURenderer({
      canvas: canvas3d,
      antialias: true,
      powerPreference: 'high-performance'
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    await renderer.init();
    if (disposed) {
      renderer.dispose();
      return;
    }

    const threeScene = new THREE.Scene();
    threeScene.background = new THREE.Color(0x070b13);

    const camera = new THREE.PerspectiveCamera(fovDeg, width / height, 0.05, 80);
    camera.position.copy(overviewCamPos);

    orbit = new OrbitControls(camera, canvas3d);
    orbit.enableDamping = true;
    orbit.dampingFactor = 0.07;
    orbit.target.copy(overviewTarget);
    orbit.enabled = cameraMode === 'overview';
    orbit.update();

    splatMesh = new WebGPUSplatMesh(initialScene, {
      splatScale: 1.0,
      opacityScale: 1.0,
      depthBias: 0.00018,
      renderOrder: 20
    });
    threeScene.add(splatMesh.mesh);

    // Subtle ground reference grid + 3D flight path ribbon + camera/target markers
    const grid = new THREE.GridHelper(16, 16, 0x1e293b, 0x111827);
    grid.position.y = -0.01;
    threeScene.add(grid);

    const ribbonGeo = new THREE.BufferGeometry();
    const ribbonMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
    pathLine = new THREE.Line(ribbonGeo, ribbonMat);
    pathLine.renderOrder = 30;
    threeScene.add(pathLine);

    camMarker = new THREE.Mesh(
      new THREE.ConeGeometry(0.14, 0.34, 8),
      new THREE.MeshBasicMaterial({ color: 0x4ade80 })
    );
    camMarker.rotation.x = Math.PI * 0.5;
    camMarker.renderOrder = 31;
    threeScene.add(camMarker);

    targetMarker = new THREE.Mesh(
      new THREE.SphereGeometry(0.1, 14, 12),
      new THREE.MeshBasicMaterial({ color: 0xfacc15 })
    );
    targetMarker.renderOrder = 31;
    threeScene.add(targetMarker);

    setSceneAndShell(
      initialScene,
      sr22Scene ? 'Cirrus SR-22' : 'Atelier Room',
      sr22Scene ? 'sr-22.splat' : 'atelier.splat',
      sr22Scene ? 'sr22' : 'atelier'
    );

    const switchCameraMode = (nextMode: 'pov' | 'overview') => {
      if (cameraMode === 'overview' && nextMode === 'pov' && orbit) {
        overviewCamPos.copy(camera.position);
        overviewTarget.copy(orbit.target);
      }
      cameraMode = nextMode;
      setActiveBtn('[data-cam]', 'data-cam', nextMode);
      if (orbit) {
        orbit.enabled = nextMode === 'overview';
        if (nextMode === 'overview') {
          camera.position.copy(overviewCamPos);
          orbit.target.copy(overviewTarget);
          orbit.update();
        }
      }
      if (pathLine) pathLine.visible = nextMode === 'overview';
      if (camMarker) camMarker.visible = nextMode === 'overview';
      if (targetMarker) targetMarker.visible = nextMode === 'overview' && lookMode === 'subject';
    };
    switchCameraMode(cameraMode);

    // Expose click handlers that need 3D scene access
    studio.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!btn) return;
      if (btn.dataset.cam === 'pov' || btn.dataset.cam === 'overview') {
        switchCameraMode(btn.dataset.cam);
      }
    });

    if (host?.registerToolCommands) {
      unregisterCommands = host.registerToolCommands(
        'flight',
        createCommandRegistry('flight', [
          {
            name: 'getState',
            title: 'Get Flight Studio State',
            description: 'Return active scene, cameraMode, clearance status, and waypoint count.',
            readOnly: true,
            inputSchema: { type: 'object', properties: {} },
            run: () => ({
              scene: activeSceneName,
              cameraMode,
              isPlaying,
              playheadS,
              waypointCount: points.length,
              heightMeters,
              clearanceOk: clearanceReport?.ok ?? null,
              minClearanceFound: clearanceReport?.minClearanceFound ?? null
            })
          },
          {
            name: 'setPreset',
            title: 'Apply Flight Preset',
            description: 'Switch path to orbit, figure8, or lowpass.',
            inputSchema: {
              type: 'object',
              properties: { preset: { type: 'string', enum: ['orbit', 'figure8', 'lowpass'] } }
            },
            run: (args) => {
              const p = (args?.preset as FlightPresetId) ?? 'orbit';
              points = buildPresetPoints(p, 4.3);
              setActiveBtn('[data-preset]', 'data-preset', p);
              syncFlightState();
              return { ok: true, preset: p, points: points.length };
            }
          },
          {
            name: 'setCameraMode',
            title: 'Switch Camera Mode',
            description: 'Switch between pov (Ride Camera) and overview.',
            inputSchema: {
              type: 'object',
              properties: { mode: { type: 'string', enum: ['pov', 'overview'] } }
            },
            run: (args) => {
              const m = args?.mode === 'overview' ? 'overview' : 'pov';
              switchCameraMode(m);
              return { ok: true, mode: m };
            }
          },
          {
            name: 'autoLift',
            title: 'Auto-Lift Clear',
            description: 'Raise flight height to clear solid shell colliders.',
            inputSchema: { type: 'object', properties: {} },
            run: () => {
              if (!activeColliders) return { ok: false };
              const lifted = computeAutoLiftHeight(activeFlight, activeColliders, 0.35);
              heightMeters = lifted.safeHeight;
              heightInput.value = String(heightMeters);
              heightVal.textContent = `${heightMeters.toFixed(2)}m`;
              syncFlightState();
              return { ok: lifted.report.ok, safeHeight: heightMeters };
            }
          }
        ])
      );
    }

    resizeObserver = new ResizeObserver(() => {
      if (!renderer || disposed) return;
      const w = Math.max(320, stageEl.clientWidth);
      const h = Math.max(320, stageEl.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    });
    resizeObserver.observe(stageEl);

    let lastNow = performance.now();
    const animate = (now: number) => {
      if (disposed || !renderer || !splatMesh) return;
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
      lastNow = now;

      if (isPlaying) {
        playheadS = (playheadS + dt / Math.max(1, durationSec)) % 1;
        scrubInput.value = String(Math.round(playheadS * 1000));
      }
      timeEl.textContent = `${(playheadS * durationSec).toFixed(1)}s / ${durationSec.toFixed(1)}s`;

      const groundY = activeColliders?.colliders.find((c) => c.kind === 'plane')?.position[1] ?? 0;
      const pose = evaluateCameraPose(activeFlight, playheadS, groundY);

      if (camera.fov !== fovDeg) {
        camera.fov = fovDeg;
        camera.updateProjectionMatrix();
      }

      if (cameraMode === 'pov') {
        camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
        camera.lookAt(pose.lookAt[0], pose.lookAt[1], pose.lookAt[2]);
      } else {
        orbit?.update();
        if (camMarker) {
          camMarker.position.set(pose.position[0], pose.position[1], pose.position[2]);
          camMarker.lookAt(pose.lookAt[0], pose.lookAt[1], pose.lookAt[2]);
        }
      }

      mapCanvas.updateState({
        points,
        lookTarget,
        lookMode,
        playheadS,
        drawMode,
        clearance: clearanceReport,
        samplePath: sampleClosedCatmullRomXZ,
        simplifyStroke: simplifyClosedStroke
      });

      splatMesh.update(
        camera,
        canvas3d.clientWidth * renderer.getPixelRatio(),
        canvas3d.clientHeight * renderer.getPixelRatio(),
        false
      );
      renderer.render(threeScene, camera);
    };
    rafId = requestAnimationFrame(animate);
  };

  // UI interactions
  const loadSplatFile = async (file: File) => {
    try {
      status3dEl.textContent = `Parsing ${file.name}…`;
      const buf = await file.arrayBuffer();
      const parsed = parseSplatFile(buf, file.name, { normalize: true, flipY: true });
      setSceneAndShell(parsed, file.name.replace(/\.(ply|splat)$/i, ''), file.name, 'custom');
    } catch (err) {
      status3dEl.textContent = `Load error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  studio.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn) return;

    const demo = btn.dataset.demo;
    if (demo === 'sr22' && sr22Scene) {
      setSceneAndShell(sr22Scene, 'Cirrus SR-22', 'sr-22.splat', 'sr22');
      return;
    }
    if (demo === 'atelier' && atelierScene) {
      setSceneAndShell(atelierScene, 'Atelier Room', 'atelier.splat', 'atelier');
      return;
    }

    const tool = btn.dataset.tool;
    if (tool === 'draw' || tool === 'edit') {
      drawMode = tool === 'draw';
      setActiveBtn('[data-tool]', 'data-tool', tool);
      syncFlightState();
      return;
    }

    const preset = btn.dataset.preset as FlightPresetId | undefined;
    if (preset) {
      points = buildPresetPoints(preset, 4.3);
      if (preset === 'lowpass') {
        heightMeters = 0.85;
        heightInput.value = '0.85';
        heightVal.textContent = '0.85m';
      }
      setActiveBtn('[data-preset]', 'data-preset', preset);
      syncFlightState();
      return;
    }

    const look = btn.dataset.look;
    if (look === 'subject' || look === 'ahead') {
      lookMode = look;
      setActiveBtn('[data-look]', 'data-look', look);
      syncFlightState();
      return;
    }

    if (btn === traySplatBtn) {
      const f = host?.getTrayFiles().find((x) => /\.(ply|splat)$/i.test(x.name));
      if (f) void loadSplatFile(f);
      return;
    }

    if (btn === trayCollidersBtn) {
      const f = host?.getTrayFiles().find((x) => /colliders.*\.json$/i.test(x.name));
      if (f) {
        void f.text().then((txt) => {
          const parsed = validateColliderDocument(JSON.parse(txt));
          if (parsed.ok) {
            activeColliders = parsed.value;
            colliderJsonArea.value = txt;
            syncFlightState();
          }
        });
      }
      return;
    }

    switch (btn.dataset.action) {
      case 'play-toggle':
        isPlaying = !isPlaying;
        playToggleBtn.textContent = isPlaying ? '⏸ Pause' : '▶ Fly';
        break;
      case 'auto-lift':
        if (activeColliders) {
          const res = computeAutoLiftHeight(activeFlight, activeColliders, 0.35);
          heightMeters = Math.min(5.5, res.safeHeight);
          heightInput.value = String(heightMeters);
          heightVal.textContent = `${heightMeters.toFixed(2)}m`;
          syncFlightState();
        }
        break;
      case 'export-flight':
        exportFlightFile(true);
        break;
      case 'record':
        toggleRecording();
        break;
      case 'apply-json':
        try {
          const parsed = validateFlightDocument(JSON.parse(flightJsonArea.value));
          if (parsed.ok) {
            const doc = parsed.value;
            if ('points' in doc.track) points = doc.track.points;
            if (doc.height.value !== undefined) {
              heightMeters = doc.height.value;
              heightInput.value = String(heightMeters);
              heightVal.textContent = `${heightMeters.toFixed(2)}m`;
            }
            durationSec = doc.duration;
            durationInput.value = String(durationSec);
            durationVal.textContent = `${durationSec}s`;
            syncFlightState();
          } else {
            clearanceEl.className = 'fl-pill clip';
            clearanceEl.textContent = `Invalid flight.json: ${parsed.errors[0]}`;
          }
        } catch (err) {
          clearanceEl.className = 'fl-pill clip';
          clearanceEl.textContent = `JSON error: ${err instanceof Error ? err.message : String(err)}`;
        }
        break;
    }
  });

  scrubInput.addEventListener('input', () => {
    playheadS = Number(scrubInput.value) / 1000;
    isPlaying = false;
    playToggleBtn.textContent = '▶ Fly';
  });

  heightInput.addEventListener('input', () => {
    heightMeters = Number(heightInput.value);
    heightVal.textContent = `${heightMeters.toFixed(2)}m`;
    syncFlightState();
  });

  durationInput.addEventListener('input', () => {
    durationSec = Number(durationInput.value);
    durationVal.textContent = `${durationSec}s`;
    syncFlightState();
  });

  fovInput.addEventListener('input', () => {
    fovDeg = Number(fovInput.value);
    fovVal.textContent = `${fovDeg}°`;
    syncFlightState();
  });

  openSplatInput.addEventListener('change', () => {
    const f = openSplatInput.files?.[0];
    if (f) {
      host?.addTrayFile?.(f);
      refreshTrayButtons();
      void loadSplatFile(f);
    }
    openSplatInput.value = '';
  });

  colliderFileInput.addEventListener('change', async () => {
    const f = colliderFileInput.files?.[0];
    if (!f) return;
    try {
      const txt = await f.text();
      const parsed = validateColliderDocument(JSON.parse(txt));
      if (parsed.ok) {
        activeColliders = parsed.value;
        colliderJsonArea.value = txt;
        syncFlightState();
      } else {
        clearanceEl.className = 'fl-pill clip';
        clearanceEl.textContent = `Invalid colliders.json: ${parsed.errors[0]}`;
      }
    } catch (err) {
      clearanceEl.className = 'fl-pill clip';
      clearanceEl.textContent = `JSON error: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  void boot3D().catch((err) => {
    if (!disposed) {
      status3dEl.textContent = `3D init failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  return () => {
    disposed = true;
    cancelAnimationFrame(rafId);
    if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
    resizeObserver?.disconnect();
    unregisterCommands?.();
    mapCanvas.dispose();
    orbit?.dispose();
    splatMesh?.dispose();
    renderer?.dispose();
    container.innerHTML = '';
  };
}
