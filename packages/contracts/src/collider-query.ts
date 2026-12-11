import {
  decodeTrimeshBuffers,
  resolveColliderQuaternion,
  type ColliderDocumentV1,
  type ColliderEntryV1,
  type Quat4
} from './colliders';
import type { FlightDocumentV1, ScalarProfile } from './flight';
import type { Vec2, Vec3 } from './math';

export interface PointClearanceResult {
  /** Signed distance (meters) to the closest collider. Negative means inside a collider. */
  clearance: number;
  nearestColliderId: string | null;
  nearestColliderLabel: string | null;
  inside: boolean;
}

export interface FlightClearanceViolation {
  /** Normalized loop parameter s in [0, 1). */
  s: number;
  position: Vec3;
  clearance: number;
  penetration: number;
  colliderId: string;
  colliderLabel: string;
}

export interface FlightClearanceReport {
  ok: boolean;
  minClearanceRequired: number;
  minClearanceFound: number;
  sampleCount: number;
  violations: FlightClearanceViolation[];
  /** Suggested positive Y lift (meters) if violations occur, else 0. */
  suggestedHeightDelta: number;
}

interface PreparedTrimesh {
  positions: Float32Array;
  indices: Uint32Array;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

const trimeshCache = new WeakMap<object, PreparedTrimesh | null>();

function getPreparedTrimesh(collider: ColliderEntryV1): PreparedTrimesh | null {
  if (!collider.mesh) return null;
  if (trimeshCache.has(collider.mesh)) {
    return trimeshCache.get(collider.mesh) ?? null;
  }
  const decoded = decodeTrimeshBuffers(collider.mesh);
  if (!decoded || decoded.positions.length === 0 || decoded.indices.length === 0) {
    trimeshCache.set(collider.mesh, null);
    return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const pos = decoded.positions;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i];
    const y = pos[i + 1];
    const z = pos[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const prepared: PreparedTrimesh = {
    positions: pos,
    indices: decoded.indices,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ
  };
  trimeshCache.set(collider.mesh, prepared);
  return prepared;
}

/** Rotates vector v by the inverse (conjugate) of unit quaternion q = [qx, qy, qz, qw]. */
function rotateByInverseQuat(v: Vec3, q: Quat4): Vec3 {
  const qx = -q[0];
  const qy = -q[1];
  const qz = -q[2];
  const qw = q[3];
  const vx = v[0];
  const vy = v[1];
  const vz = v[2];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  // v' = v + qw * t + cross(q.xyz, t)
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx)
  ];
}

function toColliderLocal(point: Vec3, collider: ColliderEntryV1): Vec3 {
  const rel: Vec3 = [
    point[0] - collider.position[0],
    point[1] - collider.position[1],
    point[2] - collider.position[2]
  ];
  const q = resolveColliderQuaternion(collider);
  return rotateByInverseQuat(rel, q);
}

/** Exact squared distance from point P to triangle (A, B, C) (Ericson, Real-Time Collision Detection). */
function pointTriangleDistanceSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    return apx * apx + apy * apy + apz * apz;
  }

  const bpx = px - bx;
  const bpy = py - by;
  const bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    return bpx * bpx + bpy * bpy + bpz * bpz;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = px - (ax + v * abx);
    const dy = py - (ay + v * aby);
    const dz = pz - (az + v * abz);
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx;
  const cpy = py - cy;
  const cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    return cpx * cpx + cpy * cpy + cpz * cpz;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = px - (ax + w * acx);
    const dy = py - (ay + w * acy);
    const dz = pz - (az + w * acz);
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const dx = px - (bx + w * (cx - bx));
    const dy = py - (by + w * (cy - by));
    const dz = pz - (bz + w * (cz - bz));
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const dx = px - (ax + abx * v + acx * w);
  const dy = py - (ay + aby * v + acy * w);
  const dz = pz - (az + abz * v + acz * w);
  return dx * dx + dy * dy + dz * dz;
}

/** Ray-triangle parity test (+X ray with slight deterministic skew to avoid edge grazing). */
function isPointInsideTrimesh(px: number, py: number, pz: number, mesh: PreparedTrimesh): boolean {
  if (
    px < mesh.minX ||
    px > mesh.maxX ||
    py < mesh.minY ||
    py > mesh.maxY ||
    pz < mesh.minZ ||
    pz > mesh.maxZ
  ) {
    return false;
  }
  const dx = 1.0;
  const dy = 1.13e-4;
  const dz = -7.31e-5;
  const { positions, indices } = mesh;
  let hits = 0;

  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;

    const ax = positions[ia];
    const ay = positions[ia + 1];
    const az = positions[ia + 2];
    const e1x = positions[ib] - ax;
    const e1y = positions[ib + 1] - ay;
    const e1z = positions[ib + 2] - az;
    const e2x = positions[ic] - ax;
    const e2y = positions[ic + 1] - ay;
    const e2z = positions[ic + 2] - az;

    // Moller-Trumbore
    const hx = dy * e2z - dz * e2y;
    const hy = dz * e2x - dx * e2z;
    const hz = dx * e2y - dy * e2x;
    const a = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(a) < 1e-10) continue;

    const f = 1 / a;
    const sx = px - ax;
    const sy = py - ay;
    const sz = pz - az;
    const u = f * (sx * hx + sy * hy + sz * hz);
    if (u < 0 || u > 1) continue;

    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;
    const v = f * (dx * qx + dy * qy + dz * qz);
    if (v < 0 || u + v > 1) continue;

    const t = f * (e2x * qx + e2y * qy + e2z * qz);
    if (t > 1e-9) hits++;
  }

  return (hits & 1) === 1;
}

/**
 * Exact signed distance (meters) from a world-space point to a single `ColliderEntryV1`.
 * Positive outside, zero on the surface, negative inside.
 */
export function queryColliderSignedDistance(point: Vec3, collider: ColliderEntryV1): number {
  const [d0, d1, d2] = collider.dimensions;
  switch (collider.kind) {
    case 'plane':
      return point[1] - collider.position[1];

    case 'sphere': {
      const dx = point[0] - collider.position[0];
      const dy = point[1] - collider.position[1];
      const dz = point[2] - collider.position[2];
      return Math.hypot(dx, dy, dz) - d0;
    }

    case 'box': {
      const local = toColliderLocal(point, collider);
      const qx = Math.abs(local[0]) - d0;
      const qy = Math.abs(local[1]) - d1;
      const qz = Math.abs(local[2]) - d2;
      const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
      const inDist = Math.min(Math.max(qx, qy, qz), 0);
      return outDist + inDist;
    }

    case 'cylinder': {
      const local = toColliderLocal(point, collider);
      const dr = Math.hypot(local[0], local[2]) - d0;
      const dy = Math.abs(local[1]) - d1;
      const outDist = Math.hypot(Math.max(dr, 0), Math.max(dy, 0));
      const inDist = Math.min(Math.max(dr, dy), 0);
      return outDist + inDist;
    }

    case 'capsule': {
      // Horizontal capsule along local X axis: segment [-halfLen, +halfLen]
      const local = toColliderLocal(point, collider);
      const clampedX = Math.max(-d1, Math.min(d1, local[0]));
      return Math.hypot(local[0] - clampedX, local[1], local[2]) - d0;
    }

    case 'trimesh': {
      const prepared = getPreparedTrimesh(collider);
      if (!prepared) return Infinity;
      const local = toColliderLocal(point, collider);
      const sx = d0;
      const sy = d1;
      const sz = d2;
      const px = local[0] / sx;
      const py = local[1] / sy;
      const pz = local[2] / sz;

      // Fast conservative AABB lower bound (scaled back to meters for uniform/non-uniform scale)
      const minScale = Math.min(sx, sy, sz);
      const { positions, indices } = prepared;

      let bestDistSq = Infinity;
      for (let i = 0; i < indices.length; i += 3) {
        const ia = indices[i] * 3;
        const ib = indices[i + 1] * 3;
        const ic = indices[i + 2] * 3;
        const distSq = pointTriangleDistanceSq(
          local[0],
          local[1],
          local[2],
          positions[ia] * sx,
          positions[ia + 1] * sy,
          positions[ia + 2] * sz,
          positions[ib] * sx,
          positions[ib + 1] * sy,
          positions[ib + 2] * sz,
          positions[ic] * sx,
          positions[ic + 1] * sy,
          positions[ic + 2] * sz
        );
        if (distSq < bestDistSq) bestDistSq = distSq;
      }
      const unsignedDist = Math.sqrt(bestDistSq);
      // Avoid raycast overhead when far outside scaled AABB
      const dxBox = Math.max(prepared.minX - px, 0, px - prepared.maxX) * minScale;
      const dyBox = Math.max(prepared.minY - py, 0, py - prepared.maxY) * minScale;
      const dzBox = Math.max(prepared.minZ - pz, 0, pz - prepared.maxZ) * minScale;
      if (dxBox > 0 || dyBox > 0 || dzBox > 0) {
        return unsignedDist;
      }
      return isPointInsideTrimesh(px, py, pz, prepared) ? -unsignedDist : unsignedDist;
    }
  }
}

export function queryPointClearance(
  point: Vec3,
  doc: ColliderDocumentV1,
  options?: { ignoreTags?: string[] }
): PointClearanceResult {
  const ignore = options?.ignoreTags ? new Set(options.ignoreTags) : null;
  let best = Infinity;
  let nearestId: string | null = null;
  let nearestLabel: string | null = null;

  for (const collider of doc.colliders) {
    if (ignore && collider.tags?.some((t) => ignore.has(t))) continue;
    const d = queryColliderSignedDistance(point, collider);
    if (d < best) {
      best = d;
      nearestId = collider.id;
      nearestLabel = collider.label;
    }
  }

  return {
    clearance: best,
    nearestColliderId: nearestId,
    nearestColliderLabel: nearestLabel,
    inside: best < 0
  };
}

function sampleScalarProfile(profile: ScalarProfile, s: number): number {
  const sorted = [...profile].sort((a, b) => a[0] - b[0]);
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0][1];
  const n = sorted.length;
  for (let i = 0; i < n; i++) {
    const [s0, v0] = sorted[i];
    const [s1Raw, v1] = sorted[(i + 1) % n];
    const s1 = i === n - 1 ? s1Raw + 1 : s1Raw;
    const sEval = s < sorted[0][0] ? s + 1 : s;
    if (sEval >= s0 && sEval <= s1) {
      const span = Math.max(1e-9, s1 - s0);
      const t = (sEval - s0) / span;
      return v0 + (v1 - v0) * t;
    }
  }
  return sorted[0][1];
}

function sampleClosedTrackXZ(flight: FlightDocumentV1, s: number): Vec2 {
  const track = flight.track;
  if ('circle' in track) {
    const { center, radius, startDeg = 0, clockwise = false } = track.circle;
    const dir = clockwise ? -1 : 1;
    const theta = (startDeg * Math.PI) / 180 + dir * s * Math.PI * 2;
    return [center[0] + Math.cos(theta) * radius, center[1] + Math.sin(theta) * radius];
  }

  const pts = track.points;
  const n = pts.length;
  const segLengths: number[] = new Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    segLengths[i] = len;
    total += len;
  }
  if (total <= 1e-9) return pts[0];

  const target = (((s % 1) + 1) % 1) * total;
  let accum = 0;
  for (let i = 0; i < n; i++) {
    const len = segLengths[i];
    if (accum + len >= target || i === n - 1) {
      const t = len > 1e-9 ? (target - accum) / len : 0;
      const a = pts[i];
      const b = pts[(i + 1) % n];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    accum += len;
  }
  return pts[0];
}

/**
 * Evaluates a `.flight.json` camera loop against a `colliders.json` v1 scene to catch
 * camera clipping through floors, walls, aircraft wings, or fitted trimesh hulls.
 */
export function evaluateFlightClearance(
  flight: FlightDocumentV1,
  colliders: ColliderDocumentV1,
  options?: { minClearance?: number; samples?: number }
): FlightClearanceReport {
  const minClearance = Math.max(0, options?.minClearance ?? 0.35);
  const samples = Math.max(8, Math.round(options?.samples ?? 120));

  const groundPlane = colliders.colliders.find((c) => c.kind === 'plane');
  const groundY = groundPlane ? groundPlane.position[1] : 0;

  const violations: FlightClearanceViolation[] = [];
  let minFound = Infinity;

  for (let i = 0; i < samples; i++) {
    const s = i / samples;
    const [x, z] = sampleClosedTrackXZ(flight, s);
    const rawH = flight.height.profile
      ? sampleScalarProfile(flight.height.profile, s)
      : (flight.height.value ?? 1.5);
    const y = flight.height.mode === 'aboveGround' ? groundY + rawH : rawH;
    const point: Vec3 = [x, y, z];
    const res = queryPointClearance(point, colliders);
    if (res.clearance < minFound) minFound = res.clearance;
    if (res.clearance < minClearance && res.nearestColliderId) {
      violations.push({
        s: Number(s.toFixed(4)),
        position: point,
        clearance: res.clearance,
        penetration: minClearance - res.clearance,
        colliderId: res.nearestColliderId,
        colliderLabel: res.nearestColliderLabel ?? res.nearestColliderId
      });
    }
  }

  const maxPenetration = violations.reduce((acc, v) => Math.max(acc, v.penetration), 0);
  return {
    ok: violations.length === 0,
    minClearanceRequired: minClearance,
    minClearanceFound: minFound,
    sampleCount: samples,
    violations,
    suggestedHeightDelta: violations.length > 0 ? Number((maxPenetration + 0.05).toFixed(3)) : 0
  };
}
