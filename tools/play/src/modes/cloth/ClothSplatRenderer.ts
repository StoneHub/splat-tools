/// <reference types="@webgpu/types" />
import type * as THREE from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { buildWebGPUPerspectiveMatrix } from '../../runtime/playRuntime';
import { GpuSplatSortGather } from '../../runtime/gpuSplatPipeline';
import type { GpuPassTimer, SplatPassSlot } from '../../runtime/gpuPassTimer';
import { CLOTH_PROJECT_WGSL } from './clothProjectWgsl';

const projectPipelineCache = new WeakMap<GPUDevice, GPUComputePipeline>();

function getOrCreateClothProjectPipeline(device: GPUDevice): GPUComputePipeline {
  const cached = projectPipelineCache.get(device);
  if (cached) return cached;

  const module = device.createShaderModule({
    label: 'play-cloth-project-wgsl',
    code: CLOTH_PROJECT_WGSL
  });
  const pipeline = device.createComputePipeline({
    label: 'play-cloth-project-pipeline',
    layout: 'auto',
    compute: { module, entryPoint: 'main' }
  });
  projectPipelineCache.set(device, pipeline);
  return pipeline;
}

/**
 * Projects `ClothSplatBinder`'s GPU-resident `DeformedSplat` buffer, runs GPU bitonic sort,
 * and gathers sorted 3DGS ellipses directly into Three.js `WebGPURenderer` `StorageInstancedBufferAttribute`s.
 */
export class ClothSplatRenderer {
  readonly mesh: THREE.Mesh;
  readonly splatCount: number;

  private readonly device: GPUDevice;
  private readonly projectPipeline: GPUComputePipeline;
  private readonly sortGather: GpuSplatSortGather;
  private readonly uniformBuf: GPUBuffer;
  private readonly uniformCpu = new ArrayBuffer(160);
  private readonly uniformF32 = new Float32Array(this.uniformCpu);
  private readonly uniformU32 = new Uint32Array(this.uniformCpu);
  private readonly projectBindGroup: GPUBindGroup;
  private disposed = false;

  constructor(
    renderer: WebGPURenderer,
    device: GPUDevice,
    deformedSplatsBuffer: GPUBuffer,
    splatCount: number
  ) {
    this.device = device;
    this.splatCount = splatCount;
    this.projectPipeline = getOrCreateClothProjectPipeline(device);

    this.sortGather = new GpuSplatSortGather(renderer, device, splatCount, {
      label: 'play-cloth-splats',
      renderOrder: 10,
      toneMapped: true
    });
    this.mesh = this.sortGather.mesh;

    this.uniformBuf = device.createBuffer({
      label: 'play-cloth-project-uniforms',
      size: 160,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    this.projectBindGroup = device.createBindGroup({
      label: 'play-cloth-project-bg',
      layout: this.projectPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuf } },
        { binding: 1, resource: { buffer: deformedSplatsBuffer } },
        { binding: 2, resource: { buffer: this.sortGather.projectedBuf } },
        { binding: 3, resource: { buffer: this.sortGather.sortKeysBuf } },
        { binding: 4, resource: { buffer: this.sortGather.sortValsBuf } }
      ]
    });
  }

  encodeUpdate(
    encoder: GPUCommandEncoder,
    camera: THREE.PerspectiveCamera,
    viewportWidth: number,
    viewportHeight: number,
    timer?: GpuPassTimer<SplatPassSlot> | null
  ): void {
    if (this.disposed || this.splatCount === 0) return;

    camera.updateMatrixWorld();
    const viewElems = camera.matrixWorldInverse.elements;
    for (let k = 0; k < 16; k++) {
      this.uniformF32[k] = viewElems[k];
    }
    buildWebGPUPerspectiveMatrix(camera, this.uniformF32, 16);

    this.uniformF32[32] = Math.max(1, viewportWidth);
    this.uniformF32[33] = Math.max(1, viewportHeight);
    this.uniformF32[34] = camera.near;
    this.uniformF32[35] = camera.far;

    this.uniformU32[36] = this.splatCount;
    this.uniformU32[37] = this.sortGather.paddedCount;
    this.uniformU32[38] = 0;
    this.uniformU32[39] = 0;

    this.device.queue.writeBuffer(this.uniformBuf, 0, this.uniformCpu);

    const pass = encoder.beginComputePass({
      label: 'play-cloth-project-sort-gather',
      timestampWrites: timer?.writes('project')
    });
    pass.setPipeline(this.projectPipeline);
    pass.setBindGroup(0, this.projectBindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.sortGather.paddedCount / 128));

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
    this.uniformBuf.destroy();
    this.sortGather.dispose();
  }
}
