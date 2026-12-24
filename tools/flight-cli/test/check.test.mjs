import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syntheticScene, syntheticMeta, BOX, DECK } from './fixtures/synthetic.mjs';
import { sceneFromBuffers } from '../src/scene/scene.mjs';
import { compileFlight } from '../src/path/compile.mjs';
import { loadFlight } from '../src/path/load.mjs';
import { loadScene } from '../src/pack/load.mjs';
import { checkFlight, resolveLimits, formatReport, LIMIT_KEYS } from '../src/check/check.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scene = syntheticScene();
const example = name => path.join(root, 'examples', `${name}.flight.json`);

// A clean orbit of the box, 6 out and 5 up, looking down at it. The other tests break one thing each.
const ORBIT = {
  version: 1, name: 'orbit', duration: 12, fps: 30, fov: 55,
  track: { circle: { center: [3, 0], radius: 6 } },
  height: { mode: 'aboveGround', value: 5 },
  look: { mode: 'subject', target: [3, 1, 0] },
};
// A stadium whose west leg (x = -4) runs under the deck and whose east leg (x = 1) passes the box.
const STADIUM = [[-4, -4.5], [-4, -1.5], [-4, 1.5], [-4, 4.5], [-3.27, 6.27], [-1.5, 7], [0.27, 6.27], [1, 4.5], [1, 1.5], [1, -1.5], [1, -4.5], [0.27, -6.27], [-1.5, -7], [-3.27, -6.27]];
const check = (flight, limits) => checkFlight(compileFlight(flight, scene), scene, limits);
const failed = (report, name, kind) => report.failures.filter(f => f.check === name && (kind === undefined || f.kind === kind));
const inRange = (f, u) => (f.uFrom < f.uTo ? u >= f.uFrom && u <= f.uTo : u >= f.uFrom || u <= f.uTo);
const legacyOrbit = warp => ({ name: 'legacy', duration: 12, fps: 30, pose: u => { const a = warp(u) * 2 * Math.PI; return { p: [3 + 6 * Math.cos(a), 5, 6 * Math.sin(a)], t: [3, 1, 0], fov: 55 }; } });

test('an orbit of the box at a sane distance passes everything', () => {
  const r = check(ORBIT);
  assert.equal(r.ok, true, JSON.stringify(r.failures, null, 1));
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.warnings, []);
  assert.ok(r.summary.minClearance > 1 && r.summary.maxVoid < 30 && r.summary.maxTurnRate < 40);
  assert.ok(Math.abs(r.summary.seamRatio - 1) < 0.01);
});

test('the report has the shape in the contract', () => {
  const r = check(ORBIT);
  assert.equal(r.scene, 'synthetic'); assert.equal(r.flight, 'orbit');
  assert.equal(r.duration, 12); assert.equal(r.frames, 360); assert.ok(Math.abs(r.length - 2 * Math.PI * 6) < 1e-3);
  for (const k of ['minClearance', 'maxVoid', 'maxTurnRate', 'seamRatio']) assert.equal(typeof r.summary[k], 'number', `summary.${k}`);
  for (const k of LIMIT_KEYS) assert.equal(typeof r.limits[k], 'number', `limits.${k}`);
  assert.equal(r.samples.length, 120);                                   // 10 view samples a second
  const s = r.samples[7];
  assert.deepEqual(Object.keys(s.void), ['all', 'top', 'mid', 'bottom']);
  for (const k of ['u', 's', 'clear', 'near', 'speed', 'turnRate']) assert.equal(typeof s[k], 'number', `sample.${k}`);
  assert.equal(s.p.length, 3);
  assert.ok(Math.abs(s.speed - 2 * Math.PI * 6 / 12) < 0.01 && Math.abs(s.turnRate - r.summary.maxTurnRate) < 1);
  const bad = check({ ...ORBIT, track: { circle: { center: [0, 0], radius: 3 } }, height: { mode: 'absolute', value: 1.5 } });
  for (const f of bad.failures) {
    for (const k of ['uFrom', 'uTo', 'seconds', 'worst']) assert.equal(typeof f[k], 'number', `${f.check}.${k}`);
    assert.ok(typeof f.message === 'string' && f.message.length > 20 && typeof f.suggestion === 'string');
    assert.ok(['collision', 'void', 'blocked', 'turn', 'accel', 'lookFlip', 'seam'].includes(f.check));
  }
  assert.doesNotThrow(() => JSON.stringify(bad));
  assert.match(formatReport(bad), /^FAIL .*\n[\s\S]*FAILURES\n +collision: /);
  assert.match(formatReport(r), /^OK /);
});

test('a circuit through the box fails collision, and the suggested shift clears it', () => {
  const flight = { ...ORBIT, track: { circle: { center: [0, 0], radius: 3 } }, height: { mode: 'absolute', value: 1.5 }, look: { mode: 'ahead', lead: 0.1, pitch: -30 } };
  const r = check(flight);
  assert.equal(r.ok, false);
  const [f] = failed(r, 'collision');
  assert.ok(f, 'no collision failure');
  assert.equal(f.worst, 0);                                             // inside the box
  assert.equal(r.summary.minClearance, 0);
  assert.ok(inRange(f, 0) && f.uFrom > 0.85 && f.uTo < 0.15, `the box is at u = 0 on this circle; got ${f.uFrom}..${f.uTo}`);
  assert.ok(f.seconds > 1 && f.seconds < 3);
  assert.match(f.message, /passes through a solid/);
  assert.ok(f.worstAt.p[0] > BOX.x[0] - 0.5 && Math.abs(f.worstAt.p[2]) < BOX.z[1] + 0.5);
  // the fix is one shift for the whole stretch; applied to every frame in it, nothing is too close any more
  assert.equal(f.fix.move.length, 3);
  const c = compileFlight(flight, scene);
  for (let i = 0; i < c.frames; i++) {
    const u = i / c.frames;
    if (!inRange(f, u)) continue;
    const p = c.pose(u).p.map((v, k) => v + f.fix.move[k]);
    assert.ok(scene.clearance(p) >= r.limits.clearanceMin, `still ${scene.clearance(p)} from a surface at u ${u} after the shift`);
  }
  // being inside something also blocks the view; that failure points back at the collision
  assert.match(failed(r, 'blocked', 'near')[0].suggestion, /fix the collision/);
});

test('a path pitched up at the sky fails void with the top third worst; the suggested pitch fixes it', () => {
  const flight = { ...ORBIT, track: { circle: { center: [0, 0], radius: 7 } }, look: { mode: 'ahead', lead: 0.15, pitch: 10 } };
  const r = check(flight);
  const [f] = failed(r, 'void');
  assert.ok(f, 'no void failure');
  assert.equal(f.band, 'top');
  assert.ok(f.view.top >= f.view.mid && f.view.mid >= f.view.bottom && f.view.top > 90, JSON.stringify(f.view));
  assert.equal(f.uFrom, 0); assert.equal(f.uTo, 1); assert.equal(f.seconds, 12);    // the whole loop
  assert.match(f.message, /% of the top third of the frame is empty \(limit 50 %\)/);
  assert.match(f.suggestion, /^pitch down about \d+ degrees over s 0\.00\.\.1\.00 \(look\.pitch 10 -> -?\d+/);
  assert.ok(f.fix.pitchDelta < 0);
  const fixed = check({ ...flight, look: { ...flight.look, pitch: flight.look.pitch + f.fix.pitchDelta } });
  assert.deepEqual(failed(fixed, 'void'), [], 'the suggested pitch should clear the void failure');
  assert.ok(fixed.summary.maxVoidTop <= 50 && fixed.summary.maxVoidTop < r.summary.maxVoidTop - 40);
  assert.equal(fixed.ok, true, JSON.stringify(fixed.failures, null, 1));
});

test('a brief or mild patch of void is a warning, not a failure', () => {
  // Pitch profile: looks up for a moment around s 0.5, down at the box side elsewhere.
  const brief = check({ ...ORBIT, track: { circle: { center: [0, 0], radius: 7 } }, duration: 24, look: { mode: 'ahead', lead: 0.15, pitch: [[0, -40], [0.485, -40], [0.5, -18], [0.515, -40]] } });
  assert.deepEqual(failed(brief, 'void'), []);
  const w = brief.warnings.find(x => x.check === 'void');
  assert.ok(w && /brief, so a warning/.test(w.message) && w.seconds < brief.limits.viewMinSeconds, JSON.stringify(brief.warnings));
  // The same patch held for longer than viewMinSeconds fails.
  const held = check({ ...ORBIT, track: { circle: { center: [0, 0], radius: 7 } }, duration: 24, look: { mode: 'ahead', lead: 0.15, pitch: [[0, -40], [0.4, -40], [0.45, -14], [0.55, -14], [0.6, -40]] } });
  const [f] = failed(held, 'void');
  assert.ok(f && f.seconds >= 1 && inRange(f, 0.5), JSON.stringify(held.failures));
  assert.match(f.suggestion, /lower the look\.pitch profile by \d+ there/);
});

test('a track with a sharp corner fails turn (and accel), with the place and a way out', () => {
  const r = check({ version: 1, duration: 10, track: { points: [[-6, -6], [6, -6], [6.2, -5.6], [5.8, -5.2], [-6, 5], [-7, 0]] }, height: { mode: 'aboveGround', value: 5 }, look: { mode: 'ahead', lead: 0.03, pitch: -40 } });
  const turns = failed(r, 'turn');
  assert.ok(turns.length >= 1);
  const f = turns.find(t => Math.hypot(t.worstAt.p[0] - 6, t.worstAt.p[2] + 5.6) < 1);
  assert.ok(f, `no turn failure at the corner near (6, -5.6): ${JSON.stringify(turns.map(t => t.worstAt.p))}`);
  assert.ok(r.summary.maxTurnRate > 2 * r.limits.turnRateMax);
  assert.match(f.message, /turns at up to \d+ deg\/s \(limit 60\)/);
  assert.match(f.suggestion, /raise look\.lead \(now 0\.03\).*lengthen the duration to about \d+ s \(now 10\)/);
  assert.ok(failed(r, 'accel').length >= 1 && r.summary.maxAccel > r.limits.accelMax);
  assert.deepEqual(failed(r, 'seam'), []);
});

test('a pose function with a jump at the seam fails seam', () => {
  const r = checkFlight(legacyOrbit(u => u * 0.97), scene);               // stops 3% short of closing
  const [f] = failed(r, 'seam');
  assert.ok(f, 'no seam failure');
  assert.ok(f.worst > 5 && r.summary.seamRatio > 5 && r.summary.seam.position > 5 && r.summary.seam.look > 5);
  assert.ok(f.uFrom > 0.99 && f.uTo === 0);
  assert.match(f.message, /does not close smoothly.*position steps/);
  assert.match(f.suggestion, /pose\(1\) equals pose\(0\)/);
  assert.deepEqual(failed(r, 'turn').concat(failed(r, 'accel')), [], 'the jump is reported once, as the seam');
  // the same orbit, closed, is clean; so is any legacy function with only pose and duration
  const ok = checkFlight({ duration: 12, pose: legacyOrbit(u => u).pose }, scene);
  assert.equal(ok.ok, true); assert.equal(ok.fps, 30); assert.equal(ok.frames, 360);
  // a jump only in where it looks
  const lookJump = checkFlight({ duration: 12, pose: u => { const q = legacyOrbit(v => v).pose(u); return { ...q, t: [3, 1 + 2 * (u % 1), 0] }; } }, scene);
  assert.ok(failed(lookJump, 'seam').length === 1 && lookJump.summary.seam.look > 5 && Math.abs(lookJump.summary.seam.position - 1) < 0.01);
});

test('a path that brushes under the deck with the deck filling the top of the frame is flagged', () => {
  // West leg at y = 2.3, 0.7 under the deck, looking level along it; pitched well down everywhere else.
  const flight = { version: 1, duration: 20, track: { points: STADIUM }, height: { mode: 'absolute', value: 2.3 }, look: { mode: 'ahead', lead: 0.1, pitch: [[0.15, 0], [0.4, -40], [0.6, -45], [0.9, -40]] } };
  const r = check(flight);
  const [f] = failed(r, 'blocked', 'overhead');
  assert.ok(f, `no overhead failure: ${JSON.stringify(r.failures.map(x => [x.check, x.kind]))}`);
  assert.equal(f.band, 'top');
  assert.ok(f.worst > 80 && f.seconds >= 2);
  const c = compileFlight(flight, scene), p = c.pose(f.worstAt.u).p;
  assert.ok(p[0] > DECK.x[0] && p[0] < DECK.x[1] && p[2] > DECK.z[0] && p[2] < DECK.z[1], `worst is not under the deck: ${p}`);
  assert.deepEqual(failed(r, 'collision'), [], 'it is not close enough to be a collision');
  assert.match(f.message, /top third of the frame is the underside of something less than 2\.00 overhead/);
  assert.ok(f.fix.pitchDelta < 0 && f.fix.heightDelta < 0, f.suggestion);
  // lower, as suggested, the deck no longer fills the top of the frame
  const lower = check({ ...flight, height: { mode: 'absolute', value: 2.3 + f.fix.heightDelta } });
  assert.deepEqual(failed(lower, 'blocked', 'overhead'), []);
  // closer still, it is a collision as well
  assert.ok(failed(check({ ...flight, height: { mode: 'absolute', value: 2.8 } }), 'collision').length >= 1);
});

test('bounds: leaving the scene grid is a warning, never a failure', () => {
  const r = check({ ...ORBIT, track: { circle: { center: [8, 0], radius: 6 } } });   // reaches x = 14; the grid ends at 12
  assert.deepEqual(failed(r, 'bounds'), []);
  const w = r.warnings.find(x => x.check === 'bounds');
  assert.ok(w && Math.abs(w.worst - 2) < 0.01 && inRange(w, 0) && w.seconds > 2, JSON.stringify(r.warnings));
  assert.match(w.message, /camera is outside the scene grid by up to 2\.00/);
  assert.match(w.suggestion, /nothing is known outside the grid \(x -12\.0\.\.12\.0/);
  // on its own it does not fail the flight: a wide orbit that is outside the grid for most of the loop
  const far = check({ ...ORBIT, track: { circle: { center: [3, 0], radius: 14 } }, height: { mode: 'absolute', value: 7 } }, { voidMax: 100, voidBandMax: 100 });
  assert.equal(far.ok, true, JSON.stringify(far.failures, null, 1));
  const out = far.warnings.filter(x => x.check === 'bounds');
  assert.ok(out.length >= 1 && out.reduce((a, x) => a + x.seconds, 0) > 6, JSON.stringify(far.warnings));
  assert.match(formatReport(far), /^OK [\s\S]*WARNINGS\n[\s\S]*\n +bounds: camera is outside the scene grid/);
});

test('emptyBackground: an isolated object on black may leave the frame empty around it', () => {
  // Level with the box and looking at it: the box and some ground in frame, sky above and to both sides.
  const flight = { ...ORBIT, height: { mode: 'aboveGround', value: 1.5 }, look: { mode: 'subject', target: [3, 1.5, 0] } };
  const plain = check(flight), [f] = failed(plain, 'void');
  assert.ok(f && f.seconds === 12 && f.band === 'top', JSON.stringify(plain.failures));
  assert.equal(plain.emptyBackground, false);
  assert.match(f.suggestion, /isolated object with nothing behind it.*set "emptyBackground": true in the flight/);
  const eb = check({ ...flight, emptyBackground: true });
  assert.equal(eb.ok, true, JSON.stringify(eb.failures, null, 1));
  assert.equal(eb.emptyBackground, true);
  assert.equal(eb.limits.voidEmptyMax, 85); assert.equal(eb.limits.voidBandMax, 50);
  assert.deepEqual(eb.warnings.filter(w => w.check === 'void'), []);
  assert.equal(eb.summary.maxVoid, plain.summary.maxVoid, 'void is still measured');
  assert.equal(eb.summary.maxVoidTop, plain.summary.maxVoidTop);
  assert.deepEqual(eb.samples.map(x => x.void), plain.samples.map(x => x.void));
  assert.match(formatReport(eb), /most void, frame +\d+ % +limit 85 % +\(emptyBackground/);
  // the hint is only for a subject held in view for most of the path
  const ahead = check({ ...flight, look: { mode: 'ahead', lead: 0.15, pitch: 10 } });
  assert.doesNotMatch(failed(ahead, 'void')[0].suggestion, /emptyBackground/);
  // a pose function takes it through the limits argument, and gets the hint in those terms
  const legacy = { duration: 12, pose: u => { const a = u * 2 * Math.PI; return { p: [3 + 6 * Math.cos(a), 1.5, 6 * Math.sin(a)], t: [3, 1.5, 0], fov: 55 }; } };
  assert.match(failed(checkFlight(legacy, scene), 'void')[0].suggestion, /pass \{ emptyBackground: true \} in the limits argument/);
  assert.equal(checkFlight(legacy, scene, { emptyBackground: true }).ok, true);
  assert.equal(check({ ...flight, emptyBackground: true }, { emptyBackground: false }).ok, false, 'the argument wins');
  // it is not a licence to look at nothing: with the subject out of frame the flight still fails
  const away = check({ ...flight, emptyBackground: true, look: { mode: 'subject', target: [3, 40, 0] } });
  const [g] = failed(away, 'void');
  assert.ok(g && g.band === 'all' && g.worst > 85, JSON.stringify(away.failures));
  assert.match(g.message, /% of the frame is empty \(limit 85 %, with emptyBackground\)/);
  assert.equal(check({ ...flight, emptyBackground: true, limits: { voidEmptyMax: 20 } }).ok, false, 'voidEmptyMax can be overridden');
});

test('lookFlip: a look target on the track, or a look straight down', () => {
  const r = check({ ...ORBIT, look: { mode: 'subject', target: [9, 5.05, 0.1] } });      // the camera passes 0.05 from it at u = 0
  const [f] = failed(r, 'lookFlip');
  assert.ok(f && f.worst < 0.1 && inRange(f, 0), JSON.stringify(r.failures.map(x => x.check)));
  assert.match(f.message, /look target passes 0\.05 from the camera .* the view swings \d+ degrees/);
  assert.ok(failed(r, 'turn').length >= 1);
  assert.deepEqual(failed(r, 'seam'), [], 'a closed path cannot fail the seam, however rough it is there');
  const down = check({ ...ORBIT, track: { circle: { center: [3, 0], radius: 0.5 } }, height: { mode: 'absolute', value: 7 } });
  assert.match(failed(down, 'lookFlip')[0].message, /looks 8\d degrees down \(limit 80\)/);
});

test('accel: a step in speed is caught on a path that is otherwise fine', () => {
  const r = checkFlight(legacyOrbit(u => { u %= 1; return u < 0.5 ? u * 0.6 : 0.3 + (u - 0.5) * 1.4; }), scene);
  const accel = failed(r, 'accel');
  assert.equal(accel.length, 2);                                        // at u = 0.5 and at the seam
  assert.ok(accel.some(f => inRange(f, 0.5)) && accel.some(f => inRange(f, 0)));
  assert.match(accel[0].suggestion, /the speed steps near u 0\.\d+/);
  // an eased slow zone on a compiled flight is fine
  const eased = check({ ...ORBIT, speed: { slow: [{ from: 0.4, to: 0.7, factor: 0.5 }] } });
  assert.deepEqual(failed(eased, 'accel'), []);
});

test('accel suggestions name the real cause: height, bend or speed', () => {
  // The synthetic scene with a boulder added: a 1.0 high, 0.45 wide bump in the ground (and the occupancy) at (1.2, -6.2).
  const meta = scene.meta, { lo, vox, dims: [nx, ny, nz] } = meta.grid, B = { x: 1.2, z: -6.2, h: 1.0, r: 0.45 };
  const occ = Float32Array.from(scene.occ), ground = Float32Array.from(scene.ground);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const x = lo[0] + (i + 0.5) * vox, z = lo[2] + (k + 0.5) * vox, top = B.h * Math.exp(-((x - B.x) ** 2 + (z - B.z) ** 2) / (2 * B.r * B.r));
    if (top < 0.05 || Number.isNaN(ground[k * nx + i])) continue;
    ground[k * nx + i] += top;
    for (let j = 0; j < ny; j++) if (lo[1] + (j + 0.5) * vox < top) occ[(k * ny + j) * nx + i] = 5;
  }
  const bumpy = sceneFromBuffers(meta, { occ, ground }), noVoid = { voidMax: 100, voidBandMax: 100 };
  const on = (flight, sc = bumpy) => checkFlight(compileFlight(flight, sc), sc, noVoid);
  const none = /track points|slow zone|speed\.slow|the bend|radius of about/;

  // 1. a small circle that passes over the boulder, height following the ground: the cause is the height
  const circle = { version: 1, duration: 12, track: { circle: { center: [0, -5], radius: 1.7 } }, height: { mode: 'aboveGround', value: 1.5 }, look: { mode: 'subject', target: [0, 0.5, -5] } };
  const r = on(circle), accel = failed(r, 'accel');
  assert.equal(accel.length, 1, JSON.stringify(r.failures.map(f => [f.check, f.message])));
  const [f] = accel;
  assert.equal(f.cause, 'height');
  assert.ok(Math.hypot(f.worstAt.p[0] - B.x, f.worstAt.p[2] - B.z) < 0.5, `worst is not at the boulder: ${f.worstAt.p}`);
  assert.match(f.message, /% of it vertical: the camera height ranges over 0\.\d+ /);
  assert.match(f.suggestion, /^the camera height changes too fast at s 0\.\d+: raise height\.smooth \(now 0\.03\).*use height\.mode "absolute".*lengthen the duration to about (\d+) s \(now 12\)/);
  assert.doesNotMatch(f.suggestion, none);
  assert.doesNotMatch(f.suggestion, /height\.profile/, 'this flight has no height profile');
  // each way out it offers works, and the numbers are in fix as well as in the text
  const longer = Number(/lengthen the duration to about (\d+) s/.exec(f.suggestion)[1]);
  assert.deepEqual(Object.keys(f.fix).sort(), ['cause', 'duration', 'heightSmooth']);
  assert.equal(f.fix.cause, 'height');
  assert.equal(f.fix.duration, longer);
  assert.ok(f.fix.heightSmooth > 0.03 && f.fix.heightSmooth <= 0.25, `heightSmooth ${f.fix.heightSmooth}`);
  assert.ok(f.suggestion.includes(`raise height.smooth (now 0.03) to about ${f.fix.heightSmooth} so`), f.suggestion);
  assert.deepEqual(failed(on({ ...circle, height: { ...circle.height, smooth: f.fix.heightSmooth } }), 'accel'), []);
  assert.deepEqual(failed(on({ ...circle, height: { ...circle.height, smooth: 0.15 } }), 'accel'), []);
  assert.deepEqual(failed(on({ ...circle, height: { mode: 'absolute', value: 2.5 } }), 'accel'), []);
  assert.deepEqual(failed(on({ ...circle, duration: longer }), 'accel'), []);
  // on the flat scene the same circle has nothing to report
  assert.deepEqual(failed(on(circle, scene), 'accel'), []);

  // 2. a height profile that jumps: still the height, and now it is the profile to flatten (there is no ground following)
  const prof = failed(on({ ...circle, height: { mode: 'absolute', profile: [[0, 2], [0.1, 3.5], [0.2, 2]] } }, scene), 'accel')[0];
  assert.equal(prof.cause, 'height');
  assert.match(prof.suggestion, /flatten height\.profile around s 0\.\d+/);
  assert.doesNotMatch(prof.suggestion, /height\.smooth|"absolute"/);
  assert.deepEqual(Object.keys(prof.fix).sort(), ['cause', 'duration'], 'no height.smooth to raise on an absolute height');
  assert.equal(prof.fix.cause, 'height');
  assert.doesNotMatch(prof.suggestion, none);

  // 3. a circle flown too fast: sideways, and neither track points nor a wider radius would help
  const fast = failed(on({ ...ORBIT, duration: 3, height: { mode: 'absolute', value: 5 } }, scene), 'accel')[0];
  assert.equal(fast.cause, 'bend');
  assert.match(fast.suggestion, /^the circle is flown too fast .*lengthen the duration to about 5 s \(now 3\)/);
  assert.doesNotMatch(fast.suggestion, /track points|slow zone|speed\.slow|open it/);
  assert.deepEqual(fast.fix, { cause: 'bend', duration: 5 });
  assert.deepEqual(failed(on({ ...ORBIT, duration: 5, height: { mode: 'absolute', value: 5 } }, scene), 'accel'), []);
  assert.doesNotMatch(failed(on({ ...ORBIT, duration: 3 }, scene), 'turn')[0].suggestion, /widen the bend/);

  // 4. a tight bend on a points track: sideways, and here the track points are the thing to move
  const bends = failed(on({ version: 1, duration: 10, track: { points: [[-6, -6], [6, -6], [6.2, -5.6], [5.8, -5.2], [-6, 5], [-7, 0]] }, height: { mode: 'aboveGround', value: 5 }, look: { mode: 'ahead', lead: 0.03, pitch: -40 } }, scene), 'accel');
  assert.ok(bends.length >= 1 && bends.every(b => b.cause === 'bend' && /track points/.test(b.suggestion) && !/slow zone|speed\.slow|height/.test(b.suggestion)), JSON.stringify(bends.map(b => b.suggestion)));

  // 5. an abrupt slow zone: along the path, and it names the zone
  const zone = failed(on({ ...ORBIT, speed: { slow: [{ from: 0.4, to: 0.5, factor: 0.2, ease: 0.1 }] } }, scene), 'accel');
  assert.equal(zone.length, 2);                                         // braking into the zone and accelerating out
  for (const z of zone) {
    assert.equal(z.cause, 'speed');
    assert.match(z.suggestion, /inside speed\.slow\[0\] \(0\.4\.\.0\.5, factor 0\.2, ease 0\.1\): raise its ease/);
    assert.doesNotMatch(z.suggestion, /track points|the bend|height/);
    assert.equal(z.fix.cause, 'speed');
    assert.ok(z.suggestion.includes(`lengthen the duration to about ${z.fix.duration} s (now 12)`), z.suggestion);
  }

  // 6. a pose function whose speed steps: along the path, with no flight-file words at all
  const step = failed(checkFlight(legacyOrbit(u => { u %= 1; return u < 0.5 ? u * 0.6 : 0.3 + (u - 0.5) * 1.4; }), scene), 'accel')[0];
  assert.equal(step.cause, 'speed');
  assert.doesNotMatch(step.suggestion, /slow zone|speed\.slow|track points|height\./);
  assert.deepEqual(Object.keys(step.fix).sort(), ['cause', 'duration']);
  assert.equal(step.fix.cause, 'speed');
});

test('turn, accel and lookFlip carry their suggestion as numbers in fix', () => {
  const ahead = { version: 1, duration: 14, track: { points: [[-6, -4], [0, -5], [6, -4], [7, 0], [6, 4], [0, 5], [-6, 4], [-7, 0]] }, height: { mode: 'aboveGround', value: 4 }, look: { mode: 'ahead', lead: 0.02, pitch: -30 } };
  const of = (r, name) => [...r.failures, ...r.warnings].filter(f => f.check === name);
  const r = check(ahead), turns = failed(r, 'turn');
  assert.ok(turns.length >= 1, 'the look direction swings round the corners with so short a lead');

  // turn: a duration and, with look.mode "ahead", a lead; the text carries the same numbers
  for (const t of turns) {
    assert.deepEqual(Object.keys(t.fix).sort(), ['duration', 'lead']);
    assert.ok(Number.isInteger(t.fix.duration) && t.fix.duration > 14, `duration ${t.fix.duration}`);
    assert.ok(t.fix.lead > 0.02 && t.fix.lead <= 0.08, `lead ${t.fix.lead} is not a modest raise of 0.02`);
    assert.ok(t.suggestion.includes(`raise look.lead (now 0.02) to about ${t.fix.lead} so`) && t.suggestion.includes(`lengthen the duration to about ${t.fix.duration} s (now 14)`), t.suggestion);
  }
  // either one, applied alone, clears the turn failures
  const lead = Math.max(...turns.map(t => t.fix.lead)), longer = Math.max(...turns.map(t => t.fix.duration));
  assert.deepEqual(failed(check({ ...ahead, look: { ...ahead.look, lead } }), 'turn'), []);
  assert.deepEqual(failed(check({ ...ahead, duration: longer }), 'turn'), []);

  // warnings carry a fix too (no suggestion text): the value that clears the warning
  const mild = r.warnings.filter(w => w.check === 'accel');
  assert.ok(mild.length >= 1, JSON.stringify(of(r, 'accel').map(f => f.message)));
  for (const w of mild) {
    assert.equal(w.suggestion, undefined);
    assert.equal(w.fix.cause, w.cause);
    assert.ok(Number.isInteger(w.fix.duration) && w.fix.duration > 14);
  }
  assert.deepEqual(of(check({ ...ahead, duration: Math.max(...mild.map(w => w.fix.duration)) }), 'accel'), []);

  // every turn and accel entry has a fix with a duration; accel mirrors its cause
  for (const f of [...of(r, 'turn'), ...of(r, 'accel')]) assert.ok(f.fix && f.fix.duration > r.duration && (f.check !== 'accel' || f.fix.cause === f.cause), JSON.stringify(f));

  // lead and heightSmooth are tried by compiling the flight again; a path without variant() still gets the duration
  const bare = compileFlight(ahead, scene);
  delete bare.variant;
  for (const t of failed(checkFlight(bare, scene), 'turn')) {
    assert.deepEqual(Object.keys(t.fix), ['duration']);
    assert.match(t.suggestion, /^raise look\.lead \(now 0\.02\) so the look direction/);
  }
  // a look that is not "ahead" has no lead to raise
  const subject = failed(check({ ...ORBIT, duration: 3 }), 'turn')[0];
  assert.deepEqual(Object.keys(subject.fix), ['duration']);

  // lookFlip: a lead so short that the target sits on the camera
  const near = { ...ahead, duration: 20, track: { points: [[6, 0], [-4, 2.5], [-6, 0], [-4, -2.5]] }, height: { mode: 'absolute', value: 5 }, look: { mode: 'ahead', lead: 0.004, pitch: -30 } };
  const flip = failed(check(near), 'lookFlip')[0];
  assert.ok(flip && flip.fix.lead > 0.004 && flip.fix.lead <= 0.016, JSON.stringify(flip));
  assert.ok(flip.suggestion.includes(`raise look.lead (now 0.004) to about ${flip.fix.lead} so`), flip.suggestion);
  assert.deepEqual(failed(check({ ...near, look: { ...near.look, lead: flip.fix.lead } }), 'lookFlip'), []);
});

test('look.pan: a steady pan is as calm as the track; a pan profile that swings is named as the cause', () => {
  // an orbit flown by strafing: the view is turned a quarter turn off the travel, toward the box
  const strafe = { version: 1, duration: 12, track: { circle: { center: [3, 0], radius: 6, clockwise: true } }, height: { mode: 'absolute', value: 5 }, look: { mode: 'ahead', lead: 0.02, pitch: -35, pan: 86.4 } };
  const calm = check(strafe), plain = check({ ...strafe, look: { ...strafe.look, pan: 0 } });
  assert.equal(calm.ok, true, formatReport(calm));
  assert.ok(Math.abs(calm.summary.maxTurnRate - plain.summary.maxTurnRate) < 0.01, 'a constant pan turns the view no faster than the travel does');
  const c = compileFlight(strafe, scene), q = c.pose(0.3);
  assert.ok(Math.hypot(q.t[0] - 3, q.t[2]) < Math.hypot(q.p[0] - 3, q.p[2]), 'the panned view is toward the middle of the orbit');
  assert.deepEqual(check({ ...strafe, look: { ...strafe.look, pan: [[0, 80], [0.5, 92]] } }).failures, [], 'a gentle pan profile passes too');

  // a pan profile that whips round on a track that is itself calm: the cure is in the profile, not the track
  const whip = { ...strafe, look: { ...strafe.look, pan: [[0, 86], [0.45, 86], [0.5, 20], [0.55, 86]] } };
  const turns = failed(check(whip), 'turn');
  assert.ok(turns.length >= 1);
  const worst = turns.reduce((a, b) => (b.worst > a.worst ? b : a));
  assert.ok(inRange({ uFrom: worst.sFrom, uTo: worst.sTo }, 0.5), `the worst turn is where the profile dips (${worst.sFrom}..${worst.sTo})`);
  for (const t of turns) {
    assert.match(t.suggestion, /^flatten look\.pan around s 0\.\d\d \(bring the profile's values closer together, or its keys further apart\), or lengthen the duration to about \d+ s \(now 12\)$/);
    assert.deepEqual(Object.keys(t.fix), ['duration']);
  }
  assert.deepEqual(failed(check({ ...whip, duration: Math.max(...turns.map(t => t.fix.duration)) }), 'turn'), []);

  // corners taken with a short lead and a steady pan: raising the lead still works, and the text says what it does to the view
  const ahead = { version: 1, duration: 14, track: { points: [[-6, -4], [0, -5], [6, -4], [7, 0], [6, 4], [0, 5], [-6, 4], [-7, 0]] }, height: { mode: 'aboveGround', value: 4 }, look: { mode: 'ahead', lead: 0.02, pitch: -30, pan: 60 } };
  const corner = failed(check(ahead), 'turn');
  assert.ok(corner.length >= 1);
  for (const t of corner) {
    assert.ok(t.fix.lead > 0.02 && t.fix.lead <= 0.08, JSON.stringify(t.fix));
    assert.ok(t.suggestion.startsWith(`raise look.lead (now 0.02) to about ${t.fix.lead} so the heading look.pan turns from cuts the corner (the view shifts with it), widen the bend near x `), t.suggestion);
  }
  assert.deepEqual(failed(check({ ...ahead, look: { ...ahead.look, lead: Math.max(...corner.map(t => t.fix.lead)) } }), 'turn'), []);
  // the same flight without the pan keeps the wording it always had
  for (const t of failed(check({ ...ahead, look: { mode: 'ahead', lead: 0.02, pitch: -30 } }), 'turn')) assert.match(t.suggestion, /^raise look\.lead \(now 0\.02\) to about 0\.\d+ so the look direction cuts the corner, widen the bend near x /);

  // lookFlip with a pan: the target is to one side, so it is kept "clear" of the camera, not "ahead" of it
  const tight = { ...ahead, duration: 20, track: { points: [[6, 0], [-4, 2.5], [-6, 0], [-4, -2.5]] }, height: { mode: 'absolute', value: 5 }, look: { mode: 'ahead', lead: 0.004, pitch: -30, pan: 45 } };
  const flip = failed(check(tight), 'lookFlip')[0];
  assert.ok(flip && flip.suggestion.includes(`raise look.lead (now 0.004) to about ${flip.fix.lead} so the target stays clear of the camera`), JSON.stringify(flip));
  assert.deepEqual(failed(check({ ...tight, look: { ...tight.look, lead: flip.fix.lead } }), 'lookFlip'), []);
});

test('limits scale with the scene, and flight.limits and the argument override them', () => {
  const base = check(ORBIT).limits;
  assert.equal(base.clearanceMin, 0.4); assert.equal(base.nearDist, 1.2); assert.equal(base.overheadHeight, 2); assert.equal(base.lookDistMin, 0.4);   // scale 20
  assert.equal(base.voidMax, 30); assert.equal(base.voidBandMax, 50); assert.equal(base.turnRateMax, 60); assert.equal(base.viewSamples, 120);
  // half the size, half the lengths; unitsPerMeter switches to metres
  const small = sceneFromBuffers({ ...syntheticMeta(), scale: 10 }, { occ: scene.occ, ground: scene.ground });
  assert.equal(resolveLimits(small, { duration: 12, frames: 360 }).limits.nearDist, 0.6);
  assert.equal(resolveLimits(small, { duration: 12, frames: 360 }).limits.clearanceMin, 0.25, 'never below one voxel');
  const metric = sceneFromBuffers({ ...syntheticMeta(), unitsPerMeter: 2 }, { occ: scene.occ, ground: scene.ground });
  const m = resolveLimits(metric, { duration: 12, frames: 360 }).limits;
  assert.equal(m.clearanceMin, 0.6); assert.equal(m.nearDist, 2); assert.equal(m.overheadHeight, 4);
  // overrides: flight.limits, then the argument
  const sky = { ...ORBIT, track: { circle: { center: [0, 0], radius: 7 } }, look: { mode: 'ahead', lead: 0.15, pitch: 10 } };
  assert.equal(check(sky).ok, false);
  const viaFlight = check({ ...sky, limits: { voidMax: 100, voidBandMax: 100 } });
  assert.equal(viaFlight.ok, true); assert.equal(viaFlight.limits.voidMax, 100);
  const viaArg = check({ ...sky, limits: { voidMax: 100, voidBandMax: 100 } }, { voidBandMax: 40, viewSamples: 48 });
  assert.equal(viaArg.ok, false); assert.equal(viaArg.limits.voidBandMax, 40); assert.equal(viaArg.limits.voidMax, 100); assert.equal(viaArg.samples.length, 48);
  assert.equal(check(ORBIT, { clearanceMin: 3 }).failures[0].check, 'collision');
  // a misspelt limit is reported, not silently ignored
  const typo = check({ ...ORBIT, limits: { voidmax: 10 } });
  assert.ok(typo.ok && typo.warnings.some(w => w.check === 'limits' && /unknown limit "voidmax"/.test(w.message)));
});

test('the SR-22 orbit passes on its pack', { skip: existsSync(path.join(root, 'out', 'scenes', 'sr-22', 'scene.json')) ? false : 'out/scenes/sr-22 is not packed on this machine' }, () => {
  const sr22 = loadScene(path.join(root, 'out', 'scenes', 'sr-22'), { points: false }), flight = loadFlight(example('sr22-orbit'));
  assert.equal(flight.emptyBackground, true);
  const r = checkFlight(compileFlight(flight, sr22), sr22);
  assert.equal(r.ok, true, JSON.stringify(r.failures, null, 1));
  assert.deepEqual(r.failures, []);
  assert.ok(r.summary.maxVoid > 30, 'about half the frame really is empty');
});

test('the example flights pass the check', () => {
  for (const name of ['synthetic-orbit', 'synthetic-under-deck', 'synthetic-rise']) {
    const r = check(loadFlight(example(name)));
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r.failures, null, 1)}`);
    assert.deepEqual(r.warnings, [], name);
  }
});

test('a full check of a 12 s path takes well under a few seconds', () => {
  const fresh = syntheticScene(), t0 = performance.now();                 // includes building the distance field
  checkFlight(compileFlight(ORBIT, fresh), fresh, { viewSamples: 360 });   // view rays on every frame
  const ms = performance.now() - t0;
  assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
});

test('flight check: exit codes and JSON', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flight-check-'));
  try {
    const sceneDir = path.join(dir, 'scene');
    writeScene(sceneDir);
    const run = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'flight.mjs'), 'check', ...args], { encoding: 'utf8' });

    const good = run(sceneDir, example('synthetic-orbit'), '--json');
    assert.equal(good.status, 0, good.stderr);
    const g = JSON.parse(good.stdout);
    assert.equal(g.ok, true); assert.equal(g.scene, 'synthetic'); assert.equal(g.flight, 'synthetic-orbit');
    for (const k of ['duration', 'frames', 'length', 'limits', 'summary', 'failures', 'warnings', 'samples']) assert.ok(k in g, `report.${k}`);
    assert.deepEqual(g.failures, []); assert.equal(g.frames, 360); assert.equal(g.samples.length, 120);

    const badFile = path.join(dir, 'through-box.flight.json');
    writeFileSync(badFile, JSON.stringify({ version: 1, name: 'through-box', duration: 12, track: { circle: { center: [0, 0], radius: 3 } }, height: { mode: 'absolute', value: 1.5 }, look: { mode: 'ahead', lead: 0.1, pitch: -30 } }));
    const bad = run(sceneDir, badFile, '--json', '--samples', '48');
    assert.equal(bad.status, 1, bad.stderr);
    const b = JSON.parse(bad.stdout);
    assert.equal(b.ok, false); assert.equal(b.samples.length, 48); assert.equal(b.limits.viewSamples, 48);
    const f = b.failures.find(x => x.check === 'collision');
    for (const k of ['uFrom', 'uTo', 'seconds', 'worst', 'message', 'suggestion']) assert.ok(k in f, `failure.${k}`);

    const text = run(sceneDir, badFile);
    assert.equal(text.status, 1);
    assert.match(text.stdout, /^FAIL {2}through-box in synthetic/);
    assert.match(text.stdout, /FAILURES\n +collision: camera passes through a solid/);
    assert.match(text.stdout, /-> move the track by x /);
    assert.match(run(sceneDir, example('synthetic-orbit')).stdout, /^OK {2}synthetic-orbit in synthetic[\s\S]*No failures or warnings\./);

    // an invalid flight file: exit 1, the problems on stderr, or as JSON with --json
    const invalid = path.join(dir, 'invalid.flight.json');
    writeFileSync(invalid, JSON.stringify({ version: 1, duration: 12, track: { points: [[0, 0], [1, 1]] }, height: { mode: 'absolute', value: 2 } }));
    const inv = run(sceneDir, invalid);
    assert.equal(inv.status, 1); assert.match(inv.stderr, /flight check: .*has 1 problem[\s\S]*track\.points: expected at least 3/);
    const invJson = run(sceneDir, invalid, '--json');
    assert.equal(invJson.status, 1);
    const ij = JSON.parse(invJson.stdout);
    assert.equal(ij.ok, false); assert.match(ij.errors[0], /^track\.points: expected at least 3/);

    assert.equal(run(sceneDir).status, 2);                                          // usage
    assert.equal(run(sceneDir, example('synthetic-orbit'), '--samples', 'lots').status, 2);
    const noScene = run(path.join(dir, 'nowhere'), example('synthetic-orbit'));
    assert.equal(noScene.status, 1); assert.match(noScene.stderr, /is not a scene pack/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** The synthetic scene as a pack directory: scene.json + occ.bin + ground.bin + points.bin (docs/contracts.md). */
function writeScene(dir) {
  const s = syntheticScene();
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'scene.json'), JSON.stringify(s.meta, null, 1));
  writeFileSync(path.join(dir, 'occ.bin'), Buffer.from(s.occ.buffer, s.occ.byteOffset, s.occ.byteLength));
  writeFileSync(path.join(dir, 'ground.bin'), Buffer.from(s.ground.buffer, s.ground.byteOffset, s.ground.byteLength));
  writeFileSync(path.join(dir, 'points.bin'), Buffer.from(s.points.buffer, s.points.byteOffset, s.points.byteLength));
}
