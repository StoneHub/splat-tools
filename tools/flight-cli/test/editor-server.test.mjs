// The editor's server and its flight store: what it serves, where it writes, and what it refuses.
// A synthetic scene pack is written to a temporary directory. Nothing here starts a browser or a render session.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startEditor } from '../src/editor/server.mjs';
import { createStore, flightBase, freeName } from '../src/editor/store.mjs';
import { commands } from '../src/editor/cli.mjs';
import { formatFlight } from '../editor/flightdoc.mjs';
import { syntheticScene } from './fixtures/synthetic.mjs';

let tmp, sceneDir;
const bytes = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'flight-editor-'));
  sceneDir = path.join(tmp, 'scene');
  mkdirSync(sceneDir);
  const s = syntheticScene();
  writeFileSync(path.join(sceneDir, 'scene.json'), JSON.stringify(s.meta));
  writeFileSync(path.join(sceneDir, 'occ.bin'), bytes(s.occ));
  writeFileSync(path.join(sceneDir, 'ground.bin'), bytes(s.ground));
  writeFileSync(path.join(sceneDir, 'points.bin'), bytes(s.points));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const workDir = name => { const d = path.join(tmp, name); mkdirSync(d, { recursive: true }); return d; };
// a loop round the synthetic scene's box, clear of everything
const good = (over = {}) => ({ version: 1, name: 'round-the-box', duration: 20, fov: 60, track: { circle: { center: [3, 0], radius: 4.5, startDeg: 0, clockwise: false } },
  height: { mode: 'absolute', value: 2 }, look: { mode: 'subject', target: [3, 1.5, 0] }, ...over });
// the same, flown straight through the box
const through = () => good({ name: 'through-the-box', track: { circle: { center: [3, 0], radius: 0.8, startDeg: 0, clockwise: false } }, look: { mode: 'ahead', lead: 0.1, pitch: 0 } });

/** A raw request, so the Host and Origin headers can be set. -> { status, headers, body (Buffer), json } */
function raw(ed, method, p, { body = null, headers = {} } = {}) {
  return new Promise((ok, no) => {
    const data = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = request({ host: '127.0.0.1', port: ed.port, method, path: p, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => { const b = Buffer.concat(parts); let json = null; try { json = JSON.parse(b.toString('utf8')); } catch { /* not JSON */ } ok({ status: res.statusCode, headers: res.headers, body: b, json }); });
    });
    req.on('error', no);
    req.end(data ?? undefined);
  });
}
const put = (ed, flight, extra = {}) => raw(ed, 'PUT', '/api/flight', { body: { flight, ...extra } });
const flightFiles = dir => readdirSync(dir).filter(f => f.endsWith('.flight.json')).sort();
/** Change a file behind the editor's back (with a later mtime, as an agent's or a text editor's write would have). */
function writeOutside(file, obj) { writeFileSync(file, JSON.stringify(obj, null, 2)); const t = new Date(Date.now() + 2000); utimesSync(file, t, t); }

test('the command is exported for bin/flight.mjs', () => {
  assert.equal(typeof commands.edit, 'function');
  assert.deepEqual(Object.keys(commands), ['edit', 'studio']);
});

test('serves the page, its modules, the pure engine modules and the scene pack, and nothing else', async () => {
  const cwd = workDir('serve'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try {
    assert.match(ed.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const page = await raw(ed, 'GET', '/');
    assert.equal(page.status, 200); assert.match(page.headers['content-type'], /text\/html/); assert.match(page.body.toString(), /<script type="module" src="\/?editor\/main\.mjs"/);
    assert.ok(!/https?:\/\/(?!127\.0\.0\.1)/.test(page.body.toString()), 'the page loads nothing from the network');
    for (const p of ['/editor/main.mjs', '/editor/worker.mjs', '/editor/style.css', '/src/path/compile.mjs', '/src/check/check.mjs', '/src/scene/scene.mjs', '/src/preview/points.mjs', '/src/path/spline.mjs']) {
      assert.equal((await raw(ed, 'GET', p)).status, 200, p);
    }
    const pts = await raw(ed, 'GET', '/scene/points.bin');
    assert.equal(pts.status, 200); assert.equal(pts.body.length, statSync(path.join(sceneDir, 'points.bin')).size);
    assert.equal((await raw(ed, 'GET', '/scene/scene.json')).json.name, 'synthetic');
    for (const p of ['/src/render/session.mjs', '/src/editor/server.mjs', '/src/pack/load.mjs', '/editor/%2e%2e/package.json', '/editor/..%2fpackage.json', '/editor/../package.json',
      '/scene/%2e%2e/%2e%2e/etc/passwd', '/scene/other.bin', '/package.json', '/bin/flight.mjs', '/api/nothing']) {
      assert.equal((await raw(ed, 'GET', p)).status, 404, p);
    }
    assert.equal((await raw(ed, 'POST', '/editor/main.mjs')).status, 405);
  } finally { await ed.close(); }
});

test('answers only this machine: another Host or another site\'s Origin is refused', async () => {
  const cwd = workDir('hosts'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try {
    assert.equal((await raw(ed, 'GET', '/api/state', { headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await raw(ed, 'GET', '/api/state', { headers: { host: `evil.example:${ed.port}` } })).status, 403);
    assert.equal((await raw(ed, 'PUT', '/api/flight', { body: { flight: good() }, headers: { origin: 'http://evil.example' } })).status, 403);
    assert.deepEqual(flightFiles(cwd), [], 'a refused request writes nothing');
    assert.equal((await raw(ed, 'GET', '/api/state', { headers: { origin: `http://127.0.0.1:${ed.port}` } })).status, 200);
    assert.equal((await raw(ed, 'GET', '/api/state', { headers: { host: `localhost:${ed.port}` } })).status, 200);
  } finally { await ed.close(); }
});

test('a new flight: saved as <name>.flight.json in the working directory, loaded back the same', async () => {
  const cwd = workDir('new'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try {
    const st = (await raw(ed, 'GET', '/api/state')).json;
    assert.equal(st.scene.name, 'synthetic'); assert.equal(st.file.exists, false); assert.equal(st.file.flight, null);
    assert.equal(st.file.path, path.join(cwd, 'synthetic-loop.flight.json')); assert.equal(st.file.fixed, false);
    assert.deepEqual(flightFiles(cwd), [], 'looking writes nothing');

    const flight = good({ name: 'synthetic-loop', _note: 'kept', _more: { list: [1, { two: 2 }] }, limits: { voidMax: 40 }, speed: { mode: 'constant', slow: [{ from: 0.1, to: 0.3, factor: 0.6, ease: 0.2 }] } });
    const r = await put(ed, flight);
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.path, st.file.path);
    const text = readFileSync(st.file.path, 'utf8');
    assert.equal(text, formatFlight(flight), 'written in the readable format');
    assert.equal(r.json.bytes, Buffer.byteLength(text));
    const back = (await raw(ed, 'GET', '/api/flight')).json;
    assert.equal(back.exists, true); assert.equal(back.problem, null); assert.deepEqual(back.flight, flight);
    assert.deepEqual(Object.keys(back.flight), Object.keys(flight), 'key order survives');

    // renaming the flight renames its file; the old name is not left behind
    const renamed = { ...flight, name: 'Under the deck' };
    const r2 = await put(ed, renamed);
    assert.equal(r2.json.path, path.join(cwd, 'Under-the-deck.flight.json'));
    assert.deepEqual(flightFiles(cwd), ['Under-the-deck.flight.json']);
    assert.deepEqual(readdirSync(cwd).filter(f => f.includes('.tmp-')), [], 'no temporary file is left');
    assert.ok(!existsSync(path.join(cwd, 'out', 'editor', 'backups')), 'a file the session made itself needs no backup');
  } finally { await ed.close(); }
});

test('a save goes to the one resolved path, whatever the request says', async () => {
  const cwd = workDir('restricted'), outside = path.join(tmp, 'outside.flight.json'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try {
    const r = await raw(ed, 'PUT', '/api/flight', { body: { flight: good({ name: '../../outside' }), path: outside, file: outside, target: outside } });
    assert.equal(r.status, 200);
    assert.equal(path.dirname(r.json.path), cwd, 'a name with slashes still lands in the working directory');
    assert.ok(!existsSync(outside)); assert.deepEqual(readdirSync(tmp).filter(f => f.endsWith('.json')), []);
    assert.equal((await raw(ed, 'PUT', `/api/flight?path=${encodeURIComponent(outside)}`, { body: { flight: good({ name: 'x' }) } })).status, 200);
    assert.ok(!existsSync(outside));
    assert.ok([404, 405].includes((await raw(ed, 'PUT', '/api/flight/../../outside.flight.json', { body: { flight: good() } })).status));
    assert.equal((await raw(ed, 'PUT', '/api/flight/outside.flight.json', { body: { flight: good() } })).status, 404);
    assert.ok(!existsSync(outside));
    assert.equal((await raw(ed, 'POST', '/api/flight', { body: { flight: good() } })).status, 404);
  } finally { await ed.close(); }

  // an existing file given on the command line: saves go there, even when the name inside changes
  const file = path.join(cwd, 'mine.flight.json');
  writeOutside(file, good({ name: 'mine' }));
  const ed2 = await startEditor({ sceneDir, file: 'mine.flight.json', port: 0, cwd });
  try {
    const st = (await raw(ed2, 'GET', '/api/state')).json;
    assert.equal(st.file.path, file); assert.equal(st.file.fixed, true); assert.equal(st.file.flight.name, 'mine');
    const r = await put(ed2, good({ name: 'something else entirely', duration: 30 }));
    assert.equal(r.json.path, file);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).duration, 30);
    assert.ok(!existsSync(path.join(cwd, 'something-else-entirely.flight.json')));
    assert.equal(readdirSync(path.join(cwd, 'out', 'editor', 'backups')).length, 1, 'the file as it was before the session is backed up once');
    await put(ed2, good({ name: 'mine', duration: 31 }));
    assert.equal(readdirSync(path.join(cwd, 'out', 'editor', 'backups')).length, 1);
  } finally { await ed2.close(); }
});

test('a flight that is not valid is refused and the file is left alone', async () => {
  const cwd = workDir('invalid'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try {
    await put(ed, good({ name: 'synthetic-loop' }));
    const file = path.join(cwd, 'synthetic-loop.flight.json'), before = readFileSync(file, 'utf8');
    for (const [bad, re] of [
      [good({ name: 'synthetic-loop', surprise: 1 }), /surprise/],
      [good({ name: 'synthetic-loop', duration: -3 }), /duration/],
      [good({ name: 'synthetic-loop', track: { points: [[0, 0]], closed: true } }), /track/],
      [good({ name: 'synthetic-loop', height: { mode: 'absolute', value: 2, smooth: 0.1 } }), /smooth/],
      [null, /./], ['a string', /./],
    ]) {
      const r = await put(ed, bad);
      assert.equal(r.status, 422, JSON.stringify(bad)?.slice(0, 80));
      assert.ok(Array.isArray(r.json.errors) && r.json.errors.length && re.test(r.json.errors.join('\n')), `says why: ${r.json.errors}`);
    }
    assert.equal((await raw(ed, 'PUT', '/api/flight', { body: '{ not json' })).status, 400);
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally { await ed.close(); }
});

test('a file that changed on disk is not overwritten, and another flight\'s name is not taken', async () => {
  const cwd = workDir('conflict'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try {
    const file = path.join(cwd, 'synthetic-loop.flight.json');
    await put(ed, good({ name: 'synthetic-loop' }));
    writeOutside(file, good({ name: 'synthetic-loop', duration: 44 }));           // an agent edits the file
    const r = await put(ed, good({ name: 'synthetic-loop', duration: 21 }));
    assert.equal(r.status, 409); assert.equal(r.json.reason, 'changed-on-disk'); assert.equal(r.json.disk.flight.duration, 44);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).duration, 44, 'their change is still there');
    // reading the file again makes it known, so the next save goes through
    assert.equal((await raw(ed, 'GET', '/api/flight')).json.flight.duration, 44);
    assert.equal((await put(ed, good({ name: 'synthetic-loop', duration: 22 }))).status, 200);
    // or the page's version is kept on purpose
    writeOutside(file, good({ name: 'synthetic-loop', duration: 45 }));
    assert.equal((await put(ed, good({ name: 'synthetic-loop', duration: 23 }))).status, 409);
    assert.equal((await put(ed, good({ name: 'synthetic-loop', duration: 23 }), { force: true })).status, 200);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).duration, 23);

    writeOutside(path.join(cwd, 'taken.flight.json'), good({ name: 'taken', duration: 50 }));
    const t = await put(ed, good({ name: 'taken', duration: 24 }));
    assert.equal(t.status, 409); assert.equal(t.json.reason, 'name-taken');
    assert.equal(JSON.parse(readFileSync(path.join(cwd, 'taken.flight.json'), 'utf8')).duration, 50);

    // a file that is broken on disk is reported, not replaced
    writeOutside(file, 'oops');
    writeFileSync(file, '{ "version": 1, ');
    const broken = (await raw(ed, 'GET', '/api/flight')).json;
    assert.equal(broken.exists, true); assert.match(broken.problem, /not valid JSON/);
  } finally { await ed.close(); }

  // a second editor in the same directory does not reuse the first one's default file
  const ed2 = await startEditor({ sceneDir, port: 0, cwd });
  try { assert.equal((await raw(ed2, 'GET', '/api/state')).json.file.path, path.join(cwd, 'synthetic-loop-2.flight.json')); } finally { await ed2.close(); }
});

test('recording is refused while the check fails, before anything is started', async () => {
  const cwd = workDir('record'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try {
    const unsaved = await raw(ed, 'POST', '/api/render/record', { body: {} });
    assert.equal(unsaved.status, 409); assert.match(unsaved.json.error, /not been saved/);
    assert.equal((await put(ed, through())).status, 200);
    const r = await raw(ed, 'POST', '/api/render/record', { body: {} });
    assert.equal(r.status, 409); assert.equal(r.json.reason, 'check-fails');
    assert.ok(r.json.failures.some(f => f.check === 'collision'), 'and says what fails');
    const st = (await raw(ed, 'GET', '/api/render/status')).json;
    assert.equal(st.session.state, 'stopped', 'no render session was started'); assert.equal(st.job.state, 'idle');
    assert.ok(!existsSync(path.join(cwd, 'out', 'renders')), 'nothing was rendered');
    assert.equal((await raw(ed, 'GET', '/api/render/file/mp4')).status, 404);
    assert.equal((await raw(ed, 'POST', '/api/render/cancel', { body: {} })).json.job.state, 'idle');
  } finally { await ed.close(); }
});

test('startEditor: a directory that is not a scene pack, and a port in use, fail with a plain message', async () => {
  await assert.rejects(startEditor({ sceneDir: tmp, port: 0, cwd: tmp }), /not a scene pack/);
  const cwd = workDir('port'), ed = await startEditor({ sceneDir, port: 0, cwd });
  try { await assert.rejects(startEditor({ sceneDir, port: ed.port, cwd }), /port \d+ is in use/); } finally { await ed.close(); }
  await assert.rejects(raw(ed, 'GET', '/api/state'), /ECONNREFUSED/, 'closed means closed');
});

test('store helpers', () => {
  const cwd = workDir('store');
  assert.equal(flightBase('/a/b/falls-circuit.flight.json'), 'falls-circuit'); assert.equal(flightBase('x.json'), 'x');
  assert.equal(freeName(cwd, 'loop'), 'loop');
  writeFileSync(path.join(cwd, 'loop.flight.json'), '{}'); writeFileSync(path.join(cwd, 'loop-2.flight.json'), '{}');
  assert.equal(freeName(cwd, 'loop'), 'loop-3');
  const store = createStore({ cwd, defaultName: 'loop' });
  assert.equal(store.path, path.join(cwd, 'loop-3.flight.json')); assert.equal(store.load().exists, false);
  assert.throws(() => store.save({ version: 1 }), e => e.status === 422 && e.errors.length > 0);
  assert.ok(!existsSync(store.path));
});
