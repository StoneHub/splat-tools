// The render session: one long-lived Chrome page with the splat loaded, steered over HTTP on 127.0.0.1
// (FLIGHT_PORT, default 4392). One request at a time. If the page or the browser dies, the scene is reopened
// and the request retried, so a recording survives a crash.
//
//   POST /status  -> { ready, busy, target, source, renderer, frames, reopens, ... }     (answers even while busy)
//   POST /info    -> { bbox, defaultPose, splats, boundsAgree?, ... }
//   POST /shot    { pose, size: [w, h], ss, settle, format: 'png'|'jpeg' } -> the image bytes; details in the x-flight-meta header
//   POST /stop    -> closes the browser and exits
//   POST /crash   -> kills the page on purpose (to test the reopen-and-retry path)
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { startFileServer } from './server.mjs';
import { encodeImage, openViewer, shootRaw } from './browser.mjs';
import { parsePose, parseSize } from './poses.mjs';
import { prepareContent, resolveTarget } from './source.mjs';

export const PORT = Number(process.env.FLIGHT_PORT || 4392);
const RETRIES = 4, SHOT_TIMEOUT = 180000;

/**
 * Does the viewer show the splat in the same frame as a scene pack? Both sides are in flight world.
 *   - With the splat centres at hand (WebGL), the viewer's own 0.5 to 99.5 percentile box is compared with the pack's
 *     bounds, and the per-axis medians with the medians of the pack's points. The pack keeps only solid splats, so the
 *     two populations differ a little; a wrong flip moves a median to the other side of the origin, which shows even
 *     when the box is nearly symmetric.
 *   - Otherwise the pack's bounds only have to lie inside the viewer's full box.
 * @param {{bbox: {min: number[], max: number[]}|null, robust?: number[][]|null, median?: number[]|null}} viewer
 * @param {number[][]} pack  [[lo, hi] x 3]     @param {number[]|null} [packMedian]  per-axis median of the pack's points
 */
export function compareBounds(viewer, pack, packMedian = null) {
  if (!Array.isArray(pack) || pack.length !== 3 || !viewer?.bbox) return { boundsAgree: null, note: 'no bounds to compare' };
  const r3 = v => Math.round(v * 1000) / 1000;
  const full = [0, 1, 2].map(i => [viewer.bbox.min[i], viewer.bbox.max[i]]);
  const percentile = !!viewer.robust, ref = viewer.robust ?? full;
  const scale = Math.max(...pack.map(([lo, hi]) => hi - lo));
  let agree = true, maxError = 0;
  const axes = ['x', 'y', 'z'].map((axis, i) => {
    const [lo, hi] = pack[i], [vlo, vhi] = ref[i], extent = hi - lo;
    const tolerance = percentile ? Math.max(0.1 * extent, 0.05 * scale) + 1e-3 : 0.01 * (vhi - vlo) + 1e-3;
    const error = percentile ? Math.max(Math.abs(lo - vlo), Math.abs(hi - vhi)) : Math.max(vlo - lo, hi - vhi, 0);
    const row = { axis, pack: [r3(lo), r3(hi)], viewer: [r3(vlo), r3(vhi)], error: r3(error), tolerance: r3(tolerance) };
    if (error > tolerance) agree = false;
    maxError = Math.max(maxError, error);
    if (percentile && viewer.median && packMedian) {
      const medianError = Math.abs(viewer.median[i] - packMedian[i]), medianTolerance = 0.1 * extent + 1e-3;
      Object.assign(row, { packMedian: r3(packMedian[i]), viewerMedian: r3(viewer.median[i]), medianError: r3(medianError), medianTolerance: r3(medianTolerance) });
      if (medianError > medianTolerance) agree = false;
    }
    return row;
  });
  const method = !percentile ? 'containment' : (viewer.median && packMedian ? 'percentiles and medians' : 'percentiles');
  return { boundsAgree: agree, method, maxError: r3(maxError), axes,
    note: agree ? `the viewer shows the splat in the same frame as the scene pack${percentile ? '' : ' (weak check: the pack bounds lie inside the viewer box; use the webgl renderer for the percentile check)'}`
      : 'the viewer and scene.json disagree about where the splat is: check transform.flip (flight pack --flip) and that --source is the file that was packed' };
}

/** Per-axis medians of a scene pack's points.bin (16 bytes per point: float32 x, y, z, then rgb and opacity), sampled. */
export function packMedians(sceneDir, meta) {
  try {
    const buf = readFileSync(path.join(sceneDir, meta.files?.points ?? 'points.bin'));
    const n = Math.floor(buf.length / 16), stride = Math.max(1, Math.floor(n / 200000)), count = Math.ceil(n / stride);
    if (!n) return null;
    const axes = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
    for (let i = 0, k = 0; i < n; i += stride, k++) for (let r = 0; r < 3; r++) axes[r][k] = buf.readFloatLE(i * 16 + r * 4);
    return axes.map(a => a.sort()[count >> 1]);
  } catch { return null; }
}

/**
 * Start a session and keep it running. Resolves once the splat is loaded.
 * @param {{target: string, source?: string, headless?: boolean, port?: number, renderer?: 'webgl'|'webgpu', sog?: boolean, log?: Function}} o
 * @returns {Promise<{port: number, info: object, close(): Promise<void>, closed: Promise<void>}>}
 */
export async function startSession({ target, source, headless = false, port = PORT, renderer = 'webgl', sog = false, log = console.error }) {
  const t = resolveTarget(target, { source });
  const started = Date.now();
  const st = { ready: false, busy: false, frames: 0, reopens: 0, loadMs: null, lastError: null };
  let V = null, dead = true, closing = false, files = null, content = null;

  // the control port first, so a second `session start` fails at once instead of after loading a scene
  const http = createServer();
  await new Promise((ok, no) => http.once('error', e => no(e.code === 'EADDRINUSE'
    ? new Error(`port ${port} is in use: a session is probably running already (flight session status, flight session stop), or pass --port`) : e)).listen(port, '127.0.0.1', ok));

  async function open() {
    if (V) await V.browser.close().catch(() => {});
    V = null;
    const v = await openViewer({ origin: files.origin, contentUrl: files.contentUrl, headless, flip: t.flip, renderer, onLog: s => log(s) });
    v.page.on('crash', () => { dead = true; log('page crashed'); });
    v.browser.on('disconnected', () => { dead = true; });
    V = v; dead = false; st.loadMs = v.loadMs;
    log(`loaded ${t.name}: ${v.info.splats} splats, ${v.info.renderer}, ${(v.loadMs / 1000).toFixed(1)} s`);
  }
  async function withPage(fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (dead) {
          if (st.ready) { st.reopens++; if (!attempt) log('the viewer was lost since the last request, reopening'); }
          await open();
        }
        return await fn(V.page);
      } catch (e) {
        st.lastError = String(e.message).split('\n')[0];
        if (attempt >= (st.ready ? RETRIES : 1) || closing) throw new Error(`the viewer page failed ${attempt + 1} times; last error: ${st.lastError}`);
        log(`page lost (${st.lastError}), reopening`);
        dead = true;
      }
    }
  }
  const timed = (p, ms, what) => { let h; return Promise.race([p, new Promise((_, no) => { h = setTimeout(() => no(new Error(`${what} timed out after ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(h)); };

  const describe = () => ({
    target: t.sceneDir ?? t.source, sceneDir: t.sceneDir, name: t.name, source: t.source, content: content?.file, load: content?.mode,
    renderer: V?.info?.renderer ?? renderer, headless, port, filePort: files?.port, pid: process.pid,
  });
  const handlers = {
    async info() {
      await withPage(async () => {});
      const i = V.info;
      const out = { ...describe(), splats: i.splats, drawn: i.drawn, bbox: i.bbox, robustBounds: i.robust, defaultPose: i.defaultPose, flip: i.flip, loadMs: st.loadMs, settle: i.settle };
      if (i.flipNote) out.warning = i.flipNote;
      if (t.meta?.bounds) Object.assign(out, compareBounds(i, t.meta.bounds, packMedians(t.sceneDir, t.meta)));
      return out;
    },
    async shot({ pose, size, ss = 1, settle = 0, format = 'png' }) {
      const q = parsePose(pose), [width, height] = parseSize(size);
      if (!(Number.isInteger(ss) && ss >= 1 && ss <= 8 && Math.max(width, height) * ss <= 16384)) throw Object.assign(new Error(`ss must be a whole number from 1 to 8 with size x ss within 16384 pixels, got ${ss}`), { status: 400 });
      if (format !== 'png' && format !== 'jpeg') throw Object.assign(new Error('format must be png or jpeg'), { status: 400 });
      const t0 = Date.now();
      const raw = await withPage(pg => timed(shootRaw(pg, q, { width, height, ss, settle }), SHOT_TIMEOUT, 'frame'));
      const image = await encodeImage(raw, format);
      st.frames++;
      return { image, type: `image/${format}`, meta: { width, height, ss, renderMs: raw.ms, settleFrames: raw.waited, ms: Date.now() - t0, reopens: st.reopens } };
    },
    async crash() {
      if (!V) return { crashed: false };
      const cdp = await V.page.context().newCDPSession(V.page);
      cdp.send('Page.crash').catch(() => {});
      await new Promise(r => setTimeout(r, 300));
      return { crashed: true };
    },
  };

  let queue = Promise.resolve();      // one request at a time
  let resolveClosed; const closed = new Promise(r => { resolveClosed = r; });
  async function close() {
    if (closing) return closed;
    closing = true;
    await V?.browser.close().catch(() => {});
    await files?.close().catch(() => {});
    http.closeAllConnections?.();
    await new Promise(r => http.close(() => r()));
    resolveClosed();
  }
  const send = (res, code, obj) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
  http.on('request', (req, res) => {
    let data = '';
    req.on('data', c => { data += c; });
    req.on('end', () => {
      const cmd = req.url.slice(1).split('?')[0];
      if (cmd === 'status') return send(res, 200, { ...st, ...describe(), uptime: Math.round((Date.now() - started) / 1000) });
      if (cmd === 'stop') { send(res, 200, { stopped: true }); setTimeout(close, 20); return; }
      const h = handlers[cmd];
      if (!h) return send(res, 404, { error: `unknown session command "${cmd}"` });
      let body;
      try { body = data ? JSON.parse(data) : {}; } catch { return send(res, 400, { error: 'request body is not JSON' }); }
      queue = queue.then(async () => {
        st.busy = true;
        try {
          if (!st.ready) throw Object.assign(new Error('the session is still loading the splat'), { status: 503 });
          const r = await h(body);
          if (r.image) res.writeHead(200, { 'content-type': r.type, 'content-length': r.image.length, 'x-flight-meta': JSON.stringify(r.meta) }).end(r.image);
          else send(res, 200, r);
        } catch (e) { send(res, e.status || (/^pose|^size/.test(e.message) ? 400 : 500), { error: e.message }); }
        finally { st.busy = false; }
      });
    });
  });

  try {
    content = await prepareContent(t, { sog, log });
    files = await startFileServer();
    files.setContent(content.file);
    log(`serving ${path.basename(content.file)} (${content.mode}) on ${files.origin}`);
    await withPage(async () => {});
    st.ready = true;
  } catch (e) {
    await close();
    if (/viewer page failed|did not load/.test(e.message)) e.message += `. If the splat is too large to load directly, try --sog (converts it once to a compressed .sog)${renderer === 'webgpu' ? ', or the default --renderer webgl' : ''}.`;
    throw e;
  }
  return { port, info: await handlers.info(), close, closed };
}

/** Talk to a running session. Returns parsed JSON, or `{ image: Buffer, meta }` for /shot. */
export async function call(cmd, body = {}, { port = PORT } = {}) {
  let res;
  try { res = await fetch(`http://127.0.0.1:${port}/${cmd}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(900000) }); }
  catch (e) {
    const code = e.cause?.code || e.code;
    if (code === 'ECONNREFUSED') throw new Error(`no render session on port ${port}. Start one: flight session start <sceneDir|splat>`);
    if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') throw new Error('the render session went away during the request (was it stopped?)');
    throw new Error(`could not reach the render session on port ${port}: ${e.cause?.message || e.message}`);
  }
  if (res.headers.get('content-type')?.startsWith('image/')) {
    return { image: Buffer.from(await res.arrayBuffer()), meta: JSON.parse(res.headers.get('x-flight-meta') || '{}') };
  }
  const out = await res.json().catch(() => ({ error: `session answered ${res.status}` }));
  if (!res.ok) throw new Error(out.error || `session answered ${res.status}`);
  return out;
}
