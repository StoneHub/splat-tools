/// <reference types="@webgpu/types" />
import * as THREE from 'three';
import {
  MeshBasicNodeMaterial,
  StorageInstancedBufferAttribute,
  type WebGPURenderer
} from 'three/webgpu';
import {
  Discard,
  Fn,
  If,
  attribute,
  clamp,
  dot,
  exp,
  float,
  varying,
  vec4
} from 'three/tsl';
import { BITONIC_SORT_WGSL } from './bitonicSortWgsl';
import { SPLAT_GATHER_WGSL } from './splatGatherWgsl';
import type { GpuPassTimer, SplatPassSlot } from './gpuPassTimer';

export const PROJECTED_SPLAT_BYTES = 48; // 3 x vec4<f32>

export function nextPowerOfTwo512(n: number): number {
  let p = 512;
  while (p < n) p <<= 1;
  return p;
}

export function uploadStorageBuffer(
  device: GPUDevice,
  label: string,
  data: ArrayBufferView
): GPUBuffer {
  const byteSize = Math.max(16, (data.byteLength + 15) & ~15);
  const buffer = device.createBuffer({
    label,
    size: byteSize,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    mappedAtCreation: true
  });
  new Uint8Array(buffer.getMappedRange()).set(
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  );
  buffer.unmap();
  return buffer;
}

function getOrCreateStorageInstancedGpuBuffer(
  renderer: WebGPURenderer,
  attr: StorageInstancedBufferAttribute
): GPUBuffer {
  const backend = renderer.backend as unknown as {
    get: (obj: unknown) => { buffer?: GPUBuffer } | undefined;
    createStorageAttribute: (a: unknown) => void;
  };
  let entry = backend.get(attr);
  if (!entry?.buffer) {
    backend.createStorageAttribute(attr);
    entry = backend.get(attr);
  }
  if (!entry?.buffer) {
    throw new Error('Failed to allocate WebGPU storage buffer for StorageInstancedBufferAttribute.');
  }
  return entry.buffer;
}

interface SortStepDescriptor {
  kind: 'global' | 'localMerge';
  uniformByteOffset: number;
}

interface SortGatherPipelines {
  sortLocal: GPUComputePipeline;
  sortGlobal: GPUComputePipeline;
  sortLocalMerge: GPUComputePipeline;
  sortBindGroupLayout: GPUBindGroupLayout;
  gather: GPUComputePipeline;
}

const sortGatherPipelineCache = new WeakMap<GPUDevice, SortGatherPipelines>();

function getOrCreateSortGatherPipelines(device: GPUDevice): SortGatherPipelines {
  const cached = sortGatherPipelineCache.get(device);
  if (cached) return cached;

  const sortModule = device.createShaderModule({
    label: 'play-bitonic-sort-wgsl',
    code: BITONIC_SORT_WGSL
  });

  const sortBindGroupLayout = device.createBindGroupLayout({
    label: 'play-bitonic-sort-bgl',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true }
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'storage' }
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'storage' }
      }
    ]
  });
  const sortLayout = device.createPipelineLayout({
    label: 'play-bitonic-sort-pl',
    bindGroupLayouts: [sortBindGroupLayout]
  });

  const sortLocal = device.createComputePipeline({
    label: 'play-bitonic-local-sort',
    layout: sortLayout,
    compute: { module: sortModule, entryPoint: 'local_sort' }
  });
  const sortGlobal = device.createComputePipeline({
    label: 'play-bitonic-global-step',
    layout: sortLayout,
    compute: { module: sortModule, entryPoint: 'global_step' }
  });
  const sortLocalMerge = device.createComputePipeline({
    label: 'play-bitonic-local-merge',
    layout: sortLayout,
    compute: { module: sortModule, entryPoint: 'local_merge' }
  });

  const gatherModule = device.createShaderModule({
    label: 'play-splat-gather-wgsl',
    code: SPLAT_GATHER_WGSL
  });
  const gather = device.createComputePipeline({
    label: 'play-splat-gather-pipeline',
    layout: 'auto',
    compute: { module: gatherModule, entryPoint: 'main' }
  });

  const pipelines: SortGatherPipelines = {
    sortLocal,
    sortGlobal,
    sortLocalMerge,
    sortBindGroupLayout,
    gather
  };
  sortGatherPipelineCache.set(device, pipelines);
  return pipelines;
}

/**
 * Shared zero-readback GPU Bitonic Sort + Gather + Three.js `WebGPURenderer` 3DGS Mesh.
 *
 * Mode-specific deform/projection shaders write into `projectedBuf`, `sortKeysBuf`, and `sortValsBuf`,
 * then `encodeSortAndGather(pass)` sorts back-to-front on GPU and gathers into Three.js
 * `StorageInstancedBufferAttribute` buffers in the exact same `GPUComputePassEncoder`!
 */
export class GpuSplatSortGather {
  readonly mesh: THREE.Mesh;
  readonly splatCount: number;
  readonly paddedCount: number;

  readonly projectedBuf: GPUBuffer;
  readonly sortKeysBuf: GPUBuffer;
  readonly sortValsBuf: GPUBuffer;

  private readonly pipelines: SortGatherPipelines;
  private readonly sortUniformBuf: GPUBuffer;
  private readonly sortSteps: SortStepDescriptor[] = [];
  private readonly sortBindGroup: GPUBindGroup;
  private readonly gatherUniformBuf: GPUBuffer;
  private readonly gatherBindGroup: GPUBindGroup;

  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: MeshBasicNodeMaterial;
  private disposed = false;

  constructor(
    renderer: WebGPURenderer,
    device: GPUDevice,
    splatCount: number,
    options?: {
      label?: string;
      renderOrder?: number;
      toneMapped?: boolean;
    }
  ) {
    this.splatCount = splatCount;
    this.paddedCount = nextPowerOfTwo512(Math.max(1, splatCount));
    this.pipelines = getOrCreateSortGatherPipelines(device);

    const prefix = options?.label ?? 'play-splat';

    this.projectedBuf = device.createBuffer({
      label: `${prefix}-projected`,
      size: Math.max(PROJECTED_SPLAT_BYTES, splatCount * PROJECTED_SPLAT_BYTES),
      usage: GPUBufferUsage.STORAGE
    });

    this.sortKeysBuf = device.createBuffer({
      label: `${prefix}-sort-keys`,
      size: this.paddedCount * 4,
      usage: GPUBufferUsage.STORAGE
    });

    this.sortValsBuf = device.createBuffer({
      label: `${prefix}-sort-vals`,
      size: this.paddedCount * 4,
      usage: GPUBufferUsage.STORAGE
    });

    // Pre-build dynamic uniform table for every bitonic sort step
    const minAlign = Math.max(256, device.limits.minUniformBufferOffsetAlignment || 256);
    const stepUniforms: { k: number; j: number }[] = [{ k: 512, j: 256 }];
    for (let k = 1024; k <= this.paddedCount; k <<= 1) {
      for (let j = k >> 1; j >= 512; j >>= 1) {
        const slot = stepUniforms.length;
        stepUniforms.push({ k, j });
        this.sortSteps.push({ kind: 'global', uniformByteOffset: slot * minAlign });
      }
      const mergeSlot = stepUniforms.length;
      stepUniforms.push({ k, j: 256 });
      this.sortSteps.push({ kind: 'localMerge', uniformByteOffset: mergeSlot * minAlign });
    }

    const sortUniformBytes = new Uint8Array(stepUniforms.length * minAlign);
    const sortUniformView = new DataView(sortUniformBytes.buffer);
    for (let s = 0; s < stepUniforms.length; s++) {
      const off = s * minAlign;
      sortUniformView.setUint32(off + 0, stepUniforms[s].k, true);
      sortUniformView.setUint32(off + 4, stepUniforms[s].j, true);
      sortUniformView.setUint32(off + 8, this.paddedCount, true);
      sortUniformView.setUint32(off + 12, 0, true);
    }

    this.sortUniformBuf = device.createBuffer({
      label: `${prefix}-sort-uniforms`,
      size: sortUniformBytes.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true
    });
    new Uint8Array(this.sortUniformBuf.getMappedRange()).set(sortUniformBytes);
    this.sortUniformBuf.unmap();

    this.sortBindGroup = device.createBindGroup({
      label: `${prefix}-sort-bg`,
      layout: this.pipelines.sortBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.sortUniformBuf, offset: 0, size: 16 } },
        { binding: 1, resource: { buffer: this.sortKeysBuf } },
        { binding: 2, resource: { buffer: this.sortValsBuf } }
      ]
    });

    // Three.js InstancedBufferGeometry backed by StorageInstancedBufferAttributes
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(
        new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]),
        3
      )
    );
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);
    this.geometry.instanceCount = splatCount;

    const allocCount = Math.max(1, splatCount);
    const attrNdc = new StorageInstancedBufferAttribute(new Float32Array(allocCount * 4), 4);
    const attrBasis = new StorageInstancedBufferAttribute(new Float32Array(allocCount * 4), 4);
    const attrColor = new StorageInstancedBufferAttribute(new Float32Array(allocCount * 4), 4);

    this.geometry.setAttribute('aSplatNdc', attrNdc);
    this.geometry.setAttribute('aSplatBasis', attrBasis);
    this.geometry.setAttribute('aSplatColor', attrColor);

    const gpuNdc = getOrCreateStorageInstancedGpuBuffer(renderer, attrNdc);
    const gpuBasis = getOrCreateStorageInstancedGpuBuffer(renderer, attrBasis);
    const gpuColor = getOrCreateStorageInstancedGpuBuffer(renderer, attrColor);

    this.gatherUniformBuf = device.createBuffer({
      label: `${prefix}-gather-uniforms`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true
    });
    new Uint32Array(this.gatherUniformBuf.getMappedRange()).set([splatCount, 0, 0, 0]);
    this.gatherUniformBuf.unmap();

    this.gatherBindGroup = device.createBindGroup({
      label: `${prefix}-gather-bg`,
      layout: this.pipelines.gather.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.gatherUniformBuf } },
        { binding: 1, resource: { buffer: this.sortValsBuf } },
        { binding: 2, resource: { buffer: this.projectedBuf } },
        { binding: 3, resource: { buffer: gpuNdc } },
        { binding: 4, resource: { buffer: gpuBasis } },
        { binding: 5, resource: { buffer: gpuColor } }
      ]
    });

    this.material = new MeshBasicNodeMaterial({
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      forceSinglePass: true,
      blending: THREE.NormalBlending,
      toneMapped: options?.toneMapped ?? true
    });

    const quadPos = attribute<'vec3'>('position', 'vec3').xy;
    const splatNdc = attribute<'vec4'>('aSplatNdc', 'vec4');
    const splatBasis = attribute<'vec4'>('aSplatBasis', 'vec4');
    const splatColor = attribute<'vec4'>('aSplatColor', 'vec4');

    const offsetNdc = splatBasis.xy.mul(quadPos.x).add(splatBasis.zw.mul(quadPos.y));
    const finalNdc = splatNdc.xy.add(offsetNdc);
    const clipZ = splatNdc.w.greaterThan(0.5).select(splatNdc.z, float(2.0));
    this.material.vertexNode = vec4(finalNdc.x, finalNdc.y, clipZ, float(1.0));

    const vLocal = varying(quadPos.mul(3.0), 'vPlaySplatLocal');
    const vColor = varying(splatColor, 'vPlaySplatColor');

    this.material.colorNode = vColor.rgb;
    this.material.opacityNode = Fn(() => {
      const r2 = dot(vLocal, vLocal);
      const gauss = exp(r2.mul(-0.5));
      const alpha = clamp(vColor.a.mul(gauss), 0.0, 0.99);
      If(r2.greaterThan(9.0).or(alpha.lessThan(1.0 / 255.0)), () => {
        Discard();
      });
      return alpha;
    })();

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = `${prefix}-mesh`;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = options?.renderOrder ?? 10;
  }

  encodeSortAndGather(pass: GPUComputePassEncoder): void {
    this.encodeSort(pass);
    this.encodeGather(pass);
  }

  /** Sort and gather in their own passes, so the timer measures the sort alone. */
  encodeTimedSortAndGather(encoder: GPUCommandEncoder, timer: GpuPassTimer<SplatPassSlot>): void {
    if (this.disposed || this.splatCount === 0) return;
    const sortPass = encoder.beginComputePass({
      label: 'play-splat-sort',
      timestampWrites: timer.writes('sort')
    });
    this.encodeSort(sortPass);
    sortPass.end();
    const gatherPass = encoder.beginComputePass({
      label: 'play-splat-gather',
      timestampWrites: timer.writes('gather')
    });
    this.encodeGather(gatherPass);
    gatherPass.end();
  }

  encodeSort(pass: GPUComputePassEncoder): void {
    if (this.disposed || this.splatCount === 0) return;

    const blockWorkgroups = this.paddedCount / 512;
    const globalWorkgroups = Math.ceil((this.paddedCount / 2) / 256);

    pass.setPipeline(this.pipelines.sortLocal);
    pass.setBindGroup(0, this.sortBindGroup, [0]);
    pass.dispatchWorkgroups(blockWorkgroups);

    for (let s = 0; s < this.sortSteps.length; s++) {
      const step = this.sortSteps[s];
      if (step.kind === 'global') {
        pass.setPipeline(this.pipelines.sortGlobal);
        pass.setBindGroup(0, this.sortBindGroup, [step.uniformByteOffset]);
        pass.dispatchWorkgroups(globalWorkgroups);
      } else {
        pass.setPipeline(this.pipelines.sortLocalMerge);
        pass.setBindGroup(0, this.sortBindGroup, [step.uniformByteOffset]);
        pass.dispatchWorkgroups(blockWorkgroups);
      }
    }
  }

  encodeGather(pass: GPUComputePassEncoder): void {
    if (this.disposed || this.splatCount === 0) return;
    pass.setPipeline(this.pipelines.gather);
    pass.setBindGroup(0, this.gatherBindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.splatCount / 128));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.projectedBuf.destroy();
    this.sortKeysBuf.destroy();
    this.sortValsBuf.destroy();
    this.sortUniformBuf.destroy();
    this.gatherUniformBuf.destroy();
    this.geometry.dispose();
    this.material.dispose();
  }
}
