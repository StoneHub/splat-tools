// flight encode <master.mp4> [--out dir] [--name n] [--max-kb 3900] [--poster-time s] [--size 1600x1000] [--json]
import { emit, numbers, parseArgs } from '../util/args.mjs';
import { encode } from './encode.mjs';

const num = (v, name) => { const n = Number(v); if (v === true || !Number.isFinite(n)) throw new Error(`--${name} needs a number`); return n; };

export const commands = {
  async encode(argv) {
    const a = parseArgs(argv, { booleans: ['json'] });
    const master = a._[0];
    if (!master) throw new Error('usage: flight encode <master.mp4> [--out dir] [--name n] [--max-kb 3900] [--poster-time s] [--size WxH] [--json]');
    let size;
    if (a.size !== undefined) {
      size = numbers(String(a.size).replace(/x/i, ','));
      if (size.length !== 2 || !size.every(n => Number.isInteger(n) && n >= 16)) throw new Error(`--size must be WxH, got ${a.size}`);
    }
    const r = await encode(master, {
      outDir: a.out === true ? undefined : a.out, name: a.name === true ? undefined : a.name, size,
      maxKb: a['max-kb'] === undefined ? 3900 : num(a['max-kb'], 'max-kb'),
      posterTime: a['poster-time'] === undefined ? 0 : num(a['poster-time'], 'poster-time'),
      ...(a.fps !== undefined ? { fps: num(a.fps, 'fps') } : {}), ...(a.crf !== undefined ? { crf: num(a.crf, 'crf') } : {}),
      ...(a['vp9-crf'] !== undefined ? { vp9Crf: num(a['vp9-crf'], 'vp9-crf') } : {}), ...(a.preset && a.preset !== true ? { preset: a.preset } : {}),
      log: s => { if (!a.json) console.error(s); },
    });
    emit(a, r, () => {
      const f = r.files, line = (k, x) => `${String(Math.round(x.kb)).padStart(6)} KB  ${x.file}  ${x.width}x${x.height}` +
        (k === 'jpg' ? `  poster at ${x.time} s` : `  ${x.fps} fps  ${x.duration} s  ${x.codec}${x.profile ? ' ' + x.profile : ''}  ${x.method}`);
      return [line('mp4', f.mp4), line('webm', f.webm), line('jpg', f.jpg),
        r.ok ? `ok: all three under ${r.maxKb} KB and verified with ffprobe` : `PROBLEMS:\n  ${r.problems.join('\n  ')}`].join('\n');
    });
    return r.ok ? 0 : 1;
  },
};
