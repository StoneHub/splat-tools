import { describe, expect, it } from 'vitest';
import type { ClothMeshData, ClothSplatCloud } from './types';
import {
  buildClothSplatBindings,
  computeCov3DFromQuatScale,
  computeSmoothVertexNormals,
  deformSplatCpuRef,
} from './clothBinding';
import { applyClothTearStroke } from './tearing';

function makeQuadClothMesh(): ClothMeshData {
  // 2x2 vertices (2 triangles) on XY plane z = 0
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
    1, 1, 0,
  ]);
  const triangles = new Uint32Array([
    0, 1, 2,
    1, 3, 2,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    0, 1,
    1, 1,
  ]);
  return {
    positions,
    triangles,
    uvs,
    vertexCount: 4,
    triangleCount: 2,
    pinnedVertices: [0, 2],
  };
}

describe('clothBinding math (barycentric + F = Ds * Dm_inv + Σ\' = F Σ Fᵀ + relight)', () => {
  it('preserves rest center, covariance, and color identically when undeformed', () => {
    const mesh = makeQuadClothMesh();
    const cloud: ClothSplatCloud = {
      count: 1,
      positions: new Float32Array([0.25, 0.25, 0.015]),
      scales: new Float32Array([0.04, 0.02, 0.005]),
      rotations: new Float32Array([0, 0, 0, 1]),
      colors: new Float32Array([0.8, 0.3, 0.2]),
      opacities: new Float32Array([0.92]),
    };

    const bindings = buildClothSplatBindings(cloud, mesh);
    const restNormals = computeSmoothVertexNormals(mesh.positions, mesh.triangles);
    const def = deformSplatCpuRef(bindings, 0, mesh.positions, restNormals, mesh.triangles, {
      relightStrength: 1.0,
      scaleBoost: 1.0,
    });

    expect(def.position[0]).toBeCloseTo(0.25, 5);
    expect(def.position[1]).toBeCloseTo(0.25, 5);
    expect(def.position[2]).toBeCloseTo(0.015, 5);

    // Diagonal rest covariance diag(0.04^2, 0.02^2, 0.005^2)
    expect(def.cov3d[0]).toBeCloseTo(0.04 * 0.04, 7);
    expect(def.cov3d[1]).toBeCloseTo(0, 7);
    expect(def.cov3d[2]).toBeCloseTo(0, 7);
    expect(def.cov3d[3]).toBeCloseTo(0.02 * 0.02, 7);
    expect(def.cov3d[4]).toBeCloseTo(0, 7);
    expect(def.cov3d[5]).toBeCloseTo(0.005 * 0.005, 7);

    // Normal-delta relighting ratio at rest must be identically 1.0
    expect(def.color[0]).toBeCloseTo(0.8, 5);
    expect(def.color[1]).toBeCloseTo(0.3, 5);
    expect(def.color[2]).toBeCloseTo(0.2, 5);
  });

  it('transforms position and anisotropic covariance exactly under 90° rigid rotation about Y', () => {
    const mesh = makeQuadClothMesh();
    const cloud: ClothSplatCloud = {
      count: 1,
      positions: new Float32Array([0.25, 0.25, 0.02]),
      scales: new Float32Array([0.05, 0.02, 0.006]),
      rotations: new Float32Array([0, 0, 0, 1]),
      colors: new Float32Array([0.5, 0.5, 0.5]),
      opacities: new Float32Array([0.9]),
    };

    const bindings = buildClothSplatBindings(cloud, mesh);

    // Rotate mesh +90° around Y: (x, y, z) -> (z, y, -x), then translate by (1, 2, 3)
    const defPos = new Float32Array(mesh.positions.length);
    for (let v = 0; v < mesh.vertexCount; v++) {
      const x = mesh.positions[v * 3];
      const y = mesh.positions[v * 3 + 1];
      const z = mesh.positions[v * 3 + 2];
      defPos[v * 3] = z + 1;
      defPos[v * 3 + 1] = y + 2;
      defPos[v * 3 + 2] = -x + 3;
    }
    const defNorm = computeSmoothVertexNormals(defPos, mesh.triangles);

    const def = deformSplatCpuRef(bindings, 0, defPos, defNorm, mesh.triangles, {
      relightStrength: 0,
      scaleBoost: 1,
    });

    // Expected rotated + translated position of (0.25, 0.25, 0.02): (1.02, 2.25, 2.75)
    expect(def.position[0]).toBeCloseTo(1.02, 5);
    expect(def.position[1]).toBeCloseTo(2.25, 5);
    expect(def.position[2]).toBeCloseTo(2.75, 5);

    // Under +90° Y rotation, local X axis maps to -Z, local Z axis maps to +X
    // So c00' should equal sz^2, c11' = sy^2, c22' = sx^2!
    expect(def.cov3d[0]).toBeCloseTo(0.006 * 0.006, 7);
    expect(def.cov3d[1]).toBeCloseTo(0, 7);
    expect(def.cov3d[2]).toBeCloseTo(0, 7);
    expect(def.cov3d[3]).toBeCloseTo(0.02 * 0.02, 7);
    expect(def.cov3d[4]).toBeCloseTo(0, 7);
    expect(def.cov3d[5]).toBeCloseTo(0.05 * 0.05, 7);
  });

  it('stretches and shears covariance via Σ\' = F Σ0 Fᵀ under in-plane deformation', () => {
    const mesh = makeQuadClothMesh();
    const cloud: ClothSplatCloud = {
      count: 1,
      positions: new Float32Array([0.2, 0.2, 0]),
      scales: new Float32Array([0.03, 0.03, 0.005]),
      rotations: new Float32Array([0, 0, 0, 1]),
      colors: new Float32Array([0.6, 0.6, 0.6]),
      opacities: new Float32Array([0.95]),
    };

    const bindings = buildClothSplatBindings(cloud, mesh);

    // Apply in-plane stretch 2x along X and shear x' = 2x + 0.5y
    const defPos = new Float32Array(mesh.positions.length);
    for (let v = 0; v < mesh.vertexCount; v++) {
      const x = mesh.positions[v * 3];
      const y = mesh.positions[v * 3 + 1];
      defPos[v * 3] = 2 * x + 0.5 * y;
      defPos[v * 3 + 1] = y;
      defPos[v * 3 + 2] = 0;
    }
    const defNorm = computeSmoothVertexNormals(defPos, mesh.triangles);
    const def = deformSplatCpuRef(bindings, 0, defPos, defNorm, mesh.triangles, { relightStrength: 0 });

    // Analytic F = [[2, 0.5, 0], [0, 1, 0], [0, 0, 1]], Σ0 = diag(r^2, r^2, t^2)
    // F Σ0 Fᵀ = [[(4 + 0.25)r^2, 0.5 r^2, 0], [0.5 r^2, r^2, 0], [0, 0, t^2]]
    const r2 = 0.03 * 0.03;
    const t2 = 0.005 * 0.005;
    expect(def.cov3d[0]).toBeCloseTo(4.25 * r2, 7);
    expect(def.cov3d[1]).toBeCloseTo(0.5 * r2, 7);
    expect(def.cov3d[3]).toBeCloseTo(1.0 * r2, 7);
    expect(def.cov3d[5]).toBeCloseTo(t2, 7);
  });

  it('modulates brightness cleanly via normal-delta relighting when a fold turns toward/away from key light', () => {
    const mesh = makeQuadClothMesh();
    const cloud: ClothSplatCloud = {
      count: 1,
      positions: new Float32Array([0.25, 0.25, 0]),
      scales: new Float32Array([0.02, 0.02, 0.005]),
      rotations: new Float32Array([0, 0, 0, 1]),
      colors: new Float32Array([0.5, 0.5, 0.5]),
      opacities: new Float32Array([0.9]),
    };

    const bindings = buildClothSplatBindings(cloud, mesh);
    const keyLight: [number, number, number] = [0, 1, 0];
    const fillLight: [number, number, number] = [0, 0, -1];

    // Turn normal straight into the +Y key light vs pointing down (-Y)
    const brightNorms = new Float32Array(mesh.vertexCount * 3);
    const darkNorms = new Float32Array(mesh.vertexCount * 3);
    for (let v = 0; v < mesh.vertexCount; v++) {
      brightNorms[v * 3 + 1] = 1;
      darkNorms[v * 3 + 1] = -1;
    }

    const bright = deformSplatCpuRef(bindings, 0, mesh.positions, brightNorms, mesh.triangles, {
      relightStrength: 1.0,
      keyLightDir: keyLight,
      fillLightDir: fillLight,
    });
    const dark = deformSplatCpuRef(bindings, 0, mesh.positions, darkNorms, mesh.triangles, {
      relightStrength: 1.0,
      keyLightDir: keyLight,
      fillLightDir: fillLight,
    });

    expect(bright.color[0]).toBeGreaterThan(0.55);
    expect(dark.color[0]).toBeLessThan(0.45);
    expect(bright.color[0]).toBeGreaterThan(dark.color[0]);
  });

  it('produces symmetric positive-definite covariance from quaternion + scale', () => {
    const cov = new Float32Array(6);
    computeCov3DFromQuatScale(0.25, -0.5, 0.35, 0.75, 0.04, 0.015, 0.004, cov);
    expect(cov[0]).toBeGreaterThan(0);
    expect(cov[3]).toBeGreaterThan(0);
    expect(cov[5]).toBeGreaterThan(0);
    // Determinant must equal (sx * sy * sz)^2
    const det =
      cov[0] * (cov[3] * cov[5] - cov[4] * cov[4]) -
      cov[1] * (cov[1] * cov[5] - cov[4] * cov[2]) +
      cov[2] * (cov[1] * cov[4] - cov[3] * cov[2]);
    const expectedDet = (0.04 * 0.015 * 0.004) ** 2;
    expect(det).toBeCloseTo(expectedDet, 12);
  });
});

describe('applyClothTearStroke (topology-preserving seam duplication)', () => {
  it('duplicates seam vertices while keeping triangle count & indices intact', () => {
    // 3x3 vertex grid (8 triangles) spanning x in [0, 2], y in [0, 2]
    const positions = new Float32Array([
      0, 0, 0,  1, 0, 0,  2, 0, 0,
      0, 1, 0,  1, 1, 0,  2, 1, 0,
      0, 2, 0,  1, 2, 0,  2, 2, 0,
    ]);
    const triangles = new Uint32Array([
      0, 1, 3,  1, 4, 3,
      1, 2, 4,  2, 5, 4,
      3, 4, 6,  4, 7, 6,
      4, 5, 7,  5, 8, 7,
    ]);
    const uvs = new Float32Array(9 * 2);
    const velocities = new Float32Array(9 * 3);

    // Slice vertically down x = 1 (cut plane normal = [1, 0, 0])
    const res = applyClothTearStroke(
      {
        restPositions: positions,
        currentPositions: new Float32Array(positions),
        currentVelocities: velocities,
        triangles,
        uvs,
        pinnedVertices: [6, 7, 8],
      },
      [1, 0.2, 0],
      [1, 1.8, 0],
      [1, 0, 0],
      0.25,
    );

    expect(res.didTear).toBe(true);
    expect(res.duplicatedVertices).toBeGreaterThanOrEqual(2);
    // Triangle count is strictly unchanged so every splat's triIndex remains 100% valid!
    expect(res.state.triangles.length).toBe(triangles.length);
    expect(res.state.currentPositions.length / 3).toBe(9 + res.duplicatedVertices);

    // Verify left-side triangle (x < 1) and right-side triangle (x > 1) no longer share center vertex 4
    const leftTriVerts = [res.state.triangles[3], res.state.triangles[4], res.state.triangles[5]];
    const rightTriVerts = [res.state.triangles[6], res.state.triangles[7], res.state.triangles[8]];
    expect(leftTriVerts).toContain(4);
    expect(rightTriVerts).not.toContain(4);
  });
});
