// The top bar, the transport and what is laid over the monitor. All text that changes goes into boxes whose size
// is set in style.css, so nothing here can move anything else.
import { hasTrack } from '../editor/flightdoc.mjs';

const $ = id => document.getElementById(id);
const FLY_KEYS = 'W A S D move · Q E down and up · drag or arrow keys look · Shift faster · ';

export function createChrome(st) {
  const app = st.app, root = $('app'), stage = $('stage'), picture = $('picture'), overlay = $('overview');

  // ---------------------------------------------------------------- top bar
  $('sceneName').textContent = st.server.scene.name; $('sceneName').title = st.server.scene.dir;
  const standins = Object.entries(st.parts.which).filter(([, v]) => v !== 'real').map(([k]) => k);
  $('partsNote').textContent = standins.length ? `stand-in: ${standins.join(', ')}` : '';
  $('partsNote').title = standins.length ? 'These parts are stand-ins (studio/standin/): the real ones were not found or were switched off with ?standin=' : '';
  function syncSave() {
    const s = app.save, el = $('saveState'), base = String(app.file.path ?? '').split('/').pop();
    el.className = `box save ${s.state}`;
    el.textContent = { saved: 'Saved', dirty: 'Unsaved changes', saving: 'Saving…', empty: 'Not saved yet', error: s.message, conflict: 'Changed on disk' }[s.state] ?? s.message;
    el.title = s.state === 'conflict' ? 'The file changed on disk since it was read. Save (⌘S) writes this version over it; reloading the page takes the one on disk.' : s.message || '';
    $('fileName').textContent = base; $('fileName').title = `${app.file.path}${app.file.fixed ? '' : '\nA new flight: the file follows the name.'}`;
    document.title = `${s.state === 'saved' || s.state === 'empty' ? '' : '• '}${app.doc?.name ?? app.file.name} – flight studio`;
  }
  const syncHistory = () => { $('undo').disabled = !app.canUndo(); $('redo').disabled = !app.canRedo(); };

  // ---------------------------------------------------------------- transport
  const secs = v => v.toFixed(2);
  function syncTime() {
    const c = app.compiled;
    if (!c) { $('timeNow').textContent = '0.00'; $('timeAll').textContent = '0 s'; for (const id of ['frameNow', 'roClear', 'roSpeed']) $(id).textContent = ''; return; }
    const t = app.u * c.duration;
    $('timeNow').textContent = secs(t);
    $('timeAll').textContent = `${c.duration} s`;
    $('frameNow').textContent = `frame ${Math.min(c.frames - 1, Math.floor(app.u * c.frames)) + 1} / ${c.frames}`;
    if (st.mode !== 'path') return;
    const p = c.pose(app.u).p, e = 0.5 / app.M, ds = app.d.sAt(app.u + e) - app.d.sAt(app.u - e), v = ((ds % 1) + 1) % 1 / (2 * e) * c.length / c.duration;
    $('roClear').textContent = `clear ${app.scene.clearance(p).toFixed(2)}`;
    $('roSpeed').textContent = `speed ${v.toFixed(2)} /s`;
  }
  function syncPlay() {
    $('play').classList.toggle('on', app.playing);
    $('playText').textContent = app.playing ? 'Pause' : 'Play';
    $('play').setAttribute('aria-pressed', String(app.playing));
  }
  function syncMode() {
    root.dataset.mode = st.mode;
    const has = !!app.compiled;
    $('play').disabled = !has; $('flyAgain').disabled = !!app.blocked; $('modeFly').disabled = !!app.blocked;
    $('backToPath').textContent = has ? 'Back to the path' : 'Stop flying';
    for (const g of [$('tPath'), $('tFly')]) g.inert = g.id === (st.mode === 'path' ? 'tFly' : 'tPath');     // the hidden group takes no focus and no clicks
    syncOverlays(); syncRec(); syncTime();
  }
  function syncRec() {
    const on = st.rec.active, t = on ? (performance.now() - st.rec.startedAt) / 1000 : 0;
    $('recBtn').classList.toggle('on', on);
    $('recBtnText').textContent = on ? 'Stop and make the path' : 'Record a flight';
    $('recClock').textContent = on ? `${t.toFixed(1)} s` : '';
    const n = st.views().length, loop = hasTrack(app.doc), views = n === 0 ? '' : n === 1 ? '1 view. Two more make a loop.' : '2 views. One more makes a loop.';
    $('flyState').textContent = on ? (st.rec.closed ? 'You are back at the start. Stop to make the path.' : 'Recording. Fly a loop back to the ring on the map.')
      : loop ? 'Fly to a view you like and add it: it becomes one more point of the loop.' : views || 'Fly to a view you like and add it. Three views make a loop.';
    $('flyState').title = $('flyState').textContent;
    $('removeView').disabled = on || (loop ? app.sel?.kind !== 'point' : n === 0); $('addView').disabled = on; $('orbitBtn').disabled = on;
    $('recBadge').hidden = !on || st.mode !== 'fly';
    $('recBadge').classList.toggle('closed', on && st.rec.closed);
    $('recText').textContent = `${st.rec.closed ? 'LOOP' : 'REC'} ${t.toFixed(1)} s`;
    const fly = st.fly;
    $('flySpeed').textContent = fly ? `speed ${Number(fly.speed).toFixed(2)} /s` : '';
    if (fly && document.activeElement !== $('flyCollide')) $('flyCollide').checked = fly.collide !== false;
  }
  $('flyCollide').addEventListener('change', () => { if (st.fly) st.fly.collide = $('flyCollide').checked; st.attend(); });

  // ---------------------------------------------------------------- over the monitor
  function layoutPicture() {
    const W = stage.clientWidth, H = stage.clientHeight, a = st.monitor.aspect;
    if (!W || !H) return;
    const w = Math.min(W, H * a), hh = w / a;
    for (const el of [picture, overlay]) { el.style.left = `${(W - w) / 2}px`; el.style.top = `${(H - hh) / 2}px`; el.style.width = `${w}px`; el.style.height = `${hh}px`; }
    placeCamera();
  }
  new ResizeObserver(layoutPicture).observe(stage);
  function syncMonitor() {
    const m = st.mon;
    layoutPicture();
    $('monNote').hidden = !m.rough; $('monNote').textContent = m.note; $('monNote').title = m.note;
  }
  function syncOverlays() {
    const fly = st.mode === 'fly', blocked = !!app.blocked;
    $('introCard').hidden = !(fly && st.intro && !st.rec.active);
    $('emptyCard').hidden = !(!fly && !hasTrack(app.doc) && !blocked);
    $('blockedCard').hidden = !blocked;
    if (blocked) $('blockedText').textContent = `${app.file.path}: ${app.blocked.problem}. Fix it in a text editor and reload. Nothing is written to it meanwhile.`;
    $('flyHint').hidden = !fly || !$('introCard').hidden;
    $('flyHint').textContent = FLY_KEYS + (hasTrack(app.doc) ? 'V adds a point to the loop here' : 'V adds a view');
  }
  // The monitor region: what the camera sees, or the 3D overview laid exactly over it (the overview element has the
  // picture's own box, as #picture has). While the overview is on, the camera's view is the overview's second
  // camera on the same splat. It is drawn by the overview, inside its own element, so it is placed with setRect
  // at where the slot at the top of the left panel is: outside the picture, where it can cover no handle.
  const slot = $('mapWrap');
  function placeCamera() {
    const inset = st.overview?.inset;
    if (!inset?.setRect) return;
    const s = slot.getBoundingClientRect(), o = overlay.getBoundingClientRect(), a = st.monitor.aspect;
    if (!s.width || !o.width) return;
    const w = Math.floor(Math.min(s.width, s.height * a)), h = w / a;
    inset.setRect({ left: s.left - o.left + (s.width - w) / 2, top: s.top - o.top + (s.height - h) / 2, width: w });
  }
  new ResizeObserver(placeCamera).observe(slot);
  function syncView() {
    const ov = st.overview, on = !!ov?.active, inset = on ? ov.inset : null;
    if (inset && inset.visible !== !!app.compiled) inset.visible = !!app.compiled;       // no path, no camera: the slot keeps the map
    const camera = !!inset && inset.visible && inset.mode !== 'off';
    root.dataset.view = st.view; root.dataset.ov = on ? 'on' : 'off'; root.dataset.slot = camera ? 'camera' : 'map';
    $('mapTitle').textContent = camera ? 'Camera' : 'Map';
    $('camSlot').title = camera ? (inset.mode === 'points' ? 'What the camera sees at the playhead (rough: from the point cloud)' : 'What the camera sees at the playhead') : '';
    const flying = st.mode === 'fly';
    $('ovPath').disabled = flying || !app.compiled; $('ovScene').disabled = flying; $('ovPan').disabled = !on;
    $('ovPan').setAttribute('aria-pressed', String(on && ov.dragMode === 'pan'));
    for (const id of ['modeOverview', 'modeCamera', 'modeFly']) $(id).setAttribute('aria-pressed', String(id === (flying ? 'modeFly' : st.view === 'overview' ? 'modeOverview' : 'modeCamera')));
    placeCamera();
  }
  function syncNote() {
    const n = st.note;
    $('toast').hidden = !n;
    if (n) { $('toast').className = `over ${n.kind}`; $('toastText').textContent = n.text; }
  }
  setInterval(() => { const s = st.monitor.stats(); $('roFps').textContent = s.fps && (app.playing || st.mode === 'fly') ? `${Math.round(s.fps)} fps` : ''; $('monChip').textContent = st.mon.rough ? 'rough' : st.mon.state === 'ready' ? 'live' : ''; }, 500);

  app.on('save doc', syncSave);
  app.on('history', syncHistory);
  app.on('u doc', syncTime);
  app.on('play', syncPlay);
  app.on('mode doc', syncMode);
  app.on('rec flycam', syncRec);
  app.on('rec', syncOverlays);
  app.on('mon', syncMonitor);
  app.on('note', syncNote);
  app.on('view ov ovlayout mode', syncView);
  app.on('doc', () => { if (st.overview?.active) syncView(); });
  app.on('doc fit sel', syncRec);
  syncMonitor(); syncMode(); syncPlay(); syncNote(); syncView();
  return { layoutPicture };
}
