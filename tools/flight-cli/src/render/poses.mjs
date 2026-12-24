// Pure helpers for the render commands: pose and size parsing, turning a flight or a pose list into a "plan"
// (frames, fps, size, pose per frame), choosing which frames go on a contact sheet, and labels. No browser, no GPU.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_SIZE = [1600, 1000], DEFAULT_FPS = 30;

const vec3 = (v, name) => {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(x => typeof x === 'number' && Number.isFinite(x))) {
    throw new Error(`pose.${name} must be three finite numbers [x, y, z], got ${JSON.stringify(v)}`);
  }
  return v;
};

/** Validate a pose `{ p, t, fov }` (fov is horizontal degrees). Returns a clean copy. */
export function parsePose(o) {
  if (typeof o === 'string') {
    try { o = JSON.parse(o); } catch (e) { throw new Error(`pose is not valid JSON (${e.message}). Expected '{"p":[x,y,z],"t":[x,y,z],"fov":60}'`); }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('a pose is an object { "p": [x,y,z], "t": [x,y,z], "fov": degrees }');
  const p = vec3(o.p, 'p'), t = vec3(o.t, 't');
  if (!(typeof o.fov === 'number' && o.fov > 0 && o.fov < 180)) throw new Error(`pose.fov must be horizontal degrees between 0 and 180, got ${JSON.stringify(o.fov)}`);
  if (p[0] === t[0] && p[1] === t[1] && p[2] === t[2]) throw new Error('pose.p and pose.t are the same point: the camera has no direction');
  return { p: [...p], t: [...t], fov: o.fov };
}

/** "1600x1000", "1600,1000" or [1600, 1000] -> [w, h] (even integers, as H.264 4:2:0 needs). */
export function parseSize(s, fallback = DEFAULT_SIZE) {
  if (s === undefined || s === null || s === true) return [...fallback];
  const v = Array.isArray(s) ? s : String(s).split(/[x,:]/i).map(Number);
  if (v.length !== 2 || !v.every(n => Number.isInteger(n) && n >= 16 && n <= 8192)) throw new Error(`size must be WxH with both between 16 and 8192, got ${JSON.stringify(s)}`);
  if (v[0] % 2 || v[1] % 2) throw new Error(`size must be even in both directions (the video encoders need it), got ${v[0]}x${v[1]}`);
  return v;
}

/** JSON given inline or as a file path. */
export function readJsonArg(arg, what = 'JSON') {
  const s = String(arg).trim();
  if (s.startsWith('{') || s.startsWith('[')) {
    try { return JSON.parse(s); } catch (e) { throw new Error(`${what}: not valid JSON (${e.message})`); }
  }
  if (!existsSync(s)) throw new Error(`${what}: no such file ${s}`);
  try { return JSON.parse(readFileSync(s, 'utf8')); } catch (e) { throw new Error(`${what}: ${s} is not valid JSON (${e.message})`); }
}

/**
 * A plan from a pose list: an array of poses, or `{ fps, poses, size?, name? }`. One pose per frame, played as a loop.
 * @returns {{name, fps, frames, duration, size, pose(u), poseAt(i)}}
 */
export function planFromPoses(data, { name, fps, size } = {}) {
  const list = Array.isArray(data) ? data : data?.poses;
  if (!Array.isArray(list) || list.length === 0) throw new Error('poses must be a non-empty array of poses, or { "fps": 30, "poses": [...] }');
  const poses = list.map((q, i) => { try { return parsePose(q); } catch (e) { throw new Error(`pose ${i}: ${e.message}`); } });
  const f = Number(fps ?? data?.fps ?? DEFAULT_FPS);
  if (!(f > 0 && f <= 240)) throw new Error(`fps must be between 0 and 240, got ${f}`);
  const frames = poses.length;
  return {
    name: name ?? data?.name ?? 'poses', fps: f, frames, duration: frames / f, size: parseSize(size ?? data?.size),
    poseAt: i => poses[((i % frames) + frames) % frames],
    pose: u => poses[((Math.round(u * frames) % frames) + frames) % frames],
  };
}

/** A plan from a compiled flight (docs/contracts.md): `compiled.pose(u)`, `frames`, `duration`, `fps`, `size`. */
export function planFromCompiled(compiled, { name, size } = {}) {
  const frames = compiled.frames ?? Math.round(compiled.duration * (compiled.fps ?? DEFAULT_FPS));
  if (!(frames > 0)) throw new Error('the compiled flight has no frames');
  const fps = compiled.fps ?? DEFAULT_FPS;
  return {
    name: name ?? compiled.name ?? 'flight', fps, frames, duration: compiled.duration ?? frames / fps, size: parseSize(size ?? compiled.size),
    poseAt: i => parsePose(compiled.pose((((i % frames) + frames) % frames) / frames)),
    pose: u => parsePose(compiled.pose(u)),
  };
}

/**
 * Which frames a `shots` sheet shows: n evenly spaced (or the given u values), snapped to real frame numbers, then the
 * seam frames (first, second, last) so the loop point can be judged.
 * @returns {{frame: number, u: number, time: number, seam?: 'first'|'second'|'last'}[]}
 */
export function sheetFrames(plan, { n = 6, us, seam = true } = {}) {
  const { frames, fps } = plan;
  const at = (frame, extra) => ({ frame, u: frame / frames, time: frame / fps, ...extra });
  const wanted = us ?? Array.from({ length: Math.max(0, n) }, (_, i) => i / n);
  for (const u of wanted) if (!(typeof u === 'number' && Number.isFinite(u))) throw new Error(`u values must be numbers, got ${JSON.stringify(u)}`);
  const out = wanted.map(u => at(((Math.round(u * frames) % frames) + frames) % frames));
  if (seam) out.push(at(0, { seam: 'first' }), at(Math.min(1, frames - 1), { seam: 'second' }), at(frames - 1, { seam: 'last' }));
  return out;
}

export const fmt = v => v.map(x => (Math.round(x * 100) / 100).toFixed(2)).join(',');
export const poseLabel = q => `p[${fmt(q.p)}] t[${fmt(q.t)}] fov${Math.round(q.fov * 10) / 10}`;
/** Two-line tile label: where in the loop, then the pose. */
export const frameLabel = (f, q) => `${f.seam ? `SEAM ${f.seam}  ` : ''}u=${f.u.toFixed(3)} t=${f.time.toFixed(2)}s #${f.frame}\n${poseLabel(q)}`;

/** Fingerprint of everything that decides the pixels of a recording, so a resumed run never mixes two different paths. */
export function planHash(plan, extra = {}) {
  const h = createHash('sha256');
  h.update(JSON.stringify({ frames: plan.frames, fps: plan.fps, size: plan.size, ...extra }));
  for (let i = 0; i < plan.frames; i++) h.update(JSON.stringify(plan.poseAt(i)));
  return h.digest('hex').slice(0, 16);
}

/**
 * Judge the loop seam from SSIM values. `seam` is last frame vs first frame; `neighbours` are ordinary consecutive
 * pairs next to it. A loop that closes properly makes the seam pair look like any other pair.
 * @returns {{ok: boolean, ratio: number|null, note: string}}
 */
export function seamVerdict(seam, neighbours) {
  const d = 1 - seam, nd = neighbours.map(s => 1 - s), worst = Math.max(...nd), mean = nd.reduce((a, b) => a + b, 0) / nd.length;
  const ratio = mean > 1e-9 ? d / mean : (d > 1e-6 ? Infinity : 1);
  // clearly worse: more than twice the worst neighbouring step, and by more than SSIM noise
  const ok = !(d > 2 * worst + 0.002);
  const note = ok
    ? `seam pair differs ${ratio === Infinity ? 'far more' : ratio.toFixed(2) + 'x'} as much as its neighbours: the loop closes`
    : `seam pair differs ${Number.isFinite(ratio) ? ratio.toFixed(1) + 'x' : 'far more'} as much as its neighbours: the loop jumps at the seam`;
  return { ok, ratio: Number.isFinite(ratio) ? Math.round(ratio * 1000) / 1000 : null, note };
}

export const frameName = i => `f-${String(i).padStart(5, '0')}.png`;
export const stamp = (d = new Date()) => d.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
export const baseName = file => path.basename(String(file)).replace(/\.flight\.json$|\.json$/i, '');
