/**
 * Rolling-window frame and sort timing shared by `/play` and `/flight`.
 * Pure TypeScript: no DOM, three.js or WebGPU types, so it runs in Node tests.
 */

export interface PerfStats {
  /** Samples in the window. */
  n: number;
  avg: number;
  p50: number;
  p95: number;
  max: number;
}

export interface PerfSnapshot {
  /** Frames recorded since the last reset. */
  frames: number;
  /** Wall-clock time those frames span, in ms. */
  elapsedMs: number;
  /** Frames per second over `elapsedMs`. */
  fps: number;
  /** Per-series timing stats in ms, over the most recent `PERF_WINDOW` samples. */
  ms: Record<string, PerfStats>;
  /** Counter totals since the last reset. */
  counts: Record<string, number>;
  /** Counter totals divided by `elapsedMs`, per second. */
  perSecond: Record<string, number>;
}

/** Samples kept per series (20 s at 60 fps). */
export const PERF_WINDOW = 1200;

/** Frame gaps longer than this are a hidden tab or a stall in loading, not a frame. */
const MAX_FRAME_GAP_MS = 1000;

export class PerfSeries {
  private readonly buf: Float64Array;
  private len = 0;
  private head = 0;

  constructor(capacity = PERF_WINDOW) {
    this.buf = new Float64Array(Math.max(1, capacity));
  }

  push(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.buf[this.head] = value;
    this.head = (this.head + 1) % this.buf.length;
    if (this.len < this.buf.length) this.len++;
  }

  stats(): PerfStats | null {
    if (this.len === 0) return null;
    const sorted = this.buf.slice(0, this.len).sort();
    let sum = 0;
    for (let i = 0; i < sorted.length; i++) sum += sorted[i];
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    return {
      n: sorted.length,
      avg: sum / sorted.length,
      p50: at(0.5),
      p95: at(0.95),
      max: sorted[sorted.length - 1]
    };
  }
}

export class FramePerf {
  private series = new Map<string, PerfSeries>();
  private counters = new Map<string, number>();
  private frames = 0;
  private elapsedMs = 0;
  private lastFrameAt: number | null = null;

  /** Call once per animation frame with the frame timestamp. */
  frame(now: number): void {
    const last = this.lastFrameAt;
    this.lastFrameAt = now;
    if (last === null) return;
    const gap = now - last;
    if (gap <= 0 || gap > MAX_FRAME_GAP_MS) return;
    this.frames++;
    this.elapsedMs += gap;
    this.add('frame', gap);
  }

  /** Record one timing sample in ms. */
  add(name: string, ms: number): void {
    let s = this.series.get(name);
    if (!s) {
      s = new PerfSeries();
      this.series.set(name, s);
    }
    s.push(ms);
  }

  /** Add to a running total, reported per second in the snapshot. */
  count(name: string, amount = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + amount);
  }

  reset(): void {
    this.series = new Map();
    this.counters = new Map();
    this.frames = 0;
    this.elapsedMs = 0;
    this.lastFrameAt = null;
  }

  snapshot(): PerfSnapshot {
    const ms: Record<string, PerfStats> = {};
    for (const [name, s] of this.series) {
      const stats = s.stats();
      if (stats) ms[name] = stats;
    }
    const counts: Record<string, number> = {};
    const perSecond: Record<string, number> = {};
    const seconds = this.elapsedMs / 1000;
    for (const [name, total] of this.counters) {
      counts[name] = total;
      perSecond[name] = seconds > 0 ? total / seconds : 0;
    }
    return {
      frames: this.frames,
      elapsedMs: this.elapsedMs,
      fps: seconds > 0 ? this.frames / seconds : 0,
      ms,
      counts,
      perSecond
    };
  }

  /** Status-line segments: averages in ms, in a fixed order, omitting series with no samples. */
  summary(): string[] {
    const { ms, perSecond } = this.snapshot();
    const parts: string[] = [];
    if (ms.frame) parts.push(`frame ${fmt(ms.frame.avg)} ms p95 ${fmt(ms.frame.p95)}`);
    if (ms.cpu) parts.push(`cpu ${fmt(ms.cpu.avg)}`);
    // `sort` blocks the frame; `sortWorker` runs beside it.
    const sortRate = `×${Math.round(perSecond.sorts ?? 0)}/s`;
    if (ms.sortWorker) parts.push(`sort ${fmt(ms.sortWorker.avg)} in worker ${sortRate}`);
    else if (ms.sort) parts.push(`sort ${fmt(ms.sort.avg)} ${sortRate}`);
    if (ms.gpuSort) parts.push(`gpu sort ${fmt(ms.gpuSort.avg)}`);
    if (ms.gpuDraw) parts.push(`gpu draw ${fmt(ms.gpuDraw.avg)}`);
    return parts;
  }
}

function fmt(ms: number): string {
  return ms >= 100 ? ms.toFixed(0) : ms.toFixed(1);
}

/** True when the page URL asks for the timing readout (`?perf=1`). */
export function isPerfRequested(search?: string): boolean {
  const qs = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  return new URLSearchParams(qs).get('perf') === '1';
}
