import { describe, expect, it } from 'vitest';
import {
  buildDiagnosticLines3D,
  computeCombinedBounds,
  computeEffectivePixelRatio,
  computeMinimapViewport,
  DEFAULT_PLAYCANVAS_CONFIG,
  InMemorySplatViewer,
  navigationMoveStep,
  pickNearestPointOnMinimap,
  supportsWebGL2,
  wheelZoomFactor,
  worldToMinimap,
  type ViewerLayer
} from './index';

describe('@splat-tools/viewer', () => {
  it('tracks layers, pins, whiskers, picks, and enforces disposal guard on InMemorySplatViewer', () => {
    const viewer = new InMemorySplatViewer();
    const hits: Array<[number, number, number] | null> = [];
    viewer.onPick(res => hits.push(res.hit ? res.position : null));
    viewer.setPickMode(true);
    viewer.setWhiskers([{ from: [0, 0, 0], to: [1, 0, 0] }]);
    viewer.setUpSign(-1);
    viewer.emitPick([1, 2, 3], 4);
    viewer.emitPick(null);
    expect(hits).toEqual([[1, 2, 3], null]);
    expect(viewer.whiskers.length).toBe(1);
    expect(viewer.upSign).toBe(-1);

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

  it('builds 3D diagnostic crosshairs and residual whiskers with selection & outlier styles', () => {
    const lines = buildDiagnosticLines3D(
      [
        { id: 'A', position: [1, 2, 3], color: '#22d3ee', selected: true },
        { id: 'B', position: [-1, 0, 1], color: '#e879f9', outlier: true }
      ],
      [{ from: [1, 2, 3], to: [1.2, 2, 3], outlier: true }],
      { right: [1, 0, 0], up: [0, 1, 0], distance: 10 }
    );
    // Selected pin A emits 4 segments (cross + diagonals), pin B emits 2, whisker emits 1
    expect(lines.length).toBe(7);
    expect(lines.filter(l => l.style === 'selected').length).toBe(4);
    expect(lines.filter(l => l.style === 'outlier').length).toBe(3);
  });

  it('computes combined transformed bounds and DPR caps safely in Node', () => {
    const layerA = {
      id: 'a',
      cloud: {
        header: {} as ViewerLayer['cloud']['header'],
        points: [[-1, 0, -1], [1, 2, 1]],
        colors: [[1, 1, 1], [1, 1, 1]],
        opacities: [1, 1],
        bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
        center: [0, 1, 0],
        radius: 1,
        solidFraction: 1
      }
    } as ViewerLayer;
    const layerB: ViewerLayer = {
      ...layerA,
      id: 'b',
      transform: {
        scale: 2,
        rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        translation: [10, 0, 0]
      }
    };
    const bounds = computeCombinedBounds([layerA, layerB]);
    expect(bounds.center[0]).toBeCloseTo(5.5, 5);
    expect(bounds.radius).toBeCloseTo(6.5, 5);

    const policy = DEFAULT_PLAYCANVAS_CONFIG.pixelRatio;
    expect(computeEffectivePixelRatio(2, 1000, 600, policy, false)).toBe(2);
    expect(computeEffectivePixelRatio(2, 1000, 600, policy, true)).toBe(1.5);
    expect(computeEffectivePixelRatio(2, 2000, 1200, policy, true)).toBeLessThan(1);

    expect(wheelZoomFactor(-120, 0.4)).toBeGreaterThan(wheelZoomFactor(-120, 1.5));
    expect(navigationMoveStep(2, 0.016, 3, 1)).toBeCloseTo(navigationMoveStep(2, 0.016, 1, 1) * 3, 6);
    expect(supportsWebGL2()).toBe(false);
  });
});
