/// <reference types="@webgpu/types" />

/**
 * Times named compute passes with WebGPU timestamp queries.
 *
 * Needs the `timestamp-query` device feature, which `/play` requests only with `?perf=1`.
 * Timestamps exist only at pass boundaries, so a stage is measured alone only when it has its own pass.
 */
export class GpuPassTimer<Slot extends string = string> {
  private readonly device: GPUDevice;
  private readonly slots: readonly Slot[];
  private readonly querySet: GPUQuerySet;
  private readonly resolveBuf: GPUBuffer;
  private readonly readBuf: GPUBuffer;
  private written = new Set<Slot>();
  private pending = false;
  private disposed = false;

  /** Returns null when the device lacks `timestamp-query`. */
  static create<S extends string>(device: GPUDevice, slots: readonly S[]): GpuPassTimer<S> | null {
    if (!device.features.has('timestamp-query') || slots.length === 0) return null;
    return new GpuPassTimer(device, slots);
  }

  private constructor(device: GPUDevice, slots: readonly Slot[]) {
    this.device = device;
    this.slots = slots;
    const count = slots.length * 2;
    this.querySet = device.createQuerySet({ label: 'play-pass-timer', type: 'timestamp', count });
    this.resolveBuf = device.createBuffer({
      label: 'play-pass-timer-resolve',
      size: count * 8,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
    });
    this.readBuf = device.createBuffer({
      label: 'play-pass-timer-read',
      size: count * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
  }

  /** `timestampWrites` for the pass that makes up `slot` this frame. */
  writes(slot: Slot): GPUComputePassTimestampWrites | undefined {
    const i = this.slots.indexOf(slot);
    if (this.disposed || i < 0) return undefined;
    this.written.add(slot);
    return {
      querySet: this.querySet,
      beginningOfPassWriteIndex: i * 2,
      endOfPassWriteIndex: i * 2 + 1
    };
  }

  /**
   * Call once per frame after the frame's commands are submitted. Reads back the passes timed
   * this frame and reports each in ms. Frames that arrive while a readback is in flight are skipped.
   */
  collect(onResult: (slot: Slot, ms: number) => void): void {
    const written = this.written;
    this.written = new Set();
    if (this.disposed || this.pending || written.size === 0) return;

    const count = this.slots.length * 2;
    const encoder = this.device.createCommandEncoder({ label: 'play-pass-timer-resolve' });
    encoder.resolveQuerySet(this.querySet, 0, count, this.resolveBuf, 0);
    encoder.copyBufferToBuffer(this.resolveBuf, 0, this.readBuf, 0, count * 8);
    this.device.queue.submit([encoder.finish()]);

    this.pending = true;
    this.readBuf
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        if (this.disposed) return;
        const ns = new BigInt64Array(this.readBuf.getMappedRange().slice(0));
        this.readBuf.unmap();
        for (const slot of written) {
          const i = this.slots.indexOf(slot);
          const ms = Number(ns[i * 2 + 1] - ns[i * 2]) / 1e6;
          // Some drivers return an end before a begin, or garbage, on the first frames.
          if (ms >= 0 && ms < 10_000) onResult(slot, ms);
        }
      })
      .catch(() => {})
      .finally(() => {
        this.pending = false;
      });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.querySet.destroy();
    this.resolveBuf.destroy();
    this.readBuf.destroy();
  }
}

/** Passes of the deforming-splat pipeline (Cloth and Squish). */
export type SplatPassSlot = 'project' | 'sort' | 'gather';
export const SPLAT_PASS_SLOTS: readonly SplatPassSlot[] = ['project', 'sort', 'gather'];

/** `FramePerf` series name for each timed pass. */
export const SPLAT_PASS_SERIES: Record<SplatPassSlot, string> = {
  project: 'gpuProject',
  sort: 'gpuSort',
  gather: 'gpuGather'
};
