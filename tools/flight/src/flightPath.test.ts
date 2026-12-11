import { describe, it, expect } from 'vitest';
import {
  buildPresetPoints,
  simplifyClosedStroke,
  sampleClosedCatmullRomXZ,
  evaluateCameraPose,
  buildFlightDocumentFromDraft,
  computeAutoLiftHeight,
  type FlightPresetId
} from './flightPath';
import {
  validateFlightDocument,
  type ColliderDocumentV1,
  type FlightDocumentV1
} from '@splat-tools/contracts';

describe('buildPresetPoints', () => {
  it.each<FlightPresetId>(['orbit', 'figure8', 'lowpass'])('generates >= 8 closed-loop points for %s', (preset) => {
    const points = buildPresetPoints(preset);
    expect(points.length).toBeGreaterThanOrEqual(8);
    expect(points[0]).not.toEqual(points[points.length - 1]); // Distinct loop vertices (closed topologically)
    points.forEach((p) => {
      expect(p).toHaveLength(2);
      expect(Number.isFinite(p[0])).toBe(true);
      expect(Number.isFinite(p[1])).toBe(true);
    });
  });

  it('orbit preset matches validateFlightDocument structure', () => {
    const points = buildPresetPoints('orbit');
    const draft = {
      name: 'Test Orbit',
      points,
      heightMeters: 2.5,
      durationSec: 12,
      lookMode: 'subject' as const,
      lookTarget: [0, 1.25, 0] as [number, number, number]
    };
    const doc = buildFlightDocumentFromDraft(draft);
    const result = validateFlightDocument(doc);
    expect(result.ok).toBe(true);
  });
});

describe('simplifyClosedStroke', () => {
  it('returns >= 4 finite points for a freehand stroke', () => {
    const raw: Array<[number, number]> = [];
    for (let i = 0; i < 100; i++) {
      const t = (i / 100) * 2 * Math.PI;
      raw.push([Math.cos(t) + Math.random() * 0.1, Math.sin(t) + Math.random() * 0.1]);
    }
    const simplified = simplifyClosedStroke(raw, 0.05, 16);
    expect(simplified.length).toBeGreaterThanOrEqual(4);
    expect(simplified.length).toBeLessThanOrEqual(16);
    simplified.forEach((p) => {
      expect(Number.isFinite(p[0])).toBe(true);
      expect(Number.isFinite(p[1])).toBe(true);
    });
  });

  it('removes near-duplicate consecutive vertices', () => {
    const raw: Array<[number, number]> = [
      [0, 0],
      [0.001, 0.001], // near-duplicate
      [1, 0],
      [1.002, 0.002], // near-duplicate
      [1, 1],
      [0, 1]
    ];
    const simplified = simplifyClosedStroke(raw, 0.01, 10);
    expect(simplified.length).toBeLessThan(raw.length);
  });
});

describe('sampleClosedCatmullRomXZ', () => {
  it('produces C1-continuous path at s=0 and s=0.999', () => {
    const points: Array<[number, number]> = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1]
    ];

    // Evaluate near s=0 and s=1-ε
    const p0 = sampleClosedCatmullRomXZ(points, 0);
    const p1 = sampleClosedCatmullRomXZ(points, 0.999);

    // Should be close (continuity)
    const dist = Math.hypot(p0[0] - p1[0], p0[1] - p1[1]);
    expect(dist).toBeLessThan(0.1);

    // All points finite
    expect(Number.isFinite(p0[0])).toBe(true);
    expect(Number.isFinite(p0[1])).toBe(true);
    expect(Number.isFinite(p1[0])).toBe(true);
    expect(Number.isFinite(p1[1])).toBe(true);
  });

  it('handles fewer than 3 points gracefully', () => {
    const points: Array<[number, number]> = [[0, 0]];
    const result = sampleClosedCatmullRomXZ(points, 0.5);
    expect(result).toEqual([0, 0]);
  });
});

describe('evaluateCameraPose', () => {
  const circleFlight: FlightDocumentV1 = {
    version: 1,
    duration: 10,
    track: {
      circle: {
        center: [0, 0],
        radius: 4.2
      }
    },
    height: {
      mode: 'aboveGround',
      value: 2.0
    },
    look: {
      mode: 'subject',
      target: [0, 1, 0]
    }
  };

  const pointsFlight: FlightDocumentV1 = {
    version: 1,
    duration: 10,
    track: {
      points: [
        [4, 0],
        [0, 4],
        [-4, 0],
        [0, -4]
      ],
      closed: true
    },
    height: {
      mode: 'aboveGround',
      value: 2.5
    },
    look: {
      mode: 'ahead',
      lead: 0.2
    }
  };

  it('evaluates circle track at s=0 and s=0.5', () => {
    const pose0 = evaluateCameraPose(circleFlight, 0, 0);
    const pose05 = evaluateCameraPose(circleFlight, 0.5, 0);

    expect(pose0.position).toHaveLength(3);
    expect(pose0.lookAt).toHaveLength(3);
    expect(Number.isFinite(pose0.position[0])).toBe(true);
    expect(Number.isFinite(pose0.position[1])).toBe(true);
    expect(Number.isFinite(pose0.position[2])).toBe(true);

    // At s=0 and s=0.5, should be on opposite sides of circle
    const dist0 = Math.hypot(pose0.position[0], pose0.position[2]);
    const dist05 = Math.hypot(pose05.position[0], pose05.position[2]);
    expect(Math.abs(dist0 - 4.2)).toBeLessThan(0.5); // Radius check
    expect(Math.abs(dist05 - 4.2)).toBeLessThan(0.5);
  });

  it('evaluates points track with ahead look mode', () => {
    const pose = evaluateCameraPose(pointsFlight, 0.25, 0);
    expect(pose.position).toHaveLength(3);
    expect(pose.lookAt).toHaveLength(3);
    expect(Number.isFinite(pose.position[0])).toBe(true);
    expect(Number.isFinite(pose.lookAt[0])).toBe(true);
  });
});

describe('buildFlightDocumentFromDraft', () => {
  it('builds a valid flight document', () => {
    const draft = {
      name: 'Test Flight',
      points: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1]
      ] as Array<[number, number]>,
      heightMeters: 2.0,
      durationSec: 15,
      lookMode: 'subject' as const,
      lookTarget: [0.5, 1, 0.5] as [number, number, number],
      fov: 60
    };

    const doc = buildFlightDocumentFromDraft(draft);
    expect(doc.version).toBe(1);
    expect(doc.name).toBe('Test Flight');
    expect(doc.duration).toBe(15);
    expect('points' in doc.track && doc.track.points.length).toBe(4);
    expect(doc.height.value).toBe(2.0);
    expect(doc.look?.mode).toBe('subject');

    const validation = validateFlightDocument(doc);
    expect(validation.ok).toBe(true);
  });
});

describe('computeAutoLiftHeight', () => {
  it('lifts a path clipping a box collider above it', () => {
    const flight: FlightDocumentV1 = {
      version: 1,
      duration: 10,
      track: {
        points: [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 2]
        ],
        closed: true
      },
      height: {
        mode: 'aboveGround',
        value: 0.5 // Low height, will clip box
      },
      look: {
        mode: 'subject',
        target: [1, 1, 1]
      }
    };

    const colliders: ColliderDocumentV1 = {
      version: 1,
      colliders: [
        {
          id: 'wing-box',
          label: 'Wing Box Collider',
          kind: 'box',
          position: [1, 0.8, 1], // Center of box at y=0.8
          dimensions: [1.5, 0.3, 0.5], // Half-extents
          friction: 0.5,
          locked: false
        }
      ]
    };

    const result = computeAutoLiftHeight(flight, colliders, 0.35);
    expect(result.report.ok).toBe(true); // Should be lifted to safety
    expect(result.lifted).toBe(true);
    expect(result.safeHeight).toBeGreaterThan(0.5);
    expect(result.report.violations.length).toBe(0);
  });

  it('returns original height if already safe', () => {
    const flight: FlightDocumentV1 = {
      version: 1,
      duration: 10,
      track: {
        points: [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 2]
        ],
        closed: true
      },
      height: {
        mode: 'aboveGround',
        value: 5.0 // Safe height
      },
      look: {
        mode: 'subject',
        target: [1, 1, 1]
      }
    };

    const colliders: ColliderDocumentV1 = {
      version: 1,
      colliders: [
        {
          id: 'ground',
          label: 'Ground Plane',
          kind: 'plane',
          position: [0, 0, 0],
          dimensions: [100, 0, 100]
        }
      ]
    };

    const result = computeAutoLiftHeight(flight, colliders, 0.35);
    expect(result.lifted).toBe(false);
    expect(result.safeHeight).toBe(5.0);
  });
});
