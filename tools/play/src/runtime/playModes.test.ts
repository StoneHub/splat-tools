/// <reference types="vite/client" />
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import uiSourceRaw from '../ui.ts?raw';
import bindSplatsWgslRaw from '../modes/cloth/bindSplats.wgsl?raw';
import { CLOTH_PROJECT_WGSL } from '../modes/cloth/clothProjectWgsl';
import { TET_SPLAT_DEFORM_WGSL } from '../modes/tet/tetDeformWgsl';
import { BITONIC_SORT_WGSL } from './bitonicSortWgsl';
import { SPLAT_GATHER_WGSL } from './splatGatherWgsl';
import {
  buildWebGPUPerspectiveMatrix,
  checkWebGPUComputeLimits,
  detectPlayGpuProfile,
  selectWebGPUFeatures
} from './playRuntime';
import { PlayModeManager } from './modeManager';
import { createPlayCommandRegistry } from './playCommands';
import {
  normalizePlayModeId,
  type PlayModeController,
  type PlayModeHost,
  type PlayModeId
} from './modeTypes';

function makeStubController(
  modeId: PlayModeId,
  label: string,
  events: string[]
): PlayModeController & { paused: boolean; disposed: boolean } {
  const ctrl = {
    modeId,
    label,
    paused: false,
    disposed: false,
    stepFrame: vi.fn(),
    loadSplatFile: vi.fn(async () => {}),
    getStatusParts: () => [label],
    getState: () => ({ modeLabel: label, paused: ctrl.paused }),
    getSceneSlug: () => modeId,
    setPaused(next: boolean) {
      ctrl.paused = next;
      events.push(`pause:${modeId}:${next}`);
      return ctrl.paused;
    },
    async readTelemetry() {
      return { bodies: [{ id: 1, mode: modeId }], diagnostics: { stepCount: 12 } };
    },
    runCommand(name: string, args?: Record<string, unknown>) {
      events.push(`cmd:${modeId}:${name}`);
      return { ok: true, modeId, name, args: args ?? {} };
    },
    dispose() {
      ctrl.disposed = true;
      events.push(`dispose:${modeId}`);
    }
  };
  return ctrl;
}

function makeFakeHost(isCancelled: () => boolean): PlayModeHost {
  return {
    runtime: {} as PlayModeHost['runtime'],
    hudContainer: { innerHTML: '' } as unknown as HTMLElement,
    isCancelled,
    setStatus: vi.fn(),
    getTrayFiles: () => [],
    addTrayFile: vi.fn(),
    refreshTrayButton: vi.fn()
  };
}

describe('@splat-tools/play — lazy mode manager, teardown & command bus', () => {
  it('normalizes mode IDs including the Squish alias for tet', () => {
    expect(normalizePlayModeId('stage')).toBe('stage');
    expect(normalizePlayModeId('cloth')).toBe('cloth');
    expect(normalizePlayModeId('tet')).toBe('tet');
    expect(normalizePlayModeId('squish')).toBe('tet');
    expect(normalizePlayModeId('  SQUISH ')).toBe('tet');
    expect(normalizePlayModeId('unknown')).toBeNull();
    expect(normalizePlayModeId(null)).toBeNull();
  });

  it('loads modes lazily and disposes the previous mode before activating the next', async () => {
    const events: string[] = [];
    const stageLoader = vi.fn(async () => {
      events.push('load:stage');
      return makeStubController('stage', 'Stage', events);
    });
    const clothLoader = vi.fn(async () => {
      events.push('load:cloth');
      return makeStubController('cloth', 'Cloth', events);
    });
    const tetLoader = vi.fn(async () => {
      events.push('load:tet');
      return makeStubController('tet', 'Squish', events);
    });

    const mgr = new PlayModeManager({
      loaders: { stage: stageLoader, cloth: clothLoader, tet: tetLoader },
      createHost: (_id, isCancelled) => makeFakeHost(isCancelled)
    });

    expect(stageLoader).not.toHaveBeenCalled();
    expect(clothLoader).not.toHaveBeenCalled();
    expect(tetLoader).not.toHaveBeenCalled();

    await mgr.switchTo('stage');
    expect(stageLoader).toHaveBeenCalledTimes(1);
    expect(clothLoader).not.toHaveBeenCalled();
    expect(tetLoader).not.toHaveBeenCalled();
    expect(mgr.modeId).toBe('stage');

    await mgr.switchTo('cloth');
    expect(clothLoader).toHaveBeenCalledTimes(1);
    expect(tetLoader).not.toHaveBeenCalled();
    expect(mgr.modeId).toBe('cloth');

    await mgr.switchTo('tet');
    expect(tetLoader).toHaveBeenCalledTimes(1);
    expect(mgr.modeId).toBe('tet');

    mgr.dispose();
    expect(mgr.active).toBeNull();
    expect(mgr.modeId).toBeNull();

    expect(events).toEqual([
      'load:stage',
      'dispose:stage',
      'load:cloth',
      'dispose:cloth',
      'load:tet',
      'dispose:tet'
    ]);
  });

  it('cancels and disposes a slow superseded mode switch without clobbering the newer mode', async () => {
    const events: string[] = [];
    let resolveCloth!: (ctrl: PlayModeController) => void;
    let clothHost!: PlayModeHost;

    const mgr = new PlayModeManager({
      loaders: {
        stage: async () => makeStubController('stage', 'Stage', events),
        cloth: (host) => {
          clothHost = host;
          return new Promise<PlayModeController>((resolve) => {
            resolveCloth = resolve;
          });
        },
        tet: async () => {
          events.push('load:tet');
          return makeStubController('tet', 'Squish', events);
        }
      },
      createHost: (_id, isCancelled) => makeFakeHost(isCancelled)
    });

    await mgr.switchTo('stage');
    const clothPromise = mgr.switchTo('cloth');
    expect(clothHost.isCancelled()).toBe(false);

    // Supersede cloth with tet before cloth resolves
    const tetCtrl = await mgr.switchTo('tet');
    expect(tetCtrl?.modeId).toBe('tet');
    expect(clothHost.isCancelled()).toBe(true);

    // Resolve stale cloth loader now -> must immediately dispose and never replace tet
    const staleCloth = makeStubController('cloth', 'Cloth', events);
    resolveCloth(staleCloth);
    const clothResult = await clothPromise;
    expect(clothResult).toBeNull();
    expect(staleCloth.disposed).toBe(true);
    expect(mgr.modeId).toBe('tet');

    mgr.dispose();
  });

  it('disposes an in-flight mode controller if manager is disposed mid-load', async () => {
    const events: string[] = [];
    let resolveStage!: (ctrl: PlayModeController) => void;
    let stageHost!: PlayModeHost;

    const mgr = new PlayModeManager({
      loaders: {
        stage: (host) => {
          stageHost = host;
          return new Promise<PlayModeController>((resolve) => {
            resolveStage = resolve;
          });
        },
        cloth: async () => makeStubController('cloth', 'Cloth', events),
        tet: async () => makeStubController('tet', 'Squish', events)
      },
      createHost: (_id, isCancelled) => makeFakeHost(isCancelled)
    });

    const p = mgr.switchTo('stage');
    mgr.dispose();
    expect(stageHost.isCancelled()).toBe(true);

    const lateCtrl = makeStubController('stage', 'Stage', events);
    resolveStage(lateCtrl);
    expect(await p).toBeNull();
    expect(lateCtrl.disposed).toBe(true);
  });

  it('routes unified window.splatTools.play commands across Stage, Cloth, and Squish modes', async () => {
    const events: string[] = [];
    const mgr = new PlayModeManager({
      loaders: {
        stage: async () => makeStubController('stage', 'Stage', events),
        cloth: async () => makeStubController('cloth', 'Cloth', events),
        tet: async () => makeStubController('tet', 'Squish', events)
      },
      createHost: (_id, isCancelled) => makeFakeHost(isCancelled)
    });

    await mgr.switchTo('stage');

    const registry = createPlayCommandRegistry({
      getModeId: () => mgr.modeId,
      getActiveController: () => mgr.active,
      switchMode: (id) => mgr.switchTo(id),
      getRuntimeMeta: () => ({
        safariShimActive: true,
        weightsSource: 'same-origin-fetch',
        weightsPrecision: 'f16'
      })
    });

    const initialState = await registry.run<Record<string, unknown>>('getState');
    expect(initialState.mode).toBe('stage');
    expect(initialState.safariShimActive).toBe(true);
    expect(initialState.weightsSource).toBe('same-origin-fetch');
    expect(initialState.availableModes).toEqual(['stage', 'cloth', 'tet']);

    // Stage command works in stage mode, cloth command is rejected cleanly
    expect(await registry.run('setDebugMode', { mode: 'wireframe' })).toMatchObject({
      ok: true,
      modeId: 'stage',
      name: 'setDebugMode'
    });
    expect(await registry.run('setClothPreset', { preset: 'flag' })).toMatchObject({
      ok: false
    });

    // Switch to cloth mode
    const clothSwitch = await registry.run<Record<string, unknown>>('setMode', { mode: 'cloth' });
    expect(clothSwitch.ok).toBe(true);
    expect(clothSwitch.mode).toBe('cloth');
    expect(await registry.run('tearCloth', { a: [0, 1, 0], b: [0.5, 1, 0] })).toMatchObject({
      ok: true,
      modeId: 'cloth',
      name: 'tearCloth'
    });

    // Switch via 'squish' alias -> canonical 'tet'
    const tetSwitch = await registry.run<Record<string, unknown>>('setMode', { mode: 'squish' });
    expect(tetSwitch.ok).toBe(true);
    expect(tetSwitch.mode).toBe('tet');
    expect(await registry.run('setTetMaterial', { material: 'jelly' })).toMatchObject({
      ok: true,
      modeId: 'tet',
      name: 'setTetMaterial'
    });
    expect(await registry.run('setPaused', { paused: true })).toMatchObject({
      ok: true,
      mode: 'tet',
      paused: true
    });

    const telemetry = await registry.run<{ bodies: unknown[]; diagnostics: unknown }>('readTelemetry');
    expect(telemetry.bodies).toHaveLength(1);

    mgr.dispose();
  });

  it('builds a valid WebGPU [0, 1] NDC depth projection matrix', () => {
    const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 20);
    const mat = new Float32Array(16);
    buildWebGPUPerspectiveMatrix(cam, mat, 0);

    // Transform view-space points on near (z = -0.1) and far (z = -20) planes
    const projectZ = (vz: number) => {
      const clipZ = mat[10] * vz + mat[14];
      const clipW = mat[11] * vz + mat[15];
      return clipZ / clipW;
    };
    expect(projectZ(-0.1)).toBeCloseTo(0, 5);
    expect(projectZ(-20)).toBeCloseTo(1, 5);
    expect(projectZ(-1.0)).toBeGreaterThan(0);
    expect(projectZ(-1.0)).toBeLessThan(1);
  });

  it('keeps ui.ts lazy-loaded and all custom WGSL shaders free of Safari CAS atomics', () => {
    // ui.ts must never statically import mode implementations
    expect(uiSourceRaw).not.toMatch(/from\s+['"]\.\/modes\//);
    expect(uiSourceRaw).toContain("import('./modes/stageMode')");
    expect(uiSourceRaw).toContain("import('./modes/cloth/clothMode')");
    expect(uiSourceRaw).toContain("import('./modes/tet/tetMode')");

    for (const wgsl of [
      bindSplatsWgslRaw,
      CLOTH_PROJECT_WGSL,
      TET_SPLAT_DEFORM_WGSL,
      BITONIC_SORT_WGSL,
      SPLAT_GATHER_WGSL
    ]) {
      expect(wgsl).not.toContain('atomicCompareExchangeWeak');
    }
  });

  it('detects mobile/Android GPU profile and honors ?gpuProfile overrides', () => {
    const androidUa =
      'Mozilla/5.0 (Linux; Android 15; SM-F956U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36';
    const desktopUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

    expect(detectPlayGpuProfile(androidUa, '')).toBe('mobile');
    expect(detectPlayGpuProfile(desktopUa, '')).toBe('desktop');
    expect(detectPlayGpuProfile(desktopUa, '?gpuProfile=mobile')).toBe('mobile');
    expect(detectPlayGpuProfile(androidUa, '?gpuProfile=desktop')).toBe('desktop');
  });

  it('validates minimum WebGPU compute limits required by nedo-web-sim', () => {
    expect(
      checkWebGPUComputeLimits({
        maxStorageBuffersPerShaderStage: 8,
        maxComputeWorkgroupStorageSize: 16384,
        maxComputeInvocationsPerWorkgroup: 256,
        maxComputeWorkgroupSizeX: 256
      })
    ).toEqual({ ok: true });

    const compatMode = checkWebGPUComputeLimits({
      maxStorageBuffersPerShaderStage: 4,
      maxComputeWorkgroupStorageSize: 16384,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256
    });
    expect(compatMode.ok).toBe(false);
    expect(compatMode.reason).toContain('maxStorageBuffersPerShaderStage');
  });

  it('selects conservative WebGPU features on mobile (fp32 default, no experimental features)', () => {
    const allFeatures = new Set([
      'shader-f16',
      'depth32float-stencil8',
      'float32-filterable',
      'depth-clip-control',
      'rg11b10ufloat-renderable',
      'subgroups',
      'dual-source-blending',
      'timestamp-query'
    ]);

    const mobileDefault = selectWebGPUFeatures(allFeatures, 'mobile');
    expect(mobileDefault).not.toContain('shader-f16');
    expect(mobileDefault).not.toContain('subgroups');
    expect(mobileDefault).not.toContain('timestamp-query');
    expect(mobileDefault).toContain('depth32float-stencil8');

    const mobileForcedF16 = selectWebGPUFeatures(allFeatures, 'mobile', 'f16');
    expect(mobileForcedF16).toContain('shader-f16');

    const desktopDefault = selectWebGPUFeatures(allFeatures, 'desktop');
    expect(desktopDefault).toContain('shader-f16');
    expect(desktopDefault).not.toContain('subgroups');

    const desktopForcedFp32 = selectWebGPUFeatures(allFeatures, 'desktop', 'fp32');
    expect(desktopForcedFp32).not.toContain('shader-f16');

    // timestamp-query is requested only for the ?perf=1 timing readout
    expect(desktopDefault).not.toContain('timestamp-query');
    expect(selectWebGPUFeatures(allFeatures, 'desktop', null, true)).toContain('timestamp-query');
    expect(selectWebGPUFeatures(allFeatures, 'mobile', null, true)).toContain('timestamp-query');
    expect(selectWebGPUFeatures(new Set<string>(), 'desktop', null, true)).not.toContain(
      'timestamp-query'
    );
  });
});
