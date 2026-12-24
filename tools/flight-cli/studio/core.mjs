// The studio's own state on top of the first editor's app (flight, undo, autosave, check): which mode the page is in
// (path or fly), the live monitor, playback, flying, and the three ways to make a path: views the loop passes
// through (the main one), an orbit round what the camera looks at, and a recorded flight.
// The page listens on the app's bus: app.on('mode' | 'rec' | 'fit' | 'note' | 'mon' | 'flycam' | 'view' | 'ov', fn).
//
// The monitor region shows the camera's view or the 3D overview (studio/overview.mjs): the splat from outside with
// the path drawn on it, where the path is shaped by dragging. The overview is the main editing view: a flight opens
// in it, and the page goes to it when a loop is first made.
//
// Views: until there is a loop, the views placed so far wait in the flight as `_views: [{ p, d }, ...]` (the format
// lets any top-level field starting with "_" through), so they are undone, redone and saved with it. The third view
// makes the loop and `_views` is dropped: from then on the track's points are the only truth, edited directly, and
// a further view is one more point put into the loop where the camera is.
import { validateFlight } from '../src/path/compile.mjs';
import { clone, hasTrack, heightFn, newFlight, orbitFlight } from '../editor/flightdoc.mjs';
import { frac } from '../editor/geom.mjs';
import { addPointAt, asPoints, isPoints, pointS, removePointAt, setPointHeight } from './pathedit.mjs';

const fmt = v => (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));

/** A pose to start flying from when there is no path: off to one side, clear of everything, looking at the middle. */
export function startPose(scene, fov = 60) {
  const b = scene.meta.bounds, sc = scene.scale, c = [(b[0][0] + b[0][1]) / 2, (b[2][0] + b[2][1]) / 2];
  const target = [c[0], scene.groundAt(c[0], c[1]) + 0.06 * sc, c[1]];
  let best = null;
  for (const r of [0.42, 0.28, 0.56]) for (const h of [0.14, 0.22, 0.07]) for (let k = 0; k < 16; k++) {
    const a = k / 16 * 2 * Math.PI, x = c[0] + r * sc * Math.cos(a), z = c[1] + r * sc * Math.sin(a), p = [x, scene.groundAt(x, z) + h * sc, z];
    const clear = Math.min(1, scene.clearance(p) / (0.08 * sc));
    const hit = scene.raycast(p, [target[0] - p[0], target[1] - p[1], target[2] - p[2]], 3 * sc);
    const score = clear + (Number.isFinite(hit) && hit > 0.1 * sc ? 1 : 0) - Math.abs(r - 0.42) - Math.abs(h - 0.14);
    if (!best || score > best.score) best = { score, p };
  }
  return { p: best.p, t: target, fov };
}

/** What a fit did, in plain sentences. The gap is named when the fit had to invent a real stretch. */
/** What to tell the user when a recording could not be made into a flight. The fit's own sentences are kept. */
export function fitFailure(error) {
  const text = String(error?.message ?? error), plain = !/\n/.test(text) && !/^flight "/.test(text);
  return plain ? `${text} You are still flying: record again when you are ready.`
    : `That recording could not be made into a path (${text.replace(/^[^\n]*\n\s*-\s*/, '').split('\n')[0]}). Fly a wider loop and record again. The path you had is unchanged.`;
}

export function fitSentences(stats, flight, scene) {
  const out = [];
  if (!stats) return out;
  const flown = Number.isFinite(stats.flownSeconds) ? `${stats.flownSeconds.toFixed(1)} s of flying` : 'the recording';
  out.push(`Made a ${flight.duration} s loop from ${flown}.`);
  const length = stats.length ?? 0, gap = stats.closeGap ?? 0;
  if (gap > Math.max(0.04 * length, 0.012 * (scene?.scale ?? 1))) out.push(`You stopped ${fmt(gap)} units short of where you started; the last stretch was filled in.`);
  for (const n of stats.notes ?? []) if (n && !out.includes(n)) out.push(n);
  return out;
}

/** One monitor the rest of the page talks to, whichever implementation is behind it. */
function monitorHost() {
  const subs = [];
  let cur = null, pose = null, aspect = 1.6;
  // setPose stays a plain replaceable property: while the 3D overview is on it takes this method over (it holds the
  // poses the page gives and shows its own), and puts it back when it stops.
  const host = {
    use(m) { const old = cur; cur = m; for (const [e, f] of subs) m.on(e, f); m.setAspect(aspect); if (pose) m.setPose(pose); old?.dispose(); },
    get current() { return cur; },
    on(e, f) { subs.push([e, f]); cur?.on(e, f); return host; },
    setPose(p) { pose = { p: [...p.p], t: [...p.t], fov: p.fov ?? 60 }; cur?.setPose(pose); },
    /** The pose on screen. While the overview is on, that is the overview's own camera, not the flight's. */
    get pose() { return pose; },
    setAspect(a) { aspect = a; cur?.setAspect(a); },
    get aspect() { return aspect; },
    get status() { return cur?.status ?? 'loading'; },
    get ready() { return cur?.ready; },
    stats: () => cur?.stats?.() ?? { fps: 0 },
    capture: o => { if (!cur) return Promise.reject(new Error('the monitor has not started')); return cur.capture(o); },
    dispose() { cur?.dispose(); cur = null; },
  };
  return host;
}

export function createStudio({ app, parts, server, els }) {
  const { scene } = app;
  const st = {
    app, scene, parts, server,
    mode: 'path',                       // 'path' | 'fly'
    monitor: monitorHost(),
    mon: { state: 'loading', progress: 0, rough: false, note: '', info: null },
    fly: null,
    rec: { active: false, startedAt: 0, closed: false, trail: [] },
    fit: null,                          // { stats, sentences, at } of the last recording that became the flight
    note: null,                         // { text, kind: 'info' | 'error' | 'good', at }: the message over the monitor
    intro: false,                       // the first-run card
    view: 'camera',                     // what the monitor region shows in path mode: 'camera' | 'overview'
    overview: null,                     // the 3D overview, once it has been asked for (it is on only in path mode)
  };
  const emit = e => app.emit(e);

  // ---------------------------------------------------------------- monitor
  const fov = () => { const f = app.doc?.fov; return Array.isArray(f) ? 60 : f ?? 60; };
  function useRough(note) {
    st.mon = { state: 'ready', progress: 100, rough: true, note, info: null };
    st.monitor.use(parts.createRoughMonitor({ el: els.monitor, scene, aspect: st.monitor.aspect }));
    // The overview's camera view was a second view of the monitor that just went: have it open one on this monitor.
    const inset = st.overview?.active ? st.overview.inset : null;
    if (inset?.visible) { inset.visible = false; inset.visible = true; }
    emit('mon');
  }
  function mountMonitor() {
    const splat = server.splat;
    if (parts.which.monitor !== 'real') return useRough('Rough preview from the point cloud (the live monitor is not in this build).');
    if (!splat?.url) return useRough(`Rough preview: ${String(splat?.problem ?? 'this scene has no splat file to show').replace(/[.\s]+$/, '')}.`);
    let m;
    try { m = parts.createMonitor({ el: els.monitor, splat: { url: splat.url, flip: splat.flip }, aspect: st.monitor.aspect }); }
    catch (e) { return useRough(`Rough preview: the live monitor could not start (${e.message}).`); }
    st.mon = { state: 'loading', progress: 0, rough: false, note: '', info: null };
    m.on('progress', p => { if (st.monitor.current === m) { st.mon.progress = Math.max(0, Math.min(100, Number(p?.percent ?? p) || 0)); emit('mon'); } });
    st.monitor.use(m);
    Promise.resolve(m.ready).then(info => {
      if (st.monitor.current !== m) return;
      st.mon = { state: 'ready', progress: 100, rough: false, note: '', info: info ?? null };
      emit('mon');
    }, e => { if (st.monitor.current === m) useRough(`Rough preview: the splat could not be drawn here (${e?.message ?? e}).`); });
    emit('mon');
  }

  /** The pose the page wants on screen in path mode. */
  const pathPose = () => (app.compiled ? app.compiled.pose(app.u) : null);
  function showPath() {
    if (st.mode !== 'path') return;
    const p = pathPose();
    if (p) st.monitor.setPose(p);
  }
  app.on('u doc', showPath);
  app.on('doc', () => {
    if (st.fit && !hasTrack(app.doc)) { st.fit = null; emit('fit'); }       // undone to before the loop: its notes go with it
    const size = app.compiled?.size ?? app.doc?.size ?? [1600, 1000];
    if (Math.abs(st.monitor.aspect - size[0] / size[1]) > 1e-9) { st.monitor.setAspect(size[0] / size[1]); emit('mon'); }
  });

  // ---------------------------------------------------------------- playback: the loop at its own duration
  let t0 = 0, u0 = 0, raf = 0;
  const tick = now => {
    raf = 0;
    if (!app.playing) return;
    if (!app.compiled || st.mode !== 'path') { app.setPlaying(false); return; }
    app.setU(frac(u0 + (now - t0) / 1000 / app.doc.duration));
    raf = requestAnimationFrame(tick);
  };
  const restart = () => { t0 = performance.now(); u0 = app.u; };
  app.on('play', () => { if (app.playing) { restart(); if (!raf) raf = requestAnimationFrame(tick); } });
  app.on('doc', () => { if (app.playing) restart(); });
  st.play = () => { if (app.compiled && st.mode === 'path') app.setPlaying(true); return app.playing; };
  st.pause = () => { app.setPlaying(false); return app.playing; };
  st.seek = u => { app.setPlaying(false); app.setU(u); };
  /** Choose one of the check's findings and go to where it is worst. */
  st.showIssue = f => {
    if (st.mode !== 'path') st.enterPath();
    app.setIssue(f ?? null);
    if (f?.worstAt) st.seek(f.worstAt.u); else if (f && f.uFrom !== undefined) st.seek(f.uFrom);
  };

  // ---------------------------------------------------------------- notes over the monitor
  let noteTimer = 0;
  st.say = (text, kind = 'info', ms = 9000) => {
    clearTimeout(noteTimer);
    st.note = text ? { text, kind, at: Date.now() } : null;
    if (text && ms) noteTimer = setTimeout(() => { st.note = null; emit('note'); }, ms);
    emit('note');
  };

  // ---------------------------------------------------------------- flying
  function ensureFly() {
    if (st.fly) return st.fly;
    const fly = parts.createFly({ monitor: st.monitor, scene, input: els.flyInput, fov });
    fly.on('closed', () => { if (st.rec.active && !st.rec.closed) { st.rec.closed = true; emit('rec'); } });
    // The gamepad's A button starts and stops a recording inside fly.mjs, which says so with its 'record' event.
    // (The stand-in has no such event; then only the page starts and stops.)
    try { fly.on('record', ({ active, samples } = {}) => { if (active && !st.rec.active) beginRec(); else if (!active && st.rec.active) st.recordEnded(samples); }); } catch { /* no such event */ }
    st.fly = fly;
    return fly;
  }
  let flyTimer = 0;
  function watchFly() {                                     // the camera marker, the trail and the recording clock
    clearInterval(flyTimer);
    if (st.mode !== 'fly') return;
    flyTimer = setInterval(() => {
      const fly = st.fly;
      if (!fly) return;
      const p = fly.state?.p;
      if (st.rec.active && p) {
        const last = st.rec.trail[st.rec.trail.length - 1];
        if (!last || Math.hypot(p[0] - last[0], p[2] - last[1]) > 0.004 * scene.scale) st.rec.trail.push([p[0], p[2]]);
      }
      emit('flycam');
    }, 80);
  }
  const beginRec = () => { st.rec = { active: true, startedAt: performance.now(), closed: false, trail: [] }; st.intro = false; emit('rec'); };

  /** Go to fly mode (to look around, or to record). The camera starts where the path's camera is. */
  st.enterFly = () => {
    if (st.mode === 'fly') return;
    app.setPlaying(false);
    const fly = ensureFly(), from = pathPose() ?? cameraPose() ?? fly.home?.() ?? startPose(scene, fov());
    st.mode = 'fly';
    syncOverview();                                          // the overview lets go of the monitor before the flying camera takes it
    fly.start({ ...from, fov: fov() });
    st.attend();
    emit('mode');
    watchFly();
  };
  /** Give the keys to the flying camera (after a click on a button took them away). */
  st.attend = () => {
    if (st.mode !== 'fly' || !st.fly) return;
    if (/^(BUTTON|INPUT)$/.test(document.activeElement?.tagName ?? '')) document.activeElement.blur();
    try { st.fly.attention = true; } catch { /* the stand-in has no such switch */ }
  };
  /** Back to the path. A recording in progress is dropped. */
  st.enterPath = () => {
    if (st.mode === 'path') return;
    if (st.rec.active || st.fly?.record.active) {
      st.rec = { active: false, startedAt: 0, closed: false, trail: [] };
      try { st.fly.record.stop(); } catch { /* nothing to stop */ }
      emit('rec');
      st.say(hasTrack(app.doc) ? 'The recording was dropped. The path is as it was.' : 'The recording was dropped.', 'info', 5000);
    }
    st.fly?.stop();
    st.mode = 'path'; st.intro = false;
    clearInterval(flyTimer);
    emit('mode');
    showPath();
    syncOverview();
  };
  st.recordStart = () => {
    st.enterFly();
    if (st.rec.active) return;
    st.say(null);
    if (!st.fly.record.active) st.fly.record.start();
    if (!st.rec.active) beginRec();
    st.attend();
  };
  /** Stop recording and make the flight from it. -> { ok, flight?, stats?, sentences?, error? } */
  st.recordStop = ({ discard = false } = {}) => {
    if (!st.rec.active && !st.fly?.record.active) return { ok: false, error: 'nothing is being recorded' };
    st.rec = { active: false, startedAt: 0, closed: false, trail: st.rec.trail };
    const samples = st.fly.record.stop() ?? [];
    emit('rec');
    if (discard) { st.rec.trail = []; emit('rec'); return { ok: true, discarded: true, samples: samples.length }; }
    try { return st.fitSamples(samples); }
    catch (e) { st.say(fitFailure(e), 'error', 0); return { ok: false, error: e.message, samples: samples.length }; }
  };
  /** A recording stopped by the gamepad inside fly.mjs: it hands the samples over in its event. */
  st.recordEnded = samples => {
    if (!st.rec.active) return;
    st.rec = { active: false, startedAt: 0, closed: false, trail: st.rec.trail };
    emit('rec');
    try { st.fitSamples(samples ?? []); } catch (e) { st.say(fitFailure(e), 'error', 0); }
  };

  /**
   * Camera samples -> the flight, as one undo step. Throws a plain sentence when they cannot make a loop.
   * @param {object[]} samples  [{ t, p, d }, ...]
   * @param {{ duration?: number, smooth?: number, fov?: number, name?: string, apply?: boolean }} [o]
   */
  st.fitSamples = (samples, { apply = true, ...o } = {}) => {
    if (app.blocked) throw new Error('This flight file has problems, so it cannot be replaced here.');
    const doc = app.doc ?? {}, options = { name: o.name ?? doc.name, fov: o.fov ?? fov(), base: doc };
    if (doc.fps !== undefined) options.fps = doc.fps;
    if (doc.size !== undefined) options.size = doc.size;
    for (const k of ['duration', 'smooth', 'maxPoints']) if (o[k] !== undefined) options[k] = o[k];
    const { flight, stats } = parts.fitFlight(samples, scene, options);
    delete flight._views;
    const v = validateFlight(flight);
    if (!v.ok) throw new Error(`The fit made a flight that is not valid: ${v.errors[0]}`);
    const sentences = fitSentences(stats, flight, scene);
    if (!apply) return { ok: true, applied: false, flight, stats, sentences };
    const had = hasTrack(app.doc);
    app.change(() => flight);
    st.fit = { stats, sentences, at: Date.now() };
    st.rec.trail = [];
    emit('fit');
    if (!had) st.view = 'overview';                          // a first loop: on to where it is shaped
    st.enterPath();
    syncOverview();
    app.setU(0);
    // The note over the monitor stays short; every sentence is in the Check list under "The last recording".
    const head = sentences.slice(0, 2), more = sentences.length - head.length;
    st.say(`${head.join(' ')}${more > 0 ? ` ${more} more note${more > 1 ? 's' : ''} under Check.` : ''}${had ? ' Undo brings the old path back.' : ''}`, 'good', 14000);
    st.play();
    return { ok: true, applied: true, flight, stats, sentences };
  };

  // ---------------------------------------------------------------- views: from nothing to the first loop
  const r4 = v => Math.round(v * 1e4) / 1e4;
  const shotOf = pose => {
    const d = [pose.t[0] - pose.p[0], pose.t[1] - pose.p[1], pose.t[2] - pose.p[2]], n = Math.hypot(d[0], d[1], d[2]) || 1;
    return { p: pose.p.map(r4), d: d.map(v => r4(v / n)) };
  };
  /**
   * The flight's camera as the page means it: the flying camera in fly mode, the camera at the playhead otherwise.
   * (Not always what the monitor shows: in the overview the monitor has the overview's own camera.)
   */
  const cameraPose = () => (st.overview?.active ? pathPose() : st.monitor.pose ?? pathPose());
  st.cameraPose = cameraPose;
  /** The views waiting to become a loop, in order: [{ p, d }, ...]. Empty once there is a loop. */
  st.views = () => (!hasTrack(app.doc) && Array.isArray(app.doc?._views) ? app.doc._views : []);
  const nearestS = p => {
    const pts = app.d.sPts;
    let best = 0, bd = Infinity;
    for (let i = 0; i < pts.length; i++) { const q = pts[i].p, dd = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2; if (dd < bd) { bd = dd; best = i; } }
    return best / pts.length;
  };
  /** Keep these views until there are three; the third makes the loop through them. One undo step. */
  function setViews(views) {
    if (app.blocked) throw new Error('This flight file has problems, so it cannot be changed here.');
    const doc = app.doc ?? newFlight({ name: app.file.name, scale: scene.scale, unitsPerMeter: scene.meta.unitsPerMeter });
    if (views.length < 3) {
      const next = clone(doc);
      if (views.length) next._views = views; else delete next._views;
      app.change(() => next);
      st.fit = null; emit('fit');
      return { ok: true, views: views.length, hasPath: false, needed: 3 - views.length };
    }
    const options = { name: doc.name, fov: fov(), base: doc };
    for (const k of ['fps', 'size', 'duration']) if (doc[k] !== undefined) options[k] = doc[k];
    const { flight, stats } = parts.flightFromShots(views, scene, options);
    const next = { ...flight }, v = validateFlight(next);
    delete next._views;                                      // the loop's own points carry on from here
    if (!v.ok) throw new Error(`The views made a flight that is not valid: ${v.errors[0]}`);
    app.change(() => next);
    const sentences = [`A loop through ${views.length} views.`, ...(stats?.notes ?? []).filter(Boolean)];
    st.fit = { stats, sentences, at: Date.now(), title: 'The loop through your views' };
    emit('fit');
    return { ok: true, views: views.length, hasPath: !!app.compiled, needed: 0, flight: next, stats, sentences };
  }
  /**
   * A view placed into the loop that exists: one more track point where the camera is, at the camera's height.
   * Every other point keeps its place and its height, and the timeline's curves are left as they are. A circle
   * becomes a track of points first (it has none to add to). One undo step.
   */
  function insertView(pose) {
    if (app.blocked) throw new Error('This flight file has problems, so it cannot be changed here.');
    const orig = app.doc, p = pose.p, s = nearestS(p), wasCircle = !isPoints(orig), base = clone(asPoints(orig));
    delete base._views;                                      // left over in a file from before: the points are the truth now
    const r = addPointAt(base, s, [p[0], p[2]]);
    if (!r) throw new Error('A point of the path is already here. Move the camera first.');
    const undo = why => { app.setDoc(orig); throw new Error(why); };
    if (!app.setDoc(r.doc, { transient: true })) throw new Error('A point cannot be added here: the path would not hold together.');
    // its height: what the camera has, in the flight's own measure (above the ground under the new path, or a level)
    const at = pointS(r.doc)[r.index], ground = app.compiled.poseAtS(at).p[1] - heightFn(r.doc)(at);
    const h = setPointHeight(r.doc, r.index, r.doc.height.mode === 'aboveGround' ? p[1] - ground : p[1]);
    const v = validateFlight(h.doc);
    if (!v.ok) undo(`A point cannot be added here: ${v.errors[0]}`);
    if (!app.setDoc(h.doc, { transient: true })) undo('A point cannot be added here: the path would not hold together.');
    app.commit();
    app.select({ kind: 'point', index: r.index });
    return { ok: true, inserted: true, index: r.index, points: h.doc.track.points.length, wasCircle, hasPath: true, views: 0, needed: 0 };
  }
  /**
   * Add a view: where the camera is and which way it looks (the page's camera unless a pose is given). Until there
   * is a loop the views are kept, and the third makes the loop through them. Once there is a loop, the view becomes
   * one more point of it.
   */
  st.addView = (pose = cameraPose()) => {
    if (!pose) throw new Error('The monitor has no camera yet.');
    st.intro = false;
    if (hasTrack(app.doc) && app.compiled) {
      const r = insertView(pose);
      emit('rec');
      st.say(`${r.wasCircle ? 'The circle became a path of points, and one was added' : 'A point was added to the loop'} where the camera is, at its height (point ${r.index + 1} of ${r.points}). The rest of the loop is as it was.`, 'good', 8000);
      return r;
    }
    const shot = shotOf(pose), views = st.views().map(v => ({ p: [...v.p], d: [...v.d] }));
    const same = views.findIndex(v => Math.hypot(v.p[0] - shot.p[0], v.p[1] - shot.p[1], v.p[2] - shot.p[2]) < 0.01 * scene.scale);
    if (same >= 0) throw new Error(`View ${same + 1} is already here. Move the camera first.`);
    views.push(shot);
    const r = setViews(views), n = views.length;
    emit('rec');
    if (r.hasPath) {
      st.firstLoop();
      st.say(`A loop through your ${n} views. Shape it here: drag a point, drag its diamond for height, click the path to add one. Fly (F) and press V to add a view from the camera.`, 'good', 14000);
    } else st.say(`View ${n} added. ${n === 1 ? 'Two more make' : 'One more makes'} a loop.`, 'info', 9000);
    return { ...r, index: n - 1, inserted: false };
  };
  /**
   * Take a view out (the last one unless an index is given). Before there is a loop that is one of the waiting views;
   * once there is a loop it is one of its points.
   */
  st.removeView = index => {
    if (hasTrack(app.doc) && app.compiled) {
      if (app.blocked) throw new Error('This flight file has problems, so it cannot be changed here.');
      if (!isPoints(app.doc)) throw new Error('This loop is a circle: it has a centre and a radius, not points. Drag those in the overview.');
      const n = app.doc.track.points.length, i = index ?? (app.sel?.kind === 'point' ? app.sel.index : n - 1);
      if (!Number.isInteger(i) || i < 0 || i >= n) throw new Error(`There is no point ${i + 1}; the loop has ${n}.`);
      const next = removePointAt(app.doc, i);
      if (!next) throw new Error('A closed path needs at least three points.');
      delete next._views;
      const v = validateFlight(next);
      if (!v.ok) throw new Error(`That point cannot be removed: ${v.errors[0]}`);
      if (!app.setDoc(next, { transient: true })) throw new Error('That point cannot be removed: the path would not hold together without it.');
      app.commit(); app.select(null);
      st.say(`Point ${i + 1} removed. The loop has ${n - 1} points.`, 'info', 6000);
      return { ok: true, removed: i, points: n - 1, hasPath: true, views: 0, needed: 0 };
    }
    const views = st.views().map(v => ({ p: [...v.p], d: [...v.d] })), i = index ?? views.length - 1;
    if (!views.length) throw new Error('There are no views yet.');
    if (!Number.isInteger(i) || i < 0 || i >= views.length) throw new Error(`There is no view ${i + 1}; there are ${views.length}.`);
    views.splice(i, 1);
    const r = setViews(views), n = views.length;
    emit('rec');
    st.say(n === 0 ? 'No views left.' : `${n === 1 ? 'One view' : 'Two views'} left. ${n === 1 ? 'Two more make' : 'One more makes'} a loop.`, 'info', 7000);
    return { ...r, removed: i };
  };
  /**
   * An orbit round a subject, through where the camera is: the subject is what the monitor's camera looks at (the
   * first solid thing in the middle of the picture) unless a target is given.
   */
  st.orbitSubject = ({ target = null, radius = null, height = null } = {}) => {
    if (app.blocked) throw new Error('This flight file has problems, so it cannot be changed here.');
    // From the overview with no path yet there is no flight camera: the subject is then what the overview looks at.
    const outside = !!st.overview?.active && !pathPose();
    const sc = scene.scale, b = scene.meta.bounds, pose = (outside ? st.monitor.pose : cameraPose()) ?? startPose(scene, fov()), shot = shotOf(pose), p = shot.p;
    let t = target, found = !!target;
    if (!t) {
      const hit = scene.raycast(p, shot.d, 4 * sc);
      if (Number.isFinite(hit) && hit > 0.02 * sc && hit < 3.99 * sc) { t = [p[0] + shot.d[0] * hit, p[1] + shot.d[1] * hit, p[2] + shot.d[2] * hit]; found = true; }
      else { const cx = (b[0][0] + b[0][1]) / 2, cz = (b[2][0] + b[2][1]) / 2; t = [cx, scene.groundAt(cx, cz) + 0.06 * sc, cz]; }
    }
    let r = radius ?? Math.hypot(p[0] - t[0], p[2] - t[2]);
    const through = radius === null && r > 0.03 * sc && !outside;
    if (outside && radius === null) r = 0;
    if (!(r > 0.03 * sc)) r = 0.25 * sc;
    const base = clone(app.doc ?? newFlight({ name: app.file.name, scale: sc, unitsPerMeter: scene.meta.unitsPerMeter }));
    delete base._views; delete base.speed?.slow;
    const next = orbitFlight(base, { center: [t[0], t[2]], radius: r, startDeg: through ? Math.atan2(p[2] - t[2], p[0] - t[0]) * 180 / Math.PI : 0, targetY: t[1] });
    next.height = { mode: 'absolute', value: Math.round((height ?? (through ? p[1] : t[1] + 0.25 * r)) * 100) / 100 };
    const v = validateFlight(next);
    if (!v.ok) throw new Error(`The orbit is not a valid flight: ${v.errors[0]}`);
    const had = hasTrack(app.doc);
    app.change(() => next);
    st.fit = null; emit('fit');
    st.intro = false;
    if (!had) st.firstLoop(); else st.enterPath();
    app.setU(0);
    st.say(`${found ? 'An orbit round what the camera was looking at' : 'Nothing solid was in the middle of the picture, so this is an orbit round the middle of the scene'}${through ? ', starting where the camera was' : ''}. Drag its centre and its radius here; height, tilt and speed are on the timeline.${had ? ' Undo brings the old path back.' : ''}`, 'good', 12000);
    st.play();
    return { ok: true, flight: next, target: t.map(r4), radius: r4(r), foundSubject: found };
  };

  // ---------------------------------------------------------------- camera view or 3D overview
  // st.view is what path mode shows. The overview itself is on only in path mode: the flying camera needs the
  // monitor to itself, so going flying stops it and coming back starts it again where it was.
  function syncOverview() {
    const want = st.mode === 'path' && st.view === 'overview';
    if (want && !st.overview) {
      // It is given the page's monitor (it reaches the real one through monitor.current) and the first editor's app.
      st.overview = parts.createOverview({ monitor: st.monitor, app, el: els.overview });
      try { st.overview.on('state', () => emit('ov')); } catch { /* no such event */ }
    }
    const ov = st.overview;
    if (want && !ov.active) { els.overview.hidden = false; emit('ovlayout'); ov.start(); emit('view'); }
    else if (!want && ov?.active) { ov.stop(); els.overview.hidden = true; showPath(); emit('view'); }
  }
  /** What the monitor region shows in path mode: 'camera' (what the camera sees) or 'overview' (the scene and path from outside). */
  st.setView = view => {
    if (view !== 'camera' && view !== 'overview') throw new Error(`There is no "${view}" view: it is "camera" or "overview".`);
    if (view !== st.view) { st.view = view; syncOverview(); emit('view'); }
    return st.view;
  };
  /** A loop was just made where there was none: leave fly mode and show it in the overview, where it is shaped. */
  st.firstLoop = () => {
    st.view = 'overview';
    if (st.mode !== 'path') st.enterPath(); else syncOverview();
    emit('view');
  };
  /** Put the whole scene, or the path, in the overview's picture. */
  st.frameOverview = (what = 'path') => {
    if (st.mode !== 'path') throw new Error('The overview is not shown while flying. Go back to the path first (Esc).');
    st.setView('overview');
    if (typeof st.overview.frame !== 'function') throw new Error('The 3D overview is not in this build.');
    st.overview.frame(what === 'scene' || !app.compiled ? 'scene' : 'path');
    return st.overview.camera ?? null;
  };

  st.start = () => { mountMonitor(); };
  st.fov = fov;
  st.pathPose = pathPose;
  return st;
}
