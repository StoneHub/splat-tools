// Check a flight from numbers alone: no rendering. Pure ES module (no Node imports). See docs/contracts.md.
//
//   checkFlight(compiled, scene, limits?) -> report
//
// `compiled` is anything with pose(u) -> { p, t, fov }, duration and (optionally) fps, frames, aspect, name,
// sAt(u), limits and flight, so a compiled flight file and a hand-written pose function are checked the same way.
//
// The scene is only ever asked through its API (solidAt, raycast, clearance, lo, hi, vox, scale), so nothing here
// depends on how a pack decides which voxels are solid.
//
// emptyBackground (the flight's top-level field, or `emptyBackground: true` in the `limits` argument for a pose
// function): the scene is an isolated object with nothing behind it, so empty frame around the subject is
// expected. The thirds are then not judged for void and the whole-frame limit is voidEmptyMax instead of voidMax.
// Void is still measured and reported.
//
// Limits and their defaults. Lengths scale with the scene so a small scene is not judged in raw units: they are
// a fraction of scene.scale (the larger of the X and Z extents), or metres times scene.meta.unitsPerMeter when
// that is set. Override any of them in the flight file's "limits" or in the `limits` argument (which wins).
//
// | limit           | default                 | what it is                                                            |
// | --------------- | ----------------------- | --------------------------------------------------------------------- |
// | clearanceMin    | 0.02 x scale, or 0.3 m  | collision: least distance from the camera to a solid voxel (never     |
// |                 |                         | less than one voxel, which is all the grid can resolve)               |
// | voidMax         | 30 %                    | void: most of the whole frame whose rays hit nothing                  |
// | voidBandMax     | 50 %                    | void: most of the top, middle or bottom third whose rays hit nothing  |
// | voidEmptyMax    | 85 %                    | void, with emptyBackground: most of the whole frame that may be empty |
// |                 |                         | (the subject has all but left the frame); replaces the two above      |
// | nearDist        | 0.06 x scale, or 1 m    | blocked: a ray that hits closer than this counts as near              |
// | nearMax         | 20 %                    | blocked: most of the whole frame that may be near                     |
// | nearBandMax     | 50 %                    | blocked: most of any third that may be near                           |
// | overheadHeight  | 0.10 x scale, or 2 m    | blocked: an underside counts as overhead when it is less than this    |
// |                 |                         | above the camera                                                      |
// | overheadMax     | 50 %                    | blocked: most of any third that may be the underside of something     |
// |                 |                         | overhead (a deck or ceiling seen from just below: dark and smeared).  |
// |                 |                         | An underside is a hit from below with free space under it for         |
// |                 |                         | clearanceMin (at least two voxels)                                    |
// | viewMinSeconds  | 1 s                     | void and blocked fail only when over the limit for this long; shorter |
// |                 |                         | is a warning                                                          |
// | turnRateMax     | 60 deg/s                | turn: look-direction speed. A 12 s orbit is 30 deg/s; 60 crosses a    |
// |                 |                         | 60 degree frame in one second, about the fastest pan that still reads |
// | turnAccelMax    | 150 deg/s2              | turn: change of look-direction velocity. Easing into a 30 deg/s pan   |
// |                 |                         | over half a second peaks near 90; a one-frame kink is far above       |
// | accelMax        | 1.5 /s                  | accel: acceleration / mean speed. A bend whose travel direction turns |
// |                 |                         | at 60 deg/s is 1.05; easing to half speed in half a second is 1.5     |
// | jerkMax         | 20 /s2                  | accel: jerk / mean speed. A smooth ease stays under about 12; a step  |
// |                 |                         | in acceleration (a kink in the track or its speed) is far above       |
// | lookDistMin     | 0.02 x scale, or 0.3 m  | lookFlip: least distance from the camera to its look target           |
// | lookPitchMax    | 80 deg                  | lookFlip: steepest look up or down before the image spins             |
// | seamRatioMax    | 1.5                     | seam: last-to-first frame step / the mean of the steps either side,   |
// |                 |                         | for position, look direction and field of view (also fails below 1 /  |
// |                 |                         | this: a held frame). Only a path that does not run continuously into  |
// |                 |                         | pose(0) can fail it; roughness on a closed path is turn or accel      |
// | warnAt          | 0.7                     | a value past this share of its limit is a warning (not for overhead)  |
// | viewSamples     | 10 per second           | frames at which view rays are cast (24 x 15 rays each); at least 24,  |
// |                 |                         | at most every frame. Clearance and motion are checked on every frame  |
//
// bounds is a warning only: outside the occupancy grid nothing is known, which is not the same as forbidden.
//
// Each failure and warning has: check, uFrom, uTo (fractions of the duration; uTo < uFrom when the stretch runs
// across the seam), seconds, worst, message and, where one can be computed, suggestion. Beyond the contract they
// also carry sFrom/sTo (the same stretch in flight-file s), worstAt { u, s, seconds, p }, and for some checks:
// kind ("near" or "overhead" for blocked), cause ("height", "bend" or "speed" for accel), band and view (which third, and the percentages at the worst sample),
// and fix, the suggestion as numbers for a program to apply. Every field is optional and present only when the
// check worked the number out; each one alone is meant to clear the stretch (they are alternatives, not a set):
//
// | fix field    | on               | meaning                                                                      |
// |--------------|------------------|------------------------------------------------------------------------------|
// | pitchDelta   | void, blocked    | degrees to add to look.pitch over the stretch (failures only)                |
// | heightDelta  | void, blocked    | scene units to add to the camera height over the stretch (failures only)     |
// | move         | collision        | [dx, dy, dz] in scene units to shift the stretch by                          |
// | duration     | turn, accel      | the flight's total duration in whole seconds at which the stretch passes     |
// | lead         | turn, lookFlip   | look.lead (look.mode "ahead" only) at which the stretch passes               |
// | heightSmooth | accel            | height.smooth (height.mode "aboveGround", cause "height") at which it passes |
// | cause        | accel            | the same as the failure's cause: "height", "bend" or "speed"                 |
//
// duration is an estimate from how the numbers scale with time (5 % over), not tried: it is short when the fault
// is a kink sharper than one frame. lead and heightSmooth are tried: each is the smallest of a few larger values
// (lead: 1.5, 2, 3 and 4 times the current one, so it stays the same shot; heightSmooth: 1.5 to 8 times, then
// 0.25) at which the flight, compiled again with it, keeps the stretch and half a second either side under 0.9
// of the limit and leaves no frame elsewhere worse than the worst one elsewhere was. They are tried against that
// one check only (a longer lead also changes what is in view) and need a path from compileFlight (its
// variant()); absent when no tried value passes. With look.pan the camera need not face along the track: the lead
// is then the heading the pan is added to, so a raised lead shifts the whole view by the same angle, and when a
// turn failure passes with the pan profile held still the suggestion is to flatten look.pan, not to widen a bend. On a warning, duration, lead and heightSmooth are the values
// that clear the warning (0.7 of the limit), and there is no suggestion text.
//
// Reference: v1 used clearance 0.5, near distance 1 and void > 35 % / near > 15 % in raw units on scenes about
// 16 units across, with no thirds, no minimum duration and no motion or seam checks.

const COLS = 24, ROWS = 15, BAND = ROWS / 3;
const DEG = 180 / Math.PI;
const BANDS = ['bottom', 'middle', 'top'];

const LENGTH_LIMITS = { clearanceMin: [0.02, 0.3], nearDist: [0.06, 1], overheadHeight: [0.10, 2], lookDistMin: [0.02, 0.3] };   // [x scale, metres]
const PLAIN_LIMITS = {
  voidMax: 30, voidBandMax: 50, voidEmptyMax: 85, nearMax: 20, nearBandMax: 50, overheadMax: 50, viewMinSeconds: 1,
  turnRateMax: 60, turnAccelMax: 150, accelMax: 1.5, jerkMax: 20, lookPitchMax: 80, seamRatioMax: 1.5, warnAt: 0.7,
};
export const LIMIT_KEYS = [...Object.keys(LENGTH_LIMITS), ...Object.keys(PLAIN_LIMITS), 'viewSamples'];

/**
 * Defaults for this scene, then each override object in turn.
 * @returns {{ limits: object, unknown: string[] }}  unknown = override keys that are not limits
 */
export function resolveLimits(scene, { duration, frames }, ...overrides) {
  const upm = scene.meta?.unitsPerMeter, scale = scene.scale ?? scene.meta?.scale;
  const limits = {};
  for (const [k, [frac, metres]] of Object.entries(LENGTH_LIMITS)) limits[k] = upm > 0 ? metres * upm : frac * scale;
  limits.clearanceMin = Math.max(limits.clearanceMin, scene.vox ?? 0);
  Object.assign(limits, PLAIN_LIMITS);
  limits.viewSamples = Math.round(duration * 10);
  const unknown = [];
  for (const o of overrides) for (const [k, v] of Object.entries(o ?? {})) {
    if (k === 'emptyBackground') continue;                // an option, not a number: checkFlight reads it
    if (!LIMIT_KEYS.includes(k)) unknown.push(k);
    else if (typeof v === 'number' && Number.isFinite(v)) limits[k] = v;
  }
  limits.viewSamples = Math.max(1, Math.min(frames, Math.max(Math.min(24, frames), Math.round(limits.viewSamples))));
  for (const k of Object.keys(LENGTH_LIMITS)) limits[k] = +limits[k].toPrecision(4);
  return { limits, unknown };
}

// ---------------------------------------------------------------- small helpers

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = a => Math.hypot(a[0], a[1], a[2]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100, r3 = v => Math.round(v * 1000) / 1000, r4 = v => Math.round(v * 10000) / 10000;
const fmt = v => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
const vec = p => `[${p.map(v => v.toFixed(2)).join(', ')}]`;
const signed = v => `${v >= 0 ? '+' : ''}${fmt(v)}`;

/** The look direction tilted up by `deg` (negative = down), keeping its heading. */
function tilt(f, deg) {
  if (!deg) return f;
  const h = Math.hypot(f[0], f[2]), e = Math.max(-89, Math.min(89, Math.atan2(f[1], h) * DEG + deg)) / DEG;
  const hx = h > 1e-9 ? f[0] / h : 1, hz = h > 1e-9 ? f[2] / h : 0;
  return [Math.cos(e) * hx, Math.sin(e), Math.cos(e) * hz];
}

/**
 * Cast the 24 x 15 ray grid for one pose. Returns percentages, each as [whole frame, bottom, middle, top]:
 *   void   rays that hit nothing
 *   near   rays that hit closer than nearDist
 *   over   rays that go up and hit the underside of something less than overheadHeight above the camera
 */
function castView(scene, p, f, fovDeg, aspect, L) {
  let r = [-f[2], 0, f[0]];
  const rl = Math.hypot(r[0], r[2]);
  r = rl > 1e-9 ? [r[0] / rl, 0, r[2] / rl] : [1, 0, 0];
  const up = cross(r, f), tx = Math.tan(fovDeg / 2 / DEG), ty = tx / aspect, vox = scene.vox;
  const under = Math.max(2, Math.ceil(L.clearanceMin / vox - 1e-9));   // voxels of free space that make a hit an underside
  const v = [0, 0, 0], n = [0, 0, 0], o = [0, 0, 0];
  for (let b = 0; b < ROWS; b++) {
    const sy = ((b + 0.5) / ROWS * 2 - 1) * ty, g = Math.floor(b / BAND);
    for (let a = 0; a < COLS; a++) {
      const sx = ((a + 0.5) / COLS * 2 - 1) * tx;
      const d = [f[0] + r[0] * sx + up[0] * sy, f[1] + r[1] * sx + up[1] * sy, f[2] + r[2] * sx + up[2] * sy], dl = len(d);
      const hit = scene.raycast(p, d);
      if (hit === Infinity) { v[g]++; continue; }
      if (hit < L.nearDist) n[g]++;
      const dy = d[1] / dl * hit;
      if (dy > 0 && dy < L.overheadHeight) {
        const hx = p[0] + d[0] / dl * hit, hy = p[1] + dy, hz = p[2] + d[2] / dl * hit;
        let free = true;
        for (let k = 1; k <= under && free; k++) free = !scene.solidAt(hx, hy - k * vox, hz);
        if (free) o[g]++;
      }
    }
  }
  const per = COLS * BAND, pc = c => [100 * (c[0] + c[1] + c[2]) / (3 * per), 100 * c[0] / per, 100 * c[1] / per, 100 * c[2] / per];
  return { void: pc(v), near: pc(n), over: pc(o) };
}

/** How far a view is over its limits: the largest value / limit, and which one. `which` picks the checks. */
function viewRatio(m, L, which) {
  let best = { ratio: 0, kind: null, band: 0, value: 0, limit: 1 };
  const take = (kind, band, value, limit) => { const ratio = value / limit; if (ratio > best.ratio) best = { ratio, kind, band, value, limit }; };
  if (which.void) { take('void', 0, m.void[0], L.voidMax); for (let b = 1; b < 4; b++) take('void', b, m.void[b], L.voidBandMax); }
  if (which.near) { take('near', 0, m.near[0], L.nearMax); for (let b = 1; b < 4; b++) take('near', b, m.near[b], L.nearBandMax); }
  if (which.over) for (let b = 1; b < 4; b++) take('over', b, m.over[b], L.overheadMax);
  return best;
}

/** Cyclic runs of truthy flags, merging runs separated by at most `gap` falsy entries. -> [{ start, count }] */
function runs(flags, gap = 0) {
  const n = flags.length;
  let first = -1;
  for (let i = 0; i < n; i++) if (!flags[i]) { first = i; break; }
  if (first < 0) return n ? [{ start: 0, count: n }] : [];
  const out = [];
  let start = -1, last = -1;
  for (let k = 1; k <= n; k++) {
    const i = (first + k) % n;
    if (!flags[i]) continue;
    if (start >= 0 && k - last - 1 <= gap) { last = k; continue; }
    if (start >= 0) out.push({ start: (first + start) % n, count: last - start + 1 });
    start = last = k;
  }
  if (start >= 0) out.push({ start: (first + start) % n, count: last - start + 1 });
  if (out.length > 1 && gap > 0) {                       // the last run may join the first across the wrap
    const a = out[0], z = out[out.length - 1], between = ((a.start - (z.start + z.count)) % n + n) % n;
    if (between <= gap) { out.pop(); a.count += z.count + between; a.start = z.start; }
  }
  return out;
}

// ---------------------------------------------------------------- the check

/**
 * @param {object} compiled   { pose(u), duration, fps?, frames?, aspect?, name?, sAt?, limits?, flight? }
 * @param {object} scene      from sceneFromBuffers / loadScene
 * @param {object} [limitsArg] overrides; see the table at the top of this file
 */
export function checkFlight(compiled, scene, limitsArg = {}) {
  if (!compiled || typeof compiled.pose !== 'function' || !(compiled.duration > 0)) throw new Error('checkFlight needs { pose(u), duration } (and usually fps)');
  const duration = compiled.duration, fps = compiled.fps > 0 ? compiled.fps : 30;
  const N = compiled.frames >= 4 ? compiled.frames : Math.max(4, Math.round(duration * fps));
  const dt = duration / N, rate = 1 / dt;
  const aspect = compiled.aspect > 0 ? compiled.aspect : 1.6;
  const { limits: L, unknown } = resolveLimits(scene, { duration, frames: N }, compiled.limits, limitsArg);
  const emptyBackground = (limitsArg?.emptyBackground ?? compiled.emptyBackground ?? compiled.flight?.emptyBackground) === true;
  const LV = emptyBackground ? { ...L, voidMax: L.voidEmptyMax, voidBandMax: Infinity } : L;   // the limits the view checks apply
  const sAt = typeof compiled.sAt === 'function' ? u => compiled.sAt(u) : u => u;
  const hasS = typeof compiled.sAt === 'function', axis = hasS ? 's' : 'u';
  const look = compiled.flight?.look ?? null;

  // ---- every frame: pose, clearance, motion
  const P = [], T = [], F = [], FOV = new Float64Array(N), tdist = new Float64Array(N), clear = new Float64Array(N), outside = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const q = compiled.pose(i / N);
    if (!q || ![...(q.p ?? [NaN]), ...(q.t ?? [NaN])].every(Number.isFinite) || q.p.length !== 3 || q.t.length !== 3) throw new Error(`pose(${r4(i / N)}) is not { p: [x, y, z], t: [x, y, z], fov }: got ${JSON.stringify(q)}`);
    const d = sub(q.t, q.p), dl = len(d);
    P.push(q.p); T.push(q.t); tdist[i] = dl; FOV[i] = Number.isFinite(q.fov) ? q.fov : 60;
    F.push(dl > 1e-12 ? [d[0] / dl, d[1] / dl, d[2] / dl] : (F[i - 1] ?? [0, 0, -1]));
    clear[i] = scene.clearance(q.p);
    let out = 0;
    for (let k = 0; k < 3; k++) out = Math.max(out, scene.lo[k] - q.p[k], q.p[k] - scene.hi[k]);
    outside[i] = out;
  }
  const nx = i => (i + 1) % N, pv = i => (i - 1 + N) % N;
  /** Motion numbers of N camera positions and unit look directions, one per frame, taken as a loop. */
  const motionOf = (P, F) => {
    const step = new Float64Array(N), V = [], W = [], ang = new Float64Array(N);   // i -> i + 1
    let pathLength = 0;
    for (let i = 0; i < N; i++) {
      const d = sub(P[nx(i)], P[i]);
      step[i] = len(d); pathLength += step[i]; V.push([d[0] * rate, d[1] * rate, d[2] * rate]);
      const c = cross(F[i], F[nx(i)]), cl = len(c), a = Math.atan2(cl, dot(F[i], F[nx(i)])) * DEG;
      ang[i] = a; W.push(cl > 1e-15 ? [c[0] / cl * a * rate, c[1] / cl * a * rate, c[2] / cl * a * rate] : [0, 0, 0]);
    }
    const meanSpeed = pathLength / duration, moving = meanSpeed > 1e-9 * (scene.scale || 1);
    const speed = step.map(s => s * rate), turnRate = ang.map(a => a * rate);
    const A = V.map((v, i) => sub(v, V[pv(i)]).map(c => c * rate));               // acceleration at frame i
    const accel = new Float64Array(N), jerk = new Float64Array(N), turnAccel = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      accel[i] = moving ? len(A[i]) / meanSpeed : 0;
      jerk[i] = moving ? len(sub(A[nx(i)], A[i])) * rate / meanSpeed : 0;
      turnAccel[i] = len(sub(W[i], W[pv(i)])) * rate;
    }
    return { step, V, W, ang, pathLength, meanSpeed, speed, turnRate, A, accel, jerk, turnAccel };
  };
  const { step, V, ang, pathLength, meanSpeed, speed, turnRate, A, accel, jerk, turnAccel } = motionOf(P, F);

  // ---- seam: the step from the last frame back to the first, against the steps either side of it
  const seamOf = (arr, floor) => {
    const s = arr[N - 1], nb = (arr[N - 2] + arr[0]) / 2;
    return s <= floor && nb <= floor ? 1 : s / Math.max(nb, floor * 1e-3, 1e-300);
  };
  const fovStep = Float64Array.from({ length: N }, (_, i) => Math.abs(FOV[nx(i)] - FOV[i]));
  const seam = { position: seamOf(step, 1e-6 * (scene.scale || 1)), look: seamOf(ang, 0.01), fov: seamOf(fovStep, 0.02) };
  // A path that runs continuously into pose(0) is closed, and an uneven step there is ordinary motion, which turn
  // and accel judge. Approach from just before the seam: pose(1) itself proves nothing when pose wraps u.
  let closed = false;
  try {
    const a = compiled.pose(0), b = compiled.pose(1 - 1e-7), da = sub(a.t, a.p), db = sub(b.t, b.p);
    const mean = arr => arr.reduce((x, y) => x + y, 0) / N;
    closed = len(sub(a.p, b.p)) <= Math.max(0.01 * mean(step), 1e-9 * (scene.scale || 1))
      && Math.atan2(len(cross(da, db)), dot(da, db)) * DEG <= Math.max(0.01 * mean(ang), 1e-4)
      && Math.abs((a.fov ?? 60) - (b.fov ?? 60)) <= 1e-3;
  } catch { closed = false; }
  const seamBad = closed ? [] : Object.entries(seam).filter(([, r]) => r > L.seamRatioMax || r < 1 / L.seamRatioMax);
  const seamRatio = Object.values(seam).reduce((a, r) => (Math.abs(Math.log(Math.max(r, 1e-9))) > Math.abs(Math.log(Math.max(a, 1e-9))) ? r : a), 1);
  const skip = new Uint8Array(N);                                                  // frames whose motion numbers the seam jump explains
  if (seamBad.length) for (const i of [N - 2, N - 1, 0]) skip[i] = 1;

  // ---- view samples
  const K = L.viewSamples, vIdx = Array.from({ length: K }, (_, k) => Math.min(N - 1, Math.round(k * N / K)));
  const views = vIdx.map(i => castView(scene, P[i], F[i], FOV[i], aspect, L));

  const failures = [], warnings = [];
  const uOf = i => i / N, tOf = i => i * dt;
  const span = (startU, countU) => {                  // in fractions of the loop
    const uFrom = r4(startU), uTo = countU >= 1 ? 1 : r4((startU + countU) % 1);
    const sFrom = r4(sAt(uFrom)), sTo = countU >= 1 ? 1 : r4(sAt(uTo));
    return { uFrom, uTo, sFrom, sTo };
  };
  const short = sp => ((sp.uTo - sp.uFrom) % 1 + 1) % 1 < 0.02 && !(sp.uFrom === 0 && sp.uTo === 1);
  const where = sp => {
    const d = short(sp) ? 3 : 2, t = v => (short(sp) ? r2(v * duration) : r1(v * duration));
    return `u ${sp.uFrom.toFixed(d)}..${sp.uTo.toFixed(d)} (${t(sp.uFrom)}..${t(sp.uTo)} s)${sp.uTo < sp.uFrom ? ', across the seam' : ''}`;
  };
  const srange = sp => `${axis} ${sp.sFrom.toFixed(short(sp) ? 3 : 2)}..${sp.sTo.toFixed(short(sp) ? 3 : 2)}`;
  const secs1 = v => `${v < 1 ? r2(v) : r1(v)} s`;
  const at = i => ({ u: r4(uOf(i)), s: r4(sAt(uOf(i))), seconds: r2(tOf(i)), p: P[i].map(r3) });
  const push = (list, o) => list.push(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)));

  /**
   * Turn a per-frame ratio (value / limit) into failures and warnings.
   * ratio > 1 fails, ratio > warnAt warns; a warning run that contains a failure is only its shoulder and is dropped.
   */
  const judge = (ratio, { gap, warnTier = true, describe }) => {
    const n = ratio.length, unit = duration / n, tier = warnTier ? L.warnAt : 1;
    const failRuns = runs(Array.from(ratio, r => r > 1), gap);
    const covered = new Uint8Array(n);
    for (const run of failRuns) {
      for (let k = 0; k < run.count; k++) covered[(run.start + k) % n] = 1;
      describe(run, unit, true);
    }
    if (!warnTier) return;
    for (const run of runs(Array.from(ratio, r => r > tier), gap)) {
      let hasFail = false;
      for (let k = 0; k < run.count; k++) if (covered[(run.start + k) % n]) { hasFail = true; break; }
      if (!hasFail) describe(run, unit, false);
    }
  };
  const worstIn = (run, n, value) => { let w = run.start; for (let k = 0; k < run.count; k++) { const i = (run.start + k) % n; if (value(i) > value(w)) w = i; } return w; };

  // ---- bounds (a warning: nothing is known out there, which is not the same as forbidden)
  judge(Array.from(outside, o => (o > 0 ? 2 : 0)), { gap: 2, warnTier: false, describe(run, unit) {
    const w = worstIn(run, N, i => outside[i]), sp = span(uOf(run.start), run.count / N);
    push(warnings, { check: 'bounds', ...sp, seconds: r2(run.count * unit), worst: r3(outside[w]), worstAt: at(w),
      message: `camera is outside the scene grid by up to ${fmt(outside[w])} for ${secs1(run.count * unit)}, ${where(sp)}; furthest at ${vec(P[w])}`,
      suggestion: `nothing is known outside the grid (x ${fmt(scene.lo[0])}..${fmt(scene.hi[0])}, y ${fmt(scene.lo[1])}..${fmt(scene.hi[1])}, z ${fmt(scene.lo[2])}..${fmt(scene.hi[2])}), so clearance over ${srange(sp)} only counts what is inside it. Fine for an orbit standing off an isolated object; if splats could lie out there (faint or far ones are left out of the grid), look at this stretch with flight preview or flight shots` });
  } });

  // ---- collision
  const reach = Math.max(10 * L.clearanceMin, 0.25 * (scene.scale || 1));
  /** The smallest single shift (sideways, up or down) that gives every frame of the run comfortable clearance. */
  const clearShift = run => {
    const idx = Array.from({ length: Math.min(run.count, 16) }, (_, j) => (run.start + Math.round(j * (run.count - 1) / Math.max(1, Math.min(run.count, 16) - 1))) % N);
    const want = L.clearanceMin * 1.25, h = Math.SQRT1_2;
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [h, 0, h], [h, 0, -h], [-h, 0, h], [-h, 0, -h], [0, 1, 0], [0, -1, 0]];
    for (let r = scene.vox / 2; r <= reach; r += scene.vox / 2) {
      let best = null, bc = want;
      for (const d of dirs) {
        let c = Infinity;
        for (const i of idx) { c = Math.min(c, scene.clearance([P[i][0] + d[0] * r, P[i][1] + d[1] * r, P[i][2] + d[2] * r])); if (c < bc) break; }
        if (c >= bc) { bc = c; best = [d[0] * r, d[1] * r, d[2] * r]; }
      }
      if (best) return best.map(r2);
    }
    return null;
  };
  judge(Array.from(clear, c => L.clearanceMin / Math.max(c, L.clearanceMin * 1e-3)), { gap: 2, describe(run, unit, fail) {
    const w = worstIn(run, N, i => -clear[i]), sp = span(uOf(run.start), run.count / N), secs = run.count * unit;
    if (!fail) {
      return push(warnings, { check: 'collision', ...sp, seconds: r2(secs), worst: r3(clear[w]), worstAt: at(w),
        message: `camera comes within ${fmt(clear[w])} of a surface (limit ${fmt(L.clearanceMin)}) at ${vec(P[w])}, ${where(sp)}` });
    }
    const move = clearShift(run);
    const how = !move ? '' : move[1] ? `${move[1] > 0 ? 'raise' : 'lower'} the camera by ${fmt(Math.abs(move[1]))}` : `move the track by x ${signed(move[0])}, z ${signed(move[2])}`;
    push(failures, { check: 'collision', ...sp, seconds: r2(secs), worst: r3(clear[w]), worstAt: at(w),
      message: clear[w] <= 0
        ? `camera passes through a solid; it is inside or closer than ${fmt(L.clearanceMin)} for ${secs1(secs)}, ${where(sp)}; first inside at ${vec(P[w])}`
        : `camera is ${fmt(clear[w])} from a surface (limit ${fmt(L.clearanceMin)}) for ${secs1(secs)}, ${where(sp)}; closest at ${vec(P[w])}`,
      suggestion: move
        ? `${how} over ${srange(sp)}: the smallest single shift that clears the whole stretch by ${fmt(L.clearanceMin * 1.25)}`
        : `no shift up to ${fmt(reach)} clears this stretch: route ${srange(sp)} of the track somewhere else (flight map and flight probe show the free space)`,
      fix: move ? { move } : undefined });
  } });

  // ---- trying a suggested value: the flight compiled again with one field raised
  const motionRatio = (list) => Array.from({ length: N }, (_, i) => (skip[i] ? 0 : Math.max(...list.map(([v, lim]) => v[i] / lim))));
  const pitchOf = f => Math.asin(Math.max(-1, Math.min(1, f[1]))) * DEG;
  const flipRatio = (dist, F) => Array.from({ length: N }, (_, i) => (dist[i] < L.lookDistMin || Math.abs(pitchOf(F[i])) > L.lookPitchMax ? 2 : 0));
  const tried = new Map();
  const tryFlight = (key, patch) => {                 // the per-frame ratios of the changed flight, or null when it cannot be made
    if (typeof compiled.variant !== 'function') return null;
    if (!tried.has(key)) {
      let out = null;
      try {
        const c = compiled.variant(patch), P2 = [], F2 = [], dist = new Float64Array(N);
        for (let i = 0; i < N; i++) {
          const q = c.pose(i / N), d = sub(q.t, q.p), dl = len(d);
          P2.push(q.p); dist[i] = dl; F2.push(dl > 1e-12 ? [d[0] / dl, d[1] / dl, d[2] / dl] : (F2[i - 1] ?? [0, 0, -1]));
        }
        const m = motionOf(P2, F2);
        out = { turn: motionRatio([[m.turnRate, L.turnRateMax], [m.turnAccel, L.turnAccelMax]]), accel: motionRatio([[m.accel, L.accelMax], [m.jerk, L.jerkMax]]), lookFlip: flipRatio(dist, F2) };
      } catch { out = null; }
      tried.set(key, out);
    }
    return tried.get(key);
  };
  /**
   * The smallest of `steps` x `now` (up to `max`) of one flight field at which `run` passes `check`: over the
   * run and half a second either side the ratio stays under 0.9 of `tier`, and no frame elsewhere is worse than the
   * worst one elsewhere was (`old` is the ratio now).
   */
  const raise = (check, key, now, steps, max, patchOf, run, old, tier = 1) => {
    const pad = Math.max(2, Math.round(fps / 2)), inRun = i => ((i - run.start + pad) % N + N) % N < run.count + 2 * pad;
    const goal = 0.9 * tier;
    let rest = goal;
    for (let i = 0; i < N; i++) if (!inRun(i)) rest = Math.max(rest, old[i]);
    let last = now;
    for (const k of steps) {
      const v = Math.min(max, Number((now * k).toPrecision(2)));
      if (!(v > last)) continue;
      last = v;
      const r = tryFlight(`${key}=${v}`, patchOf(v))?.[check];
      if (!r) return null;
      if (r.every((x, i) => x <= (inRun(i) ? goal : rest) + 1e-9)) return v;
    }
    return null;
  };
  const raiseLead = (check, run, old, tier) => (look?.mode === 'ahead' ? raise(check, 'lead', look.lead, [1.5, 2, 3, 4], 0.5, v => ({ look: { ...look, lead: v } }), run, old, tier) : null);
  // look.pan turns the view away from the travel, so "ahead" need not face along the track: the lead then sets the
  // heading the pan is added to, and a pan profile can itself be what swings the view.
  const panned = look?.mode === 'ahead' && (Array.isArray(look.pan) || (look.pan ?? 0) !== 0);
  /** Does `run` (and half a second either side) pass `check` once the flight is compiled again with `patch`? */
  const clears = (check, key, patch, run, tier = 1) => {
    const r = tryFlight(key, patch)?.[check], pad = Math.max(2, Math.round(fps / 2));
    if (!r) return false;
    for (let k = -pad; k < run.count + pad; k++) if (r[((run.start + k) % N + N) % N] > 0.9 * tier + 1e-9) return false;
    return true;
  };

  // ---- lookFlip
  const pitchDeg = F.map(pitchOf), flips = flipRatio(tdist, F);
  judge(flips, { gap: 2, warnTier: false, describe(run, unit) {
    const close = worstIn(run, N, i => -tdist[i]), steep = worstIn(run, N, i => Math.abs(pitchDeg[i])), sp = span(uOf(run.start), run.count / N);
    const byDist = tdist[close] < L.lookDistMin;
    let swing = 0;
    for (let k = 0; k < run.count; k++) swing += ang[(run.start + k) % N];
    const lead = byDist ? raiseLead('lookFlip', run, flips) : null;
    push(failures, { check: 'lookFlip', ...sp, seconds: r2(run.count * unit), worst: byDist ? r3(tdist[close]) : r1(pitchDeg[steep]), worstAt: at(byDist ? close : steep),
      message: byDist
        ? `the look target passes ${fmt(tdist[close])} from the camera (limit ${fmt(L.lookDistMin)}) at ${vec(P[close])}, ${where(sp)}; the view swings ${Math.round(swing)} degrees in ${secs1(run.count * unit)}`
        : `the camera looks ${Math.abs(Math.round(pitchDeg[steep]))} degrees ${pitchDeg[steep] > 0 ? 'up' : 'down'} (limit ${L.lookPitchMax}), ${where(sp)}; this close to vertical the image spins about the view axis`,
      suggestion: byDist
        ? (look?.mode === 'ahead' ? `raise look.lead (now ${look.lead})${lead ? ` to about ${lead}` : ''} so the target stays ${panned ? 'clear' : 'ahead'} of the camera, or keep the track from doubling back on itself over ${srange(sp)}`
          : `move the look target at least ${fmt(L.lookDistMin * 3)} away from the track near ${vec(P[close])}, or route the track around it`)
        : `keep the pitch within ${L.lookPitchMax} degrees: move the look target further away horizontally over ${srange(sp)}`,
      fix: lead ? { lead } : undefined });
  } });

  // ---- turn
  const turnRatio = motionRatio([[turnRate, L.turnRateMax], [turnAccel, L.turnAccelMax]]);
  judge(turnRatio, { gap: 2, describe(run, unit, fail) {
    const wr = worstIn(run, N, i => turnRate[i]), wa = worstIn(run, N, i => turnAccel[i]), sp = span(uOf(run.start), run.count / N), secs = run.count * unit;
    const byRate = turnRate[wr] / L.turnRateMax >= turnAccel[wa] / L.turnAccelMax, w = byRate ? wr : wa;
    const bits = [];
    if (turnRate[wr] > L.turnRateMax * (fail ? 1 : L.warnAt)) bits.push(`turns at up to ${Math.round(turnRate[wr])} deg/s (limit ${L.turnRateMax})`);
    if (turnAccel[wa] > L.turnAccelMax * (fail ? 1 : L.warnAt)) bits.push(`changes its turn rate at up to ${Math.round(turnAccel[wa])} deg/s2 (limit ${L.turnAccelMax})`);
    // Turn rate falls as 1 / duration and its rate of change as 1 / duration squared, so the one further over its limit
    // is not always the one that needs the longer flight: both must come under. A warning is cleared at warnAt x the limit.
    const tier = fail ? 1 : L.warnAt, need = duration * Math.max(turnRate[wr] / (L.turnRateMax * tier), Math.sqrt(turnAccel[wa] / (L.turnAccelMax * tier)));
    const longer = Math.ceil(need * 1.05), toLead = raiseLead('turn', run, turnRatio, tier);
    const lead = look?.mode === 'ahead' ? `raise look.lead (now ${look.lead})${toLead ? ` to about ${toLead}` : ''} so the ${panned ? 'heading look.pan turns from cuts the corner (the view shifts with it)' : 'look direction cuts the corner'}, ` : '';
    // A pan profile that swings: the stretch passes once the pan is held still, so the track is not the cause.
    const swing = fail && look?.mode === 'ahead' && Array.isArray(look.pan) && clears('turn', 'pan=held', { look: { ...look, pan: 0 } }, run);
    const pan = swing ? `flatten look.pan around s ${sAt(uOf(w)).toFixed(2)} (bring the profile's values closer together, or its keys further apart), ` : '';
    const bend = swing || compiled.flight?.track?.circle ? '' : `widen the bend near x ${fmt(P[w][0])}, z ${fmt(P[w][2])}, `;
    push(fail ? failures : warnings, { check: 'turn', ...sp, seconds: r2(secs), worst: Math.round(byRate ? turnRate[wr] : turnAccel[wa]), worstAt: at(w),
      message: `the look direction ${bits.join(' and ')} for ${secs1(secs)}, ${where(sp)}; worst at ${vec(P[w])}`,
      suggestion: fail ? `${pan}${swing && !toLead ? '' : lead}${lead ? '' : 'move the look target more gently, '}${bend}or lengthen the duration to about ${longer} s (now ${duration})` : undefined,
      fix: { duration: longer, ...(toLead ? { lead: toLead } : {}) } });
  } });

  // ---- accel
  // Name the part of the acceleration that dominates, so the suggestion is about the real cause:
  //   height  vertical: the camera height changing (ground following, or a height profile)
  //   bend    horizontal, across the direction of travel: the track's curvature
  //   speed   horizontal, along the direction of travel: the speed changing (a slow zone)
  const flight = compiled.flight ?? null, slowZones = flight?.speed?.slow ?? [], circle = flight?.track?.circle ?? null;
  const split = (a, v) => {
    const vh = Math.hypot(v[0], v[2]), along = vh > 1e-12 ? (a[0] * v[0] + a[2] * v[2]) / vh : 0;
    const across = Math.sqrt(Math.max(0, a[0] * a[0] + a[2] * a[2] - along * along)), parts = { height: Math.abs(a[1]), bend: across, speed: Math.abs(along) };
    const cause = parts.height >= parts.bend && parts.height >= parts.speed ? 'height' : parts.bend >= parts.speed ? 'bend' : 'speed';
    return { cause, parts, vh };
  };
  const zoneAt = (sv, tol = 0.02) => slowZones.findIndex(z => { const l = ((z.to - z.from) % 1 + 1) % 1 || 1; return ((sv - z.from + tol) % 1 + 1) % 1 <= l + 2 * tol; });
  const accelRatio = motionRatio([[accel, L.accelMax], [jerk, L.jerkMax]]);
  judge(accelRatio, { gap: 2, describe(run, unit, fail) {
    const wa = worstIn(run, N, i => accel[i]), wj = worstIn(run, N, i => jerk[i]), sp = span(uOf(run.start), run.count / N), secs = run.count * unit;
    const byAccel = accel[wa] / L.accelMax >= jerk[wj] / L.jerkMax, w = byAccel ? wa : wj;
    const tier = fail ? 1 : L.warnAt, bits = [];
    if (accel[wa] > L.accelMax * tier) bits.push(`acceleration is up to ${fmt(accel[wa])} x the mean speed per second (limit ${L.accelMax})`);
    if (jerk[wj] > L.jerkMax * tier) bits.push(`acceleration jumps by up to ${fmt(jerk[wj])} x the mean speed per second squared (limit ${L.jerkMax})`);
    // Relative to the mean speed, acceleration falls as 1 / duration and jerk as 1 / duration squared; both must come
    // under their limits. A warning is cleared at warnAt x the limit.
    const over = Math.max(accel[wa] / (L.accelMax * tier), Math.sqrt(jerk[wj] / (L.jerkMax * tier)));
    const fix = { cause: undefined, duration: Math.ceil(duration * over * 1.05) };
    const longer = `lengthen the duration to about ${fix.duration} s (now ${duration})`;
    const { cause, parts, vh } = split(byAccel ? A[w] : sub(A[nx(w)], A[w]), V[w]);
    const total = Math.hypot(parts.height, parts.bend, parts.speed) || 1, share = Math.round(100 * parts[cause] * parts[cause] / (total * total));
    const sW = sAt(uOf(w)), here = `${axis} ${sW.toFixed(short(sp) ? 3 : 2)}`, xz = `x ${fmt(P[w][0])}, z ${fmt(P[w][2])}`;
    let why, suggestion;
    if (cause === 'height') {
      let lo = Infinity, hi = -Infinity;
      const half = Math.min(Math.floor(N / 2), Math.round(fps));                 // a second either side of the worst frame
      for (let k = -half; k <= half; k++) { const y = P[((w + k) % N + N) % N][1]; lo = Math.min(lo, y); hi = Math.max(hi, y); }
      why = `vertical: the camera height ranges over ${fmt(hi - lo)} (${fmt(lo)}..${fmt(hi)}) within a second either side`;
      const h = flight?.height, ways = [];
      if (h?.mode === 'aboveGround') {
        const smooth = raise('accel', 'smooth', h.smooth || 0.01, [1.5, 2, 3, 4, 6, 8, Infinity], 0.25, v => ({ height: { ...h, smooth: v } }), run, accelRatio, tier);
        if (smooth) fix.heightSmooth = smooth;
        ways.push(`raise height.smooth (now ${h.smooth})${smooth ? ` to about ${smooth}` : ''} so the camera rides over the ground under the track near ${xz} instead of following it`, 'use height.mode "absolute"');
      }
      if (h?.profile) ways.push(`flatten height.profile around s ${sW.toFixed(2)} (bring its values closer together, or its keys further apart)`);
      if (!h) ways.push(`make the climb or drop near ${xz} gentler`);
      else if (!ways.length) ways.push(`keep the height steadier near ${xz}`);
      suggestion = `the camera height changes too fast at ${here}: ${[...ways, longer].join(', or ')}`;
    } else if (cause === 'bend') {
      const radius = vh * vh / Math.max(parts.bend, 1e-12);
      why = byAccel ? `sideways: the path turns on a radius of about ${fmt(radius)}` : 'sideways: the curvature of the path changes abruptly';
      if (circle) {
        // On a circle, sideways acceleration / speed is just the orbit rate: only the time taken changes it.
        const faster = zoneAt(sW) < 0 && slowZones.length ? ', or bring the slow zones\' factors closer to 1 (they make the rest of the circle faster)' : '';
        suggestion = `the circle is flown too fast at ${here} (a wider radius does not help: sideways acceleration relative to speed is the orbit rate): ${longer}${faster}`;
      } else if (byAccel) {
        const pts = flight?.track?.points ? ' (move the track points there apart)' : '';
        suggestion = `the bend near ${xz} has a radius of about ${fmt(radius)}; open it to about ${fmt(radius * over * 1.1)}${pts}, or ${longer}`;
      } else {
        const pts = flight?.track?.points ? 'space the track points more evenly there' : 'make the path curve more gradually there';
        suggestion = `smooth the kink near ${xz} (${srange(sp)}): ${pts}, or ${longer}`;
      }
    } else {
      why = byAccel ? 'along the path: the speed is changing' : 'along the path: the speed steps';
      const zi = zoneAt(sW), z = slowZones[zi];
      if (z) {
        suggestion = `the speed ${byAccel ? 'changes too fast' : 'steps'} near ${here}, inside speed.slow[${zi}] (${z.from}..${z.to}, factor ${z.factor}, ease ${z.ease}): ${[z.ease < 0.5 ? 'raise its ease (0.5 at most)' : null, 'make the zone longer', 'bring its factor closer to 1', longer].filter(Boolean).join(', or ')}`;
      } else {
        suggestion = `the speed ${byAccel ? 'changes too fast' : 'steps'} near ${here}: ${flight ? '' : 'ease the change over a longer stretch, or '}${longer}`;
      }
    }
    push(fail ? failures : warnings, { check: 'accel', cause, ...sp, seconds: r2(secs), worst: r2(byAccel ? accel[wa] : jerk[wj]), worstAt: at(w),
      message: `${bits.join(' and ')} for ${secs1(secs)}, ${where(sp)}; worst at ${vec(P[w])}, ${share} % of it ${why}`, suggestion: fail ? suggestion : undefined,
      fix: { ...fix, cause } });
  } });

  // ---- seam
  if (seamBad.length) {
    const gap = len(sub(P[0], P[N - 1])), bits = seamBad.map(([k, r]) => {
      const v = k === 'position' ? `${fmt(step[N - 1])} against ${fmt((step[N - 2] + step[0]) / 2)} for the frames either side`
        : k === 'look' ? `${fmt(ang[N - 1])} degrees against ${fmt((ang[N - 2] + ang[0]) / 2)}` : `${fmt(fovStep[N - 1])} degrees of fov against ${fmt((fovStep[N - 2] + fovStep[0]) / 2)}`;
      return `${k} steps ${v} (${fmt(r)} x)`;
    });
    push(failures, { check: 'seam', uFrom: r4((N - 1) / N), uTo: 0, sFrom: r4(sAt((N - 1) / N)), sTo: 0, seconds: r2(dt), worst: r2(seamRatio), worstAt: at(0),
      message: `the loop does not close smoothly: from the last frame to the first, ${bits.join('; ')} (limit ${L.seamRatioMax} x)`,
      suggestion: seamRatio > 1
        ? `make pose(u) periodic so pose(1) equals pose(0): the last frame is ${fmt(gap)} from the first, where one frame of travel is about ${fmt((step[N - 2] + step[0]) / 2)}`
        : 'the last frame repeats the first: sample u in [0, 1) so the frame at u = 1 is not rendered twice' });
  }

  // ---- void and blocked (view samples)
  const viewAt = (k, o = {}) => {                       // the view at sample k with the look tilted and/or the camera moved up
    const i = vIdx[k], p = o.dy ? [P[i][0], P[i][1] + o.dy, P[i][2]] : P[i];
    return castView(scene, p, tilt(F[i], o.pitch ?? 0), FOV[i], aspect, L);
  };
  const ALL = { void: true, near: true, over: true };
  /**
   * The smallest pitch change, and the smallest height change, that brings every sample of the run under the
   * failing check's limits (with a margin) without pushing the other view checks over theirs.
   */
  const viewFix = (run, which, preferDown) => {
    const ks = Array.from({ length: run.count }, (_, j) => (run.start + j) % K);
    const some = ks.length <= 9 ? ks : Array.from({ length: 9 }, (_, j) => ks[Math.round(j * (ks.length - 1) / 8)]);
    const others = Object.fromEntries(Object.keys(ALL).filter(k => !which[k]).map(k => [k, true]));
    const base = new Map(ks.map(k => [k, viewRatio(views[k], LV, others).ratio]));
    const MARGIN = 0.9;                                 // aim a little under the limit, so the fix holds between samples
    const trial = (list, o) => {                        // the failing check's worst value / limit, and whether another check broke
      let ratio = 0, broke = false;
      for (const k of list) {
        const m = viewAt(k, o);
        ratio = Math.max(ratio, viewRatio(m, LV, which).ratio);
        broke ||= viewRatio(m, LV, others).ratio > Math.max(1, base.get(k));
      }
      return { ratio, ok: ratio <= MARGIN && !broke };
    };
    const clearOk = (list, dy) => list.every(k => { const p = P[vIdx[k]]; return scene.clearance([p[0], p[1] + dy, p[2]]) >= L.clearanceMin; });
    const out = { pitch: null, height: null, best: null };
    const first = preferDown ? -1 : 1;
    pitch: for (let a = 2; a <= 60; a += a < 30 ? 2 : 5) for (const sign of [first, -first]) {
      const o = { pitch: sign * a }, t = trial(some, o);
      if (!out.best || t.ratio < out.best.ratio) out.best = { pitch: o.pitch, ratio: t.ratio };
      if (t.ok && trial(ks, o).ok) { out.pitch = o.pitch; break pitch; }
    }
    height: for (const m of [0.5, 1, 1.5, 2, 3, 4, 6]) for (const sign of [first, -first]) {
      const dy = sign * m * L.clearanceMin;
      if (clearOk(some, dy) && trial(some, { dy }).ok && clearOk(ks, dy) && trial(ks, { dy }).ok) { out.height = +dy.toPrecision(3); break height; }
    }
    return out;
  };
  const viewSuggestion = (run, sp, which, preferDown, wk) => {
    const fix = viewFix(run, which, preferDown), i = vIdx[wk], bits = [], out = {};
    if (fix.pitch !== null) {
      const dir = fix.pitch < 0 ? 'down' : 'up', a = Math.abs(fix.pitch);
      const e0 = pitchDeg[i] / DEG, e1 = Math.max(-89, Math.min(89, pitchDeg[i] + fix.pitch)) / DEG, drop = tdist[i] * Math.cos(e0) * (Math.tan(e1) - Math.tan(e0));
      let how = `move the look target ${dir} by about ${fmt(Math.abs(drop))}`;
      if (look?.mode === 'ahead') {
        how = typeof look.pitch === 'number'
          ? `look.pitch ${look.pitch} -> ${look.pitch + fix.pitch}, or a profile [[s, pitch], ...] to change only this stretch`
          : `${fix.pitch < 0 ? 'lower' : 'raise'} the look.pitch profile by ${a} there`;
      }
      bits.push(`pitch ${dir} about ${a} degrees over ${srange(sp)} (${how})`);
      out.pitchDelta = fix.pitch;
    }
    if (fix.height !== null) { bits.push(`${fix.height < 0 ? 'lower' : 'raise'} the camera by about ${fmt(Math.abs(fix.height))} there`); out.heightDelta = fix.height; }
    if (bits.length) return { suggestion: bits.join(', or '), fix: out };
    return { suggestion: `no pitch change up to 60 degrees or height change up to ${fmt(6 * L.clearanceMin)} clears it (the best, pitch ${fix.best.pitch < 0 ? 'down' : 'up'} ${Math.abs(fix.best.pitch)}, leaves it at ${Math.round(fix.best.ratio * 100)} % of the limit): move ${srange(sp)} of the track, or aim at something solid with look.mode "subject"` };
  };
  const bandName = b => (b === 0 ? 'the frame' : `the ${BANDS[b - 1]} third of the frame`);
  const viewCheck = (check, which, text, preferDown) => {
    const key = check === 'void' ? 'void' : check === 'blocked' ? 'near' : 'over';
    const limWhole = check === 'void' ? LV.voidMax : check === 'blocked' ? LV.nearMax : Infinity;
    const limBand = check === 'void' ? LV.voidBandMax : check === 'blocked' ? LV.nearBandMax : LV.overheadMax;
    const ratios = views.map(m => viewRatio(m, LV, which));
    judge(ratios.map(r => r.ratio), { gap: 1, warnTier: check !== 'overhead', describe(run, unit, fail) {
      const wk = worstIn(run, K, k => ratios[k].ratio), secs = run.count * unit, i = vIdx[wk], m = views[wk][key];
      const sp = span(uOf(vIdx[run.start]), Math.min(1, run.count / K));
      const brief = secs < L.viewMinSeconds;
      if (!fail && brief) return;                                                 // a short, mild stretch is not worth a line
      // Lead with the worst third; fall back to the whole frame when no third is over on its own.
      const tier = fail ? 1 : L.warnAt, b = m[3] >= m[2] && m[3] >= m[1] ? 3 : m[2] >= m[1] ? 2 : 1;
      const bandOver = m[b] > limBand * tier, wholeOver = m[0] > limWhole * tier, lead = bandOver || !wholeOver ? b : 0;
      const head = `${Math.round(m[lead])} % of ${bandName(lead)} ${text} (limit ${lead ? limBand : limWhole} %${check === 'void' && emptyBackground ? ', with emptyBackground' : ''})${lead && wholeOver ? `, and ${Math.round(m[0])} % of the whole frame (limit ${limWhole} %)` : ''}`;
      const base = { check: check === 'overhead' ? 'blocked' : check, kind: check === 'void' ? undefined : check === 'overhead' ? 'overhead' : 'near',
        ...sp, seconds: r2(secs), worst: Math.round(m[lead]), worstAt: at(i), band: ['all', 'bottom', 'mid', 'top'][lead],
        view: { all: Math.round(m[0]), top: Math.round(m[3]), mid: Math.round(m[2]), bottom: Math.round(m[1]) } };
      if (fail && !brief) {
        let tight = false;
        for (let j = 0; j < run.count && !tight; j++) tight = clear[vIdx[(run.start + j) % K]] < L.clearanceMin;
        const fix = check === 'blocked' && tight
          ? { suggestion: `the camera is closer than ${fmt(L.clearanceMin)} to a surface here: fix the collision over ${srange(sp)} first` }
          : viewSuggestion(run, sp, which, preferDown(views[wk]), wk);
        push(failures, { ...base, message: `${head} at worst, over the limit for ${secs1(secs)}, ${where(sp)}; worst at u ${uOf(i).toFixed(2)}`, ...fix });
      } else {
        push(warnings, { ...base, message: fail ? `${head} for ${secs1(secs)}, ${where(sp)}: brief, so a warning` : `${head} at worst for ${secs1(secs)}, ${where(sp)}: under the limit but close` });
      }
    } });
  };
  // Pitch away from the emptier (or the blocked) part of the frame first.
  viewCheck('void', { void: true }, 'is empty', m => m.void[3] >= m.void[1]);
  // Void for most of a path that keeps one subject in view is what an isolated object on black looks like.
  const voidFails = failures.filter(f => f.check === 'void'), fixedTarget = !look && T.every(t => len(sub(t, T[0])) <= 1e-9 * (scene.scale || 1));
  if (!emptyBackground && (look?.mode === 'subject' || fixedTarget) && voidFails.reduce((a, f) => a + f.seconds, 0) > duration / 2) {
    for (const f of voidFails) f.suggestion += `. If this scene is one isolated object with nothing behind it, the empty frame is expected: ${look ? 'set "emptyBackground": true in the flight' : 'pass { emptyBackground: true } in the limits argument'}`;
  }
  viewCheck('blocked', { near: true }, `is filled by something closer than ${fmt(L.nearDist)}`, m => m.near[3] >= m.near[1]);
  viewCheck('overhead', { over: true }, `is the underside of something less than ${fmt(L.overheadHeight)} overhead`, () => true);

  for (const k of unknown) push(warnings, { check: 'limits', message: `unknown limit "${k}" ignored; the limits are ${LIMIT_KEYS.join(', ')}` });

  // ---- report
  const order = ['collision', 'void', 'blocked', 'lookFlip', 'turn', 'accel', 'seam', 'bounds', 'limits'];
  const sortOut = list => list.sort((a, b) => order.indexOf(a.check) - order.indexOf(b.check) || (a.uFrom ?? 0) - (b.uFrom ?? 0));
  const maxOf = arr => arr.reduce((a, b) => Math.max(a, b), -Infinity), minOf = arr => arr.reduce((a, b) => Math.min(a, b), Infinity);
  const thirds = a => ({ top: Math.round(a[3]), mid: Math.round(a[2]), bottom: Math.round(a[1]) });
  return {
    ok: failures.length === 0,
    scene: scene.meta?.name ?? null, flight: compiled.name ?? null,
    duration, fps, frames: N, length: r3(compiled.length ?? pathLength),
    emptyBackground,
    limits: L,
    summary: {
      minClearance: r3(minOf(clear)),
      maxVoid: Math.round(maxOf(views.map(m => m.void[0]))), maxVoidTop: Math.round(maxOf(views.map(m => m.void[3]))),
      maxVoidMid: Math.round(maxOf(views.map(m => m.void[2]))), maxVoidBottom: Math.round(maxOf(views.map(m => m.void[1]))),
      maxNear: Math.round(maxOf(views.map(m => m.near[0]))), maxNearThird: Math.round(maxOf(views.map(m => Math.max(m.near[1], m.near[2], m.near[3])))),
      maxOverhead: Math.round(maxOf(views.map(m => Math.max(m.over[1], m.over[2], m.over[3])))),
      meanSpeed: r3(meanSpeed), maxSpeed: r3(maxOf(speed)), minSpeed: r3(minOf(speed)),
      maxTurnRate: r1(maxOf(turnRate)), maxTurnAccel: r1(maxOf(turnAccel)), maxAccel: r2(maxOf(accel)), maxJerk: r2(maxOf(jerk)),
      minLookDistance: r3(minOf(tdist)), seamRatio: r3(seamRatio), seam: { position: r3(seam.position), look: r3(seam.look), fov: r3(seam.fov) },
    },
    failures: sortOut(failures), warnings: sortOut(warnings),
    samples: vIdx.map((i, k) => ({ u: r4(uOf(i)), s: r4(sAt(uOf(i))), p: P[i].map(r3), clear: r3(clear[i]),
      void: { all: Math.round(views[k].void[0]), ...thirds(views[k].void) }, near: Math.round(views[k].near[0]), nearThirds: thirds(views[k].near),
      overhead: thirds(views[k].over), speed: r3(speed[i]), turnRate: r1(turnRate[i]) })),
  };
}

// ---------------------------------------------------------------- text

/** The report as a compact table plus the failures and warnings, for a terminal. */
export function formatReport(report, { rows = 24 } = {}) {
  const L = report.limits, S = report.summary, out = [];
  out.push(`${report.ok ? 'OK' : 'FAIL'}  ${report.flight ?? 'flight'} in ${report.scene ?? 'scene'}: ${report.duration} s, ${report.frames} frames, length ${fmt(report.length)}, ${report.failures.length} failure${report.failures.length === 1 ? '' : 's'}, ${report.warnings.length} warning${report.warnings.length === 1 ? '' : 's'}`);
  const line = (label, value, limit) => `  ${label.padEnd(22)} ${String(value).padStart(8)}   ${limit}`;
  out.push(line('least clearance', fmt(S.minClearance), `limit ${fmt(L.clearanceMin)}`));
  const eb = report.emptyBackground === true;
  out.push(line('most void, frame', `${S.maxVoid} %`, eb ? `limit ${L.voidEmptyMax} %  (emptyBackground: empty frame around the subject is expected)` : `limit ${L.voidMax} %`));
  out.push(line('most void, a third', `${Math.max(S.maxVoidTop, S.maxVoidMid, S.maxVoidBottom)} %`, `${eb ? 'not judged with emptyBackground' : `limit ${L.voidBandMax} %`}  (top ${S.maxVoidTop}, middle ${S.maxVoidMid}, bottom ${S.maxVoidBottom})`));
  out.push(line('most near, frame', `${S.maxNear} %`, `limit ${L.nearMax} %  (nearer than ${fmt(L.nearDist)})`));
  out.push(line('most near, a third', `${S.maxNearThird} %`, `limit ${L.nearBandMax} %`));
  out.push(line('most overhead, a third', `${S.maxOverhead} %`, `limit ${L.overheadMax} %  (undersides less than ${fmt(L.overheadHeight)} above)`));
  out.push(line('fastest turn', `${S.maxTurnRate} d/s`, `limit ${L.turnRateMax} deg/s;  change ${S.maxTurnAccel} deg/s2, limit ${L.turnAccelMax}`));
  out.push(line('acceleration / speed', fmt(S.maxAccel), `limit ${L.accelMax} /s;  jerk ${fmt(S.maxJerk)}, limit ${L.jerkMax} /s2`));
  out.push(line('speed', fmt(S.meanSpeed), `mean, units/s  (${fmt(S.minSpeed)}..${fmt(S.maxSpeed)})`));
  out.push(line('seam', fmt(S.seamRatio), `limit ${L.seamRatioMax} x  (position ${fmt(S.seam.position)}, look ${fmt(S.seam.look)}, fov ${fmt(S.seam.fov)})`));
  out.push('');
  out.push('     u   t(s)  position                  clear  void: all top mid bot  near  over  speed  turn');
  const n = report.samples.length, stepRows = Math.max(1, Math.ceil(n / rows));
  const flagged = u => [...report.failures.map(f => [f, '!']), ...report.warnings.map(f => [f, '?'])].filter(([f]) => f.uFrom !== undefined && (f.uFrom < f.uTo ? u >= f.uFrom && u < f.uTo : u >= f.uFrom || u < f.uTo));
  for (let k = 0; k < n; k += stepRows) {
    const s = report.samples[k], marks = [...new Set(flagged(s.u).map(([f, m]) => `${m}${f.kind === 'overhead' ? 'overhead' : f.check}`))].join(' ');
    const pad = (v, w) => String(v).padStart(w);
    out.push(`${s.u.toFixed(3).padStart(6)} ${(s.u * report.duration).toFixed(1).padStart(6)}  [${s.p.map(v => v.toFixed(2).padStart(7)).join(',')}] ${pad(fmt(s.clear), 6)}  ${pad(s.void.all, 9)} ${pad(s.void.top, 3)} ${pad(s.void.mid, 3)} ${pad(s.void.bottom, 3)} ${pad(s.near, 5)} ${pad(Math.max(s.overhead.top, s.overhead.mid, s.overhead.bottom), 5)} ${pad(fmt(s.speed), 6)} ${pad(Math.round(s.turnRate), 5)}  ${marks}`);
  }
  const list = (title, items) => {
    if (!items.length) return;
    out.push('', title);
    for (const f of items) { out.push(`  ${(f.kind === 'overhead' ? 'blocked (overhead)' : f.check)}: ${f.message}`); if (f.suggestion) out.push(`      -> ${f.suggestion}`); }
  };
  list('FAILURES', report.failures);
  list('WARNINGS', report.warnings);
  if (report.ok && !report.warnings.length) out.push('', 'No failures or warnings.');
  return out.join('\n');
}
