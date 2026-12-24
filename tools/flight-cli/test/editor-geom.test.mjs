// The editor's pure helpers: turning a hand-drawn stroke into a track, the flight edits behind its buttons,
// the file format it writes, and the plain-word check text. No browser and no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closedLength, closedSpline, freehandToTrack, inStretch, nearestOnPolyline, niceStep, pointFractions, resampleClosed } from '../editor/geom.mjs';
import { circleToPoints, convertHeightMode, fixesFor, formatFlight, newFlight, orbitFlight, reverseFlight, roundOffTrack, shiftHeight, slugName } from '../editor/flightdoc.mjs';
import { issueHint, issueSentence, issueTitle, issueWhen } from '../editor/checktext.mjs';
import { checkFlight } from '../src/check/check.mjs';
import { compileFlight, validateFlight } from '../src/path/compile.mjs';
import { syntheticScene } from './fixtures/synthetic.mjs';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? 'value'}: ${a} is not within ${tol} of ${b}`);
/** A hand-drawn circle: radius r round c, with shake, sampled unevenly, stopping a little short of closing. */
function stroke(c, r, { n = 90, shake = 0.03, upTo = 0.97 } = {}) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = (i / n) ** 1.3 * upTo, a = t * 2 * Math.PI, k = 1 + shake * Math.sin(a * 9);
    out.push([c[0] + r * k * Math.cos(a), c[1] + r * k * Math.sin(a)]);
  }
  return out;
}
/** Largest distance from the dense spline through `track` to the circle of radius r round c. */
function offCircle(track, c, r) {
  const sp = closedSpline(track);
  let worst = 0;
  for (let i = 0; i < 400; i++) { const p = sp.at(i / 400); worst = Math.max(worst, Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1]) - r)); }
  return worst;
}

test('freehandToTrack: a shaky drawn circle becomes a few evenly spaced points on that circle', () => {
  const track = freehandToTrack(stroke([1, -2], 3));
  assert.ok(track.length >= 6 && track.length <= 24, `${track.length} points`);
  assert.ok(track.length <= 12, `a circle needs few points, got ${track.length}`);
  assert.ok(offCircle(track, [1, -2], 3) < 0.15, `the curve stays within 0.15 of the drawn circle, off by ${offCircle(track, [1, -2], 3).toFixed(3)}`);
  const gaps = track.map((p, i) => Math.hypot(p[0] - track[(i + 1) % track.length][0], p[1] - track[(i + 1) % track.length][1]));
  assert.ok(Math.max(...gaps) / Math.min(...gaps) < 1.25, `evenly spaced: gaps ${gaps.map(g => g.toFixed(2)).join(' ')}`);
  for (const p of track) for (const v of p) assert.equal(v, Number(v.toFixed(3)), 'three decimals at most');
  assert.ok(validateFlight({ ...newFlight({ name: 'drawn', scale: 10 }), track: { points: track, closed: true } }).ok, 'the result is a valid track');
});

test('freehandToTrack: more points only where the shape needs them, never more than the cap', () => {
  const plain = freehandToTrack(stroke([0, 0], 4, { shake: 0 }));
  const kidney = [];
  for (let i = 0; i < 200; i++) { const a = i / 200 * 2 * Math.PI, r = 4 + 1.6 * Math.cos(2 * a) + 0.9 * Math.sin(3 * a); kidney.push([r * Math.cos(a), r * Math.sin(a)]); }
  const shaped = freehandToTrack(kidney);
  assert.ok(shaped.length > plain.length, `a lobed loop takes more points (${shaped.length}) than a circle (${plain.length})`);
  assert.ok(freehandToTrack(kidney, { max: 10 }).length <= 10);
  assert.ok(freehandToTrack(stroke([0, 0], 4), { min: 9 }).length >= 9);
});

test('freehandToTrack: a click, a wiggle or a straight scratch is not a loop', () => {
  assert.equal(freehandToTrack([]), null);
  assert.equal(freehandToTrack([[1, 1]]), null);
  assert.equal(freehandToTrack([[1, 1], [1.0001, 1], [1, 1.0001]]), null);
  assert.equal(freehandToTrack(Array.from({ length: 30 }, (_, i) => [i * 0.1, 0])), null, 'a straight line encloses nothing');
});

test('resampleClosed and closedLength', () => {
  const sq = [[0, 0], [4, 0], [4, 4], [0, 4]];
  assert.equal(closedLength(sq), 16);
  const r = resampleClosed(sq, 16);
  assert.equal(r.length, 16);
  for (let i = 0; i < 16; i++) near(Math.hypot(r[i][0] - r[(i + 1) % 16][0], r[i][1] - r[(i + 1) % 16][1]), 1, 1e-9, 'gap');
  assert.deepEqual(r[0], [0, 0]);
});

test('nearestOnPolyline: the closest place on a closed line, and which segment it is on', () => {
  const sq = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const a = nearestOnPolyline(sq, [2, -1], true);
  assert.equal(a.index, 0); near(a.t, 0.5, 1e-9); near(a.dist, 1, 1e-9); assert.deepEqual(a.point.map(v => Math.round(v * 1e6) / 1e6), [2, 0]);
  const b = nearestOnPolyline(sq, [-1, 3], true);
  assert.equal(b.index, 3, 'the closing segment counts when the line is closed'); near(b.dist, 1, 1e-9);
  const c = nearestOnPolyline(sq, [-1, 3], false);
  assert.notEqual(c.index, 3, 'and does not when it is open');
});

test('niceStep: grid steps are 1, 2 or 5 times a power of ten and at least the wanted size on screen', () => {
  for (const ppu of [0.03, 0.7, 4, 37, 260, 9000]) {
    const { step: s, decimals } = niceStep(ppu, 60), m = s / 10 ** Math.floor(Math.log10(s) + 1e-9);
    assert.equal(Number(s.toFixed(decimals)), s, `${decimals} decimals are enough to label ${s}`);
    assert.ok([1, 2, 5].some(v => Math.abs(m - v) < 1e-6), `step ${s} at ${ppu} px per unit`);
    assert.ok(s * ppu >= 60 - 1e-9 && s * ppu < 60 * 2.6, `${s} units is ${(s * ppu).toFixed(1)} px`);
  }
});

test('inStretch: a stretch may wrap through the loop point', () => {
  assert.ok(inStretch(0.3, 0.2, 0.4)); assert.ok(!inStretch(0.5, 0.2, 0.4));
  assert.ok(inStretch(0.95, 0.9, 0.1)); assert.ok(inStretch(0.05, 0.9, 0.1)); assert.ok(!inStretch(0.5, 0.9, 0.1));
  assert.ok(inStretch(0.5, 0, 1)); assert.ok(!inStretch(0.5, undefined, 0.6));
});

test('pointFractions: each track point at its place along the compiled path', () => {
  const pts = circleToPoints({ track: { circle: { center: [0, 0], radius: 5, startDeg: 0, clockwise: false } } }, 8).track.points;
  const sp = closedSpline(pts), f = pointFractions(pts, Array.from({ length: 512 }, (_, i) => sp.at(i / 512)));
  assert.equal(f.length, 8); assert.equal(f[0], 0);
  for (let i = 0; i < 8; i++) near(f[i], i / 8, 0.01, `point ${i}`);
});

// ---------------------------------------------------------------- the flight edits

const scene = syntheticScene();
const fractions = points => { const sp = closedSpline(points); return pointFractions(points, Array.from({ length: 512 }, (_, i) => sp.at(i / 512))); };
const loop = () => ({ version: 1, name: 'loop', duration: 20, fov: 60, _note: 'mine', track: { points: [[6, -6], [8, 0], [6, 6], [0, 8], [-6, 6], [-8, 0], [-6, -6], [0, -8]], closed: true },
  height: { mode: 'aboveGround', value: 1.5 }, look: { mode: 'ahead', lead: 0.1, pitch: -5 }, speed: { mode: 'constant', slow: [{ from: 0.1, to: 0.3, factor: 0.5, ease: 0.2 }] } });

test('newFlight and slugName: a new flight is valid once it has a track, and file names are plain', () => {
  const f = newFlight({ name: 'My Falls: loop #2', scale: 12 });
  assert.equal(validateFlight({ ...f, track: loop().track }).ok, true);
  assert.equal(slugName('My Falls: loop #2'), 'My-Falls-loop-2');
  assert.equal(slugName('  ../../etc/passwd '), 'etc-passwd');
  assert.equal(slugName('', 'fallback'), 'fallback');
});

test('formatFlight: compact, keeps key order and every value, ends with a newline', () => {
  const f = { ...loop(), limits: { voidMax: 40 }, _meta: { a: [1, 2, { b: null }], t: true }, fov: [[0, 50], [0.5, 62]] };
  const text = formatFlight(f);
  assert.deepEqual(JSON.parse(text), f);
  assert.deepEqual(Object.keys(JSON.parse(text)), Object.keys(f));
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.split('\n').every(l => l.length <= 110), 'no line longer than 110 characters');
  assert.ok(text.split('\n').length < 22, `points share lines: ${text.split('\n').length} lines`);
  assert.ok(text.includes('[6, -6], [8, 0]'), 'points are written as pairs on one line');
});

test('reverseFlight: the same line the other way, with everything placed along it kept in place on the map', () => {
  const f = { ...loop(), height: { mode: 'aboveGround', value: 1.5, profile: [[0, 1.5], [0.25, 2.5]] } };
  const r = reverseFlight(f);
  assert.equal(validateFlight(r).ok, true);
  assert.deepEqual(r.track.points[0], f.track.points[0]); assert.deepEqual(r.track.points[1], f.track.points[7]);
  const a = compileFlight(f, scene), b = compileFlight(r, scene);
  for (const s of [0, 0.1, 0.25, 0.6]) {
    const p = a.poseAtS(s).p, q = b.poseAtS((1 - s) % 1).p;
    near(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]), 0, 0.02, `camera position at ${s}`);
  }
  assert.deepEqual(r.speed.slow[0], { from: 0.7, to: 0.9, factor: 0.5, ease: 0.2 });
  assert.deepEqual(reverseFlight(r).track.points, f.track.points);
  assert.equal(reverseFlight({ ...f, track: { circle: { center: [0, 0], radius: 7, startDeg: 0, clockwise: false } } }).track.circle.clockwise, true);
  assert.equal(r._note, 'mine');
});

test('convertHeightMode: switching between above-the-ground and a fixed level keeps the camera where it is', () => {
  const f = loop(), c = compileFlight(f, scene), worldY = s => c.poseAtS(s).p[1];
  const abs = convertHeightMode(f, 'absolute', { worldY, tolerance: 0.05 });
  assert.equal(abs.height.mode, 'absolute'); assert.equal(abs.height.smooth, undefined);
  assert.equal(validateFlight(abs).ok, true);
  const c2 = compileFlight(abs, scene);
  for (let i = 0; i < 20; i++) near(c2.poseAtS(i / 20).p[1], worldY(i / 20), 0.05, `height at ${i / 20}`);
  near(abs.height.value, 1.5, 0.01, 'flat ground: one level, no handles'); assert.equal(abs.height.profile, undefined);
  const back = convertHeightMode(abs, 'aboveGround', { worldY: s => c2.poseAtS(s).p[1], groundY: () => 0, tolerance: 0.05 });
  assert.equal(back.height.mode, 'aboveGround'); near(back.height.value, 1.5, 0.01);
  assert.equal(convertHeightMode(f, 'aboveGround', {}), f, 'already in that mode: nothing changes');
});

test('orbitFlight and circleToPoints: the orbit starter is a circle looking at its centre', () => {
  const o = orbitFlight(newFlight({ name: 'orbit', scale: 20 }), { center: [1, -2], radius: 6, startDeg: 30, targetY: 1 });
  assert.equal(validateFlight(o).ok, true);
  assert.deepEqual(o.track, { circle: { center: [1, -2], radius: 6, startDeg: 30, clockwise: false } });
  assert.deepEqual(o.look, { mode: 'subject', target: [1, 1, -2] });
  assert.equal(o.height.mode, 'absolute'); assert.ok(o.height.value > 1, 'a little above the subject');
  const p = circleToPoints(o, 12);
  assert.equal(p.track.points.length, 12); assert.equal(validateFlight(p).ok, true);
  const a = compileFlight(o, scene), b = compileFlight(p, scene);
  for (const s of [0, 0.2, 0.55]) { const u = a.poseAtS(s).p, v = b.poseAtS(s).p; near(Math.hypot(u[0] - v[0], u[2] - v[2]), 0, 0.12, `the points follow the circle at ${s}`); }
});

test('fixesFor: a check failure becomes one-click changes, each a valid flight', () => {
  const f = loop(), c = compileFlight(f, scene), ctx = { pose: c.pose, pointS: fractions(f.track.points) };
  const labels = issue => fixesFor(issue, f, ctx).map(x => x.label);
  const applied = (issue, re) => { const x = fixesFor(issue, f, ctx).find(x => re.test(x.label)); assert.ok(x, `a fix matching ${re} in ${labels(issue)}`); const d = x.apply(); assert.equal(validateFlight(d).ok, true, validateFlight(d).errors.join('; ')); return d; };

  assert.equal(applied({ check: 'void', fix: { pitchDelta: -12 } }, /Tilt the camera down 12/).look.pitch, -17);
  assert.equal(applied({ check: 'blocked', fix: { heightDelta: 0.4 } }, /Raise the whole path by 0\.40/).height.value, 1.9);
  assert.equal(applied({ check: 'collision', fix: { move: [0, -0.3, 0] } }, /Lower the whole path by 0\.30/).height.value, 1.2);

  // a sideways move shifts only the points in the stretch
  const moved = applied({ check: 'collision', sFrom: 0.1, sTo: 0.16, worstAt: { s: 0.13, p: [8, 1.5, 0] }, fix: { move: [0.5, 0, -0.25] } }, /Move this part of the track by 0\.56/);
  assert.deepEqual(moved.track.points[1], [8.5, -0.25]);
  assert.deepEqual(moved.track.points.filter((p, i) => i !== 1), f.track.points.filter((p, i) => i !== 1));

  // swinging and jerky movement: the report's own values, each button only when its value is there
  const turn = { check: 'turn', sFrom: 0.24, sTo: 0.27, worstAt: { s: 0.25 }, fix: { duration: 31, lead: 0.2 },
    suggestion: 'raise look.lead (now 0.1) to about 0.9, or lengthen the duration to about 99 s (now 20)' };          // the wording is never read
  assert.deepEqual(labels(turn), ['Look further ahead (10 % → 20 % of the path)', 'Round off the path here', 'Make the loop 31 s long (now 20)']);
  assert.equal(applied(turn, /Look further/).look.lead, 0.2);
  assert.equal(applied(turn, /Make the loop/).duration, 31);
  const rounded = applied(turn, /Round off/);
  assert.notDeepEqual(rounded.track.points[2], f.track.points[2]);
  assert.deepEqual(rounded.track.points[6], f.track.points[6], 'the far side of the loop stays put');
  assert.deepEqual(labels({ ...turn, fix: undefined }), ['Round off the path here'], 'no values in the report: no buttons for them, whatever the text says');
  assert.deepEqual(labels({ ...turn, fix: { duration: 15, lead: 0.05 } }), ['Round off the path here'], 'a value that is no change from now is not offered');

  const bumpy = { check: 'accel', cause: 'height', sFrom: 0.4, sTo: 0.45, fix: { cause: 'height', duration: 26, heightSmooth: 0.09 } };
  assert.deepEqual(labels(bumpy), ['Follow the ground more loosely', 'Fly at one fixed level instead', 'Make the loop 26 s long (now 20)']);
  assert.equal(applied(bumpy, /Follow the ground more loosely/).height.smooth, 0.09);
  assert.deepEqual(applied(bumpy, /one fixed level/).height, { mode: 'absolute', value: 1.5 });
  assert.deepEqual(labels({ check: 'accel', sFrom: 0.4, sTo: 0.45, fix: { cause: 'bend', duration: 22 } }), ['Round off the path here', 'Make the loop 22 s long (now 20)'], 'the cause may come in fix only');
  assert.deepEqual(labels({ check: 'accel', cause: 'speed', sFrom: 0.1, sTo: 0.2, fix: { cause: 'speed' } }), []);
  assert.deepEqual(fixesFor({ check: 'seam' }, f, ctx), []);
  assert.deepEqual(fixesFor(null, f, ctx), []);
  assert.equal(f.look.pitch, -5, 'the flight passed in is never changed');
});

test('roundOffTrack opens a tight corner; shiftHeight moves value and profile together', () => {
  const f = loop();
  f.track.points[1] = [12, 0];                                // a spike
  const r = roundOffTrack(f, { sFrom: 0.12, sTo: 0.13, worstAt: { s: 0.125 } }, fractions(f.track.points));
  assert.ok(r.track.points[1][0] < 12 && r.track.points[1][0] > 6, `the spike is pulled in: ${r.track.points[1]}`);
  const h = shiftHeight({ ...f, height: { mode: 'absolute', value: 2, profile: [[0, 2], [0.5, 3]] } }, 0.25);
  assert.deepEqual(h.height, { mode: 'absolute', value: 2.25, profile: [[0, 2.25], [0.5, 3.25]] });
});

// ---------------------------------------------------------------- check text

test('check text: the short sentence comes from the report\'s fields, not from its wording', () => {
  const L = { clearanceMin: 0.26 };
  assert.equal(issueSentence({ check: 'collision', worst: 0, message: 'ANYTHING' }, true, L), 'The path goes through something solid here.');
  assert.equal(issueSentence({ check: 'collision', worst: 0.2 }, true, L), 'The camera comes within 0.20 of a surface; it should keep 0.26 away.');
  assert.equal(issueSentence({ check: 'void', band: 'top', worst: 74, view: { all: 32, top: 74, mid: 21, bottom: 2 } }, true, L), '74 % of the top of the frame shows nothing: no part of the scene is there.');
  assert.equal(issueSentence({ check: 'void', band: 'all', worst: 68, view: { all: 68 } }, false, L), '68 % of the frame shows nothing: no part of the scene is there. That is close to the limit.');
  // a warning is either near the limit or over it only briefly; the limits say which
  const V = { voidMax: 30, voidBandMax: 50, nearMax: 20, nearBandMax: 50, overheadMax: 50 };
  assert.match(issueSentence({ check: 'void', band: 'all', worst: 25, view: { all: 25 } }, false, V), /That is close to the limit\.$/);
  assert.match(issueSentence({ check: 'void', band: 'top', worst: 74, seconds: 0.6, view: { top: 74 } }, false, V), /nothing: no part of the scene is there\. Only for 0\.6 s, so it is a warning\.$/);
  assert.match(issueSentence({ check: 'blocked', kind: 'near', band: 'top', worst: 100, view: { top: 100 } }, false, V), /Only briefly, so it is a warning\.$/);
  assert.match(issueSentence({ check: 'blocked', kind: 'overhead', band: 'top', worst: 40, view: { top: 40 } }, false, V), /close to the limit/);
  assert.equal(issueSentence({ check: 'collision', worst: 0.31 }, false, L), 'The camera comes within 0.31 of a surface. The least allowed is 0.26.');
  assert.equal(issueSentence({ check: 'blocked', kind: 'overhead', band: 'top', worst: 63 }, true, L), 'The underside of something just overhead fills 63 % of the top of the frame.');
  assert.equal(issueSentence({ check: 'blocked', kind: 'near', band: 'middle', worst: 80, view: { mid: 80 } }, true, L), 'Something right in front of the lens fills 80 % of the middle of the frame.');
  assert.equal(issueSentence({ check: 'accel', cause: 'height' }), 'The camera goes up or down too abruptly here.');
  assert.equal(issueSentence({ check: 'accel', fix: { cause: 'bend' } }, false), 'The path bends quite tightly for this speed.');
  assert.equal(issueSentence({ check: 'accel' }), 'The movement changes too abruptly here.');
  assert.match(issueSentence({ check: 'bounds', worst: 2.65 }, false), /up to 2\.65 outside the mapped area/);
  assert.equal(issueSentence({ check: 'something new', message: 'm' }), '', 'an unknown check has no sentence: the card shows the report\'s message');
  assert.equal(issueSentence({ check: 'void' }), '', 'fields missing: no invented numbers');
  for (const c of ['collision', 'void', 'blocked', 'turn', 'accel', 'lookFlip', 'seam', 'bounds']) {
    const t = issueSentence({ check: c, worst: 1, band: 'top', kind: 'near', cause: 'bend' }, true, L);
    assert.ok(t && t.length < 130 && !/\b[us] \d|look\.|height\.|deg\/s/.test(t), `${c}: ${t}`);
  }
});

test('check text: a hint only when there is no button to press', () => {
  const col = { check: 'collision', uFrom: 0.2, uTo: 0.3 };
  assert.equal(issueHint(col, { fixes: 1 }), '');
  assert.match(issueHint(col, { fixes: 0 }), /somewhere else/);
  assert.equal(issueHint(col, { failing: false }), '');
  assert.equal(issueHint({ check: 'blocked', uFrom: 0.25, uTo: 0.4 }, { report: { failures: [col] } }), 'The camera is too close to a surface here. Fix that first.');
  assert.match(issueHint({ check: 'blocked', uFrom: 0.5, uTo: 0.6 }, { report: { failures: [col] } }), /Move this part of the path/);
  assert.match(issueHint({ check: 'void', uFrom: 0.95, uTo: 0.25 }, { report: { failures: [col] } }), /Fix that first/, 'a stretch through the loop point overlaps too');
});

test('fixesFor and the sentences work on a real report (the synthetic scene, a path through the box)', () => {
  const f = { version: 1, duration: 6, track: { points: [[6, -3], [3, 0.2], [6, 3], [0, 6], [-5, 3], [-5, -3], [0, -6]], closed: true }, height: { mode: 'aboveGround', value: 1.5 }, look: { mode: 'ahead', lead: 0.05, pitch: 0 } };
  const c = compileFlight(f, scene), r = checkFlight(c, scene), ctx = { pose: c.pose, pointS: fractions(f.track.points) };
  assert.equal(r.ok, false);
  assert.ok(r.failures.some(x => x.check === 'collision'));
  for (const x of [...r.failures, ...r.warnings]) {
    assert.ok(issueTitle(x, true).length > 5, x.check);
    assert.ok(issueSentence(x, true, r.limits) || x.message, x.check);
    for (const fix of fixesFor(x, f, ctx)) { const d = fix.apply(); assert.equal(validateFlight(d).ok, true, `${x.check}: ${fix.label}: ${validateFlight(d).errors.join('; ')}`); }
  }
  const withValues = [...r.failures, ...r.warnings].filter(x => x.fix && (x.fix.duration || x.fix.lead || x.fix.move));
  assert.ok(withValues.length > 0, 'this report carries fix values');
  assert.ok(withValues.every(x => fixesFor(x, f, ctx).length > 0), 'and each of them gets a button');
});

test('check text: titles and times', () => {
  assert.equal(issueTitle({ check: 'collision', worst: 0 }), 'The camera passes through something');
  assert.equal(issueTitle({ check: 'collision', worst: 0.2 }), 'The camera is too close to a surface');
  assert.equal(issueTitle({ check: 'void', band: 'top' }), 'Too much of the top of the frame is empty');
  assert.equal(issueWhen({ uFrom: 0.25, uTo: 0.5 }, 12), '3.0 to 6.0 s');
  assert.equal(issueWhen({ uFrom: 0.9, uTo: 0.1 }, 20), '18 to 2.0 s, across the loop point');
  assert.equal(issueWhen({ uFrom: 0, uTo: 1 }, 12), 'the whole loop');
});
