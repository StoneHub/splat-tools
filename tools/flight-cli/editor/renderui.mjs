// The true renderer, from the page: one true frame next to the rough one, and recording the loop.
// The server does the work (src/editor/render.mjs); this shows progress, errors and the result.
import { api } from './api.mjs';
import { h } from './panel.mjs';
import { clock } from './playback.mjs';

const $ = id => document.getElementById(id);
const kb = v => (v >= 1000 ? `${(v / 1000).toFixed(2)} MB` : `${Math.round(v)} KB`);

export function createRenderUi(app) {
  let sessionReady = false, jobBusy = false, frameBusy = false, frameUrl = null, frameAt = null, pollTimer = 0, lastJobState = 'idle', shownJob = null;

  // ---------------------------------------------------------------- session state line
  function showSession(s) {
    const text = { stopped: 'The renderer is not running. It starts when you ask for a true frame or a recording.', starting: 'Starting the renderer: a Chrome window opens and loads the splat…',
      ready: s.external ? `Using the render session already running on port ${s.port}.` : 'The renderer is running in its own Chrome window.', error: `The renderer could not start: ${s.error}` }[s.state] ?? '';
    $('sessionState').textContent = s.state === 'starting' && s.log?.length ? `Starting the renderer: ${s.log[s.log.length - 1]}` : text;
    sessionReady = s.state === 'ready' && !s.external;
    $('stopSession').hidden = !sessionReady || jobBusy;     // stopping the renderer would end a recording: Cancel is the button for that
  }
  async function poll() {
    clearTimeout(pollTimer);
    let st;
    try { st = await api.renderStatus(); } catch { pollTimer = setTimeout(poll, 2000); return; }
    showSession(st.session);
    showJob(st.job);
    const active = ['starting', 'rendering', 'encoding'].includes(st.job.state) || st.session.state === 'starting' || frameBusy;
    if (active) pollTimer = setTimeout(poll, 500);
  }
  $('stopSession').addEventListener('click', async () => { $('stopSession').disabled = true; try { showSession((await api.stopSession()).session); } catch { /* shown by the next poll */ } $('stopSession').disabled = false; });

  // ---------------------------------------------------------------- true frame
  $('trueFrame').addEventListener('click', async () => {
    if (frameBusy || !app.compiled) return;
    frameBusy = true; $('trueFrame').disabled = true;
    const u = app.u, pose = app.compiled.pose(u), json = JSON.stringify(app.doc), t0 = performance.now();
    $('trueState').textContent = 'Rendering…';
    poll();
    try {
      const r = await api.frame(pose, app.compiled.size);
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      frameUrl = URL.createObjectURL(r.blob);
      $('trueImg').src = frameUrl;
      frameAt = { u, json, seconds: u * app.compiled.duration };
      $('trueWrap').hidden = false;
      $('trueState').textContent = `Took ${((performance.now() - t0) / 1000).toFixed(1)} s`;
      syncFrame();
    } catch (e) {
      $('trueState').textContent = '';
      $('trueWrap').hidden = false; $('trueImg').removeAttribute('src');
      $('trueCaption').textContent = `The true frame failed: ${e.message}`;
      frameAt = null;
    }
    frameBusy = false; $('trueFrame').disabled = !app.compiled;
    poll();
  });
  function syncFrame() {
    $('trueFrame').disabled = frameBusy || !app.compiled;
    if (!frameAt) return;
    const stale = JSON.stringify(app.doc) !== frameAt.json ? 'the path has changed since' : Math.abs(app.u - frameAt.u) > 1e-6 ? 'the scrubber has moved since' : '';
    $('trueWrap').classList.toggle('stale', !!stale);
    $('trueCaption').textContent = `True frame at ${clock(frameAt.seconds)} s${stale ? ` (${stale}; press True frame again)` : ''}`;
  }

  // ---------------------------------------------------------------- record
  function syncRecord() {
    const failing = !!app.report && !app.report.ok, ready = !!app.compiled && !app.blocked;
    $('overrideWrap').hidden = !failing;
    if (!failing) $('override').checked = false;
    $('record').disabled = !ready || (failing && !$('override').checked);
    $('recordHint').textContent = !ready ? 'Draw a path first.'
      : failing ? 'The check fails, so recording is held back. Fix the problems above, or tick the box to record anyway.'
        : `Renders ${app.compiled.frames} frames with the true renderer, then makes an MP4, a WebM and a poster image.`;
  }
  $('override').addEventListener('change', syncRecord);
  $('record').addEventListener('click', async () => {
    $('recordError').hidden = true;
    $('record').disabled = true;
    try {
      if (app.isDirty() && !(await app.saveNow())) throw new Error('The flight could not be saved, so it was not recorded. See the save state at the top.');
      const r = await api.record($('override').checked);
      showJob(r.job);
      poll();
    } catch (e) {
      $('recordError').hidden = false;
      $('recordError').textContent = e.reason === 'check-fails' ? `${e.message}. Tick the box to record anyway.` : e.message;
      syncRecord();
    }
  });
  $('recordCancel').addEventListener('click', async () => { try { showJob((await api.cancel()).job); } catch { /* the next poll shows it */ } });

  function showJob(job) {
    const busy = ['starting', 'rendering', 'encoding'].includes(job.state);
    jobBusy = busy; $('stopSession').hidden = !sessionReady || jobBusy;
    $('recordBusy').hidden = !busy; $('recordIdle').hidden = busy;
    if (busy) {
      const { done, total } = job.frames, now = Date.now();
      $('recordPhase').textContent = job.phase;
      if (job.state === 'rendering') {
        $('recordBar').value = total ? done / total : 0;
        const el = (now - job.renderStartedAt) / 1000, left = done > 3 ? el / done * (total - done) : null;
        $('recordDetail').textContent = `Frame ${done} of ${total}${left !== null ? `, about ${left < 90 ? `${Math.round(left)} s` : `${Math.round(left / 60)} min`} left` : ''}`;
      } else if (job.state === 'encoding') {
        $('recordBar').removeAttribute('value');
        $('recordDetail').textContent = `All ${total} frames are rendered. Encoding for ${Math.round((now - job.encodeStartedAt) / 1000)} s…`;
      } else { $('recordBar').removeAttribute('value'); $('recordDetail').textContent = 'A Chrome window opens and loads the splat. This can take a little while the first time.'; }
    }
    if (job.state === 'error' && lastJobState !== 'error') { $('recordError').hidden = false; $('recordError').textContent = `The recording failed: ${job.error}`; }
    if (job.state === 'cancelled' && lastJobState !== 'cancelled') { $('recordError').hidden = false; $('recordError').textContent = 'The recording was cancelled. Frames already rendered are kept and reused if the path has not changed.'; }
    if (job.state === 'done' && shownJob !== job.finishedAt) {
      shownJob = job.finishedAt;
      const r = job.result, v = $('recordVideo');
      $('recordError').hidden = true; $('recordDone').hidden = false;
      v.src = `/api/render/file/mp4?t=${job.finishedAt}`; v.poster = `/api/render/file/jpg?t=${job.finishedAt}`;
      v.play().catch(() => {});
      const seam = r.seam;
      $('recordSeam').className = seam ? (seam.ok ? 'ok' : 'bad') : '';
      $('recordSeam').replaceChildren(...(seam ? [h('b', {}, seam.ok ? '✓ The loop joins up. ' : '✕ The loop jumps where it joins. '),
        `Last frame against first: similarity ${seam.ssim.toFixed(4)}; neighbouring frames ${seam.neighbours.map(n => n.ssim.toFixed(4)).join(', ')}.`] : []),
      h('div', { class: 'hint' }, `${r.frames} frames, ${r.duration} s at ${r.fps} per second, ${r.size[0]} × ${r.size[1]}. ${r.rendered} rendered in ${r.seconds} s${r.skipped ? `, ${r.skipped} reused` : ''}.${job.override ? ' Recorded although the check failed.' : ''}`),
      ...(r.problems.length ? [h('div', { class: 'error' }, `Encoding problems: ${r.problems.join('; ')}`)] : []));
      const kinds = ['mp4', 'webm', 'jpg', 'master'].filter(k => r.files[k]), dirOf = f => f.slice(0, f.lastIndexOf('/') + 1), dir = dirOf(r.files[kinds[0]]?.file ?? '');
      const same = kinds.every(k => dirOf(r.files[k].file) === dir);                 // one folder, named once, in full
      $('recordFiles').replaceChildren(...(same && dir ? [h('li', { class: 'dir' }, `Saved in ${dir}`)] : []),
        ...kinds.map(k => h('li', {}, h('span', { title: r.files[k].file }, same ? r.files[k].file.slice(dir.length) : r.files[k].file), h('span', {}, kb(r.files[k].kb)))));
    }
    if (lastJobState !== job.state && !busy) syncRecord();
    lastJobState = job.state;
  }

  app.on('doc report', syncRecord);
  app.on('doc u', syncFrame);
  poll();
}
