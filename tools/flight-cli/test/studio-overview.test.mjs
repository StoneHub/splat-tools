// The pure parts of the studio's 3D overview: the orbit camera, projection and rays, hit testing, and the edits a
// drag makes to a flight (studio/overviewmath.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileFlight, validateFlight } from '../src/path/compile.mjs';
import { cameraBasis } from '../src/preview/points.mjs';
import { heightFn } from '../editor/flightdoc.mjs';
import {
  orbitPose, orbitBy, zoomAbout, panBy, fitDistance, tidyOrbit, viewOf, pictureRect, project, screenRay, rayPlaneY, rayToVertical,
  clipSegment, frustumCorners, distToSegment, pick, nearestOnLoop, pointFractionsOf, heightAnchors, ensureHandles, setHeightAt,
  reanchorProfile, movePoint, insertPoint, removePoint, circleAt, moveCircle, setCircleRadius, cyclic,
} from '../studio/overviewmath.mjs';

const near = (a, b, tol, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} is not within ${tol} of ${b}`);
const RECT = { x: 10, y: 20, w: 800, h: 500 };
const CAM = { target: [1, 0.5, -2], yaw: 35, pitch: -28, distance: 9 };
const FLAT = {
  version: 1, name: 't', duration: 10, fov: 60,
  track: { points: [[2, 0], [1.4, 1.6], [0, 2.2], [-1.5, 1.5], [-2, 0], [-1.4, -1.5], [0, -2], [1.5, -1.4]], closed: true },
  height: { mode: 'absolute', value: 1.5 }, look: { mode: 'subject', target: [0, 0.5, 0] },
};
const SHAPED = { ...FLAT, height: { mode: 'absolute', value: 1.5, profile: [[0, 1.2], [0.25, 1.6], [0.5, 2.0], [0.75, 1.6]] } };
const CIRCLE = { ...FLAT, track: { circle: { center: [0.5, -0.5], radius: 3, startDeg: 40, clockwise: false } } };
const compiles = doc => { const v = validateFlight(doc); assert.ok(v.ok, v.errors?.join('; ')); return compileFlight(doc, null); };

test('orbit: heading 0 looks along -Z, 90 along +X, and a negative pitch looks down', () => {
  const a = orbitPose({ target: [0, 0, 0], yaw: 0, pitch: 0, distance: 5 });
  assert.deepEqual(a.p.map(v => Math.round(v * 1e6) / 1e6), [0, 0, 5]);
  const b = orbitPose({ target: [0, 0, 0], yaw: 90, pitch: 0, distance: 5 });
  near(b.p[0], -5, 1e-9); near(b.p[2], 0, 1e-9);
  const c = orbitPose({ target: [1, 2, 3], yaw: 0, pitch: -30, distance: 4 }, 42);
  assert.ok(c.p[1] > 2, 'the camera is above its target');
  near(Math.hypot(c.p[0] - 1, c.p[1] - 2, c.p[2] - 3), 4, 1e-9);
  assert.equal(c.fov, 42);
  assert.deepEqual(c.t, [1, 2, 3]);
});

test('orbit: bad numbers are tidied, pitch stops short of the poles', () => {
  const t = tidyOrbit({ target: [1, NaN, 2], yaw: -30, pitch: 200, distance: -4 }, { minDistance: 0.1 });
  assert.deepEqual(t, { target: [1, 0, 2], yaw: 330, pitch: 89, distance: 0.1 });
  assert.equal(orbitBy({ ...CAM, pitch: -88 }, 0, 100).pitch, -89);
  assert.equal(orbitBy(CAM, 10, 0).yaw, 38);
});

test('projection: the basis is the rough renderer\'s (and so the monitor\'s)', () => {
  const pose = orbitPose(CAM, 50), v = viewOf(pose, RECT), b = cameraBasis(pose);
  for (let i = 0; i < 3; i++) { near(v.f[i], b.f[i], 1e-12); near(v.r[i], b.r[i], 1e-12); near(v.u[i], b.u[i], 1e-12); }
  near(v.focal, 400 / Math.tan(25 * Math.PI / 180), 1e-9);
  const c = project(v, CAM.target);
  near(c.x, 410, 1e-9); near(c.y, 270, 1e-9); near(c.z, 9, 1e-9);
  // the picture's edge: a point `fov / 2` off to the right lands on the right edge
  const edge = [0, 1, 2].map(i => pose.p[i] + v.f[i] * 3 + v.r[i] * 3 * Math.tan(25 * Math.PI / 180));
  near(project(v, edge).x, 810, 1e-9);
  assert.equal(project(v, [0, 1, 2].map(i => pose.p[i] - v.f[i])), null, 'behind the camera');
});

test('projection: a camera looking straight down still has a basis', () => {
  const v = viewOf({ p: [0, 5, 0], t: [0, 0, 0], fov: 60 }, RECT);
  for (const k of ['f', 'r', 'u']) near(Math.hypot(...v[k]), 1, 1e-12, k);
  near(v.r[0] * v.f[0] + v.r[1] * v.f[1] + v.r[2] * v.f[2], 0, 1e-12);
});

test('rays: a ray through a point\'s pixel passes through the point', () => {
  const v = viewOf(orbitPose(CAM, 50), RECT);
  for (const P of [[0, 0, 0], [2.5, 1.2, -3], [-1, -0.4, 1.5], [1, 0.5, -2]]) {
    const s = project(v, P), ray = screenRay(v, s.x, s.y), t = Math.hypot(P[0] - ray.o[0], P[1] - ray.o[1], P[2] - ray.o[2]);
    for (let i = 0; i < 3; i++) near(ray.o[i] + ray.d[i] * t, P[i], 1e-9);
    const hit = rayPlaneY(ray, P[1]);
    for (let i = 0; i < 3; i++) near(hit[i], P[i], 1e-9, 'on the level plane');
    near(rayToVertical(ray, P[0], P[2]), P[1], 1e-9, 'on the upright line');
  }
});

test('rays: a level plane the ray cannot reach gives null, not a far-off point', () => {
  const v = viewOf(orbitPose({ ...CAM, pitch: -10 }, 50), RECT);
  assert.equal(rayPlaneY(screenRay(v, 410, 20), CAM.target[1] - 1), null, 'a ray going up never meets a plane below');
  const level = { o: [0, 1, 0], d: [1, 0, 0] };
  assert.equal(rayPlaneY(level, 0), null);
  assert.equal(rayPlaneY(screenRay(v, 410, 400), -1, 5), null, 'farther than allowed');
  assert.equal(rayToVertical({ o: [0, 5, 0], d: [0, -1, 0] }, 1, 1), null);
});

test('zoom keeps the pivot under the pointer; pan moves the scene with the pointer', () => {
  const pose = orbitPose(CAM, 50), v = viewOf(pose, RECT), pivot = [2, 0.2, -3.5], before = project(v, pivot);
  const z = zoomAbout(CAM, pivot, 0.6), after = project(viewOf(orbitPose(z, 50), RECT), pivot);
  near(after.x, before.x, 1e-9); near(after.y, before.y, 1e-9);
  near(z.distance, 5.4, 1e-12);
  assert.equal(zoomAbout(CAM, pivot, 1e-9, { minDistance: 0.5 }).distance, 0.5);
  const p = panBy(CAM, v, 40, -25), moved = project(viewOf(orbitPose(p, 50), RECT), CAM.target);
  near(moved.x, 410 + 40, 1e-9); near(moved.y, 270 - 25, 1e-9);
});

test('framing: a ball at the fit distance touches the narrower side of the picture', () => {
  const d = fitDistance(2, 50, 1.6), vfov = 2 * Math.atan(Math.tan(25 * Math.PI / 180) / 1.6);
  near(d * Math.sin(vfov / 2), 2, 1e-12);
  assert.deepEqual(pictureRect(1000, 500, 1.6), { x: 100, y: 0, w: 800, h: 500 });
  assert.deepEqual(pictureRect(800, 800, 1.6), { x: 0, y: 150, w: 800, h: 500 });
});

test('a segment that passes behind the camera is cut, not thrown across the screen', () => {
  const pose = { p: [0, 0, 0], t: [0, 0, -1], fov: 60 }, v = viewOf(pose, RECT);
  assert.equal(clipSegment(v, [0, 0, 1], [1, 0, 2]), null);
  const [a, b] = clipSegment(v, [0, 0, -2], [0.5, 0, 3]);
  assert.ok(a && b && Number.isFinite(b.x) && b.x > a.x);
  const whole = clipSegment(v, [0, 0, -2], [1, 0, -4]);
  near(whole[0].x, 410, 1e-9);
});

test('the camera pyramid: its far corners are the corners of that camera\'s picture', () => {
  const pose = { p: [1, 2, 3], t: [0, 1.5, -2], fov: 70 }, fr = frustumCorners(pose, 1.6, 0.8), v = viewOf(pose, { x: 0, y: 0, w: 1600, h: 1000 });
  const want = [[0, 0], [1600, 0], [1600, 1000], [0, 1000]];
  fr.corners.forEach((c, i) => { const s = project(v, c); near(s.x, want[i][0], 1e-6); near(s.y, want[i][1], 1e-6); near(s.z, 0.8, 1e-9); });
  assert.ok(project(v, fr.up).y < 0, 'the mark for "up" is above the top edge');
});

test('hit testing: priority first, then the nearest to the pointer, then the nearest to the camera', () => {
  const items = [
    { kind: 'path', ax: 0, ay: 100, bx: 200, by: 100, r: 6, priority: 0 },
    { kind: 'point', index: 0, x: 100, y: 100, r: 8, z: 5, priority: 2 },
    { kind: 'point', index: 1, x: 104, y: 100, r: 8, z: 3, priority: 2 },
    { kind: 'grip', index: 0, x: 100, y: 82, r: 7, z: 5, priority: 3 },
  ];
  assert.equal(pick(items, 50, 103).kind, 'path');
  assert.equal(pick(items, 50, 110), null);
  assert.equal(pick(items, 99, 100).index, 0);
  assert.equal(pick(items, 105, 101).index, 1);
  assert.equal(pick(items, 102, 100).index, 1, 'equally near: the one in front');
  assert.equal(pick(items, 100, 88).kind, 'grip', 'the grip wins where it overlaps the point');
  assert.equal(pick(items, 50, 108, 3).kind, 'path', 'slop widens the reach');
  near(distToSegment(5, 5, 0, 0, 10, 0).d, 5, 1e-12);
});

test('the nearest place on the drawn path, and searching only near the playhead', () => {
  const n = 100, pts = Array.from({ length: n }, (_, i) => ({ x: 200 + 100 * Math.cos(i / n * 2 * Math.PI), y: 200 + 100 * Math.sin(i / n * 2 * Math.PI), z: 1 }));
  const a = nearestOnLoop(pts, 305, 200);
  assert.ok(cyclic(a.s, 0) < 0.006); near(a.d, 5, 0.2);
  near(nearestOnLoop(pts, 200, 310).s, 0.25, 0.006);
  const local = nearestOnLoop(pts, 305, 200, { s: 0.5, window: 0.1 });
  near(local.s, 0.5, 0.11);
  pts[0] = null;
  assert.ok(nearestOnLoop(pts, 305, 200).s > 0.009, 'samples behind the camera are skipped');
});

test('track points: where each sits along the compiled path', () => {
  const c = compiles(FLAT), S = pointFractionsOf(FLAT.track.points);
  assert.equal(S[0], 0);
  S.forEach((s, k) => { const p = c.poseAtS(s).p; near(p[0], FLAT.track.points[k][0], 2e-3); near(p[2], FLAT.track.points[k][1], 2e-3); });
  for (let k = 1; k < S.length; k++) assert.ok(S[k] > S[k - 1]);
  assert.deepEqual(heightAnchors(FLAT), S);
  assert.deepEqual(heightAnchors(CIRCLE), [0, 0.25, 0.5, 0.75]);
  assert.deepEqual(heightAnchors({ ...CIRCLE, height: SHAPED.height }), [0, 0.25, 0.5, 0.75]);
});

test('height grip on a level path: one point rises, every other point stays exactly where it was', () => {
  const S = pointFractionsOf(FLAT.track.points), { doc, handle } = setHeightAt(FLAT, S, 3, 2.4);
  const c = compiles(doc);
  near(c.poseAtS(S[3]).p[1], 2.4, 1e-3);
  S.forEach((s, k) => { if (k !== 3) near(c.poseAtS(s).p[1], 1.5, 1e-3, `point ${k}`); });
  assert.equal(doc.height.profile.length, 8);
  assert.equal(doc.height.profile[handle][1], 2.4);
  assert.equal(FLAT.height.profile, undefined, 'the flight passed in is not changed');
  // far side of the loop: still level (no swing from a lone bump)
  near(c.poseAtS(frac5(S[3] + 0.5)).p[1], 1.5, 0.02);
});
const frac5 = s => s - Math.floor(s);

test('height grip on a shaped path: the existing handles are kept and the shape barely moves when the grips are made', () => {
  const S = pointFractionsOf(SHAPED.track.points), f0 = heightFn(SHAPED), made = ensureHandles(SHAPED, S);
  const f1 = heightFn(made.doc);
  let worst = 0;
  for (let i = 0; i < 200; i++) worst = Math.max(worst, Math.abs(f1(i / 200) - f0(i / 200)));
  assert.ok(worst < 0.02, `the shape moved by ${worst}`);
  for (const [s, v] of SHAPED.height.profile) assert.ok(made.doc.height.profile.some(e => e[0] === s && e[1] === v), `handle at ${s} kept`);
  assert.ok(made.index.every(i => i >= 0));
  assert.equal(made.index[0], 0, 'the point at the start uses the handle that was already there');
  const again = ensureHandles(made.doc, S);
  assert.deepEqual(again.doc.height.profile, made.doc.height.profile, 'making them twice adds nothing');

  const { doc } = setHeightAt(SHAPED, S, 5, 0.9), c = compiles(doc), f2 = heightFn(doc);
  near(c.poseAtS(S[5]).p[1], 0.9, 1e-3);
  S.forEach((s, k) => { if (k !== 5) near(f2(s), f1(s), 1e-3, `point ${k}`); });
});

test('height grip above the ground: the value is a height above the ground, not a world height', () => {
  const doc = { ...FLAT, height: { mode: 'aboveGround', value: 0.6 } }, S = pointFractionsOf(doc.track.points);
  const r = setHeightAt(doc, S, 2, 1.1);
  assert.equal(r.doc.height.mode, 'aboveGround');
  assert.equal(r.doc.height.profile[r.handle][1], 1.1);
  assert.ok(validateFlight(r.doc).ok);
});

test('height grip on a circle: four quarter grips are made, then one moves', () => {
  const A = heightAnchors(CIRCLE), { doc } = setHeightAt(CIRCLE, A, 1, 2.2), c = compiles(doc);
  assert.deepEqual(doc.height.profile, [[0, 1.5], [0.25, 2.2], [0.5, 1.5], [0.75, 1.5]]);
  near(c.poseAtS(0.25).p[1], 2.2, 1e-6);
  near(c.poseAtS(0.75).p[1], 1.5, 1e-6);
});

test('handles stay with their points when a point is dragged', () => {
  const S = pointFractionsOf(FLAT.track.points), raised = setHeightAt(FLAT, S, 3, 2.4).doc;
  const moved = movePoint(raised, 3, [-2.6, 2.3]), S2 = pointFractionsOf(moved.track.points), c = compiles(moved);
  assert.deepEqual(moved.track.points[3], [-2.6, 2.3]);
  assert.ok(Math.abs(S2[3] - S[3]) > 0.002, 'the point is somewhere else along the path now');
  near(c.poseAtS(S2[3]).p[1], 2.4, 2e-3, 'the raised point is still raised');
  S2.forEach((s, k) => { if (k !== 3) near(c.poseAtS(s).p[1], 1.5, 2e-3, `point ${k}`); });
  assert.equal(moved.height.profile.length, 8);
  // a handle that belongs to no point is left where it is
  const re = reanchorProfile([[0, 1], [0.123, 2], [0.5, 3]], [0, 0.5], [0, 0.56]);
  assert.deepEqual(re, [[0, 1], [0.123, 2], [0.56, 3]]);
});

test('adding a point: it goes between its neighbours, and the path and its heights barely change', () => {
  const S = pointFractionsOf(FLAT.track.points), raised = setHeightAt(FLAT, S, 3, 2.4).doc, c0 = compiles(raised);
  const s = (S[4] + S[5]) / 2, at = c0.poseAtS(s).p, r = insertPoint(raised, s, [at[0], at[2]]);
  assert.equal(r.index, 5);
  assert.equal(r.doc.track.points.length, 9);
  const c1 = compiles(r.doc), S2 = pointFractionsOf(r.doc.track.points);
  near(c1.poseAtS(S2[3]).p[1], 2.4, 2e-3);
  near(c1.poseAtS(S2[5]).p[0], at[0], 2e-3);
  let worst = 0;
  for (let i = 0; i < 100; i++) { const a = c0.poseAtS(i / 100).p; let best = Infinity; for (let j = 0; j < 400; j++) { const b = c1.poseAtS(j / 400).p; best = Math.min(best, Math.hypot(a[0] - b[0], a[2] - b[2])); } worst = Math.max(worst, best); }
  assert.ok(worst < 0.03, `the path moved by ${worst}`);
  assert.equal(insertPoint(raised, S[4], raised.track.points[4]), null, 'not on top of a point that is there');
  const last = insertPoint(FLAT, 0.97, [1.9, -0.7]);
  assert.equal(last.index, 8, 'after the last point, before the loop closes');
});

test('removing a point: heights stay with the points that are left; three points is the fewest', () => {
  const S = pointFractionsOf(FLAT.track.points), raised = setHeightAt(FLAT, S, 3, 2.4).doc;
  const d = removePoint(raised, 5), c = compiles(d), S2 = pointFractionsOf(d.track.points);
  assert.equal(d.track.points.length, 7);
  near(c.poseAtS(S2[3]).p[1], 2.4, 2e-3);
  near(c.poseAtS(S2[5]).p[1], 1.5, 2e-3);
  // the first point: the loop now starts at what was the second, and the raised point is still the raised one
  const d0 = removePoint(raised, 0), c0 = compiles(d0), S0 = pointFractionsOf(d0.track.points);
  assert.deepEqual(d0.track.points[0], FLAT.track.points[1]);
  near(c0.poseAtS(S0[2]).p[1], 2.4, 2e-3, 'what was point 3 is point 2');
  near(c0.poseAtS(S0[5]).p[1], 1.5, 0.02);
  const tri = { ...FLAT, track: { points: [[0, 0], [2, 0], [1, 2]], closed: true } };
  assert.equal(removePoint(tri, 1), null);
  assert.equal(removePoint(FLAT, 99), null);
});

test('circle track: the centre moves, and the radius handle slides along its spoke', () => {
  const c = compiles(CIRCLE), k = CIRCLE.track.circle;
  for (const s of [0, 0.3, 0.8]) { const p = c.poseAtS(s).p, q = circleAt(k, s); near(q[0], p[0], 1e-9); near(q[1], p[2], 1e-9); }
  assert.deepEqual(moveCircle(CIRCLE, [1.23456, -2]).track.circle.center, [1.235, -2]);
  const start = circleAt(k, 0), out = [k.center[0] + (start[0] - k.center[0]) * 1.5, k.center[1] + (start[1] - k.center[1]) * 1.5];
  const wider = setCircleRadius(CIRCLE, out);
  near(wider.track.circle.radius, 4.5, 1e-3);
  assert.equal(wider.track.circle.startDeg, 40, 'the start angle is not touched');
  // off the spoke: only the part along the spoke counts
  const side = setCircleRadius(CIRCLE, [out[0] - Math.sin(40 * Math.PI / 180) * 2, out[1] + Math.cos(40 * Math.PI / 180) * 2]);
  near(side.track.circle.radius, 4.5, 1e-3);
  assert.equal(setCircleRadius(CIRCLE, k.center, 0.2).track.circle.radius, 0.2, 'never zero or negative');
  compiles(wider);
});
