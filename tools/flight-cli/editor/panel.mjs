// The side panel: the check results in plain words, where the camera looks, lens and timing, slow zones, background.
import { clamp, frac, round } from './geom.mjs';
import { clone, fixesFor } from './flightdoc.mjs';
import { issueHint, issueSentence, issueTitle, issueWhen, summaryRows } from './checktext.mjs';

export const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, ''); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
};
const $ = id => document.getElementById(id);
const issueKey = f => [f.check, f.kind, f.uFrom, f.uTo].join('|');

/** A slider that edits one number: live while it moves (a light check), one undo step when it is let go. */
function slider(app, input, { get, set, show }) {
  let start = null;
  input.addEventListener('input', () => {
    if (app.blocked) return;
    start ??= clone(app.doc);
    const d = clone(start);
    set(d, Number(input.value));
    app.dragging = true;
    app.setDoc(d, { transient: true });
  });
  input.addEventListener('change', () => { if (start) { start = null; app.dragging = false; app.commit(); } });
  return () => {
    const v = get(app.doc);
    if (v === null) return;
    if (v < Number(input.min)) input.min = String(Math.floor(v)); if (v > Number(input.max)) input.max = String(Math.ceil(v));
    if (start === null) input.value = String(v);
    show(v);
  };
}
/** A number box: one undo step when the value is entered. */
function numberBox(app, input, { get, set, ok = Number.isFinite }) {
  input.addEventListener('change', () => {
    const v = Number(input.value);
    if (input.value === '' || !ok(v)) { input.value = String(get(app.doc) ?? ''); return; }
    app.change(d => set(d, v));
  });
  return () => { const v = get(app.doc); if (document.activeElement !== input && v !== null && v !== undefined) input.value = String(v); };
}

export function createPanel(app) {
  const { scene } = app, look = () => app.doc.look ?? { mode: 'ahead' };
  const syncs = [];

  // ---------------------------------------------------------------- look
  const modeButtons = [...$('lookMode').querySelectorAll('button')], lastLook = {};
  for (const b of modeButtons) b.addEventListener('click', () => {
    const mode = b.dataset.mode;
    if (look().mode === mode) return;
    const was = look();
    if (was.mode === 'ahead' || was.mode === 'subject' || was.mode === 'keys') lastLook[was.mode] = clone(was);    // switching back brings these settings back
    app.change(d => {
      if (lastLook[mode]) d.look = clone(lastLook[mode]);
      else if (mode === 'ahead') d.look = { mode: 'ahead', lead: 0.12, pitch: -8 };
      else {
        // start by looking at the middle of the path, at the height the camera looks now
        let x = 0, z = 0, y = scene.groundAt(0, 0);
        if (app.d) { for (const q of app.d.sPts) { x += q.p[0]; z += q.p[2]; } x /= app.d.sPts.length; z /= app.d.sPts.length; y = scene.groundAt(x, z) + 0.03 * scene.scale; }
        const c = d.track?.circle?.center;
        d.look = { mode: 'subject', target: [round(c ? c[0] : x, 3), round(y, 2), round(c ? c[1] : z, 3)] };
      }
    });
  });
  syncs.push(slider(app, $('lead'), {
    get: d => (look().mode === 'ahead' ? Math.round((d.look?.lead ?? 0.1) * 100) : null),
    set: (d, v) => { d.look = { ...(d.look ?? { mode: 'ahead' }), lead: clamp(v / 100, 0.01, 0.5) }; },
    show: v => { $('leadOut').textContent = `${v} % ahead`; },
  }));
  syncs.push(slider(app, $('pitch'), {
    get: d => (look().mode === 'ahead' && !Array.isArray(d.look?.pitch) ? d.look?.pitch ?? 0 : null),
    set: (d, v) => { d.look = { ...(d.look ?? { mode: 'ahead' }), pitch: v }; },
    show: v => { $('pitchOut').textContent = `${v > 0 ? '+' : ''}${v}°`; },
  }));
  syncs.push(numberBox(app, $('targetY'), { get: d => (look().mode === 'subject' ? d.look.target?.[1] : null), set: (d, v) => { d.look.target[1] = round(v, 3); } }));
  $('pickTarget').addEventListener('click', () => app.setTool(app.tool === 'target' ? 'edit' : 'target'));

  // ---------------------------------------------------------------- lens and timing
  syncs.push(slider(app, $('fov'), {
    get: d => (Array.isArray(d.fov) ? null : d.fov ?? 60),
    set: (d, v) => { d.fov = v; },
    show: v => { $('fovOut').textContent = `${v}° across`; },
  }));
  syncs.push(numberBox(app, $('duration'), { get: d => d.duration, set: (d, v) => { d.duration = round(v, 2); }, ok: v => v >= 0.5 && v <= 600 }));
  $('addSlow').addEventListener('click', () => {
    const s = app.d ? app.d.sAt(app.u) : 0;
    app.change(d => {
      d.speed = { mode: 'constant', ...(d.speed ?? {}) };
      d.speed.slow = [...(d.speed.slow ?? []), { from: round(frac(s - 0.06 + 1), 3), to: round(frac(s + 0.06), 3), factor: 0.5 }];
    });
  });
  $('emptyBg').addEventListener('change', () => app.change(d => { if ($('emptyBg').checked) d.emptyBackground = true; else delete d.emptyBackground; }));

  let slowKey = '';
  function syncSlow() {
    const list = app.doc.speed?.slow ?? [], key = JSON.stringify(list);
    if (key === slowKey) return;
    slowKey = key;
    const pc = v => String(Math.round(v * 1000) / 10);
    const box = (i, field, value, attrs, toDoc) => h('input', { type: 'number', value, ...attrs, onchange: e => {
      const v = Number(e.target.value);
      if (e.target.value === '' || !Number.isFinite(v)) { slowKey = ''; return syncSlow(); }
      app.change(d => { const z = d.speed.slow[i], n = toDoc(v); if ((field === 'from' ? n === z.to : field === 'to' ? n === z.from : false)) return false; z[field] = n; });
    } });
    $('slowList').replaceChildren(...(list.length ? list.map((z, i) => h('div', { class: 'slow' },
      'From', box(i, 'from', pc(z.from), { min: 0, max: 100, step: 1 }, v => round(clamp(v, 0, 100) / 100, 3)),
      'to', box(i, 'to', pc(z.to), { min: 0, max: 100, step: 1 }, v => round(clamp(v, 0, 100) / 100, 3)),
      '% of the way round, at', box(i, 'factor', String(z.factor), { min: 0.05, max: 4, step: 0.05 }, v => round(clamp(v, 0.05, 4), 2)),
      '× speed', h('button', { title: 'Remove this slow zone', onclick: () => app.change(d => { d.speed.slow.splice(i, 1); if (!d.speed.slow.length) delete d.speed.slow; }) }, 'Remove')))
      : [h('div', { class: 'hint' }, 'None. The camera moves at one steady speed.')]));
  }

  function syncFields() {
    const d = app.doc, lk = look();
    for (const b of modeButtons) { b.classList.toggle('on', b.dataset.mode === lk.mode); b.setAttribute('aria-pressed', String(b.dataset.mode === lk.mode)); }
    $('lookAhead').hidden = lk.mode !== 'ahead'; $('lookSubject').hidden = lk.mode !== 'subject'; $('lookKeys').hidden = lk.mode !== 'keys';
    const pitchVaries = lk.mode === 'ahead' && Array.isArray(lk.pitch);
    $('pitch').disabled = pitchVaries;
    $('pitchHint').textContent = pitchVaries ? 'The tilt varies along the path (set in the file). It is saved as it is.' : 'Below zero looks down.';
    if (pitchVaries) $('pitchOut').textContent = 'varies';
    $('pickTarget').classList.toggle('on', app.tool === 'target');
    $('pickTarget').textContent = app.tool === 'target' ? 'Now click the map (Esc cancels)' : 'Pick the target on the map';
    $('fovField').hidden = Array.isArray(d.fov); $('fovNote').hidden = !Array.isArray(d.fov);
    $('emptyBg').checked = d.emptyBackground === true;
    const c = app.compiled;
    $('timingInfo').textContent = c ? `Path length ${c.length.toFixed(1)}, about ${(c.length / c.duration).toFixed(2)} per second. ${c.frames} frames at ${c.fps} per second, ${c.size[0]} × ${c.size[1]}.` : '';
    $('addSlow').disabled = !c;
    for (const s of syncs) s();
    syncSlow();
  }

  // ---------------------------------------------------------------- check
  let listKey = '';
  const openDetails = new Set();                             // cards whose details are open stay open when the list is rebuilt
  function syncCheck() {
    const status = $('checkStatus'), r = app.report, dur = app.doc.duration;
    const set = (cls, ...kids) => { status.className = `status ${cls}`; status.replaceChildren(...kids.filter(k => k != null)); };
    if (app.blocked) set('fail', 'This file has problems');
    else if (!app.compiled && app.errors.length) set('fail', 'The flight is not valid', h('small', {}, app.errors[0]));
    else if (!app.compiled) set('idle', 'Draw a path to see the check.');
    else if (app.checkError) set('fail', 'The check could not run', h('small', {}, app.checkError));
    else if (!r) set('idle', 'Checking…');
    else {
      const nf = r.failures.length, nw = r.warnings.length, extra = [nw ? `${nw} warning${nw === 1 ? '' : 's'}` : '', app.reportLight ? 'quick check while you drag' : ''].filter(Boolean).join(', ');
      set(r.ok ? 'ok' : 'fail', r.ok ? '✓ Passes the check' : `✕ ${nf} problem${nf === 1 ? '' : 's'}`, extra ? h('small', {}, extra) : null);
    }
    const issues = r && app.compiled ? [...r.failures.map(f => [f, true]), ...r.warnings.map(f => [f, false])] : [];
    const key = JSON.stringify(issues.map(([f]) => [f.check, f.kind, f.uFrom, f.uTo, f.message, f.suggestion, f.fix])) + JSON.stringify([app.doc.look?.mode, app.doc.emptyBackground]);
    $('checkNumbers').hidden = !r || !app.compiled;
    if (r && app.compiled) {
      const over = { 'Least clearance': r.summary.minClearance < r.limits.clearanceMin };
      $('checkTable').replaceChildren(...summaryRows(r).map(([a, b, c]) => h('tr', { class: over[a] ? 'over' : '' }, h('td', {}, a), h('td', {}, b), h('td', {}, c))));
    }
    if (key !== listKey) {
      listKey = key;
      $('checkList').replaceChildren(...issues.map(([f, failing]) => {
        const fixes = fixesFor(f, app.doc, { pose: app.compiled.pose, pointS: app.d?.pointS });
        // empty frame around a single subject is what an isolated object looks like: offer the switch, not a tilt
        if (failing && f.check === 'void' && app.doc.look?.mode === 'subject' && app.doc.emptyBackground !== true) {
          fixes.push({ label: 'This is one object on black: expect an empty background', apply: () => ({ ...clone(app.doc), emptyBackground: true }) });
        }
        const buttons = fixes.length ? h('div', { class: 'fixes' }, fixes.map(x => h('button', { onclick: e => { e.stopPropagation(); app.change(() => x.apply()); } }, x.label))) : null;
        const said = issueSentence(f, failing, r.limits), hint = issueHint(f, { failing, fixes: fixes.length, report: r }), k = issueKey(f);
        // The report's own words, exactly as `flight check` prints them, for when the short version is not enough.
        const more = h('details', { class: 'more', onclick: e => e.stopPropagation(), ontoggle: e => { if (e.target.open) openDetails.add(k); else openDetails.delete(k); } },
          h('summary', {}, 'Details'), h('p', {}, f.message ?? ''), f.suggestion ? h('p', { class: 'suggest' }, f.suggestion) : null,
          failing ? null : buttons);                       // a warning's fixes are optional, so they wait in here
        more.open = openDetails.has(k);
        const el = h('div', { class: `issue ${failing ? 'fail' : 'warn'}`, role: 'button', tabindex: 0, title: 'Show where this happens' },
          h('div', { class: 'head' }, h('span', { class: 'title' }, issueTitle(f, failing)), h('span', { class: 'when' }, issueWhen(f, dur))),
          h('p', {}, said || f.message || ''),
          hint ? h('p', { class: 'suggest' }, hint) : null,
          failing ? buttons : null,
          said || f.suggestion ? more : null);
        const go = () => { app.setIssue(f); if (f.worstAt) { app.setPlaying(false); app.setU(f.worstAt.u); } else if (f.uFrom !== undefined) app.setU(f.uFrom); };
        el.addEventListener('click', go);
        el.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === el) go(); });
        el._key = issueKey(f);
        return el;
      }));
    }
    for (const el of $('checkList').children) el.classList.toggle('on', !!app.issue && el._key === issueKey(app.issue));
  }

  app.on('doc tool', syncFields);
  app.on('doc report issue', syncCheck);
}
