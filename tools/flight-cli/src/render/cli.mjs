// Render commands. They all talk to one long-lived session (session.mjs) that holds the splat in a Chrome page.
//   flight session start <sceneDir|splat> [--source file|url] [--headless] [--port n] [--renderer webgl|webgpu] [--sog]
//   flight session status | stop
//   flight info
//   flight shot '<pose json>' [--out file.png] [--size WxH] [--ss n]
//   flight shots <path.flight.json> [--n 6] [--us 0,0.5] [--poses poses.json] [--out file.jpg]
//   flight record <path.flight.json> [--poses poses.json] [--out dir] [--name n] [--fresh] [--ss 2]
// Every command takes --json and --port (or FLIGHT_PORT). A pose is {"p":[x,y,z],"t":[x,y,z],"fov":60}, fov horizontal.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { emit, numbers, parseArgs } from '../util/args.mjs';
import { contactSheet } from '../util/sheet.mjs';
import { encodeMaster } from '../encode/encode.mjs';
import { probe, ssim } from '../encode/ffmpeg.mjs';
import { PORT, call, startSession } from './session.mjs';
import { baseName, frameLabel, frameName, parsePose, parseSize, planFromCompiled, planFromPoses, planHash, poseLabel,
  readJsonArg, seamVerdict, sheetFrames, stamp } from './poses.mjs';

const BOOL = ['json', 'headless', 'sog', 'fresh', 'no-seam'];
const portOf = a => { const p = Number(a.port ?? PORT); if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`--port must be a port number, got ${a.port}`); return p; };
const str = (v, name) => { if (v === true) throw new Error(`--${name} needs a value`); return v; };
const int = (v, name, lo, hi) => { const n = Number(v); if (v === true || !Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be a whole number from ${lo} to ${hi}, got ${v}`); return n; };

/** The frames to render: from --poses, or from a flight file compiled against the session's scene pack. */
async function loadPlan(a, port) {
  const size = a.size === undefined ? undefined : parseSize(str(a.size, 'size'));
  const name = a.name === undefined ? undefined : str(a.name, 'name');
  if (a.poses !== undefined) {
    const arg = str(a.poses, 'poses'), data = readJsonArg(arg, '--poses');
    return planFromPoses(data, { size, name: name ?? data?.name ?? (/^\s*[[{]/.test(arg) ? undefined : baseName(arg)), fps: a.fps === undefined ? undefined : Number(a.fps) });
  }
  const file = a._[0];
  if (!file) throw new Error('give a flight file (path.flight.json), or --poses poses.json');
  const sceneDir = a.scene !== undefined ? str(a.scene, 'scene') : (await call('status', {}, { port })).sceneDir;
  if (!sceneDir) throw new Error('compiling a flight needs its scene pack: start the session from a scene directory, or pass --scene <sceneDir>');
  let mods;
  try { mods = await Promise.all([import('../path/load.mjs'), import('../path/compile.mjs'), import('../pack/load.mjs')]); }
  catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND') throw new Error(`the path compiler is not available (${e.message.split('\n')[0]}). Render a pose list instead: --poses poses.json`); throw e; }
  const [{ loadFlight }, { compileFlight }, { loadScene }] = mods;
  const compiled = compileFlight(loadFlight(file), loadScene(sceneDir, { points: false }));
  return planFromCompiled(compiled, { size, name: name ?? compiled.name ?? baseName(file) });
}

const ssOf = a => a.ss === undefined ? 1 : int(a.ss, 'ss', 1, 8);

export const commands = {
  async session(argv) {
    const [sub, ...rest] = argv;
    const a = parseArgs(rest, { booleans: BOOL }), port = portOf(a);
    if (sub === 'start') {
      const renderer = a.renderer === undefined ? 'webgl' : str(a.renderer, 'renderer');
      if (renderer !== 'webgl' && renderer !== 'webgpu') throw new Error(`--renderer must be webgl or webgpu, got ${renderer}`);
      const s = await startSession({ target: a._[0], source: a.source === undefined ? undefined : str(a.source, 'source'),
        headless: !!a.headless, port, renderer, sog: !!a.sog, log: m => console.error(m) });
      const i = s.info;
      if (a.json) console.log(JSON.stringify(i));
      else {
        console.log(`${i.name}: ${i.splats} splats, ${i.renderer}, loaded ${i.load} in ${(i.loadMs / 1000).toFixed(1)} s`);
        if (i.bbox) console.log(`box x ${i.bbox.min[0].toFixed(2)}..${i.bbox.max[0].toFixed(2)}  y ${i.bbox.min[1].toFixed(2)}..${i.bbox.max[1].toFixed(2)}  z ${i.bbox.min[2].toFixed(2)}..${i.bbox.max[2].toFixed(2)}`);
        if (i.boundsAgree === false) console.log(`WARNING: ${i.note}`);
        if (i.warning) console.log(`WARNING: ${i.warning}`);
      }
      console.log(`ready on http://127.0.0.1:${s.port}`);
      const stop = () => { s.close(); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      await s.closed;
      process.off('SIGINT', stop); process.off('SIGTERM', stop);
      console.error('session stopped');
      return 0;
    }
    if (sub === 'status') {
      let r;
      try { r = await call('status', {}, { port }); }
      catch (e) { emit(a, { running: false, port }, `no session on port ${port}`); return 1; }
      emit(a, { running: true, ...r }, () => `${r.ready ? (r.busy ? 'busy' : 'ready') : 'loading'}  ${r.name}  ${r.renderer}${r.headless ? ' headless' : ''}  port ${r.port}  pid ${r.pid}\n` +
        `source ${r.source}\n${r.frames} frames rendered, ${r.reopens} reopens, up ${r.uptime} s${r.lastError ? `\nlast error: ${r.lastError}` : ''}`);
      return 0;
    }
    if (sub === 'stop') { emit(a, await call('stop', {}, { port }), 'session stopped'); return 0; }
    if (sub === 'crash') { emit(a, await call('crash', {}, { port }), 'page killed; the next request reopens the scene'); return 0; }
    throw new Error('usage: flight session start <sceneDir|splat> [--source file|url] [--headless] [--port n] | status | stop');
  },

  async info(argv) {
    const a = parseArgs(argv, { booleans: BOOL });
    const r = await call('info', {}, { port: portOf(a) });
    emit(a, r, () => [
      `${r.name}: ${r.splats} splats, ${r.renderer}, loaded ${r.load} in ${(r.loadMs / 1000).toFixed(1)} s`,
      `source ${r.source}`,
      r.bbox ? `viewer box  x ${r.bbox.min[0].toFixed(2)}..${r.bbox.max[0].toFixed(2)}  y ${r.bbox.min[1].toFixed(2)}..${r.bbox.max[1].toFixed(2)}  z ${r.bbox.min[2].toFixed(2)}..${r.bbox.max[2].toFixed(2)}` : 'viewer box  unknown',
      `default pose  ${JSON.stringify(r.defaultPose)}`,
      ...(r.boundsAgree === undefined || r.boundsAgree === null ? [] : [`boundsAgree: ${r.boundsAgree} (${r.method}, max error ${r.maxError})`,
        ...r.axes.map(x => `  ${x.axis}  pack ${x.pack.join('..')}  viewer ${x.viewer.join('..')}  error ${x.error} (tolerance ${x.tolerance})` +
          (x.medianError === undefined ? '' : `  median ${x.packMedian} vs ${x.viewerMedian} (tolerance ${x.medianTolerance})`)), r.note]),
      ...(r.warning ? [`WARNING: ${r.warning}`] : []),
    ].join('\n'));
    return 0;
  },

  async shot(argv) {
    const a = parseArgs(argv, { booleans: BOOL });
    if (!a._[0]) throw new Error('usage: flight shot \'{"p":[x,y,z],"t":[x,y,z],"fov":60}\' [--out file.png] [--size WxH] [--ss n]');
    const pose = parsePose(readJsonArg(a._[0], 'pose'));
    const out = path.resolve(a.out === undefined ? `out/shots/shot-${stamp()}.png` : str(a.out, 'out'));
    const size = parseSize(a.size === undefined ? undefined : str(a.size, 'size'));
    const r = await call('shot', { pose, size, ss: ssOf(a), format: /\.jpe?g$/i.test(out) ? 'jpeg' : 'png' }, { port: portOf(a) });
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, r.image);
    emit(a, { file: out, pose, ...r.meta }, `${out}  ${size[0]}x${size[1]}  ${r.meta.ms} ms  ${poseLabel(pose)}`);
    return 0;
  },

  async shots(argv) {
    const a = parseArgs(argv, { booleans: BOOL }), port = portOf(a), t0 = Date.now();
    const plan = await loadPlan(a, port), [w, h] = plan.size, ss = ssOf(a);
    const list = sheetFrames(plan, { n: a.n === undefined ? 6 : int(a.n, 'n', 0, 200), us: a.us === undefined ? undefined : numbers(str(a.us, 'us')), seam: !a['no-seam'] });
    if (!list.length) throw new Error('nothing to shoot: --n 0 with --no-seam');
    const out = path.resolve(a.out === undefined ? `out/shots/${plan.name}.jpg` : str(a.out, 'out'));
    const dir = out.replace(/\.[^./]+$/, '');
    mkdirSync(dir, { recursive: true });
    const tiles = [], rows = [];
    for (const [i, f] of list.entries()) {
      const pose = plan.poseAt(f.frame);
      const r = await call('shot', { pose, size: [w, h], ss, format: 'jpeg' }, { port });
      const file = path.join(dir, `${String(i).padStart(2, '0')}-f${String(f.frame).padStart(5, '0')}${f.seam ? `-seam-${f.seam}` : ''}.jpg`);
      writeFileSync(file, r.image);
      tiles.push({ image: r.image, label: frameLabel(f, pose) });
      rows.push({ file, ...f, pose });
      if (!a.json) console.error(`${i + 1}/${list.length}  ${frameLabel(f, pose).replace('\n', '  ')}`);
    }
    const title = `${plan.name}   ${plan.frames} frames, ${Math.round(plan.duration * 100) / 100} s at ${plan.fps} fps, ${w}x${h}`;
    writeFileSync(out, await contactSheet(tiles, { title, aspect: w / h,
      ...(a.cols !== undefined ? { cols: int(a.cols, 'cols', 1, 12) } : {}), ...(a['tile-w'] !== undefined ? { tileW: int(a['tile-w'], 'tile-w', 120, 1600) } : {}) }));
    emit(a, { sheet: out, tilesDir: dir, name: plan.name, frames: plan.frames, fps: plan.fps, duration: plan.duration, size: plan.size, tiles: rows, ms: Date.now() - t0 },
      `${out}\n${rows.length} tiles in ${dir}`);
    return 0;
  },

  async record(argv) {
    const a = parseArgs(argv, { booleans: BOOL }), port = portOf(a), t0 = Date.now();
    const plan = await loadPlan(a, port), [w, h] = plan.size, ss = ssOf(a), total = plan.frames;
    const crf = a.crf === undefined ? 10 : int(a.crf, 'crf', 0, 51);
    const status = await call('status', {}, { port });
    const out = path.resolve(a.out === undefined ? `out/renders/${plan.name}` : str(a.out, 'out'));
    const fdir = path.join(out, 'frames'), manifestFile = path.join(out, 'record.json');
    mkdirSync(fdir, { recursive: true });
    const frame = i => path.join(fdir, frameName(i));

    // Resume only frames of this same recording: same poses, size, supersampling and splat.
    const hash = planHash(plan, { ss, content: status.content, renderer: status.renderer });
    const have = readdirSync(fdir).some(f => /^f-\d{5}\.png$/.test(f));
    let old = null;
    try { old = JSON.parse(readFileSync(manifestFile, 'utf8')); } catch { /* none yet */ }
    if (have && !a.fresh && old?.hash !== hash) {
      throw new Error(`${out} holds frames from a different recording (the path, size, --ss or splat changed). Pass --fresh to render them again, or another --out.`);
    }
    writeFileSync(manifestFile, JSON.stringify({ hash, name: plan.name, frames: total, fps: plan.fps, size: plan.size, ss, source: status.source, renderer: status.renderer }, null, 1));

    let rendered = 0, skipped = 0, renderMs = 0, reopens = 0;
    for (let i = 0; i < total; i++) {
      if (!a.fresh && existsSync(frame(i))) { skipped++; continue; }      // resumable
      const r = await call('shot', { pose: plan.poseAt(i), size: [w, h], ss, format: 'png' }, { port });
      writeFileSync(frame(i) + '.part', r.image);
      renameSync(frame(i) + '.part', frame(i));      // a frame file is either complete or absent
      rendered++; renderMs += r.meta.ms; reopens = Math.max(reopens, r.meta.reopens - status.reopens);
      if (!a.json && (rendered === 1 || (i + 1) % 30 === 0 || i === total - 1)) {
        const per = (Date.now() - t0) / 1000 / rendered;
        console.error(`frame ${i + 1}/${total}  ${per.toFixed(2)} s/frame  about ${Math.round(per * (total - i - 1))} s left`);
      }
    }
    const renderSeconds = (Date.now() - t0) / 1000;

    const master = path.join(out, `${plan.name}.master.mp4`);
    if (!a.json) console.error('encoding master');
    await encodeMaster(path.join(fdir, 'f-%05d.png'), master, { fps: plan.fps, frames: total, crf });
    const video = await probe(master);

    // Seam check: does last frame -> first frame look like any other step between consecutive frames?
    let seam = null;
    if (total >= 4) {
      const pairs = [[total - 3, total - 2], [total - 2, total - 1], [0, 1], [1, 2]].filter(([x, y], k, all) => x !== y && all.findIndex(q => q[0] === x && q[1] === y) === k);
      const value = await ssim(frame(total - 1), frame(0));
      const neighbours = [];
      for (const [x, y] of pairs) neighbours.push({ frames: [x, y], ssim: await ssim(frame(x), frame(y)) });
      seam = { frames: [total - 1, 0], ssim: value, neighbours, ...seamVerdict(value, neighbours.map(n => n.ssim)) };
    }
    const result = { master, out, name: plan.name, frames: total, fps: plan.fps, duration: plan.duration, size: plan.size, ss,
      rendered, skipped, reopens, seconds: Math.round(renderSeconds * 10) / 10,
      secPerFrame: rendered ? Math.round(renderSeconds / rendered * 1000) / 1000 : null, video, seam };
    try { writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(readFileSync(manifestFile, 'utf8')), master, seam }, null, 1)); } catch {}
    emit(a, result, () => [
      `${master}`,
      `${total} frames at ${plan.fps} fps, ${w}x${h}${ss > 1 ? ` (rendered at ${ss}x)` : ''}: ${rendered} rendered, ${skipped} already on disk${reopens ? `, ${reopens} page reopen(s)` : ''}`,
      rendered ? `${result.seconds} s, ${result.secPerFrame} s per frame` : 'nothing to render',
      `master ${video.width}x${video.height} ${video.fps} fps ${video.duration} s ${Math.round(video.kb)} KB`,
      ...(seam ? [`seam SSIM ${seam.ssim.toFixed(4)} (frame ${total - 1} -> 0); neighbours ${seam.neighbours.map(n => n.ssim.toFixed(4)).join(', ')}`,
        `${seam.ok ? 'ok' : 'SEAM PROBLEM'}: ${seam.note}`] : []),
    ].join('\n'));
    return 0;
  },
};
