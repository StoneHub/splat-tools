import type { Mat3, Vec3 } from '@splat-tools/contracts';
import { mulMat3Vec3, transposeMat3 } from './sim3';

/**
 * Standard 3D Gaussian Splatting (Inria / Brush / SuperSplat / PlayCanvas)
 * real Spherical Harmonics basis constants (with Condon-Shortley phase).
 */
export const SH_C0 = 0.28209479177387814;
export const SH_C1 = 0.4886025119029199;
export const SH_C2 = [
  1.0925484305920792,
  -1.0925484305920792,
  0.31539156525252005,
  -1.0925484305920792,
  0.5462742152960396
] as const;
export const SH_C3 = [
  -0.5900435899266435,
  2.890611442640554,
  -0.4570457994644658,
  0.3731763325901154,
  -0.4570457994644658,
  1.445305721320277,
  -0.5900435899266435
] as const;

export type ShDegree = 0 | 1 | 2 | 3;

export const SH_COEFFS_PER_CHANNEL: Record<ShDegree, number> = {
  0: 0,
  1: 3,
  2: 8,
  3: 15
};

export function inferShDegreeFromRestCount(restCount: number): ShDegree {
  if (restCount >= 45) return 3;
  if (restCount >= 24) return 2;
  if (restCount >= 9) return 1;
  return 0;
}

/** Evaluates real SH band l=1 (3 basis functions) on unit direction d. */
export function evalShBand1(d: Vec3): [number, number, number] {
  const [x, y, z] = d;
  return [-SH_C1 * y, SH_C1 * z, -SH_C1 * x];
}

/** Evaluates real SH band l=2 (5 basis functions) on unit direction d. */
export function evalShBand2(d: Vec3): [number, number, number, number, number] {
  const [x, y, z] = d;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  return [
    SH_C2[0] * x * y,
    SH_C2[1] * y * z,
    SH_C2[2] * (2 * zz - xx - yy),
    SH_C2[3] * x * z,
    SH_C2[4] * (xx - yy)
  ];
}

/** Evaluates real SH band l=3 (7 basis functions) on unit direction d. */
export function evalShBand3(d: Vec3): [number, number, number, number, number, number, number] {
  const [x, y, z] = d;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  return [
    SH_C3[0] * y * (3 * xx - yy),
    SH_C3[1] * x * y * z,
    SH_C3[2] * y * (4 * zz - xx - yy),
    SH_C3[3] * z * (2 * zz - 3 * xx - 3 * yy),
    SH_C3[4] * x * (4 * zz - xx - yy),
    SH_C3[5] * z * (xx - yy),
    SH_C3[6] * x * (xx - 3 * yy)
  ];
}

function normalizeUnit(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
}

/** Gauss-Jordan inverse for small square matrices (3x3, 5x5, 7x7). */
function invertSquareMatrix(matrix: number[][]): number[][] {
  const n = matrix.length;
  const aug = matrix.map((row, r) => [
    ...row,
    ...Array.from({ length: n }, (_, c) => (r === c ? 1 : 0))
  ]);

  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let pivotAbs = Math.abs(aug[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      const candidate = Math.abs(aug[r][col]);
      if (candidate > pivotAbs) {
        pivotAbs = candidate;
        pivotRow = r;
      }
    }
    if (pivotAbs < 1e-12) {
      throw new Error(`SH basis matrix is singular at column ${col}`);
    }
    if (pivotRow !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivotRow];
      aug[pivotRow] = tmp;
    }
    const pivot = aug[col][col];
    for (let c = 0; c < 2 * n; c += 1) aug[col][c] /= pivot;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = aug[r][col];
      for (let c = 0; c < 2 * n; c += 1) aug[r][c] -= factor * aug[col][c];
    }
  }

  return aug.map(row => row.slice(n));
}

function mulSquare(a: number[][], b: number[][]): Float64Array {
  const n = a.length;
  const out = new Float64Array(n * n);
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      let sum = 0;
      for (let k = 0; k < n; k += 1) sum += a[r][k] * b[k][c];
      out[r * n + c] = sum;
    }
  }
  return out;
}

const BAND1_DIRS: Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1]
];

const BAND2_DIRS: Vec3[] = [
  [1, 0, 0],
  [0, 0, 1],
  normalizeUnit([1, 1, 0]),
  normalizeUnit([0, 1, 1]),
  normalizeUnit([1, 0, 1])
];

const BAND3_DIRS: Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  normalizeUnit([1, 1, 1]),
  normalizeUnit([1, -1, 0]),
  normalizeUnit([1, 0, -1]),
  normalizeUnit([0, 1, -2])
];

const BAND1_PINV = invertSquareMatrix(BAND1_DIRS.map(d => [...evalShBand1(d)]));
const BAND2_PINV = invertSquareMatrix(BAND2_DIRS.map(d => [...evalShBand2(d)]));
const BAND3_PINV = invertSquareMatrix(BAND3_DIRS.map(d => [...evalShBand3(d)]));

export interface ShRotationMatrices {
  /** Row-major 3x3 Wigner-D matrix for band l=1 */
  band1: Float64Array;
  /** Row-major 5x5 Wigner-D matrix for band l=2 */
  band2: Float64Array;
  /** Row-major 7x7 Wigner-D matrix for band l=3 */
  band3: Float64Array;
}

/**
 * Computes exact Wigner-D real SH rotation matrices for bands l=1, 2, 3
 * matching 3DGS basis conventions such that for every unit direction d:
 *   Y_l(R * d) . (D_l(R) * c) === Y_l(d) . c
 */
export function buildShRotationMatrices(rotation: Mat3): ShRotationMatrices {
  const rt = transposeMat3(rotation);
  const q1 = BAND1_DIRS.map(d => [...evalShBand1(mulMat3Vec3(rt, d))]);
  const q2 = BAND2_DIRS.map(d => [...evalShBand2(mulMat3Vec3(rt, d))]);
  const q3 = BAND3_DIRS.map(d => [...evalShBand3(mulMat3Vec3(rt, d))]);
  return {
    band1: mulSquare(BAND1_PINV, q1),
    band2: mulSquare(BAND2_PINV, q2),
    band3: mulSquare(BAND3_PINV, q3)
  };
}

function applyBandInPlace(
  mat: Float64Array,
  n: number,
  coeffs: Float32Array,
  offset: number,
  scratch: Float64Array
): void {
  for (let r = 0; r < n; r += 1) {
    let sum = 0;
    const rowOffset = r * n;
    for (let c = 0; c < n; c += 1) {
      sum += mat[rowOffset + c] * coeffs[offset + c];
    }
    scratch[r] = sum;
  }
  for (let r = 0; r < n; r += 1) {
    coeffs[offset + r] = scratch[r];
  }
}

const SCRATCH7 = new Float64Array(7);

/**
 * Rotates a single Gaussian's `f_rest_*` coefficients in-place.
 * Expects standard 3DGS channel-major layout:
 *   [R_0..R_{K-1}, G_0..G_{K-1}, B_0..B_{K-1}]
 * where K = 3 (degree 1), 8 (degree 2), or 15 (degree 3).
 */
export function rotateShRestInPlace(
  rest: Float32Array,
  degree: ShDegree,
  matrices: ShRotationMatrices
): void {
  if (degree === 0) return;
  const k = SH_COEFFS_PER_CHANNEL[degree];
  if (rest.length < k * 3) {
    throw new Error(`Expected at least ${k * 3} f_rest coefficients for SH degree ${degree}, got ${rest.length}`);
  }
  for (let ch = 0; ch < 3; ch += 1) {
    const base = ch * k;
    applyBandInPlace(matrices.band1, 3, rest, base, SCRATCH7);
    if (degree >= 2) {
      applyBandInPlace(matrices.band2, 5, rest, base + 3, SCRATCH7);
    }
    if (degree >= 3) {
      applyBandInPlace(matrices.band3, 7, rest, base + 8, SCRATCH7);
    }
  }
}
