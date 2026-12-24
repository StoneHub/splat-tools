// Scene queries over a packed splat: occupancy, ground height, clearance and ray casts.
// Pure ES module with no Node imports, so the browser editor can use it too. See docs/contracts.md.
//
//   const scene = sceneFromBuffers(meta, { occ, ground, points });
//   scene.solidAt(x, y, z)           true when the voxel holding the point is solid
//   scene.groundAt(x, z)             ground height (flight world Y) under a point
//   scene.clearance([x, y, z])       distance to the nearest solid voxel
//   scene.raycast(p, dir, maxDist)   distance to the first solid voxel, or Infinity for void
//
// All coordinates are flight world: Y up, the same frame the viewer renders in.

const INF = 1e20;

/**
 * @param {object} meta       parsed scene.json
 * @param {object} buffers    { occ: Float32Array, ground: Float32Array, points?: Uint8Array }
 */
export function sceneFromBuffers(meta, { occ, ground, points = null }) {
  const { lo, vox, dims } = meta.grid;
  const [nx, ny, nz] = dims;
  const thr = meta.occThreshold;
  const hi = lo.map((l, k) => l + dims[k] * vox);
  const g = meta.ground;

  const index = (x, y, z) => {
    const i = Math.floor((x - lo[0]) / vox), j = Math.floor((y - lo[1]) / vox), k = Math.floor((z - lo[2]) / vox);
    return i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz ? -1 : (k * ny + j) * nx + i;
  };
  const inGrid = (x, y, z) => index(x, y, z) >= 0;
  const occAt = (x, y, z) => { const n = index(x, y, z); return n < 0 ? -1 : occ[n]; };
  const solidAt = (x, y, z) => { const n = index(x, y, z); return n >= 0 && occ[n] >= thr; };

  // ---- ground ----
  const fallbackGround = meta.bounds[1][0];
  const groundCell = (ix, iz) => (ix < 0 || iz < 0 || ix >= g.dims[0] || iz >= g.dims[1]) ? NaN : ground[iz * g.dims[0] + ix];
  /** Ground height under (x, z). Bilinear inside the map, nearest valid cell at holes and edges. */
  function groundAt(x, z) {
    const fx = (x - g.lo[0]) / g.cell - 0.5, fz = (z - g.lo[1]) / g.cell - 0.5;
    const ix = Math.floor(fx), iz = Math.floor(fz), tx = fx - ix, tz = fz - iz;
    const a = groundCell(ix, iz), b = groundCell(ix + 1, iz), c = groundCell(ix, iz + 1), d = groundCell(ix + 1, iz + 1);
    if (!Number.isNaN(a) && !Number.isNaN(b) && !Number.isNaN(c) && !Number.isNaN(d)) {
      return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
    }
    const cx = Math.max(0, Math.min(g.dims[0] - 1, Math.round(fx))), cz = Math.max(0, Math.min(g.dims[1] - 1, Math.round(fz)));
    for (let r = 0; r <= Math.max(g.dims[0], g.dims[1]); r++) {
      let best = NaN, bd = Infinity;
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const v = groundCell(cx + dx, cz + dz);
        if (!Number.isNaN(v)) { const dd = dx * dx + dz * dz; if (dd < bd) { bd = dd; best = v; } }
      }
      if (!Number.isNaN(best)) return best;
    }
    return fallbackGround;
  }

  // ---- distance field (built on first use) ----
  let dist = null;
  function distanceField() {
    if (dist) return dist;
    const n = nx * ny * nz, f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = occ[i] >= thr ? 0 : INF;
    const m = Math.max(nx, ny, nz), col = new Float64Array(m), out = new Float64Array(m), v = new Int32Array(m), zz = new Float64Array(m + 1);
    const pass = (len, stride, starts) => {       // exact squared distance transform along one axis (Felzenszwalb)
      for (const s of starts()) {
        for (let q = 0; q < len; q++) col[q] = f[s + q * stride];
        let k = 0; v[0] = 0; zz[0] = -INF; zz[1] = INF;
        for (let q = 1; q < len; q++) {
          let sx;
          for (;;) {
            const p = v[k]; sx = ((col[q] + q * q) - (col[p] + p * p)) / (2 * q - 2 * p);
            if (sx <= zz[k] && k > 0) k--; else break;
          }
          k++; v[k] = q; zz[k] = sx; zz[k + 1] = INF;
        }
        k = 0;
        for (let q = 0; q < len; q++) { while (zz[k + 1] < q) k++; const p = v[k]; out[q] = (q - p) * (q - p) + col[p]; }
        for (let q = 0; q < len; q++) f[s + q * stride] = out[q];
      }
    };
    pass(nx, 1, function* () { for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) yield (k * ny + j) * nx; });
    pass(ny, nx, function* () { for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) yield k * ny * nx + i; });
    pass(nz, nx * ny, function* () { for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) yield j * nx + i; });
    for (let i = 0; i < n; i++) f[i] = Math.sqrt(f[i]) * vox;   // distance between voxel centres, in scene units
    dist = f;
    return dist;
  }

  /**
   * Distance from p to the nearest solid voxel (0 inside one). Trilinear over voxel centres.
   * Outside the grid the point is clamped to it, so the result stays finite.
   */
  function clearance(p) {
    if (solidAt(p[0], p[1], p[2])) return 0;
    const d = distanceField();
    const fx = Math.max(0, Math.min(nx - 1, (p[0] - lo[0]) / vox - 0.5));
    const fy = Math.max(0, Math.min(ny - 1, (p[1] - lo[1]) / vox - 0.5));
    const fz = Math.max(0, Math.min(nz - 1, (p[2] - lo[2]) / vox - 0.5));
    const i = Math.min(nx - 2, Math.floor(fx)), j = Math.min(ny - 2, Math.floor(fy)), k = Math.min(nz - 2, Math.floor(fz));
    const tx = fx - i, ty = fy - j, tz = fz - k;
    const at = (a, b, c) => d[((k + c) * ny + (j + b)) * nx + (i + a)];
    const x00 = at(0, 0, 0) * (1 - tx) + at(1, 0, 0) * tx, x10 = at(0, 1, 0) * (1 - tx) + at(1, 1, 0) * tx;
    const x01 = at(0, 0, 1) * (1 - tx) + at(1, 0, 1) * tx, x11 = at(0, 1, 1) * (1 - tx) + at(1, 1, 1) * tx;
    return (x00 * (1 - ty) + x10 * ty) * (1 - tz) + (x01 * (1 - ty) + x11 * ty) * tz;
  }

  /**
   * March from p along dir. Returns the distance to the first solid voxel, or Infinity when the ray
   * leaves the grid or reaches maxDist without hitting anything (void). A start outside the grid is
   * moved to where the ray enters it.
   */
  function raycast(p, dir, maxDist = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]), step = vox * 0.5) {
    const l = Math.hypot(dir[0], dir[1], dir[2]) || 1, d = [dir[0] / l, dir[1] / l, dir[2] / l];
    let s = 0;
    if (!inGrid(p[0], p[1], p[2])) {
      let t0 = 0, t1 = maxDist;
      for (let k = 0; k < 3; k++) {
        if (Math.abs(d[k]) < 1e-12) { if (p[k] < lo[k] || p[k] >= hi[k]) return Infinity; continue; }
        let a = (lo[k] - p[k]) / d[k], b = (hi[k] - p[k]) / d[k]; if (a > b) [a, b] = [b, a];
        t0 = Math.max(t0, a); t1 = Math.min(t1, b);
      }
      if (t0 > t1) return Infinity;
      s = t0 + 1e-6;
    }
    for (; s <= maxDist; s += step) {
      const n = index(p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s);
      if (n < 0) return Infinity;
      if (occ[n] >= thr) return s;
    }
    return Infinity;
  }

  /** Y of the underside of the first solid voxel above the point, or Infinity when the sky is open. */
  function ceilingAbove(x, y, z) {
    for (let yy = y; yy < hi[1]; yy += vox) if (solidAt(x, yy, z)) return lo[1] + Math.floor((yy - lo[1]) / vox) * vox;
    return Infinity;
  }
  /** Y of the top of the first solid voxel below the point, or -Infinity when there is none. */
  function floorBelow(x, y, z) {
    for (let yy = y; yy >= lo[1]; yy -= vox) if (solidAt(x, yy, z)) return lo[1] + (Math.floor((yy - lo[1]) / vox) + 1) * vox;
    return -Infinity;
  }

  return {
    meta, occ, ground, points, lo, hi, vox, dims, scale: meta.scale,
    inGrid, occAt, solidAt, groundAt, clearance, raycast, ceilingAbove, floorBelow, distanceField,
  };
}
