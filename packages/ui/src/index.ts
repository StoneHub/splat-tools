import './chrome.css';

/**
 * Horizontal pixels of a full-bleed `.ui-view` that the floating `.ui-rail` covers.
 * Returns 0 when the rail is stacked under the view (phones) or absent.
 *
 * Cameras shift their principal point by half of this so "framed" content is centred in the
 * visible area rather than under the rail, e.g. `camera.setViewOffset(w, h, inset / 2, 0, w, h)`.
 */
export function railInset(stage: Element | null): number {
  const rail = stage?.querySelector?.<HTMLElement>('.ui-rail');
  if (!rail || typeof getComputedStyle !== 'function') return 0;
  if (getComputedStyle(rail).position !== 'absolute') return 0;
  const stageRight = stage!.getBoundingClientRect().right;
  return Math.max(0, Math.round(stageRight - rail.getBoundingClientRect().left));
}
