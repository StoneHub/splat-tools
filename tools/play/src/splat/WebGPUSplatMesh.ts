import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Discard,
  Fn,
  If,
  attribute,
  cameraProjectionMatrix,
  cameraViewMatrix,
  clamp,
  dot,
  exp,
  float,
  length,
  max,
  min,
  normalize,
  positionLocal,
  select,
  sqrt,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { GaussianSplatScene } from './types';
import { SplatDepthSorter } from './SplatDepthSorter';

export interface WebGPUSplatOptions {
  /** Multiplier on splat covariance scales (default 1.0). */
  splatScale?: number;
  /** Multiplier on splat opacity (default 1.0). */
  opacityScale?: number;
  /** Small clip-space depth offset for fine-tuning compositing against thin surfaces (default 0.0). */
  depthBias?: number;
  /** Render order in Three.js scene (default 20 — renders AFTER opaque NeDO cloth/paper at 10, BEFORE shadow-catcher at 25). */
  renderOrder?: number;
  /** Maximum per-splat screen radius in pixels to cap mobile fill-rate spikes (default 420). */
  maxRadiusPx?: number;
}

/**
 * WebGPU-native 3D Gaussian Splat renderer for Three.js `WebGPURenderer` (TSL -> WGSL).
 *
 * Depth-compositing architecture (Track 3):
 * - Renders at `renderOrder = 20` with `depthTest: true, depthWrite: false` and `NormalBlending`.
 * - Dynamic NeDO cloth & paper meshes render first (`renderOrder = 10`, `depthWrite: true`),
 *   populating the hardware depth buffer with exact deformed surface depths.
 * - Each splat outputs the perspective-correct clip-space depth of its 3D center, so:
 *   - Splats BEHIND live cloth/paper are hardware depth-rejected (cloth cleanly occludes background splats).
 *   - Splats IN FRONT OF live cloth/paper pass depth test and alpha-blend with full Gaussian feathering
 *     over the cloth (e.g., foreground marble column occluding a silk sheet draping behind it!).
 *   - Back-to-front 16-bit bucket sorting handles splat-over-splat transparency cleanly.
 */
export class WebGPUSplatMesh {
  public readonly mesh: THREE.Mesh;
  public readonly geometry: THREE.InstancedBufferGeometry;
  public readonly material: MeshBasicNodeMaterial;
  public sceneData: GaussianSplatScene;

  private sorter: SplatDepthSorter;
  private centerAttr: THREE.InstancedBufferAttribute;
  private colorOpacityAttr: THREE.InstancedBufferAttribute;
  private covAAttr: THREE.InstancedBufferAttribute;
  private covBAttr: THREE.InstancedBufferAttribute;

  // TSL uniforms updated each frame from camera + UI
  private readonly uViewRow0 = uniform(new THREE.Vector3(1, 0, 0));
  private readonly uViewRow1 = uniform(new THREE.Vector3(0, 1, 0));
  private readonly uViewRow2 = uniform(new THREE.Vector3(0, 0, 1));
  private readonly uFocal = uniform(new THREE.Vector2(800, 800));
  private readonly uViewport = uniform(new THREE.Vector2(1280, 720));
  private readonly uTanFov = uniform(new THREE.Vector2(0.8, 0.5));
  private readonly uSplatScale = uniform(1.0);
  private readonly uOpacityScale = uniform(1.0);
  private readonly uDepthBias = uniform(0.0);
  private readonly uMaxRadiusPx = uniform(420.0);

  // Scratch vectors to avoid per-frame allocations
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpCamPos = new THREE.Vector3();
  private lastSortMs = 0;

  /** Bytes of instance data re-uploaded after every re-sort (13 floats per splat). */
  public get sortUploadBytes(): number {
    return this.sceneData.count * 13 * 4;
  }

  /** Called after each re-sort with the main-thread time it took. */
  public onSort: ((sortMs: number, uploadBytes: number) => void) | null = null;

  constructor(sceneData: GaussianSplatScene, options: WebGPUSplatOptions = {}) {
    this.sceneData = sceneData;
    this.uSplatScale.value = options.splatScale ?? 1.0;
    this.uOpacityScale.value = options.opacityScale ?? 1.0;
    this.uDepthBias.value = options.depthBias ?? 0.0;
    this.uMaxRadiusPx.value = options.maxRadiusPx ?? 420.0;

    this.sorter = new SplatDepthSorter(sceneData);

    // Base unit quad [-1, 1]^2 (2 triangles, 4 vertices)
    this.geometry = new THREE.InstancedBufferGeometry();
    const quadPos = new Float32Array([
      -1, -1, 0,
       1, -1, 0,
       1,  1, 0,
      -1,  1, 0,
    ]);
    this.geometry.setAttribute('position', new THREE.BufferAttribute(quadPos, 3));
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);

    // Convert initial sRGB colors to linear for physically consistent WebGPU tone mapping
    this.convertSorterColorsToLinear();

    this.centerAttr = new THREE.InstancedBufferAttribute(this.sorter.outCenters, 3);
    this.colorOpacityAttr = new THREE.InstancedBufferAttribute(this.sorter.outColorOpacity, 4);
    this.covAAttr = new THREE.InstancedBufferAttribute(this.sorter.outCovA, 3);
    this.covBAttr = new THREE.InstancedBufferAttribute(this.sorter.outCovB, 3);

    this.centerAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorOpacityAttr.setUsage(THREE.DynamicDrawUsage);
    this.covAAttr.setUsage(THREE.DynamicDrawUsage);
    this.covBAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry.setAttribute('aCenter', this.centerAttr);
    this.geometry.setAttribute('aColorOpacity', this.colorOpacityAttr);
    this.geometry.setAttribute('aCovA', this.covAAttr);
    this.geometry.setAttribute('aCovB', this.covBAttr);
    this.geometry.instanceCount = sceneData.count;

    // Build TSL EWA Gaussian Splatting Material
    this.material = this.createMaterial();

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = `WebGPUSplatMesh(${sceneData.name})`;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = options.renderOrder ?? 20;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  /**
   * Converts the sorter's internal sRGB color buffer to linear RGB once after loading,
   * so colors render accurately under WebGPURenderer ACESFilmic/AgX tone mapping + sRGB output.
   */
  private convertSorterColorsToLinear(): void {
    const src = (this.sorter as unknown as { srcColorOpacity: Float32Array }).srcColorOpacity;
    const count = this.sceneData.count;
    for (let i = 0; i < count; i++) {
      const i4 = i * 4;
      src[i4] = srgbToLinear(src[i4]);
      src[i4 + 1] = srgbToLinear(src[i4 + 1]);
      src[i4 + 2] = srgbToLinear(src[i4 + 2]);
    }
  }

  private createMaterial(): MeshBasicNodeMaterial {
    const material = new MeshBasicNodeMaterial();
    material.transparent = true;
    material.depthTest = true;
    material.depthWrite = false;
    material.side = THREE.DoubleSide;
    material.forceSinglePass = true;
    material.blending = THREE.NormalBlending;
    material.toneMapped = true;

    const aCenter = attribute('aCenter', 'vec3');
    const aColorOpacity = attribute('aColorOpacity', 'vec4');
    const aCovA = attribute('aCovA', 'vec3');
    const aCovB = attribute('aCovB', 'vec3');

    const vQuad = varying(vec2(0.0, 0.0), 'vSplatQuad');
    const vColorOpacity = varying(vec4(1.0, 1.0, 1.0, 1.0), 'vSplatColorOpacity');

    const uViewRow0 = this.uViewRow0;
    const uViewRow1 = this.uViewRow1;
    const uViewRow2 = this.uViewRow2;
    const uFocal = this.uFocal;
    const uViewport = this.uViewport;
    const uTanFov = this.uTanFov;
    const uSplatScale = this.uSplatScale;
    const uOpacityScale = this.uOpacityScale;
    const uDepthBias = this.uDepthBias;
    const uMaxRadiusPx = this.uMaxRadiusPx;

    material.vertexNode = Fn(() => {
      const worldCenter = vec4(aCenter, 1.0);
      const viewCenter = cameraViewMatrix.mul(worldCenter);
      const clipCenter = cameraProjectionMatrix.mul(viewCenter);

      // Cull splats behind camera near plane or far outside frustum
      const behind = viewCenter.z.greaterThan(-0.08);
      const clipBound = clipCenter.w.mul(1.35);
      const outFrustum = clipCenter.x
        .abs()
        .greaterThan(clipBound)
        .or(clipCenter.y.abs().greaterThan(clipBound));

      const opacity = aColorOpacity.w.mul(uOpacityScale);
      const invisible = opacity.lessThan(0.008);

      const culled = behind.or(outFrustum).or(invisible);

      // Distance in front of camera (positive z = -viewCenter.z)
      const z = max(float(0.08), viewCenter.z.negate());
      const invZ = float(1.0).div(z);

      // Clamp view-space tan angles to avoid EWA Jacobian blowup near frustum borders
      const limX = uTanFov.x.mul(1.35);
      const limY = uTanFov.y.mul(1.35);
      const tx = clamp(viewCenter.x.mul(invZ), limX.negate(), limX).mul(z);
      const ty = clamp(viewCenter.y.mul(invZ), limY.negate(), limY).mul(z);

      // Scale 3D covariance by uSplatScale^2
      const s2 = uSplatScale.mul(uSplatScale);
      const covA = aCovA.mul(s2);
      const covB = aCovB.mul(s2);

      // Symmetric 3x3 world covariance rows:
      // c0 = (Σxx, Σxy, Σxz), c1 = (Σxy, Σyy, Σyz), c2 = (Σxz, Σyz, Σzz)
      const c0 = vec3(covA.x, covA.y, covA.z);
      const c1 = vec3(covA.y, covB.x, covB.y);
      const c2 = vec3(covA.z, covB.y, covB.z);

      // Transform 3D covariance into view space: V = W * Σ * W^T
      const row0 = uViewRow0;
      const row1 = uViewRow1;
      const row2 = uViewRow2;

      const u0 = vec3(dot(c0, row0), dot(c1, row0), dot(c2, row0));
      const u1 = vec3(dot(c0, row1), dot(c1, row1), dot(c2, row1));
      const u2 = vec3(dot(c0, row2), dot(c1, row2), dot(c2, row2));

      const v00 = dot(row0, u0);
      const v01 = dot(row0, u1);
      const v02 = dot(row0, u2);
      const v11 = dot(row1, u1);
      const v12 = dot(row1, u2);
      const v22 = dot(row2, u2);

      // EWA perspective Jacobian J (pixel units per meter):
      // u = fx * tx / (-tz), v = fy * ty / (-tz)
      // du/dtx = fx/z, du/dtz = +fx*tx/z^2
      // dv/dty = fy/z, dv/dtz = +fy*ty/z^2
      const invZ2 = invZ.mul(invZ);
      const j00 = uFocal.x.mul(invZ);
      const j02 = uFocal.x.mul(tx).mul(invZ2);
      const j11 = uFocal.y.mul(invZ);
      const j12 = uFocal.y.mul(ty).mul(invZ2);

      // 2D pixel-space covariance Σ_2d = J * V * J^T + 0.3 * I (low-pass AA filter)
      const cov2d00 = j00
        .mul(j00)
        .mul(v00)
        .add(float(2.0).mul(j00).mul(j02).mul(v02))
        .add(j02.mul(j02).mul(v22))
        .add(0.32);
      const cov2d01 = j00
        .mul(j11)
        .mul(v01)
        .add(j00.mul(j12).mul(v02))
        .add(j02.mul(j11).mul(v12))
        .add(j02.mul(j12).mul(v22));
      const cov2d11 = j11
        .mul(j11)
        .mul(v11)
        .add(float(2.0).mul(j11).mul(j12).mul(v12))
        .add(j12.mul(j12).mul(v22))
        .add(0.32);

      // Stable 2x2 symmetric eigendecomposition
      const mid = float(0.5).mul(cov2d00.add(cov2d11));
      const halfDiff = float(0.5).mul(cov2d00.sub(cov2d11));
      const rad = sqrt(halfDiff.mul(halfDiff).add(cov2d01.mul(cov2d01)));
      const lambda1 = max(float(0.15), mid.add(rad));
      const lambda2 = max(float(0.15), mid.sub(rad));

      // Principal eigenvector (branchless selection avoids cancellation near diagonal)
      const eigA = vec2(lambda1.sub(cov2d11), cov2d01);
      const eigB = vec2(cov2d01, lambda1.sub(cov2d00));
      const rawAxis = select(cov2d00.greaterThanEqual(cov2d11), eigA, eigB);
      const axisLen = length(rawAxis);
      const majorAxis = select(axisLen.greaterThan(1e-6), normalize(rawAxis), vec2(1.0, 0.0));
      const minorAxis = vec2(majorAxis.y.negate(), majorAxis.x);

      // Expand quad to 2.8 sigma (clamped to prevent huge fill-rate spikes)
      const sigmaMult = float(2.8);
      const r1 = min(sqrt(lambda1).mul(sigmaMult), uMaxRadiusPx);
      const r2 = min(sqrt(lambda2).mul(sigmaMult), uMaxRadiusPx);

      const q = positionLocal.xy;
      const pxOffset = majorAxis.mul(q.x.mul(r1)).add(minorAxis.mul(q.y.mul(r2)));
      const ndcOffset = pxOffset.mul(vec2(2.0, 2.0).div(uViewport));

      vQuad.assign(q.mul(sigmaMult));
      vColorOpacity.assign(vec4(aColorOpacity.xyz, clamp(opacity, 0.0, 1.0)));

      const outX = clipCenter.x.add(ndcOffset.x.mul(clipCenter.w));
      const outY = clipCenter.y.add(ndcOffset.y.mul(clipCenter.w));
      const outPos = vec4(
        outX,
        outY,
        clipCenter.z.add(uDepthBias.mul(clipCenter.w)),
        clipCenter.w,
      );

      // Move culled splats off-clip so they rasterize zero fragments
      return select(culled, vec4(0.0, 0.0, 2.0, 1.0), outPos);
    })();

    material.colorNode = vColorOpacity.xyz;

    material.opacityNode = Fn(() => {
      const r2 = dot(vQuad, vQuad);
      If(r2.greaterThan(7.84), () => {
        Discard();
      });
      const gauss = exp(float(-0.5).mul(r2));
      const alpha = vColorOpacity.w.mul(gauss);
      If(alpha.lessThan(0.008), () => {
        Discard();
      });
      return clamp(alpha, 0.0, 0.995);
    })();

    return material;
  }

  /**
   * Synchronizes camera uniforms and performs back-to-front depth sorting when needed.
   * Call once per frame right before `renderer.render(scene, camera)`.
   */
  public update(
    camera: THREE.PerspectiveCamera,
    viewportWidth: number,
    viewportHeight: number,
    forceSort = false,
  ): void {
    camera.updateMatrixWorld();

    // Extract rows of camera view matrix (upper-left 3x3 of matrixWorldInverse)
    // THREE.Matrix4 stores elements in column-major order:
    // row 0 = (e[0], e[4], e[8]), row 1 = (e[1], e[5], e[9]), row 2 = (e[2], e[6], e[10])
    const e = camera.matrixWorldInverse.elements;
    this.uViewRow0.value.set(e[0], e[4], e[8]);
    this.uViewRow1.value.set(e[1], e[5], e[9]);
    this.uViewRow2.value.set(e[2], e[6], e[10]);

    const w = Math.max(1, viewportWidth);
    const h = Math.max(1, viewportHeight);
    this.uViewport.value.set(w, h);

    const p = camera.projectionMatrix.elements;
    const fx = 0.5 * w * p[0];
    const fy = 0.5 * h * p[5];
    this.uFocal.value.set(fx, fy);

    const tanFovY = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
    const tanFovX = tanFovY * (w / h);
    this.uTanFov.value.set(tanFovX, tanFovY);

    // Camera forward vector in world space is -row2 of view matrix
    this.tmpForward.set(-e[2], -e[6], -e[10]).normalize();
    this.tmpCamPos.setFromMatrixPosition(camera.matrixWorld);

    const t0 = performance.now();
    const sorted = this.sorter.sortIfNeeded(
      [this.tmpForward.x, this.tmpForward.y, this.tmpForward.z],
      [this.tmpCamPos.x, this.tmpCamPos.y, this.tmpCamPos.z],
      forceSort,
    );
    if (sorted) {
      this.lastSortMs = performance.now() - t0;
      this.centerAttr.needsUpdate = true;
      this.colorOpacityAttr.needsUpdate = true;
      this.covAAttr.needsUpdate = true;
      this.covBAttr.needsUpdate = true;
      this.onSort?.(this.lastSortMs, this.sortUploadBytes);
    }
  }

  /**
   * Hot-swaps the loaded Gaussian Splat scene (e.g. after dropping a `.ply` / `.splat` file).
   */
  public setScene(sceneData: GaussianSplatScene): void {
    this.sceneData = sceneData;
    this.sorter = new SplatDepthSorter(sceneData);
    this.convertSorterColorsToLinear();

    this.centerAttr = new THREE.InstancedBufferAttribute(this.sorter.outCenters, 3);
    this.colorOpacityAttr = new THREE.InstancedBufferAttribute(this.sorter.outColorOpacity, 4);
    this.covAAttr = new THREE.InstancedBufferAttribute(this.sorter.outCovA, 3);
    this.covBAttr = new THREE.InstancedBufferAttribute(this.sorter.outCovB, 3);

    this.centerAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorOpacityAttr.setUsage(THREE.DynamicDrawUsage);
    this.covAAttr.setUsage(THREE.DynamicDrawUsage);
    this.covBAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry.setAttribute('aCenter', this.centerAttr);
    this.geometry.setAttribute('aColorOpacity', this.colorOpacityAttr);
    this.geometry.setAttribute('aCovA', this.covAAttr);
    this.geometry.setAttribute('aCovB', this.covBAttr);
    this.geometry.instanceCount = sceneData.count;
    this.mesh.name = `WebGPUSplatMesh(${sceneData.name})`;
  }

  public setSplatScale(scale: number): void {
    this.uSplatScale.value = scale;
  }

  public setOpacityScale(opacity: number): void {
    this.uOpacityScale.value = opacity;
  }

  public setDepthBias(bias: number): void {
    this.uDepthBias.value = bias;
  }

  public getLastSortMs(): number {
    return this.lastSortMs;
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

function srgbToLinear(c: number): number {
  const clamped = c < 0 ? 0 : c > 1 ? 1 : c;
  return clamped <= 0.04045 ? clamped / 12.92 : Math.pow((clamped + 0.055) / 1.055, 2.4);
}
