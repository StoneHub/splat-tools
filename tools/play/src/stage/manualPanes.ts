import type { ColliderEntryV1, Quat4, Vec3 } from '@splat-tools/contracts';

export const MANUAL_PANE_TAG = 'manual-pane';
export const GLASS_PANE_TAG = 'glass';

export type Sr22GlassPresetKey = 'right-door' | 'left-door' | 'windscreen';

export interface ManualPaneFromPointsOptions {
  id: string;
  label: string;
  /** Full pane thickness in meters (default 0.028 m so thin cloth never tunnels). */
  thickness?: number;
  friction?: number;
  tags?: string[];
}

/**
 * Converts a right-handed 3x3 orthonormal rotation matrix (columns u, n, v)
 * into a unit quaternion `[qx, qy, qz, qw]`.
 */
export function basisToQuaternion(u: Vec3, n: Vec3, v: Vec3): Quat4 {
  // Matrix elements m[row][col], where col 0 = u, col 1 = n, col 2 = v
  const m00 = u[0], m01 = n[0], m02 = v[0];
  const m10 = u[1], m11 = n[1], m12 = v[1];
  const m20 = u[2], m21 = n[2], m22 = v[2];

  const trace = m00 + m11 + m22;
  let x = 0;
  let y = 0;
  let z = 0;
  let w = 1;

  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    w = 0.25 * s;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }

  const len = Math.hypot(x, y, z, w) || 1;
  return [x / len, y / len, z / len, w / len];
}

/**
 * Builds a thin oriented box collider (`ColliderEntryV1`) spanning the parallelogram
 * defined by 3 clicked corner points:
 * - `p0`: origin corner on the window frame
 * - `p1`: adjacent corner defining the pane's local +X width edge (`p1 - p0`)
 * - `p2`: adjacent corner defining the pane's local +Z span edge (`p2 - p0`)
 *
 * The resulting pane is centered at `p0 + 0.5*(p1 - p0) + 0.5*(p2 - p0)` with
 * local +Y aligned to the surface normal (`u × v`), `receivesShadow: false`,
 * `occludesFloorShadow: false`, and `tags: ['manual-pane', 'glass', ...]`.
 */
export function buildOrientedPaneFromPoints(
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  options: ManualPaneFromPointsOptions
): ColliderEntryV1 {
  const e1: Vec3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const e2: Vec3 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];

  const len1 = Math.hypot(e1[0], e1[1], e1[2]);
  if (len1 < 0.02) {
    throw new Error('Pane points p0 and p1 are too close (< 2 cm)');
  }
  const u: Vec3 = [e1[0] / len1, e1[1] / len1, e1[2] / len1];

  // Orthogonalize e2 against u so the oriented box covers p0..p1..p2 cleanly
  const proj = e2[0] * u[0] + e2[1] * u[1] + e2[2] * u[2];
  const e2Ortho: Vec3 = [e2[0] - proj * u[0], e2[1] - proj * u[1], e2[2] - proj * u[2]];
  const len2 = Math.hypot(e2Ortho[0], e2Ortho[1], e2Ortho[2]);
  if (len2 < 0.02) {
    throw new Error('Pane points p0, p1, p2 are nearly collinear (< 2 cm height)');
  }
  const v: Vec3 = [e2Ortho[0] / len2, e2Ortho[1] / len2, e2Ortho[2] / len2];

  // Right-handed basis (u, n, v): local Y = n = v × u (so u × n = v -> det([u, n, v]) = +1!)
  let nx = v[1] * u[2] - v[2] * u[1];
  let ny = v[2] * u[0] - v[0] * u[2];
  let nz = v[0] * u[1] - v[1] * u[0];
  const nLen = Math.hypot(nx, ny, nz) || 1;
  nx /= nLen;
  ny /= nLen;
  nz /= nLen;
  const n: Vec3 = [nx, ny, nz];

  // Center of the spanned rectangle (including any skew projection along u)
  const center: Vec3 = [
    p0[0] + 0.5 * (e1[0] + e2[0]),
    p0[1] + 0.5 * (e1[1] + e2[1]),
    p0[2] + 0.5 * (e1[2] + e2[2])
  ];

  // Expand half-width slightly if e2 had tangential shear so all 3 clicked points lie inside the pane
  const halfWidth = Math.max(0.03, 0.5 * (len1 + Math.abs(proj)));
  const halfDepth = Math.max(0.03, 0.5 * len2);
  const halfThickness = Math.max(0.008, 0.5 * (options.thickness ?? 0.028));

  const rotation = basisToQuaternion(u, n, v);
  const tagSet = new Set<string>([MANUAL_PANE_TAG, GLASS_PANE_TAG, ...(options.tags ?? [])]);

  return {
    id: options.id,
    label: options.label,
    kind: 'box',
    position: [
      Number(center[0].toFixed(4)),
      Number(center[1].toFixed(4)),
      Number(center[2].toFixed(4))
    ],
    rotation: [
      Number(rotation[0].toFixed(5)),
      Number(rotation[1].toFixed(5)),
      Number(rotation[2].toFixed(5)),
      Number(rotation[3].toFixed(5))
    ],
    dimensions: [
      Number(halfWidth.toFixed(4)),
      Number(halfThickness.toFixed(4)),
      Number(halfDepth.toFixed(4))
    ],
    friction: options.friction ?? 0.35,
    receivesShadow: false,
    occludesFloorShadow: false,
    tags: Array.from(tagSet)
  };
}

/**
 * Fitted SR-22 manual glass pane presets measured directly against `sr-22.splat`:
 * - Right & Left Gullwing Door Windows: seal only the raised transparent window panes
 *   (y ≈ 0.88..1.25 m) while leaving BOTH open cabin doorways below (y ≈ 0.56..0.82 m) open.
 * - Front Windscreen: seals the sloped acrylic windscreen between roof header and cowling.
 */
export const SR22_GLASS_PRESETS: Readonly<
  Record<
    Sr22GlassPresetKey,
    {
      readonly id: string;
      readonly label: string;
      readonly p0: Vec3;
      readonly p1: Vec3;
      readonly p2: Vec3;
      readonly thickness: number;
    }
  >
> = {
  'right-door': {
    id: 'pane-sr22-right-door-glass',
    label: 'Right Door Glass (Pane)',
    // Raised gullwing door window frame on +X side: slopes from top-inner (+0.08, 1.24) to outer-lower (+0.43, 0.89)
    p0: [0.08, 1.24, 0.45],
    p1: [0.43, 0.89, 0.45],
    p2: [0.08, 1.24, 0.94],
    thickness: 0.032
  },
  'left-door': {
    id: 'pane-sr22-left-door-glass',
    label: 'Left Door Glass (Pane)',
    // Raised gullwing door window frame on -X side: slopes from outer-lower (-0.79, 0.89) to top-inner (-0.42, 1.24)
    p0: [-0.79, 0.89, 0.45],
    p1: [-0.42, 1.24, 0.45],
    p2: [-0.79, 0.89, 0.94],
    thickness: 0.032
  },
  windscreen: {
    id: 'pane-sr22-windscreen-glass',
    label: 'Front Windscreen (Pane)',
    // Sloped windscreen from upper roof header (y=0.97, z=0.82) down-forward to glare shield (y=0.79, z=1.16)
    p0: [-0.42, 0.97, 0.82],
    p1: [0.10, 0.97, 0.82],
    p2: [-0.42, 0.79, 1.16],
    thickness: 0.032
  }
};

export function createSr22GlassPane(preset: Sr22GlassPresetKey): ColliderEntryV1 {
  const cfg = SR22_GLASS_PRESETS[preset];
  return buildOrientedPaneFromPoints(cfg.p0, cfg.p1, cfg.p2, {
    id: cfg.id,
    label: cfg.label,
    thickness: cfg.thickness,
    friction: 0.32,
    tags: [`sr22-${preset}`]
  });
}

export function isManualPaneEntry(entry: { tags?: readonly string[] }): boolean {
  return Boolean(entry.tags?.includes(MANUAL_PANE_TAG));
}
