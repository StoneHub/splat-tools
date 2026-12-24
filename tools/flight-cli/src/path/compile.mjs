// Flight file -> camera poses. Pure ES module (no Node imports): the browser editor runs it too.
// The format and the signatures are fixed in docs/contracts.md.
//
//   validateFlight(obj)            -> { ok, errors: [string] }
//   compileFlight(flight, scene)   -> { name, duration, fps, frames, size, aspect, length, pose(u), sAt(u), poses() }
//
// How a pose is made, for u = fraction of the duration:
//   s      = sAt(u)                 fraction of the track length; equal to u unless there are slow zones
//   x, z   = track(s)               closed spline through track.points, or a circle, by arc length on the map
//   y      = height(s)              absolute, or above the ground under the track (smoothed along the track)
//   target = look(s)                a point `lead` further along, turned by `pan` then tilted by `pitch`; a fixed subject; or keys
//   fov    = fov(s)
// Everything is periodic in s and at least C1, so pose(0) == pose(1) and there is no velocity jump at the seam.
//
// Optional fields worth knowing (all in the contract):
//   emptyBackground      true for an isolated object on black: the check then expects empty frame around the subject.
//   height.smooth        aboveGround only: the ground under the track is averaged over this fraction of the track
//                        length (Gaussian sigma) before the camera follows it. Default 0.03. 0 follows the raw map.
//   look.pitch           a number, or a periodic profile [[s, degrees], ...] like fov.
//   look.pan             mode "ahead" only: degrees to turn the view away from the direction of travel, about the
//                        vertical. A number or a periodic profile, -360..360, default 0. Positive is to the right of
//                        the travel (clockwise on the top map). It turns the heading toward the point `lead` ahead, so
//                        on a circle "facing the centre" is 90 - 180 * lead (clockwise), not exactly 90.
//   speed.slow[].ease    share of the zone used to ease in, and again to ease out. Default 0.25, at most 0.5.
//   track.circle         angle 0 is +X and 90 is +Z. On a top-down map with X right and Z down, clockwise: true
//                        runs clockwise. The default (false) runs counter-clockwise.
// A top-level key starting with "_" is ignored, for comments and editor state.
import { periodicSpline, uniformPeriodic, monotoneInverse } from './spline.mjs';

export const FLIGHT_DEFAULTS = {
  fps: 30, size: [1600, 1000], fov: 60,
  look: { mode: 'ahead', lead: 0.1, pitch: 0, pan: 0 },
  heightSmooth: 0.03, slowEase: 0.25,
};

// ---------------------------------------------------------------- validation

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = v => { const s = JSON.stringify(v); return s === undefined ? String(v) : s.length > 60 ? s.slice(0, 57) + '...' : s; };
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isNum);

const TOP_KEYS = ['version', 'name', 'duration', 'fps', 'size', 'fov', 'track', 'height', 'look', 'speed', 'emptyBackground', 'limits'];

/**
 * Check a parsed flight file. Every message names the field, the bad value and what is allowed.
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateFlight(obj) {
  const errors = [], err = m => errors.push(m);
  if (!isObj(obj)) return { ok: false, errors: [`flight: expected a JSON object, got ${show(obj)}`] };

  const unknown = (o, allowed, where) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k) && !(where === '' && k.startsWith('_'))) {
      err(`${where}${k}: unknown field. Allowed here: ${allowed.join(', ')}`);
    }
  };
  const num = (v, where, { min = -Infinity, max = Infinity, minEx = false, maxEx = false, what = 'a number' } = {}) => {
    const lo = min > -Infinity ? ` ${minEx ? '>' : '>='} ${min}` : '', hi = max < Infinity ? ` ${maxEx ? '<' : '<='} ${max}` : '';
    if (isNum(v) && (minEx ? v > min : v >= min) && (maxEx ? v < max : v <= max)) return true;
    err(`${where}: expected ${what}${lo}${lo && hi ? ' and' : ''}${hi}, got ${show(v)}`);
    return false;
  };
  // A profile is [[s, value], ...] with s in [0, 1), each s used once.
  const profile = (v, where, opts) => {
    if (!Array.isArray(v) || v.length === 0) { err(`${where}: expected a list of [s, value] pairs, got ${show(v)}`); return; }
    const seen = new Set();
    v.forEach((e, i) => {
      if (!isVec(e, 2)) { err(`${where}[${i}]: expected [s, value] with two numbers, got ${show(e)}`); return; }
      if (e[0] < 0 || e[0] >= 1) err(`${where}[${i}]: s must be >= 0 and < 1 (a fraction of the track length), got ${e[0]}`);
      if (seen.has(e[0])) err(`${where}[${i}]: s ${e[0]} is used twice; each s may appear once`);
      seen.add(e[0]);
      num(e[1], `${where}[${i}] value`, opts);
    });
  };
  const numOrProfile = (v, where, opts) => { if (Array.isArray(v)) profile(v, where, opts); else num(v, where, { ...opts, what: 'a number or a profile [[s, value], ...] with values' }); };

  unknown(obj, TOP_KEYS, '');
  if (obj.version !== 1) err(`version: expected 1, got ${show(obj.version)}`);
  if (obj.name !== undefined && (typeof obj.name !== 'string' || !obj.name)) err(`name: expected a non-empty string, got ${show(obj.name)}`);
  const durOk = num(obj.duration, 'duration', { min: 0, minEx: true, max: 600, what: 'seconds, a number' });
  let fpsOk = true;
  if (obj.fps !== undefined) fpsOk = num(obj.fps, 'fps', { min: 1, max: 240 });
  if (durOk && fpsOk && Math.round(obj.duration * (obj.fps ?? FLIGHT_DEFAULTS.fps)) < 4) err(`duration: ${obj.duration} s at ${obj.fps ?? FLIGHT_DEFAULTS.fps} fps is fewer than 4 frames`);
  if (obj.size !== undefined && !(isVec(obj.size, 2) && obj.size.every(v => Number.isInteger(v) && v >= 16 && v <= 16384))) {
    err(`size: expected [width, height] in whole pixels from 16 to 16384, got ${show(obj.size)}`);
  }
  if (obj.fov !== undefined) numOrProfile(obj.fov, 'fov', { min: 5, max: 150 });

  // ---- track
  const tr = obj.track;
  if (!isObj(tr)) err(`track: required. Expected { "points": [[x, z], ...] } or { "circle": { "center": [x, z], "radius": r } }, got ${show(tr)}`);
  else {
    unknown(tr, ['points', 'closed', 'circle'], 'track.');
    const hasP = tr.points !== undefined, hasC = tr.circle !== undefined;
    if (hasP === hasC) err(`track: give exactly one of "points" or "circle"${hasP ? ', not both' : ''}`);
    if (tr.closed !== undefined && tr.closed !== true) err(`track.closed: only closed tracks are supported in version 1; expected true or omitted, got ${show(tr.closed)}`);
    if (hasP) {
      if (!Array.isArray(tr.points) || tr.points.length < 3) err(`track.points: expected at least 3 [x, z] points for a closed track, got ${Array.isArray(tr.points) ? `${tr.points.length}` : show(tr.points)}`);
      else {
        let good = true;
        tr.points.forEach((p, i) => { if (!isVec(p, 2)) { good = false; err(`track.points[${i}]: expected [x, z] with two numbers (map coordinates, no height), got ${show(p)}`); } });
        if (good) tr.points.forEach((p, i) => {
          const j = (i + 1) % tr.points.length, q = tr.points[j];
          if (p[0] === q[0] && p[1] === q[1]) err(`track.points[${i}] and track.points[${j}] are the same point ${show(p)}; remove one (the track closes itself, so do not repeat the first point at the end)`);
        });
      }
    }
    if (hasC) {
      const c = tr.circle;
      if (!isObj(c)) err(`track.circle: expected { "center": [x, z], "radius": r, "startDeg": 0, "clockwise": false }, got ${show(c)}`);
      else {
        unknown(c, ['center', 'radius', 'startDeg', 'clockwise'], 'track.circle.');
        if (!isVec(c.center, 2)) err(`track.circle.center: expected [x, z], got ${show(c.center)}`);
        num(c.radius, 'track.circle.radius', { min: 0, minEx: true });
        if (c.startDeg !== undefined) num(c.startDeg, 'track.circle.startDeg', { what: 'degrees, a number' });
        if (c.clockwise !== undefined && typeof c.clockwise !== 'boolean') err(`track.circle.clockwise: expected true or false, got ${show(c.clockwise)}`);
      }
    }
  }

  // ---- height
  const h = obj.height;
  if (!isObj(h)) err(`height: required. Expected { "mode": "aboveGround" | "absolute", "value": y }, got ${show(h)}`);
  else {
    unknown(h, ['mode', 'value', 'profile', 'smooth'], 'height.');
    if (h.mode !== 'aboveGround' && h.mode !== 'absolute') err(`height.mode: expected "aboveGround" or "absolute", got ${show(h.mode)}`);
    if (h.value === undefined && h.profile === undefined) err('height: give "value" (a number) or "profile" ([[s, height], ...])');
    if (h.value !== undefined) num(h.value, 'height.value');
    if (h.profile !== undefined) profile(h.profile, 'height.profile');
    if (h.smooth !== undefined) {
      num(h.smooth, 'height.smooth', { min: 0, max: 0.25, what: 'a fraction of the track length' });
      if (h.mode === 'absolute') err('height.smooth: only applies to mode "aboveGround"; remove it or change the mode');
    }
  }

  // ---- look
  const l = obj.look;
  if (l !== undefined) {
    if (!isObj(l)) err(`look: expected { "mode": "ahead" | "subject" | "keys", ... }, got ${show(l)}`);
    else if (l.mode === 'ahead') {
      unknown(l, ['mode', 'lead', 'pitch', 'pan'], 'look.');
      if (l.lead !== undefined) num(l.lead, 'look.lead', { min: 0, minEx: true, max: 0.5, what: 'a fraction of the track length' });
      if (l.pitch !== undefined) numOrProfile(l.pitch, 'look.pitch', { min: -89, max: 89 });
      if (l.pan !== undefined) numOrProfile(l.pan, 'look.pan', { min: -360, max: 360 });
    } else if (l.mode === 'subject') {
      unknown(l, ['mode', 'target'], 'look.');
      if (!isVec(l.target, 3)) err(`look.target: expected [x, y, z], got ${show(l.target)}`);
    } else if (l.mode === 'keys') {
      unknown(l, ['mode', 'keys'], 'look.');
      if (!Array.isArray(l.keys) || l.keys.length < 2) err(`look.keys: expected at least 2 keys { "s": 0..1, "target": [x, y, z] } (use mode "subject" for one fixed target), got ${Array.isArray(l.keys) ? `${l.keys.length}` : show(l.keys)}`);
      else {
        const seen = new Set();
        l.keys.forEach((k, i) => {
          if (!isObj(k)) { err(`look.keys[${i}]: expected { "s": 0..1, "target": [x, y, z] }, got ${show(k)}`); return; }
          unknown(k, ['s', 'target'], `look.keys[${i}].`);
          if (num(k.s, `look.keys[${i}].s`, { min: 0, max: 1, maxEx: true, what: 'a fraction of the track length' })) {
            if (seen.has(k.s)) err(`look.keys[${i}].s: ${k.s} is used twice; each s may appear once`);
            seen.add(k.s);
          }
          if (!isVec(k.target, 3)) err(`look.keys[${i}].target: expected [x, y, z], got ${show(k.target)}`);
        });
      }
    } else err(`look.mode: expected "ahead", "subject" or "keys", got ${show(l.mode)}`);
  }

  // ---- speed
  const sp = obj.speed;
  if (sp !== undefined) {
    if (!isObj(sp)) err(`speed: expected { "mode": "constant", "slow": [...] }, got ${show(sp)}`);
    else {
      unknown(sp, ['mode', 'slow'], 'speed.');
      if (sp.mode !== undefined && sp.mode !== 'constant') err(`speed.mode: expected "constant" (the only mode in version 1), got ${show(sp.mode)}`);
      if (sp.slow !== undefined) {
        if (!Array.isArray(sp.slow)) err(`speed.slow: expected a list of { "from": s, "to": s, "factor": f }, got ${show(sp.slow)}`);
        else sp.slow.forEach((z, i) => {
          const w = `speed.slow[${i}]`;
          if (!isObj(z)) { err(`${w}: expected { "from": s, "to": s, "factor": f }, got ${show(z)}`); return; }
          unknown(z, ['from', 'to', 'factor', 'ease'], `${w}.`);
          const a = num(z.from, `${w}.from`, { min: 0, max: 1, what: 'a fraction of the track length' });
          const b = num(z.to, `${w}.to`, { min: 0, max: 1, what: 'a fraction of the track length' });
          if (a && b && z.from === z.to) err(`${w}: from and to are both ${z.from}; the zone has no length (to < from wraps past the seam)`);
          num(z.factor, `${w}.factor`, { min: 0.05, max: 4, what: 'a speed multiplier (0.5 = half speed)' });
          if (z.ease !== undefined) num(z.ease, `${w}.ease`, { min: 0.01, max: 0.5, what: 'a share of the zone' });
        });
      }
    }
  }

  if (obj.emptyBackground !== undefined && typeof obj.emptyBackground !== 'boolean') {
    err(`emptyBackground: expected true or false (true for an isolated object on an empty background), got ${show(obj.emptyBackground)}`);
  }

  // ---- limits (the names are checked by the check, which owns them)
  if (obj.limits !== undefined) {
    if (!isObj(obj.limits)) err(`limits: expected an object of numbers, got ${show(obj.limits)}`);
    else for (const [k, v] of Object.entries(obj.limits)) {
      if (k === 'emptyBackground') err('limits.emptyBackground: this is a top-level field of the flight ("emptyBackground": true), not a limit');
      else if (!isNum(v)) err(`limits.${k}: expected a number, got ${show(v)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** One readable message for a failed validation. */
export function flightErrorMessage(errors, label = 'flight file') {
  return `${label} has ${errors.length} problem${errors.length === 1 ? '' : 's'}:\n${errors.map(e => `  - ${e}`).join('\n')}`;
}

// ---------------------------------------------------------------- pieces

const TAU = Math.PI * 2, RAD = Math.PI / 180;
const frac = s => s - Math.floor(s);
const GL = [[-Math.sqrt(0.6), 5 / 18], [0, 8 / 18], [Math.sqrt(0.6), 5 / 18]];   // 3-point Gauss-Legendre on [-1, 1], weights / 2

/** integral of f over [0, 1] in n equal steps -> cumulative Float64Array(n + 1) */
function cumulative(f, n) {
  const y = new Float64Array(n + 1), h = 1 / n;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const [x, w] of GL) sum += w * f((i + 0.5 + x / 2) * h);
    y[i + 1] = y[i] + sum * h;
  }
  return y;
}

/** A number or a [[s, value], ...] profile -> f(s), periodic and smooth. */
function scalarOrProfile(v) {
  if (!Array.isArray(v)) return () => v;
  const pts = [...v].sort((a, b) => a[0] - b[0]);
  return periodicSpline(pts.map(p => p[0]), pts.map(p => p[1])).at;
}

/** Closed spline through [x, z] points, by arc length. at(s) -> [x, z]; dir(s) -> unit tangent. */
function pointsTrack(points) {
  const n = points.length, times = [0];
  let total = 0;
  const chord = points.map((p, i) => Math.hypot(points[(i + 1) % n][0] - p[0], points[(i + 1) % n][1] - p[1]));
  for (const c of chord) total += c;
  for (let i = 0, acc = 0; i < n - 1; i++) { acc += chord[i]; times.push(acc / total); }
  const X = periodicSpline(times, points.map(p => p[0])), Z = periodicSpline(times, points.map(p => p[1]));
  const speed = t => Math.max(1e-12, Math.hypot(X.d1(t), Z.d1(t)));
  const N = Math.min(8192, Math.max(1024, n * 64));
  const y = cumulative(speed, N), slope = Float64Array.from({ length: N + 1 }, (_, i) => speed(i / N));
  const inv = monotoneInverse(y, slope), length = y[N];
  const tau = s => inv(frac(s) * length);
  return {
    length,
    at(s) { const t = tau(s); return [X.at(t), Z.at(t)]; },
    dir(s) { const t = tau(s), dx = X.d1(t), dz = Z.d1(t), l = Math.hypot(dx, dz) || 1; return [dx / l, dz / l]; },
  };
}

function circleTrack({ center, radius, startDeg = 0, clockwise = false }) {
  const a0 = startDeg * RAD, sign = clockwise ? 1 : -1;
  const ang = s => a0 + sign * TAU * frac(s);
  return {
    length: TAU * radius,
    at(s) { const a = ang(s); return [center[0] + radius * Math.cos(a), center[1] + radius * Math.sin(a)]; },
    dir(s) { const a = ang(s); return [-sign * Math.sin(a), sign * Math.cos(a)]; },
  };
}

/** Ground height under the track as a smooth periodic f(s): median to drop spikes, then a Gaussian. */
function groundProfile(track, scene, smooth) {
  const cell = scene.meta?.ground?.cell ?? scene.vox ?? track.length / 512;
  const M = Math.min(4096, Math.max(256, Math.ceil(track.length / (cell * 0.5))));
  const raw = new Float64Array(M);
  for (let i = 0; i < M; i++) { const [x, z] = track.at(i / M); raw[i] = scene.groundAt(x, z); }
  const sigma = smooth * M;
  if (sigma < 0.5) return uniformPeriodic(raw);
  const r = Math.min(Math.floor(M / 2) - 1, Math.max(1, Math.round(sigma))), med = new Float64Array(M), win = new Float64Array(2 * r + 1);
  for (let i = 0; i < M; i++) {
    for (let k = -r; k <= r; k++) win[k + r] = raw[((i + k) % M + M) % M];
    med[i] = Float64Array.from(win).sort()[r];
  }
  const R = Math.min(Math.floor(M / 2) - 1, Math.ceil(sigma * 3)), kernel = new Float64Array(2 * R + 1);
  let ksum = 0;
  for (let k = -R; k <= R; k++) ksum += kernel[k + R] = Math.exp(-0.5 * (k / sigma) ** 2);
  const out = new Float64Array(M);
  for (let i = 0; i < M; i++) {
    let sum = 0;
    for (let k = -R; k <= R; k++) sum += kernel[k + R] * med[((i + k) % M + M) % M];
    out[i] = sum / ksum;
  }
  return uniformPeriodic(out);
}

/** Slow zones -> sAt(u). Speed is base * m(s); m eases from 1 to `factor` and back inside each zone. */
function speedMap(slow) {
  if (!slow.length) return { sAt: u => frac(u), multiplier: () => 1 };
  const smooth = t => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
  const zones = slow.map(z => ({ from: z.from, len: frac(z.to - z.from) || 1, factor: z.factor, ease: z.ease ?? FLIGHT_DEFAULTS.slowEase }));
  const multiplier = s => {
    let m = 1;
    for (const z of zones) {
      const x = frac(s - z.from) / z.len;
      if (x < 1) m *= 1 + (z.factor - 1) * smooth(Math.min(x, 1 - x) / z.ease);
    }
    return m;
  };
  const N = 4096, y = cumulative(s => 1 / multiplier(s), N), total = y[N];
  const slope = Float64Array.from({ length: N + 1 }, (_, i) => 1 / multiplier(i / N));
  const inv = monotoneInverse(y, slope);
  return { sAt: u => inv(frac(u) * total), multiplier };
}

// ---------------------------------------------------------------- compile

/**
 * @param {object} flight   a parsed, valid flight file (throws with every problem listed when it is not)
 * @param {object} scene    from sceneFromBuffers / loadScene; only needed for height.mode "aboveGround"
 */
export function compileFlight(flight, scene) {
  const v = validateFlight(flight);
  if (!v.ok) throw new Error(flightErrorMessage(v.errors, flight && flight.name ? `flight "${flight.name}"` : 'flight'));

  const duration = flight.duration, fps = flight.fps ?? FLIGHT_DEFAULTS.fps, size = [...(flight.size ?? FLIGHT_DEFAULTS.size)];
  const frames = Math.round(duration * fps);
  const look = { ...FLIGHT_DEFAULTS.look, ...(flight.look ?? {}) };
  if (look.mode !== 'ahead') { delete look.lead; delete look.pitch; delete look.pan; }
  const height = { ...flight.height };
  if (height.mode === 'aboveGround') height.smooth ??= FLIGHT_DEFAULTS.heightSmooth;
  const slow = (flight.speed?.slow ?? []).map(z => ({ ease: FLIGHT_DEFAULTS.slowEase, ...z }));
  const fov = flight.fov ?? FLIGHT_DEFAULTS.fov;

  const track = flight.track.circle ? circleTrack(flight.track.circle) : pointsTrack(flight.track.points);

  const offset = scalarOrProfile(height.profile ?? height.value);
  let heightAt = offset;
  if (height.mode === 'aboveGround') {
    if (!scene || typeof scene.groundAt !== 'function') throw new Error('height.mode "aboveGround" needs a scene (for the ground under the track); pass one to compileFlight');
    const ground = groundProfile(track, scene, height.smooth);
    heightAt = s => ground(s) + offset(s);
  }
  const position = s => { const [x, z] = track.at(s); return [x, heightAt(s), z]; };

  let targetAt;
  if (look.mode === 'subject') { const t = [...look.target]; targetAt = () => [...t]; }
  else if (look.mode === 'keys') {
    const keys = [...look.keys].sort((a, b) => a.s - b.s), ts = keys.map(k => k.s);
    const T = [0, 1, 2].map(c => periodicSpline(ts, keys.map(k => k.target[c])).at);
    targetAt = s => T.map(f => f(s));
  } else {
    const pitch = scalarOrProfile(look.pitch), lead = look.lead;
    const pan = look.pan ? scalarOrProfile(look.pan) : null;         // null (no pan, or 0): the arithmetic of a flight without pan is untouched
    targetAt = (s, p) => {
      const q = position(s + lead), d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
      let hd = Math.hypot(d[0], d[2]), hx, hz;
      if (hd > 1e-6 * track.length) { hx = d[0] / hd; hz = d[2] / hd; }
      else { [hx, hz] = track.dir(s); hd = 0; }             // the track crosses itself `lead` ahead: follow the tangent
      if (pan) {                                            // turn the heading about the vertical; + is clockwise on the map (X right, Z down)
        const a = pan(s) * RAD, c = Math.cos(a), n = Math.sin(a);
        [hx, hz] = [hx * c - hz * n, hx * n + hz * c];
      }
      const dist = Math.max(Math.hypot(hd, d[1]), 1e-3 * track.length);
      const e = Math.max(-89.9, Math.min(89.9, Math.atan2(d[1], hd) / RAD + pitch(s))) * RAD;
      return [p[0] + dist * Math.cos(e) * hx, p[1] + dist * Math.sin(e), p[2] + dist * Math.cos(e) * hz];
    };
  }

  const fovAt = scalarOrProfile(fov);
  const speed = speedMap(slow);

  const poseAtS = s => { s = frac(s); const p = position(s); return { p, t: targetAt(s, p), fov: fovAt(s) }; };
  const sAt = u => speed.sAt(u);
  const pose = u => {
    if (!Number.isFinite(u)) throw new Error(`pose(u): u must be a finite number, got ${u}`);
    return poseAtS(sAt(u));
  };

  return {
    name: flight.name ?? 'flight',
    duration, fps, frames, size, aspect: size[0] / size[1],
    length: track.length,                                   // of the track on the map, in scene units
    pose, sAt,
    poses: () => Array.from({ length: frames }, (_, i) => pose(i / frames)),
    // Not in the contract; used by the check to word its suggestions and by the editor.
    poseAtS,
    // The same flight compiled again with some top-level fields replaced, e.g. variant({ look: { ...look, lead: 0.2 } }).
    // The check uses it to try a suggested value before putting it in a fix.
    variant: patch => compileFlight({ ...flight, ...patch }, scene),
    limits: { ...(flight.limits ?? {}) },
    flight: { ...flight, fps, size, fov, height, look, speed: { mode: 'constant', slow }, emptyBackground: flight.emptyBackground === true },
  };
}
