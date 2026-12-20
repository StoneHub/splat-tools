import { createSplatOrderScratch, sortSplatOrder, type SplatOrderScratch } from './splatOrderSort';
import type { SplatSortRequest, SplatSortResult } from './splatSort.worker';

export type SplatSortThread = 'main' | 'worker';

type Vec3 = readonly [number, number, number];

/**
 * Keeps a back-to-front draw order for a static splat scene.
 *
 * Only the order is sorted: `order` holds splat indices, and the per-splat data stays where it is.
 * Sorting runs in a Web Worker, so the order follows the camera a frame or two behind. Without
 * worker support, and whenever a sort is forced, it runs on the calling thread instead.
 */
export class SplatDepthSorter {
  readonly count: number;
  /** Splat indices, farthest first. Updated in place; `update()` reports when it changed. */
  readonly order: Uint32Array;
  /** Called after each sort with its duration and where it ran. */
  onSorted: ((ms: number, thread: SplatSortThread) => void) | null = null;

  private readonly positions: Float32Array;
  private scratch: SplatOrderScratch | null = null;

  private worker: Worker | null = null;
  private workerBusy = false;
  private spareBuffer: ArrayBuffer | null = null;
  private requestId = 0;
  /** Results older than this request id are stale (a forced sort overtook them). */
  private minValidId = 0;
  private orderChanged = false;

  // Pose of the last sort that was started, and whether the camera moved past it since.
  private hasSorted = false;
  private sortedDir: Vec3 = [0, 0, 0];
  private sortedPos: Vec3 = [0, 0, 0];
  private wantDir: Vec3 = [0, 0, 0];
  private wantPos: Vec3 = [0, 0, 0];
  private disposed = false;

  constructor(positions: Float32Array, count: number, options: { useWorker?: boolean } = {}) {
    this.count = count;
    this.positions = positions;
    this.order = new Uint32Array(count);
    for (let i = 0; i < count; i++) this.order[i] = i;
    if (options.useWorker !== false && count > 0) this.startWorker();
  }

  private startWorker(): void {
    if (typeof Worker === 'undefined') return;
    try {
      const worker = new Worker(new URL('./splatSort.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (ev: MessageEvent<SplatSortResult>) => this.onWorkerResult(ev.data);
      worker.onerror = () => this.stopWorker();
      // The worker gets its own copy; the scene keeps using `positions` on this thread.
      const copy = this.positions.slice(0, this.count * 3);
      const init: SplatSortRequest = { type: 'init', positions: copy.buffer, count: this.count };
      worker.postMessage(init, [copy.buffer]);
      this.worker = worker;
      this.spareBuffer = new ArrayBuffer(this.count * 4);
    } catch {
      this.worker = null;
    }
  }

  /** Falls back to main-thread sorting, e.g. when the worker script fails to load. */
  private stopWorker(): void {
    this.worker?.terminate();
    this.worker = null;
    this.workerBusy = false;
    this.spareBuffer = null;
    this.hasSorted = false;
  }

  private onWorkerResult(result: SplatSortResult): void {
    if (this.disposed) return;
    this.workerBusy = false;
    this.spareBuffer = result.buffer;
    if (result.id >= this.minValidId) {
      this.order.set(new Uint32Array(result.buffer));
      this.orderChanged = true;
      this.onSorted?.(result.ms, 'worker');
    }
    // The camera kept moving while the worker was busy: sort again for where it is now.
    if (this.movedSince(this.wantDir, this.wantPos)) this.requestWorkerSort();
  }

  private movedSince(dir: Vec3, pos: Vec3): boolean {
    if (!this.hasSorted) return true;
    const dot = dir[0] * this.sortedDir[0] + dir[1] * this.sortedDir[1] + dir[2] * this.sortedDir[2];
    const dpSq =
      (pos[0] - this.sortedPos[0]) ** 2 +
      (pos[1] - this.sortedPos[1]) ** 2 +
      (pos[2] - this.sortedPos[2]) ** 2;
    // About 0.4° of rotation or 1.5 cm of travel.
    return dot <= 0.99997 || dpSq >= 0.000225;
  }

  private requestWorkerSort(): void {
    if (!this.worker || this.workerBusy || !this.spareBuffer) return;
    this.hasSorted = true;
    this.sortedDir = this.wantDir;
    this.sortedPos = this.wantPos;
    this.workerBusy = true;
    const buffer = this.spareBuffer;
    this.spareBuffer = null;
    const request: SplatSortRequest = {
      type: 'sort',
      id: ++this.requestId,
      forward: [this.wantDir[0], this.wantDir[1], this.wantDir[2]],
      camPos: [this.wantPos[0], this.wantPos[1], this.wantPos[2]],
      buffer
    };
    this.worker.postMessage(request, [buffer]);
  }

  private sortNow(): void {
    this.hasSorted = true;
    this.sortedDir = this.wantDir;
    this.sortedPos = this.wantPos;
    // Any worker result still in flight is for an older pose.
    this.minValidId = this.requestId + 1;
    this.scratch ??= createSplatOrderScratch(this.count);
    const start = performance.now();
    sortSplatOrder(this.positions, this.count, this.wantDir, this.wantPos, this.scratch, this.order);
    this.orderChanged = true;
    this.onSorted?.(performance.now() - start, 'main');
  }

  /**
   * Call once per frame with the camera pose. Starts a sort when the camera has moved enough.
   *
   * @param viewForward Camera forward unit vector in world space (pointing into the scene).
   * @param force Sort on this thread right now, so `order` is current when this returns.
   * @returns `true` when `order` changed since the previous call and needs uploading.
   */
  update(viewForward: Vec3, cameraPos: Vec3, force = false): boolean {
    if (this.disposed || this.count === 0) return false;
    this.wantDir = [viewForward[0], viewForward[1], viewForward[2]];
    this.wantPos = [cameraPos[0], cameraPos[1], cameraPos[2]];

    // The first sort of a scene also runs here, so the first frame is already ordered.
    if (force || !this.hasSorted || !this.worker) {
      if (force || this.movedSince(this.wantDir, this.wantPos)) this.sortNow();
    } else if (this.movedSince(this.wantDir, this.wantPos)) {
      this.requestWorkerSort();
    }

    const changed = this.orderChanged;
    this.orderChanged = false;
    return changed;
  }

  dispose(): void {
    this.disposed = true;
    this.worker?.terminate();
    this.worker = null;
    this.spareBuffer = null;
  }
}
