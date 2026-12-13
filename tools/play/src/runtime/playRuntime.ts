/// <reference types="@webgpu/types" />
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { getWebGPUDevice } from 'nedo-web-sim/three';
import { loadSameOriginNedoWeights, type ResolvedWeightsAsset } from '../stage/nedoWeights';
import { patchSafariAtomicCasIfNeeded } from '../stage/safariWebGpuPatch';

export { loadSameOriginNedoWeights, type ResolvedWeightsAsset } from '../stage/nedoWeights';
export { patchSafariAtomicCasIfNeeded } from '../stage/safariWebGpuPatch';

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
  readonly device: GPUDevice;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly orbit: OrbitControls;
  readonly lightsGroup: THREE.Group;
  readonly safariShimActive: boolean;
  readonly weightsAsset: ResolvedWeightsAsset;

  private disposed = false;

  private constructor(params: {
    canvas: HTMLCanvasElement;
    renderer: WebGPURenderer;
    device: GPUDevice;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    orbit: OrbitControls;
    lightsGroup: THREE.Group;
    safariShimActive: boolean;
    weightsAsset: ResolvedWeightsAsset;
  }) {
    this.canvas = params.canvas;
    this.renderer = params.renderer;
    this.device = params.device;
    this.scene = params.scene;
    this.camera = params.camera;
    this.orbit = params.orbit;
    this.lightsGroup = params.lightsGroup;
    this.safariShimActive = params.safariShimActive;
    this.weightsAsset = params.weightsAsset;
  }

  static async create(
    canvas: HTMLCanvasElement,
    width: number,
    height: number,
    options?: {
      onStatus?: (msg: string) => void;
      isCancelled?: () => boolean;
    }
  ): Promise<PlayRuntime | null> {
    const w = Math.max(320, width);
    const h = Math.max(320, height);

    const renderer = new WebGPURenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance'
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;

    options?.onStatus?.('Initializing WebGPU…');
    await renderer.init();
    if (options?.isCancelled?.()) {
      renderer.dispose();
      return null;
    }

    const device = getWebGPUDevice(renderer);
    if (!device) {
      renderer.dispose();
      throw new Error('Three.js WebGPURenderer did not expose a WebGPU GPUDevice.');
    }

    const forceShim =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('safariAtomicShim') === '1';
    const safariShimActive = await patchSafariAtomicCasIfNeeded(device, forceShim);
    if (options?.isCancelled?.()) {
      renderer.dispose();
      return null;
    }

    options?.onStatus?.('Loading NeDO physics weights…');
    const weightsAsset = await loadSameOriginNedoWeights(device, { precision: 'auto' });
    if (options?.isCancelled?.()) {
      renderer.dispose();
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
    lightsGroup.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xc8dcf8, 0.65);
    fillLight.position.set(-3.4, 2.4, -1.8);
    lightsGroup.add(fillLight);

    scene.add(lightsGroup);

    return new PlayRuntime({
      canvas,
      renderer,
      device,
      scene,
      camera,
      orbit,
      lightsGroup,
      safariShimActive,
      weightsAsset
    });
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
    this.orbit.dispose();
    this.scene.remove(this.lightsGroup);
    this.renderer.dispose();
  }
}
