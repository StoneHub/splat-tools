import {
  createCommandRegistry,
  type AlignmentMode,
  type ToolCommand,
  type ToolCommandRegistry,
  type Vec3
} from '@splat-tools/contracts';
import type { ShDegree } from '@splat-tools/io';
import type { MergeController, MergeSide, MergeViewMode } from './controller';

const VEC3_SCHEMA = {
  type: 'array' as const,
  minItems: 3,
  maxItems: 3,
  items: { type: 'number' as const }
};

export interface MergeViewerInfo {
  primaryBackend: 'in-memory' | 'canvas-2d' | 'playcanvas' | 'loading';
  sourceBackend: 'in-memory' | 'canvas-2d' | 'playcanvas' | 'loading';
  activeWebGLContexts: number;
  overlayTint: boolean;
  sourceOpacity: number;
  upSign: 1 | -1;
}

export interface MergeCommandHooks {
  getViewerInfo?: () => MergeViewerInfo;
  setOverlayStyle?: (style: { tint?: boolean; sourceOpacity?: number }) => MergeViewerInfo;
  frameScene?: (viewport?: 'primary' | 'source' | 'all') => void;
  setUpSign?: (upSign: 1 | -1) => MergeViewerInfo;
}

/**
 * Uniform human + Agent + WebMCP command layer for `/merge` v2,
 * mirroring `splat-flight/studio/commands.mjs`.
 */
export function createMergeCommandRegistry(
  controller: MergeController,
  hooks: MergeCommandHooks = {}
): ToolCommandRegistry {
  const commands: ToolCommand[] = [
    {
      name: 'get_state',
      title: 'Read merge state',
      description: 'Return loaded splats, landmarks, active Sim3/ICP transform, RMSE, and view mode.',
      readOnly: true,
      agent: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: () => controller.getSnapshot()
    },
    {
      name: 'get_viewer_info',
      title: 'Read WebGL viewer status',
      description: 'Return active viewer backends, WebGL context count, overlay tint/opacity, and camera up sign.',
      readOnly: true,
      agent: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: () =>
        hooks.getViewerInfo?.() ?? {
          primaryBackend: 'in-memory',
          sourceBackend: 'in-memory',
          activeWebGLContexts: 0,
          overlayTint: true,
          sourceOpacity: 0.85,
          upSign: 1
        }
    },
    {
      name: 'load_synthetic',
      title: 'Load synthetic overlap pair',
      description: 'Load the deterministic 4-tower synthetic Target & Source PLY pair.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: {
          populateLandmarks: { type: 'boolean', description: 'Pre-fill ground-truth A-D landmarks' },
          shDegree: { type: 'integer', enum: [0, 1, 2, 3], description: 'Synthetic SH degree (default 1)' }
        },
        additionalProperties: false
      },
      run: args =>
        controller.loadSynthetic({
          populateLandmarks: Boolean(args?.populateLandmarks),
          shDegree: (args?.shDegree as ShDegree | undefined) ?? 1
        })
    },
    {
      name: 'load_synthetic_stitch',
      title: 'Load synthetic stitch pair',
      description: 'Load the non-overlapping adjacent-road synthetic stitch PLY pair with seam/direction/plane landmarks.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: {
          populateLandmarks: { type: 'boolean', description: 'Pre-fill ground-truth A-D stitch landmarks' },
          shDegree: { type: 'integer', enum: [0, 1, 2, 3], description: 'Synthetic SH degree (default 1)' }
        },
        additionalProperties: false
      },
      run: args =>
        controller.loadSyntheticStitch({
          populateLandmarks: Boolean(args?.populateLandmarks),
          shDegree: (args?.shDegree as ShDegree | undefined) ?? 1
        })
    },
    {
      name: 'set_view_mode',
      title: 'Switch Pick / Overlay view',
      description: 'Switch between dual-view landmark picking ("pick") and merged preview ("overlay").',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['pick', 'overlay'] } },
        required: ['mode'],
        additionalProperties: false
      },
      run: args => controller.setViewMode(args?.mode as MergeViewMode)
    },
    {
      name: 'set_alignment_mode',
      title: 'Switch Overlap / Stitch mode',
      description: 'Switch between shared-surface "overlap" and adjacent-seam "stitch" alignment modes.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['overlap', 'stitch'] } },
        required: ['mode'],
        additionalProperties: false
      },
      run: args => controller.setAlignmentMode(args?.mode as AlignmentMode)
    },
    {
      name: 'set_overlay_style',
      title: 'Configure overlay tint and opacity',
      description: 'Toggle Cyan/Magenta diagnostic tint and set Source opacity in Overlay preview.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: {
          tint: { type: 'boolean' },
          sourceOpacity: { type: 'number', minimum: 0.1, maximum: 1 }
        },
        additionalProperties: false
      },
      run: args =>
        hooks.setOverlayStyle?.({
          tint: typeof args?.tint === 'boolean' ? args.tint : undefined,
          sourceOpacity: typeof args?.sourceOpacity === 'number' ? args.sourceOpacity : undefined
        }) ?? {
          primaryBackend: 'in-memory',
          sourceBackend: 'in-memory',
          activeWebGLContexts: 0,
          overlayTint: typeof args?.tint === 'boolean' ? args.tint : true,
          sourceOpacity: typeof args?.sourceOpacity === 'number' ? args.sourceOpacity : 0.85,
          upSign: 1
        }
    },
    {
      name: 'frame_scene',
      title: 'Frame viewport camera',
      description: 'Reframe primary, source, or all 3D viewports to fit loaded splats.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: { viewport: { type: 'string', enum: ['primary', 'source', 'all'] } },
        additionalProperties: false
      },
      run: args => {
        const vp = (args?.viewport as 'primary' | 'source' | 'all' | undefined) ?? 'all';
        hooks.frameScene?.(vp);
        return { framed: vp };
      }
    },
    {
      name: 'set_landmark',
      title: 'Set a landmark coordinate',
      description: 'Set the 3D coordinate of a landmark pair on target or source and re-solve Sim3.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          side: { type: 'string', enum: ['target', 'source'] },
          point: VEC3_SCHEMA
        },
        required: ['id', 'side', 'point'],
        additionalProperties: false
      },
      run: args =>
        controller.setLandmark(String(args?.id), args?.side as MergeSide, args?.point as Vec3, false)
    },
    {
      name: 'toggle_landmark',
      title: 'Enable or disable a landmark',
      description: 'Toggle whether a landmark pair participates in the Sim3 solve.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, enabled: { type: 'boolean' } },
        required: ['id', 'enabled'],
        additionalProperties: false
      },
      run: args => controller.toggleLandmark(String(args?.id), Boolean(args?.enabled))
    },
    {
      name: 'add_landmark',
      title: 'Add a landmark pair',
      description: 'Append a new empty landmark pair.',
      agent: true,
      inputSchema: { type: 'object', properties: { label: { type: 'string' } }, additionalProperties: false },
      run: args => controller.addPair(undefined, typeof args?.label === 'string' ? args.label : undefined)
    },
    {
      name: 'remove_landmark',
      title: 'Remove a landmark pair',
      description: 'Delete a landmark pair by ID.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false
      },
      run: args => controller.removePair(String(args?.id))
    },
    {
      name: 'refine_icp',
      title: 'Run trimmed ICP refinement',
      description: 'Refine the coarse Sim3 alignment using trimmed point-to-point ICP on sampled splats.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: {
          maxIterations: { type: 'integer', minimum: 1, maximum: 50 },
          trimFraction: { type: 'number', minimum: 0.25, maximum: 1 }
        },
        additionalProperties: false
      },
      run: args =>
        controller.runIcpRefine({
          maxIterations: typeof args?.maxIterations === 'number' ? args.maxIterations : undefined,
          trimFraction: typeof args?.trimFraction === 'number' ? args.trimFraction : undefined
        })
    },
    {
      name: 'set_active_transform',
      title: 'Choose coarse or ICP-refined transform',
      description: 'Select "coarse" (landmarks only) or "refined" (ICP) as the active export transform.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: { kind: { type: 'string', enum: ['coarse', 'refined'] } },
        required: ['kind'],
        additionalProperties: false
      },
      run: args => controller.setActiveTransformKind(args?.kind as 'coarse' | 'refined')
    },
    {
      name: 'undo',
      title: 'Undo',
      description: 'Undo the last landmark or alignment edit.',
      agent: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: () => controller.undo()
    },
    {
      name: 'redo',
      title: 'Redo',
      description: 'Redo the previously undone edit.',
      agent: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: () => controller.redo()
    },
    {
      name: 'export_session',
      title: 'Export alignment-session.json v2',
      description: 'Return the validated AlignmentSessionV2 JSON object.',
      readOnly: true,
      agent: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: () => controller.exportSession()
    },
    {
      name: 'import_session',
      title: 'Import alignment-session.json',
      description: 'Restore landmarks and transforms from a v2 (or legacy v1) alignment session JSON string.',
      agent: true,
      inputSchema: {
        type: 'object',
        properties: { json: { type: 'string' } },
        required: ['json'],
        additionalProperties: false
      },
      run: args => controller.importSessionJson(String(args?.json ?? ''))
    }
  ];

  return createCommandRegistry('merge', commands);
}
