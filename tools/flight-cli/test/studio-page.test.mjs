// The studio page in a real browser: nothing on it may move when the playhead moves (in the 3D overview and in the
// camera's view), a new scene offers three ways to make a loop, and the path is shaped in the overview by dragging
// and by commands. The page is served from a synthetic scene pack (no splat, so the monitor is the rough point
// view) and driven in headless Chrome through playwright-core. Skipped, with the reason, when Chrome is not
// installed or FLIGHT_NO_BROWSER is set. No render session is started and nothing outside a temp directory is written.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startEditor } from '../src/editor/server.mjs';
import { syntheticScene } from './fixtures/synthetic.mjs';

let tmp, sceneDir, chromium = null, why = process.env.FLIGHT_NO_BROWSER ? 'FLIGHT_NO_BROWSER is set' : null;
const open = [];
const bytes = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
const corners = { version: 1, name: 'four-corners', duration: 16, fov: 60, track: { points: [[7.5, 0], [3, 4.5], [-1.5, 0], [3, -4.5]], closed: true },
  height: { mode: 'absolute', value: 2 }, look: { mode: 'subject', target: [3, 1.5, 0] } };
const orbit = { version: 1, name: 'round-the-box', duration: 20, fov: 60, track: { circle: { center: [3, 0], radius: 4.5, startDeg: 0, clockwise: false } },
  height: { mode: 'absolute', value: 2, profile: [[0, 2], [0.5, 2.6]] }, look: { mode: 'ahead', lead: 0.12, pitch: -8 }, speed: { mode: 'constant', slow: [{ from: 0.3, to: 0.45, factor: 0.5 }] } };

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'flight-studio-'));
  sceneDir = path.join(tmp, 'scene');
  mkdirSync(sceneDir);
  const s = syntheticScene();
  writeFileSync(path.join(sceneDir, 'scene.json'), JSON.stringify(s.meta));
  writeFileSync(path.join(sceneDir, 'occ.bin'), bytes(s.occ));
  writeFileSync(path.join(sceneDir, 'ground.bin'), bytes(s.ground));
  writeFileSync(path.join(sceneDir, 'points.bin'), bytes(s.points));
  if (why) return;
  try {
    ({ chromium } = await import('playwright-core'));
    const b = await chromium.launch({ channel: 'chrome', headless: true });
    await b.close();
  } catch (e) { chromium = null; why = `headless Chrome could not be started (${String(e.message).split('\n')[0]})`; }
});
after(async () => {
  for (const x of open) await x.close().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
});

/** A studio server on its own port and a page on it. Headless Chrome is given the WebMCP flag: harmless without it. */
async function studio(name, file) {
  const cwd = path.join(tmp, name);
  mkdirSync(cwd, { recursive: true });
  if (file) writeFileSync(path.join(cwd, 'loop.flight.json'), JSON.stringify(file));
  const ed = await startEditor({ sceneDir, file: file ? 'loop.flight.json' : null, port: 0, cwd, page: 'studio' });
  open.push(ed);
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-features=WebMCP'] });
  open.push(browser);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(ed.url);
  await page.waitForFunction(() => window.flightStudio && document.getElementById('boot').hidden && window.flightStudio.studio.mon.state === 'ready', null, { timeout: 20000 });
  return { ed, browser, page, errors, run: (n, a) => page.evaluate(([name, args]) => window.flightStudio.run(name, args), [n, a]) };
}

/**
 * The place and size of every region and control, by a stable key. What is meant to move is marked data-moves.
 * The overview's own element and what it draws into (its canvas, and the camera's view in the slot) are included.
 */
const boxes = page => page.evaluate(() => {
  const out = {};
  const sel = '[data-region], #mapPanel, #checkPanel, #app button, #app input, #app output, [data-fixed], .tl-label, .tl-lane, .tl-lane canvas, h2, .row, #mapWrap, #camSlot, #ovRow, #checkList, #picture, #monitor, #overview, .flight-overview, .flight-overview-inset, .seg, .chip, .tgroup';
  let i = 0;
  for (const el of document.querySelectorAll(sel)) {
    const key = `${i++} ${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' && !el.id ? '.' + el.className.split(' ')[0] : ''}${el.dataset.region ? `[${el.dataset.region}]` : ''}`;
    if (el.closest('[data-moves]') || el.closest('#toast') || el.closest('[hidden]') || getComputedStyle(el).display === 'none') continue;
    const r = el.getBoundingClientRect();
    out[key] = [r.left, r.top, r.width, r.height].map(v => Math.round(v * 100) / 100).join(' ');
  }
  return out;
});
const rectOf = (page, sel) => page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }, sel);
const settled = page => page.waitForFunction(() => window.flightStudio.app.report && !window.flightStudio.app.reportStale && !window.flightStudio.app.reportLight, null, { timeout: 20000 });
/** Scrub along the ruler and play, comparing every box with `base` at each step. */
async function scrubAndPlay(page, run, base, where) {
  const same = async when => assert.deepEqual(await boxes(page), base, `something moved ${when} (${where})`);
  for (const seconds of [0.37, 5, 9.99, 13.3, 19.96]) { await run('seek', { seconds }); await same(`after a seek to ${seconds} s`); }
  const r = await page.evaluate(() => { const b = document.querySelector('[data-lane="ruler"]').getBoundingClientRect(); return { x: b.left, y: b.top + b.height / 2, w: b.width }; });
  await page.mouse.move(r.x + 60, r.y); await page.mouse.down();
  for (let x = 60; x < r.w - 40; x += 97) { await page.mouse.move(r.x + x, r.y); await same('while scrubbing'); }
  await page.mouse.up();
  assert.ok(await page.evaluate(() => window.flightStudio.app.u) > 0.8, 'the scrub moved the playhead');
  await run('seek', { seconds: 0 });
  await run('play');
  for (let i = 0; i < 5; i++) { await page.waitForTimeout(150); await same('while playing'); }
  assert.ok(await page.evaluate(() => window.flightStudio.app.playing && window.flightStudio.app.u > 0.02), 'it was playing');
  await run('pause');
  await same('after pausing');
}

test('studio page: nothing moves when the playhead moves, in the overview and in the camera view', async t => {
  if (!chromium) return t.skip(why);
  const { page, errors, run } = await studio('still', orbit);
  await settled(page);
  // a flight opens in the overview, with the camera's own view in the slot at the top left
  await page.waitForFunction(() => window.flightStudio.studio.overview?.state.inset !== 'off' && document.getElementById('app').dataset.slot === 'camera', null, { timeout: 10000 });
  assert.deepEqual(await page.evaluate(() => { const st = window.flightStudio.studio; return [st.mode, st.view, st.overview.active]; }), ['path', 'overview', true]);
  await run('dismiss_note');
  await run('select', { kind: 'slow', index: 0 });                    // a selection, so the inspector's selection box is in use too
  await page.waitForTimeout(150);
  const base = await boxes(page), keys = Object.keys(base);
  for (const region of ['[top]', '[left]', '#mapPanel', '#checkPanel', '[monitor]', '[inspector]', '[transport]', '[timeline]', '#overview', '.flight-overview-inset']) assert.ok(keys.some(k => k.includes(region)), `the ${region} box is compared`);
  assert.ok(keys.length > 80, `${keys.length} boxes compared`);

  // the overview lies exactly over the picture and is see-through (the splat under it is the picture)
  const [ov, pic, slot, cam] = await Promise.all(['#overview', '#picture', '#mapWrap', '.flight-overview-inset'].map(s => rectOf(page, s)));
  assert.deepEqual(ov, pic, 'the overview element lies exactly over the picture');
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('overview')).backgroundColor), 'rgba(0, 0, 0, 0)', 'nothing opaque lies over the monitor');
  // the camera's view is one picture, in its slot, clear of the overview's picture (so it can cover no handle)
  assert.equal(await page.evaluate(() => document.querySelectorAll('.flight-overview-inset').length), 1);
  assert.ok(cam.width > 100 && cam.left >= slot.left - 0.5 && cam.right <= slot.right + 0.5 && cam.top >= slot.top - 0.5 && cam.bottom <= slot.bottom + 0.5, `the camera view ${JSON.stringify(cam)} is inside its slot ${JSON.stringify(slot)}`);
  assert.ok(cam.right <= pic.left + 0.5 || cam.bottom <= pic.top + 0.5, 'the camera view does not overlap the picture');

  await scrubAndPlay(page, run, base, 'overview');
  assert.ok(await page.evaluate(() => window.flightStudio.studio.overview.active), 'still in the overview after playing there');

  // the camera view: the same places for everything the two views share, and nothing moves there either
  await run('set_view_mode', { mode: 'camera' });
  await page.waitForTimeout(100);
  const camera = await boxes(page);
  for (const [k, v] of Object.entries(camera)) assert.equal(v, base[k], `${k} is somewhere else in the camera view`);
  for (const k of keys) if (!(k in camera)) assert.match(k, /overview/, `${k} is missing in the camera view`);
  await scrubAndPlay(page, run, camera, 'camera');
  await run('set_view_mode', { mode: 'overview' });
  await page.waitForFunction(() => document.getElementById('app').dataset.slot === 'camera', null, { timeout: 10000 });
  assert.deepEqual(await boxes(page), base, 'back in the overview everything is where it was');
  assert.deepEqual(errors, []);
});

test('studio page: a new scene offers three ways, three views make a loop, and a further view is one more point', async t => {
  if (!chromium) return t.skip(why);
  const { page, errors, run } = await studio('new', null);
  const first = await page.evaluate(() => ({ mode: window.flightStudio.studio.mode, recording: window.flightStudio.studio.rec.active, card: !document.getElementById('introCard').hidden,
    ways: [...document.querySelectorAll('#introCard .way b')].map(x => x.textContent) }));
  assert.deepEqual(first, { mode: 'fly', recording: false, card: true, ways: ['Orbit a subject', 'Place views', 'Record a flight'] });
  await page.click('#introCard .way[data-cmd=place_views]');
  const at = (p, t = [3, 1.5, 0]) => ({ p, t });
  let r = await run('add_view', at([7.5, 2, 0]));
  assert.deepEqual([r.views, r.hasPath, r.needed], [1, false, 2]);
  assert.match(await page.evaluate(() => document.getElementById('flyState').textContent), /Two more make a loop/);
  r = await run('add_view', at([3, 2.4, 4.5]));
  assert.deepEqual([r.views, r.hasPath, r.needed, r.mode], [2, false, 1, 'fly']);
  assert.equal((await run('get_flight')).draft._views.length, 2, 'the waiting views travel in the flight file');
  await assert.rejects(run('add_view', at([3, 2.4, 4.5])), /already here/);
  // the third view makes the loop, and the page goes to the overview, where it is shaped
  r = await run('add_view', at([-1.5, 2, 0]));
  assert.deepEqual([r.views, r.hasPath, r.needed, r.inserted], [3, true, 0, false]);
  assert.equal(typeof r.check.ok, 'boolean', 'the answer carries the check');
  assert.deepEqual([r.mode, r.view, r.overview], ['path', 'overview', true]);
  const three = (await run('get_flight')).flight;
  assert.equal(three._views, undefined, 'once there is a loop its points are the only truth');
  assert.deepEqual((await run('get_views')).views, []);
  // a further view is one more point of the loop, where the camera is and at its height; the others stay
  r = await run('add_view', at([3, 1.8, -4.5]));
  assert.ok(r.inserted && r.points === three.track.points.length + 1, 'one point was added');
  const four = (await run('get_flight')).flight;
  assert.deepEqual(four.track.points[r.index], [3, -4.5]);
  assert.deepEqual(four.track.points.filter((_, i) => i !== r.index), three.track.points, 'the other points are where they were');
  const pts = (await run('get_points')).points;
  assert.ok(Math.abs(pts[r.index].y - 1.8) < 0.02, `the new point is at the camera's height (${pts[r.index].y})`);
  for (const q of three.track.points) { const was = pts.find(x => Math.abs(x.x - q[0]) < 1e-6 && Math.abs(x.z - q[1]) < 1e-6); assert.ok(was, 'an old point is still there'); }
  for (const k of ['duration', 'fov', 'look', 'speed']) assert.deepEqual(four[k], three[k], `${k} was left alone`);
  r = await run('remove_view', { index: r.index });
  assert.equal(r.points, three.track.points.length);
  await run('undo');
  assert.deepEqual((await run('get_flight')).flight, four, 'one undo brings the point back');
  // an orbit round a subject, and back
  await run('fly_to', at([7, 2.5, 3]));
  r = await run('orbit_subject');
  assert.ok(r.ok && r.foundSubject, 'the subject is what the camera looked at');
  assert.deepEqual([r.mode, r.hasPath, r.views, r.view], ['path', true, 0, 'overview']);
  assert.ok((await run('get_flight')).flight.track.circle);
  // on a circle a view first turns it into points
  r = await run('add_view', at([9.5, 2.5, 0.5]));
  assert.ok(r.inserted && r.wasCircle && r.points === 9);
  await run('undo');
  assert.ok((await run('get_flight')).flight.track.circle, 'undo brings the circle back');
  await run('undo');
  assert.deepEqual((await run('get_flight')).flight, four);
  // every command an agent may use is on window.flightStudio, and on document.modelContext where the browser has it
  const tools = await page.evaluate(() => ({ agent: window.flightStudio.commands.filter(c => c.agent).map(c => c.name), has: 'modelContext' in document,
    readOnly: window.flightStudio.commands.filter(c => c.readOnly).map(c => c.name), consequential: window.flightStudio.commands.filter(c => c.consequential).map(c => c.name),
    registered: window.flightStudio.webmcp?.registered ?? [], failed: window.flightStudio.webmcp?.failed ?? [] }));
  for (const name of ['get_scene', 'get_flight', 'set_flight', 'check_flight', 'seek', 'get_view', 'fit_path', 'apply_fix', 'export_video', 'add_view', 'remove_view', 'orbit_subject',
    'set_view_mode', 'frame_overview', 'get_points', 'move_point', 'set_point_height', 'add_point', 'remove_point', 'set_circle']) assert.ok(tools.agent.includes(name), `${name} is an agent tool`);
  assert.deepEqual(tools.consequential, ['export_video']);
  for (const name of ['get_scene', 'get_flight', 'get_state', 'check_flight', 'get_view', 'get_views', 'get_points', 'export_status']) assert.ok(tools.readOnly.includes(name), `${name} is read-only`);
  if (tools.has) { assert.deepEqual(tools.registered, tools.agent, 'registered on the real document.modelContext'); assert.deepEqual(tools.failed, []); }
  else t.diagnostic('this Chrome has no document.modelContext even with --enable-features=WebMCP: registration is covered by the fake in studio-core.test.mjs');
  assert.deepEqual(errors, []);
});

test('studio page: the path is shaped in the overview, by dragging and by commands', async t => {
  if (!chromium) return t.skip(why);
  const { page, errors, run } = await studio('shape', corners);
  await settled(page);
  const flight = async () => (await run('get_flight')).flight;
  const state = () => page.evaluate(() => { const st = window.flightStudio.studio; return { mode: st.mode, view: st.view, on: !!st.overview?.active, shown: !document.getElementById('overview').hidden, slot: document.getElementById('app').dataset.slot, hover: st.overview?.state.hover ?? null, selected: st.overview?.state.selected ?? null }; });
  const item = (kind, index) => page.evaluate(([k, i]) => window.flightStudio.studio.overview.items().find(x => x.kind === k && x.index === i) ?? null, [kind, index]);
  const drag = async (from, dx, dy) => {
    await page.mouse.move(from.x, from.y); await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(from.x + dx * i / 6, from.y + dy * i / 6);
    await page.mouse.up();
  };
  assert.deepEqual([(await state()).view, (await state()).on], ['overview', true], 'a flight opens in the overview');
  const start = await flight();

  // drag a point: the flight follows, the other points stay, and the check is of the new path
  const p1 = await item('point', 1);
  assert.ok(p1, 'the overview draws point 1');
  await page.mouse.move(p1.x, p1.y);
  assert.deepEqual((await state()).hover, { kind: 'point', index: 1 }, 'the pointer is on point 1');
  await drag(p1, 46, 12);
  const moved = await flight();
  assert.notDeepEqual(moved.track.points[1], start.track.points[1], 'the point moved');
  assert.deepEqual(moved.track.points.filter((_, i) => i !== 1), start.track.points.filter((_, i) => i !== 1), 'the other points stayed');
  await settled(page);
  const check = await run('check_flight');
  assert.equal(typeof check.ok, 'boolean');
  assert.ok(Math.abs(check.length - (await run('get_flight')).length) < 1e-6 && Math.abs(check.length - (await page.evaluate(() => window.flightStudio.app.compiled.length))) < 1e-3, 'the check is of the path as it is now');
  // drag its height: the height track gets a handle for every point, and only this one changes
  const before = (await run('get_points')).points.map(q => q.y);
  const g1 = await item('grip', 1);
  assert.ok(g1, 'point 1 has a height grip');
  await drag(g1, 0, -44);
  const high = await flight(), after = (await run('get_points')).points.map(q => q.y);
  assert.equal(high.height.profile.length, 4, 'every point has its own height handle now');
  assert.ok(after[1] > before[1] + 0.2, `point 1 went up (${before[1]} -> ${after[1]})`);
  for (const i of [0, 2, 3]) assert.ok(Math.abs(after[i] - before[i]) < 0.02, `point ${i} kept its height`);
  assert.match(await page.evaluate(() => document.getElementById('heightNote').textContent), /4 handles/, 'the height track shows them');
  // undo, twice: the flight it started as
  await run('undo');
  assert.deepEqual(await flight(), moved);
  await run('undo');
  assert.deepEqual(await flight(), start);

  // the same edits by index, as commands
  let r = await run('move_point', { index: 2, x: -2.2, z: 0.6 });
  assert.equal(typeof r.check.ok, 'boolean');
  assert.deepEqual((await flight()).track.points[2], [-2.2, 0.6]);
  r = await run('set_point_height', { index: 0, y: 3.1 });
  let pts = (await run('get_points')).points;
  assert.ok(Math.abs(pts[0].y - 3.1) < 0.02 && Math.abs(pts[1].y - 2) < 0.02, 'one point went up, its neighbour did not');
  r = await run('add_point', { seconds: 6 });
  assert.equal(r.points, 5);
  pts = (await run('get_points')).points;
  assert.ok(Math.abs(pts[r.index].seconds - 6) < 0.25, `the new point is where the camera is at 6 s (${pts[r.index].seconds})`);
  assert.equal((await state()).selected, r.index, 'and it is selected');
  // Delete removes the selected point (the overview's own key), down to three
  await page.keyboard.press('Delete');
  assert.equal((await flight()).track.points.length, 4);
  r = await run('remove_point', { index: 3 });
  assert.equal(r.points, 3);
  await assert.rejects(run('remove_point', { index: 0 }), /at least three points/);
  await assert.rejects(run('set_circle', { radius: 2 }), /not a circle/);

  // switch modes: the camera full size and the map in the slot, then the overview again
  await run('toggle_overview');
  assert.deepEqual(await state().then(s => [s.view, s.on, s.shown, s.slot]), ['camera', false, false, 'map']);
  r = await run('frame_overview', { what: 'scene' });
  assert.ok(r.overview && r.camera?.distance > 0, 'framing the scene shows the overview');
  await run('frame_overview', { what: 'path' });
  // fly from the overview and back: the overview lets go of the monitor, a view placed there is one more point
  const three = await flight();
  r = await run('show', { what: 'fly' });
  assert.deepEqual([r.mode, r.view, r.overview], ['fly', 'overview', false]);
  assert.equal((await state()).shown, false, 'no overview while flying');
  await run('fly_to', { p: [3, 2.2, -4.5], t: [3, 1.5, 0] });
  r = await run('add_view');
  assert.ok(r.inserted && r.points === 4 && r.mode === 'fly', 'the view became a point, and the camera is still flying');
  assert.deepEqual((await flight()).track.points[r.index], [3, -4.5]);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.flightStudio.studio.overview.active && document.getElementById('app').dataset.slot === 'camera', null, { timeout: 10000 });
  assert.deepEqual(await state().then(s => [s.mode, s.view, s.on, s.shown]), ['path', 'overview', true, true]);
  await run('undo');
  assert.deepEqual(await flight(), three);
  assert.deepEqual(errors, []);
});
