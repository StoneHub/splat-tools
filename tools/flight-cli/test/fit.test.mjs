// fitFlight: a hand-flown camera recording -> a smooth loop (src/path/fit.mjs, docs/contracts.md).
// Every recording here is made up from a known path with seeded noise, so each test knows what the answer should be.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syntheticScene, syntheticMeta } from './fixtures/synthetic.mjs';
import { sceneFromBuffers } from '../src/scene/scene.mjs';
import { validateFlight, compileFlight } from '../src/path/compile.mjs';
import { loadFlight } from '../src/path/load.mjs';
import { checkFlight } from '../src/check/check.mjs';
import { fitFlight, flightFromShots } from '../src/path/fit.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scene = syntheticScene();
const RAD = Math.PI / 180, DEG = 180 / Math.PI, TAU = 2 * Math.PI;
const near = (a, b, tol, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} not within ${tol} of ${b}`);
const under = (a, limit, what = '') => assert.ok(a <= limit, `${what} ${a} is over ${limit}`);

// ---------------------------------------------------------------- made-up recordings

function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const gauss = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(TAU * r());

/**
 * A recording of at(t) -> { p, heading (radians, atan2(dz, dx)), pitch (radians) } for `seconds`, as the studio's
 * recorder hands it over: 30 samples a second, with a hand's jitter in position (0.03) and heading (2 degrees).
 */
function record(at, seconds, { hz = 30, seed = 1, jitter = 0.03, jitterDeg = 2 } = {}) {
  const r = rng(seed), out = [];
  for (let i = 0; i <= Math.round(seconds * hz); i++) {
    const t = i / hz, q = at(t), h = q.heading + jitterDeg * RAD * gauss(r), e = q.pitch + 0.5 * jitterDeg * RAD * gauss(r);
    out.push({ t, p: q.p.map(v => v + jitter * gauss(r)), d: [Math.cos(e) * Math.cos(h), Math.sin(e), Math.cos(e) * Math.sin(h)] });
  }
  return out;
}

/**
 * A circle about the origin. lap(t) -> laps flown by time t. look: 'travel' (along the path, pitched by `pitch`
 * degrees) or a subject [x, y, z] the camera keeps facing while it strafes round.
 */
function circle({ r = 5, y = 2, cw = true, look = 'travel', pitch = -10 } = {}, lap) {
  const sign = cw ? 1 : -1;
  return t => {
    const a = sign * TAU * lap(t), p = [r * Math.cos(a), typeof y === 'function' ? y(lap(t)) : y, r * Math.sin(a)];
    if (look === 'travel') return { p, heading: a + sign * Math.PI / 2, pitch: pitch * RAD };
    const d = [look[0] - p[0], look[1] - p[1], look[2] - p[2]];
    return { p, heading: Math.atan2(d[2], d[0]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) };
  };
}
const LAP = 16, steady = t => t / LAP;                    // one lap of the r = 5 circle in 16 s: just under 2 units a second

// ---------------------------------------------------------------- measuring a fitted flight

const N = 720;
const posesOf = flight => { const c = compileFlight(flight, scene); return Array.from({ length: N }, (_, i) => c.pose(i / N)); };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const dirOf = q => { const d = [q.t[0] - q.p[0], q.t[1] - q.p[1], q.t[2] - q.p[2]], l = Math.hypot(...d); return d.map(v => v / l); };
const angle = (a, b) => Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b))))) * DEG;
/** Largest distance of the fitted track from the circle of radius r about the origin. */
const offCircle = (poses, r = 5) => Math.max(...poses.map(q => Math.abs(Math.hypot(q.p[0], q.p[2]) - r)));
/** Largest angle between the compiled view and the direction to `subject`. */
const offSubject = (poses, subject) => Math.max(...poses.map(q => angle(dirOf(q), subject.map((v, k) => v - q.p[k]))));
/**
 * How the track turns, in degrees: the total of every change of direction (360 for a loop that only ever bends
 * one way; a kink, a wiggle or a stretch flown twice adds to it) and the largest change between two samples.
 */
function turning(poses) {
  const n = poses.length, head = poses.map((q, i) => { const b = poses[(i + 1) % n].p; return Math.atan2(b[2] - q.p[2], b[0] - q.p[0]); });
  let total = 0, sharpest = 0;
  for (let i = 0; i < n; i++) { let d = head[(i + 1) % n] - head[i]; d -= Math.round(d / TAU) * TAU; total += Math.abs(d); sharpest = Math.max(sharpest, Math.abs(d)); }
  return { total: total * DEG, sharpest: sharpest * DEG };
}
/** Is this a flight the rest of the tool accepts, and a loop? */
function assertFlight(flight) {
  const v = validateFlight(flight);
  assert.ok(v.ok, v.errors?.join('; '));
  const c = compileFlight(flight, scene);
  assert.deepEqual(c.pose(0), c.pose(1));
  assert.equal(flight.version, 1); assert.equal(flight.track.closed, true); assert.equal(flight.height.mode, 'absolute');
  assert.deepEqual(flight.speed, { mode: 'constant' });
  return c;
}
const motionFailures = report => report.failures.filter(f => f.check === 'turn' || f.check === 'accel');
const STATS = ['samples', 'used', 'flownSeconds', 'length', 'closeGap', 'points', 'maxTrackError', 'rmsTrackError', 'maxLookError', 'look', 'notes'];
/** Largest angle between the compiled view's heading on the map and the heading `want(pose)` (radians) says it should have. */
const offHeading = (poses, want) => Math.max(...poses.map(q => { const d = dirOf(q); let a = Math.atan2(d[2], d[0]) - want(q); a -= Math.round(a / TAU) * TAU; return Math.abs(a) * DEG; }));

// ---------------------------------------------------------------- the tests

test('fit: a noisy lap of a circle, looking where it goes, comes back as the circle', () => {
  const samples = record(circle({}, steady), LAP), { flight, stats } = fitFlight(samples, scene);
  assertFlight(flight);
  const poses = posesOf(flight);
  under(offCircle(poses), 0.1, 'distance from the true circle');
  assert.equal(flight.height.profile, undefined, 'a constant height is one number, not a profile');
  near(flight.height.value, 2, 0.05, 'height');
  assert.equal(flight.look.mode, 'ahead'); assert.equal(stats.look, 'ahead');
  assert.ok(stats.notes.some(n => /follows the direction of travel/.test(n)), stats.notes.join(' | '));
  assert.ok(flight.look.pan === undefined || (typeof flight.look.pan === 'number' && Math.abs(flight.look.pan) < 3), `pan ${JSON.stringify(flight.look.pan)}`);
  assert.equal(typeof flight.look.pitch, 'number', 'a constant pitch is one number');
  near(flight.look.pitch, -10, 2, 'pitch');
  for (const q of poses) near(Math.asin(dirOf(q)[1]) * DEG, -10, 2, 'compiled pitch');
  // few points and nothing to tidy up: a person could have drawn this
  under(flight.track.points.length, 10, 'track points');
  assert.equal(flight.duration, 16); near(stats.flownSeconds, 16, 0.3); near(stats.length, TAU * 5, 0.3);
  assert.deepEqual(Object.keys(stats), STATS);
  assert.equal(stats.samples, samples.length); near(stats.used, samples.length, 12); assert.equal(stats.points, flight.track.points.length);
  under(stats.closeGap, 0.15, 'closing gap of a whole lap'); under(stats.maxTrackError, 0.05); under(stats.rmsTrackError, stats.maxTrackError);
  assert.deepEqual(motionFailures(checkFlight(compileFlight(flight, scene), scene)), []);
  // the same recording gives the same flight, and the input is left alone
  const copy = JSON.parse(JSON.stringify(samples));
  assert.deepEqual(fitFlight(samples, scene).flight, flight); assert.deepEqual(samples, copy);
  // { samples: [...] } is taken too, and a scene is not needed
  assert.deepEqual(fitFlight({ samples }, scene).flight, flight);
  assertFlight(fitFlight(samples, null).flight);
});

test('fit: an orbit flown by strafing comes back as one fixed subject, both ways round', () => {
  const subject = [0, 1, 0];
  for (const cw of [true, false]) {
    const { flight, stats } = fitFlight(record(circle({ look: subject, cw }, steady), LAP, { seed: cw ? 2 : 3 }), scene);
    assertFlight(flight);
    const poses = posesOf(flight), way = cw ? 'clockwise' : 'anticlockwise';
    assert.deepEqual(Object.keys(flight.look), ['mode', 'target']); assert.equal(flight.look.mode, 'subject'); assert.equal(stats.look, 'subject');
    under(dist(flight.look.target, subject), 0.1, `${way}: the target is the subject`);
    under(offSubject(poses, subject), 3, `${way}: angle between the view and the subject`);
    under(offCircle(poses), 0.1, `${way}: distance from the true circle`);
    under(stats.maxLookError, 3, `${way}: stats.maxLookError`);
    assert.ok(stats.notes.some(n => /stays on one point all the way round \(within \d\.\d degrees\)/.test(n) && /fixed subject/.test(n)), stats.notes.join(' | '));
    assert.deepEqual(motionFailures(checkFlight(compileFlight(flight, scene), scene)), []);
  }
});

test('fit: one watched point is a subject whatever the path, on or off its middle, inside or outside it', () => {
  const ellipse = (a, b, seconds, subject) => t => { const g = TAU * t / seconds, p = [a * Math.cos(g), 2, b * Math.sin(g)], d = subject.map((v, k) => v - p[k]); return { p, heading: Math.atan2(d[2], d[0]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) }; };
  const cases = [
    ['an ellipse round its middle', ellipse(6, 3, 20, [0, 1, 0]), 20, [0, 1, 0]],
    ['a circle round a point well off its middle', circle({ look: [2, 0.5, 1.5] }, steady), LAP, [2, 0.5, 1.5]],
    ['an ellipse round a point off its middle', ellipse(6, 3.5, 20, [-2.5, 1, 1]), 20, [-2.5, 1, 1]],
    ['a loop flown beside the thing it watches', ellipse(4, 2.5, 16, [1, 1.5, -8]), 16, [1, 1.5, -8]],     // the view makes no turn, the travel makes one
    ['a point above the path', circle({ look: [1, 6, -1] }, steady), LAP, [1, 6, -1]],
  ];
  cases.forEach(([what, at, seconds, subject], i) => {
    const { flight, stats } = fitFlight(record(at, seconds, { seed: 30 + i }), scene);
    assertFlight(flight);
    assert.equal(flight.look.mode, 'subject', `${what}: ${JSON.stringify(flight.look).slice(0, 200)}`); assert.equal(stats.look, 'subject');
    under(dist(flight.look.target, subject), 0.03 * dist(subject, [0, 2, 0]) + 0.1, `${what}: distance of the target from the watched point`);
    under(offSubject(posesOf(flight), subject), 3, `${what}: angle between the view and the watched point`);
    under(stats.maxLookError, 3, `${what}: stats.maxLookError`);
  });
});

test('fit: a view turned off the travel that no one point explains keeps a pan, a number or a profile', () => {
  // looking 45 degrees to the inside of a circle all the way round: every ray passes the middle at the same distance, none through it
  for (const cw of [true, false]) {
    const side = cw ? 1 : -1, steadyPan = t => { const q = circle({ cw }, steady)(t); return { ...q, heading: q.heading + side * 45 * RAD }; };
    const { flight, stats } = fitFlight(record(steadyPan, LAP, { seed: cw ? 40 : 41 }), scene);
    assertFlight(flight);
    assert.equal(flight.look.mode, 'ahead'); assert.equal(stats.look, 'pan');
    assert.equal(typeof flight.look.pan, 'number', 'a steady sideways look is one number');
    near(flight.look.pan, side * (45 - 180 * flight.look.lead), 3, 'pan: 45 degrees less what the lead already cuts the corner by');
    under(offHeading(posesOf(flight), q => Math.atan2(q.p[2], q.p[0]) + side * (Math.PI / 2 + 45 * RAD)), 3, 'compiled heading against the flown one');
    assert.ok(stats.notes.some(n => /turned away from the direction of travel and does not stay on one point/.test(n) && /pan \(-?\d+(\.\d)? degrees\)/.test(n)), stats.notes.join(' | '));
    assert.deepEqual(motionFailures(checkFlight(compileFlight(flight, scene), scene)), []);
  }
  // a view that sweeps: from 20 degrees outside the travel to 80 inside and back, twice a lap
  const sweep = f => 30 + 50 * Math.sin(2 * TAU * f), sweeping = t => { const q = circle({}, t => t / 24)(t); return { ...q, heading: q.heading + sweep(t / 24) * RAD }; };
  const { flight, stats } = fitFlight(record(sweeping, 24, { seed: 42 }), scene);
  assertFlight(flight);
  assert.equal(flight.look.mode, 'ahead'); assert.equal(stats.look, 'pan');
  assert.ok(Array.isArray(flight.look.pan), `pan ${JSON.stringify(flight.look.pan)}`);
  under(flight.look.pan.length, 12, 'pan handles (the budget is half of maxPoints)');
  const pans = flight.look.pan.map(h => h[1]);
  near(Math.max(...pans), 80 - 180 * flight.look.lead, 6, 'largest pan'); near(Math.min(...pans), -20 - 180 * flight.look.lead, 6, 'smallest pan');
  under(offHeading(posesOf(flight), q => { const a = Math.atan2(q.p[2], q.p[0]); return a + Math.PI / 2 + sweep(a / TAU) * RAD; }), 4, 'compiled heading against the flown one');
  under(stats.maxLookError, 4, 'stats.maxLookError');
  assert.ok(stats.notes.some(n => /a pan \(a profile of \d+ handles\)/.test(n)), stats.notes.join(' | '));
});

test('fit: three quarters of a loop is closed with a smooth stretch', () => {
  const samples = record(circle({}, steady), 0.75 * LAP, { seed: 4 }), { flight, stats } = fitFlight(samples, scene);
  const c = assertFlight(flight), poses = posesOf(flight);
  near(stats.closeGap, 5 * Math.SQRT2, 0.2, 'closeGap');                // the chord of the quarter that was not flown
  assert.ok(stats.notes.some(n => /stopped 7\.\d+ short of its start/.test(n) && /not flown/.test(n)), stats.notes.join(' | '));
  // the invented quarter carries the bend on: the whole thing is still the circle, with no corner where it joins
  under(offCircle(poses), 0.25, 'distance from the true circle, the invented quarter included');
  const turn = turning(poses);
  near(turn.total, 360, 8, 'total turning'); under(turn.sharpest, 2 * 360 / N, 'sharpest change of direction between samples');
  near(c.length, TAU * 5, 0.5, 'length');
  // 12 s were flown; the stretch that was not is flown at the same speed
  near(stats.flownSeconds, 12, 0.3); assert.equal(flight.duration, 16);
  const report = checkFlight(c, scene), failing = motionFailures(report);
  if (failing.length) {                                                  // allowed by the brief only when the suggested duration clears it
    const duration = Math.max(...failing.map(f => f.fix.duration));
    assert.deepEqual(motionFailures(checkFlight(compileFlight({ ...flight, duration }, scene), scene)), []);
  }
  assert.deepEqual(failing, [], 'no turn or accel failure at the fitted duration');
  assert.equal(report.failures.filter(f => f.check === 'seam').length, 0);
  // an orbit that stops short keeps facing its subject across the stretch that was not flown
  const subject = [0, 1, 0], orbit = fitFlight(record(circle({ look: subject }, steady), 0.75 * LAP, { seed: 4 }), scene);
  assert.equal(orbit.flight.look.mode, 'subject'); under(dist(orbit.flight.look.target, subject), 0.1, 'the target is the subject');
  under(offSubject(posesOf(orbit.flight), subject), 3, 'angle between the view and the subject');
  // too little of a loop to close is said, not guessed at
  assert.throws(() => fitFlight(record(circle({}, steady), 0.2 * LAP, { seed: 4 }), scene), /too little of a loop to close/);
});

test('fit: a pause in the middle leaves no kink and no extra time', () => {
  const paused = t => (t < 7 ? t : t < 9 ? 7 : t - 2) / LAP;              // stands still from 7 s to 9 s
  const samples = record(circle({}, paused), LAP + 2, { seed: 5 }), { flight, stats } = fitFlight(samples, scene);
  assertFlight(flight);
  const poses = posesOf(flight), turn = turning(poses);
  under(offCircle(poses), 0.1, 'distance from the true circle');
  near(turn.total, 360, 5, 'total turning'); under(turn.sharpest, 2 * 360 / N, 'sharpest change of direction between samples');
  near(stats.length, TAU * 5, 0.3, 'length');
  near(stats.flownSeconds, 16, 0.5, 'flown seconds, the pause left out'); assert.equal(flight.duration, 16);
  assert.ok(stats.notes.some(n => /standing still/.test(n)), stats.notes.join(' | '));
  assert.ok(stats.used < stats.samples - 40, `used ${stats.used} of ${stats.samples}`);
  // constant speed: the stretch around where the camera stood is neither bunched up nor skipped
  const steps = poses.map((q, i) => Math.hypot(poses[(i + 1) % N].p[0] - q.p[0], poses[(i + 1) % N].p[2] - q.p[2]));
  under(Math.max(...steps) / Math.min(...steps), 1.02, 'fastest step over slowest');
  // dead time at both ends is left out the same way
  const waits = t => Math.max(0, Math.min(LAP, t - 1.5)) / LAP, b = fitFlight(record(circle({}, waits), LAP + 3, { seed: 15 }), scene);
  under(offCircle(posesOf(b.flight)), 0.1); assert.equal(b.flight.duration, 16);
});

test('fit: flying a tenth of a lap past the start leaves no doubled stretch', () => {
  const samples = record(circle({}, steady), 1.1 * LAP, { seed: 6 }), { flight, stats } = fitFlight(samples, scene);
  assertFlight(flight);
  const poses = posesOf(flight), turn = turning(poses);
  under(offCircle(poses), 0.1, 'distance from the true circle');
  near(stats.length, TAU * 5, 0.3, 'length: one lap, not one and a tenth');
  near(turn.total, 360, 5, 'total turning'); under(turn.sharpest, 2 * 360 / N, 'sharpest change of direction between samples');
  assert.equal(flight.duration, 16); near(stats.flownSeconds, 16, 0.4);
  assert.ok(stats.notes.some(n => /^Cut 3\.\d+ of overlap/.test(n)), stats.notes.join(' | '));
  under(stats.closeGap, 0.15, 'closing gap');
  // the second pass a little to one side of the first: the two are blended, not joined with a step
  const drift = t => { const q = circle({}, steady)(t), f = Math.max(0, t / LAP - 1) / 0.15, k = 1 + 0.06 * f; return { ...q, p: [q.p[0] * k, q.p[1], q.p[2] * k] }; };
  const b = fitFlight(record(drift, 1.15 * LAP, { seed: 16 }), scene), bt = turning(posesOf(b.flight));
  near(b.stats.length, TAU * 5, 0.5); near(bt.total, 360, 12, 'total turning'); under(bt.sharpest, 3 * 360 / N);
  // two whole laps: one comes back
  const two = fitFlight(record(circle({}, steady), 2.05 * LAP, { seed: 17 }), scene);
  near(two.stats.length, TAU * 5, 0.3); assert.equal(two.flight.duration, 16);
  assert.ok(two.stats.notes.some(n => /more than once/.test(n)), two.stats.notes.join(' | '));
});

test('fit: a height that climbs and comes down by one unit is reproduced', () => {
  const y = f => 2 + 0.5 * Math.sin(TAU * f), { flight, stats } = fitFlight(record(circle({ y }, steady), LAP, { seed: 7 }), scene);
  assertFlight(flight);
  assert.equal(flight.height.value, undefined); assert.ok(Array.isArray(flight.height.profile));
  under(flight.height.profile.length, 4, 'height handles');
  const heights = flight.height.profile.map(h => h[1]);
  near(Math.max(...heights), 2.5, 0.1); near(Math.min(...heights), 1.5, 0.1);
  for (const q of posesOf(flight)) near(q.p[1], 2 + 0.5 * Math.sin(Math.atan2(q.p[2], q.p[0])), 0.1, `height at ${q.p.map(v => v.toFixed(2))}`);
  under(offCircle(posesOf(flight)), 0.1);
  // the view was level along the travel while the camera rose and fell: the pitch makes up for the slope of the path
  for (const q of posesOf(flight)) near(Math.asin(dirOf(q)[1]) * DEG, -10, 2.5, 'compiled pitch');
  assert.equal(stats.points, flight.track.points.length);
});

test('fit: recordings that cannot make a loop say why in one plain sentence', () => {
  const plain = e => e instanceof Error && /^[A-Z][^\n]*\.$/.test(e.message) && !/undefined|NaN|null|\[object/.test(e.message);
  const cases = [
    [record(circle({}, steady), 0.2, { seed: 8 }), /only 7 usable camera samples, too few to make a loop/],
    [[], /only 0 usable camera samples/],
    [[{ t: 0, p: [0, 0, 0], d: [1, 0, 0] }], /only 1 usable camera sample,/],
    [record(() => ({ p: [1, 2, 3], heading: 0, pitch: 0 }), 10, { seed: 9 }), /never left one spot/],
    [record(() => ({ p: [1, 2, 3], heading: 0, pitch: 0 }), 10, { seed: 9, jitter: 0 }), /never left one spot/],
    [record(t => ({ p: [t, 2, 0], heading: 0, pitch: 0 }), 10, { seed: 10 }), /too little of a loop to close/],
    ['nope', /must be a list of camera samples/],
    [null, /must be a list of camera samples/],
  ];
  for (const [samples, what] of cases) {
    assert.throws(() => fitFlight(samples, scene), e => plain(e) && what.test(e.message), `${what}`);
    assert.throws(() => fitFlight(samples, null), e => plain(e) && what.test(e.message), `${what}, no scene`);
  }
  // samples that are not usable are skipped, not fatal: a NaN, a missing position, time going backwards
  const good = record(circle({}, steady), LAP), dirty = good.flatMap((s, i) => (i % 50 === 7 ? [s, { t: s.t - 1, p: s.p, d: s.d }, { t: s.t + 0.001, p: [NaN, 0, 0], d: s.d }, { t: s.t + 0.002 }] : [s]));
  const a = fitFlight(good, scene), b = fitFlight(dirty, scene);
  assert.deepEqual(b.flight, a.flight); assert.equal(b.stats.samples, dirty.length);
});

test('fit: options, base and the fields of the result', () => {
  const samples = record(circle({ look: [0, 1, 0] }, steady), LAP, { seed: 2 });
  const base = { version: 1, name: 'old', duration: 99, fps: 24, fov: 40, track: { circle: { center: [0, 0], radius: 1 } }, height: { mode: 'aboveGround', value: 9 }, look: { mode: 'subject', target: [9, 9, 9] },
    speed: { mode: 'constant', slow: [{ from: 0, to: 0.5, factor: 0.5 }] }, limits: { turnRateMax: 90 }, emptyBackground: true, _notes: 'kept' };
  const { flight } = fitFlight(samples, scene, { name: 'lap', fov: 72, size: [1280, 720], duration: 20, base });
  assertFlight(flight);
  assert.deepEqual(Object.keys(flight), ['version', 'name', 'duration', 'fps', 'size', 'fov', 'track', 'height', 'look', 'speed', 'limits', 'emptyBackground', '_notes']);
  assert.equal(flight.name, 'lap'); assert.equal(flight.fov, 72); assert.equal(flight.duration, 20); assert.equal(flight.fps, 24); assert.deepEqual(flight.size, [1280, 720]);
  assert.deepEqual(flight.limits, { turnRateMax: 90 }); assert.equal(flight.emptyBackground, true); assert.equal(flight._notes, 'kept');
  assert.ok(Array.isArray(flight.track.points) && !flight.track.circle); assert.equal(flight.look.mode, 'subject'); assert.notDeepEqual(flight.look.target, [9, 9, 9]);
  // base alone fills name, fps and fov; with neither, fov is 60 and there is no name, fps or size
  const b = fitFlight(samples, scene, { base }).flight;
  assert.equal(b.name, 'old'); assert.equal(b.fov, 40); assert.equal(b.fps, 24); assert.equal(b.duration, 16);
  const bare = fitFlight(samples, scene).flight;
  assert.deepEqual(Object.keys(bare), ['version', 'duration', 'fov', 'track', 'height', 'look', 'speed']); assert.equal(bare.fov, 60);
  // the flown time is rounded to half a second and held to 4..120 s
  const quick = t => t / 2.3;
  assert.equal(fitFlight(record(circle({ r: 2 }, quick), 2.3, { seed: 11, jitter: 0.01 }), scene).flight.duration, 4);
  assert.equal(fitFlight(record(circle({}, t => t / 13.3), 13.3, { seed: 12 }), scene).flight.duration, 13.5);
  // maxPoints is a ceiling the fit keeps to, and says so when it costs accuracy
  const star = t => { const a = TAU * t / 24, r = 5 + 1.2 * Math.sin(5 * a); return { p: [r * Math.cos(a), 2, r * Math.sin(a)], heading: a + Math.PI / 2, pitch: 0 }; };
  const few = fitFlight(record(star, 24, { seed: 13 }), scene, { maxPoints: 6 }), many = fitFlight(record(star, 24, { seed: 13 }), scene);
  under(few.flight.track.points.length, 6); under(many.flight.track.points.length, 24);
  assert.ok(many.flight.track.points.length > 6 && many.stats.maxTrackError < few.stats.maxTrackError);
  assert.ok(few.stats.notes.some(n => /raise maxPoints/.test(n)), few.stats.notes.join(' | '));
  // smooth: 0 keeps a wobble, 1 irons it out
  const wobbly = t => { const a = TAU * t / LAP, r = 5 + 0.12 * Math.sin(14 * a); return { p: [r * Math.cos(a), 2, r * Math.sin(a)], heading: a + Math.PI / 2, pitch: 0 }; };
  const rough = fitFlight(record(wobbly, LAP, { seed: 14 }), scene, { smooth: 0, maxPoints: 64 }), ironed = fitFlight(record(wobbly, LAP, { seed: 14 }), scene, { smooth: 1 });
  under(offCircle(posesOf(ironed.flight)), 0.06, 'smooth 1: wobble left');
  assert.ok(offCircle(posesOf(rough.flight)) > 0.09, `smooth 0 keeps the wobble (${offCircle(posesOf(rough.flight))})`);
  assert.ok(ironed.flight.track.points.length < rough.flight.track.points.length);
  under(turning(posesOf(ironed.flight)).total, 365, 'smooth 1: total turning');
});

test('fit: other rates, and a recording with no look directions', () => {
  const slow = fitFlight(record(circle({}, steady), LAP, { seed: 18, hz: 10 }), scene);
  assertFlight(slow.flight); under(offCircle(posesOf(slow.flight)), 0.1, '10 Hz');
  const fast = fitFlight(record(circle({}, steady), LAP, { seed: 19, hz: 60 }), scene);
  under(offCircle(posesOf(fast.flight)), 0.1, '60 Hz');
  const blind = record(circle({}, steady), LAP, { seed: 20 }).map(({ t, p }) => ({ t, p })), b = fitFlight(blind, scene);
  assertFlight(b.flight); assert.equal(b.flight.look.mode, 'ahead'); assert.equal(b.flight.look.pan, undefined); assert.equal(b.stats.look, 'ahead');
  assert.ok(b.stats.notes.some(n => /no look directions/.test(n))); assert.equal(b.stats.maxLookError, 0);
});

test('fit: a view that makes a whole turn against the travel without watching one point is written as keys', () => {
  // a circle flown while facing one compass direction throughout: the view never turns, the travel turns once,
  // and the rays are parallel, so there is no point to call the subject
  const compass = 0.3, at = t => ({ ...circle({}, steady)(t), heading: compass, pitch: -5 * RAD });
  const { flight, stats } = fitFlight(record(at, LAP, { seed: 7 }), scene);
  assertFlight(flight);
  assert.equal(flight.look.mode, 'keys'); assert.equal(stats.look, 'keys'); under(flight.look.keys.length, 12, 'keys');
  under(offHeading(posesOf(flight), () => compass), 3, 'compiled heading against the compass direction');
  under(stats.maxLookError, 3, 'stats.maxLookError');
  assert.ok(stats.notes.some(n => /whole turn/.test(n) && /without staying on one point/.test(n) && /keys/.test(n)), stats.notes.join(' | '));
});

test('fit: a view held almost straight down for half the lap still gives a valid flight', () => {
  // the fitted pitch handles overshoot a step like this; they must stay inside what a flight file allows (-89..89)
  for (const seed of [1, 3]) {
    const at = t => { const q = circle({}, steady)(t), k = 1 / (1 + Math.exp(-(Math.abs(t / LAP - 0.5) - 0.25) / 0.02)); return { ...q, pitch: (-88 + 68 * k) * RAD }; };
    const { flight, stats } = fitFlight(record(at, LAP, { seed }), scene);
    assertFlight(flight);
    assert.equal(flight.look.mode, 'ahead'); assert.ok(Array.isArray(flight.look.pitch));
    const pitches = flight.look.pitch.map(h => h[1]);
    assert.ok(Math.min(...pitches) >= -89 && Math.min(...pitches) < -85 && Math.max(...pitches) > -25, `pitch handles ${pitches}`);
    assert.ok(stats.notes.some(n => /steeper than the check allows \(80\)/.test(n)), stats.notes.join(' | '));
  }
});

test('fit: smoothing does not carry the path into something the recording flew clear of', () => {
  // an empty scene with one pillar just inside a sharp corner of a square circuit
  const meta = syntheticMeta(), [nx, ny, nz] = meta.grid.dims, occ = new Float32Array(nx * ny * nz), ground = new Float32Array(nx * nz);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = -12 + (i + 0.5) * 0.25, z = -12 + (k + 0.5) * 0.25;
    if (Math.abs(x - 4.25) < 0.13 && Math.abs(z - 4.25) < 0.13) occ[(k * ny + j) * nx + i] = 5;
  }
  const pillar = sceneFromBuffers(meta, { occ, ground }), corners = [[5, 5], [-5, 5], [-5, -5], [5, -5]];
  const at = t => { const d = (2 * t + 5) % 40, i = Math.floor(d / 10), f = d / 10 - i, a = corners[i], b = corners[(i + 1) % 4]; return { p: [a[0] + (b[0] - a[0]) * f, 2, a[1] + (b[1] - a[1]) * f], heading: Math.atan2(b[1] - a[1], b[0] - a[0]), pitch: 0 }; };
  const samples = record(at, 20, { seed: 1, jitter: 0.01, jitterDeg: 1 });
  const clear = flight => { const c = compileFlight(flight, null); let m = Infinity; for (let i = 0; i < 2000; i++) m = Math.min(m, pillar.clearance(c.pose(i / 2000).p)); return m; };
  const limit = 0.02 * meta.scale;                                         // the check's clearanceMin for this scene
  const blind = fitFlight(samples, null, { smooth: 1 }), aware = fitFlight(samples, pillar, { smooth: 1 });
  assert.ok(clear(blind.flight) < limit, `without the scene the rounded corner grazes the pillar (${clear(blind.flight)})`);
  assert.ok(clear(aware.flight) >= limit, `with the scene it stays clear (${clear(aware.flight)})`);
  assert.ok(aware.stats.notes.some(n => /the smoothing asked for/.test(n)), aware.stats.notes.join(' | '));
  assert.deepEqual(checkFlight(compileFlight(aware.flight, pillar), pillar).failures.filter(f => f.check === 'collision'), []);
});

test('fit.mjs and what it imports run in a browser: no Node modules', () => {
  const seen = new Set(), visit = file => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      assert.ok(m[1].startsWith('.'), `${path.relative(root, file)} imports ${m[1]}`);
      visit(path.resolve(path.dirname(file), m[1]));
    }
    assert.ok(!/\bprocess\.|\brequire\(|\bBuffer\b/.test(text), `${path.relative(root, file)} uses a Node global`);
  };
  visit(path.join(root, 'src', 'path', 'fit.mjs'));
  assert.ok(seen.size >= 3);
});

test('flight fit: writes a flight file that the other commands take', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flight-fit-'));
  try {
    const sceneDir = path.join(dir, 'scene'), s = syntheticScene();
    mkdirSync(sceneDir, { recursive: true });
    writeFileSync(path.join(sceneDir, 'scene.json'), JSON.stringify(s.meta));
    for (const k of ['occ', 'ground', 'points']) writeFileSync(path.join(sceneDir, `${k}.bin`), Buffer.from(s[k].buffer, s[k].byteOffset, s[k].byteLength));
    const samples = record(circle({ look: [0, 1, 0] }, steady), LAP, { seed: 2 });
    const asArray = path.join(dir, 'samples.json'), asObject = path.join(dir, 'recording.json'), out = path.join(dir, 'lap.flight.json');
    writeFileSync(asArray, JSON.stringify(samples)); writeFileSync(asObject, JSON.stringify({ samples }));
    const run = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'flight.mjs'), ...args], { encoding: 'utf8' });

    const a = run('fit', sceneDir, asArray, '--json');
    assert.equal(a.status, 0, a.stderr);
    const j = JSON.parse(a.stdout), direct = fitFlight(samples, scene);
    assert.equal(j.scene, 'synthetic'); assert.deepEqual(j.flight, direct.flight); assert.deepEqual(j.stats, direct.stats);

    const b = run('fit', sceneDir, asObject, '--out', out, '--name', 'lap', '--fov', '72', '--duration', '20', '--smooth', '0.8');
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, /^lap in synthetic: 20 s loop, track length 31\.\d+, \d+ track points\n/);
    assert.match(b.stdout, /look: one fixed subject at \[-?0(\.\d+)?, [01]\.\d+, -?0(\.\d+)?\]/); assert.match(b.stdout, /note: The view stays on one point/); assert.match(b.stdout, /wrote .*lap\.flight\.json$/m);
    const written = loadFlight(out);
    assert.deepEqual(written, fitFlight(samples, scene, { name: 'lap', fov: 72, duration: 20, smooth: 0.8 }).flight);
    assert.match(readFileSync(out, 'utf8'), /^\{\n {2}"version": 1,\n {2}"name": "lap",\n {2}"duration": 20,\n/);
    const check = run('check', sceneDir, out, '--json');
    assert.deepEqual(motionFailures(JSON.parse(check.stdout)), []);
    assert.equal(run('compile', sceneDir, out, '--json').status, 0);

    // --base: the other fields of an existing flight are carried over; what is given on the command line still wins
    const baseFile = path.join(dir, 'base.flight.json');
    writeFileSync(baseFile, JSON.stringify({ version: 1, name: 'old', duration: 99, fps: 24, fov: 40, size: [1280, 720], track: { circle: { center: [0, 0], radius: 1 } }, height: { mode: 'absolute', value: 9 }, emptyBackground: true, limits: { turnRateMax: 90 }, _note: 'kept' }));
    const g = run('fit', sceneDir, asArray, '--base', baseFile, '--fov', '55', '--json');
    assert.equal(g.status, 0, g.stderr);
    const based = JSON.parse(g.stdout).flight;
    assert.deepEqual(based, fitFlight(samples, scene, { fov: 55, base: JSON.parse(readFileSync(baseFile, 'utf8')) }).flight);
    assert.equal(based.name, 'old'); assert.equal(based.fov, 55); assert.equal(based.fps, 24); assert.equal(based.duration, 16); assert.equal(based.emptyBackground, true);
    assert.deepEqual(based.limits, { turnRateMax: 90 }); assert.equal(based._note, 'kept'); assert.equal(based.look.mode, 'subject');
    const h = run('fit', sceneDir, asArray, '--base', path.join(dir, 'nope.flight.json'));
    assert.equal(h.status, 1); assert.match(h.stderr, /cannot read the base flight .*no such file/);
    assert.equal(run('fit', sceneDir, asArray, '--base').status, 2);

    // without --out the flight is printed, so nothing is lost
    const c = run('fit', sceneDir, asArray);
    assert.equal(c.status, 0, c.stderr); assert.match(c.stdout, /"track": \{ "points": \[\[/); assert.match(c.stdout, /--out f\.flight\.json to write it/);

    // a recording that is no loop: exit 1 and the one sentence; bad arguments: exit 2
    const still = path.join(dir, 'still.json');
    writeFileSync(still, JSON.stringify(record(() => ({ p: [1, 2, 3], heading: 0, pitch: 0 }), 5)));
    const d = run('fit', sceneDir, still);
    assert.equal(d.status, 1); assert.match(d.stderr, /^flight fit: The camera never left one spot in this recording, so there is no loop to fit\.\n$/);
    const e = run('fit', sceneDir, path.join(dir, 'missing.json'));
    assert.equal(e.status, 1); assert.match(e.stderr, /cannot read the recording .*no such file/);
    writeFileSync(path.join(dir, 'broken.json'), '[{ "t": 0, ');
    assert.match(run('fit', sceneDir, path.join(dir, 'broken.json')).stderr, /is not valid JSON/);
    assert.equal(run('fit', sceneDir).status, 2);
    const f = run('fit', sceneDir, asArray, '--smooth', 'lots');
    assert.equal(f.status, 2); assert.match(f.stderr, /--smooth must be a number from 0 to 1/);
    assert.equal(run('fit', sceneDir, asArray, '--duration', '0').status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- flightFromShots: a loop through placed views

const aim = (headingDeg, pitchDeg = 0) => [Math.cos(pitchDeg * RAD) * Math.cos(headingDeg * RAD), Math.sin(pitchDeg * RAD), Math.cos(pitchDeg * RAD) * Math.sin(headingDeg * RAD)];
const toward = (p, target) => target.map((v, k) => v - p[k]);
/** How far the compiled camera is from each view's position, and how far its view is from each view's direction (degrees). */
function atShots(flight, stats, shots) {
  const c = compileFlight(flight, scene);
  return shots.map((shot, i) => { const q = c.poseAtS(stats.shotS[i]); return { off: dist(q.p, shot.p), look: angle(dirOf(q), shot.d), fov: q.fov }; });
}
/** The fitted flight is a loop the rest of the tool takes, through every view, and calm at the duration it chose. */
function assertShots(flight, stats, shots, { look = 1 } = {}) {
  const c = assertFlight(flight);
  assert.deepEqual(Object.keys(stats), ['shots', 'length', 'look', 'shotS', 'maxLookError', 'notes']);
  assert.equal(stats.shots, shots.length); assert.equal(stats.shotS.length, shots.length); near(stats.length, c.length, 1e-3);
  assert.equal(stats.shotS[0], 0); for (let i = 1; i < shots.length; i++) assert.ok(stats.shotS[i] >= stats.shotS[i - 1] && stats.shotS[i] < 1, `shotS ${stats.shotS}`);
  for (const [i, a] of atShots(flight, stats, shots).entries()) { under(a.off, 1e-3, `view ${i + 1}: distance of the camera from where the view was placed`); under(a.look, look, `view ${i + 1}: angle off the view's direction`); }
  under(stats.maxLookError, look, 'stats.maxLookError');
  assert.ok(flight.duration >= 10 && flight.duration <= 60 && Number.isInteger(flight.duration * 2), `duration ${flight.duration}`);
  const report = checkFlight(c, scene), motion = f => f.check === 'turn' || f.check === 'accel' || f.check === 'seam' || f.check === 'lookFlip';
  assert.deepEqual(report.failures.filter(motion).map(f => f.message), [], 'turn, accel, seam and lookFlip pass at the chosen duration');
  assert.deepEqual(report.warnings.filter(motion).map(f => f.message), [], '... with room to spare: no warnings either');
  return { c, report };
}

test('shots: a square of four level views looking where the path goes is "ahead" with no pan', () => {
  const corners = [[6, 6], [-6, 6], [-6, -6], [6, -6]], at = i => [corners[i][0], 2, corners[i][1]];
  // each view aimed at the next one: exactly "the point a quarter of the loop ahead"
  const next = corners.map((_, i) => ({ p: at(i), d: toward(at(i), at((i + 1) % 4)) })), a = flightFromShots(next, scene);
  assertShots(a.flight, a.stats, next);
  assert.deepEqual(a.flight.track, { points: corners, closed: true });
  assert.deepEqual(a.flight.height, { mode: 'absolute', value: 2 });
  assert.deepEqual(a.flight.look, { mode: 'ahead', lead: 0.25, pitch: 0 }); assert.equal(a.stats.look, 'ahead');
  assert.deepEqual(a.stats.shotS, [0, 0.25, 0.5, 0.75]);
  assert.ok(a.stats.notes.some(n => /looks where the path is going/.test(n) && /no pan/.test(n)), a.stats.notes.join(' | '));
  assert.deepEqual(Object.keys(a.flight), ['version', 'duration', 'fov', 'track', 'height', 'look', 'speed']); assert.equal(a.flight.fov, 60);
  // each view aimed along the path itself (at a corner of this square: square to the diagonal), tilted down a little
  const along = corners.map((_, i) => { const before = corners[(i + 3) % 4], after = corners[(i + 1) % 4]; return { p: at(i), d: aim(Math.atan2(after[1] - before[1], after[0] - before[0]) * DEG, -10) }; });
  const b = flightFromShots(along, scene);
  assertShots(b.flight, b.stats, along, { look: 3 });       // the lead looks a little round the bend; the note says how much
  assert.equal(b.stats.look, 'ahead'); assert.equal(b.flight.look.pan, undefined); assert.equal(b.flight.look.pitch, -10);
  assert.ok(b.flight.look.lead <= 0.02, `lead ${b.flight.look.lead}`);
  assert.ok(b.stats.notes.some(n => /looks along the path/.test(n) && /degrees round the bend/.test(n)), b.stats.notes.join(' | '));
  // the same call gives the same flight, the input is left alone, and { shots: [...] } is taken too
  const copy = JSON.parse(JSON.stringify(along));
  assert.deepEqual(flightFromShots(along, scene), b); assert.deepEqual(along, copy);
  assert.deepEqual(flightFromShots({ shots: along }, scene).flight, b.flight);
  assertFlight(flightFromShots(along, null).flight);
});

test('shots: three views round a subject at different heights become one fixed subject, and pass the whole check', () => {
  const subject = [3, 1, 0], shots = [[9, 4.5, 0], [0, 5, 5.2], [0, 5.5, -5.2]].map(p => ({ p, d: toward(p, subject) }));
  const { flight, stats } = flightFromShots(shots, scene), { report } = assertShots(flight, stats, shots);
  assert.equal(flight.look.mode, 'subject'); assert.equal(stats.look, 'subject'); under(dist(flight.look.target, subject), 1e-3, 'the target is the subject');
  assert.deepEqual(flight.height, { mode: 'absolute', profile: shots.map((v, i) => [stats.shotS[i], v.p[1]]) });
  assert.deepEqual(flight.track.points, shots.map(v => [v.p[0], v.p[2]]));
  assert.ok(stats.notes.some(n => /Every view looks at one point/.test(n)), stats.notes.join(' | '));
  assert.equal(report.ok, true, report.failures.map(f => `${f.check}: ${f.message}`).join(' | '));
  // one view aimed 4 degrees off the subject: no one point explains the views any more, so each keeps its own pan
  const off = shots.map((v, i) => (i === 1 ? { p: v.p, d: aim(Math.atan2(v.d[2], v.d[0]) * DEG + 4, Math.atan2(v.d[1], Math.hypot(v.d[0], v.d[2])) * DEG) } : v));
  const b = flightFromShots(off, scene);
  assertShots(b.flight, b.stats, off); assert.equal(b.stats.look, 'pan');
});

test('shots: views with directions of their own keep them, as pan and pitch handles at the views', () => {
  const shots = [{ p: [7, 2, 0], d: aim(200, -5) }, { p: [0, 3, 7], d: aim(-60, -20) }, { p: [-7, 2, 1], d: aim(10, 0) }, { p: [0, 2.5, -7], d: aim(100, -30) }];
  const { flight, stats } = flightFromShots(shots, scene);
  assertShots(flight, stats, shots);
  assert.equal(flight.look.mode, 'ahead'); assert.equal(stats.look, 'pan');
  for (const lane of [flight.look.pan, flight.look.pitch, flight.height.profile]) assert.deepEqual(lane.map(h => h[0]), stats.shotS, 'one handle at each view');
  assert.deepEqual(flight.height.profile.map(h => h[1]), [2, 3, 2, 2.5]);
  assert.ok(flight.look.pan.every(h => Math.abs(h[1]) <= 360)); assert.ok(flight.look.pitch.every(h => Math.abs(h[1]) <= 89));
  assert.ok(stats.notes.some(n => /directions of their own/.test(n) && /pan handle at each view/.test(n)), stats.notes.join(' | '));
  // between two views the view turns the short way: never more than the turn between them plus what the path itself turns
  const poses = posesOf(flight); let swept = 0;
  for (let i = 0; i < N; i++) swept += angle(dirOf(poses[i]), dirOf(poses[(i + 1) % N]));
  under(swept, 720, 'total turning of the view over the loop, degrees');
  // views that agree on a pan and a pitch get one number each (turned to the outside of the bend: no lead looks that way)
  const side = [[7, 0], [0, 7], [-7, 0], [0, -7]].map(([x, z]) => ({ p: [x, 2, z], d: aim(Math.atan2(z, x) * DEG + 90 - 40, -15) })), b = flightFromShots(side, scene);
  assertShots(b.flight, b.stats, side); assert.equal(b.stats.look, 'pan');
  assert.equal(typeof b.flight.look.pan, 'number'); near(b.flight.look.pan, -40 - 180 * b.flight.look.lead, 1.5, 'pan'); assert.equal(b.flight.look.pitch, -15);
  // every view facing one compass direction: the view makes no turn while the travel makes one, so targets ("keys")
  const compass = [[7, 0], [0, 7], [-7, 0], [0, -7]].map(([x, z]) => ({ p: [x, 2, z], d: aim(30, -5) })), k = flightFromShots(compass, scene);
  assertShots(k.flight, k.stats, compass); assert.equal(k.stats.look, 'keys'); assert.equal(k.flight.look.mode, 'keys');
  assert.deepEqual(k.flight.look.keys.map(q => q.s), k.stats.shotS);
  for (const q of posesOf(k.flight)) under(angle(dirOf(q), aim(30, -5)), 3, 'angle off the compass direction between the views');
});

test('shots: two views very close together, and two in the same place', () => {
  const ring = [{ p: [7, 2, 0], d: aim(100, -5) }, { p: [6.8, 2.1, 0.5], d: aim(110, -8) }, { p: [0, 2, 7], d: aim(180, -5) }, { p: [-7, 2, 0], d: aim(270, -5) }, { p: [0, 2, -7], d: aim(0, -5) }];
  const { flight, stats } = flightFromShots(ring, scene);
  assertShots(flight, stats, ring);
  assert.equal(flight.track.points.length, 5); assert.ok(stats.shotS[1] > 0 && stats.shotS[1] < 0.03, `shotS ${stats.shotS}`);
  // the two views 10 degrees apart half a unit apart are what sets the pace: the flight is long enough to turn between them calmly
  assert.ok(flight.duration > flightFromShots(ring.filter((_, i) => i !== 1), scene).flight.duration);
  // no kink where they sit: the path does not turn sharply and the camera does not bob
  const turn = turning(posesOf(flight)); near(turn.total, 360, 20, 'total turning of the path'); under(turn.sharpest, 3, 'sharpest change of direction between samples');
  // the same place on the map (here: one above the other): the second is left out and says so; its s is the first one's
  const stacked = [ring[0], { p: [7, 3, 0], d: aim(120, 0) }, ...ring.slice(2)], b = flightFromShots(stacked, scene);
  assert.equal(b.flight.track.points.length, 4); assert.equal(b.stats.shots, 5); assert.equal(b.stats.shotS[1], b.stats.shotS[0]);
  assert.ok(b.stats.notes.some(n => /^View 2 is at the same place on the map as view 1 and was left out/.test(n)), b.stats.notes.join(' | '));
  const kept = stacked.filter((_, i) => i !== 1), keptStats = { ...b.stats, shots: 4, shotS: b.stats.shotS.filter((_, i) => i !== 1) };
  assertShots(b.flight, keptStats, kept);
  // the last view back on the first one is the same case
  const closed = [...ring.filter((_, i) => i !== 1), { p: [7, 2, 0.001], d: aim(100, -5) }], c = flightFromShots(closed, scene);
  assert.equal(c.flight.track.points.length, 4); assert.equal(c.stats.shotS[4], 0);
});

test('shots: moving one view leaves the others as they were placed', () => {
  const shots = [{ p: [7, 2, 0], d: aim(200, -5) }, { p: [4, 3, 6], d: aim(-60, -20) }, { p: [-3, 2.5, 7], d: aim(-80, -10) }, { p: [-7, 2, 1], d: aim(10, 0) }, { p: [-4, 2.2, -6], d: aim(60, -12) }, { p: [3, 2.5, -7], d: aim(100, -30) }];
  const a = flightFromShots(shots, scene), moved = shots.map((v, i) => (i === 2 ? { p: [-2.4, 3.1, 7.5], d: aim(-95, -14) } : v)), b = flightFromShots(moved, scene);
  assertShots(b.flight, b.stats, moved);
  for (const i of [0, 1, 3, 4, 5]) {
    assert.deepEqual(b.flight.track.points[i], a.flight.track.points[i]); assert.equal(b.flight.height.profile[i][1], a.flight.height.profile[i][1]);
    under(Math.abs(b.stats.shotS[i] - a.stats.shotS[i]), 0.02, `view ${i + 1}: shift of its place on the track`);
  }
  // pan and pitch are measured against the track, which bends a little differently next to the view that moved and hardly at all far from it
  const change = lane => [0, 1, 3, 4, 5].map(i => Math.abs(b.flight.look[lane][i][1] - a.flight.look[lane][i][1]));
  under(Math.max(...change('pan')), 12, 'largest change of another view\'s pan handle'); under(change('pan')[0], 2, 'change of the pan handle furthest from the move');
  under(Math.max(...change('pitch')), 6, 'largest change of another view\'s pitch handle');
});

test('shots: options, per-view fov, and the cases that cannot make a loop', () => {
  const shots = [[7, 0], [0, 7], [-7, 0], [0, -7]].map(([x, z], i) => ({ p: [x, 2, z], d: toward([x, 2, z], [0, 1, 0]), fov: 50 + 5 * i }));
  const base = { version: 1, name: 'old', duration: 99, fps: 24, fov: 40, track: { circle: { center: [0, 0], radius: 1 } }, height: { mode: 'aboveGround', value: 9 }, look: { mode: 'ahead' }, limits: { turnRateMax: 90 }, emptyBackground: true, _notes: 'kept' };
  const { flight, stats } = flightFromShots(shots, scene, { name: 'views', size: [1280, 720], duration: 20, base });
  assertFlight(flight);
  assert.deepEqual(Object.keys(flight), ['version', 'name', 'duration', 'fps', 'size', 'fov', 'track', 'height', 'look', 'speed', 'limits', 'emptyBackground', '_notes']);
  assert.equal(flight.name, 'views'); assert.equal(flight.duration, 20); assert.equal(flight.fps, 24); assert.deepEqual(flight.size, [1280, 720]); assert.equal(flight.emptyBackground, true);
  assert.deepEqual(flight.fov, shots.map((v, i) => [stats.shotS[i], v.fov]), 'a fov handle at each view');
  for (const [i, a] of atShots(flight, stats, shots).entries()) near(a.fov, shots[i].fov, 1e-6, `fov at view ${i + 1}`);
  assert.equal(flight.look.mode, 'subject');
  // views that agree on a fov give one number; views without one take options.fov, then base.fov, then 60
  assert.equal(flightFromShots(shots.map(v => ({ ...v, fov: 48 })), scene).flight.fov, 48);
  const bare = shots.map(({ p, d }) => ({ p, d }));
  assert.equal(flightFromShots(bare, scene, { fov: 72, base }).flight.fov, 72); assert.equal(flightFromShots(bare, scene, { base }).flight.fov, 40); assert.equal(flightFromShots(bare, scene).flight.fov, 60);
  // a duration that is given is kept, and the notes say when it is too short for the checks
  const quick = flightFromShots(bare, scene, { duration: 3 });
  assert.equal(quick.flight.duration, 3); assert.ok(quick.stats.notes.some(n => /^At 3 s .*faster than the check allows; about \d+ s would pass/.test(n)), quick.stats.notes.join(' | '));

  const plain = e => e instanceof Error && /^[A-Z][^\n]*\.$/.test(e.message) && !/undefined|NaN|null|\[object/.test(e.message);
  const cases = [
    [bare.slice(0, 2), /^A loop needs at least three views; there are only 2\.$/],
    [bare.slice(0, 1), /there is only 1\./],
    [[], /there are only 0\./],
    ['nope', /^The views must be a list, each \{ p, d \}\.$/],
    [bare.map(v => ({ ...v, p: [1, 2, 3] })), /^The views are all in one place, so there is no path to fly between them/],
    [[bare[0], { p: [7, 5, 0], d: [1, 0, 0] }, bare[1], { p: [0, 3, 7.001], d: [0, 0, 1] }], /^Only 2 of the 4 views are in different places on the map; a loop needs at least three\.$/],
    [[bare[0], { p: [1, 2], d: [1, 0, 0] }, bare[2]], /^View 2 is not usable: each view needs a position p and a look direction d\.$/],
    [[bare[0], bare[1], { p: [0, 0, 1], d: [0, 0, 0] }], /^View 3 is not usable/],
  ];
  for (const [input, what] of cases) for (const sc of [scene, null]) assert.throws(() => flightFromShots(input, sc), e => plain(e) && what.test(e.message), `${what}`);
});

test('flight fit --shots: a file of views in, a flight file out', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flight-shots-'));
  try {
    const sceneDir = path.join(dir, 'scene'), s = syntheticScene();
    mkdirSync(sceneDir, { recursive: true });
    writeFileSync(path.join(sceneDir, 'scene.json'), JSON.stringify(s.meta));
    for (const k of ['occ', 'ground', 'points']) writeFileSync(path.join(sceneDir, `${k}.bin`), Buffer.from(s[k].buffer, s[k].byteOffset, s[k].byteLength));
    const subject = [3, 1, 0], shots = [[9, 4.5, 0], [0, 5, 5.2], [0, 5.5, -5.2]].map(p => ({ p, d: toward(p, subject) }));
    const asArray = path.join(dir, 'views.json'), asObject = path.join(dir, 'shots.json'), out = path.join(dir, 'views.flight.json');
    writeFileSync(asArray, JSON.stringify(shots)); writeFileSync(asObject, JSON.stringify({ shots }));
    const run = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'flight.mjs'), ...args], { encoding: 'utf8' });
    const a = run('fit', sceneDir, asArray, '--shots', '--json');
    assert.equal(a.status, 0, a.stderr);
    assert.deepEqual({ flight: JSON.parse(a.stdout).flight, stats: JSON.parse(a.stdout).stats }, flightFromShots(shots, scene));
    const b = run('fit', sceneDir, asObject, '--shots', '--out', out, '--name', 'views', '--fov', '55');
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, /^views in synthetic: \d+(\.5)? s loop through 3 views, track length \d+/); assert.match(b.stdout, /views at s 0, 0\.\d+, 0\.\d+/);
    assert.match(b.stdout, /look: one fixed subject at \[3, 1, 0\]/); assert.match(b.stdout, /wrote .*views\.flight\.json$/m);
    assert.deepEqual(loadFlight(out), flightFromShots(shots, scene, { name: 'views', fov: 55 }).flight);
    assert.equal(JSON.parse(run('check', sceneDir, out, '--json').stdout).ok, true);
    const c = run('fit', sceneDir, asArray, '--shots', '--smooth', '0.5');
    assert.equal(c.status, 2); assert.match(c.stderr, /--smooth does not apply to --shots/);
    writeFileSync(path.join(dir, 'two.json'), JSON.stringify(shots.slice(0, 2)));
    const d = run('fit', sceneDir, path.join(dir, 'two.json'), '--shots');
    assert.equal(d.status, 1); assert.match(d.stderr, /^flight fit: A loop needs at least three views; there are only 2\.\n$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
