// Pure operations on a flight file object (docs/contracts.md): a new one, the text written to disk, and the edits
// the editor makes that are more than setting one field. No DOM and no Node imports; the server and the tests use it too.
// Every function returns a new object and leaves fields it does not own untouched, so notes ("_..."), limits and
// anything the editor has no control for survive a load and save.
import { periodicSpline } from '../src/path/spline.mjs';
import { frac, round } from './geom.mjs';

export const clone = o => JSON.parse(JSON.stringify(o));

/** A file-safe name: letters, digits, dot, dash and underscore. */
export function slugName(name, fallback = 'flight') {
  const s = String(name ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/\.flight$/i, '');
  return s || fallback;
}

/** A flight with nothing drawn yet. Heights start from the scene's size, since units are not metres. */
export function newFlight({ name = 'flight', scale = 10, unitsPerMeter = null } = {}) {
  const h = unitsPerMeter > 0 ? 1.6 * unitsPerMeter : 0.09 * scale;
  return {
    version: 1, name, duration: 12, fov: 60,
    track: { points: [], closed: true },
    height: { mode: 'aboveGround', value: round(h, h >= 2 ? 1 : 2) },
    look: { mode: 'ahead', lead: 0.12, pitch: -8 },
    speed: { mode: 'constant' },
  };
}

/** Has the flight a line to fly? (A new one has an empty track, which the format does not accept yet.) */
export const hasTrack = doc => !!(doc?.track && (doc.track.circle || (Array.isArray(doc.track.points) && doc.track.points.length >= 3)));

// ---------------------------------------------------------------- text

const inline = v => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(inline).join(', ')}]`;
  const e = Object.entries(v).filter(([, x]) => x !== undefined);
  return e.length ? `{ ${e.map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(', ')} }` : '{}';
};

/**
 * The flight as the text of a .flight.json: one top-level field per line, small objects and number lists kept on
 * one line (a track is a few lines of points, not three lines per point). Key order is the object's own.
 */
export function formatFlight(obj, width = 110) {
  const block = (v, indent, lead) => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    const flat = inline(v);
    if (indent > 0 && lead + flat.length <= width) return flat;
    const pad = ' '.repeat(indent + 2), end = ' '.repeat(indent);
    if (Array.isArray(v)) {
      if (!v.length) return '[]';
      const items = v.map(x => block(x, indent + 2, indent + 2));
      if (items.some(s => s.includes('\n'))) return `[\n${items.map(s => pad + s).join(',\n')}\n${end}]`;
      const lines = [];
      let line = '';
      for (const it of items) {
        if (line && pad.length + line.length + 2 + it.length > width) { lines.push(line); line = it; } else line = line ? `${line}, ${it}` : it;
      }
      lines.push(line);
      return `[\n${lines.map(l => pad + l).join(',\n')}\n${end}]`;
    }
    const e = Object.entries(v).filter(([, x]) => x !== undefined);
    if (!e.length) return '{}';
    return `{\n${e.map(([k, x]) => { const key = `${pad}${JSON.stringify(k)}: `; return key + block(x, indent + 2, key.length); }).join(',\n')}\n${end}}`;
  };
  return block(obj, 0, 0) + '\n';
}

// ---------------------------------------------------------------- profiles

/** A [[s, value], ...] profile sorted by s, with each s in [0, 1) and used once. */
export function tidyProfile(entries, decimals = 3) {
  const out = entries.map(([s, v]) => [round(Math.min(0.9999, Math.max(0, s)), 4), round(v, decimals)]).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < out.length; i++) if (out[i][0] <= out[i - 1][0]) out[i][0] = round(out[i - 1][0] + 0.0001, 4);
  return out.filter(e => e[0] < 1);
}

/** A number or a profile as a function of s, the way the compiler reads it. */
export function profileFn(v) {
  if (!Array.isArray(v)) return () => v;
  const pts = [...v].sort((a, b) => a[0] - b[0]);
  return periodicSpline(pts.map(p => p[0]), pts.map(p => p[1])).at;
}

/** The flight's height setting as a function of s: height above the ground, or world height, by its mode. */
export const heightFn = doc => profileFn(doc.height.profile ?? doc.height.value);

/** Raise or lower the whole path. */
export function shiftHeight(doc, dy) {
  const d = clone(doc), h = d.height;
  if (h.value !== undefined) h.value = round(h.value + dy, 3);
  if (h.profile) h.profile = h.profile.map(([s, v]) => [s, round(v + dy, 3)]);
  return d;
}

const flipS = s => round(frac(1 - s), 4);
const flipProfile = p => tidyProfile(p.map(([s, v]) => [flipS(s), v]), 6);

/** Fly the same line the other way round. Everything placed along the path keeps its place on the map. */
export function reverseFlight(doc) {
  const d = clone(doc);
  if (d.track.circle) d.track.circle.clockwise = !d.track.circle.clockwise;
  else if (Array.isArray(d.track.points) && d.track.points.length) d.track.points = [d.track.points[0], ...d.track.points.slice(1).reverse()];
  if (d.height?.profile) d.height.profile = flipProfile(d.height.profile);
  if (Array.isArray(d.fov)) d.fov = flipProfile(d.fov);
  if (Array.isArray(d.look?.pitch)) d.look.pitch = flipProfile(d.look.pitch);
  if (Array.isArray(d.look?.keys)) d.look.keys = d.look.keys.map(k => ({ ...k, s: flipS(k.s) })).sort((a, b) => a.s - b.s);
  if (Array.isArray(d.speed?.slow)) d.speed.slow = d.speed.slow.map(z => ({ ...z, from: flipS(z.to), to: flipS(z.from) }));
  return d;
}

/**
 * Switch between height above the ground and a fixed world height, keeping the camera where it is.
 * The other mode usually needs a profile to follow the same line; the fewest handles that stay within `tolerance` are used.
 * @param {object} doc
 * @param {'aboveGround'|'absolute'} mode
 * @param {{ worldY: (s: number) => number, groundY?: (s: number) => number, tolerance: number }} o
 *        worldY: the camera's height now; groundY: the smoothed ground under the path (needed for aboveGround)
 */
export function convertHeightMode(doc, mode, { worldY, groundY, tolerance }) {
  if (doc.height.mode === mode) return doc;
  const want = s => (mode === 'absolute' ? worldY(s) : worldY(s) - groundY(s));
  const existing = (doc.height.profile ?? []).map(e => e[0]).sort((a, b) => a - b);
  const sets = [[0], ...(existing.length > 1 ? [existing] : []), ...[4, 6, 8, 12, 16, 24].map(n => Array.from({ length: n }, (_, i) => round(i / n, 4)))];
  const N = 96, target = Array.from({ length: N }, (_, i) => want(i / N));
  let pick = null;
  for (const set of sets) {
    const vals = set.map(want), f = set.length === 1 ? () => vals[0] : periodicSpline(set, vals).at;
    let err = 0;
    for (let i = 0; i < N; i++) err = Math.max(err, Math.abs(f(i / N) - target[i]));
    pick = { set, vals };
    if (err <= tolerance) break;
  }
  const d = clone(doc), mean = target.reduce((a, b) => a + b, 0) / N;
  d.height = { mode, value: round(pick.set.length === 1 ? pick.vals[0] : mean, 2) };
  if (pick.set.length > 1) d.height.profile = tidyProfile(pick.set.map((s, i) => [s, pick.vals[i]]), 3);
  return d;
}

// ---------------------------------------------------------------- track starters

/** An orbit: a circle round a subject, looking at it from a little above. */
export function orbitFlight(doc, { center, radius, startDeg = 0, targetY = 0 }) {
  const d = clone(doc), c = [round(center[0], 3), round(center[1], 3)];
  d.track = { circle: { center: c, radius: round(radius, 3), startDeg: round(startDeg, 1), clockwise: false } };
  d.look = { mode: 'subject', target: [c[0], round(targetY, 2), c[1]] };
  d.height = { mode: 'absolute', value: round(targetY + 0.25 * radius, 2) };
  return d;
}

/** A circle track as n points, so its shape can be edited point by point. */
export function circleToPoints(doc, n = 12) {
  const c = doc.track?.circle;
  if (!c) return doc;
  const d = clone(doc), a0 = (c.startDeg ?? 0) * Math.PI / 180, sign = c.clockwise ? 1 : -1;
  d.track = { points: Array.from({ length: n }, (_, i) => { const a = a0 + sign * 2 * Math.PI * i / n; return [round(c.center[0] + c.radius * Math.cos(a), 3), round(c.center[1] + c.radius * Math.sin(a), 3)]; }), closed: true };
  return d;
}

// ---------------------------------------------------------------- applying a check suggestion

const amount = v => (Math.abs(v) >= 10 ? Math.abs(v).toFixed(1) : Math.abs(v).toFixed(2));

/**
 * The one-click changes a check failure or warning offers, from its machine-readable `fix` (see the table at the
 * top of src/check/check.mjs) and never from its wording. Each is one field of the flight (or one move of the
 * track), named in plain words; the check runs again after it, and Undo takes it back.
 * @param {object} issue   a failure from the check report
 * @param {object} doc     the flight
 * @param {{ pose?: (u: number) => object, pointS?: number[] }} [ctx]  the compiled pose function; each track point's place along the path
 * @returns {{ label: string, apply: () => object }[]}
 */
export function fixesFor(issue, doc, { pose = null, pointS = null } = {}) {
  const out = [];
  if (!issue) return out;
  const fix = issue.fix && typeof issue.fix === 'object' ? issue.fix : {};
  const look = doc.look ?? { mode: 'ahead' };

  if (Number.isFinite(fix.pitchDelta) && fix.pitchDelta !== 0) {
    const dp = fix.pitchDelta, dir = dp < 0 ? 'down' : 'up';
    if (look.mode === 'ahead') {
      const cl = v => Math.max(-89, Math.min(89, round(v + dp, 1)));
      out.push({ label: `Tilt the camera ${dir} ${Math.abs(dp)}°${Array.isArray(look.pitch) ? ' everywhere' : ''}`, apply() {
        const d = clone(doc);
        d.look = { ...(d.look ?? { mode: 'ahead' }) };
        d.look.pitch = Array.isArray(look.pitch) ? look.pitch.map(([s, v]) => [s, cl(v)]) : cl(look.pitch ?? 0);
        return d;
      } });
    } else if (look.mode === 'subject' && pose && issue.worstAt) {
      const q = pose(issue.worstAt.u), hd = Math.hypot(q.t[0] - q.p[0], q.t[2] - q.p[2]);
      const e0 = Math.atan2(q.t[1] - q.p[1], hd), e1 = Math.max(-89, Math.min(89, e0 * 180 / Math.PI + dp)) * Math.PI / 180;
      const dy = q.p[1] + hd * Math.tan(e1) - q.t[1];
      if (Number.isFinite(dy) && Math.abs(dy) > 1e-6) out.push({ label: `Move the look target ${dir} by ${amount(dy)}`, apply() {
        const d = clone(doc); d.look.target[1] = round(d.look.target[1] + dy, 2); return d;
      } });
    }
  }
  const dyFix = Number.isFinite(fix.heightDelta) ? fix.heightDelta : (Array.isArray(fix.move) && fix.move[1] && !fix.move[0] && !fix.move[2] ? fix.move[1] : null);
  if (dyFix) out.push({ label: `${dyFix > 0 ? 'Raise' : 'Lower'} the whole path by ${amount(dyFix)}`, apply: () => shiftHeight(doc, dyFix) });

  if (Array.isArray(fix.move) && (fix.move[0] || fix.move[2]) && Array.isArray(doc.track?.points) && pointS && issue.sFrom !== undefined) {
    const [dx, , dz] = fix.move, pad = 0.5 / doc.track.points.length;
    const inside = s => { const a = frac(issue.sFrom - pad + 1), b = frac(issue.sTo + pad); return issue.sFrom === 0 && issue.sTo === 1 ? true : a <= b ? s >= a && s <= b : s >= a || s <= b; };
    const hit = pointS.map((s, i) => (inside(s) ? i : -1)).filter(i => i >= 0);
    out.push({ label: `Move this part of the track by ${amount(Math.hypot(dx, dz))}`, apply() {
      const d = clone(doc);
      if (hit.length) for (const i of hit) d.track.points[i] = [round(d.track.points[i][0] + dx, 3), round(d.track.points[i][1] + dz, 3)];
      else if (issue.worstAt) {
        let after = pointS.length - 1;
        for (let i = 0; i < pointS.length; i++) if (pointS[i] <= issue.worstAt.s) after = i;
        d.track.points.splice(after + 1, 0, [round(issue.worstAt.p[0] + dx, 3), round(issue.worstAt.p[2] + dz, 3)]);
      }
      return d;
    } });
  }

  // Swinging and jerky movement: the report gives the values that clear the stretch; a button shows only when its value is there.
  const cause = issue.cause ?? fix.cause, h = doc.height ?? {};
  if (Number.isFinite(fix.lead) && look.mode === 'ahead' && !Array.isArray(look.keys)) {
    const lead = look.lead ?? 0.1, next = round(fix.lead, 3);
    if (next > lead && next <= 0.5) out.push({ label: `Look further ahead (${Math.round(lead * 100)} % → ${Math.round(next * 100)} % of the path)`, apply() { const d = clone(doc); d.look = { ...(d.look ?? { mode: 'ahead' }), lead: next }; return d; } });
  }
  if (Number.isFinite(fix.heightSmooth) && h.mode === 'aboveGround' && fix.heightSmooth > (h.smooth ?? 0.03) && fix.heightSmooth <= 0.25) {
    out.push({ label: 'Follow the ground more loosely', apply() { const d = clone(doc); d.height.smooth = round(fix.heightSmooth, 3); return d; } });
  }
  // the editor's own remedies, which need no number
  const bend = issue.check === 'turn' || (issue.check === 'accel' && cause === 'bend');
  if (bend && Array.isArray(doc.track?.points) && doc.track.points.length >= 4 && pointS && issue.sFrom !== undefined) {
    out.push({ label: 'Round off the path here', apply: () => roundOffTrack(doc, issue, pointS) });
  }
  if (issue.check === 'accel' && cause === 'height') {
    if (h.mode === 'aboveGround' && pose) out.push({ label: 'Fly at one fixed level instead', apply() {
      let sum = 0; for (let i = 0; i < 64; i++) sum += pose(i / 64).p[1];
      const d = clone(doc); d.height = { mode: 'absolute', value: round(sum / 64, 2) }; return d;
    } });
    else if (h.mode === 'absolute' && Array.isArray(h.profile) && h.profile.length > 1) {
      out.push({ label: 'Halve the height changes', apply() {
        const mean = h.profile.reduce((a, e) => a + e[1], 0) / h.profile.length, d = clone(doc);
        d.height.profile = h.profile.map(([s, v]) => [s, round(mean + (v - mean) / 2, 3)]); return d;
      } });
    }
  }
  if (Number.isFinite(fix.duration) && fix.duration > doc.duration && fix.duration <= 600) {
    out.push({ label: `Make the loop ${fix.duration} s long (now ${doc.duration})`, apply() { const d = clone(doc); d.duration = fix.duration; return d; } });
  }
  return out;
}

/**
 * Round off the track through a stretch: each point in or next to it moves halfway towards the middle of its two
 * neighbours, which opens a tight bend and evens out a kink. The rest of the track stays where it is.
 * @param {object} doc
 * @param {{ sFrom: number, sTo: number, worstAt?: { s: number } }} issue  the stretch, as fractions of the path length
 * @param {number[]} pointS  each track point's place along the path
 */
export function roundOffTrack(doc, issue, pointS) {
  const P = doc.track.points, n = P.length, pad = 1 / n, whole = issue.sFrom === 0 && issue.sTo === 1;
  const a = frac(issue.sFrom - pad + 1), b = frac(issue.sTo + pad);
  let hit = pointS.map((s, i) => (whole || (a <= b ? s >= a && s <= b : s >= a || s <= b) ? i : -1)).filter(i => i >= 0);
  if (!hit.length) {
    const at = issue.worstAt?.s ?? issue.sFrom, gap = s => Math.min(frac(s - at + 1), frac(at - s + 1));
    hit = [pointS.reduce((best, s, i) => (gap(s) < gap(pointS[best]) ? i : best), 0)];
  }
  const d = clone(doc);
  for (const i of hit) {
    const p = P[i], q = P[(i + n - 1) % n], r = P[(i + 1) % n];
    d.track.points[i] = [round(0.5 * p[0] + 0.25 * (q[0] + r[0]), 3), round(0.5 * p[1] + 0.25 * (q[1] + r[1]), 3)];
  }
  return d;
}
