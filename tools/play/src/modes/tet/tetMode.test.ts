import { describe, expect, it } from 'vitest';
import { createWorld, validateTetMesh } from 'nedo-web-sim';
import {
  computeDeformationGradient,
  computeRestCov3D,
  computeStrainMagnitude,
  detMat3,
  invertMat3,
  mat3FromQuat,
  transformCov3D
} from './covarianceMath';
import { buildTetCageForCloud } from './tetCage';
import { embedSplatsInTetCage } from './barycentricEmbed';
import { createProceduralTetSplat, normalizeTetSplatCloud } from './proceduralSplats';
import { TET_MATERIAL_PRESETS } from './presets';

describe('@splat-tools/play — Track 2 Volumetric Tet-Cage soft-body math & NeDO integration', () => {
  it('computes exact Dm_inv, deformation gradient F, rotation invariance, and PhysGaussian Σ\' = F Σ0 Fᵀ', () => {
    // Reference unit right tetrahedron
    const dm = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const dmInv = new Float32Array(9);
    expect(invertMat3(dm, dmInv)).toBeCloseTo(1, 6);

    // 90 deg rotation around Z: (1,0,0)->(0,1,0), (0,1,0)->(-1,0,0), (0,0,1)->(0,0,1)
    const Frot = computeDeformationGradient([0, 0, 0], [0, 1, 0], [-1, 0, 0], [0, 0, 1], dmInv);
    expect(detMat3(Frot)).toBeCloseTo(1, 5);
    expect(computeStrainMagnitude(Frot)).toBeCloseTo(0, 5);

    const cov0 = computeRestCov3D(0.1, 0.04, 0.02, 0, 0, 0, 1);
    const covRot = transformCov3D(Frot, cov0);
    // X and Y variances swap under 90 deg Z rotation
    expect(covRot[0]).toBeCloseTo(0.04 * 0.04, 6);
    expect(covRot[3]).toBeCloseTo(0.1 * 0.1, 6);
    expect(covRot[5]).toBeCloseTo(0.02 * 0.02, 6);

    // Uniaxial 2x stretch along X
    const Fstretch = computeDeformationGradient([0, 0, 0], [2, 0, 0], [0, 1, 0], [0, 0, 1], dmInv);
    expect(computeStrainMagnitude(Fstretch)).toBeCloseTo(3.0, 5); // |2^2 - 1| = 3
    const covStretch = transformCov3D(Fstretch, cov0);
    expect(covStretch[0]).toBeCloseTo(4 * 0.1 * 0.1, 6);
    expect(covStretch[3]).toBeCloseTo(0.04 * 0.04, 6);

    // Quaternion matrix orthogonality check
    const qR = mat3FromQuat(0, Math.SQRT1_2, 0, Math.SQRT1_2);
    expect(detMat3(qR)).toBeCloseTo(1, 5);
  });

  it('builds valid conforming Kuhn 6-tet cages and embeds procedural splats with exact rest reconstruction', () => {
    for (const id of ['gummy-bear', 'jelly-torus', 'marbled-orb', 'layered-cube'] as const) {
      const cloud = createProceduralTetSplat(id, { targetCount: 400, baseY: 0.5 });
      const cage = buildTetCageForCloud(cloud, { mode: 'conforming', resolution: 4 });

      const report = validateTetMesh(cage.positions, cage.tetrahedra);
      expect(report.valid).toBe(true);
      expect(cage.tetCount).toBeGreaterThan(0);
      for (let t = 0; t < cage.tetCount; t++) {
        expect(cage.restVolumes[t]).toBeGreaterThan(0);
      }

      const binding = embedSplatsInTetCage(cloud, cage);
      expect(binding.splatCount).toBe(cloud.count);
      expect(binding.outsideCount).toBe(0);

      for (let i = 0; i < 40; i++) {
        const t = binding.tetIndices[i];
        const w0 = binding.baryWeights[i * 4];
        const w1 = binding.baryWeights[i * 4 + 1];
        const w2 = binding.baryWeights[i * 4 + 2];
        const w3 = binding.baryWeights[i * 4 + 3];
        expect(w0 + w1 + w2 + w3).toBeCloseTo(1, 5);
        expect(Math.min(w0, w1, w2, w3)).toBeGreaterThanOrEqual(-1e-5);

        const t4 = t * 4;
        const i0 = cage.tetrahedra[t4] * 3;
        const i1 = cage.tetrahedra[t4 + 1] * 3;
        const i2 = cage.tetrahedra[t4 + 2] * 3;
        const i3 = cage.tetrahedra[t4 + 3] * 3;

        const rx =
          w0 * cage.positions[i0] +
          w1 * cage.positions[i1] +
          w2 * cage.positions[i2] +
          w3 * cage.positions[i3];
        const ry =
          w0 * cage.positions[i0 + 1] +
          w1 * cage.positions[i1 + 1] +
          w2 * cage.positions[i2 + 1] +
          w3 * cage.positions[i3 + 1];
        const rz =
          w0 * cage.positions[i0 + 2] +
          w1 * cage.positions[i1 + 2] +
          w2 * cage.positions[i2 + 2] +
          w3 * cage.positions[i3 + 2];

        expect(rx).toBeCloseTo(cloud.positions[i * 3], 4);
        expect(ry).toBeCloseTo(cloud.positions[i * 3 + 1], 4);
        expect(rz).toBeCloseTo(cloud.positions[i * 3 + 2], 4);
      }
    }
  });

  it('normalizes and downsamples imported splat clouds for volumetric tet-cage embedding', () => {
    const raw = createProceduralTetSplat('marbled-orb', { targetCount: 1000, baseY: 3.0 });
    const normalized = normalizeTetSplatCloud(raw, {
      targetExtent: 0.44,
      baseY: 0.52,
      maxSplats: 256
    });
    expect(normalized.count).toBe(256);
    expect(normalized.bounds.min[1]).toBeCloseTo(0.52, 4);
    const maxDim = Math.max(...normalized.bounds.size);
    expect(maxDim).toBeCloseTo(0.44, 3);
  });

  it('steps a volumetric jelly soft-body tet cage on NeDO cpu-ref without NaN or floor penetration', async () => {
    const cloud = createProceduralTetSplat('layered-cube', { targetCount: 200, baseY: 0.25 });
    const cage = buildTetCageForCloud(cloud, { mode: 'box', resolution: 3 });

    const world = await createWorld({
      backend: 'cpu-ref',
      gravity: [0, -9.81, 0],
      fixedDt: 1 / 300,
      solverIterations: 4,
      contact: {
        dat: true,
        tetInversionGuard: true,
        tetMinJacobian: 0.08,
        selfContact: false
      }
    });

    try {
      world.addCollider({ type: 'plane', normal: [0, 1, 0], offset: 0, friction: 0.65 });
      const body = world.addSoftBody({
        positions: cage.positions,
        tetrahedra: cage.tetrahedra,
        material: TET_MATERIAL_PRESETS.jelly.material,
        fixInvertedRestTets: true
      });

      const beforePos = await body.readPositions();
      let beforeMeanY = 0;
      for (let i = 1; i < beforePos.length; i += 3) beforeMeanY += beforePos[i];
      beforeMeanY /= cage.vertexCount;

      world.step(80);
      const afterPos = await body.readPositions();
      let afterMeanY = 0;
      let minY = Infinity;
      for (let i = 1; i < afterPos.length; i += 3) {
        const y = afterPos[i];
        expect(Number.isFinite(y)).toBe(true);
        afterMeanY += y;
        if (y < minY) minY = y;
      }
      afterMeanY /= cage.vertexCount;

      // Soft body fell under gravity and stayed above the y=0 floor plane
      expect(afterMeanY).toBeLessThan(beforeMeanY - 0.05);
      expect(minY).toBeGreaterThan(-0.02);
    } finally {
      world.dispose();
    }
  });
});
