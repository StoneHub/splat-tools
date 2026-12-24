// The flight studio page: fly the camera path by hand in the live splat, then tune it on a timeline.
// Loads the scene pack, starts the check worker (the first editor's, unchanged), opens the flight and wires the views.
import { api } from '../editor/api.mjs';
import { createApp } from '../editor/app.mjs';
import { createChecker, loadScenePack } from '../editor/engine.mjs';
import { hasTrack, newFlight } from '../editor/flightdoc.mjs';
import { loadParts } from './parts.mjs';
import { createStudio } from './core.mjs';
import { createCommands } from './commands.mjs';
import { createTimeline } from './timeline.mjs';
import { createMiniMap } from './minimap.mjs';
import { createPanels } from './panels.mjs';
import { createChrome } from './chrome.mjs';
import { createExporter } from './exportui.mjs';
import { registerWebMcp } from './webmcp.mjs';

const $ = id => document.getElementById(id);
const paint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
const t0 = performance.now();

export async function boot({ api: transport = api, exporter = createExporter, setup } = {}) {
  const progress = ({ text, share }) => { $('bootText').textContent = text; $('bootBar').style.width = `${Math.round(share * 100)}%`; };
  progress({ text: 'Loading', share: 0 });
  const [state, parts] = await Promise.all([transport.state(), loadParts()]);
  const pack = await loadScenePack(progress);
  progress({ text: 'Preparing', share: 1 });
  await paint();
  const checker = createChecker(pack.meta, pack.occ, pack.ground);       // the check, in a worker
  pack.scene.distanceField();                                            // on the page too: flying stops at surfaces, and the clearance readout

  // The first editor's app, unchanged: the flight, undo, autosave, the check. Its map tint is not used here.
  const app = createApp({ pack, checker: { ready: checker.ready, check: checker.check, tint() {} }, file: state.file, api: transport });
  const st = createStudio({ app, parts, server: state, els: { monitor: $('monitor'), flyInput: $('flyInput'), overview: $('overview') } });
  const ui = { focusFly: () => st.attend() };
  const commands = createCommands(st, ui);
  const run = (name, args) => commands.run(name, args);
  /** For buttons and keys: a command that cannot run says why over the monitor. */
  const act = (name, args) => run(name, args).catch(e => { st.say(e.message, 'error', 7000); });
  ui.exporter = exporter(st, run);
  setup?.(st);
  const timeline = createTimeline(st, $('timeline'));
  const map = createMiniMap(st, { wrap: $('mapWrap'), base: $('mapBase'), over: $('mapOver'), note: $('mapNote') });
  createPanels(st, run);
  createChrome(st);
  ui.cancelDrag = () => { if (!timeline.dragging) return false; timeline.cancel(); map.cancel(); return true; };

  window.flightStudio = {
    run, commands: commands.list.map(({ name, title, description, inputSchema, readOnly, agent, consequential, key }) => ({ name, title, description, inputSchema, readOnly: !!readOnly, agent: !!agent, consequential: !!consequential, key: key ?? null })),
    app, studio: st, timeline, map, webmcp: null, timing: {},
  };

  for (const b of document.querySelectorAll('[data-cmd]')) b.addEventListener('click', () => act(b.dataset.cmd, b.dataset.args ? JSON.parse(b.dataset.args) : undefined));

  // ---------------------------------------------------------------- keys
  window.addEventListener('keydown', e => {
    const el = document.activeElement, typing = /^(INPUT|TEXTAREA|SELECT)$/.test(el?.tagName ?? '') && !/^(range|checkbox)$/.test(el.type ?? '');
    const mod = e.metaKey || e.ctrlKey, key = e.key.toLowerCase();
    if (mod && key === 'z') { e.preventDefault(); if (typing) el.blur(); act(e.shiftKey ? 'redo' : 'undo'); return; }
    if (mod && key === 'y') { e.preventDefault(); act('redo'); return; }
    if (mod && key === 's') { e.preventDefault(); act('save'); return; }
    if (mod && key === 'e') { e.preventDefault(); act(ui.exporter.isOpen ? 'close_export' : 'open_export'); return; }
    if (typing || mod || e.altKey || ui.exporter.isOpen) return;
    if (e.key === 'Escape') { e.preventDefault(); act('escape'); return; }
    if (key === 'r' && st.mode === 'fly') { e.preventDefault(); if (!e.repeat) act('toggle_record'); return; }
    if (key === 'v') { e.preventDefault(); if (!e.repeat) act('add_view'); return; }
    if (st.mode === 'fly') return;                           // every other key belongs to the flying camera
    if (key === 'f') { e.preventDefault(); act('fly'); }
    else if (key === 'o') { e.preventDefault(); if (!e.repeat) act('toggle_overview'); }
    else if (key === '1' || key === '2') { e.preventDefault(); if (!e.repeat) act('frame_overview', { what: key === '1' ? 'path' : 'scene' }); }

    else if (e.code === 'Space') { e.preventDefault(); if (el?.tagName === 'BUTTON') el.blur(); if (!e.repeat) act('toggle_play'); }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && app.compiled && el?.type !== 'range') { e.preventDefault(); act('step', { frames: (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1) }); }
    else if (e.key === 'Home' && app.compiled) { e.preventDefault(); act('seek', { u: 0 }); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && app.sel) { e.preventDefault(); act('remove_selected'); }
  });

  // ---------------------------------------------------------------- never lose work
  const flush = () => { if (app.isDirty() && app.save.state !== 'conflict') app.saveNow({ keepalive: true }); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', e => {
    if (!app.isDirty()) return;
    flush();
    if (app.save.state === 'conflict' || app.save.state === 'error') { e.preventDefault(); e.returnValue = ''; }
  });

  // ---------------------------------------------------------------- open the flight
  const f = state.file, fresh = () => newFlight({ name: f.name, scale: pack.scene.scale, unitsPerMeter: pack.meta.unitsPerMeter });
  if (f.exists && (f.problem || !f.flight)) app.open(f.flight && typeof f.flight === 'object' && f.flight.height && f.flight.track ? f.flight : fresh(), { saved: true, blocked: { problem: f.problem, errors: f.errors ?? [] } });
  else if (f.exists) app.open(f.flight, { saved: true });
  else app.open(fresh(), { saved: false });
  st.start();
  if (!hasTrack(app.doc) && !app.blocked) { st.intro = true; st.enterFly(); }      // a new scene opens ready to fly
  else if (!app.blocked) st.setView('overview');                                   // a flight opens where it is shaped

  $('boot').hidden = true;
  const timing = window.flightStudio.timing;
  timing.interactiveMs = Math.round(performance.now() - t0);
  checker.ready.then(ms => { timing.distanceFieldMs = ms; timing.checkerReadyMs = Math.round(performance.now() - t0); });
  registerWebMcp(commands).then(r => { window.flightStudio.webmcp = { available: r.available, registered: r.registered, failed: r.failed }; });
}

export function showBootError(e) {
  console.error(e);
  $('boot').hidden = false; $('boot').classList.add('failed');
  $('bootText').textContent = `The studio could not start.\n${e.message}`;
}

if (document.querySelector('script[src="/studio/main.mjs"]')) boot().catch(showBootError);
