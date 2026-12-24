// Local file server for the render session: our viewer page, the viewer bundle from
// @playcanvas/supersplat-viewer, and the splat file itself (with HTTP Range), on 127.0.0.1 only.
//   const fs = await startFileServer({ port: 4391 });
//   fs.setContent('/abs/scene.ply');   ->  fs.contentUrl  ("/content/scene.ply?v=...")
import { createServer } from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FILE_PORT = Number(process.env.FLIGHT_FILE_PORT || 4391);
export const PAGE = path.join(here, 'page.html');

/** Directory of the viewer's standalone bundle (index.js with the engine inside, index.css, wasm decoders). */
export function viewerDir() {
  const main = fileURLToPath(import.meta.resolve('@playcanvas/supersplat-viewer'));     // .../dist/index.js
  return path.join(path.dirname(main), '..', 'public');
}
export const VIEWER_FILES = new Set(['index.js', 'index.css', 'index.js.map', 'gsaf-decoder.wasm', 'zstd-decoder.wasm']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.map': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };

/**
 * Parse a Range header against a file size.
 * @returns {null | {start: number, end: number} | 'invalid'}  null: no (usable) range, send the whole file;
 *   'invalid': unsatisfiable (416); otherwise inclusive byte offsets.
 */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;      // malformed or multi-range: ignore, as RFC 9110 allows
  let start, end;
  if (m[1] === '') {                                         // suffix: the last N bytes
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

/** Send one file, honouring Range and HEAD. Never caches (a 1.8 GB splat does not belong in Chrome's disk cache). */
export function sendFile(req, res, file, { type } = {}) {
  let st;
  try { st = statSync(file); } catch { st = null; }
  if (!st?.isFile()) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
  const head = { 'content-type': type || TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'accept-ranges': 'bytes', 'cache-control': 'no-store', 'last-modified': st.mtime.toUTCString() };
  const range = parseRange(req.headers.range, st.size);
  if (range === 'invalid') { res.writeHead(416, { ...head, 'content-range': `bytes */${st.size}` }).end(); return; }
  const { start, end } = range ?? { start: 0, end: st.size - 1 };
  head['content-length'] = st.size === 0 ? 0 : end - start + 1;
  if (range) head['content-range'] = `bytes ${start}-${end}/${st.size}`;
  res.writeHead(range ? 206 : 200, head);
  if (req.method === 'HEAD' || st.size === 0) { res.end(); return; }
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * @param {{port?: number, host?: string, fallback?: boolean}} [o]  fallback: take any free port when `port` is busy
 * @returns {Promise<{server, port, origin, setContent(file): string, contentUrl: string|null, close(): Promise<void>}>}
 */
export async function startFileServer({ port = FILE_PORT, host = '127.0.0.1', fallback = true } = {}) {
  const vdir = viewerDir();
  const state = { content: null, contentUrl: null };
  const server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }).end(); return; }
    let p;
    try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
    if (p === '/' || p === '/index.html') {      // read per request, so the page can be edited without a restart
      res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' }).end(req.method === 'HEAD' ? undefined : readFileSync(PAGE));
    } else if (p.startsWith('/viewer/') && VIEWER_FILES.has(p.slice(8))) {
      sendFile(req, res, path.join(vdir, p.slice(8)));
    } else if (p.startsWith('/content/') && state.content && p.slice(9) === path.basename(state.content)) {
      sendFile(req, res, state.content, { type: 'application/octet-stream' });
    } else if (p === '/favicon.ico') {
      res.writeHead(204).end();
    } else res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  });
  const listen = pt => new Promise((ok, no) => { server.once('error', no); server.listen(pt, host, () => { server.off('error', no); ok(); }); });
  try { await listen(port); }
  catch (e) { if (e.code !== 'EADDRINUSE' || !fallback) throw e; await listen(0); }
  const actual = server.address().port;
  return {
    server, port: actual, origin: `http://${host}:${actual}`,
    get content() { return state.content; },
    get contentUrl() { return state.contentUrl; },
    /** Serve exactly this one file under /content/<basename>. Returns its URL path. */
    setContent(file) {
      state.content = path.resolve(file);
      const st = statSync(state.content);
      state.contentUrl = `/content/${encodeURIComponent(path.basename(state.content))}?v=${Math.round(st.mtimeMs)}-${st.size}`;
      return state.contentUrl;
    },
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
