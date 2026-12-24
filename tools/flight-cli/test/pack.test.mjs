import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { syntheticPoints, syntheticScene, syntheticMeta, BOX, DECK } from './fixtures/synthetic.mjs';
import { splatPly, capture } from './fixtures/ply.mjs';
import { parsePlyHeader, openPly } from '../src/pack/ply.mjs';
import { buildPack, readSplats, depositOccupancy, tidy, chooseGrid, chooseOccThreshold, slug, MAX_VOXELS, FOOTPRINT_CAP, OCC_FLOOR, DISPLAY_OPACITY_MIN } from '../src/pack/build.mjs';
import { buildGround } from '../src/pack/ground.mjs';
import { drawMaps, gridStep } from '../src/pack/maps.mjs';
import { coarseGrid, sceneSummary } from '../src/pack/summary.mjs';
import { loadScene } from '../src/pack/load.mjs';
import { sceneFromBuffers } from '../src/scene/scene.mjs';
import { commands } from '../src/pack/cli.mjs';

const tmp = mkdtempSync(path.join(tmpdir(), 'flight-pack-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const near = (a, b, tol, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} not within ${tol} of ${b}`);
const write = (name, buf) => { const f = path.join(tmp, name); writeFileSync(f, buf); return f; };

// The synthetic scene as a splat file, plus what the filters must set aside: faint splats (kept for display only),
// very faint ones and huge ones (dropped).
const pts = syntheticPoints();
const noise = [
  ...Array.from({ length: 500 }, (_, i) => ({ p: [-9 + (i % 25) * 0.7, 6 + Math.floor(i / 25) * 0.1, -8 + (i % 7)], rgb: [255, 0, 255], a: 0.1 })),   // too faint to be structure: display only
  ...Array.from({ length: 40 }, (_, i) => ({ p: [i * 0.2, 7, 0], rgb: [0, 255, 255], a: 0.01 })),                                                   // too faint to draw
  { p: [0, 6, 0], rgb: [0, 255, 255], a: 0.1, s: 6 },                                                                                             // faint and too large
  { p: [0, 5, 0], rgb: [255, 0, 255], a: 0.9, s: 6 },                                                                                             // too large
];
const plyFile = write('Synthetic Scene.ply', splatPly([...pts, ...noise]));
const sceneDir = path.join(tmp, 'scene');

test('ply header: offsets follow each property type', () => {
  const h = parsePlyHeader(splatPly(pts.slice(0, 3), { layout: 'mixed' }));
  const v = h.elements[0], off = Object.fromEntries(v.props.map(p => [p.name, p.offset]));
  assert.equal(h.format, 'binary_little_endian');
  assert.equal(v.count, 3);
  assert.deepEqual([off.tag, off.x, off.y, off.z, off.pad, off.f_dc_0, off.flag, off.opacity], [0, 1, 9, 13, 17, 19, 31, 32]);
  assert.equal(v.stride, 48);
});

test('ply reader: a mixed-type file gives the same pack as the all-float one', () => {
  const sample = pts.filter((_, i) => i % 3 === 0);
  const a = buildPack(write('a.ply', splatPly(sample)), { name: 'a' }), b = buildPack(write('b.ply', splatPly(sample, { layout: 'mixed' })), { name: 'b' });
  assert.equal(a.meta.kept, sample.length);
  assert.equal(b.meta.kept, sample.length);
  assert.deepEqual(a.meta.bounds, b.meta.bounds);
  assert.deepEqual(Buffer.from(a.points), Buffer.from(b.points));
});

test('ply reader: clear errors for files it cannot use', () => {
  const few = pts.slice(0, 50);
  assert.throws(() => openPly(write('ascii.ply', splatPly(few, { format: 'ascii' }))), /ASCII/);
  assert.throws(() => openPly(write('big.ply', splatPly(few, { format: 'binary_big_endian' }))), /big-endian/);
  assert.throws(() => openPly(write('not.ply', Buffer.from('hello world'))), /not a \.ply/);
  assert.throws(() => openPly(write('cut.ply', splatPly(few).subarray(0, 700))), /truncated/);
  assert.throws(() => buildPack(write('noop.ply', splatPly(few, { omit: ['opacity', 'scale_1'] }))), /missing opacity, scale_1/);
  assert.throws(() => openPly(write('list.ply', splatPly(few, { extraHeader: 'element face 0\nproperty list uchar int vertex_indices' }))), /list property/);
});

test('tidy numbers, voxel size and the voxel cap', () => {
  assert.equal(tidy(0.132), 0.125);
  assert.equal(tidy(0.19), 0.2);
  assert.equal(tidy(0.0657), 0.05);
  assert.equal(slug('/a/b/Belle View bridge.ply'), 'belle-view-bridge');
  const g = chooseGrid([[-8.27, 4.94], [-3.58, 0.61], [-7.28, 5.22]], 13.2);
  assert.equal(g.vox, 0.125);
  assert.ok(g.lo.every((l, k) => l <= [-8.27, -3.58, -7.28][k] - 3.2 && Math.abs(l / 0.125 - Math.round(l / 0.125)) < 1e-9), 'grid starts a margin below the bounds, on a voxel edge');
  const tall = chooseGrid([[0, 100], [0, 2000], [0, 100]], 100);
  assert.ok(tall.vox > 1 && tall.dims[0] * tall.dims[1] * tall.dims[2] <= MAX_VOXELS, `capped grid ${tall.dims} at ${tall.vox}`);
});

test('occupancy is the opacity of every splat whose 1-sigma box overlaps the voxel', () => {
  // Three splats on a 0.1 grid, laid out as readSplats returns them: xyz + rgb,opacity per 16 bytes, half-sizes apart.
  const grid = { lo: [0, 0, 0], vox: 0.1, dims: [20, 20, 20] }, [nx, ny] = grid.dims;
  const splats = [
    { p: [1.05, 1.05, 1.05], a: 204, half: [0.12, 0.01, 0.01] },     // reaches two voxels along x on each side
    { p: [0.55, 0.55, 0.55], a: 255, half: [5, 5, 5] },              // huge: capped
    { p: [1.25, 1.05, 1.05], a: 102, half: [0.01, 0.01, 0.01] },     // small: its own voxel only
    { p: [2.5, 1, 1], a: 255, half: [1, 1, 1] },                     // centre outside the grid: ignored
  ];
  const pts = Buffer.alloc(splats.length * 16), P = new Float32Array(pts.buffer, pts.byteOffset, splats.length * 4), half = new Float32Array(splats.length * 3);
  splats.forEach((s, i) => { P.set(s.p, i * 4); pts[i * 16 + 15] = s.a; half.set(s.half, i * 3); });
  const { occ, ysum, inGrid } = depositOccupancy(P, pts, half, splats.length, grid), at = (i, j, k) => occ[(k * ny + j) * nx + i];
  assert.equal(inGrid, 3);
  // along x through the first splat: 0.93..1.17 covers voxels 9, 10, 11; the small splat adds 0.4 to voxel 12
  [0, 0.8, 0.8, 0.8, 0.4, 0].forEach((v, q) => near(at(8 + q, 10, 10), v, 1e-6, `voxel x ${8 + q}`));
  near(at(10, 11, 10), 0, 1e-6, 'a thin splat does not spread across its thin axes');
  near(ysum[(10 * ny + 10) * nx + 10] / at(10, 10, 10), 1.05, 1e-6, 'ysum / occ is the centre height of the splats that reach a voxel');
  // the huge splat fills exactly FOOTPRINT_CAP voxels either side of its own, and no more
  const w = 2 * FOOTPRINT_CAP + 1; let capped = 0;
  for (let k = 0; k < 20; k++) for (let j = 0; j < 20; j++) for (let i = 0; i < 20; i++) if (at(i, j, k) >= 1) capped++;
  assert.equal(FOOTPRINT_CAP, 3);
  assert.equal(capped, w * w * w, 'one huge splat reaches a capped block');
  near(at(5 + FOOTPRINT_CAP, 5, 5), 1, 1e-6); near(at(5 + FOOTPRINT_CAP + 1, 5, 5), 0, 1e-6);
});

test('a splat\'s reach follows its rotation', () => {
  const quarter = [Math.SQRT1_2, 0, 0, Math.SQRT1_2], eighth = [Math.cos(Math.PI / 8), 0, 0, Math.sin(Math.PI / 8)];      // 90 and 45 degrees about z
  const some = [
    { p: [0, 0, 0], rgb: [9, 9, 9], scales: [0.5, 0.05, 0.01] },
    { p: [1, 0, 0], rgb: [9, 9, 9], scales: [0.5, 0.05, 0.01], rot: quarter },
    { p: [2, 0, 0], rgb: [9, 9, 9], scales: [0.5, 0.05, 0.01], rot: eighth.map(v => v * 3) },                               // not normalised in the file
  ];
  const r = readSplats(write('rot.ply', splatPly(some, { layout: 'rot' }))), h = i => [...r.half.subarray(i * 3, i * 3 + 3)];
  assert.equal(r.n, 3);
  [0.5, 0.05, 0.01].forEach((v, k) => near(h(0)[k], v, 1e-6, 'no rotation'));
  [0.05, 0.5, 0.01].forEach((v, k) => near(h(1)[k], v, 1e-6, 'a quarter turn about z swaps x and y'));
  const d = Math.hypot(0.5, 0.05) * Math.SQRT1_2;
  [d, d, 0.01].forEach((v, k) => near(h(2)[k], v, 1e-6, 'an eighth turn: the box of the tilted ellipsoid'));
  // without rot_0..rot_3 the axes are taken as the world axes
  const plain = readSplats(write('norot.ply', splatPly(some)));
  [0.5, 0.05, 0.01].forEach((v, k) => near(plain.half[3 + k], v, 1e-6, 'no rotation in the file'));
});

test('a smooth wall made of a few large splats is solid between their centres', () => {
  // A wall at z = -6 of flat splats 0.6 apart (three voxels), each reaching 0.6 along the wall and 0.02 through it.
  const wall = [];
  for (let x = 4; x <= 8.01; x += 0.6) for (let y = 0.3; y <= 2.41; y += 0.6) wall.push({ p: [x, y, -6.03], rgb: [40, 40, 200], a: 0.9, scales: [0.6, 0.6, 0.02] });
  const { meta, occ, ground } = buildPack(write('wall.ply', splatPly([...pts, ...wall], { layout: 'rot' })), { name: 'wall' });
  const scene = sceneFromBuffers(meta, { occ, ground });
  let solid = 0, total = 0;
  for (let x = 4.1; x < 8; x += 0.2) for (let y = 0.5; y < 2.3; y += 0.2) { total++; if (scene.solidAt(x, y, -6.03)) solid++; }
  assert.equal(solid, total, `every voxel of the wall is solid (${solid} of ${total}), though only ${wall.length} splat centres lie in it`);
  assert.ok(wall.length < total / 4);
  assert.equal(scene.solidAt(6, 1.3, -6.5), false, 'the air in front of the wall stays free');
  assert.equal(scene.solidAt(6, 1.3, -5.6), false, 'and behind it');
  near(scene.raycast([6, 1.3, -3], [0, 0, -1]), 3, 0.25, 'a ray stops at the wall');
});

test('occupancy threshold adapts to density and voxel size', () => {
  assert.equal(OCC_FLOOR, 1.5);
  // A scene whose surfaces hold 40 per voxel, plus stray voxels of 0.3 to 3 that make up under 0.5% of the opacity.
  const occ = new Float32Array(20000);
  for (let i = 0; i < 4000; i++) occ[i] = 40;
  for (let i = 4000; i < 4200; i++) occ[i] = 0.3 + 2.7 * (i - 4000) / 200;      // 330 of 160330 in total: 0.2%
  const t = chooseOccThreshold(occ);
  assert.equal(t.value, 4, 'the strays are under 0.5% of the opacity, so the cap applies: a tenth of a typical voxel');
  assert.ok(t.value > 3 && t.value < 40, 'strays are not solid, surfaces are');
  // With more stray opacity (2% of the total) the 0.5% level falls among the strays and sets the threshold.
  const messy = occ.slice(); for (let i = 4200; i < 6200; i++) messy[i] = 0.3 + 2.7 * (i - 4200) / 2000;
  const tm = chooseOccThreshold(messy);
  assert.ok(tm.stray > 1 && tm.stray < 2, `the stray level falls among the strays, got ${tm.stray}`);
  assert.equal(tm.value, Math.max(OCC_FLOOR, Math.floor(tm.stray * 100) / 100), 'and sets the threshold unless the floor is higher');
  // A dense capture: every level ten times higher, so the stray level clears the floor.
  const dense = Float32Array.from(messy, v => v * 10), td = chooseOccThreshold(dense);
  near(td.value, tm.stray * 10, 0.011, 'threshold at the stray level');
  assert.ok(td.value > OCC_FLOOR);
  // The same scene on voxels twice as fine: a quarter of the opacity per surface voxel.
  const fine = Float32Array.from(occ, v => v / 4);
  assert.equal(chooseOccThreshold(fine).value, OCC_FLOOR, 'never below the floor: more than one splat can add');
  // A uniform scene (every voxel alike) must stay solid.
  const flat = new Float32Array(1000).fill(6);
  assert.ok(chooseOccThreshold(flat).value <= 6);
  assert.equal(chooseOccThreshold(new Float32Array(10)).value, OCC_FLOOR);
});

test('flight pack writes a scene that matches the known shapes', async () => {
  const { code, out } = await capture(() => commands.pack([plyFile, '--out', sceneDir, '--json']));
  assert.equal(code, 0);
  const res = JSON.parse(out), meta = JSON.parse(readFileSync(path.join(sceneDir, 'scene.json'), 'utf8'));
  assert.equal(res.dir, sceneDir);

  // scene.json, as in docs/contracts.md
  assert.equal(meta.version, 1);
  assert.equal(meta.name, 'synthetic-scene');
  assert.equal(meta.source, plyFile);
  assert.equal(meta.splats, pts.length + noise.length);
  assert.equal(meta.kept, pts.length, 'faint and oversized splats are not structure');
  assert.deepEqual(meta.display, { opacityMin: DISPLAY_OPACITY_MIN, stride: 1, points: pts.length + 500 }, 'the 500 faint splats are kept for display; the very faint and the huge are not');
  assert.deepEqual(meta.transform.flip, [-1, -1, 1]);
  assert.deepEqual(meta.files, { points: 'points.bin', occ: 'occ.bin', ground: 'ground.bin' });
  assert.deepEqual(meta.landmarks, []);
  assert.equal(meta.unitsPerMeter, null);
  [[-10, 10], [-0.02, 3.23], [-10, 10]].forEach((b, k) => { near(meta.bounds[k][0], b[0], 0.15, `bounds ${k} lo`); near(meta.bounds[k][1], b[1], 0.15, `bounds ${k} hi`); });
  near(meta.scale, 20, 0.3, 'scale');
  assert.equal(meta.grid.vox, 0.2);
  assert.deepEqual(meta.ground, { lo: [meta.grid.lo[0], meta.grid.lo[2]], cell: 0.2, dims: [meta.grid.dims[0], meta.grid.dims[2]] });
  assert.ok(meta.occThreshold >= OCC_FLOOR);

  // buffers
  const [nx, ny, nz] = meta.grid.dims;
  assert.equal(statSync(path.join(sceneDir, 'points.bin')).size, meta.display.points * 16);
  assert.equal(statSync(path.join(sceneDir, 'occ.bin')).size, nx * ny * nz * 4);
  assert.equal(statSync(path.join(sceneDir, 'ground.bin')).size, nx * nz * 4);

  const scene = loadScene(sceneDir);
  // points are in flight world (the .ply was written flipped) and keep their colour
  const P = new Float32Array(scene.points.buffer, scene.points.byteOffset, scene.points.length / 4);
  let m = 0, sx = 0, sy = 0, sz = 0;
  for (let i = 0; i < meta.kept; i++) if (scene.points[i * 16 + 12] === 200 && scene.points[i * 16 + 13] === 90 && scene.points[i * 16 + 14] === 60) { m++; sx += P[i * 4]; sy += P[i * 4 + 1]; sz += P[i * 4 + 2]; }
  assert.ok(m > 500, 'the box top keeps its colour');
  near(sx / m, 3, 0.05, 'box top x'); near(sy / m, 2.98, 0.01, 'box top y'); near(sz / m, 0, 0.05, 'box top z');

  // the structural points come first (opacity byte 64 and up), then the faint ones with their own opacity
  let order = true, magenta = 0;
  for (let i = 0; i < meta.display.points; i++) {
    const a = scene.points[i * 16 + 15];
    if (i < meta.kept ? a < 64 : a >= 64) order = false;
    if (i >= meta.kept && (a === 25 || a === 26) && scene.points[i * 16 + 12] === 255 && scene.points[i * 16 + 13] === 0 && P[i * 4 + 1] >= 5.99) magenta++;
  }
  assert.ok(order, 'structural points first, faint after');
  assert.equal(magenta, 500, 'faint points keep position, colour and opacity (0.1 is byte 25.5)');
  near(P[meta.kept * 4], -9, 1e-5, 'faint points are in file order'); near(P[meta.kept * 4 + 2], -8, 1e-5);

  // solid where the surfaces are (a splat scan is a shell: the inside of the box holds nothing)
  assert.equal(scene.solidAt(3, 2.98, 0), true, 'box top');
  assert.equal(scene.solidAt(BOX.x[0] + 0.02, 1.5, 0), true, 'box side');
  assert.equal(scene.solidAt(-4, DECK.y[0] + 0.02, 0), true, 'deck underside');
  assert.equal(scene.solidAt(-4, DECK.y[1] - 0.02, 0), true, 'deck top');
  assert.equal(scene.solidAt(6, -0.02, 6), true, 'ground');
  // free air
  assert.equal(scene.solidAt(0, 1.5, 0), false, 'open air');
  assert.equal(scene.solidAt(-4, 1.5, 0), false, 'between ground and deck');
  assert.equal(scene.solidAt(0, 5, 0), false, 'where the oversized splat was');
  assert.equal(scene.solidAt(-9, 6, -8), false, 'where the faint splats were');
  near(scene.clearance([-4, 1.5, 0]), 1.5, 0.3, 'clearance under the deck');
  near(scene.raycast([0, 1.5, 0], [1, 0, 0]), BOX.x[0], 0.3, 'ray to the box');
  assert.equal(scene.raycast([0, 1.5, 0], [0, 1, 0]), Infinity);
  near(scene.ceilingAbove(-4, 1, 0), DECK.y[0], 0.21, 'deck overhead');
  assert.equal(scene.ceilingAbove(0, 1, 0), Infinity);
  // ground
  near(scene.groundAt(0, 0), 0, 0.05, 'open ground');
  near(scene.groundAt(7, -7), 0, 0.05, 'open ground');
  near(scene.groundAt(-4, 0), 0, 0.05, 'under the deck the ground is the ground, not the deck');
  near(scene.groundAt(-4, 5), 0, 0.05, 'under the deck');
  near(scene.groundAt(3, 0), BOX.y[1], 0.1, 'the box is closed, so its top is the ground there, not the sealed floor inside');
  near(scene.groundAt(40, 40), 0, 0.05, 'off the map: nearest cell');

  // maps and summary
  for (const v of ['top', 'side-xy', 'side-zy']) {
    const info = await sharp(path.join(sceneDir, 'maps', `${v}.png`)).metadata();
    assert.equal(info.format, 'png');
    assert.ok(info.width > 600 && info.height > 150, `${v} is ${info.width} x ${info.height}`);
  }
  const md = readFileSync(path.join(sceneDir, 'scene.md'), 'utf8');
  assert.ok(md.split('\n').length < 200, 'scene.md stays short');
  for (const s of ['# synthetic-scene', '## Coordinates', '## Ground height', '## Overhead', '## Free space at camera height', 'flight = ply * [-1, -1, 1]']) assert.ok(md.includes(s), `scene.md has "${s}"`);
});

test('faint display points are thinned to a budget, and never touch bounds, occupancy or ground', () => {
  const all = buildPack(plyFile, { name: 'a' }), thin = buildPack(plyFile, { name: 'b', displayMax: 120 }), none = buildPack(plyFile, { name: 'c', displayMax: 0 });
  assert.deepEqual(thin.meta.display, { opacityMin: DISPLAY_OPACITY_MIN, stride: 5, points: pts.length + 100 }, 'every 5th of 500');
  assert.equal(thin.points.length, (pts.length + 100) * 16);
  assert.equal(none.meta.display.points, pts.length); assert.equal(none.points.length, pts.length * 16);
  const P = new Float32Array(thin.points.buffer, thin.points.byteOffset, thin.points.length / 4), k = pts.length;
  near(P[(k + 1) * 4], -9 + 5 * 0.7, 1e-5, 'the second faint point kept is the sixth in the file');
  for (const r of [thin, none]) {
    assert.deepEqual(r.meta.bounds, all.meta.bounds); assert.equal(r.meta.kept, all.meta.kept); assert.equal(r.meta.occThreshold, all.meta.occThreshold);
    assert.deepEqual(Buffer.from(r.occ.buffer), Buffer.from(all.occ.buffer)); assert.deepEqual(Buffer.from(r.ground.buffer), Buffer.from(all.ground.buffer));
    assert.deepEqual(Buffer.from(r.points.subarray(0, k * 16)), Buffer.from(all.points.subarray(0, k * 16)));
  }
});

test('re-packing keeps landmarks and unitsPerMeter', async () => {
  const f = path.join(sceneDir, 'scene.json'), meta = JSON.parse(readFileSync(f, 'utf8'));
  meta.landmarks = [{ name: 'box', p: [3, 1.5, 0], note: 'solid box' }]; meta.unitsPerMeter = 2;
  writeFileSync(f, JSON.stringify(meta));
  await capture(() => commands.pack([plyFile, '--out', sceneDir, '--occ-thr', '2.5', '--json']));
  const again = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual(again.landmarks, meta.landmarks);
  assert.equal(again.unitsPerMeter, 2);
  assert.equal(again.occThreshold, 2.5, '--occ-thr overrides the automatic value');
  assert.ok(readFileSync(path.join(sceneDir, 'scene.md'), 'utf8').includes('**box** at [3.0, 1.5, 0.0]: solid box'));
});

test('pack options: --flip, --vox, --name and bad input', async () => {
  const upright = write('upright.ply', splatPly(pts.filter((_, i) => i % 4 === 0), { flip: [1, 1, 1] }));
  const cwd = process.cwd();
  process.chdir(tmp);
  try {
    const { out } = await capture(() => commands.pack([upright, '--name', 'Up Right', '--flip', '1,1,1', '--vox', '0.5', '--json']));
    const res = JSON.parse(out);
    assert.equal(path.basename(res.dir), 'up-right');
    assert.ok(existsSync(path.join(tmp, 'out', 'scenes', 'up-right', 'scene.json')), 'default output is out/scenes/<name> under the current directory');
    assert.equal(res.scene.grid.vox, 0.5);
    assert.deepEqual(res.scene.transform.flip, [1, 1, 1]);
    near(res.scene.bounds[1][1], 3.23, 0.15, 'y is not flipped');
  } finally { process.chdir(cwd); }
  await assert.rejects(() => commands.pack([upright, '--flip', '2,1,1']), /--flip/);
  await assert.rejects(() => commands.pack([path.join(tmp, 'nope.ply')]), /no such file/);
  await assert.rejects(() => commands.pack([]), /usage/);
});

// ---- ground rules, on occupancy grids built by hand ----
const groundOf = edit => {
  const base = syntheticScene(), meta = syntheticMeta(), occ = base.occ.slice(), { lo, vox, dims } = meta.grid, [nx, ny] = dims;
  const set = (xr, yr, zr, v) => {
    for (let k = 0; k < dims[2]; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = lo[0] + (i + 0.5) * vox, y = lo[1] + (j + 0.5) * vox, z = lo[2] + (k + 0.5) * vox;
      if (x > xr[0] && x < xr[1] && y > yr[0] && y < yr[1] && z > zr[0] && z < zr[1]) occ[(k * ny + j) * nx + i] = v;
    }
  };
  edit?.(set);
  const g = buildGround({ occ, dims, lo, vox, thr: meta.occThreshold, scale: meta.scale });
  return { scene: sceneFromBuffers(meta, { occ, ground: g.ground }), stats: g.stats, raw: (x, z) => g.ground[Math.floor((z - lo[2]) / vox) * nx + Math.floor((x - lo[0]) / vox)] };
};

test('ground: under an overhead deck it is the surface below, never the deck', () => {
  const { scene, raw } = groundOf();
  near(raw(0.1, 0.1), 0, 1e-6, 'open ground');
  near(raw(-4.1, 0.1), 0, 1e-6, 'under the deck');
  near(raw(-4.1, 5.1), 0, 1e-6, 'under the deck');
  near(raw(3.1, 0.1), BOX.y[1], 1e-6, 'a solid box is ground at its top');
  assert.ok(Number.isNaN(raw(11.1, 11.1)), 'no data beyond the slab stays NaN');
  near(scene.groundAt(-4, 0), 0, 1e-6);
});

test('ground: a deck with nothing captured under it is not ground either', () => {
  // Cut the ground away under the middle of the deck: a 3 x 9 hole, wider than the gap filler closes.
  const { scene, raw, stats } = groundOf(set => set([-5.5, -2.5], [-0.3, 0.05], [-4.5, 4.5], 0));
  assert.ok(stats.overhead > 100, `deck columns over the hole are set aside as overhead (${stats.overhead})`);
  const mid = raw(-4.1, 0.1);
  assert.ok(Number.isNaN(mid) || Math.abs(mid) < 0.3, `the hole is empty or filled from the ground around it, got ${mid}`);
  near(scene.groundAt(-4, 0), 0, 0.3, 'groundAt falls back to the ground beside the hole');
  near(raw(-4.1, 5.5), 0, 1e-6, 'the rest of the ground under the deck is untouched');
});

test('ground: a small hole is filled, stray solids under or over the ground do not move it', () => {
  const { raw, stats } = groundOf(set => {
    set([6, 6.7], [-0.3, 0.05], [6, 6.7], 0);          // a 3 x 3 cell hole
    set([-8, -6.5], [-1.6, -1.0], [-8, -6.5], 5);      // a blob sealed under the ground
    set([7.9, 8.2], [1.9, 2.2], [-7.9, -7.6], 5);      // a lone voxel in the air
  });
  near(raw(6.3, 6.3), 0, 0.05, 'hole filled from its edges');
  assert.ok(stats.filled >= 9);
  near(raw(-7.2, -7.2), 0, 1e-6, 'ground stays above the buried blob');
  assert.ok(stats.belowGroundSkipped >= 30, `the blob's columns were skipped (${stats.belowGroundSkipped})`);
  near(raw(8.1, -7.8), 0, 1e-6, 'a lone voxel overhead is not ground');
});

test('ground: a mass that hangs with a low rim and nothing captured under it is not ground', () => {
  // A crown over a hole in the ground, 4 x 4 units, wider than the gap fill closes. Its rim hangs lower than its
  // middle, so the level band under the middle runs into the rim all round: only ducking under the rim gets out.
  const { raw, stats } = groundOf(set => {
    set([5, 9], [-0.3, 0.05], [5, 9], 0);
    set([5.5, 8.5], [2.5, 3.0], [5.5, 8.5], 5);                                     // the middle
    for (const [x, z] of [[[5.5, 6], [5.5, 8.5]], [[8, 8.5], [5.5, 8.5]], [[5.5, 8.5], [5.5, 6]], [[5.5, 8.5], [8, 8.5]]]) set(x, [1.5, 3.0], z, 5);   // the rim
  });
  assert.ok(stats.hanging > 30, `the middle of the crown is set aside as hanging (${stats.hanging})`);
  assert.ok(Number.isNaN(raw(7.1, 7.1)), `no ground under the middle of the crown, got ${raw(7.1, 7.1)}`);
  near(raw(3.1, 0.1), BOX.y[1], 1e-6, 'the box stands on the ground with a face all round: still ground at its top');
  near(raw(0.1, 7.1), 0, 1e-6, 'open ground beside it is untouched');
});

test('ground: a ledge with lower ground on one side only stays ground', () => {
  // A terrace over uncaptured ground with a lip hanging down along its west edge: lower ground lies to the west
  // and nowhere else within reach, so nothing spans and the terrace keeps its height.
  const { raw } = groundOf(set => {
    set([4.5, 12], [-0.3, 0.05], [-12, 12], 0);
    set([5, 12], [1.5, 1.75], [-12, 12], 5);
    set([5, 5.5], [0.75, 1.75], [-12, 12], 5);
  });
  near(raw(8.1, 6.1), 1.75, 1e-6, 'well inside the terrace');
  near(raw(6.1, 6.1), 1.75, 1e-6, 'two cells behind the lip');
  near(raw(0.1, 6.1), 0, 1e-6, 'the ground below it');
});

test('ground: piers and walls narrower than the gap fill are bridged, not climbed', () => {
  const { raw, stats, scene } = groundOf(set => {
    set([-4.25, -3.75], [0, 3], [-0.25, 0.25], 5);       // a pier from the ground to the deck, 2 x 2 cells
    set([6, 6.5], [0, 2], [3, 9], 5);                    // a free-standing wall, 2 cells thick
  });
  assert.ok(stats.narrow >= 4 + 2 * 24, `pier and wall cells are set aside (${stats.narrow})`);
  near(raw(-4.1, 0.1), 0, 0.05, 'the ground runs through the pier, not up to the deck');
  near(raw(6.1, 6.1), 0, 0.05, 'and through the wall');
  assert.equal(scene.solidAt(6.1, 1, 6.1), true, 'the wall is still solid');
  near(raw(3.1, 0.1), BOX.y[1], 1e-6, 'a box wider than the fill keeps its top');
});

// ---- maps, summary, map and probe commands ----
test('map grid spacing follows the zoom', () => {
  assert.deepEqual(gridStep(93), { step: 0.5, major: 5, decimals: 1 });
  assert.deepEqual(gridStep(12), { step: 5, major: 50, decimals: 0 });
  assert.deepEqual(gridStep(1900), { step: 0.05, major: 0.5, decimals: 2 });
  assert.equal(gridStep(0.4).step, 200);
});

test('drawMaps: slabs, solid view and a path overlay from pose(u)', async () => {
  const scene = loadScene(sceneDir);
  const orbit = { name: 'orbit', pose: u => { const a = 2 * Math.PI * u; return { p: [14 * Math.cos(a), 1.5, 14 * Math.sin(a)], t: [3, 1.5, 0], fov: 60 }; } };
  const plain = await drawMaps(scene, { px: 500 }), withPath = await drawMaps(scene, { px: 500, paths: [orbit], views: ['top'] });
  assert.deepEqual(plain.map(m => m.view), ['top', 'side-xy', 'side-zy']);
  assert.equal(withPath.length, 1);
  assert.ok(withPath[0].extent.x[0] < -14 && withPath[0].extent.x[1] > 14, 'the view grows to hold the path');
  assert.ok(plain[0].extent.x[0] > -13, 'without a path the view is the bounds plus a margin');
  const band = await drawMaps(scene, { px: 500, slab: { y: [1, 2] }, views: ['top', 'side-xy'] });
  assert.ok(band[0].points < plain[0].points / 5, 'a slab keeps only the points inside it');
  assert.deepEqual(band[1].extent.y, [1, 2]);
  const solid = await drawMaps(scene, { px: 500, solid: true, views: ['side-xy'] });
  assert.ok(solid[0].points > 1000);
  // the box is drawn where the grid says it is: sample the top view at the box centre and at open ground
  const top = plain[0], { data, info } = await sharp(top.png).raw().toBuffer({ resolveWithObject: true });
  const px = (x, z) => { const X = Math.round(64 + (x - top.extent.x[0]) / (top.extent.x[1] - top.extent.x[0]) * (info.width - 128)), Y = Math.round(58 + (z - top.extent.z[0]) / (top.extent.z[1] - top.extent.z[0]) * (info.height - 92)); return [...data.subarray((Y * info.width + X) * info.channels, (Y * info.width + X) * info.channels + 3)]; };
  const box = px(3.2, 0.3), grass = px(7.3, 7.3);
  assert.ok(box[0] > box[1] + 40, `box top is red-brown at its coordinates, got ${box}`);
  assert.ok(grass[1] > grass[0] + 15, `ground is green, got ${grass}`);
});

test('summary grid reports ground, cover and free space per cell', () => {
  const scene = loadScene(sceneDir), g = coarseGrid(scene), cells = g.rows.flat();
  assert.ok(g.xs.length >= 16 && g.xs.length <= 24, `${g.xs.length} columns`);
  const at = (x, z) => cells.reduce((b, c) => (Math.hypot(c.x - x, c.z - z) < Math.hypot(b.x - x, b.z - z) ? c : b));
  const open = at(7, 7), under = at(-4, 0), box = at(3, 0);
  near(open.ground, 0, 0.05); assert.ok(open.covered < 0.1); assert.ok(open.free[0] > 0.9 && open.free[1] > 0.9);
  near(under.ground, 0, 0.05); assert.ok(under.covered > 0.9); near(under.headroom, DECK.y[0], 0.25, 'headroom under the deck');
  assert.ok(under.free[0] > 0.9, 'room to fly under the deck at the low height');
  near(box.ground, BOX.y[1], 0.1);
  assert.ok(sceneSummary(scene).includes('sky'));
});

test('flight map and flight probe', async () => {
  const m = await capture(() => commands.map([sceneDir, '--y', '0.5:2.5', '--x', '-8:8', '--tag', 'band', '--json']));
  const res = JSON.parse(m.out);
  assert.equal(res.maps.length, 3);
  for (const f of res.maps) { assert.ok(f.file.endsWith('-band.png') && existsSync(f.file), f.file); }
  assert.deepEqual(res.maps[0].extent.x, [-8, 8]);
  await assert.rejects(() => commands.map([sceneDir, '--y', '3:1']), /lo:hi/);
  await assert.rejects(() => commands.map([path.join(tmp, 'missing')]), /not a scene pack/);

  const under = JSON.parse((await capture(() => commands.probe([sceneDir, '--at', '-4,0', '--json']))).out);
  near(under.ground, 0, 0.05); assert.equal(under.groundKnown, true); assert.equal(under.inGrid, true); assert.equal(under.solid, false);
  near(under.at[1], 1, 0.05, 'default y is ground plus the low camera height');
  near(under.ceiling, DECK.y[0], 0.21); near(under.headroom, 2, 0.25); near(under.floor, 0, 0.21); near(under.clearance, 1, 0.3);
  const open = JSON.parse((await capture(() => commands.probe([sceneDir, '--at=7,7', '--y', '4', '--json']))).out);
  assert.equal(open.ceiling, null); assert.equal(open.headroom, null); near(open.aboveGround, 4, 0.05); near(open.clearance, 4, 0.4);
  const inside = JSON.parse((await capture(() => commands.probe([sceneDir, '--at', '3,0', '--y', '2.98', '--json']))).out);
  assert.equal(inside.solid, true); assert.equal(inside.clearance, 0);
  const far = JSON.parse((await capture(() => commands.probe([sceneDir, '--at', '90,90', '--json']))).out);
  assert.equal(far.inGrid, false); assert.equal(far.groundKnown, false);
  const text = (await capture(() => commands.probe([sceneDir, '--at', '-4,0']))).out;
  assert.match(text, /ground\s+-?0\.0/); assert.match(text, /ceiling\s+3/);
  await assert.rejects(() => commands.probe([sceneDir]), /usage/);
});

test('flight map --path draws a compiled flight', async t => {
  let ok = true;
  try { await import('../src/path/load.mjs'); await import('../src/path/compile.mjs'); } catch { ok = false; }
  if (!ok) return t.skip('src/path is not built yet');
  const flight = { version: 1, name: 'ring', duration: 8, track: { circle: { center: [0, 0], radius: 8.5 } }, height: { mode: 'aboveGround', value: 1.5 }, look: { mode: 'subject', target: [3, 1.5, 0] } };
  const f = write('ring.flight.json', JSON.stringify(flight));
  const res = JSON.parse((await capture(() => commands.map([sceneDir, '--path', f, '--tag', 'ring', '--json']))).out);
  assert.deepEqual(res.paths, ['ring']);
  assert.ok(existsSync(path.join(sceneDir, 'maps', 'top-ring.png')));
});
