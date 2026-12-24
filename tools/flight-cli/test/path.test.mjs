import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syntheticScene, syntheticMeta } from './fixtures/synthetic.mjs';
import { sceneFromBuffers } from '../src/scene/scene.mjs';
import { validateFlight, compileFlight } from '../src/path/compile.mjs';
import { loadFlight } from '../src/path/load.mjs';
import { periodic, periodicSpline, loop } from '../src/path/spline.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scene = syntheticScene();
const near = (a, b, tol, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} not within ${tol} of ${b}`);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const under1 = (v, what) => assert.ok(v <= 1, `${what}: ${v}`);

// An uneven loop: two points close together, long gaps elsewhere.
const POINTS = [[-7, -7], [0, -8], [7, -7], [8, 0], [7, 7], [1, 7.6], [0.4, 7.5], [-7, 7], [-8, 0]];
const base = (over = {}) => ({
  version: 1, name: 'test', duration: 12, fps: 30,
  track: { points: POINTS, closed: true },
  height: { mode: 'aboveGround', value: 1.5 },
  look: { mode: 'ahead', lead: 0.1, pitch: -10 },
  ...over,
});
/** Speed (units/s) between consecutive samples of pose(u). */
const speeds = (c, n = 1200) => Array.from({ length: n }, (_, i) => dist(c.pose(i / n).p, c.pose((i + 1) / n).p) * n / c.duration);

test('spline: periodic passes through its keys and wraps; loop closes', () => {
  const f = periodic([0, 0.2, 0.7], [1, 5, -2]);
  near(f(0), 1, 1e-12); near(f(0.2), 5, 1e-12); near(f(0.7), -2, 1e-12); near(f(1.2), 5, 1e-12); near(f(-0.3), -2, 1e-12);
  const s = periodicSpline([0, 0.2, 0.7], [1, 5, -2]), h = 1e-6;
  near(s.d1(0.4), (s.at(0.4 + h) - s.at(0.4 - h)) / (2 * h), 1e-5, 'derivative');
  near(s.d1(0), (s.at(h) - s.at(-h)) / (2 * h), 1e-5, 'derivative across the wrap');
  const pose = loop([{ u: 0, p: [0, 0, 0], t: [1, 0, 0], fov: 60 }, { u: 0.5, p: [2, 1, 0], t: [3, 0, 0], fov: 70 }, { u: 0.8, p: [1, 0, 2], t: [1, 0, 0] }]);
  assert.deepEqual(pose(0), pose(1));
  near(pose(0.5).fov, 70, 1e-12);
});

test('pose(0) equals pose(1), and pose wraps for any u', () => {
  for (const flight of [base(), base({ speed: { slow: [{ from: 0.9, to: 0.2, factor: 0.5 }] } }), base({ track: { circle: { center: [0, 0], radius: 6 } }, look: { mode: 'subject', target: [3, 1, 0] } })]) {
    const c = compileFlight(flight, scene), a = c.pose(0), b = c.pose(1);
    assert.deepEqual(a, b);
    for (const k of [0, 1, 2]) { near(a.p[k], b.p[k], 1e-9); near(a.t[k], b.t[k], 1e-9); }
    for (const [u, v] of [[-0.25, 0.75], [3.4, 0.4], [-2, 0], [17.125, 0.125]]) {
      const x = c.pose(u), y = c.pose(v);
      assert.ok(dist(x.p, y.p) < 1e-9 && dist(x.t, y.t) < 1e-9 && Math.abs(x.fov - y.fov) < 1e-9, `pose(${u}) differs from pose(${v})`);
    }
    assert.ok(dist(c.pose(1 - 1e-9).p, a.p) < 1e-6, 'position is continuous into the seam');
  }
});

test('position and look are smooth across the seam (no velocity jump)', () => {
  const c = compileFlight(base({ speed: { slow: [{ from: 0.95, to: 0.1, factor: 0.6 }] }, height: { mode: 'absolute', profile: [[0.1, 2], [0.6, 4]] } }), scene);
  const h = 1e-4;
  for (const key of ['p', 't']) {
    const vel = (u0, u1) => c.pose(u1)[key].map((v, k) => (v - c.pose(u0)[key][k]) / h);
    const before = vel(-h, 0), after = vel(0, h), mid = vel(0.5, 0.5 + h), midNext = vel(0.5 + h, 0.5 + 2 * h);
    const jump = dist(before, after), usual = dist(mid, midNext);
    assert.ok(jump < Math.max(5 * usual, 1e-2 * Math.hypot(...after)), `${key}: velocity changes by ${jump} across the seam, ${usual} elsewhere`);
  }
});

test('speed along a constant-speed path varies under 1%, whatever the point spacing', () => {
  const c = compileFlight(base(), scene), v = speeds(c), lo = Math.min(...v), hi = Math.max(...v);
  assert.ok((hi - lo) / hi < 0.01, `speed varies ${(100 * (hi - lo) / hi).toFixed(3)}% (${lo}..${hi})`);
  near(hi, c.length / c.duration, 0.01 * hi, 'speed is length / duration');
  near(c.sAt(0.37), 0.37, 1e-12, 's == u without slow zones');
  // the track passes through every point it was given
  for (const p of POINTS) {
    let best = Infinity;
    for (let i = 0; i < 4000; i++) { const q = c.pose(i / 4000).p; best = Math.min(best, Math.hypot(q[0] - p[0], q[2] - p[1])); }
    assert.ok(best < 0.02, `track misses point ${p} by ${best}`);
  }
});

test('a circle track is a true circle', () => {
  const center = [3, -1], radius = 6;
  const c = compileFlight(base({ track: { circle: { center, radius, startDeg: 90, clockwise: true } }, look: { mode: 'subject', target: [3, 1, -1] } }), scene);
  for (let i = 0; i < 500; i++) { const p = c.pose(i / 500).p; near(Math.hypot(p[0] - center[0], p[2] - center[1]), radius, 1e-9, 'radius'); }
  near(c.length, 2 * Math.PI * radius, 1e-9, 'length');
  const p0 = c.pose(0).p, p1 = c.pose(0.25).p;
  near(p0[0], 3, 1e-9); near(p0[2], 5, 1e-9);            // startDeg 90 is +Z from the centre
  near(p1[0], -3, 1e-9); near(p1[2], -1, 1e-9);          // clockwise on a map with X right and Z down: +Z, then -X
  const ccw = compileFlight(base({ track: { circle: { center, radius, startDeg: 90 } } }), scene).pose(0.25).p;
  near(ccw[0], 9, 1e-9); near(ccw[2], -1, 1e-9);
  const v = speeds(c, 600);
  assert.ok((Math.max(...v) - Math.min(...v)) / Math.max(...v) < 1e-3, 'constant speed round the circle');
});

test('slow zones slow the right stretch and keep the total duration', () => {
  const zone = { from: 0.3, to: 0.5, factor: 0.5 };
  const c = compileFlight(base({ track: { circle: { center: [0, 0], radius: 6 } }, speed: { mode: 'constant', slow: [zone] } }), scene);
  const n = 2400, v = speeds(c, n), sOf = i => c.sAt((i + 0.5) / n);
  const inside = [], outside = [];
  for (let i = 0; i < n; i++) { const s = sOf(i); if (s > 0.36 && s < 0.44) inside.push(v[i]); else if (s < 0.29 || s > 0.51) outside.push(v[i]); }
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length, vin = mean(inside), vout = mean(outside);
  near(vin / vout, zone.factor, 0.005, 'speed ratio inside the zone');
  assert.ok(Math.max(...outside) - Math.min(...outside) < 1e-3 * vout, 'speed is constant outside the zone');
  assert.ok(vout > c.length / c.duration, 'the rest speeds up to keep the duration');
  near(c.sAt(0), 0, 1e-12); near(c.sAt(1 - 1e-9), 1, 1e-6, 'one loop takes exactly the duration');
  for (let i = 1; i <= 1000; i++) assert.ok(c.sAt(i / 1000 - 1e-9) > c.sAt((i - 1) / 1000), 's never goes backwards');
  const total = v.reduce((a, x) => a + x * c.duration / n, 0);
  near(total, c.length, 1e-3 * c.length, 'distance covered in one duration');
  // eased: no step in speed at the zone edges
  for (let i = 1; i < n; i++) assert.ok(Math.abs(v[i] - v[i - 1]) < 0.02 * vout, `speed steps at sample ${i}`);
  // a zone that wraps past the seam
  const w = compileFlight(base({ speed: { slow: [{ from: 0.9, to: 0.1, factor: 0.5 }] } }), scene), vw = speeds(w, 1200);
  assert.ok(vw[0] < 0.6 * vw[600], 'slow at the seam, fast on the far side');
});

test('aboveGround height tracks the ground, smoothed so the camera does not bob', () => {
  // A scene whose ground is a slope (y = 0.15 x) with 0.2 of cell-to-cell noise on top.
  const meta = syntheticMeta(), [nx, , nz] = meta.grid.dims, ground = new Float32Array(nx * nz);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; };
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) ground[k * nx + i] = 0.15 * (meta.grid.lo[0] + (i + 0.5) * meta.grid.vox) + 0.4 * rnd();
  const slope = sceneFromBuffers(meta, { occ: new Float32Array(nx * meta.grid.dims[1] * nz), ground });
  const flight = over => base({ track: { circle: { center: [0, 0], radius: 7 } }, height: { mode: 'aboveGround', value: 1.5, ...over } });
  const wobble = c => { let w = 0; for (let i = 0; i < 2000; i++) { const a = c.pose(i / 2000).p[1], b = c.pose((i + 1) / 2000).p[1], d = c.pose((i + 2) / 2000).p[1]; w = Math.max(w, Math.abs(a - 2 * b + d)); } return w; };
  const smooth = compileFlight(flight({}), slope), raw = compileFlight(flight({ smooth: 0 }), slope);
  for (let i = 0; i < 400; i++) {
    const p = smooth.pose(i / 400).p;
    near(p[1], 0.15 * p[0] + 1.5, 0.12, `height at x ${p[0].toFixed(2)}`);                 // follows the slope, not the noise
    const q = raw.pose(i / 400).p;
    near(q[1], slope.groundAt(q[0], q[2]) + 1.5, 0.05, 'smooth: 0 follows the raw map');
  }
  assert.ok(wobble(smooth) < 0.02 * wobble(raw), `smoothed path bobs ${wobble(smooth)} against ${wobble(raw)} raw`);
  // flat ground: exactly value above it; a profile overrides value
  near(compileFlight(base(), scene).pose(0.3).p[1], 1.5, 1e-6);
  const prof = compileFlight(base({ height: { mode: 'aboveGround', value: 9, profile: [[0, 1.2], [0.5, 2]] } }), scene);
  near(prof.pose(0).p[1], 1.2, 1e-6); near(prof.pose(0.5).p[1], 2, 1e-6);
  assert.ok(prof.pose(0.25).p[1] > 1.2 && prof.pose(0.25).p[1] < 2);
  // absolute is world Y and needs no scene
  near(compileFlight(base({ height: { mode: 'absolute', value: 4 } }), null).pose(0.7).p[1], 4, 1e-12);
  assert.throws(() => compileFlight(base(), null), /needs a scene/);
});

test('look modes and fov', () => {
  const pitchOf = q => Math.atan2(q.t[1] - q.p[1], Math.hypot(q.t[0] - q.p[0], q.t[2] - q.p[2])) * 180 / Math.PI;
  const ahead = compileFlight(base({ track: { circle: { center: [0, 0], radius: 6 } }, look: { mode: 'ahead', lead: 0.125, pitch: -12 } }), scene);
  for (const u of [0, 0.2, 0.61]) {
    const q = ahead.pose(u), lead = ahead.pose(u + 0.125).p;
    near(pitchOf(q), -12, 1e-9, 'pitch');
    near(Math.atan2(q.t[2] - q.p[2], q.t[0] - q.p[0]), Math.atan2(lead[2] - q.p[2], lead[0] - q.p[0]), 1e-9, 'heading is toward the track `lead` ahead');
  }
  const prof = compileFlight(base({ look: { mode: 'ahead', lead: 0.1, pitch: [[0, -5], [0.5, -25]] } }), scene);
  near(pitchOf(prof.pose(0)), -5, 1e-9); near(pitchOf(prof.pose(0.5)), -25, 1e-9);
  const subject = compileFlight(base({ look: { mode: 'subject', target: [3, 1.5, 0] } }), scene);
  assert.deepEqual(subject.pose(0.3).t, [3, 1.5, 0]);
  const keys = compileFlight(base({ look: { mode: 'keys', keys: [{ s: 0.5, target: [-4, 3, 0] }, { s: 0, target: [3, 1.5, 0] }] } }), scene);
  for (const k of [0, 1, 2]) { near(keys.pose(0).t[k], [3, 1.5, 0][k], 1e-9); near(keys.pose(0.5).t[k], [-4, 3, 0][k], 1e-9); }
  near(compileFlight(base(), scene).pose(0.4).fov, 60, 0, 'default fov');
  const zoom = compileFlight(base({ fov: [[0, 50], [0.5, 70]] }), scene);
  near(zoom.pose(0).fov, 50, 1e-9); near(zoom.pose(0.5).fov, 70, 1e-9); near(zoom.pose(1.5).fov, 70, 1e-9);
});

test('look.pan turns the view away from the direction of travel, to the right when positive', () => {
  const DEG = 180 / Math.PI, turns = a => a - 360 * Math.round(a / 360);
  const headingOf = q => Math.atan2(q.t[2] - q.p[2], q.t[0] - q.p[0]) * DEG, pitchOf = q => Math.atan2(q.t[1] - q.p[1], Math.hypot(q.t[0] - q.p[0], q.t[2] - q.p[2])) * DEG;
  const US = [0, 0.13, 0.5, 0.77, 0.999];
  const orbit = (look, clockwise = true) => compileFlight(base({ track: { circle: { center: [1, -2], radius: 6, clockwise } }, height: { mode: 'absolute', value: 3 }, look: { mode: 'ahead', ...look } }), scene);
  const toCentre = q => Math.atan2(-2 - q.p[2], 1 - q.p[0]) * DEG;

  // a number: the same view as without it, turned about the vertical. Pitch and the distance to the target stay.
  const plain = orbit({ lead: 0.05, pitch: -20 });
  for (const pan of [90, -90, 30, 181.5, -360, 360]) {
    const c = orbit({ lead: 0.05, pitch: -20, pan });
    assert.equal(c.flight.look.pan, pan);
    for (const u of US) {
      const a = plain.pose(u), b = c.pose(u);
      near(turns(headingOf(b) - headingOf(a) - pan), 0, 1e-9, `pan ${pan}: heading at u ${u}`);
      near(pitchOf(b), -20, 1e-9, 'pitch'); near(dist(b.p, b.t), dist(a.p, a.t), 1e-9, 'distance to the target');
      assert.deepEqual(b.p, a.p); assert.equal(b.fov, a.fov);
    }
    assert.deepEqual(c.pose(0), c.pose(1));
  }
  // + is clockwise on the top map (X right, Z down): flying toward +x and panned 90, the view is toward +z
  const east = compileFlight(base({ look: { mode: 'ahead', lead: 0.01, pitch: 0, pan: 90 } }), scene);
  let at = 0;                                              // where the track passes its point [0, -8], heading +x
  for (let i = 0; i < 2000; i++) if (dist(east.pose(i / 2000).p, [0, east.pose(i / 2000).p[1], -8]) < dist(east.pose(at).p, [0, east.pose(at).p[1], -8])) at = i / 2000;
  const mid = east.pose(at), next = east.pose(at + 1e-4), go = [next.p[0] - mid.p[0], next.p[2] - mid.p[2]], d = [mid.t[0] - mid.p[0], mid.t[2] - mid.p[2]];
  assert.ok(go[0] > 0 && Math.abs(go[1]) < 0.1 * go[0], `travelling toward +x: ${go}`);
  assert.ok(d[1] > 0 && Math.abs(d[0]) < 0.1 * d[1], `the view is toward +z: ${d}`);

  // going clockwise round a circle, +90 faces the centre: exactly so as the lead goes to nothing, because the heading
  // the pan is added to (toward the point `lead` ahead) already cuts the corner by 180 x lead degrees
  for (const lead of [0.002, 0.05, 0.125]) {
    for (const clockwise of [true, false]) {
      const side = clockwise ? 1 : -1, quarter = orbit({ lead, pitch: 0, pan: side * 90 }, clockwise), exact = orbit({ lead, pitch: 0, pan: side * (90 - 180 * lead) }, clockwise);
      for (const u of US) {
        near(turns(headingOf(quarter.pose(u)) - toCentre(quarter.pose(u))), side * 180 * lead, 1e-6, `lead ${lead}: +-90 is off the centre by 180 x lead`);
        near(turns(headingOf(exact.pose(u)) - toCentre(exact.pose(u))), 0, 1e-6, `lead ${lead}: 90 - 180 x lead faces the centre`);
      }
    }
  }
  under1(Math.abs(turns(headingOf(orbit({ lead: 0.002, pitch: 0, pan: 90 }).pose(0.3)) - toCentre(orbit({ lead: 0.002, pitch: 0, pan: 90 }).pose(0.3)))), 'a short lead: +90 clockwise faces the centre within a degree');

  // a profile: a periodic curve through its handles, like pitch
  const prof = orbit({ lead: 0.05, pitch: -20, pan: [[0, 0], [0.25, 90], [0.5, -40]] });
  assert.deepEqual(prof.flight.look.pan, [[0, 0], [0.25, 90], [0.5, -40]]);
  for (const [u, pan] of [[0, 0], [0.25, 90], [0.5, -40], [1.25, 90]]) near(turns(headingOf(prof.pose(u)) - headingOf(plain.pose(u)) - pan), 0, 1e-9, `profile at u ${u}`);
  const between = turns(headingOf(prof.pose(0.125)) - headingOf(plain.pose(0.125)));
  assert.ok(between > 20 && between < 80, `between two handles the pan is between them (${between})`);
  assert.deepEqual(prof.pose(0), prof.pose(1));
  // the view stays smooth through the handles and across the seam
  for (const u of [0, 0.25, 0.5]) { const h = 1e-4, a = headingOf(prof.pose(u - h)), b = headingOf(prof.pose(u)), c = headingOf(prof.pose(u + h)); near(turns(c - b), turns(b - a), 1e-3, `no corner in the view at u ${u}`); }
  // pan comes before pitch: straight down stays straight down whatever the pan
  near(pitchOf(orbit({ lead: 0.05, pitch: -89, pan: 135 }).pose(0.4)), -89, 1e-9);

  // the normalised flight: 0 when left out, nothing at all on the other look modes
  assert.equal(plain.flight.look.pan, 0);
  assert.equal(compileFlight(base({ look: undefined }), scene).flight.look.pan, 0);
  assert.deepEqual(Object.keys(compileFlight(base({ look: { mode: 'subject', target: [3, 1.5, 0] } }), scene).flight.look), ['mode', 'target']);
  // variant() keeps it
  assert.deepEqual(prof.variant({ duration: 30 }).pose(0.3), prof.pose(0.3));
});

test('a flight without look.pan compiles to the poses it always did', () => {
  // Pose lists recorded before look.pan existed (sha-256 of every p, t and fov in billionths, first 16 hex digits),
  // compiled against the synthetic scene. Adding pan must not move a flight that has none. Rounded, because Math.pow
  // differs in its last bit between Node versions.
  const digest = c => { const nums = []; for (const q of c.poses()) nums.push(...q.p, ...q.t, q.fov); return createHash('sha256').update(Buffer.from(new Float64Array(nums.map(v => Math.round(v * 1e9) + 0)).buffer)).digest('hex').slice(0, 16); };
  const example = name => JSON.parse(readFileSync(path.join(root, 'examples', `${name}.flight.json`), 'utf8'));
  const RECORDED = {
    'belle-view-falls': [390, '716ae96ee8a65ba4', [0.1, [2.335816377527962, -1.9584, 0.5173778689434434, 4, -0.25, -3.5, 72]]],
    'sr22-orbit': [360, '5fcc7457a386f022', [0.55, [-4.7160332384895565, 1.8963999999999999, -5.440499103341688, 0, 0.25, 0, 48]]],
    'synthetic-orbit': [360, '6b39ec3ba0186b14', [0.1, [7.854101966249685, 5, -3.526711513754839, 3, 1, 0, 55]]],
    'synthetic-rise': [480, 'eb645400a36dcc96', [0.55, [-6.613767767758839, 6.437083316577416, -2.2930494792206884, -3.779791608020958, 2.976262181155961, 0, 61.6224998994645]]],
    'synthetic-under-deck': [600, '739cb73516e713ed', [0.1, [-3.987934813870935, 1.1, -1.2388183740143937, -4.028378954885351, -0.6833551447353885, 1.6148598560073781, 60]]],   // the one that looks "ahead"
  };
  for (const [name, [frames, sha, [u, pose]]] of Object.entries(RECORDED)) {
    const flight = example(name), c = compileFlight(flight, scene), q = c.pose(u);
    assert.equal(JSON.stringify(flight).includes('"pan"'), false, `${name} has no pan`);
    assert.equal(c.frames, frames);
    [...q.p, ...q.t, q.fov].forEach((v, i) => near(v, pose[i], 1e-9, `${name}: pose at u ${u}, value ${i}`));
    assert.equal(digest(c), sha, `${name}: the pose list is not the one recorded before look.pan was added`);
  }
  // the same for "ahead" flights with a pitch profile, a slow zone, a circle track and the default look
  const VARIANTS = [
    [{}, '5ad837c70d00da3d'],
    [{ height: { mode: 'absolute', profile: [[0.1, 2], [0.6, 4]] }, look: { mode: 'ahead', lead: 0.07, pitch: [[0, -5], [0.5, -25]] }, speed: { slow: [{ from: 0.9, to: 0.2, factor: 0.5 }] } }, 'ac0e964a0297bbac'],
    [{ look: undefined, track: { circle: { center: [1, 2], radius: 5, clockwise: true } } }, '8fd10900e1aa84f4'],
  ];
  for (const [over, sha] of VARIANTS) assert.equal(digest(compileFlight(base(over), scene)), sha, `base(${JSON.stringify(over)})`);
  // and pan 0, as a number, is the flight without pan to the last bit
  for (const over of [{}, VARIANTS[1][0]]) {
    const flight = base(over), zero = { ...flight, look: { ...flight.look, pan: 0 } };
    assert.deepEqual(compileFlight(zero, scene).poses(), compileFlight(flight, scene).poses());
  }
  const under = example('synthetic-under-deck');
  assert.equal(digest(compileFlight({ ...under, look: { ...under.look, pan: 0 } }, scene)), RECORDED['synthetic-under-deck'][1]);
});

test('compiled shape follows the contract', () => {
  const c = compileFlight(base({ duration: 2.5, fps: 24, size: [1280, 720] }), scene);
  assert.equal(c.name, 'test'); assert.equal(c.duration, 2.5); assert.equal(c.fps, 24); assert.equal(c.frames, 60);
  assert.deepEqual(c.size, [1280, 720]); near(c.aspect, 1280 / 720, 1e-12);
  const poses = c.poses();
  assert.equal(poses.length, 60);
  assert.deepEqual(poses[0], c.pose(0)); assert.deepEqual(poses[30], c.pose(0.5));
  for (const q of poses) assert.ok(q.p.length === 3 && q.t.length === 3 && [...q.p, ...q.t, q.fov].every(Number.isFinite));
  assert.equal(c.flight.emptyBackground, false, 'emptyBackground defaults to false on the normalised flight');
  assert.equal(compileFlight(base({ emptyBackground: true }), scene).flight.emptyBackground, true);
  // variant(): the same flight compiled again with some top-level fields replaced; the original is untouched
  const longer = c.variant({ duration: c.duration * 2 });
  assert.equal(longer.duration, c.duration * 2);
  assert.equal(longer.frames, c.frames * 2);
  assert.deepEqual(longer.pose(0.3), c.pose(0.3), 'a longer duration is the same path');
  assert.equal(c.duration, 2.5);
  assert.throws(() => c.variant({ duration: -1 }), /duration/);
  const d = compileFlight({ version: 1, duration: 3, track: { points: POINTS }, height: { mode: 'absolute', value: 2 } }, scene);
  assert.equal(d.fps, 30); assert.deepEqual(d.size, [1600, 1000]); assert.equal(d.frames, 90); near(d.aspect, 1.6, 1e-12);
});

test('validation rejects bad files with messages that name the field, the value and what is allowed', () => {
  assert.deepEqual(validateFlight(base()), { ok: true, errors: [] });
  const bad = (over, pattern) => {
    const f = base(over);
    for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
    const r = validateFlight(f);
    assert.equal(r.ok, false, `expected ${JSON.stringify(over)} to be rejected`);
    assert.ok(r.errors.some(e => pattern.test(e)), `no error matching ${pattern} in:\n${r.errors.join('\n')}`);
  };
  bad({ version: 2 }, /^version: expected 1, got 2/);
  bad({ duration: -3 }, /^duration: .*> 0.*got -3/);
  bad({ duration: '12' }, /^duration: .*got "12"/);
  bad({ fps: 0 }, /^fps: .*>= 1.*got 0/);
  bad({ size: [1600] }, /^size: expected \[width, height\].*got \[1600\]/);
  bad({ fov: 400 }, /^fov: .*<= 150, got 400/);
  bad({ fov: [[0, 60], [0, 70]] }, /^fov\[1\]: s 0 is used twice/);
  bad({ fov: [[1.2, 60]] }, /^fov\[0\]: s must be >= 0 and < 1.*got 1.2/);
  bad({ track: undefined }, /^track: required/);
  bad({ track: { points: [[0, 0], [1, 1]] } }, /^track.points: expected at least 3 \[x, z\] points.*got 2/);
  bad({ track: { points: [[0, 0], [1, 'a'], [2, 2]] } }, /^track.points\[1\]: expected \[x, z\].*got \[1,"a"\]/);
  bad({ track: { points: [[0, 0, 1], [1, 1, 1], [2, 0, 1]] } }, /^track.points\[0\]: expected \[x, z\].*no height/);
  bad({ track: { points: [[0, 0], [4, 0], [4, 4], [0, 0]] } }, /track.points\[3\] and track.points\[0\] are the same point/);
  bad({ track: { points: POINTS, closed: false } }, /^track.closed: only closed tracks/);
  bad({ track: { points: POINTS, circle: { center: [0, 0], radius: 3 } } }, /^track: give exactly one of "points" or "circle", not both/);
  bad({ track: { circle: { center: [0, 0], radius: 0 } } }, /^track.circle.radius: .*> 0, got 0/);
  bad({ track: { circle: { centre: [0, 0], radius: 2 } } }, /^track.circle.centre: unknown field. Allowed here: center, radius, startDeg, clockwise/);
  bad({ height: undefined }, /^height: required/);
  bad({ height: { mode: 'agl', value: 1 } }, /^height.mode: expected "aboveGround" or "absolute", got "agl"/);
  bad({ height: { mode: 'absolute' } }, /^height: give "value"/);
  bad({ height: { mode: 'absolute', value: 2, smooth: 0.1 } }, /^height.smooth: only applies to mode "aboveGround"/);
  bad({ look: { mode: 'forward' } }, /^look.mode: expected "ahead", "subject" or "keys", got "forward"/);
  bad({ look: { mode: 'ahead', lead: 2 } }, /^look.lead: .*<= 0.5, got 2/);
  bad({ look: { mode: 'ahead', pitch: -120 } }, /^look.pitch: .*>= -89 and <= 89, got -120/);
  bad({ look: { mode: 'ahead', pan: 400 } }, /^look.pan: .*>= -360 and <= 360, got 400/);
  bad({ look: { mode: 'ahead', pan: 'right' } }, /^look.pan: .*got "right"/);
  bad({ look: { mode: 'ahead', pan: [[0, 10], [0.5, -361]] } }, /^look.pan\[1\] value: .*>= -360 and <= 360, got -361/);
  bad({ look: { mode: 'ahead', pan: [[0, 10], [0, 20]] } }, /^look.pan\[1\]: s 0 is used twice/);
  bad({ look: { mode: 'subject', target: [0, 1, 0], pan: 90 } }, /^look.pan: unknown field. Allowed here: mode, target/);
  bad({ look: { mode: 'subject', target: [0, 1] } }, /^look.target: expected \[x, y, z\], got \[0,1\]/);
  bad({ look: { mode: 'keys', keys: [{ s: 0, target: [0, 0, 0] }] } }, /^look.keys: expected at least 2 keys/);
  bad({ look: { mode: 'keys', keys: [{ s: 0, target: [0, 0, 0] }, { s: 1, target: [1, 0, 0] }] } }, /^look.keys\[1\].s: .*< 1, got 1/);
  bad({ speed: { mode: 'ease' } }, /^speed.mode: expected "constant"/);
  bad({ speed: { slow: [{ from: 0.2, to: 0.2, factor: 0.5 }] } }, /^speed.slow\[0\]: from and to are both 0.2/);
  bad({ speed: { slow: [{ from: 0.2, to: 0.4, factor: 0 }] } }, /^speed.slow\[0\].factor: .*>= 0.05.*got 0/);
  bad({ limits: { voidMax: 'high' } }, /^limits.voidMax: expected a number, got "high"/);
  bad({ emptyBackground: 'yes' }, /^emptyBackground: expected true or false .*got "yes"/);
  bad({ limits: { emptyBackground: true } }, /^limits.emptyBackground: this is a top-level field of the flight/);
  assert.equal(validateFlight(base({ emptyBackground: true })).ok, true);
  bad({ hight: 2 }, /^hight: unknown field. Allowed here: version, name, duration/);
  assert.equal(validateFlight(base({ _note: 'keys starting with _ are ignored' })).ok, true);
  assert.equal(validateFlight(null).ok, false); assert.equal(validateFlight([]).ok, false);
  // every problem is reported at once, and compileFlight refuses the file with the same list
  const many = { version: 3, duration: 0, track: { points: [] }, height: { mode: 'x' } }, r = validateFlight(many);
  assert.ok(r.errors.length >= 4, r.errors.join('\n'));
  assert.throws(() => compileFlight(many, scene), e => r.errors.every(m => e.message.includes(m)));
});

test('loadFlight reads examples and reports every problem in one error', () => {
  for (const f of ['synthetic-orbit', 'synthetic-under-deck', 'synthetic-rise', 'sr22-orbit']) assert.equal(loadFlight(path.join(root, 'examples', `${f}.flight.json`)).name, f);
  const dir = mkdtempSync(path.join(tmpdir(), 'flight-load-'));
  try {
    writeFileSync(path.join(dir, 'bad.flight.json'), JSON.stringify({ version: 1, duration: 'long', track: { points: [[0, 0]] }, height: { mode: 'absolute', value: 1 } }));
    writeFileSync(path.join(dir, 'broken.flight.json'), '{ "version": 1, ');
    assert.throws(() => loadFlight(path.join(dir, 'bad.flight.json')), e => /bad\.flight\.json has 2 problems/.test(e.message) && /duration:/.test(e.message) && /track\.points:/.test(e.message) && e.errors.length === 2);
    assert.throws(() => loadFlight(path.join(dir, 'broken.flight.json')), /is not valid JSON/);
    assert.throws(() => loadFlight(path.join(dir, 'missing.flight.json')), /cannot read flight file .*no such file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('flight compile prints and writes the pose list', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flight-compile-'));
  try {
    const sceneDir = path.join(dir, 'scene'), flightFile = path.join(root, 'examples', 'synthetic-orbit.flight.json');
    writeScene(sceneDir);
    const run = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'flight.mjs'), 'compile', ...args], { encoding: 'utf8' });
    const a = run(sceneDir, flightFile, '--json');
    assert.equal(a.status, 0, a.stderr);
    const out = JSON.parse(a.stdout);
    assert.equal(out.name, 'synthetic-orbit'); assert.equal(out.duration, 12); assert.equal(out.fps, 30); assert.equal(out.frames, 360);
    near(out.length, 2 * Math.PI * 6, 1e-5); assert.equal(out.poses.length, 360);
    assert.deepEqual(Object.keys(out.poses[0]), ['p', 't', 'fov']);
    near(out.poses[0].p[0], 9, 1e-6); near(out.poses[0].p[1], 5, 1e-6);
    const posesFile = path.join(dir, 'poses.json'), b = run(sceneDir, flightFile, '--out', posesFile);
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, /360 frames/);
    assert.deepEqual(JSON.parse(readFileSync(posesFile, 'utf8')), out);
    assert.match(run(sceneDir, flightFile).stdout, /position +look target/);
    assert.equal(run(sceneDir).status, 2);
    const c = run(sceneDir, path.join(dir, 'nope.flight.json'));
    assert.equal(c.status, 1); assert.match(c.stderr, /cannot read flight file/);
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
