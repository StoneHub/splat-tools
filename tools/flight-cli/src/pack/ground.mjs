// Ground height map from the occupancy grid. Pure (no Node imports).
//
// "Ground" is the lowest surface a camera could fly above: the lowest solid surface in a column whose air above
// is connected to the open sky. That one sentence covers the two hard cases:
//
//   an overhead structure (a bridge deck over a river)   the river bed has air above it that runs out sideways
//       from under the deck to open sky, so the bed is the ground and the deck is not
//   stray splats below the real ground                   the space above them is sealed under the ground surface,
//       it never reaches the sky, so they are skipped and the surface above them is the ground
//
// Where the lowest surface in a column hangs over open air that runs out to lower ground (a deck with no captured
// river bed under it, a tree canopy), the column has no ground data: NaN, then filled from its surroundings if
// the gap is small. Large areas without data stay NaN; scene.groundAt() falls back to the nearest valid cell.
//
// Ground is also terrain to follow, not every solid top: a pier, an arch rib or a trunk stands on the ground and
// carries its load's height. Whatever is narrower than the gap fill covers and stands a headroom above the
// ground around it is taken out and bridged (passes 3 and 4 below).

const DIRS = Array.from({ length: 16 }, (_, i) => [Math.cos(i * Math.PI / 8), Math.sin(i * Math.PI / 8)]);

/**
 * @param {{ occ: Float32Array, ysum?: Float32Array, dims: number[], lo: number[], vox: number, thr: number, scale: number }} o
 *        ysum: per voxel sum of opacity * centre y of the splats counted in occ, to place the ground inside its voxel (optional)
 * @returns {{ ground: Float32Array, stats: object }}  ground is indexed iz * nx + ix
 */
export function buildGround({ occ, ysum = null, dims, lo, vox, thr, scale }) {
  const [nx, ny, nz] = dims, ncol = nx * nz;
  const L = Math.max(2, Math.round(0.03 * scale / vox));     // headroom: the free gap that separates two surfaces, in voxels
  const R = Math.max(4, Math.round(0.2 * scale / vox));      // how far sideways to look for open sky or lower ground, in cells
  const F = Math.max(1, Math.round(0.04 * scale / vox));     // gaps up to 2F cells wide are filled

  // Solid voxels with at least two solid neighbours. Lone specks do not define or hide ground.
  const S = new Uint8Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0, id = (k * ny + j) * nx; i < nx; i++, id++) {
    if (!(occ[id] >= thr)) continue;
    let nb = 0;
    for (let dk = -1; dk <= 1 && nb < 2; dk++) { const c = k + dk; if (c < 0 || c >= nz) continue;
      for (let dj = -1; dj <= 1 && nb < 2; dj++) { const b = j + dj; if (b < 0 || b >= ny) continue;
        for (let di = -1; di <= 1; di++) { const a = i + di; if (a < 0 || a >= nx || (!di && !dj && !dk)) continue;
          if (occ[(c * ny + b) * nx + a] >= thr && ++nb >= 2) break; } } }
    if (nb >= 2) S[id] = 1;
  }

  // Surfaces per column, lowest first: runs of solid voxels, merged across gaps smaller than the headroom.
  const MAXC = 6, top = new Int16Array(ncol * MAXC).fill(-1), bot = new Int16Array(ncol * MAXC).fill(-1), nc = new Uint8Array(ncol), topSolid = new Int16Array(ncol).fill(-1);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const col = k * nx + i, base = k * ny * nx + i;
    let c = 0, last = -1e9;
    for (let j = 0; j < ny; j++) {
      if (!S[base + j * nx]) continue;
      if (c === 0 || (j - last - 1 >= L && c < MAXC)) { bot[col * MAXC + c] = j; c++; }   // past MAXC surfaces the top ones merge
      top[col * MAXC + c - 1] = j; last = j;
    }
    nc[col] = c; if (c) topSolid[col] = last;
  }

  const bandFree = (i, k, j0, j1) => { for (let id = (k * ny + j0) * nx + i, end = (k * ny + j1) * nx + i; id <= end; id += nx) if (S[id]) return false; return true; };
  /**
   * Walk straight out from a column in 16 directions, staying inside the height band j0..j1 while it is free air.
   * Returns how many directions reach a column for which reached(col) is true. Squeezing diagonally between two
   * blocked cells is not allowed, so a one-voxel wall holds.
   */
  const walk = (i0, k0, j0, j1, reached, need) => {
    let hits = 0;
    for (const [dx, dz] of DIRS) {
      let pi = i0, pk = k0;
      for (let r = 1; r <= R; r++) {
        const i = Math.round(i0 + dx * r), k = Math.round(k0 + dz * r);
        if (i === pi && k === pk) continue;
        if (i < 0 || k < 0 || i >= nx || k >= nz) break;
        const col = k * nx + i;
        if (!bandFree(i, k, j0, j1)) break;
        if (i !== pi && k !== pk && !bandFree(i, pk, j0, j1) && !bandFree(pi, k, j0, j1)) break;
        if (reached(col)) { hits++; break; }
        pi = i; pk = k;
      }
      if (hits >= need) return hits;
    }
    return hits;
  };

  // Pass 1: per column, the lowest surface whose air above reaches open sky.
  const gTop = new Int16Array(ncol).fill(-1), gBot = new Int16Array(ncol).fill(-1), lowest = new Uint8Array(ncol);
  let withData = 0, multi = 0, skippedBelow = 0;
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const col = k * nx + i, c = nc[col];
    if (!c) continue;
    withData++; if (c > 1) multi++;
    for (let q = 0; q < c; q++) {
      const t = top[col * MAXC + q];
      const j0 = t + 1, j1 = Math.min(ny - 1, t + L);
      const open = q === c - 1 || walk(i, k, j0, j1, n => topSolid[n] >= 0 && topSolid[n] < j0, 1) >= 1;
      if (open) { gTop[col] = t; gBot[col] = bot[col * MAXC + q]; lowest[col] = q === 0 ? 1 : 0; if (q > 0) skippedBelow++; break; }
    }
  }

  // Pass 2: a lowest surface with open air under it that runs out to lower ground is overhead structure, not ground.
  const overhead = new Uint8Array(ncol);
  let overheadCount = 0;
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const col = k * nx + i;
    if (gTop[col] < 0 || !lowest[col]) continue;
    const j1 = gBot[col] - 1, j0 = j1 - L + 1;
    if (j0 < 0) continue;
    if (walk(i, k, j0, j1, n => gTop[n] >= 0 && gTop[n] < j0, 2) >= 2) { overhead[col] = 1; overheadCount++; }
  }

  // Pass 3: hanging masses. A tree crown, an arch or a deck has a sloping, lumpy underside, so the level band of
  // pass 2 runs into lower parts of the same mass and only its rim is set aside. Here the walk starts under the
  // surface and ducks under whatever solid it meets, so its ceiling only ever drops. A direction counts when the walk
  // comes out into free air at that ceiling over a column's open ground (pass 1 and 2) further down. Stray solids
  // sealed under the ground do not count, so the ground above them does not hang.
  // Terrain does not pass: its shell runs down to meet the lower ground, so ducking under it leads underground.
  // What spans is not ground: lower ground out both ways, two counted directions opposite each other give or take
  // one of the sixteen. A ledge or a bank whose face was not captured has lower ground on one side only and stays
  // (pass 2 has already taken the few cells at its very edge). For a hanging surface
  // the one under it in the same column is tried next (pass 1 may have skipped it as sealed in when it was only
  // boxed in by piers), and with none left the column has no ground data.
  const run = new Int8Array(ncol).fill(-1);                 // which surface of the column is taken as ground
  for (let col = 0; col < ncol; col++) if (gTop[col] >= 0 && !overhead[col]) { let q = 0; while (top[col * MAXC + q] !== gTop[col]) q++; run[col] = q; }
  const hangs = (i, k, m0) => {
    let mask = 0;
    for (let d = 0; d < 16; d++) {
      const dx = DIRS[d][0], dz = DIRS[d][1];
      let pi = i, pk = k, m = m0;
      for (let r = 1; r <= R && m > L; r++) {
        const a = Math.round(i + dx * r), b = Math.round(k + dz * r);
        if (a === pi && b === pk) continue;
        if (a < 0 || b < 0 || a >= nx || b >= nz) break;
        pi = a; pk = b;
        const n = b * nx + a;
        if (!nc[n]) continue;
        if (!bandFree(a, b, m - L, m - 1)) { for (let q = 0; q < nc[n]; q++) if (top[n * MAXC + q] >= m - L && bot[n * MAXC + q] < m) { m = bot[n * MAXC + q]; break; } continue; }
        const g = gTop[n];                                   // free air at the ceiling: over open ground further down?
        if (g >= 0 && !overhead[n] && g <= m - 1 - L && bandFree(a, b, g + 1, m - L - 1)) { mask |= 1 << d; break; }
      }
    }
    if (!mask) return false;
    for (let d = 0; d < 16; d++) if (mask & (1 << d)) for (let e = 7; e <= 9; e++) if (mask & (1 << ((d + e) & 15))) return true;
    return false;
  };
  let hangingCount = 0, lowered = 0;
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const col = k * nx + i, q0 = run[col];
    if (q0 < 0) continue;
    while (run[col] >= 0 && bot[col * MAXC + run[col]] > L && hangs(i, k, bot[col * MAXC + run[col]])) run[col]--;
    if (run[col] !== q0) { hangingCount++; if (run[col] >= 0) lowered++; }
  }

  // Pass 4: nothing narrow standing a headroom above its surroundings. A pier, an arch rib, a trunk or a wheel leg
  // is solid from the ground up to what it carries, so its column passes every test above with the carried height:
  // a spike for whoever follows the ground. The surface is opened with a square of 2F + 1 cells (lowest value in
  // the window, then the highest of those): whatever is narrower than the window drops to the level around it,
  // slopes, terraces and cliff edges keep their height. A cell more than a headroom above its opened height is not
  // terrain: a surface under it at the opened level is taken, or nothing, and the gap fill bridges it.
  const tops = new Int16Array(ncol).fill(-1);
  for (let col = 0; col < ncol; col++) if (run[col] >= 0) tops[col] = top[col * MAXC + run[col]];
  const opened = boxFilter(boxFilter(tops, nx, nz, F, Math.min), nx, nz, F, Math.max);
  let narrow = 0;
  for (let col = 0; col < ncol; col++) {
    if (run[col] < 0 || tops[col] - opened[col] <= L) continue;
    narrow++;
    let q = run[col] - 1;
    while (q >= 0 && top[col * MAXC + q] - opened[col] > L) q--;
    run[col] = q >= 0 && opened[col] - top[col * MAXC + q] <= L ? q : -1;
  }
  for (let col = 0; col < ncol; col++) { const q = run[col]; if (q < 0) { if (gTop[col] >= 0) overhead[col] = 1; } else { gTop[col] = top[col * MAXC + q]; gBot[col] = bot[col * MAXC + q]; } }

  const ground = new Float32Array(ncol).fill(NaN);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const col = k * nx + i, t = gTop[col];
    if (t < 0 || overhead[col]) continue;
    const id = (k * ny + t) * nx + i;
    // the opacity-weighted centre height of the splats that reach the surface voxel, kept inside that voxel
    // (their centres may lie in a voxel below); the voxel top without ysum
    const yTop = lo[1] + (t + 1) * vox;
    ground[col] = ysum && occ[id] > 0 ? Math.min(yTop, Math.max(yTop - vox, ysum[id] / occ[id])) : yTop;
  }

  // Despeckle: a cell far from the median of a well-populated 3x3 neighbourhood takes the median.
  const src = ground.slice(), nb = new Float32Array(9);
  let despeckled = 0;
  for (let k = 1; k < nz - 1; k++) for (let i = 1; i < nx - 1; i++) {
    const col = k * nx + i;
    if (Number.isNaN(src[col])) continue;
    let m = 0;
    for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) { const v = src[col + dk * nx + di]; if (!Number.isNaN(v)) nb[m++] = v; }
    if (m < 6) continue;
    const med = nb.subarray(0, m).sort()[m >> 1];
    if (Math.abs(src[col] - med) > 2 * vox) { ground[col] = med; despeckled++; }
  }

  // Fill gaps up to 2F cells wide (a morphological closing of the valid area), working inwards from their edges.
  const valid = new Uint8Array(ncol);
  let measured = 0;
  for (let c = 0; c < ncol; c++) if (!Number.isNaN(ground[c])) { valid[c] = 1; measured++; }
  const closed = erode(dilate(valid, nx, nz, F), nx, nz, F);
  let filled = 0;
  for (let pass = 0; pass < 4 * F + 4; pass++) {
    const set = [];
    for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
      const col = k * nx + i;
      if (!closed[col] || !Number.isNaN(ground[col])) continue;
      let s = 0, m = 0;
      for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
        const a = i + di, b = k + dk; if (a < 0 || b < 0 || a >= nx || b >= nz) continue;
        const v = ground[b * nx + a]; if (!Number.isNaN(v)) { s += v; m++; }
      }
      if (m >= 2) set.push(col, s / m);
    }
    if (!set.length) break;
    for (let q = 0; q < set.length; q += 2) ground[set[q]] = set[q + 1];
    filled += set.length / 2;
  }

  return { ground, stats: { headroomVoxels: L, searchCells: R, fillCells: F, columns: ncol, columnsWithData: withData, multiSurface: multi,
    belowGroundSkipped: skippedBelow, overhead: overheadCount, hanging: hangingCount, hangingLowered: lowered, narrow, despeckled, measured, filled } };
}

// Lowest or highest valid value (>= 0) in the square of 2r + 1 cells around each cell; -1 where the square has none.
function boxFilter(src, nx, nz, r, pick) {
  const tmp = new Int16Array(src.length).fill(-1), out = new Int16Array(src.length).fill(-1);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    let v = -1;
    for (let a = Math.max(0, i - r), e = Math.min(nx - 1, i + r); a <= e; a++) { const s = src[k * nx + a]; if (s >= 0) v = v < 0 ? s : pick(v, s); }
    tmp[k * nx + i] = v;
  }
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    let v = -1;
    for (let b = Math.max(0, k - r), e = Math.min(nz - 1, k + r); b <= e; b++) { const s = tmp[b * nx + i]; if (s >= 0) v = v < 0 ? s : pick(v, s); }
    out[k * nx + i] = v;
  }
  return out;
}

// Square (Chebyshev) dilation and erosion of a 0/1 mask by r cells. Outside the map counts as empty.
function dilate(mask, nx, nz, r) {
  const tmp = new Uint8Array(mask.length), out = new Uint8Array(mask.length);
  for (let k = 0; k < nz; k++) { let run = -1e9; for (let i = 0; i < nx; i++) { if (mask[k * nx + i]) run = i; if (i - run <= r) tmp[k * nx + i] = 1; } run = 1e9; for (let i = nx - 1; i >= 0; i--) { if (mask[k * nx + i]) run = i; if (run - i <= r) tmp[k * nx + i] = 1; } }
  for (let i = 0; i < nx; i++) { let run = -1e9; for (let k = 0; k < nz; k++) { if (tmp[k * nx + i]) run = k; if (k - run <= r) out[k * nx + i] = 1; } run = 1e9; for (let k = nz - 1; k >= 0; k--) { if (tmp[k * nx + i]) run = k; if (run - k <= r) out[k * nx + i] = 1; } }
  return out;
}
function erode(mask, nx, nz, r) {
  const inv = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) inv[i] = mask[i] ? 0 : 1;
  const d = dilate(inv, nx, nz, r), out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = d[i] ? 0 : 1;
  return out;
}
