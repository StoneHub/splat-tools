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
});
