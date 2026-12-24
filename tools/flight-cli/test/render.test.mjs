// Render-side tests that need no GPU scene and open no browser: the file server (Range), pose and argument parsing,
// frame selection, the seam verdict, bounds agreement, source resolution, and `record`'s resume logic against a fake session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { parseRange, startFileServer } from '../src/render/server.mjs';
import { frameLabel, frameName, parsePose, parseSize, planFromCompiled, planFromPoses, planHash, readJsonArg, seamVerdict, sheetFrames } from '../src/render/poses.mjs';
import { call, compareBounds, packMedians } from '../src/render/session.mjs';
import { resolveTarget, sogPath } from '../src/render/source.mjs';
import { commands } from '../src/render/cli.mjs';
import { bin } from '../src/encode/ffmpeg.mjs';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'flight-render-test-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const hasFfmpeg = (() => { try { bin('ffmpeg'); return true; } catch { return false; } })();
const POSE = { p: [1, 2, 3], t: [0, 0.25, 0], fov: 48 };
const orbit = n => Array.from({ length: n }, (_, i) => ({ p: [Math.sin(i / n * 2 * Math.PI) * 5, 2, Math.cos(i / n * 2 * Math.PI) * 5], t: [0, 0, 0], fov: 50 }));

async function quiet(fn) {      // run a command, capturing what it prints
  const log = console.log, err = console.error, out = [];
  console.log = (...a) => out.push(a.join(' ')); console.error = () => {};
  try { const code = await fn(); return { code, out: out.join('\n') }; } finally { console.log = log; console.error = err; }
}

// ---------- file server ----------
test('parseRange', () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { start: 0, end: 99 });       // longer suffix than the file: all of it
  assert.deepEqual(parseRange('bytes=50-5000', 100), { start: 50, end: 99 });   // end clamped
  assert.equal(parseRange('bytes=100-', 100), 'invalid');                       // starts past the end
  assert.equal(parseRange('bytes=9-2', 100), 'invalid');
  assert.equal(parseRange('bytes=-0', 100), 'invalid');
  assert.equal(parseRange('bytes=0-1,5-6', 100), null);                         // multi-range: ignored, whole file
  assert.equal(parseRange('lines=1-2', 100), null);
});

test('file server: page, viewer bundle, and the splat with Range', async () => {
  const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
  const file = path.join(tmp, "my scene's file.ply");
  writeFileSync(file, data);
  const fs = await startFileServer({ port: 0 });
  try {
    assert.equal(fs.contentUrl, null);
    const url = fs.origin + fs.setContent(file);
    assert.match(fs.origin, /^http:\/\/127\.0\.0\.1:\d+$/);

    let r = await fetch(url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.equal(r.headers.get('content-length'), '5000');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), data);

    r = await fetch(url, { headers: { range: 'bytes=100-199' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 100-199/5000');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), data.subarray(100, 200));

    r = await fetch(url, { headers: { range: 'bytes=4990-' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 4990-4999/5000');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), data.subarray(4990));

    r = await fetch(url, { headers: { range: 'bytes=-16' } });
    assert.equal(r.status, 206);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), data.subarray(4984));

    r = await fetch(url, { headers: { range: 'bytes=5000-' } });
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), 'bytes */5000');
    await r.arrayBuffer();

    r = await fetch(url, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), '5000');
    assert.equal((await r.arrayBuffer()).byteLength, 0);

    r = await fetch(fs.origin + '/');
    assert.equal(r.status, 200);
    assert.match(await r.text(), /window\.__flight/);

    r = await fetch(fs.origin + '/viewer/index.js', { headers: { range: 'bytes=0-63' } });
    assert.equal(r.status, 206);
    assert.match(r.headers.get('content-type'), /javascript/);
    await r.arrayBuffer();
    assert.equal((await fetch(fs.origin + '/viewer/index.css')).status, 200);

    // nothing else is reachable: other files, traversal, other methods
    for (const p of ['/content/other.ply', '/content/..%2F..%2Fpackage.json', '/viewer/..%2Fpackage.json', '/viewer/nope.js', '/package.json']) {
      assert.equal((await fetch(fs.origin + p)).status, 404, p);
    }
    assert.equal((await fetch(url, { method: 'POST', body: 'x' })).status, 405);
  } finally { await fs.close(); }
});

test('file server falls back to a free port when its port is taken', async () => {
  const a = await startFileServer({ port: 0 });
  const b = await startFileServer({ port: a.port });
  try {
    assert.notEqual(b.port, a.port);
    await assert.rejects(startFileServer({ port: a.port, fallback: false }), /EADDRINUSE/);
  } finally { await a.close(); await b.close(); }
});

// ---------- poses and arguments ----------
test('parsePose accepts a pose and explains a bad one', () => {
  assert.deepEqual(parsePose(POSE), POSE);
  assert.deepEqual(parsePose(JSON.stringify(POSE)), POSE);
  assert.notEqual(parsePose(POSE).p, POSE.p);                                    // a copy
  assert.throws(() => parsePose({ ...POSE, p: [1, 2] }), /pose\.p must be three finite numbers/);
  assert.throws(() => parsePose({ ...POSE, t: [0, NaN, 0] }), /pose\.t/);
  assert.throws(() => parsePose({ ...POSE, p: ['1', 2, 3] }), /pose\.p/);
  assert.throws(() => parsePose({ ...POSE, fov: 0 }), /fov must be horizontal degrees/);
  assert.throws(() => parsePose({ ...POSE, fov: 180 }), /fov/);
  assert.throws(() => parsePose({ p: [0, 0, 0], t: [0, 0, 0], fov: 60 }), /same point/);
  assert.throws(() => parsePose('{nope'), /not valid JSON/);
  assert.throws(() => parsePose([POSE]), /a pose is an object/);
});

test('parseSize', () => {
  assert.deepEqual(parseSize(undefined), [1600, 1000]);
  assert.deepEqual(parseSize('1920x1080'), [1920, 1080]);
  assert.deepEqual(parseSize('800,500'), [800, 500]);
  assert.deepEqual(parseSize([640, 360]), [640, 360]);
  assert.throws(() => parseSize('801x500'), /even/);
  assert.throws(() => parseSize('800'), /WxH/);
  assert.throws(() => parseSize('8x8'), /between 16 and 8192/);
});

test('readJsonArg reads inline JSON or a file', () => {
  assert.deepEqual(readJsonArg(' {"a":1}'), { a: 1 });
  const f = path.join(tmp, 'p.json');
  writeFileSync(f, '[1,2]');
  assert.deepEqual(readJsonArg(f), [1, 2]);
  assert.throws(() => readJsonArg(path.join(tmp, 'missing.json'), '--poses'), /--poses: no such file/);
  assert.throws(() => readJsonArg('{bad', 'pose'), /pose: not valid JSON/);
});

test('planFromPoses: array or { fps, poses }', () => {
  const poses = orbit(48);
  const a = planFromPoses(poses);
  assert.equal(a.frames, 48); assert.equal(a.fps, 30); assert.deepEqual(a.size, [1600, 1000]);
  assert.ok(Math.abs(a.duration - 1.6) < 1e-9);
  const b = planFromPoses({ fps: 24, size: [800, 500], name: 'orbit', poses });
  assert.equal(b.fps, 24); assert.equal(b.duration, 2); assert.equal(b.name, 'orbit'); assert.deepEqual(b.size, [800, 500]);
  assert.deepEqual(b.poseAt(0), poses[0]);
  assert.deepEqual(b.poseAt(48), poses[0]);                                      // wraps: it is a loop
  assert.deepEqual(b.pose(0.5), poses[24]);
  assert.deepEqual(b.pose(1), poses[0]);
  assert.throws(() => planFromPoses([]), /non-empty array/);
  assert.throws(() => planFromPoses([POSE, { p: [0, 0], t: [0, 0, 1], fov: 50 }]), /pose 1: pose\.p/);
  assert.throws(() => planFromPoses(poses, { fps: 0 }), /fps/);
});

test('planFromCompiled follows the compiler contract', () => {
  const compiled = { name: 'c', duration: 2, fps: 30, frames: 60, size: [800, 500], pose: u => ({ p: [Math.cos(u * 2 * Math.PI), 1, Math.sin(u * 2 * Math.PI)], t: [0, 0, 0], fov: 60 }) };
  const p = planFromCompiled(compiled);
  assert.equal(p.frames, 60); assert.equal(p.fps, 30); assert.equal(p.duration, 2); assert.deepEqual(p.size, [800, 500]); assert.equal(p.name, 'c');
  assert.deepEqual(p.poseAt(15), compiled.pose(0.25));
  assert.deepEqual(p.poseAt(60), compiled.pose(0));
  assert.deepEqual(planFromCompiled({ duration: 1, pose: compiled.pose }).size, [1600, 1000]);     // defaults: 30 fps, 1600x1000
  assert.equal(planFromCompiled({ duration: 1, pose: compiled.pose }).frames, 30);
  assert.throws(() => planFromCompiled({ ...compiled, pose: () => ({ p: [0, 0, 0], t: [0, 0, 0], fov: 60 }) }).poseAt(0), /same point/);
});

test('sheetFrames: evenly spaced real frames, then the seam frames', () => {
  const plan = planFromPoses({ fps: 30, poses: orbit(360) });
  const f = sheetFrames(plan, { n: 6 });
  assert.deepEqual(f.map(x => x.frame), [0, 60, 120, 180, 240, 300, 0, 1, 359]);
  assert.deepEqual(f.slice(6).map(x => x.seam), ['first', 'second', 'last']);
  assert.equal(f[1].time, 2); assert.ok(Math.abs(f[8].u - 359 / 360) < 1e-12);
  assert.deepEqual(sheetFrames(plan, { us: [0, 0.5, 1.25, -0.25], seam: false }).map(x => x.frame), [0, 180, 90, 270]);
  assert.deepEqual(sheetFrames(plan, { us: [0.5004], seam: false })[0].frame, 180);       // snapped to a frame that will be recorded
  assert.equal(sheetFrames(plan, { n: 0 }).length, 3);
  assert.throws(() => sheetFrames(plan, { us: [NaN] }), /u values must be numbers/);
  const label = frameLabel(f[8], plan.poseAt(359));
  assert.match(label, /^SEAM last  u=0\.997 t=11\.97s #359\np\[.*\] t\[0\.00,0\.00,0\.00\] fov50$/);
  assert.equal(label.split('\n').length, 2);                                     // contactSheet shows two lines
});

test('seamVerdict flags a seam that is clearly worse than its neighbours', () => {
  const good = seamVerdict(0.6070, [0.6069, 0.6069, 0.6068, 0.6072]);
  assert.equal(good.ok, true); assert.ok(Math.abs(good.ratio - 1) < 0.01);
  const bad = seamVerdict(0.35, [0.93, 0.94, 0.93, 0.95]);
  assert.equal(bad.ok, false); assert.ok(bad.ratio > 5); assert.match(bad.note, /jumps at the seam/);
  assert.equal(seamVerdict(1, [1, 1]).ok, true);                                 // a still camera
  assert.equal(seamVerdict(0.9, [1, 1]).ok, false);                              // still everywhere except the seam
  assert.equal(seamVerdict(0.985, [0.99, 0.991]).ok, true);                      // a little worse is not "clearly worse"
});

test('planHash changes with anything that changes the pixels', () => {
  const poses = orbit(12), a = planFromPoses(poses);
  const h = planHash(a, { ss: 1 });
  assert.equal(h, planHash(planFromPoses(orbit(12)), { ss: 1 }));
  assert.notEqual(h, planHash(a, { ss: 2 }));
  assert.notEqual(h, planHash(planFromPoses(poses, { size: [800, 500] }), { ss: 1 }));
  const moved = orbit(12); moved[7].p[1] += 0.001;
  assert.notEqual(h, planHash(planFromPoses(moved), { ss: 1 }));
  assert.equal(frameName(7), 'f-00007.png');
});

// ---------- bounds agreement ----------
test('compareBounds: percentiles and medians agree, a wrong flip does not', () => {
  const pack = [[-2.887, 2.888], [-0.53, 0.688], [-3.275, 3.291]], packMedian = [-0.137, -0.469, 0.413];
  const viewer = { bbox: { min: [-5.2, -2.6, -4.4], max: [4.3, 4.3, 4.2] }, robust: [[-3.165, 3.166], [-0.534, 0.602], [-3.396, 3.341]], median: [-0.003, -0.465, -0.023] };
  const ok = compareBounds(viewer, pack, packMedian);
  assert.equal(ok.boundsAgree, true); assert.equal(ok.method, 'percentiles and medians'); assert.equal(ok.axes.length, 3);
  // the same splat shown without the flip (x and y negated): the box is nearly symmetric, the height median is not
  const flipped = { bbox: { min: [-4.3, -4.3, -4.4], max: [5.2, 2.6, 4.2] }, robust: [[-3.166, 3.165], [-0.602, 0.534], [-3.396, 3.341]], median: [0.003, 0.465, -0.023] };
  const bad = compareBounds(flipped, pack, packMedian);
  assert.equal(bad.boundsAgree, false); assert.match(bad.note, /transform\.flip/);
  assert.ok(bad.axes[1].medianError > bad.axes[1].medianTolerance);
  // a different splat altogether
  assert.equal(compareBounds({ ...viewer, robust: [[-30, 30], [-5, 5], [-30, 30]] }, pack, packMedian).boundsAgree, false);
});

test('compareBounds without splat centres only checks containment', () => {
  const pack = [[-2, 2], [-1, 1], [-3, 3]];
  const inside = compareBounds({ bbox: { min: [-5, -2, -4], max: [4, 4, 4] }, robust: null }, pack);
  assert.equal(inside.boundsAgree, true); assert.equal(inside.method, 'containment'); assert.match(inside.note, /weak check/);
  assert.equal(compareBounds({ bbox: { min: [-1, -2, -4], max: [4, 4, 4] }, robust: null }, pack).boundsAgree, false);
  assert.equal(compareBounds({ bbox: null }, pack).boundsAgree, null);
});

test('packMedians reads points.bin', () => {
  const dir = path.join(tmp, 'pack'); mkdirSync(dir);
  const pts = [[1, 10, -5], [2, 20, -4], [3, 30, -3], [4, 40, -2], [5, 50, -1]], buf = Buffer.alloc(pts.length * 16);
  pts.forEach((p, i) => p.forEach((v, k) => buf.writeFloatLE(v, i * 16 + k * 4)));
  writeFileSync(path.join(dir, 'points.bin'), buf);
  assert.deepEqual(packMedians(dir, { files: { points: 'points.bin' } }), [3, 30, -3]);
  assert.equal(packMedians(path.join(tmp, 'nowhere'), {}), null);
});

// ---------- what the session loads ----------
test('resolveTarget: scene pack, bare splat, --source, and readable errors', () => {
  const ply = path.join(tmp, 'Some Scene.ply'); writeFileSync(ply, 'ply\n');
  const other = path.join(tmp, 'other.sog'); writeFileSync(other, 'x');
  const dir = path.join(tmp, 'scene'); mkdirSync(dir);
  writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({ name: 'some-scene', source: ply, transform: { flip: [-1, -1, 1] }, bounds: [[0, 1], [0, 1], [0, 1]] }));

  const s = resolveTarget(dir);
  assert.equal(s.sceneDir, dir); assert.equal(s.source, ply); assert.equal(s.name, 'some-scene'); assert.deepEqual(s.flip, [-1, -1, 1]);
  const bare = resolveTarget(ply);
  assert.equal(bare.sceneDir, null); assert.equal(bare.source, ply); assert.equal(bare.name, 'Some Scene'); assert.equal(bare.flip, null);
  assert.equal(resolveTarget(dir, { source: other }).source, other);              // --source overrides scene.json
  const url = resolveTarget('https://example.com/a/My%20Scene.compressed.ply?x=1');
  assert.equal(url.source, 'https://example.com/a/My%20Scene.compressed.ply?x=1'); assert.equal(url.name, 'My Scene');

  assert.throws(() => resolveTarget(undefined), /usage: flight session start/);
  assert.throws(() => resolveTarget(tmp), /not a scene pack/);
  assert.throws(() => resolveTarget(path.join(tmp, 'missing.ply')), /no such splat file/);
  const txt = path.join(tmp, 'notes.txt'); writeFileSync(txt, 'x');
  assert.throws(() => resolveTarget(txt), /not a splat file/);
  const gone = path.join(tmp, 'gone'); mkdirSync(gone);
  writeFileSync(path.join(gone, 'scene.json'), JSON.stringify({ name: 'gone', source: path.join(tmp, 'deleted.ply') }));
  assert.throws(() => resolveTarget(gone), /source splat is missing.*--source/);
  writeFileSync(path.join(gone, 'scene.json'), JSON.stringify({ name: 'gone', source: ply, transform: { flip: [1, 2, 1] } }));
  assert.throws(() => resolveTarget(gone), /transform\.flip/);

  assert.equal(sogPath(ply, dir), path.join(dir, 'render.sog'));                  // cached in the scene pack
  assert.match(sogPath(ply, null), /Some Scene-[0-9a-f]{12}\.sog$/);              // or in the cache directory
});

// ---------- commands ----------
test('commands reject bad input before touching a session', async () => {
  await assert.rejects(commands.shot([]), /usage: flight shot/);
  await assert.rejects(commands.shot(['{"p":[0,0,1],"t":[0,0,0],"fov":500}']), /fov/);
  await assert.rejects(commands.session(['dance']), /usage: flight session/);
  await assert.rejects(commands.session(['start', path.join(tmp, 'missing.ply'), '--port', '1']), /no such splat file|port/);
  await assert.rejects(commands.session(['start', 'x.ply', '--renderer', 'vulkan']), /--renderer must be webgl or webgpu/);
  await assert.rejects(commands.shots(['--port', '99999']), /--port/);
  await assert.rejects(commands.record(['--poses', '[]']), /non-empty array/);
});

test('a missing session gives a useful message', async () => {
  const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port; await new Promise(r => s.close(r));               // a port with nothing on it
  await assert.rejects(call('info', {}, { port }), /no render session on port \d+\. Start one: flight session start/);
  const r = await quiet(() => commands.session(['status', '--port', String(port), '--json']));
  assert.equal(r.code, 1); assert.equal(JSON.parse(r.out).running, false);
});

// A stand-in for the session: answers /status and /shot with a small flat image whose colour encodes the pose.
async function fakeSession() {
  const shots = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', c => { data += c; });
    req.on('end', async () => {
      const body = data ? JSON.parse(data) : {}, cmd = req.url.slice(1);
      if (cmd === 'status') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ready: true, reopens: 0, content: '/x/scene.ply', source: '/x/scene.ply', renderer: 'webgl2', sceneDir: null }));
      if (cmd !== 'shot') return res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"unknown"}');
      shots.push(body);
      const [width, height] = body.size, c = v => Math.round(128 + 20 * v) & 255;
      const img = sharp({ create: { width, height, channels: 3, background: { r: c(body.pose.p[0]), g: c(body.pose.p[1]), b: c(body.pose.p[2]) } } });
      const image = await (body.format === 'jpeg' ? img.jpeg() : img.png()).toBuffer();
      res.writeHead(200, { 'content-type': `image/${body.format}`, 'x-flight-meta': JSON.stringify({ ms: 1, reopens: 0, width, height }) }).end(image);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { port: String(server.address().port), shots, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

test('shots writes a labelled sheet and its tiles', async () => {
  const s = await fakeSession();
  try {
    const poses = path.join(tmp, 'loop.poses.json'), out = path.join(tmp, 'sheet', 'loop.jpg');
    writeFileSync(poses, JSON.stringify({ fps: 10, size: [64, 40], poses: orbit(20) }));
    const r = await quiet(() => commands.shots(['--poses', poses, '--n', '4', '--out', out, '--port', s.port, '--json']));
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out);
    assert.equal(j.sheet, out); assert.equal(j.name, 'loop.poses'); assert.equal(j.tiles.length, 7);
    assert.deepEqual(j.tiles.map(t => t.frame), [0, 5, 10, 15, 0, 1, 19]);
    for (const t of j.tiles) assert.ok(existsSync(t.file), t.file);
    assert.match(path.basename(j.tiles[6].file), /^06-f00019-seam-last\.jpg$/);
    assert.ok((await sharp(out).metadata()).width > 400);
    assert.ok(s.shots.every(q => q.format === 'jpeg' && q.size[0] === 64 && q.size[1] === 40));
    assert.deepEqual(s.shots[1].pose, orbit(20)[5]);
  } finally { await s.close(); }
});

test('record: every frame, resumable, guarded against mixing recordings, with a seam check', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const s = await fakeSession();
  try {
    const poses = path.join(tmp, 'rec.poses.json'), out = path.join(tmp, 'rec');
    writeFileSync(poses, JSON.stringify({ fps: 10, size: [64, 40], poses: orbit(12) }));
    const args = ['--poses', poses, '--out', out, '--name', 'clip', '--port', s.port, '--json'];

    let j = JSON.parse((await quiet(() => commands.record(args))).out);
    assert.equal(j.frames, 12); assert.equal(j.rendered, 12); assert.equal(j.skipped, 0);
    assert.equal(j.master, path.join(out, 'clip.master.mp4'));
    assert.deepEqual(readdirSync(path.join(out, 'frames')), Array.from({ length: 12 }, (_, i) => frameName(i)));     // no stray .part files
    assert.equal(j.video.width, 64); assert.equal(j.video.height, 40); assert.equal(j.video.fps, 10); assert.equal(j.video.frames, 12);
    assert.ok(Math.abs(j.video.duration - 1.2) < 0.01);
    assert.deepEqual(j.seam.frames, [11, 0]); assert.equal(j.seam.neighbours.length, 4); assert.equal(typeof j.seam.ok, 'boolean');
    assert.ok(j.seam.ssim > 0 && j.seam.ssim <= 1);

    // resume: only the missing frames are rendered again
    unlinkSync(path.join(out, 'frames', frameName(3))); unlinkSync(path.join(out, 'frames', frameName(9)));
    s.shots.length = 0;
    j = JSON.parse((await quiet(() => commands.record(args))).out);
    assert.equal(j.rendered, 2); assert.equal(j.skipped, 10);
    assert.deepEqual(s.shots.map(q => q.pose), [orbit(12)[3], orbit(12)[9]]);

    // a different path into the same directory is refused, unless --fresh
    const moved = orbit(12); moved[4].p[1] = 9;
    writeFileSync(poses, JSON.stringify({ fps: 10, size: [64, 40], poses: moved }));
    await assert.rejects(quiet(() => commands.record(args)), /different recording.*--fresh/);
    const before = statSync(path.join(out, 'frames', frameName(4))).mtimeMs;
    s.shots.length = 0;
    j = JSON.parse((await quiet(() => commands.record([...args, '--fresh']))).out);
    assert.equal(j.rendered, 12); assert.equal(s.shots.length, 12);
    assert.ok(statSync(path.join(out, 'frames', frameName(4))).mtimeMs >= before);
    assert.equal(JSON.parse(readFileSync(path.join(out, 'record.json'), 'utf8')).frames, 12);
    assert.equal(JSON.parse((await quiet(() => commands.record(args))).out).rendered, 0);       // and the new recording resumes cleanly
  } finally { await s.close(); }
});

test('a flight file needs the scene pack', async () => {
  const s = await fakeSession();
  try { await assert.rejects(commands.shots([path.join(tmp, 'x.flight.json'), '--port', s.port]), /needs its scene pack.*--scene/); }
  finally { await s.close(); }
});
