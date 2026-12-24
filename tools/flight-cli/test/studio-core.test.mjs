// The studio's pure parts: the timeline's curve edits, turning a look into tilt and pan curves, the command
// schemas, the WebMCP registration (against a small fake of document.modelContext), the sentences a fit is
// reported in, the stand-in for the views fit, and the edits of track points by index. Nothing here opens a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { syntheticScene } from './fixtures/synthetic.mjs';
import { sceneFromBuffers } from '../src/scene/scene.mjs';
import { validateFlight, compileFlight } from '../src/path/compile.mjs';
import * as fit from '../src/path/fit.mjs';
import { CURVES, addKey, moveKey, removeKey, shiftCurve, flattenCurve, curveKeys, curveFn, addSlow, setSlow, removeSlow } from '../studio/curves.mjs';
import { wrap180, viewAngles, lookCurves, toEditableLook, panSupported } from '../studio/look.mjs';
import { schemaProblem } from '../studio/commands.mjs';
import { toolFor, registerWebMcp } from '../studio/webmcp.mjs';
import { fitSentences, fitFailure, startPose } from '../studio/core.mjs';
import { flightFromShots as standinShots } from '../studio/standin/shots.mjs';
import { addPointAt, asPoints, heightGrips, movePointTo, pointS, removePointAt, setPointHeight } from '../studio/pathedit.mjs';

const s = syntheticScene(), scene = sceneFromBuffers(s.meta, { occ: s.occ, ground: s.ground });
const orbit = (over = {}) => ({ version: 1, name: 'round-the-box', duration: 20, fov: 60, track: { circle: { center: [3, 0], radius: 4.5, startDeg: 0, clockwise: false } },
  height: { mode: 'absolute', value: 2 }, look: { mode: 'subject', target: [3, 1.5, 0] }, ...over });
const ahead = (over = {}) => orbit({ look: { mode: 'ahead', lead: 0.12, pitch: -8 }, ...over });

test('curves: the first handle on a flat curve keeps the loop closed, and edits stay valid flights', () => {
  const doc = ahead();
  assert.equal(CURVES.height.editable(doc), true);
  assert.equal(curveKeys(doc, 'height'), null, 'one level: no handles');
  const a = addKey(doc, 'height', 0.3);
  assert.ok(a && curveKeys(a.doc, 'height').length === 2, 'one handle where asked and one on the far side');
  assert.equal(curveKeys(a.doc, 'height')[a.index][0], 0.3);
  assert.equal(curveKeys(doc, 'height'), null, 'the original is not touched');
  const m = moveKey(a.doc, 'height', a.index, 0.34, 3.5).doc;
  assert.deepEqual(curveKeys(m, 'height')[a.index], [0.34, 3.5]);
  assert.ok(validateFlight(m).ok);
  // a handle cannot be dragged past its neighbour
  const b = addKey(m, 'height', 0.5), far = moveKey(b.doc, 'height', b.index, 0.05, 2).doc, keys = curveKeys(far, 'height');
  assert.ok(keys.every((k, i) => !i || k[0] > keys[i - 1][0]), 'still in order');
  assert.ok(validateFlight(far).ok);
  const up = shiftCurve(far, 'height', 0.5);
  assert.ok(curveKeys(up, 'height').every((k, i) => Math.abs(k[1] - keys[i][1] - 0.5) < 1e-9));
  const gone = removeKey(far, 'height', 0);
  assert.equal(curveKeys(gone, 'height').length, keys.length - 1);
  assert.equal(curveKeys(flattenCurve(far, 'height'), 'height'), null);
  assert.ok(validateFlight(flattenCurve(far, 'height')).ok);
});

test('curves: tilt and pan are editable only when the look follows the path', () => {
  assert.equal(CURVES.tilt.editable(orbit()), false);
  assert.equal(CURVES.tilt.editable(ahead()), true);
  const t = addKey(ahead(), 'tilt', 0.2);
  assert.ok(t && validateFlight(t.doc).ok);
  assert.equal(curveKeys(t.doc, 'tilt')[t.index][1], -8, 'the new handle sits on the curve as it was');
  assert.equal(addKey(t.doc, 'tilt', 0.2), null, 'not two handles in one place');
  assert.equal(moveKey(t.doc, 'tilt', t.index, 0.2, 200).doc.look.pitch[t.index][1], 89, 'tilt stops at straight up');
  if (panSupported()) {
    const p = addKey(ahead(), 'pan', 0.6), moved = moveKey(p.doc, 'pan', p.index, 0.6, 25).doc;
    assert.ok(validateFlight(moved).ok);
    assert.ok(Math.abs(curveFn(moved, 'pan')(0.6) - 25) < 1e-6);
  }
});

test('curves: slow stretches are added, resized, sped up and removed', () => {
  const a = addSlow(ahead(), 0.5, { half: 0.06, factor: 0.5 });
  assert.deepEqual(a.doc.speed.slow, [{ from: 0.44, to: 0.56, factor: 0.5 }]);
  const wider = setSlow(a.doc, 0, { to: 0.7, factor: 0.25 });
  assert.deepEqual(wider.speed.slow[0], { from: 0.44, to: 0.7, factor: 0.25 });
  assert.ok(validateFlight(wider).ok);
  const none = removeSlow(wider, 0);
  assert.ok(!none.speed?.slow?.length);
  assert.ok(validateFlight(none).ok);
});

test('look: angles, and a subject look becomes tilt and pan curves that show the same view', () => {
  assert.equal(wrap180(190), -170);
  assert.equal(wrap180(-181), 179);
  const a = viewAngles({ p: [0, 0, 0], t: [1, 1, 0] });
  assert.ok(Math.abs(a.tilt - 45) < 1e-9 && Math.abs(a.heading) < 1e-9);
  const doc = orbit(), before = compileFlight(doc, scene);
  const poses = Array.from({ length: 64 }, (_, i) => before.pose(i / 64)), c = lookCurves(poses);
  assert.equal(c.tilt.length, 64);
  assert.ok(c.tilt.every(v => v < 0), 'the orbit looks down at its subject');
  if (!panSupported()) return;
  const r = toEditableLook(doc, scene);
  assert.equal(r.doc.look.mode, 'ahead');
  assert.ok(validateFlight(r.doc).ok);
  assert.ok(r.maxError < 1, `the view moves ${r.maxError} degrees at most`);
  const after = compileFlight(r.doc, scene);
  for (const u of [0, 0.21, 0.5, 0.83]) {
    const x = viewAngles(before.pose(u)), y = viewAngles(after.pose(u));
    assert.ok(Math.abs(x.tilt - y.tilt) < 1 && Math.abs(wrap180(x.heading - y.heading)) < 1, `the same view at u ${u}`);
  }
  // a subject outside the loop: the view winds a whole turn against the direction of travel, which a pan curve cannot hold
  assert.throws(() => toEditableLook(orbit({ look: { mode: 'subject', target: [30, 1.5, 0] } }), scene), /whole circle/);
});

test('commands: input is checked against the schema before anything runs', () => {
  const schema = { type: 'object', properties: { seconds: { type: 'number', minimum: 0 }, track: { type: 'string', enum: ['height', 'tilt'] }, p: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } }, required: ['seconds'], additionalProperties: false };
  assert.equal(schemaProblem(schema, { seconds: 2, track: 'tilt', p: [1, 2, 3] }), null);
  assert.match(schemaProblem(schema, {}), /seconds/);
  assert.match(schemaProblem(schema, { seconds: 'two' }), /expected a number/);
  assert.match(schemaProblem(schema, { seconds: -1 }), /seconds/);
  assert.match(schemaProblem(schema, { seconds: 1, track: 'roll' }), /height, tilt/);
  assert.match(schemaProblem(schema, { seconds: 1, p: [1, 2] }), /p/);
  assert.match(schemaProblem(schema, { seconds: 1, other: true }), /other/);
});

test('webmcp: every agent command is registered once, with its hints, and unregisters by aborting (a fake modelContext)', async () => {
  const calls = [], tools = [];
  const modelContext = { async registerTool(tool, opts) { if (tool.name === 'broken') throw new Error('refused'); tools.push(tool); calls.push(opts); } };
  const list = [
    { name: 'get_flight', description: 'Read', inputSchema: { type: 'object' }, agent: true, readOnly: true },
    { name: 'export_video', description: 'Record', inputSchema: { type: 'object' }, agent: true, consequential: true },
    { name: 'seek', description: 'Seek', inputSchema: { type: 'object' }, agent: true },
    { name: 'broken', description: 'x', inputSchema: { type: 'object' }, agent: true },
    { name: 'dismiss_note', description: 'page only', inputSchema: { type: 'object' } },
  ];
  const ran = [], commands = { list, run: async (name, args) => { ran.push([name, args]); return { ok: true, name }; } };
  const r = await registerWebMcp(commands, { modelContext });
  assert.equal(r.available, true);
  assert.deepEqual(r.registered, ['get_flight', 'export_video', 'seek']);
  assert.deepEqual(r.failed, [{ name: 'broken', error: 'refused' }]);
  const by = Object.fromEntries(tools.map(t => [t.name, t]));
  assert.deepEqual(by.get_flight.annotations, { readOnlyHint: true });
  assert.deepEqual(by.export_video.annotations, { readOnlyHint: false, consequentialHint: true });
  assert.deepEqual(by.seek.annotations, { readOnlyHint: false });
  assert.deepEqual(await by.seek.execute({ seconds: 2 }), { ok: true, name: 'seek' });
  assert.deepEqual(ran, [['seek', { seconds: 2 }]]);
  const refusing = toolFor(list[2], async () => { throw new Error('There is no path yet.'); });
  assert.deepEqual(await refusing.execute({}), { ok: false, error: 'There is no path yet.' }, 'a refusal goes back as a sentence, not as a throw');
  assert.ok(calls.every(o => o.signal instanceof AbortSignal && !o.signal.aborted));
  r.unregister();
  assert.ok(calls.every(o => o.signal.aborted), 'one abort unregisters them all');
  // no modelContext (Safari, Firefox, Chrome without the flag): nothing happens and nothing throws
  assert.deepEqual({ ...(await registerWebMcp(commands, { modelContext: undefined })), unregister: 0 }, { available: false, registered: [], failed: [], unregister: 0 });
  assert.equal(toolFor(list[0], commands.run).name, 'get_flight');
});

test('a fit is reported in plain sentences, and the closing gap only when it matters', () => {
  const flight = { duration: 12 };
  assert.deepEqual(fitSentences({ flownSeconds: 14.23, length: 30, closeGap: 0.1, notes: [] }, flight, scene), ['Made a 12 s loop from 14.2 s of flying.']);
  const gap = fitSentences({ flownSeconds: 9, length: 30, closeGap: 2.1, notes: ['Left out 1.2 s of standing still.'] }, flight, scene);
  assert.equal(gap[1], 'You stopped 2.10 units short of where you started; the last stretch was filled in.');
  assert.equal(gap[2], 'Left out 1.2 s of standing still.');
  assert.match(fitFailure(new Error('The recording has only 6 usable camera samples.')), /^The recording has only 6 usable camera samples\. You are still flying/);
  assert.match(fitFailure(new Error('flight "x" has 1 problem:\n  - look.pitch[5] value: expected a number >= -89 and <= 89, got -89.2')), /^That recording could not be made into a path \(look\.pitch\[5\] value.*Fly a wider loop/);
});

test('the place to start flying is in free space, looking at the scene', () => {
  const p = startPose(scene, 60);
  assert.ok(scene.clearance(p.p) > 0, 'not inside anything');
  assert.ok(p.p.every(Number.isFinite) && p.t.every(Number.isFinite));
  assert.ok(Math.hypot(p.t[0] - p.p[0], p.t[2] - p.p[2]) > 0.1 * scene.scale);
});

test('views: three or more views make a valid closed loop that passes through each of them', () => {
  const shots = [[7.5, 2, 0], [3, 2.4, 4.5], [-1.5, 2, 0], [3, 1.8, -4.5]].map(p => { const d = [3 - p[0], 1.5 - p[1], 0 - p[2]], n = Math.hypot(...d); return { p, d: d.map(v => v / n) }; });
  for (const [label, make] of [['the stand-in', standinShots], ...(typeof fit.flightFromShots === 'function' ? [['src/path/fit.mjs', fit.flightFromShots]] : [])]) {
    const { flight, stats } = make(shots, scene, { name: 'views', fov: 60, duration: 16 });
    assert.ok(validateFlight(flight).ok, `${label}: ${validateFlight(flight).errors?.[0]}`);
    assert.equal(flight.duration, 16, label);
    assert.ok(Array.isArray(stats.notes), label);
    const c = compileFlight(flight, scene), N = 400, path = Array.from({ length: N }, (_, i) => c.poseAtS(i / N));
    for (const shot of shots) {
      const near = path.reduce((a, q) => { const d = Math.hypot(q.p[0] - shot.p[0], q.p[1] - shot.p[1], q.p[2] - shot.p[2]); return d < a.d ? { d, q } : a; }, { d: Infinity, q: null });
      assert.ok(near.d < 0.35, `${label}: the loop passes ${near.d.toFixed(2)} from the view at ${shot.p}`);
      const v = [near.q.t[0] - near.q.p[0], near.q.t[1] - near.q.p[1], near.q.t[2] - near.q.p[2]], n = Math.hypot(...v);
      const cos = (v[0] * shot.d[0] + v[1] * shot.d[1] + v[2] * shot.d[2]) / n;
      assert.ok(cos > Math.cos(12 * Math.PI / 180), `${label}: there the camera looks ${(Math.acos(Math.min(1, cos)) * 180 / Math.PI).toFixed(1)} degrees off the view`);
    }
    assert.throws(() => make(shots.slice(0, 2), scene, {}), label);
  }
});

test('points: moving, adding and removing a point leaves every other point at its own height', () => {
  const doc = { version: 1, name: 'corners', duration: 16, fov: 60, track: { points: [[7.5, 0], [3, 4.5], [-1.5, 0], [3, -4.5]], closed: true },
    height: { mode: 'absolute', value: 2 }, look: { mode: 'subject', target: [3, 1.5, 0] } };
  const yAt = d => { const c = compileFlight(d, scene); return pointS(d).map(f => c.poseAtS(f).p[1]); };
  const near = (a, b, what) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 0.01, `${what}: point ${i} is at ${v}, expected ${b[i]}`));
  // one point goes up: the height becomes a profile with a handle for each point
  const up = setPointHeight(doc, 1, 3.2).doc;
  assert.ok(validateFlight(up).ok);
  assert.equal(up.height.profile.length, 4);
  near(yAt(up), [2, 3.2, 2, 2], 'after raising point 1');
  assert.equal(doc.height.profile, undefined, 'the original is not touched');
  // moving a point far along the path keeps each height with its point
  const moved = movePointTo(up, 2, [-4, 2.5]);
  assert.deepEqual(moved.track.points[2], [-4, 2.5]);
  near(yAt(moved), [2, 3.2, 2, 2], 'after moving point 2');
  // a point added on the path takes the height the path has there, and the rest stay
  const added = addPointAt(moved, 0.1, [6.2, 2.9]);
  assert.equal(added.index, 1);
  assert.equal(added.doc.track.points.length, 5);
  const y5 = yAt(added.doc);
  near([y5[0], y5[2], y5[3], y5[4]], [2, 3.2, 2, 2], 'after adding a point');
  assert.equal(addPointAt(moved, 0, [7.5, 0]), null, 'not on top of its neighbour');
  // removing the first point (the loop then starts at the next) and a middle one
  const less = removePointAt(added.doc, 0);
  near(yAt(less).slice(1), [3.2, 2, 2], 'after removing the first point');
  const three = removePointAt(less, 2);
  assert.equal(three.track.points.length, 3);
  assert.ok(validateFlight(three).ok);
  assert.equal(removePointAt(three, 0), null, 'a closed path keeps three points');
  // a circle has no points: its height grips are four quarter points, and it becomes points on request
  const ring = orbit();
  assert.equal(pointS(ring), null);
  assert.deepEqual(heightGrips(ring), [0, 0.25, 0.5, 0.75]);
  const lifted = setPointHeight(ring, 2, 2.8).doc, c = compileFlight(lifted, scene);
  assert.ok(Math.abs(c.poseAtS(0.5).p[1] - 2.8) < 0.01 && Math.abs(c.poseAtS(0).p[1] - 2) < 0.01);
  const pts = asPoints(ring), a = compileFlight(ring, scene), b = compileFlight(pts, scene);
  assert.equal(pts.track.points.length, 8);
  assert.equal(asPoints(doc), doc, 'a track of points is left as it is');
  let worst = 0;
  for (let i = 0; i < 64; i++) { const p = a.poseAtS(i / 64).p, q = b.poseAtS(i / 64).p; worst = Math.max(worst, Math.hypot(p[0] - q[0], p[2] - q[2])); }
  assert.ok(worst < 0.03 * ring.track.circle.radius, `the points follow the circle (${worst.toFixed(3)} off at most)`);
});
