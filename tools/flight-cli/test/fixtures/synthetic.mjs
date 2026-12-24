// A tiny synthetic scene for tests, defined once and used two ways:
//   syntheticScene()   scene buffers built in memory (no .ply, no pack step) for path, check and preview tests
//   syntheticPoints()  coloured surface points in flight world, for writing a test .ply that `flight pack` must
//                      turn back into (roughly) the same scene
//
// Flight world, Y up. The scene is a 20 x 20 ground slab at y = 0 with three things on it:
//   BOX      a solid box, x 2..4, z -1..1, y 0..3            (fly into it -> collision)
//   DECK     a thin slab overhead, x -6..-2, z -6..6, y 3..3.25  (like a bridge deck; fly under it)
//   open sky everywhere else                                  (look up -> void)
import { sceneFromBuffers } from '../../src/scene/scene.mjs';

export const VOX = 0.25;
export const GROUND = { x: [-10, 10], z: [-10, 10], y: 0 };
export const BOX = { x: [2, 4], y: [0, 3], z: [-1, 1] };
export const DECK = { x: [-6, -2], y: [3, 3.25], z: [-6, 6] };
const SOLID = 5, THRESHOLD = 1.5;

export function syntheticMeta() {
  const lo = [-12, -2, -12], dims = [96, 40, 96];   // x -12..12, y -2..8, z -12..12
  return {
    version: 1, name: 'synthetic', source: null, splats: 0, kept: 0,
    transform: { flip: [-1, -1, 1] },
    bounds: [[-10, 10], [0, 3.25], [-10, 10]],
    scale: 20, unitsPerMeter: null,
    grid: { lo, vox: VOX, dims },
    occThreshold: THRESHOLD,
    ground: { lo: [lo[0], lo[2]], cell: VOX, dims: [dims[0], dims[2]] },
    landmarks: [{ name: 'box', p: [3, 1.5, 0], note: 'solid box' }, { name: 'deck', p: [-4, 3, 0], note: 'overhead slab' }],
    files: { points: 'points.bin', occ: 'occ.bin', ground: 'ground.bin' },
  };
}

export function syntheticScene() {
  const meta = syntheticMeta(), { lo, vox, dims } = meta.grid, [nx, ny, nz] = dims;
  const occ = new Float32Array(nx * ny * nz);
  const fill = (xr, yr, zr) => {
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = lo[0] + (i + 0.5) * vox, y = lo[1] + (j + 0.5) * vox, z = lo[2] + (k + 0.5) * vox;
      if (x > xr[0] && x < xr[1] && y > yr[0] && y < yr[1] && z > zr[0] && z < zr[1]) occ[(k * ny + j) * nx + i] = SOLID;
    }
  };
  fill(GROUND.x, [GROUND.y - VOX, GROUND.y], GROUND.z);   // one voxel layer whose top is y = 0
  fill(BOX.x, BOX.y, BOX.z);
  fill(DECK.x, DECK.y, DECK.z);
  const ground = new Float32Array(nx * nz).fill(NaN);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const x = lo[0] + (i + 0.5) * vox, z = lo[2] + (k + 0.5) * vox;
    if (x > GROUND.x[0] && x < GROUND.x[1] && z > GROUND.z[0] && z < GROUND.z[1]) ground[k * nx + i] = GROUND.y;
  }
  const pts = syntheticPoints(), points = new Uint8Array(pts.length * 16), view = new DataView(points.buffer);
  pts.forEach((q, n) => {
    view.setFloat32(n * 16, q.p[0], true); view.setFloat32(n * 16 + 4, q.p[1], true); view.setFloat32(n * 16 + 8, q.p[2], true);
    points[n * 16 + 12] = q.rgb[0]; points[n * 16 + 13] = q.rgb[1]; points[n * 16 + 14] = q.rgb[2]; points[n * 16 + 15] = 255;
  });
  meta.kept = meta.splats = pts.length;
  return sceneFromBuffers(meta, { occ, ground, points });
}

/** Surface points as [{ p: [x, y, z], rgb: [r, g, b] }], about 8 cm apart, in flight world. */
export function syntheticPoints(spacing = 0.08) {
  const out = [];
  const rect = (u0, u1, v0, v1, place, rgb) => {
    for (let u = u0 + spacing / 2; u < u1; u += spacing) for (let v = v0 + spacing / 2; v < v1; v += spacing) out.push({ p: place(u, v), rgb: rgb(u, v) });
  };
  const checker = (a, b) => (u, v) => ((Math.floor(u) + Math.floor(v)) & 1 ? a : b);
  rect(GROUND.x[0], GROUND.x[1], GROUND.z[0], GROUND.z[1], (x, z) => [x, GROUND.y - 0.02, z], checker([70, 110, 60], [95, 140, 80]));
  const box = (b, rgb, both) => {
    rect(b.x[0], b.x[1], b.z[0], b.z[1], (x, z) => [x, b.y[1] - 0.02, z], () => rgb);
    if (both) rect(b.x[0], b.x[1], b.z[0], b.z[1], (x, z) => [x, b.y[0] + 0.02, z], () => rgb.map(c => c * 0.6));
    for (const z of [b.z[0] + 0.02, b.z[1] - 0.02]) rect(b.x[0], b.x[1], b.y[0], b.y[1], (x, y) => [x, y, z], () => rgb.map(c => c * 0.85));
    for (const x of [b.x[0] + 0.02, b.x[1] - 0.02]) rect(b.z[0], b.z[1], b.y[0], b.y[1], (zz, y) => [x, y, zz], () => rgb.map(c => c * 0.7));
  };
  box(BOX, [200, 90, 60], false);
  box(DECK, [150, 150, 160], true);
  return out.map(q => ({ p: q.p, rgb: q.rgb.map(Math.round) }));
}
