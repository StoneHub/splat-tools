// Every action in the studio is a command here: { name, title, description, inputSchema, readOnly, run(args) }.
// Buttons (data-cmd), keyboard shortcuts, window.flightStudio.run(name, args) and WebMCP (studio/webmcp.mjs) all
// call the same commands, so nothing is reachable only with a pointer. A command returns JSON an agent can act on,
// and throws an Error with a plain sentence when it cannot do what was asked.
//
//   agent: true      offered to agents as a WebMCP tool (the rest only move the page's own furniture)
//   consequential    starts something outside the page (a render) that takes minutes and writes files
import { compileFlight, validateFlight } from '../src/path/compile.mjs';
import { clone, convertHeightMode, hasTrack, heightFn } from '../editor/flightdoc.mjs';
import { frac, round } from '../editor/geom.mjs';
import { CURVES, addKey, addSlow, curveKeys, flattenCurve, moveKey, removeKey, removeSlow, setSlow, shiftCurve } from './curves.mjs';
import { panSupported, toEditableLook } from './look.mjs';
import { addPointAt, heightGrips, isPoints, movePointTo, pointS, removePointAt, setPointHeight } from './pathedit.mjs';
import { fixesOf, issuesOf } from './panels.mjs';
import { issueSentence, issueTitle, issueWhen } from '../editor/checktext.mjs';

const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const NUM = { type: 'number' }, INT = { type: 'integer', minimum: 0 }, BOOL = { type: 'boolean' };
const TRACK = { type: 'string', enum: ['height', 'tilt', 'pan'], description: 'Which curve of the timeline' };
const SECONDS = { type: 'number', minimum: 0, description: 'A time in the loop, in seconds from its start' };
const VEC3 = { type: 'array', items: NUM, minItems: 3, maxItems: 3 };

/** Check args against a command's schema (the small part of JSON Schema used here). -> the first problem, or null */
export function schemaProblem(schema, value, where = 'input') {
  if (!schema) return null;
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  const want = schema.type;
  if (want === 'integer' ? !Number.isInteger(value) : want === 'number' ? !(type === 'number' && Number.isFinite(value)) : want && type !== want) return `${where}: expected ${want === 'integer' ? 'a whole number' : want === 'number' ? 'a number' : want === 'object' ? 'an object' : want === 'array' ? 'a list' : want === 'boolean' ? 'true or false' : `a ${want}`}, got ${JSON.stringify(value) ?? type}`;
  if (schema.enum && !schema.enum.includes(value)) return `${where}: expected one of ${schema.enum.join(', ')}, got ${JSON.stringify(value)}`;
  if (schema.minimum !== undefined && value < schema.minimum) return `${where}: must be at least ${schema.minimum}, got ${value}`;
  if (schema.maximum !== undefined && value > schema.maximum) return `${where}: must be at most ${schema.maximum}, got ${value}`;
  if (want === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${where}: needs at least ${schema.minItems} items, got ${value.length}`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${where}: takes at most ${schema.maxItems} items, got ${value.length}`;
    if (schema.items) for (let i = 0; i < value.length; i++) { const p = schemaProblem(schema.items, value[i], `${where}[${i}]`); if (p) return p; }
  }
  if (want === 'object') {
    for (const k of schema.required ?? []) if (value[k] === undefined) return `${where}: "${k}" is required`;
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties?.[k];
      if (!sub) { if (schema.additionalProperties === false) return `${where}: unknown field "${k}". Allowed: ${Object.keys(schema.properties ?? {}).join(', ') || 'none'}`; continue; }
      if (v === undefined) continue;
      const p = schemaProblem(sub, v, where === 'input' ? k : `${where}.${k}`);
      if (p) return p;
    }
  }
  return null;
}

export function createCommands(st, ui = {}) {
  const app = st.app, { scene } = app;
  const fail = message => { throw new Error(message); };
  const needPath = () => { if (!app.compiled) fail(hasTrack(app.doc) ? `The flight is not valid: ${app.errors[0] ?? 'it does not compile'}` : 'There is no path yet. Make one with orbit_subject, with three views (fly_to then add_view), by flying it (record_start, record_stop), or send one with set_flight or fit_path.'); };
  const needPoints = () => { if (!isPoints(app.doc)) fail('This track is a circle: it has a centre and a radius (set_circle), not points.'); return app.doc.track.points; };
  const needEdit = () => { if (app.blocked) fail(`This flight file cannot be edited here: ${app.blocked.problem}`); };
  const uOfSeconds = t => frac(t / app.doc.duration);
  const sOfSeconds = t => Math.min(0.9999, app.d.sAt(Math.min(0.99999, Math.max(0, t / app.doc.duration))));
  const secondsOfS = s => round(app.d.uOfS(s) * app.doc.duration, 3);

  /** The full check of the flight as it is now (not the quick one made while something is dragged). */
  const checked = () => new Promise(resolve => {
    const done = () => !app.compiled || app.checkError || (app.report && !app.reportStale && !app.reportLight);
    if (done()) return resolve(app.report);
    let n = 0;
    const timer = setInterval(() => { if (done() || ++n > 600) { clearInterval(timer); resolve(app.report); } }, 25);
  });
  const verdict = r => (r ? { ok: r.ok, problems: r.failures.length, warnings: r.warnings.length } : null);
  const describe = ([f, failing], index) => ({ index, level: failing ? 'problem' : 'warning', check: f.check, kind: f.kind, title: issueTitle(f, failing), when: issueWhen(f, app.doc.duration),
    sentence: issueSentence(f, failing, app.report.limits) || f.message, fromSeconds: f.uFrom === undefined ? null : round(f.uFrom * app.doc.duration, 2), toSeconds: f.uTo === undefined ? null : round(f.uTo * app.doc.duration, 2),
    worstSeconds: f.worstAt ? round(f.worstAt.u * app.doc.duration, 2) : null, fixes: fixesOf(app, f, failing).map((x, fix) => ({ fix, label: x.label })) });
  /** One edit as one undo step; the answer carries the check that follows. */
  const edit = async (next, extra = {}) => {
    needEdit();
    if (next === null || next === undefined) fail('That change is not possible here.');
    const v = validateFlight(next);
    if (!v.ok) fail(`That would make the flight invalid: ${v.errors[0]}`);
    app.change(() => next);
    return { ok: true, ...extra, check: verdict(await checked()), canUndo: app.canUndo() };
  };
  const status = () => ({ mode: st.mode, playing: app.playing, seconds: app.compiled ? round(app.u * app.doc.duration, 3) : 0, duration: app.doc?.duration ?? null, hasPath: !!app.compiled,
    recording: st.rec.active, views: st.views().length, view: st.view, overview: !!st.overview?.active, selection: app.sel ?? null, saved: app.save.state, canUndo: app.canUndo(), canRedo: app.canRedo() });

  const list = [
    // ------------------------------------------------------------ reading
    { name: 'get_scene', agent: true, readOnly: true, title: 'Read the scene',
      description: 'The scene this studio has open: its name, size and bounds in flight world (Y up, units are scene units), landmarks, and whether the live splat or a rough point preview is on the monitor.',
      inputSchema: obj(),
      run: () => ({ name: scene.meta.name, dir: st.server.scene.dir, scale: scene.scale, bounds: { x: scene.meta.bounds[0], y: scene.meta.bounds[1], z: scene.meta.bounds[2] }, unitsPerMeter: scene.meta.unitsPerMeter ?? null,
        splats: scene.meta.splats, landmarks: scene.meta.landmarks ?? [], world: 'Y is up. A track is drawn on the top map in x and z. Field of view is horizontal, in degrees.',
        monitor: { state: st.mon.state, live: !st.mon.rough, note: st.mon.note || null, renderer: st.mon.info?.renderer ?? null }, panCurves: panSupported(), parts: st.parts.which }) },
    { name: 'get_flight', agent: true, readOnly: true, title: 'Read the flight',
      description: 'The flight being edited (the .flight.json object; see docs/contracts.md), its file, and the page state: mode (path or fly), playhead, whether it is saved.',
      inputSchema: obj(),
      run: () => ({ file: { path: app.file.path, exists: !!app.file.exists, saved: app.save.state }, flight: hasTrack(app.doc) ? app.doc : null, draft: hasTrack(app.doc) ? undefined : app.doc, valid: app.errors.length === 0 && !app.blocked,
        errors: app.blocked ? [app.blocked.problem, ...(app.blocked.errors ?? [])] : app.errors, length: app.compiled ? round(app.compiled.length, 3) : null, frames: app.compiled?.frames ?? null,
        size: app.compiled?.size ?? null, lastRecording: st.fit ? { stats: st.fit.stats, sentences: st.fit.sentences } : null, ...status() }) },
    { name: 'get_state', agent: true, readOnly: true, title: 'Read the page state', description: 'Mode (path or fly), playing, playhead time, selection, recording, save state, undo and redo.', inputSchema: obj(), run: status },
    { name: 'check_flight', agent: true, readOnly: true, title: 'Check the flight',
      description: 'Run the check on the flight as it is now: the same verdict and numbers as `flight check --json`. Each finding comes with its time span and the one-click fixes apply_fix can make. Pass samples: true for the per-moment samples too.',
      inputSchema: obj({ samples: { ...BOOL, description: 'Include the per-moment samples (large)' } }),
      async run({ samples = false } = {}) {
        if (app.blocked || !app.compiled) return { ok: false, error: app.blocked ? app.blocked.problem : hasTrack(app.doc) ? 'the flight is not valid' : 'there is no path yet', errors: app.blocked?.errors ?? app.errors };
        const r = await checked();
        if (!r) return { ok: false, error: app.checkError ?? 'the check did not finish' };
        const { samples: all, ...rest } = r;
        return { ...rest, ...(samples ? { samples: all } : {}), findings: issuesOf(app).map(describe) };
      } },
    { name: 'get_view', agent: true, readOnly: true, title: 'Get a picture of the view',
      description: 'A JPEG as a data URL. what "camera" (the default) is what the flight’s camera sees at the playhead, or the flying camera in fly mode; use seek first to choose the moment. what "overview" is the scene from outside with the path, its points and the camera drawn on it, as the 3D overview shows it (set_view_mode first).',
      inputSchema: obj({ width: { type: 'integer', minimum: 64, maximum: 1920, description: 'Width in pixels (default 480)' }, what: { type: 'string', enum: ['camera', 'overview'] } }),
      async run({ width = 480, what = 'camera' } = {}) {
        const ov = st.overview?.active ? st.overview : null;
        if (what === 'overview' && !ov) fail('The overview is not on. Run set_view_mode with mode "overview" first, in path mode.');
        const pose = what === 'overview' ? ov.pose ?? st.monitor.pose : st.cameraPose();
        if (!pose) fail(what === 'camera' && ov ? 'There is no path yet, so there is no camera view. Ask for what: "overview".' : 'There is nothing on the monitor yet.');
        if (st.monitor.ready) await Promise.race([Promise.resolve(st.monitor.ready).catch(() => {}), new Promise(r => setTimeout(r, 60000))]);
        let blob;
        if (ov && what === 'camera') {                       // the monitor has the overview's camera: lend it the flight's for one picture
          ov.stop();
          try { blob = await st.monitor.capture({ width }); } finally { ov.start(); }
        } else blob = await st.monitor.capture({ width });
        if (what === 'overview' && ov.el?.width) {            // the overview's drawing sits exactly over the picture: lay it on
          const img = await createImageBitmap(blob), c = document.createElement('canvas');
          c.width = img.width; c.height = img.height;
          const g = c.getContext('2d');
          g.drawImage(img, 0, 0); g.drawImage(ov.el, 0, 0, c.width, c.height);
          blob = await new Promise((ok, no) => c.toBlob(b => (b ? ok(b) : no(new Error('the picture could not be made'))), 'image/jpeg', 0.85));
        }
        const dataUrl = await new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = () => no(new Error('the picture could not be read')); fr.readAsDataURL(blob); });
        return { dataUrl, type: blob.type || 'image/jpeg', bytes: blob.size, width, what, mode: st.mode, seconds: status().seconds, pose, live: !st.mon.rough };
      } },
    { name: 'export_status', agent: true, readOnly: true, title: 'Read the export status',
      description: 'How the recording started by export_video is going: state (idle, starting, rendering, encoding, done, error, cancelled), frames done, and the finished files with their sizes.',
      inputSchema: obj(), run: () => ui.exporter.status() },

    // ------------------------------------------------------------ the flight as a whole
    { name: 'set_flight', agent: true, title: 'Set the flight',
      description: 'Replace the flight with this .flight.json object, as one undo step. It is validated first; the answer carries the check verdict. The page saves it to its file shortly after.',
      inputSchema: obj({ flight: { type: 'object', description: 'A version-1 flight (docs/contracts.md, "Flight file")' } }, ['flight']),
      async run({ flight }) {
        needEdit();
        const v = validateFlight(flight);
        if (!v.ok) return { ok: false, errors: v.errors };
        try { compileFlight(flight, scene); } catch (e) { return { ok: false, errors: [e.message] }; }
        st.enterPath();
        return edit(clone(flight));
      } },
    { name: 'fit_path', agent: true, title: 'Fit a path from camera samples',
      description: 'Turn a list of camera samples (a hand-flown or computed rough loop) into a smooth looping flight and make it the flight, as one undo step. samples: [{ t: seconds, p: [x, y, z], d: [dx, dy, dz] }, ...] with t increasing, p the camera position and d the look direction, in flight world. Pass apply: false to get the flight back without changing anything.',
      inputSchema: obj({ samples: { type: 'array', minItems: 4, items: obj({ t: NUM, p: VEC3, d: VEC3 }, ['t', 'p', 'd']) }, duration: { type: 'number', minimum: 1, maximum: 600, description: 'Loop length in seconds (default: the flown time)' },
        smooth: { type: 'number', minimum: 0, maximum: 1, description: '0 keeps every wobble, 1 irons out the most (default 0.5)' }, fov: { type: 'number', minimum: 5, maximum: 150 }, name: { type: 'string' }, apply: BOOL }, ['samples']),
      async run({ samples, apply = true, ...o }) {
        needEdit();
        const r = st.fitSamples(samples, { ...o, apply });
        return apply ? { ...r, check: verdict(await checked()) } : r;
      } },
    { name: 'apply_fix', agent: true, title: 'Apply one of the check’s fixes',
      description: 'Apply a fix that check_flight listed for a finding, as one undo step. issue and fix are the numbers from check_flight (findings[].index and findings[].fixes[].fix).',
      inputSchema: obj({ issue: { ...INT, description: 'findings[].index from check_flight' }, fix: { ...INT, description: 'fixes[].fix of that finding (default 0)' } }, ['issue']),
      async run({ issue, fix = 0 }) {
        needEdit(); needPath();
        await checked();
        const found = issuesOf(app)[issue];
        if (!found) fail(`There is no finding ${issue}. check_flight lists ${issuesOf(app).length}.`);
        const x = fixesOf(app, found[0], found[1])[fix];
        if (!x) fail(`Finding ${issue} has no fix ${fix}.`);
        return edit(x.apply(), { applied: x.label });
      } },
    { name: 'undo', agent: true, title: 'Undo', description: 'Take back the last change to the flight.', inputSchema: obj(), key: '⌘Z',
      run: () => { const can = app.canUndo(); if (can) app.undo(); return { ok: can, ...status() }; } },
    { name: 'redo', agent: true, title: 'Redo', description: 'Redo the change that was just undone.', inputSchema: obj(), key: '⇧⌘Z',
      run: () => { const can = app.canRedo(); if (can) app.redo(); return { ok: can, ...status() }; } },
    { name: 'save', agent: true, title: 'Save now', description: 'Write the flight to its file now (the page also saves by itself a moment after each change). force: true overwrites a file that changed on disk.', inputSchema: obj({ force: BOOL }), key: '⌘S',
      async run({ force = false } = {}) { const ok = await app.saveNow({ force }); return { ok, state: app.save.state, message: app.save.message || null, path: app.file.path }; } },

    // ------------------------------------------------------------ playhead
    { name: 'seek', agent: true, title: 'Move the playhead',
      description: 'Move the playhead to a time in the loop (seconds), a frame number, or a fraction u of the loop. Playback pauses. The monitor shows the camera view there; the answer carries the camera pose.',
      inputSchema: obj({ seconds: SECONDS, frame: INT, u: { type: 'number', minimum: 0, maximum: 1 } }),
      run({ seconds, frame, u } = {}) {
        needPath(); st.enterPath();
        st.seek(u !== undefined ? frac(u) : frame !== undefined ? frac(frame / app.compiled.frames) : uOfSeconds(seconds ?? 0));
        return { ...status(), u: app.u, pose: app.compiled.pose(app.u) };
      } },
    { name: 'play', agent: true, title: 'Play', description: 'Play the loop on the monitor in real time. It always loops.', inputSchema: obj(), run: () => { needPath(); st.enterPath(); st.play(); return status(); } },
    { name: 'pause', agent: true, title: 'Pause', description: 'Pause playback.', inputSchema: obj(), run: () => { st.pause(); return status(); } },
    { name: 'toggle_play', title: 'Play or pause', description: 'Play when paused, pause when playing.', inputSchema: obj(), key: 'Space', run: () => { if (app.playing) st.pause(); else if (app.compiled && st.mode === 'path') st.play(); return status(); } },
    { name: 'step', title: 'Step frames', description: 'Move the playhead by a number of frames (negative goes back).', inputSchema: obj({ frames: { type: 'integer' } }, ['frames']), key: '← →',
      run({ frames }) { needPath(); st.seek(app.u + frames / app.compiled.frames); return status(); } },

    // ------------------------------------------------------------ settings that are not curves
    { name: 'set_settings', agent: true, title: 'Change settings',
      description: 'Change settings that are not curves, as one undo step: name, duration (seconds), fov (horizontal degrees), emptyBackground, look ("ahead" or "subject"), lead (fraction of the path the camera aims ahead, 0.01 to 0.5), target ([x, y, z] of the subject), heightMode ("aboveGround" or "absolute"; the camera stays where it is), heightSmooth (0 to 0.25).',
      inputSchema: obj({ name: { type: 'string' }, duration: { type: 'number', minimum: 0.5, maximum: 600 }, fov: { type: 'number', minimum: 5, maximum: 150 }, emptyBackground: BOOL, look: { type: 'string', enum: ['ahead', 'subject'] },
        lead: { type: 'number', minimum: 0.01, maximum: 0.5 }, target: VEC3, heightMode: { type: 'string', enum: ['aboveGround', 'absolute'] }, heightSmooth: { type: 'number', minimum: 0, maximum: 0.25 } }),
      run(a = {}) {
        needEdit();
        let d = clone(app.doc);
        if (a.name !== undefined) { if (!a.name.trim()) fail('The name cannot be empty.'); d.name = a.name.trim(); }
        if (a.duration !== undefined) d.duration = round(a.duration, 2);
        if (a.fov !== undefined) d.fov = round(a.fov, 1);
        if (a.emptyBackground !== undefined) { if (a.emptyBackground) d.emptyBackground = true; else delete d.emptyBackground; }
        if (a.look !== undefined && a.look !== (d.look?.mode ?? 'ahead')) {
          const was = d.look ?? { mode: 'ahead' };
          lastLook[was.mode] = clone(was);                 // switching back brings these settings back
          if (lastLook[a.look]) d.look = clone(lastLook[a.look]);
          else if (a.look === 'ahead') d.look = { mode: 'ahead', lead: 0.12, pitch: -8 };
          else {
            let x = 0, z = 0, y = scene.groundAt(0, 0);
            if (app.d) { for (const q of app.d.sPts) { x += q.p[0]; z += q.p[2]; } x /= app.d.sPts.length; z /= app.d.sPts.length; y = scene.groundAt(x, z) + 0.03 * scene.scale; }
            const c = d.track?.circle?.center;
            d.look = { mode: 'subject', target: [round(c ? c[0] : x, 3), round(y, 2), round(c ? c[1] : z, 3)] };
          }
        }
        if (a.lead !== undefined) { if ((d.look?.mode ?? 'ahead') !== 'ahead') fail('lead only applies when the look is "ahead".'); d.look = { ...(d.look ?? { mode: 'ahead' }), lead: round(a.lead, 3) }; }
        if (a.target !== undefined) { if (d.look?.mode !== 'subject') fail('target only applies when the look is "subject".'); d.look.target = a.target.map(v => round(v, 3)); }
        if (a.heightMode !== undefined && a.heightMode !== d.height.mode) {
          if (!app.compiled) fail('Changing how height is measured needs a path.');
          const c = compileFlight(d, scene), worldY = s => c.poseAtS(s).p[1];
          let groundY = null;
          if (a.heightMode === 'aboveGround') { const flat = compileFlight({ ...clone(d), height: { mode: 'aboveGround', value: 0 } }, scene); groundY = s => flat.poseAtS(s).p[1]; }
          d = convertHeightMode(d, a.heightMode, { worldY, groundY, tolerance: 0.004 * scene.scale });
          if (app.sel?.kind === 'key' && app.sel.track === 'height') app.select(null);
        }
        if (a.heightSmooth !== undefined) { if (d.height.mode !== 'aboveGround') fail('heightSmooth only applies when height is measured above the ground.'); d.height.smooth = round(a.heightSmooth, 3); }
        if (!hasTrack(d)) { needEdit(); app.change(() => d); return { ok: true, check: null, canUndo: app.canUndo() }; }      // nothing to check yet: the settings wait for a path
        return edit(d);
      } },
    { name: 'convert_look', agent: true, title: 'Make tilt and pan editable',
      description: 'Turn a "subject" or "keys" look into look.mode "ahead" with tilt and pan curves that give the same view, so they can be edited on the timeline. One undo step. The answer says how far the new view strays (degrees).',
      inputSchema: obj(),
      run() {
        needEdit(); needPath();
        if ((app.doc.look?.mode ?? 'ahead') === 'ahead') return { ok: true, already: true };
        const r = toEditableLook(app.doc, scene);
        const said = r.pan ? `The look is now tilt and pan curves${r.maxError > 2 ? `, within ${r.maxError.toFixed(1)}° of what it was` : ''}.` : 'This build has no pan curve yet, so the camera now looks along the path; only the tilt was kept.';
        return edit(r.doc, { maxErrorDegrees: round(r.maxError, 2), pan: r.pan }).then(out => { st.say(`${said} Undo brings the old look back.`, r.pan ? 'good' : 'info', 8000); return out; });
      } },

    // ------------------------------------------------------------ the curves: height, tilt, pan
    { name: 'add_handle', agent: true, title: 'Add a handle to a curve',
      description: 'Add a handle on the height, tilt or pan curve at a time, on the curve as it is (so nothing moves until the handle is moved). The first handle comes with a second one on the far side of the loop.',
      inputSchema: obj({ track: TRACK, seconds: SECONDS }, ['track', 'seconds']),
      run({ track, seconds }) { needPath(); needCurve(track); const r = addKey(app.doc, track, sOfSeconds(seconds)); if (!r) fail('There is already a handle at that time.'); app.select({ kind: 'key', track, index: r.index }); return edit(r.doc, { index: r.index, handles: handles(r.doc, track) }); } },
    { name: 'move_handle', agent: true, title: 'Move a handle',
      description: 'Move a handle of the height, tilt or pan curve to a time and/or a value. Height is in scene units (above the ground or a fixed level, as the flight says); tilt and pan are degrees (tilt below zero looks down; pan above zero turns right of the direction of travel).',
      inputSchema: obj({ track: TRACK, index: INT, seconds: SECONDS, value: NUM }, ['track', 'index']),
      run({ track, index, seconds, value }) {
        needPath(); needCurve(track);
        const k = curveKeys(app.doc, track)?.[index];
        if (!k) fail(`The ${track} curve has no handle ${index}.`);
        const r = moveKey(app.doc, track, index, seconds === undefined ? k[0] : sOfSeconds(seconds), value ?? k[1]);
        return edit(r?.doc, { handles: handles(r?.doc ?? app.doc, track) });
      } },
    { name: 'remove_handle', agent: true, title: 'Remove a handle', description: 'Remove a handle from the height, tilt or pan curve. The last two become one level.',
      inputSchema: obj({ track: TRACK, index: INT }, ['track', 'index']),
      run({ track, index }) { needPath(); needCurve(track); if (!curveKeys(app.doc, track)?.[index]) fail(`The ${track} curve has no handle ${index}.`); app.select(null); const d = removeKey(app.doc, track, index); return edit(d, { handles: handles(d, track) }); } },
    { name: 'shift_curve', agent: true, title: 'Raise or lower a whole curve', description: 'Add an amount to the whole height, tilt or pan curve (scene units for height, degrees for tilt and pan).',
      inputSchema: obj({ track: TRACK, by: NUM }, ['track', 'by']),
      run({ track, by }) { needPath(); needCurve(track); const d = shiftCurve(app.doc, track, by); return edit(d, { handles: handles(d, track), value: Array.isArray(CURVES[track].get(d)) ? undefined : CURVES[track].get(d) }); } },
    { name: 'flatten_curve', agent: true, title: 'Make a curve one level', description: 'Replace the handles of the height, tilt or pan curve with one level (their mean).',
      inputSchema: obj({ track: TRACK }, ['track']),
      run({ track }) { needPath(); needCurve(track); if (app.sel?.kind === 'key' && app.sel.track === track) app.select(null); return edit(flattenCurve(app.doc, track)); } },

    // ------------------------------------------------------------ speed
    { name: 'add_slow_zone', agent: true, title: 'Add a slow stretch',
      description: 'Add a stretch where the camera moves slower (or faster) than the rest; the rest speeds up so the loop keeps its length. Centred on a time (default: the playhead).',
      inputSchema: obj({ seconds: SECONDS, length: { type: 'number', minimum: 0.02, maximum: 0.9, description: 'Its share of the path (default 0.12)' }, factor: { type: 'number', minimum: 0.05, maximum: 4, description: 'Speed multiplier inside it (default 0.5)' } }),
      run({ seconds, length = 0.12, factor = 0.5 } = {}) { needPath(); const r = addSlow(app.doc, seconds === undefined ? app.d.sAt(app.u) : sOfSeconds(seconds), { half: length / 2, factor }); app.select({ kind: 'slow', index: r.index }); return edit(r.doc, { index: r.index }); } },
    { name: 'set_slow_zone', agent: true, title: 'Change a slow stretch', description: 'Move the start or end of a slow stretch (times in seconds of the loop as it plays now) or change its speed multiplier.',
      inputSchema: obj({ index: INT, from: SECONDS, to: SECONDS, factor: { type: 'number', minimum: 0.05, maximum: 4 } }, ['index']),
      run({ index, from, to, factor }) {
        needPath();
        if (!app.doc.speed?.slow?.[index]) fail(`There is no slow stretch ${index}.`);
        const patch = {};
        if (from !== undefined) patch.from = sOfSeconds(from);
        if (to !== undefined) patch.to = sOfSeconds(to);
        if (factor !== undefined) patch.factor = factor;
        return edit(setSlow(app.doc, index, patch));
      } },
    { name: 'remove_slow_zone', agent: true, title: 'Remove a slow stretch', description: 'Remove a slow stretch.', inputSchema: obj({ index: INT }, ['index']),
      run({ index }) { needPath(); if (!app.doc.speed?.slow?.[index]) fail(`There is no slow stretch ${index}.`); app.select(null); return edit(removeSlow(app.doc, index)); } },

    // ------------------------------------------------------------ the track's points (the map and the 3D overview)
    { name: 'get_points', agent: true, readOnly: true, title: 'Read the track’s points',
      description: 'The loop’s track as it can be edited by index: each point with its place in flight world (x, z on the map; y is how high the camera is there), its height in the flight’s own measure (above the ground, or a fixed level) and its time in the loop. A circle track has no points: it gives the circle (centre, radius) and the places that have a height of their own (heightGrips), which set_point_height takes by index.',
      inputSchema: obj(),
      run() {
        needPath();
        const d = app.doc, f = heightFn(d), S = pointS(d), at = (s, index) => { const p = app.compiled.poseAtS(frac(s)).p; return { index, x: round(p[0], 3), y: round(p[1], 3), z: round(p[2], 3), height: round(f(s), 3), seconds: secondsOfS(frac(s)) }; };
        return { track: S ? 'points' : 'circle', heightMode: d.height.mode, points: S ? S.map(at).map((q, i) => ({ ...q, x: d.track.points[i][0], z: d.track.points[i][1] })) : [], circle: d.track.circle ?? null, heightGrips: S ? null : heightGrips(d).map(at), selected: app.sel?.kind === 'point' ? app.sel.index : null };
      } },
    { name: 'move_point', agent: true, title: 'Move a track point', description: 'Move one point of the track to x, z (scene units), as dragging it in the overview or on the map does. Every point keeps its own height. Only for a track made of points (see get_points); a circle has set_circle.',
      inputSchema: obj({ index: INT, x: NUM, z: NUM }, ['index']),
      run({ index, x, z }) { needPath(); const p = needPoints()[index]; if (!p) fail(`The track has no point ${index}.`); return edit(movePointTo(app.doc, index, [x ?? p[0], z ?? p[1]]), { index }); } },
    { name: 'set_point_height', agent: true, title: 'Set the height at a track point',
      description: 'Set how high the camera is at one track point, as dragging its diamond in the overview does. Give height in the flight’s own measure (above the ground, or a fixed level: see heightMode in get_points) or y, a height in flight world. The other points keep their heights. On a circle the index is one of heightGrips.',
      inputSchema: obj({ index: INT, height: NUM, y: NUM }, ['index']),
      run({ index, height, y }) {
        needPath();
        if ((height === undefined) === (y === undefined)) fail('Give height or y, one of them.');
        const d = app.doc, grips = heightGrips(d), s = grips[index];
        if (s === undefined) fail(`There is no point ${index}; there are ${grips.length}.`);
        const ground = d.height.mode === 'aboveGround' ? app.compiled.poseAtS(frac(s)).p[1] - heightFn(d)(s) : 0;
        const r = setPointHeight(d, index, height ?? y - ground);
        if (r.handle < 0) fail('The height could not be set there.');
        return edit(r.doc, { index, handle: r.handle });
      } },
    { name: 'add_point', agent: true, title: 'Add a track point',
      description: 'Add a point to the track, as a click on the path in the overview does. With seconds it goes on the path where the camera is at that time, and the loop keeps its shape. With x and z it goes at that place, between the two points nearest along the path, and the loop bends to pass through it. height (the flight’s own measure) or y (flight world) sets how high the camera is there; without them it takes the height the path has there. Only for a track made of points.',
      inputSchema: obj({ seconds: SECONDS, x: NUM, z: NUM, height: NUM, y: NUM }),
      run({ seconds, x, z, height, y }) {
        needPath(); needPoints();
        if ((x === undefined) !== (z === undefined)) fail('Give both x and z, or neither.');
        if ((seconds === undefined) === (x === undefined)) fail('Give seconds, or x and z.');
        if (height !== undefined && y !== undefined) fail('Give height or y, not both.');
        let s, xz;
        if (seconds !== undefined) { s = sOfSeconds(seconds); const p = app.compiled.poseAtS(s).p; xz = [p[0], p[2]]; }
        else { xz = [x, z]; let bd = Infinity; app.d.sPts.forEach((q, i) => { const dd = (q.p[0] - x) ** 2 + (q.p[2] - z) ** 2; if (dd < bd) { bd = dd; s = i / app.d.sPts.length; } }); }
        const r = addPointAt(app.doc, s, xz);
        if (!r) fail('A point cannot be added there: it would sit on its neighbour.');
        let next = r.doc;
        if (height !== undefined || y !== undefined) {
          let own = height;
          if (own === undefined) {                           // a world height: the ground under the path as it will be
            const c = compileFlight(next, scene), at = pointS(next)[r.index];
            own = next.height.mode === 'aboveGround' ? y - (c.poseAtS(at).p[1] - heightFn(next)(at)) : y;
          }
          next = setPointHeight(next, r.index, own).doc;
        }
        app.select(null);
        return edit(next, { index: r.index, points: next.track.points.length }).then(out => { app.select({ kind: 'point', index: r.index }); return out; });
      } },
    { name: 'remove_point', agent: true, title: 'Remove a track point', description: 'Remove one point of the track (three must remain). The points that are left keep their heights.', inputSchema: obj({ index: INT }, ['index']),
      run({ index }) {
        needPath();
        const pts = needPoints();
        if (!pts[index]) fail(`The track has no point ${index}.`);
        const next = removePointAt(app.doc, index);
        if (!next) fail('A closed path needs at least three points.');
        app.select(null);
        return edit(next, { points: next.track.points.length });
      } },
    { name: 'set_circle', agent: true, title: 'Move or resize a circle track', description: 'For a track that is a circle: move its centre (x, z, scene units) and set its radius, as the square and the radius handle in the overview do.',
      inputSchema: obj({ x: NUM, z: NUM, radius: { type: 'number', minimum: 0.0001 } }),
      run({ x, z, radius }) {
        needPath();
        const c = app.doc.track.circle;
        if (!c) fail('This track is made of points, not a circle. Use move_point.');
        const d = clone(app.doc);
        d.track.circle.center = [round(x ?? c.center[0], 3), round(z ?? c.center[1], 3)];
        if (radius !== undefined) d.track.circle.radius = round(radius, 3);
        return edit(d, { circle: d.track.circle });
      } },

    // ------------------------------------------------------------ flying and recording a path
    { name: 'fly', agent: true, title: 'Fly', description: 'Go to fly mode: the monitor becomes a camera you drive (W A S D, Q E, mouse or arrows, gamepad), starting where the path’s camera is. Use it to look around and to place views (add_view). The path changes only when a view is added or a recording is made. The 3D overview is not shown while flying.', inputSchema: obj(), key: 'F',
      run: () => { needEdit(); st.enterFly(); return status(); } },
    { name: 'back_to_path', agent: true, title: 'Back to the path', description: 'Leave fly mode. A recording in progress is dropped; the path is as it was.', inputSchema: obj(), key: 'Esc', run: () => { st.enterPath(); return status(); } },
    { name: 'record_start', agent: true, title: 'Start recording a path', description: 'Start recording the flying camera (going to fly mode first). Fly a rough loop back to the start, then record_stop.', inputSchema: obj(), key: 'R',
      run: () => { needEdit(); st.recordStart(); return status(); } },
    { name: 'record_stop', agent: true, title: 'Stop recording and make the path',
      description: 'Stop recording. The samples are fitted into a smooth loop that replaces the flight as one undo step, and the page plays it. discard: true drops the recording instead.',
      inputSchema: obj({ discard: BOOL }),
      async run({ discard = false } = {}) { const r = st.recordStop({ discard }); return r.applied ? { ...r, check: verdict(await checked()) } : r; } },
    { name: 'toggle_record', title: 'Record or stop', description: 'Start recording when idle; stop and make the path when recording.', inputSchema: obj(), key: 'R',
      run: () => { needEdit(); if (st.rec.active) return st.recordStop(); st.recordStart(); return status(); } },
    { name: 'fly_to', agent: true, title: 'Put the flying camera somewhere', description: 'In fly mode, place the camera at p looking at t (flight world). Useful before get_view, to look at the scene from a chosen spot.',
      inputSchema: obj({ p: VEC3, t: VEC3, fov: { type: 'number', minimum: 5, maximum: 150 } }, ['p', 't']),
      run({ p, t, fov }) { needEdit(); st.enterFly(); st.fly.start({ p, t, fov: fov ?? st.fov() }); return { ...status(), pose: st.monitor.pose }; } },
    { name: 'set_fly_speed', title: 'Set the flying speed', description: 'Flying speed in scene units a second.', inputSchema: obj({ speed: { type: 'number', minimum: 0.0001 } }, ['speed']),
      run({ speed }) { if (!st.fly) fail('Not flying yet.'); st.fly.setSpeed(speed); app.emit('flycam'); return { speed: st.fly.speed }; } },

    // ------------------------------------------------------------ views, an orbit, and the 3D overview
    { name: 'get_views', agent: true, readOnly: true, title: 'Read the views waiting to become a loop', description: 'Before there is a loop: the views placed so far, in order (p is where the camera is, d the direction it looks, in flight world) and how many more are needed. The third view makes the loop; from then on this list is empty and the loop’s own points are what is edited (get_points).', inputSchema: obj(),
      run: () => ({ views: st.views().map((v, index) => ({ index, p: v.p, d: v.d })), hasPath: !!app.compiled, needed: app.compiled ? 0 : Math.max(0, 3 - st.views().length) }) },
    { name: 'add_view', agent: true, title: 'Add a view', key: 'V',
      description: 'Add a view: where the camera is and what it looks at. Without p and t it is the page’s camera as it is now (fly there first, or use fly_to). Before there is a loop, views are collected and the third makes a smooth loop through them in order. Once there is a loop, the view becomes one more track point where the camera is, at the camera’s height: the other points and the timeline’s curves are left alone (a circle track becomes points first). One undo step.',
      inputSchema: obj({ p: { ...VEC3, description: 'Camera position' }, t: { ...VEC3, description: 'A point the camera looks at' } }),
      async run({ p, t } = {}) {
        needEdit();
        if (!p !== !t) fail('Give both p and t, or neither.');
        const { flight, ...r } = st.addView(p ? { p, t } : undefined);
        ui.focusFly?.();
        return { ...status(), ...r, check: r.hasPath ? verdict(await checked()) : null, canUndo: app.canUndo() };
      } },
    { name: 'remove_view', agent: true, title: 'Remove a view', description: 'Before there is a loop: take out one of the waiting views (index from get_views; the last when none is given). Once there is a loop: remove one of its track points (the last when no index is given), as remove_point does.',
      inputSchema: obj({ index: { type: 'integer', minimum: 0 } }),
      async run({ index } = {}) { needEdit(); const { flight, ...r } = st.removeView(index); ui.focusFly?.(); return { ...r, check: r.hasPath ? verdict(await checked()) : null, canUndo: app.canUndo() }; } },
    { name: 'orbit_subject', agent: true, title: 'Orbit a subject',
      description: 'Make the flight a circle round a subject, looking at it. Without a target the subject is the first solid thing in the middle of the camera’s picture, and the circle passes through where the camera is now. One undo step; it replaces the path.',
      inputSchema: obj({ target: { ...VEC3, description: 'The subject, in flight world' }, radius: { type: 'number', minimum: 0.0001 }, height: { type: 'number', description: 'Camera height (world y)' } }),
      async run(a = {}) { needEdit(); const r = st.orbitSubject(a); return { ...status(), ...r, check: verdict(await checked()), canUndo: app.canUndo() }; } },
    { name: 'place_views', title: 'Place views', description: 'Go flying to place views: move to a view you like and add it (add_view).', inputSchema: obj(),
      run: () => { needEdit(); st.enterFly(); st.intro = false; app.emit('rec'); ui.focusFly?.(); st.say(app.compiled ? 'Fly to a view you like and press Add view (V): it becomes one more point of the loop.' : 'Fly to a view you like and press Add view (V). Three views make a loop; looking around in between does not matter.', 'info', 12000); return status(); } },
    { name: 'set_view_mode', agent: true, title: 'Camera view or 3D overview',
      description: 'What the monitor region shows in path mode. "overview" is the scene from outside with the path drawn on it, where the path is shaped (move_point, set_point_height, add_point, remove_point, set_circle, or by dragging); the camera’s own view is then in the small slot at the top left. "camera" is what the camera sees, full size. While flying, the monitor is the flying camera and the choice takes effect on going back to the path.',
      inputSchema: obj({ mode: { type: 'string', enum: ['camera', 'overview'] } }, ['mode']),
      run: ({ mode }) => { st.setView(mode); return status(); } },
    { name: 'show', title: 'Overview, camera or flying', description: 'What the top bar’s switch does: show the 3D overview or the camera’s view (leaving fly mode), or go flying.',
      inputSchema: obj({ what: { type: 'string', enum: ['overview', 'camera', 'fly'] } }, ['what']),
      run({ what }) { if (what === 'fly') { needEdit(); st.enterFly(); } else { st.setView(what); st.enterPath(); } return status(); } },
    { name: 'toggle_overview', title: 'Switch between the camera view and the overview', description: 'Switch the monitor region between what the camera sees and the 3D overview.', inputSchema: obj(), key: 'O',
      run: () => { st.setView(st.view === 'overview' ? 'camera' : 'overview'); return status(); } },
    { name: 'frame_overview', agent: true, title: 'Bring the path or the scene into view', description: 'In the 3D overview (switching to it if needed), put the whole path, or the whole scene, in the picture. The direction of view is kept.',
      inputSchema: obj({ what: { type: 'string', enum: ['path', 'scene'] } }),
      run: ({ what = 'path' } = {}) => ({ camera: st.frameOverview(what), ...status() }) },
    { name: 'toggle_pan', title: 'Drag to pan, or to orbit', description: 'In the 3D overview, choose what a plain drag on empty space does: orbit (the default) or pan.', inputSchema: obj({ mode: { type: 'string', enum: ['orbit', 'pan'] } }),
      run({ mode } = {}) { const ov = st.overview; if (!ov?.active) fail('The overview is not on.'); ov.dragMode = mode ?? (ov.dragMode === 'pan' ? 'orbit' : 'pan'); app.emit('ov'); return { dragMode: ov.dragMode }; } },

    // ------------------------------------------------------------ export
    { name: 'export_video', agent: true, consequential: true, title: 'Record the video',
      description: 'Save the flight and record it with the true renderer: every frame, then an MP4, a WebM and a poster image. It opens a separate Chrome render window, takes minutes, and writes files under out/renders/. Refused while the check fails unless override is true. Poll export_status for progress and the files.',
      inputSchema: obj({ override: { ...BOOL, description: 'Record although the check fails' } }),
      run: ({ override = false } = {}) => { needEdit(); needPath(); return ui.exporter.start({ override }); } },
    { name: 'cancel_export', agent: true, title: 'Cancel the recording', description: 'Stop the recording started by export_video. Frames already rendered are kept and reused.', inputSchema: obj(), run: () => ui.exporter.cancel() },
    { name: 'stop_renderer', title: 'Stop the renderer', description: 'Close the render window that export_video started.', inputSchema: obj(), run: () => ui.exporter.stopSession() },
    { name: 'open_export', title: 'Open the export dialog', description: 'Show the export dialog.', inputSchema: obj(), key: '⌘E', run: () => { ui.exporter.open(); return { open: true }; } },
    { name: 'close_export', title: 'Close the export dialog', description: 'Hide the export dialog. A recording keeps running.', inputSchema: obj(), run: () => { ui.exporter.close(); return { open: false }; } },

    // ------------------------------------------------------------ the page's own furniture
    { name: 'select', title: 'Select', description: 'Select a curve handle ({ kind: "key", track, index }), a slow stretch ({ kind: "slow", index }) or a track point ({ kind: "point", index }); no kind clears the selection.',
      inputSchema: obj({ kind: { type: 'string', enum: ['key', 'slow', 'point'] }, track: TRACK, index: INT }),
      run({ kind, track, index } = {}) { app.select(kind ? { kind, ...(kind === 'key' ? { track } : {}), index: index ?? 0 } : null); return status(); } },
    { name: 'remove_selected', title: 'Remove what is selected', description: 'Remove the selected handle, slow stretch or track point.', inputSchema: obj(), key: 'Delete',
      run() {
        const s = app.sel;
        if (!s) return { ok: false };
        return s.kind === 'key' ? run('remove_handle', { track: s.track, index: s.index }) : s.kind === 'slow' ? run('remove_slow_zone', { index: s.index }) : run('remove_point', { index: s.index });
      } },
    { name: 'show_finding', title: 'Go to a finding', description: 'Select one of the check’s findings and move the playhead to where it is worst.', inputSchema: obj({ issue: INT }, ['issue']),
      run({ issue }) { const f = issuesOf(app)[issue]; if (!f) fail(`There is no finding ${issue}.`); st.showIssue(f[0]); return status(); } },
    { name: 'dismiss_note', title: 'Dismiss the message', description: 'Hide the message over the monitor.', inputSchema: obj(), run: () => { st.say(null); return {}; } },
    { name: 'dismiss_intro', title: 'Look around first', description: 'Hide the first-run card and fly without recording.', inputSchema: obj(), run: () => { st.intro = false; app.emit('rec'); ui.focusFly?.(); return status(); } },
    { name: 'escape', title: 'Cancel', description: 'Cancel a drag, clear the selection, or leave fly mode.', inputSchema: obj(), key: 'Esc',
      run() {
        if (ui.cancelDrag?.()) return status();
        if (st.mode === 'fly') { st.enterPath(); return status(); }
        if (st.note) st.say(null);
        app.select(null); app.setIssue(null);
        return status();
      } },
  ];

  const lastLook = {};
  const handles = (doc, track) => (curveKeys(doc, track) ?? []).map(([s, v], index) => ({ index, seconds: secondsOfS(s), value: v }));
  const needCurve = track => {
    if (!CURVES[track].editable(app.doc)) fail(`The ${track} curve is worked out from the look (${app.doc.look?.mode}). Run convert_look first to make it editable.`);
    if (track === 'pan' && !panSupported()) fail('This build of the flight format has no pan curve yet.');
  };

  const byName = new Map(list.map(c => [c.name, c]));
  /** Run a command by name. Always returns a Promise; it rejects with a plain sentence. */
  async function run(name, args) {
    const c = byName.get(name);
    if (!c) throw new Error(`There is no command "${name}". Commands: ${list.map(x => x.name).join(', ')}`);
    const input = args ?? {}, problem = schemaProblem(c.inputSchema, input);
    if (problem) throw new Error(`${name}: ${problem}`);
    return c.run(input);
  }
  return { list, get: name => byName.get(name), run };
}
