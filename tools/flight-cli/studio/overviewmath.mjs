// The pure parts of the studio's 3D overview (studio/overview.mjs): the orbit camera, the projection that puts the
// drawing on the splat, rays from the pointer, hit testing, and the edits a drag makes to a flight.
// No DOM and no Node imports, so the tests run it as it is.
//
// Conventions (the same as the monitor and the recorder): flight world, Y up, horizontal field of view in degrees,
// heading 0 looks along -Z and 90 along +X. A pose is { p, t, fov }.
import { clone, heightFn, tidyProfile } from '../editor/flightdoc.mjs';
import { clamp, closedSpline, frac, round } from '../editor/geom.mjs';

const RAD = Math.PI / 180;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const along = (o, d, t) => [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
const unit = v => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
/** Distance between two places on a loop, as a fraction of its length (0 to 0.5). */
export const cyclic = (a, b) => { const d = Math.abs(frac(a) - frac(b)); return Math.min(d, 1 - d); };

// ---------------------------------------------------------------- the orbit camera

/** Direction an orbit camera looks along. */
export const orbitDir = ({ yaw, pitch }) => {
  const h = yaw * RAD, e = pitch * RAD, c = Math.cos(e);
  return [Math.sin(h) * c, Math.sin(e), -Math.cos(h) * c];
};
/** { target, yaw, pitch, distance } -> the pose the monitor is given. The camera looks at `target` from `distance` away. */
export function orbitPose(cam, fov = 50) {
  const d = orbitDir(cam);
  return { p: along(cam.target, d, -cam.distance), t: [...cam.target], fov };
}
/** Clean an orbit state: finite numbers, pitch short of straight up or down, a distance above zero. */
export function tidyOrbit(cam, { minDistance = 1e-3, maxDistance = 1e6 } = {}) {
  const n = (v, f) => (Number.isFinite(Number(v)) ? Number(v) : f);
  const t = Array.isArray(cam?.target) ? cam.target : [0, 0, 0];
  return {
    target: [n(t[0], 0), n(t[1], 0), n(t[2], 0)],
    yaw: ((n(cam?.yaw, 0) % 360) + 360) % 360,
    pitch: clamp(n(cam?.pitch, -30), -89, 89),
    distance: clamp(n(cam?.distance, 1), minDistance, maxDistance),
  };
}
/** Turn the camera about its target. A drag to the right brings the right-hand side of the scene round to the front. */
export const orbitBy = (cam, dxPx, dyPx, degPerPx = 0.3) => ({ ...cam, yaw: (((cam.yaw + dxPx * degPerPx) % 360) + 360) % 360, pitch: clamp(cam.pitch + dyPx * degPerPx * -1, -89, 89) });
/**
 * Move nearer to or farther from `pivot` (a world point) by `factor` (below 1 is nearer). The direction of view is
 * kept, so the pivot stays on the same pixel.
 */
export function zoomAbout(cam, pivot, factor, { minDistance = 1e-3, maxDistance = 1e6 } = {}) {
  const k = clamp(cam.distance * factor, minDistance, maxDistance) / cam.distance;
  return { ...cam, target: [0, 1, 2].map(i => pivot[i] + (cam.target[i] - pivot[i]) * k), distance: cam.distance * k };
}
/** Slide the camera sideways and up so that what is at the target's depth follows the pointer by (dx, dy) pixels. */
export function panBy(cam, view, dxPx, dyPx) {
  const k = cam.distance / view.focal;
  return { ...cam, target: [0, 1, 2].map(i => cam.target[i] - view.r[i] * dxPx * k + view.u[i] * dyPx * k) };
}
/** How far back a camera must be for a ball of `radius` to fit a picture of this field of view and aspect. */
export function fitDistance(radius, fov, aspect) {
  const h = fov * RAD / 2, v = Math.atan(Math.tan(h) / aspect);
  return radius / Math.sin(Math.min(h, v));
}

// ---------------------------------------------------------------- projection and rays

/**
 * A pose and the rectangle its picture fills (CSS pixels) -> what `project` and `screenRay` need.
 * The basis is the monitor's: forward to the target, right level, up = right x forward; `fov` spans the width.
 */
export function viewOf(pose, rect) {
  let f = unit(sub(pose.t, pose.p)), r;
  if (Math.hypot(f[0], f[2]) < 1e-6 * Math.max(1e-9, Math.abs(f[1]))) r = [f[1] > 0 ? -1 : 1, 0, 0];      // straight up or down
  else { const l = Math.hypot(f[0], f[2]); r = [-f[2] / l, 0, f[0] / l]; }
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const focal = (rect.w / 2) / Math.tan((pose.fov ?? 60) * RAD / 2);
  return { p: [...pose.p], f, r, u, focal, cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2, x: rect.x, y: rect.y, w: rect.w, h: rect.h, near: 1e-4 };
}
/** The largest box of `aspect` that fits a w x h element, centred: where the monitor draws its picture. */
export function pictureRect(w, h, aspect) {
  let pw = w, ph = w / aspect;
  if (ph > h) { ph = h; pw = h * aspect; }
  return { x: (w - pw) / 2, y: (h - ph) / 2, w: pw, h: ph };
}
/** World point -> { x, y, z }: pixels, and depth along the view. null when it is behind the camera. */
export function project(view, P) {
  const d = sub(P, view.p), z = dot(d, view.f);
  if (!(z > view.near)) return null;
  const k = view.focal / z;
  return { x: view.cx + dot(d, view.r) * k, y: view.cy - dot(d, view.u) * k, z };
}
/** Pixels on screen that one world unit covers at depth z. */
export const pixelsPerUnit = (view, z) => view.focal / z;
/** The ray from the camera through a pixel. -> { o, d } with d a unit vector. */
export function screenRay(view, x, y) {
  const a = (x - view.cx) / view.focal, b = (y - view.cy) / view.focal;
  return { o: [...view.p], d: unit([0, 1, 2].map(i => view.f[i] + view.r[i] * a - view.u[i] * b)) };
}
/** Where a ray meets the level plane at height y. null when it runs away from it, nearly along it, or farther than maxT. */
export function rayPlaneY(ray, y, maxT = Infinity) {
  if (Math.abs(ray.d[1]) < 1e-6) return null;
  const t = (y - ray.o[1]) / ray.d[1];
  if (!(t > 0) || t > maxT) return null;
  return [ray.o[0] + ray.d[0] * t, y, ray.o[2] + ray.d[2] * t];
}
/** The height at which the upright line through (x, z) passes nearest a ray. null when the ray is itself upright. */
export function rayToVertical(ray, x, z) {
  const d = ray.d, h2 = d[0] * d[0] + d[2] * d[2];
  if (h2 < 1e-10) return null;
  const t = ((x - ray.o[0]) * d[0] + (z - ray.o[2]) * d[2]) / h2;      // nearest in plan; the upright line is free in y
  if (!(t > 0)) return null;
  return ray.o[1] + d[1] * t;
}
/** A world segment -> its two ends in pixels, cut where it passes behind the camera. null when all of it is behind. */
export function clipSegment(view, A, B) {
  const near = Math.max(view.near, 1e-6);
  let za = dot(sub(A, view.p), view.f), zb = dot(sub(B, view.p), view.f);
  if (za < near && zb < near) return null;
  if (za < near) { const k = (near - za) / (zb - za); A = along(A, sub(B, A), k); za = near; }
  else if (zb < near) { const k = (near - zb) / (za - zb); B = along(B, sub(A, B), k); zb = near; }
  const v = { ...view, near: near * 0.5 };
  return [project(v, A), project(v, B)];
}
/** The four far corners of a camera's view at distance `length`, for drawing it as a small pyramid. */
export function frustumCorners(pose, aspect, length) {
  const v = viewOf(pose, { x: 0, y: 0, w: 2, h: 2 / aspect }), hw = length * Math.tan((pose.fov ?? 60) * RAD / 2), hh = hw / aspect;
  const c = along(v.p, v.f, length);
  const at = (a, b) => [0, 1, 2].map(i => c[i] + v.r[i] * a * hw + v.u[i] * b * hh);
  return { apex: [...v.p], corners: [at(-1, 1), at(1, 1), at(1, -1), at(-1, -1)], up: at(0, 1.45), basis: v };
}

// ---------------------------------------------------------------- hit testing

/** Distance from a pixel to a segment, and how far along it the nearest place is. */
export function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
  return { d: Math.hypot(px - (ax + dx * t), py - (ay + dy * t)), t };
}
/**
 * The thing under the pointer. `items` are { x, y, r, z?, priority?, ... } discs or { ax, ay, bx, by, r, ... } lines
 * in pixels. Of those within reach, the highest priority wins, then the one nearest the pointer, then the nearest
 * the camera. -> the item, or null.
 */
export function pick(items, x, y, slop = 0) {
  let best = null, bd = 0;
  for (const it of items) {
    const d = it.ax !== undefined ? distToSegment(x, y, it.ax, it.ay, it.bx, it.by).d : Math.hypot(x - it.x, y - it.y);
    if (d > it.r + slop) continue;
    const p = it.priority ?? 0, bp = best?.priority ?? 0;
    if (!best || p > bp || (p === bp && (d < bd - 0.5 || (Math.abs(d - bd) <= 0.5 && (it.z ?? 0) < (best.z ?? 0))))) { best = it; bd = d; }
  }
  return best;
}
/**
 * The place on a drawn loop nearest a pixel. `pts` are the loop's samples in pixels (null where behind the camera),
 * sample i standing for position i / n along it. -> { s, d, x, y } or null. With `near` ({ s, window }) only that
 * stretch of the loop is searched.
 */
export function nearestOnLoop(pts, x, y, near = null) {
  const n = pts.length;
  let best = null;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    if (!a || !b) continue;
    if (near && cyclic((i + 0.5) / n, near.s) > near.window) continue;
    const { d, t } = distToSegment(x, y, a.x, a.y, b.x, b.y);
    if (!best || d < best.d) best = { s: frac((i + t) / n), d, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
  }
  return best;
}

// ---------------------------------------------------------------- the track and its heights

/**
 * Where each track point sits along the path the compiler draws through them, as a fraction of its length.
 * (The same curve as the compiler's: a closed spline spaced by chord length; the length is summed over `samples` steps.)
 */
export function pointFractionsOf(points, samples = 2048) {
  const sp = closedSpline(points), cum = new Float64Array(samples + 1);
  let prev = sp.at(0);
  for (let i = 1; i <= samples; i++) { const q = sp.at(i / samples); cum[i] = cum[i - 1] + Math.hypot(q[0] - prev[0], q[1] - prev[1]); prev = q; }
  const total = cum[samples] || 1;
  return sp.times.map(t => { const x = t * samples, i = Math.min(samples - 1, Math.floor(x)); return (cum[i] + (cum[i + 1] - cum[i]) * (x - i)) / total; });
}
/** How near (as a fraction of the path) a height handle must be to a place to count as that place's handle. */
export const ANCHOR_TOL = 0.004;
/**
 * The places along the path where the overview offers a height grip: every track point; for a circle the profile's
 * own handles, or four quarter points when it has none.
 */
export function heightAnchors(doc, pointS = null) {
  if (Array.isArray(doc.track?.points)) return pointS ?? pointFractionsOf(doc.track.points);
  const pr = doc.height?.profile;
  return Array.isArray(pr) && pr.length >= 2 ? pr.map(e => e[0]) : [0, 0.25, 0.5, 0.75];
}
const nearestHandle = (profile, s, tol) => {
  let best = -1, bd = tol;
  profile.forEach((e, i) => { const d = cyclic(e[0], s); if (d <= bd) { bd = d; best = i; } });
  return best;
};
/**
 * Give the height profile a handle at each of `anchors`, at the height the path has there now, keeping every handle
 * it already has. The shape of the path is unchanged where it was level and changes very little elsewhere; what
 * it buys is that each anchor then has a height of its own, so moving one leaves the others where they are.
 * -> { doc, index }: a new flight, and for each anchor the index of its handle in doc.height.profile.
 */
export function ensureHandles(doc, anchors, tol = ANCHOR_TOL) {
  const f = heightFn(doc), list = (doc.height.profile ?? []).map(e => ({ s: e[0], v: e[1], a: -1 }));
  anchors.forEach((s, k) => {
    const i = nearestHandle(list.map(q => [q.s]), s, tol);
    if (i >= 0 && list[i].a < 0) list[i].a = k;
    else list.push({ s: round(Math.min(0.9999, frac(s)), 4), v: round(f(s), 3), a: k });
  });
  list.sort((p, q) => p.s - q.s);
  for (let i = 1; i < list.length; i++) if (list[i].s <= list[i - 1].s) list[i].s = round(list[i - 1].s + 0.0001, 4);
  const kept = list.filter(q => q.s < 1), d = clone(doc), index = anchors.map(() => -1);
  d.height.profile = kept.map(q => [q.s, q.v]);
  if (d.height.value === undefined) d.height.value = kept[0]?.v ?? 0;
  kept.forEach((q, i) => { if (q.a >= 0) index[q.a] = i; });
  return { doc: d, index };
}
/**
 * The edit a height grip makes: the path's height at anchor `k` becomes `value` (in the flight's own height mode:
 * a world Y for "absolute", a height above the ground for "aboveGround"). Every other handle keeps its value.
 * -> { doc, handle }: the new flight and the index of the handle that moved.
 */
export function setHeightAt(doc, anchors, k, value, tol = ANCHOR_TOL) {
  const r = ensureHandles(doc, anchors, tol), i = r.index[k];
  if (i < 0) return { doc, handle: -1 };
  r.doc.height.profile[i][1] = round(value, 3);
  return { doc: r.doc, handle: i };
}
/**
 * Keep height handles with the track points they belong to when the points move along the path (a point dragged,
 * added or removed changes where every point sits as a fraction of the length). A handle within `tol` of old
 * position oldS[k] goes to newS[map[k]]; a handle whose point is gone, or that belongs to no point, stays where it is.
 * @param {number[][]} profile  [[s, value], ...]
 * @param {number[]} oldS       where the points were
 * @param {number[]} newS       where they are now
 * @param {number[]} [map]      old point index -> new point index, or -1 when the point was removed (default: same index)
 */
export function reanchorProfile(profile, oldS, newS, map = null, tol = ANCHOR_TOL) {
  const out = profile.map(([s, v]) => {
    let best = -1, bd = tol;
    oldS.forEach((o, k) => { const d = cyclic(o, s); if (d <= bd) { bd = d; best = k; } });
    const to = best < 0 ? -1 : map ? map[best] : best;
    if (to < 0 || newS[to] === undefined) return [s, v];
    let delta = frac(s) - frac(oldS[best]);
    if (delta > 0.5) delta -= 1; else if (delta < -0.5) delta += 1;
    return [frac(newS[to] + delta), v];
  });
  return tidyProfile(out);
}
const withProfile = (doc, d, oldS, newS, map) => {
  if (Array.isArray(doc.height?.profile) && oldS) d.height.profile = reanchorProfile(doc.height.profile, oldS, newS, map);
  return d;
};
/** Move track point `i` to [x, z]. Height handles that sit at track points stay with their points. */
export function movePoint(doc, i, xz, oldS = null) {
  const d = clone(doc);
  d.track.points[i] = [round(xz[0], 3), round(xz[1], 3)];
  return withProfile(doc, d, oldS ?? pointFractionsOf(doc.track.points), pointFractionsOf(d.track.points), null);
}
/**
 * Add a track point at [x, z], where the path is at fraction `s` of its length. It goes between the two points
 * that are either side of `s`. -> { doc, index } with the new point's index, or null when it would sit on a neighbour.
 */
export function insertPoint(doc, s, xz, oldS = null) {
  const pts = doc.track.points, S = oldS ?? pointFractionsOf(pts);
  let after = pts.length - 1;
  for (let k = 0; k < pts.length; k++) if (S[k] <= frac(s)) after = k;
  const p = [round(xz[0], 3), round(xz[1], 3)], a = pts[after], b = pts[(after + 1) % pts.length];
  if ((p[0] === a[0] && p[1] === a[1]) || (p[0] === b[0] && p[1] === b[1])) return null;
  const d = clone(doc), index = after + 1;
  d.track.points.splice(index, 0, p);
  const map = pts.map((_, k) => (k < index ? k : k + 1));
  return { doc: withProfile(doc, d, S, pointFractionsOf(d.track.points), map), index };
}
/** Remove track point `i`. null when that would leave fewer than three (a closed track needs three). */
export function removePoint(doc, i, oldS = null) {
  const pts = doc.track.points;
  if (pts.length <= 3 || !pts[i]) return null;
  const d = clone(doc), S = oldS ?? pointFractionsOf(pts);
  d.track.points.splice(i, 1);
  // Removing the first point makes the next one the start of the loop: every position shifts back by where it was.
  const map = pts.map((_, k) => (k === i ? -1 : k < i ? k : k - 1));
  if (i === 0 && Array.isArray(doc.height?.profile)) {
    const shift = S[1], rot = k => frac(k - shift);
    const moved = doc.height.profile.map(([s, v]) => [rot(s), v]);
    d.height.profile = reanchorProfile(tidyProfile(moved), S.map(rot), pointFractionsOf(d.track.points), map);
    return d;
  }
  return withProfile(doc, d, S, pointFractionsOf(d.track.points), map);
}
/** Where on a circle track fraction `s` is, as [x, z] (the compiler's rule: startDeg at s = 0, counter-clockwise unless told). */
export function circleAt(circle, s) {
  const a = ((circle.startDeg ?? 0) + (circle.clockwise ? 1 : -1) * 360 * frac(s)) * RAD;
  return [circle.center[0] + circle.radius * Math.cos(a), circle.center[1] + circle.radius * Math.sin(a)];
}
/** Move a circle track's centre to [x, z]. */
export function moveCircle(doc, xz) {
  const d = clone(doc);
  d.track.circle.center = [round(xz[0], 3), round(xz[1], 3)];
  return d;
}
/**
 * The edit the radius handle makes. The handle sits where the circle starts (s = 0) and slides along its spoke:
 * the radius becomes how far [x, z] is from the centre along that spoke. The start angle is left alone, so the
 * loop's timing does not shift.
 */
export function setCircleRadius(doc, xz, min = 1e-3) {
  const c = doc.track.circle, a = (c.startDeg ?? 0) * RAD;
  const along = (xz[0] - c.center[0]) * Math.cos(a) + (xz[1] - c.center[1]) * Math.sin(a);
  const d = clone(doc);
  d.track.circle.radius = round(Math.max(min, along), 3);
  return d;
}
