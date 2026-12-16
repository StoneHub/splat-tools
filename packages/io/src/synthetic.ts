import type { LandmarkKind, Sim3Transform, Vec3 } from '@splat-tools/contracts';
import { addVec3, applySim3, invertSim3, scaleVec3 } from './sim3';
import {
  buildShRotationMatrices,
  rotateShRestInPlace,
  SH_C0,
  SH_COEFFS_PER_CHANNEL,
  type ShDegree
} from './sh';

export interface SyntheticLandmarkSpec {
  id: string;
  label: string;
  kind?: LandmarkKind;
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
    const scale = pt.scale ?? [-2.4, -2.4, -2.4];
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

function makeShRest(seed: number, restCount: number): number[] | undefined {
  if (restCount <= 0) return undefined;
  return Array.from({ length: restCount }, (_, i) => Math.sin(seed * 1.7 + i * 0.5) * 0.12);
}

function transformPointToSource(
  pt: SyntheticSplatPoint,
  targetToSource: Sim3Transform,
  shDegree: ShDegree,
  shMats: ReturnType<typeof buildShRotationMatrices> | null
): SyntheticSplatPoint {
  const logDelta = Math.log(targetToSource.scale);
  const baseScale = pt.scale ?? [-2.4, -2.4, -2.4];
  let rotatedSh = pt.shRest;
  if (shMats && pt.shRest && shDegree > 0) {
    const scratch = new Float32Array(pt.shRest);
    rotateShRestInPlace(scratch, shDegree, shMats);
    rotatedSh = Array.from(scratch);
  }
  return {
    position: applySim3(targetToSource, pt.position),
    rgb: pt.rgb,
    opacity: pt.opacity,
    scale: [baseScale[0] + logDelta, baseScale[1] + logDelta, baseScale[2] + logDelta],
    rot: pt.rot,
    shRest: rotatedSh
  };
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
  const shMats = shDegree > 0 ? buildShRotationMatrices(targetToSource.rotation) : null;
  const restCount = SH_COEFFS_PER_CHANNEL[shDegree] * 3;

  const sharedTowers: Array<{ id: string; label: string; pos: Vec3; rgb: [number, number, number] }> = [
    { id: 'A', label: 'Red tower', pos: [-2.4, 1.35, -1.8], rgb: [0.96, 0.22, 0.2] },
    { id: 'B', label: 'Green tower', pos: [2.6, 1.15, -1.5], rgb: [0.16, 0.92, 0.36] },
    { id: 'C', label: 'Blue tower', pos: [2.1, 1.55, 2.3], rgb: [0.2, 0.48, 0.99] },
    { id: 'D', label: 'Gold tower', pos: [-2.2, 0.95, 2.1], rgb: [0.98, 0.84, 0.16] }
  ];

  const targetPts: SyntheticSplatPoint[] = [];
  const sourcePts: SyntheticSplatPoint[] = [];

  const pushBoth = (pt: SyntheticSplatPoint, inTarget: boolean, inSource: boolean) => {
    if (inTarget) targetPts.push(pt);
    if (inSource) sourcePts.push(transformPointToSource(pt, targetToSource, shDegree, shMats));
  };

  // Shared checkerboard floor (XZ plane) + asymmetric wings so overlap is visually obvious
  const floorScale: Vec3 = [Math.log(0.115), Math.log(0.055), Math.log(0.115)];
  for (let gx = -6; gx <= 6; gx += 1) {
    for (let gz = -5; gz <= 5; gz += 1) {
      const x = gx * 0.52;
      const z = gz * 0.52;
      const checker = (gx + gz) % 2 === 0;
      const rgb: [number, number, number] = checker ? [0.78, 0.84, 0.9] : [0.22, 0.28, 0.36];
      pushBoth(
        {
          position: [x, 0, z],
          rgb,
          opacity: 0.9,
          scale: floorScale,
          shRest: makeShRest(gx * 11 + gz, restCount)
        },
        gx <= 4,
        gx >= -4
      );
    }
  }

  // Distinct target-only orange curb & violet ring + source-only cyan arch
  const accentScale: Vec3 = [Math.log(0.085), Math.log(0.085), Math.log(0.085)];
  for (let i = 0; i < 16; i += 1) {
    const t = i / 15;
    targetPts.push({
      position: [-3.4, 0.18 + (i % 3) * 0.12, -2.2 + t * 4.4],
      rgb: [0.98, 0.52, 0.14],
      opacity: 0.92,
      scale: accentScale,
      shRest: makeShRest(300 + i, restCount)
    });
    const angle = t * Math.PI * 2;
    targetPts.push({
      position: [-0.2 + Math.cos(angle) * 0.65, 0.32, -0.15 + Math.sin(angle) * 0.65],
      rgb: [0.58, 0.34, 0.98],
      opacity: 0.9,
      scale: accentScale,
      shRest: makeShRest(350 + i, restCount)
    });
    sourcePts.push(
      transformPointToSource(
        {
          position: [3.35, 0.25 + Math.sin(t * Math.PI) * 0.72, -2.1 + t * 4.2],
          rgb: [0.1, 0.88, 0.98],
          opacity: 0.92,
          scale: accentScale,
          shRest: makeShRest(400 + i, restCount)
        },
        targetToSource,
        shDegree,
        shMats
      )
    );
  }

  // Landmark tower shafts, white cap rings, and bold caps
  const shaftScale: Vec3 = [Math.log(0.095), Math.log(0.095), Math.log(0.095)];
  const ringScale: Vec3 = [Math.log(0.058), Math.log(0.058), Math.log(0.058)];
  const capScale: Vec3 = [Math.log(0.145), Math.log(0.145), Math.log(0.145)];
  for (let t = 0; t < sharedTowers.length; t += 1) {
    const tower = sharedTowers[t];
    const levels = 10;
    for (let h = 0; h <= levels; h += 1) {
      pushBoth(
        {
          position: [tower.pos[0], (tower.pos[1] * h) / levels, tower.pos[2]],
          rgb: tower.rgb,
          opacity: 0.96,
          scale: h === levels ? capScale : shaftScale,
          shRest: makeShRest(100 + t * 20 + h, restCount)
        },
        true,
        true
      );
    }
    const ringRadius = 0.2;
    for (let k = 0; k < 8; k += 1) {
      const a = (k / 8) * Math.PI * 2;
      pushBoth(
        {
          position: [
            tower.pos[0] + Math.cos(a) * ringRadius,
            tower.pos[1],
            tower.pos[2] + Math.sin(a) * ringRadius
          ],
          rgb: [0.96, 0.98, 1.0],
          opacity: 0.92,
          scale: ringScale,
          shRest: makeShRest(200 + t * 10 + k, restCount)
        },
        true,
        true
      );
    }
  }

  const landmarks: SyntheticLandmarkSpec[] = sharedTowers.map(t => ({
    id: t.id,
    label: t.label,
    kind: 'match',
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

/**
 * Creates a deterministic non-overlapping adjacent-road Stitch pair (Target before seam,
 * Source after seam) with join/direction/plane landmarks that recover the exact Sim3 transform.
 */
export function createSyntheticStitchPair(shDegree: ShDegree = 1): SyntheticAlignmentPair {
  const angle = (22 * Math.PI) / 180;
  const knownSourceToTarget: Sim3Transform = {
    scale: 1.05,
    rotation: [
      [Math.cos(angle), 0, -Math.sin(angle)],
      [0, 1, 0],
      [Math.sin(angle), 0, Math.cos(angle)]
    ],
    translation: [0.4, -0.18, 0.25]
  };
  const targetToSource = invertSim3(knownSourceToTarget);
  const shMats = shDegree > 0 ? buildShRotationMatrices(targetToSource.rotation) : null;
  const restCount = SH_COEFFS_PER_CHANNEL[shDegree] * 3;

  const stitchSpecs: Array<{
    id: string;
    label: string;
    kind: LandmarkKind;
    sourcePos: Vec3;
    rgb: [number, number, number];
  }> = [
    { id: 'A', label: 'Join seam', kind: 'join', sourcePos: [0, 0.1, 0], rgb: [0.96, 0.98, 1.0] },
    { id: 'B', label: 'Direction guide', kind: 'direction', sourcePos: [1.5, 0.1, 0], rgb: [0.1, 0.9, 1.0] },
    { id: 'C', label: 'Plane guide 1', kind: 'plane', sourcePos: [0.2, 0.1, 0.95], rgb: [0.98, 0.88, 0.14] },
    { id: 'D', label: 'Plane guide 2', kind: 'plane', sourcePos: [0.15, 0.85, 0], rgb: [0.98, 0.18, 0.78] }
  ];

  const roadScale: Vec3 = [Math.log(0.1), Math.log(0.05), Math.log(0.1)];
  const curbScale: Vec3 = [Math.log(0.085), Math.log(0.085), Math.log(0.085)];
  const markerScale: Vec3 = [Math.log(0.135), Math.log(0.135), Math.log(0.135)];

  const targetPts: SyntheticSplatPoint[] = [];
  const sourcePts: SyntheticSplatPoint[] = [];

  const lanes = [-1.0, -0.5, 0, 0.5, 1.0];
  // Source road segment: longitudinal [0..4.2] in source coordinates
  for (let step = 0; step <= 14; step += 1) {
    const lon = step * 0.3;
    for (let l = 0; l < lanes.length; l += 1) {
      const checker = (step + l) % 2 === 0;
      const rgb: [number, number, number] =
        l === 2 ? [0.92, 0.82, 0.25] : checker ? [0.68, 0.74, 0.82] : [0.22, 0.26, 0.33];
      const sourcePt: SyntheticSplatPoint = {
        position: [lon, 0, lanes[l]],
        rgb,
        opacity: 0.92,
        scale: roadScale,
        shRest: makeShRest(500 + step * 7 + l, restCount)
      };
      sourcePts.push(sourcePt);
    }
    sourcePts.push({
      position: [lon, 0.22 + (step % 3) * 0.08, -1.35],
      rgb: [0.18, 0.92, 0.42],
      opacity: 0.92,
      scale: curbScale,
      shRest: makeShRest(700 + step, restCount)
    });
  }

  // Target road segment: longitudinal [-4.2..0] in source space, mapped to target space
  const seam = knownSourceToTarget.translation;
  const forward: Vec3 = [
    knownSourceToTarget.rotation[0][0],
    knownSourceToTarget.rotation[1][0],
    knownSourceToTarget.rotation[2][0]
  ];
  const side: Vec3 = [
    knownSourceToTarget.rotation[0][2],
    knownSourceToTarget.rotation[1][2],
    knownSourceToTarget.rotation[2][2]
  ];
  const targetRoadScale: Vec3 = roadScale.map(v => v + Math.log(knownSourceToTarget.scale)) as Vec3;
  const targetCurbScale: Vec3 = curbScale.map(v => v + Math.log(knownSourceToTarget.scale)) as Vec3;
  for (let step = 0; step <= 14; step += 1) {
    const lon = -4.2 + step * 0.3;
    for (let l = 0; l < lanes.length; l += 1) {
      const checker = (step + l) % 2 === 0;
      const rgb: [number, number, number] =
        l === 2 ? [0.92, 0.82, 0.25] : checker ? [0.68, 0.74, 0.82] : [0.22, 0.26, 0.33];
      const pos = addVec3(
        addVec3(seam, scaleVec3(forward, lon * knownSourceToTarget.scale)),
        scaleVec3(side, lanes[l] * knownSourceToTarget.scale)
      );
      targetPts.push({
        position: pos,
        rgb,
        opacity: 0.92,
        scale: targetRoadScale,
        shRest: makeShRest(800 + step * 7 + l, restCount)
      });
    }
    const curbPos = addVec3(
      addVec3(seam, scaleVec3(forward, lon * knownSourceToTarget.scale)),
      scaleVec3(side, 1.35 * knownSourceToTarget.scale)
    );
    targetPts.push({
      position: [curbPos[0], curbPos[1] + 0.22 + (step % 3) * 0.08, curbPos[2]],
      rgb: [0.98, 0.5, 0.14],
      opacity: 0.92,
      scale: targetCurbScale,
      shRest: makeShRest(900 + step, restCount)
    });
  }

  // Stitch guide markers present at exact virtual correspondences
  const landmarks: SyntheticLandmarkSpec[] = stitchSpecs.map((spec, idx) => {
    const targetPos = applySim3(knownSourceToTarget, spec.sourcePos);
    const targetPt: SyntheticSplatPoint = {
      position: targetPos,
      rgb: spec.rgb,
      opacity: 0.98,
      scale: markerScale,
      shRest: makeShRest(950 + idx, restCount)
    };
    targetPts.push(targetPt);
    sourcePts.push(transformPointToSource(targetPt, targetToSource, shDegree, shMats));
    return {
      id: spec.id,
      label: spec.label,
      kind: spec.kind,
      target: targetPos,
      source: spec.sourcePos
    };
  });

  return {
    targetBytes: buildBinaryPly(targetPts, shDegree),
    sourceBytes: buildBinaryPly(sourcePts, shDegree),
    knownSourceToTarget,
    landmarks
  };
}
