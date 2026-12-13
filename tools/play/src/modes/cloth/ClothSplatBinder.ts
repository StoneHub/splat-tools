/// <reference types="@webgpu/types" />
import type { GPUBufferViewSlice } from 'nedo-web-sim';
import type { ClothSplatBindingBuffers, ClothVec3 } from './types';
import bindSplatsWgsl from './bindSplats.wgsl?raw';

export const DEFORMED_SPLAT_BYTES = 64; // 4 x vec4<f32>

export interface BindDispatchOptions {
  posSlice: GPUBufferViewSlice;
  normSlice: GPUBufferViewSlice;
  relightStrength: number;
  scaleBoost: number;
  keyLightDir: ClothVec3;
  fillLightDir: ClothVec3;
}

interface BinderPipelines {
  pipeline: GPUComputePipeline;
  bindGroupLayout: GPUBindGroupLayout;
}

const binderPipelineCache = new WeakMap<GPUDevice, BinderPipelines>();

function getOrCreateBinderPipelines(device: GPUDevice): BinderPipelines {
  const cached = binderPipelineCache.get(device);
  if (cached) return cached;

  const module = device.createShaderModule({
    label: 'play-cloth-bind-shader',
    code: bindSplatsWgsl
  });

  const bindGroupLayout = device.createBindGroupLayout({
    label: 'play-cloth-bind-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
    ]
  });

  const pipeline = device.createComputePipeline({
    label: 'play-cloth-bind-pipeline',
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    compute: { module, entryPoint: 'main' }
  });

  const entry = { pipeline, bindGroupLayout };
  binderPipelineCache.set(device, entry);
  return entry;
}

/**
 * GPU Cloth-to-Splat Barycentric & Tangent-Frame Binder (`bindSplats.wgsl`).
 * Zero CPU readback: reads NeDO's live position & smooth normal GPUBuffers directly.
 */
export class ClothSplatBinder {
  private readonly device: GPUDevice;
  private readonly pipelines: BinderPipelines;
  private readonly uniformBuffer: GPUBuffer;
  private readonly uniformData = new ArrayBuffer(64);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private readonly uniformF32 = new Float32Array(this.uniformData);

  private triIndicesBuffer: GPUBuffer | null = null;
  private triRestInvBuffer: GPUBuffer | null = null;
  private splatRecordsBuffer: GPUBuffer | null = null;
  private deformedSplatsBuffer: GPUBuffer | null = null;

  private cachedBindGroup: GPUBindGroup | null = null;
  private cachedPosBuf: GPUBuffer | null = null;
  private cachedPosOffset = -1;
  private cachedNormBuf: GPUBuffer | null = null;
  private cachedNormOffset = -1;

  private _splatCount = 0;

  constructor(device: GPUDevice) {
    this.device = device;
    this.pipelines = getOrCreateBinderPipelines(device);
    this.uniformBuffer = device.createBuffer({
      label: 'play-cloth-bind-uniforms',
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
  }

  get splatCount(): number {
    return this._splatCount;
  }

  get outputBuffer(): GPUBuffer | null {
    return this.deformedSplatsBuffer;
  }

  uploadBindings(bindings: ClothSplatBindingBuffers, triangles: Uint32Array): void {
    this.releaseDynamicBuffers();
    this._splatCount = bindings.splatCount;

    const makeStorage = (
      label: string,
      byteLength: number,
      data?: ArrayBufferView | ArrayBuffer
    ): GPUBuffer => {
      const size = Math.max(16, Math.ceil(byteLength / 4) * 4);
      const buf = this.device.createBuffer({
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      if (data) {
        if (data instanceof ArrayBuffer) {
          this.device.queue.writeBuffer(buf, 0, data);
        } else {
          this.device.queue.writeBuffer(buf, 0, data.buffer, data.byteOffset, data.byteLength);
        }
      }
      return buf;
    };

    this.triIndicesBuffer = makeStorage('play-cloth-tri-indices', triangles.byteLength, triangles);
    this.triRestInvBuffer = makeStorage('play-cloth-tri-rest-inv', bindings.triRestInv.byteLength, bindings.triRestInv);
    this.splatRecordsBuffer = makeStorage('play-cloth-splat-records', bindings.splatRecords.byteLength, bindings.splatRecords);
    this.deformedSplatsBuffer = this.device.createBuffer({
      label: 'play-cloth-deformed-splats',
      size: Math.max(DEFORMED_SPLAT_BYTES, bindings.splatCount * DEFORMED_SPLAT_BYTES),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });

    this.invalidateBindGroup();
  }

  updateTriangles(triangles: Uint32Array): void {
    if (this.triIndicesBuffer && this.triIndicesBuffer.size >= triangles.byteLength) {
      this.device.queue.writeBuffer(
        this.triIndicesBuffer,
        0,
        triangles.buffer,
        triangles.byteOffset,
        triangles.byteLength
      );
    } else {
      this.triIndicesBuffer?.destroy();
      this.triIndicesBuffer = this.device.createBuffer({
        label: 'play-cloth-tri-indices',
        size: Math.max(16, triangles.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.device.queue.writeBuffer(
        this.triIndicesBuffer,
        0,
        triangles.buffer,
        triangles.byteOffset,
        triangles.byteLength
      );
      this.invalidateBindGroup();
    }
  }

  invalidateBindGroup(): void {
    this.cachedBindGroup = null;
    this.cachedPosBuf = null;
    this.cachedNormBuf = null;
  }

  encode(encoder: GPUCommandEncoder, opts: BindDispatchOptions): void {
    if (
      this._splatCount === 0 ||
      !this.triIndicesBuffer ||
      !this.triRestInvBuffer ||
      !this.splatRecordsBuffer ||
      !this.deformedSplatsBuffer
    ) {
      return;
    }

    const align = this.device.limits.minStorageBufferOffsetAlignment || 256;
    const posAligned = opts.posSlice.byteOffset % align === 0;
    const normAligned = opts.normSlice.byteOffset % align === 0;
    const posFloatOffset = posAligned ? 0 : Math.floor(opts.posSlice.byteOffset / 4);
    const normFloatOffset = normAligned ? 0 : Math.floor(opts.normSlice.byteOffset / 4);

    this.uniformU32[0] = this._splatCount;
    this.uniformU32[1] = posFloatOffset;
    this.uniformU32[2] = normFloatOffset;
    this.uniformU32[3] = 0;

    this.uniformF32[4] = opts.relightStrength;
    this.uniformF32[5] = opts.scaleBoost;
    this.uniformF32[6] = 0;
    this.uniformF32[7] = 0;

    this.uniformF32[8] = opts.keyLightDir[0];
    this.uniformF32[9] = opts.keyLightDir[1];
    this.uniformF32[10] = opts.keyLightDir[2];
    this.uniformF32[11] = 0;

    this.uniformF32[12] = opts.fillLightDir[0];
    this.uniformF32[13] = opts.fillLightDir[1];
    this.uniformF32[14] = opts.fillLightDir[2];
    this.uniformF32[15] = 0;

    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformData);

    const posBindOffset = posAligned ? opts.posSlice.byteOffset : 0;
    const normBindOffset = normAligned ? opts.normSlice.byteOffset : 0;

    if (
      !this.cachedBindGroup ||
      this.cachedPosBuf !== opts.posSlice.buffer ||
      this.cachedPosOffset !== posBindOffset ||
      this.cachedNormBuf !== opts.normSlice.buffer ||
      this.cachedNormOffset !== normBindOffset
    ) {
      this.cachedPosBuf = opts.posSlice.buffer;
      this.cachedPosOffset = posBindOffset;
      this.cachedNormBuf = opts.normSlice.buffer;
      this.cachedNormOffset = normBindOffset;

      this.cachedBindGroup = this.device.createBindGroup({
        label: 'play-cloth-bind-bg',
        layout: this.pipelines.bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: this.uniformBuffer } },
          {
            binding: 1,
            resource: posAligned
              ? { buffer: opts.posSlice.buffer, offset: posBindOffset, size: opts.posSlice.byteLength }
              : { buffer: opts.posSlice.buffer }
          },
          {
            binding: 2,
            resource: normAligned
              ? { buffer: opts.normSlice.buffer, offset: normBindOffset, size: opts.normSlice.byteLength }
              : { buffer: opts.normSlice.buffer }
          },
          { binding: 3, resource: { buffer: this.triIndicesBuffer } },
          { binding: 4, resource: { buffer: this.triRestInvBuffer } },
          { binding: 5, resource: { buffer: this.splatRecordsBuffer } },
          { binding: 6, resource: { buffer: this.deformedSplatsBuffer } }
        ]
      });
    }

    const pass = encoder.beginComputePass({ label: 'play-cloth-bind-pass' });
    pass.setPipeline(this.pipelines.pipeline);
    pass.setBindGroup(0, this.cachedBindGroup);
    pass.dispatchWorkgroups(Math.ceil(this._splatCount / 128));
    pass.end();
  }

  private releaseDynamicBuffers(): void {
    this.triIndicesBuffer?.destroy();
    this.triRestInvBuffer?.destroy();
    this.splatRecordsBuffer?.destroy();
    this.deformedSplatsBuffer?.destroy();
    this.triIndicesBuffer = null;
    this.triRestInvBuffer = null;
    this.splatRecordsBuffer = null;
    this.deformedSplatsBuffer = null;
  }

  dispose(): void {
    this.releaseDynamicBuffers();
    this.uniformBuffer.destroy();
  }
}
