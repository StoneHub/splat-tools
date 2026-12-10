import type { Vec3 } from '@splat-tools/contracts';

/**
 * Shared PlayCanvas/SuperSplat viewer configuration contract consumed by both
 * `/merge` v2 and `/flight` (migrated from `splat-flight/studio/monitor.mjs`).
 *
 * Kept strictly type-only in `@splat-tools/viewer` so PlayCanvas (~1.9 MB) is
 * NEVER eagerly bundled into `apps/hub` or zero-WebGL tools like `/inspect`.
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
  /** Preferred graphics backend; WebGL is bit-exact default for flight recording. */
  renderer: 'webgl' | 'webgpu';
  /** Coordinate flip converting Y-down 3DGS PLY to Y-up flight world (`[-1, -1, 1]`). */
  flip: Vec3;
  /** Draw only when pose, scene, or viewport size changes (0% idle GPU). */
  idleNoDraw: boolean;
  pixelRatio: PlayCanvasPixelRatioPolicy;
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
