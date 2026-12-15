import { describe, expect, it, vi } from 'vitest';
import type { ToolCommandRegistry } from '@splat-tools/contracts';

type Listener = (...args: unknown[]) => void;

class FakeOrbitControls {
  static latest: FakeOrbitControls | null = null;
  enableDamping = false;
  readonly target = {
    x: 0,
    y: 0,
    z: 0,
    set(x: number, y: number, z: number) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
  };
  private listeners = new Map<string, Set<Listener>>();
  readonly camera: { position: { x: number; y: number; z: number; set(x: number, y: number, z: number): void } };

  constructor(camera: FakeOrbitControls['camera']) {
    this.camera = camera;
    FakeOrbitControls.latest = this;
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }

  update(): void {
    this.emit('change');
  }

  dispose(): void {
    this.listeners.clear();
  }
}

vi.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: FakeOrbitControls
}));

vi.mock('three', async () => {
  const actual = await vi.importActual<typeof import('three')>('three');
  class FakeWebGLRenderer {
    setPixelRatio(): void {}
    setSize(): void {}
    render(): void {}
    dispose(): void {}
  }
  return {
    ...actual,
    WebGLRenderer: FakeWebGLRenderer
  };
});

function createMinimalElement(tag: string, attrs: Record<string, string> = {}) {
  const listeners = new Map<string, Set<Listener>>();
  return {
    tagName: tag.toUpperCase(),
    dataset: { ...attrs },
    style: { height: '' },
    classList: {
      add: () => {},
      remove: () => {},
      toggle: () => {}
    },
    clientWidth: 800,
    clientHeight: 600,
    textContent: '',
    value: '',
    valueAsNumber: 0,
    checked: false,
    disabled: false,
    files: null,
    attributes: new Map<string, string>(),
    setAttribute(k: string, v: string) {
      this.attributes.set(k, v);
    },
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    },
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 800, height: 600 };
    },
    addEventListener(type: string, fn: Listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn);
    },
    replaceChildren() {}
  };
}

describe('tools/sky — setCameraOrbit command parity & pointer-up routing', () => {
  it('round-trips spherical orbit coordinates accurately across poses and targets', async () => {
    const { computeCameraOrbitFromPose, computeCameraPositionFromOrbit } = await import('./index');
    const target: [number, number, number] = [1.5, 2.25, -0.75];
    const orbit = { yaw: 0.85, pitch: 0.42, distance: 18.5 };
    const pos = computeCameraPositionFromOrbit(orbit, target);
    const recovered = computeCameraOrbitFromPose(pos, target);

    expect(recovered.yaw).toBeCloseTo(orbit.yaw, 6);
    expect(recovered.pitch).toBeCloseTo(orbit.pitch, 6);
    expect(recovered.distance).toBeCloseTo(orbit.distance, 6);
  });

  it('registers setCameraOrbit on ToolCommandRegistry and routes pointer-up orbit updates through it', async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevResizeObserver = globalThis.ResizeObserver;

    const elements = new Map<string, ReturnType<typeof createMinimalElement>>([
      ['.sky-studio', createMinimalElement('div')],
      ['[data-sky-view]', createMinimalElement('div')],
      ['[data-sky-canvas]', createMinimalElement('canvas')],
      ['[data-sky-hud]', createMinimalElement('output')],
      ['[data-sky-source]', createMinimalElement('small')],
      ['[data-sky-style]', createMinimalElement('select')],
      ['[data-sky-prune]', createMinimalElement('input')],
      ['[data-prune-readout]', createMinimalElement('div')],
      ['[data-sky-error]', createMinimalElement('small')],
      ['[data-sky-file]', createMinimalElement('input')],
      ['[data-up-btn]', createMinimalElement('button')],
      ['[data-action="downloadFixedPly"]', createMinimalElement('button')],
      ['[data-action="bakeToTray"]', createMinimalElement('button')],
      ['[data-sky-panel]', createMinimalElement('aside')]
    ]);
    const camButtons = [
      createMinimalElement('button', { cam: 'horizon' }),
      createMinimalElement('button', { cam: 'sky' }),
      createMinimalElement('button', { cam: 'overview' })
    ];

    const root = {
      innerHTML: '',
      querySelector(sel: string) {
        return elements.get(sel) ?? null;
      },
      querySelectorAll(sel: string) {
        if (sel === '[data-cam]') return camButtons;
        return [];
      },
      replaceChildren() {}
    } as unknown as HTMLElement;

    (globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      innerWidth: 1280,
      innerHeight: 800,
      scrollY: 0,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    (globalThis as Record<string, unknown>).document = {
      querySelector: () => null
    };
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };

    try {
      const { mountSkyTool } = await import('./index');
      let registered: ToolCommandRegistry | null = null;
      const unmount = mountSkyTool(root, {
        getTrayFiles: () => [],
        addTrayFile: () => {},
        registerToolCommands: (_toolId, registry) => {
          registered = registry;
          return () => {};
        }
      });

      expect(registered).not.toBeNull();
      const registry = registered!;
      const listedNames = registry.list().map(cmd => cmd.name);
      expect(listedNames).toContain('setCameraOrbit');

      // Spy on registry.run to verify pointer-up orbit updates route through the command bus
      const runSpy = vi.spyOn(registry, 'run');

      // 1. Direct command bus replay via setCameraOrbit({ yaw, pitch, distance })
      const cmdResult = await registry.run<{
        yaw: number;
        pitch: number;
        distance: number;
        position: [number, number, number];
        target: [number, number, number];
      }>('setCameraOrbit', { yaw: 1.1, pitch: 0.35, distance: 22.5 });

      expect(cmdResult.yaw).toBeCloseTo(1.1, 6);
      expect(cmdResult.pitch).toBeCloseTo(0.35, 6);
      expect(cmdResult.distance).toBeCloseTo(22.5, 6);

      const stateAfterCmd = await registry.run<{
        cameraPreset: string | null;
        cameraOrbit: { yaw: number; pitch: number; distance: number };
      }>('getState');
      expect(stateAfterCmd.cameraPreset).toBeNull();
      expect(stateAfterCmd.cameraOrbit.yaw).toBeCloseTo(1.1, 6);
      expect(stateAfterCmd.cameraOrbit.pitch).toBeCloseTo(0.35, 6);
      expect(stateAfterCmd.cameraOrbit.distance).toBeCloseTo(22.5, 6);

      // 2. Simulate user dragging OrbitControls and releasing pointer (start -> change -> end)
      runSpy.mockClear();
      const fakeOrbit = FakeOrbitControls.latest!;
      fakeOrbit.emit('start');
      // Move camera to a new spherical pose around target
      fakeOrbit.target.set(0, 1, 0);
      fakeOrbit.camera.position.set(10, 6, 10);
      fakeOrbit.emit('change');
      fakeOrbit.emit('end');

      // Flush microtask queue
      await Promise.resolve();

      expect(runSpy).toHaveBeenCalledWith(
        'setCameraOrbit',
        expect.objectContaining({
          yaw: expect.any(Number),
          pitch: expect.any(Number),
          distance: expect.any(Number)
        })
      );

      const stateAfterDrag = await registry.run<{
        cameraOrbit: { yaw: number; pitch: number; distance: number };
        cameraTarget: [number, number, number];
      }>('getState');
      // dx=10, dy=5, dz=10 -> dist=sqrt(225)=15, yaw=pi/4, pitch=asin(5/15)
      expect(stateAfterDrag.cameraOrbit.distance).toBeCloseTo(15, 5);
      expect(stateAfterDrag.cameraOrbit.yaw).toBeCloseTo(Math.PI / 4, 5);
      expect(stateAfterDrag.cameraOrbit.pitch).toBeCloseTo(Math.asin(5 / 15), 5);
      expect(stateAfterDrag.cameraTarget).toEqual([0, 1, 0]);

      unmount();
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      (globalThis as Record<string, unknown>).ResizeObserver = prevResizeObserver;
    }
  });
});
