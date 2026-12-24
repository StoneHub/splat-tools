// Hand-flown camera recording -> flight file, and a few placed views -> flight file. Pure ES module (no Node
// imports): the studio page runs it too. The signatures, the options and the stats are fixed in docs/contracts.md.
//
//   fitFlight(samples, scene, options?) -> { flight, stats }          a recording of the camera being flown
//   flightFromShots(shots, scene, options?) -> { flight, stats }      three or more views, visited in order (at the end of this file)
//
// What happens to a recording, in order:
//   1. read      drop unusable samples; the look direction becomes a heading (unwrapped) and a pitch
//   2. steady    a short smoothing in time (local line fit, so the two ends are not pulled inward) takes the
//                per-sample jitter off, which is what makes distance along the path measurable at all
//   3. gate      keep a sample only once the camera has moved a small step on the map from the last kept one:
//                standing still (a pause, dead time at either end) adds nothing, slow creeping still counts
//   4. close     the end runs alongside an earlier stretch going the same way (it flew on past its start) -> the
//                two passes are cross-faded over the overlap and the rest of the overlap is cut, so nothing is
//                flown twice; otherwise the end is joined to the start with a smooth stretch (a Hermite curve that
//                leaves and arrives along the direction of travel, and carries a bend on as an arc). Either way
//                stats.closeGap is how far apart the two ends of the used part were
//   5. smooth    along the loop, by distance: a flat-topped kernel (2 G(sigma) - G(sigma sqrt 2)) irons out
//                wobble shorter than about 4 sigma and leaves broad shapes where they were, so a circle does not
//                shrink. sigma is 0.04 x options.smooth of the loop for the track and the look heading (the same, so
//                the view keeps its angle to the travel through a bend), 1.5 times that for height and pitch
//   6. track     points are put on the smoothed loop where the spline through them (the same one compileFlight
//                builds) is furthest from it, until it is within tolerance or options.maxPoints is reached; then
//                any point the fit does not need is taken out again
//   7. corridor  if the fitted track strays from what was flown by more than 0.02 x smooth of the loop, or comes
//                closer to a surface than the check allows where the recording did not, steps 5 and 6 run again
//                with half the smoothing (up to three times)
//   8. height    absolute: a number when the flown height stays within tolerance, else a profile with few handles
//   9. look      the simplest that reproduces the view: "ahead" with no pan when it follows the travel; one fixed
//                "subject" when one point was watched all the way round; else "ahead" with pan and pitch measured
//                against the fitted track; "keys" only when the view makes a whole turn relative to the travel
//                without staying on one point. See chooseLook, also for how lead is picked. stats.look names it
//
// Tolerances (smooth = options.smooth, 0.5 by default): track and height 0.0015 x (0.4 + 1.2 smooth) of the loop
// length, pan and pitch 0.5 + smooth degrees; none is ever tighter than three times the jitter left after smoothing.
//
// Duration, unless options.duration gives it: the time the camera was moving on the used part of the recording
// (stats.flownSeconds), stretched over any stretch added to close the loop so that stretch is flown at the same
// speed, rounded to 0.5 s and held to 4..120 s. The fit does not lengthen a flight to pass the turn and accel
// checks: when it would fail them, stats.notes says so and gives the duration that would pass.
import { compileFlight, validateFlight, flightErrorMessage } from './compile.mjs';
import { periodicSpline } from './spline.mjs';
import { resolveLimits } from '../check/check.mjs';

const TAU = Math.PI * 2, DEG = 180 / Math.PI;
const M = 512, WIN = 100;                             // samples round the loop that everything is measured on; how far either side a match is looked for
const LEADS = [0.01, 0.015, 0.02, 0.03, 0.04, 0.06, 0.08, 0.1, 0.15, 0.2, 0.3];
const PAN_NONE = 5;                                   // degrees: a view that keeps this close to the travel "just follows" it

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const mod = (i, n) => ((i % n) + n) % n;
const ease = t => { t = clamp(t, 0, 1); return t * t * t * (t * (6 * t - 15) + 10); };
const turnsOf = a => Math.round(a / TAU) * TAU;       // the whole turns in an angle (radians)
const isVec3 = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const say = v => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
const median = list => { const a = Float64Array.from(list).sort(), n = a.length; return n ? (n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2) : 0; };
const maxOf = a => { let m = -Infinity; for (const v of a) if (v > m) m = v; return m; };
const minOf = a => { let m = Infinity; for (const v of a) if (v < m) m = v; return m; };
/** Value i of a channel that repeats every n samples and rises by `jump` each time round (0 for most). */
const per = (a, i, jump = 0) => { const n = a.length, k = Math.floor(i / n); return a[i - k * n] + jump * k; };
const perAt = (a, pos, jump = 0) => { const i = Math.floor(pos), f = pos - i; return f ? lerp(per(a, i, jump), per(a, i + 1, jump), f) : per(a, i, jump); };

const STILL = 'The camera never left one spot in this recording, so there is no loop to fit.';

// ---------------------------------------------------------------- 1, 2: read and steady

function readSamples(samples) {
  if (!Array.isArray(samples) && Array.isArray(samples?.samples)) samples = samples.samples;
  if (!Array.isArray(samples)) throw new Error('The recording must be a list of camera samples, each { t, p, d }.');
  const t = [], x = [], y = [], z = [], h = [], e = [];
  let last = -Infinity, ph = 0, pe = 0, looks = 0;
  for (const s of samples) {
    if (!s || !Number.isFinite(s.t) || !(s.t > last) || !isVec3(s.p)) continue;
    if (isVec3(s.d)) {
      const hd = Math.hypot(s.d[0], s.d[2]), l = Math.hypot(hd, s.d[1]);
      if (l > 1e-9) {
        pe = Math.atan2(s.d[1], hd);
        if (hd > 1e-6 * l) { const a = Math.atan2(s.d[2], s.d[0]); ph = looks ? a + turnsOf(ph - a) : a; looks++; }
      }
    }
    last = s.t; t.push(s.t); x.push(s.p[0]); y.push(s.p[1]); z.push(s.p[2]); h.push(ph); e.push(pe);
  }
  if (t.length < 10) throw new Error(`The recording has only ${t.length} usable camera sample${t.length === 1 ? '' : 's'}, too few to make a loop; record a whole lap first.`);
  return { n: t.length, given: samples.length, t, x, y, z, h, e, hasLook: looks > 0 };
}

/**
 * Each channel smoothed in time with a Gaussian of `sigma` seconds, by a local line fit (no pull at the two ends,
 * any sample rate). Also the jitter it took off: a robust standard deviation of position and of look heading.
 */
function steady(raw, sigma) {
  const { n, t } = raw, names = ['x', 'y', 'z', 'h', 'e'], out = Object.fromEntries(names.map(k => [k, new Float64Array(n)]));
  const R = 3 * sigma, g = -0.5 / (sigma * sigma), w = new Float64Array(n);
  let lo = 0, hi = 0;
  for (let i = 0; i < n; i++) {
    while (t[lo] < t[i] - R) lo++;
    if (hi < i) hi = i;
    while (hi < n - 1 && t[hi + 1] <= t[i] + R) hi++;
    let s0 = 0, s1 = 0, s2 = 0;
    for (let k = lo; k <= hi; k++) { const dt = t[k] - t[i]; w[k] = Math.exp(g * dt * dt); s0 += w[k]; s1 += w[k] * dt; s2 += w[k] * dt * dt; }
    const det = s0 * s2 - s1 * s1, line = det > 1e-9 * s0 * s0 * sigma * sigma;
    for (const name of names) {
      const v = raw[name];
      let y0 = 0, y1 = 0;
      for (let k = lo; k <= hi; k++) { y0 += w[k] * v[k]; y1 += w[k] * (t[k] - t[i]) * v[k]; }
      out[name][i] = line ? (s2 * y0 - s1 * y1) / det : y0 / s0;
    }
  }
  const off = [], offLook = [];
  for (let i = 0; i < n; i++) { off.push(Math.abs(raw.x[i] - out.x[i]), Math.abs(raw.y[i] - out.y[i]), Math.abs(raw.z[i] - out.z[i])); offLook.push(Math.abs(raw.h[i] - out.h[i])); }
  const dts = []; for (let i = 1; i < n; i++) dts.push(t[i] - t[i - 1]);
  return { ...out, t, n, noise: 1.4826 * median(off), lookNoise: 1.4826 * median(offLook) * DEG, dt: median(dts), sigma };
}

// ---------------------------------------------------------------- 3: gate

/** The samples at which the camera has moved at least `delta` on the map since the last one kept. */
function gate(pre, delta) {
  const keep = [0];
  let lx = pre.x[0], lz = pre.z[0];
  for (let i = 1; i < pre.n; i++) if (Math.hypot(pre.x[i] - lx, pre.z[i] - lz) >= delta) { keep.push(i); lx = pre.x[i]; lz = pre.z[i]; }
  const n = keep.length, pick = a => Float64Array.from(keep, i => a[i]);
  const Q = { n, idx: keep, x: pick(pre.x), y: pick(pre.y), z: pick(pre.z), h: pick(pre.h), e: pick(pre.e), t: pick(pre.t), s: new Float64Array(n), tm: new Float64Array(n), count: new Float64Array(n), tx: new Float64Array(n), tz: new Float64Array(n) };
  for (let i = 1; i < n; i++) Q.s[i] = Q.s[i - 1] + Math.hypot(Q.x[i] - Q.x[i - 1], Q.z[i] - Q.z[i - 1]);
  // Flown time: a step slower than a fifth of the usual speed holds a pause, and counts as the time the usual speed would take.
  const speeds = []; for (let i = 1; i < n; i++) speeds.push((Q.s[i] - Q.s[i - 1]) / (Q.t[i] - Q.t[i - 1]));
  const usual = median(speeds);
  Q.paused = 0;
  for (let i = 1; i < n; i++) {
    const dt = Q.t[i] - Q.t[i - 1], ds = Q.s[i] - Q.s[i - 1], moving = usual > 0 && ds < 0.2 * usual * dt ? ds / usual : dt;
    Q.tm[i] = Q.tm[i - 1] + moving; Q.paused += dt - moving;
    Q.count[i] = Q.count[i - 1] + (keep[i] - keep[i - 1]) * moving / dt;        // recording samples that were moving, up to here
  }
  Q.paused += pre.t[pre.n - 1] - Q.t[n - 1];           // standing still after the last step
  for (let i = 0; i < n; i++) {                        // direction of travel, over a few steps either side
    const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3), dx = Q.x[b] - Q.x[a], dz = Q.z[b] - Q.z[a], l = Math.hypot(dx, dz) || 1;
    Q.tx[i] = dx / l; Q.tz[i] = dz / l;
  }
  return Q;
}

// ---------------------------------------------------------------- 4: close

/** The nearest point of segment a -> b to (x, z), as a fraction 0..1 along it. */
const along = (ax, az, bx, bz, x, z) => { const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz; return l2 > 0 ? clamp(((x - ax) * dx + (z - az) * dz) / l2, 0, 1) : 0; };

/**
 * Turn the gated path into one closed lap: a list of points { x, y, z, h, e, made } (made = 1 on a stretch the
 * fit invented), with what was cut and what was added.
 */
function closeLoop(Q, D, scale, delta) {
  const n = Q.n, S = Q.s[n - 1], notes = [];
  const near = Math.max(3 * delta, Math.min(0.12 * D, Math.max(0.05 * D, 0.03 * scale)));   // "the same place", for two passes
  const minSep = 8 * near;                                                               // ... at least this far apart along the path
  const point = i => ({ x: Q.x[i], y: Q.y[i], z: Q.z[i], h: Q.h[i], e: Q.e[i], made: 0 });
  const d3 = (i, j) => Math.hypot(Q.x[i] - Q.x[j], Q.y[i] - Q.y[j], Q.z[i] - Q.z[j]);

  // The most recent earlier pass that point j runs alongside (same way, within `near`), or -1.
  const matchOf = j => {
    let i = j;
    while (i >= 0 && Q.s[j] - Q.s[i] < minSep) i--;
    let best = -1, bd = near * near, inside = false;
    for (; i >= 0; i--) {
      const dx = Q.x[i] - Q.x[j], dz = Q.z[i] - Q.z[j], dy = 0.5 * (Q.y[i] - Q.y[j]), d2 = dx * dx + dz * dz + dy * dy;
      const close = d2 < near * near && Q.tx[i] * Q.tx[j] + Q.tz[i] * Q.tz[j] >= 0.5;
      if (close) { inside = true; if (d2 < bd) { bd = d2; best = i; } } else if (inside) break;
    }
    // Nearest to the very first point but still behind it: the camera is coming up to where the recording began and
    // is not alongside any of it yet. (That is a gap to close, not an overlap to blend.)
    if (best === 0 && (Q.x[j] - Q.x[0]) * Q.tx[0] + (Q.z[j] - Q.z[0]) * Q.tz[0] < 0) return -1;
    return best;
  };
  const match = new Map(), m = j => { if (!match.has(j)) match.set(j, matchOf(j)); return match.get(j); };

  let j1 = -1;
  for (let j = n - 1; j >= 0 && Q.s[j] >= Math.max(minSep, 0.65 * S); j--) if (m(j) >= 0) { j1 = j; break; }

  if (j1 >= 0) {
    // ---- the end overlaps an earlier stretch: cross-fade the two passes over the overlap, cut the rest
    const a = m(j1), lap = Q.s[j1] - Q.s[a];
    let j0 = j1;
    while (j0 > a + 1 && m(j0 - 1) >= 0 && m(j0 - 1) <= m(j0) && Q.s[m(j0)] - Q.s[m(j0 - 1)] <= 4 * (Q.s[j0] - Q.s[j0 - 1]) + 3 * delta) j0--;
    const overlap = Q.s[j1] - Q.s[j0], stem = Q.s[m(j0)], tail = S - Q.s[j1];
    while (j0 < j1 && Q.s[j1] - Q.s[j0] > 0.25 * lap) j0++;                        // fade over a quarter lap at most
    const seq = [];
    for (let j = j0; j <= j1; j++) {
      const i = m(j), i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
      // the nearest point of the earlier pass, on the two segments either side of the match
      const fa = along(Q.x[i0], Q.z[i0], Q.x[i], Q.z[i], Q.x[j], Q.z[j]), fb = along(Q.x[i], Q.z[i], Q.x[i1], Q.z[i1], Q.x[j], Q.z[j]);
      const da = Math.hypot(lerp(Q.x[i0], Q.x[i], fa) - Q.x[j], lerp(Q.z[i0], Q.z[i], fa) - Q.z[j]), db = Math.hypot(lerp(Q.x[i], Q.x[i1], fb) - Q.x[j], lerp(Q.z[i], Q.z[i1], fb) - Q.z[j]);
      const [p, q, f] = da < db ? [i0, i, fa] : [i, i1, fb], u = j1 > j0 ? (Q.s[j] - Q.s[j0]) / (Q.s[j1] - Q.s[j0]) : 1, w = ease(u);
      const h1 = lerp(Q.h[p], Q.h[q], f), x1 = lerp(Q.x[p], Q.x[q], f), z1 = lerp(Q.z[p], Q.z[q], f);
      // Sliding across from one pass to the other turns the path a little; the view turns with it, so it keeps its angle to the travel.
      const across = (x1 - Q.x[j]) * -Q.tz[j] + (z1 - Q.z[j]) * Q.tx[j], slide = j1 > j0 ? Math.atan(30 * u * u * (1 - u) * (1 - u) / (Q.s[j1] - Q.s[j0]) * across) : 0;
      seq.push({ x: lerp(Q.x[j], x1, w), y: lerp(Q.y[j], lerp(Q.y[p], Q.y[q], f), w), z: lerp(Q.z[j], z1, w),
        h: lerp(Q.h[j], h1 + turnsOf(Q.h[j] - h1), w) + slide, e: lerp(Q.e[j], lerp(Q.e[p], Q.e[q], f), w), made: 0 });
    }
    for (let i = a + 1; i < j0; i++) seq.push(point(i));
    const laps = overlap > 0.9 * lap;
    if (laps) notes.push('The recording goes round more than once; the last lap was used.');
    else if (overlap > 3 * near) notes.push(`Cut ${say(overlap)} of overlap where the recording flew on past its start.`);
    if (stem > 3 * near && !laps) notes.push(`Left out the first ${say(stem)} of the recording, flown before the loop began.`);
    if (tail > 3 * near) notes.push(`Left out the last ${say(tail)} of the recording, flown after the loop had closed.`);
    return { seq, notes, closeGap: d3(j1, a), flown: Q.tm[j1] - Q.tm[a], usedLength: lap, addedLength: 0, used: Math.round(Q.count[j1] - Q.count[a]) + 1 };
  }

  // ---- the end is short of the start: join them with a smooth stretch
  const end = n - 1;
  let a = 0, best = d3(end, 0);
  for (let i = 1; i < n && Q.s[i] <= 0.3 * S; i++) if (d3(end, i) < best) { best = d3(end, i); a = i; }
  if (a > 0 && best >= 0.5 * d3(end, 0)) a = 0;         // the start itself, unless a later point is much the nearer (a run-in before the loop)
  const gap = Math.hypot(Q.x[a] - Q.x[end], Q.z[a] - Q.z[end]), used = S - Q.s[a];
  if (used < 1.3 * gap) throw new Error(`The recording ends ${say(gap)} from where it began after only ${say(used)} of flying, which is too little of a loop to close; fly most of the way round before stopping.`);
  const seq = [];
  for (let i = a; i <= end; i++) seq.push(point(i));
  let added = 0;
  if (gap > delta) {
    // The direction of travel at each end, from two chords one after the other, so the bend of the path is carried
    // out to the end itself (one chord alone points the way the path went half a chord earlier).
    const span = Math.max(6 * delta, 0.04 * used);
    const heading = (i, step) => {
      let j = i, k;
      while (j + step >= a && j + step <= end && Math.abs(Q.s[j] - Q.s[i]) < span) j += step;
      for (k = j; k + step >= a && k + step <= end && Math.abs(Q.s[k] - Q.s[j]) < span;) k += step;
      const a1 = Math.atan2(step * (Q.z[j] - Q.z[i]), step * (Q.x[j] - Q.x[i]));
      if (Math.abs(Q.s[k] - Q.s[j]) < 0.5 * span) return a1;
      const a2 = Math.atan2(step * (Q.z[k] - Q.z[j]), step * (Q.x[k] - Q.x[j]));
      return a1 + 0.5 * (a1 - a2 - turnsOf(a1 - a2));
    };
    const h1 = heading(end, -1), h0 = heading(a, 1), T1 = [Math.cos(h1), Math.sin(h1)], T0 = [Math.cos(h0), Math.sin(h0)];
    // Tangent length that makes a circular arc when the two ends are placed like one: 2 tan(theta / 4) / sin(theta / 2) chords.
    const theta = Math.acos(clamp(T1[0] * T0[0] + T1[1] * T0[1], -1, 1)), len = gap * (theta < 1e-3 ? 1 : Math.min(2.2, 2 * Math.tan(theta / 4) / Math.sin(theta / 2)));
    const at = u => {
      const u2 = u * u, u3 = u2 * u, h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = 3 * u2 - 2 * u3, h11 = u3 - u2;
      const g00 = 6 * u2 - 6 * u, g10 = 3 * u2 - 4 * u + 1, g01 = 6 * u - 6 * u2, g11 = 3 * u2 - 2 * u;
      return [h00 * Q.x[end] + h10 * len * T1[0] + h01 * Q.x[a] + h11 * len * T0[0], h00 * Q.z[end] + h10 * len * T1[1] + h01 * Q.z[a] + h11 * len * T0[1],
        g00 * Q.x[end] + g10 * len * T1[0] + g01 * Q.x[a] + g11 * len * T0[0], g00 * Q.z[end] + g10 * len * T1[1] + g01 * Q.z[a] + g11 * len * T0[1]];
    };
    for (let k = 0, p = at(0); k < 64; k++) { const q = at((k + 1) / 64); added += Math.hypot(q[0] - p[0], q[1] - p[1]); p = q; }
    // Across the join the view keeps its angle to the travel (an orbit keeps facing in, a forward look keeps facing forward).
    const pan1 = Q.h[end] - h1, pan0 = Q.h[a] - h0, dPan = pan0 - pan1 - turnsOf(pan0 - pan1);
    const steps = Math.max(2, Math.ceil(added / delta));
    for (let k = 1; k < steps; k++) {
      const u = k / steps, [x, z, dx, dz] = at(u), w = ease(u);
      seq.push({ x, z, y: lerp(Q.y[end], Q.y[a], w), h: Math.atan2(dz, dx) + pan1 + dPan * w, e: lerp(Q.e[end], Q.e[a], w), made: 1 });
    }
    for (const q of seq) if (q.made) q.h += turnsOf(Q.h[end] - q.h);              // nearest to where the look was; the next step unwraps properly
    if (added >= 0.005 * (used + added)) notes.push(`The recording stopped ${say(d3(end, a))} short of its start; the loop is closed with a stretch that was not flown (${Math.round(100 * added / (used + added))} % of it).`);
  }
  if (Q.s[a] > 3 * near) notes.push(`Left out the first ${say(Q.s[a])} of the recording, flown before the loop began.`);
  return { seq, notes, closeGap: d3(end, a), flown: Q.tm[end] - Q.tm[a], usedLength: used, addedLength: added, used: Math.round(Q.count[end] - Q.count[a]) + 1 };
}

/** The closed list of points -> M samples evenly spaced by distance on the map. H is unwrapped; it rises by `jump` per lap. */
function resample(seq) {
  const pts = seq.filter((p, i) => i === 0 || Math.hypot(p.x - seq[i - 1].x, p.z - seq[i - 1].z) > 0), n = pts.length;
  for (let i = 1; i < n; i++) pts[i].h += turnsOf(pts[i - 1].h - pts[i].h);
  const jump = turnsOf(pts[n - 1].h - pts[0].h), cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) { const q = pts[(i + 1) % n]; cum[i + 1] = cum[i] + Math.hypot(q.x - pts[i].x, q.z - pts[i].z); }
  const out = { X: new Float64Array(M), Y: new Float64Array(M), Z: new Float64Array(M), H: new Float64Array(M), E: new Float64Array(M), made: new Float64Array(M), jump, length: cum[n] };
  for (let k = 0, i = 0; k < M; k++) {
    const want = k * cum[n] / M;
    while (i < n - 1 && cum[i + 1] <= want) i++;
    const p = pts[i], q = pts[(i + 1) % n], f = cum[i + 1] > cum[i] ? (want - cum[i]) / (cum[i + 1] - cum[i]) : 0, qh = i + 1 < n ? q.h : q.h + jump;
    out.X[k] = lerp(p.x, q.x, f); out.Y[k] = lerp(p.y, q.y, f); out.Z[k] = lerp(p.z, q.z, f); out.H[k] = lerp(p.h, qh, f); out.E[k] = lerp(p.e, q.e, f); out.made[k] = lerp(p.made, q.made, f);
  }
  return out;
}

// ---------------------------------------------------------------- 5: smooth along the loop

/** A periodic channel smoothed with 2 G(sigma) - G(sigma sqrt 2), sigma in samples: flat for long shapes, so nothing shrinks. */
function smoothRound(a, sigma, jump = 0) {
  const n = a.length;
  if (!(sigma > 0.3)) return Float64Array.from(a);
  const R = Math.min(n >> 1, Math.ceil(5 * sigma)), k = new Float64Array(2 * R + 1);
  let sum = 0;
  for (let i = -R; i <= R; i++) sum += k[i + R] = 2 * Math.exp(-0.5 * (i / sigma) ** 2) - Math.SQRT1_2 * Math.exp(-0.25 * (i / sigma) ** 2);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let j = -R; j <= R; j++) v += k[j + R] * (per(a, i + j, jump) - jump * (i + j) / n);     // the steady rise is taken off, then put back
    out[i] = v / sum + jump * i / n;
  }
  return out;
}

/** The loop smoothed (sigma as a fraction of its length) and spaced evenly by distance again. */
function smoothLoop(U, sigma) {
  const s = sigma * M, X = smoothRound(U.X, s), Z = smoothRound(U.Z, s), Y = smoothRound(U.Y, 1.5 * s), H = smoothRound(U.H, s, U.jump), E = smoothRound(U.E, 1.5 * s);
  const cum = new Float64Array(M + 1);
  for (let i = 0; i < M; i++) cum[i + 1] = cum[i] + Math.hypot(X[(i + 1) % M] - X[i], Z[(i + 1) % M] - Z[i]);
  const R = { X: new Float64Array(M), Y: new Float64Array(M), Z: new Float64Array(M), H: new Float64Array(M), E: new Float64Array(M), made: new Float64Array(M), jump: U.jump, length: cum[M] };
  for (let k = 0, i = 0; k < M; k++) {
    const want = k * cum[M] / M;
    while (i < M - 1 && cum[i + 1] <= want) i++;
    const pos = i + (cum[i + 1] > cum[i] ? (want - cum[i]) / (cum[i + 1] - cum[i]) : 0);
    R.X[k] = perAt(X, pos); R.Y[k] = perAt(Y, pos); R.Z[k] = perAt(Z, pos); R.H[k] = perAt(H, pos, U.jump); R.E[k] = perAt(E, pos); R.made[k] = perAt(U.made, pos);
  }
  return R;
}

// ---------------------------------------------------------------- 6: track points

/** Nearest point of the closed polyline (px, pz) to (x, z) among segments lo..hi - 1 (cyclic). -> [distance, position] */
function nearestOn(px, pz, x, z, lo, hi) {
  const n = px.length;
  let bd = Infinity, bp = lo;
  for (let i = lo; i < hi; i++) {
    const a = mod(i, n), b = mod(i + 1, n), f = along(px[a], pz[a], px[b], pz[b], x, z), ex = lerp(px[a], px[b], f) - x, ez = lerp(pz[a], pz[b], f) - z, d = ex * ex + ez * ez;
    if (d < bd) { bd = d; bp = i + f; }
  }
  return [Math.sqrt(bd), bp];
}

/** The track compileFlight makes of these points, sampled at k evenly spaced s. */
function trackOf(points, k) {
  const c = compileFlight({ version: 1, duration: 10, track: { points, closed: true }, height: { mode: 'absolute', value: 0 }, look: { mode: 'subject', target: [0, 1, 0] } }, null);
  const X = new Float64Array(k), Z = new Float64Array(k);
  for (let i = 0; i < k; i++) { const p = c.poseAtS(i / k).p; X[i] = p[0]; Z[i] = p[2]; }
  return { X, Z, length: c.length };
}

/**
 * Indices into the smoothed loop R at which to put track points: start with four, add one where the spline is
 * furthest from the loop until it is within `tol` (or `maxPoints`), then take out any it does not need.
 */
function fitTrack(R, tol, maxPoints, round) {
  const K = 256, half = M / 2, minGap = Math.max(2, Math.floor(M / (3 * maxPoints)));
  const pointsOf = idx => idx.map(i => [round(R.X[i]), round(R.Z[i])]);
  const errors = idx => {                                // distance from every other loop sample to the fitted track
    const T = trackOf(pointsOf(idx), K), err = new Float64Array(half);
    let worst = 0;
    for (let k = 0; k < half; k++) {
      const g = Math.round(2 * k * K / M);
      err[k] = nearestOn(T.X, T.Z, R.X[2 * k], R.Z[2 * k], g - K / 4, g + K / 4)[0];
      if (err[k] > worst) worst = err[k];
    }
    return { err, worst };
  };
  const distinct = idx => { const p = pointsOf(idx); return p.every((q, i) => { const r = p[(i + 1) % p.length]; return q[0] !== r[0] || q[1] !== r[1]; }); };
  let idx = [0, M / 4, M / 2, 3 * M / 4], e = errors(idx);
  while (e.worst > tol && idx.length < maxPoints) {
    let at = -1, top = 0;
    for (let k = 0; k < half; k++) {
      if (e.err[k] <= top) continue;
      const i = 2 * k;
      if (idx.every(j => Math.min(mod(i - j, M), mod(j - i, M)) >= minGap)) { top = e.err[k]; at = i; }
    }
    if (at < 0) break;
    const next = [...idx, at].sort((a, b) => a - b);
    if (!distinct(next)) break;
    idx = next; e = errors(idx);
  }
  for (let k = idx.length - 1; k >= 1 && idx.length > 4; k--) {                  // point 0 stays: it is where the recording began
    const fewer = idx.filter((_, i) => i !== k);
    if (!distinct(fewer)) continue;
    const f = errors(fewer);
    if (f.worst <= tol) { idx = fewer; e = f; }
  }
  return { idx, points: pointsOf(idx), worst: e.worst };
}

// ---------------------------------------------------------------- 8, 9: profiles

/**
 * A number, or the fewest [s, value] handles whose periodic spline stays within `tol` of the values (which are
 * evenly spaced in s). Handles go where the curve is furthest off; their values are then a least-squares fit,
 * held to -lim..lim (what the flight file allows for this field).
 */
function fitProfile(values, tol, maxHandles, round, depth = 0, lim = Infinity) {
  const n = values.length, lo = minOf(values), hi = maxOf(values);
  if (hi - lo <= 3 * tol) return { value: round((lo + hi) / 2), handles: 1, worst: (hi - lo) / 2 };   // one number is worth half a tolerance more
  const sOf = i => Math.round(i / n * 1e4) / 1e4;
  const evalAt = (idx, vals) => {
    const f = periodicSpline(idx.map(sOf), vals).at, err = new Float64Array(n);
    let worst = 0;
    for (let i = 0; i < n; i++) { err[i] = Math.abs(f(i / n) - values[i]); if (err[i] > worst) worst = err[i]; }
    return { worst, err };
  };
  // Least squares for the handle values with the handle positions held: the spline is linear in its values.
  const solve = idx => {
    const m = idx.length, times = idx.map(sOf), basis = idx.map((_, k) => periodicSpline(times, idx.map((__, j) => (j === k ? 1 : 0))).at);
    const A = Array.from({ length: m }, () => new Float64Array(m + 1)), row = new Float64Array(m);
    for (let i = 0; i < n; i += 2) {
      for (let k = 0; k < m; k++) row[k] = basis[k](i / n);
      for (let k = 0; k < m; k++) { for (let j = 0; j < m; j++) A[k][j] += row[k] * row[j]; A[k][m] += row[k] * values[i]; }
    }
    for (let c = 0; c < m; c++) {
      let piv = c; for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
      [A[c], A[piv]] = [A[piv], A[c]];
      if (Math.abs(A[c][c]) < 1e-12) return null;
      for (let r = 0; r < m; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k <= m; k++) A[r][k] -= f * A[c][k]; }
    }
    return A.map((r, k) => r[m] / r[k]);
  };
  const best = idx => {                                   // the better of "through the values" and least squares, rounded as it will be written
    const through = idx.map(i => round(values[i])), a = evalAt(idx, through), ls = solve(idx)?.map(v => clamp(round(v), -lim, lim)), b = ls ? evalAt(idx, ls) : null;
    return b && b.worst < a.worst ? { idx, vals: ls, ...b } : { idx, vals: through, ...a };
  };
  let cur = best([values.indexOf(lo), values.indexOf(hi)].sort((a, b) => a - b));
  const gap = Math.max(2, Math.floor(n / (2 * maxHandles)));         // handles are never crowded: a person drags them
  while (cur.worst > tol && cur.idx.length < maxHandles) {
    let at = -1, top = 0;                                  // the worst place that is not right beside a handle
    for (let i = 0; i < n; i++) if (cur.err[i] > top && cur.idx.every(j => Math.min(mod(i - j, n), mod(j - i, n)) >= gap)) { top = cur.err[i]; at = i; }
    if (at < 0) break;
    cur = best([...cur.idx, at].sort((a, b) => a - b));
  }
  for (let k = cur.idx.length - 1; k >= 0 && cur.idx.length > 2; k--) {
    const fewer = best(cur.idx.filter((_, i) => i !== k));
    if (fewer.worst <= tol) cur = fewer;
  }
  // Handles are a budget. When the budget cannot reach the tolerance, a looser fit with fewer handles is the better
  // answer than a crowded one that still misses.
  if (cur.worst > tol && depth < 4) return fitProfile(values, 2 * tol, maxHandles, round, depth + 1, lim);
  // ... and four handles or more are not worth it for a curve that one number holds within twice the tolerance.
  if (cur.idx.length >= 4 && hi - lo <= 4 * tol && depth === 0) return { value: round((lo + hi) / 2), handles: 1, worst: (hi - lo) / 2 };
  return { value: cur.idx.map((i, k) => [sOf(i), cur.vals[k]]), handles: cur.idx.length, worst: cur.worst };
}

/** Largest turn and acceleration of a compiled flight against the check's limits, measured as the check measures them. */
function motionOf(c, L) {
  const N = Math.max(4, c.frames), rate = N / c.duration, P = [], F = [];
  for (let i = 0; i < N; i++) { const q = c.pose(i / N), d = [q.t[0] - q.p[0], q.t[1] - q.p[1], q.t[2] - q.p[2]], l = Math.hypot(...d) || 1; P.push(q.p); F.push([d[0] / l, d[1] / l, d[2] / l]); }
  const V = [], W = [];
  let length = 0, turnRate = 0, turnAccel = 0, accel = 0, jerk = 0;
  for (let i = 0; i < N; i++) {
    const a = F[i], b = F[(i + 1) % N], p = P[i], q = P[(i + 1) % N], d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
    length += Math.hypot(...d); V.push(d.map(v => v * rate));
    const cr = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], cl = Math.hypot(...cr), ang = Math.atan2(cl, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * DEG;
    turnRate = Math.max(turnRate, ang * rate); W.push(cl > 1e-15 ? cr.map(v => v / cl * ang * rate) : [0, 0, 0]);
  }
  const mean = length / c.duration || 1, A = V.map((v, i) => v.map((x, k) => (x - V[mod(i - 1, N)][k]) * rate));
  for (let i = 0; i < N; i++) {
    turnAccel = Math.max(turnAccel, Math.hypot(...W[i].map((x, k) => x - W[mod(i - 1, N)][k])) * rate);
    accel = Math.max(accel, Math.hypot(...A[i]) / mean);
    jerk = Math.max(jerk, Math.hypot(...A[(i + 1) % N].map((x, k) => x - A[i][k])) * rate / mean);
  }
  const byRate = turnRate / L.turnRateMax, byTurnAccel = turnAccel / L.turnAccelMax, byAccel = accel / L.accelMax, byJerk = jerk / L.jerkMax;
  // the duration at which every one would be at `share` of its limit: rates fall as 1 / duration, their changes as 1 / duration squared
  const needsAt = share => c.duration * Math.max(byRate / share, Math.sqrt(byTurnAccel / share), byAccel / share, Math.sqrt(byJerk / share));
  return { turn: Math.max(byRate, byTurnAccel), accel: Math.max(byAccel, byJerk), needs: needsAt(1), needsAt };
}

// ---------------------------------------------------------------- the fit

/**
 * @param {Array|{samples: Array}} samples  [{ t, p: [x, y, z], d: [dx, dy, dz] }, ...] in flight world
 * @param {object} scene                    from sceneFromBuffers / loadScene (its scale and clearance are used); may be null
 * @param {object} [options]                { name, fov, fps, size, duration, smooth = 0.5, maxPoints = 24, base }
 * @returns {{ flight: object, stats: object }}  see docs/contracts.md
 */
export function fitFlight(samples, scene, options = {}) {
  const o = options ?? {}, base = o.base && typeof o.base === 'object' ? o.base : {};
  const smooth = clamp(Number.isFinite(o.smooth) ? o.smooth : 0.5, 0, 1);
  const maxPoints = clamp(Math.round(Number.isFinite(o.maxPoints) ? o.maxPoints : 24), 4, 64), maxHandles = Math.max(4, Math.round(maxPoints / 2));
  const notes = [];

  // ---- 1, 2, 3
  const raw = readSamples(samples), pre = steady(raw, 0.05 + 0.15 * smooth);
  const D = Math.hypot(maxOf(pre.x) - minOf(pre.x), maxOf(pre.z) - minOf(pre.z));
  const scale = scene?.scale > 0 ? scene.scale : scene?.meta?.scale > 0 ? scene.meta.scale : 0;
  if (!(D > Math.max(0.02 * scale, 12 * pre.noise, 1e-9))) throw new Error(STILL);
  const left = pre.noise * Math.sqrt(pre.dt / (2 * Math.sqrt(Math.PI) * pre.sigma));          // jitter left after the smoothing in time
  let delta = Math.max(D / 250, 4 * left), Q = gate(pre, delta);
  if (Q.n > 3000) { delta *= Q.n / 3000; Q = gate(pre, delta); }
  if (Q.n < 8 || Q.s[Q.n - 1] < 20 * delta) throw new Error(STILL);

  // ---- 4
  const loop = closeLoop(Q, D, scale, delta), U = resample(loop.seq), flown = loop.flown;
  notes.push(...loop.notes);
  if (Q.paused > 0.5) notes.push(`Left out ${say(Q.paused)} s of standing still.`);

  const world = scale > 0 && scene ? scene : { scale: D, vox: 0, meta: {} };
  const L = resolveLimits(world, { duration: 10, frames: 300 }, base.limits).limits;
  const fps = o.fps ?? base.fps, fpsNow = fps > 0 ? fps : 30;
  const total = loop.usedLength + loop.addedLength, speed = loop.usedLength / Math.max(flown, 1e-9);
  // The flown time, stretched over any stretch that had to be invented so that it is flown at the same speed.
  const duration = Number.isFinite(o.duration) && o.duration > 0 ? o.duration : clamp(Math.round(2 * total / speed) / 2, 4, 120);
  const decimals = clamp(5 - Math.ceil(Math.log10(D)), 2, 6), round = v => +v.toFixed(decimals) || 0, round1 = v => +v.toFixed(1) || 0;
  // The fields in the order a flight file is usually written; whatever else `base` carries (limits, emptyBackground, _notes) goes after.
  const name = o.name ?? base.name, size = o.size ?? base.size, rest = { ...base };
  for (const k of ['version', 'name', 'duration', 'fps', 'size', 'fov', 'track', 'height', 'look', 'speed']) delete rest[k];
  const head = { version: 1, ...(typeof name === 'string' && name ? { name } : {}), duration, ...(fps !== undefined ? { fps } : {}), ...(size ? { size: [...size] } : {}), fov: o.fov ?? base.fov ?? 60 };

  // ---- 5, 6, 7, 8: smooth, fit the track and the height; ease the smoothing while the result leaves the corridor
  const fine = k => Math.max(3 * pre.noise * Math.sqrt(pre.dt / (2 * Math.sqrt(Math.PI) * Math.hypot(pre.sigma, k * 0.04 * smooth * flown / 1.44))), 0);
  const canClear = typeof scene?.clearance === 'function';
  let fit = null;
  for (let attempt = 0, k = 1; attempt < 4; attempt++, k /= 2) {
    const R = smoothLoop(U, 0.04 * smooth * k);
    const tol = Math.max(0.0015 * (0.4 + 1.2 * smooth) * R.length * (attempt ? Math.sqrt(k) : 1), fine(k));
    const track = fitTrack(R, tol, maxPoints, round), T = trackOf(track.points, M);
    // what the recording was doing at each of M evenly spaced s of the fitted track
    const pos = new Float64Array(M), Y = new Float64Array(M), H = new Float64Array(M), E = new Float64Array(M), made = new Float64Array(M);
    for (let g = 0; g < M; g++) {
      pos[g] = nearestOn(R.X, R.Z, T.X[g], T.Z[g], g - 32, g + 32)[1];
      Y[g] = perAt(R.Y, pos[g]); H[g] = perAt(R.H, pos[g], R.jump); E[g] = perAt(R.E, pos[g]); made[g] = perAt(R.made, pos[g]);
    }
    const height = fitProfile(Y, tol, maxHandles, round);
    const flight = { ...head, track: { points: track.points, closed: true }, height: { mode: 'absolute', ...(Array.isArray(height.value) ? { profile: height.value } : { value: height.value }) }, ...rest };
    // how far the fitted track is from the path as flown (before smoothing), and whether it now grazes something the recording cleared
    const hAt = compileFlight({ ...flight, look: { mode: 'subject', target: [0, 0, 0] } }, null);
    let stray = 0, graze = null, grazeMade = null;
    for (let i = 0; i < M; i += 2) if (U.made[i] < 0.5) stray = Math.max(stray, nearestOn(T.X, T.Z, U.X[i], U.Z[i], i - WIN, i + WIN)[0]);
    if (canClear) for (let g = 0; g < M; g += 2) {
      const p = hAt.poseAtS(g / M).p, c = scene.clearance(p);
      if (c >= L.clearanceMin) continue;
      if (made[g] > 0.5) { grazeMade ??= p; continue; }
      const u = nearestOn(U.X, U.Z, p[0], p[2], g - WIN, g + WIN)[1];
      if (scene.clearance([perAt(U.X, u), perAt(U.Y, u), perAt(U.Z, u)]) >= L.clearanceMin) { graze = p; break; }
    }
    const corridor = Math.max(0.02 * smooth * R.length, 2 * tol);
    fit = { R, T, tol, track, height, flight, pos, Y, H, E, made, stray, corridor, graze, grazeMade, eased: attempt, k };
    if (!(stray > corridor || graze) || smooth * k < 0.06) break;
  }
  if (fit.eased) notes.push(`Used ${fit.k === 0.5 ? 'half' : fit.k === 0.25 ? 'a quarter of' : 'an eighth of'} the smoothing asked for, so the path stays ${fit.graze ? 'clear of what the recording cleared' : 'where it was flown'}.`);
  if (fit.graze) notes.push(`The fitted path comes closer than ${say(L.clearanceMin)} to a surface near x ${say(fit.graze[0])}, z ${say(fit.graze[2])}, where the recording did not; move the track there.`);
  if (fit.grazeMade) notes.push(`The stretch added to close the loop comes closer than ${say(L.clearanceMin)} to a surface near x ${say(fit.grazeMade[0])}, z ${say(fit.grazeMade[2])}; fly that part, or move the track there.`);
  if (fit.track.worst > fit.tol * 1.01) notes.push(`${fit.track.points.length} track points leave the path up to ${say(fit.track.worst)} from the smoothed recording; raise maxPoints to follow it more closely.`);

  // ---- 9: look
  const lookTol = Math.max(0.5 + smooth, 3 * pre.lookNoise * Math.sqrt(pre.dt / (2 * Math.sqrt(Math.PI) * Math.hypot(pre.sigma, fit.k * 0.06 * smooth * flown / 1.44))));
  const { look, kind } = chooseLook(fit, { L, lookTol, maxHandles, fpsNow, D, round, round1, notes, hasLook: raw.hasLook });
  if (!raw.hasLook) notes.push('The recording has no look directions, so the camera looks along the path.');
  const { track, height } = fit.flight, flight = { ...head, track, height, look, speed: { mode: 'constant' }, ...rest };
  const steepest = Array.isArray(look.pitch) ? maxOf(look.pitch.map(h => Math.abs(h[1]))) : Math.abs(look.pitch ?? 0);
  if (steepest > L.lookPitchMax) notes.push(`The view tilts ${Math.round(steepest)} degrees, steeper than the check allows (${L.lookPitchMax}): that close to straight up or down the picture spins.`);

  const v = validateFlight(flight);
  if (!v.ok) throw new Error(flightErrorMessage(v.errors, 'fitFlight made a flight that'));
  const compiled = compileFlight(flight, null), { R } = fit;

  // ---- stats: the fitted flight against the smoothed recording
  let worst = 0, sum = 0, lookWorst = 0;
  const T = trackOf(flight.track.points, M);
  for (let i = 0; i < M; i++) { const d = nearestOn(T.X, T.Z, R.X[i], R.Z[i], i - WIN, i + WIN)[0]; worst = Math.max(worst, d); sum += d * d; }
  if (raw.hasLook) for (let g = 0; g < M; g++) {
    const q = compiled.poseAtS(g / M), d = [q.t[0] - q.p[0], q.t[1] - q.p[1], q.t[2] - q.p[2]], l = Math.hypot(...d), c = Math.cos(fit.E[g]);
    const dot = (d[0] * c * Math.cos(fit.H[g]) + d[1] * Math.sin(fit.E[g]) + d[2] * c * Math.sin(fit.H[g])) / l;
    lookWorst = Math.max(lookWorst, Math.acos(clamp(dot, -1, 1)) * DEG);
  }
  const motion = motionOf(compiled, L);
  if (motion.turn > 1 || motion.accel > 1) notes.push(`At ${say(duration)} s the ${motion.turn > motion.accel ? 'view turns' : 'camera turns or changes speed'} faster than the check allows; about ${Math.ceil(motion.needs * 1.05)} s would pass.`);
  return {
    flight,
    stats: {
      samples: raw.given, used: loop.used, flownSeconds: +flown.toFixed(2), length: +compiled.length.toFixed(decimals), closeGap: +loop.closeGap.toFixed(decimals),
      points: flight.track.points.length, maxTrackError: +worst.toFixed(decimals + 1), rmsTrackError: +Math.sqrt(sum / M).toFixed(decimals + 1), maxLookError: +lookWorst.toFixed(2), look: kind, notes,
    },
  };
}

/**
 * The look of the fitted flight, and which kind it is (stats.look). In order of preference, simplest first:
 *
 *   "ahead"    the view follows the travel: look.mode "ahead" with no pan
 *   "subject"  one point explains the view all the way round, whatever the shape of the path: look.mode "subject",
 *              one target to drag (see watchedPoint)
 *   "pan"      neither: look.mode "ahead" with pan and pitch, numbers or profiles, measured against the fitted track
 *   "keys"     the view makes a whole turn relative to the travel, which a periodic pan cannot hold, and no one point
 *              explains it: look.mode "keys"
 *
 * stats.notes says which was chosen and why.
 *
 * For a lead, pan(s) = recorded heading - heading toward the point `lead` ahead, and pitch(s) = recorded pitch -
 * the slope toward that point. Only leads that keep the look target 1.25 x lookDistMin from the camera are tried
 * (nearer, and the check's lookFlip fails).
 *
 * The view "follows the travel" when its angle to the travel, averaged over about a tenth of the loop, stays within
 * 5 degrees, measured against the path's own direction or against the heading of some lead. Averaged, because a
 * hand-flown view swings a little either side of the travel in every bend and wobble, and that is not a pan. Such a
 * look gets no pan, and its lead is the shortest at which the turn check passes with a tenth to spare at the
 * fitted duration: a longer lead looks further round the bend, which is what slows the turn of the view. (When no
 * lead passes, the one that turns least.) A lead longer than the 5 degrees allow is reported in stats.notes.
 *
 * Any other view keeps its pan: a number when it holds within 1.5 x the tolerance, else a profile. The pan makes
 * up for whatever the lead is, so the compiled view is the recorded one and the lead no longer changes how it
 * turns. The lead is then the shortest at which the pan and pitch profiles hold the view within 1.5 x tolerance
 * with the handles they are allowed (when none does: the closest). Short, because it keeps the heading that the
 * pan is added to close to the travel itself, so "90" still means "to the right of where I am going"; longer only
 * where the track bends sharply under a steady view (an orbit flown as a square), which a short lead would need a
 * handle at every corner to undo. The tolerance for pan is never tighter than the fitted track's own weave (see
 * below), and a pan that comes out as one number within 5 degrees of nothing is dropped: that view follows the
 * travel after all.
 */
function chooseLook(fit, { L, lookTol, maxHandles, fpsNow, D, round, round1, notes, hasLook }) {
  const { T } = fit, base = { ...fit.flight, fps: fpsNow };
  // the direction of travel on the fitted track, unwrapped: how many turns it makes against how many the view makes
  const travel = new Float64Array(M);
  for (let g = 0; g < M; g++) { const a = Math.atan2(T.Z[(g + 1) % M] - T.Z[mod(g - 1, M)], T.X[(g + 1) % M] - T.X[mod(g - 1, M)]); travel[g] = g ? a + turnsOf(travel[g - 1] - a) : a; }
  if (!hasLook) { fit.H = travel; fit.E = new Float64Array(M); }
  const wholeTurn = hasLook && Math.abs(fit.R.jump - turnsOf(travel[M - 1] - travel[0])) > 1e-6;
  const rays = hasLook ? raysOf(fit) : null;
  // One point watched all the way round, or (the whole-turn case, where there is no pan to fall back on) keys.
  const watched = () => {
    const w = rays && watchedPoint(rays, { L, lookTol, D });
    if (w) {
      notes.push(`The view stays on one point all the way round (within ${w.worst.toFixed(1)} degrees), so the look is that point as a fixed subject.`);
      return { look: { mode: 'subject', target: w.target.map(round) }, kind: 'subject' };
    }
    if (!wholeTurn) return null;
    notes.push('The view makes a whole turn relative to the direction of travel without staying on one point, which a pan cannot hold; the look is written as targets ("keys").');
    return { look: keysLook(rays, { L, lookTol, maxHandles, D, round }), kind: 'keys' };
  };
  if (wholeTurn) return watched();
  const { H, E } = fit;
  const settle = a => { let mean = 0; for (const v of a) mean += v / M; const whole = turnsOf(mean); return a.map(v => (v - whole) * DEG); };   // radians, unwrapped -> degrees about 0
  const sustained = pan => maxOf(smoothRound(pan, 0.04 * M).map(Math.abs));

  const all = LEADS.map(lead => {
    const plain = compileFlight({ ...base, look: { mode: 'ahead', lead, pitch: 0 } }, null), pan = new Float64Array(M), pitch = new Float64Array(M);
    let near = Infinity, prev = 0;
    for (let g = 0; g < M; g++) {
      const q = plain.poseAtS(g / M), d = [q.t[0] - q.p[0], q.t[1] - q.p[1], q.t[2] - q.p[2]], hd = Math.hypot(d[0], d[2]), a = H[g] - Math.atan2(d[2], d[0]);
      near = Math.min(near, Math.hypot(hd, d[1]));
      pan[g] = prev = g ? a + turnsOf(prev - a) : a;
      pitch[g] = clamp((E[g] - Math.atan2(d[1], hd)) * DEG, -89, 89);
    }
    return { lead, near, pan: settle(pan), pitch };
  });
  let pool = all.filter(c => c.near >= 1.25 * L.lookDistMin);
  if (!pool.length) pool = [all.reduce((a, b) => (b.near > a.near ? b : a))];
  for (const c of pool) c.aside = sustained(c.pan);
  // The spline through a few track points weaves a little about the recorded path, and its direction weaves with
  // it. A pan is not asked to undo that (it would take a handle for every weave), so its tolerance is never tighter
  // than the weave: one and a half times its root mean square, about the peak of a wave.
  let weave = 0;
  for (let g = 0; g < M; g++) {
    const i = fit.pos[g], d = travel[g] - Math.atan2(perAt(fit.R.Z, i + 4) - perAt(fit.R.Z, i - 4), perAt(fit.R.X, i + 4) - perAt(fit.R.X, i - 4));
    weave += (d - turnsOf(d)) ** 2;
  }
  const panTol = Math.max(lookTol, 1.5 * Math.sqrt(weave / M) * DEG);
  const finish = (c, pan) => {
    const pitch = fitProfile(c.pitch, lookTol, maxHandles, round1, 0, 89), look = { mode: 'ahead', lead: c.lead, pitch: pitch.value };
    let off = pitch.worst / lookTol;                       // how far off the profiles leave the view, in tolerances
    if (pan) {
      const f = fitProfile(c.pan, panTol, maxHandles, round1);
      if (Array.isArray(f.value) ? f.value.some(h => Math.abs(h[1]) > 360) : Math.abs(f.value) > 360) return null;
      look.pan = f.value; off = Math.max(off, f.worst / panTol);
    }
    return { ...c, look, off, turn: motionOf(compileFlight({ ...base, look }, null), L).turn };
  };

  const follow = () => {
    let pick = null;
    for (const c of pool) {
      const f = finish(c, false);
      if (!pick || f.turn < pick.turn) pick = f;
      if (f.turn <= 0.9) break;
    }
    if (hasLook) notes.push('The view follows the direction of travel, so the look is "ahead" with no pan.');
    if (hasLook && pick.aside > 2 * PAN_NONE) {
      notes.push(pick.lead === pool[0].lead ? `The view looks further round the bends than it was flown: look.lead ${pick.lead} is the shortest that keeps the look target clear of the camera on a loop this small.`
        : `The view looks further round the bends than it was flown (look.lead ${pick.lead}), which is what keeps it turning slowly enough for the turn check.`);
    }
    return { look: pick.look, kind: 'ahead' };
  };
  if (sustained(settle(H.map((h, g) => h - travel[g]))) <= PAN_NONE || pool.some(c => c.aside <= PAN_NONE)) return follow();
  const subject = watched();
  if (subject) return subject;

  let pick = null;
  for (const c of pool) {
    const f = finish(c, true);
    if (f && (!pick || f.off < pick.off)) pick = f;
    if (f && f.off <= 1.5) { pick = f; break; }
  }
  if (!pick) {
    notes.push('The view swings too far from the direction of travel for a pan, and does not stay on one point; the look is written as targets ("keys").');
    return { look: keysLook(rays, { L, lookTol, maxHandles, D, round }), kind: 'keys' };
  }
  // One small number for a pan is a view that follows the travel after all, bar a glance aside somewhere.
  if (typeof pick.look.pan === 'number' && Math.abs(pick.look.pan) <= PAN_NONE) return follow();
  notes.push(`The view is turned away from the direction of travel and does not stay on one point, so the look is "ahead" with a pan (${Array.isArray(pick.look.pan) ? `a profile of ${pick.look.pan.length} handles` : `${pick.look.pan} degrees`}).`);
  return { look: pick.look, kind: 'pan' };
}

/**
 * The recorded view as rays: where the camera is at each of M evenly spaced s of the fitted track, which way it was
 * looking there, and the point X nearest to every ray that was flown (null when the rays are parallel).
 */
function raysOf(fit) {
  const { H, E, flight, made } = fit, c = compileFlight({ ...flight, look: { mode: 'subject', target: [0, 0, 0] } }, null);
  const P = [], Dir = [], flown = [];
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b = [0, 0, 0];
  // A stretch added to close the loop has no view of its own, and the smoothing carries its made-up view a little
  // way into the flown part either side: neither is evidence of what was watched.
  for (let g = 0; g < M; g++) { let own = true; for (let j = -16; j <= 16 && own; j++) own = made[mod(g + j, M)] <= 0.5; flown.push(own); }
  for (let g = 0; g < M; g++) {
    const p = c.poseAtS(g / M).p, ce = Math.cos(E[g]), d = [ce * Math.cos(H[g]), Math.sin(E[g]), ce * Math.sin(H[g])];
    P.push(p); Dir.push(d);
    if (!flown[g]) continue;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { const m = (i === j ? 1 : 0) - d[i] * d[j]; A[i][j] += m; b[i] += m * p[j]; }
  }
  // the point nearest to every ray (3 x 3 solve)
  const det = A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1]) - A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0]) + A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0]);
  let X = null;
  if (Math.abs(det) > 1e-9 * M * M * M) {
    const col = k => A.map((r, i) => r.map((v, j) => (j === k ? b[i] : v))), det3 = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    X = [0, 1, 2].map(k => det3(col(k)) / det);
  }
  return { P, Dir, X, flown };
}

/**
 * The one point the camera watched, when there is one: every flown ray passes it within 1.5 x the look tolerance
 * (the margin a single number gets everywhere in this fit), it is never closer to the camera than twice the
 * check's lookDistMin, and it is no further off than ten times the size of the loop (further than that the rays
 * are as good as parallel: that is a compass direction, not a thing looked at). -> { target, worst } or null
 */
function watchedPoint({ P, Dir, X, flown }, { L, lookTol, D }) {
  if (!X) return null;
  let worst = 0, nearest = Infinity, far = 0;
  for (let g = 0; g < M; g++) {
    const d = [X[0] - P[g][0], X[1] - P[g][1], X[2] - P[g][2]], l = Math.hypot(...d);
    nearest = Math.min(nearest, l); far = Math.max(far, l);
    if (flown[g]) worst = Math.max(worst, Math.acos(clamp((d[0] * Dir[g][0] + d[1] * Dir[g][1] + d[2] * Dir[g][2]) / (l || 1), -1, 1)) * DEG);
  }
  return worst <= 1.5 * lookTol && nearest >= 2 * L.lookDistMin && far <= 10 * D ? { target: X, worst } : null;
}

/**
 * look.mode "keys": targets along the recorded view. Each target sits where its ray passes closest to the point
 * the rays come nearest to converging on, so targets move as little as the view allows; keys are added where the
 * view between them is furthest off.
 */
function keysLook({ P, Dir, X }, { L, lookTol, maxHandles, D, round }) {
  const lo = Math.max(0.3 * D, 2 * L.lookDistMin), hi = Math.max(3 * D, lo);
  const sOf = g => Math.round(g / M * 1e4) / 1e4;
  // A target on each ray, averaged over a short stretch so that one key does not carry one sample's wobble.
  const onRay = P.map((p, g) => { const d = Dir[g], far = X ? clamp((X[0] - p[0]) * d[0] + (X[1] - p[1]) * d[1] + (X[2] - p[2]) * d[2], lo, hi) : Math.max(D, lo); return [0, 1, 2].map(k => p[k] + far * d[k]); });
  const target = onRay.map((_, g) => { const t = [0, 0, 0]; for (let j = -6; j <= 6; j++) { const q = onRay[mod(g + j, M)]; for (let k = 0; k < 3; k++) t[k] += q[k] / 13; } return t; });
  const evalKeys = idx => {
    const ts = idx.map(sOf), f = [0, 1, 2].map(k => periodicSpline(ts, idx.map(g => round(target[g][k]))).at);
    let worst = 0, at = 0;
    for (let g = 0; g < M; g++) {
      const d = f.map((fk, k) => fk(g / M) - P[g][k]), l = Math.hypot(...d) || 1, a = Math.acos(clamp((d[0] * Dir[g][0] + d[1] * Dir[g][1] + d[2] * Dir[g][2]) / l, -1, 1)) * DEG;
      if (a > worst) { worst = a; at = g; }
    }
    return { idx, worst, at };
  };
  let cur = evalKeys([0, M / 2]);
  const gap = Math.max(2, Math.floor(M / (2 * maxHandles)));
  while (cur.worst > lookTol && cur.idx.length < maxHandles && cur.idx.every(j => Math.min(mod(cur.at - j, M), mod(j - cur.at, M)) >= gap)) cur = evalKeys([...cur.idx, cur.at].sort((a, b) => a - b));
  for (let k = cur.idx.length - 1; k >= 1 && cur.idx.length > 2; k--) { const fewer = evalKeys(cur.idx.filter((_, i) => i !== k)); if (fewer.worst <= lookTol) cur = fewer; }
  return { mode: 'keys', keys: cur.idx.map(g => ({ s: sOf(g), target: target[g].map(round) })) };
}

// ---------------------------------------------------------------- a loop through placed views

const SHOT_TOL = 1;          // degrees: a simpler look is taken only when it puts every view within this of where it was aimed
const SHOT_EASE = 0.6;       // the duration is chosen so that turning and speed changes stay at this share of the check's limits

/**
 * A smooth loop through three or more placed views, in the order given. The track's points are the views'
 * positions on the map, so the path passes through each one; height, pitch, pan and fov are profiles with a handle
 * at each view, which is what makes the compiled camera stand where each view stood and look where it looked.
 * Nothing is smoothed or least-squares fitted: change one view and the others' own values stay as they were
 * (pan and pitch are measured against the track, which shifts a little either side of the view that moved).
 *
 * Height: one number when the views are level (within 0.002 of the loop's size), else a handle at each view.
 * Look, the simplest that puts every view within a degree of where it was aimed (stats.look):
 *   "ahead"    every view looks where the path goes: toward the point `lead` further along for some lead, or along
 *              the path's own direction (then the shortest lead that keeps the look target clear of the camera, as
 *              long as that leaves every view within 3 degrees). No pan
 *   "subject"  every view looks at one point
 *   "pan"      look "ahead" with the shortest such lead and pan and pitch handles at the views (a number where the
 *              views agree within a degree). Between two views the view turns the short way
 *   "keys"     the view makes a whole turn relative to the travel, which a periodic pan cannot hold: a target on
 *              each view's line of sight, three loop sizes away
 * Duration, unless options.duration gives it: the shortest at which turning and speed changes stay at 60 % of the
 * check's limits (so the turn and accel checks pass without warnings), rounded up to 0.5 s and held to 10..60 s (a loop shorter than that reads as rushed).
 *
 * @param {Array|{shots: Array}} shots  [{ p: [x, y, z], d: [dx, dy, dz], fov? }, ...] in flight world; d any length
 * @param {object} scene                as fitFlight; may be null
 * @param {object} [options]            { name, fov = 60, fps, size, duration, base }
 * @returns {{ flight: object, stats: { shots, length, look, shotS, maxLookError, notes } }}
 */
export function flightFromShots(shots, scene, options = {}) {
  const o = options ?? {}, base = o.base && typeof o.base === 'object' ? o.base : {}, notes = [];
  if (!Array.isArray(shots) && Array.isArray(shots?.shots)) shots = shots.shots;
  if (!Array.isArray(shots)) throw new Error('The views must be a list, each { p, d }.');
  const n = shots.length;
  if (n < 3) throw new Error(`A loop needs at least three views; there ${n === 1 ? 'is' : 'are'} only ${n}.`);
  shots.forEach((v, i) => { if (!v || !isVec3(v.p) || !isVec3(v.d) || !(Math.hypot(...v.d) > 1e-9)) throw new Error(`View ${i + 1} is not usable: each view needs a position p and a look direction d.`); });
  const D = Math.hypot(maxOf(shots.map(v => v.p[0])) - minOf(shots.map(v => v.p[0])), maxOf(shots.map(v => v.p[2])) - minOf(shots.map(v => v.p[2])));
  const scale = scene?.scale > 0 ? scene.scale : scene?.meta?.scale > 0 ? scene.meta.scale : 0;
  if (!(D > Math.max(0.005 * scale, 1e-9))) throw new Error('The views are all in one place, so there is no path to fly between them; place them apart.');

  // ---- the views that are in different places on the map (a path cannot hold two views at one spot)
  const apart = (a, b) => Math.hypot(shots[a].p[0] - shots[b].p[0], shots[a].p[2] - shots[b].p[2]) >= 1e-3 * D;
  const kept = [], owner = [];
  for (let i = 0; i < n; i++) {
    if (kept.length && !apart(i, kept[kept.length - 1])) owner.push(kept.length - 1);
    else if (i === n - 1 && kept.length > 1 && !apart(i, kept[0])) owner.push(0);
    else { owner.push(kept.length); kept.push(i); }
  }
  for (let i = 0; i < n; i++) if (kept[owner[i]] !== i) notes.push(`View ${i + 1} is at the same place on the map as view ${kept[owner[i]] + 1} and was left out: the path cannot hold two views at one spot.`);
  const m = kept.length;
  if (m < 3) throw new Error(`Only ${m} of the ${n} views are in different places on the map; a loop needs at least three.`);

  const decimals = clamp(6 - Math.ceil(Math.log10(D)), 3, 7), round = v => +v.toFixed(decimals) || 0, round2 = v => +v.toFixed(2) || 0;
  const V = kept.map(i => {
    const { p, d } = shots[i], hd = Math.hypot(d[0], d[2]);
    return { x: round(p[0]), y: round(p[1]), z: round(p[2]), d: d.map(c => c / Math.hypot(...d)), h: hd > 1e-6 * Math.hypot(...d) ? Math.atan2(d[2], d[0]) : null, e: Math.atan2(d[1], hd), fov: shots[i].fov };
  });
  const track = { points: V.map(v => [v.x, v.z]), closed: true };

  // ---- where each view sits on the track: the spline passes through its points in order
  const plain = compileFlight({ version: 1, duration: 10, track, height: { mode: 'absolute', value: 0 }, look: { mode: 'subject', target: [0, 1, 0] } }, null);
  const K = 8192, away = (s, v) => { const p = plain.poseAtS(s).p; return Math.hypot(p[0] - v.x, p[2] - v.z); };
  const sAt = [0];
  for (let i = 1, j = 1; i < m; i++) {
    // the next place the track comes back down to this view: the first dip in distance that reaches it
    let prev = away((j - 1) / K, V[i]), here = away(j / K, V[i]);
    for (; j < K; j++) { const next = away((j + 1) / K, V[i]); if (here <= prev && here <= next && here <= 2 * plain.length / K) break; prev = here; here = next; }
    let lo = (j - 1) / K, hi = Math.min(1, (j + 1) / K);
    for (let k = 0; k < 40; k++) { const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3; if (away(a, V[i]) < away(b, V[i])) hi = b; else lo = a; }
    sAt.push(Math.min(0.999999, Math.max(sAt[i - 1] + 1e-6, +((lo + hi) / 2).toFixed(6))));
    j++;
  }

  // ---- height
  const ys = V.map(v => v.y), level = maxOf(ys) - minOf(ys) <= 0.002 * D;
  const height = { mode: 'absolute', ...(level ? { value: round((maxOf(ys) + minOf(ys)) / 2) } : { profile: V.map((v, i) => [sAt[i], v.y]) }) };

  // ---- the frame of the flight, as fitFlight writes it
  const world = scale > 0 && scene ? scene : { scale: D, vox: 0, meta: {} };
  const L = resolveLimits(world, { duration: 10, frames: 300 }, base.limits).limits;
  const fps = o.fps ?? base.fps, fpsNow = fps > 0 ? fps : 30, name = o.name ?? base.name, size = o.size ?? base.size, rest = { ...base };
  for (const k of ['version', 'name', 'duration', 'fps', 'size', 'fov', 'track', 'height', 'look', 'speed']) delete rest[k];
  const fov0 = o.fov ?? (typeof base.fov === 'number' ? base.fov : undefined) ?? 60, fovs = V.map(v => (Number.isFinite(v.fov) ? v.fov : fov0));
  const fov = V.some(v => Number.isFinite(v.fov)) ? (maxOf(fovs) - minOf(fovs) <= 0.05 ? round2((maxOf(fovs) + minOf(fovs)) / 2) : fovs.map((f, i) => [sAt[i], round2(f)])) : o.fov ?? base.fov ?? 60;
  const head = duration => ({ version: 1, ...(typeof name === 'string' && name ? { name } : {}), duration, ...(fps !== undefined ? { fps } : {}), ...(size ? { size: [...size] } : {}), fov });

  // ---- look. Everything is measured on the track with its height: where the camera is, and where it is `lead` further on
  const T = compileFlight({ ...head(10), track, height, look: { mode: 'subject', target: [0, 1, 0] } }, null), at = s => T.poseAtS(s).p;
  const N = 1024, dense = Array.from({ length: N }, (_, g) => at(g / N));
  const denseAt = s => { const f = (s - Math.floor(s)) * N, i = Math.floor(f), a = dense[i % N], b = dense[(i + 1) % N], t = f - i; return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; };
  const P = sAt.map(at), wrap = a => a - turnsOf(a);
  /** With this lead: how close the look target comes to the camera anywhere, and at each view the heading and slope "ahead" gives. */
  const ahead = lead => {
    let near = Infinity;
    for (let g = 0; g < N; g += 2) { const q = denseAt(g / N + lead), p = dense[g]; near = Math.min(near, Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2])); }
    const head2 = [], slope = [];
    sAt.forEach((s, i) => { const q = at(s + lead), d = [q[0] - P[i][0], q[1] - P[i][1], q[2] - P[i][2]], hd = Math.hypot(d[0], d[2]); head2.push(Math.atan2(d[2], d[0])); slope.push(Math.atan2(d[1], hd)); });
    const aside = maxOf(V.map((v, i) => (v.h === null ? 0 : Math.abs(wrap(v.h - head2[i])) * DEG)));
    return { lead, near, heading: head2, slope, aside, ok: near >= 1.25 * L.lookDistMin };
  };
  /** One number when the views agree within a degree, else a handle at each view. */
  const handles = (values, limit) => { const v = values.map(x => clamp(x, -limit, limit)); return maxOf(v) - minOf(v) <= SHOT_TOL ? round2((maxOf(v) + minOf(v)) / 2) : v.map((x, i) => [sAt[i], round2(x)]); };
  const pitchFor = c => handles(V.map((v, i) => (v.e - c.slope[i]) * DEG), 89);
  const shortest = LEADS.map(ahead).find(c => c.ok) ?? LEADS.map(ahead).reduce((a, b) => (b.near > a.near ? b : a));
  const places = v => `[${v.map(c => +c.toFixed(Math.max(1, decimals - 2))).join(', ')}]`;

  const chooseShotLook = () => {
    // "ahead": toward the point some `lead` further along ...
    const grid = Array.from({ length: 48 }, (_, k) => 0.004 * Math.pow(0.3 / 0.004, k / 47)).map(ahead).filter(c => c.ok);
    if (grid.length) {
      const k = grid.reduce((b, c, i) => (c.aside < grid[b].aside ? i : b), 0);
      let lo = grid[Math.max(0, k - 1)].lead, hi = grid[Math.min(grid.length - 1, k + 1)].lead;
      for (let it = 0; it < 24; it++) { const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3; if (ahead(a).aside < ahead(b).aside) hi = b; else lo = a; }
      const best = ahead(+((lo + hi) / 2).toFixed(4));
      if (best.ok && best.aside <= SHOT_TOL) {
        notes.push(`Every view looks where the path is going (toward the point ${best.lead} of the loop ahead, within ${best.aside.toFixed(1)} degrees), so the look is "ahead" with no pan.`);
        return { look: { mode: 'ahead', lead: best.lead, pitch: pitchFor(best) }, kind: 'ahead' };
      }
    }
    // ... or along the path's own direction, when the shortest lead does not turn that by much
    const along = maxOf(V.map((v, i) => { if (v.h === null) return 0; const a = at(sAt[i] - 1e-4), b = at(sAt[i] + 1e-4); return Math.abs(wrap(v.h - Math.atan2(b[2] - a[2], b[0] - a[0]))) * DEG; }));
    if (along <= SHOT_TOL && shortest.aside <= 3 * SHOT_TOL) {
      notes.push(`Every view looks along the path, so the look is "ahead" with no pan; look.lead ${shortest.lead} looks up to ${shortest.aside.toFixed(1)} degrees round the bend from that.`);
      return { look: { mode: 'ahead', lead: shortest.lead, pitch: pitchFor(shortest) }, kind: 'ahead' };
    }
    // "subject": the point nearest to every view's line of sight, when every view looks at it
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b = [0, 0, 0];
    V.forEach((v, g) => { for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { const w = (i === j ? 1 : 0) - v.d[i] * v.d[j]; A[i][j] += w; b[i] += w * P[g][j]; } });
    const det3 = q => q[0][0] * (q[1][1] * q[2][2] - q[1][2] * q[2][1]) - q[0][1] * (q[1][0] * q[2][2] - q[1][2] * q[2][0]) + q[0][2] * (q[1][0] * q[2][1] - q[1][1] * q[2][0]), det = det3(A);
    const X = Math.abs(det) > 1e-9 ? [0, 1, 2].map(k => det3(A.map((r, i) => r.map((c, j) => (j === k ? b[i] : c)))) / det) : null;
    if (X) {
      let worst = 0, nearest = Infinity, far = 0;
      V.forEach((v, g) => { const d = [X[0] - P[g][0], X[1] - P[g][1], X[2] - P[g][2]], l = Math.hypot(...d); nearest = Math.min(nearest, l); far = Math.max(far, l); worst = Math.max(worst, Math.acos(clamp((d[0] * v.d[0] + d[1] * v.d[1] + d[2] * v.d[2]) / (l || 1), -1, 1)) * DEG); });
      for (let g = 0; g < N; g += 4) nearest = Math.min(nearest, Math.hypot(X[0] - dense[g][0], X[1] - dense[g][1], X[2] - dense[g][2]));
      if (worst <= SHOT_TOL && nearest >= 2 * L.lookDistMin && far <= 10 * D) {
        notes.push(`Every view looks at one point (within ${worst.toFixed(1)} degrees), so the look is that point as a fixed subject.`);
        return { look: { mode: 'subject', target: X.map(round) }, kind: 'subject' };
      }
    }
    // "pan": the view's turn from one view to the next (the short way) against the heading "ahead" has, which is
    // followed round the loop without a break so the two can be compared
    const c = shortest, heading = [c.heading[0]], view = [V[0].h ?? c.heading[0]];
    for (let i = 1; i <= m; i++) {
      let a = heading[i - 1], steps = Math.max(2, Math.ceil(((i < m ? sAt[i] : 1) - sAt[i - 1]) * 256));
      for (let k = 1; k <= steps; k++) { const s = lerp(sAt[i - 1], i < m ? sAt[i] : 1, k / steps), p = at(s), q = at(s + c.lead); a += wrap(Math.atan2(q[2] - p[2], q[0] - p[0]) - a); }
      heading.push(a);
      const h = V[i % m].h; view.push(h === null ? view[i - 1] + (a - heading[i - 1]) : view[i - 1] + wrap(h - view[i - 1]));
    }
    let pan = view.slice(0, m).map((h, i) => h - heading[i]);
    const whole = turnsOf(pan.reduce((a, b) => a + b, 0) / m);
    pan = pan.map(a => (a - whole) * DEG);
    if (Math.abs((view[m] - view[0]) - (heading[m] - heading[0])) < 1e-6 && pan.every(a => Math.abs(a) <= 360)) {
      const value = handles(pan, 360);
      notes.push(`The views look in directions of their own, so the look is "ahead" with ${Array.isArray(value) ? 'a pan handle at each view' : `a pan of ${value} degrees`}; between two views the view turns the short way.`);
      return { look: { mode: 'ahead', lead: c.lead, pitch: pitchFor(c), pan: value }, kind: 'pan' };
    }
    // "keys": a target on each view's line of sight, three loop sizes off. That far away the targets' own path stays
    // clear of the camera's, so between two views the view turns steadily and does not whip past a target.
    const far = Math.max(3 * D, 2 * L.lookDistMin);
    notes.push('From view to view the view makes a whole turn relative to the direction of travel, which a pan cannot hold; the look is written as a target for each view ("keys").');
    return { look: { mode: 'keys', keys: V.map((v, g) => ({ s: sAt[g], target: [0, 1, 2].map(k => round(P[g][k] + far * v.d[k])) })) }, kind: 'keys' };
  };
  const { look, kind } = chooseShotLook();
  if (kind !== 'subject' && !shortest.ok) notes.push(`The loop is small for this scene: with look.lead ${shortest.lead} the look target comes within ${say(shortest.near)} of the camera, closer than the check likes.`);

  // ---- duration: the shortest at which turning and speed changes stay well inside the check's limits
  const build = duration => ({ ...head(duration), track, height, look, speed: { mode: 'constant' }, ...rest });
  let duration = Number.isFinite(o.duration) && o.duration > 0 ? o.duration : 0;
  if (!duration) {
    duration = 12;
    for (let pass = 0; pass < 3; pass++) {
      const motion = motionOf(compileFlight({ ...build(duration), fps: fpsNow }, null), L), want = clamp(Math.ceil(2 * motion.needsAt(SHOT_EASE) - 1e-6) / 2, 10, 60);
      if (pass && want <= duration) break;                 // measured at the duration itself, it holds
      duration = want;
    }
  }
  const flight = build(duration), v = validateFlight(flight);
  if (!v.ok) throw new Error(flightErrorMessage(v.errors, 'flightFromShots made a flight that'));
  const compiled = compileFlight({ ...flight, fps: fpsNow }, null), motion = motionOf(compiled, L);
  if (motion.turn > 1 || motion.accel > 1) notes.push(`At ${duration} s the ${motion.turn > motion.accel ? 'view turns' : 'camera turns or changes speed'} faster than the check allows${Number.isFinite(o.duration) && o.duration > 0 ? `; about ${Math.ceil(motion.needs * 1.05)} s would pass` : ', and a longer flight than 60 s is not chosen for you: move the views that are close together apart, or aim them more alike'}.`);
  else if (!(Number.isFinite(o.duration) && o.duration > 0)) notes.push(`${duration} s is the shortest at which the turns and speed changes stay well inside what the check allows.`);

  // ---- how well each view came out, and whether the path between them is clear
  let lookWorst = 0;
  V.forEach((sv, i) => { const q = compiled.poseAtS(sAt[i]), d = [q.t[0] - q.p[0], q.t[1] - q.p[1], q.t[2] - q.p[2]]; lookWorst = Math.max(lookWorst, Math.acos(clamp((d[0] * sv.d[0] + d[1] * sv.d[1] + d[2] * sv.d[2]) / Math.hypot(...d), -1, 1)) * DEG); });
  if (typeof scene?.clearance === 'function') {
    for (let g = 0; g < N; g += 2) {
      if (scene.clearance(dense[g]) >= L.clearanceMin) continue;
      let i = 0; while (i < m - 1 && sAt[i + 1] <= g / N) i++;
      notes.push(`Between view ${kept[i] + 1} and view ${kept[(i + 1) % m] + 1} the path comes closer than ${say(L.clearanceMin)} to a surface, near ${places(dense[g])}; move one of them, or add a view between them.`);
      break;
    }
  }
  return { flight, stats: { shots: n, length: +compiled.length.toFixed(decimals), look: kind, shotS: owner.map(k => sAt[k]), maxLookError: +lookWorst.toFixed(2), notes } };
}
