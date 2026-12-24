// Pure edits on the three curves of a flight that the timeline shows (camera height, tilt, pan) and on its slow
// zones. Each function returns a new flight and leaves every other field alone. No DOM and no Node imports.
//
// A curve is a number (one level for the whole loop) or a profile [[s, value], ...] (s: fraction of the path length).
import { clone, profileFn, tidyProfile } from '../editor/flightdoc.mjs';
import { frac, round } from '../editor/geom.mjs';

const lookOf = d => d.look ?? { mode: 'ahead' };
const mean = p => p.reduce((a, e) => a + e[1], 0) / p.length;

export const CURVES = {
  height: {
    title: 'Height', unit: '', min: -1e6, max: 1e6, decimals: 3,
    editable: () => true,
    get: d => d.height.profile ?? d.height.value ?? 0,
    set(d, v) {
      if (Array.isArray(v)) { d.height.profile = v; d.height.value = round(d.height.value ?? mean(v), 3); }
      else { d.height.value = v; delete d.height.profile; }
    },
  },
  tilt: {
    title: 'Tilt', unit: '°', min: -89, max: 89, decimals: 1,
    editable: d => lookOf(d).mode === 'ahead',
    get: d => lookOf(d).pitch ?? 0,
    set(d, v) { d.look = { ...lookOf(d), pitch: v }; },
  },
  pan: {
    title: 'Pan', unit: '°', min: -360, max: 360, decimals: 1,
    editable: d => lookOf(d).mode === 'ahead',
    get: d => lookOf(d).pan ?? 0,
    set(d, v) { d.look = { ...lookOf(d), pan: v }; },
  },
};

const limit = (track, v) => { const c = CURVES[track]; return round(Math.min(c.max, Math.max(c.min, v)), c.decimals); };

/** The curve's setting: a number or a profile. */
export const curveValue = (doc, track) => CURVES[track].get(doc);
/** The curve as f(s), the way the compiler reads it. */
export const curveFn = (doc, track) => profileFn(curveValue(doc, track));
export const curveKeys = (doc, track) => { const v = curveValue(doc, track); return Array.isArray(v) ? v : null; };

/**
 * Add a handle at s, on the curve as it is. The first handle comes with a second one on the far side of the loop,
 * so dragging it changes this part and leaves the far side where it is (one handle alone is just one level).
 * @returns {{ doc: object, index: number } | null}  null when a handle is already there
 */
export function addKey(doc, track, s) {
  s = round(Math.min(0.9999, Math.max(0, frac(s))), 4);
  const f = curveFn(doc, track), keys = curveKeys(doc, track) ?? [];
  if (keys.some(k => Math.abs(k[0] - s) < 0.0002)) return null;
  const far = round(frac(s + 0.5), 4);
  const list = [...keys.map(k => [...k]), [s, limit(track, f(s))], ...(keys.length ? [] : [[far, limit(track, f(far))]])].sort((a, b) => a[0] - b[0]);
  const d = clone(doc);
  CURVES[track].set(d, list);
  return { doc: d, index: list.findIndex(k => k[0] === s) };
}

/**
 * Move handle `index` to (s, value). Handles keep their order along the path: one dragged past its neighbour stops next to it.
 * @returns {{ doc: object, index: number } | null}
 */
export function moveKey(doc, track, index, s, value) {
  const keys = curveKeys(doc, track);
  if (!keys || !keys[index]) return null;
  const lo = index > 0 ? keys[index - 1][0] + 0.0005 : 0, hi = index < keys.length - 1 ? keys[index + 1][0] - 0.0005 : 0.9999;
  if (hi < lo) return null;
  const list = keys.map(k => [...k]);
  list[index] = [round(Math.min(hi, Math.max(lo, s)), 4), limit(track, value)];
  const d = clone(doc);
  CURVES[track].set(d, list);
  return { doc: d, index };
}

/** Remove a handle. The last two become one level. */
export function removeKey(doc, track, index) {
  const keys = curveKeys(doc, track);
  if (!keys || !keys[index]) return doc;
  const list = keys.filter((_, i) => i !== index), d = clone(doc);
  if (list.length <= 1) CURVES[track].set(d, limit(track, list[0]?.[1] ?? keys[index][1]));
  else CURVES[track].set(d, list);
  return d;
}

/** Raise or lower the whole curve. */
export function shiftCurve(doc, track, dv) {
  const v = curveValue(doc, track), d = clone(doc);
  if (Array.isArray(v)) {
    const lo = Math.min(...v.map(k => k[1])), hi = Math.max(...v.map(k => k[1])), c = CURVES[track];
    dv = Math.min(c.max - hi, Math.max(c.min - lo, dv));            // the shape is kept: the whole curve stops at a limit
    CURVES[track].set(d, v.map(([s, x]) => [s, limit(track, x + dv)]));
    if (track === 'height' && d.height.value !== undefined) d.height.value = round(d.height.value + dv, 3);
  } else CURVES[track].set(d, limit(track, v + dv));
  return d;
}

/** One level instead of a profile: the curve's mean. */
export function flattenCurve(doc, track) {
  if (!curveKeys(doc, track)) return doc;
  const f = curveFn(doc, track), d = clone(doc);
  let sum = 0;
  for (let i = 0; i < 64; i++) sum += f(i / 64);
  CURVES[track].set(d, limit(track, round(sum / 64, 2)));
  return d;
}

// ---------------------------------------------------------------- slow zones

const zoneS = v => round(Math.min(0.9999, Math.max(0, frac(v))), 4);

/** A slow zone centred on s. -> { doc, index } */
export function addSlow(doc, s, { half = 0.06, factor = 0.5 } = {}) {
  const d = clone(doc);
  d.speed = { mode: 'constant', ...(d.speed ?? {}) };
  d.speed.slow = [...(d.speed.slow ?? []), { from: zoneS(s - half + 1), to: zoneS(s + half), factor }];
  return { doc: d, index: d.speed.slow.length - 1 };
}

/** Change a slow zone's from, to or factor. null when the result would have no length. */
export function setSlow(doc, index, patch) {
  const z = doc.speed?.slow?.[index];
  if (!z) return null;
  const next = { ...z };
  if (patch.from !== undefined) next.from = zoneS(patch.from);
  if (patch.to !== undefined) next.to = zoneS(patch.to);
  if (patch.factor !== undefined) next.factor = round(Math.min(4, Math.max(0.05, patch.factor)), 2);
  if (next.from === next.to || !Number.isFinite(next.from) || !Number.isFinite(next.to) || !Number.isFinite(next.factor)) return null;
  const d = clone(doc);
  d.speed.slow[index] = next;
  return d;
}

export function removeSlow(doc, index) {
  if (!doc.speed?.slow?.[index]) return doc;
  const d = clone(doc);
  d.speed.slow.splice(index, 1);
  if (!d.speed.slow.length) delete d.speed.slow;
  return d;
}

export { tidyProfile };
