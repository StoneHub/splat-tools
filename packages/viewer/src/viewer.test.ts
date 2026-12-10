import { describe, expect, it } from 'vitest';
import {
  computeMinimapViewport,
  InMemorySplatViewer,
  pickNearestPointOnMinimap,
  worldToMinimap
} from './index';

describe('@splat-tools/viewer', () => {
  it('tracks layers, picks, and enforces disposal guard on InMemorySplatViewer', () => {
    const viewer = new InMemorySplatViewer();
    const hits: Array<[number, number, number] | null> = [];
    viewer.onPick(res => hits.push(res.hit ? res.position : null));
    viewer.setPickMode(true);
    viewer.emitPick([1, 2, 3], 4);
    viewer.emitPick(null);
    expect(hits).toEqual([[1, 2, 3], null]);

    viewer.dispose();
    expect(() => viewer.setPickMode(false)).toThrow(/disposed/);
  });

  it('projects world XZ points onto minimap and picks nearest splat accurately', () => {
    const vp = computeMinimapViewport([{ min: [-10, -2, -10], max: [10, 4, 10] }], 200, 200, 20);
    const [cx, cy] = worldToMinimap(vp, [0, 1.5, 0]);
    expect(cx).toBeCloseTo(100, 5);
    expect(cy).toBeCloseTo(100, 5);

    const points: Array<[number, number, number]> = [
      [-5, 0, -5],
      [0.2, 1.5, -0.1],
      [8, 0, 8]
    ];
    const hit = pickNearestPointOnMinimap(points, vp, 101, 99, 12);
    expect(hit?.index).toBe(1);
    expect(hit?.position).toEqual([0.2, 1.5, -0.1]);
  });
});
