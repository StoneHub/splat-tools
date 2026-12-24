// flight pack | map | probe: build a scene pack from a splat, redraw its maps, and read numbers at a point.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs, numbers, emit } from '../util/args.mjs';
import { sceneFromBuffers } from '../scene/scene.mjs';
import { loadScene } from './load.mjs';
import { buildPack, slug, typicalHeights } from './build.mjs';
import { drawMaps } from './maps.mjs';
import { sceneSummary } from './summary.mjs';

const fail = msg => { throw new Error(msg); };
const num = (v, what) => { const n = Number(v); if (v === true || !Number.isFinite(n)) fail(`${what} needs a number`); return n; };
const range = (v, what) => { if (v == null) return null; const r = v === true ? [] : numbers(v); if (r.length !== 2 || r.some(Number.isNaN) || !(r[0] < r[1])) fail(`${what} needs lo:hi with lo < hi`); return r; };
const ordinal = k => `${k}${k % 10 === 1 && k % 100 !== 11 ? 'st' : k % 10 === 2 && k % 100 !== 12 ? 'nd' : k % 10 === 3 && k % 100 !== 13 ? 'rd' : 'th'}`;
const fin = v => (Number.isFinite(v) ? Number(v.toFixed(4)) : null);

async function writeMaps(scene, dir, opts, tag = '') {
  mkdirSync(path.join(dir, 'maps'), { recursive: true });
  const files = [];
  for (const m of await drawMaps(scene, opts)) {
    const file = path.join(dir, 'maps', `${m.view}${tag}.png`);
    writeFileSync(file, m.png);
    files.push({ view: m.view, file, width: m.width, height: m.height, extent: m.extent, grid: m.grid });
  }
  return files;
}

/** flight pack <splat.ply> [--name n] [--out dir] [--flip x,y,z] [--occ-thr v] [--vox v] [--json] */
async function pack(argv) {
  const args = parseArgs(argv, { booleans: ['json'] }), file = args._[0];
  if (!file) fail('usage: flight pack <splat.ply> [--name n] [--out dir] [--flip x,y,z] [--occ-thr v] [--vox v] [--json]');
  if (!existsSync(file)) fail(`no such file: ${file}`);
  const name = args.name && args.name !== true ? slug(args.name) : slug(file);
  const dir = path.resolve(args.out && args.out !== true ? args.out : path.join('out', 'scenes', name));
  const flip = args.flip ? numbers(args.flip) : [-1, -1, 1];
  if (flip.length !== 3 || flip.some(v => Math.abs(v) !== 1)) fail('--flip needs three values of 1 or -1, for example --flip 1,1,1 for a file that is already Y up');
  const vox = args.vox != null ? num(args.vox, '--vox') : null, occThreshold = args['occ-thr'] != null ? num(args['occ-thr'], '--occ-thr') : null;
  if (vox != null && !(vox > 0)) fail('--vox must be positive');
  if (occThreshold != null && !(occThreshold > 0)) fail('--occ-thr must be positive');

  const t0 = performance.now(), tty = process.stderr.isTTY && !args.json;
  const onProgress = tty ? (p, kept) => process.stderr.write(`\rreading ${(100 * p).toFixed(0)}%  kept ${kept}`) : null;
  const { meta, points, occ, ground, stats } = buildPack(file, { name, flip, vox, occThreshold, onProgress });
  if (tty) process.stderr.write('\n');

  // A re-pack keeps what a person added to the old scene.json.
  try { const old = JSON.parse(readFileSync(path.join(dir, 'scene.json'), 'utf8')); if (Array.isArray(old.landmarks)) meta.landmarks = old.landmarks; if (old.unitsPerMeter != null) meta.unitsPerMeter = old.unitsPerMeter; } catch { /* first pack */ }

  mkdirSync(dir, { recursive: true });
  const f32 = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  writeFileSync(path.join(dir, meta.files.points), points);
  writeFileSync(path.join(dir, meta.files.occ), f32(occ));
  writeFileSync(path.join(dir, meta.files.ground), f32(ground));
  writeFileSync(path.join(dir, 'scene.json'), JSON.stringify(meta, null, 1) + '\n');
  let t = performance.now(); stats.ms.write = Math.round(t - t0 - Object.values(stats.ms).reduce((a, b) => a + b, 0));

  const scene = sceneFromBuffers(meta, { occ, ground, points });
  scene.dir = dir;
  const maps = await writeMaps(scene, dir, {});
  stats.ms.maps = Math.round(performance.now() - t); t = performance.now();
  writeFileSync(path.join(dir, 'scene.md'), sceneSummary(scene));
  stats.ms.summary = Math.round(performance.now() - t);
  stats.ms.total = Math.round(performance.now() - t0);

  const g = stats.ground;
  emit(args, { dir, scene: meta, stats, maps: maps.map(m => m.file), summary: path.join(dir, 'scene.md') }, () => [
    `packed ${meta.name} -> ${dir}  (${(stats.ms.total / 1000).toFixed(1)} s)`,
    `  splats ${meta.splats}, kept ${meta.kept} (opacity >= ${meta.filter.opacityMin}; ${stats.sizeDropped} larger than ${meta.filter.scaleMax} dropped)`,
    `  display: ${meta.display.points - meta.kept} faint splats more (opacity ${meta.display.opacityMin} to ${meta.filter.opacityMin}, every ${meta.display.stride === 1 ? '' : ordinal(meta.display.stride) + ' '}one of ${stats.faint.inFile - stats.faint.sizeDropped}); points.bin ${(meta.display.points * 16 / 1e6).toFixed(1)} MB`,
    `  bounds x ${meta.bounds[0].join(' .. ')}  y ${meta.bounds[1].join(' .. ')}  z ${meta.bounds[2].join(' .. ')}   scale ${meta.scale}`,
    `  voxels ${meta.grid.vox}, grid ${meta.grid.dims.join(' x ')} from [${meta.grid.lo.join(', ')}]`,
    `  solid at occupancy >= ${meta.occThreshold} (${stats.occ.source}): ${stats.occ.solidVoxels} solid voxels holding ${(100 * stats.occ.solidOpacityShare).toFixed(1)}% of the opacity`,
    `  ground: ${g.measured} cells measured, ${g.filled} filled, ${g.overhead + g.hanging - g.hangingLowered} overhead columns, ${g.narrow} narrow tall cells and ${g.belowGroundSkipped} below-ground surfaces set aside`,
    ...maps.map(m => `  ${m.file}`),
    `  ${path.join(dir, 'scene.md')}   <- read this first`,
  ].join('\n'));
  return 0;
}

/** flight map <sceneDir> [--path a.flight.json[,b.flight.json]] [--x lo:hi] [--y lo:hi] [--z lo:hi] [--tag t] [--solid] [--json] */
async function map(argv) {
  const args = parseArgs(argv, { booleans: ['json', 'solid'] }), dir = args._[0];
  if (!dir) fail('usage: flight map <sceneDir> [--path a.flight.json[,b.flight.json]] [--x lo:hi] [--y lo:hi] [--z lo:hi] [--tag t] [--solid] [--json]');
  const scene = loadScene(dir);
  const slab = { x: range(args.x, '--x'), y: range(args.y, '--y'), z: range(args.z, '--z') };
  const paths = [];
  if (args.path && args.path !== true) {
    const { loadFlight } = await import('../path/load.mjs'), { compileFlight } = await import('../path/compile.mjs');
    for (const f of String(args.path).split(',').filter(Boolean)) {
      const compiled = compileFlight(await loadFlight(f), scene);
      paths.push({ name: compiled.name || path.basename(f).replace(/\.flight\.json$|\.json$/, ''), pose: u => compiled.pose(u) });
    }
  }
  const tag = args.tag && args.tag !== true ? '-' + String(args.tag).replace(/[^\w.-]/g, '_') : args.solid ? '-solid' : '';
  const maps = await writeMaps(scene, scene.dir, { slab, paths, solid: !!args.solid }, tag);
  emit(args, { scene: scene.meta.name, slab, paths: paths.map(p => p.name), maps }, () => maps.map(m => m.file).join('\n'));
  return 0;
}

/** flight probe <sceneDir> --at x,z [--y y] [--json] */
async function probe(argv) {
  const args = parseArgs(argv, { booleans: ['json'] }), dir = args._[0];
  const at = args.at && args.at !== true ? numbers(args.at) : [];
  if (!dir || at.length !== 2 || at.some(Number.isNaN)) fail('usage: flight probe <sceneDir> --at x,z [--y y] [--json]');
  const scene = loadScene(dir, { points: false }), [x, z] = at, g = scene.meta.ground;
  const ground = scene.groundAt(x, z);
  const gi = Math.floor((x - g.lo[0]) / g.cell), gk = Math.floor((z - g.lo[1]) / g.cell);
  const groundKnown = gi >= 0 && gk >= 0 && gi < g.dims[0] && gk < g.dims[1] && !Number.isNaN(scene.ground[gk * g.dims[0] + gi]);
  const height = typicalHeights(scene.scale)[0], y = args.y != null ? num(args.y, '--y') : ground + height;
  const ceiling = scene.ceilingAbove(x, y, z), floor = scene.floorBelow(x, y, z), b = scene.meta.bounds;
  const out = {
    scene: scene.meta.name, at: [x, y, z], yFrom: args.y != null ? 'given' : `ground + ${height}`,
    inGrid: scene.inGrid(x, y, z), inBounds: [x, y, z].every((v, k) => v >= b[k][0] && v <= b[k][1]),
    ground: fin(ground), groundKnown, aboveGround: fin(y - ground),
    solid: scene.solidAt(x, y, z), occupancy: fin(scene.occAt(x, y, z)),
    clearance: fin(scene.clearance([x, y, z])),
    ceiling: fin(ceiling), headroom: fin(ceiling - y),
    floor: fin(floor), aboveFloor: fin(y - floor),
    voxel: scene.vox, scale: scene.scale,
  };
  emit(args, out, o => [
    `${o.scene}  x ${x}  z ${z}  y ${fin(y)} (${o.yFrom})`,
    `  ground     ${o.ground}${o.groundKnown ? '' : '  (no ground captured here: taken from the nearest cell that has it)'}   camera is ${o.aboveGround} above it`,
    `  ceiling    ${o.ceiling == null ? 'open sky' : `${o.ceiling}  (${o.headroom} above the camera)`}`,
    `  floor      ${o.floor == null ? 'nothing solid below' : `${o.floor}  (${o.aboveFloor} below the camera)`}`,
    `  clearance  ${o.clearance}  to the nearest solid voxel (voxels are ${o.voxel}; scene scale ${o.scale})${o.solid ? '   INSIDE A SOLID VOXEL' : ''}`,
    `  ${o.inGrid ? 'inside' : 'OUTSIDE'} the occupancy grid, ${o.inBounds ? 'inside' : 'outside'} the scene bounds`,
  ].join('\n'));
  return 0;
}

export const commands = { pack, map, probe };
