import {
  evaluateFlightClearance,
  type ColliderDocumentV1,
  type FlightClearanceReport,
  type FlightDocumentV1,
  type Vec2,
  type Vec3
} from '@splat-tools/contracts';

export type FlightPresetId = 'orbit' | 'figure8' | 'lowpass';

/**
 * Build a closed-loop preset waypoint array for camera flight around a Cirrus SR-22.
 * Radius is approximate (meters) around [0, 0]; lowpass sweeps closer to the wing/fuselage side.
 */
export function buildPresetPoints(preset: FlightPresetId, radius = 4.2): Vec2[] {
  const r = Math.max(0.1, radius);
  const count = preset === 'lowpass' ? 16 : 24;
  const points: Vec2[] = [];

  for (let i = 0; i < count; i++) {
    const t = (i / count) * 2 * Math.PI;
    let x: number;
    let z: number;

    switch (preset) {
      case 'orbit': {
        // Simple circle at radius r
        x = r * Math.cos(t);
        z = r * Math.sin(t);
        break;
      }
      case 'figure8': {
        // Figure-8 using lemniscate of Bernoulli
        const denom = 1 + Math.sin(t) * Math.sin(t);
        x = (r * Math.cos(t) * Math.sqrt(2)) / denom;
        z = (r * Math.sin(t) * Math.cos(t) * Math.sqrt(2)) / denom;
        break;
      }
      case 'lowpass': {
        // Closer, elongated loop on the wing/fuselage side
        const wobble = 0.2 * Math.sin(3 * t);
        const rx = r * (0.7 + wobble);
        const rz = r * (0.5 - wobble * 0.5);
        x = rx * Math.cos(t);
        z = rz * Math.sin(t);
        break;
      }
    }

    points.push([x, z]);
  }

  // Ensure >= 8 points
  if (points.length < 8) {
    throw new Error(`Preset "${preset}" generated fewer than 8 points`);
  }

  return points;
}

/**
 * Ramer-Douglas-Peucker simplification for freehand strokes on a top-down XZ canvas.
 * Guarantees >= 4 finite points and removes near-duplicate consecutive vertices.
 */
export function simplifyClosedStroke(
  raw: readonly Vec2[],
  tolerance = 0.05,
  maxPoints = 24
): Vec2[] {
  if (raw.length === 0) return [[0, 0]];

  // Remove near-duplicates
  const deduped: Vec2[] = [];
  for (const p of raw) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const last = deduped[deduped.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > tolerance * 0.1) {
      deduped.push([p[0], p[1]]);
    }
  }

  // Drop closing vertex if it overlaps the start vertex on a hand-drawn closed loop
  if (
    deduped.length > 4 &&
    Math.hypot(
      deduped[deduped.length - 1][0] - deduped[0][0],
      deduped[deduped.length - 1][1] - deduped[0][1]
    ) <= tolerance * 0.5
  ) {
    deduped.pop();
  }

  if (deduped.length <= 4) return deduped.slice();

  // Ramer-Douglas-Peucker (iterative to avoid stack issues)
  type Segment = { start: number; end: number };
  const segments: Segment[] = [{ start: 0, end: deduped.length - 1 }];
  const keep = new Set<number>([0, deduped.length - 1]);

  while (segments.length > 0 && keep.size < maxPoints) {
    let maxDist = -1;
    let maxIdx = -1;
    let maxSegIdx = -1;

    for (let i = 0; i < segments.length; i++) {
      const { start, end } = segments[i];
      if (end <= start + 1) continue;

      const [x1, y1] = deduped[start];
      const [x2, y2] = deduped[end];
      const dx = x2 - x1;
      const dy = y2 - y1;
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1e-12) continue;

      for (let j = start + 1; j < end; j++) {
        const [px, py] = deduped[j];
        const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
        const projX = x1 + t * dx;
        const projY = y1 + t * dy;
        const dist = Math.hypot(px - projX, py - projY);
        if (dist > maxDist) {
          maxDist = dist;
          maxIdx = j;
          maxSegIdx = i;
        }
      }
    }

    if (maxDist > tolerance && maxIdx >= 0 && maxSegIdx >= 0) {
      keep.add(maxIdx);
      const { start, end } = segments[maxSegIdx];
      segments.splice(maxSegIdx, 1, { start, end: maxIdx }, { start: maxIdx, end });
    } else {
      break;
    }
  }

  // Deterministically ensure at least 4 points in stroke order
  if (keep.size < 4 && deduped.length >= 4) {
    for (let k = 1; k < 4 && keep.size < 4; k++) {
      const idx = Math.floor((k * (deduped.length - 1)) / 3);
      keep.add(idx);
    }
    for (let i = 0; i < deduped.length && keep.size < 4; i++) {
      keep.add(i);
    }
  }

  const sorted = Array.from(keep).sort((a, b) => a - b);
  return sorted.slice(0, Math.max(4, maxPoints)).map((i) => deduped[i]);
}

/**
 * Smooth C1 closed Catmull-Rom spline evaluation on a top-down XZ loop.
 * s is wrapped to [0, 1) for continuous camera playback.
 */
export function sampleClosedCatmullRomXZ(points: readonly Vec2[], s: number): Vec2 {
  if (points.length < 3) {
    return points[0] ?? [0, 0];
  }

  // Wrap s to [0, 1)
  const t = ((s % 1) + 1) % 1;
  const n = points.length;
  const idx = Math.floor(t * n);
  const local = t * n - idx;

  const p0 = points[(idx - 1 + n) % n];
  const p1 = points[idx];
  const p2 = points[(idx + 1) % n];
  const p3 = points[(idx + 2) % n];

  // Catmull-Rom basis
  const t2 = local * local;
  const t3 = t2 * local;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + local;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;

  const x =
    h00 * p1[0] + h10 * (p2[0] - p0[0]) * 0.5 + h01 * p2[0] + h11 * (p3[0] - p1[0]) * 0.5;
  const z =
    h00 * p1[1] + h10 * (p2[1] - p0[1]) * 0.5 + h01 * p2[1] + h11 * (p3[1] - p1[1]) * 0.5;

  return [x, z];
}

/**
 * Evaluate a smooth 3D camera pose at normalized parameter s along a flight track.
 * Handles circle (trig) and points (Catmull-Rom) tracks with subject, ahead, or keys look modes.
 */
export function evaluateCameraPose(
  flight: FlightDocumentV1,
  s: number,
  groundY = 0
): { position: Vec3; lookAt: Vec3 } {
  const t = ((s % 1) + 1) % 1;

  // Compute XZ position
  let xz: Vec2;
  if ('circle' in flight.track && flight.track.circle) {
    const { center, radius, startDeg = 0, clockwise = false } = flight.track.circle;
    const theta = ((startDeg * Math.PI) / 180) + (clockwise ? -1 : 1) * 2 * Math.PI * t;
    xz = [center[0] + radius * Math.cos(theta), center[1] + radius * Math.sin(theta)];
  } else if ('points' in flight.track && flight.track.points) {
    xz = sampleClosedCatmullRomXZ(flight.track.points, t);
  } else {
    xz = [0, 0];
  }

  // Height
  const rawH = flight.height.profile
    ? interpolateProfile(flight.height.profile, t)
    : (flight.height.value ?? 1.5);
  const y = flight.height.mode === 'aboveGround' ? groundY + rawH : rawH;
  const position: Vec3 = [xz[0], y, xz[1]];

  // LookAt target
  let lookAt: Vec3;
  const look = flight.look;

  if (!look || look.mode === 'subject') {
    // Default to aircraft center (origin at height)
    lookAt = look && 'target' in look && look.target ? look.target : [0, rawH * 0.5, 0];
  } else if (look.mode === 'ahead') {
    // Look ahead along tangent by lead amount
    const lead = look.lead ?? 0.15;
    const aheadS = (t + lead) % 1;
    let aheadXZ: Vec2;
    if ('circle' in flight.track && flight.track.circle) {
      const { center, radius, startDeg = 0, clockwise = false } = flight.track.circle;
      const theta = ((startDeg * Math.PI) / 180) + (clockwise ? -1 : 1) * 2 * Math.PI * aheadS;
      aheadXZ = [center[0] + radius * Math.cos(theta), center[1] + radius * Math.sin(theta)];
    } else if ('points' in flight.track && flight.track.points) {
      aheadXZ = sampleClosedCatmullRomXZ(flight.track.points, aheadS);
    } else {
      aheadXZ = xz;
    }
    lookAt = [aheadXZ[0], y, aheadXZ[1]];
  } else if (look.mode === 'keys' && Array.isArray(look.keys) && look.keys.length >= 2) {
    // Interpolate keyframes
    const sorted = [...look.keys].sort((a, b) => a.s - b.s);
    let prev = sorted[0];
    let next = sorted[sorted.length - 1];
    for (let i = 0; i < sorted.length - 1; i++) {
      if (t >= sorted[i].s && t < sorted[i + 1].s) {
        prev = sorted[i];
        next = sorted[i + 1];
        break;
      }
    }
    const alpha = next.s > prev.s ? (t - prev.s) / (next.s - prev.s) : 0;
    lookAt = [
      prev.target[0] + alpha * (next.target[0] - prev.target[0]),
      prev.target[1] + alpha * (next.target[1] - prev.target[1]),
      prev.target[2] + alpha * (next.target[2] - prev.target[2])
    ];
  } else {
    lookAt = [0, rawH * 0.5, 0];
  }

  return { position, lookAt };
}

/** Linear interpolation over a scalar profile (array of [s, value] pairs). */
function interpolateProfile(profile: Array<[number, number]>, s: number): number {
  if (profile.length === 0) return 0;
  if (s <= profile[0][0]) return profile[0][1];
  if (s >= profile[profile.length - 1][0]) return profile[profile.length - 1][1];

  for (let i = 0; i < profile.length - 1; i++) {
    const [s0, v0] = profile[i];
    const [s1, v1] = profile[i + 1];
    if (s >= s0 && s < s1) {
      const alpha = (s - s0) / (s1 - s0);
      return v0 + alpha * (v1 - v0);
    }
  }
  return profile[profile.length - 1][1];
}

/**
 * Build a valid FlightDocumentV1 from a draft with points, height, duration, and look settings.
 */
export function buildFlightDocumentFromDraft(draft: {
  name: string;
  points: Vec2[];
  heightMeters: number;
  durationSec: number;
  lookMode: 'subject' | 'ahead';
  lookTarget: Vec3;
  fov?: number;
}): FlightDocumentV1 {
  const doc: FlightDocumentV1 = {
    version: 1,
    name: draft.name.trim() || 'Flight',
    duration: Math.max(0.1, draft.durationSec),
    track: {
      points: draft.points,
      closed: true
    },
    height: {
      mode: 'aboveGround',
      value: Math.max(0.1, draft.heightMeters)
    },
    look:
      draft.lookMode === 'ahead'
        ? { mode: 'ahead', lead: 0.15 }
        : { mode: 'subject', target: draft.lookTarget }
  };

  if (draft.fov !== undefined && Number.isFinite(draft.fov) && draft.fov >= 5 && draft.fov <= 150) {
    doc.fov = draft.fov;
  }

  return doc;
}

/**
 * Iteratively lift flight height until clearance is satisfied (at most 5 steps).
 * Uses evaluateFlightClearance to check for violations and suggests height adjustments.
 */
export function computeAutoLiftHeight(
  flight: FlightDocumentV1,
  colliders: ColliderDocumentV1,
  minClearance = 0.35
): { safeHeight: number; lifted: boolean; report: FlightClearanceReport } {
  if (!flight.height || !('value' in flight.height) || flight.height.value === undefined) {
    // Cannot lift without a scalar height value
    const report = evaluateFlightClearance(flight, colliders, { minClearance });
    return { safeHeight: 0, lifted: false, report };
  }

  let currentHeight = flight.height.value;
  let report = evaluateFlightClearance(flight, colliders, { minClearance });
  let iterations = 0;
  const maxIterations = 5;

  while (!report.ok && iterations < maxIterations) {
    const delta = report.suggestedHeightDelta;
    if (delta <= 0) break; // No upward suggestion

    currentHeight += delta;
    const liftedFlight: FlightDocumentV1 = {
      ...flight,
      height: {
        ...flight.height,
        value: currentHeight
      }
    };
    report = evaluateFlightClearance(liftedFlight, colliders, { minClearance });
    iterations++;
  }

  const lifted = currentHeight !== flight.height.value;
  return { safeHeight: currentHeight, lifted, report };
}

// Re-export for validation parity in tests

