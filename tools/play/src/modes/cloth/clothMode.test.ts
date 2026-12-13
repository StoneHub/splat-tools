import { describe, expect, it } from 'vitest';
import { CLOTH_SCENE_PRESETS } from './presets';
import {
  buildClothSplatBindings,
  computeSmoothVertexNormals,
  deformSplatCpuRef,
  fitSplatCloudToClothBounds
} from './clothBinding';
import { generateProceduralClothSplats } from './proceduralCloth';
import { applyClothTearStroke } from './tearing';
import type { ClothMeshData, ClothSplatCloud } from './types';

function makeUnitQuadMesh(): ClothMeshData {
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    1, 1, 0,
    0, 1, 0
  ]);
  const triangles = new Uint32Array([0, 1, 2, 0, 2, 3]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  return {
    positions,
    triangles,
    uvs,
    vertexCount: 4,
    triangleCount: 2,
    pinnedVertices: [0, 3]
  };
}

describe('@splat-tools/play — Track 1 Splat-Bound Cloth math & tearing', () => {
  it('reproduces rest center and scales covariance accurately under anisotropic stretch (Σ\' = F Σ0 Fᵀ)', () => {
    const mesh = makeUnitQuadMesh();
    const cloud: ClothSplatCloud = {
      count: 1,
      positions: new Float32Array([0.5, 0.25, 0.01]),
      scales: new Float32Array([0.05, 0.02, 0.01]),
      rotations: new Float32Array([0, 0, 0, 1]),
      colors: new Float32Array([0.6, 0.3, 0.2]),
      opacities: new Float32Array([0.9])
    };

    const bindings = buildClothSplatBindings(cloud, mesh);
    const restNormals = computeSmoothVertexNormals(mesh.positions, mesh.triangles);

    // 1. Rest pose: deformed center & covariance match rest exactly
    const restRes = deformSplatCpuRef(bindings, 0, mesh.positions, restNormals, mesh.triangles, {
      relightStrength: 1.0,
      scaleBoost: 1.0
    });
    expect(restRes.position[0]).toBeCloseTo(0.5, 4);
    expect(restRes.position[1]).toBeCloseTo(0.25, 4);
    expect(restRes.position[2]).toBeCloseTo(0.01, 4);
    expect(restRes.cov3d[0]).toBeCloseTo(0.05 * 0.05, 6);
    expect(restRes.cov3d[3]).toBeCloseTo(0.02 * 0.02, 6);
    expect(restRes.cov3d[5]).toBeCloseTo(0.01 * 0.01, 6);
    // At rest normal, relight ratio is 1.0 so color is unchanged
    expect(restRes.color[0]).toBeCloseTo(0.6, 5);

    // 2. Stretch cloth 2x along X: center X doubles and cov_xx quadruples (2^2 = 4)
    const stretchedPos = new Float32Array(mesh.positions);
    for (let i = 0; i < mesh.vertexCount; i++) {
      stretchedPos[i * 3] *= 2.0;
    }
    const stretchedRes = deformSplatCpuRef(bindings, 0, stretchedPos, restNormals, mesh.triangles, {
      relightStrength: 0,
      scaleBoost: 1.0
    });
    expect(stretchedRes.position[0]).toBeCloseTo(1.0, 4);
    expect(stretchedRes.cov3d[0]).toBeCloseTo(4 * 0.05 * 0.05, 6);
    expect(stretchedRes.cov3d[3]).toBeCloseTo(0.02 * 0.02, 6);
  });

  it('modulates color brightness via normal-delta relighting as cloth folds turn toward or away from key light', () => {
    const mesh = makeUnitQuadMesh();
    const cloud: ClothSplatCloud = {
      count: 1,
      positions: new Float32Array([0.5, 0.25, 0]),
      scales: new Float32Array([0.02, 0.02, 0.01]),
      rotations: new Float32Array([0, 0, 0, 1]),
      colors: new Float32Array([0.5, 0.5, 0.5]),
      opacities: new Float32Array([0.9])
    };
    const bindings = buildClothSplatBindings(cloud, mesh);
    const keyDir: [number, number, number] = [0, 1, 0];
    const fillDir: [number, number, number] = [0, 0, -1];

    // Turn normals upward (aligned with key light) vs horizontal (grazing)
    const upNormals = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]);
    const grazingNormals = new Float32Array([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0]);

    const lit = deformSplatCpuRef(bindings, 0, mesh.positions, upNormals, mesh.triangles, {
      relightStrength: 1.0,
      keyLightDir: keyDir,
      fillLightDir: fillDir
    });
    const grazed = deformSplatCpuRef(bindings, 0, mesh.positions, grazingNormals, mesh.triangles, {
      relightStrength: 1.0,
      keyLightDir: keyDir,
      fillLightDir: fillDir
    });
    expect(lit.color[0]).toBeGreaterThan(grazed.color[0] * 1.15);
  });

  it('performs topology-preserving cloth tearing without renumbering triangle indices', () => {
    const mesh = CLOTH_SCENE_PRESETS.flag.buildMesh();
    const velocities = new Float32Array(mesh.positions.length);

    const res = applyClothTearStroke(
      {
        restPositions: mesh.positions,
        currentPositions: new Float32Array(mesh.positions),
        currentVelocities: velocities,
        triangles: mesh.triangles,
        uvs: mesh.uvs,
        pinnedVertices: mesh.pinnedVertices
      },
      [-0.3, 1.38, 0],
      [0.35, 1.38, 0],
      [0, 1, 0],
      0.08
    );

    expect(res.didTear).toBe(true);
    expect(res.duplicatedVertices).toBeGreaterThan(0);
    // Triangle count is preserved 1:1 so every bound splat's triIndex remains valid
    expect(res.state.triangles.length).toBe(mesh.triangles.length);
    expect(res.state.currentPositions.length / 3).toBe(mesh.vertexCount + res.duplicatedVertices);
    // At least some triangles now reference the newly cloned seam vertices
    let maxIdx = 0;
    for (let i = 0; i < res.state.triangles.length; i++) {
      if (res.state.triangles[i] > maxIdx) maxIdx = res.state.triangles[i];
    }
    expect(maxIdx).toBeGreaterThanOrEqual(mesh.vertexCount);
  });

  it('generates deterministic procedural woven splats and fits arbitrary imported clouds to cloth bounds', () => {
    const flagMesh = CLOTH_SCENE_PRESETS.flag.buildMesh();
    const splats = generateProceduralClothSplats(flagMesh, 'flag', { targetCount: 512, seed: 777 });
    expect(splats.count).toBe(512);
    expect(splats.triangleIndices?.length).toBe(512);
    for (let i = 0; i < splats.count; i++) {
      expect(splats.triangleIndices![i]).toBeLessThan(flagMesh.triangleCount);
      const sumBary =
        splats.barycentrics![i * 3] +
        splats.barycentrics![i * 3 + 1] +
        splats.barycentrics![i * 3 + 2];
      expect(sumBary).toBeCloseTo(1.0, 5);
    }

    // Fit an arbitrary large rotated cloud to the cloth mesh
    const rawCloud: ClothSplatCloud = {
      count: 400,
      positions: new Float32Array(400 * 3).map((_, k) => (k % 3 === 0 ? (k % 17) * 2 : (k % 13) * 0.5)),
      scales: new Float32Array(400 * 3).fill(0.2),
      rotations: new Float32Array(400 * 4).map((_, k) => (k % 4 === 3 ? 1 : 0)),
      colors: new Float32Array(400 * 3).fill(0.5),
      opacities: new Float32Array(400).fill(0.9),
      label: 'imported'
    };
    const fitted = fitSplatCloudToClothBounds(rawCloud, flagMesh, { maxSplats: 200 });
    expect(fitted.count).toBeLessThanOrEqual(200);
    const bindings = buildClothSplatBindings(fitted, flagMesh);
    expect(bindings.splatCount).toBe(fitted.count);
  });
});
