// The editor's server, on 127.0.0.1 only. It serves the page (editor/), the pure modules the page runs unchanged
// (scene, path, check, preview), the scene pack's files, and a small JSON API:
//
//   GET  /api/state                 { scene, file: { path, exists, flight, errors, problem }, defaults }
//   GET  /api/flight                the file as it is on disk now
//   PUT  /api/flight                { flight, force? } -> { path, bytes }      422 not valid, 409 name taken or changed on disk
//   GET  /api/render/status         { session, job }
//   POST /api/render/frame          { pose, size } -> image/jpeg (starts the render session when needed)
//   POST /api/render/record         { override? } -> { job }                   409 while the check fails
//   POST /api/render/cancel         POST /api/render/stop
//   GET  /api/render/file/<kind>    mp4 | webm | jpg | master of the last recording (with Range, for <video>)
//
//   const ed = await startEditor({ sceneDir, file, port });   ed.url, ed.close()
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendFile, viewerDir, VIEWER_FILES } from '../render/server.mjs';
import { resolveTarget, isUrl } from '../render/source.mjs';
import { createStore } from './store.mjs';
import { createRenderer } from './render.mjs';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EDITOR_DIR = path.join(repo, 'editor'), STUDIO_DIR = path.join(repo, 'studio');
// The engine modules the page may load. They are pure (no Node imports), so the page computes what the CLI computes.
const SRC_MODULES = new Set(['scene/scene.mjs', 'path/compile.mjs', 'path/spline.mjs', 'path/fit.mjs', 'check/check.mjs', 'preview/points.mjs']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.bin': 'application/octet-stream',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.jpg': 'image/jpeg' };
const MAX_BODY = 4 << 20;

/**
 * @param {{ sceneDir: string, file?: string|null, port?: number, cwd?: string, log?: Function, sessionPort?: number }} o
 * @returns {Promise<{ port: number, url: string, scene: object, store: object, renderer: object, close(): Promise<void> }>}
 */
export async function startEditor({ sceneDir, file = null, port = 4393, cwd = process.cwd(), log = () => {}, sessionPort = null, page = 'editor' }) {
  const dir = path.resolve(cwd, sceneDir ?? '');
  let meta;
  try { meta = JSON.parse(readFileSync(path.join(dir, 'scene.json'), 'utf8')); }
  catch { throw new Error(`${sceneDir} is not a scene pack (no readable scene.json). Run: flight pack <splat.ply>`); }
  const store = createStore({ cwd, file, defaultName: `${meta.name ?? path.basename(dir)}-loop` });
  const renderer = createRenderer({ sceneDir: dir, cwd, log, sessionPort });
  // The splat itself, for the studio's live monitor: served from this origin so the page can drive the viewer directly.
  const splat = () => {
    try {
      const t = resolveTarget(dir);
      if (isUrl(t.source)) return { file: null, url: t.source, flip: t.flip, problem: null };
      const st = statSync(t.source), base = path.basename(t.source);
      return { file: t.source, base, url: `/content/${encodeURIComponent(base)}?v=${Math.round(st.mtimeMs)}-${st.size}`, flip: t.flip, bytes: st.size, problem: null };
    } catch (e) { return { file: null, url: null, flip: meta.transform?.flip ?? null, problem: e.message }; }
  };
  const sceneFiles = () => {
    let m = meta;
    try { m = JSON.parse(readFileSync(path.join(dir, 'scene.json'), 'utf8')); } catch { /* being rewritten: keep the last good one */ }
    return { 'scene.json': 'scene.json', 'points.bin': m.files?.points ?? 'points.bin', 'occ.bin': m.files?.occ ?? 'occ.bin', 'ground.bin': m.files?.ground ?? 'ground.bin' };
  };

  const json = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(b) }).end(b); };
  const body = req => new Promise((ok, no) => {
    let size = 0; const parts = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { no(Object.assign(new Error('request too large'), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { ok(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { no(Object.assign(new Error('the request body is not JSON'), { status: 400 })); } });
    req.on('error', no);
  });

  const api = {
    'GET /api/state': () => ({ scene: { name: meta.name, dir }, file: store.load(), defaults: { name: store.name }, cwd,
      splat: (({ url, flip, bytes, problem }) => ({ url, flip, bytes: bytes ?? null, problem }))(splat()) }),
    'GET /api/flight': () => store.load(),
    'PUT /api/flight': async req => { const b = await body(req); return store.save(b.flight, { force: b.force === true }); },
    'GET /api/render/status': () => renderer.status(),
    'POST /api/render/record': async req => {
      const b = await body(req);
      if (!existsSync(store.path)) throw Object.assign(new Error('the flight has not been saved yet'), { status: 409 });
      return { job: await renderer.record({ file: store.path, override: b.override === true }) };
    },
    'POST /api/render/cancel': () => ({ job: renderer.cancel() }),
    'POST /api/render/stop': async () => { await renderer.stopSession(); return renderer.status(); },
  };

  const server = createServer(async (req, res) => {
    try {
      // Only this machine's own pages may talk to the editor: it writes a file and starts programs.
      const host = String(req.headers.host ?? ''), okHosts = [`127.0.0.1:${actual}`, `localhost:${actual}`];
      if (!okHosts.includes(host)) return json(res, 403, { error: 'this editor only answers on 127.0.0.1' });
      const origin = req.headers.origin;
      if (origin && !okHosts.some(h => origin === `http://${h}`)) return json(res, 403, { error: 'requests from other sites are refused' });
      let p;
      try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return json(res, 400, { error: 'bad path' }); }

      if (p.startsWith('/api/')) {
        if (req.method === 'POST' && p === '/api/render/frame') {
          const b = await body(req), r = await renderer.frame(b.pose, b.size);
          return res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': r.image.length, 'cache-control': 'no-store', 'x-flight-meta': JSON.stringify(r.meta ?? {}) }).end(r.image);
        }
        if (req.method === 'GET' && p.startsWith('/api/render/file/')) {
          const f = renderer.mediaFile(p.slice('/api/render/file/'.length));
          return f ? sendFile(req, res, f, { type: TYPES[path.extname(f).toLowerCase()] }) : json(res, 404, { error: 'no such recording' });
        }
        const h = api[`${req.method} ${p}`];
        if (!h) return json(res, 404, { error: `unknown request ${req.method} ${p}` });
        return json(res, 200, await h(req));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
      if (p === '/' || p === '/index.html') return sendFile(req, res, path.join(page === 'studio' ? STUDIO_DIR : EDITOR_DIR, 'index.html'), { type: TYPES['.html'] });
      if (p.startsWith('/studio/')) {
        const f = path.join(STUDIO_DIR, p.slice(8));
        if (!f.startsWith(STUDIO_DIR + path.sep) || !TYPES[path.extname(f).toLowerCase()]) return json(res, 404, { error: 'not found' });
        return sendFile(req, res, f, { type: TYPES[path.extname(f).toLowerCase()] });
      }
      if (p.startsWith('/viewer/') && VIEWER_FILES.has(p.slice(8))) return sendFile(req, res, path.join(viewerDir(), p.slice(8)));
      if (p.startsWith('/content/')) {
        const sp = splat();
        if (sp.file && p.slice(9) === sp.base) return sendFile(req, res, sp.file, { type: 'application/octet-stream' });
        return json(res, 404, { error: sp.problem ?? 'no such splat' });
      }
      if (p === '/favicon.ico') return res.writeHead(204).end();
      if (p.startsWith('/editor/')) {
        const f = path.join(EDITOR_DIR, p.slice(8));
        if (!f.startsWith(EDITOR_DIR + path.sep) || !TYPES[path.extname(f).toLowerCase()]) return json(res, 404, { error: 'not found' });
        return sendFile(req, res, f, { type: TYPES[path.extname(f).toLowerCase()] });
      }
      if (p.startsWith('/src/') && SRC_MODULES.has(p.slice(5))) return sendFile(req, res, path.join(repo, 'src', p.slice(5)), { type: TYPES['.mjs'] });
      if (p.startsWith('/scene/')) {
        const f = sceneFiles()[p.slice(7)];
        if (f && !f.includes('/') && !f.includes('\\') && !f.startsWith('.')) return sendFile(req, res, path.join(dir, f), { type: TYPES[path.extname(f).toLowerCase()] ?? 'application/octet-stream' });
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      const { status = 500, message, ...extra } = e;
      if (!res.headersSent) json(res, status, { error: e.message, ...extra });
      else res.destroy();
    }
  });
  await new Promise((ok, no) => {
    server.once('error', e => no(e.code === 'EADDRINUSE'
      ? new Error(`port ${port} is in use. If the editor is already running, open http://127.0.0.1:${port}; otherwise pass --port`) : e));
    server.listen(port, '127.0.0.1', ok);
  });
  const actual = server.address().port;
  let closed = null;
  return {
    port: actual, url: `http://127.0.0.1:${actual}/`, scene: { name: meta.name, dir }, store, renderer,
    close() {
      closed ??= (async () => {
        await renderer.stop().catch(() => {});
        server.closeAllConnections?.();
        await new Promise(r => server.close(() => r()));
      })();
      return closed;
    },
  };
}
