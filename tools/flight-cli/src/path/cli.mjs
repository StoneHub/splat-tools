// flight compile <sceneDir> <path.flight.json> [--out poses.json] [--json]
// The per-frame pose list of a flight, with its duration, fps, frame count and length.
//
// flight fit <sceneDir> <samples.json> [--out f.flight.json] [--name n] [--fov 60] [--duration s] [--smooth 0.5]
//            [--base f.flight.json] [--json]
// A hand-flown camera recording turned into a smooth loop (src/path/fit.mjs). samples.json is the array of
// { t, p, d } samples, or { "samples": [...] }. --base: a flight whose other fields (limits, emptyBackground, fps,
// size, _notes; name and fov unless given here) are carried into the result, as fitFlight's options.base.
//
// flight fit <sceneDir> <shots.json> --shots [--out f.flight.json] [--name n] [--fov 60] [--duration s] [--base f.flight.json] [--json]
// A loop through three or more placed views, in order (flightFromShots). shots.json is the array of { p, d, fov? }
// views, or { "shots": [...] }.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs, emit } from '../util/args.mjs';
import { loadScene } from '../pack/load.mjs';
import { loadFlight } from './load.mjs';
import { compileFlight } from './compile.mjs';
import { fitFlight, flightFromShots } from './fit.mjs';

const round = v => Math.round(v * 1e6) / 1e6;

/** JSON on one line, spaced the way the example flights are written. */
const inline = v => (Array.isArray(v) ? `[${v.map(inline).join(', ')}]`
  : v && typeof v === 'object' ? (Object.keys(v).length ? `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(', ')} }` : '{}')
    : JSON.stringify(v));
/** A flight as the text of a flight file: one field per line. */
export const flightText = flight => `{\n${Object.entries(flight).map(([k, v]) => `  ${JSON.stringify(k)}: ${inline(v)}`).join(',\n')}\n}\n`;

const FIT_USAGE = 'usage: flight fit <sceneDir> <samples.json> [--out f.flight.json] [--name n] [--fov 60] [--duration s] [--smooth 0.5] [--base f.flight.json] [--json]\n       flight fit <sceneDir> <shots.json> --shots [--out f.flight.json] [--name n] [--fov 60] [--duration s] [--base f.flight.json] [--json]';

function readRecording(file, what = 'the recording') {
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (e) { throw new Error(`cannot read ${what} ${file}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); }
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
}

/** What the look of a fitted flight is, in a few words. */
function lookLine(look) {
  if (look.mode === 'subject') return `look: one fixed subject at [${look.target.join(', ')}]`;
  if (look.mode !== 'ahead') return `look: ${look.keys.length} target keys`;
  const part = (v, unit) => (Array.isArray(v) ? `a profile of ${v.length} handles (${Math.min(...v.map(h => h[1]))}..${Math.max(...v.map(h => h[1]))}${unit})` : `${v}${unit}`);
  return `look: ahead, lead ${look.lead}, pitch ${part(look.pitch ?? 0, ' deg')}${look.pan === undefined ? ', no pan (the view follows the travel)' : `, pan ${part(look.pan, ' deg')}`}`;
}

export const commands = {
  async compile(argv) {
    const args = parseArgs(argv, { booleans: ['json'] }), [sceneDir, file] = args._;
    if (!sceneDir || !file) { console.error('usage: flight compile <sceneDir> <path.flight.json> [--out poses.json] [--json]'); return 2; }
    const scene = loadScene(sceneDir, { points: false }), compiled = compileFlight(loadFlight(file), scene);
    const head = { name: compiled.name, scene: scene.meta.name, duration: compiled.duration, fps: compiled.fps, frames: compiled.frames, length: round(compiled.length), size: compiled.size };
    const result = { ...head, poses: compiled.poses().map(q => ({ p: q.p.map(round), t: q.t.map(round), fov: round(q.fov) })) };
    const line = `${head.name}: ${head.duration} s at ${head.fps} fps, ${head.frames} frames, track length ${head.length.toFixed(2)}`;
    if (typeof args.out === 'string') {
      writeFileSync(args.out, JSON.stringify(result));
      emit(args, { ...head, out: args.out }, `${line}\nwrote ${args.out}`);
      return 0;
    }
    emit(args, result, () => {
      const every = Math.max(1, Math.ceil(result.frames / 12)), f = v => v.toFixed(2).padStart(7), rows = [];
      for (let i = 0; i < result.frames; i += every) { const q = result.poses[i]; rows.push(`${String(i).padStart(6)}  ${(i / result.frames).toFixed(3)}  [${q.p.map(f).join(',')}]  [${q.t.map(f).join(',')}]  ${q.fov.toFixed(1)}`); }
      return `${line}\n frame      u  position                   look target                fov\n${rows.join('\n')}\n(every ${every}${every === 1 ? 'st' : 'th'} frame; --out poses.json or --json for all of them)`;
    });
    return 0;
  },

  async fit(argv) {
    const args = parseArgs(argv, { booleans: ['json', 'shots'] }), [sceneDir, file] = args._;
    if (!sceneDir || !file) { console.error(FIT_USAGE); return 2; }
    if (args.shots && args.smooth !== undefined) { console.error(`flight fit: --smooth does not apply to --shots (placed views are kept as they are)\n${FIT_USAGE}`); return 2; }
    const options = {};
    if (typeof args.name === 'string') options.name = args.name;
    for (const [key, lo, hi] of [['fov', 1, 179], ['duration', 0, Infinity], ['smooth', 0, 1]]) {
      if (args[key] === undefined) continue;
      const v = args[key] === true || args[key] === '' ? NaN : Number(args[key]);
      if (!Number.isFinite(v) || v < lo || v > hi || (key === 'duration' && v === 0)) { console.error(`flight fit: --${key} must be a number${Number.isFinite(hi) ? ` from ${lo} to ${hi}` : ' of seconds above 0'}\n${FIT_USAGE}`); return 2; }
      options[key] = v;
    }
    if (args.base !== undefined) {
      if (typeof args.base !== 'string') { console.error(`flight fit: --base needs a flight file\n${FIT_USAGE}`); return 2; }
      options.base = readRecording(args.base, 'the base flight');
      if (!options.base || typeof options.base !== 'object' || Array.isArray(options.base)) throw new Error(`${args.base} is not a flight: expected a JSON object`);
    }
    const scene = loadScene(sceneDir, { points: false }), input = readRecording(file, args.shots ? 'the views' : 'the recording');
    const { flight, stats } = args.shots ? flightFromShots(Array.isArray(input?.samples) ? input.samples : input, scene, options) : fitFlight(input, scene, options);
    const out = typeof args.out === 'string' ? args.out : null;
    if (out) writeFileSync(out, flightText(flight));
    const tail = () => (out ? `wrote ${out}` : `\n${flightText(flight).trimEnd()}\n(--out f.flight.json to write it; then: flight check <sceneDir> f.flight.json)`);
    const heightLine = h => `  height: ${h.profile ? `a profile of ${h.profile.length} handles (${Math.min(...h.profile.map(q => q[1]))}..${Math.max(...h.profile.map(q => q[1]))})` : h.value}`;
    if (args.shots) {
      emit(args, { scene: scene.meta.name, ...(out ? { out } : {}), flight, stats }, () => [
        `${flight.name ?? 'flight'} in ${scene.meta.name}: ${flight.duration} s loop through ${stats.shots} views, track length ${stats.length}`,
        `  views at s ${stats.shotS.join(', ')}`,
        heightLine(flight.height),
        `  ${lookLine(flight.look)}`,
        `  every view is reproduced within ${stats.maxLookError} degrees`,
        ...stats.notes.map(n => `  note: ${n}`),
        tail(),
      ].join('\n'));
      return 0;
    }
    emit(args, { scene: scene.meta.name, ...(out ? { out } : {}), flight, stats }, () => {
      const lines = [
        `${flight.name ?? 'flight'} in ${scene.meta.name}: ${flight.duration} s loop, track length ${stats.length}, ${stats.points} track points`,
        `  from ${stats.used} of ${stats.samples} samples (${stats.flownSeconds} s of flying); closing gap ${stats.closeGap}`,
        heightLine(flight.height),
        `  ${lookLine(flight.look)}`,
        `  against the smoothed recording: track within ${stats.maxTrackError} (rms ${stats.rmsTrackError}), view within ${stats.maxLookError} degrees`,
        ...stats.notes.map(n => `  note: ${n}`),
      ];
      return `${lines.join('\n')}\n${tail()}`;
    });
    return 0;
  },
};
