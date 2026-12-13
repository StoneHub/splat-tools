export type Mat3 = Float32Array;
export type SymMat3 = [number, number, number, number, number, number];

export function mat3FromQuat(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  out: Float32Array = new Float32Array(9)
): Float32Array {
  const len = Math.hypot(qx, qy, qz, qw);
  const inv = len > 1e-12 ? 1 / len : 1;
  const x = qx * inv;
  const y = qy * inv;
  const z = qz * inv;
  const w = len > 1e-12 ? qw * inv : 1;

  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  out[0] = 1 - 2 * (yy + zz);
  out[1] = 2 * (xy + wz);
  out[2] = 2 * (xz - wy);
  out[3] = 2 * (xy - wz);
  out[4] = 1 - 2 * (xx + zz);
  out[5] = 2 * (yz + wx);
  out[6] = 2 * (xz + wy);
  out[7] = 2 * (yz - wx);
  out[8] = 1 - 2 * (xx + yy);
  return out;
}

export function computeRestCov3D(
  sx: number,
  sy: number,
  sz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number
): SymMat3 {
  const R = mat3FromQuat(qx, qy, qz, qw);
  const m00 = R[0] * sx, m10 = R[1] * sx, m20 = R[2] * sx;
  const m01 = R[3] * sy, m11 = R[4] * sy, m21 = R[5] * sy;
  const m02 = R[6] * sz, m12 = R[7] * sz, m22 = R[8] * sz;

  return [
    m00 * m00 + m01 * m01 + m02 * m02,
    m00 * m10 + m01 * m11 + m02 * m12,
    m00 * m20 + m01 * m21 + m02 * m22,
    m10 * m10 + m11 * m11 + m12 * m12,
    m10 * m20 + m11 * m21 + m12 * m22,
    m20 * m20 + m21 * m21 + m22 * m22
  ];
}

export function packRestCovariances(
  count: number,
  scales: Float32Array,
  rotations: Float32Array
): Float32Array {
  const out = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const s3 = i * 3;
    const r4 = i * 4;
    const cov = computeRestCov3D(
      scales[s3],
      scales[s3 + 1],
      scales[s3 + 2],
      rotations[r4],
      rotations[r4 + 1],
      rotations[r4 + 2],
      rotations[r4 + 3]
    );
    const o6 = i * 6;
    out[o6] = cov[0];
    out[o6 + 1] = cov[1];
    out[o6 + 2] = cov[2];
    out[o6 + 3] = cov[3];
    out[o6 + 4] = cov[4];
    out[o6 + 5] = cov[5];
  }
  return out;
}

export function detMat3(m: ArrayLike<number>, offset = 0): number {
  const a00 = m[offset], a10 = m[offset + 1], a20 = m[offset + 2];
  const a01 = m[offset + 3], a11 = m[offset + 4], a21 = m[offset + 5];
  const a02 = m[offset + 6], a12 = m[offset + 7], a22 = m[offset + 8];
  return (
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20)
  );
}

export function invertMat3(
  m: ArrayLike<number>,
  out: Float32Array,
  inOffset = 0,
  outOffset = 0
): number {
  const a00 = m[inOffset], a10 = m[inOffset + 1], a20 = m[inOffset + 2];
  const a01 = m[inOffset + 3], a11 = m[inOffset + 4], a21 = m[inOffset + 5];
  const a02 = m[inOffset + 6], a12 = m[inOffset + 7], a22 = m[inOffset + 8];

  const c00 = a11 * a22 - a12 * a21;
  const c10 = -(a10 * a22 - a12 * a20);
  const c20 = a10 * a21 - a11 * a20;

  const det = a00 * c00 + a01 * c10 + a02 * c20;
  if (Math.abs(det) < 1e-18) {
    for (let k = 0; k < 9; k++) out[outOffset + k] = 0;
    return 0;
  }

  const invDet = 1 / det;
  out[outOffset + 0] = c00 * invDet;
  out[outOffset + 1] = c10 * invDet;
  out[outOffset + 2] = c20 * invDet;

  out[outOffset + 3] = -(a01 * a22 - a02 * a21) * invDet;
  out[outOffset + 4] = (a00 * a22 - a02 * a20) * invDet;
  out[outOffset + 5] = -(a00 * a21 - a01 * a20) * invDet;

  out[outOffset + 6] = (a01 * a12 - a02 * a11) * invDet;
  out[outOffset + 7] = -(a00 * a12 - a02 * a10) * invDet;
  out[outOffset + 8] = (a00 * a11 - a01 * a10) * invDet;

  return det;
}

export function mulMat3(
  A: ArrayLike<number>,
  B: ArrayLike<number>,
  out: Float32Array = new Float32Array(9),
  aOffset = 0,
  bOffset = 0
): Float32Array {
  const a00 = A[aOffset], a10 = A[aOffset + 1], a20 = A[aOffset + 2];
  const a01 = A[aOffset + 3], a11 = A[aOffset + 4], a21 = A[aOffset + 5];
  const a02 = A[aOffset + 6], a12 = A[aOffset + 7], a22 = A[aOffset + 8];

  for (let col = 0; col < 3; col++) {
    const bo = bOffset + col * 3;
    const b0 = B[bo], b1 = B[bo + 1], b2 = B[bo + 2];
    const oo = col * 3;
    out[oo] = a00 * b0 + a01 * b1 + a02 * b2;
    out[oo + 1] = a10 * b0 + a11 * b1 + a12 * b2;
    out[oo + 2] = a20 * b0 + a21 * b1 + a22 * b2;
  }
  return out;
}

export function computeDeformationGradient(
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  p3: readonly [number, number, number],
  dmInv: ArrayLike<number>,
  dmInvOffset = 0,
  out: Float32Array = new Float32Array(9)
): Float32Array {
  const Ds = [
    p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2],
    p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2],
    p3[0] - p0[0], p3[1] - p0[1], p3[2] - p0[2]
  ];
  return mulMat3(Ds, dmInv, out, 0, dmInvOffset);
}

export function transformCov3D(F: ArrayLike<number>, cov0: readonly number[]): SymMat3 {
  const f00 = F[0], f10 = F[1], f20 = F[2];
  const f01 = F[3], f11 = F[4], f21 = F[5];
  const f02 = F[6], f12 = F[7], f22 = F[8];

  const c00 = cov0[0], c01 = cov0[1], c02 = cov0[2];
  const c11 = cov0[3], c12 = cov0[4], c22 = cov0[5];

  const a00 = f00 * c00 + f01 * c01 + f02 * c02;
  const a01 = f00 * c01 + f01 * c11 + f02 * c12;
  const a02 = f00 * c02 + f01 * c12 + f02 * c22;

  const a10 = f10 * c00 + f11 * c01 + f12 * c02;
  const a11 = f10 * c01 + f11 * c11 + f12 * c12;
  const a12 = f10 * c02 + f11 * c12 + f12 * c22;

  const a20 = f20 * c00 + f21 * c01 + f22 * c02;
  const a21 = f20 * c01 + f21 * c11 + f22 * c12;
  const a22 = f20 * c02 + f21 * c12 + f22 * c22;

  return [
    a00 * f00 + a01 * f01 + a02 * f02,
    a00 * f10 + a01 * f11 + a02 * f12,
    a00 * f20 + a01 * f21 + a02 * f22,
    a10 * f10 + a11 * f11 + a12 * f12,
    a10 * f20 + a11 * f21 + a12 * f22,
    a20 * f20 + a21 * f21 + a22 * f22
  ];
}

export function computeStrainMagnitude(F: ArrayLike<number>): number {
  const f00 = F[0], f10 = F[1], f20 = F[2];
  const f01 = F[3], f11 = F[4], f21 = F[5];
  const f02 = F[6], f12 = F[7], f22 = F[8];

  const g00 = f00 * f00 + f10 * f10 + f20 * f20 - 1;
  const g01 = f00 * f01 + f10 * f11 + f20 * f21;
  const g02 = f00 * f02 + f10 * f12 + f20 * f22;
  const g11 = f01 * f01 + f11 * f11 + f21 * f21 - 1;
  const g12 = f01 * f02 + f11 * f12 + f21 * f22;
  const g22 = f02 * f02 + f12 * f12 + f22 * f22 - 1;

  return Math.sqrt(
    g00 * g00 + g11 * g11 + g22 * g22 + 2 * (g01 * g01 + g02 * g02 + g12 * g12)
  );
}
