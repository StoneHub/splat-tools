export function createBrowserExporter(st, run) {
  const $ = id => document.getElementById(id);
  const dialog = $('exportDialog');
  const video = $('exVideo');
  const startButton = $('exStart');
  const cancelButton = $('exCancel');
  const phase = $('exPhase');
  const options = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/mp4'];
  let job = null, resultUrl = null, controller = null;
  for (const id of ['exOverrideWrap', 'exSession', 'exStopSession', 'exBar']) $(id).hidden = true;

  const update = () => {
    startButton.disabled = !!controller || !st.app.compiled;
    cancelButton.disabled = !controller;
  };
  const status = () => ({ job });
  async function start() {
    if (controller || !st.app.compiled) return status();
    const mimeType = options.find(type => globalThis.MediaRecorder?.isTypeSupported(type));
    if (!mimeType) throw new Error('This browser has no supported video encoder.');
    const { app } = st;
    const previous = { u: app.u, view: st.view };
    const abort = controller = new AbortController();
    let stream, recorder, timer;
    job = { state: 'rendering' };
    phase.textContent = 'Recording…';
    update();
    try {
      st.enterPath();
      st.setView('camera');
      st.seek(0);
      await st.monitor.ready;
      const canvas = document.querySelector('#monitor iframe')?.contentDocument?.querySelector('#stage canvas');
      if (!canvas?.captureStream || st.mon.rough) throw new Error('The live 3D view is required for recording.');
      if (abort.signal.aborted) return status();
      stream = canvas.captureStream(30);
      recorder = new MediaRecorder(stream, { mimeType });
      const chunks = [];
      const finished = new Promise((resolve, reject) => {
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.onerror = event => reject(event.error);
        recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
      });
      const stop = () => { if (recorder.state === 'recording') recorder.stop(); };
      abort.signal.addEventListener('abort', stop, { once: true });
      recorder.start();
      st.play();
      timer = setTimeout(stop, app.doc.duration * 1000);
      const blob = await finished;
      if (abort.signal.aborted) return status();
      if (!blob.size) throw new Error('The browser produced an empty recording.');
      if (resultUrl) URL.revokeObjectURL(resultUrl);
      resultUrl = URL.createObjectURL(blob);
      video.src = resultUrl;
      video.hidden = false;
      $('exPlaceholder').hidden = true;
      const link = document.createElement('a');
      link.href = resultUrl;
      link.download = (app.doc.name || 'flight') + (blob.type.includes('mp4') ? '.mp4' : '.webm');
      link.textContent = 'Download video';
      $('exFiles').replaceChildren(link);
      job = { state: 'done' };
      phase.textContent = '';
      return status();
    } catch (error) {
      job = { state: 'error', error: error.message };
      phase.textContent = error.message;
      throw error;
    } finally {
      clearTimeout(timer);
      stream?.getTracks().forEach(track => track.stop());
      controller = null;
      st.seek(previous.u);
      st.setView(previous.view);
      update();
    }
  }

  startButton.onclick = () => run('export_video', {}).catch(error => { phase.textContent = error.message; });
  st.app.on('doc', update);
  return {
    get isOpen() { return dialog.open; },
    open() { update(); if (!dialog.open) dialog.showModal(); },
    close() { dialog.close(); },
    start, status,
    cancel() {
      if (controller) {
        controller.abort();
        job = { state: 'cancelled' };
        phase.textContent = 'Cancelled';
      }
      return status();
    },
    stopSession: status,
  };
}
