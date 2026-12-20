import * as THREE from 'three';
import {
  createGeometryFromCloth,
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
  ClothInteractionTool,
  ClothMaterialId,
  ClothMeshData,
  ClothScenePresetId,
  ClothSimulationParams,
  ClothSplatCloud,
  ClothStageObstacle,
  ClothVec3
} from './types';
import { CLOTH_SCENE_PRESETS } from './presets';
import { buildClothSplatBindings, fitSplatCloudToClothBounds } from './clothBinding';
import { generateProceduralClothSplats } from './proceduralCloth';
import { ClothSplatBinder } from './ClothSplatBinder';
import { ClothSplatRenderer } from './ClothSplatRenderer';
import { ClothSimulation } from './ClothSimulation';

const KEY_LIGHT_DIR: ClothVec3 = [0.5145, 0.7483, 0.4209];
const FILL_LIGHT_DIR: ClothVec3 = [-0.6396, 0.3198, -0.7];

export async function createClothMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, hudContainer } = host;
  const { scene, camera, orbit, renderer, device, canvas, weightsAsset } = runtime;
  if (!device) {
    throw new Error('Cloth mode requires WebGPU compute.');
  }

  host.setStatus('Initializing Splat Cloth solver…');
  const sim = new ClothSimulation(device, weightsAsset, runtime.gpuProfile);
  await sim.init();
  if (host.isCancelled()) {
    sim.dispose();
    return createCancelledController('cloth', 'Cloth');
  }

  const binder = new ClothSplatBinder(device);
  let splatRenderer: ClothSplatRenderer | null = null;
  let wireMesh: THREE.Mesh | null = null;
  let wireBinding: ThreeBinding | null = null;

  // Studio stage group (floor, grid, preset fixtures, obstacle orb, grab/tear gizmo)
  const studioGroup = new THREE.Group();
  studioGroup.name = 'PlayClothStudio';

  const floorGeo = new THREE.CircleGeometry(4.2, 64);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x0e1422,
    roughness: 0.88,
    metalness: 0.08
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.position.y = -0.001;
  studioGroup.add(floorMesh);

  const gridHelper = new THREE.GridHelper(6.0, 24, 0x26364f, 0x151e30);
  gridHelper.position.y = 0.0005;
  studioGroup.add(gridHelper);

  // Flagpole fixture
  const poleGroup = new THREE.Group();
  const metalMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.32,
    metalness: 0.78
  });
  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xd4a64a,
    roughness: 0.28,
    metalness: 0.82
  });
  const poleShaftGeo = new THREE.CylinderGeometry(0.018, 0.022, 2.02, 20);
  const poleShaft = new THREE.Mesh(poleShaftGeo, metalMat);
  poleShaft.position.set(-0.785, 1.01, 0);
  const poleBaseGeo = new THREE.CylinderGeometry(0.11, 0.13, 0.04, 24);
  const poleBase = new THREE.Mesh(poleBaseGeo, metalMat);
  poleBase.position.set(-0.785, 0.02, 0);
  const poleFinialGeo = new THREE.SphereGeometry(0.036, 18, 14);
  const poleFinial = new THREE.Mesh(poleFinialGeo, brassMat);
  poleFinial.position.set(-0.785, 2.04, 0);
  poleGroup.add(poleShaft, poleBase, poleFinial);
  studioGroup.add(poleGroup);

  // Curtain rail fixture
  const railGroup = new THREE.Group();
  const railBarGeo = new THREE.CylinderGeometry(0.014, 0.014, 1.92, 16);
  railBarGeo.rotateZ(Math.PI / 2);
  const railBar = new THREE.Mesh(railBarGeo, brassMat);
  railBar.position.set(0, 1.665, 0);
  const railPostGeo = new THREE.CylinderGeometry(0.016, 0.02, 1.68, 16);
  const railLeft = new THREE.Mesh(railPostGeo, metalMat);
  railLeft.position.set(-0.92, 0.84, 0);
  const railRight = new THREE.Mesh(railPostGeo, metalMat);
  railRight.position.set(0.92, 0.84, 0);
  railGroup.add(railBar, railLeft, railRight);
  studioGroup.add(railGroup);

  // Obstacle orb collider mesh
  const orbGeo = new THREE.SphereGeometry(1, 28, 20);
  const orbMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.35,
    metalness: 0.35
  });
  const orbMesh = new THREE.Mesh(orbGeo, orbMat);
  orbMesh.visible = false;
  studioGroup.add(orbMesh);

  // Grab / tear gizmo line
  const gizmoPositions = new Float32Array(6);
  const gizmoGeo = new THREE.BufferGeometry();
  gizmoGeo.setAttribute('position', new THREE.BufferAttribute(gizmoPositions, 3));
  const gizmoMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false });
  const gizmoLine = new THREE.Line(gizmoGeo, gizmoMat);
  gizmoLine.visible = false;
  gizmoLine.renderOrder = 40;
  studioGroup.add(gizmoLine);

  scene.add(studioGroup);

  let currentPresetId: ClothScenePresetId = 'flag';
  let currentTool: ClothInteractionTool = 'grab';
  let activeMesh: ClothMeshData = CLOTH_SCENE_PRESETS.flag.buildMesh();
  let customCloud: ClothSplatCloud | null = null;
  let activeLabel = 'Woven Flag';
  let activeSplatCount = 0;
  let paused = false;
  let tearCount = 0;
  let disposed = false;

  let obstacle: ClothStageObstacle = {
    enabled: CLOTH_SCENE_PRESETS.flag.defaultObstacle.enabled,
    center: [...CLOTH_SCENE_PRESETS.flag.defaultObstacle.center] as ClothVec3,
    radius: CLOTH_SCENE_PRESETS.flag.defaultObstacle.radius
  };

  const params: ClothSimulationParams = {
    windSpeed: CLOTH_SCENE_PRESETS.flag.defaultWindSpeed,
    windAngleDeg: CLOTH_SCENE_PRESETS.flag.defaultWindAngleDeg,
    gustsEnabled: true,
    relightStrength: 0.85,
    splatScale: 1.0,
    showWireframe: false,
    obstacleEnabled: obstacle.enabled,
    material: CLOTH_SCENE_PRESETS.flag.defaultMaterial
  };

  hudContainer.innerHTML = `
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn active" data-cloth-preset="flag">Flag</button>
      <button type="button" class="play-btn" data-cloth-preset="curtain">Curtain</button>
      <button type="button" class="play-btn" data-cloth-preset="drape">Drape</button>
    </div>
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn active" data-cloth-tool="grab">Grab</button>
      <button type="button" class="play-btn" data-cloth-tool="tear">Tear</button>
      <button type="button" class="play-btn" data-cloth-tool="orbit">Orbit</button>
      <button type="button" class="play-btn" data-cloth-mat="silk">Silk</button>
      <button type="button" class="play-btn active" data-cloth-mat="cotton">Cotton</button>
      <button type="button" class="play-btn" data-cloth-mat="denim">Denim</button>
      <button type="button" class="play-btn" data-cloth-mat="canvas">Canvas</button>
    </div>
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn primary" data-cloth-action="gust">Gust</button>
      <button type="button" class="play-btn" data-cloth-action="pin">Unpin</button>
      <button type="button" class="play-btn" data-cloth-action="obstacle">Orb</button>
      <button type="button" class="play-btn" data-cloth-action="wire">Wire</button>
      <button type="button" class="play-btn" data-cloth-action="pause">Pause</button>
      <button type="button" class="play-btn" data-cloth-action="reset">Reset</button>
      <label class="ui-inline play-label">Wind<input type="range" min="0" max="14" step="0.2" value="6" data-cloth-wind /></label>
      <label class="ui-inline play-label">Relight<input type="range" min="0" max="1" step="0.05" value="0.85" data-cloth-relight /></label>
      <label class="ui-inline play-label">Scale<input type="range" min="0.5" max="1.8" step="0.05" value="1" data-cloth-scale /></label>
    </div>
  `;

  const windSlider = hudContainer.querySelector<HTMLInputElement>('[data-cloth-wind]')!;
  const relightSlider = hudContainer.querySelector<HTMLInputElement>('[data-cloth-relight]')!;
  const scaleSlider = hudContainer.querySelector<HTMLInputElement>('[data-cloth-scale]')!;
  const pinBtn = hudContainer.querySelector<HTMLButtonElement>('[data-cloth-action="pin"]')!;
  const orbBtn = hudContainer.querySelector<HTMLButtonElement>('[data-cloth-action="obstacle"]')!;
  const wireBtn = hudContainer.querySelector<HTMLButtonElement>('[data-cloth-action="wire"]')!;
  const pauseBtn = hudContainer.querySelector<HTMLButtonElement>('[data-cloth-action="pause"]')!;

  const setActive = (selector: string, attr: string, val: string) => {
    hudContainer.querySelectorAll<HTMLButtonElement>(selector).forEach((b) => {
      b.classList.toggle('active', b.getAttribute(attr) === val);
    });
  };

  const setGizmoSegment = (a: ClothVec3 | null, b: ClothVec3 | null, isTear = false) => {
    if (!a || !b) {
      gizmoLine.visible = false;
      return;
    }
    gizmoPositions[0] = a[0];
    gizmoPositions[1] = a[1];
    gizmoPositions[2] = a[2];
    gizmoPositions[3] = b[0];
    gizmoPositions[4] = b[1];
    gizmoPositions[5] = b[2];
    (gizmoGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    gizmoMat.color.setHex(isTear ? 0xf87171 : 0x38bdf8);
    gizmoLine.visible = true;
  };

  const disposeWireframe = () => {
    wireBinding?.dispose();
    wireBinding = null;
    if (wireMesh) {
      scene.remove(wireMesh);
      wireMesh.geometry.dispose();
      (wireMesh.material as THREE.Material).dispose();
      wireMesh = null;
    }
  };

  const rebuildWireframe = () => {
    disposeWireframe();
    const body = sim.clothBody;
    if (!body) return;
    const geom = createGeometryFromCloth(sim.currentRestPositions, sim.currentTriangles, sim.currentUvs);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
      transparent: true,
      opacity: 0.36,
      depthTest: true
    });
    wireMesh = new THREE.Mesh(geom, mat);
    wireMesh.visible = params.showWireframe;
    wireMesh.renderOrder = 20;
    scene.add(wireMesh);

    wireBinding = createThreeBinding({
      renderer,
      world: sim.nedoWorld,
      body,
      mesh: wireMesh,
      syncNormals: false
    });
  };

  const syncFixtures = () => {
    poleGroup.visible = currentPresetId === 'flag';
    railGroup.visible = currentPresetId === 'curtain';
    orbMesh.visible = obstacle.enabled;
    orbMesh.position.set(obstacle.center[0], obstacle.center[1], obstacle.center[2]);
    orbMesh.scale.setScalar(obstacle.radius);
  };

  const getStatusParts = (): string[] => [
    'Cloth',
    activeLabel,
    `${(activeSplatCount / 1000).toFixed(1)}k splats`,
    `${sim.triangleCount} tris`,
    params.material,
    `WebGPU ${sim.precision}`
  ];

  const refreshStatus = () => {
    if (!disposed) host.setStatus(getStatusParts().join(' · '));
  };

  const syncHud = () => {
    setActive('[data-cloth-preset]', 'data-cloth-preset', currentPresetId);
    setActive('[data-cloth-tool]', 'data-cloth-tool', currentTool);
    setActive('[data-cloth-mat]', 'data-cloth-mat', params.material);
    windSlider.value = String(params.windSpeed);
    relightSlider.value = String(params.relightStrength);
    scaleSlider.value = String(params.splatScale);
    pinBtn.textContent = sim.pinned ? 'Unpin' : 'Pin';
    pinBtn.disabled = activeMesh.pinnedVertices.length === 0;
    orbBtn.classList.toggle('active', params.obstacleEnabled);
    wireBtn.classList.toggle('active', params.showWireframe);
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    pauseBtn.classList.toggle('active', paused);
    canvas.classList.toggle('picking', currentTool === 'tear');
  };

  const bindAndUploadCloud = (cloud: ClothSplatCloud, mesh: ClothMeshData) => {
    if (splatRenderer) {
      scene.remove(splatRenderer.mesh);
      splatRenderer.dispose();
      splatRenderer = null;
    }

    const bindings = buildClothSplatBindings(cloud, mesh);
    binder.uploadBindings(bindings, mesh.triangles);
    activeSplatCount = bindings.splatCount;
    activeLabel = cloud.label ?? CLOTH_SCENE_PRESETS[currentPresetId].label;

    if (binder.outputBuffer) {
      splatRenderer = new ClothSplatRenderer(
        renderer,
        device,
        binder.outputBuffer,
        bindings.splatCount
      );
      scene.add(splatRenderer.mesh);
    }
    rebuildWireframe();
    refreshStatus();
  };

  const loadPreset = (presetId: ClothScenePresetId, keepCustomCloud = false) => {
    currentPresetId = presetId;
    const cfg = CLOTH_SCENE_PRESETS[presetId];
    activeMesh = cfg.buildMesh();
    tearCount = 0;

    params.material = cfg.defaultMaterial;
    params.windSpeed = cfg.defaultWindSpeed;
    params.windAngleDeg = cfg.defaultWindAngleDeg;
    obstacle = {
      enabled: cfg.defaultObstacle.enabled,
      center: [...cfg.defaultObstacle.center] as ClothVec3,
      radius: cfg.defaultObstacle.radius
    };
    params.obstacleEnabled = obstacle.enabled;

    runtime.configureCamera(cfg.cameraPos, cfg.cameraTarget, {
      fov: 44,
      near: 0.05,
      far: 40,
      minDistance: 0.55,
      maxDistance: 8.0,
      maxPolarAngle: Math.PI * 0.495,
      dampingFactor: 0.08
    });

    sim.loadCloth(activeMesh, params.material, obstacle);
    syncFixtures();

    if (keepCustomCloud && customCloud) {
      const fitted = fitSplatCloudToClothBounds(customCloud, activeMesh, { maxSplats: 65_536 });
      bindAndUploadCloud(fitted, activeMesh);
    } else {
      customCloud = null;
      const cloud = generateProceduralClothSplats(activeMesh, presetId, {
        targetCount: cfg.targetSplats
      });
      bindAndUploadCloud(cloud, activeMesh);
    }
    syncHud();
  };

  const loadSplatFile = async (file: File): Promise<void> => {
    if (disposed) return;
    host.setStatus(`Parsing ${file.name}…`);
    const buf = await file.arrayBuffer();
    if (disposed) return;
    const parsed = parseSplatFile(buf, file.name, { normalize: false, flipY: false });
    const cloud: ClothSplatCloud = {
      count: parsed.count,
      positions: parsed.positions,
      scales: parsed.scales,
      rotations: parsed.rotations,
      colors: parsed.colors,
      opacities: parsed.opacities,
      label: file.name.replace(/\.(ply|splat)$/i, '')
    };
    customCloud = cloud;
    const fitted = fitSplatCloudToClothBounds(cloud, activeMesh, { maxSplats: 65_536 });
    sim.loadCloth(activeMesh, params.material, obstacle);
    bindAndUploadCloud(fitted, activeMesh);
    syncHud();
  };

  const performTear = async (
    a: ClothVec3,
    b: ClothVec3,
    planeNorm: ClothVec3,
    radius = 0.068
  ): Promise<{ didTear: boolean; duplicatedVertices: number }> => {
    const res = await sim.tearAlongSegment(a, b, planeNorm, radius);
    if (disposed) return { didTear: false, duplicatedVertices: 0 };
    if (res.didTear) {
      tearCount++;
      binder.updateTriangles(res.triangles);
      binder.invalidateBindGroup();
      rebuildWireframe();
      host.setStatus(`Torn seam (+${res.duplicatedVertices} split verts) · ${activeSplatCount.toLocaleString()} splats bound`);
    }
    return { didTear: res.didTear, duplicatedVertices: res.duplicatedVertices };
  };

  // Pointer interaction: Grab / Yank & Tear Knife
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  const dragPlane = new THREE.Plane();
  const planeHit = new THREE.Vector3();
  const camDir = new THREE.Vector3();

  let isGrabbing = false;
  let isTearing = false;
  let tearStartPoint: ClothVec3 | null = null;
  let tearLastPoint: ClothVec3 | null = null;
  let tearPending = false;

  const updateRay = (e: PointerEvent): THREE.Ray => {
    const rect = canvas.getBoundingClientRect();
    pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);
    return raycaster.ray;
  };

  const onPointerDown = (e: PointerEvent) => {
    if (disposed || e.button !== 0 || currentTool === 'orbit') return;
    const ray = updateRay(e);
    const hit = sim.pickRay(ray);
    if (!hit) return;

    camera.getWorldDirection(camDir);
    dragPlane.setFromNormalAndCoplanarPoint(camDir, new THREE.Vector3(...hit.point));

    if (currentTool === 'grab') {
      isGrabbing = true;
      orbit.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      sim.startGrab(hit);
    } else if (currentTool === 'tear') {
      isTearing = true;
      orbit.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      tearStartPoint = hit.point;
      tearLastPoint = hit.point;
      setGizmoSegment(tearStartPoint, tearLastPoint, true);
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (disposed || (!isGrabbing && !isTearing)) return;
    const ray = updateRay(e);
    if (!ray.intersectPlane(dragPlane, planeHit)) return;
    const pt: ClothVec3 = [planeHit.x, Math.max(0.03, planeHit.y), planeHit.z];

    if (isGrabbing) {
      sim.moveGrab(pt);
    } else if (isTearing && tearStartPoint) {
      tearLastPoint = pt;
      setGizmoSegment(tearStartPoint, tearLastPoint, true);
    }
  };

  const finishPointerAction = async (e: PointerEvent) => {
    if (disposed) return;
    if (isGrabbing) {
      isGrabbing = false;
      sim.releaseGrab();
      setGizmoSegment(null, null);
      orbit.enabled = true;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    } else if (isTearing) {
      isTearing = false;
      orbit.enabled = true;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);

      const a = tearStartPoint;
      const b = tearLastPoint;
      tearStartPoint = null;
      tearLastPoint = null;
      setGizmoSegment(null, null);

      if (a && b && !tearPending) {
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        if (Math.hypot(dx, dy, dz) > 0.04) {
          tearPending = true;
          try {
            camera.getWorldDirection(camDir);
            const stroke = new THREE.Vector3(dx, dy, dz).normalize();
            const planeNorm = new THREE.Vector3().crossVectors(stroke, camDir).normalize();
            await performTear(a, b, [planeNorm.x, planeNorm.y, planeNorm.z], 0.068);
          } finally {
            tearPending = false;
          }
        }
      }
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    void finishPointerAction(e);
  };

  const setPaused = (next: boolean): boolean => {
    paused = next;
    syncHud();
    return paused;
  };

  const onHudClick = (ev: MouseEvent) => {
    if (disposed) return;
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn) return;

    const preset = btn.dataset.clothPreset as ClothScenePresetId | undefined;
    if (preset && preset !== currentPresetId) {
      loadPreset(preset, false);
      return;
    }

    const tool = btn.dataset.clothTool as ClothInteractionTool | undefined;
    if (tool) {
      currentTool = tool;
      syncHud();
      return;
    }

    const mat = btn.dataset.clothMat as ClothMaterialId | undefined;
    if (mat) {
      params.material = mat;
      sim.setMaterial(mat);
      syncHud();
      refreshStatus();
      return;
    }

    switch (btn.dataset.clothAction) {
      case 'gust':
        sim.triggerWindBurst();
        break;
      case 'pin':
        sim.togglePins();
        syncHud();
        break;
      case 'obstacle':
        params.obstacleEnabled = !params.obstacleEnabled;
        obstacle = { ...obstacle, enabled: params.obstacleEnabled };
        sim.setObstacle(obstacle);
        syncFixtures();
        syncHud();
        break;
      case 'wire':
        params.showWireframe = !params.showWireframe;
        if (wireMesh) wireMesh.visible = params.showWireframe;
        syncHud();
        break;
      case 'pause':
        setPaused(!paused);
        break;
      case 'reset':
        loadPreset(currentPresetId, customCloud !== null);
        break;
    }
  };

  const onWindInput = () => {
    params.windSpeed = Number(windSlider.value);
  };
  const onRelightInput = () => {
    params.relightStrength = Number(relightSlider.value);
  };
  const onScaleInput = () => {
    params.splatScale = Number(scaleSlider.value);
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  hudContainer.addEventListener('click', onHudClick);
  windSlider.addEventListener('input', onWindInput);
  relightSlider.addEventListener('input', onRelightInput);
  scaleSlider.addEventListener('input', onScaleInput);

  // Load initial woven flag preset
  loadPreset('flag', false);

  return {
    modeId: 'cloth',
    label: 'Cloth',
    stepFrame(dt, viewportWidth, viewportHeight) {
      if (disposed) return;

      const grabLine = sim.getGrabLine();
      if (grabLine) {
        setGizmoSegment(grabLine.anchor, grabLine.target, false);
      } else if (!isTearing) {
        gizmoLine.visible = false;
      }

      const encoder = device.createCommandEncoder({ label: 'play-cloth-frame' });
      sim.encodeAdvance(encoder, dt, params, paused);

      const posSlice = sim.getPositionBufferView();
      const normSlice = sim.getNormalBufferView();
      if (posSlice && normSlice) {
        binder.encode(encoder, {
          posSlice,
          normSlice,
          relightStrength: params.relightStrength,
          scaleBoost: params.splatScale,
          keyLightDir: KEY_LIGHT_DIR,
          fillLightDir: FILL_LIGHT_DIR
        });
        splatRenderer?.encodeUpdate(encoder, camera, viewportWidth, viewportHeight, runtime.gpuTimer);
      }

      if (params.showWireframe && wireBinding) {
        wireBinding.update(encoder);
      }

      device.queue.submit([encoder.finish()]);
      sim.schedulePickingSnapshot();
    },
    loadSplatFile,
    getStatusParts,
    getSceneSlug() {
      return `cloth-${currentPresetId}`;
    },
    getState() {
      return {
        preset: currentPresetId,
        label: activeLabel,
        tool: currentTool,
        material: params.material,
        splatCount: activeSplatCount,
        triangleCount: sim.triangleCount,
        vertexCount: sim.vertexCount,
        pinned: sim.pinned,
        paused,
        tearCount,
        windSpeed: params.windSpeed,
        windAngleDeg: params.windAngleDeg,
        gustsEnabled: params.gustsEnabled,
        relightStrength: params.relightStrength,
        splatScale: params.splatScale,
        showWireframe: params.showWireframe,
        obstacleEnabled: params.obstacleEnabled,
        precision: sim.precision
      };
    },
    setPaused,
    async readTelemetry() {
      const [bodies, diagnostics] = await Promise.all([
        sim.nedoWorld.readTelemetry(),
        sim.nedoWorld.readDiagnostics()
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
    async runCommand(name, args) {
      switch (name) {
        case 'setClothPreset': {
          const preset = String(args?.preset ?? 'flag') as ClothScenePresetId;
          if (!(preset in CLOTH_SCENE_PRESETS)) {
            return { ok: false, error: `Unknown cloth preset "${preset}"` };
          }
          loadPreset(preset, Boolean(args?.keepCustomCloud));
          return { ok: true, preset, splatCount: activeSplatCount };
        }
        case 'setClothMaterial': {
          const mat = String(args?.material ?? 'cotton') as ClothMaterialId;
          if (!['silk', 'cotton', 'denim', 'canvas'].includes(mat)) {
            return { ok: false, error: `Unknown cloth material "${mat}"` };
          }
          params.material = mat;
          sim.setMaterial(mat);
          syncHud();
          refreshStatus();
          return { ok: true, material: mat };
        }
        case 'setClothTool': {
          const tool = String(args?.tool ?? 'grab') as ClothInteractionTool;
          if (!['grab', 'tear', 'orbit'].includes(tool)) {
            return { ok: false, error: `Unknown cloth tool "${tool}"` };
          }
          currentTool = tool;
          syncHud();
          return { ok: true, tool };
        }
        case 'setClothParams': {
          if (typeof args?.windSpeed === 'number') params.windSpeed = Math.max(0, Math.min(20, args.windSpeed));
          if (typeof args?.windAngleDeg === 'number') params.windAngleDeg = args.windAngleDeg;
          if (typeof args?.gustsEnabled === 'boolean') params.gustsEnabled = args.gustsEnabled;
          if (typeof args?.relightStrength === 'number') {
            params.relightStrength = Math.max(0, Math.min(1, args.relightStrength));
          }
          if (typeof args?.splatScale === 'number') {
            params.splatScale = Math.max(0.25, Math.min(2.5, args.splatScale));
          }
          if (typeof args?.showWireframe === 'boolean') {
            params.showWireframe = args.showWireframe;
            if (wireMesh) wireMesh.visible = params.showWireframe;
          }
          if (typeof args?.obstacleEnabled === 'boolean') {
            params.obstacleEnabled = args.obstacleEnabled;
            obstacle = { ...obstacle, enabled: params.obstacleEnabled };
            sim.setObstacle(obstacle);
            syncFixtures();
          }
          syncHud();
          return { ok: true, params: { ...params } };
        }
        case 'triggerClothGust':
          sim.triggerWindBurst();
          return { ok: true };
        case 'toggleClothPins': {
          const pinned = sim.togglePins();
          syncHud();
          return { ok: true, pinned };
        }
        case 'tearCloth': {
          const a = args?.a as ClothVec3 | undefined;
          const b = args?.b as ClothVec3 | undefined;
          if (!a || !b) {
            return { ok: false, error: 'Provide cut endpoints { a: [x,y,z], b: [x,y,z] }' };
          }
          let norm = args?.normal as ClothVec3 | undefined;
          if (!norm) {
            camera.getWorldDirection(camDir);
            const stroke = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]).normalize();
            const n = new THREE.Vector3().crossVectors(stroke, camDir).normalize();
            norm = n.lengthSq() > 1e-6 ? [n.x, n.y, n.z] : [0, 1, 0];
          }
          const radius = typeof args?.radius === 'number' ? args.radius : 0.068;
          const res = await performTear(a, b, norm, radius);
          return { ok: true, ...res, tearCount };
        }
        case 'resetCloth':
          loadPreset(currentPresetId, customCloud !== null);
          return { ok: true, preset: currentPresetId };
        default:
          return { ok: false, error: `Unsupported cloth command "${name}"` };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      hudContainer.removeEventListener('click', onHudClick);
      windSlider.removeEventListener('input', onWindInput);
      relightSlider.removeEventListener('input', onRelightInput);
      scaleSlider.removeEventListener('input', onScaleInput);

      canvas.classList.remove('picking');
      orbit.enabled = true;

      disposeWireframe();
      if (splatRenderer) {
        scene.remove(splatRenderer.mesh);
        splatRenderer.dispose();
        splatRenderer = null;
      }

      scene.remove(studioGroup);
      floorGeo.dispose();
      floorMat.dispose();
      gridHelper.dispose();
      poleShaftGeo.dispose();
      poleBaseGeo.dispose();
      poleFinialGeo.dispose();
      railBarGeo.dispose();
      railPostGeo.dispose();
      metalMat.dispose();
      brassMat.dispose();
      orbGeo.dispose();
      orbMat.dispose();
      gizmoGeo.dispose();
      gizmoMat.dispose();

      binder.dispose();
      sim.dispose();
      hudContainer.innerHTML = '';
    }
  };
}
