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
  floor,
  fract,
  int,
  ivec2,
  length,
  max,
  min,
  normalize,
  positionLocal,
  select,
  sqrt,
  textureLoad,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { GaussianSplatScene } from './types';
import { SplatDepthSorter, type SplatSortThread } from './SplatDepthSorter';
import { SPLAT_TEXELS, packSplatData } from './splatDataTexture';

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
  /** Largest texture dimension the device supports (default 8192, the WebGPU baseline). */
  maxTextureSize?: number;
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
 *
 * Data layout:
 * - Per-splat data (center, covariance, color, opacity) lives in one float texture written once
 *   per scene (`splatDataTexture.ts`), read in the vertex stage on both WebGPU and WebGL2.
 * - Draw order is one `uint32` per instance (`aOrder`), sorted in a Web Worker
 *   (`SplatDepthSorter`). A re-sort uploads 4 bytes per splat and nothing else.
 */
export class WebGPUSplatMesh {
  public readonly mesh: THREE.Mesh;
  public readonly geometry: THREE.InstancedBufferGeometry;
  public material: MeshBasicNodeMaterial;
  public sceneData: GaussianSplatScene;

  private sorter!: SplatDepthSorter;
  private orderAttr!: THREE.InstancedBufferAttribute;
  private dataTexture!: THREE.DataTexture;
  private dataWidthShift = 12;
  private readonly maxTextureSize: number;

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

  /** Bytes uploaded after every re-sort: one `uint32` index per splat. */
  public get sortUploadBytes(): number {
    return this.sceneData.count * 4;
  }

  /** Called after each re-sort with how long it took, where it ran, and the bytes it uploads. */
  public onSort: ((sortMs: number, uploadBytes: number, thread: SplatSortThread) => void) | null =
    null;

  constructor(sceneData: GaussianSplatScene, options: WebGPUSplatOptions = {}) {
    this.sceneData = sceneData;
    this.uSplatScale.value = options.splatScale ?? 1.0;
    this.uOpacityScale.value = options.opacityScale ?? 1.0;
    this.uDepthBias.value = options.depthBias ?? 0.0;
    this.uMaxRadiusPx.value = options.maxRadiusPx ?? 420.0;

    this.maxTextureSize = options.maxTextureSize ?? 8192;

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

    this.bindScene(sceneData);
    this.material = this.createMaterial();

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = `WebGPUSplatMesh(${sceneData.name})`;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = options.renderOrder ?? 20;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  /** Uploads a scene's static splat data and starts a sorter for it. */
  private bindScene(sceneData: GaussianSplatScene): void {
    const packed = packSplatData(sceneData, this.maxTextureSize);
    const texture = new THREE.DataTexture(
      packed.data,
      packed.width,
      packed.height,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    texture.minFilter = THREE.NearestFilter;
    texture.magFilter = THREE.NearestFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    this.dataTexture = texture;
    this.dataWidthShift = packed.widthShift;

    this.sorter = new SplatDepthSorter(sceneData.positions, sceneData.count);
    this.sorter.onSorted = (ms, thread) => {
      this.lastSortMs = ms;
      this.onSort?.(ms, this.sortUploadBytes, thread);
    };

    this.orderAttr = new THREE.InstancedBufferAttribute(this.sorter.order, 1);
    this.orderAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('aOrder', this.orderAttr);
    this.geometry.instanceCount = sceneData.count;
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

    // Fetch this instance's splat from the data texture (layout in `splatDataTexture.ts`).
    const dataTexture = this.dataTexture;
    const widthShift = this.dataWidthShift;
    const widthMask = (1 << widthShift) - 1;
    const firstTexel = int(attribute('aOrder', 'uint')).mul(SPLAT_TEXELS);
    const fetchTexel = (k: number) => {
      const t = firstTexel.add(k);
      return textureLoad(dataTexture, ivec2(t.bitAnd(widthMask), t.shiftRight(widthShift)));
    };
    const texel0 = fetchTexel(0);
    const texel1 = fetchTexel(1);
    const texel2 = fetchTexel(2);
    const aCenter = texel0.xyz;
    const aCovA = vec3(texel0.w, texel1.x, texel1.y);
    const aCovB = vec3(texel1.z, texel1.w, texel2.x);
    // texel2.w = round(opacity * 1023) + blue
    const aColorOpacity = vec4(texel2.y, texel2.z, fract(texel2.w), floor(texel2.w).div(1023.0));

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

    const orderChanged = this.sorter.update(
      [this.tmpForward.x, this.tmpForward.y, this.tmpForward.z],
      [this.tmpCamPos.x, this.tmpCamPos.y, this.tmpCamPos.z],
      forceSort,
    );
    if (orderChanged) this.orderAttr.needsUpdate = true;
  }

  /**
   * Hot-swaps the loaded Gaussian Splat scene (e.g. after dropping a `.ply` / `.splat` file).
   */
  public setScene(sceneData: GaussianSplatScene): void {
    const oldTexture = this.dataTexture;
    const oldMaterial = this.material;
    this.sorter.dispose();

    this.sceneData = sceneData;
    this.bindScene(sceneData);
    // The texture size is baked into the shader, so each scene gets its own material.
    this.material = this.createMaterial();
    this.mesh.material = this.material;
    this.mesh.name = `WebGPUSplatMesh(${sceneData.name})`;

    oldMaterial.dispose();
    oldTexture.dispose();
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
    this.sorter.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.dataTexture.dispose();
  }
}
