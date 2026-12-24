import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { syntheticScene, syntheticPoints } from './fixtures/synthetic.mjs';
import { splatPly, capture } from './fixtures/ply.mjs';
import { renderPoints, cameraBasis, SOLID_BYTE } from '../src/preview/points.mjs';
import { sceneFromBuffers } from '../src/scene/scene.mjs';
import { commands as pack } from '../src/pack/cli.mjs';
import { commands, headingDir } from '../src/preview/cli.mjs';

const tmp = mkdtempSync(path.join(tmpdir(), 'flight-preview-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const scene = syntheticScene(), W = 320, H = 200;
const pixel = (img, x, y) => [...img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];
const closeTo = (c, want, tol, what) => assert.ok(c.every((v, k) => Math.abs(v - want[k]) <= tol), `${what}: got ${c}, wanted about ${want}`);
const isBlack = c => c[0] + c[1] + c[2] === 0;
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

test('points.mjs has no imports, so the browser can load it', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/preview/points.mjs', import.meta.url)), 'utf8');
  assert.ok(!/^\s*import\s/m.test(src) && !/\bimport\(|\brequire\(|node:/.test(src));
});

test('looking at the box: its colour in the centre, sky left black', () => {
  const img = renderPoints(scene, { p: [9, 1.5, 0], t: [3, 1.5, 0], fov: 60 }, { width: W, height: H });
  assert.equal(img.width, W); assert.equal(img.height, H); assert.equal(img.rgba.length, W * H * 4);
  closeTo(pixel(img, W / 2, H / 2), [140, 63, 42], 3, 'the +X face of the box');          // [200, 90, 60] * 0.7
  assert.ok(isBlack(pixel(img, W / 2, 4)), 'nothing was captured above the horizon');
  const g = pixel(img, W / 2, H - 4);
  assert.ok(g[1] > g[0] && g[1] > g[2], `ground at the bottom of the frame is green, got ${g}`);
  assert.ok(img.emptyFraction > 0.1 && img.emptyFraction < 0.6, `empty ${img.emptyFraction}`);
  for (let q = 3; q < img.rgba.length; q += 4) if (img.rgba[q] !== 255) assert.fail('every pixel is opaque');
});

test('looking straight up from open ground: almost nothing', () => {
  const img = renderPoints(scene, { p: [0, 1, 8], t: [0, 10, 8], fov: 60 }, { width: W, height: H });
  assert.ok(img.emptyFraction > 0.95, `empty ${img.emptyFraction}`);
});

test('looking straight up from under the deck: the deck fills the frame', () => {
  const img = renderPoints(scene, { p: [-4, 1, 0], t: [-4, 10, 0], fov: 60 }, { width: W, height: H });
  assert.ok(img.emptyFraction < 0.05, `empty ${img.emptyFraction}`);
  closeTo(pixel(img, W / 2, H / 2), [90, 90, 96], 3, 'the underside of the deck');        // [150, 150, 160] * 0.6
});

test('fov is horizontal and the image is not mirrored', () => {
  // From the +Z side looking -Z, world +X is on the right. The box (x 2..4) at distance 10 spans 0.2..0.4 of the
  // half-width at fov 90, whatever the aspect.
  for (const [w, h] of [[400, 100], [200, 200]]) {
    const img = renderPoints(scene, { p: [0, 1.5, 11], t: [0, 1.5, 0], fov: 90 }, { width: w, height: h });
    const row = Math.round(h / 2), red = x => { const c = pixel(img, Math.round(x), row); return c[0] > c[1] + 50; };
    assert.ok(red(w / 2 + 0.3 * w / 2), 'box right of centre'); assert.ok(!red(w / 2 - 0.3 * w / 2), 'not on the left');
    assert.ok(!red(w / 2 + 0.12 * w / 2) && !red(w / 2 + 0.5 * w / 2), 'and only between 0.2 and 0.4 of the half-width');
  }
  const b = cameraBasis({ p: [0, 0, 5], t: [0, 0, 0] });
  assert.deepEqual(b.f, [0, 0, -1]); assert.deepEqual(b.r.map(v => v + 0), [1, 0, 0]); assert.deepEqual(b.u.map(v => v + 0), [0, 1, 0]);
});

test('nearer points are drawn larger, and a degenerate pose does not throw', () => {
  const one = (z) => { const points = new Uint8Array(16); new DataView(points.buffer).setFloat32(8, z, true); points.set([255, 255, 255, 255], 12); return sceneFromBuffers(scene.meta, { occ: scene.occ, ground: scene.ground, points }); };
  const lit = s => { const img = renderPoints(s, { p: [0, 0, 0], t: [0, 0, -1], fov: 60 }, { width: 200, height: 200, pointSize: 0.05 }); return Math.round((1 - img.emptyFraction) * 200 * 200); };
  const nearPx = lit(one(-2)), farPx = lit(one(-8));
  assert.ok(nearPx >= 9 * farPx && farPx >= 1, `near ${nearPx} px, far ${farPx} px`);
  const img = renderPoints(scene, { p: [0, 1, 0], t: [0, 1, 0], fov: 60 }, { width: 64, height: 40 });
  assert.ok(Number.isFinite(img.emptyFraction));
  assert.throws(() => renderPoints({ points: null, scale: 1 }, { p: [0, 0, 0], t: [0, 0, 1], fov: 60 }), /scene\.points/);
});

// A dark solid wall at z = -5 filling the view, and a sheet of faint white points (opacity 0.08) in front of the
// left half at z = -3, or behind it at z = -7.
function waterScene(sheetZ, stride = 1) {
  const list = [];
  for (let x = -6; x <= 6; x += 0.05) for (let y = -4; y <= 4; y += 0.05) list.push([x, y, -5, 40, 40, 40, 255]);
  for (let x = -3; x < 0; x += 0.04) for (let y = -2.5; y <= 2.5; y += 0.04) list.push([x, y, sheetZ, 255, 255, 255, 20]);
  const points = new Uint8Array(list.length * 16), P = new Float32Array(points.buffer);
  list.forEach((q, i) => { P.set(q.slice(0, 3), i * 4); points.set(q.slice(3), i * 16 + 12); });
  return sceneFromBuffers({ ...scene.meta, display: { opacityMin: 0.02, stride, points: list.length } }, { occ: scene.occ, ground: scene.ground, points });
}
const lum = c => (c[0] + c[1] + c[2]) / 3;

test('faint points are see-through: water in front of a wall brightens it, behind it does nothing', () => {
  assert.equal(SOLID_BYTE, 64);
  const pose = { p: [0, 0, 0], t: [0, 0, -1], fov: 60 }, o = { width: W, height: H };
  const front = renderPoints(waterScene(-3), pose, o), behind = renderPoints(waterScene(-7), pose, o), off = renderPoints(waterScene(-3), pose, { ...o, faint: false });
  const left = img => lum(pixel(img, W / 4, H / 2)), right = img => lum(pixel(img, 3 * W / 4, H / 2));
  near(right(front), 40, 1, 'the wall alone');
  assert.ok(left(front) > 70 && left(front) < 250, `the sheet lightens the wall without hiding it, got ${left(front)}`);
  near(left(behind), 40, 1, 'a faint point behind a solid one is hidden');
  near(left(off), 40, 1, 'faint: false leaves them out');
  assert.ok(front.emptyFraction < 0.01 && Math.abs(front.emptyFraction - off.emptyFraction) < 1e-9);
  // one kept point stands for `stride` faint splats, so a thinned sheet drawn with its stride is brighter
  const thick = renderPoints(waterScene(-3, 8), pose, o);
  assert.ok(left(thick) > left(front) + 40, `stride 8 is denser: ${left(thick)} against ${left(front)}`);
  near(right(thick), 40, 1);
});

test('faint points alone leave a pixel partly empty', () => {
  const points = new Uint8Array(400 * 16), P = new Float32Array(points.buffer);
  for (let i = 0; i < 400; i++) { P.set([(i % 20) * 0.02 - 0.2, Math.floor(i / 20) * 0.02 - 0.2, -2], i * 4); points.set([200, 220, 255, 30], i * 16 + 12); }
  const s = sceneFromBuffers(scene.meta, { occ: scene.occ, ground: scene.ground, points });
  const img = renderPoints(s, { p: [0, 0, 0], t: [0, 0, -1], fov: 20 }, { width: 320, height: 320, pointSize: 0.02 }), c = pixel(img, 160, 160);
  assert.ok(c[2] > 20 && c[2] < 255 && c[2] > c[0], `a bluish veil over black, got ${c}`);
  // the veil covers about a third of the frame, and a covered pixel is only partly filled: each counts as partly empty
  const solidOnly = renderPoints(sceneFromBuffers(scene.meta, { occ: scene.occ, ground: scene.ground, points: points.map((v, i) => (i % 16 === 15 ? 255 : v)) }), { p: [0, 0, 0], t: [0, 0, -1], fov: 20 }, { width: 320, height: 320, pointSize: 0.02 });
  assert.ok(img.emptyFraction < 0.99 && img.emptyFraction > solidOnly.emptyFraction + 0.05, `partly empty: ${img.emptyFraction} against ${solidOnly.emptyFraction} for the same points drawn solid`);
});

test('12 tiles of a 1.5 million point scene take well under 10 s', () => {
  const n = 1_500_000, points = new Uint8Array(n * 16), P = new Float32Array(points.buffer);
  let s = 12345; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < n; i++) { P[i * 4] = rnd() * 20 - 10; P[i * 4 + 1] = rnd() * rnd() * 3; P[i * 4 + 2] = rnd() * 20 - 10; points[i * 16 + 12] = 120; points[i * 16 + 13] = 160; points[i * 16 + 14] = 90; points[i * 16 + 15] = 255; }
  const big = sceneFromBuffers(scene.meta, { occ: scene.occ, ground: scene.ground, points }), t0 = performance.now();
  for (let i = 0; i < 12; i++) { const a = i / 12 * 2 * Math.PI; renderPoints(big, { p: [8 * Math.cos(a), 1.5, 8 * Math.sin(a)], t: [0, 1, 0], fov: 60 }, { width: 480, height: 300 }); }
  const ms = performance.now() - t0;
  assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
});

test('flight preview --poses writes a labelled contact sheet', async () => {
  const ply = path.join(tmp, 'synthetic.ply'), dir = path.join(tmp, 'scene'), poses = path.join(tmp, 'poses.json'), out = path.join(tmp, 'sheet.jpg');
  writeFileSync(ply, splatPly(syntheticPoints()));
  await capture(() => pack.pack([ply, '--out', dir, '--json']));
  writeFileSync(poses, JSON.stringify([
    { p: [9, 1.5, 0], t: [3, 1.5, 0], fov: 60 },
    { p: [0, 1, 8], t: [0, 10, 8], fov: 60 },
    { name: 'under deck', p: [-4, 1, 0], t: [-4, 10, 0] },
  ]));
  const { code, out: text } = await capture(() => commands.preview([dir, '--poses', poses, '--out', out, '--json']));
  assert.equal(code, 0);
  const res = JSON.parse(text);
  assert.equal(res.file, out); assert.equal(res.tiles.length, 3);
  assert.ok(res.tiles[0].emptyPct > 10 && res.tiles[0].emptyPct < 60);
  assert.ok(res.tiles[1].emptyPct > 95, 'straight up is empty');
  assert.ok(res.tiles[2].emptyPct < 5 && res.tiles[2].fov === 60, 'fov defaults to 60');
  const info = await sharp(out).metadata();
  assert.equal(info.format, 'jpeg');
  assert.ok(info.width > 900 && info.height > 600, `${info.width} x ${info.height}`);

  writeFileSync(poses, JSON.stringify([{ p: [0, 1], t: [0, 0, 0] }]));
  await assert.rejects(() => commands.preview([dir, '--poses', poses]), /pose 0 .* needs "p" and "t"/);
  await assert.rejects(() => commands.preview([dir]), /usage/);

  // with a flight file, when the path compiler is there
  let ok = true;
  try { await import('../src/path/load.mjs'); await import('../src/path/compile.mjs'); } catch { ok = false; }
  if (!ok) return;
  const flight = path.join(tmp, 'ring.flight.json');
  writeFileSync(flight, JSON.stringify({ version: 1, name: 'ring', duration: 8, size: [800, 400], track: { circle: { center: [0, 0], radius: 8.5 } }, height: { mode: 'aboveGround', value: 1.5 }, look: { mode: 'subject', target: [3, 1.5, 0] } }));
  const r = JSON.parse((await capture(() => commands.preview([dir, flight, '--us', '0,0.04,0.96', '--json']))).out);
  assert.deepEqual(r.tiles.map(t => t.u), [0, 0.04, 0.96]);
  assert.equal(r.flight, 'ring');
  assert.equal(r.file, path.join(dir, 'preview', 'ring.jpg'));
  assert.match(r.emptyPctMeans, /no point drawn.*Not the void % of `flight check`/);
  const tagged = JSON.parse((await capture(() => commands.preview([dir, flight, '--n', '2', '--tag', 'try 2', '--json']))).out);
  assert.equal(tagged.file, path.join(dir, 'preview', 'ring-try_2.jpg'), '--tag keeps successive sheets apart');
  assert.match((await capture(() => commands.preview([dir, flight, '--n', '2', '--tag', 'text']))).out, /no points \d+\.\d%/);
  const sheet = await sharp(r.file).metadata();
  assert.equal(sheet.width, 2 * 480 + 12, 'two tiles across');
  assert.equal(sheet.height, 30 + 2 * (240 + 34) + 12, 'tiles follow the flight aspect (2:1)');
  const n4 = JSON.parse((await capture(() => commands.preview([dir, flight, '--n', '4', '--json']))).out);
  assert.deepEqual(n4.tiles.map(t => t.u), [0, 0.25, 0.5, 0.75]);
  near(n4.tiles[1].t, 2);
});

test('flight look: a look-around from one point, labelled by heading', async () => {
  const dir = path.join(tmp, 'scene');                                   // packed by the test above
  [[0, [0, 0, -1]], [90, [1, 0, 0]], [180, [0, 0, 1]], [270, [-1, 0, 0]]].forEach(([h, d]) => headingDir(h).forEach((v, k) => near(v, d[k], 1e-12)));
  near(headingDir(45, -30)[1], -0.5, 1e-12); near(Math.hypot(...headingDir(45, -30)), 1, 1e-12);

  const res = JSON.parse((await capture(() => commands.look([dir, '--at', '9,0', '--json']))).out);
  assert.equal(res.tiles.length, 8);
  assert.deepEqual(res.tiles.map(t => t.heading), [0, 45, 90, 135, 180, 225, 270, 315]);
  near(res.at[1], 1, 0.05); assert.equal(res.yFrom, 'ground + 1'); assert.equal(res.solid, false);
  assert.equal(res.file, path.join(dir, 'preview', 'look-9_0.jpg'));
  const west = res.tiles[6], east = res.tiles[2];
  assert.deepEqual(west.dir, [-1, 0, 0]);
  west.target.forEach((v, k) => near(v, res.at[k] + [-5, 0, 0][k], 1e-3));       // the look target is a quarter of the scene scale away
  assert.ok(west.emptyPct < east.emptyPct - 10, `toward the box (-X) the frame is fuller than away from it: ${west.emptyPct} against ${east.emptyPct}`);
  const info = await sharp(res.file).metadata();
  assert.equal(info.format, 'jpeg'); assert.equal(info.width, 3 * 480 + 16, 'eight tiles, three across');

  const r2 = JSON.parse((await capture(() => commands.look([dir, '--at=-4,0', '--y', '1.5', '--n', '4', '--pitch', '-30', '--fov', '90', '--tag', 'a', '--json']))).out);
  assert.deepEqual(r2.tiles.map(t => t.heading), [0, 90, 180, 270]);
  assert.equal(r2.at[1], 1.5); assert.equal(r2.yFrom, 'given'); assert.equal(r2.tiles[0].fov, 90); near(r2.tiles[1].dir[1], -0.5, 1e-4);
  assert.equal(path.basename(r2.file), 'look--4_0-a.jpg');
  const text = (await capture(() => commands.look([dir, '--at', '9,0', '--n', '2', '--out', path.join(tmp, 'l.jpg')]))).out;
  assert.match(text, /heading\s+180°\s+dir \[0\.00,0\.00,1\.00\]/); assert.match(text, /heading 0° = -Z/);
  await assert.rejects(() => commands.look([dir]), /usage: flight look/);
  await assert.rejects(() => commands.look([dir, '--at', '0,0', '--n', '0']), /--n/);
  await assert.rejects(() => commands.look([dir, '--at', '0,0', '--pitch', '120']), /--pitch/);
});
