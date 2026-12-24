// Where the camera looks, as two angles over time (tilt and pan), and turning a "subject" or "keys" look into an
// editable one (look.mode "ahead" with pitch and pan curves). Pure: no DOM and no Node imports.
//
// Angles are degrees. Heading is measured on the top map: 0 = +X, 90 = +Z, so a growing heading turns clockwise
// (to the right). Pan is the heading of the view less the heading of the travel; tilt is positive upwards.
import { compileFlight, validateFlight } from '../src/path/compile.mjs';
import { periodicSpline } from '../src/path/spline.mjs';
import { clone } from '../editor/flightdoc.mjs';
import { round } from '../editor/geom.mjs';

const DEG = 180 / Math.PI;
export const wrap180 = a => ((a + 180) % 360 + 360) % 360 - 180;

let panKnown = null;
/** Does this build's flight format know look.pan? (It arrived after the studio was started; without it the pan track is read-only.) */
export function panSupported() {
  panKnown ??= validateFlight({ version: 1, duration: 10, track: { circle: { center: [0, 0], radius: 1 } }, height: { mode: 'absolute', value: 0 }, look: { mode: 'ahead', pan: 10 } }).ok;
  return panKnown;
}

/** Tilt and heading of a pose's view direction. */
export function viewAngles(pose) {
  const dx = pose.t[0] - pose.p[0], dy = pose.t[1] - pose.p[1], dz = pose.t[2] - pose.p[2];
  return { tilt: Math.atan2(dy, Math.hypot(dx, dz)) * DEG, heading: Math.atan2(dz, dx) * DEG };
}

/** Angle between the view directions of two poses. */
export function viewError(a, b) {
  const u = [a.t[0] - a.p[0], a.t[1] - a.p[1], a.t[2] - a.p[2]], v = [b.t[0] - b.p[0], b.t[1] - b.p[1], b.t[2] - b.p[2]];
  const lu = Math.hypot(...u) || 1, lv = Math.hypot(...v) || 1;
  return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (lu * lv)))) * DEG;
}

/** Make a cyclic list of angles continuous (no jumps of 360) and bring its mean into -180..180. */
export function unwrap(list) {
  const out = Float64Array.from(list);
  for (let i = 1; i < out.length; i++) out[i] = out[i - 1] + wrap180(out[i] - out[i - 1]);
  let mean = 0;
  for (const v of out) mean += v;
  const shift = Math.round(mean / out.length / 360) * 360;
  if (shift) for (let i = 0; i < out.length; i++) out[i] -= shift;
  return out;
}

/**
 * The view's tilt and pan at each of a cyclic list of poses evenly spaced in time. Pan is relative to the travel
 * direction, continuous along the list.
 * @param {{ p: number[], t: number[] }[]} poses
 * @returns {{ tilt: Float64Array, pan: Float64Array }}
 */
export function lookCurves(poses) {
  const n = poses.length, tilt = new Float64Array(n), pan = new Float64Array(n);
  let travel = 0;
  for (let i = 0; i < n; i++) {
    const a = poses[(i + n - 1) % n].p, b = poses[(i + 1) % n].p, dx = b[0] - a[0], dz = b[2] - a[2];
    if (Math.hypot(dx, dz) > 1e-9) travel = Math.atan2(dz, dx) * DEG;       // standing still: keep the last heading
    const v = viewAngles(poses[i]);
    tilt[i] = v.tilt; pan[i] = wrap180(v.heading - travel);
  }
  return { tilt, pan: unwrap(pan) };
}

const SETS = [1, 4, 6, 8, 12, 16, 24];
/** The fewest evenly spaced handles whose curve stays within `tolerance` of the target (n samples at i / n). */
function fewestKeys(target, tolerance, decimals) {
  const n = target.length;
  let pick = null;
  for (const m of SETS) {
    const set = Array.from({ length: m }, (_, i) => i / m), vals = set.map(s => target[Math.round(s * n) % n]);
    const f = m === 1 ? () => vals[0] : periodicSpline(set, vals).at;
    let err = 0;
    for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(f(i / n) - target[i]));
    pick = m === 1 ? round(vals[0], decimals) : set.map((s, i) => [round(s, 4), round(vals[i], decimals)]);
    if (err <= tolerance) break;
  }
  return pick;
}

/**
 * The same view as now, as look.mode "ahead" with tilt and pan curves that can be edited on the timeline.
 * @param {object} doc     a valid flight
 * @param {object} scene
 * @param {{ lead?: number, tolerance?: number, n?: number }} [o]  tolerance in degrees
 * @returns {{ doc: object, maxError: number, pan: boolean }}  maxError: the largest angle between the old and the new view
 * @throws an Error with a plain sentence when a pan curve cannot hold this look
 */
export function toEditableLook(doc, scene, { lead = 0.12, tolerance = 1, n = 96 } = {}) {
  if ((doc.look?.mode ?? 'ahead') === 'ahead') return { doc, maxError: 0, pan: panSupported() };
  const withPan = panSupported();
  const now = compileFlight(doc, scene);
  const plain = { mode: 'ahead', lead, pitch: 0, ...(withPan ? { pan: 0 } : {}) };
  const base = compileFlight({ ...doc, look: plain }, scene);
  const dTilt = new Float64Array(n), dHead = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = viewAngles(now.poseAtS(i / n)), b = viewAngles(base.poseAtS(i / n));
    dTilt[i] = a.tilt - b.tilt; dHead[i] = wrap180(a.heading - b.heading);
  }
  const d = clone(doc);
  d.look = { mode: 'ahead', lead, pitch: fewestKeys(dTilt, tolerance, 1) };
  if (Array.isArray(d.look.pitch)) d.look.pitch = d.look.pitch.map(([s, v]) => [s, Math.max(-89, Math.min(89, v))]); else d.look.pitch = Math.max(-89, Math.min(89, d.look.pitch));
  if (withPan) {
    const turn = unwrap(dHead);
    if (Math.abs(turn[n - 1] + wrap180(turn[0] - turn[n - 1]) - turn[0]) > 180) {
      throw new Error('The view turns a whole circle relative to the direction of travel, which a pan curve cannot hold. Keep the look as it is, or set a subject.');
    }
    // which way this build turns for a positive pan, measured rather than assumed
    const probe = compileFlight({ ...doc, look: { ...plain, pan: 10 } }, scene);
    const sign = wrap180(viewAngles(probe.poseAtS(0)).heading - viewAngles(base.poseAtS(0)).heading) >= 0 ? 1 : -1;
    const pan = fewestKeys(turn.map(v => sign * v), tolerance, 1);
    d.look.pan = Array.isArray(pan) ? pan.map(([s, v]) => [s, Math.max(-360, Math.min(360, v))]) : Math.max(-360, Math.min(360, pan));
  }
  const made = compileFlight(d, scene);
  let maxError = 0;
  for (let i = 0; i < n; i++) maxError = Math.max(maxError, viewError(now.poseAtS((i + 0.5) / n), made.poseAtS((i + 0.5) / n)));
  return { doc: d, maxError, pan: withPan };
}
