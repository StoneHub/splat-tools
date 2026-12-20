import { describe, expect, it } from 'vitest';
import { FramePerf, PerfSeries, isPerfRequested } from './framePerf';
import { createPlayCommandRegistry } from './playCommands';

describe('PerfSeries', () => {
  it('reports avg, median, p95 and max over the window', () => {
    const s = new PerfSeries();
    for (let i = 1; i <= 100; i++) s.push(i);
    expect(s.stats()).toEqual({ n: 100, avg: 50.5, p50: 51, p95: 96, max: 100 });
  });

  it('keeps only the most recent samples and ignores invalid ones', () => {
    const s = new PerfSeries(3);
    expect(s.stats()).toBeNull();
    for (const v of [100, 1, 2, 3, NaN, -1, Infinity]) s.push(v);
    expect(s.stats()).toMatchObject({ n: 3, avg: 2, max: 3 });
  });
});

describe('FramePerf', () => {
  it('derives frame intervals, fps and per-second counters from frame timestamps', () => {
    const perf = new FramePerf();
    for (let i = 0; i <= 60; i++) {
      perf.frame(1000 + i * 20);
      perf.add('cpu', 4);
      if (i % 2 === 0) {
        perf.add('sort', 8);
        perf.count('sorts');
        perf.count('sortUploadBytes', 5200);
      }
    }
    const snap = perf.snapshot();
    expect(snap.frames).toBe(60);
    expect(snap.elapsedMs).toBe(1200);
    expect(snap.fps).toBeCloseTo(50);
    expect(snap.ms.frame).toMatchObject({ n: 60, avg: 20, p95: 20, max: 20 });
    expect(snap.ms.cpu.avg).toBe(4);
    expect(snap.counts.sorts).toBe(31);
    expect(snap.perSecond.sorts).toBeCloseTo(31 / 1.2);
    expect(snap.perSecond.sortUploadBytes).toBeCloseTo((31 * 5200) / 1.2);
    expect(perf.summary()).toEqual(['frame 20.0 ms p95 20.0', 'cpu 4.0', 'sort 8.0 ×26/s']);
  });

  it('drops gaps from a hidden tab and starts clean after reset', () => {
    const perf = new FramePerf();
    perf.frame(0);
    perf.frame(16);
    perf.frame(5016); // tab was hidden
    perf.frame(5032);
    expect(perf.snapshot()).toMatchObject({ frames: 2, elapsedMs: 32 });

    perf.reset();
    perf.frame(9000);
    expect(perf.snapshot()).toMatchObject({ frames: 0, elapsedMs: 0, fps: 0, ms: {}, counts: {} });
    expect(perf.summary()).toEqual([]);
  });

  it('lists GPU sort and draw time when a timer reports them', () => {
    const perf = new FramePerf();
    perf.add('gpuSort', 2.5);
    perf.add('gpuDraw', 120);
    expect(perf.summary()).toEqual(['gpu sort 2.5', 'gpu draw 120']);
  });
});

describe('isPerfRequested', () => {
  it('is on only for ?perf=1', () => {
    expect(isPerfRequested('?perf=1')).toBe(true);
    expect(isPerfRequested('?mode=cloth&perf=1')).toBe(true);
    expect(isPerfRequested('?perf=0')).toBe(false);
    expect(isPerfRequested('')).toBe(false);
  });
});

describe('play timing commands', () => {
  const baseCtx = {
    getModeId: () => 'cloth' as const,
    getActiveController: () => null,
    switchMode: async () => null,
    getRuntimeMeta: () => ({
      safariShimActive: false,
      weightsSource: null,
      weightsPrecision: null,
      backendKind: 'webgpu' as const
    })
  };

  it('reports timings with mode and backend, and forwards reset, readout and auto-orbit', async () => {
    const perf = new FramePerf();
    perf.frame(0);
    perf.frame(10);
    perf.add('gpuSort', 3);
    let readout = false;
    const orbit = { enabled: false, speed: 2 };
    const registry = createPlayCommandRegistry({
      ...baseCtx,
      getPerf: () => ({
        readout,
        gpuPassTimings: true,
        gpuDrawTimings: true,
        msaaSamples: 0,
        ...perf.snapshot()
      }),
      resetPerf: () => perf.reset(),
      setPerfReadout: (enabled) => (readout = enabled),
      setAutoOrbit: (enabled, speed) => {
        orbit.enabled = enabled;
        if (speed !== undefined) orbit.speed = speed;
        return { ...orbit };
      }
    });

    expect(await registry.run('getPerf')).toMatchObject({
      ok: true,
      mode: 'cloth',
      backendKind: 'webgpu',
      splatCount: null,
      gpuPassTimings: true,
      frames: 1,
      ms: { frame: { avg: 10 }, gpuSort: { avg: 3 } }
    });
    expect(await registry.run('setPerfReadout', { enabled: true })).toEqual({ ok: true, readout: true });
    expect(await registry.run('setAutoOrbit', { enabled: true, speed: 6 })).toEqual({
      ok: true,
      enabled: true,
      speed: 6
    });
    expect(await registry.run('setAutoOrbit', { enabled: false })).toEqual({
      ok: true,
      enabled: false,
      speed: 6
    });
    expect(await registry.run('resetPerf')).toEqual({ ok: true });
    expect(await registry.run('getPerf')).toMatchObject({ frames: 0, ms: {} });
  });

  it('answers cleanly when the host provides no timings', async () => {
    const registry = createPlayCommandRegistry(baseCtx);
    expect(await registry.run('getPerf')).toMatchObject({ ok: false });
    expect(await registry.run('resetPerf')).toEqual({ ok: false });
    expect(await registry.run('setPerfReadout', { enabled: true })).toMatchObject({ ok: false });
    expect(await registry.run('setAutoOrbit', { enabled: true })).toMatchObject({ ok: false });
  });
});
