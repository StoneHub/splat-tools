// The editor's state: the flight being edited, what it compiles to, the latest check, the scrubber, undo, autosave.
// Views subscribe with app.on(event, fn) and never talk to each other.
//
//   events: doc (the flight or what it compiles to changed), report, u (scrubber), tool, sel, issue, tint, save, play
import { validateFlight, compileFlight } from '../src/path/compile.mjs';
import { clone, hasTrack, heightFn } from './flightdoc.mjs';
import { frac, inStretch, pointFractions } from './geom.mjs';

const K = 512, M = 360;       // samples along the path by distance, and by time

export function createApp({ pack, checker, file, api }) {
  const { scene, meta } = pack, listeners = new Map();
  const app = {
    scene, meta, pack, file, K, M,
    doc: null, compiled: null, errors: [], d: null,
    report: null, reportStale: true, reportLight: false, checkError: null, checkMs: 0,
    statusU: new Uint8Array(M), statusS: new Uint8Array(K),
    u: 0, playing: false, tool: 'edit', sel: null, issue: null, dragging: false,
    tint: null, blocked: null,                    // blocked: why the file cannot be edited (it does not parse or validate)
    save: { state: 'saved', message: '' },
    on(evt, fn) { for (const e of evt.split(' ')) { if (!listeners.has(e)) listeners.set(e, []); listeners.get(e).push(fn); } },
    emit(evt) { for (const fn of listeners.get(evt) ?? []) fn(); },
  };

  // ------------------------------------------------------------ compile and what the views draw from

  function derive(c, doc) {
    const sPts = Array.from({ length: K }, (_, i) => c.poseAtS(i / K));
    const uPts = Array.from({ length: M }, (_, i) => c.pose(i / M));
    const uTab = Float64Array.from({ length: 1025 }, (_, i) => (i === 1024 ? 1 : c.sAt(i / 1024)));
    const uOfS = s => {                                     // the time at which the camera is at path position s
      s = frac(s);
      let lo = 0, hi = 1023;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (uTab[mid] <= s) lo = mid; else hi = mid - 1; }
      const a = uTab[lo], b = uTab[lo + 1];
      return (lo + (b > a ? (s - a) / (b - a) : 0)) / 1024;
    };
    const groundRaw = Float32Array.from(sPts, q => scene.groundAt(q.p[0], q.p[2]));
    const xz = sPts.map(q => [q.p[0], q.p[2]]);
    const pointS = Array.isArray(doc.track.points) ? pointFractions(doc.track.points, xz) : null;
    return { sPts, uPts, xz, uOfS, groundRaw, pointS, length: c.length, sAt: u => c.sAt(u) };
  }

  function recompile(doc) {
    if (!hasTrack(doc)) return { compiled: null, d: null, errors: [] };
    const v = validateFlight(doc);
    if (!v.ok) return { compiled: null, d: null, errors: v.errors };
    try { const compiled = compileFlight(doc, scene); return { compiled, d: derive(compiled, doc), errors: [] }; }
    catch (e) { return { compiled: null, d: null, errors: [e.message] }; }
  }

  // ------------------------------------------------------------ check

  let checkRev = 0, lastLight = false;
  function requestCheck(light) {
    const rev = ++checkRev;
    lastLight = light;
    app.reportStale = true;
    if (!app.compiled) { app.report = null; app.checkError = null; app.statusU.fill(0); app.statusS.fill(0); app.emit('report'); return; }
    checker.check(app.doc, { light }, m => {
      app.checkMs = m.ms; app.reportLight = !!m.light;
      app.reportStale = rev !== checkRev;
      if (m.error) { app.checkError = m.error; app.report = null; }
      else { app.checkError = null; app.report = m.report; }
      if (app.issue) {                                       // keep the chosen problem chosen when it is still there
        const list = [...(app.report?.failures ?? []), ...(app.report?.warnings ?? [])];
        app.issue = list.find(f => f.check === app.issue.check && f.kind === app.issue.kind && Math.abs((f.uFrom ?? 0) - (app.issue.uFrom ?? 0)) < 0.08) ?? null;
      }
      paintStatus();
      app.emit('report');
    });
  }
  function paintStatus() {
    const r = app.report, d = app.d;
    app.statusU.fill(0); app.statusS.fill(0);
    if (!r || !d) return;
    const at = u => {
      for (const f of r.failures) if (inStretch(u, f.uFrom, f.uTo)) return 2;
      for (const f of r.warnings) if (inStretch(u, f.uFrom, f.uTo)) return 1;
      return 0;
    };
    for (let i = 0; i < M; i++) app.statusU[i] = at(i / M);
    for (let i = 0; i < K; i++) app.statusS[i] = at(d.uOfS(i / K));
  }

  // ------------------------------------------------------------ tint: where the camera cannot be, at its height

  let tintKey = '';
  function updateTint() {
    const h = app.doc?.height;
    if (!h) return;
    const value = app.d ? heightFn(app.doc)(app.d.sAt(app.u)) : (h.value ?? h.profile?.[0]?.[1] ?? 0);
    const step = scene.vox / 2, height = Math.round(value / step) * step;
    const key = `${h.mode}|${height.toFixed(4)}|${JSON.stringify(app.doc.limits ?? {})}`;
    if (key === tintKey) return;
    tintKey = key;
    checker.tint({ mode: h.mode, height, limits: app.doc.limits ?? {} }, m => {
      app.tint = { mask: m.mask, mode: h.mode, height, clearanceMin: m.clearanceMin };
      app.emit('tint');
    });
  }

  // ------------------------------------------------------------ the document, undo, autosave

  const history = [];
  let hi = -1, savedJson = null, saveTimer = null, saving = false, saveAgain = false;

  /** Replace the flight. `transient` is one step of a drag: not yet in the undo history, and checked lightly. */
  app.setDoc = (doc, { transient = false } = {}) => {
    const r = recompile(doc);
    if (transient && hasTrack(doc) && !r.compiled) return false;       // a drag never leaves a flight that does not compile
    app.doc = doc; app.compiled = r.compiled; app.d = r.d; app.errors = r.errors;
    if (app.sel && !selectionValid()) app.sel = null;
    requestCheck(transient);
    updateTint();
    app.emit('doc');
    return true;
  };
  const selectionValid = () => {
    const s = app.sel, d = app.doc;
    if (s.kind === 'point') return Array.isArray(d.track?.points) && s.index < d.track.points.length;
    if (s.kind === 'handle') return Array.isArray(d.height?.profile) && s.index < d.height.profile.length;
    return true;
  };
  /** Make the current flight an undo step and save it soon. */
  app.commit = () => {
    const j = JSON.stringify(app.doc);
    if (j !== history[hi]) { history.length = hi + 1; history.push(j); hi++; if (history.length > 300) { history.shift(); hi--; } }
    if (lastLight) requestCheck(false);                      // the drag ended: now the full check
    touchSave();
    app.emit('history');
  };
  /** One edit: fn gets a copy to change (or returns a new flight). */
  app.change = fn => {
    if (app.blocked) return;
    const d = clone(app.doc), r = fn(d);
    if (r === false) return;
    app.setDoc(r ?? d);
    app.commit();
  };
  app.canUndo = () => hi > 0;
  app.canRedo = () => hi < history.length - 1;
  const step = dir => {
    if (dir < 0 ? !app.canUndo() : !app.canRedo()) return;
    hi += dir;
    app.setDoc(JSON.parse(history[hi]));
    touchSave();
    app.emit('history');
  };
  app.undo = () => step(-1);
  app.redo = () => step(1);

  const setSave = (state, message = '', extra = {}) => { app.save = { state, message, ...extra }; app.emit('save'); };
  function touchSave() {
    clearTimeout(saveTimer);
    if (JSON.stringify(app.doc) === savedJson) return setSave('saved');
    if (!hasTrack(app.doc)) return setSave('empty', 'Nothing to save yet');
    setSave('dirty', 'Unsaved changes');
    saveTimer = setTimeout(() => app.saveNow(), 700);
  }
  /** Write the flight to its file now. `force` overwrites a file that changed on disk. */
  app.saveNow = async ({ force = false, keepalive = false } = {}) => {
    clearTimeout(saveTimer);
    if (app.blocked || !hasTrack(app.doc)) return false;
    const j = JSON.stringify(app.doc);
    if (j === savedJson && !force) { setSave('saved'); return true; }
    if (app.errors.length) { setSave('error', `Not saved: ${app.errors[0]}`); return false; }
    if (saving) { saveAgain = true; return false; }
    saving = true;
    setSave('saving', 'Saving');
    try {
      const r = await api.saveFlight(JSON.parse(j), { force, keepalive });
      savedJson = j;
      app.file = { ...app.file, path: r.path, name: r.name, exists: true };
      if (JSON.stringify(app.doc) === savedJson) setSave('saved'); else touchSave();
      return true;
    } catch (e) {
      if (e.reason === 'changed-on-disk') setSave('conflict', 'The file changed on disk', { disk: e.disk });
      else setSave('error', e.reason === 'name-taken' ? e.message : `Not saved: ${e.errors?.[0] ?? e.message}`);
      return false;
    } finally {
      saving = false;
      if (saveAgain) { saveAgain = false; touchSave(); }
    }
  };
  /** Take the version on disk instead of the editor's (after a conflict). It becomes an undo step, so nothing is lost. */
  app.loadFromDisk = async () => {
    const f = await api.loadFlight();
    if (!f.flight || f.problem) { setSave('error', `The file on disk cannot be loaded: ${f.problem ?? 'it is missing'}`); return; }
    savedJson = JSON.stringify(f.flight);
    app.setDoc(f.flight);
    app.commit();
  };
  app.isDirty = () => hasTrack(app.doc) && JSON.stringify(app.doc) !== savedJson;

  // ------------------------------------------------------------ scrubber, tools, selection

  app.setU = u => { app.u = frac(u); updateTint(); app.emit('u'); };
  app.setTool = t => { if (app.tool !== t) { app.tool = t; app.emit('tool'); } };
  app.select = sel => { app.sel = sel; app.emit('sel'); };
  app.setIssue = issue => { app.issue = issue; app.emit('issue'); };
  app.setPlaying = on => { if (app.playing !== on) { app.playing = on; app.emit('play'); } };
  app.seconds = () => app.u * (app.doc?.duration ?? 0);

  /** Start with this flight. `saved` says it is what the file holds. */
  app.open = (doc, { saved = false, blocked = null } = {}) => {
    app.blocked = blocked;
    savedJson = saved ? JSON.stringify(doc) : null;
    history.length = 0; hi = -1;
    app.setDoc(doc);
    history.push(JSON.stringify(doc)); hi = 0;
    setSave(saved ? 'saved' : hasTrack(doc) ? 'dirty' : 'empty', saved ? '' : 'Nothing to save yet');
    app.emit('history');
  };
  return app;
}
