import {
  isFiniteNumber,
  isVec3,
  type Bounds3,
  type ValidationResult,
  type Vec3
} from './math';

export type Quat4 = [number, number, number, number];

export type ColliderKind = 'plane' | 'box' | 'cylinder' | 'sphere' | 'capsule' | 'trimesh';

export interface ColliderTrimeshMeshV1 {
  /** Compact little-endian Float32Array vertex positions encoded as base64 (preferred for JSON transport). */
  positionsBase64?: string;
  /** Compact little-endian Uint32Array triangle indices encoded as base64 (preferred for JSON transport). */
  indicesBase64?: string;
  /** Plain JSON vertex positions [x0, y0, z0, ...] (useful for tiny hand-authored fixtures). */
  positions?: number[];
  /** Plain JSON triangle indices [i0, i1, i2, ...] (outward CCW winding). */
  indices?: number[];
  /** Optional external mesh reference (e.g. relative .glb/.bin path) when geometry is stored out-of-line. */
  uri?: string;
  vertexCount?: number;
  triangleCount?: number;
  bounds?: Bounds3;
}

export interface ColliderEntryV1 {
  id: string;
  label: string;
  kind: ColliderKind;
  position: Vec3;
  /** Yaw rotation around +Y in radians (default 0). Ignored if `rotation` quaternion is provided. */
  rotationY?: number;
  /** Optional full unit quaternion [x, y, z, w]. Takes precedence over `rotationY`. */
  rotation?: Quat4;
  /**
   * Shape dimensions in meters:
   * - plane: [width, 0, depth] (visual shadow-catcher extents; physics plane is infinite at y = position[1])
   * - box: [halfX, halfY, halfZ]
   * - cylinder: [radius, halfHeight, 0]
   * - sphere: [radius, 0, 0]
   * - capsule: [radius, halfLength, 0] (aligned along local X axis)
   * - trimesh: [scaleX, scaleY, scaleZ]
   */
  dimensions: Vec3;
  friction?: number;
  locked?: boolean;
  receivesShadow?: boolean;
  occludesFloorShadow?: boolean;
  maxQueryDist?: number;
  tags?: string[];
  /** Required when `kind === 'trimesh'`. */
  mesh?: ColliderTrimeshMeshV1;
}

export interface ColliderSceneRefV1 {
  file?: string;
  sha256?: string;
  upAxis?: 'Y' | 'Z';
  units?: 'meters';
  bounds?: Bounds3;
}

export interface ColliderDocumentV1 {
  version: 1;
  name?: string;
  scene?: ColliderSceneRefV1;
  colliders: ColliderEntryV1[];
  [noteKey: `_${string}`]: unknown;
}

const KNOWN_TOP_LEVEL_KEYS = new Set(['version', 'name', 'scene', 'colliders']);

const VALID_KINDS = new Set<ColliderKind>([
  'plane',
  'box',
  'cylinder',
  'sphere',
  'capsule',
  'trimesh'
]);

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function isQuat4(value: unknown): value is Quat4 {
  return Array.isArray(value) && value.length === 4 && value.every(isFiniteNumber);
}

export function isBounds3(value: unknown): value is Bounds3 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const b = value as Record<string, unknown>;
  return (
    isVec3(b.min) &&
    isVec3(b.max) &&
    b.min[0] <= b.max[0] &&
    b.min[1] <= b.max[1] &&
    b.min[2] <= b.max[2]
  );
}

export function yawToQuat(yawRad: number): Quat4 {
  const half = yawRad * 0.5;
  return [0, Math.sin(half), 0, Math.cos(half)];
}

export function resolveColliderQuaternion(collider: Pick<ColliderEntryV1, 'rotation' | 'rotationY'>): Quat4 {
  if (collider.rotation) {
    const [x, y, z, w] = collider.rotation;
    const len = Math.hypot(x, y, z, w);
    if (len > 1e-8) {
      return [x / len, y / len, z / len, w / len];
    }
  }
  return yawToQuat(collider.rotationY ?? 0);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET[triple & 63] : '=';
  }
  return out;
}

export function base64ToBytes(encoded: string): Uint8Array {
  const clean = encoded.replace(/\s+/g, '');
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('invalid base64 payload');
  }
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const outLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let ptr = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i]);
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : BASE64_ALPHABET.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : BASE64_ALPHABET.indexOf(clean[i + 3]);
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (ptr < outLen) out[ptr++] = (triple >> 16) & 255;
    if (ptr < outLen) out[ptr++] = (triple >> 8) & 255;
    if (ptr < outLen) out[ptr++] = triple & 255;
  }
  return out;
}

export function computePositionsBounds(positions: ArrayLike<number>): Bounds3 {
  if (positions.length < 3) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ]
  };
}

/**
 * Encodes Float32Array positions and Uint32Array indices into compact little-endian base64
 * fields suitable for `colliders.json` v1 transport.
 */
export function encodeTrimeshBuffers(
  positions: Float32Array,
  indices: Uint32Array
): ColliderTrimeshMeshV1 {
  const posBytes = new Uint8Array(positions.length * 4);
  const posView = new DataView(posBytes.buffer);
  for (let i = 0; i < positions.length; i++) {
    posView.setFloat32(i * 4, positions[i], true);
  }

  const idxBytes = new Uint8Array(indices.length * 4);
  const idxView = new DataView(idxBytes.buffer);
  for (let i = 0; i < indices.length; i++) {
    idxView.setUint32(i * 4, indices[i], true);
  }

  return {
    positionsBase64: bytesToBase64(posBytes),
    indicesBase64: bytesToBase64(idxBytes),
    vertexCount: Math.floor(positions.length / 3),
    triangleCount: Math.floor(indices.length / 3),
    bounds: computePositionsBounds(positions)
  };
}

/**
 * Decodes inline `ColliderTrimeshMeshV1` buffers (either base64 or plain number arrays).
 * Returns `null` when the mesh only specifies an external `uri`.
 */
export function decodeTrimeshBuffers(
  mesh: ColliderTrimeshMeshV1
): { positions: Float32Array; indices: Uint32Array } | null {
  if (mesh.positionsBase64 !== undefined && mesh.indicesBase64 !== undefined) {
    const posBytes = base64ToBytes(mesh.positionsBase64);
    const idxBytes = base64ToBytes(mesh.indicesBase64);
    if (posBytes.byteLength % 12 !== 0) {
      throw new Error('trimesh positionsBase64 byte length must be a multiple of 12 (3 float32 per vertex)');
    }
    if (idxBytes.byteLength % 12 !== 0) {
      throw new Error('trimesh indicesBase64 byte length must be a multiple of 12 (3 uint32 per triangle)');
    }
    const posCount = posBytes.byteLength / 4;
    const idxCount = idxBytes.byteLength / 4;
    const positions = new Float32Array(posCount);
    const indices = new Uint32Array(idxCount);
    const posView = new DataView(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength);
    const idxView = new DataView(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength);
    for (let i = 0; i < posCount; i++) {
      positions[i] = posView.getFloat32(i * 4, true);
    }
    for (let i = 0; i < idxCount; i++) {
      indices[i] = idxView.getUint32(i * 4, true);
    }
    return { positions, indices };
  }

  if (mesh.positions !== undefined && mesh.indices !== undefined) {
    return {
      positions: Float32Array.from(mesh.positions),
      indices: Uint32Array.from(mesh.indices)
    };
  }

  return null;
}

function validateTrimeshMesh(meshInput: unknown, prefix: string, errors: string[]): void {
  if (!meshInput || typeof meshInput !== 'object' || Array.isArray(meshInput)) {
    errors.push(`${prefix}.mesh: required object for kind "trimesh"`);
    return;
  }
  const mesh = meshInput as Record<string, unknown>;
  const hasB64 = mesh.positionsBase64 !== undefined || mesh.indicesBase64 !== undefined;
  const hasArrays = mesh.positions !== undefined || mesh.indices !== undefined;
  const hasUri = typeof mesh.uri === 'string' && mesh.uri.trim().length > 0;

  if (!hasB64 && !hasArrays && !hasUri) {
    errors.push(`${prefix}.mesh: must provide base64 buffers, inline positions/indices arrays, or uri`);
    return;
  }

  if (hasB64) {
    if (typeof mesh.positionsBase64 !== 'string' || typeof mesh.indicesBase64 !== 'string') {
      errors.push(`${prefix}.mesh: positionsBase64 and indicesBase64 must both be strings`);
    } else {
      try {
        const decoded = decodeTrimeshBuffers(mesh as ColliderTrimeshMeshV1);
        if (decoded) {
          validateDecodedTrimesh(decoded.positions, decoded.indices, prefix, errors);
        }
      } catch (err) {
        errors.push(`${prefix}.mesh: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (hasArrays) {
    if (!Array.isArray(mesh.positions) || !Array.isArray(mesh.indices)) {
      errors.push(`${prefix}.mesh: positions and indices must both be arrays`);
    } else if (mesh.positions.length === 0 || mesh.positions.length % 3 !== 0 || !mesh.positions.every(isFiniteNumber)) {
      errors.push(`${prefix}.mesh.positions: expected non-empty multiple of 3 finite numbers`);
    } else if (
      mesh.indices.length === 0 ||
      mesh.indices.length % 3 !== 0 ||
      !mesh.indices.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0)
    ) {
      errors.push(`${prefix}.mesh.indices: expected non-empty multiple of 3 non-negative integers`);
    } else {
      const vertCount = mesh.positions.length / 3;
      const outOfRange = (mesh.indices as number[]).find((idx) => idx >= vertCount);
      if (outOfRange !== undefined) {
        errors.push(`${prefix}.mesh.indices: index ${outOfRange} exceeds vertex count ${vertCount}`);
      }
    }
  }

  if (mesh.bounds !== undefined && !isBounds3(mesh.bounds)) {
    errors.push(`${prefix}.mesh.bounds: expected valid { min: Vec3, max: Vec3 }`);
  }
}

function validateDecodedTrimesh(
  positions: Float32Array,
  indices: Uint32Array,
  prefix: string,
  errors: string[]
): void {
  if (positions.length === 0 || indices.length === 0) {
    errors.push(`${prefix}.mesh: decoded positions and indices must be non-empty`);
    return;
  }
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) {
      errors.push(`${prefix}.mesh: non-finite vertex coordinate at offset ${i}`);
      return;
    }
  }
  const vertCount = positions.length / 3;
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= vertCount) {
      errors.push(`${prefix}.mesh: triangle index ${indices[i]} exceeds vertex count ${vertCount}`);
      return;
    }
  }
}

/**
 * Validates a `colliders.json` version 1 document shared across Track 3 (`splat-dynamic-stage`),
 * `tools.monroes.space/play`, `/flight`, `splat-flight`, and Splats Lab/Viewer.
 * Unknown top-level fields are rejected unless prefixed with `_` (notes).
 */
export function validateColliderDocument(input: unknown): ValidationResult<ColliderDocumentV1> {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['colliders: expected a JSON object'] };
  }
  const doc = input as Record<string, unknown>;

  for (const key of Object.keys(doc)) {
    if (!key.startsWith('_') && !KNOWN_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`unknown top-level field "${key}" (prefix notes with "_")`);
    }
  }

  if (doc.version !== 1) {
    errors.push(`version: expected 1, got ${JSON.stringify(doc.version)}`);
  }
  if (doc.name !== undefined && (typeof doc.name !== 'string' || doc.name.trim() === '')) {
    errors.push('name: must be a non-empty string');
  }

  if (doc.scene !== undefined) {
    if (!doc.scene || typeof doc.scene !== 'object' || Array.isArray(doc.scene)) {
      errors.push('scene: expected an object');
    } else {
      const s = doc.scene as Record<string, unknown>;
      if (s.file !== undefined && (typeof s.file !== 'string' || s.file.trim() === '')) {
        errors.push('scene.file: expected non-empty string');
      }
      if (s.sha256 !== undefined && (typeof s.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(s.sha256))) {
        errors.push('scene.sha256: expected 64-char hex string');
      }
      if (s.upAxis !== undefined && s.upAxis !== 'Y' && s.upAxis !== 'Z') {
        errors.push('scene.upAxis: expected "Y" or "Z"');
      }
      if (s.units !== undefined && s.units !== 'meters') {
        errors.push('scene.units: expected "meters"');
      }
      if (s.bounds !== undefined && !isBounds3(s.bounds)) {
        errors.push('scene.bounds: expected valid { min: Vec3, max: Vec3 }');
      }
    }
  }

  if (!Array.isArray(doc.colliders)) {
    errors.push('colliders: expected an array');
  } else {
    const seenIds = new Set<string>();
    doc.colliders.forEach((raw, idx) => {
      const prefix = `colliders[${idx}]`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push(`${prefix}: expected object`);
        return;
      }
      const c = raw as Record<string, unknown>;
      if (typeof c.id !== 'string' || c.id.trim() === '') {
        errors.push(`${prefix}.id: required non-empty string`);
      } else if (seenIds.has(c.id)) {
        errors.push(`${prefix}.id: duplicate collider id "${c.id}"`);
      } else {
        seenIds.add(c.id);
      }

      if (typeof c.label !== 'string' || c.label.trim() === '') {
        errors.push(`${prefix}.label: required non-empty string`);
      }

      if (typeof c.kind !== 'string' || !VALID_KINDS.has(c.kind as ColliderKind)) {
        errors.push(`${prefix}.kind: expected plane | box | cylinder | sphere | capsule | trimesh`);
      }

      if (!isVec3(c.position)) {
        errors.push(`${prefix}.position: expected [x, y, z] finite numbers`);
      }

      if (c.rotationY !== undefined && !isFiniteNumber(c.rotationY)) {
        errors.push(`${prefix}.rotationY: expected finite number (radians)`);
      }

      if (c.rotation !== undefined) {
        if (!isQuat4(c.rotation)) {
          errors.push(`${prefix}.rotation: expected quaternion [x, y, z, w]`);
        } else {
          const norm = Math.hypot(c.rotation[0], c.rotation[1], c.rotation[2], c.rotation[3]);
          if (norm < 1e-6) {
            errors.push(`${prefix}.rotation: quaternion must be non-zero`);
          }
        }
      }

      if (!isVec3(c.dimensions)) {
        errors.push(`${prefix}.dimensions: expected [d0, d1, d2] finite numbers`);
      } else if (typeof c.kind === 'string' && VALID_KINDS.has(c.kind as ColliderKind)) {
        const [d0, d1, d2] = c.dimensions;
        switch (c.kind as ColliderKind) {
          case 'plane':
            if (d0 <= 0 || d2 <= 0) {
              errors.push(`${prefix}.dimensions: plane requires positive [width, 0, depth]`);
            }
            break;
          case 'box':
            if (d0 <= 0 || d1 <= 0 || d2 <= 0) {
              errors.push(`${prefix}.dimensions: box requires positive [halfX, halfY, halfZ]`);
            }
            break;
          case 'cylinder':
            if (d0 <= 0 || d1 <= 0) {
              errors.push(`${prefix}.dimensions: cylinder requires positive [radius, halfHeight, 0]`);
            }
            break;
          case 'sphere':
            if (d0 <= 0) {
              errors.push(`${prefix}.dimensions: sphere requires positive [radius, 0, 0]`);
            }
            break;
          case 'capsule':
            if (d0 <= 0 || d1 < 0) {
              errors.push(`${prefix}.dimensions: capsule requires radius > 0 and halfLength >= 0`);
            }
            break;
          case 'trimesh':
            if (d0 <= 0 || d1 <= 0 || d2 <= 0) {
              errors.push(`${prefix}.dimensions: trimesh requires positive [scaleX, scaleY, scaleZ]`);
            }
            break;
        }
      }

      if (c.friction !== undefined && (!isFiniteNumber(c.friction) || c.friction < 0 || c.friction > 5)) {
        errors.push(`${prefix}.friction: expected finite number in [0, 5]`);
      }
      if (c.maxQueryDist !== undefined && (!isFiniteNumber(c.maxQueryDist) || c.maxQueryDist <= 0)) {
        errors.push(`${prefix}.maxQueryDist: expected positive number`);
      }
      if (
        c.tags !== undefined &&
        (!Array.isArray(c.tags) || !c.tags.every((t) => typeof t === 'string' && t.trim() !== ''))
      ) {
        errors.push(`${prefix}.tags: expected array of non-empty strings`);
      }

      if (c.kind === 'trimesh') {
        validateTrimeshMesh(c.mesh, prefix, errors);
      }
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: doc as unknown as ColliderDocumentV1, errors: [] };
}
