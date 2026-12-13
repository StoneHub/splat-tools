import { createTetBox, createTetSphere, validateTetMesh } from 'nedo-web-sim';
import type { TetCageData, TetSplatCloud } from './types';
import { invertMat3 } from './covarianceMath';

export type TetCageMode = 'conforming' | 'box' | 'sphere';

export interface TetCageOptions {
  mode?: TetCageMode;
  resolution?: number;
  paddingFraction?: number;
}

const KUHN_PERMS: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0]
];

export function finalizeTetCage(
  positions: Float32Array,
  tetrahedraIn: Uint32Array
): TetCageData {
  const tetCount = tetrahedraIn.length / 4;
  const tetrahedra = new Uint32Array(tetrahedraIn);
  const dmInv = new Float32Array(tetCount * 9);
  const restVolumes = new Float32Array(tetCount);
  const dm = new Float64Array(9);

  for (let t = 0; t < tetCount; t++) {
    const t4 = t * 4;
    const i0 = tetrahedra[t4];
    let i1 = tetrahedra[t4 + 1];
    let i2 = tetrahedra[t4 + 2];
    const i3 = tetrahedra[t4 + 3];

    const x0 = positions[i0 * 3], y0 = positions[i0 * 3 + 1], z0 = positions[i0 * 3 + 2];
    let x1 = positions[i1 * 3], y1 = positions[i1 * 3 + 1], z1 = positions[i1 * 3 + 2];
    let x2 = positions[i2 * 3], y2 = positions[i2 * 3 + 1], z2 = positions[i2 * 3 + 2];
    const x3 = positions[i3 * 3], y3 = positions[i3 * 3 + 1], z3 = positions[i3 * 3 + 2];

    const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
    const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
    const e3x = x3 - x0, e3y = y3 - y0, e3z = z3 - z0;

    let det =
      e1x * (e2y * e3z - e2z * e3y) -
      e2x * (e1y * e3z - e1z * e3y) +
      e3x * (e1y * e2z - e1z * e2y);

    if (det < 0) {
      const tmp = i1;
      i1 = i2;
      i2 = tmp;
      tetrahedra[t4 + 1] = i1;
      tetrahedra[t4 + 2] = i2;
      x1 = positions[i1 * 3]; y1 = positions[i1 * 3 + 1]; z1 = positions[i1 * 3 + 2];
      x2 = positions[i2 * 3]; y2 = positions[i2 * 3 + 1]; z2 = positions[i2 * 3 + 2];
    }

    dm[0] = x1 - x0; dm[1] = y1 - y0; dm[2] = z1 - z0;
    dm[3] = x2 - x0; dm[4] = y2 - y0; dm[5] = z2 - z0;
    dm[6] = x3 - x0; dm[7] = y3 - y0; dm[8] = z3 - z0;

    det = invertMat3(dm, dmInv, 0, t * 9);
    restVolumes[t] = det / 6;
  }

  return {
    positions,
    tetrahedra,
    vertexCount: positions.length / 3,
    tetCount,
    dmInv,
    restVolumes
  };
}

export function buildTetCageForCloud(
  cloud: TetSplatCloud,
  options: TetCageOptions = {}
): TetCageData {
  const mode = options.mode ?? 'conforming';
  const resolution = Math.max(2, Math.min(12, Math.round(options.resolution ?? 5)));
  const padFrac = options.paddingFraction ?? 0.08;

  const { min, max, center, size } = cloud.bounds;
  const maxExtent = Math.max(size[0], size[1], size[2], 1e-3);
  const pad = maxExtent * padFrac;

  if (mode === 'sphere') {
    const radius = 0.5 * Math.hypot(size[0], size[1], size[2]) * (1 + padFrac * 0.5);
    const sphere = createTetSphere({
      radius: Math.max(radius, 0.05),
      resolution,
      center: [center[0], center[1], center[2]]
    });
    return finalizeTetCage(sphere.positions, sphere.tetrahedra);
  }

  const sx = Math.max(size[0] + 2 * pad, maxExtent * 0.25);
  const sy = Math.max(size[1] + 2 * pad, maxExtent * 0.25);
  const sz = Math.max(size[2] + 2 * pad, maxExtent * 0.25);

  const nx = Math.max(2, Math.round((sx / Math.max(sx, sy, sz)) * resolution));
  const ny = Math.max(2, Math.round((sy / Math.max(sx, sy, sz)) * resolution));
  const nz = Math.max(2, Math.round((sz / Math.max(sx, sy, sz)) * resolution));

  if (mode === 'box') {
    const box = createTetBox({
      size: [sx, sy, sz],
      cells: [nx, ny, nz],
      center: [center[0], center[1], center[2]]
    });
    return finalizeTetCage(box.positions, box.tetrahedra);
  }

  const minX = min[0] - pad;
  const minY = min[1] - pad;
  const minZ = min[2] - pad;
  const dx = (max[0] + pad - minX) / nx;
  const dy = (max[1] + pad - minY) / ny;
  const dz = (max[2] + pad - minZ) / nz;

  const totalCells = nx * ny * nz;
  const occ = new Uint8Array(totalCells);
  const cellIdx = (ix: number, iy: number, iz: number) => (ix * ny + iy) * nz + iz;

  const pos = cloud.positions;
  const scales = cloud.scales;
  for (let i = 0; i < cloud.count; i++) {
    const p3 = i * 3;
    const r = Math.min(
      Math.max(scales[p3], scales[p3 + 1], scales[p3 + 2]) * 1.5,
      Math.min(dx, dy, dz) * 0.5
    );
    const ix0 = Math.max(0, Math.min(nx - 1, Math.floor((pos[p3] - r - minX) / dx)));
    const ix1 = Math.max(0, Math.min(nx - 1, Math.floor((pos[p3] + r - minX) / dx)));
    const iy0 = Math.max(0, Math.min(ny - 1, Math.floor((pos[p3 + 1] - r - minY) / dy)));
    const iy1 = Math.max(0, Math.min(ny - 1, Math.floor((pos[p3 + 1] + r - minY) / dy)));
    const iz0 = Math.max(0, Math.min(nz - 1, Math.floor((pos[p3 + 2] - r - minZ) / dz)));
    const iz1 = Math.max(0, Math.min(nz - 1, Math.floor((pos[p3 + 2] + r - minZ) / dz)));

    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let iz = iz0; iz <= iz1; iz++) {
          occ[cellIdx(ix, iy, iz)] = 1;
        }
      }
    }
  }

  ensureSingleConnectedComponent(occ, nx, ny, nz);

  let activeCount = 0;
  for (let c = 0; c < totalCells; c++) activeCount += occ[c];
  if (activeCount === 0) {
    occ.fill(1);
    activeCount = totalCells;
  }

  const vxCount = nx + 1;
  const vyCount = ny + 1;
  const vzCount = nz + 1;
  const vKey = (ix: number, iy: number, iz: number) => (ix * vyCount + iy) * vzCount + iz;
  const vertRemap = new Int32Array(vxCount * vyCount * vzCount).fill(-1);
  const vertCoords: number[] = [];

  const getOrAllocVertex = (ix: number, iy: number, iz: number): number => {
    const key = vKey(ix, iy, iz);
    let id = vertRemap[key];
    if (id === -1) {
      id = vertCoords.length / 3;
      vertRemap[key] = id;
      vertCoords.push(minX + ix * dx, minY + iy * dy, minZ + iz * dz);
    }
    return id;
  };

  const tets = new Uint32Array(activeCount * 6 * 4);
  let tCursor = 0;

  for (let ix = 0; ix < nx; ix++) {
    for (let iy = 0; iy < ny; iy++) {
      for (let iz = 0; iz < nz; iz++) {
        if (!occ[cellIdx(ix, iy, iz)]) continue;
        for (const perm of KUHN_PERMS) {
          const c = [ix, iy, iz];
          const v0 = getOrAllocVertex(c[0], c[1], c[2]);
          c[perm[0]]++;
          const v1 = getOrAllocVertex(c[0], c[1], c[2]);
          c[perm[1]]++;
          const v2 = getOrAllocVertex(c[0], c[1], c[2]);
          c[perm[2]]++;
          const v3 = getOrAllocVertex(c[0], c[1], c[2]);

          tets[tCursor++] = v0;
          tets[tCursor++] = v1;
          tets[tCursor++] = v2;
          tets[tCursor++] = v3;
        }
      }
    }
  }

  const positions = new Float32Array(vertCoords);
  const cage = finalizeTetCage(positions, tets);

  const report = validateTetMesh(cage.positions, cage.tetrahedra);
  if (!report.valid) {
    const fallback = createTetBox({
      size: [sx, sy, sz],
      cells: [nx, ny, nz],
      center: [center[0], center[1], center[2]]
    });
    return finalizeTetCage(fallback.positions, fallback.tetrahedra);
  }

  return cage;
}

function ensureSingleConnectedComponent(
  occ: Uint8Array,
  nx: number,
  ny: number,
  nz: number
): void {
  const total = nx * ny * nz;
  const idx = (x: number, y: number, z: number) => (x * ny + y) * nz + z;
  const coords = (id: number): [number, number, number] => {
    const z = id % nz;
    const rem = (id - z) / nz;
    const y = rem % ny;
    const x = (rem - y) / ny;
    return [x, y, z];
  };

  const label = new Int32Array(total).fill(-1);
  const components: number[][] = [];
  const queue = new Int32Array(total);
  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1]
  ];

  for (let i = 0; i < total; i++) {
    if (!occ[i] || label[i] !== -1) continue;
    const compId = components.length;
    const comp: number[] = [];
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    label[i] = compId;

    while (head < tail) {
      const cur = queue[head++];
      comp.push(cur);
      const [cx, cy, cz] = coords(cur);
      for (const [dx, dy, dz] of dirs) {
        const nx2 = cx + dx;
        const ny2 = cy + dy;
        const nz2 = cz + dz;
        if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny || nz2 < 0 || nz2 >= nz) continue;
        const nb = idx(nx2, ny2, nz2);
        if (occ[nb] && label[nb] === -1) {
          label[nb] = compId;
          queue[tail++] = nb;
        }
      }
    }
    components.push(comp);
  }

  if (components.length <= 1) return;

  components.sort((a, b) => b.length - a.length);
  const mainSet = components[0];

  for (let c = 1; c < components.length; c++) {
    const island = components[c];
    let bestDist = Infinity;
    let bestA: [number, number, number] = [0, 0, 0];
    let bestB: [number, number, number] = [0, 0, 0];

    for (const aId of island) {
      const a = coords(aId);
      for (const bId of mainSet) {
        const b = coords(bId);
        const d = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
        if (d < bestDist) {
          bestDist = d;
          bestA = a;
          bestB = b;
        }
      }
    }

    let [cx, cy, cz] = bestA;
    while (cx !== bestB[0]) {
      cx += Math.sign(bestB[0] - cx);
      const id = idx(cx, cy, cz);
      if (!occ[id]) {
        occ[id] = 1;
        mainSet.push(id);
      }
    }
    while (cy !== bestB[1]) {
      cy += Math.sign(bestB[1] - cy);
      const id = idx(cx, cy, cz);
      if (!occ[id]) {
        occ[id] = 1;
        mainSet.push(id);
      }
    }
    while (cz !== bestB[2]) {
      cz += Math.sign(bestB[2] - cz);
      const id = idx(cx, cy, cz);
      if (!occ[id]) {
        occ[id] = 1;
        mainSet.push(id);
      }
    }
    for (const id of island) mainSet.push(id);
  }
}
