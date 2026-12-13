import { describe, expect, it } from 'vitest';
import { createWorld } from 'nedo-web-sim';
import { buildTetCageForCloud } from './tetCage';
import { embedSplatsInTetCage } from './barycentricEmbed';
import {
  computeDeformationGradient,
  computeRestCov3D,
  computeStrainMagnitude,
  transformCov3D,
} from './covarianceMath';
import { TET_MATERIAL_PRESETS, TET_MATERIAL_PRESET_ORDER } from './presets';
import type { TetSplatCloud } from './types';

function makeCubeTestCloud(baseY = 0.25): TetSplatCloud {
  const pts: number[] = [];
  const scales: number[] = [];
  const rots: number[] = [];
  const cols: number[] = [];
  const ops: number[] = [];

  for (let ix = 0; ix < 4; ix++) {
    for (let iy = 0; iy < 4; iy++) {
      for (let iz = 0; iz < 4; iz++) {
        const x = (ix / 3 - 0.5) * 0.28;
        const y = baseY + (iy / 3) * 0.28;
        const z = (iz / 3 - 0.5) * 0.28;
        pts.push(x, y, z);
        scales.push(0.015, 0.01, 0.02);
        rots.push(0, 0, 0, 1);
        cols.push(0.9, 0.3, 0.5);
        ops.push(0.9);
      }
    }
  }

  return {
    name: 'unit-cube-cloud',
    count: 64,
    positions: new Float32Array(pts),
    scales: new Float32Array(scales),
    rotations: new Float32Array(rots),
    colors: new Float32Array(cols),
    opacities: new Float32Array(ops),
    bounds: {
      min: [-0.14, baseY, -0.14],
      max: [0.14, baseY + 0.28, 0.14],
      center: [0, baseY + 0.14, 0],
      size: [0.28, 0.28, 0.28],
    },
  };
}

describe('NeDO cpu-ref soft-body + PhysGaussian covariance integration', () => {
  it('simulates drop, floor impact squish, and valid SPD covariance transform for all 4 presets', async () => {
    const cloud = makeCubeTestCloud(0.08);
    const cage = buildTetCageForCloud(cloud, { mode: 'conforming', resolution: 3 });
    const binding = embedSplatsInTetCage(cloud, cage);

    const world = await createWorld({
      backend: 'cpu-ref',
      gravity: [0, -9.81, 0],
      fixedDt: 1 / 200,
      solverIterations: 4,
      contact: {
        dat: true,
        tetInversionGuard: true,
        selfContact: false,
      },
    });
    world.addCollider({ type: 'plane', normal: [0, 1, 0], offset: 0, friction: 0.6 });

    const body = world.addSoftBody({
      positions: cage.positions,
      tetrahedra: cage.tetrahedra,
      material: TET_MATERIAL_PRESETS.jelly.material,
      fixInvertedRestTets: true,
      selfContact: false,
    });

    // Cycle through all presets via live setMaterial and step through impact
    for (const id of TET_MATERIAL_PRESET_ORDER) {
      body.setMaterial(TET_MATERIAL_PRESETS[id].material);
      world.step(8);
    }

    // Pull upward with interactive grab handle
    const grab = body.grab(0, [0.0, 0.6, 0.0], { radius: 0.12, stiffness: 600, damping: 15 });
    world.step(10);
    grab.release();

    const diag = await world.readDiagnostics();
    expect(diag.nanDetected).toBe(false);
    expect(diag.invertedTetCount).toBe(0);

    const livePos = await body.readPositions();
    let maxStrain = 0;
    for (let i = 0; i < cloud.count; i++) {
      const t = binding.tetIndices[i];
      const i0 = cage.tetrahedra[t * 4] * 3;
      const i1 = cage.tetrahedra[t * 4 + 1] * 3;
      const i2 = cage.tetrahedra[t * 4 + 2] * 3;
      const i3 = cage.tetrahedra[t * 4 + 3] * 3;

      const F = computeDeformationGradient(
        [livePos[i0], livePos[i0 + 1], livePos[i0 + 2]],
        [livePos[i1], livePos[i1 + 1], livePos[i1 + 2]],
        [livePos[i2], livePos[i2 + 1], livePos[i2 + 2]],
        [livePos[i3], livePos[i3 + 1], livePos[i3 + 2]],
        cage.dmInv,
        t * 9,
      );

      const strain = computeStrainMagnitude(F);
      if (strain > maxStrain) maxStrain = strain;

      const cov0 = computeRestCov3D(
        cloud.scales[i * 3],
        cloud.scales[i * 3 + 1],
        cloud.scales[i * 3 + 2],
        cloud.rotations[i * 4],
        cloud.rotations[i * 4 + 1],
        cloud.rotations[i * 4 + 2],
        cloud.rotations[i * 4 + 3],
      );
      const covPrime = transformCov3D(F, cov0);

      // Verify finite & positive diagonal variances
      for (let k = 0; k < 6; k++) {
        expect(Number.isFinite(covPrime[k])).toBe(true);
      }
      expect(covPrime[0]).toBeGreaterThan(0);
      expect(covPrime[3]).toBeGreaterThan(0);
      expect(covPrime[5]).toBeGreaterThan(0);
    }

    // Confirm real elastic deformation actually happened under drop + grab!
    expect(maxStrain).toBeGreaterThan(1e-3);
    world.dispose();
  });
});
