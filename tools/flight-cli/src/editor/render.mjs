// The editor's link to the true renderer. It owns no rendering code: it starts `flight session start <sceneDir>` as a
// child process the first time a true frame or a recording is asked for, talks to it with the session's own client
// (`call`), and runs `flight record` and `flight encode` as child processes for a recording, so the editor's video
// is made by exactly the code path the command line uses.
//
//   const r = createRenderer({ sceneDir, cwd });
//   r.status()                              -> { session: { state, port, log, error }, job }
//   await r.frame(pose, size)               -> { image: Buffer (jpeg), meta }
//   r.record({ file, override })            -> job (runs in the background; poll status())
//   r.cancel()      await r.stop()          stop() also stops a session this editor started
//
// A session that is already running for the same scene on the usual port is used as it is and left running.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORT, call } from '../render/session.mjs';
import { planFromCompiled, planHash } from '../render/poses.mjs';
import { loadScene } from '../pack/load.mjs';
import { loadFlight } from '../path/load.mjs';
import { compileFlight } from '../path/compile.mjs';
import { checkFlight } from '../check/check.mjs';

const BIN = fileURLToPath(new URL('../../bin/flight.mjs', import.meta.url));
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const freePort = () => new Promise((ok, no) => { const s = createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const lastLines = (s, n = 4) => String(s).trim().split('\n').filter(Boolean).slice(-n).join(' | ');

/** Compile the saved flight and check it, as `flight check` does. -> { compiled, report } */
export function checkSaved(sceneDir, file) {
  const scene = loadScene(sceneDir, { points: false });
  const compiled = compileFlight(loadFlight(file), scene);
  return { compiled, report: checkFlight(compiled, scene) };
}

export function createRenderer({ sceneDir, cwd = process.cwd(), log = () => {}, sessionPort = null, env = process.env }) {
  sceneDir = path.resolve(sceneDir);
  const ses = { state: 'stopped', port: null, external: false, child: null, log: [], error: null, starting: null };
  let job = { state: 'idle' }, jobChild = null, jobTimer = null, stopping = false;

  const note = line => { ses.log.push(line); if (ses.log.length > 30) ses.log.shift(); log(line); };

  async function ensureSession() {
    if (ses.state === 'ready') {
      try { await call('status', {}, { port: ses.port }); return ses.port; }
      catch { ses.state = 'stopped'; ses.child = null; }
    }
    if (ses.starting) return ses.starting;
    ses.starting = (async () => {
      ses.state = 'starting'; ses.error = null; ses.log = [];
      try {
        const r = await call('status', {}, { port: PORT });
        if (r.ready && r.sceneDir === sceneDir) {
          Object.assign(ses, { state: 'ready', port: PORT, external: true });
          note(`using the render session already running on port ${PORT}`);
          return PORT;
        }
      } catch { /* none running: start one */ }
      const port = sessionPort ?? await freePort();
      note('starting the renderer: a Chrome window opens and loads the splat');
      const child = spawn(process.execPath, [BIN, 'session', 'start', sceneDir, '--port', String(port)], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      Object.assign(ses, { child, port, external: false });
      try {
        await new Promise((ok, no) => {
          let err = '';
          const timer = setTimeout(() => no(new Error('the renderer did not become ready in 10 minutes')), 600000);
          child.stdout.on('data', d => { for (const l of String(d).split('\n').filter(Boolean)) { note(l); if (/^ready on /.test(l)) { clearTimeout(timer); ok(); } } });
          child.stderr.on('data', d => { err += d; for (const l of String(d).split('\n').filter(Boolean)) note(l); });
          child.once('error', e => { clearTimeout(timer); no(new Error(`could not start the renderer: ${e.message}`)); });
          child.once('exit', code => { clearTimeout(timer); no(new Error(`the renderer stopped before it was ready (exit ${code}): ${lastLines(err) || 'no message'}`)); });
        });
      } catch (e) {
        child.kill();
        Object.assign(ses, { state: 'error', error: e.message, child: null });
        throw fail(502, e.message);
      }
      child.once('exit', () => { if (ses.child === child) Object.assign(ses, { state: 'stopped', child: null }); });
      ses.state = 'ready';
      return port;
    })().finally(() => { ses.starting = null; });
    return ses.starting;
  }

  async function frame(pose, size) {
    const port = await ensureSession();
    try { return await call('shot', { pose, size, ss: 1, format: 'jpeg' }, { port }); }
    catch (e) { throw fail(502, e.message); }
  }

  /** Run one `flight <command>` to the end. Resolves with its --json output. */
  function runFlight(args) {
    return new Promise((ok, no) => {
      const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      jobChild = child;
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; if (err.length > 1 << 16) err = err.slice(-(1 << 15)); });
      child.once('error', e => no(new Error(`could not run flight ${args[0]}: ${e.message}`)));
      child.once('close', (code, signal) => {
        if (jobChild === child) jobChild = null;
        if (signal) return no(Object.assign(new Error('cancelled'), { cancelled: true }));
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* not JSON */ }
        if (code === 0 && parsed) return ok(parsed);
        // `flight encode` exits 1 with a full report when a file misses its budget: still a result
        if (parsed && parsed.files) return ok(parsed);
        no(new Error(lastLines(err).replace(/^flight \w+: /, '') || `flight ${args[0]} exited ${code}`));
      });
    });
  }

  /**
   * Record the saved flight and encode it. Refuses while the check fails, unless `override`.
   * Resolves as soon as the job has started; the work goes on in the background.
   */
  async function record({ file, override = false }) {
    if (['starting', 'rendering', 'encoding'].includes(job.state)) throw fail(409, 'a recording is already running');
    let compiled, report;
    try { ({ compiled, report } = checkSaved(sceneDir, file)); }
    catch (e) { throw fail(422, `the saved flight cannot be recorded: ${e.message.split('\n')[0]}`); }
    if (!report.ok && !override) {
      throw fail(409, `the check fails (${report.failures.length} problem${report.failures.length === 1 ? '' : 's'}), so nothing was recorded`,
        { reason: 'check-fails', failures: report.failures.map(f => ({ check: f.check, kind: f.kind, message: f.message })) });
    }
    const plan = planFromCompiled(compiled, { name: compiled.name });
    const out = path.resolve(cwd, 'out', 'renders', plan.name), frames = path.join(out, 'frames');
    const mine = job = { state: 'starting', name: plan.name, out, frames: { done: 0, total: plan.frames }, startedAt: Date.now(), checkOk: report.ok, override: !report.ok,
      phase: 'Starting the renderer', result: null, error: null };
    (async () => {
      try {
        const port = await ensureSession();
        if (mine !== job || job.state === 'cancelled') return;
        // The same fingerprint `flight record` keeps in record.json: frames of this exact recording are resumed,
        // anything else in the directory is rendered again.
        let fresh = false;
        try {
          const status = await call('status', {}, { port });
          const old = JSON.parse(readFileSync(path.join(out, 'record.json'), 'utf8'));
          fresh = old.hash !== planHash(plan, { ss: 1, content: status.content, renderer: status.renderer });
        } catch { fresh = existsSync(frames); }
        const t0 = Date.now() - 1500;
        Object.assign(job, { state: 'rendering', phase: 'Rendering frames', renderStartedAt: Date.now() });
        jobTimer = setInterval(() => {
          try {
            let n = 0;
            for (const f of readdirSync(frames)) if (/^f-\d{5}\.png$/.test(f) && Number(f.slice(2, 7)) < plan.frames && (!fresh || statSync(path.join(frames, f)).mtimeMs >= t0)) n++;
            job.frames.done = Math.min(plan.frames, n);
            if (n >= plan.frames) job.phase = 'Joining the frames into a master video';
          } catch { /* the directory is not there yet */ }
        }, 400);
        const rec = await runFlight(['record', file, '--port', String(port), '--out', out, '--json', ...(fresh ? ['--fresh'] : [])]);
        clearInterval(jobTimer);
        job.frames.done = plan.frames;
        Object.assign(job, { state: 'encoding', phase: 'Encoding MP4, WebM and poster', encodeStartedAt: Date.now(), record: rec });
        const enc = await runFlight(['encode', rec.master, '--json']);
        const files = Object.fromEntries(Object.entries({ master: { file: rec.master, kb: rec.video?.kb }, ...enc.files })
          .map(([k, f]) => [k, { file: f.file, kb: f.kb ?? Math.round(statSync(f.file).size / 100) / 10, width: f.width, height: f.height, method: f.method }]));
        Object.assign(job, { state: 'done', phase: 'Done', finishedAt: Date.now(),
          result: { name: rec.name, out: rec.out, frames: rec.frames, fps: rec.fps, duration: rec.duration, size: rec.size, seconds: rec.seconds, rendered: rec.rendered, skipped: rec.skipped,
            seam: rec.seam, files, encodeOk: enc.ok, problems: enc.problems ?? [], maxKb: enc.maxKb } });
      } catch (e) {
        clearInterval(jobTimer);
        if (mine !== job) return;
        Object.assign(job, e.cancelled || job.state === 'cancelled' ? { state: 'cancelled', phase: 'Cancelled' } : { state: 'error', phase: 'Failed', error: e.message });
      }
    })();
    return job;
  }

  function cancel() {
    if (!['starting', 'rendering', 'encoding'].includes(job.state)) return job;
    job.state = 'cancelled'; job.phase = 'Cancelled';
    clearInterval(jobTimer);
    jobChild?.kill('SIGTERM');
    return job;
  }

  /** The files of the last finished recording, by kind. Only these are ever served. */
  const mediaFile = kind => (job.state === 'done' ? job.result.files[kind]?.file ?? null : null);

  async function stopSession() {
    const child = ses.child;
    if (!child || ses.external) { if (ses.state !== 'starting') Object.assign(ses, { state: 'stopped', child: null }); return; }
    const gone = new Promise(r => child.once('exit', r));
    try { await call('stop', {}, { port: ses.port }); } catch { child.kill('SIGTERM'); }
    await Promise.race([gone, new Promise(r => setTimeout(r, 8000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    Object.assign(ses, { state: 'stopped', child: null });
  }

  async function stop() {
    if (stopping) return;
    stopping = true;
    cancel();
    await stopSession();
    stopping = false;
  }

  return {
    status: () => ({ session: { state: ses.state, port: ses.port, external: ses.external, error: ses.error, log: ses.log.slice(-6) }, job }),
    frame, record, cancel, stop, stopSession, mediaFile,
    /** Last resort for process exit: no waiting. */
    killNow() { jobChild?.kill('SIGKILL'); if (ses.child && !ses.external) ses.child.kill('SIGTERM'); },
  };
}
