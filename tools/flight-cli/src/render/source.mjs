// What the render session loads: resolve `flight session start <sceneDir|splat> [--source file|url]` to one local file.
// Splats are loaded directly (a 1.8 GB .ply loads in about 6 s on WebGL). `--sog` converts once with splat-transform
// and caches the result, for machines where the direct load does not fit.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SPLAT_EXT = /\.(ply|sog|spz|splat|ksplat|lcc2)$/i;
export const isUrl = s => /^https?:\/\//i.test(String(s));
export const cacheDir = () => path.resolve(process.env.FLIGHT_CACHE || 'out/cache');
/** File name of a path or URL, with URL escapes decoded and nothing that could leave a directory. */
const urlBase = s => {
  if (!isUrl(s)) return path.basename(s);
  let b = path.basename(new URL(s).pathname);
  try { b = decodeURIComponent(b); } catch { /* keep the escaped form */ }
  return b.replace(/[/\\\0]/g, '_');
};

/**
 * @param {string} target   a scene pack directory (with scene.json) or a splat file or URL
 * @param {{source?: string}} [o]   source overrides scene.json's `source`
 * @returns {{sceneDir: string|null, meta: object|null, source: string, name: string, flip: number[]|null}}
 *   source is a local path or an http(s) URL; flip is scene.json's transform.flip (null for a bare splat: the viewer's own orientation)
 */
export function resolveTarget(target, { source } = {}) {
  if (!target) throw new Error('usage: flight session start <sceneDir|splat> [--source file|url] [--headless] [--port n]');
  let sceneDir = null, meta = null;
  if (!isUrl(target) && existsSync(target) && statSync(target).isDirectory()) {
    const f = path.join(target, 'scene.json');
    if (!existsSync(f)) throw new Error(`${target} is not a scene pack (no scene.json). Give a scene directory from \`flight pack\`, or a splat file.`);
    try { meta = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new Error(`${f} is not valid JSON: ${e.message}`); }
    sceneDir = path.resolve(target);
  }
  let src = source ?? (sceneDir ? meta.source : target);
  if (!src) throw new Error(`${path.join(target, 'scene.json')} has no "source". Pass --source <splat file or url>.`);
  if (!isUrl(src)) {
    src = path.resolve(sceneDir && !source ? sceneDir : '.', src);
    if (!existsSync(src) || !statSync(src).isFile()) {
      throw new Error(sceneDir && !source ? `the scene's source splat is missing: ${src}. Pass --source <file|url> to render from another copy.` : `no such splat file: ${src}`);
    }
    if (!SPLAT_EXT.test(src)) throw new Error(`${src} is not a splat file the viewer reads (.ply, .sog, .spz, .splat, .ksplat, .lcc2)`);
  }
  const flip = meta?.transform?.flip ?? null;
  if (flip && !(Array.isArray(flip) && flip.length === 3 && flip.every(v => v === 1 || v === -1))) throw new Error(`scene.json transform.flip must be three values of 1 or -1, got ${JSON.stringify(flip)}`);
  const name = meta?.name ?? urlBase(src).replace(SPLAT_EXT, '').replace(/\.compressed$/i, '');
  return { sceneDir, meta, source: src, name, flip };
}

/** Download a URL once into the cache directory. Returns the local file. */
export async function fetchToCache(url, { log = () => {} } = {}) {
  const base = urlBase(url) || 'scene.ply';
  if (!SPLAT_EXT.test(base)) throw new Error(`${url} does not end in a splat extension (.ply, .sog, .spz, ...)`);
  const file = path.join(cacheDir(), `${createHash('sha256').update(url).digest('hex').slice(0, 12)}-${base}`);
  if (existsSync(file)) return file;
  mkdirSync(cacheDir(), { recursive: true });
  log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed: ${res.status} ${res.statusText} for ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(file + '.part'));
  renameSync(file + '.part', file);
  return file;
}

/** Where the cached .sog for a source lives: `render.sog` in the scene pack, or the cache directory for a bare file. */
export function sogPath(file, sceneDir) {
  if (sceneDir) return path.join(sceneDir, 'render.sog');
  const st = statSync(file);
  const key = createHash('sha256').update(`${path.resolve(file)}:${st.size}:${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 12);
  return path.join(cacheDir(), `${path.basename(file).replace(SPLAT_EXT, '')}-${key}.sog`);
}

/** splat-transform's command, wherever npm installed it: here or hoisted to the workspace root. */
export function splatTransformBin() {
  for (let dir = repo; ; dir = path.dirname(dir)) {
    const bin = path.join(dir, 'node_modules', '.bin', 'splat-transform');
    if (existsSync(bin)) return bin;
    if (dir === path.dirname(dir)) throw new Error('splat-transform is not installed; run npm install');
  }
}

/** Convert to .sog with this repo's splat-transform, unless a cached copy newer than the source exists. */
export async function ensureSog(file, sceneDir, { log = () => {} } = {}) {
  const out = sogPath(file, sceneDir);
  if (existsSync(out) && statSync(out).mtimeMs >= statSync(file).mtimeMs) return out;
  mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out.replace(/\.sog$/, '.tmp.sog');
  log(`converting ${path.basename(file)} to .sog (once; cached at ${out})`);
  const bin = splatTransformBin();
  await new Promise((ok, no) => {
    let err = '';
    const p = spawn(bin, ['-w', '--no-tty', file, tmp], { stdio: ['ignore', 'ignore', 'pipe'] });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => no(new Error(`could not run splat-transform: ${e.message}`)));
    p.on('close', c => c ? no(new Error(`splat-transform failed (${c}): ${err.trim().split('\n').slice(-3).join(' | ')}`)) : ok());
  });
  renameSync(tmp, out);
  return out;
}

/**
 * The one local file the session serves.
 * @param {{source: string, sceneDir: string|null}} t   from resolveTarget
 * @param {{sog?: boolean, log?: Function}} [o]
 * @returns {Promise<{file: string, mode: 'direct'|'sog'}>}
 */
export async function prepareContent(t, { sog = false, log = () => {} } = {}) {
  const local = isUrl(t.source) ? await fetchToCache(t.source, { log }) : t.source;
  if (sog && !/\.sog$/i.test(local)) return { file: await ensureSog(local, t.sceneDir, { log }), mode: 'sog' };
  return { file: local, mode: 'direct' };
}
