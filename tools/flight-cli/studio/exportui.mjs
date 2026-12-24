// Export: recording the loop with the true renderer, from a dialog. The server does the work (src/editor/render.mjs,
// the same `flight record` and `flight encode` as the command line, in a separate Chrome render window); this shows
// the check's verdict, progress, the finished video and its files. Every box in the dialog has a fixed size.
import { api } from '../editor/api.mjs';
import { h } from './panels.mjs';

const $ = id => document.getElementById(id);
const kb = v => (v >= 1000 ? `${(v / 1000).toFixed(2)} MB` : `${Math.round(v)} KB`);
const BUSY = ['starting', 'rendering', 'encoding'];

export function createExporter(st, run) {
  const app = st.app, dialog = $('exportDialog');
  let last = { session: { state: 'stopped' }, job: { state: 'idle' } }, timer = 0, shown = null, message = null;

  const trim = s => ({
    session: { state: s.session.state, port: s.session.port ?? null, external: !!s.session.external, error: s.session.error ?? null },
    job: (j => ({ state: j.state, phase: j.phase ?? null, name: j.name ?? null, frames: j.frames ?? null, error: j.error ?? null, override: !!j.override, out: j.out ?? null,
      result: j.result ? { ...j.result, files: Object.fromEntries(Object.entries(j.result.files).map(([k, f]) => [k, { file: f.file, kb: f.kb }])) } : null }))(s.job),
  });

  async function poll() {
    clearTimeout(timer);
    try { last = await api.renderStatus(); } catch { timer = setTimeout(poll, 2000); return last; }
    show();
    if (BUSY.includes(last.job.state) || last.session.state === 'starting') timer = setTimeout(poll, 500);
    return last;
  }

  function show() {
    const { job, session } = last, busy = BUSY.includes(job.state), c = app.compiled, r = app.report;
    const failing = !!r && !r.ok, ready = !!c && !app.blocked;
    $('exSummary').textContent = c ? `${c.duration} s · ${c.frames} frames · ${c.size[0]} × ${c.size[1]} · ${c.fps} fps` : 'No path to record yet.';
    $('exCheck').className = `exline ${!ready || !r ? '' : failing ? 'fail' : 'ok'}`;
    $('exCheck').textContent = !ready ? '' : !r ? 'Checking…' : failing ? `The check finds ${r.failures.length} problem${r.failures.length === 1 ? '' : 's'}, so recording is held back.` : 'The flight passes the check.';
    $('exOverrideWrap').style.visibility = ready && failing && !busy ? 'visible' : 'hidden';
    if (!failing) $('exOverride').checked = false;
    $('exStart').disabled = busy || !ready || (failing && !$('exOverride').checked);
    $('exStart').textContent = job.state === 'done' ? 'Record it again' : 'Record the video';
    $('exCancel').style.visibility = busy ? 'visible' : 'hidden';
    const done = job.frames?.done ?? 0, total = job.frames?.total ?? 0, now = Date.now();
    $('exBarFill').style.width = `${job.state === 'rendering' ? Math.round(100 * done / Math.max(1, total)) : job.state === 'encoding' || job.state === 'done' ? 100 : 0}%`;
    $('exBar').style.visibility = busy ? 'visible' : 'hidden';
    let phase = '', detail = '';
    if (job.state === 'starting') { phase = 'Starting the renderer'; detail = 'A Chrome window opens and loads the splat.'; }
    else if (job.state === 'rendering') {
      const el = (now - job.renderStartedAt) / 1000, left = done > 3 ? el / done * (total - done) : null;
      phase = job.phase ?? 'Rendering frames';
      detail = `Frame ${done} of ${total}${left !== null ? `, about ${left < 90 ? `${Math.round(left)} s` : `${Math.round(left / 60)} min`} left` : ''}`;
    } else if (job.state === 'encoding') { phase = 'Encoding MP4, WebM and poster'; detail = `All ${total} frames are rendered. Encoding for ${Math.round((now - job.encodeStartedAt) / 1000)} s.`; }
    else if (job.state === 'error') { phase = 'The recording failed'; detail = job.error ?? ''; }
    else if (job.state === 'cancelled') { phase = 'Cancelled'; detail = 'Frames already rendered are kept and reused.'; }
    else if (job.state === 'done') { phase = 'Done'; const x = job.result; detail = `${x.frames} frames in ${x.seconds} s${x.skipped ? `, ${x.skipped} reused` : ''}${job.override ? ', although the check failed' : ''}`; }
    if (message && !busy && job.state !== 'done') { phase = message.title; detail = message.text; }
    $('exPhase').textContent = phase; $('exDetail').textContent = detail; $('exDetail').title = detail;
    $('exPhase').style.color = job.state === 'error' || (message && !busy && job.state !== 'done') ? 'var(--fail)' : '';

    if (job.state === 'done' && shown !== job.finishedAt) {
      shown = job.finishedAt;
      const x = job.result, v = $('exVideo');
      v.hidden = false; $('exPlaceholder').hidden = true;
      v.src = `/api/render/file/mp4?t=${job.finishedAt}`; v.poster = `/api/render/file/jpg?t=${job.finishedAt}`;
      v.play().catch(() => {});
      const seam = x.seam;
      $('exSeam').className = `exline ${seam ? (seam.ok ? 'ok' : 'bad') : ''}`;
      $('exSeam').textContent = seam ? (seam.ok ? `The loop joins up (last frame against first: ${seam.ssim.toFixed(3)}).` : `The loop jumps where it joins (similarity ${seam.ssim.toFixed(3)}).`) : '';
      if (x.problems?.length) { $('exSeam').className = 'exline error'; $('exSeam').textContent = `Encoding problems: ${x.problems.join('; ')}`; $('exSeam').title = $('exSeam').textContent; }
      const kinds = ['mp4', 'webm', 'jpg', 'master'].filter(k => x.files[k]), dirOf = f => f.slice(0, f.lastIndexOf('/') + 1), dir = dirOf(x.files[kinds[0]]?.file ?? '');
      const same = kinds.every(k => dirOf(x.files[k].file) === dir);
      $('exFiles').replaceChildren(...(same && dir ? [h('li', { class: 'dir', title: dir }, h('span', {}, `‎${dir}`), h('span', {}, ''))] : []),
        ...kinds.map(k => h('li', { title: x.files[k].file }, h('span', {}, same ? x.files[k].file.slice(dir.length) : x.files[k].file), h('span', {}, kb(x.files[k].kb)))));
    }
    $('exSession').textContent = { stopped: 'The renderer starts when you record.', starting: 'The renderer is starting…', ready: session.external ? `Using the render session on port ${session.port}.` : 'The renderer is running in its own window.', error: `The renderer could not start: ${session.error}` }[session.state] ?? '';
    $('exSession').title = $('exSession').textContent;
    $('exStopSession').style.display = session.state === 'ready' && !session.external && !busy ? '' : 'none';
    $('exportLabel').textContent = job.state === 'rendering' ? `Export ${Math.round(100 * done / Math.max(1, total))} %` : busy ? 'Exporting…' : 'Export';
  }

  const exporter = {
    open() { if (!dialog.open) dialog.showModal(); poll(); },
    close() { if (dialog.open) dialog.close(); },
    get isOpen() { return dialog.open; },
    async status() { return trim(await poll()); },
    /** Save, then record. -> { started, job } or { started: false, reason, message } */
    async start({ override = false } = {}) {
      message = null;
      try {
        if (BUSY.includes(last.job.state)) return { started: false, reason: 'busy', message: 'A recording is already running.', ...trim(last) };
        if (app.isDirty() || !app.file.exists) { if (!(await app.saveNow())) throw Object.assign(new Error(`The flight could not be saved, so it was not recorded: ${app.save.message || app.save.state}`), { reason: 'not-saved' }); }
        const r = await api.record(override);
        last = { ...last, job: r.job };
        show(); poll();
        return { started: true, ...trim(last) };
      } catch (e) {
        message = { title: e.reason === 'check-fails' ? 'Held back by the check' : 'Not recorded', text: e.reason === 'check-fails' ? `${e.message}. Tick “Record anyway” to record it as it is.` : e.message };
        show();
        return { started: false, reason: e.reason ?? 'error', message: e.message, failures: e.failures };
      }
    },
    async cancel() { try { last = { ...last, job: (await api.cancel()).job }; } catch { /* the next poll shows it */ } show(); return trim(last); },
    async stopSession() { try { last = await api.stopSession(); } catch { /* the next poll shows it */ } show(); return trim(last); },
  };
  $('exStart').addEventListener('click', () => run('export_video', { override: $('exOverride').checked }).catch(() => {}));
  $('exOverride').addEventListener('change', show);
  dialog.addEventListener('cancel', () => { /* Esc closes the dialog; a recording keeps running */ });
  app.on('doc report', () => { if (dialog.open) show(); });
  poll();
  return exporter;
}
