// The flight editor page. Loads the scene pack, starts the check worker, opens the flight and wires the views.
import { api } from './api.mjs';
import { createApp } from './app.mjs';
import { createChecker, fillGround, loadScenePack } from './engine.mjs';
import { circleToPoints, hasTrack, newFlight, reverseFlight } from './flightdoc.mjs';
import { createMapView, prepareMapPoints } from './mapview.mjs';
import { createStripView } from './stripview.mjs';
import { createPreview, createTimeline } from './playback.mjs';
import { createPanel, h } from './panel.mjs';
import { createRenderUi } from './renderui.mjs';

const $ = id => document.getElementById(id);
const paint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
const t0 = performance.now();

async function boot() {
  const progress = ({ text, share }) => { $('loadText').textContent = text; $('loadBar').style.width = `${Math.round(share * 100)}%`; };
  progress({ text: 'Loading', share: 0 });
  const state = await api.state();
  $('sceneName').textContent = state.scene.name;
  document.title = `${state.file.name} – flight editor`;
  const pack = await loadScenePack(progress);
  progress({ text: 'Preparing the map', share: 1 });
  await paint();                                             // the page is on screen before the heavier setup
  const checker = createChecker(pack.meta, pack.occ, pack.ground);     // builds the distance field in a worker
  pack.groundFilled = fillGround(pack.ground, pack.meta.ground.dims, pack.meta.bounds[1][0]);
  pack.map = prepareMapPoints(pack.scene, pack.groundFilled);

  const app = createApp({ pack, checker, file: state.file, api });
  window.flightEditor = app;                                 // for the console, and for automated checks of the page
  const map = createMapView(app, { wrap: $('mapWrap'), base: $('mapBase'), over: $('mapOver'), hint: $('mapHint'), readout: $('readout'), empty: $('emptyHint'), flash: $('mapFlash'),
    cutSlider: $('cutSlider'), cutAuto: $('cutAuto'), cutLabel: $('cutLabel'), tintToggle: $('tintToggle') });
  const strip = createStripView(app, { canvas: $('strip'), modeGround: $('modeGround'), modeAbsolute: $('modeAbsolute'), value: $('heightValue'), valueWrap: $('heightValueWrap'),
    valueLabel: $('heightValueLabel'), profileWrap: $('heightProfileWrap'), profileText: $('heightProfileText'), level: $('heightLevel'), hint: $('stripHint'), smooth: $('heightSmooth'), smoothWrap: $('heightSmoothWrap') });
  createTimeline(app, { canvas: $('timeline'), play: $('play'), time: $('time') });
  const preview = createPreview(app, { canvas: $('preview'), wrap: $('previewWrap'), caption: $('previewCaption') });
  createPanel(app);
  createRenderUi(app);
  app.views = { map, strip, preview };

  // ---------------------------------------------------------------- top bar
  const nameInput = $('flightName');
  nameInput.addEventListener('change', () => {
    const v = nameInput.value.trim();
    if (!v || app.blocked) { nameInput.value = app.doc.name ?? ''; return; }
    app.change(d => { d.name = v; });
  });
  nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') nameInput.blur(); });
  $('undo').addEventListener('click', () => app.undo());
  $('redo').addEventListener('click', () => app.redo());
  app.on('history', () => { $('undo').disabled = !app.canUndo(); $('redo').disabled = !app.canRedo(); });
  app.on('doc', () => { if (document.activeElement !== nameInput) nameInput.value = app.doc.name ?? ''; });
  app.on('save', () => {
    const s = app.save, el = $('saveState');
    el.className = `save ${s.state}`;
    const text = { saved: 'Saved', dirty: 'Unsaved changes…', saving: 'Saving…', empty: 'Nothing to save yet', error: s.message, conflict: 'The file changed on disk.' }[s.state] ?? s.message;
    el.replaceChildren(text, ...(s.state === 'conflict' ? [
      h('button', { title: 'Take the version on disk. Your version stays one Undo away.', onclick: () => app.loadFromDisk() }, 'Load the file’s version'),
      h('button', { title: 'Write your version over the one on disk', onclick: () => app.saveNow({ force: true }) }, 'Keep mine')] : s.state === 'error' ? [h('button', { onclick: () => app.saveNow() }, 'Try again')] : []));
    $('filePath').textContent = `‎${app.file.path}`; $('filePath').title = `${app.file.path}${app.file.fixed ? '' : '\nA new flight: the file follows the name.'}`;
    document.title = `${s.state === 'saved' || s.state === 'empty' ? '' : '• '}${app.doc?.name ?? app.file.name} – flight editor`;
  });

  // ---------------------------------------------------------------- map bar
  const toolButtons = [...document.querySelectorAll('#mapBar [data-tool]')];
  for (const b of toolButtons) b.addEventListener('click', () => app.setTool(b.dataset.tool));
  const syncBar = () => {
    for (const b of toolButtons) { b.classList.toggle('on', b.dataset.tool === app.tool); b.setAttribute('aria-pressed', String(b.dataset.tool === app.tool)); b.disabled = !!app.blocked; }
    const tr = app.doc.track;
    $('reverse').disabled = !app.compiled;
    $('toPoints').hidden = !tr?.circle;
    $('removePoint').hidden = !(app.sel?.kind === 'point' || app.sel?.kind === 'handle');
    $('removePoint').textContent = app.sel?.kind === 'handle' ? 'Remove handle' : 'Remove point';
  };
  app.on('tool doc sel', syncBar);
  $('reverse').addEventListener('click', () => app.change(d => reverseFlight(d)));
  $('toPoints').addEventListener('click', () => app.change(d => circleToPoints(d, 12)));
  const removeSelected = () => { if (app.sel?.kind === 'point') map.removePoint(app.sel.index); else if (app.sel?.kind === 'handle') strip.removeHandle(app.sel.index); };
  $('removePoint').addEventListener('click', removeSelected);
  $('fit').addEventListener('click', () => map.fit());
  $('zoomIn').addEventListener('click', () => map.zoom(1.4));
  $('zoomOut').addEventListener('click', () => map.zoom(1 / 1.4));

  // ---------------------------------------------------------------- keys
  window.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? '') && !/^(range|checkbox)$/.test(document.activeElement.type ?? '');
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (typing) document.activeElement.blur(); if (e.shiftKey) app.redo(); else app.undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); app.redo(); return; }
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); app.saveNow(); return; }
    if (typing || mod) return;
    if (e.key === 'Escape') { map.cancel(); strip.cancel(); app.setTool('edit'); app.select(null); app.setIssue(null); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { if (app.sel) { e.preventDefault(); removeSelected(); } }
    else if (e.code === 'Space') { e.preventDefault(); if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur(); if (!map.busy) app.setPlaying(!app.playing && !!app.compiled); }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && app.compiled && document.activeElement?.type !== 'range') {
      e.preventDefault(); app.setPlaying(false);
      app.setU(app.u + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1) / app.compiled.frames);
    }
  });

  // ---------------------------------------------------------------- never lose work
  const flush = () => { if (app.isDirty() && app.save.state !== 'conflict') app.saveNow({ keepalive: true }); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', e => {
    if (!app.isDirty()) return;
    flush();
    if (app.save.state === 'conflict' || app.save.state === 'error') { e.preventDefault(); e.returnValue = ''; }     // only then is there something a reload would lose
  });

  // ---------------------------------------------------------------- open the flight
  const f = state.file;
  if (f.exists && (f.problem || !f.flight)) {
    const blocked = { problem: f.problem, errors: f.errors ?? [] };
    $('blocked').hidden = false;
    $('blocked').replaceChildren(h('b', {}, `${f.path} cannot be edited here: ${f.problem}.`), ' Fix it in a text editor and reload this page. Nothing will be written to it meanwhile.',
      blocked.errors.length ? h('ul', {}, blocked.errors.slice(0, 12).map(x => h('li', {}, x))) : null);
    app.open(f.flight && typeof f.flight === 'object' && f.flight.height && f.flight.track ? f.flight : newFlight({ name: f.name, scale: pack.scene.scale }), { saved: true, blocked });
  } else if (f.exists) app.open(f.flight, { saved: true });
  else app.open(newFlight({ name: f.name, scale: pack.scene.scale, unitsPerMeter: pack.meta.unitsPerMeter }), { saved: false });
  syncBar();

  $('loading').hidden = true;
  app.timing = { interactiveMs: Math.round(performance.now() - t0), points: pack.map.n };
  checker.ready.then(ms => { app.timing.distanceFieldMs = ms; app.timing.checkerReadyMs = Math.round(performance.now() - t0); });
  if (!hasTrack(app.doc)) app.setTool('edit');
}

boot().catch(e => {
  console.error(e);
  $('loading').hidden = false; $('loading').classList.add('failed');
  $('loadText').textContent = `The editor could not start.\n${e.message}`;
});
