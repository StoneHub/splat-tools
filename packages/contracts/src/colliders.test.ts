import { describe, expect, it } from 'vitest';
import {
  decodeTrimeshBuffers,
  encodeTrimeshBuffers,
  evaluateFlightClearance,
  queryColliderSignedDistance,
  queryPointClearance,
  validateColliderDocument,
  type ColliderDocumentV1,
  type FlightDocumentV1
} from './index';

/** Outward-CCW unit cube centered at origin with side length 2 ([-1, 1]^3). */
function makeUnitCubeMesh(): { positions: Float32Array; indices: Uint32Array } {
  const positions = new Float32Array([
    -1, -1, -1, // 0
     1, -1, -1, // 1
     1,  1, -1, // 2
    -1,  1, -1, // 3
    -1, -1,  1, // 4
     1, -1,  1, // 5
     1,  1,  1, // 6
    -1,  1,  1  // 7
  ]);
  const indices = new Uint32Array([
    0, 2, 1, 0, 3, 2, // -Z
    4, 5, 6, 4, 6, 7, // +Z
    0, 4, 7, 0, 7, 3, // -X
    1, 2, 6, 1, 6, 5, // +X
    0, 1, 5, 0, 5, 4, // -Y
    3, 7, 6, 3, 6, 2  // +Y
  ]);
  return { positions, indices };
}

function makeSr22SampleColliders(): ColliderDocumentV1 {
  const cube = makeUnitCubeMesh();
  const encoded = encodeTrimeshBuffers(cube.positions, cube.indices);
  return {
    version: 1,
    name: 'cirrus-sr22-n211cm',
    _note: 'Sample proxy collider layout around Cirrus SR-22 on grass strip',
    scene: {
      file: 'sr-22.splat',
      upAxis: 'Y',
      units: 'meters'
    },
    colliders: [
      {
        id: 'ground',
        label: 'Grass Strip Floor',
        kind: 'plane',
        position: [0, 0, 0],
        dimensions: [20, 0, 20],
        friction: 0.7,
        locked: true,
        receivesShadow: true,
        tags: ['ground']
      },
      {
        id: 'sr22-wings',
        label: 'SR-22 Main Wing Span',
        kind: 'box',
        position: [0, 0.85, 0.15],
        rotationY: 0,
        dimensions: [4.2, 0.22, 0.65],
        friction: 0.45,
        receivesShadow: true,
        occludesFloorShadow: true,
        tags: ['aircraft', 'wing']
      },
      {
        id: 'sr22-fuselage-hull',
        label: 'SR-22 Fuselage Trimesh',
        kind: 'trimesh',
        position: [0, 1.0, 0],
        dimensions: [0.6, 0.55, 2.4],
        friction: 0.45,
        maxQueryDist: 0.14,
        mesh: encoded,
        tags: ['aircraft', 'hull']
      }
    ]
  };
}

describe('colliders.json v1 contract', () => {
  it('validates a full multi-primitive + base64 trimesh document', () => {
    const doc = makeSr22SampleColliders();
    const res = validateColliderDocument(doc);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.colliders).toHaveLength(3);
    }
  });

  it('round-trips Float32Array and Uint32Array through base64 codec', () => {
    const cube = makeUnitCubeMesh();
    const encoded = encodeTrimeshBuffers(cube.positions, cube.indices);
    expect(encoded.vertexCount).toBe(8);
    expect(encoded.triangleCount).toBe(12);
    expect(encoded.bounds).toEqual({ min: [-1, -1, -1], max: [1, 1, 1] });

    const decoded = decodeTrimeshBuffers(encoded);
    expect(decoded).not.toBeNull();
    expect(Array.from(decoded!.positions)).toEqual(Array.from(cube.positions));
    expect(Array.from(decoded!.indices)).toEqual(Array.from(cube.indices));
  });

  it('rejects duplicate ids, unknown top-level keys, and out-of-range trimesh indices', () => {
    const bad = {
      version: 1,
      bogusField: true,
      colliders: [
        { id: 'a', label: 'A', kind: 'sphere', position: [0, 1, 0], dimensions: [1, 0, 0] },
        { id: 'a', label: 'Dup', kind: 'box', position: [0, 1, 0], dimensions: [-1, 1, 1] },
        {
          id: 'mesh',
          label: 'Bad Mesh',
          kind: 'trimesh',
          position: [0, 0, 0],
          dimensions: [1, 1, 1],
          mesh: { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 9] }
        }
      ]
    };
    const res = validateColliderDocument(bad);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes('unknown top-level field'))).toBe(true);
      expect(res.errors.some((e) => e.includes('duplicate collider id'))).toBe(true);
      expect(res.errors.some((e) => e.includes('box requires positive'))).toBe(true);
      expect(res.errors.some((e) => e.includes('exceeds vertex count'))).toBe(true);
    }
  });

  it('computes exact signed distances for primitives and watertight trimesh', () => {
    const cube = makeUnitCubeMesh();
    const trimeshCollider = {
      id: 'cube',
      label: 'Unit Cube',
      kind: 'trimesh' as const,
      position: [2, 1, 0] as [number, number, number],
      dimensions: [1, 1, 1] as [number, number, number],
      mesh: encodeTrimeshBuffers(cube.positions, cube.indices)
    };
    // Center of cube at (2, 1, 0) -> inside by 1.0 m
    expect(queryColliderSignedDistance([2, 1, 0], trimeshCollider)).toBeCloseTo(-1.0, 5);
    // Outside along +X at (4.5, 1, 0) -> outside by 1.5 m
    expect(queryColliderSignedDistance([4.5, 1, 0], trimeshCollider)).toBeCloseTo(1.5, 5);

    // Rotated box (90 deg around Y): local halfX=2 becomes world Z half-extent 2
    const rotBox = {
      id: 'rot-box',
      label: 'Rotated Box',
      kind: 'box' as const,
      position: [0, 0, 0] as [number, number, number],
      rotationY: Math.PI / 2,
      dimensions: [2, 0.5, 0.25] as [number, number, number]
    };
    expect(queryColliderSignedDistance([0, 0, 1.5], rotBox)).toBeLessThan(0);
    expect(queryColliderSignedDistance([1.5, 0, 0], rotBox)).toBeCloseTo(1.25, 5);

    // Horizontal capsule along X
    const cap = {
      id: 'cap',
      label: 'Rail',
      kind: 'capsule' as const,
      position: [0, 2, 0] as [number, number, number],
      dimensions: [0.2, 1.0, 0] as [number, number, number]
    };
    expect(queryColliderSignedDistance([1.5, 2, 0], cap)).toBeCloseTo(0.3, 5);
  });

  it('evaluates flight.json camera paths against SR-22 colliders (safe vs clipping)', () => {
    const colliders = makeSr22SampleColliders();

    const safeOrbit: FlightDocumentV1 = {
      version: 1,
      name: 'sr22-safe-orbit',
      duration: 12,
      track: { circle: { center: [0, 0], radius: 6.5 } },
      height: { mode: 'aboveGround', value: 1.5 }
    };
    const safeReport = evaluateFlightClearance(safeOrbit, colliders, { minClearance: 0.35, samples: 72 });
    expect(safeReport.ok).toBe(true);
    expect(safeReport.violations).toHaveLength(0);
    expect(safeReport.minClearanceFound).toBeGreaterThan(1.0);

    // Tight low orbit that slices straight through the SR-22 wings and fuselage
    const clippingOrbit: FlightDocumentV1 = {
      version: 1,
      name: 'sr22-wing-clip',
      duration: 8,
      track: { circle: { center: [0, 0], radius: 2.0 } },
      height: { mode: 'aboveGround', value: 0.85 }
    };
    const clipReport = evaluateFlightClearance(clippingOrbit, colliders, { minClearance: 0.35, samples: 72 });
    expect(clipReport.ok).toBe(false);
    expect(clipReport.violations.length).toBeGreaterThan(0);
    expect(clipReport.violations.some((v) => v.colliderId === 'sr22-wings')).toBe(true);
    expect(clipReport.suggestedHeightDelta).toBeGreaterThan(0);

    // Point clearance helper sanity check
    const insideWing = queryPointClearance([2.0, 0.85, 0.15], colliders);
    expect(insideWing.inside).toBe(true);
    expect(insideWing.nearestColliderId).toBe('sr22-wings');
  });
});
