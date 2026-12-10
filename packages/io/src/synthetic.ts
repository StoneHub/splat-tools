import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import { applySim3, invertSim3 } from './sim3';
import { SH_C0, SH_COEFFS_PER_CHANNEL, type ShDegree } from './sh';

export interface SyntheticLandmarkSpec {
  id: string;
  label: string;
  target: Vec3;
  source: Vec3;
}

export interface SyntheticAlignmentPair {
  targetBytes: Uint8Array;
  sourceBytes: Uint8Array;
  knownSourceToTarget: Sim3Transform;
  landmarks: SyntheticLandmarkSpec[];
}

export interface SyntheticSplatPoint {
  position: Vec3;
  rgb: [number, number, number];
  opacity?: number;
  scale?: Vec3;
  rot?: [number, number, number, number];
  shRest?: number[];
}

export function buildBinaryPly(points: readonly SyntheticSplatPoint[], shDegree: ShDegree = 0): Uint8Array {
  const restCount = SH_COEFFS_PER_CHANNEL[shDegree] * 3;
  const props = [
    'x', 'y', 'z',
    'f_dc_0', 'f_dc_1', 'f_dc_2',
    ...Array.from({ length: restCount }, (_, i) => `f_rest_${i}`),
    'opacity',
    'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3'
  ];
  const headerText = [
    'ply',
    'format binary_little_endian 1.0',
    'comment splat-tools synthetic fixture',
    `element vertex ${points.length}`,
    ...props.map(p => `property float ${p}`),
    'end_header'
  ].join('\n') + '\n';

  const headerBytes = new TextEncoder().encode(headerText);
  const stride = props.length * 4;
  const output = new Uint8Array(headerBytes.byteLength + points.length * stride);
  output.set(headerBytes, 0);
  const view = new DataView(output.buffer);

  points.forEach((pt, idx) => {
    let off = headerBytes.byteLength + idx * stride;
    const write = (v: number) => {
      view.setFloat32(off, v, true);
      off += 4;
    };
    write(pt.position[0]);
    write(pt.position[1]);
    write(pt.position[2]);
    write((pt.rgb[0] - 0.5) / SH_C0);
    write((pt.rgb[1] - 0.5) / SH_C0);
    write((pt.rgb[2] - 0.5) / SH_C0);
    for (let i = 0; i < restCount; i += 1) {
      write(pt.shRest?.[i] ?? 0);
    }
    const alpha = Math.min(0.999, Math.max(0.001, pt.opacity ?? 0.95));
    write(Math.log(alpha / (1 - alpha)));
    const scale = pt.scale ?? [-2.8, -2.8, -2.8];
    write(scale[0]);
    write(scale[1]);
    write(scale[2]);
    const rot = pt.rot ?? [1, 0, 0, 0];
    write(rot[0]);
    write(rot[1]);
    write(rot[2]);
    write(rot[3]);
  });

  return output;
}

/**
 * Creates a compact, deterministic synthetic Target + Source 3DGS PLY pair
 * with known ground-truth Sim3 transform (rotation + scale + translation) and 4 landmarks.
 */
export function createSyntheticAlignmentPair(shDegree: ShDegree = 1): SyntheticAlignmentPair {
  const knownSourceToTarget: Sim3Transform = {
    scale: 1.25,
    rotation: [
      [0.8660254037844387, 0, 0.5],
      [0, 1, 0],
      [-0.5, 0, 0.8660254037844387]
    ],
    translation: [1.4, -0.35, 0.85]
  };
  const targetToSource = invertSim3(knownSourceToTarget);

  const sharedTowers: Array<{ id: string; label: string; pos: Vec3; rgb: [number, number, number] }> = [
    { id: 'A', label: 'Red tower', pos: [-2.4, 1.1, -1.8], rgb: [0.95, 0.2, 0.2] },
    { id: 'B', label: 'Green tower', pos: [2.6, 0.9, -1.5], rgb: [0.18, 0.9, 0.35] },
    { id: 'C', label: 'Blue tower', pos: [2.1, 1.4, 2.3], rgb: [0.2, 0.45, 0.98] },
    { id: 'D', label: 'Gold tower', pos: [-2.2, 0.7, 2.1], rgb: [0.98, 0.82, 0.15] }
  ];

  const restCount = SH_COEFFS_PER_CHANNEL[shDegree] * 3;
  const makeSh = (seed: number) =>
    Array.from({ length: restCount }, (_, i) => Math.sin(seed * 1.7 + i * 0.5) * 0.12);

  const targetPts: SyntheticSplatPoint[] = [];
  const sourcePts: SyntheticSplatPoint[] = [];

  // Shared floor grid (XZ plane) + asymmetric wings so overlap is visually obvious
  for (let gx = -5; gx <= 5; gx += 1) {
    for (let gz = -4; gz <= 4; gz += 1) {
      const x = gx * 0.65;
      const z = gz * 0.65;
      const checker = (gx + gz) % 2 === 0;
      const rgb: [number, number, number] = checker ? [0.76, 0.82, 0.88] : [0.22, 0.27, 0.34];
      const pTarget: Vec3 = [x, 0, z];
      if (gx <= 3) {
        targetPts.push({ position: pTarget, rgb, shRest: makeSh(gx * 11 + gz) });
      }
      if (gx >= -3) {
        sourcePts.push({ position: applySim3(targetToSource, pTarget), rgb, shRest: makeSh(gx * 11 + gz) });
      }
    }
  }

  // Landmark tower clusters
  for (let t = 0; t < sharedTowers.length; t += 1) {
    const tower = sharedTowers[t];
    for (let h = 0; h <= 4; h += 1) {
      const pTarget: Vec3 = [tower.pos[0], (tower.pos[1] * h) / 4, tower.pos[2]];
      targetPts.push({ position: pTarget, rgb: tower.rgb, shRest: makeSh(100 + t * 10 + h) });
      sourcePts.push({
        position: applySim3(targetToSource, pTarget),
        rgb: tower.rgb,
        shRest: makeSh(100 + t * 10 + h)
      });
    }
  }

  const landmarks: SyntheticLandmarkSpec[] = sharedTowers.map(t => ({
    id: t.id,
    label: t.label,
    target: t.pos,
    source: applySim3(targetToSource, t.pos)
  }));

  return {
    targetBytes: buildBinaryPly(targetPts, shDegree),
    sourceBytes: buildBinaryPly(sourcePts, shDegree),
    knownSourceToTarget,
    landmarks
  };
}
