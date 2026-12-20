/// <reference types="@webgpu/types" />
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { getWebGPUDevice } from 'nedo-web-sim/three';
import { loadSameOriginNedoWeights, type ResolvedWeightsAsset } from '../stage/nedoWeights';
import { patchSafariAtomicCasIfNeeded } from '../stage/safariWebGpuPatch';
import { selectAntialias } from './antialias';
import { FramePerf, isPerfRequested } from './framePerf';
import { GpuPassTimer, SPLAT_PASS_SLOTS, type SplatPassSlot } from './gpuPassTimer';

export { loadSameOriginNedoWeights, type ResolvedWeightsAsset } from '../stage/nedoWeights';
export { patchSafariAtomicCasIfNeeded } from '../stage/safariWebGpuPatch';

export type PlayBackendKind = 'webgpu' | 'webgl2';
export type PlayGpuProfile = 'desktop' | 'mobile';

export interface PlayDeviceLostInfo {
  readonly api: PlayBackendKind;
  readonly reason: string;
  readonly message: string;
}

export interface PlayRuntimeCreateOptions {
  onStatus?: (msg: string) => void;
  isCancelled?: () => boolean;
  /** Skip WebGPU and boot straight into Three.js WebGL2 + CPU physics fallback. */
  forceWebGL?: boolean;
  /** Invoked once if the active GPU device or WebGL context is unexpectedly lost. */
  onDeviceLost?: (info: PlayDeviceLostInfo) => void;
}

export const MIN_NEDO_WEBGPU_LIMITS = {
  maxStorageBuffersPerShaderStage: 8,
  maxComputeWorkgroupStorageSize: 16384,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256
} as const;

/**
 * Detects whether the current browser should use the conservative mobile GPU profile
 * (fp32 shaders, no 4x MSAA HalfFloat swapchain, no PCF shadow map, sequential pipeline warmup).
 * Supports `?gpuProfile=mobile|desktop` override for verification.
 */
export function detectPlayGpuProfile(
  userAgent?: string,
  search?: string
): PlayGpuProfile {
  const qs =
    search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const override = new URLSearchParams(qs).get('gpuProfile')?.toLowerCase();
  if (override === 'mobile' || override === 'desktop') return override;

  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const uaDataMobile = (nav as (Navigator & { userAgentData?: { mobile?: boolean } }) | undefined)
    ?.userAgentData?.mobile;
  if (uaDataMobile === true) return 'mobile';

  const ua = userAgent ?? nav?.userAgent ?? '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return 'mobile';
  return 'desktop';
}

/**
 * Verifies that a WebGPU adapter/device exposes the minimum compute limits required
 * by `nedo-web-sim` (e.g. WebGPU compatibility mode can cap storage buffers at 4).
 */
export function checkWebGPUComputeLimits(
  limits: Partial<Record<keyof typeof MIN_NEDO_WEBGPU_LIMITS, number>> | null | undefined
): { ok: boolean; reason?: string } {
  if (!limits) return { ok: false, reason: 'WebGPU adapter did not expose limits.' };
  for (const [key, required] of Object.entries(MIN_NEDO_WEBGPU_LIMITS) as [
    keyof typeof MIN_NEDO_WEBGPU_LIMITS,
    number
  ][]) {
    const actual = limits[key];
    if (typeof actual !== 'number' || actual < required) {
      return {
        ok: false,
        reason: `WebGPU ${key}=${actual ?? 'unknown'} < required ${required}`
      };
    }
  }
  return { ok: true };
}

/**
 * Picks a minimal, stable set of WebGPU device features instead of requesting every
 * feature the adapter advertises. On mobile/Android, `shader-f16` is omitted by default
 * to avoid Adreno/Mali SPIR-V compiler crashes on tiled f16 GEMM compute shaders.
 * `timing` adds `timestamp-query` for the `?perf=1` GPU pass timings.
 */
export function selectWebGPUFeatures(
  adapterFeatures: { has(feature: string): boolean },
  profile: PlayGpuProfile,
  precisionOverride?: 'f16' | 'fp32' | null,
  timing = false
): GPUFeatureName[] {
  const requested: GPUFeatureName[] = [];
  const allowF16 =
    precisionOverride === 'f16' ||
    (precisionOverride !== 'fp32' && profile === 'desktop');

  const candidates: GPUFeatureName[] =
    profile === 'mobile'
      ? ['depth32float-stencil8', 'float32-filterable']
      : [
          'depth-clip-control',
          'depth32float-stencil8',
          'float32-filterable',
          'rg11b10ufloat-renderable'
        ];

  // Preserve Three.js core-mode detection when the adapter advertises core-features-and-limits.
  if (adapterFeatures.has('core-features-and-limits')) {
    requested.push('core-features-and-limits' as GPUFeatureName);
  }
  if (allowF16) candidates.unshift('shader-f16');
  if (timing) candidates.push('timestamp-query');

  for (const name of candidates) {
    if (adapterFeatures.has(name)) {
      requested.push(name);
    }
  }
  return requested;
}

export interface CameraPresetOptions {
  fov?: number;
  near?: number;
  far?: number;
  minDistance?: number;
  maxDistance?: number;
  maxPolarAngle?: number;
  dampingFactor?: number;
}

/**
 * Build a right-handed WebGPU `[0, 1]` NDC depth perspective projection matrix
 * directly from a Three.js `PerspectiveCamera`, independent of `camera.coordinateSystem`.
 */
export function buildWebGPUPerspectiveMatrix(
  camera: THREE.PerspectiveCamera,
  out: Float32Array,
  offset = 0
): void {
  const fovRad = (camera.fov * Math.PI) / 180;
  const f = 1.0 / Math.tan(fovRad * 0.5);
  const aspect = Math.max(1e-4, camera.aspect);
  const near = camera.near;
  const far = camera.far;
  const nf = 1.0 / (near - far);

  // Column-major 4x4 (WebGPU depth range [0, 1])
  out[offset + 0] = f / aspect;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  out[offset + 3] = 0;

  out[offset + 4] = 0;
  out[offset + 5] = f;
  out[offset + 6] = 0;
  out[offset + 7] = 0;

  out[offset + 8] = 0;
  out[offset + 9] = 0;
  out[offset + 10] = far * nf;
  out[offset + 11] = -1;

  out[offset + 12] = 0;
  out[offset + 13] = 0;
  out[offset + 14] = far * near * nf;
  out[offset + 15] = 0;
}

/**
 * Shared WebGPU runtime owned by `/play` across all physics modes (`stage`, `cloth`, `tet`).
 *
 * Centralizes:
 * - Single `WebGPURenderer` & shared `GPUDevice`
 * - Shared `THREE.Scene`, `PerspectiveCamera`, `OrbitControls`, and studio lighting rig
 * - Startup Safari/WebKit `atomicCompareExchangeWeak` WGSL shim (`patchSafariAtomicCasIfNeeded`)
 * - Startup CSP-safe same-origin `.nedw` checkpoint load (`loadSameOriginNedoWeights`), cached once
 *   and reused by every mode so switching modes never triggers `fetch("data:...")` or duplicate fetches.
 */
export class PlayRuntime {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: WebGPURenderer;
  readonly device: GPUDevice | null;
  readonly backendKind: PlayBackendKind;
  readonly gpuProfile: PlayGpuProfile;
  readonly fallbackReason: string | null;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly orbit: OrbitControls;
  readonly lightsGroup: THREE.Group;
  readonly safariShimActive: boolean;
  readonly weightsAsset: ResolvedWeightsAsset;
  /** Frame, sort and GPU pass timings; always collected, shown when `perfReadout` is on. */
  readonly perf = new FramePerf();
  /** Compute pass timer; present only on WebGPU with `?perf=1` and `timestamp-query` support. */
  readonly gpuTimer: GpuPassTimer<SplatPassSlot> | null;
  /** True when the renderer times its own passes (`gpuDraw`). */
  readonly tracksGpuDraw: boolean;
  /** Whether the status line shows the timing readout. */
  perfReadout: boolean;

  private readonly ownsDevice: boolean;
  private readonly onWebGlContextLost: ((ev: Event) => void) | null;
  private disposed = false;

  private constructor(params: {
    canvas: HTMLCanvasElement;
    renderer: WebGPURenderer;
    device: GPUDevice | null;
    ownsDevice: boolean;
    backendKind: PlayBackendKind;
    gpuProfile: PlayGpuProfile;
    fallbackReason: string | null;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    orbit: OrbitControls;
    lightsGroup: THREE.Group;
    safariShimActive: boolean;
    weightsAsset: ResolvedWeightsAsset;
    onWebGlContextLost: ((ev: Event) => void) | null;
    perfRequested: boolean;
  }) {
    this.canvas = params.canvas;
    this.renderer = params.renderer;
    this.device = params.device;
    this.ownsDevice = params.ownsDevice;
    this.backendKind = params.backendKind;
    this.gpuProfile = params.gpuProfile;
    this.fallbackReason = params.fallbackReason;
    this.scene = params.scene;
    this.camera = params.camera;
    this.orbit = params.orbit;
    this.lightsGroup = params.lightsGroup;
    this.safariShimActive = params.safariShimActive;
    this.weightsAsset = params.weightsAsset;
    this.onWebGlContextLost = params.onWebGlContextLost;
    this.perfReadout = params.perfRequested;
    this.gpuTimer =
      params.perfRequested && params.device
        ? GpuPassTimer.create(params.device, SPLAT_PASS_SLOTS)
        : null;
    this.tracksGpuDraw =
      (params.renderer.backend as unknown as { trackTimestamp?: boolean }).trackTimestamp === true;
  }

  static async create(
    canvas: HTMLCanvasElement,
    width: number,
    height: number,
    options?: PlayRuntimeCreateOptions
  ): Promise<PlayRuntime | null> {
    const w = Math.max(320, width);
    const h = Math.max(320, height);
    const search = typeof window !== 'undefined' ? window.location.search : '';
    const params = new URLSearchParams(search);
    const gpuProfile = detectPlayGpuProfile(undefined, search);
    const perfRequested = isPerfRequested(search);
    const isMobile = gpuProfile === 'mobile';
    const forceWebGL = options?.forceWebGL === true || params.get('backend')?.toLowerCase() === 'webgl';
    const rawPrecision = params.get('precision')?.toLowerCase();
    const precisionOverride: 'f16' | 'fp32' | null =
      rawPrecision === 'f16' || rawPrecision === 'fp32' ? rawPrecision : null;

    let renderer: WebGPURenderer | null = null;
    let device: GPUDevice | null = null;
    let ownsDevice = false;
    let backendKind: PlayBackendKind = 'webgpu';
    let fallbackReason: string | null = null;

    if (!forceWebGL && typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu) {
      options?.onStatus?.('Initializing WebGPU…');
      let acquiredDevice: GPUDevice | null = null;
      let candidateRenderer: WebGPURenderer | null = null;
      try {
        // Try core WebGPU first, then compatibility mode (Chrome 146+ on Android can expose
        // compatibility adapters that still support >= 8 storage buffers when requested explicitly).
        let adapter = await navigator.gpu.requestAdapter({
          powerPreference: 'high-performance'
        });
        if (!adapter) {
          adapter = await navigator.gpu.requestAdapter({
            powerPreference: 'high-performance',
            featureLevel: 'compatibility'
          } as GPURequestAdapterOptions);
        }
        if (!adapter) {
          fallbackReason = 'no WebGPU adapter';
        } else {
          const limitCheck = checkWebGPUComputeLimits(adapter.limits);
          if (!limitCheck.ok) {
            fallbackReason = limitCheck.reason ?? 'WebGPU limits';
          } else {
            const requiredFeatures = selectWebGPUFeatures(
              adapter.features,
              gpuProfile,
              precisionOverride,
              perfRequested
            );
            const requiredLimits: Record<string, number> = {
              maxStorageBuffersPerShaderStage: MIN_NEDO_WEBGPU_LIMITS.maxStorageBuffersPerShaderStage,
              maxComputeWorkgroupStorageSize: MIN_NEDO_WEBGPU_LIMITS.maxComputeWorkgroupStorageSize,
              maxComputeInvocationsPerWorkgroup:
                MIN_NEDO_WEBGPU_LIMITS.maxComputeInvocationsPerWorkgroup,
              maxComputeWorkgroupSizeX: MIN_NEDO_WEBGPU_LIMITS.maxComputeWorkgroupSizeX
            };
            acquiredDevice = await adapter.requestDevice({ requiredFeatures, requiredLimits });
            if (options?.isCancelled?.()) {
              acquiredDevice.destroy();
              return null;
            }

            const mobilePixelRatioCap = w >= 700 ? 1.25 : 1.5;
            const pixelRatio = Math.min(
              window.devicePixelRatio || 1,
              isMobile ? mobilePixelRatioCap : 2
            );
            candidateRenderer = new WebGPURenderer({
              canvas,
              device: acquiredDevice,
              antialias: selectAntialias(search, pixelRatio, isMobile),
              powerPreference: 'high-performance',
              outputBufferType: isMobile ? THREE.UnsignedByteType : THREE.HalfFloatType,
              trackTimestamp: perfRequested
            });
            candidateRenderer.setPixelRatio(pixelRatio);
            candidateRenderer.setSize(w, h, false);
            candidateRenderer.toneMapping = THREE.ACESFilmicToneMapping;
            candidateRenderer.toneMappingExposure = 1.04;
            candidateRenderer.shadowMap.enabled = !isMobile;
            candidateRenderer.shadowMap.type = THREE.PCFShadowMap;

            await candidateRenderer.init();
            if (options?.isCancelled?.()) {
              candidateRenderer.dispose();
              acquiredDevice.destroy();
              return null;
            }

            const exposedDevice = getWebGPUDevice(candidateRenderer);
            if (!exposedDevice) {
              candidateRenderer.dispose();
              acquiredDevice.destroy();
              fallbackReason = 'WebGPU backend unavailable';
            } else {
              renderer = candidateRenderer;
              device = exposedDevice;
              ownsDevice = exposedDevice === acquiredDevice;
              backendKind = 'webgpu';
            }
          }
        }
      } catch (err) {
        candidateRenderer?.dispose();
        acquiredDevice?.destroy();
        fallbackReason = `WebGPU error: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else if (forceWebGL) {
      fallbackReason = 'WebGL2 mode';
    } else {
      fallbackReason = 'no navigator.gpu';
    }

    // Fallback to Three.js WebGL2 backend (Stage mode runs with NeDO cpu-ref physics)
    if (!renderer) {
      options?.onStatus?.('Initializing WebGL2 fallback…');
      const webglRenderer = new WebGPURenderer({
        canvas,
        forceWebGL: true,
        antialias: false,
        powerPreference: 'high-performance',
        outputBufferType: THREE.UnsignedByteType
      });
      // Keep WebGL2 pixel ratio at 1.0 on mobile/high-res foldables to preserve fill-rate FPS.
      webglRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1 : 1.5));
      webglRenderer.setSize(w, h, false);
      webglRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      webglRenderer.toneMappingExposure = 1.04;
      webglRenderer.shadowMap.enabled = false;

      await webglRenderer.init();
      if (options?.isCancelled?.()) {
        webglRenderer.dispose();
        return null;
      }
      renderer = webglRenderer;
      device = null;
      ownsDevice = false;
      backendKind = 'webgl2';
    }

    let safariShimActive = false;
    if (device) {
      const forceShim = params.get('safariAtomicShim') === '1';
      safariShimActive = await patchSafariAtomicCasIfNeeded(device, forceShim);
      if (options?.isCancelled?.()) {
        renderer.dispose();
        if (ownsDevice) device.destroy();
        return null;
      }
    }

    const weightsPrecisionReq: 'auto' | 'f16' | 'fp32' =
      backendKind === 'webgl2'
        ? 'fp32'
        : precisionOverride ?? (isMobile ? 'fp32' : 'auto');

    options?.onStatus?.('Loading NeDO physics weights…');
    const weightsAsset = await loadSameOriginNedoWeights(device ?? undefined, {
      precision: weightsPrecisionReq
    });
    if (options?.isCancelled?.()) {
      renderer.dispose();
      if (ownsDevice) device?.destroy();
      return null;
    }

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b0f18);

    const camera = new THREE.PerspectiveCamera(45, w / h, 0.05, 60);
    const orbit = new OrbitControls(camera, canvas);
    orbit.enableDamping = true;
    orbit.dampingFactor = 0.06;
    orbit.minDistance = 0.55;
    orbit.maxDistance = 14;
    orbit.maxPolarAngle = Math.PI * 0.495;

    const lightsGroup = new THREE.Group();
    lightsGroup.name = 'PlaySharedLights';

    const hemiLight = new THREE.HemisphereLight(0xfef7ed, 0x3b4152, 0.95);
    lightsGroup.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff4e0, 2.35);
    keyLight.position.set(3.2, 5.2, 2.6);
    keyLight.castShadow = !isMobile && backendKind === 'webgpu';
    if (keyLight.castShadow) {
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
    }
    lightsGroup.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xc8dcf8, 0.65);
    fillLight.position.set(-3.4, 2.4, -1.8);
    lightsGroup.add(fillLight);

    scene.add(lightsGroup);

    let lossNotified = false;
    let runtimeRef: PlayRuntime | null = null;
    const notifyDeviceLost = (reason: string, message: string) => {
      if (lossNotified || runtimeRef?.disposed || options?.isCancelled?.()) return;
      lossNotified = true;
      options?.onDeviceLost?.({ api: backendKind, reason, message });
    };

    const onWebGlContextLost =
      backendKind === 'webgl2'
        ? (ev: Event) => {
            ev.preventDefault();
            notifyDeviceLost('context-lost', 'WebGL2 context was lost.');
          }
        : null;
    if (onWebGlContextLost) {
      canvas.addEventListener('webglcontextlost', onWebGlContextLost, false);
    }

    if (device) {
      void device.lost.then((info) => {
        if (info.reason === 'destroyed') return;
        notifyDeviceLost(info.reason || 'unknown', info.message || 'WebGPU device was lost.');
      });
    }

    renderer.onDeviceLost = (info: { reason?: string | null; message?: string }) => {
      if (info?.reason === 'destroyed') return;
      notifyDeviceLost(
        info?.reason || 'unknown',
        info?.message || `${backendKind.toUpperCase()} device lost.`
      );
    };

    const rt = new PlayRuntime({
      canvas,
      renderer,
      device,
      ownsDevice,
      backendKind,
      gpuProfile,
      fallbackReason,
      scene,
      camera,
      orbit,
      lightsGroup,
      safariShimActive,
      weightsAsset,
      onWebGlContextLost,
      perfRequested
    });
    runtimeRef = rt;
    return rt;
  }

  get viewportWidth(): number {
    return Math.max(1, (this.canvas.clientWidth || 320) * this.renderer.getPixelRatio());
  }

  get viewportHeight(): number {
    return Math.max(1, (this.canvas.clientHeight || 320) * this.renderer.getPixelRatio());
  }

  resize(width: number, height: number): void {
    if (this.disposed) return;
    const w = Math.max(320, width);
    const h = Math.max(320, height);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  configureCamera(
    position: readonly [number, number, number],
    target: readonly [number, number, number],
    opts?: CameraPresetOptions
  ): void {
    if (this.disposed) return;
    if (opts?.fov !== undefined) this.camera.fov = opts.fov;
    if (opts?.near !== undefined) this.camera.near = opts.near;
    if (opts?.far !== undefined) this.camera.far = opts.far;
    this.camera.position.set(position[0], position[1], position[2]);
    this.camera.updateProjectionMatrix();

    this.orbit.enabled = true;
    if (opts?.minDistance !== undefined) this.orbit.minDistance = opts.minDistance;
    if (opts?.maxDistance !== undefined) this.orbit.maxDistance = opts.maxDistance;
    if (opts?.maxPolarAngle !== undefined) this.orbit.maxPolarAngle = opts.maxPolarAngle;
    if (opts?.dampingFactor !== undefined) this.orbit.dampingFactor = opts.dampingFactor;
    this.orbit.target.set(target[0], target[1], target[2]);
    this.orbit.update();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.onWebGlContextLost) {
      this.canvas.removeEventListener('webglcontextlost', this.onWebGlContextLost, false);
    }
    this.orbit.dispose();
    this.gpuTimer?.dispose();
    this.scene.remove(this.lightsGroup);
    this.renderer.dispose();
    if (this.ownsDevice && this.device) {
      this.device.destroy();
    }
  }
}
