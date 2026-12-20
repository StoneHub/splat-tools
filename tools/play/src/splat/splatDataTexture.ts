import type { GaussianSplatScene } from './types';

/** RGBA32F texels per splat. */
export const SPLAT_TEXELS = 3;

/** Steps the packed opacity is quantized to (10 bits). */
const OPACITY_STEPS = 1023;
/** Largest blue stored, so it never carries into the opacity integer. */
const MAX_PACKED_BLUE = 0.9999;

export interface PackedSplatData {
  /** RGBA32F texels, `width * height * 4` floats. */
  readonly data: Float32Array;
  readonly width: number;
  readonly height: number;
  /** `log2(width)`; the shader finds a texel with a mask and a shift. */
  readonly widthShift: number;
}

/**
 * Packs the per-splat data the shader needs into one float texture, written once per scene.
 * Draw order comes from a separate index buffer, so re-sorting never touches this data.
 *
 * Three texels per splat:
 * - texel 0: center x, y, z, Σxx
 * - texel 1: Σxy, Σxz, Σyy, Σyz
 * - texel 2: Σzz, red, green, `round(opacity * 1023) + blue`
 *
 * Σ is the world-space covariance `R · diag(s²) · Rᵀ`. Colors are converted from sRGB to linear.
 *
 * @param maxTextureSize Largest texture dimension the device supports.
 */
export function packSplatData(scene: GaussianSplatScene, maxTextureSize = 8192): PackedSplatData {
  const { count, positions, scales, rotations, colors, opacities } = scene;
  const texels = Math.max(1, count * SPLAT_TEXELS);

  // 4096 wide, or wider (up to the device limit) when that would be too tall.
  const maxShift = Math.floor(Math.log2(maxTextureSize));
  let widthShift = Math.min(12, maxShift);
  while (Math.ceil(texels / (1 << widthShift)) > maxTextureSize && widthShift < maxShift) {
    widthShift++;
  }
  const width = 1 << widthShift;
  const height = Math.ceil(texels / width);
  if (width > maxTextureSize || height > maxTextureSize) {
    throw new Error(
      `${count.toLocaleString('en-US')} splats exceed what this device can draw (${Math.floor(
        (maxTextureSize * maxTextureSize) / SPLAT_TEXELS
      ).toLocaleString('en-US')}).`
    );
  }

  const data = new Float32Array(width * height * 4);

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const i4 = i * 4;
    const o = i * SPLAT_TEXELS * 4;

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

    const xx = qx * qx;
    const yy = qy * qy;
    const zz = qz * qz;
    const xy = qx * qy;
    const xz = qx * qz;
    const yz = qy * qz;
    const wx = qw * qx;
    const wy = qw * qy;
    const wz = qw * qz;

    // M = R · S (columns scaled by sx, sy, sz); Σ = M · Mᵀ
    const m00 = (1 - 2 * (yy + zz)) * sx;
    const m01 = 2 * (xy - wz) * sy;
    const m02 = 2 * (xz + wy) * sz;
    const m10 = 2 * (xy + wz) * sx;
    const m11 = (1 - 2 * (xx + zz)) * sy;
    const m12 = 2 * (yz - wx) * sz;
    const m20 = 2 * (xz - wy) * sx;
    const m21 = 2 * (yz + wx) * sy;
    const m22 = (1 - 2 * (xx + yy)) * sz;

    data[o] = positions[i3];
    data[o + 1] = positions[i3 + 1];
    data[o + 2] = positions[i3 + 2];
    data[o + 3] = m00 * m00 + m01 * m01 + m02 * m02; // Σxx

    data[o + 4] = m00 * m10 + m01 * m11 + m02 * m12; // Σxy
    data[o + 5] = m00 * m20 + m01 * m21 + m02 * m22; // Σxz
    data[o + 6] = m10 * m10 + m11 * m11 + m12 * m12; // Σyy
    data[o + 7] = m10 * m20 + m11 * m21 + m12 * m22; // Σyz

    data[o + 8] = m20 * m20 + m21 * m21 + m22 * m22; // Σzz
    data[o + 9] = srgbToLinear(colors[i3]);
    data[o + 10] = srgbToLinear(colors[i3 + 1]);
    const opacity = Math.min(1, Math.max(0, opacities[i]));
    data[o + 11] =
      Math.round(opacity * OPACITY_STEPS) + Math.min(MAX_PACKED_BLUE, srgbToLinear(colors[i3 + 2]));
  }

  return { data, width, height, widthShift };
}

function srgbToLinear(c: number): number {
  const clamped = c < 0 ? 0 : c > 1 ? 1 : c;
  return clamped <= 0.04045 ? clamped / 12.92 : Math.pow((clamped + 0.055) / 1.055, 2.4);
}
