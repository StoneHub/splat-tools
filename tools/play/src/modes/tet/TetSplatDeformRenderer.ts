/// <reference types="@webgpu/types" />
import type * as THREE from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import type { GPUBufferViewSlice } from 'nedo-web-sim';
import { buildWebGPUPerspectiveMatrix } from '../../runtime/playRuntime';
import { GpuSplatSortGather, uploadStorageBuffer } from '../../runtime/gpuSplatPipeline';
import type { GpuPassTimer, SplatPassSlot } from '../../runtime/gpuPassTimer';
import type { SplatTetBinding, TetCageData, TetSplatCloud } from './types';
import { packRestCovariances } from './covarianceMath';
import { TET_SPLAT_DEFORM_WGSL } from './tetDeformWgsl';

export interface TetSplatRenderOptions {
  splatScale?: number;
  useCovDeform?: boolean;
  strainHeatmapMix?: number;
}

const deformPipelineCache = new WeakMap<GPUDevice, GPUComputePipeline>();

function getOrCreateTetDeformPipeline(device: GPUDevice): GPUComputePipeline {
  const cached = deformPipelineCache.get(device);
  if (cached) return cached;

  const module = device.createShaderModule({
    label: 'play-tet-deform-wgsl',
    code: TET_SPLAT_DEFORM_WGSL
  });
  const pipeline = device.createComputePipeline({
    label: 'play-tet-deform-pipeline',
    layout: 'auto',
    compute: { module, entryPoint: 'main' }
  });
  deformPipelineCache.set(device, pipeline);
  return pipeline;
}

export class TetSplatDeformRenderer {
  readonly mesh: THREE.Mesh;
  readonly splatCount: number;
  readonly paddedCount: number;

  private readonly device: GPUDevice;
  private readonly deformPipeline: GPUComputePipeline;
  private readonly sortGather: GpuSplatSortGather;

  private readonly tetRestBuf: GPUBuffer;
  private readonly splatRestBuf: GPUBuffer;
  private readonly deformUniformBuf: GPUBuffer;
  private readonly deformUniformCpu = new ArrayBuffer(176);
  private readonly deformUniformF32 = new Float32Array(this.deformUniformCpu);
  private readonly deformUniformU32 = new Uint32Array(this.deformUniformCpu);

  private cachedPackedPosBuf: GPUBuffer | null = null;
  private deformBindGroup: GPUBindGroup | null = null;
  private disposed = false;

  constructor(
    renderer: WebGPURenderer,
    device: GPUDevice,
    cloud: TetSplatCloud,
    cage: TetCageData,
    binding: SplatTetBinding
  ) {
    this.device = device;
    this.splatCount = cloud.count;
    this.deformPipeline = getOrCreateTetDeformPipeline(device);

    this.sortGather = new GpuSplatSortGather(renderer, device, cloud.count, {
      label: 'play-tet-splats',
      renderOrder: 10,
      toneMapped: true
    });
    this.mesh = this.sortGather.mesh;
    this.paddedCount = this.sortGather.paddedCount;

    const tetRestRaw = new ArrayBuffer(Math.max(64, cage.tetCount * 64));
    const tetRestU32 = new Uint32Array(tetRestRaw);
    const tetRestF32 = new Float32Array(tetRestRaw);
    for (let t = 0; t < cage.tetCount; t++) {
      const b16 = t * 16;
      const t4 = t * 4;
      const m9 = t * 9;
      tetRestU32[b16 + 0] = cage.tetrahedra[t4 + 0];
      tetRestU32[b16 + 1] = cage.tetrahedra[t4 + 1];
      tetRestU32[b16 + 2] = cage.tetrahedra[t4 + 2];
      tetRestU32[b16 + 3] = cage.tetrahedra[t4 + 3];

      tetRestF32[b16 + 4] = cage.dmInv[m9 + 0];
      tetRestF32[b16 + 5] = cage.dmInv[m9 + 1];
      tetRestF32[b16 + 6] = cage.dmInv[m9 + 2];
      tetRestF32[b16 + 7] = 0;

      tetRestF32[b16 + 8] = cage.dmInv[m9 + 3];
      tetRestF32[b16 + 9] = cage.dmInv[m9 + 4];
      tetRestF32[b16 + 10] = cage.dmInv[m9 + 5];
      tetRestF32[b16 + 11] = 0;

      tetRestF32[b16 + 12] = cage.dmInv[m9 + 6];
      tetRestF32[b16 + 13] = cage.dmInv[m9 + 7];
      tetRestF32[b16 + 14] = cage.dmInv[m9 + 8];
      tetRestF32[b16 + 15] = 0;
    }
    this.tetRestBuf = uploadStorageBuffer(device, 'play-tet-rest', tetRestU32);

    const packedCov6 = packRestCovariances(cloud.count, cloud.scales, cloud.rotations);
    const splatRestRaw = new ArrayBuffer(Math.max(64, cloud.count * 64));
    const splatRestF32 = new Float32Array(splatRestRaw);
    const splatRestU32 = new Uint32Array(splatRestRaw);
    for (let i = 0; i < cloud.count; i++) {
      const b16 = i * 16;
      const w4 = i * 4;
      const c6 = i * 6;
      const c3 = i * 3;

      splatRestF32[b16 + 0] = binding.baryWeights[w4 + 0];
      splatRestF32[b16 + 1] = binding.baryWeights[w4 + 1];
      splatRestF32[b16 + 2] = binding.baryWeights[w4 + 2];
      splatRestF32[b16 + 3] = binding.baryWeights[w4 + 3];

      splatRestF32[b16 + 4] = packedCov6[c6 + 0];
      splatRestF32[b16 + 5] = packedCov6[c6 + 1];
      splatRestF32[b16 + 6] = packedCov6[c6 + 2];
      splatRestF32[b16 + 7] = packedCov6[c6 + 3];

      splatRestF32[b16 + 8] = packedCov6[c6 + 4];
      splatRestF32[b16 + 9] = packedCov6[c6 + 5];
      splatRestU32[b16 + 10] = binding.tetIndices[i];
      splatRestF32[b16 + 11] = 0;

      splatRestF32[b16 + 12] = cloud.colors[c3 + 0];
      splatRestF32[b16 + 13] = cloud.colors[c3 + 1];
      splatRestF32[b16 + 14] = cloud.colors[c3 + 2];
      splatRestF32[b16 + 15] = cloud.opacities[i];
    }
    this.splatRestBuf = uploadStorageBuffer(device, 'play-tet-splat-rest', splatRestU32);

    this.deformUniformBuf = device.createBuffer({
      label: 'play-tet-deform-uniforms',
      size: 176,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
  }

  encodeUpdate(
    encoder: GPUCommandEncoder,
    packedPosView: GPUBufferViewSlice,
    camera: THREE.PerspectiveCamera,
    viewportWidth: number,
    viewportHeight: number,
    options: TetSplatRenderOptions = {},
    timer?: GpuPassTimer<SplatPassSlot> | null
  ): void {
    if (this.disposed || this.splatCount === 0) return;

    if (this.cachedPackedPosBuf !== packedPosView.buffer || !this.deformBindGroup) {
      this.cachedPackedPosBuf = packedPosView.buffer;
      this.deformBindGroup = this.device.createBindGroup({
        label: 'play-tet-deform-bg',
        layout: this.deformPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.deformUniformBuf } },
          { binding: 1, resource: { buffer: packedPosView.buffer } },
          { binding: 2, resource: { buffer: this.tetRestBuf } },
          { binding: 3, resource: { buffer: this.splatRestBuf } },
          { binding: 4, resource: { buffer: this.sortGather.projectedBuf } },
          { binding: 5, resource: { buffer: this.sortGather.sortKeysBuf } },
          { binding: 6, resource: { buffer: this.sortGather.sortValsBuf } }
        ]
      });
    }

    camera.updateMatrixWorld();
    const viewElems = camera.matrixWorldInverse.elements;
    for (let k = 0; k < 16; k++) {
      this.deformUniformF32[k] = viewElems[k];
    }
    buildWebGPUPerspectiveMatrix(camera, this.deformUniformF32, 16);

    this.deformUniformF32[32] = Math.max(1, viewportWidth);
    this.deformUniformF32[33] = Math.max(1, viewportHeight);
    this.deformUniformF32[34] = camera.near;
    this.deformUniformF32[35] = camera.far;

    const vertOffset = Math.floor(packedPosView.byteOffset / 12);
    const useCovDeform = options.useCovDeform ?? true;

    this.deformUniformU32[36] = this.splatCount;
    this.deformUniformU32[37] = this.paddedCount;
    this.deformUniformU32[38] = vertOffset;
    this.deformUniformU32[39] = useCovDeform ? 1 : 0;

    this.deformUniformF32[40] = options.splatScale ?? 1.0;
    this.deformUniformF32[41] = options.strainHeatmapMix ?? 0.0;
    this.deformUniformF32[42] = 0;
    this.deformUniformF32[43] = 0;

    this.device.queue.writeBuffer(this.deformUniformBuf, 0, this.deformUniformCpu);

    const pass = encoder.beginComputePass({
      label: 'play-tet-deform-sort-gather',
      timestampWrites: timer?.writes('project')
    });
    pass.setPipeline(this.deformPipeline);
    pass.setBindGroup(0, this.deformBindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.paddedCount / 128));

    if (timer) {
      pass.end();
      this.sortGather.encodeTimedSortAndGather(encoder, timer);
    } else {
      this.sortGather.encodeSortAndGather(pass);
      pass.end();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.tetRestBuf.destroy();
    this.splatRestBuf.destroy();
    this.deformUniformBuf.destroy();
    this.sortGather.dispose();
  }
}
