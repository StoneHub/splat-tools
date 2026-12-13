import type { ClothVec3 } from './types';

export interface TearState {
  restPositions: Float32Array;
  currentPositions: Float32Array;
  currentVelocities: Float32Array;
  triangles: Uint32Array;
  uvs: Float32Array;
  pinnedVertices: number[];
}

export interface TearResult {
  didTear: boolean;
  duplicatedVertices: number;
  state: TearState;
}

function distancePointToSegmentSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number
): { distSq: number; t: number } {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;
  const abLenSq = abx * abx + aby * aby + abz * abz;
  let t = 0;
  if (abLenSq > 1e-12) {
    t = Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / abLenSq));
  }
  const cx = ax + t * abx;
  const cy = ay + t * aby;
  const cz = az + t * abz;
  const dx = px - cx;
  const dy = py - cy;
  const dz = pz - cz;
  return { distSq: dx * dx + dy * dy + dz * dz, t };
}

/**
 * Topology-preserving cloth tear along 3D segment `(cutA -> cutB)` with cut plane normal `planeNormal`.
 * Triangle indices `0..triangleCount-1` are never renumbered so all splat bindings stay 100% valid.
 */
export function applyClothTearStroke(
  input: TearState,
  cutA: ClothVec3,
  cutB: ClothVec3,
  planeNormal: ClothVec3,
  bladeRadius: number
): TearResult {
  const vCount = Math.floor(input.currentPositions.length / 3);
  const triCount = Math.floor(input.triangles.length / 3);
  const r2 = bladeRadius * bladeRadius;

  let pnx = planeNormal[0];
  let pny = planeNormal[1];
  let pnz = planeNormal[2];
  const pnLen = Math.hypot(pnx, pny, pnz);
  if (pnLen < 1e-8) {
    return { didTear: false, duplicatedVertices: 0, state: input };
  }
  pnx /= pnLen;
  pny /= pnLen;
  pnz /= pnLen;

  const nearVerts: number[] = [];
  const nearSet = new Set<number>();
  for (let v = 0; v < vCount; v++) {
    const o = v * 3;
    const { distSq } = distancePointToSegmentSq(
      input.currentPositions[o],
      input.currentPositions[o + 1],
      input.currentPositions[o + 2],
      cutA[0],
      cutA[1],
      cutA[2],
      cutB[0],
      cutB[1],
      cutB[2]
    );
    if (distSq <= r2) {
      nearVerts.push(v);
      nearSet.add(v);
    }
  }

  if (nearVerts.length === 0) {
    return { didTear: false, duplicatedVertices: 0, state: input };
  }

  const incident = new Map<number, number[]>();
  for (let t = 0; t < triCount; t++) {
    const a = input.triangles[t * 3];
    const b = input.triangles[t * 3 + 1];
    const c = input.triangles[t * 3 + 2];
    if (nearSet.has(a)) {
      let arr = incident.get(a);
      if (!arr) {
        arr = [];
        incident.set(a, arr);
      }
      arr.push(t);
    }
    if (nearSet.has(b)) {
      let arr = incident.get(b);
      if (!arr) {
        arr = [];
        incident.set(b, arr);
      }
      arr.push(t);
    }
    if (nearSet.has(c)) {
      let arr = incident.get(c);
      if (!arr) {
        arr = [];
        incident.set(c, arr);
      }
      arr.push(t);
    }
  }

  const triSide = new Int8Array(triCount);
  for (let t = 0; t < triCount; t++) {
    const i0 = input.triangles[t * 3] * 3;
    const i1 = input.triangles[t * 3 + 1] * 3;
    const i2 = input.triangles[t * 3 + 2] * 3;
    const cx = (input.currentPositions[i0] + input.currentPositions[i1] + input.currentPositions[i2]) / 3;
    const cy =
      (input.currentPositions[i0 + 1] + input.currentPositions[i1 + 1] + input.currentPositions[i2 + 1]) / 3;
    const cz =
      (input.currentPositions[i0 + 2] + input.currentPositions[i1 + 2] + input.currentPositions[i2 + 2]) / 3;
    const signed = (cx - cutA[0]) * pnx + (cy - cutA[1]) * pny + (cz - cutA[2]) * pnz;
    triSide[t] = signed >= 0 ? 1 : -1;
  }

  const splitList: { oldVertex: number; posTris: number[] }[] = [];
  for (const v of nearVerts) {
    const tris = incident.get(v);
    if (!tris || tris.length < 2) continue;
    const posTris: number[] = [];
    let negCount = 0;
    for (const t of tris) {
      if (triSide[t] > 0) posTris.push(t);
      else negCount++;
    }
    if (posTris.length > 0 && negCount > 0) {
      splitList.push({ oldVertex: v, posTris });
    }
  }

  if (splitList.length === 0) {
    return { didTear: false, duplicatedVertices: 0, state: input };
  }

  const newVCount = vCount + splitList.length;
  const restPositions = new Float32Array(newVCount * 3);
  const currentPositions = new Float32Array(newVCount * 3);
  const currentVelocities = new Float32Array(newVCount * 3);
  const uvs = new Float32Array(newVCount * 2);
  const triangles = new Uint32Array(input.triangles);

  restPositions.set(input.restPositions);
  currentPositions.set(input.currentPositions);
  currentVelocities.set(input.currentVelocities);
  uvs.set(input.uvs);

  const pinnedSet = new Set<number>(input.pinnedVertices);
  const pinnedVertices = [...input.pinnedVertices];

  const epsSep = 0.0028;

  for (let s = 0; s < splitList.length; s++) {
    const { oldVertex, posTris } = splitList[s];
    const newVertex = vCount + s;

    const oo = oldVertex * 3;
    const no = newVertex * 3;

    restPositions[no] = input.restPositions[oo];
    restPositions[no + 1] = input.restPositions[oo + 1];
    restPositions[no + 2] = input.restPositions[oo + 2];

    currentPositions[no] = input.currentPositions[oo] + pnx * epsSep;
    currentPositions[no + 1] = input.currentPositions[oo + 1] + pny * epsSep;
    currentPositions[no + 2] = input.currentPositions[oo + 2] + pnz * epsSep;

    currentPositions[oo] -= pnx * epsSep;
    currentPositions[oo + 1] -= pny * epsSep;
    currentPositions[oo + 2] -= pnz * epsSep;

    currentVelocities[no] = input.currentVelocities[oo] + pnx * 0.06;
    currentVelocities[no + 1] = input.currentVelocities[oo + 1] + pny * 0.06;
    currentVelocities[no + 2] = input.currentVelocities[oo + 2] + pnz * 0.06;

    currentVelocities[oo] -= pnx * 0.06;
    currentVelocities[oo + 1] -= pny * 0.06;
    currentVelocities[oo + 2] -= pnz * 0.06;

    uvs[newVertex * 2] = input.uvs[oldVertex * 2];
    uvs[newVertex * 2 + 1] = input.uvs[oldVertex * 2 + 1];

    if (pinnedSet.has(oldVertex)) {
      pinnedVertices.push(newVertex);
    }

    for (const t of posTris) {
      const ti = t * 3;
      if (triangles[ti] === oldVertex) triangles[ti] = newVertex;
      if (triangles[ti + 1] === oldVertex) triangles[ti + 1] = newVertex;
      if (triangles[ti + 2] === oldVertex) triangles[ti + 2] = newVertex;
    }
  }

  return {
    didTear: true,
    duplicatedVertices: splitList.length,
    state: {
      restPositions,
      currentPositions,
      currentVelocities,
      triangles,
      uvs,
      pinnedVertices
    }
  };
}
