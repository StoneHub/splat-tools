import type {
  ClothMeshData,
  ClothSplatBindingBuffers,
  ClothSplatCloud
} from './types';

export const SPLAT_RECORD_FLOATS = 20;
export const SPLAT_RECORD_BYTES = SPLAT_RECORD_FLOATS * 4; // 80 bytes

export function invertMat3ColMajor(
  m: Float32Array | readonly number[],
  out: Float32Array,
  outOffset = 0
): boolean {
  const a00 = m[0], a10 = m[1], a20 = m[2];
  const a01 = m[3], a11 = m[4], a21 = m[5];
  const a02 = m[6], a12 = m[7], a22 = m[8];

  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;

  const det = a00 * b01 + a01 * b11 + a02 * b21;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    out[outOffset + 0] = 1; out[outOffset + 1] = 0; out[outOffset + 2] = 0;
    out[outOffset + 3] = 0; out[outOffset + 4] = 1; out[outOffset + 5] = 0;
    out[outOffset + 6] = 0; out[outOffset + 7] = 0; out[outOffset + 8] = 1;
    return false;
  }

  const invDet = 1.0 / det;
  out[outOffset + 0] = b01 * invDet;
  out[outOffset + 1] = b11 * invDet;
  out[outOffset + 2] = b21 * invDet;
  out[outOffset + 3] = (-a22 * a01 + a02 * a21) * invDet;
  out[outOffset + 4] = (a22 * a00 - a02 * a20) * invDet;
  out[outOffset + 5] = (-a21 * a00 + a01 * a20) * invDet;
  out[outOffset + 6] = (a12 * a01 - a02 * a11) * invDet;
  out[outOffset + 7] = (-a12 * a00 + a02 * a10) * invDet;
  out[outOffset + 8] = (a11 * a00 - a01 * a10) * invDet;
  return true;
}

export function computeCov3DFromQuatScale(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  sx: number,
  sy: number,
  sz: number,
  out: Float32Array,
  outOffset = 0
): void {
  const len = Math.hypot(qx, qy, qz, qw) || 1.0;
  const x = qx / len;
  const y = qy / len;
  const z = qz / len;
  const w = qw / len;

  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;

  const m00 = (1 - 2 * (yy + zz)) * sx;
  const m10 = (2 * (xy + wz)) * sx;
  const m20 = (2 * (xz - wy)) * sx;

  const m01 = (2 * (xy - wz)) * sy;
  const m11 = (1 - 2 * (xx + zz)) * sy;
  const m21 = (2 * (yz + wx)) * sy;

  const m02 = (2 * (xz + wy)) * sz;
  const m12 = (2 * (yz - wx)) * sz;
  const m22 = (1 - 2 * (xx + yy)) * sz;

  out[outOffset + 0] = m00 * m00 + m01 * m01 + m02 * m02;
  out[outOffset + 1] = m00 * m10 + m01 * m11 + m02 * m12;
  out[outOffset + 2] = m00 * m20 + m01 * m21 + m02 * m22;
  out[outOffset + 3] = m10 * m10 + m11 * m11 + m12 * m12;
  out[outOffset + 4] = m10 * m20 + m11 * m21 + m12 * m22;
  out[outOffset + 5] = m20 * m20 + m21 * m21 + m22 * m22;
}

export function closestPointOnTriangleBary(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  outBary: Float32Array
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    outBary[0] = 1; outBary[1] = 0; outBary[2] = 0;
    return apx * apx + apy * apy + apz * apz;
  }

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    outBary[0] = 0; outBary[1] = 1; outBary[2] = 0;
    return bpx * bpx + bpy * bpy + bpz * bpz;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    outBary[0] = 1 - v; outBary[1] = v; outBary[2] = 0;
    const dx = px - (ax + v * abx);
    const dy = py - (ay + v * aby);
    const dz = pz - (az + v * abz);
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    outBary[0] = 0; outBary[1] = 0; outBary[2] = 1;
    return cpx * cpx + cpy * cpy + cpz * cpz;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    outBary[0] = 1 - w; outBary[1] = 0; outBary[2] = w;
    const dx = px - (ax + w * acx);
    const dy = py - (ay + w * acy);
    const dz = pz - (az + w * acz);
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    outBary[0] = 0; outBary[1] = 1 - w; outBary[2] = w;
    const dx = px - (bx + w * (cx - bx));
    const dy = py - (by + w * (cy - by));
    const dz = pz - (bz + w * (cz - bz));
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1.0 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const u = 1.0 - v - w;
  outBary[0] = u; outBary[1] = v; outBary[2] = w;
  const dx = px - (u * ax + v * bx + w * cx);
  const dy = py - (u * ay + v * by + w * cy);
  const dz = pz - (u * az + v * bz + w * cz);
  return dx * dx + dy * dy + dz * dz;
}

export function computeSmoothVertexNormals(
  positions: Float32Array,
  triangles: Uint32Array
): Float32Array {
  const normals = new Float32Array(positions.length);
  const triCount = Math.floor(triangles.length / 3);

  for (let t = 0; t < triCount; t++) {
    const i0 = triangles[t * 3] * 3;
    const i1 = triangles[t * 3 + 1] * 3;
    const i2 = triangles[t * 3 + 2] * 3;

    const e0x = positions[i1] - positions[i0];
    const e0y = positions[i1 + 1] - positions[i0 + 1];
    const e0z = positions[i1 + 2] - positions[i0 + 2];

    const e1x = positions[i2] - positions[i0];
    const e1y = positions[i2 + 1] - positions[i0 + 1];
    const e1z = positions[i2 + 2] - positions[i0 + 2];

    const nx = e0y * e1z - e0z * e1y;
    const ny = e0z * e1x - e0x * e1z;
    const nz = e0x * e1y - e0y * e1x;

    normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
    normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
    normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
  }

  const vCount = Math.floor(positions.length / 3);
  for (let v = 0; v < vCount; v++) {
    const o = v * 3;
    const len = Math.hypot(normals[o], normals[o + 1], normals[o + 2]);
    if (len > 1e-12) {
      normals[o] /= len;
      normals[o + 1] /= len;
      normals[o + 2] /= len;
    } else {
      normals[o] = 0;
      normals[o + 1] = 0;
      normals[o + 2] = 1;
    }
  }
  return normals;
}

class TriangleSpatialGrid {
  private readonly cellSize: number;
  private readonly buckets = new Map<string, number[]>();
  private readonly positions: Float32Array;
  private readonly triangles: Uint32Array;
  private readonly triCount: number;

  constructor(positions: Float32Array, triangles: Uint32Array) {
    this.positions = positions;
    this.triangles = triangles;
    this.triCount = Math.floor(triangles.length / 3);

    let avgEdge = 0;
    for (let t = 0; t < this.triCount; t++) {
      const i0 = triangles[t * 3] * 3;
      const i1 = triangles[t * 3 + 1] * 3;
      avgEdge += Math.hypot(
        positions[i1] - positions[i0],
        positions[i1 + 1] - positions[i0 + 1],
        positions[i1 + 2] - positions[i0 + 2]
      );
    }
    this.cellSize = Math.max(0.02, (avgEdge / Math.max(1, this.triCount)) * 2.5);

    for (let t = 0; t < this.triCount; t++) {
      const i0 = triangles[t * 3] * 3;
      const i1 = triangles[t * 3 + 1] * 3;
      const i2 = triangles[t * 3 + 2] * 3;
      const minX = Math.floor(Math.min(positions[i0], positions[i1], positions[i2]) / this.cellSize);
      const maxX = Math.floor(Math.max(positions[i0], positions[i1], positions[i2]) / this.cellSize);
      const minY = Math.floor(Math.min(positions[i0 + 1], positions[i1 + 1], positions[i2 + 1]) / this.cellSize);
      const maxY = Math.floor(Math.max(positions[i0 + 1], positions[i1 + 1], positions[i2 + 1]) / this.cellSize);
      const minZ = Math.floor(Math.min(positions[i0 + 2], positions[i1 + 2], positions[i2 + 2]) / this.cellSize);
      const maxZ = Math.floor(Math.max(positions[i0 + 2], positions[i1 + 2], positions[i2 + 2]) / this.cellSize);

      for (let gx = minX; gx <= maxX; gx++) {
        for (let gy = minY; gy <= maxY; gy++) {
          for (let gz = minZ; gz <= maxZ; gz++) {
            const key = `${gx},${gy},${gz}`;
            let list = this.buckets.get(key);
            if (!list) {
              list = [];
              this.buckets.set(key, list);
            }
            list.push(t);
          }
        }
      }
    }
  }

  findNearest(
    px: number,
    py: number,
    pz: number,
    outBary: Float32Array
  ): { triIndex: number; distSq: number } {
    const cx = Math.floor(px / this.cellSize);
    const cy = Math.floor(py / this.cellSize);
    const cz = Math.floor(pz / this.cellSize);

    let bestTri = 0;
    let bestDistSq = Infinity;
    let bestB0 = 1, bestB1 = 0, bestB2 = 0;
    const tmpBary = new Float32Array(3);

    const testTriangle = (t: number) => {
      const i0 = this.triangles[t * 3] * 3;
      const i1 = this.triangles[t * 3 + 1] * 3;
      const i2 = this.triangles[t * 3 + 2] * 3;
      const d2 = closestPointOnTriangleBary(
        px, py, pz,
        this.positions[i0], this.positions[i0 + 1], this.positions[i0 + 2],
        this.positions[i1], this.positions[i1 + 1], this.positions[i1 + 2],
        this.positions[i2], this.positions[i2 + 1], this.positions[i2 + 2],
        tmpBary
      );
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestTri = t;
        bestB0 = tmpBary[0];
        bestB1 = tmpBary[1];
        bestB2 = tmpBary[2];
      }
    };

    for (const radius of [1, 2, 4]) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dz = -radius; dz <= radius; dz++) {
            const list = this.buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
            if (!list) continue;
            for (let k = 0; k < list.length; k++) {
              testTriangle(list[k]);
            }
          }
        }
      }
      if (bestDistSq < radius * this.cellSize * (radius * this.cellSize)) {
        break;
      }
    }

    if (!Number.isFinite(bestDistSq)) {
      for (let t = 0; t < this.triCount; t++) {
        testTriangle(t);
      }
    }

    outBary[0] = bestB0;
    outBary[1] = bestB1;
    outBary[2] = bestB2;
    return { triIndex: bestTri, distSq: bestDistSq };
  }
}

export function buildTriangleRestInvBuffer(
  positions: Float32Array,
  triangles: Uint32Array
): Float32Array {
  const triCount = Math.floor(triangles.length / 3);
  const triRestInv = new Float32Array(triCount * 12);
  const dm = new Float32Array(9);
  const dmInv = new Float32Array(9);

  for (let t = 0; t < triCount; t++) {
    const i0 = triangles[t * 3] * 3;
    const i1 = triangles[t * 3 + 1] * 3;
    const i2 = triangles[t * 3 + 2] * 3;

    const e0x = positions[i1] - positions[i0];
    const e0y = positions[i1 + 1] - positions[i0 + 1];
    const e0z = positions[i1 + 2] - positions[i0 + 2];

    const e1x = positions[i2] - positions[i0];
    const e1y = positions[i2 + 1] - positions[i0 + 1];
    const e1z = positions[i2 + 2] - positions[i0 + 2];

    let nx = e0y * e1z - e0z * e1y;
    let ny = e0z * e1x - e0x * e1z;
    let nz = e0x * e1y - e0y * e1x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-12) {
      nx /= nLen; ny /= nLen; nz /= nLen;
    } else {
      nx = 0; ny = 0; nz = 1;
    }

    dm[0] = e0x; dm[1] = e0y; dm[2] = e0z;
    dm[3] = e1x; dm[4] = e1y; dm[5] = e1z;
    dm[6] = nx;  dm[7] = ny;  dm[8] = nz;

    invertMat3ColMajor(dm, dmInv, 0);

    const o = t * 12;
    triRestInv[o + 0] = dmInv[0]; triRestInv[o + 1] = dmInv[1]; triRestInv[o + 2] = dmInv[2]; triRestInv[o + 3] = nx;
    triRestInv[o + 4] = dmInv[3]; triRestInv[o + 5] = dmInv[4]; triRestInv[o + 6] = dmInv[5]; triRestInv[o + 7] = ny;
    triRestInv[o + 8] = dmInv[6]; triRestInv[o + 9] = dmInv[7]; triRestInv[o + 10] = dmInv[8]; triRestInv[o + 11] = nz;
  }

  return triRestInv;
}

export function buildClothSplatBindings(
  cloud: ClothSplatCloud,
  mesh: ClothMeshData
): ClothSplatBindingBuffers {
  const { count } = cloud;
  const triRestInv = buildTriangleRestInvBuffer(mesh.positions, mesh.triangles);
  const restVertNormals = computeSmoothVertexNormals(mesh.positions, mesh.triangles);

  const hasExplicitBinding =
    cloud.triangleIndices !== undefined &&
    cloud.barycentrics !== undefined &&
    cloud.triangleIndices.length >= count &&
    cloud.barycentrics.length >= count * 3;

  const grid = hasExplicitBinding ? null : new TriangleSpatialGrid(mesh.positions, mesh.triangles);

  const splatRecords = new ArrayBuffer(count * SPLAT_RECORD_BYTES);
  const f32View = new Float32Array(splatRecords);
  const u32View = new Uint32Array(splatRecords);

  const cov = new Float32Array(6);
  const tmpBary = new Float32Array(3);

  for (let i = 0; i < count; i++) {
    const px = cloud.positions[i * 3];
    const py = cloud.positions[i * 3 + 1];
    const pz = cloud.positions[i * 3 + 2];

    let triIndex: number;
    let b0: number, b1: number, b2: number;
    let normalOffset: number;

    if (hasExplicitBinding) {
      triIndex = cloud.triangleIndices![i];
      b0 = cloud.barycentrics![i * 3];
      b1 = cloud.barycentrics![i * 3 + 1];
      b2 = cloud.barycentrics![i * 3 + 2];
      normalOffset = cloud.normalOffsets ? cloud.normalOffsets[i] : 0;
    } else {
      const hit = grid!.findNearest(px, py, pz, tmpBary);
      triIndex = hit.triIndex;
      b0 = tmpBary[0];
      b1 = tmpBary[1];
      b2 = tmpBary[2];

      const i0 = mesh.triangles[triIndex * 3] * 3;
      const i1 = mesh.triangles[triIndex * 3 + 1] * 3;
      const i2 = mesh.triangles[triIndex * 3 + 2] * 3;

      const cx = b0 * mesh.positions[i0] + b1 * mesh.positions[i1] + b2 * mesh.positions[i2];
      const cy = b0 * mesh.positions[i0 + 1] + b1 * mesh.positions[i1 + 1] + b2 * mesh.positions[i2 + 1];
      const cz = b0 * mesh.positions[i0 + 2] + b1 * mesh.positions[i1 + 2] + b2 * mesh.positions[i2 + 2];

      let snx = b0 * restVertNormals[i0] + b1 * restVertNormals[i1] + b2 * restVertNormals[i2];
      let sny = b0 * restVertNormals[i0 + 1] + b1 * restVertNormals[i1 + 1] + b2 * restVertNormals[i2 + 1];
      let snz = b0 * restVertNormals[i0 + 2] + b1 * restVertNormals[i1 + 2] + b2 * restVertNormals[i2 + 2];
      const snLen = Math.hypot(snx, sny, snz) || 1;
      snx /= snLen; sny /= snLen; snz /= snLen;

      normalOffset = (px - cx) * snx + (py - cy) * sny + (pz - cz) * snz;
      normalOffset = Math.max(-0.08, Math.min(0.08, normalOffset));
    }

    const ti0 = mesh.triangles[triIndex * 3] * 3;
    const ti1 = mesh.triangles[triIndex * 3 + 1] * 3;
    const ti2 = mesh.triangles[triIndex * 3 + 2] * 3;
    let rnx = b0 * restVertNormals[ti0] + b1 * restVertNormals[ti1] + b2 * restVertNormals[ti2];
    let rny = b0 * restVertNormals[ti0 + 1] + b1 * restVertNormals[ti1 + 1] + b2 * restVertNormals[ti2 + 1];
    let rnz = b0 * restVertNormals[ti0 + 2] + b1 * restVertNormals[ti1 + 2] + b2 * restVertNormals[ti2 + 2];
    const rLen = Math.hypot(rnx, rny, rnz);
    if (rLen > 1e-8) {
      rnx /= rLen; rny /= rLen; rnz /= rLen;
    } else {
      rnx = triRestInv[triIndex * 12 + 3];
      rny = triRestInv[triIndex * 12 + 7];
      rnz = triRestInv[triIndex * 12 + 11];
    }

    computeCov3DFromQuatScale(
      cloud.rotations[i * 4],
      cloud.rotations[i * 4 + 1],
      cloud.rotations[i * 4 + 2],
      cloud.rotations[i * 4 + 3],
      cloud.scales[i * 3],
      cloud.scales[i * 3 + 1],
      cloud.scales[i * 3 + 2],
      cov,
      0
    );

    const base = i * SPLAT_RECORD_FLOATS;
    u32View[base + 0] = triIndex;
    f32View[base + 1] = b0;
    f32View[base + 2] = b1;
    f32View[base + 3] = b2;

    f32View[base + 4] = normalOffset;
    f32View[base + 5] = cov[0];
    f32View[base + 6] = cov[1];
    f32View[base + 7] = cov[2];

    f32View[base + 8] = cov[3];
    f32View[base + 9] = cov[4];
    f32View[base + 10] = cov[5];
    f32View[base + 11] = cloud.opacities[i];

    f32View[base + 12] = cloud.colors[i * 3];
    f32View[base + 13] = cloud.colors[i * 3 + 1];
    f32View[base + 14] = cloud.colors[i * 3 + 2];
    f32View[base + 15] = rnx;

    f32View[base + 16] = rny;
    f32View[base + 17] = rnz;
    f32View[base + 18] = 0;
    f32View[base + 19] = 0;
  }

  return {
    splatCount: count,
    triangleCount: mesh.triangleCount,
    triRestInv,
    splatRecords
  };
}

export interface DeformedSplatCpuResult {
  position: [number, number, number];
  cov3d: [number, number, number, number, number, number];
  color: [number, number, number];
  normal: [number, number, number];
  opacity: number;
}

export function clothShadeScalar(
  nx: number,
  ny: number,
  nz: number,
  keyDir: readonly [number, number, number],
  fillDir: readonly [number, number, number]
): number {
  const ndl = nx * keyDir[0] + ny * keyDir[1] + nz * keyDir[2];
  const frontKey = Math.max(0, (ndl + 0.25) / 1.25);
  const backKey = Math.max(0, (-ndl + 0.15) / 1.15) * 0.52;
  const keyTerm = Math.max(frontKey, backKey);
  const fillTerm = Math.abs(nx * fillDir[0] + ny * fillDir[1] + nz * fillDir[2]) * 0.28;
  const hemi = 0.24 + 0.14 * (0.5 + 0.5 * ny);
  return hemi + 0.72 * keyTerm + fillTerm;
}

export function deformSplatCpuRef(
  bindings: ClothSplatBindingBuffers,
  splatIndex: number,
  deformedPositions: Float32Array,
  deformedNormals: Float32Array,
  triangles: Uint32Array,
  options: {
    relightStrength?: number;
    scaleBoost?: number;
    keyLightDir?: readonly [number, number, number];
    fillLightDir?: readonly [number, number, number];
  } = {}
): DeformedSplatCpuResult {
  const relightStrength = options.relightStrength ?? 0.85;
  const scaleBoost = options.scaleBoost ?? 1.0;
  const keyDir = options.keyLightDir ?? [0.5145, 0.7483, 0.4209];
  const fillDir = options.fillLightDir ?? [-0.6396, 0.3198, -0.7];

  const f32 = new Float32Array(bindings.splatRecords);
  const u32 = new Uint32Array(bindings.splatRecords);
  const base = splatIndex * SPLAT_RECORD_FLOATS;

  const triIdx = u32[base + 0];
  const b0 = f32[base + 1];
  const b1 = f32[base + 2];
  const b2 = f32[base + 3];
  const normalOffset = f32[base + 4];
  const c00 = f32[base + 5];
  const c01 = f32[base + 6];
  const c02 = f32[base + 7];
  const c11 = f32[base + 8];
  const c12 = f32[base + 9];
  const c22 = f32[base + 10];
  const opacity = f32[base + 11];
  const cr = f32[base + 12];
  const cg = f32[base + 13];
  const cb = f32[base + 14];
  const rnx = f32[base + 15];
  const rny = f32[base + 16];
  const rnz = f32[base + 17];

  const i0 = triangles[triIdx * 3] * 3;
  const i1 = triangles[triIdx * 3 + 1] * 3;
  const i2 = triangles[triIdx * 3 + 2] * 3;

  const p0x = deformedPositions[i0], p0y = deformedPositions[i0 + 1], p0z = deformedPositions[i0 + 2];
  const p1x = deformedPositions[i1], p1y = deformedPositions[i1 + 1], p1z = deformedPositions[i1 + 2];
  const p2x = deformedPositions[i2], p2y = deformedPositions[i2 + 1], p2z = deformedPositions[i2 + 2];

  const e0x = p1x - p0x, e0y = p1y - p0y, e0z = p1z - p0z;
  const e1x = p2x - p0x, e1y = p2y - p0y, e1z = p2z - p0z;

  let snx = b0 * deformedNormals[i0] + b1 * deformedNormals[i1] + b2 * deformedNormals[i2];
  let sny = b0 * deformedNormals[i0 + 1] + b1 * deformedNormals[i1 + 1] + b2 * deformedNormals[i2 + 1];
  let snz = b0 * deformedNormals[i0 + 2] + b1 * deformedNormals[i1 + 2] + b2 * deformedNormals[i2 + 2];
  const snLen = Math.hypot(snx, sny, snz);

  let fnx = e0y * e1z - e0z * e1y;
  let fny = e0z * e1x - e0x * e1z;
  let fnz = e0x * e1y - e0y * e1x;
  const fnLen = Math.hypot(fnx, fny, fnz);
  if (fnLen > 1e-10) {
    fnx /= fnLen; fny /= fnLen; fnz /= fnLen;
  } else if (snLen > 1e-8) {
    fnx = snx / snLen; fny = sny / snLen; fnz = snz / snLen;
  } else {
    fnx = 0; fny = 1; fnz = 0;
  }

  if (snLen > 1e-8) {
    snx /= snLen; sny /= snLen; snz /= snLen;
  } else {
    snx = fnx; sny = fny; snz = fnz;
  }

  const ux = b0 * p0x + b1 * p1x + b2 * p2x + normalOffset * snx;
  const uy = b0 * p0y + b1 * p1y + b2 * p2y + normalOffset * sny;
  const uz = b0 * p0z + b1 * p1z + b2 * p2z + normalOffset * snz;

  const tOff = triIdx * 12;
  const inv00 = bindings.triRestInv[tOff + 0], inv10 = bindings.triRestInv[tOff + 1], inv20 = bindings.triRestInv[tOff + 2];
  const inv01 = bindings.triRestInv[tOff + 4], inv11 = bindings.triRestInv[tOff + 5], inv21 = bindings.triRestInv[tOff + 6];
  const inv02 = bindings.triRestInv[tOff + 8], inv12 = bindings.triRestInv[tOff + 9], inv22 = bindings.triRestInv[tOff + 10];

  const f00 = e0x * inv00 + e1x * inv10 + fnx * inv20;
  const f10 = e0y * inv00 + e1y * inv10 + fny * inv20;
  const f20 = e0z * inv00 + e1z * inv10 + fnz * inv20;

  const f01 = e0x * inv01 + e1x * inv11 + fnx * inv21;
  const f11 = e0y * inv01 + e1y * inv11 + fny * inv21;
  const f21 = e0z * inv01 + e1z * inv11 + fnz * inv21;

  const f02 = e0x * inv02 + e1x * inv12 + fnx * inv22;
  const f12 = e0y * inv02 + e1y * inv12 + fny * inv22;
  const f22 = e0z * inv02 + e1z * inv12 + fnz * inv22;

  const t00 = f00 * c00 + f01 * c01 + f02 * c02;
  const t01 = f00 * c01 + f01 * c11 + f02 * c12;
  const t02 = f00 * c02 + f01 * c12 + f02 * c22;

  const t10 = f10 * c00 + f11 * c01 + f12 * c02;
  const t11 = f10 * c01 + f11 * c11 + f12 * c12;
  const t12 = f10 * c02 + f11 * c12 + f12 * c22;

  const t20 = f20 * c00 + f21 * c01 + f22 * c02;
  const t21 = f20 * c01 + f21 * c11 + f22 * c12;
  const t22 = f20 * c02 + f21 * c12 + f22 * c22;

  const s2 = scaleBoost * scaleBoost;
  const nc00 = (t00 * f00 + t01 * f01 + t02 * f02) * s2;
  const nc01 = (t00 * f10 + t01 * f11 + t02 * f12) * s2;
  const nc02 = (t00 * f20 + t01 * f21 + t02 * f22) * s2;
  const nc11 = (t10 * f10 + t11 * f11 + t12 * f12) * s2;
  const nc12 = (t10 * f20 + t11 * f21 + t12 * f22) * s2;
  const nc22 = (t20 * f20 + t21 * f21 + t22 * f22) * s2;

  const restShade = clothShadeScalar(rnx, rny, rnz, keyDir, fillDir);
  const defShade = clothShadeScalar(snx, sny, snz, keyDir, fillDir);
  const ratio = Math.max(0.42, Math.min(1.55, defShade / Math.max(restShade, 0.15)));
  const gain = 1.0 + (ratio - 1.0) * relightStrength;

  return {
    position: [ux, uy, uz],
    cov3d: [nc00, nc01, nc02, nc11, nc12, nc22],
    color: [
      Math.min(1.5, Math.max(0, cr * gain)),
      Math.min(1.5, Math.max(0, cg * gain)),
      Math.min(1.5, Math.max(0, cb * gain))
    ],
    normal: [snx, sny, snz],
    opacity
  };
}

function computeAABB(positions: Float32Array): {
  min: [number, number, number];
  max: [number, number, number];
} | null {
  if (positions.length < 3) return null;
  const count = Math.floor(positions.length / 3);
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function mat3RowMajorToQuatXYZW(m: readonly number[]): [number, number, number, number] {
  const m00 = m[0], m01 = m[1], m02 = m[2];
  const m10 = m[3], m11 = m[4], m12 = m[5];
  const m20 = m[6], m21 = m[7], m22 = m[8];
  const trace = m00 + m11 + m22;
  let qx: number, qy: number, qz: number, qw: number;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (m21 - m12) * s;
    qy = (m02 - m20) * s;
    qz = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  const len = Math.hypot(qx, qy, qz, qw) || 1;
  return [qx / len, qy / len, qz / len, qw / len];
}

function quatMultiplyXYZW(
  ax: number, ay: number, az: number, aw: number,
  bx: number, by: number, bz: number, bw: number
): [number, number, number, number] {
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz
  ];
}

function buildAxisAlignmentMatrix(
  srcOrder: [number, number, number],
  dstOrder: [number, number, number]
): { mat: number[]; quat: [number, number, number, number] } {
  const m = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let k = 0; k < 3; k++) {
    m[dstOrder[k] * 3 + srcOrder[k]] = 1;
  }
  const det =
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6]);

  if (det < 0) {
    m[dstOrder[2] * 3 + srcOrder[2]] = -1;
  }

  return { mat: m, quat: mat3RowMajorToQuatXYZW(m) };
}

/**
 * Fit an arbitrary imported `.ply` / `.splat` cloud onto the cloth mesh's primary plane & span.
 */
export function fitSplatCloudToClothBounds(
  cloud: ClothSplatCloud,
  mesh: ClothMeshData,
  options?: { maxSplats?: number }
): ClothSplatCloud {
  const maxSplats = options?.maxSplats ?? 65_536;
  const cloudAABB = computeAABB(cloud.positions);
  const meshAABB = computeAABB(mesh.positions);

  if (!cloudAABB || cloud.count === 0) {
    throw new Error('Splat cloud is empty');
  }
  if (!meshAABB || mesh.vertexCount === 0) {
    throw new Error('Cloth mesh is empty');
  }

  const cloudCenter: [number, number, number] = [
    (cloudAABB.min[0] + cloudAABB.max[0]) * 0.5,
    (cloudAABB.min[1] + cloudAABB.max[1]) * 0.5,
    (cloudAABB.min[2] + cloudAABB.max[2]) * 0.5
  ];
  const meshCenter: [number, number, number] = [
    (meshAABB.min[0] + meshAABB.max[0]) * 0.5,
    (meshAABB.min[1] + meshAABB.max[1]) * 0.5,
    (meshAABB.min[2] + meshAABB.max[2]) * 0.5
  ];

  const cloudExtent: [number, number, number] = [
    cloudAABB.max[0] - cloudAABB.min[0],
    cloudAABB.max[1] - cloudAABB.min[1],
    cloudAABB.max[2] - cloudAABB.min[2]
  ];
  const meshExtent: [number, number, number] = [
    meshAABB.max[0] - meshAABB.min[0],
    meshAABB.max[1] - meshAABB.min[1],
    meshAABB.max[2] - meshAABB.min[2]
  ];

  const cloudPrimarySpan = Math.max(cloudExtent[0], cloudExtent[1], cloudExtent[2]);
  const meshPrimarySpan = Math.max(meshExtent[0], meshExtent[1], meshExtent[2]);
  if (cloudPrimarySpan <= 1e-9) {
    throw new Error('Splat cloud has zero extent');
  }

  const scaleFactor = (0.96 * meshPrimarySpan) / cloudPrimarySpan;

  const cloudAxes = [0, 1, 2].sort((a, b) => cloudExtent[b] - cloudExtent[a] || a - b) as [
    number,
    number,
    number
  ];
  const meshAxes = [0, 1, 2].sort((a, b) => meshExtent[b] - meshExtent[a] || a - b) as [
    number,
    number,
    number
  ];
  const { mat: R, quat: qAlign } = buildAxisAlignmentMatrix(cloudAxes, meshAxes);

  const indices: number[] = [];
  if (cloud.count > maxSplats) {
    const stride = Math.ceil(cloud.count / maxSplats);
    for (let i = 0; i < cloud.count && indices.length < maxSplats; i += stride) {
      indices.push(i);
    }
  } else {
    for (let i = 0; i < cloud.count; i++) indices.push(i);
  }

  const outCount = indices.length;
  const outPositions = new Float32Array(outCount * 3);
  const outRotations = new Float32Array(outCount * 4);
  const outColors = new Float32Array(outCount * 3);
  const outOpacities = new Float32Array(outCount);
  const outScales = new Float32Array(outCount * 3);
  const densityScale = cloud.count > maxSplats ? Math.sqrt(cloud.count / outCount) : 1;

  for (let i = 0; i < outCount; i++) {
    const s = indices[i];
    const cx = cloud.positions[s * 3 + 0] - cloudCenter[0];
    const cy = cloud.positions[s * 3 + 1] - cloudCenter[1];
    const cz = cloud.positions[s * 3 + 2] - cloudCenter[2];

    const rx = R[0] * cx + R[1] * cy + R[2] * cz;
    const ry = R[3] * cx + R[4] * cy + R[5] * cz;
    const rz = R[6] * cx + R[7] * cy + R[8] * cz;

    outPositions[i * 3 + 0] = rx * scaleFactor + meshCenter[0];
    outPositions[i * 3 + 1] = ry * scaleFactor + meshCenter[1];
    outPositions[i * 3 + 2] = rz * scaleFactor + meshCenter[2];

    const [nqx, nqy, nqz, nqw] = quatMultiplyXYZW(
      qAlign[0], qAlign[1], qAlign[2], qAlign[3],
      cloud.rotations[s * 4 + 0],
      cloud.rotations[s * 4 + 1],
      cloud.rotations[s * 4 + 2],
      cloud.rotations[s * 4 + 3]
    );
    const qLen = Math.hypot(nqx, nqy, nqz, nqw) || 1;
    outRotations[i * 4 + 0] = nqx / qLen;
    outRotations[i * 4 + 1] = nqy / qLen;
    outRotations[i * 4 + 2] = nqz / qLen;
    outRotations[i * 4 + 3] = nqw / qLen;

    outColors[i * 3 + 0] = cloud.colors[s * 3 + 0];
    outColors[i * 3 + 1] = cloud.colors[s * 3 + 1];
    outColors[i * 3 + 2] = cloud.colors[s * 3 + 2];
    outOpacities[i] = cloud.opacities[s];

    outScales[i * 3 + 0] = cloud.scales[s * 3 + 0] * scaleFactor * densityScale;
    outScales[i * 3 + 1] = cloud.scales[s * 3 + 1] * scaleFactor * densityScale;
    outScales[i * 3 + 2] = cloud.scales[s * 3 + 2] * scaleFactor * densityScale;
  }

  return {
    count: outCount,
    positions: outPositions,
    rotations: outRotations,
    colors: outColors,
    opacities: outOpacities,
    scales: outScales,
    label: cloud.label
  };
}
