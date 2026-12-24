// The check, off the page's main thread. It holds its own copy of the scene (occupancy and ground; no points),
// builds the distance field once, and then answers:
//   { type: 'check', id, flight, light }  -> { type: 'report', id, report | error, ms }
//   { type: 'tint', id, mode, height, limits } -> { type: 'tint', id, mask }   cells of the ground map the camera cannot be in
// The compile and the check are the engine's own modules, unchanged, so the numbers are the ones `flight check` prints.
import { sceneFromBuffers } from '../src/scene/scene.mjs';
import { compileFlight } from '../src/path/compile.mjs';
import { checkFlight, resolveLimits } from '../src/check/check.mjs';

let scene = null;

export function handle(m) {
  if (m.type === 'scene') {
    const t0 = performance.now();
    scene = sceneFromBuffers(m.meta, { occ: new Float32Array(m.occ), ground: new Float32Array(m.ground) });
    scene.distanceField();
    return { type: 'ready', ms: Math.round(performance.now() - t0) };
  }
  if (m.type === 'check') {
    const t0 = performance.now();
    try {
      const compiled = compileFlight(m.flight, scene);
      // While something is being dragged: collisions and motion on every frame as usual, but the view rays (the
      // costly part) at a third of the usual samples. The full check follows on release.
      const report = m.light
        ? checkFlight(compiled, scene, { viewSamples: Math.max(24, Math.round(compiled.duration * 3)) })
        : checkFlight(compiled, scene);
      return { type: 'report', id: m.id, light: !!m.light, report, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      return { type: 'report', id: m.id, light: !!m.light, error: e.message, ms: Math.round(performance.now() - t0) };
    }
  }
  if (m.type === 'tint') {
    const g = scene.meta.ground, [gx, gz] = g.dims, mask = new Uint8Array(gx * gz);
    const { limits } = resolveLimits(scene, { duration: 10, frames: 300 }, m.limits ?? {});
    const p = [0, 0, 0];
    for (let k = 0; k < gz; k++) for (let i = 0; i < gx; i++) {
      const gy = scene.ground[k * gx + i], known = !Number.isNaN(gy);
      p[0] = g.lo[0] + (i + 0.5) * g.cell; p[2] = g.lo[1] + (k + 0.5) * g.cell;
      p[1] = m.mode === 'aboveGround' ? (known ? gy : scene.groundAt(p[0], p[2])) + m.height : m.height;
      if ((known && p[1] < gy) || scene.clearance(p) < limits.clearanceMin) mask[k * gx + i] = 1;
    }
    return { type: 'tint', id: m.id, mask, clearanceMin: limits.clearanceMin };
  }
  return { type: 'error', error: `unknown request ${m.type}` };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  self.onmessage = e => {
    const r = handle(e.data);
    self.postMessage(r, r.mask ? [r.mask.buffer] : []);
  };
}
