// The studio's flying camera (studio/flycore.mjs): movement, easing, collision and slide, escape from solid,
// the heading convention, poses, and the recorder that feeds fitFlight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flyStep, poseOf, stateOf, dirOf, approach, shapeAxis, createRecorder, flyDefaults, turnBetween, homePose } from '../studio/flycore.mjs';
import { headingDir } from '../src/preview/cli.mjs';
import { syntheticScene, BOX, DECK } from './fixtures/synthetic.mjs';

const scene = syntheticScene();
const at = (p, yaw = 0, pitch = 0) => ({ p: [...p], yaw, pitch, v: [0, 0, 0] });
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);
const nearVec = (a, b, eps = 1e-9) => a.forEach((v, i) => near(v, b[i], eps));
/** Hold one input for `seconds`, at `hz` steps a second. Returns the last state and every state on the way. */
function hold(state, input, seconds, sceneOrNull, opts, hz = 60) {
  const trail = [];
  for (let i = 0, n = Math.round(seconds * hz); i < n; i++) { state = flyStep(state, input, 1 / hz, sceneOrNull, opts); trail.push(state); }
  return { state, trail };
}
const FWD = { move: [0, 0, 1] }, NONE = { move: [0, 0, 0] };

test('heading: 0 looks along -Z, 90 along +X, pitch + looks up, as headingDir does', () => {
  nearVec(dirOf({ yaw: 0, pitch: 0 }), [0, 0, -1]);
  nearVec(dirOf({ yaw: 90, pitch: 0 }), [1, 0, 0]);
  nearVec(dirOf({ yaw: 180, pitch: 0 }), [0, 0, 1]);
  nearVec(dirOf({ yaw: 270, pitch: 0 }), [-1, 0, 0]);
  nearVec(dirOf({ yaw: 40, pitch: 90 }), [0, 1, 0]);
  for (const [yaw, pitch] of [[0, 0], [33, 12], [147, -40], [301, 77]]) nearVec(dirOf({ yaw, pitch }), headingDir(yaw, pitch), 1e-12);
});

test('poseOf gives the renderer pose, and stateOf reads it back', () => {
  const s = { p: [1, 2, 3], yaw: 123, pitch: -17, v: [0, 0, 0] }, pose = poseOf(s, 72);
  assert.deepEqual(pose.p, [1, 2, 3]);
  assert.equal(pose.fov, 72);
  nearVec(pose.t.map((v, i) => v - pose.p[i]), dirOf(s), 1e-12);
  const back = stateOf(pose);
  near(back.yaw, 123, 1e-9); near(back.pitch, -17, 1e-9);
  assert.deepEqual(back.v, [0, 0, 0]);
  assert.notEqual(pose.p, s.p, 'the pose does not share the state\'s array');
  // a target far away, and one straight up
  near(stateOf({ p: [0, 0, 0], t: [10, 0, 0] }).yaw, 90, 1e-9);
  near(stateOf({ p: [0, 0, 0], t: [-3, 0, 0] }).yaw, 270, 1e-9);
  assert.equal(stateOf({ p: [0, 0, 0], t: [0, 5, 0] }).pitch, 89);
});

test('forward moves along the view direction; right is level; up is world up', () => {
  const opts = { speed: 2 };
  const fwd = hold(at([0, 5, 0], 90, 0), FWD, 3, null, opts).state;
  assert.ok(fwd.p[0] > 4 && Math.abs(fwd.p[1] - 5) < 1e-9 && Math.abs(fwd.p[2]) < 1e-9, `went ${fwd.p}`);
  const down = hold(at([0, 5, 0], 0, -30), FWD, 3, null, opts).state, d = dirOf({ yaw: 0, pitch: -30 });
  const moved = down.p.map((v, i) => v - [0, 5, 0][i]), dist = Math.hypot(...moved);
  nearVec(moved.map(v => v / dist), d, 1e-9);
  assert.ok(down.p[1] < 5, 'looking down and pushing forward descends');
  const right = hold(at([0, 5, 0], 0, -30), { move: [1, 0, 0] }, 2, null, opts).state;
  assert.ok(right.p[0] > 2 && Math.abs(right.p[1] - 5) < 1e-9 && Math.abs(right.p[2]) < 1e-9, 'right at heading 0 is +X, level');
  const right90 = hold(at([0, 5, 0], 90, 0), { move: [1, 0, 0] }, 2, null, opts).state;
  assert.ok(right90.p[2] > 2 && Math.abs(right90.p[0]) < 1e-9, 'right at heading 90 is +Z (down on the top map)');
  const up = hold(at([0, 5, 0], 0, -30), { move: [0, 1, 0] }, 2, null, opts).state;
  assert.ok(up.p[1] > 7 && Math.abs(up.p[0]) < 1e-9 && Math.abs(up.p[2]) < 1e-9, 'up is +Y whatever the pitch');
});

test('speed eases in, tops out at the set speed, and eases to a stop', () => {
  const opts = { speed: 2, accel: 5 };
  const { state, trail } = hold(at([0, 5, 0]), FWD, 3, null, opts);
  const speeds = trail.map(s => Math.hypot(...s.v));
  for (let i = 1; i < speeds.length; i++) assert.ok(speeds[i] >= speeds[i - 1] - 1e-12, 'speed never dips while accelerating');
  assert.ok(speeds[0] < 0.2 * 2, 'no jump to full speed on the first frame');
  near(speeds[Math.round(60 / 5) - 1], 2 * (1 - Math.exp(-1)), 1e-9);       // one time constant: 63 %
  near(speeds.at(-1), 2, 1e-5);
  // let go: it coasts to a stop over about speed / accel, then is exactly still
  const stop = hold(state, NONE, 3, null, opts);
  const coast = Math.hypot(...stop.state.p.map((v, i) => v - state.p[i]));
  near(coast, 2 / 5, 0.01);
  assert.deepEqual(stop.state.v, [0, 0, 0]);
  assert.deepEqual(stop.trail.at(-1).p, stop.trail.at(-2).p, 'no drift once stopped');
});

test('the same input gives the same path at 30 and at 120 frames a second', () => {
  const opts = { speed: 1.5, accel: 5 }, input = { move: [0.3, 0.2, 1], boost: 0.5 };
  const a = hold(at([0, 5, 0], 20, 10), input, 2, null, opts, 30).state, b = hold(at([0, 5, 0], 20, 10), input, 2, null, opts, 120).state;
  nearVec(a.p, b.p, 1e-9); nearVec(a.v, b.v, 1e-9);
});

test('boost multiplies the speed; a diagonal is no faster than straight', () => {
  const opts = { speed: 1, boost: 3 };
  near(Math.hypot(...hold(at([0, 5, 0]), { move: [0, 0, 1], boost: 1 }, 4, null, opts).state.v), 3, 1e-6);
  near(Math.hypot(...hold(at([0, 5, 0]), { move: [1, 1, 1] }, 4, null, opts).state.v), 1, 1e-6);
  near(Math.hypot(...hold(at([0, 5, 0]), { move: [0, 0, 0.5] }, 4, null, opts).state.v), 0.5, 1e-6);
});

test('look turns at the given rates, wraps the heading and stops short of straight up', () => {
  const s = hold(at([0, 5, 0], 350, 0), { look: [30, 0] }, 1, null, {}).state;
  near(s.yaw, 20, 1e-9);
  const up = hold(at([0, 5, 0]), { look: [0, 200] }, 1, null, {}).state;
  assert.equal(up.pitch, 89);
  assert.equal(hold(at([0, 5, 0]), { look: [0, -200] }, 1, null, { pitchLimit: 80 }).state.pitch, -80);
  assert.deepEqual(up.p, [0, 5, 0], 'looking does not move the camera');
});

test('collision: the camera stops short of a wall and never enters it', () => {
  const opts = { speed: 2, margin: 0.5, pushThrough: Infinity };
  const { state, trail } = hold(at([-1, 1.5, 0], 90), FWD, 5, scene, opts);        // fly +X at the box face x = 2
  for (const s of trail) { assert.ok(!scene.solidAt(...s.p), `inside solid at ${s.p}`); assert.ok(scene.clearance(s.p) >= 0.5 * 0.84, `clearance ${scene.clearance(s.p)} at ${s.p}`); }
  assert.ok(state.p[0] < BOX.x[0] - 0.3 && state.p[0] > BOX.x[0] - 1, `stopped at x ${state.p[0]}`);
  assert.ok(state.hit, 'the state says it is held');
  assert.ok(Math.hypot(...state.v) < 0.05, 'no speed stored up against the wall');
  // without a scene, or with margin 0, it goes straight through
  assert.ok(hold(at([-1, 1.5, 0], 90), FWD, 5, null, opts).state.p[0] > 6);
  assert.ok(hold(at([-1, 1.5, 0], 90), FWD, 5, scene, { speed: 2, margin: 0 }).state.p[0] > 6);
});

test('collision: it slides along a wall instead of sticking', () => {
  const opts = { speed: 2, margin: 0.5, pushThrough: Infinity };
  const { state, trail } = hold(at([0.5, 1.5, -0.8], 135), FWD, 3, scene, opts);    // heading 135: +X and +Z, into the face and along it
  for (const s of trail) assert.ok(scene.clearance(s.p) >= 0.5 * 0.84, `clearance ${scene.clearance(s.p)} at ${s.p}`);
  assert.ok(state.p[2] > 1.5, `it kept moving along the face (z ${state.p[2]})`);
  assert.ok(trail.some(s => s.hit), 'it touched');
  // and over the ground: pushing down and forward skims it
  const skim = hold(at([-8, 2, 8], 0, -45), FWD, 4, scene, opts);
  for (const s of skim.trail) assert.ok(scene.clearance(s.p) >= 0.5 * 0.84);
  assert.ok(skim.state.p[2] < 4, `it slid forward over the ground (z ${skim.state.p[2]})`);
  assert.ok(skim.state.p[1] < 1, 'and came down to it');
});

test('collision: a fast camera does not jump through a thin slab', () => {
  const opts = { speed: 30, margin: 0.4, pushThrough: Infinity };                   // the deck is one voxel thick
  let s = at([-4, 1, 0]);
  for (let i = 0; i < 20; i++) { s = flyStep(s, { move: [0, 1, 0] }, 0.1, scene, opts); assert.ok(s.p[1] < DECK.y[0], `y ${s.p[1]} at step ${i}`); }
});

test('never trapped: from inside solid every way leads out, and collision works again outside', () => {
  const opts = { speed: 2, margin: 0.5, pushThrough: Infinity }, inside = [3, 1.5, 0];
  assert.ok(scene.solidAt(...inside));
  for (const yaw of [0, 90, 180, 270]) {
    const out = hold(at(inside, yaw), FWD, 4, scene, opts).state;
    assert.ok(!scene.solidAt(...out.p) && scene.clearance(out.p) >= 0.5, `heading ${yaw} got out to ${out.p}`);
  }
  // out through the +X face, turn round, and the box is solid again
  const out = hold(at(inside, 90), FWD, 4, scene, opts).state;
  const back = hold({ ...out, yaw: 270, v: [0, 0, 0] }, FWD, 5, scene, opts);
  for (const s of back.trail) assert.ok(!scene.solidAt(...s.p));
  assert.ok(back.state.p[0] > BOX.x[1] + 0.3);
});

test('never trapped: starting closer than the margin, it can leave, cannot go deeper, and can thread a narrow gap', () => {
  const opts = { speed: 2, margin: 0.5, pushThrough: Infinity };
  const close = [BOX.x[0] - 0.2, 1.5, 0];                                           // 0.2 from the face, inside the margin
  assert.ok(scene.clearance(close) < 0.5 && !scene.solidAt(...close));
  const leave = hold(at(close, 270), FWD, 2, scene, opts).state;
  assert.ok(leave.p[0] < BOX.x[0] - 1, `left to x ${leave.p[0]}`);
  const deeper = hold(at(close, 90), FWD, 2, scene, opts);
  for (const s of deeper.trail) assert.ok(!scene.solidAt(...s.p), 'pushing at the wall from inside the margin does not enter it');
  // between the ground and the deck there are 3 units: with a margin of 2 nowhere under the deck is "clear"
  const wide = { speed: 2, margin: 2, pushThrough: Infinity }, under = [-4, 1.5, 0];
  assert.ok(scene.clearance(under) < 2);
  const along = hold(at(under, 0), FWD, 5, scene, wide);
  assert.ok(along.state.p[2] < -7, `flew along under the deck and out (z ${along.state.p[2]})`);
  for (const s of along.trail) assert.ok(!scene.solidAt(...s.p));
  const side = hold(at(under, 90), FWD, 3, scene, wide).state;
  assert.ok(side.p[0] > DECK.x[1], `and out sideways (x ${side.p[0]})`);
});

test('leaning on a surface long enough goes through it, and not before', () => {
  const opts = { speed: 2, margin: 0.5, pushThrough: 1 };
  const early = hold(at([1, 1.5, 0], 90), FWD, 1.2, scene, opts).state;             // about 0.6 s to reach it, 0.6 s leaning
  assert.ok(early.p[0] < BOX.x[0] && early.push > 0, `still outside at ${early.p[0]}, leaning for ${early.push}`);
  const later = hold(at([1, 1.5, 0], 90), FWD, 6, scene, opts).state;
  assert.ok(later.p[0] > BOX.x[1] + 0.5, `through the box to x ${later.p[0]}`);
  assert.equal(later.push, 0, 'and free again on the far side');
  // letting go resets the count
  let s = hold(at([1, 1.5, 0], 90), FWD, 1.3, scene, opts).state;
  s = hold(s, NONE, 0.2, scene, opts).state;
  assert.equal(s.push, 0);
  // sliding is not leaning
  const slide = hold(at([0.5, 1.5, -0.8], 135), FWD, 3, scene, opts);
  assert.ok(slide.trail.every(q => q.push < 0.2 && !scene.solidAt(...q.p)), 'sliding along the face is not leaning, and does not go through');
});

test('flyStep leaves the old state alone', () => {
  const s = at([0, 5, 0], 10, 5), copy = JSON.parse(JSON.stringify(s));
  flyStep(s, { move: [1, 1, 1], look: [20, 20], boost: 1 }, 0.1, scene, { speed: 2, margin: 0.5 });
  assert.deepEqual(s, copy);
});

test('approach and shapeAxis: easing and stick shaping', () => {
  near(approach(0, 10, 0.1, 10), 10 * (1 - Math.exp(-1)), 1e-12);
  near(approach(approach(0, 10, 0.05, 10), 10, 0.05, 10), approach(0, 10, 0.1, 10), 1e-12);
  assert.equal(approach(3, 3, 1, 5), 3);
  assert.equal(shapeAxis(0.1), 0);
  assert.equal(shapeAxis(-0.05), 0);
  near(shapeAxis(1), 1); near(shapeAxis(-1), -1);
  near(shapeAxis(0.56, 0.12), 0.5, 1e-12);
  near(shapeAxis(0.56, 0.12, 2), 0.25, 1e-12);
  near(shapeAxis(-0.56, 0.12, 2), -0.25, 1e-12);
  assert.equal(turnBetween(350, 10), 20);
  assert.equal(turnBetween(10, 350), -20);
});

test('recorder: even 30 Hz samples in the shape fitFlight reads, whatever the frame rate', () => {
  for (const fps of [24, 60, 144]) {
    const rec = createRecorder({ scale: 20 });
    let s = at([0, 5, 0], 350, 0);
    for (let i = 0; i <= 2 * fps; i++) { rec.push(100 + i / fps, s); s = flyStep(s, { move: [0, 0, 1], look: [40, 5] }, 1 / fps, null, { speed: 2 }); }
    assert.ok(Math.abs(rec.samples.length - 61) <= 1, `${rec.samples.length} samples in 2 s at ${fps} fps`);
    rec.samples.forEach((q, i) => {
      near(q.t, i / 30, 1e-4);
      assert.ok(q.p.length === 3 && q.d.length === 3 && q.p.every(Number.isFinite) && q.d.every(Number.isFinite));
      near(Math.hypot(...q.d), 1, 1e-5);
    });
    assert.equal(rec.samples[0].t, 0);
    assert.deepEqual(rec.samples[0].p, [0, 5, 0]);
    const steps = rec.samples.slice(1).map((q, i) => Math.hypot(...q.p.map((v, k) => v - rec.samples[i].p[k])));
    const tail = steps.slice(-20);                                           // at full speed the spacing is even
    assert.ok(Math.max(...tail) - Math.min(...tail) < 0.002, `uneven sample spacing at ${fps} fps: ${Math.min(...tail)}..${Math.max(...tail)}`);
    assert.ok(rec.samples.every(q => q.d[2] < 0.2), 'the heading passes through north without swinging round the long way');
  }
});

test('recorder: "closed" fires once when the camera comes back after going away, and not before', () => {
  const rec = createRecorder({ scale: 20 });                                 // near 0.6, far 2
  const events = [], R = 5, laps = 2.2, seconds = 20, fps = 60;
  for (let i = 0; i <= seconds * fps; i++) {
    const a = (i / (seconds * fps)) * laps * 2 * Math.PI;
    const e = rec.push(i / fps, { p: [R - R * Math.cos(a), 5, R * Math.sin(a)], yaw: 0, pitch: 0 });
    if (e) events.push(e);
  }
  assert.equal(events.length, 2, 'once per lap');
  near(events[0].t, seconds / laps, 0.1);
  assert.ok(events[0].distance < 0.1, `reported at the closest point (${events[0].distance})`);
  assert.ok(events[0].samples > 250);
  // hovering near the start without leaving is not a loop
  const still = createRecorder({ scale: 20 });
  for (let i = 0; i < 300; i++) assert.equal(still.push(i / 60, { p: [Math.sin(i / 20) * 0.5, 5, 0], yaw: 0, pitch: 0 }), null);
  // coming back and stopping short of the exact spot still counts
  const stop = createRecorder({ scale: 20 });
  let got = null;
  for (let i = 0; i < 600 && !got; i++) {
    const x = i < 120 ? i / 30 : Math.max(0.3, 4 - (i - 120) / 30);         // out 4 units, back, stop 0.3 short
    got = stop.push(i / 60, { p: [x, 5, 0], yaw: 0, pitch: 0 });
  }
  assert.ok(got && Math.abs(got.distance - 0.3) < 1e-6, `stopping inside the radius closes it (${JSON.stringify(got)})`);
});

test('flyDefaults scale with the scene and clear what flight check asks', () => {
  const d = flyDefaults(scene);
  near(d.speed, 0.08 * 20);
  assert.ok(d.margin >= 1.5 * Math.max(0.02 * 20, scene.vox));
  assert.ok(d.near < d.far);
  assert.equal(flyDefaults({ scale: 10, vox: 0.5, meta: {} }).margin, 0.75);
  near(flyDefaults({ scale: 100, vox: 0.1, meta: { unitsPerMeter: 2 } }).margin, 0.9);
});

test('homePose starts in free space, looking at the middle of the scene', () => {
  const pose = homePose(scene, 60), b = scene.meta.bounds, mid = b.map(a => (a[0] + a[1]) / 2);
  assert.equal(pose.fov, 60);
  assert.ok(!scene.solidAt(...pose.p) && scene.clearance(pose.p) >= 2 * flyDefaults(scene).margin, `clearance ${scene.clearance(pose.p)} at ${pose.p}`);
  const s = stateOf(pose), d = dirOf(s), to = mid.map((v, i) => v - pose.p[i]), dist = Math.hypot(...to);
  assert.ok(to.reduce((a, v, i) => a + v * d[i], 0) / dist > 0.999, 'it looks at the middle of the bounds');
  assert.ok(dist > 0.3 * scene.scale && dist < 1.5 * scene.scale, `it stands ${dist} off a scene ${scene.scale} wide`);
  assert.ok(s.pitch < 0, 'from above');
  assert.ok(pose.p[1] > 0, 'above the ground');
});
