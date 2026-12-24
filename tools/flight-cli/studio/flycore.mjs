// The flying camera's physics, with no browser in it: pure functions, unit tested in test/studio-fly.test.mjs.
// studio/fly.mjs feeds it keys, mouse and gamepad. See docs/contracts.md, "Flying".
//
//   state = flyStep(state, input, dt, scene, opts)
//   state: { p: [x, y, z], yaw, pitch, v: [x, y, z] }     flight world, Y up. yaw: heading in degrees, 0 = -Z (up on
//                                                         the top map), 90 = +X. pitch: degrees, + looks up.
//          flyStep also sets  hit: the scene stopped or turned this step,  push: seconds spent leaning on it.
//   input: { move: [right, up, forward] each -1..1, look: [yawRate, pitchRate] in degrees a second, boost: 0..1 }
//   opts:  { speed (units a second), margin (keep this far from solid; 0 = no collision), accel (how fast the speed
//            closes on what the stick asks, per second; 5 = most of the way in half a second),
//            boost = 3 (speed factor at boost 1), pitchLimit = 89, pushThrough = 1.25 (seconds of leaning on a
//            surface before the camera is let through it; Infinity = never) }
//
// Movement: forward is along the view direction (so looking down and pushing forward descends), right is level,
// up is world up. The speed eases toward what is asked and eases to a stop, so a hand-flown path is already smooth.
//
// Collision uses scene.clearance (distance to the nearest solid voxel). The camera is kept `margin` away from
// solid and slides along it. It can never be trapped:
//   - inside solid (it started there), every move is allowed;
//   - closer than `margin` (it started there, or the scene is noisy), it may move wherever it does not get closer,
//     and may slide through a gap narrower than twice the margin;
//   - held against a surface for `pushThrough` seconds, it goes through (for solid that is not in the picture).

const RAD = Math.PI / 180;
const TOL = 0.15;          // the margin may be undercut by this share while sliding (the field is only so smooth)
const LEAK = 0.5;          // inside the margin zone a move may lose clearance at this share of its length
const MAX_SUBSTEPS = 64;

const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = a => Math.hypot(a[0], a[1], a[2]);
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const unit = a => { const l = len(a); return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null; };
/** Degrees into 0..360. */
export const wrap360 = a => ((a % 360) + 360) % 360;
/** The signed turn from heading a to heading b, -180..180. */
export const turnBetween = (a, b) => ((b - a + 540) % 360 + 360) % 360 - 180;

/** Unit look direction for a heading and pitch in degrees. The same convention as headingDir in src/preview/cli.mjs. */
export function dirOf(state) {
  const h = state.yaw * RAD, e = state.pitch * RAD;
  return [Math.sin(h) * Math.cos(e), Math.sin(e), -Math.cos(h) * Math.cos(e)];
}

/** The renderer's pose for a state: `t` is one unit ahead of `p`. */
export function poseOf(state, fov = 60) {
  const d = dirOf(state);
  return { p: [state.p[0], state.p[1], state.p[2]], t: [state.p[0] + d[0], state.p[1] + d[1], state.p[2] + d[2]], fov };
}

/** A resting state at a pose: the opposite of poseOf. */
export function stateOf(pose) {
  const dx = pose.t[0] - pose.p[0], dy = pose.t[1] - pose.p[1], dz = pose.t[2] - pose.p[2], flat = Math.hypot(dx, dz);
  const yaw = flat < 1e-9 ? 0 : wrap360(Math.atan2(dx, -dz) / RAD);
  const pitch = flat < 1e-9 && Math.abs(dy) < 1e-9 ? 0 : clamp(Math.atan2(dy, flat) / RAD, -89, 89);
  return { p: [pose.p[0], pose.p[1], pose.p[2]], yaw, pitch, v: [0, 0, 0] };
}

/** Move `current` toward `target`, closing the gap at `rate` per second (frame-rate independent easing). */
export function approach(current, target, dt, rate) {
  return target + (current - target) * Math.exp(-rate * Math.max(0, dt));
}

/** A stick axis with its dead centre removed and the rest stretched back to -1..1, then shaped (power > 1 = finer near the centre). */
export function shapeAxis(value, deadzone = 0.12, power = 1) {
  const a = Math.abs(value);
  if (!(a > deadzone)) return 0;
  return Math.sign(value) * Math.min(1, (a - deadzone) / (1 - deadzone)) ** power;
}

/** The direction clearance grows fastest at p (away from the nearest solid), or null where the field is flat. */
function away(scene, p, h) {
  const g = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const a = [p[0], p[1], p[2]], b = [p[0], p[1], p[2]];
    a[k] += h; b[k] -= h;
    g[k] = scene.clearance(a) - scene.clearance(b);
  }
  return len(g) > 1e-6 * h ? unit(g) : null;
}

/**
 * One short move from p by d against the scene. Returns { p, kind, n }:
 *   kind 'free'   the move was taken whole
 *        'slide'  the part going into the surface was removed; n is the surface normal (or the crease direction with crease: true)
 *        'stop'   nothing could be taken
 */
function moveAgainst(scene, p, d, margin) {
  const q = add(p, d);
  if (!scene.inGrid(q[0], q[1], q[2])) return { p: q, kind: 'free' };          // nothing is known out there
  const c0 = scene.clearance(p);
  if (c0 <= 0) return { p: q, kind: 'free' };                                  // inside solid: let it out
  const c1 = scene.clearance(q);
  if (c1 >= margin || c1 >= c0) return { p: q, kind: 'free' };                 // clear, or not getting closer
  const strict = c0 >= margin * (1 - TOL);                                      // arrived from clear space: hold the margin
  const ok = (c, moved) => c > 0 && c >= (strict ? margin * (1 - TOL) : c0 - LEAK * moved - 1e-9);
  const h = scene.vox * 0.5;
  const settle = (r, c) => {                // hold the margin exactly: step back out by what the slide lost
    if (!strict || c >= margin) return r;
    const n = away(scene, r, h);
    if (!n) return r;
    const out = add(r, n, margin - c);
    return scene.clearance(out) > c ? out : r;
  };
  if (!strict && ok(c1, len(d))) return { p: q, kind: 'free' };                // in the margin zone, a shallow move is allowed

  const n = away(scene, p, h) ?? unit([-d[0], -d[1], -d[2]]);
  const into = dot(d, n);
  const s = into < 0 ? add(d, n, -into) : d;
  if (len(s) > 1e-12) {
    const r = add(p, s), c = scene.clearance(r);
    if (ok(c, len(s))) return { p: settle(r, c), kind: 'slide', n };
    // a corner: two surfaces. Move along the line where they meet.
    const n2 = away(scene, r, h) ?? away(scene, q, h);
    if (n2) {
      const t = unit([n[1] * n2[2] - n[2] * n2[1], n[2] * n2[0] - n[0] * n2[2], n[0] * n2[1] - n[1] * n2[0]]);
      if (t) {
        const along = dot(d, t), r2 = add(p, t, along), c2 = scene.clearance(r2);
        if (Math.abs(along) > 1e-12 && ok(c2, Math.abs(along))) return { p: settle(r2, c2), kind: 'slide', n: t, crease: true };
      }
    }
  }
  return { p: [p[0], p[1], p[2]], kind: 'stop', n };
}

/**
 * Advance the camera by dt seconds. Pure: returns a new state and leaves the old one alone.
 * `scene` may be null (no collision); it needs clearance, inGrid and vox.
 */
export function flyStep(state, input = {}, dt = 0, scene = null, opts = {}) {
  const { speed = 1, margin = 0, accel = 5, boost = 3, pitchLimit = 89, pushThrough = 1.25 } = opts;
  const move = input.move ?? [0, 0, 0], look = input.look ?? [0, 0];
  dt = clamp(Number(dt) || 0, 0, 0.25);

  const yaw = wrap360(state.yaw + (look[0] || 0) * dt);
  const pitch = clamp(state.pitch + (look[1] || 0) * dt, -pitchLimit, pitchLimit);

  // what the stick asks for, in world axes
  let mr = clamp(move[0] || 0, -1, 1), mu = clamp(move[1] || 0, -1, 1), mf = clamp(move[2] || 0, -1, 1);
  const ml = Math.hypot(mr, mu, mf);
  if (ml > 1) { mr /= ml; mu /= ml; mf /= ml; }
  const f = dirOf({ yaw, pitch }), h = yaw * RAD, rx = Math.cos(h), rz = Math.sin(h);
  const top = speed * (1 + (boost - 1) * clamp(input.boost || 0, 0, 1));
  const want = [(rx * mr + f[0] * mf) * top, (mu + f[1] * mf) * top, (rz * mr + f[2] * mf) * top];
  const wants = ml > 0.05;

  // ease the velocity toward it, and integrate the move exactly (the same path at any frame rate)
  const k = Math.exp(-accel * dt), kd = accel > 0 ? (1 - k) / accel : dt;
  const v0 = state.v ?? [0, 0, 0];
  let v = [0, 1, 2].map(i => want[i] + (v0[i] - want[i]) * k);
  const d = [0, 1, 2].map(i => want[i] * dt + (v0[i] - want[i]) * kd);
  if (!wants && len(v) < 4e-3 * speed) v = [0, 0, 0];          // the last half percent is not worth a second of coasting

  let p = [state.p[0], state.p[1], state.p[2]], hit = false, push = 0;
  const dl = len(d);
  const collide = scene && margin > 0 && dl > 0;
  const through = collide && wants && (state.push ?? 0) >= pushThrough;        // leaned long enough: let it pass
  if (!collide || through) {
    p = add(p, d);
    if (through) push = scene.clearance(p) >= margin ? 0 : state.push;         // until it is clear again
  } else {
    const steps = clamp(Math.ceil(dl / Math.max(scene.vox * 0.5, 1e-9)), 1, MAX_SUBSTEPS);
    const part = [d[0] / steps, d[1] / steps, d[2] / steps];
    for (let i = 0; i < steps; i++) {
      const m = moveAgainst(scene, p, part, margin);
      p = m.p;
      if (m.kind === 'free') continue;
      hit = true;
      if (m.kind === 'stop') { v = [0, 0, 0]; break; }
      if (m.crease) { const a = dot(v, m.n); v = [m.n[0] * a, m.n[1] * a, m.n[2] * a]; }
      else { const a = dot(v, m.n); if (a < 0) v = add(v, m.n, -a); }
      const a = dot(part, m.n);                                                 // the rest of this step follows the surface
      if (m.crease) { part[0] = m.n[0] * a; part[1] = m.n[1] * a; part[2] = m.n[2] * a; }
      else if (a < 0) { part[0] -= m.n[0] * a; part[1] -= m.n[1] * a; part[2] -= m.n[2] * a; }
    }
    // leaning: asking to move, and held to a fraction of it
    const got = Math.hypot(p[0] - state.p[0], p[1] - state.p[1], p[2] - state.p[2]);
    if (hit && wants && got < 0.2 * top * ml * dt) push = (state.push ?? 0) + dt;
  }
  return { p, yaw, pitch, v, hit, push };
}

/**
 * Turns the camera's states into the samples fitFlight reads, at an even rate, and notices when the camera comes
 * back to where the recording began.
 *
 *   const rec = createRecorder({ scale });
 *   const closed = rec.push(seconds, state);     // every frame; returns { t, distance, samples } once per return, else null
 *   rec.samples                                  // [{ t, p: [x, y, z], d: [dx, dy, dz] }, ...]  t from 0, every 1 / hz
 *
 * near and far (defaults 0.03 and 0.1 of scene.scale): "closed" needs the camera to have been further than `far`
 * from the start and then to pass within `near` of it. It is reported at the closest point of that pass.
 */
export function createRecorder({ hz = 30, scale = 1, near = 0.03 * scale, far = 0.1 * scale, maxSeconds = 1200 } = {}) {
  const samples = [], step = 1 / hz;
  let t0 = null, last = null, start = null;
  let gone = false, inside = false, best = Infinity, bestAt = 0, furthest = 0;
  const sample = (t, s) => ({ t: Math.round(t * 1e4) / 1e4, p: s.p.map(v => Math.round(v * 1e5) / 1e5), d: dirOf(s).map(v => Math.round(v * 1e6) / 1e6) });
  return {
    samples,
    get full() { return samples.length >= maxSeconds * hz; },
    get furthest() { return furthest; },
    /** @returns {null | { t: number, distance: number, samples: number }} */
    push(seconds, state) {
      if (t0 === null) { t0 = seconds; start = [...state.p]; last = { t: 0, s: state }; samples.push(sample(0, state)); return null; }
      const t = seconds - t0;
      if (!(t > last.t)) return null;
      // every sample time between the last frame and this one, read off the line between the two states
      for (let n = samples.length; n * step <= t + 1e-9 && n < maxSeconds * hz; n++) {
        const u = clamp((n * step - last.t) / (t - last.t), 0, 1), a = last.s, b = state;
        samples.push(sample(n * step, { p: [0, 1, 2].map(i => a.p[i] + (b.p[i] - a.p[i]) * u), yaw: a.yaw + turnBetween(a.yaw, b.yaw) * u, pitch: a.pitch + (b.pitch - a.pitch) * u }));
      }
      last = { t, s: state };
      const dist = Math.hypot(state.p[0] - start[0], state.p[1] - start[1], state.p[2] - start[2]);
      furthest = Math.max(furthest, dist);
      if (!gone) { if (dist > far) gone = true; return null; }
      if (!inside) { if (dist < near) { inside = true; best = dist; bestAt = t; } return null; }
      if (dist < best) { best = dist; bestAt = t; return null; }
      if (dist > best + 0.15 * near || t - bestAt > 0.4) {       // past the closest point, or stopped there
        gone = false; inside = false;
        return { t: Math.round(bestAt * 1e4) / 1e4, distance: best, samples: samples.length };
      }
      return null;
    },
  };
}

/** The distances fly.mjs uses by default for a scene: speed, the collision margin and the "closed" radii. */
export function flyDefaults(scene) {
  const scale = scene?.scale || 1, vox = scene?.vox || 0, upm = scene?.meta?.unitsPerMeter;
  const clearanceMin = Math.max(upm > 0 ? 0.3 * upm : 0.02 * scale, vox);      // what `flight check` asks of a path
  return { speed: 0.08 * scale, margin: Math.max(1.5 * clearanceMin, 1.5 * vox), near: 0.03 * scale, far: 0.1 * scale };
}

/**
 * A sensible place to start flying when there is no flight yet: outside the middle of the scene, looking at it,
 * in free space with a clear line of sight where one can be found. (The viewer's own opening view frames every
 * stray splat, which on a real capture is usually far too far away.)
 * @returns {{ p: number[], t: number[], fov: number }}
 */
export function homePose(scene, fov = 60) {
  const b = scene.meta.bounds, scale = scene.scale || 1, margin = flyDefaults(scene).margin;
  const target = [(b[0][0] + b[0][1]) / 2, (b[1][0] + b[1][1]) / 2, (b[2][0] + b[2][1]) / 2];
  const frame = 0.5 / Math.tan(Math.min(120, Math.max(20, fov)) * RAD / 2);      // the distance, in scene scales, that fits the scene across the picture
  let best = null;
  for (const elevation of [20, 35, 10]) for (const k of [1.2, 0.9, 1.5, 0.6]) for (let i = 0; i < 12; i++) {
    const yaw = i * 30, r = k * frame * scale, d = dirOf({ yaw, pitch: -elevation });
    const p = [target[0] - d[0] * r, target[1] - d[1] * r, target[2] - d[2] * r];
    const clear = scene.clearance(p), sight = scene.raycast(p, d, r);
    const score = (clear >= 2 * margin ? 4 : clear > 0 ? 1 : 0) + (sight >= 0.4 * r ? 2 : 0) + (scene.inGrid(p[0], p[1], p[2]) ? 1 : 0);
    if (!best || score > best.score) best = { score, p, yaw, pitch: -elevation };
    if (score >= 7) break;
  }
  return poseOf({ p: best.p.map(v => Math.round(v * 1e4) / 1e4), yaw: best.yaw, pitch: best.pitch }, fov);
}
