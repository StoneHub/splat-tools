import * as T from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  DEFAULT_FIX_SKY_CONFIG_V1,
  FIX_SKY_STYLES,
  createCommandRegistry,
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
  let currentFile: File | null = null;
  let currentConfig: FixSkyConfigV1 = normalizeFixSkyConfig(DEFAULT_FIX_SKY_CONFIG_V1);
  let currentCtx: FixSkyAnalysisContext | null = null;
  let lastSummary: FixSkyResultSummary | null = null;
  let viewMode: ViewMode = 'after';
  let hasFramedSource = false;

  const draw = () => {
    if (!disposed) renderer.render(scene, camera);
  };
  orbit.addEventListener('change', draw);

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
      orbit.target.set(0, r * 0.08, 0);
      camera.position.set(r * 0.9, r * 0.25, r * 1.15);
      orbit.update();
    }
  }

  async function runAnalysis(reframeCamera = false): Promise<FixSkyAnalysisContext> {
    if (!currentFile) throw new Error('Load a .ply file first');
    const epoch = ++analysisEpoch;
    setError('');
    hudEl.textContent = 'Analyzing…';

    const source = byteSourceFromBlob(currentFile);
    const ctx = await analyzeFixSky(source, currentConfig, {
      onProgress: f => {
        if (!disposed && epoch === analysisEpoch) {
          hudEl.textContent = `Analyzing ${Math.round(f * 100)}%…`;
        }
      }
    });
    if (disposed || epoch !== analysisEpoch) return ctx;

    const sampled = await sampleFixSkyPreviewSplats(source, ctx, { sampleLimit: 60_000 });
    if (disposed || epoch !== analysisEpoch) return ctx;

    currentCtx = ctx;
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
    setBusy(true);
    setError('');
    try {
      const ctx = currentCtx ?? (await runAnalysis(false));
      hudEl.textContent = 'Baking .PLY…';
      const { blob, summary } = await bakeFixSkyBlob(currentFile, currentConfig, {
        analysisContext: ctx,
        onProgress: f => {
          if (!disposed) hudEl.textContent = `Baking ${Math.round(f * 100)}%…`;
        }
      });
      lastSummary = summary;
      const outFile = new File([blob], fixedOutputName(currentFile.name), {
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
    loadTray: {
      type: 'object',
      properties: { name: { type: 'string' } }
    },
    setConfig: {
      type: 'object',
      properties: {
        style: { type: 'string', enum: FIX_SKY_STYLES },
        shellSplatCount: { type: 'integer', minimum: 64, maximum: 120000 },
        skirtElevationDeg: { type: 'number', minimum: -60, maximum: 0 },
        radiusMultiplier: { type: 'number', minimum: 1.5, maximum: 50 },
        horizonPitchDeg: { type: 'number', minimum: -45, maximum: 45 },
        hazeStrength: { type: 'number', minimum: 0, maximum: 1 },
        warmth: { type: 'number', minimum: -1, maximum: 1 },
        cloudSoftness: { type: 'number', minimum: 0, maximum: 1 },
        pruneSkyFloaters: { type: 'boolean' },
        pruneDistanceMultiplier: { type: 'number', minimum: 0.5, maximum: 5 },
        pruneSensitivity: { type: 'number', minimum: 0, maximum: 1 },
        upVector: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }
      }
    },
    setViewMode: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['before', 'after'] } },
      required: ['mode']
    },
    analyze: { type: 'object', properties: {} },
    bakeToTray: { type: 'object', properties: {} },
    downloadFixedPly: { type: 'object', properties: {} }
  };

  const registry = createCommandRegistry('sky', [
    {
      name: 'getState',
      title: 'Get Fix Sky State',
      description: 'Return active config, analysis summary, view mode, and last bake summary.',
      readOnly: true,
      agent: true,
      inputSchema: schemas.getState,
      run: () =>
        structuredClone({
          sourceName: currentFile?.name ?? null,
          viewMode,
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
      name: 'loadTray',
      title: 'Load .PLY from File Tray',
      description: 'Load the first matching .ply file from the shared File Tray.',
      agent: true,
      inputSchema: schemas.loadTray,
      run: async args => {
        const nameFilter = typeof args?.name === 'string' ? args.name.toLowerCase() : null;
        const match = host
          .getTrayFiles()
          .find(f => /\.ply$/i.test(f.name) && (!nameFilter || f.name.toLowerCase().includes(nameFilter)));
        if (!match) throw new Error('No .ply file in Tray');
        return (await loadPlyFile(match)).analysis;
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
        syncControlsFromConfig();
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

  // UI event bindings
  get('[data-sky-panel]').addEventListener('click', e => {
    const target = e.target as HTMLElement;
    const viewBtn = target.closest<HTMLButtonElement>('[data-view]');
    if (viewBtn) {
      invoke('setViewMode', { mode: viewBtn.dataset.view });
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
    host.addTrayFile(f);
    void loadPlyFile(f).catch(setError);
  });

  // Drag-and-drop directly onto viewport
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
    host.addTrayFile(ply);
    void loadPlyFile(ply).catch(setError);
  };
  viewEl.addEventListener('dragover', onDragOver);
  viewEl.addEventListener('dragleave', onDragLeave);
  viewEl.addEventListener('drop', onDrop);

  // Initial load: prefer Tray .ply if already present, otherwise load synthetic demo
  syncControlsFromConfig();
  const initialTrayPly = host.getTrayFiles().find(f => /\.ply$/i.test(f.name));
  if (initialTrayPly) {
    void loadPlyFile(initialTrayPly).catch(setError);
  } else {
    void loadDemo().catch(setError);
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
    orbit.dispose();
    [retainedGroup, prunedGroup, shellGroup, horizonGroup].forEach(disposeGroup);
    renderer.dispose();
    root.replaceChildren();
  };
}
