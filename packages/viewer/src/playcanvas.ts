import type { Vec3 } from '@splat-tools/contracts';
import type { SplatViewerAdapter } from './adapter';

/**
 * Shared PlayCanvas/SuperSplat viewer configuration contract consumed by both
 * `/merge` v2 and `/flight` (migrated from `splat-flight/studio/monitor.mjs`).
 *
 * PlayCanvas (~1.9 MB) is loaded ONLY via dynamic `import('./playcanvasViewer')`
 * inside `createPlayCanvasSplatViewer`, so it is NEVER eagerly bundled into
 * `apps/hub`, Node tests, or zero-WebGL tools like `/inspect`.
 */
export interface PlayCanvasPixelRatioPolicy {
  /** Pixel ratio cap while camera is moving (default 1.5). */
  moving: number;
  /** Pixel ratio cap while camera is stationary (default 2.0). */
  still: number;
  /** Max rendered pixels during camera motion (default 1,750,000). */
  movingPixels: number;
}

export interface PlayCanvasAdapterConfig {
  /** Preferred graphics backend; WebGL is bit-exact default for merge & flight. */
  renderer: 'webgl' | 'webgpu';
  /** Coordinate flip converting Y-down 3DGS PLY to Y-up flight world (`[-1, -1, 1]`). */
  flip: Vec3;
  /** Draw only when pose, scene, or viewport size changes (0% idle GPU). */
  idleNoDraw: boolean;
  pixelRatio: PlayCanvasPixelRatioPolicy;
}

export interface PlayCanvasViewerOptions {
  config?: Partial<PlayCanvasAdapterConfig>;
  /** Optional transparent 2D HUD canvas stacked over the WebGL canvas for crisp pin badges. */
  overlayCanvas?: HTMLCanvasElement | null;
}

export const DEFAULT_PLAYCANVAS_CONFIG: PlayCanvasAdapterConfig = {
  renderer: 'webgl',
  flip: [-1, -1, 1],
  idleNoDraw: true,
  pixelRatio: {
    moving: 1.5,
    still: 2.0,
    movingPixels: 1_750_000
  }
};

/**
 * Checks whether the current browser environment can create a WebGL2 context.
 * Uses a probe canvas that is immediately released via WEBGL_lose_context so
 * the caller's target canvas remains pristine for PlayCanvas.
 */
export function supportsWebGL2(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * Lazily loads PlayCanvas (`vendor-playcanvas` chunk) and creates a WebGL2
 * Gaussian Splat viewer bound to `canvas`.
 */
export async function createPlayCanvasSplatViewer(
  canvas: HTMLCanvasElement,
  options?: PlayCanvasViewerOptions
): Promise<SplatViewerAdapter> {
  const { PlayCanvasSplatViewer } = await import('./playcanvasViewer');
  return new PlayCanvasSplatViewer(canvas, options);
}
