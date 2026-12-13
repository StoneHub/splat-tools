import { describe, expect, it } from 'vitest';
import {
  evaluateFlightClearance,
  queryPointClearance,
  validateColliderDocument,
  type FlightDocumentV1
} from '@splat-tools/contracts';
import { buildColliderDocumentFromSplat, extractSplatCollisionHull } from './collisionHull';

/** Deterministic synthetic sphere of Gaussian splats centered at (0, 1.2, 0), radius 0.65m. */
function makeSyntheticSplatSphere(): {
  count: number;
  positions: Float32Array;
  scales: Float32Array;
  opacities: Float32Array;
} {
  const pts: number[] = [];
  const scales: number[] = [];
  const opacities: number[] = [];
  const r = 0.65;
  const cy = 1.2;
  const step = 0.12;
  for (let x = -r; x <= r; x += step) {
    for (let y = -r; y <= r; y += step) {
      for (let z = -r; z <= r; z += step) {
        if (x * x + y * y + z * z <= r * r) {
          pts.push(x, cy + y, z);
          scales.push(0.08, 0.08, 0.08);
          opacities.push(0.9);
        }
      }
    }
  }
  return {
    count: pts.length / 3,
    positions: Float32Array.from(pts),
    scales: Float32Array.from(scales),
    opacities: Float32Array.from(opacities)
  };
}

describe('extractSplatCollisionHull & buildColliderDocumentFromSplat', () => {
  it('extracts a watertight outward-CCW hull and valid colliders.json v1 from a splat cloud', () => {
    const cloud = makeSyntheticSplatSphere();
    const hull = extractSplatCollisionHull(cloud, { voxelSize: 0.1, minY: 0.1 });
    expect(hull.vertexCount).toBeGreaterThan(20);
    expect(hull.triangleCount).toBeGreaterThan(40);
    // Sphere of r=0.65 has volume ~1.15 m^3; extracted watertight hull should be positive and in ballpark
    expect(hull.signedVolume).toBeGreaterThan(0.5);
    expect(hull.signedVolume).toBeLessThan(2.5);

    const { document } = buildColliderDocumentFromSplat(cloud, {
      voxelSize: 0.1,
      minY: 0.1,
      name: 'synthetic-orb',
      sceneFile: 'orb.splat'
    });
    const validation = validateColliderDocument(document);
    expect(validation.ok).toBe(true);

    // Center of extracted sphere should register as INSIDE the trimesh collider
    const centerQuery = queryPointClearance([0, 1.2, 0], document);
    expect(centerQuery.inside).toBe(true);
    expect(centerQuery.nearestColliderId).toBe('splat-hull');

    // Camera loop slicing through the orb at radius 0.4m, height 1.2m must fail clearance
    const badFlight: FlightDocumentV1 = {
      version: 1,
      duration: 6,
      track: { circle: { center: [0, 0], radius: 0.4 } },
      height: { mode: 'aboveGround', value: 1.2 }
    };
    expect(evaluateFlightClearance(badFlight, document, { samples: 36 }).ok).toBe(false);

    // Camera loop outside at radius 2.5m, height 1.2m must pass clearance
    const goodFlight: FlightDocumentV1 = {
      version: 1,
      duration: 6,
      track: { circle: { center: [0, 0], radius: 2.5 } },
      height: { mode: 'aboveGround', value: 1.2 }
    };
    expect(evaluateFlightClearance(goodFlight, document, { samples: 36 }).ok).toBe(true);
  });

  it('seals a bounded window opening when closingRadiusMeters > 0 while leaving it open at 0', () => {
    // Build a 1.0m x 1.0m solid vertical wall frame centered at (0, 1.0, 0) with a 0.24m x 0.24m
    // transparent glass aperture in the middle!
    const pts: number[] = [];
    const scales: number[] = [];
    const opacities: number[] = [];
    for (let x = -0.5; x <= 0.5; x += 0.05) {
      for (let y = 0.5; y <= 1.5; y += 0.05) {
        if (Math.abs(x) < 0.12 && Math.abs(y - 1.0) < 0.12) continue; // clear glass hole
        for (let z = -0.04; z <= 0.04; z += 0.04) {
          pts.push(x, y, z);
          scales.push(0.035, 0.035, 0.035);
          opacities.push(0.95);
        }
      }
    }
    const frameCloud = {
      count: pts.length / 3,
      positions: Float32Array.from(pts),
      scales: Float32Array.from(scales),
      opacities: Float32Array.from(opacities)
    };

    const unclosed = buildColliderDocumentFromSplat(frameCloud, {
      voxelSize: 0.06,
      minY: 0.1,
      blurPasses: 1,
      closingRadiusMeters: 0
    });
    const closed = buildColliderDocumentFromSplat(frameCloud, {
      voxelSize: 0.06,
      minY: 0.1,
      blurPasses: 1,
      closingRadiusMeters: 0.12
    });

    // Center of glass opening [0, 1.0, 0] is OUTSIDE when closing=0 and INSIDE when closing=0.12m!
    expect(queryPointClearance([0, 1.0, 0], unclosed.document).inside).toBe(false);
    expect(queryPointClearance([0, 1.0, 0], closed.document).inside).toBe(true);
  });
});

it('does not erode the outer extents when closing four cells of internal gaps', () => {
  const cloud = makeSyntheticSplatSphere();
  const base = extractSplatCollisionHull(cloud, {voxelSize: .05});
  const sealed = extractSplatCollisionHull(cloud, {voxelSize: .05, closingRadiusMeters: .2});
  for (let axis=0; axis<3; axis++) {
    expect(sealed.bounds.min[axis]).toBeLessThanOrEqual(base.bounds.min[axis]+.025);
    expect(sealed.bounds.max[axis]).toBeGreaterThanOrEqual(base.bounds.max[axis]-.025);
  }
});
