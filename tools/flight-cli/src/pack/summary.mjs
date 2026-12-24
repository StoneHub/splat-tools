// scene.md: the text an agent reads before planning a flight. Everything in it is computed from the scene
// object, so it can describe where a camera fits without anyone opening a picture.
import { typicalHeights } from './build.mjs';

const CELL_STEPS = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
const quantile = (a, p) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN;

/** Coarse cell size: the tidy step that puts the longer side closest to 20 cells. */
export function coarseCell(scale) {
  let best = null;
  for (let e = -4; e <= 6; e++) for (const s of CELL_STEPS) {
    const c = Number((s * 10 ** e).toPrecision(6)), n = scale / c;
    if (!best || Math.abs(n - 20) < Math.abs(scale / best - 20)) best = c;
  }
  return best;
}

/**
 * Per coarse cell: ground height, what is overhead, and how much of the cell is free at the typical camera heights.
 * @returns {{ cell: number, xs: number[], zs: number[], heights: number[], need: number, rows: object[][] }}  rows[iz][ix]
 */
export function coarseGrid(scene) {
  const { meta, vox } = scene, { bounds, scale } = meta, g = meta.ground, cell = coarseCell(scale), heights = typicalHeights(scale);
  const need = Number((0.02 * scale).toPrecision(2));              // the clearance that counts as room to fly
  const x0 = Math.floor(bounds[0][0] / cell) * cell, z0 = Math.floor(bounds[2][0] / cell) * cell;
  const ncx = Math.ceil((bounds[0][1] - x0) / cell - 1e-9), ncz = Math.ceil((bounds[2][1] - z0) / cell - 1e-9);
  const xs = Array.from({ length: ncx }, (_, i) => x0 + (i + 0.5) * cell), zs = Array.from({ length: ncz }, (_, k) => z0 + (k + 0.5) * cell);
  const stride = Math.max(1, Math.floor(cell / g.cell / 12));     // at most about 12 x 12 samples per cell
  const rows = zs.map((zc, kz) => xs.map((xc, kx) => {
    const i0 = Math.max(0, Math.ceil((x0 + kx * cell - g.lo[0]) / g.cell - 0.5)), i1 = Math.min(g.dims[0] - 1, Math.ceil((x0 + (kx + 1) * cell - g.lo[0]) / g.cell - 0.5) - 1);
    const k0 = Math.max(0, Math.ceil((z0 + kz * cell - g.lo[1]) / g.cell - 0.5)), k1 = Math.min(g.dims[1] - 1, Math.ceil((z0 + (kz + 1) * cell - g.lo[1]) / g.cell - 0.5) - 1);
    const gs = [], head = [], clear = heights.map(() => []);
    let total = 0;
    for (let k = k0; k <= k1; k += stride) for (let i = i0; i <= i1; i += stride) {
      total++;
      const gy = scene.ground[k * g.dims[0] + i];
      if (Number.isNaN(gy)) continue;
      const x = g.lo[0] + (i + 0.5) * g.cell, z = g.lo[1] + (k + 0.5) * g.cell;
      gs.push(gy);
      const c = scene.ceilingAbove(x, gy + 1.5 * vox, z);
      if (Number.isFinite(c)) head.push(c - gy);
      heights.forEach((h, q) => clear[q].push(scene.clearance([x, gy + h, z])));
    }
    const known = total ? gs.length / total : 0;
    if (known < 0.25) return { x: xc, z: zc, known, ground: null };
    return { x: xc, z: zc, known, ground: quantile(gs, 0.5),
      covered: head.length / gs.length,                               // share of the cell with something solid overhead
      headroom: head.length ? quantile(head, 0.5) : Infinity,         // typical height of that cover above the ground
      free: clear.map(c => c.filter(v => v >= need).length / c.length),   // share of the cell where a camera at that height has room
      clear: clear.map(c => quantile(c, 0.5)) };
  }));
  return { cell, xs, zs, heights, need, rows };
}

/** @param {object} scene  from sceneFromBuffers / loadScene  @returns {string} markdown */
export function sceneSummary(scene) {
  const { meta, vox, lo, hi, dims } = scene, { bounds, scale } = meta, thr = meta.occThreshold;
  const dec = Math.max(0, Math.min(3, Math.ceil(-Math.log10(scale / 100)))), f = v => v.toFixed(dec), n = v => v.toLocaleString('en-US');
  const grid = coarseGrid(scene), { cell, xs, zs, heights, need, rows } = grid;
  const cells = rows.flat(), known = cells.filter(c => c.ground != null);
  const gVals = []; for (let i = 0; i < scene.ground.length; i++) if (!Number.isNaN(scene.ground[i])) gVals.push(scene.ground[i]);
  const flip = meta.transform.flip, L = [];

  L.push(`# ${meta.name}`, '');
  L.push(`Scene pack of \`${meta.source}\`: ${n(meta.splats)} splats in the file, ${n(meta.kept)} kept` +
    (meta.filter ? ` (opacity >= ${meta.filter.opacityMin}, largest axis <= ${meta.filter.scaleMax}).` : '.') +
    (meta.display && meta.display.points > meta.kept ? ` Bounds, the occupancy grid and the ground come from those. Maps and previews also draw ${n(meta.display.points - meta.kept)} fainter splats (opacity from ${meta.display.opacityMin}${meta.display.stride > 1 ? `, one in ${meta.display.stride}` : ''}) as see-through: water, mist and thin foliage show, but nothing treats them as solid.` : ''), '');
  L.push('## Coordinates', '');
  L.push('- Everything here is in **flight world**: Y up, right-handed, the frame the viewer renders in. Use these numbers directly in a `.flight.json`.');
  L.push(`- flight = ply * [${flip.join(', ')}]` + (flip[1] < 0 ? ' (the .ply is Y down).' : ' (the .ply is already Y up).'));
  L.push(`- Units are scene units${meta.unitsPerMeter ? `; ${meta.unitsPerMeter} units per metre` : ', not metres (`unitsPerMeter` is not set)'}. Field of view is horizontal, in degrees.`);
  L.push('- `maps/top.png`: X right, Z down. `maps/side-xy.png`: seen from +Z, X right, Y up. `maps/side-zy.png`: seen from -X, Z right, Y up.', '');
  L.push('## Size', '');
  L.push('| axis | from | to | extent |', '| --- | --- | --- | --- |');
  bounds.forEach((b, k) => L.push(`| ${'xyz'[k]} | ${f(b[0])} | ${f(b[1])} | ${f(b[1] - b[0])} |`));
  L.push('');
  L.push(`- Bounds hold 99% of the kept splats per axis. **scale = ${f(scale)}** (the larger of the X and Z extents); thresholds elsewhere are fractions of it.`);
  L.push(`- Occupancy grid: ${vox} voxels, ${dims.join(' x ')}, covering x ${f(lo[0])}..${f(hi[0])}, y ${f(lo[1])}..${f(hi[1])}, z ${f(lo[2])}..${f(hi[2])}. A voxel is solid at occupancy >= ${thr}. Outside the grid nothing is known.`);
  if (gVals.length) L.push(`- Ground: known under ${Math.round(100 * known.length / (cells.length || 1))}% of the cells below; height ${f(quantile(gVals, 0.02))} to ${f(quantile(gVals, 0.98))}, median ${f(quantile(gVals, 0.5))}. It is the lowest surface with open air above it, so under a deck or a canopy it is the ground beneath, not the structure. Piers, trunks and other narrow tall things are not ground either: the map runs under them, and \`flight probe\` or \`flight check\` tells you what is solid.`);
  else L.push('- Ground: none found.');
  L.push('', '## Landmarks', '');
  if (meta.landmarks?.length) for (const lm of meta.landmarks) L.push(`- **${lm.name}** at [${(lm.p ?? []).map(v => f(v)).join(', ')}]${lm.note ? `: ${lm.note}` : ''}`);
  else L.push('None recorded. Add `{ "name", "p": [x, y, z], "note" }` entries to `landmarks` in `scene.json` once you know what is where.');

  const colW = Math.max(6, f(-Math.abs(Math.max(Math.abs(xs[0] ?? 0), Math.abs(xs.at(-1) ?? 0)))).length + 1, f(bounds[1][0]).length + 1);
  const pad = s => String(s).padStart(colW), zl = z => ('z ' + f(z)).padStart(colW + 3) + ' |';
  const header = '   x'.padEnd(colW + 3) + ' |' + xs.map(x => pad(f(x))).join('');
  const table = cellText => { L.push('```', header); rows.forEach((r, k) => L.push(zl(zs[k]) + r.map(c => pad(cellText(c))).join(''))); L.push('```'); };

  L.push('', '## Ground height', '');
  L.push(`${xs.length} x ${zs.length} cells of ${cell} units, laid out like \`maps/top.png\` (X right, Z down). Labels are cell centres. Each number is the median ground Y in the cell; \`.\` means no ground was captured there.`, '');
  table(c => c.ground == null ? '.' : f(c.ground));

  L.push('', '## Overhead', '');
  L.push('Where at least half of a cell has something solid above the ground (a deck, branches, a roof): the typical distance from the ground up to its underside. `sky` = mostly open above.', '');
  table(c => c.ground == null ? '.' : c.covered >= 0.5 ? f(c.headroom) : 'sky');

  L.push('', '## Free space at camera height', '');
  L.push(`How much of each cell a camera can occupy at ground + ${heights[0]} (left) and ground + ${heights[1]} (right), in tenths: \`9\` = 90% or more of the cell has at least ${need} clear all round (the camera is not in or close to anything), \`#\` = under 10%, blank = no ground data. Plan through 7 to 9; treat 4 to 6 as a gap to thread and check with \`flight probe\`.`, '');
  const digit = c => c.ground == null ? [' ', ' '] : c.free.map(v => v < 0.1 ? '#' : String(Math.min(9, Math.floor(v * 10))));
  const zw = Math.max(...zs.map(z => f(z).length)) + 2;
  const xAxis = () => { const a = Array(xs.length * 2).fill(' '); xs.forEach((x, i) => { if (i % 5 === 0) [...f(x)].forEach((ch, q) => { if (i * 2 + q < a.length) a[i * 2 + q] = ch; }); }); return a.join(''); };
  L.push('```');
  L.push(' '.repeat(zw) + '  ' + xAxis() + '    ' + xAxis() + '   (x of every 5th column, at its first character)');
  rows.forEach((r, k) => L.push(('z ' + f(zs[k])).padStart(zw) + ' |' + r.map(c => digit(c)[0] + ' ').join('') + '|  |' + r.map(c => digit(c)[1] + ' ').join('') + '|'));
  L.push('```');

  const spots = [];
  for (const c of known.slice().sort((a, b) => (b.free[0] + b.free[1]) - (a.free[0] + a.free[1]) || b.clear[1] - a.clear[1])) {
    if (spots.length >= 6) break;
    if (spots.every(s => Math.hypot(s.x - c.x, s.z - c.z) > 2.5 * cell)) spots.push(c);
  }
  if (spots.length) {
    L.push('', 'Roomiest cells:', '');
    for (const s of spots) L.push(`- x ${f(s.x)}, z ${f(s.z)}: ground ${f(s.ground)}; ${Math.round(100 * s.free[0])}% free at y ${f(s.ground + heights[0])}, ${Math.round(100 * s.free[1])}% at y ${f(s.ground + heights[1])} (typical clearance ${f(s.clear[1])}); ${s.covered >= 0.5 ? `cover ${f(s.headroom)} above the ground` : 'open sky'}`);
  }

  L.push('', '## Check before you fly', '');
  L.push('- `flight probe <sceneDir> --at x,z [--y y]`: ground, ceiling, floor and clearance at one point.');
  L.push(`- \`flight map <sceneDir> --y lo:hi --tag band\`: a horizontal slab at the planned camera height shows free space as black; \`--path a.flight.json\` draws a path on the maps.`);
  L.push('- `flight look <sceneDir> --at x,z [--y y] [--n 8] [--pitch deg]`: a look-around from one point, one rough frame per compass direction. Use it to find the subject and to see what a spot faces before drawing a path.');
  L.push('- `flight preview <sceneDir> <path.flight.json>`: rough frames from the point cloud. `flight check` reports collisions and empty frames as numbers.');
  L.push('');
  return L.join('\n');
}
