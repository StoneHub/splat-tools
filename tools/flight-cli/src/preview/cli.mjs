// flight preview | look: rough frames from the point cloud as a labelled contact sheet. preview follows a flight
// (or hand-written poses); look turns on the spot at one point, to find the subject before any path exists.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { parseArgs, numbers, emit } from '../util/args.mjs';
import { contactSheet } from '../util/sheet.mjs';
import { loadScene } from '../pack/load.mjs';
import { tidy, typicalHeights } from '../pack/build.mjs';
import { renderPoints } from './points.mjs';

const fail = msg => { throw new Error(msg); };
const PREVIEW_USAGE = 'usage: flight preview <sceneDir> <path.flight.json> [--n 12] [--us 0,0.04,0.96] [--poses poses.json] [--tag t] [--out file.jpg] [--json]';
const LOOK_USAGE = 'usage: flight look <sceneDir> --at x,z [--y y] [--n 8] [--pitch deg] [--fov 70] [--tag t] [--out file.jpg] [--json]';
const v3 = (v, d = 2) => `[${v.map(x => (Math.abs(x) < 0.5 * 10 ** -d ? 0 : x).toFixed(d)).join(',')}]`;      // no "-0.00"
const isV3 = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const r4 = v => Number(v.toFixed(4));
const tagOf = args => (args.tag && args.tag !== true ? '-' + String(args.tag).replace(/[^\w.-]/g, '_') : '');
const num = (v, what) => { const n = Number(v); if (v === true || !Number.isFinite(n)) fail(`${what} needs a number`); return n; };

// What the percentage on every tile means. `flight check` reports a different number under a similar name.
const NO_POINTS = 'share of the tile with no point drawn on it. Not the void % of `flight check`, which casts view rays at the solid voxels; the two do not compare';
const TITLE_NOTE = 'point preview: black = nothing captured there. "no points %" is not check\'s void %';

/** Render frames [{ pose, head, row }] to tiles and a sheet; returns { sheet, rows }. */
async function sheetOf(scene, frames, { tileW, aspect, title }) {
  const tileH = Math.round(tileW / aspect), tiles = [], rows = [];
  for (const fr of frames) {
    const { pose } = fr, img = renderPoints(scene, pose, { width: tileW, height: tileH }), emptyPct = Math.round(1000 * img.emptyFraction) / 10;
    tiles.push({
      image: await sharp(Buffer.from(img.rgba.buffer), { raw: { width: tileW, height: tileH, channels: 4 } }).png({ compressionLevel: 3 }).toBuffer(),
      label: `${fr.head}   fov ${Number(pose.fov.toFixed(1))}   no points ${emptyPct.toFixed(0)}%\np ${v3(pose.p)} looking at ${v3(pose.t)}`,
    });
    rows.push({ ...fr.row, p: pose.p, target: pose.t, fov: pose.fov, emptyPct });
  }
  return { sheet: await contactSheet(tiles, { tileW, aspect, title: `${scene.meta.name}  ${title}` }), rows };
}
const tileWidth = args => Math.max(64, Math.round(Number(args['tile-w'] ?? 480)));
function save(args, scene, sheet, defaultName) {
  const file = path.resolve(args.out && args.out !== true ? args.out : path.join(scene.dir, 'preview', `${defaultName}${tagOf(args)}.jpg`));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, sheet);
  return file;
}

/** flight preview <sceneDir> <path.flight.json> [--n 12] [--us 0,0.04,0.96] [--poses poses.json] [--tag t] [--out file.jpg] [--tile-w 480] [--json] */
async function preview(argv) {
  const args = parseArgs(argv, { booleans: ['json'] }), [dir, flightFile] = args._;
  const posesFile = args.poses && args.poses !== true ? String(args.poses) : null;
  if (!dir || (!flightFile && !posesFile)) fail(PREVIEW_USAGE);
  const t0 = performance.now(), scene = loadScene(dir);

  let frames, aspect = 1.6, name, duration = null;
  if (flightFile) {
    const { loadFlight } = await import('../path/load.mjs'), { compileFlight } = await import('../path/compile.mjs');
    const compiled = compileFlight(await loadFlight(flightFile), scene);
    name = compiled.name || path.basename(flightFile).replace(/\.flight\.json$|\.json$/, '');
    aspect = compiled.aspect ?? (compiled.size ? compiled.size[0] / compiled.size[1] : 1.6);
    duration = compiled.duration;
    if (!posesFile) {
      const n = Math.max(1, Math.round(Number(args.n ?? 12)));
      const us = args.us && args.us !== true ? numbers(args.us) : Array.from({ length: n }, (_, i) => i / n);
      if (!us.length || us.some(u => !Number.isFinite(u))) fail('--us needs numbers between 0 and 1, for example --us 0,0.04,0.96');
      frames = us.map(u => ({ pose: compiled.pose(u), head: `u ${u.toFixed(3)}${duration != null ? `  t ${(u * duration).toFixed(2)}s` : ''}`, row: { u, t: duration != null ? u * duration : null } }));
    }
  }
  if (posesFile) {
    let list;
    try { list = JSON.parse(readFileSync(posesFile, 'utf8')); } catch (e) { fail(`cannot read poses from ${posesFile}: ${e.message}`); }
    if (!Array.isArray(list)) list = list?.poses;
    if (!Array.isArray(list) || !list.length) fail(`${posesFile} must hold a JSON array of poses: [{ "p": [x,y,z], "t": [x,y,z], "fov": 60 }, ...]`);
    list.forEach((q, i) => { if (!isV3(q?.p) || !isV3(q?.t)) fail(`pose ${i} in ${posesFile} needs "p" and "t" as [x, y, z]`); });
    frames = list.map((q, i) => ({ pose: { p: q.p, t: q.t, fov: Number.isFinite(q.fov) ? q.fov : 60 }, head: `#${i}${q.name ? ' ' + q.name : ''}`, row: { index: i } }));
    name ??= path.basename(posesFile).replace(/\.json$/, '');
  }

  const { sheet, rows } = await sheetOf(scene, frames, { tileW: tileWidth(args), aspect, title: `${name}   ${TITLE_NOTE}` });
  const file = save(args, scene, sheet, name), ms = Math.round(performance.now() - t0);
  emit(args, { scene: scene.meta.name, flight: name, file, tiles: rows, emptyPctMeans: NO_POINTS, ms }, o => [
    ...o.tiles.map(r => `${r.u != null ? `u ${r.u.toFixed(3)}` : `#${r.index}`}  p ${v3(r.p)}  fov ${r.fov}  no points ${r.emptyPct.toFixed(1)}%`),
    `${file}   (${o.tiles.length} tiles, ${(ms / 1000).toFixed(1)} s; "no points" is the ${NO_POINTS})`,
  ].join('\n'));
  return 0;
}

/** Heading in degrees, clockwise on the top map from -Z (the top of the map): 0 = -Z, 90 = +X, 180 = +Z, 270 = -X. */
export function headingDir(heading, pitch = 0) {
  const h = heading * Math.PI / 180, e = pitch * Math.PI / 180;
  return [Math.sin(h) * Math.cos(e), Math.sin(e), -Math.cos(h) * Math.cos(e)];
}
const axisWords = d => [[d[0], 'X'], [d[2], 'Z']].filter(([v]) => Math.abs(v) > 0.38).map(([v, a]) => (v > 0 ? '+' : '-') + a).join(' ');

/**
 * flight look <sceneDir> --at x,z [--y y] [--n 8] [--pitch deg] [--fov 70] [--tag t] [--out file.jpg] [--tile-w 480] [--json]
 * A look-around from one point: n directions evenly round the compass, each labelled with its heading and direction.
 */
async function look(argv) {
  const args = parseArgs(argv, { booleans: ['json'] }), dir = args._[0];
  const at = args.at && args.at !== true ? numbers(args.at) : [];
  if (!dir || at.length !== 2 || at.some(Number.isNaN)) fail(LOOK_USAGE);
  const n = args.n != null ? Math.round(num(args.n, '--n')) : 8, pitch = args.pitch != null ? num(args.pitch, '--pitch') : 0, fov = args.fov != null ? num(args.fov, '--fov') : 70;
  if (!(n >= 1 && n <= 36)) fail('--n needs a whole number from 1 to 36');
  if (!(pitch >= -89 && pitch <= 89)) fail('--pitch needs degrees from -89 (down) to 89 (up)');
  if (!(fov >= 5 && fov <= 170)) fail('--fov needs horizontal degrees from 5 to 170');
  const t0 = performance.now(), scene = loadScene(dir), [x, z] = at;
  const ground = scene.groundAt(x, z), height = typicalHeights(scene.scale)[0], y = args.y != null ? num(args.y, '--y') : ground + height;
  const p = [x, y, z].map(r4), reach = tidy(0.25 * scene.scale);
  const frames = Array.from({ length: n }, (_, i) => {
    const heading = Number((360 * i / n).toFixed(1)), d = headingDir(heading, pitch);
    return { pose: { p, t: p.map((v, k) => r4(v + d[k] * reach)), fov }, head: `heading ${heading}° (${axisWords(d) || (d[1] > 0 ? 'up' : 'down')})  dir ${v3(d)}`, row: { heading, dir: d.map(r4) } };
  });
  const title = `look from ${v3(p)}, pitch ${pitch}°; heading 0° = -Z (up on the top map), 90° = +X; black = nothing captured; "no points %" is not check's void %`;
  const { sheet, rows } = await sheetOf(scene, frames, { tileW: tileWidth(args), aspect: 1.6, title });
  const file = save(args, scene, sheet, `look-${x}_${z}`.replace(/[^\w.-]/g, '_')), ms = Math.round(performance.now() - t0);
  const out = { scene: scene.meta.name, at: p, yFrom: args.y != null ? 'given' : `ground + ${height}`, ground: r4(ground), solid: scene.solidAt(...p), clearance: r4(scene.clearance(p)),
    pitch, fov, headings: 'degrees clockwise on the top map from -Z: 0 = -Z, 90 = +X, 180 = +Z, 270 = -X', file, tiles: rows, emptyPctMeans: NO_POINTS, ms };
  emit(args, out, o => [
    `${o.scene}  look-around from ${v3(p)} (${o.yFrom}), pitch ${pitch}°, fov ${fov}${o.solid ? '   THIS POINT IS INSIDE A SOLID VOXEL' : `   clearance ${o.clearance}`}`,
    ...o.tiles.map(r => `  heading ${String(r.heading).padStart(5)}°  dir ${v3(r.dir)}  looking at ${v3(r.target)}  no points ${r.emptyPct.toFixed(1)}%`),
    `${file}   (${o.tiles.length} tiles, ${(ms / 1000).toFixed(1)} s; heading 0° = -Z, the top of the top map, 90° = +X)`,
  ].join('\n'));
  return 0;
}

export const commands = { preview, look };
