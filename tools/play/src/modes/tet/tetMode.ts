import * as THREE from 'three';
import { createWorld, type SoftBody, type World } from 'nedo-web-sim';
import {
  createGeometryFromTetMesh,
  createThreeBinding,
  type ThreeBinding
} from 'nedo-web-sim/three';
import {
  createCancelledController,
  type PlayModeController,
  type PlayModeHost
} from '../../runtime/modeTypes';
import { parseSplatFile } from '../../splat/loaders';
import type {
  TetCageData,
  TetMaterialPresetId,
  TetProceduralSplatId,
  TetSplatCloud
} from './types';
import { TET_MATERIAL_PRESETS, TET_MATERIAL_PRESET_ORDER } from './presets';
import { buildTetCageForCloud } from './tetCage';
import { embedSplatsInTetCage } from './barycentricEmbed';
import { createProceduralTetSplat, normalizeTetSplatCloud } from './proceduralSplats';
import { SoftBodyGrabController } from './grabController';
import {
  TetSplatDeformRenderer,
  type TetSplatRenderOptions
} from './TetSplatDeformRenderer';

interface ActiveTetObject {
  cloud: TetSplatCloud;
  cage: TetCageData;
  body: SoftBody;
  splatRenderer: TetSplatDeformRenderer;
  grabController: SoftBodyGrabController;
  cageWireMesh: THREE.Mesh;
  cageWireBinding: ThreeBinding;
  restPositions: Float32Array;
}

const FIXED_DT = 1 / 300;
const MAX_SUBSTEPS = 5;
const DROP_HEIGHT_BASE = 0.52;

const OBJECT_LABELS: Record<TetProceduralSplatId, string> = {
  'gummy-bear': 'Gummy Bear',
  'jelly-torus': 'Jelly Torus',
  'marbled-orb': 'Marbled Orb',
  'layered-cube': 'Layered Cube'
};

export async function createTetMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, hudContainer } = host;
  const { scene, camera, orbit, renderer, device, canvas, weightsAsset } = runtime;
  if (!device) {
    throw new Error('Squish mode requires WebGPU compute.');
  }

  host.setStatus('Initializing NeDO Soft-Body solver…');
  const isMobile = runtime.gpuProfile === 'mobile';
  const world: World = await createWorld({
    device,
    weights: weightsAsset.bytes,
    backend: 'webgpu',
    precision: weightsAsset.precision,
    gravity: [0, -9.81, 0],
    fixedDt: FIXED_DT,
    maxSubsteps: isMobile ? 4 : MAX_SUBSTEPS,
    solverIterations: isMobile ? 4 : 5,
    contact: {
      dat: true,
      tetInversionGuard: true,
      tetMinJacobian: 0.08,
      selfContact: false,
      bodyContactRadius: 0.004,
      bodyContactStiffness: 1800
    },
    preloadPipelines: isMobile ? [] : ['tet']
  });
  if (isMobile) {
    await world.warmPipelines(['tet']);
  }
  if (host.isCancelled()) {
    world.dispose();
    return createCancelledController('tet', 'Squish');
  }

  world.addCollider({ type: 'plane', normal: [0, 1, 0], offset: 0, friction: 0.65, label: 'floor' });
  world.addCollider({ type: 'plane', normal: [1, 0, 0], offset: -1.4, friction: 0.3, label: 'wall-left' });
  world.addCollider({ type: 'plane', normal: [-1, 0, 0], offset: -1.4, friction: 0.3, label: 'wall-right' });
  world.addCollider({ type: 'plane', normal: [0, 0, 1], offset: -1.4, friction: 0.3, label: 'wall-back' });
  world.addCollider({ type: 'plane', normal: [0, 0, -1], offset: -1.4, friction: 0.3, label: 'wall-front' });

  // Studio floor + polar grid + landing ring
  const studioGroup = new THREE.Group();
  studioGroup.name = 'PlayTetStudio';

  const floorGeo = new THREE.CircleGeometry(2.6, 64);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x0e1422,
    roughness: 0.88,
    metalness: 0.08
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.position.y = -0.001;
  studioGroup.add(floor);

  const grid = new THREE.GridHelper(3.2, 24, 0x26364f, 0x151e30);
  grid.position.y = 0.0005;
  studioGroup.add(grid);

  const ringGeo = new THREE.RingGeometry(0.28, 0.295, 64);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.24,
    side: THREE.DoubleSide
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.position.y = 0.001;
  studioGroup.add(ring);

  scene.add(studioGroup);

  runtime.configureCamera([0.0, 0.58, 1.38], [0, 0.24, 0], {
    fov: 42,
    near: 0.05,
    far: 30,
    minDistance: 0.45,
    maxDistance: 4.5,
    maxPolarAngle: Math.PI * 0.495,
    dampingFactor: 0.07
  });

  let active: ActiveTetObject | null = null;
  let currentPreset: TetMaterialPresetId = 'jelly';
  let currentObjectId: TetProceduralSplatId = 'gummy-bear';
  let customCloud: TetSplatCloud | null = null;
  let cageResolution = 5;
  let paused = false;
  let showCage = false;
  let accumulator = 0;
  let disposed = false;

  const renderOptions: TetSplatRenderOptions = {
    splatScale: 1.0,
    useCovDeform: true,
    strainHeatmapMix: 0.0
  };

  hudContainer.innerHTML = `
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn active" data-tet-obj="gummy-bear">Gummy Bear</button>
      <button type="button" class="play-btn" data-tet-obj="jelly-torus">Jelly Torus</button>
      <button type="button" class="play-btn" data-tet-obj="marbled-orb">Marbled Orb</button>
      <button type="button" class="play-btn" data-tet-obj="layered-cube">Layered Cube</button>
    </div>
    <div class="ui-group glass play-group">
      ${TET_MATERIAL_PRESET_ORDER.map(
        (id) =>
          `<button type="button" class="play-btn${id === currentPreset ? ' active' : ''}" data-tet-mat="${id}">${TET_MATERIAL_PRESETS[id].label}</button>`
      ).join('')}
    </div>
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn primary" data-tet-action="drop">Drop</button>
      <button type="button" class="play-btn" data-tet-action="bounce">Bounce</button>
      <button type="button" class="play-btn" data-tet-action="toss">Toss</button>
      <button type="button" class="play-btn active" data-tet-action="cov">Cov Σ'</button>
      <button type="button" class="play-btn" data-tet-action="cage">Cage</button>
      <button type="button" class="play-btn" data-tet-action="pause">Pause</button>
      <label class="ui-inline play-label">Strain<input type="range" min="0" max="1" step="0.05" value="0" data-tet-strain /></label>
      <label class="ui-inline play-label">Scale<input type="range" min="0.5" max="1.8" step="0.05" value="1" data-tet-scale /></label>
      <label class="ui-inline play-label">Cage Res<input type="range" min="3" max="8" step="1" value="5" data-tet-res /></label>
    </div>
  `;

  const strainInput = hudContainer.querySelector<HTMLInputElement>('[data-tet-strain]')!;
  const scaleInput = hudContainer.querySelector<HTMLInputElement>('[data-tet-scale]')!;
  const resInput = hudContainer.querySelector<HTMLInputElement>('[data-tet-res]')!;
  const covBtn = hudContainer.querySelector<HTMLButtonElement>('[data-tet-action="cov"]')!;
  const cageBtn = hudContainer.querySelector<HTMLButtonElement>('[data-tet-action="cage"]')!;
  const pauseBtn = hudContainer.querySelector<HTMLButtonElement>('[data-tet-action="pause"]')!;

  const setActive = (selector: string, attr: string, value: string) => {
    hudContainer.querySelectorAll<HTMLButtonElement>(selector).forEach((b) => {
      b.classList.toggle('active', b.getAttribute(attr) === value);
    });
  };

  const getStatusParts = (): string[] => {
    if (!active) return ['Squish', 'Initializing…'];
    const name = customCloud ? active.cloud.name : OBJECT_LABELS[currentObjectId];
    return [
      'Squish',
      name,
      `${(active.cloud.count / 1000).toFixed(1)}k splats`,
      `${active.cage.tetCount} tets`,
      TET_MATERIAL_PRESETS[currentPreset].label,
      `WebGPU ${world.precision}`
    ];
  };

  const refreshStatus = () => {
    if (!disposed) host.setStatus(getStatusParts().join(' · '));
  };

  const syncHud = () => {
    setActive('[data-tet-obj]', 'data-tet-obj', customCloud ? '' : currentObjectId);
    setActive('[data-tet-mat]', 'data-tet-mat', currentPreset);
    covBtn.classList.toggle('active', Boolean(renderOptions.useCovDeform));
    cageBtn.classList.toggle('active', showCage);
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    pauseBtn.classList.toggle('active', paused);
    strainInput.value = String(renderOptions.strainHeatmapMix ?? 0);
    scaleInput.value = String(renderOptions.splatScale ?? 1);
    resInput.value = String(cageResolution);
  };

  const disposeActiveObject = () => {
    if (!active) return;
    const old = active;
    active = null;

    old.grabController.dispose();
    scene.remove(old.grabController.gizmoGroup);

    old.cageWireBinding.dispose();
    scene.remove(old.cageWireMesh);
    old.cageWireMesh.geometry.dispose();
    (old.cageWireMesh.material as THREE.Material).dispose();

    scene.remove(old.splatRenderer.mesh);
    old.splatRenderer.dispose();

    world.removeBody(old.body);
  };

  const spawnCloud = (cloud: TetSplatCloud) => {
    disposeActiveObject();

    const cage = buildTetCageForCloud(cloud, {
      mode: 'conforming',
      resolution: cageResolution,
      paddingFraction: 0.08
    });
    const binding = embedSplatsInTetCage(cloud, cage);

    const spec = TET_MATERIAL_PRESETS[currentPreset];
    const body = world.addSoftBody({
      positions: cage.positions,
      tetrahedra: cage.tetrahedra,
      material: spec.material,
      fixInvertedRestTets: true,
      selfContact: false,
      renderExport: true,
      label: cloud.name
    });

    world.step(1);

    const splatRenderer = new TetSplatDeformRenderer(renderer, device, cloud, cage, binding);
    scene.add(splatRenderer.mesh);

    const wireGeo = createGeometryFromTetMesh(cage.positions, cage.tetrahedra);
    const wireMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
      transparent: true,
      opacity: 0.38,
      depthTest: true
    });
    const cageWireMesh = new THREE.Mesh(wireGeo, wireMat);
    cageWireMesh.visible = showCage;
    cageWireMesh.renderOrder = 20;
    scene.add(cageWireMesh);

    const cageWireBinding = createThreeBinding({
      renderer,
      world,
      body,
      mesh: cageWireMesh,
      syncNormals: false
    });

    const grabController = new SoftBodyGrabController(body, cage);
    scene.add(grabController.gizmoGroup);

    active = {
      cloud,
      cage,
      body,
      splatRenderer,
      grabController,
      cageWireMesh,
      cageWireBinding,
      restPositions: new Float32Array(cage.positions)
    };

    accumulator = 0;
    syncHud();
    refreshStatus();
  };

  const spawnProcedural = (id: TetProceduralSplatId) => {
    currentObjectId = id;
    customCloud = null;
    const cloud = createProceduralTetSplat(id, {
      targetCount: 14_000,
      baseY: DROP_HEIGHT_BASE
    });
    spawnCloud(cloud);
  };

  const applyMaterial = (id: TetMaterialPresetId) => {
    currentPreset = id;
    if (active) {
      active.body.setMaterial(TET_MATERIAL_PRESETS[id].material);
      active.body.wake();
    }
    syncHud();
    refreshStatus();
  };

  const setPaused = (next: boolean): boolean => {
    paused = next;
    syncHud();
    return paused;
  };

  const dropObject = (extraHeight = 0.24) => {
    if (!active) return;
    const shifted = new Float32Array(active.restPositions);
    for (let i = 1; i < shifted.length; i += 3) {
      shifted[i] += extraHeight;
    }
    active.body.reset(shifted);
    active.grabController.notifyReset(shifted);
    setPaused(false);
  };

  const bounceObject = () => {
    if (!active) return;
    active.body.wake();
    active.body.applyImpulse([0, 6.5, 0]);
    setPaused(false);
  };

  const tossObject = () => {
    if (!active) return;
    const angle = Math.random() * Math.PI * 2;
    active.body.wake();
    active.body.applyImpulse([Math.cos(angle) * 4.2, 5.2, Math.sin(angle) * 4.2]);
    setPaused(false);
  };

  const loadSplatFile = async (file: File): Promise<void> => {
    if (disposed) return;
    host.setStatus(`Parsing ${file.name}…`);
    const buf = await file.arrayBuffer();
    if (disposed) return;
    const parsed = parseSplatFile(buf, file.name, { normalize: false, flipY: false });
    const normalized = normalizeTetSplatCloud(
      {
        name: file.name.replace(/\.(ply|splat)$/i, ''),
        count: parsed.count,
        positions: parsed.positions,
        scales: parsed.scales,
        rotations: parsed.rotations,
        colors: parsed.colors,
        opacities: parsed.opacities
      },
      {
        targetExtent: 0.44,
        baseY: DROP_HEIGHT_BASE,
        maxSplats: 65_536,
        flipY: file.name.toLowerCase().endsWith('.ply')
      }
    );
    customCloud = normalized;
    spawnCloud(normalized);
  };

  // Pointer grab & yank
  const pointerNdc = new THREE.Vector2();
  const setPointerNdc = (ev: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
  };

  const onPointerDown = (ev: PointerEvent) => {
    if (disposed || ev.button !== 0 || !active) return;
    setPointerNdc(ev);
    const hit = active.grabController.tryGrab(pointerNdc, camera);
    if (hit) {
      orbit.enabled = false;
      canvas.setPointerCapture(ev.pointerId);
    }
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (disposed || !active?.grabController.isGrabbing) return;
    setPointerNdc(ev);
    active.grabController.moveGrab(pointerNdc, camera);
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (disposed || !active?.grabController.isGrabbing) return;
    active.grabController.release();
    orbit.enabled = true;
    if (canvas.hasPointerCapture(ev.pointerId)) {
      canvas.releasePointerCapture(ev.pointerId);
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (disposed || ev.target instanceof HTMLInputElement) return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      setPaused(!paused);
    } else if (ev.key === 'r' || ev.key === 'R') {
      dropObject(0.24);
    } else if (ev.key === 'c' || ev.key === 'C') {
      showCage = !showCage;
      if (active) active.cageWireMesh.visible = showCage;
      syncHud();
    }
  };

  const onHudClick = (ev: MouseEvent) => {
    if (disposed) return;
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn) return;

    const obj = btn.dataset.tetObj as TetProceduralSplatId | undefined;
    if (obj) {
      spawnProcedural(obj);
      return;
    }

    const mat = btn.dataset.tetMat as TetMaterialPresetId | undefined;
    if (mat) {
      applyMaterial(mat);
      return;
    }

    switch (btn.dataset.tetAction) {
      case 'drop':
        dropObject(0.24);
        break;
      case 'bounce':
        bounceObject();
        break;
      case 'toss':
        tossObject();
        break;
      case 'cov':
        renderOptions.useCovDeform = !renderOptions.useCovDeform;
        syncHud();
        break;
      case 'cage':
        showCage = !showCage;
        if (active) active.cageWireMesh.visible = showCage;
        syncHud();
        break;
      case 'pause':
        setPaused(!paused);
        break;
    }
  };

  const onStrainInput = () => {
    renderOptions.strainHeatmapMix = Number(strainInput.value);
  };
  const onScaleInput = () => {
    renderOptions.splatScale = Number(scaleInput.value);
  };
  const onResChange = () => {
    cageResolution = Math.max(3, Math.min(8, Math.round(Number(resInput.value))));
    if (customCloud) {
      spawnCloud(customCloud);
    } else {
      spawnProcedural(currentObjectId);
    }
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('keydown', onKeyDown);
  hudContainer.addEventListener('click', onHudClick);
  strainInput.addEventListener('input', onStrainInput);
  scaleInput.addEventListener('input', onScaleInput);
  resInput.addEventListener('change', onResChange);

  // Spawn initial Gummy Bear soft body
  spawnProcedural(currentObjectId);

  return {
    modeId: 'tet',
    label: 'Squish',
    stepFrame(dt, viewportWidth, viewportHeight) {
      if (disposed || !active) return;

      let substeps = 0;
      if (!paused) {
        const clampedDt = Math.min(0.05, Math.max(0.001, dt));
        accumulator = Math.min(accumulator + clampedDt, MAX_SUBSTEPS * FIXED_DT);
        substeps = Math.min(MAX_SUBSTEPS, Math.floor(accumulator / FIXED_DT));
        accumulator -= substeps * FIXED_DT;
      }

      const encoder = device.createCommandEncoder({ label: 'play-tet-frame' });

      if (substeps > 0) {
        world.encodeStep(encoder, substeps, { exportRender: true });
      }

      if (showCage) {
        active.cageWireBinding.update(encoder);
      }

      active.splatRenderer.encodeUpdate(
        encoder,
        active.body.getPositionBufferView(),
        camera,
        viewportWidth,
        viewportHeight,
        renderOptions,
        runtime.gpuTimer
      );

      device.queue.submit([encoder.finish()]);
      active.grabController.syncFromGpu();
    },
    loadSplatFile,
    getStatusParts,
    getSceneSlug() {
      return `squish-${customCloud ? active?.cloud.name ?? 'custom' : currentObjectId}`;
    },
    getState() {
      return {
        objectId: customCloud ? 'custom' : currentObjectId,
        objectName: active?.cloud.name ?? currentObjectId,
        material: currentPreset,
        splatCount: active?.cloud.count ?? 0,
        tetCount: active?.cage.tetCount ?? 0,
        vertexCount: active?.cage.vertexCount ?? 0,
        cageResolution,
        showCage,
        paused,
        useCovDeform: Boolean(renderOptions.useCovDeform),
        strainHeatmapMix: renderOptions.strainHeatmapMix ?? 0,
        splatScale: renderOptions.splatScale ?? 1,
        precision: world.precision
      };
    },
    setPaused,
    async readTelemetry() {
      const [bodies, diagnostics] = await Promise.all([
        world.readTelemetry(),
        world.readDiagnostics()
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
        case 'setTetObject': {
          const obj = String(args?.object ?? 'gummy-bear') as TetProceduralSplatId;
          if (!(obj in OBJECT_LABELS)) {
            return { ok: false, error: `Unknown tet object "${obj}"` };
          }
          spawnProcedural(obj);
          return {
            ok: true,
            objectId: obj,
            splatCount: active?.cloud.count ?? 0,
            tetCount: active?.cage.tetCount ?? 0
          };
        }
        case 'setTetMaterial': {
          const mat = String(args?.material ?? 'jelly') as TetMaterialPresetId;
          if (!(mat in TET_MATERIAL_PRESETS)) {
            return { ok: false, error: `Unknown tet material "${mat}"` };
          }
          applyMaterial(mat);
          return { ok: true, material: mat };
        }
        case 'setTetParams': {
          if (typeof args?.useCovDeform === 'boolean') {
            renderOptions.useCovDeform = args.useCovDeform;
          }
          if (typeof args?.showCage === 'boolean') {
            showCage = args.showCage;
            if (active) active.cageWireMesh.visible = showCage;
          }
          if (typeof args?.strainHeatmapMix === 'number') {
            renderOptions.strainHeatmapMix = Math.max(0, Math.min(1, args.strainHeatmapMix));
          }
          if (typeof args?.splatScale === 'number') {
            renderOptions.splatScale = Math.max(0.25, Math.min(2.5, args.splatScale));
          }
          if (typeof args?.cageResolution === 'number') {
            const nextRes = Math.max(3, Math.min(8, Math.round(args.cageResolution)));
            if (nextRes !== cageResolution) {
              cageResolution = nextRes;
              if (customCloud) spawnCloud(customCloud);
              else spawnProcedural(currentObjectId);
            }
          }
          syncHud();
          return {
            ok: true,
            useCovDeform: Boolean(renderOptions.useCovDeform),
            showCage,
            strainHeatmapMix: renderOptions.strainHeatmapMix ?? 0,
            splatScale: renderOptions.splatScale ?? 1,
            cageResolution
          };
        }
        case 'dropTet':
          dropObject(typeof args?.extraHeight === 'number' ? args.extraHeight : 0.24);
          return { ok: true };
        case 'bounceTet':
          bounceObject();
          return { ok: true };
        case 'tossTet':
          tossObject();
          return { ok: true };
        default:
          return { ok: false, error: `Unsupported tet command "${name}"` };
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
      strainInput.removeEventListener('input', onStrainInput);
      scaleInput.removeEventListener('input', onScaleInput);
      resInput.removeEventListener('change', onResChange);

      orbit.enabled = true;
      disposeActiveObject();

      scene.remove(studioGroup);
      floorGeo.dispose();
      floorMat.dispose();
      grid.dispose();
      ringGeo.dispose();
      ringMat.dispose();

      world.dispose();
      hudContainer.innerHTML = '';
    }
  };
}
