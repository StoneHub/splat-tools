/**
 * Below this many device pixels per CSS pixel, edges are coarse enough that 4x MSAA is worth its cost.
 * At or above it the canvas is already dense, and multisampling every overlapping splat costs far more
 * than it shows.
 */
export const ANTIALIAS_BELOW_PIXEL_RATIO = 1.5;

/**
 * Whether the WebGPU renderer should use 4x MSAA.
 *
 * `?aa=1` and `?aa=0` in the page URL force it on or off. Otherwise it is on only for desktop GPUs
 * drawing at a low pixel ratio. `pixelRatio` is the ratio the renderer will use, after any cap.
 */
export function selectAntialias(search: string, pixelRatio: number, isMobile = false): boolean {
  const override = new URLSearchParams(search).get('aa');
  if (override === '1') return true;
  if (override === '0') return false;
  return !isMobile && pixelRatio < ANTIALIAS_BELOW_PIXEL_RATIO;
}
