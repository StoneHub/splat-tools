// The two side panels. Right: the inspector (settings that are not curves) and what is selected. Left, under the
// map: the check's findings in plain words with their one-click fixes. Every row is always there and keeps its
// size: a setting that does not apply is greyed out, never removed, and the list scrolls inside its own box.
import { clone, fixesFor, heightFn } from '../editor/flightdoc.mjs';
import { issueHint, issueSentence, issueTitle, issueWhen } from '../editor/checktext.mjs';
import { curveKeys, CURVES } from './curves.mjs';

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

/**
 * The fixes a finding offers, the same list for the panel and for the apply_fix command.
 * @returns {{ label: string, apply: () => object }[]}
 */
export function fixesOf(app, issue, failing) {
  if (!app.compiled) return [];
  const fixes = fixesFor(issue, app.doc, { pose: app.compiled.pose, pointS: app.d?.pointS });
  // empty frame around a single subject is what an isolated object looks like: offer the switch, not a tilt
  if (failing && issue.check === 'void' && app.doc.look?.mode === 'subject' && app.doc.emptyBackground !== true) {
    fixes.push({ label: 'This is one object on black: expect an empty background', apply: () => ({ ...clone(app.doc), emptyBackground: true }) });
  }
  return fixes;
}
/** Failures first, then warnings: the order the panel, the Check track and the commands number them in. */
export const issuesOf = app => { const r = app.report; return r && app.compiled ? [...r.failures.map(f => [f, true]), ...r.warnings.map(f => [f, false])] : []; };

export function createPanels(st, run) {
  const app = st.app, syncs = [];
  const look = () => app.doc.look ?? { mode: 'ahead' };
  const off = (el, isOff) => { el.closest('.row').classList.toggle('off', isOff); el.disabled = isOff; };

  /** A slider: the flight follows it live (with a light check) and it becomes one undo step when let go. */
  function slider(input, out, { get, set, show }) {
    let start = null;
    input.addEventListener('input', () => {
      if (app.blocked || input.disabled) return;
      start ??= clone(app.doc);
      const d = clone(start);
      set(d, Number(input.value));
      app.dragging = true;
      app.setDoc(d, { transient: true });
    });
    input.addEventListener('change', () => { if (start) { start = null; app.dragging = false; app.commit(); } });
    syncs.push(() => {
      const v = get(app.doc);
      off(input, v === null || !!app.blocked);
      if (v === null) { out.textContent = '—'; return; }
      if (v < Number(input.min)) input.min = String(Math.floor(v)); if (v > Number(input.max)) input.max = String(Math.ceil(v));
      if (start === null) input.value = String(v);
      out.textContent = show(v);
    });
  }
  /** A box that sends one setting when its value is entered. */
  function box(input, { get, send, ok = Number.isFinite, text = false }) {
    input.addEventListener('change', () => {
      const v = text ? input.value.trim() : Number(input.value);
      if (input.value === '' || (!text && !ok(v)) || app.blocked) { input.value = String(get(app.doc) ?? ''); return; }
      Promise.resolve(send(v)).catch(() => { input.value = String(get(app.doc) ?? ''); });
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
    syncs.push(() => { const v = get(app.doc); off(input, v === null || v === undefined || !!app.blocked); if (document.activeElement !== input) input.value = v === null || v === undefined ? '' : String(v); });
  }

  // ---------------------------------------------------------------- inspector
  box($('fName'), { text: true, get: d => d.name ?? '', send: v => run('set_settings', { name: v }) });
  box($('fDuration'), { get: d => d.duration, ok: v => v >= 0.5 && v <= 600, send: v => run('set_settings', { duration: v }) });
  slider($('fFov'), $('fFovOut'), { get: d => (Array.isArray(d.fov) ? null : d.fov ?? 60), set: (d, v) => { d.fov = v; }, show: v => `${v}°` });
  $('fEmpty').addEventListener('change', () => run('set_settings', { emptyBackground: $('fEmpty').checked }));
  slider($('fLead'), $('fLeadOut'), { get: d => (look().mode === 'ahead' ? Math.round((d.look?.lead ?? 0.1) * 100) : null),
    set: (d, v) => { d.look = { ...(d.look ?? { mode: 'ahead' }), lead: Math.max(0.01, Math.min(0.5, v / 100)) }; }, show: v => `${v} %` });
  ['tX', 'tY', 'tZ'].forEach((id, k) => box($(id), { get: d => (look().mode === 'subject' ? d.look.target?.[k] : null),
    send: v => { const t = [...app.doc.look.target]; t[k] = v; return run('set_settings', { target: t }); } }));
  slider($('fSmooth'), $('fSmoothOut'), { get: d => (d.height?.mode === 'aboveGround' ? Math.round((d.height.smooth ?? 0.03) * 100) : null),
    set: (d, v) => { d.height.smooth = v / 100; }, show: v => `${v} %` });
  const lookButtons = [...$('lookMode').querySelectorAll('button')], heightButtons = [...$('heightMode').querySelectorAll('button')];
  for (const b of lookButtons) b.addEventListener('click', () => run('set_settings', { look: b.dataset.mode }));
  for (const b of heightButtons) b.addEventListener('click', () => run('set_settings', { heightMode: b.dataset.mode }));

  function syncInspector() {
    const d = app.doc, lk = look(), blocked = !!app.blocked;
    for (const b of lookButtons) { const on = b.dataset.mode === lk.mode; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.disabled = blocked || b.dataset.mode === 'keys'; }
    for (const b of heightButtons) { const on = b.dataset.mode === d.height?.mode; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.disabled = blocked; }
    $('fEmpty').checked = d.emptyBackground === true; $('fEmpty').disabled = blocked;
    $('lookEdit').disabled = blocked || lk.mode === 'ahead' || !app.compiled;
    $('lookNote').textContent = lk.mode === 'ahead' ? '' : lk.mode === 'subject' ? 'aimed at one point' : `${lk.keys?.length ?? 0} targets from the file`;
    const keys = curveKeys(d, 'height');
    $('heightLevel').disabled = blocked || !keys;
    $('heightNote').textContent = keys ? `${keys.length} handles` : 'one level';
    for (const s of syncs) s();
  }

  // ---------------------------------------------------------------- selection
  const fields = [['selLa', 'selA', 'selUa'], ['selLb', 'selB', 'selUb'], ['selLc', 'selC', 'selUc']].map(ids => ids.map($));
  /** What the three boxes are for the current selection: [{ label, unit, value, step, send(v) } | null] x 3. */
  function selection() {
    const s = app.sel, d = app.doc, dur = d.duration, r2 = v => Math.round(v * 100) / 100;
    if (!s || !app.d) return { title: 'nothing selected', rows: [null, null, null] };
    if (s.kind === 'key') {
      const keys = curveKeys(d, s.track), k = keys?.[s.index], c = CURVES[s.track];
      if (!k) return { title: 'nothing selected', rows: [null, null, null] };
      return { title: `${c.title.toLowerCase()} handle ${s.index + 1} of ${keys.length}`, rows: [
        { label: 'Time', unit: 's', step: 0.1, value: r2(app.d.uOfS(k[0]) * dur), send: v => run('move_handle', { track: s.track, index: s.index, seconds: v }) },
        { label: s.track === 'height' ? 'Height' : c.title, unit: s.track === 'height' ? (d.height.mode === 'aboveGround' ? 'above gr.' : 'level') : 'degrees', step: s.track === 'height' ? 0.05 : 1, value: k[1],
          send: v => run('move_handle', { track: s.track, index: s.index, value: v }) }, null] };
    }
    if (s.kind === 'slow') {
      const z = d.speed?.slow?.[s.index];
      if (!z) return { title: 'nothing selected', rows: [null, null, null] };
      return { title: `slow stretch ${s.index + 1} of ${d.speed.slow.length}`, rows: [
        { label: 'Starts', unit: 's', step: 0.1, value: r2(app.d.uOfS(z.from) * dur), send: v => run('set_slow_zone', { index: s.index, from: v }) },
        { label: 'Ends', unit: 's', step: 0.1, value: r2(app.d.uOfS(z.to) * dur), send: v => run('set_slow_zone', { index: s.index, to: v }) },
        { label: 'Speed', unit: '× normal', step: 0.05, value: z.factor, send: v => run('set_slow_zone', { index: s.index, factor: v }) }] };
    }
    if (s.kind === 'point') {
      const p = d.track?.points?.[s.index];
      if (!p) return { title: 'nothing selected', rows: [null, null, null] };
      return { title: `track point ${s.index + 1} of ${d.track.points.length}`, rows: [
        { label: 'X', unit: '', step: 0.05, value: p[0], send: v => run('move_point', { index: s.index, x: v }) },
        { label: 'Z', unit: '', step: 0.05, value: p[1], send: v => run('move_point', { index: s.index, z: v }) },
        app.d?.pointS ? { label: 'Height', unit: d.height.mode === 'aboveGround' ? 'above gr.' : 'level', step: 0.05, value: r2(heightFn(d)(app.d.pointS[s.index])), send: v => run('set_point_height', { index: s.index, height: v }) } : null] };
    }
    return { title: 'nothing selected', rows: [null, null, null] };
  }
  let current = { title: '', rows: [null, null, null] };
  fields.forEach(([, input], i) => {
    input.addEventListener('change', () => {
      const row = current.rows[i], v = Number(input.value);
      if (!row || input.value === '' || !Number.isFinite(v)) return syncSelection();
      Promise.resolve(row.send(v)).catch(() => {}).finally(syncSelection);
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
  });
  function syncSelection() {
    current = selection();
    $('selTitle').textContent = current.title;
    fields.forEach(([label, input, unit], i) => {
      const row = current.rows[i];
      label.textContent = row?.label ?? '—'; unit.textContent = row?.unit ?? '';
      input.disabled = !row || !!app.blocked; input.closest('.row').classList.toggle('off', !row);
      if (row) input.step = String(row.step);
      if (document.activeElement !== input) input.value = row ? String(row.value) : '';
    });
    $('selRemove').disabled = !current.rows[0] || !!app.blocked;
  }

  // ---------------------------------------------------------------- check
  let listKey = '';
  const openDetails = new Set();
  function syncCheck() {
    const verdict = $('checkVerdict'), r = app.report, dur = app.doc.duration, list = $('checkList');
    const say = (cls, text) => { verdict.className = `h2note ${cls}`; verdict.textContent = text; };
    if (app.blocked) say('fail', 'the file has problems');
    else if (!app.compiled && app.errors.length) say('fail', 'the flight is not valid');
    else if (!app.compiled) say('', 'no path yet');
    else if (app.checkError) say('fail', 'could not run');
    else if (!r) say('', 'checking…');
    else {
      const nf = r.failures.length, nw = r.warnings.length;
      say(nf ? 'fail' : nw ? 'warn' : 'ok', `${nf ? `${nf} problem${nf === 1 ? '' : 's'}` : nw ? '' : 'passes'}${nf && nw ? ', ' : ''}${nw ? `${nw} warning${nw === 1 ? '' : 's'}` : ''}${app.reportLight ? ' (quick)' : ''}`);
    }
    const issues = issuesOf(app), notes = [];
    if (st.fit) notes.push(h('div', { class: 'issue note' }, h('div', { class: 'head' }, h('span', { class: 'title' }, st.fit.title ?? 'The last recording')), ...st.fit.sentences.map(t => h('p', {}, t))));
    if (app.blocked) notes.push(h('div', { class: 'issue fail' }, h('div', { class: 'head' }, h('span', { class: 'title' }, app.blocked.problem ?? 'The file has problems')), ...(app.blocked.errors ?? []).slice(0, 8).map(t => h('p', {}, t))));
    else if (!app.compiled && app.errors.length) notes.push(h('div', { class: 'issue fail' }, h('div', { class: 'head' }, h('span', { class: 'title' }, 'The flight is not valid')), ...app.errors.slice(0, 6).map(t => h('p', {}, t))));
    else if (app.checkError) notes.push(h('div', { class: 'issue fail' }, h('div', { class: 'head' }, h('span', { class: 'title' }, 'The check could not run')), h('p', {}, app.checkError)));
    else if (r && app.compiled && r.ok && !r.warnings.length) notes.push(h('div', { class: 'issue pass' }, h('div', { class: 'head' }, h('span', { class: 'title' }, 'Nothing to fix')), h('p', {}, 'No collisions, no empty or blocked frames, smooth movement, and the loop joins up.')));
    const key = JSON.stringify([issues.map(([f]) => [f.check, f.kind, f.uFrom, f.uTo, f.message, f.suggestion, f.fix]), app.doc.look?.mode, app.doc.emptyBackground, st.fit?.at, app.errors, app.checkError, !!app.compiled, r ? r.ok : null]);
    if (key !== listKey) {
      listKey = key;
      const top = list.scrollTop;
      list.replaceChildren(...notes, ...issues.map(([f, failing], index) => {
        const fixes = fixesOf(app, f, failing);
        const buttons = fixes.length ? h('div', { class: 'fixes' }, fixes.map((x, fix) => h('button', { title: 'One undoable step', onclick: e => { e.stopPropagation(); run('apply_fix', { issue: index, fix }).catch(() => {}); } }, x.label))) : null;
        const text = issueSentence(f, failing, r.limits), hint = issueHint(f, { failing, fixes: fixes.length, report: r }), k = issueKey(f);
        const more = h('details', { onclick: e => e.stopPropagation(), ontoggle: e => { if (e.target.open) openDetails.add(k); else openDetails.delete(k); } },
          h('summary', {}, failing ? 'Details' : 'Details and fixes'), h('p', {}, f.message ?? ''), f.suggestion ? h('p', {}, f.suggestion) : null, failing ? null : buttons);
        more.open = openDetails.has(k);
        const el = h('div', { class: `issue ${failing ? 'fail' : 'warn'}`, role: 'button', tabindex: 0, title: 'Go to where this happens' },
          h('div', { class: 'head' }, h('span', { class: 'title' }, issueTitle(f, failing)), h('span', { class: 'when' }, issueWhen(f, dur))),
          h('p', {}, text || f.message || ''), hint ? h('p', {}, hint) : null, failing ? buttons : null, text || f.suggestion || (!failing && buttons) ? more : null);
        el.addEventListener('click', () => st.showIssue(f));
        el.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === el) st.showIssue(f); });
        el._key = k;
        return el;
      }));
      list.scrollTop = top;
    }
    for (const el of list.children) {
      const on = !!app.issue && el._key === issueKey(app.issue);
      if (on && !el.classList.contains('on')) {                // bring it into view inside the list's own box, never the page
        const a = el.offsetTop - list.offsetTop, b = a + el.offsetHeight;
        if (a < list.scrollTop) list.scrollTop = a - 4; else if (b > list.scrollTop + list.clientHeight) list.scrollTop = b - list.clientHeight + 4;
      }
      el.classList.toggle('on', on);
    }
  }

  app.on('doc', () => { syncInspector(); syncSelection(); });
  app.on('sel', syncSelection);
  app.on('doc report issue fit', syncCheck);
  return { syncInspector, syncSelection, syncCheck };
}
