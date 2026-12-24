// Turn a 3D Gaussian splat .ply into the buffers of a scene pack (see docs/contracts.md):
// kept points, robust bounds, an occupancy grid sized to the scene, its solid threshold and a ground height map.
// Nothing here writes files; src/pack/cli.mjs does that.
import path from 'node:path';
import { openPly } from './ply.mjs';
import { buildGround } from './ground.mjs';

export const OPACITY_MIN = 0.25;        // splats fainter than this take no part in bounds, occupancy or ground
export const SCALE_CUT = 0.1;           // ... nor do splats whose largest axis is over this fraction of the scene scale
export const DISPLAY_OPACITY_MIN = 0.02; // fainter splats than this are not even drawn
export const DISPLAY_FAINT_MAX = 500000; // most faint splats kept for display; beyond it every stride-th one is kept
export const MARGIN = 0.25;             // grid margin around the bounds, as a fraction of the scene scale
export const MAX_VOXELS = 24e6;
export const FOOTPRINT_CAP = 3;         // a splat reaches at most this many voxels either side of the one holding its centre
export const OCC_FLOOR = 1.5;           // lowest solid threshold: more summed opacity than one splat can add
const FAINT_BYTE_MAX = 63;              // opacity byte of a display-only point; structural ones are 64 (0.25) and up
const SH_C0 = 0.28209479177387814;
const REQUIRED = ['x', 'y', 'z', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'f_dc_0', 'f_dc_1', 'f_dc_2'];
const ROT = ['rot_0', 'rot_1', 'rot_2', 'rot_3'];

/** The step from `steps` (times a power of ten) nearest to v on a log scale: tidy(0.132) -> 0.125. */
export function tidy(v, steps = [1, 1.25, 2, 2.5, 5, 10]) {
  const e = 10 ** Math.floor(Math.log10(v)), m = v / e;
  let best = steps[0];
  for (const s of steps) if (Math.abs(Math.log(s / m)) < Math.abs(Math.log(best / m))) best = s;
  return Number((best * e).toPrecision(6));
}
const snap = v => Number(v.toFixed(6));
export const slug = s => path.basename(String(s)).replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'scene';

/** Camera heights above ground that the summary, probe and maps treat as typical for a scene of this scale. */
export const typicalHeights = scale => [tidy(0.05 * scale, [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]), tidy(0.12 * scale, [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10])];

/**
 * Stream the .ply once, in flight world. Splats with opacity >= OPACITY_MIN are the structural ones. Fainter ones
 * down to DISPLAY_OPACITY_MIN are kept for display only: water, mist and thin foliage are thousands of see-through
 * splats that render bright together, and a map or preview without them shows black where the viewer shows a waterfall.
 * @returns {{ count: number, n: number, faint: number, pts: Buffer, smax: Float32Array, half: Float32Array }}
 *   pts is 16 bytes per splat: the n structural ones from the front, the faint ones from the back (the last is the
 *   first in the file). smax is indexed the same way: the largest axis. half (structural only) is the 1-sigma
 *   half-size along world x, y, z.
 */
export function readSplats(file, { flip = [-1, -1, 1], onProgress = null } = {}) {
  const ply = openPly(file);
  try {
    const missing = REQUIRED.filter(n => !ply.has(n));
    if (missing.length) throw new Error(`this .ply is missing ${missing.join(', ')}; it does not look like a 3D Gaussian splat export (needs ${REQUIRED.join(', ')})`);
    const [x, y, z, a, s0, s1, s2, r, g, b] = REQUIRED.map(n => ply.getter(n));
    const rot = ROT.every(n => ply.has(n)) ? ROT.map(n => ply.getter(n)) : null;      // without a rotation the axes are the world axes
    const { count } = ply, pts = Buffer.from(new ArrayBuffer(count * 16)), P = new Float32Array(pts.buffer), smax = new Float32Array(count), half = new Float32Array(count * 3);
    const [fx, fy, fz] = flip, C = v => { const c = (0.5 + SH_C0 * v) * 255; return c < 0 ? 0 : c > 255 ? 255 : Math.round(c); };
    const logitMin = Math.log(OPACITY_MIN / (1 - OPACITY_MIN)), logitShow = Math.log(DISPLAY_OPACITY_MIN / (1 - DISPLAY_OPACITY_MIN));
    let n = 0, faint = 0;
    ply.read((rows, before) => {
      for (let i = 0; i < rows; i++) {
        const ao = a(i);
        if (!(ao >= logitShow)) continue;
        const px = x(i) * fx, py = y(i) * fy, pz = z(i) * fz;
        if (!Number.isFinite(px + py + pz)) continue;
        if (ao < logitMin) {
          const m = count - 1 - faint++, q = m * 4, o = m * 16 + 12;
          P[q] = px; P[q + 1] = py; P[q + 2] = pz;
          pts[o] = C(r(i)); pts[o + 1] = C(g(i)); pts[o + 2] = C(b(i)); pts[o + 3] = Math.min(FAINT_BYTE_MAX, Math.max(1, Math.round(255 / (1 + Math.exp(-ao)))));
          smax[m] = Math.exp(Math.max(s0(i), s1(i), s2(i)));
          continue;
        }
        const q = n * 4;
        P[q] = px; P[q + 1] = py; P[q + 2] = pz;
        const o = n * 16 + 12;
        pts[o] = C(r(i)); pts[o + 1] = C(g(i)); pts[o + 2] = C(b(i)); pts[o + 3] = Math.round(255 / (1 + Math.exp(-ao)));
        const sa = Math.exp(s0(i)), sb = Math.exp(s1(i)), sc = Math.exp(s2(i));
        smax[n] = Math.max(sa, sb, sc);
        // Half-size of the rotated 1-sigma ellipsoid's bounding box: per world axis, sqrt(sum (R[axis][j] * scale[j])^2).
        // A flip of signs does not change it.
        if (rot) {
          let w = rot[0](i), qi = rot[1](i), qj = rot[2](i), qk = rot[3](i);
          const l = Math.hypot(w, qi, qj, qk) || 1; w /= l; qi /= l; qj /= l; qk /= l;
          half[n * 3] = Math.hypot((1 - 2 * (qj * qj + qk * qk)) * sa, 2 * (qi * qj - w * qk) * sb, 2 * (qi * qk + w * qj) * sc);
          half[n * 3 + 1] = Math.hypot(2 * (qi * qj + w * qk) * sa, (1 - 2 * (qi * qi + qk * qk)) * sb, 2 * (qj * qk - w * qi) * sc);
          half[n * 3 + 2] = Math.hypot(2 * (qi * qk - w * qj) * sa, 2 * (qj * qk + w * qi) * sb, (1 - 2 * (qi * qi + qj * qj)) * sc);
        } else { half[n * 3] = sa; half[n * 3 + 1] = sb; half[n * 3 + 2] = sc; }
        n++;
      }
      onProgress?.((before + rows) / count, n);
    });
    return { count, n, faint, pts, smax, half };
  } finally { ply.close(); }
}

/**
 * Occupancy: each splat adds its opacity to every voxel its 1-sigma box overlaps, at most FOOTPRINT_CAP voxels
 * either side of its centre. A smooth surface is a few large splats, and their centres alone leave it full of holes.
 * ysum collects opacity * centre height the same way, so ysum / occ is the height of the splats that make a voxel solid.
 */
export function depositOccupancy(P, pts, half, n, { lo, vox, dims }) {
  const [nx, ny, nz] = dims, occ = new Float32Array(nx * ny * nz), ysum = new Float32Array(nx * ny * nz), cap = FOOTPRINT_CAP;
  let inGrid = 0;
  for (let i = 0; i < n; i++) {
    const x = P[i * 4], y = P[i * 4 + 1], z = P[i * 4 + 2];
    const cx = Math.floor((x - lo[0]) / vox), cy = Math.floor((y - lo[1]) / vox), cz = Math.floor((z - lo[2]) / vox);
    if (cx < 0 || cy < 0 || cz < 0 || cx >= nx || cy >= ny || cz >= nz) continue;
    inGrid++;
    const a = pts[i * 16 + 15] / 255, ay = a * y, hx = half[i * 3], hy = half[i * 3 + 1], hz = half[i * 3 + 2];
    const x0 = Math.max(0, cx - cap, Math.floor((x - hx - lo[0]) / vox)), x1 = Math.min(nx - 1, cx + cap, Math.floor((x + hx - lo[0]) / vox));
    const y0 = Math.max(0, cy - cap, Math.floor((y - hy - lo[1]) / vox)), y1 = Math.min(ny - 1, cy + cap, Math.floor((y + hy - lo[1]) / vox));
    const z0 = Math.max(0, cz - cap, Math.floor((z - hz - lo[2]) / vox)), z1 = Math.min(nz - 1, cz + cap, Math.floor((z + hz - lo[2]) / vox));
    for (let kz = z0; kz <= z1; kz++) for (let ky = y0; ky <= y1; ky++) for (let kx = x0, id = (kz * ny + ky) * nx + x0; kx <= x1; kx++, id++) { occ[id] += a; ysum[id] += ay; }
  }
  return { occ, ysum, inGrid };
}

function percentileBounds(P, n, keep) {
  const out = [];
  for (let k = 0; k < 3; k++) {
    const v = new Float32Array(n); let m = 0;
    for (let i = 0; i < n; i++) if (!keep || keep(i)) v[m++] = P[i * 4 + k];
    const s = v.subarray(0, m).sort();
    out.push([s[Math.floor(m * 0.005)], s[Math.min(m - 1, Math.floor(m * 0.995))]]);
  }
  return out;
}
const sceneScale = b => Math.max(b[0][1] - b[0][0], b[2][1] - b[2][0]);

/** Voxel size near scale / 100, stepped up until the grid (bounds plus margin) is under MAX_VOXELS. */
export function chooseGrid(bounds, scale, voxOverride = null) {
  const m = MARGIN * scale, make = vox => {
    const lo = bounds.map(b => snap(Math.floor((b[0] - m) / vox) * vox));
    const dims = bounds.map((b, k) => Math.max(2, Math.ceil((b[1] + m - lo[k]) / vox)));
    return { lo, vox, dims };
  };
  if (voxOverride) return make(voxOverride);
  let g = make(tidy(scale / 100));
  while (g.dims[0] * g.dims[1] * g.dims[2] > MAX_VOXELS) g = make(tidy(g.vox * 1.5));
  return g;
}

/**
 * The occupancy a voxel needs to count as solid. Occupancy is the summed opacity of the splats whose 1-sigma box
 * overlaps the voxel, so the right value depends on how densely the scene was captured. The rule:
 *   - never below OCC_FLOOR (1.5): one splat adds at most 1 to each voxel it reaches, so a lone splat cannot make
 *     its whole footprint solid; it takes overlap from at least two. Tuned on four real captures: lower values
 *     thicken surfaces into the air beside them, higher ones reopen holes in smooth surfaces (see the tests).
 *   - above that, the scene's own distribution: sort the non-empty voxels by occupancy; the sparsest ones holding
 *     0.5% of all opacity are treated as stray splats and the threshold is the occupancy where that 0.5% ends.
 *     Only a dense capture gets past the floor this way.
 *   - never above a tenth of the occupancy of the voxel a typical splat sits in (so a uniform scene stays solid)
 */
export function chooseOccThreshold(occ) {
  let m = 0, total = 0;
  for (let i = 0; i < occ.length; i++) if (occ[i] > 0) { m++; total += occ[i]; }
  if (!m) return { value: OCC_FLOOR, stray: OCC_FLOOR, typical: 0 };
  const v = new Float32Array(m);
  for (let i = 0, j = 0; i < occ.length; i++) if (occ[i] > 0) v[j++] = occ[i];
  v.sort();
  let acc = 0, stray = v[m - 1], typical = v[m - 1];
  for (let j = 0, seenStray = false; j < m; j++) {
    acc += v[j];
    if (!seenStray && acc >= 0.005 * total) { stray = v[j]; seenStray = true; }
    if (acc >= 0.5 * total) { typical = v[j]; break; }
  }
  const value = Math.max(OCC_FLOOR, Math.min(stray, 0.1 * typical));
  return { value: Math.floor(value * 100) / 100, stray, typical };
}

/**
 * Read a splat and build everything a scene pack holds, in memory.
 * @param {string} file
 * @param {{ name?: string, flip?: number[], vox?: number, occThreshold?: number, displayMax?: number, onProgress?: Function }} [o]
 *        displayMax: the most faint display-only points to keep (0 for none)
 * @returns {{ meta: object, points: Uint8Array, occ: Float32Array, ground: Float32Array, stats: object }}
 *          points: 16 bytes each, the meta.kept structural points first, then the faint display-only ones
 */
export function buildPack(file, { name = slug(file), flip = [-1, -1, 1], vox = null, occThreshold = null, displayMax = DISPLAY_FAINT_MAX, onProgress = null } = {}) {
  const t0 = performance.now(), ms = {}, lap = k => { ms[k] = Math.round(performance.now() - t0 - Object.values(ms).reduce((a, b) => a + b, 0)); };
  const { count, n: n0, faint: f0, pts, smax, half } = readSplats(file, { flip, onProgress });
  lap('read');
  if (n0 < 16) throw new Error(`only ${n0} of ${count} splats have opacity >= ${OPACITY_MIN}; nothing to pack`);
  const P = new Float32Array(pts.buffer);

  // Size filter, relative to the scene: measure the scale, cut, and measure again on what is left.
  let scale = sceneScale(percentileBounds(P, n0));
  scale = sceneScale(percentileBounds(P, n0, i => smax[i] <= SCALE_CUT * scale));
  const scaleMax = SCALE_CUT * scale;
  let n = 0;
  for (let i = 0; i < n0; i++) if (smax[i] <= scaleMax) { if (n !== i) { pts.copyWithin(n * 16, i * 16, i * 16 + 16); half.copyWithin(n * 3, i * 3, i * 3 + 3); } n++; }
  const bounds = percentileBounds(P, n).map(b => b.map(v => Number(v.toFixed(4))));
  scale = Number(sceneScale(bounds).toFixed(4));
  if (!(scale > 0)) throw new Error('the kept splats have no extent in X or Z; cannot build a map');
  lap('filter');

  const grid = chooseGrid(bounds, scale, vox), [nx, ny, nz] = grid.dims, { lo } = grid, v = grid.vox;
  const { occ, ysum, inGrid } = depositOccupancy(P, pts, half, n, grid);
  const auto = chooseOccThreshold(occ), thr = occThreshold ?? auto.value;
  lap('voxels');

  const g = buildGround({ occ, ysum, dims: grid.dims, lo, vox: v, thr, scale });
  lap('ground');

  // The display cache: the structural points, then the faint ones that pass the same size cut, thinned to a budget.
  let fOk = 0;
  for (let j = 0; j < f0; j++) if (smax[count - 1 - j] <= scaleMax) fOk++;
  const stride = displayMax > 0 ? Math.max(1, Math.ceil(fOk / displayMax)) : 1, fKept = displayMax > 0 ? Math.ceil(fOk / stride) : 0;
  const points = new Uint8Array((n + fKept) * 16);
  points.set(pts.subarray(0, n * 16));
  for (let j = 0, c = 0, k = n; j < f0; j++) {
    const m = count - 1 - j;
    if (fKept && smax[m] <= scaleMax && c++ % stride === 0) { points.set(pts.subarray(m * 16, m * 16 + 16), k * 16); k++; }
  }
  lap('display');

  let solid = 0, solidMass = 0, mass = 0;
  for (let i = 0; i < occ.length; i++) { mass += occ[i]; if (occ[i] >= thr) { solid++; solidMass += occ[i]; } }
  const meta = {
    version: 1, name, source: path.resolve(file), splats: count, kept: n,
    transform: { flip },
    bounds, scale, unitsPerMeter: null,
    grid,
    occThreshold: thr,
    ground: { lo: [lo[0], lo[2]], cell: v, dims: [nx, nz] },
    landmarks: [],
    files: { points: 'points.bin', occ: 'occ.bin', ground: 'ground.bin' },
    filter: { opacityMin: OPACITY_MIN, scaleMax: Number(scaleMax.toFixed(4)) },
    // points.bin holds the `kept` structural points first, then points - kept faint ones (opacityMin <= opacity < filter.opacityMin,
    // same size cut), every stride-th of those in the file: each stands for `stride` faint splats when drawn.
    display: { opacityMin: DISPLAY_OPACITY_MIN, stride, points: n + fKept },
  };
  const stats = {
    ms, opacityKept: n0, sizeDropped: n0 - n, inGrid, faint: { inFile: f0, sizeDropped: f0 - fOk, kept: fKept, stride },
    occ: { auto: auto.value, used: thr, source: occThreshold == null ? 'auto' : 'manual', strayLevel: Number(auto.stray.toFixed(3)), typicalVoxel: Number(auto.typical.toFixed(2)),
      solidVoxels: solid, solidOpacityShare: Number((solidMass / (mass || 1)).toFixed(4)) },
    ground: g.stats,
  };
  return { meta, points, occ, ground: g.ground, stats };
}
