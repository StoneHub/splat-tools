// Thin wrappers around ffmpeg and ffprobe. Binaries come from FFMPEG / FFPROBE, then PATH, then Homebrew.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';

const found = {};
export function bin(name) {
  if (found[name]) return found[name];
  const candidates = [process.env[name.toUpperCase()], name, `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`].filter(Boolean);
  for (const c of candidates) {
    if (c.includes('/') ? existsSync(c) : spawnSync(c, ['-version'], { stdio: 'ignore' }).status === 0) return (found[name] = c);
  }
  throw new Error(`${name} not found. Install it (brew install ffmpeg) or set ${name.toUpperCase()}=/path/to/${name}`);
}

/** Run a program to completion. Resolves with { stdout, stderr }; rejects with the tail of stderr. */
export function run(cmd, args, { cwd } = {}) {
  return new Promise((ok, no) => {
    const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', d => { stdout += d; });
    p.stderr.on('data', d => { stderr += d; if (stderr.length > 1 << 20) stderr = stderr.slice(-(1 << 19)); });
    p.on('error', e => no(new Error(`could not run ${cmd}: ${e.message}`)));
    p.on('close', code => code ? no(new Error(`${cmd.split('/').pop()} exited ${code}: ${stderr.trim().split('\n').slice(-4).join(' | ')}`)) : ok({ stdout, stderr }));
  });
}
export const ffmpeg = (args, o) => run(bin('ffmpeg'), ['-y', '-hide_banner', '-loglevel', 'error', ...args], o);

const ratio = s => { const [a, b] = String(s).split('/').map(Number); return b ? a / b : a; };

/** What a media file actually is: { width, height, fps, duration, frames, codec, pixFmt, profile, kb }. */
export async function probe(file) {
  const { stdout } = await run(bin('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,duration:format=duration', '-of', 'json', file]);
  const j = JSON.parse(stdout), s = j.streams?.[0];
  if (!s) throw new Error(`${file} has no video stream`);
  const duration = Number(j.format?.duration ?? s.duration);
  return {
    width: s.width, height: s.height, fps: Math.round(ratio(s.avg_frame_rate && s.avg_frame_rate !== '0/0' ? s.avg_frame_rate : s.r_frame_rate) * 1000) / 1000,
    duration: Math.round(duration * 1000) / 1000, frames: Number(s.nb_read_frames) || null,
    codec: s.codec_name, profile: s.profile ?? null, pixFmt: s.pix_fmt, kb: Math.round(statSync(file).size / 1000 * 10) / 10,
  };
}

/** Structural similarity of two images, 0..1 (1 = identical), as ffmpeg's ssim filter reports it over all channels. */
export async function ssim(a, b) {
  const { stderr } = await run(bin('ffmpeg'), ['-hide_banner', '-nostats', '-i', a, '-i', b, '-lavfi', 'ssim', '-f', 'null', '-']);
  const m = /SSIM .*All:([0-9.]+)/.exec(stderr);
  if (!m) throw new Error(`ffmpeg did not report an SSIM for ${a} vs ${b}`);
  return Number(m[1]);
}

/** True when an MP4's index (moov) comes before its media data (mdat), which is what -movflags +faststart does. */
export function isFaststart(file) {
  const fd = openSync(file, 'r'), head = Buffer.alloc(16), size = statSync(file).size;
  try {
    for (let pos = 0; pos + 8 <= size;) {
      readSync(fd, head, 0, 16, pos);
      let len = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      if (len < 8) return false;
      pos += len;
    }
    return false;
  } finally { closeSync(fd); }
}
