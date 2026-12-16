import {
  Application,
  Asset,
  Color,
  Entity,
  FILLMODE_NONE,
  Picker,
  Quat,
  RESOLUTION_FIXED,
  Vec3 as PcVec3,
  WORKBUFFER_UPDATE_ONCE,
  type GSplatComponent
} from 'playcanvas';
import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import {
  addVec3,
  applySim3,
  crossVec3,
  dotVec3,
  mat3ToQuaternion,
  normVec3,
  normalizeQuaternion,
  scaleVec3,
  subVec3,
  type ByteSource
} from '@splat-tools/io';
import type {
  CameraPose,
  PickResult,
  ResidualWhisker,
  SplatViewerAdapter,
  ViewerLayer,
  ViewerPin
} from './adapter';
import {
  buildDiagnosticLines3D,
  computeCombinedBounds,
  computeEffectivePixelRatio,
  DEFAULT_CONTROL_SENSITIVITY,
  navigationMoveStep,
  wheelZoomFactor
} from './diagnostics';
import {
  DEFAULT_PLAYCANVAS_CONFIG,
  type PlayCanvasAdapterConfig,
  type PlayCanvasViewerOptions
} from './playcanvas';

type DragMode = 'orbit' | 'pan';

interface LoadedGpuLayer {
  readonly id: string;
  readonly key: string;
  readonly byteSource: ByteSource;
  readonly asset: Asset;
  readonly entity: Entity;
  tintKey: string;
  disposed: boolean;
}

interface PendingAssetLoad {
  readonly generation: number;
  cancel(): void;
}

class SupersededLoadError extends Error {}

const MERGE_TINT_MODIFIER_GLSL = `
uniform vec4 uMergeTint;
uniform float uMergeOpacity;
void modifySplatCenter(inout vec3 center) {}
void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {}
void modifySplatColor(vec3 center, inout vec4 color) {
  color.rgb = mix(color.rgb, uMergeTint.rgb, uMergeTint.a);
  color.a *= uMergeOpacity;
}
`;

const KEY_CODES = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'KeyF', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight'
]);

const PICK_SPIRAL_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0], [0, -3], [3, 0], [0, 3], [-3, 0],
  [-3, -3], [3, -3], [3, 3], [-3, 3],
  [0, -6], [6, 0], [0, 6], [-6, 0]
];

const parseHexColor = (hex: string, alpha = 1): Color => {
  const clean = hex.replace('#', '');
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    return new Color(r, g, b, alpha);
  }
  return new Color(0.22, 0.74, 0.97, alpha);
};

const normalizeOr = (v: Vec3, fallback: Vec3): Vec3 => {
  const len = normVec3(v);
  return len < 1e-8 ? fallback : scaleVec3(v, 1 / len);
};

async function responseFromByteSource(source: ByteSource): Promise<Response> {
  if (source.blob) {
    return new Response(source.blob, {
      headers: { 'content-length': String(source.size) }
    });
  }
  const bytes = await source.readSlice(0, source.size);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy.buffer, {
    headers: { 'content-length': String(copy.byteLength) }
  });
}

function layerTintParams(layer: ViewerLayer): { tint: [number, number, number, number]; opacity: number; key: string } {
  const opacity = Math.max(0.05, Math.min(1, layer.opacity ?? 1));
  if (layer.tint) {
    const strength = Math.max(0, Math.min(1, layer.tintStrength ?? 0.68));
    const tint: [number, number, number, number] = [layer.tint[0], layer.tint[1], layer.tint[2], strength];
    return {
      tint,
      opacity,
      key: `${tint.map(v => v.toFixed(3)).join(',')}|${opacity.toFixed(3)}`
    };
  }
  const tint: [number, number, number, number] = [1, 1, 1, 0];
  return { tint, opacity, key: `none|${opacity.toFixed(3)}` };
}

function applyEntityTransform(entity: Entity, transform?: Sim3Transform): void {
  if (!transform) {
    entity.setLocalPosition(0, 0, 0);
    entity.setLocalRotation(0, 0, 0, 1);
    entity.setLocalScale(1, 1, 1);
    return;
  }
  const [w, x, y, z] = normalizeQuaternion(mat3ToQuaternion(transform.rotation));
  entity.setLocalPosition(transform.translation[0], transform.translation[1], transform.translation[2]);
  entity.setLocalRotation(new Quat(x, y, z, w));
  entity.setLocalScale(transform.scale, transform.scale, transform.scale);
}

/**
 * Full-fidelity PlayCanvas WebGL2 Gaussian Splat viewer implementing `SplatViewerAdapter`.
 * Supports unified multi-layer rendering, GPU work-buffer tint/opacity without PLY duplication,
 * depth-based GPU landmark picking with screen-space fallback, 3D residual diagnostics,
 * and idle-no-draw power management.
 */
export class PlayCanvasSplatViewer implements SplatViewerAdapter {
  readonly backend = 'playcanvas' as const;

  private readonly canvas: HTMLCanvasElement;
  private readonly overlayCanvas: HTMLCanvasElement | null;
  private readonly config: PlayCanvasAdapterConfig;
  private readonly app: Application;
  private readonly camera: Entity;
  private readonly picker: Picker;
  private readonly listenerAbort = new AbortController();
  private readonly resizeObserver: ResizeObserver | null;

  private readonly pickHandlers = new Set<(result: PickResult) => void>();
  private readonly poseHandlers = new Set<(pose: CameraPose) => void>();
  private readonly keys = new Set<string>();
  private readonly ownedAssets = new Set<Asset>();
  private readonly pendingLoads = new Set<PendingAssetLoad>();

  private activeLayers: LoadedGpuLayer[] = [];
  private currentLayers: ViewerLayer[] = [];
  private pins: ViewerPin[] = [];
  private whiskers: ResidualWhisker[] = [];
  private sceneGeneration = 0;

  private target: Vec3 = [0, 0, 0];
  private yaw = 0.58;
  private pitch = 0.44;
  private distance = 7;
  private fov = 55;
  private upSign: 1 | -1 = 1;
  private sensitivity = DEFAULT_CONTROL_SENSITIVITY;

  private pickMode = false;
  private isDragging = false;
  private dragMode: DragMode = 'orbit';
  private dragDistance = 0;
  private lastX = 0;
  private lastY = 0;

  private viewportWidth = 0;
  private viewportHeight = 0;
  private viewportDpr = 0;
  private activeUntilMs = 0;
  private movingUntilMs = 0;
  private disposed = false;

  private readonly handleUpdate = (dt: number) => this.onUpdate(dt);
  private readonly handlePreRender = () => this.onPreRender();
  private readonly handlePostRender = () => this.renderOverlayHud();

  constructor(canvas: HTMLCanvasElement, options: PlayCanvasViewerOptions = {}) {
    this.canvas = canvas;
    this.overlayCanvas = options.overlayCanvas ?? null;
    this.config = {
      ...DEFAULT_PLAYCANVAS_CONFIG,
      ...options.config,
      pixelRatio: {
        ...DEFAULT_PLAYCANVAS_CONFIG.pixelRatio,
        ...options.config?.pixelRatio
      }
    };

    this.app = new Application(canvas, {
      graphicsDeviceOptions: {
        antialias: false,
        depth: true,
        stencil: false,
        powerPreference: 'high-performance'
      }
    });
    this.app.setCanvasFillMode(FILLMODE_NONE);
    this.app.scene.ambientLight.set(0.55, 0.58, 0.64);
    this.app.scene.gsplat.enableIds = true;
    this.app.autoRender = !this.config.idleNoDraw;
    this.canvas.tabIndex = 0;

    this.camera = new Entity('merge-camera', this.app);
    this.camera.addComponent('camera', {
      clearColor: new Color(0.035, 0.05, 0.08, 1),
      fov: this.fov,
      nearClip: 0.01,
      farClip: 2500
    });
    this.app.root.addChild(this.camera);

    this.picker = new Picker(this.app, 1, 1, true);
    this.bindEvents();
    this.resizeFromLayout(false);
    this.updateCamera(false);

    this.app.on('update', this.handleUpdate);
    this.app.on('prerender', this.handlePreRender);
    this.app.on('postrender', this.handlePostRender);
    this.app.start();

    this.resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (!this.disposed) this.resizeFromLayout(false);
          });
    this.resizeObserver?.observe(this.canvas);
    this.requestRender(500);
  }

  setLayers(layers: readonly ViewerLayer[]): void {
    if (this.disposed) return;
    this.currentLayers = [...layers];
    void this.reconcileLayers(this.currentLayers);
  }

  setPins(pins: readonly ViewerPin[]): void {
    if (this.disposed) return;
    this.pins = [...pins];
    this.requestRender(180);
    this.renderOverlayHud();
  }

  setWhiskers(whiskers: readonly ResidualWhisker[]): void {
    if (this.disposed) return;
    this.whiskers = [...whiskers];
    this.requestRender(180);
    this.renderOverlayHud();
  }

  setUpSign(upSign: 1 | -1): void {
    if (this.disposed || this.upSign === upSign) return;
    this.upSign = upSign;
    this.pitch = -this.pitch;
    this.updateCamera(false);
  }

  setPose(pose: CameraPose): void {
    if (this.disposed) return;
    this.target = [...pose.t];
    const dx = pose.p[0] - pose.t[0];
    const dy = pose.p[1] - pose.t[1];
    const dz = pose.p[2] - pose.t[2];
    this.distance = Math.max(0.05, Math.hypot(dx, dy, dz));
    this.yaw = Math.atan2(dx, dz);
    this.pitch = Math.max(-1.45, Math.min(1.45, Math.asin(Math.max(-0.99, Math.min(0.99, dy / this.distance)))));
    this.fov = Math.max(20, Math.min(110, pose.fov));
    if (this.camera.camera) {
      this.camera.camera.fov = this.fov;
    }
    this.updateCamera(false);
  }

  getPose(): CameraPose {
    const p = this.cameraPosition();
    return { p, t: [...this.target], fov: this.fov };
  }

  onPoseChange(handler: (pose: CameraPose) => void): () => void {
    this.poseHandlers.add(handler);
    return () => this.poseHandlers.delete(handler);
  }

  frameScene(): void {
    if (this.disposed) return;
    if (this.currentLayers.length === 0) {
      this.requestRender(200);
      this.renderOverlayHud();
      return;
    }
    const { center, radius } = computeCombinedBounds(this.currentLayers);
    const rect = this.canvas.getBoundingClientRect();
    const cssW = rect.width || this.viewportWidth || 1;
    const cssH = rect.height || this.viewportHeight || 1;
    const aspect = cssW / Math.max(1, cssH);
    const vFovRad = (this.fov * Math.PI) / 180;
    const hFovRad = 2 * Math.atan(Math.tan(vFovRad * 0.5) * aspect);
    const limitingFov = Math.min(vFovRad, hFovRad);
    const fitDistance = (radius * 1.25) / Math.max(0.25, Math.sin(limitingFov * 0.5));
    this.target = [...center];
    this.distance = Math.max(1.2, fitDistance);
    this.yaw = 0.58;
    this.pitch = 0.44 * this.upSign;
    const cam = this.camera.camera;
    if (cam) {
      cam.nearClip = Math.max(0.001, radius / 2000);
      cam.farClip = Math.max(150, radius * 40);
    }
    this.updateCamera(false);
  }

  setPickMode(enabled: boolean): void {
    if (this.disposed) return;
    this.pickMode = enabled;
    this.canvas.style.cursor = enabled ? 'crosshair' : 'grab';
    this.canvas.classList.toggle('pick-mode', enabled);
  }

  onPick(handler: (result: PickResult) => void): () => void {
    this.pickHandlers.add(handler);
    return () => this.pickHandlers.delete(handler);
  }

  resize(): void {
    if (this.disposed) return;
    this.resizeFromLayout(false);
  }

  getLoadedLayerCount(): number {
    return this.activeLayers.length;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sceneGeneration += 1;
    this.listenerAbort.abort();
    this.resizeObserver?.disconnect();
    this.pickHandlers.clear();
    this.poseHandlers.clear();
    this.keys.clear();
    this.cancelPendingLoads(() => true);
    for (const layer of this.activeLayers) this.disposeLayer(layer);
    this.activeLayers = [];
    for (const asset of [...this.ownedAssets]) this.releaseAsset(asset);
    this.app.off('update', this.handleUpdate);
    this.app.off('prerender', this.handlePreRender);
    this.app.off('postrender', this.handlePostRender);
    this.picker.destroy();
    this.app.destroy();
  }

  private requestRender(settleMs = 550): void {
    if (this.disposed) return;
    this.activeUntilMs = Math.max(this.activeUntilMs, performance.now() + settleMs);
    this.app.renderNextFrame = true;
  }

  private markMoving(): void {
    this.movingUntilMs = performance.now() + 220;
    this.resizeFromLayout(true);
    this.requestRender(500);
  }

  private async reconcileLayers(layers: readonly ViewerLayer[]): Promise<void> {
    const generation = ++this.sceneGeneration;
    this.cancelPendingLoads(load => load.generation < generation);

    const existingBySlot = new Map<string, LoadedGpuLayer>();
    for (const active of this.activeLayers) {
      existingBySlot.set(`${active.id}::${active.key}`, active);
    }

    const nextActive: LoadedGpuLayer[] = [];
    const reused = new Set<LoadedGpuLayer>();
    const newlyCreated: LoadedGpuLayer[] = [];

    try {
      for (const layer of layers) {
        if (!layer.byteSource) continue;
        const key = layer.key ?? layer.id;
        const slotKey = `${layer.id}::${key}`;
        const existing = existingBySlot.get(slotKey);

        if (existing && existing.byteSource === layer.byteSource && !existing.disposed) {
          applyEntityTransform(existing.entity, layer.transform);
          this.applyLayerTint(existing, layer);
          nextActive.push(existing);
          reused.add(existing);
          continue;
        }

        const asset = await this.loadPlyAsset(key, layer.name ?? `${layer.id}.ply`, layer.byteSource, generation);
        if (this.disposed || generation !== this.sceneGeneration) {
          this.releaseAsset(asset);
          throw new SupersededLoadError();
        }

        const entity = new Entity(`gsplat-${layer.id}`, this.app);
        try {
          entity.addComponent('gsplat', { asset, unified: true });
          const gsplat = entity.gsplat;
          if (gsplat) {
            gsplat.setWorkBufferModifier({ glsl: MERGE_TINT_MODIFIER_GLSL });
          }
          applyEntityTransform(entity, layer.transform);
        } catch (err) {
          entity.destroy();
          this.releaseAsset(asset);
          throw err;
        }

        const gpuLayer: LoadedGpuLayer = {
          id: layer.id,
          key,
          byteSource: layer.byteSource,
          asset,
          entity,
          tintKey: '',
          disposed: false
        };
        this.applyLayerTint(gpuLayer, layer);
        newlyCreated.push(gpuLayer);
        nextActive.push(gpuLayer);
      }

      if (this.disposed || generation !== this.sceneGeneration) {
        throw new SupersededLoadError();
      }

      for (const prev of this.activeLayers) {
        if (!reused.has(prev)) this.disposeLayer(prev);
      }
      for (const created of newlyCreated) {
        this.app.root.addChild(created.entity);
      }

      this.activeLayers = nextActive;
      // Allow enough settle time for the PlayCanvas GSplat sort worker to finish and present.
      this.requestRender(900);
      this.renderOverlayHud();
    } catch (err) {
      for (const created of newlyCreated) this.disposeLayer(created);
      if (err instanceof SupersededLoadError || this.disposed) return;
      console.error('[PlayCanvasSplatViewer] Failed to load splat layer:', err);
    }
  }

  private applyLayerTint(gpuLayer: LoadedGpuLayer, layer: ViewerLayer): void {
    const gsplat = gpuLayer.entity.gsplat;
    if (!gsplat) return;
    const { tint, opacity, key } = layerTintParams(layer);
    if (gpuLayer.tintKey === key) return;
    gpuLayer.tintKey = key;
    gsplat.setParameter('uMergeTint', tint);
    gsplat.setParameter('uMergeOpacity', opacity);
    gsplat.workBufferUpdate = WORKBUFFER_UPDATE_ONCE;
    this.requestRender(500);
  }

  private async loadPlyAsset(
    key: string,
    filename: string,
    byteSource: ByteSource,
    generation: number
  ): Promise<Asset> {
    const response = await responseFromByteSource(byteSource);
    if (this.disposed || generation !== this.sceneGeneration) {
      throw new SupersededLoadError();
    }

    const urlName = key.endsWith('.ply') ? key : `${key}.ply`;
    const file = {
      url: urlName,
      filename,
      contents: response
    };
    const asset = new Asset(key, 'gsplat', file as never, { reorder: true });
    this.ownedAssets.add(asset);

    return new Promise((resolve, reject) => {
      let settled = false;
      let pending!: PendingAssetLoad;
      const cleanup = () => {
        asset.off('load', onLoad);
        asset.off('error', onError);
        this.pendingLoads.delete(pending);
      };
      const onLoad = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(asset);
      };
      const onError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.releaseAsset(asset);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      pending = {
        generation,
        cancel: () => {
          if (settled) return;
          settled = true;
          cleanup();
          this.releaseAsset(asset);
          reject(new SupersededLoadError());
        }
      };

      asset.once('load', onLoad);
      asset.once('error', onError);
      this.pendingLoads.add(pending);
      try {
        this.app.assets.add(asset);
        this.app.assets.load(asset);
      } catch (err) {
        onError(err);
      }
    });
  }

  private cancelPendingLoads(predicate: (load: PendingAssetLoad) => boolean): void {
    for (const load of [...this.pendingLoads]) {
      if (predicate(load)) load.cancel();
    }
  }

  private releaseAsset(asset: Asset): void {
    if (!this.ownedAssets.delete(asset)) return;
    try {
      asset.unload();
      this.app.assets.remove(asset);
    } catch {
      // Ignore already-destroyed registry during teardown
    }
  }

  private disposeLayer(layer: LoadedGpuLayer): void {
    if (layer.disposed) return;
    layer.disposed = true;
    layer.entity.destroy();
    this.releaseAsset(layer.asset);
  }

  private bindEvents(): void {
    const signal = this.listenerAbort.signal;
    window.addEventListener('resize', () => {
      if (!this.disposed) this.resizeFromLayout(false);
    }, { signal });
    this.canvas.addEventListener('contextmenu', e => e.preventDefault(), { signal });

    this.canvas.addEventListener('pointerdown', e => {
      this.isDragging = true;
      this.dragMode = e.button === 1 || e.button === 2 || e.shiftKey ? 'pan' : 'orbit';
      this.dragDistance = 0;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.canvas.focus({ preventScroll: true });
      this.canvas.setPointerCapture?.(e.pointerId);
    }, { signal });

    this.canvas.addEventListener('pointermove', e => {
      if (!this.isDragging) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.dragDistance += Math.hypot(dx, dy);
      if (this.pickMode && this.dragDistance < 6) return;

      this.markMoving();
      if (this.dragMode === 'pan') {
        this.panByPixels(dx, dy);
      } else {
        this.yaw -= dx * 0.008 * this.sensitivity * this.upSign;
        this.pitch = Math.max(-1.42, Math.min(1.42, this.pitch + dy * 0.008 * this.sensitivity * this.upSign));
        this.updateCamera(true);
      }
    }, { signal });

    const endDrag = (e: PointerEvent, allowPick: boolean) => {
      if (!this.isDragging) return;
      this.isDragging = false;
      if (this.canvas.hasPointerCapture?.(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
      if (allowPick && this.pickMode && this.dragDistance < 6) {
        void this.handlePickClick(e);
      }
    };

    this.canvas.addEventListener('pointerup', e => endDrag(e, true), { signal });
    this.canvas.addEventListener('pointercancel', e => endDrag(e, false), { signal });

    this.canvas.addEventListener('wheel', e => {
      e.preventDefault();
      this.canvas.focus({ preventScroll: true });
      this.markMoving();
      this.zoomBy(wheelZoomFactor(e.deltaY, this.sensitivity));
    }, { passive: false, signal });

    this.canvas.addEventListener('keydown', e => {
      if (!KEY_CODES.has(e.code)) return;
      e.preventDefault();
      if (e.code === 'KeyF' && !e.repeat) {
        this.frameScene();
      }
      this.keys.add(e.code);
      this.markMoving();
    }, { signal });

    this.canvas.addEventListener('keyup', e => {
      if (!KEY_CODES.has(e.code)) return;
      e.preventDefault();
      this.keys.delete(e.code);
    }, { signal });

    this.canvas.addEventListener('blur', () => this.keys.clear(), { signal });
  }

  private resizeFromLayout(moving: boolean): void {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    const dpr = computeEffectivePixelRatio(
      window.devicePixelRatio || 1,
      width,
      height,
      this.config.pixelRatio,
      moving
    );

    if (
      width !== this.viewportWidth ||
      height !== this.viewportHeight ||
      Math.abs(dpr - this.viewportDpr) > 0.02
    ) {
      this.viewportWidth = width;
      this.viewportHeight = height;
      this.viewportDpr = dpr;
      this.app.graphicsDevice.maxPixelRatio = dpr;
      this.app.setCanvasResolution(RESOLUTION_FIXED, width, height);
      this.picker.resize(this.app.graphicsDevice.width, this.app.graphicsDevice.height);
      this.requestRender(450);
    }

    if (this.overlayCanvas) {
      const hudDpr = Math.min(window.devicePixelRatio || 1, 2);
      const ow = Math.max(1, Math.round(width * hudDpr));
      const oh = Math.max(1, Math.round(height * hudDpr));
      if (this.overlayCanvas.width !== ow || this.overlayCanvas.height !== oh) {
        this.overlayCanvas.width = ow;
        this.overlayCanvas.height = oh;
      }
      this.renderOverlayHud();
    }
  }

  private cameraPosition(): Vec3 {
    const cosPitch = Math.cos(this.pitch);
    return [
      this.target[0] + this.distance * cosPitch * Math.sin(this.yaw),
      this.target[1] + this.distance * Math.sin(this.pitch),
      this.target[2] + this.distance * cosPitch * Math.cos(this.yaw)
    ];
  }

  private viewBasis(): { forward: Vec3; right: Vec3; up: Vec3 } {
    const upAxis: Vec3 = [0, this.upSign, 0];
    const forward = normalizeOr(subVec3(this.target, this.cameraPosition()), [0, 0, -1]);
    const right = normalizeOr(crossVec3(forward, upAxis), [1, 0, 0]);
    const up = normalizeOr(crossVec3(right, forward), upAxis);
    return { forward, right, up };
  }

  private updateCamera(emitPose: boolean): void {
    const pos = this.cameraPosition();
    this.camera.setPosition(pos[0], pos[1], pos[2]);
    this.camera.lookAt(
      new PcVec3(this.target[0], this.target[1], this.target[2]),
      new PcVec3(0, this.upSign, 0)
    );
    this.requestRender(500);
    this.renderOverlayHud();
    if (emitPose && this.poseHandlers.size > 0) {
      const pose = this.getPose();
      for (const handler of this.poseHandlers) handler(pose);
    }
  }

  private zoomBy(factor: number): void {
    this.distance = Math.max(0.05, Math.min(500, this.distance * factor));
    const cam = this.camera.camera;
    if (cam) {
      cam.nearClip = Math.min(cam.nearClip, Math.max(0.001, this.distance / 500));
    }
    this.updateCamera(true);
  }

  private panByPixels(dx: number, dy: number): void {
    const { right, up } = this.viewBasis();
    const span = Math.max(1, Math.min(this.viewportWidth || 400, this.viewportHeight || 300));
    const scale = (this.distance / span) * 1.5 * this.sensitivity;
    const delta = addVec3(scaleVec3(right, -dx * scale), scaleVec3(up, dy * scale));
    this.target = addVec3(this.target, delta);
    this.updateCamera(true);
  }

  private onUpdate(dt: number): void {
    if (this.disposed) return;

    const now = performance.now();
    // Skip rendering when viewport is hidden (e.g., Source card during Overlay mode).
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      this.app.renderNextFrame = false;
      return;
    }

    if (this.keys.size > 0) {
      this.updateKeyboard(dt);
    }

    // Restore crisp still DPR once interaction settles.
    if (!this.isDragging && this.keys.size === 0 && this.movingUntilMs > 0 && now >= this.movingUntilMs) {
      this.movingUntilMs = 0;
      this.resizeFromLayout(false);
    }

    if (this.config.idleNoDraw) {
      this.app.renderNextFrame = this.isDragging || this.keys.size > 0 || now < this.activeUntilMs;
    }
  }

  private updateKeyboard(dt: number): void {
    const { forward, right, up } = this.viewBasis();
    const fast = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
    const slow = this.keys.has('AltLeft') || this.keys.has('AltRight');
    const mult = fast ? 3 : slow ? 0.25 : 1;
    const step = navigationMoveStep(this.distance, dt, mult, this.sensitivity);

    let move: Vec3 = [0, 0, 0];
    if (this.keys.has('KeyW')) move = addVec3(move, scaleVec3(forward, step));
    if (this.keys.has('KeyS')) move = addVec3(move, scaleVec3(forward, -step));
    if (this.keys.has('KeyA')) move = addVec3(move, scaleVec3(right, -step));
    if (this.keys.has('KeyD')) move = addVec3(move, scaleVec3(right, step));
    if (this.keys.has('KeyQ')) move = addVec3(move, scaleVec3(up, -step));
    if (this.keys.has('KeyE')) move = addVec3(move, scaleVec3(up, step));

    const look = 1.45 * mult * this.sensitivity * Math.min(dt, 0.05);
    let looked = false;
    if (this.keys.has('ArrowLeft')) {
      this.yaw += look * this.upSign;
      looked = true;
    }
    if (this.keys.has('ArrowRight')) {
      this.yaw -= look * this.upSign;
      looked = true;
    }
    if (this.keys.has('ArrowUp')) {
      this.pitch = Math.min(1.42, Math.max(-1.42, this.pitch + look * this.upSign));
      looked = true;
    }
    if (this.keys.has('ArrowDown')) {
      this.pitch = Math.min(1.42, Math.max(-1.42, this.pitch - look * this.upSign));
      looked = true;
    }

    if (move[0] || move[1] || move[2]) {
      this.target = addVec3(this.target, move);
      this.markMoving();
      this.updateCamera(true);
    } else if (looked) {
      this.markMoving();
      this.updateCamera(true);
    }
  }

  private onPreRender(): void {
    if (this.disposed || (this.pins.length === 0 && this.whiskers.length === 0)) return;
    const { right, up } = this.viewBasis();
    const lines = buildDiagnosticLines3D(this.pins, this.whiskers, {
      right,
      up,
      distance: this.distance
    });
    if (lines.length === 0) return;

    const positions: PcVec3[] = [];
    const colors: Color[] = [];
    for (const seg of lines) {
      positions.push(
        new PcVec3(seg.start[0], seg.start[1], seg.start[2]),
        new PcVec3(seg.end[0], seg.end[1], seg.end[2])
      );
      const alpha = seg.style === 'disabled' ? 0.3 : 0.95;
      const c = parseHexColor(seg.color, alpha);
      colors.push(c, c);
    }
    this.app.drawLines(positions, colors, false);
  }

  private projectWorldToCss(point: Vec3, cssW: number, cssH: number): { x: number; y: number; depth: number } | null {
    const cam = this.camera.camera;
    if (!cam) return null;
    const camPos = this.cameraPosition();
    const { forward } = this.viewBasis();
    const depth = dotVec3(subVec3(point, camPos), forward);
    if (depth <= 0.05) return null;
    const out = new PcVec3();
    cam.worldToScreen(new PcVec3(point[0], point[1], point[2]), out, cssW, cssH);
    if (!Number.isFinite(out.x) || !Number.isFinite(out.y)) return null;
    return { x: out.x, y: out.y, depth };
  }

  private renderOverlayHud(): void {
    const overlay = this.overlayCanvas;
    if (!overlay || this.disposed) return;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    const rect = this.canvas.getBoundingClientRect();
    const cssW = rect.width || this.viewportWidth;
    const cssH = rect.height || this.viewportHeight;
    if (cssW <= 0 || cssH <= 0) return;

    const scaleX = overlay.width / cssW;
    const scaleY = overlay.height / cssH;
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    if (this.currentLayers.length === 0) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.7)';
      ctx.font = '500 13px -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Drop .ply or load Synthetic', cssW * 0.5, cssH * 0.5);
      return;
    }

    // Whiskers in screen space for crisp visibility over dense splats
    for (const w of this.whiskers) {
      const a = this.projectWorldToCss(w.from, cssW, cssH);
      const b = this.projectWorldToCss(w.to, cssW, cssH);
      if (!a || !b) continue;
      ctx.strokeStyle = w.outlier ? '#ff4d4f' : '#a3e635';
      ctx.lineWidth = w.selected ? 2.5 : 1.75;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // Landmark pins
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const pin of this.pins) {
      const proj = this.projectWorldToCss(pin.position, cssW, cssH);
      if (!proj) continue;
      if (proj.x < -20 || proj.x > cssW + 20 || proj.y < -20 || proj.y > cssH + 20) continue;
      ctx.globalAlpha = pin.disabled ? 0.35 : 0.96;
      const r = pin.selected ? 10 : 8;
      ctx.fillStyle = pin.outlier ? '#ef4444' : pin.color;
      ctx.beginPath();
      ctx.arc(proj.x, proj.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = pin.selected ? '#ffffff' : '#060911';
      ctx.lineWidth = pin.selected ? 2.2 : 1.6;
      ctx.stroke();
      ctx.fillStyle = '#060911';
      ctx.fillText(pin.id, proj.x, proj.y + 0.5);
    }
    ctx.globalAlpha = 1;
  }

  private emitPick(result: PickResult): void {
    for (const handler of [...this.pickHandlers]) handler(result);
  }

  private fallbackCloudPick(cssX: number, cssY: number, cssW: number, cssH: number): PickResult {
    let best: { pos: Vec3; index: number; score: number } | null = null;
    for (const layer of this.currentLayers) {
      const pts = layer.cloud.points;
      const stride = Math.max(1, Math.ceil(pts.length / 20_000));
      for (let i = 0; i < pts.length; i += stride) {
        const world = layer.transform ? applySim3(layer.transform, pts[i]) : pts[i];
        const proj = this.projectWorldToCss(world, cssW, cssH);
        if (!proj) continue;
        const dist = Math.hypot(proj.x - cssX, proj.y - cssY);
        if (dist > 16) continue;
        const score = dist + proj.depth * 0.02;
        if (!best || score < best.score) {
          best = { pos: world, index: i, score };
        }
      }
    }
    return best ? { hit: true, position: best.pos, index: best.index } : { hit: false };
  }

  private async handlePickClick(event: PointerEvent): Promise<void> {
    const generation = this.sceneGeneration;
    const cam = this.camera.camera;
    if (this.disposed || !this.pickMode || !cam || this.currentLayers.length === 0) return;

    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cssX = event.clientX - rect.left;
    const cssY = event.clientY - rect.top;
    const px = Math.round((cssX / rect.width) * this.picker.width);
    const py = Math.round((cssY / rect.height) * this.picker.height);

    const activeSnapshot = [...this.activeLayers];
    try {
      if (activeSnapshot.length > 0) {
        this.picker.prepare(cam, this.app.scene);
        const selection = await this.picker.getSelectionAsync(
          Math.max(0, px - 5),
          Math.max(0, py - 5),
          11,
          11
        );
        if (this.disposed || !this.pickMode || generation !== this.sceneGeneration) return;

        const hitOurGsplat =
          selection.length === 0 ||
          selection.some(item => activeSnapshot.some(l => l.entity.gsplat === (item as GSplatComponent)));

        if (hitOurGsplat) {
          for (const [ox, oy] of PICK_SPIRAL_OFFSETS) {
            const sx = Math.max(0, Math.min(this.picker.width - 1, px + ox));
            const sy = Math.max(0, Math.min(this.picker.height - 1, py + oy));
            const worldPt = await this.picker.getWorldPointAsync(sx, sy);
            if (this.disposed || !this.pickMode || generation !== this.sceneGeneration) return;
            if (
              worldPt &&
              Number.isFinite(worldPt.x) &&
              Number.isFinite(worldPt.y) &&
              Number.isFinite(worldPt.z)
            ) {
              this.emitPick({
                hit: true,
                position: [worldPt.x, worldPt.y, worldPt.z],
                index: -1
              });
              return;
            }
          }
        }
      }
    } catch {
      // Fall through to screen-space nearest-point fallback
    }

    if (this.disposed || !this.pickMode || generation !== this.sceneGeneration) return;
    this.emitPick(this.fallbackCloudPick(cssX, cssY, rect.width, rect.height));
  }
}
