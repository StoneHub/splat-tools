import { describe, expect, it } from 'vitest';
import { validateTetMesh } from 'nedo-web-sim';
import { createProceduralTetSplat } from './proceduralSplats';
import {
  computeDeformationGradient,
  computeRestCov3D,
  computeStrainMagnitude,
  detMat3,
  invertMat3,
  mat3FromQuat,
  mulMat3,
  transformCov3D,
} from './covarianceMath';
import { buildTetCageForCloud, finalizeTetCage } from './tetCage';
import {
  computeBarycentric4,
  embedSplatsInTetCage,
  projectToSimplex4,
} from './barycentricEmbed';
import type { TetSplatCloud } from './types';

function makeTestCloud(points: [number, number, number][]): TetSplatCloud {
  const count = points.length;
  const positions = new Float32Array(count * 3);
  const scales = new Float32Array(count * 3);
  const rotations = new Float32Array(count * 4);
  const colors = new Float32Array(count * 3);
  const opacities = new Float32Array(count);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const [x, y, z] = points[i];
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
    scales[i * 3] = 0.01;
    scales[i * 3 + 1] = 0.02;
    scales[i * 3 + 2] = 0.005;
    rotations[i * 4 + 3] = 1;
    colors[i * 3] = 0.8;
    colors[i * 3 + 1] = 0.4;
    colors[i * 3 + 2] = 0.2;
    opacities[i] = 0.9;
    minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
  }

  return {
    name: 'test',
    count,
    positions,
    scales,
    rotations,
    colors,
    opacities,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      center: [0.5 * (minX + maxX), 0.5 * (minY + maxY), 0.5 * (minZ + maxZ)],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    },
  };
}

describe('continuum & covariance math', () => {
  it('inverts column-major 3x3 matrices accurately (A * A^-1 = I)', () => {
    const A = new Float32Array([
      2, 1, -1,
      0, 3, 2,
      1, -2, 4,
    ]);
    const invA = new Float32Array(9);
    const det = invertMat3(A, invA);
    expect(det).toBeCloseTo(detMat3(A), 6);
    expect(Math.abs(det)).toBeGreaterThan(1);

    const I = mulMat3(A, invA);
    const expected = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    for (let k = 0; k < 9; k++) {
      expect(I[k]).toBeCloseTo(expected[k], 5);
    }
  });

  it('computes exact deformation gradient F = Ds * Dm_inv for arbitrary affine maps', () => {
    const restPos = new Float32Array([
      0.1, 0.2, 0.3,
      0.5, 0.2, 0.3,
      0.1, 0.7, 0.3,
      0.1, 0.2, 0.9,
    ]);
    const tets = new Uint32Array([0, 1, 2, 3]);
    const cage = finalizeTetCage(restPos, tets);

    // Apply known affine deformation x' = A * x + b
    const A = new Float32Array([
      1.3, 0.2, -0.1,
      -0.15, 0.8, 0.25,
      0.05, -0.1, 1.15,
    ]);
    const applyA = (idx: number): [number, number, number] => {
      const x = restPos[idx * 3];
      const y = restPos[idx * 3 + 1];
      const z = restPos[idx * 3 + 2];
      return [
        A[0] * x + A[3] * y + A[6] * z + 1.5,
        A[1] * x + A[4] * y + A[7] * z - 0.7,
        A[2] * x + A[5] * y + A[8] * z + 0.3,
      ];
    };

    const F = computeDeformationGradient(
      applyA(0),
      applyA(1),
      applyA(2),
      applyA(3),
      cage.dmInv,
      0,
    );

    for (let k = 0; k < 9; k++) {
      expect(F[k]).toBeCloseTo(A[k], 5);
    }
  });

  it('transforms 3D covariance Σ\' = F Σ0 Fᵀ identically for pure rotation & scaling', () => {
    // 90 deg rotation around Z: q = (0, 0, sin(pi/4), cos(pi/4))
    const q = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    const R = mat3FromQuat(q[0], q[1], q[2], q[3]);
    expect(computeStrainMagnitude(R)).toBeCloseTo(0, 6);

    // Anisotropic rest splat aligned with X: sx=0.05, sy=0.01, sz=0.02
    const cov0 = computeRestCov3D(0.05, 0.01, 0.02, 0, 0, 0, 1);
    expect(cov0[0]).toBeCloseTo(0.0025, 8);
    expect(cov0[3]).toBeCloseTo(0.0001, 8);
    expect(cov0[5]).toBeCloseTo(0.0004, 8);

    // After 90 deg rotation around Z, X variance swaps to Y variance!
    const covRot = transformCov3D(R, cov0);
    expect(covRot[0]).toBeCloseTo(0.0001, 7);
    expect(covRot[1]).toBeCloseTo(0, 7);
    expect(covRot[3]).toBeCloseTo(0.0025, 7);
    expect(covRot[5]).toBeCloseTo(0.0004, 7);

    // Uniform scale by 2x scales covariance by 4x
    const S2 = new Float32Array([2, 0, 0, 0, 2, 0, 0, 0, 2]);
    const covScaled = transformCov3D(S2, cov0);
    for (let k = 0; k < 6; k++) {
      expect(covScaled[k]).toBeCloseTo(cov0[k] * 4, 7);
    }
  });

  it('builds valid conforming tet cage and reconstructs rest splat positions via 4D barycentric weights', () => {
    const pts: [number, number, number][] = [];
    // Torus-like ring of splats (tests non-convex pruning + single component)
    for (let i = 0; i < 600; i++) {
      const a = (i / 600) * Math.PI * 2;
      const b = ((i * 37) % 100) / 100 * Math.PI * 2;
      const R = 0.16;
      const r = 0.055;
      pts.push([
        (R + r * Math.cos(b)) * Math.cos(a),
        0.5 + r * Math.sin(b),
        (R + r * Math.cos(b)) * Math.sin(a),
      ]);
    }

    const cloud = makeTestCloud(pts);
    const cage = buildTetCageForCloud(cloud, { mode: 'conforming', resolution: 5 });

    const validation = validateTetMesh(cage.positions, cage.tetrahedra);
    expect(validation.valid).toBe(true);
    expect(cage.tetCount).toBeGreaterThan(0);
    for (let t = 0; t < cage.tetCount; t++) {
      expect(cage.restVolumes[t]).toBeGreaterThan(0);
    }

    const binding = embedSplatsInTetCage(cloud, cage);
    expect(binding.outsideCount).toBe(0);

    // Every splat's barycentric weights reconstruct its exact rest position
    let maxErr = 0;
    for (let i = 0; i < cloud.count; i++) {
      const t = binding.tetIndices[i];
      const w0 = binding.baryWeights[i * 4];
      const w1 = binding.baryWeights[i * 4 + 1];
      const w2 = binding.baryWeights[i * 4 + 2];
      const w3 = binding.baryWeights[i * 4 + 3];
      expect(w0 + w1 + w2 + w3).toBeCloseTo(1, 5);
      expect(Math.min(w0, w1, w2, w3)).toBeGreaterThanOrEqual(-1e-5);

      const i0 = cage.tetrahedra[t * 4] * 3;
      const i1 = cage.tetrahedra[t * 4 + 1] * 3;
      const i2 = cage.tetrahedra[t * 4 + 2] * 3;
      const i3 = cage.tetrahedra[t * 4 + 3] * 3;
      const rx = w0 * cage.positions[i0] + w1 * cage.positions[i1] + w2 * cage.positions[i2] + w3 * cage.positions[i3];
      const ry = w0 * cage.positions[i0 + 1] + w1 * cage.positions[i1 + 1] + w2 * cage.positions[i2 + 1] + w3 * cage.positions[i3 + 1];
      const rz = w0 * cage.positions[i0 + 2] + w1 * cage.positions[i1 + 2] + w2 * cage.positions[i2 + 2] + w3 * cage.positions[i3 + 2];

      const err = Math.hypot(
        rx - cloud.positions[i * 3],
        ry - cloud.positions[i * 3 + 1],
        rz - cloud.positions[i * 3 + 2],
      );
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(1e-5);
  });

  it('projects out-of-simplex weights cleanly onto probability 3-simplex', () => {
    const p = projectToSimplex4(1.4, -0.5, 0.2, -0.1);
    expect(p[0] + p[1] + p[2] + p[3]).toBeCloseTo(1, 6);
    expect(Math.min(...p)).toBeGreaterThanOrEqual(0);

    // Direct single-tet barycentric check
    const cage = finalizeTetCage(
      new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
      new Uint32Array([0, 1, 2, 3]),
    );
    const w = computeBarycentric4(0.2, 0.3, 0.1, cage, 0);
    expect(w[0]).toBeCloseTo(0.4, 6);
    expect(w[1]).toBeCloseTo(0.2, 6);
    expect(w[2]).toBeCloseTo(0.3, 6);
    expect(w[3]).toBeCloseTo(0.1, 6);
  });

  it('embeds all 4 procedural 3DGS objects cleanly into conforming tet cages with 0 outliers', () => {
    for (const id of ['gummy-bear', 'jelly-torus', 'marbled-orb', 'layered-cube'] as const) {
      const cloud = createProceduralTetSplat(id, { targetCount: 4000, baseY: 0.45 });
      const cage = buildTetCageForCloud(cloud, { mode: 'conforming', resolution: 5 });
      expect(validateTetMesh(cage.positions, cage.tetrahedra).valid).toBe(true);

      const binding = embedSplatsInTetCage(cloud, cage);
      expect(binding.outsideCount).toBe(0);
    }
  });
});
