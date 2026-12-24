// Pure geometry helpers for the editor: map grid steps, closed polylines, the freehand-to-track simplifier.
// No DOM and no Node imports, so the tests run it as it is.
import { periodicSpline } from '../src/path/spline.mjs';

export const frac = s => s - Math.floor(s);
export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
export const round = (v, d = 3) => { const k = 10 ** d, r = Math.round(v * k) / k; return r === 0 ? 0 : r; };

/** The smallest of 1, 2, 5 x 10^k that is at least minPx apart on screen. -> { step, decimals } */
export function niceStep(pxPerUnit, minPx = 64) {
  for (let e = -6; e <= 9; e++) for (const m of [1, 2, 5]) {
    const step = Number((m * 10 ** e).toPrecision(3));
    if (step * pxPerUnit >= minPx) return { step, decimals: Math.max(0, -e) };
  }
  return { step: 1e9, decimals: 0 };
}

/** Is cyclic position u inside the stretch from..to? `to < from` wraps past 1; 0..1 is everything. */
export function inStretch(u, from, to) {
  if (from === undefined || to === undefined) return false;
  if (from === 0 && to === 1) return true;
  return from <= to ? u >= from && u <= to : u >= from || u <= to;
}

/** Length of the closed polyline through pts ([[x, z], ...]). */
export function closedLength(pts) {
  let l = 0;
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; l += Math.hypot(b[0] - a[0], b[1] - a[1]); }
  return l;
}

/** n points evenly spaced by length along the closed polyline through pts, starting at pts[0]. */
export function resampleClosed(pts, n) {
  const m = pts.length, total = closedLength(pts), out = [];
  if (!(total > 0)) return Array.from({ length: n }, () => [...pts[0]]);
  let seg = 0, before = 0, len = Math.hypot(pts[1 % m][0] - pts[0][0], pts[1 % m][1] - pts[0][1]);
  for (let k = 0; k < n; k++) {
    const want = k * total / n;
    while (seg < m - 1 && before + len < want) { before += len; seg++; const a = pts[seg], b = pts[(seg + 1) % m]; len = Math.hypot(b[0] - a[0], b[1] - a[1]); }
    const a = pts[seg], b = pts[(seg + 1) % m], t = len > 0 ? clamp((want - before) / len, 0, 1) : 0;
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return out;
}

/** Cyclic moving average over a closed polyline of evenly spaced points. `radius` points either side. */
export function smoothClosed(pts, radius, passes = 2) {
  let cur = pts;
  const n = pts.length;
  for (let p = 0; p < passes; p++) {
    cur = cur.map((_, i) => {
      let x = 0, z = 0;
      for (let k = -radius; k <= radius; k++) { const q = cur[((i + k) % n + n) % n]; x += q[0]; z += q[1]; }
      return [x / (2 * radius + 1), z / (2 * radius + 1)];
    });
  }
  return cur;
}

/** The closed curve the compiler draws through track points (same spline, same chord-length spacing). at(t), t in [0, 1). */
export function closedSpline(points) {
  const n = points.length, chord = points.map((p, i) => Math.hypot(points[(i + 1) % n][0] - p[0], points[(i + 1) % n][1] - p[1]));
  const total = chord.reduce((a, b) => a + b, 0) || 1, times = [0];
  for (let i = 0, acc = 0; i < n - 1; i++) { acc += chord[i]; times.push(acc / total); }
  const X = periodicSpline(times, points.map(p => p[0])), Z = periodicSpline(times, points.map(p => p[1]));
  return { times, at: t => [X.at(t), Z.at(t)] };
}

/** Nearest place on a polyline. -> { index, t, dist, point }: on the segment from pts[index] to the next, at fraction t. */
export function nearestOnPolyline(pts, p, closed = true) {
  let best = { index: -1, t: 0, dist: Infinity, point: null };
  const m = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < m; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length], dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2, 0, 1) : 0;
    const q = [a[0] + dx * t, a[1] + dz * t], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best.dist) best = { index: i, t, dist: d, point: q };
  }
  return best;
}

/**
 * A hand-drawn stroke -> the points of a closed track: a modest number, evenly spaced along the loop.
 * The stroke is closed with a straight line, resampled, smoothed to take out hand shake, and then the fewest
 * evenly spaced points are kept whose curve (the compiler's own spline) stays within `tolerance` of what was drawn.
 * @param {number[][]} raw  [[x, z], ...] in map units, in drawing order
 * @param {{ tolerance?: number, min?: number, max?: number, decimals?: number }} [o]  tolerance in map units
 *        (default 1.5 % of the loop's length)
 * @returns {number[][] | null}  null when the stroke is too small to be a loop
 */
export function freehandToTrack(raw, { tolerance = null, min = 6, max = 24, decimals = 3 } = {}) {
  const pts = [];
  for (const p of raw) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const last = pts[pts.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-9) pts.push([p[0], p[1]]);
  }
  if (pts.length < 3) return null;
  const total = closedLength(pts);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); }
  if (!(total > 0) || Math.min(x1 - x0, z1 - z0) < 0.02 * total) return null;      // a line back and forth, not a loop

  const D = 256, dense = smoothClosed(resampleClosed(pts, D), 5, 2), tol = tolerance ?? 0.015 * total;
  const deviation = track => {
    const sp = closedSpline(track), curve = Array.from({ length: D }, (_, i) => sp.at(i / D));
    let worst = 0;
    for (const p of dense) { const d = nearestOnPolyline(curve, p).dist; if (d > worst) worst = d; }
    return worst;
  };
  let track = null;
  for (let n = min; n <= max; n++) {
    track = resampleClosed(dense, n);
    if (deviation(track) <= tol) break;
  }
  const out = track.map(p => [round(p[0], decimals), round(p[1], decimals)]);
  // smaller than the rounding can hold: points that fall on each other are not a loop
  if (out.some((p, i) => { const q = out[(i + 1) % out.length]; return p[0] === q[0] && p[1] === q[1]; })) return null;
  return out;
}

/** Position of each track point along the compiled path, as a fraction of its length. `samples` are path points at s = i / n. */
export function pointFractions(points, samples) {
  const n = samples.length, out = [];
  let from = 0;
  for (let i = 0; i < points.length; i++) {
    // points come in order along the path, so search forward from the last match (a path may cross itself)
    const span = i === 0 ? n : Math.ceil(n * 0.6);
    let best = from, bd = Infinity;
    for (let k = 0; k < span; k++) {
      const j = (from + k) % n, d = Math.hypot(samples[j][0] - points[i][0], samples[j][1] - points[i][1]);
      if (d < bd) { bd = d; best = j; }
    }
    if (i === 0) best = 0;                                 // the path starts at the first point by construction
    out.push(best / n);
    from = best;
  }
  return out;
}
