import { describe, expect, it } from 'vitest';
import { createSplatOrderScratch, sortSplatOrder } from './splatOrderSort';
import { SplatDepthSorter } from './SplatDepthSorter';
import { SPLAT_TEXELS, packSplatData } from './splatDataTexture';
import type { GaussianSplatScene } from './types';

function makeScene(count: number, seed = 1): GaussianSplatScene {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 0xffffffff);
  const positions = new Float32Array(count * 3).map(() => rnd() * 10 - 5);
  const scales = new Float32Array(count * 3).map(() => 0.01 + rnd() * 0.05);
  const rotations = new Float32Array(count * 4).map(() => rnd() * 2 - 1);
  const colors = new Float32Array(count * 3).map(() => rnd());
  const opacities = new Float32Array(count).map(() => rnd());
  return { name: 'test', count, positions, scales, rotations, colors, opacities } as GaussianSplatScene;
}

const depthOf = (p: Float32Array, i: number, f: number[], c: number[]) =>
  (p[i * 3] - c[0]) * f[0] + (p[i * 3 + 1] - c[1]) * f[1] + (p[i * 3 + 2] - c[2]) * f[2];

describe('sortSplatOrder', () => {
  it('orders every splat exactly once, farthest first', () => {
    const scene = makeScene(5000);
    const forward: [number, number, number] = [0.6, 0, -0.8];
    const cam: [number, number, number] = [1, 2, 9];
    const order = new Uint32Array(scene.count);
    sortSplatOrder(scene.positions, scene.count, forward, cam, createSplatOrderScratch(scene.count), order);

    expect(new Set(order).size).toBe(scene.count);
    // Depth span is under 30 m over 65536 buckets, so neighbours may tie within one bucket.
    const bucket = 30 / 65535;
    for (let i = 1; i < order.length; i++) {
      const prev = depthOf(scene.positions, order[i - 1], forward, cam);
      const next = depthOf(scene.positions, order[i], forward, cam);
      expect(prev).toBeGreaterThanOrEqual(next - bucket);
    }
  });

  it('keeps the original order for splats at the same depth', () => {
    const positions = new Float32Array([0, 0, -3, 0, 0, -1, 5, 5, -3, 0, 0, -2]);
    const order = new Uint32Array(4);
    sortSplatOrder(positions, 4, [0, 0, -1], [0, 0, 0], createSplatOrderScratch(4), order);
    expect([...order]).toEqual([0, 2, 3, 1]);
  });
});

describe('SplatDepthSorter without a worker', () => {
  it('sorts on the first update, skips small camera moves, and re-sorts past the threshold', () => {
    const scene = makeScene(200);
    const sorter = new SplatDepthSorter(scene.positions, scene.count, { useWorker: false });
    const threads: string[] = [];
    sorter.onSorted = (_ms, thread) => threads.push(thread);

    expect([...sorter.order]).toEqual([...Array(200).keys()]);
    expect(sorter.update([0, 0, -1], [0, 0, 8])).toBe(true);
    const first = [...sorter.order];
    expect(first).not.toEqual([...Array(200).keys()]);

    expect(sorter.update([0, 0, -1], [0, 0, 8.005])).toBe(false); // 5 mm
    expect(sorter.update([0, 0, -1], [0, 0, 8.005], true)).toBe(true); // forced
    expect(sorter.update([1, 0, 0], [-8, 0, 0])).toBe(true); // turned 90°
    expect([...sorter.order]).not.toEqual(first);
    expect(threads).toEqual(['main', 'main', 'main']);

    sorter.dispose();
    expect(sorter.update([0, 1, 0], [0, -8, 0])).toBe(false);
  });
});

describe('packSplatData', () => {
  it('packs center, covariance, linear color and opacity into three texels per splat', () => {
    const scene = makeScene(3);
    // Splat 1: axis-aligned, so its covariance is diag(s²).
    scene.rotations.set([0, 0, 0, 1], 4);
    scene.scales.set([0.1, 0.2, 0.3], 3);
    scene.colors.set([1, 0.5, 0], 3);
    scene.opacities[1] = 0.5;

    const packed = packSplatData(scene);
    expect(packed.width).toBe(4096);
    expect(packed.widthShift).toBe(12);
    expect(packed.height).toBe(1);
    expect(packed.data.length).toBe(4096 * 4);

    const t = packed.data.subarray(1 * SPLAT_TEXELS * 4, 2 * SPLAT_TEXELS * 4);
    expect([...t.subarray(0, 3)]).toEqual([...scene.positions.subarray(3, 6)]);
    expect(t[3]).toBeCloseTo(0.01); // Σxx
    expect(t[4]).toBeCloseTo(0); // Σxy
    expect(t[5]).toBeCloseTo(0); // Σxz
    expect(t[6]).toBeCloseTo(0.04); // Σyy
    expect(t[7]).toBeCloseTo(0); // Σyz
    expect(t[8]).toBeCloseTo(0.09); // Σzz
    expect(t[9]).toBeCloseTo(1); // red, linear
    expect(t[10]).toBeCloseTo(0.214, 3); // sRGB 0.5 in linear
    expect(Math.floor(t[11]) / 1023).toBeCloseTo(0.5, 2); // opacity
    expect(t[11] - Math.floor(t[11])).toBeCloseTo(0); // blue
  });

  it('keeps white blue from spilling into opacity', () => {
    const scene = makeScene(1);
    scene.colors.set([1, 1, 1]);
    scene.opacities[0] = 1;
    const v = packSplatData(scene).data[11];
    expect(Math.floor(v)).toBe(1023);
    expect(v - Math.floor(v)).toBeGreaterThan(0.999);
  });

  it('sizes the texture within the device limit and refuses scenes that cannot fit', () => {
    const fits = packSplatData(makeScene(1000), 64);
    expect(fits).toMatchObject({ width: 64, height: 47, widthShift: 6 });
    expect(() => packSplatData(makeScene(2000), 64)).toThrow(/2,000 splats exceed/);
  });
});
