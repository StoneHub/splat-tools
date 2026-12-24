// Delivery encodes from a master: MP4 (H.264 high, yuv420p, faststart), WebM (VP9) and a JPEG poster, each under a
// size budget. Constant quality first; when that is over the budget, two-pass to the budget. Every output is then
// read back with ffprobe, so the report says what the files are, not what was asked for.
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffmpeg, isFaststart, probe } from './ffmpeg.mjs';

const kbOf = f => statSync(f).size / 1000;

/** The master's frames as a video at `crf`: the recipe `flight record` uses for <name>.master.mp4. */
export async function encodeMaster(framePattern, out, { fps = 30, frames, crf = 10 } = {}) {
  mkdirSync(path.dirname(out), { recursive: true });
  await ffmpeg(['-framerate', String(fps), '-i', framePattern, ...(frames ? ['-frames:v', String(frames)] : []),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf), '-pix_fmt', 'yuv420p', out]);
  return out;
}

/**
 * @param {string} master
 * @param {{outDir?: string, name?: string, maxKb?: number, posterTime?: number, size?: number[], fps?: number,
 *          crf?: number, vp9Crf?: number, preset?: string, cpuUsed?: number, log?: Function}} [o]
 * @returns {Promise<{ok: boolean, master: object, maxKb: number, files: {mp4: object, webm: object, jpg: object}, problems: string[]}>}
 */
export async function encode(master, { outDir, name, maxKb = 3900, posterTime = 0, size, fps, crf = 22, vp9Crf = 32, preset = 'veryslow', cpuUsed = 2, log = () => {} } = {}) {
  if (!master || !existsSync(master)) throw new Error(`no such master video: ${master}`);
  if (!(maxKb > 0)) throw new Error(`--max-kb must be a positive number of kilobytes, got ${maxKb}`);
  const src = await probe(master);
  if (!(src.duration > 0)) throw new Error(`${master} has no duration`);
  const [w, h] = size ?? [src.width, src.height];
  if (w % 2 || h % 2) throw new Error(`size must be even in both directions, got ${w}x${h}`);
  fps ??= src.fps;
  if (!(posterTime >= 0 && posterTime < src.duration)) throw new Error(`--poster-time must be within the video (0 to ${src.duration} s), got ${posterTime}`);
  outDir = path.resolve(outDir ?? path.dirname(master));
  name ??= path.basename(master).replace(/(\.master)?\.[^.]+$/, '');
  mkdirSync(outDir, { recursive: true });
  const file = ext => path.join(outDir, `${name}.${ext}`);
  if (path.resolve(master) === file('mp4')) throw new Error(`the MP4 output would overwrite the master (${master}). Pass --name or --out.`);
  const vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,fps=${fps}`;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'flight-encode-'));
  const input = ['-i', master, '-an', '-vf', vf];

  // Constant quality; if over budget, two-pass at the bitrate that fills the budget, lower again if a codec overshoots.
  async function video(ext, codecArgs, quality, format) {
    const out = file(ext);
    log(`${ext}: constant quality`);
    await ffmpeg([...input, ...codecArgs, ...quality, out]);
    let method = 'constant-quality', kbps = null;
    for (let attempt = 0; kbOf(out) > maxKb && attempt < 6; attempt++) {
      // first the bitrate that fills the budget (as build.sh); if the codec overshoots it, scale by how far it missed
      kbps = Math.floor(kbps === null ? maxKb * 8 / src.duration : kbps * maxKb / kbOf(out) * 0.97);
      if (kbps < 1) break;
      method = 'two-pass';
      log(`${ext}: ${Math.round(kbOf(out))} KB is over ${maxKb} KB, two-pass at ${kbps} kbit/s`);
      const pass = n => [...input, ...codecArgs, '-b:v', `${kbps}k`, '-pass', String(n), '-passlogfile', path.join(tmp, ext)];
      await ffmpeg([...pass(1), '-f', format, os.devNull]);
      await ffmpeg([...pass(2), '-f', format, out]);
    }
    return { file: out, method, ...(kbps ? { targetKbps: kbps } : {}) };
  }

  try {
    const mp4 = await video('mp4', ['-c:v', 'libx264', '-preset', preset, '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'], ['-crf', String(crf)], 'mp4');
    const webm = await video('webm', ['-c:v', 'libvpx-vp9', '-row-mt', '1', '-deadline', 'good', '-cpu-used', String(cpuUsed), '-pix_fmt', 'yuv420p'], ['-b:v', '0', '-crf', String(vp9Crf)], 'webm');
    const jpg = { file: file('jpg'), time: posterTime };
    for (const q of [3, 5, 8, 12, 18, 25, 31]) {       // -q:v 3 as build.sh; lower quality only if the poster itself is over budget
      await ffmpeg(['-ss', String(posterTime), '-i', master, '-frames:v', '1', '-vf', vf, '-q:v', String(q), '-update', '1', jpg.file]);
      jpg.q = q;
      if (kbOf(jpg.file) <= maxKb) break;
    }

    const problems = [], frame = 1 / fps;
    for (const [key, f] of Object.entries({ mp4, webm, jpg })) {
      const p = await probe(f.file);
      Object.assign(f, key === 'jpg' ? { kb: p.kb, width: p.width, height: p.height } : p);
      if (key === 'mp4') f.faststart = isFaststart(f.file);
      if (f.kb > maxKb) problems.push(`${key} is ${f.kb} KB, over the ${maxKb} KB budget`);
      if (f.width !== w || f.height !== h) problems.push(`${key} is ${f.width}x${f.height}, expected ${w}x${h}`);
      if (key === 'jpg') continue;
      if (Math.abs(f.fps - fps) > 0.01) problems.push(`${key} is ${f.fps} fps, expected ${fps}`);
      if (Math.abs(f.duration - src.duration) > frame * 1.5) problems.push(`${key} lasts ${f.duration} s, the master ${src.duration} s`);
      if (f.pixFmt !== 'yuv420p') problems.push(`${key} pixel format is ${f.pixFmt}, expected yuv420p`);
    }
    if (mp4.codec !== 'h264' || mp4.profile !== 'High') problems.push(`mp4 is ${mp4.codec} ${mp4.profile}, expected h264 High`);
    if (!mp4.faststart) problems.push('mp4 is not faststart (moov after mdat)');
    if (webm.codec !== 'vp9') problems.push(`webm codec is ${webm.codec}, expected vp9`);
    return { ok: problems.length === 0, master: { file: path.resolve(master), ...src }, maxKb, size: [w, h], fps, files: { mp4, webm, jpg }, problems };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
