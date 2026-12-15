import * as T from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  DEFAULT_FIX_SKY_CONFIG_V1,
  FIX_SKY_CONFIG_V1_SCHEMA,
  FIX_SKY_STYLES,
  createCommandRegistry,
  fixSkyConfigsEqual,
  normalizeFixSkyConfig,
  type FixSkyConfigV1,
  type FixSkyResultSummary,
  type FixSkyStyle,
  type JsonSchemaProperty,
  type ToolCommandRegistry,
  type Vec3
} from '@splat-tools/contracts';
import {
  analyzeFixSky,
  bakeFixSkyBlob,
  byteSourceFromBlob,
  generateSkyShellPreviewSplats,
  sampleFixSkyPreviewSplats,
  type FixSkyAnalysisContext
} from '@splat-tools/io';
import { buildFixSkyDemoPly } from './demoScene';
import './sky.css';

export interface SkyToolHostContext {
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
  subscribeTray?(listener: () => void): () => void;
  registerToolCommands(toolId: string, registry: ToolCommandRegistry): () => void;
}

type ViewMode = 'after' | 'before';
type SkyCameraPreset = 'horizon' | 'sky' | 'overview';

export interface SkyCameraOrbit {
  yaw: number;
  pitch: number;
  distance: number;
}

const SKY_CAMERA_PRESETS: readonly SkyCameraPreset[] = ['horizon', 'sky', 'overview'] as const;
const MIN_ORBIT_DISTANCE = 0.01;
const MAX_ORBIT_PITCH = Math.PI / 2 - 1e-4;

export function computeCameraOrbitFromPose(position: Vec3, target: Vec3): SkyCameraOrbit {
  const dx = position[0] - target[0];
  const dy = position[1] - target[1];
  const dz = position[2] - target[2];
  const distance = Math.max(MIN_ORBIT_DISTANCE, Math.hypot(dx, dy, dz));
  const yaw = Math.atan2(dx, dz);
  const rawPitch = Math.asin(Math.max(-1, Math.min(1, dy / distance)));
  return {
    yaw,
    pitch: Math.max(-MAX_ORBIT_PITCH, Math.min(MAX_ORBIT_PITCH, rawPitch)),
    distance
  };
}

export function computeCameraPositionFromOrbit(orbitState: SkyCameraOrbit, target: Vec3): Vec3 {
  const distance = Math.max(MIN_ORBIT_DISTANCE, orbitState.distance);
  const pitch = Math.max(-MAX_ORBIT_PITCH, Math.min(MAX_ORBIT_PITCH, orbitState.pitch));
  const cosPitch = Math.cos(pitch);
  return [
    target[0] + distance * cosPitch * Math.sin(orbitState.yaw),
    target[1] + distance * Math.sin(pitch),
    target[2] + distance * cosPitch * Math.cos(orbitState.yaw)
  ];
}

interface ValidatedAnalysisSnapshot {
  readonly file: File;
  readonly fileToken: number;
  readonly config: FixSkyConfigV1;
  readonly ctx: FixSkyAnalysisContext;
}

const STYLE_LABELS: Record<FixSkyStyle, string> = {
  'horizon-match': 'Horizon Match',
  'clear-blue': 'Clear Blue',
  'soft-overcast': 'Soft Overcast'
};

function disposeGroup(group: T.Group): void {
  for (const child of [...group.children]) {
    if (child instanceof T.Mesh || child instanceof T.Points || child instanceof T.Line) {
      child.geometry.dispose();
      const mat = child.material;
      if (Array.isArray(mat)) mat.forEach(m => m.dispose());
      else mat.dispose();
    }
    group.remove(child);
  }
}

function fixedOutputName(sourceName: string): string {
  const base = sourceName.replace(/\.ply$/i, '');
  return `${base}-fix-sky.ply`;
}

export function mountSkyTool(root: HTMLElement, host: SkyToolHostContext): () => void {
  root.innerHTML = `
    <div class="sky-studio">
      <div class="sky-view" data-sky-view>
        <canvas data-sky-canvas></canvas>
        <output class="sky-hud" data-sky-hud>Loading…</output>
      </div>
      <aside class="sky-panel" data-sky-panel>
        <strong>Fix Sky</strong>
        <div class="sky-row">
          <label class="sky-file">Open .PLY<input type="file" hidden accept=".ply" data-sky-file></label>
          <button type="button" data-action="loadTray">Tray .PLY</button>
          <button type="button" data-action="loadDemo">Demo</button>
        </div>
        <small data-sky-source></small>
        <div class="sky-row">
          <button type="button" data-view="before" aria-pressed="false">Before</button>
          <button type="button" data-view="after" aria-pressed="true">After</button>
          <button type="button" data-action="flipUp" data-up-btn>-Y Up</button>
        </div>
        <div class="sky-row">
          <button type="button" data-cam="horizon" aria-pressed="true">Horizon</button>
          <button type="button" data-cam="sky" aria-pressed="false">Sky</button>
          <button type="button" data-cam="overview" aria-pressed="false">Overview</button>
          <button type="button" data-action="resetCamera">Reset</button>
        </div>
        <hr>
        <label>Sky Style
          <select data-sky-style>
            ${FIX_SKY_STYLES.map(s => `<option value="${s}">${STYLE_LABELS[s]}</option>`).join('')}
          </select>
        </label>
        <label class="sky-slider">Horizon Pitch<output data-out="horizonPitchDeg">0.0°</output>
          <input type="range" data-key="horizonPitchDeg" min="-20" max="20" step="0.5" value="0">
        </label>
        <label class="sky-slider">Haze<output data-out="hazeStrength">0.35</output>
          <input type="range" data-key="hazeStrength" min="0" max="1" step="0.05" value="0.35">
        </label>
        <label class="sky-slider">Warmth<output data-out="warmth">0.00</output>
          <input type="range" data-key="warmth" min="-1" max="1" step="0.05" value="0">
        </label>
        <label class="sky-slider">Cloud Softness<output data-out="cloudSoftness">0.30</output>
          <input type="range" data-key="cloudSoftness" min="0" max="1" step="0.05" value="0.3">
        </label>
        <hr>
        <label class="sky-toggle">
          <span>Prune Sky Floaters</span>
          <input type="checkbox" data-sky-prune>
        </label>
        <label class="sky-slider">Prune Distance<output data-out="pruneDistanceMultiplier">1.15×</output>
          <input type="range" data-key="pruneDistanceMultiplier" min="0.5" max="3" step="0.05" value="1.15" disabled>
        </label>
        <label class="sky-slider">Sensitivity<output data-out="pruneSensitivity">0.50</output>
          <input type="range" data-key="pruneSensitivity" min="0" max="1" step="0.05" value="0.5" disabled>
        </label>
        <div class="sky-prune-count" data-prune-readout>Prune: 0 splats</div>
        <small role="alert" data-sky-error></small>
        <div class="sky-actions">
          <button type="button" class="sky-primary" data-action="downloadFixedPly">Download Fixed .PLY</button>
          <button type="button" data-action="bakeToTray">Send to File Tray</button>
        </div>
      </aside>
    </div>
  `;

  const get = <E extends HTMLElement = HTMLElement>(sel: string) => root.querySelector<E>(sel)!;
  const studio = get('.sky-studio');
  const viewEl = get('[data-sky-view]');
  const canvas = get<HTMLCanvasElement>('[data-sky-canvas]');
  const hudEl = get('[data-sky-hud]');
  const sourceEl = get('[data-sky-source]');
  const styleSelect = get<HTMLSelectElement>('[data-sky-style]');
  const pruneCheck = get<HTMLInputElement>('[data-sky-prune]');
  const pruneReadout = get('[data-prune-readout]');
  const errorEl = get('[data-sky-error]');
  const fileInput = get<HTMLInputElement>('[data-sky-file]');
  const upBtn = get<HTMLButtonElement>('[data-up-btn]');
  const downloadBtn = get<HTMLButtonElement>('[data-action="downloadFixedPly"]');
  const trayOutBtn = get<HTMLButtonElement>('[data-action="bakeToTray"]');

  // WebGL 3D preview (no 2.0 scale clamp; far plane scales with dome radius up to R=4000)
  const renderer = new T.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new T.Scene();
  scene.background = new T.Color(0x03050a);
  const camera = new T.PerspectiveCamera(50, 1, 0.05, 20000);
  const orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = false;

  const worldGroup = new T.Group();
  const retainedGroup = new T.Group();
  const prunedGroup = new T.Group();
  const shellGroup = new T.Group();
  const horizonGroup = new T.Group();
  worldGroup.add(retainedGroup, prunedGroup, shellGroup, horizonGroup);
  scene.add(worldGroup);

  let disposed = false;
  let busy = false;
  let analysisEpoch = 0;
  let fileEpoch = 0;
  let currentFile: File | null = null;
  let currentFileToken = 0;
  let currentConfig: FixSkyConfigV1 = normalizeFixSkyConfig(DEFAULT_FIX_SKY_CONFIG_V1);
  let currentCtx: FixSkyAnalysisContext | null = null;
  let currentCtxSnapshot: ValidatedAnalysisSnapshot | null = null;
  let lastSummary: FixSkyResultSummary | null = null;
  let viewMode: ViewMode = 'after';
  let currentCameraPreset: SkyCameraPreset | null = 'horizon';
  let currentCameraOrbit: SkyCameraOrbit = { yaw: 0, pitch: 0.2, distance: 15 };
  let lastCommittedTarget: Vec3 = [0, 0, 0];
  let orbitDirty = false;
  let applyingOrbitCommand = false;
  let hasFramedSource = false;

  function invalidateAnalysisContext(): void {
    analysisEpoch += 1;
    currentCtx = null;
    currentCtxSnapshot = null;
  }

  function readCameraOrbit(): SkyCameraOrbit {
    return computeCameraOrbitFromPose(
      [camera.position.x, camera.position.y, camera.position.z],
      [orbit.target.x, orbit.target.y, orbit.target.z]
    );
  }

  const draw = () => {
    if (!disposed) renderer.render(scene, camera);
  };
  const onOrbitStart = () => {
    if (!applyingOrbitCommand) orbitDirty = false;
  };
  const onOrbitChange = () => {
    if (!applyingOrbitCommand) orbitDirty = true;
    draw();
  };
  const onOrbitEnd = () => {
    if (disposed || applyingOrbitCommand || !orbitDirty) return;
    orbitDirty = false;
    const nextOrbit = readCameraOrbit();
    const targetChanged =
      Math.abs(orbit.target.x - lastCommittedTarget[0]) > 1e-6 ||
      Math.abs(orbit.target.y - lastCommittedTarget[1]) > 1e-6 ||
      Math.abs(orbit.target.z - lastCommittedTarget[2]) > 1e-6;
    const args: Record<string, unknown> = {
      yaw: nextOrbit.yaw,
      pitch: nextOrbit.pitch,
      distance: nextOrbit.distance
    };
    if (targetChanged) {
      args.target = [orbit.target.x, orbit.target.y, orbit.target.z];
    }
    invoke('setCameraOrbit', args);
  };
  orbit.addEventListener('start', onOrbitStart);
  orbit.addEventListener('change', onOrbitChange);
  orbit.addEventListener('end', onOrbitEnd);

  const fitStudioHeight = () => {
    studio.style.height =
      window.innerWidth <= 760
        ? 'auto'
        : `${Math.max(480, window.innerHeight - studio.getBoundingClientRect().top - window.scrollY - 16)}px`;
  };
  fitStudioHeight();

  const headerBar = document.querySelector('.hub-bar');
  const layoutObs = new ResizeObserver(fitStudioHeight);
  if (headerBar) layoutObs.observe(headerBar);
  window.addEventListener('resize', fitStudioHeight);

  const viewObs = new ResizeObserver(() => {
    const w = viewEl.clientWidth;
    const h = viewEl.clientHeight;
    if (!w || !h) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    draw();
  });
  viewObs.observe(viewEl);

  function setError(err: unknown): void {
    if (disposed) return;
    errorEl.textContent = err ? (err instanceof Error ? err.message : String(err)) : '';
  }

  function setBusy(nextBusy: boolean): void {
    busy = nextBusy;
    downloadBtn.disabled = nextBusy || !currentFile;
    trayOutBtn.disabled = nextBusy || !currentFile;
  }

  function syncControlsFromConfig(): void {
    styleSelect.value = currentConfig.style;
    pruneCheck.checked = currentConfig.pruneSkyFloaters;
    const isNegY = (currentConfig.upVector?.[1] ?? -1) < 0;
    upBtn.textContent = isNegY ? '-Y Up' : '+Y Up';

    const keys = [
      'horizonPitchDeg',
      'hazeStrength',
      'warmth',
      'cloudSoftness',
      'pruneDistanceMultiplier',
      'pruneSensitivity'
    ] as const;

    for (const key of keys) {
      const input = root.querySelector<HTMLInputElement>(`[data-key="${key}"]`);
      const out = root.querySelector<HTMLElement>(`[data-out="${key}"]`);
      if (!input || !out) continue;
      const val = currentConfig[key];
      input.value = String(val);
      if (key === 'pruneDistanceMultiplier' || key === 'pruneSensitivity') {
        input.disabled = !currentConfig.pruneSkyFloaters;
      }
      if (key === 'horizonPitchDeg') out.textContent = `${val.toFixed(1)}°`;
      else if (key === 'pruneDistanceMultiplier') out.textContent = `${val.toFixed(2)}×`;
      else out.textContent = val.toFixed(2);
    }

    root.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === viewMode));
    });
    root.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.cam === currentCameraPreset));
    });
  }

  function updateVisibilityAndHud(): void {
    const isAfter = viewMode === 'after';
    shellGroup.visible = isAfter;
    horizonGroup.visible = true;
    // In Before view with pruning enabled, highlight candidate floaters in red so user inspects before baking;
    // in After view, hide pruned floaters so the cleaned sky is shown.
    prunedGroup.visible = !isAfter || !currentConfig.pruneSkyFloaters;

    if (currentCtx && currentFile) {
      const a = currentCtx.analysis;
      const pruned = a.prunedCandidateCount;
      const pct = a.inputVertexCount > 0 ? ((pruned / a.inputVertexCount) * 100).toFixed(2) : '0.00';
      pruneReadout.textContent = currentConfig.pruneSkyFloaters
        ? `Prune: ${pruned.toLocaleString()} splats (${pct}%)`
        : 'Prune: 0 splats (Off)';
      pruneReadout.classList.toggle('active', currentConfig.pruneSkyFloaters && pruned > 0);
      sourceEl.textContent = `${currentFile.name} · ${a.inputVertexCount.toLocaleString()} splats`;
      hudEl.textContent =
        `${viewMode === 'after' ? 'After' : 'Before'} · R=${a.shellRadius.toFixed(1)} · σ=${a.shellSigma.toFixed(2)} · ` +
        `+${currentConfig.shellSplatCount.toLocaleString()} sky` +
        (pruned > 0 ? ` · -${pruned.toLocaleString()} pruned` : '');
    }
    draw();
  }

  function rebuildSkyOverlay(ctx: FixSkyAnalysisContext): void {
    disposeGroup(shellGroup);
    disposeGroup(horizonGroup);

    const { analysis, config } = ctx;
    // Generate oriented sky-shell disks without any 2.0 scale clamp
    const preview = generateSkyShellPreviewSplats(analysis, config, 6000);
    const diskGeo = new T.CircleGeometry(1, 10);
    const diskMat = new T.MeshBasicMaterial({ side: T.DoubleSide });
    const instanced = new T.InstancedMesh(diskGeo, diskMat, preview.count);
    instanced.frustumCulled = false;

    const dummyPos = new T.Vector3();
    const dummyQuat = new T.Quaternion();
    const dummyScale = new T.Vector3(preview.sigma, preview.sigma, 1);
    const dummyMat = new T.Matrix4();
    const color = new T.Color();

    for (let i = 0; i < preview.count; i += 1) {
      const i3 = i * 3;
      const i4 = i * 4;
      dummyPos.set(preview.positions[i3], preview.positions[i3 + 1], preview.positions[i3 + 2]);
      // PLY rot_0..3 is wxyz; Three.js Quaternion is (x, y, z, w)
      dummyQuat.set(
        preview.rotationsWxyz[i4 + 1],
        preview.rotationsWxyz[i4 + 2],
        preview.rotationsWxyz[i4 + 3],
        preview.rotationsWxyz[i4]
      );
      dummyMat.compose(dummyPos, dummyQuat, dummyScale);
      instanced.setMatrixAt(i, dummyMat);
      color.setRGB(preview.colors[i3], preview.colors[i3 + 1], preview.colors[i3 + 2]);
      instanced.setColorAt(i, color);
    }
    instanced.instanceMatrix.needsUpdate = true;
    if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
    shellGroup.add(instanced);

    // Horizon guide ring at R * 0.92 in the pitched (e1, e2) plane
    const ringPts: T.Vector3[] = [];
    const ringR = analysis.shellRadius * 0.92;
    const { e1, e2 } = analysis.basis;
    const [cx, cy, cz] = analysis.center;
    const segs = 96;
    for (let s = 0; s <= segs; s += 1) {
      const a = (s / segs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      ringPts.push(
        new T.Vector3(
          cx + ringR * (ca * e1[0] + sa * e2[0]),
          cy + ringR * (ca * e1[1] + sa * e2[1]),
          cz + ringR * (ca * e1[2] + sa * e2[2])
        )
      );
    }
    const ringGeo = new T.BufferGeometry().setFromPoints(ringPts);
    const ringMat = new T.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.45
    });
    horizonGroup.add(new T.Line(ringGeo, ringMat));
  }

  function applyCameraPreset(preset: SkyCameraPreset): {
    preset: SkyCameraPreset;
    orbit: SkyCameraOrbit;
    position: Vec3;
    target: Vec3;
  } {
    applyingOrbitCommand = true;
    try {
      currentCameraPreset = preset;
      const r = Math.max(0.5, currentCtx?.analysis.sceneRadiusP99 ?? 10);
      if (preset === 'sky') {
        orbit.target.set(0, r * 0.85, 0);
        camera.position.set(0, r * 0.12, r * 0.65);
      } else if (preset === 'overview') {
        orbit.target.set(0, 0, 0);
        camera.position.set(r * 1.4, r * 1.15, r * 1.4);
      } else {
        orbit.target.set(0, r * 0.08, 0);
        camera.position.set(r * 0.9, r * 0.25, r * 1.15);
      }
      orbit.update();
      currentCameraOrbit = readCameraOrbit();
      lastCommittedTarget = [orbit.target.x, orbit.target.y, orbit.target.z];
      root.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach(btn => {
        btn.setAttribute('aria-pressed', String(btn.dataset.cam === preset));
      });
      draw();
      return {
        preset,
        orbit: { ...currentCameraOrbit },
        position: [camera.position.x, camera.position.y, camera.position.z],
        target: [orbit.target.x, orbit.target.y, orbit.target.z]
      };
    } finally {
      applyingOrbitCommand = false;
      orbitDirty = false;
    }
  }

  function applyCameraOrbit(
    next: SkyCameraOrbit,
    target?: Vec3
  ): {
    yaw: number;
    pitch: number;
    distance: number;
    position: Vec3;
    target: Vec3;
  } {
    if (!Number.isFinite(next.yaw) || !Number.isFinite(next.pitch) || !Number.isFinite(next.distance)) {
      throw new Error('setCameraOrbit requires finite yaw, pitch, and distance');
    }
    const clamped: SkyCameraOrbit = {
      yaw: next.yaw,
      pitch: Math.max(-MAX_ORBIT_PITCH, Math.min(MAX_ORBIT_PITCH, next.pitch)),
      distance: Math.max(MIN_ORBIT_DISTANCE, next.distance)
    };
    applyingOrbitCommand = true;
    try {
      if (target) {
        orbit.target.set(target[0], target[1], target[2]);
      }
      const targetVec: Vec3 = [orbit.target.x, orbit.target.y, orbit.target.z];
      const pos = computeCameraPositionFromOrbit(clamped, targetVec);
      camera.position.set(pos[0], pos[1], pos[2]);
      orbit.update();
      currentCameraPreset = null;
      currentCameraOrbit = readCameraOrbit();
      lastCommittedTarget = [orbit.target.x, orbit.target.y, orbit.target.z];
      root.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach(btn => {
        btn.setAttribute('aria-pressed', 'false');
      });
      draw();
      return {
        ...currentCameraOrbit,
        position: [camera.position.x, camera.position.y, camera.position.z],
        target: [orbit.target.x, orbit.target.y, orbit.target.z]
      };
    } finally {
      applyingOrbitCommand = false;
      orbitDirty = false;
    }
  }

  function applyWorldOrientation(ctx: FixSkyAnalysisContext, reframeCamera: boolean): void {
    const up = ctx.config.upVector ?? [0, -1, 0];
    const upVec = new T.Vector3(up[0], up[1], up[2]).normalize();
    const targetUp = new T.Vector3(0, 1, 0);
    // Avoid 180-deg ambiguity by rotating around X when up is opposite +Y
    if (upVec.dot(targetUp) < -0.9999) {
      worldGroup.quaternion.setFromAxisAngle(new T.Vector3(1, 0, 0), Math.PI);
    } else {
      worldGroup.quaternion.setFromUnitVectors(upVec, targetUp);
    }

    const c = new T.Vector3(...ctx.analysis.center);
    c.applyQuaternion(worldGroup.quaternion);
    worldGroup.position.copy(c).negate();

    const r = Math.max(0.5, ctx.analysis.sceneRadiusP99);
    camera.near = Math.max(0.01, r * 0.005);
    camera.far = Math.max(20000, ctx.analysis.shellRadius * 4);
    camera.updateProjectionMatrix();

    if (reframeCamera) {
      applyCameraPreset('horizon');
    }
  }

  async function runAnalysis(reframeCamera = false): Promise<FixSkyAnalysisContext> {
    if (!currentFile) throw new Error('Load a .ply file first');
    const targetFile = currentFile;
    const targetFileToken = currentFileToken;
    const targetConfig = normalizeFixSkyConfig(currentConfig);
    const epoch = ++analysisEpoch;
    setError('');
    hudEl.textContent = 'Analyzing…';

    const source = byteSourceFromBlob(targetFile);
    const ctx = await analyzeFixSky(source, targetConfig, {
      onProgress: f => {
        if (!disposed && epoch === analysisEpoch) {
          hudEl.textContent = `Analyzing ${Math.round(f * 100)}%…`;
        }
      }
    });
    if (
      disposed ||
      epoch !== analysisEpoch ||
      currentFile !== targetFile ||
      currentFileToken !== targetFileToken ||
      !fixSkyConfigsEqual(currentConfig, targetConfig)
    ) {
      return ctx;
    }

    const sampled = await sampleFixSkyPreviewSplats(source, ctx, { sampleLimit: 60_000 });
    if (
      disposed ||
      epoch !== analysisEpoch ||
      currentFile !== targetFile ||
      currentFileToken !== targetFileToken ||
      !fixSkyConfigsEqual(currentConfig, targetConfig)
    ) {
      return ctx;
    }

    currentCtx = ctx;
    currentCtxSnapshot = {
      file: targetFile,
      fileToken: targetFileToken,
      config: targetConfig,
      ctx
    };
    disposeGroup(retainedGroup);
    disposeGroup(prunedGroup);

    const keepPos: number[] = [];
    const keepCol: number[] = [];
    const prunePos: number[] = [];
    for (let i = 0; i < sampled.count; i += 1) {
      const i3 = i * 3;
      if (sampled.prunedFlags[i]) {
        prunePos.push(sampled.positions[i3], sampled.positions[i3 + 1], sampled.positions[i3 + 2]);
      } else {
        keepPos.push(sampled.positions[i3], sampled.positions[i3 + 1], sampled.positions[i3 + 2]);
        keepCol.push(sampled.colors[i3], sampled.colors[i3 + 1], sampled.colors[i3 + 2]);
      }
    }

    const ptSize = Math.max(0.04, ctx.analysis.sceneRadiusP99 * 0.014);
    if (keepPos.length > 0) {
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(keepPos, 3));
      geo.setAttribute('color', new T.Float32BufferAttribute(keepCol, 3));
      retainedGroup.add(
        new T.Points(
          geo,
          new T.PointsMaterial({ size: ptSize, vertexColors: true, sizeAttenuation: true })
        )
      );
    }

    if (prunePos.length > 0) {
      const pGeo = new T.BufferGeometry();
      pGeo.setAttribute('position', new T.Float32BufferAttribute(prunePos, 3));
      prunedGroup.add(
        new T.Points(
          pGeo,
          new T.PointsMaterial({
            size: 10,
            sizeAttenuation: false,
            color: 0xff3855,
            depthTest: false
          })
        )
      );
      prunedGroup.children[0].renderOrder = 20;
    }

    rebuildSkyOverlay(ctx);
    applyWorldOrientation(ctx, reframeCamera || !hasFramedSource);
    hasFramedSource = true;
    syncControlsFromConfig();
    updateVisibilityAndHud();
    return ctx;
  }

  async function loadPlyFile(file: File): Promise<FixSkyAnalysisContext> {
    currentFile = file;
    currentFileToken = ++fileEpoch;
    invalidateAnalysisContext();
    lastSummary = null;
    hasFramedSource = false;
    setBusy(false);
    return runAnalysis(true);
  }

  async function loadDemo(): Promise<FixSkyAnalysisContext> {
    const bytes = buildFixSkyDemoPly();
    const demoFile = new File([bytes as BlobPart], 'table-rock-demo.ply', {
      type: 'application/octet-stream'
    });
    return loadPlyFile(demoFile);
  }

  async function bakeOutput(download: boolean): Promise<FixSkyResultSummary> {
    if (!currentFile) throw new Error('Load a .ply file first');
    if (busy) throw new Error('Bake already in progress');
    // Bind bake/export to an immutable validated snapshot of (file, token, config)
    const targetFile = currentFile;
    const targetFileToken = currentFileToken;
    const targetConfig = normalizeFixSkyConfig(currentConfig);
    setBusy(true);
    setError('');
    try {
      let ctx: FixSkyAnalysisContext;
      if (
        currentCtxSnapshot &&
        currentCtxSnapshot.file === targetFile &&
        currentCtxSnapshot.fileToken === targetFileToken &&
        fixSkyConfigsEqual(currentCtxSnapshot.config, targetConfig)
      ) {
        ctx = currentCtxSnapshot.ctx;
      } else {
        hudEl.textContent = 'Analyzing…';
        ctx = await analyzeFixSky(byteSourceFromBlob(targetFile), targetConfig, {
          onProgress: f => {
            if (!disposed) hudEl.textContent = `Analyzing ${Math.round(f * 100)}%…`;
          }
        });
        if (
          !disposed &&
          currentFile === targetFile &&
          currentFileToken === targetFileToken &&
          fixSkyConfigsEqual(currentConfig, targetConfig)
        ) {
          currentCtx = ctx;
          currentCtxSnapshot = {
            file: targetFile,
            fileToken: targetFileToken,
            config: targetConfig,
            ctx
          };
        }
      }
      hudEl.textContent = 'Baking .PLY…';
      const { blob, summary } = await bakeFixSkyBlob(targetFile, targetConfig, {
        analysisContext: ctx,
        onProgress: f => {
          if (!disposed) hudEl.textContent = `Baking ${Math.round(f * 100)}%…`;
        }
      });
      lastSummary = summary;
      const outFile = new File([blob], fixedOutputName(targetFile.name), {
        type: 'application/octet-stream'
      });

      if (download) {
        const url = URL.createObjectURL(outFile);
        const a = document.createElement('a');
        a.href = url;
        a.download = outFile.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        hudEl.textContent = `Downloaded ${outFile.name} (${summary.outputVertexCount.toLocaleString()} splats)`;
      } else {
        host.addTrayFile(outFile);
        hudEl.textContent = `Sent ${outFile.name} → Tray`;
      }
      return summary;
    } finally {
      setBusy(false);
    }
  }

  // Typed ToolCommandRegistry surface (window.splatTools.sky)
  const schemas: Record<string, JsonSchemaProperty> = {
    getState: { type: 'object', properties: {} },
    loadDemo: { type: 'object', properties: {} },
    loadFile: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        addToTray: { type: 'boolean' }
      }
    },
    loadTray: {
      type: 'object',
      properties: { name: { type: 'string' } }
    },
    setConfig: FIX_SKY_CONFIG_V1_SCHEMA,
    setViewMode: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['before', 'after'] } },
      required: ['mode']
    },
    setCameraPreset: {
      type: 'object',
      properties: { preset: { type: 'string', enum: SKY_CAMERA_PRESETS } },
      required: ['preset']
    },
    setCameraOrbit: {
      type: 'object',
      properties: {
        yaw: { type: 'number' },
        pitch: { type: 'number', minimum: -Math.PI / 2, maximum: Math.PI / 2 },
        distance: { type: 'number', minimum: MIN_ORBIT_DISTANCE },
        target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }
      },
      required: ['yaw', 'pitch', 'distance']
    },
    resetCamera: { type: 'object', properties: {} },
    analyze: { type: 'object', properties: {} },
    bakeToTray: { type: 'object', properties: {} },
    downloadFixedPly: { type: 'object', properties: {} }
  };

  function findTrayPly(nameFilter: string | null): File {
    const match = host
      .getTrayFiles()
      .find(f => /\.ply$/i.test(f.name) && (!nameFilter || f.name.toLowerCase().includes(nameFilter)));
    if (!match) throw new Error('No .ply file in Tray');
    return match;
  }

  const registry = createCommandRegistry('sky', [
    {
      name: 'getState',
      title: 'Get Fix Sky State',
      description: 'Return active config, analysis summary, view mode, camera preset, and last bake summary.',
      readOnly: true,
      agent: true,
      inputSchema: schemas.getState,
      run: () =>
        structuredClone({
          sourceName: currentFile?.name ?? null,
          viewMode,
          cameraPreset: currentCameraPreset,
          cameraOrbit: currentCameraOrbit,
          cameraTarget: [orbit.target.x, orbit.target.y, orbit.target.z] as Vec3,
          config: currentConfig,
          analysis: currentCtx?.analysis ?? null,
          lastSummary
        })
    },
    {
      name: 'loadDemo',
      title: 'Load Demo Scene',
      description: 'Load synthetic Table Rock + sky floaters demo PLY.',
      agent: true,
      inputSchema: schemas.loadDemo,
      run: async () => (await loadDemo()).analysis
    },
    {
      name: 'loadFile',
      title: 'Load .PLY File',
      description: 'Load a .ply File (from file picker/drop) or by name from the shared File Tray.',
      agent: true,
      inputSchema: schemas.loadFile,
      run: async args => {
        if (args?.file instanceof File) {
          if (!/\.ply$/i.test(args.file.name)) {
            throw new Error('Select or drop a binary .ply file');
          }
          if (args.addToTray !== false) host.addTrayFile(args.file);
          return (await loadPlyFile(args.file)).analysis;
        }
        const nameFilter = typeof args?.name === 'string' ? args.name.toLowerCase() : null;
        return (await loadPlyFile(findTrayPly(nameFilter))).analysis;
      }
    },
    {
      name: 'loadTray',
      title: 'Load .PLY from File Tray',
      description: 'Load the first matching .ply file from the shared File Tray.',
      agent: true,
      inputSchema: schemas.loadTray,
      run: async args => {
        const nameFilter = typeof args?.name === 'string' ? args.name.toLowerCase() : null;
        return (await loadPlyFile(findTrayPly(nameFilter))).analysis;
      }
    },
    {
      name: 'setConfig',
      title: 'Update Fix Sky Config',
      description: 'Update Fix Sky configuration fields and refresh analysis/preview.',
      agent: true,
      inputSchema: schemas.setConfig,
      run: async args => {
        const prevUp = currentConfig.upVector;
        currentConfig = normalizeFixSkyConfig({ ...currentConfig, ...(args as Partial<FixSkyConfigV1>) });
        invalidateAnalysisContext();
        syncControlsFromConfig();
        if (!currentFile) return null;
        const upChanged =
          prevUp?.[0] !== currentConfig.upVector?.[0] ||
          prevUp?.[1] !== currentConfig.upVector?.[1] ||
          prevUp?.[2] !== currentConfig.upVector?.[2];
        const ctx = await runAnalysis(upChanged);
        return ctx.analysis;
      }
    },
    {
      name: 'setViewMode',
      title: 'Set Before/After View',
      description: 'Switch preview between before and after Fix Sky.',
      agent: true,
      inputSchema: schemas.setViewMode,
      run: args => {
        const mode = args?.mode === 'before' ? 'before' : 'after';
        viewMode = mode;
        syncControlsFromConfig();
        updateVisibilityAndHud();
        return { viewMode };
      }
    },
    {
      name: 'setCameraPreset',
      title: 'Set Camera Preset',
      description: 'Move preview camera to a named preset (horizon, sky, or overview).',
      agent: true,
      inputSchema: schemas.setCameraPreset,
      run: args => {
        const raw = typeof args?.preset === 'string' ? args.preset : 'horizon';
        const preset: SkyCameraPreset = SKY_CAMERA_PRESETS.includes(raw as SkyCameraPreset)
          ? (raw as SkyCameraPreset)
          : 'horizon';
        return applyCameraPreset(preset);
      }
    },
    {
      name: 'setCameraOrbit',
      title: 'Set Camera Orbit',
      description: 'Set preview camera spherical orbit ({ yaw, pitch, distance }) around the orbit target.',
      agent: true,
      inputSchema: schemas.setCameraOrbit,
      run: args => {
        const yaw = typeof args?.yaw === 'number' ? args.yaw : Number.NaN;
        const pitch = typeof args?.pitch === 'number' ? args.pitch : Number.NaN;
        const distance = typeof args?.distance === 'number' ? args.distance : Number.NaN;
        const rawTarget = args?.target;
        const target: Vec3 | undefined =
          Array.isArray(rawTarget) &&
          rawTarget.length === 3 &&
          rawTarget.every(v => typeof v === 'number' && Number.isFinite(v))
            ? [rawTarget[0], rawTarget[1], rawTarget[2]]
            : undefined;
        return applyCameraOrbit({ yaw, pitch, distance }, target);
      }
    },
    {
      name: 'resetCamera',
      title: 'Reset Camera',
      description: 'Reset preview camera to the default horizon framing.',
      agent: true,
      inputSchema: schemas.resetCamera,
      run: () => applyCameraPreset('horizon')
    },
    {
      name: 'analyze',
      title: 'Analyze Scene',
      description: 'Re-run Fix Sky streaming analysis on the active .ply.',
      agent: true,
      inputSchema: schemas.analyze,
      run: async () => (await runAnalysis(false)).analysis
    },
    {
      name: 'bakeToTray',
      title: 'Bake and Send to File Tray',
      description: 'Bake the Fix Sky .ply locally and add it to the shared File Tray.',
      agent: true,
      inputSchema: schemas.bakeToTray,
      run: () => bakeOutput(false)
    },
    {
      name: 'downloadFixedPly',
      title: 'Download Fixed .PLY',
      description: 'Bake the Fix Sky .ply locally and trigger browser download.',
      agent: true,
      inputSchema: schemas.downloadFixedPly,
      run: () => bakeOutput(true)
    }
  ]);

  const unregisterCommands = host.registerToolCommands('sky', registry);

  function invoke(name: string, args: Record<string, unknown> = {}): void {
    setError('');
    void registry.run(name, args).catch(setError);
  }

  // UI event bindings — all actions route through ToolCommandRegistry
  get('[data-sky-panel]').addEventListener('click', e => {
    const target = e.target as HTMLElement;
    const viewBtn = target.closest<HTMLButtonElement>('[data-view]');
    if (viewBtn) {
      invoke('setViewMode', { mode: viewBtn.dataset.view });
      return;
    }
    const camBtn = target.closest<HTMLButtonElement>('[data-cam]');
    if (camBtn) {
      invoke('setCameraPreset', { preset: camBtn.dataset.cam });
      return;
    }
    const actionBtn = target.closest<HTMLButtonElement>('[data-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.action!;
    if (action === 'flipUp') {
      const nextUp: Vec3 = (currentConfig.upVector?.[1] ?? -1) < 0 ? [0, 1, 0] : [0, -1, 0];
      invoke('setConfig', { upVector: nextUp });
      return;
    }
    invoke(action);
  });

  styleSelect.addEventListener('change', () => {
    invoke('setConfig', { style: styleSelect.value as FixSkyStyle });
  });

  pruneCheck.addEventListener('change', () => {
    invoke('setConfig', { pruneSkyFloaters: pruneCheck.checked });
  });

  root.querySelectorAll<HTMLInputElement>('input[type="range"][data-key]').forEach(slider => {
    const key = slider.dataset.key!;
    const out = root.querySelector<HTMLElement>(`[data-out="${key}"]`);
    slider.addEventListener('input', () => {
      if (!out) return;
      const v = slider.valueAsNumber;
      if (key === 'horizonPitchDeg') out.textContent = `${v.toFixed(1)}°`;
      else if (key === 'pruneDistanceMultiplier') out.textContent = `${v.toFixed(2)}×`;
      else out.textContent = v.toFixed(2);
    });
    slider.addEventListener('change', () => {
      invoke('setConfig', { [key]: slider.valueAsNumber });
    });
  });

  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (!f) return;
    invoke('loadFile', { file: f, addToTray: true });
  });

  // Drag-and-drop directly onto viewport — routed through ToolCommandRegistry
  const onDragOver = (e: DragEvent) => {
    e.preventDefault();
    viewEl.classList.add('drag-over');
  };
  const onDragLeave = () => viewEl.classList.remove('drag-over');
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    viewEl.classList.remove('drag-over');
    const files = Array.from(e.dataTransfer?.files ?? []);
    const ply = files.find(f => /\.ply$/i.test(f.name));
    if (!ply) {
      setError('Drop a binary .ply file');
      return;
    }
    invoke('loadFile', { file: ply, addToTray: true });
  };
  viewEl.addEventListener('dragover', onDragOver);
  viewEl.addEventListener('dragleave', onDragLeave);
  viewEl.addEventListener('drop', onDrop);

  // Initial load: prefer Tray .ply if already present, otherwise load synthetic demo
  syncControlsFromConfig();
  const initialTrayPly = host.getTrayFiles().find(f => /\.ply$/i.test(f.name));
  if (initialTrayPly) {
    invoke('loadTray', { name: initialTrayPly.name });
  } else {
    invoke('loadDemo');
  }

  return () => {
    disposed = true;
    unregisterCommands();
    layoutObs.disconnect();
    viewObs.disconnect();
    window.removeEventListener('resize', fitStudioHeight);
    viewEl.removeEventListener('dragover', onDragOver);
    viewEl.removeEventListener('dragleave', onDragLeave);
    viewEl.removeEventListener('drop', onDrop);
    orbit.removeEventListener('start', onOrbitStart);
    orbit.removeEventListener('change', onOrbitChange);
    orbit.removeEventListener('end', onOrbitEnd);
    orbit.dispose();
    [retainedGroup, prunedGroup, shellGroup, horizonGroup].forEach(disposeGroup);
    renderer.dispose();
    root.replaceChildren();
  };
}
