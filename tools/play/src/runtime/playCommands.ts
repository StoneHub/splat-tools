import { createCommandRegistry, type ToolCommandRegistry } from '@splat-tools/contracts';
import {
  normalizePlayModeId,
  PLAY_MODES,
  type PlayModeController,
  type PlayModeId
} from './modeTypes';
import type { PerfSnapshot } from './framePerf';

export interface PlayPerfReport extends PerfSnapshot {
  /** Whether the status line shows the timing readout. */
  readout: boolean;
  /** Whether per-pass GPU compute timings (`gpuProject`, `gpuSort`, `gpuGather`) are available. */
  gpuPassTimings: boolean;
  /** Whether GPU render-pass timings (`gpuDraw`) are available. */
  gpuDrawTimings: boolean;
  /** MSAA samples per pixel: 4 with antialiasing on, 0 with it off. */
  msaaSamples: number;
}

export interface PlayCommandContext {
  getModeId(): PlayModeId | null;
  getActiveController(): PlayModeController | null;
  switchMode(modeId: PlayModeId): Promise<PlayModeController | null>;
  getRuntimeMeta(): {
    safariShimActive: boolean;
    weightsSource: string | null;
    weightsPrecision: 'f16' | 'fp32' | null;
    backendKind?: 'webgpu' | 'webgl2';
    gpuProfile?: 'desktop' | 'mobile';
    fallbackReason?: string | null;
  };
  getPerf?(): PlayPerfReport;
  resetPerf?(): void;
  setPerfReadout?(enabled: boolean): boolean;
  setAutoOrbit?(enabled: boolean, speed?: number): { enabled: boolean; speed: number };
}

/**
 * Builds the deterministic `window.splatTools.play` command bus covering:
 * - Unified mode switching (`setMode`), pause (`setPaused`), state (`getState`), telemetry (`readTelemetry`)
 * - Track 3 Stage commands (100% backward-compatible with MON-17 / MON-21)
 * - Track 1 Cloth commands (`setClothPreset`, `setClothMaterial`, `setClothTool`, `setClothParams`, `triggerClothGust`, `toggleClothPins`, `tearCloth`, `resetCloth`)
 * - Track 2 Tet / Squish commands (`setTetObject`, `setTetMaterial`, `setTetParams`, `dropTet`, `bounceTet`, `tossTet`)
 */
export function createPlayCommandRegistry(ctx: PlayCommandContext): ToolCommandRegistry {
  const dispatchModeCommand = async (
    requiredMode: PlayModeId,
    commandName: string,
    args?: Record<string, unknown>
  ): Promise<unknown> => {
    const active = ctx.getActiveController();
    const activeMode = ctx.getModeId();
    if (!active || activeMode !== requiredMode) {
      return {
        ok: false,
        error: `Command "${commandName}" requires mode "${requiredMode}" (active: "${activeMode ?? 'none'}")`
      };
    }
    if (!active.runCommand) {
      return { ok: false, error: `Active mode "${requiredMode}" does not support "${commandName}"` };
    }
    return await active.runCommand(commandName, args);
  };

  return createCommandRegistry('play', [
    {
      name: 'getState',
      title: 'Get Play State',
      description: 'Return active physics mode, runtime metadata (Safari shim, weights source), and active mode state.',
      readOnly: true,
      inputSchema: { type: 'object', properties: {} },
      run: () => {
        const active = ctx.getActiveController();
        const meta = ctx.getRuntimeMeta();
        return {
          mode: ctx.getModeId(),
          availableModes: PLAY_MODES.map((m) => m.id),
          safariShimActive: meta.safariShimActive,
          weightsSource: meta.weightsSource,
          weightsPrecision: meta.weightsPrecision,
          ...(meta.backendKind ? { backendKind: meta.backendKind } : {}),
          ...(meta.gpuProfile ? { gpuProfile: meta.gpuProfile } : {}),
          ...(meta.fallbackReason !== undefined ? { fallbackReason: meta.fallbackReason } : {}),
          ...(active ? active.getState() : {})
        };
      }
    },
    {
      name: 'getPerf',
      title: 'Get Timings',
      description:
        'Return frame, CPU, sort and GPU pass timings in ms for the active mode since the last reset. GPU timings need the page opened with ?perf=1.',
      readOnly: true,
      inputSchema: { type: 'object', properties: {} },
      run: () => {
        const perf = ctx.getPerf?.();
        if (!perf) return { ok: false, error: 'Timings unavailable' };
        const state = ctx.getActiveController()?.getState() ?? {};
        return {
          ok: true,
          mode: ctx.getModeId(),
          backendKind: ctx.getRuntimeMeta().backendKind ?? null,
          splatCount: typeof state.splatCount === 'number' ? state.splatCount : null,
          ...perf
        };
      }
    },
    {
      name: 'resetPerf',
      title: 'Reset Timings',
      description: 'Clear collected timings and start a new measurement window.',
      inputSchema: { type: 'object', properties: {} },
      run: () => {
        ctx.resetPerf?.();
        return { ok: Boolean(ctx.resetPerf) };
      }
    },
    {
      name: 'setPerfReadout',
      title: 'Show Timings',
      description: 'Show or hide the timing readout in the status line.',
      inputSchema: {
        type: 'object',
        properties: { enabled: { type: 'boolean' } },
        required: ['enabled']
      },
      run: (args) => {
        if (!ctx.setPerfReadout) return { ok: false, error: 'Timings unavailable' };
        return { ok: true, readout: ctx.setPerfReadout(args?.enabled === true) };
      }
    },
    {
      name: 'setAutoOrbit',
      title: 'Auto-Orbit Camera',
      description:
        'Rotate the camera around its target every frame. speed 1 turns 0.1° per frame; 6 or more re-sorts static splats every frame.',
      inputSchema: {
        type: 'object',
        properties: { enabled: { type: 'boolean' }, speed: { type: 'number' } },
        required: ['enabled']
      },
      run: (args) => {
        if (!ctx.setAutoOrbit) return { ok: false, error: 'Camera unavailable' };
        const speed = typeof args?.speed === 'number' && Number.isFinite(args.speed) ? args.speed : undefined;
        return { ok: true, ...ctx.setAutoOrbit(args?.enabled === true, speed) };
      }
    },
    {
      name: 'setMode',
      title: 'Switch Play Physics Mode',
      description: 'Lazily switch between Stage ("stage"), Splat Cloth ("cloth"), and Tet-Cage Soft Bodies ("tet" / "squish").',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['stage', 'cloth', 'tet', 'squish'] }
        },
        required: ['mode']
      },
      run: async (args) => {
        const normalized = normalizePlayModeId(String(args?.mode ?? ''));
        if (!normalized) {
          return { ok: false, error: `Unknown play mode "${String(args?.mode ?? '')}"` };
        }
        const controller = await ctx.switchMode(normalized);
        if (!controller) {
          return { ok: false, mode: ctx.getModeId(), cancelled: true };
        }
        return {
          ok: true,
          mode: controller.modeId,
          label: controller.label,
          state: controller.getState()
        };
      }
    },
    {
      name: 'setPaused',
      title: 'Pause or Resume Physics',
      description: 'Pause or resume the active physics simulation mode.',
      inputSchema: {
        type: 'object',
        properties: { paused: { type: 'boolean' } },
        required: ['paused']
      },
      run: (args) => {
        const active = ctx.getActiveController();
        if (!active) return { ok: false, error: 'Play mode not initialized' };
        const paused = active.setPaused(Boolean(args?.paused));
        return { ok: true, mode: active.modeId, paused };
      }
    },
    {
      name: 'readTelemetry',
      title: 'Read Body Telemetry',
      description: 'Read live GPU-reduced telemetry (COM, AABB, contact counts) and solver diagnostics for the active mode.',
      readOnly: true,
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        const active = ctx.getActiveController();
        if (!active) return { bodies: [], diagnostics: null };
        return await active.readTelemetry();
      }
    },

    // ── Track 3: Stage commands (preserved MON-17 / MON-21 surface) ──
    {
      name: 'selectScene',
      title: 'Select Stage Scene',
      description: 'Switch Stage mode between Cirrus SR-22 ("sr22") and procedural Atelier ("atelier").',
      inputSchema: {
        type: 'object',
        properties: { scene: { type: 'string', enum: ['sr22', 'atelier'] } },
        required: ['scene']
      },
      run: (args) => dispatchModeCommand('stage', 'selectScene', args)
    },
    {
      name: 'setDebugMode',
      title: 'Set Solid Shell Overlay',
      description: 'Toggle Stage collider shell debug overlay (hidden, wireframe, solid).',
      inputSchema: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['hidden', 'wireframe', 'solid'] } }
      },
      run: (args) => dispatchModeCommand('stage', 'setDebugMode', args)
    },
    {
      name: 'setSealRadius',
      title: 'Set Gap Fill Radius',
      description:
        'Set the Fill Gaps control: rebuild the collision shell, closing openings such as windows up to this radius in meters (0..0.24, default 0.18).',
      inputSchema: {
        type: 'object',
        properties: { meters: { type: 'number', minimum: 0, maximum: 0.24 } },
        required: ['meters']
      },
      run: (args) => dispatchModeCommand('stage', 'setSealRadius', args)
    },
    {
      name: 'patchGlassPane',
      title: 'Patch Glass Pane Collider',
      description:
        'Insert a reversible manual glass pane collider either from an SR-22 preset ("right-door", "left-door", "windscreen", "all") or 3 world points { p0, p1, p2 }.',
      inputSchema: {
        type: 'object',
        properties: {
          preset: { type: 'string', enum: ['right-door', 'left-door', 'windscreen', 'all'] },
          p0: { type: 'array', items: { type: 'number' } },
          p1: { type: 'array', items: { type: 'number' } },
          p2: { type: 'array', items: { type: 'number' } },
          id: { type: 'string' },
          label: { type: 'string' },
          thickness: { type: 'number' }
        }
      },
      run: (args) => dispatchModeCommand('stage', 'patchGlassPane', args)
    },
    {
      name: 'removeCollider',
      title: 'Remove Collider',
      description: 'Remove an unlocked collider (such as a manual glass pane) with Undo support.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id']
      },
      run: (args) => dispatchModeCommand('stage', 'removeCollider', args)
    },
    {
      name: 'undoColliderEdit',
      title: 'Undo Collider Edit',
      description: 'Revert the previous manual pane or collider import/removal.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('stage', 'undoColliderEdit')
    },
    {
      name: 'resetManualPanes',
      title: 'Reset Manual Glass Panes',
      description: 'Remove all manual glass pane patches (reversible via undoColliderEdit).',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('stage', 'resetManualPanes')
    },
    {
      name: 'exportColliders',
      title: 'Export colliders.json',
      description: 'Serialize active solid shell and manual glass panes to colliders.json v1 and push to File Tray.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('stage', 'exportColliders')
    },
    {
      name: 'importColliders',
      title: 'Import colliders.json',
      description: 'Load a colliders.json v1 document (backward-compatible) into the active stage.',
      inputSchema: {
        type: 'object',
        properties: { document: { type: 'object' } },
        required: ['document']
      },
      run: (args) => dispatchModeCommand('stage', 'importColliders', args)
    },
    {
      name: 'spawnDynamic',
      title: 'Spawn Dynamic Cloth or Paper',
      description: 'Spawn a silk, linen, or paper sheet at optional center/velocity coordinates.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['silk', 'linen', 'paper'] },
          center: { type: 'array', items: { type: 'number' } },
          velocity: { type: 'array', items: { type: 'number' } },
          width: { type: 'number' },
          height: { type: 'number' }
        }
      },
      run: (args) => dispatchModeCommand('stage', 'spawnDynamic', args)
    },
    {
      name: 'clearDynamics',
      title: 'Clear Dynamic Bodies',
      description: 'Remove all active cloth and paper bodies from the Stage simulation.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('stage', 'clearDynamics')
    },
    {
      name: 'resetStage',
      title: 'Reset Stage',
      description: 'Restore the active Stage scene to its starting bodies, as the Reset button does.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('stage', 'resetStage')
    },
    {
      name: 'setStageWind',
      title: 'Set Stage Wind',
      description: 'Set Stage wind strength (0..1), as the Wind slider does.',
      inputSchema: {
        type: 'object',
        properties: { strength: { type: 'number', minimum: 0, maximum: 1 } },
        required: ['strength']
      },
      run: (args) => dispatchModeCommand('stage', 'setStageWind', args)
    },

    // ── Track 1: Splat-Bound Cloth commands ──
    {
      name: 'setClothPreset',
      title: 'Set Cloth Preset',
      description: 'Switch Track 1 Splat-Bound Cloth scene preset ("flag", "curtain", "drape").',
      inputSchema: {
        type: 'object',
        properties: {
          preset: { type: 'string', enum: ['flag', 'curtain', 'drape'] },
          keepCustomCloud: { type: 'boolean' }
        },
        required: ['preset']
      },
      run: (args) => dispatchModeCommand('cloth', 'setClothPreset', args)
    },
    {
      name: 'setClothMaterial',
      title: 'Set Cloth Material',
      description: 'Select NeDO cloth textile material ("silk", "cotton", "denim", "canvas").',
      inputSchema: {
        type: 'object',
        properties: { material: { type: 'string', enum: ['silk', 'cotton', 'denim', 'canvas'] } },
        required: ['material']
      },
      run: (args) => dispatchModeCommand('cloth', 'setClothMaterial', args)
    },
    {
      name: 'setClothTool',
      title: 'Set Cloth Interaction Tool',
      description: 'Select pointer interaction tool ("grab", "tear", "orbit") in Cloth mode.',
      inputSchema: {
        type: 'object',
        properties: { tool: { type: 'string', enum: ['grab', 'tear', 'orbit'] } },
        required: ['tool']
      },
      run: (args) => dispatchModeCommand('cloth', 'setClothTool', args)
    },
    {
      name: 'setClothParams',
      title: 'Update Cloth Parameters',
      description: 'Update Cloth wind, normal-delta relighting, splat scale, wireframe, and obstacle collider.',
      inputSchema: {
        type: 'object',
        properties: {
          windSpeed: { type: 'number', minimum: 0, maximum: 20 },
          windAngleDeg: { type: 'number' },
          gustsEnabled: { type: 'boolean' },
          relightStrength: { type: 'number', minimum: 0, maximum: 1 },
          splatScale: { type: 'number', minimum: 0.25, maximum: 2.5 },
          showWireframe: { type: 'boolean' },
          obstacleEnabled: { type: 'boolean' }
        }
      },
      run: (args) => dispatchModeCommand('cloth', 'setClothParams', args)
    },
    {
      name: 'triggerClothGust',
      title: 'Trigger Cloth Wind Gust',
      description: 'Apply a sudden aerodynamic gust impulse across the splat-bound cloth.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('cloth', 'triggerClothGust')
    },
    {
      name: 'toggleClothPins',
      title: 'Toggle Cloth Pins',
      description: 'Pin or unpin the cloth fixture vertices (flagpole or curtain grommets).',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('cloth', 'toggleClothPins')
    },
    {
      name: 'tearCloth',
      title: 'Tear Cloth Seam',
      description: 'Perform a topology-preserving cloth tear along 3D segment { a, b, normal?, radius? }.',
      inputSchema: {
        type: 'object',
        properties: {
          a: { type: 'array', items: { type: 'number' } },
          b: { type: 'array', items: { type: 'number' } },
          normal: { type: 'array', items: { type: 'number' } },
          radius: { type: 'number' }
        },
        required: ['a', 'b']
      },
      run: (args) => dispatchModeCommand('cloth', 'tearCloth', args)
    },
    {
      name: 'resetCloth',
      title: 'Reset Cloth Scene',
      description: 'Reset the active Cloth mesh, tears, and physics state.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('cloth', 'resetCloth')
    },

    // ── Track 2: Tet-Cage Soft Body ("Squish") commands ──
    {
      name: 'setTetObject',
      title: 'Set Squish Object',
      description: 'Spawn a procedural volumetric 3DGS soft body ("gummy-bear", "jelly-torus", "marbled-orb", "layered-cube").',
      inputSchema: {
        type: 'object',
        properties: {
          object: { type: 'string', enum: ['gummy-bear', 'jelly-torus', 'marbled-orb', 'layered-cube'] }
        },
        required: ['object']
      },
      run: (args) => dispatchModeCommand('tet', 'setTetObject', args)
    },
    {
      name: 'setTetMaterial',
      title: 'Set Squish Material',
      description: 'Switch Stable Neo-Hookean soft-body material ("jelly", "rubber", "plush", "foam").',
      inputSchema: {
        type: 'object',
        properties: { material: { type: 'string', enum: ['jelly', 'rubber', 'plush', 'foam'] } },
        required: ['material']
      },
      run: (args) => dispatchModeCommand('tet', 'setTetMaterial', args)
    },
    {
      name: 'setTetParams',
      title: 'Update Squish Parameters',
      description: 'Update covariance deformation toggle, tet cage wireframe, strain heatmap, splat scale, or cage resolution.',
      inputSchema: {
        type: 'object',
        properties: {
          useCovDeform: { type: 'boolean' },
          showCage: { type: 'boolean' },
          strainHeatmapMix: { type: 'number', minimum: 0, maximum: 1 },
          splatScale: { type: 'number', minimum: 0.25, maximum: 2.5 },
          cageResolution: { type: 'integer', minimum: 3, maximum: 8 }
        }
      },
      run: (args) => dispatchModeCommand('tet', 'setTetParams', args)
    },
    {
      name: 'dropTet',
      title: 'Drop Soft Body',
      description: 'Reset and drop the active volumetric soft body from drop height.',
      inputSchema: {
        type: 'object',
        properties: { extraHeight: { type: 'number' } }
      },
      run: (args) => dispatchModeCommand('tet', 'dropTet', args)
    },
    {
      name: 'bounceTet',
      title: 'Bounce Soft Body',
      description: 'Apply an upward elastic bounce impulse to the active soft body.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('tet', 'bounceTet')
    },
    {
      name: 'tossTet',
      title: 'Toss Soft Body',
      description: 'Apply a diagonal toss impulse to the active soft body.',
      inputSchema: { type: 'object', properties: {} },
      run: () => dispatchModeCommand('tet', 'tossTet')
    }
  ]);
}
