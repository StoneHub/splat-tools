import type { GaussianSplatScene } from './types';

/**
 * Reusable zero-allocation 16-bit bucket depth sorter for 3D Gaussian Splats.
 *
 * Sorts splat indices back-to-front along the camera view direction (largest view-space
 * distance first) using an O(N + 65536) counting sort on Float32 depth keys, and packs
 * sorted instance buffers (`aCenter`, `aColorOpacity`, `aCovA`, `aCovB`) ready for GPU upload.
 */
export class SplatDepthSorter {
  private readonly count: number;
  /** Precomputed symmetric 3D world covariance: [xx, xy, xz] per splat. */
  private readonly srcCovA: Float32Array;
  /** Precomputed symmetric 3D world covariance: [yy, yz, zz] per splat. */
  private readonly srcCovB: Float32Array;
  /** Precomputed RGBA: [r, g, b, opacity] per splat. */
  private readonly srcColorOpacity: Float32Array;
  private readonly srcPositions: Float32Array;

  // Scratch buffers for O(N) 16-bit counting sort (zero per-frame heap allocation)
  private readonly depths: Float32Array;
  private readonly buckets: Uint16Array;
  private readonly histogram: Uint32Array;
  private readonly sortedIndices: Uint32Array;

  // Output packed instance buffers (written in back-to-front order)
  public readonly outCenters: Float32Array;
  public readonly outColorOpacity: Float32Array;
  public readonly outCovA: Float32Array;
  public readonly outCovB: Float32Array;

  // Last camera pose used to sort (skip redundant sorts when camera is stationary)
  private lastDirX = NaN;
  private lastDirY = NaN;
  private lastDirZ = NaN;
  private lastPosX = NaN;
  private lastPosY = NaN;
  private lastPosZ = NaN;
  private hasSorted = false;

  constructor(scene: GaussianSplatScene) {
    this.count = scene.count;
    this.srcPositions = scene.positions;

    this.srcCovA = new Float32Array(this.count * 3);
    this.srcCovB = new Float32Array(this.count * 3);
    this.srcColorOpacity = new Float32Array(this.count * 4);

    this.precomputeCovariances(scene);

    this.depths = new Float32Array(this.count);
    this.buckets = new Uint16Array(this.count);
    this.histogram = new Uint32Array(65536);
    this.sortedIndices = new Uint32Array(this.count);

    this.outCenters = new Float32Array(this.count * 3);
    this.outColorOpacity = new Float32Array(this.count * 4);
    this.outCovA = new Float32Array(this.count * 3);
    this.outCovB = new Float32Array(this.count * 3);
  }

  /**
   * Computes Σ = R * diag(s_x^2, s_y^2, s_z^2) * R^T once on scene load.
   * Stored as 6 unique floats of the symmetric 3x3 world-space covariance matrix.
   */
  private precomputeCovariances(scene: GaussianSplatScene): void {
    const { count, scales, rotations, colors, opacities } = scene;
    const covA = this.srcCovA;
    const covB = this.srcCovB;
    const colOp = this.srcColorOpacity;

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const i4 = i * 4;

      const sx = scales[i3];
      const sy = scales[i3 + 1];
      const sz = scales[i3 + 2];

      let qx = rotations[i4];
      let qy = rotations[i4 + 1];
      let qz = rotations[i4 + 2];
      let qw = rotations[i4 + 3];
      const qLen = Math.hypot(qx, qy, qz, qw);
      if (qLen > 1e-8) {
        const inv = 1 / qLen;
        qx *= inv;
        qy *= inv;
        qz *= inv;
        qw *= inv;
      } else {
        qx = 0;
        qy = 0;
        qz = 0;
        qw = 1;
      }

      // Rotation matrix R from unit quaternion (qx, qy, qz, qw)
      const xx = qx * qx;
      const yy = qy * qy;
      const zz = qz * qz;
      const xy = qx * qy;
      const xz = qx * qz;
      const yz = qy * qz;
      const wx = qw * qx;
      const wy = qw * qy;
      const wz = qw * qz;

      // M = R * S (columns scaled by sx, sy, sz)
      const m00 = (1 - 2 * (yy + zz)) * sx;
      const m01 = 2 * (xy - wz) * sy;
      const m02 = 2 * (xz + wy) * sz;

      const m10 = 2 * (xy + wz) * sx;
      const m11 = (1 - 2 * (xx + zz)) * sy;
      const m12 = 2 * (yz - wx) * sz;

      const m20 = 2 * (xz - wy) * sx;
      const m21 = 2 * (yz + wx) * sy;
      const m22 = (1 - 2 * (xx + yy)) * sz;

      // Σ = M * M^T (symmetric 3x3)
      covA[i3] = m00 * m00 + m01 * m01 + m02 * m02; // Σ_xx
      covA[i3 + 1] = m00 * m10 + m01 * m11 + m02 * m12; // Σ_xy
      covA[i3 + 2] = m00 * m20 + m01 * m21 + m02 * m22; // Σ_xz

      covB[i3] = m10 * m10 + m11 * m11 + m12 * m12; // Σ_yy
      covB[i3 + 1] = m10 * m20 + m11 * m21 + m12 * m22; // Σ_yz
      covB[i3 + 2] = m20 * m20 + m21 * m21 + m22 * m22; // Σ_zz

      colOp[i4] = colors[i3];
      colOp[i4 + 1] = colors[i3 + 1];
      colOp[i4 + 2] = colors[i3 + 2];
      colOp[i4 + 3] = opacities[i];
    }
  }

  /**
   * Checks whether the camera moved enough to warrant a re-sort, and if so runs
   * a back-to-front 16-bit counting sort and fills `out*` arrays.
   *
   * @param viewForward Camera forward unit vector in world space (pointing into the scene, i.e. `-cameraZ`).
   * @param cameraPos Camera world position.
   * @param force Force a sort even if camera did not move.
   * @returns `true` if buffers were re-sorted and need GPU re-upload.
   */
  public sortIfNeeded(
    viewForward: readonly [number, number, number],
    cameraPos: readonly [number, number, number],
    force = false,
  ): boolean {
    const fx = viewForward[0];
    const fy = viewForward[1];
    const fz = viewForward[2];
    const px = cameraPos[0];
    const py = cameraPos[1];
    const pz = cameraPos[2];

    if (!force && this.hasSorted) {
      const dotDir = fx * this.lastDirX + fy * this.lastDirY + fz * this.lastDirZ;
      const dpSq =
        (px - this.lastPosX) ** 2 + (py - this.lastPosY) ** 2 + (pz - this.lastPosZ) ** 2;
      // Threshold: ~0.4 deg rotation or 1.5 cm translation
      if (dotDir > 0.99997 && dpSq < 0.000225) {
        return false;
      }
    }

    this.lastDirX = fx;
    this.lastDirY = fy;
    this.lastDirZ = fz;
    this.lastPosX = px;
    this.lastPosY = py;
    this.lastPosZ = pz;
    this.hasSorted = true;

    const n = this.count;
    if (n === 0) return false;

    const pos = this.srcPositions;
    const depths = this.depths;

    // 1. Project every splat center onto camera forward axis
    let minD = Infinity;
    let maxD = -Infinity;
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      const d = (pos[i3] - px) * fx + (pos[i3 + 1] - py) * fy + (pos[i3 + 2] - pz) * fz;
      depths[i] = d;
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }

    // 2. Quantize into 65536 buckets in DESCENDING order (back-to-front: maxD -> bucket 0, minD -> bucket 65535)
    const hist = this.histogram;
    hist.fill(0);
    const span = maxD - minD;
    const invSpan = span > 1e-6 ? 65535 / span : 0;
    const buckets = this.buckets;

    for (let i = 0; i < n; i++) {
      // Larger depth -> smaller bucket index -> drawn FIRST (back-to-front!)
      const b = Math.min(65535, Math.max(0, ((maxD - depths[i]) * invSpan) | 0));
      buckets[i] = b;
      hist[b]++;
    }

    // 3. Exclusive prefix sum over histogram
    let sum = 0;
    for (let b = 0; b < 65536; b++) {
      const c = hist[b];
      hist[b] = sum;
      sum += c;
    }

    // 4. Scatter sorted indices
    const sorted = this.sortedIndices;
    for (let i = 0; i < n; i++) {
      const b = buckets[i];
      sorted[hist[b]++] = i;
    }

    // 5. Pack instance attribute arrays in back-to-front order
    const outCenters = this.outCenters;
    const outColOp = this.outColorOpacity;
    const outCovA = this.outCovA;
    const outCovB = this.outCovB;
    const srcCovA = this.srcCovA;
    const srcCovB = this.srcCovB;
    const srcColOp = this.srcColorOpacity;

    for (let outIdx = 0; outIdx < n; outIdx++) {
      const srcIdx = sorted[outIdx];
      const d3 = outIdx * 3;
      const s3 = srcIdx * 3;
      const d4 = outIdx * 4;
      const s4 = srcIdx * 4;

      outCenters[d3] = pos[s3];
      outCenters[d3 + 1] = pos[s3 + 1];
      outCenters[d3 + 2] = pos[s3 + 2];

      outCovA[d3] = srcCovA[s3];
      outCovA[d3 + 1] = srcCovA[s3 + 1];
      outCovA[d3 + 2] = srcCovA[s3 + 2];

      outCovB[d3] = srcCovB[s3];
      outCovB[d3 + 1] = srcCovB[s3 + 1];
      outCovB[d3 + 2] = srcCovB[s3 + 2];

      outColOp[d4] = srcColOp[s4];
      outColOp[d4 + 1] = srcColOp[s4 + 1];
      outColOp[d4 + 2] = srcColOp[s4 + 2];
      outColOp[d4 + 3] = srcColOp[s4 + 3];
    }

    return true;
  }

  public getSortedIndices(): Uint32Array {
    return this.sortedIndices;
  }
}
