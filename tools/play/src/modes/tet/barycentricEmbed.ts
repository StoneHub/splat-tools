import type { SplatTetBinding, TetCageData, TetSplatCloud } from './types';

export function projectToSimplex4(
  w0: number,
  w1: number,
  w2: number,
  w3: number
): [number, number, number, number] {
  const v = [w0, w1, w2, w3];
  const u = [w0, w1, w2, w3].sort((a, b) => b - a);
  let cssv = 0;
  let rho = 0;
  for (let i = 0; i < 4; i++) {
    cssv += u[i];
    const t = (cssv - 1) / (i + 1);
    if (u[i] - t > 0) rho = i;
  }
  let sum = 0;
  for (let i = 0; i <= rho; i++) sum += u[i];
  const theta = (sum - 1) / (rho + 1);
  const r0 = Math.max(0, v[0] - theta);
  const r1 = Math.max(0, v[1] - theta);
  const r2 = Math.max(0, v[2] - theta);
  const r3 = Math.max(0, v[3] - theta);
  const norm = r0 + r1 + r2 + r3;
  if (norm > 1e-12) {
    return [r0 / norm, r1 / norm, r2 / norm, r3 / norm];
  }
  return [0.25, 0.25, 0.25, 0.25];
}

export function computeBarycentric4(
  px: number,
  py: number,
  pz: number,
  cage: TetCageData,
  tetIndex: number
): [number, number, number, number] {
  const i0 = cage.tetrahedra[tetIndex * 4];
  const dx = px - cage.positions[i0 * 3];
  const dy = py - cage.positions[i0 * 3 + 1];
  const dz = pz - cage.positions[i0 * 3 + 2];

  const m = cage.dmInv;
  const o = tetIndex * 9;
  const w1 = m[o] * dx + m[o + 3] * dy + m[o + 6] * dz;
  const w2 = m[o + 1] * dx + m[o + 4] * dy + m[o + 7] * dz;
  const w3 = m[o + 2] * dx + m[o + 5] * dy + m[o + 8] * dz;
  const w0 = 1 - w1 - w2 - w3;
  return [w0, w1, w2, w3];
}

export function embedSplatsInTetCage(
  cloud: TetSplatCloud,
  cage: TetCageData
): SplatTetBinding {
  const N = cloud.count;
  const T = cage.tetCount;
  const tetIndices = new Uint32Array(N);
  const baryWeights = new Float32Array(N * 4);

  if (N === 0 || T === 0) {
    return { splatCount: N, tetIndices, baryWeights, outsideCount: 0, maxOutsideDistance: 0 };
  }

  const pos = cage.positions;
  const tets = cage.tetrahedra;

  const tetMin = new Float32Array(T * 3);
  const tetMax = new Float32Array(T * 3);
  let gMinX = Infinity, gMinY = Infinity, gMinZ = Infinity;
  let gMaxX = -Infinity, gMaxY = -Infinity, gMaxZ = -Infinity;

  for (let t = 0; t < T; t++) {
    const t4 = t * 4;
    const i0 = tets[t4] * 3;
    const i1 = tets[t4 + 1] * 3;
    const i2 = tets[t4 + 2] * 3;
    const i3 = tets[t4 + 3] * 3;

    const x0 = pos[i0], y0 = pos[i0 + 1], z0 = pos[i0 + 2];
    const x1 = pos[i1], y1 = pos[i1 + 1], z1 = pos[i1 + 2];
    const x2 = pos[i2], y2 = pos[i2 + 1], z2 = pos[i2 + 2];
    const x3 = pos[i3], y3 = pos[i3 + 1], z3 = pos[i3 + 2];

    const mnX = Math.min(x0, x1, x2, x3);
    const mnY = Math.min(y0, y1, y2, y3);
    const mnZ = Math.min(z0, z1, z2, z3);
    const mxX = Math.max(x0, x1, x2, x3);
    const mxY = Math.max(y0, y1, y2, y3);
    const mxZ = Math.max(z0, z1, z2, z3);

    const t3 = t * 3;
    tetMin[t3] = mnX; tetMin[t3 + 1] = mnY; tetMin[t3 + 2] = mnZ;
    tetMax[t3] = mxX; tetMax[t3 + 1] = mxY; tetMax[t3 + 2] = mxZ;

    if (mnX < gMinX) gMinX = mnX;
    if (mnY < gMinY) gMinY = mnY;
    if (mnZ < gMinZ) gMinZ = mnZ;
    if (mxX > gMaxX) gMaxX = mxX;
    if (mxY > gMaxY) gMaxY = mxY;
    if (mxZ > gMaxZ) gMaxZ = mxZ;
  }

  const spanX = Math.max(gMaxX - gMinX, 1e-4);
  const spanY = Math.max(gMaxY - gMinY, 1e-4);
  const spanZ = Math.max(gMaxZ - gMinZ, 1e-4);
  const maxSpan = Math.max(spanX, spanY, spanZ);
  const targetCells = Math.max(4, Math.min(20, Math.round(Math.cbrt(T * 1.5))));
  const gx = Math.max(2, Math.round((spanX / maxSpan) * targetCells));
  const gy = Math.max(2, Math.round((spanY / maxSpan) * targetCells));
  const gz = Math.max(2, Math.round((spanZ / maxSpan) * targetCells));
  const cellCount = gx * gy * gz;
  const invDx = gx / spanX;
  const invDy = gy / spanY;
  const invDz = gz / spanZ;
  const eps = maxSpan * 1e-4;

  const gridBuckets: number[][] = Array.from({ length: cellCount }, () => []);
  const gIdx = (x: number, y: number, z: number) => (x * gy + y) * gz + z;

  for (let t = 0; t < T; t++) {
    const t3 = t * 3;
    const x0 = Math.max(0, Math.min(gx - 1, Math.floor((tetMin[t3] - eps - gMinX) * invDx)));
    const x1 = Math.max(0, Math.min(gx - 1, Math.floor((tetMax[t3] + eps - gMinX) * invDx)));
    const y0 = Math.max(0, Math.min(gy - 1, Math.floor((tetMin[t3 + 1] - eps - gMinY) * invDy)));
    const y1 = Math.max(0, Math.min(gy - 1, Math.floor((tetMax[t3 + 1] + eps - gMinY) * invDy)));
    const z0 = Math.max(0, Math.min(gz - 1, Math.floor((tetMin[t3 + 2] - eps - gMinZ) * invDz)));
    const z1 = Math.max(0, Math.min(gz - 1, Math.floor((tetMax[t3 + 2] + eps - gMinZ) * invDz)));

    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let iz = z0; iz <= z1; iz++) {
          gridBuckets[gIdx(ix, iy, iz)].push(t);
        }
      }
    }
  }

  const sp = cloud.positions;
  let outsideCount = 0;
  let maxOutsideDistance = 0;
  const INSIDE_TOL = -1e-4;

  for (let i = 0; i < N; i++) {
    const p3 = i * 3;
    const px = sp[p3], py = sp[p3 + 1], pz = sp[p3 + 2];

    const ix = Math.max(0, Math.min(gx - 1, Math.floor((px - gMinX) * invDx)));
    const iy = Math.max(0, Math.min(gy - 1, Math.floor((py - gMinY) * invDy)));
    const iz = Math.max(0, Math.min(gz - 1, Math.floor((pz - gMinZ) * invDz)));
    const bucket = gridBuckets[gIdx(ix, iy, iz)];

    let foundTet = -1;
    let bestW: [number, number, number, number] = [0.25, 0.25, 0.25, 0.25];
    let bestMinW = -Infinity;

    for (let b = 0; b < bucket.length; b++) {
      const t = bucket[b];
      const t3 = t * 3;
      if (
        px < tetMin[t3] - eps || px > tetMax[t3] + eps ||
        py < tetMin[t3 + 1] - eps || py > tetMax[t3 + 1] + eps ||
        pz < tetMin[t3 + 2] - eps || pz > tetMax[t3 + 2] + eps
      ) {
        continue;
      }
      const w = computeBarycentric4(px, py, pz, cage, t);
      const minW = Math.min(w[0], w[1], w[2], w[3]);
      if (minW > bestMinW) {
        bestMinW = minW;
        bestW = w;
        foundTet = t;
      }
      if (minW >= 0) break;
    }

    if (foundTet !== -1 && bestMinW >= INSIDE_TOL) {
      const clamped =
        bestMinW < 0 ? projectToSimplex4(bestW[0], bestW[1], bestW[2], bestW[3]) : bestW;
      tetIndices[i] = foundTet;
      const w4 = i * 4;
      baryWeights[w4] = clamped[0];
      baryWeights[w4 + 1] = clamped[1];
      baryWeights[w4 + 2] = clamped[2];
      baryWeights[w4 + 3] = clamped[3];
      continue;
    }

    outsideCount++;
    let nearestTet = 0;
    let nearestDistSq = Infinity;
    let nearestW: [number, number, number, number] = [0.25, 0.25, 0.25, 0.25];

    for (let t = 0; t < T; t++) {
      const t3 = t * 3;
      const dxBox = px < tetMin[t3] ? tetMin[t3] - px : px > tetMax[t3] ? px - tetMax[t3] : 0;
      const dyBox = py < tetMin[t3 + 1] ? tetMin[t3 + 1] - py : py > tetMax[t3 + 1] ? py - tetMax[t3 + 1] : 0;
      const dzBox = pz < tetMin[t3 + 2] ? tetMin[t3 + 2] - pz : pz > tetMax[t3 + 2] ? pz - tetMax[t3 + 2] : 0;
      const boxDistSq = dxBox * dxBox + dyBox * dyBox + dzBox * dzBox;
      if (boxDistSq > nearestDistSq) continue;

      const rawW = computeBarycentric4(px, py, pz, cage, t);
      const projW = projectToSimplex4(rawW[0], rawW[1], rawW[2], rawW[3]);
      const t4 = t * 4;
      const i0 = tets[t4] * 3, i1 = tets[t4 + 1] * 3, i2 = tets[t4 + 2] * 3, i3 = tets[t4 + 3] * 3;
      const rx = projW[0] * pos[i0] + projW[1] * pos[i1] + projW[2] * pos[i2] + projW[3] * pos[i3];
      const ry = projW[0] * pos[i0 + 1] + projW[1] * pos[i1 + 1] + projW[2] * pos[i2 + 1] + projW[3] * pos[i3 + 1];
      const rz = projW[0] * pos[i0 + 2] + projW[1] * pos[i1 + 2] + projW[2] * pos[i2 + 2] + projW[3] * pos[i3 + 2];

      const dSq = (rx - px) * (rx - px) + (ry - py) * (ry - py) + (rz - pz) * (rz - pz);
      if (dSq < nearestDistSq) {
        nearestDistSq = dSq;
        nearestTet = t;
        nearestW = projW;
      }
    }

    const dist = Math.sqrt(nearestDistSq);
    if (dist > maxOutsideDistance) maxOutsideDistance = dist;

    tetIndices[i] = nearestTet;
    const w4 = i * 4;
    baryWeights[w4] = nearestW[0];
    baryWeights[w4 + 1] = nearestW[1];
    baryWeights[w4 + 2] = nearestW[2];
    baryWeights[w4 + 3] = nearestW[3];
  }

  return {
    splatCount: N,
    tetIndices,
    baryWeights,
    outsideCount,
    maxOutsideDistance
  };
}
