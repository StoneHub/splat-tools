import {
  DEFAULT_FIX_SKY_UP_VECTOR,
  FIX_SKY_MAX_RADIUS,
  fixSkyConfigsEqual,
  normalizeFixSkyConfig,
  type FixSkyAnalysisSummary,
  type FixSkyBasis,
  type FixSkyConfigV1,
  type FixSkyResultSummary,
  type FixSkyStyle,
  type Vec3
} from '@splat-tools/contracts';
import {
  byteSourceFromBlob,
  readPlyHeader,
  streamPlyVertexChunks,
  type ByteSource,
  type PlyHeader
} from './plyStream';
import { SH_C0 } from './sh';

export { FIX_SKY_MAX_RADIUS };
export const FIX_SKY_AZIMUTH_BINS = 36;
export const FIX_SKY_PRUNE_AZ_BINS = 72;
export const FIX_SKY_PRUNE_EL_BINS = 36;
export const FIX_SKY_SHELL_OPACITY = 0.995;
export const FIX_SKY_SHELL_OPACITY_LOGIT = Math.log(
  FIX_SKY_SHELL_OPACITY / (1 - FIX_SKY_SHELL_OPACITY)
);
export const FIX_SKY_GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const BOUNDS_SAMPLE_LIMIT = 65_536;
const HORIZON_SAMPLE_TARGET = 200_000;
const HORIZON_BIN_CAP = 1024;
const HORIZON_MIN_ELEV_RAD = (-5 * Math.PI) / 180;
const HORIZON_MAX_ELEV_RAD = (25 * Math.PI) / 180;
const DEPTH_CONTINUITY_RATIO = 2.2;
const VALID_SH_REST_COUNTS = new Set([0, 9, 24, 45]);
const PRIOR_SHELL_MAX_ASPECT_LOG = Math.log(0.05);
const PRIOR_SHELL_MIN_ISO_LOG = Math.log(0.9);
const MAX_ZERO_COPY_BLOB_SLICES = 4096;
const TINY_RUN_COALESCE_THRESHOLD_BYTES = 64 * 1024;
const COALESCE_BUFFER_DEFAULT_BYTES = 1024 * 1024;
const COALESCE_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
const MAX_ACCUMULATED_BLOB_PARTS = 512;
const SOURCE_DIGEST_CHUNK_BYTES = 4 * 1024 * 1024;

function boundedChunkVertices(vertexStride: number, requested?: number): number {
  const safeStride = Math.max(1, vertexStride);
  const maxByBytes = Math.max(1, Math.floor(COALESCE_BUFFER_MAX_BYTES / safeStride));
  return Math.max(1, Math.min(requested ?? 65_536, maxByBytes));
}

const REQUIRED_PLY_PROPS = [
  'x', 'y', 'z',
  'f_dc_0', 'f_dc_1', 'f_dc_2',
  'opacity',
  'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3'
] as const;

const FALLBACK_HORIZON_RGB: Record<FixSkyStyle, [number, number, number]> = {
  'horizon-match': [0.72, 0.81, 0.90],
  'clear-blue': [0.76, 0.86, 0.96],
  'soft-overcast': [0.80, 0.83, 0.87]
};

interface FixSkyPropOffsets {
  x: number;
  y: number;
  z: number;
  nx?: number;
  ny?: number;
  nz?: number;
  dc0: number;
  dc1: number;
  dc2: number;
  opacity: number;
  scale0: number;
  scale1: number;
  scale2: number;
  rot0: number;
  rot1: number;
  rot2: number;
  rot3: number;
  fRestOffsets: number[];
}

interface FixSkyPruneModel {
  center: Vec3;
  foregroundRadius: number;
  medianLogScale: number;
  minCellSupport: number;
  cellCount: Uint32Array;
  protectedCell: Uint8Array;
  protectedSkylineRad: Float64Array;
}

export interface FixSkyPriorShellMeta {
  readonly shellStart: number;
  readonly shellCount: number;
}

interface FallbackSkyShellDetector {
  readonly center: Vec3;
  readonly minDist: number;
  readonly maxDist: number;
}

export interface FixSkyAnalysisContext {
  readonly header: PlyHeader;
  readonly config: FixSkyConfigV1;
  readonly analysis: FixSkyAnalysisSummary;
  readonly offsets: FixSkyPropOffsets;
  readonly pruneModel: FixSkyPruneModel;
  readonly sourceByteLength: number;
  readonly sourceToken: string;
  readonly priorShell: FixSkyPriorShellMeta | null;
  readonly fallbackShell: FallbackSkyShellDetector | null;
}

export interface FixSkyRunOptions {
  /** Vertices processed per streamed chunk (default 65,536). */
  chunkVertices?: number;
  /** Optional precomputed analysis context (must match source & config). */
  analysisContext?: FixSkyAnalysisContext;
  /** Progress callback in [0..1]. */
  onProgress?: (fraction: number) => void;
  /** Invoked once streaming completes with exact output counts and byte length. */
  onSummary?: (summary: FixSkyResultSummary) => void;
}

export interface FixSkyBlobOptions extends Omit<FixSkyRunOptions, 'onSummary'> {
  /** Maximum zero-copy `Blob.slice` segments before tiny runs compact into bounded Blob segments (default 4096). */
  maxZeroCopySlices?: number;
  /** Reusable working buffer size in bytes for compacted tiny runs (default 1 MiB, hard-capped at 4 MiB). */
  coalesceBufferBytes?: number;
}

export interface FixSkyWritableSink {
  write(chunk: Uint8Array): Promise<void> | void;
}

export interface SkyShellPreviewData {
  readonly count: number;
  /** Interleaved XYZ positions in parent PLY model coordinates. */
  readonly positions: Float32Array;
  /** Interleaved RGB [0..1] colors. */
  readonly colors: Float32Array;
  /** Linear tangent disk radius sigma (identical for all shell splats). */
  readonly sigma: number;
  /** Linear normal thickness (0.02 * sigma). */
  readonly thickness: number;
  /** Interleaved inward quaternions in wxyz order. */
  readonly rotationsWxyz: Float32Array;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

function normalize3(v: Vec3, fallback: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(len) || len <= 1e-12) return [...fallback];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function quantileSorted(sorted: readonly number[], q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const idx = clamp(q, 0, 1) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function medianOf(values: number[]): number {
  values.sort((a, b) => a - b);
  return quantileSorted(values, 0.5);
}

/**
 * Validates that a PLY header is a strict single-element binary_little_endian float32
 * Gaussian splat schema with unique property names, contiguous f_rest_* indices,
 * and exact byte payload length.
 */
export function validateFixSkyPlyHeader(header: PlyHeader, totalBytes: number): FixSkyPropOffsets {
  if (header.format !== 'binary_little_endian') {
    throw new Error(`Fix Sky requires binary_little_endian PLY (got ${header.format})`);
  }
  if (header.elements.length !== 1 || header.elements[0].name !== 'vertex') {
    throw new Error(
      `Fix Sky requires a single "vertex" element (got ${header.elements.map(e => e.name).join(', ') || 'none'})`
    );
  }
  if (header.vertexCount <= 0) {
    throw new Error('Fix Sky requires at least 1 vertex');
  }

  const seenNames = new Set<string>();
  const offsetMap = new Map<string, number>();
  const fRestIndices: Array<{ index: number; offset: number }> = [];

  for (const prop of header.vertexProperties) {
    if (prop.type !== 'float' && prop.type !== 'float32') {
      throw new Error(`Fix Sky requires float32 properties; "${prop.name}" is ${prop.type}`);
    }
    if (seenNames.has(prop.name)) {
      throw new Error(`PLY header contains duplicate vertex property "${prop.name}"`);
    }
    seenNames.add(prop.name);
    offsetMap.set(prop.name, prop.byteOffset);

    if (prop.name.startsWith('f_rest_')) {
      const match = /^f_rest_(0|[1-9]\d*)$/.exec(prop.name);
      if (!match) {
        throw new Error(`Invalid spherical harmonics property name "${prop.name}"`);
      }
      fRestIndices.push({ index: Number(match[1]), offset: prop.byteOffset });
    }
  }

  for (const required of REQUIRED_PLY_PROPS) {
    if (!offsetMap.has(required)) {
      throw new Error(`PLY is missing required Gaussian property "${required}"`);
    }
  }

  fRestIndices.sort((a, b) => a.index - b.index);
  if (!VALID_SH_REST_COUNTS.has(fRestIndices.length)) {
    throw new Error(
      `Expected 0, 9, 24, or 45 f_rest_* properties for SH0–SH3, got ${fRestIndices.length}`
    );
  }
  for (let i = 0; i < fRestIndices.length; i += 1) {
    if (fRestIndices[i].index !== i) {
      throw new Error(`Non-contiguous f_rest_* indices: expected f_rest_${i}, found f_rest_${fRestIndices[i].index}`);
    }
  }

  const expectedBytes = header.headerByteLength + header.vertexCount * header.vertexStride;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes !== totalBytes) {
    throw new Error(
      `PLY byte length mismatch (expected exact ${expectedBytes} bytes, source has ${totalBytes})`
    );
  }

  return {
    x: offsetMap.get('x')!,
    y: offsetMap.get('y')!,
    z: offsetMap.get('z')!,
    nx: offsetMap.get('nx'),
    ny: offsetMap.get('ny'),
    nz: offsetMap.get('nz'),
    dc0: offsetMap.get('f_dc_0')!,
    dc1: offsetMap.get('f_dc_1')!,
    dc2: offsetMap.get('f_dc_2')!,
    opacity: offsetMap.get('opacity')!,
    scale0: offsetMap.get('scale_0')!,
    scale1: offsetMap.get('scale_1')!,
    scale2: offsetMap.get('scale_2')!,
    rot0: offsetMap.get('rot_0')!,
    rot1: offsetMap.get('rot_1')!,
    rot2: offsetMap.get('rot_2')!,
    rot3: offsetMap.get('rot_3')!,
    fRestOffsets: fRestIndices.map(entry => entry.offset)
  };
}

/**
 * Builds the right-handed orthonormal basis (e1, e2, up) with horizon pitch applied
 * directly to the basis (rotating e2 and up around e1).
 */
export function buildFixSkyBasis(upVector: Vec3 = DEFAULT_FIX_SKY_UP_VECTOR, horizonPitchDeg = 0): FixSkyBasis {
  const u0 = normalize3(upVector, DEFAULT_FIX_SKY_UP_VECTOR);
  const ref: Vec3 = Math.abs(u0[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
  const d = dot3(ref, u0);
  const e1: Vec3 = normalize3([ref[0] - d * u0[0], ref[1] - d * u0[1], ref[2] - d * u0[2]], [1, 0, 0]);
  const e2_0: Vec3 = normalize3(cross3(u0, e1), [0, 0, 1]);

  const rad = (horizonPitchDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const e2: Vec3 = normalize3(
    [c * e2_0[0] + s * u0[0], c * e2_0[1] + s * u0[1], c * e2_0[2] + s * u0[2]],
    e2_0
  );
  const up: Vec3 = normalize3(
    [-s * e2_0[0] + c * u0[0], -s * e2_0[1] + c * u0[1], -s * e2_0[2] + c * u0[2]],
    u0
  );

  return { e1, e2, up };
}

/**
 * Computes unit quaternion in wxyz order (`rot_0..rot_3`) rotating local +Z = (0, 0, 1)
 * onto unit normal `n`. Uses the antipodal 180° X-rotation fallback `[0, 1, 0, 0]`
 * when `1 + n.z < 1e-6`.
 */
export function quaternionFromPlusZToNormal(n: Vec3): [number, number, number, number] {
  const onePlusZ = 1 + n[2];
  if (onePlusZ < 1e-6) {
    return [0, 1, 0, 0];
  }
  const w = onePlusZ;
  const x = -n[1];
  const y = n[0];
  const z = 0;
  const len = Math.hypot(w, x, y, z);
  return [w / len, x / len, y / len, z / len];
}

function isFlatOpaqueDisk(
  alpha: number,
  ls0: number,
  ls1: number,
  ls2: number,
  minAlpha = 0.99
): boolean {
  if (alpha < minAlpha) return false;
  if (!Number.isFinite(ls0) || !Number.isFinite(ls1) || !Number.isFinite(ls2)) return false;
  const maxLog = Math.max(ls0, ls1, ls2);
  const minLog = Math.min(ls0, ls1, ls2);
  const midLog = ls0 + ls1 + ls2 - maxLog - minLog;
  // Dimensionless aspect ratio in log-space (scale invariant across any scene radius):
  // minScale / maxScale <= 0.05  and  midScale / maxScale >= 0.90 (circular tangent disk)
  return (
    minLog - maxLog <= PRIOR_SHELL_MAX_ASPECT_LOG &&
    midLog - maxLog >= PRIOR_SHELL_MIN_ISO_LOG
  );
}

function detectFallbackPriorSkyShell(
  nonDiskPts: readonly Vec3[],
  candidateShellPts: readonly Vec3[]
): FallbackSkyShellDetector | null {
  if (candidateShellPts.length < 8 || nonDiskPts.length < 4) return null;

  const c0: Vec3 = [
    medianOf(nonDiskPts.map(p => p[0])),
    medianOf(nonDiskPts.map(p => p[1])),
    medianOf(nonDiskPts.map(p => p[2]))
  ];
  const nonDiskDists = nonDiskPts.map(p => Math.hypot(p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]));
  nonDiskDists.sort((a, b) => a - b);
  const nonDiskP95 = Math.max(1e-3, quantileSorted(nonDiskDists, 0.95));

  const minShellRadius = 1.2 * nonDiskP95;
  const outerDists: number[] = [];
  for (const p of candidateShellPts) {
    const d = Math.hypot(p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]);
    if (d >= minShellRadius) outerDists.push(d);
  }
  if (outerDists.length < 8) return null;

  outerDists.sort((a, b) => a - b);
  const rMed = quantileSorted(outerDists, 0.5);
  if (!Number.isFinite(rMed) || rMed <= 1e-3) return null;

  const bandLo = 0.92 * rMed;
  const bandHi = 1.08 * rMed;
  let inBand = 0;
  for (const d of outerDists) {
    if (d >= bandLo && d <= bandHi) inBand += 1;
  }
  if (inBand < 8 || inBand / outerDists.length < 0.75) return null;

  return {
    center: c0,
    minDist: 0.9 * rMed,
    maxDist: 1.1 * rMed
  };
}

function isPointOnFallbackShell(
  x: number,
  y: number,
  z: number,
  alpha: number,
  ls0: number,
  ls1: number,
  ls2: number,
  detector: FallbackSkyShellDetector | null
): boolean {
  if (!detector) return false;
  if (!isFlatOpaqueDisk(alpha, ls0, ls1, ls2)) return false;
  const d = Math.hypot(x - detector.center[0], y - detector.center[1], z - detector.center[2]);
  return d >= detector.minDist && d <= detector.maxDist;
}

function isFallbackPriorSkyShellVertex(
  view: DataView,
  rowOffset: number,
  offsets: FixSkyPropOffsets,
  detector: FallbackSkyShellDetector | null
): boolean {
  if (!detector) return false;
  const opLogit = view.getFloat32(rowOffset + offsets.opacity, true);
  if (!Number.isFinite(opLogit)) return false;
  const alpha = sigmoid(opLogit);
  if (alpha < 0.99) return false;
  const ls0 = view.getFloat32(rowOffset + offsets.scale0, true);
  const ls1 = view.getFloat32(rowOffset + offsets.scale1, true);
  const ls2 = view.getFloat32(rowOffset + offsets.scale2, true);
  if (!isFlatOpaqueDisk(alpha, ls0, ls1, ls2)) return false;
  const x = view.getFloat32(rowOffset + offsets.x, true);
  const y = view.getFloat32(rowOffset + offsets.y, true);
  const z = view.getFloat32(rowOffset + offsets.z, true);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  const d = Math.hypot(x - detector.center[0], y - detector.center[1], z - detector.center[2]);
  return d >= detector.minDist && d <= detector.maxDist;
}

/**
 * Parses `comment splats_fix_sky_v1 shell_start=<n> shell_count=<m>` from a PLY header
 * and validates its index range against `header.vertexCount`.
 */
export function parsePriorFixSkyShellComment(header: PlyHeader): FixSkyPriorShellMeta | null {
  let matched: FixSkyPriorShellMeta | null = null;
  for (const comment of header.comments) {
    const m = /^splats_fix_sky_v1\s+shell_start=(\d+)\s+shell_count=(\d+)\s*$/.exec(comment.trim());
    if (!m) continue;
    const shellStart = Number(m[1]);
    const shellCount = Number(m[2]);
    if (
      Number.isSafeInteger(shellStart) &&
      Number.isSafeInteger(shellCount) &&
      shellStart >= 1 &&
      shellCount > 0 &&
      shellStart + shellCount === header.vertexCount
    ) {
      matched = { shellStart, shellCount };
    }
  }
  return matched;
}

async function validatePriorFixSkyShellTail(
  source: ByteSource,
  header: PlyHeader,
  offsets: FixSkyPropOffsets,
  meta: FixSkyPriorShellMeta
): Promise<boolean> {
  const sampleCount = Math.min(5, meta.shellCount);
  const indices = new Set<number>();
  for (let k = 0; k < sampleCount; k += 1) {
    const offsetInShell =
      sampleCount === 1
        ? 0
        : Math.floor((k * (meta.shellCount - 1)) / (sampleCount - 1));
    indices.add(meta.shellStart + offsetInShell);
  }
  const stride = header.vertexStride;
  for (const vertexIdx of indices) {
    const byteStart = header.headerByteLength + vertexIdx * stride;
    const bytes = await source.readSlice(byteStart, byteStart + stride);
    if (bytes.byteLength !== stride) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const opLogit = view.getFloat32(offsets.opacity, true);
    const ls0 = view.getFloat32(offsets.scale0, true);
    const ls1 = view.getFloat32(offsets.scale1, true);
    const ls2 = view.getFloat32(offsets.scale2, true);
    if (!Number.isFinite(opLogit)) return false;
    const alpha = sigmoid(opLogit);
    if (!isFlatOpaqueDisk(alpha, ls0, ls1, ls2, 0.98)) return false;
  }
  return true;
}

class StreamingDigest64 {
  private h1 = 0x811c9dc5;
  private h2 = 0x9e3779b9;
  private totalBytes = 0;
  private readonly rem = new Uint8Array(4);
  private remLen = 0;

  private mixWord(w: number): void {
    let a = this.h1;
    let b = this.h2;

    a ^= w;
    a = Math.imul(a, 0x85ebca6b) >>> 0;
    a = ((a << 13) | (a >>> 19)) >>> 0;
    a = (Math.imul(a, 5) + 0xe6546b64) >>> 0;

    const w2 = Math.imul(w ^ 0x9e3779b1, 0xc2b2ae35) >>> 0;
    b ^= w2;
    b = Math.imul(b, 0x27d4eb2f) >>> 0;
    b = ((b << 15) | (b >>> 17)) >>> 0;
    b = (Math.imul(b, 5) + 0x165667b1) >>> 0;

    this.h1 = (a ^ ((b << 7) | (b >>> 25))) >>> 0;
    this.h2 = (b ^ ((a << 11) | (a >>> 21))) >>> 0;
  }

  update(bytes: Uint8Array): void {
    const len = bytes.byteLength;
    if (len === 0) return;
    this.totalBytes += len;
    let i = 0;

    if (this.remLen > 0) {
      while (this.remLen < 4 && i < len) {
        this.rem[this.remLen++] = bytes[i++];
      }
      if (this.remLen === 4) {
        const w =
          (this.rem[0] | (this.rem[1] << 8) | (this.rem[2] << 16) | (this.rem[3] << 24)) >>> 0;
        this.mixWord(w);
        this.remLen = 0;
      }
    }

    while (i + 4 <= len) {
      const w =
        (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
      this.mixWord(w);
      i += 4;
    }

    while (i < len) {
      this.rem[this.remLen++] = bytes[i++];
    }
  }

  finalize(): string {
    if (this.remLen > 0) {
      let tail = 0;
      for (let k = 0; k < this.remLen; k += 1) {
        tail |= this.rem[k] << (k * 8);
      }
      this.mixWord((tail >>> 0) ^ Math.imul(this.remLen, 0x01000193));
    }

    const loLen = this.totalBytes >>> 0;
    const hiLen = Math.floor(this.totalBytes / 0x1_0000_0000) >>> 0;
    this.mixWord(loLen ^ 0x85ebca77);
    this.mixWord(hiLen ^ 0xc2b2ae3d);

    let a = this.h1;
    let b = this.h2;
    a ^= a >>> 16;
    a = Math.imul(a, 0x85ebca6b) >>> 0;
    a ^= a >>> 13;
    a = Math.imul(a, 0xc2b2ae35) >>> 0;
    a ^= a >>> 16;

    b ^= b >>> 16;
    b = Math.imul(b, 0x27d4eb2f) >>> 0;
    b ^= b >>> 13;
    b = Math.imul(b, 0x165667b1) >>> 0;
    b ^= b >>> 16;

    return `${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
  }
}

function formatSourceToken(totalBytes: number, header: PlyHeader, digestHex: string): string {
  return `${totalBytes}:${header.headerByteLength}:${header.vertexCount}:${header.vertexStride}:${digestHex}`;
}

async function hashByteRange(
  source: ByteSource,
  start: number,
  end: number,
  digest: StreamingDigest64
): Promise<void> {
  let cursor = start;
  while (cursor < end) {
    const next = Math.min(end, cursor + SOURCE_DIGEST_CHUNK_BYTES);
    const slice = await source.readSlice(cursor, next);
    if (slice.byteLength === 0) {
      throw new Error(
        `Unexpected EOF while hashing PLY source at offset ${cursor} (expected ${end} bytes)`
      );
    }
    digest.update(slice);
    cursor += slice.byteLength;
  }
}

async function computeSourceToken(source: ByteSource, header: PlyHeader): Promise<string> {
  const digest = new StreamingDigest64();
  await hashByteRange(source, 0, source.size, digest);
  return formatSourceToken(source.size, header, digest.finalize());
}

/**
 * Verifies that a precomputed `FixSkyAnalysisContext` still matches the exact PLY source
 * (byte length, header/schema, and full-stream 64-bit payload digest) and requested config.
 * Throws loudly if stale or mismatched so exported PLYs can never be silently corrupted.
 */
export async function assertFixSkyAnalysisContextMatches(
  source: ByteSource,
  ctx: FixSkyAnalysisContext,
  partialConfig?: Partial<FixSkyConfigV1>
): Promise<void> {
  if (source.size !== ctx.sourceByteLength) {
    throw new Error(
      `Fix Sky analysis context mismatch: source size ${source.size} bytes does not match analyzed size ${ctx.sourceByteLength} bytes`
    );
  }
  const actualHeader = await readPlyHeader(source);
  if (
    actualHeader.headerByteLength !== ctx.header.headerByteLength ||
    actualHeader.vertexCount !== ctx.header.vertexCount ||
    actualHeader.vertexStride !== ctx.header.vertexStride ||
    actualHeader.headerText !== ctx.header.headerText
  ) {
    throw new Error(
      `Fix Sky analysis context mismatch: source PLY header (${actualHeader.vertexCount} vertices, stride ${actualHeader.vertexStride}) does not match analyzed context (${ctx.header.vertexCount} vertices, stride ${ctx.header.vertexStride})`
    );
  }
  const actualToken = await computeSourceToken(source, actualHeader);
  if (actualToken !== ctx.sourceToken) {
    throw new Error('Fix Sky analysis context mismatch: source payload does not match analyzed snapshot');
  }
  if (partialConfig !== undefined) {
    const normalized = normalizeFixSkyConfig(partialConfig);
    if (!fixSkyConfigsEqual(normalized, ctx.config)) {
      throw new Error('Fix Sky analysis context mismatch: config does not match analyzed context');
    }
  }
}

function applyWarmth(rgb: [number, number, number], warmth: number, factor = 1): [number, number, number] {
  const w = warmth * factor;
  return [
    clamp01(rgb[0] + 0.1 * w),
    clamp01(rgb[1] + 0.03 * w),
    clamp01(rgb[2] - 0.1 * w)
  ];
}

function lerpRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number
): [number, number, number] {
  const k = clamp01(t);
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k
  ];
}

function styleAtmosphereColors(
  rawBins: Array<[number, number, number]>,
  config: FixSkyConfigV1
): {
  horizonBinColors: Array<[number, number, number]>;
  meanHorizonRgb: [number, number, number];
  zenithRgb: [number, number, number];
} {
  const fallback = FALLBACK_HORIZON_RGB[config.style];
  const horizonBinColors: Array<[number, number, number]> = rawBins.map(sample => {
    let base: [number, number, number];
    if (config.style === 'horizon-match') {
      const lum = 0.2126 * sample[0] + 0.7152 * sample[1] + 0.0722 * sample[2];
      base = lum < 0.15 ? lerpRgb(sample, fallback, ((0.15 - lum) / 0.15) * 0.6) : [...sample];
    } else if (config.style === 'clear-blue') {
      base = lerpRgb(sample, fallback, 0.65);
    } else {
      base = lerpRgb(sample, fallback, 0.7);
    }
    return applyWarmth(base, config.warmth, 1);
  });

  let mr = 0;
  let mg = 0;
  let mb = 0;
  for (const c of horizonBinColors) {
    mr += c[0];
    mg += c[1];
    mb += c[2];
  }
  const meanHorizonRgb: [number, number, number] = [
    mr / horizonBinColors.length,
    mg / horizonBinColors.length,
    mb / horizonBinColors.length
  ];

  let zenithBase: [number, number, number];
  if (config.style === 'horizon-match') {
    zenithBase = [
      clamp01(meanHorizonRgb[0] * 0.42 + 0.06),
      clamp01(meanHorizonRgb[1] * 0.62 + 0.14),
      clamp01(meanHorizonRgb[2] * 0.88 + 0.18)
    ];
  } else if (config.style === 'clear-blue') {
    zenithBase = [0.16, 0.4, 0.82];
  } else {
    zenithBase = [0.56, 0.62, 0.69];
  }

  let zenithRgb = applyWarmth(zenithBase, config.warmth, 0.5);
  zenithRgb = lerpRgb(zenithRgb, [0.74, 0.78, 0.83], 0.35 * config.cloudSoftness);
  zenithRgb = lerpRgb(zenithRgb, meanHorizonRgb, 0.15 * config.hazeStrength);

  return { horizonBinColors, meanHorizonRgb, zenithRgb };
}

function sampleHorizonBinRing(
  horizonBinColors: ReadonlyArray<[number, number, number]>,
  azimuthRad: number
): [number, number, number] {
  const twoPi = Math.PI * 2;
  const wrapped = ((azimuthRad % twoPi) + twoPi) % twoPi;
  const exact = (wrapped / twoPi) * horizonBinColors.length;
  const i0 = Math.floor(exact) % horizonBinColors.length;
  const i1 = (i0 + 1) % horizonBinColors.length;
  const frac = exact - Math.floor(exact);
  return lerpRgb(horizonBinColors[i0], horizonBinColors[i1], frac);
}

/**
 * Deterministic Rayleigh + horizon-haze + cloud-veil sky color evaluator for dome direction
 * parameterized by elevation sine `h = dot(d, up)` and azimuth `phi` in the basis frame.
 */
export function evaluateFixSkyColor(
  h: number,
  phi: number,
  horizonBinColors: ReadonlyArray<[number, number, number]>,
  zenithRgb: readonly [number, number, number],
  config: FixSkyConfigV1
): [number, number, number] {
  const horizonRgb = sampleHorizonBinRing(horizonBinColors, phi);

  if (h < 0) {
    const skirtSin = Math.sin((config.skirtElevationDeg * Math.PI) / 180);
    const skirtT = skirtSin < -1e-6 ? clamp01(h / skirtSin) : 0;
    const lowerRgb: [number, number, number] = [
      horizonRgb[0] * 0.78,
      horizonRgb[1] * 0.78,
      horizonRgb[2] * 0.80
    ];
    return lerpRgb(horizonRgb, lowerRgb, skirtT);
  }

  const elevNorm = clamp01(h);
  const falloffPower = 0.65 + config.hazeStrength * 1.35;
  const t = Math.pow(elevNorm, falloffPower);
  let rgb = lerpRgb(horizonRgb, zenithRgb, t);

  if (config.cloudSoftness > 1e-4 && elevNorm > 0.05) {
    const sinTheta = Math.sqrt(Math.max(0, 1 - elevNorm * elevNorm));
    const bx = sinTheta * Math.cos(phi);
    const bz = sinTheta * Math.sin(phi);
    const wave =
      0.55 * Math.sin(3.1 * bx + 2.3 * bz) * Math.cos(2.7 * bz - 1.9 * bx) +
      0.45 * Math.sin(6.3 * bx - 4.1 * bz + 1.2 * elevNorm);
    const veil = 0.5 + 0.5 * wave;
    const cloudBlend = config.cloudSoftness * 0.22 * smoothstep(0.08, 0.55, elevNorm) * veil;
    rgb = lerpRgb(rgb, [0.92, 0.93, 0.95], cloudBlend);
  }

  return [clamp01(rgb[0]), clamp01(rgb[1]), clamp01(rgb[2])];
}

function depthContinuous(d1: number, d2: number): boolean {
  const lo = Math.max(Math.min(d1, d2), 1e-4);
  const hi = Math.max(d1, d2);
  return hi / lo <= DEPTH_CONTINUITY_RATIO;
}

function buildPruneModel(
  center: Vec3,
  cellCount: Uint32Array,
  cellLogDistSum: Float64Array,
  vertexCount: number,
  foregroundCoreRadiusP75: number,
  medianLogScale: number,
  config: FixSkyConfigV1
): { model: FixSkyPruneModel; maxProtectedSkylineRad: number } {
  const azBins = FIX_SKY_PRUNE_AZ_BINS;
  const elBins = FIX_SKY_PRUNE_EL_BINS;
  const horizonElBin = elBins / 2; // 18 => 0 deg
  const foregroundRadius = foregroundCoreRadiusP75 * config.pruneDistanceMultiplier;
  const minCellSupport = Math.max(2, Math.min(8, Math.round(vertexCount / 250_000)));

  const meanDepth = new Float64Array(azBins * elBins);
  for (let i = 0; i < cellCount.length; i += 1) {
    if (cellCount[i] > 0) {
      meanDepth[i] = Math.exp(cellLogDistSum[i] / cellCount[i]);
    }
  }

  const protectedCell = new Uint8Array(azBins * elBins);
  const queue: number[] = [];
  const enqueue = (idx: number) => {
    if (protectedCell[idx]) return;
    protectedCell[idx] = 1;
    queue.push(idx);
  };

  // Seed 1: Occupied cells at/below horizon OR inside foreground core
  for (let a = 0; a < azBins; a += 1) {
    for (let e = 0; e < elBins; e += 1) {
      const idx = a * elBins + e;
      if (cellCount[idx] < minCellSupport) continue;
      if (e <= horizonElBin || meanDepth[idx] <= foregroundRadius) {
        enqueue(idx);
      }
    }
  }

  // Seed 2: Horizontally contiguous depth-consistent ridge bands near horizon (0..+25 deg)
  for (let e = horizonElBin + 1; e <= Math.min(elBins - 1, horizonElBin + 4); e += 1) {
    const visited = new Uint8Array(azBins);
    for (let a = 0; a < azBins; a += 1) {
      if (visited[a]) continue;
      const startIdx = a * elBins + e;
      if (cellCount[startIdx] < minCellSupport) continue;

      const run: number[] = [a];
      visited[a] = 1;
      // Walk forward cyclically
      let cur = a;
      for (let step = 0; step < azBins - 1; step += 1) {
        const next = (cur + 1) % azBins;
        if (visited[next]) break;
        const nextIdx = next * elBins + e;
        if (cellCount[nextIdx] < minCellSupport) break;
        if (!depthContinuous(meanDepth[cur * elBins + e], meanDepth[nextIdx])) break;
        visited[next] = 1;
        run.push(next);
        cur = next;
      }
      // Walk backward cyclically
      cur = a;
      for (let step = 0; step < azBins - 1; step += 1) {
        const prev = (cur - 1 + azBins) % azBins;
        if (visited[prev]) break;
        const prevIdx = prev * elBins + e;
        if (cellCount[prevIdx] < minCellSupport) break;
        if (!depthContinuous(meanDepth[cur * elBins + e], meanDepth[prevIdx])) break;
        visited[prev] = 1;
        run.push(prev);
        cur = prev;
      }

      if (run.length >= 3) {
        for (const az of run) enqueue(az * elBins + e);
      }
    }
  }

  // Depth-continuous 8-connected flood fill upward along connected mountain/terrain silhouettes
  let head = 0;
  while (head < queue.length) {
    const idx = queue[head++];
    const a = Math.floor(idx / elBins);
    const e = idx - a * elBins;
    const curDepth = meanDepth[idx];

    for (let da = -1; da <= 1; da += 1) {
      const na = (a + da + azBins) % azBins;
      for (let de = -1; de <= 1; de += 1) {
        if (da === 0 && de === 0) continue;
        const ne = e + de;
        if (ne < 0 || ne >= elBins) continue;
        const nIdx = na * elBins + ne;
        if (protectedCell[nIdx] || cellCount[nIdx] < minCellSupport) continue;
        if (depthContinuous(curDepth, meanDepth[nIdx])) {
          enqueue(nIdx);
        }
      }
    }
  }

  const maxElByAz = new Int32Array(azBins);
  for (let a = 0; a < azBins; a += 1) {
    let best = horizonElBin;
    for (let e = horizonElBin; e < elBins; e += 1) {
      if (protectedCell[a * elBins + e]) best = e;
    }
    maxElByAz[a] = best;
  }

  const guardBandRad = ((8 - 4 * config.pruneSensitivity) * Math.PI) / 180;
  const protectedSkylineRad = new Float64Array(azBins);
  let maxProtectedSkylineRad = 0;

  for (let a = 0; a < azBins; a += 1) {
    const prev = (a - 1 + azBins) % azBins;
    const next = (a + 1) % azBins;
    const dilatedBin = Math.max(maxElByAz[prev], maxElByAz[a], maxElByAz[next]);
    const binTopRad = -Math.PI / 2 + ((dilatedBin + 1) * Math.PI) / elBins;
    const skyline = Math.min(Math.PI / 2, binTopRad + guardBandRad);
    protectedSkylineRad[a] = skyline;
    if (skyline > maxProtectedSkylineRad) maxProtectedSkylineRad = skyline;
  }

  return {
    model: {
      center,
      foregroundRadius,
      medianLogScale,
      minCellSupport,
      cellCount,
      protectedCell,
      protectedSkylineRad
    },
    maxProtectedSkylineRad
  };
}

function shouldPruneVertex(
  view: DataView,
  rowOffset: number,
  offsets: FixSkyPropOffsets,
  analysis: FixSkyAnalysisSummary,
  pruneModel: FixSkyPruneModel,
  config: FixSkyConfigV1
): boolean {
  if (!config.pruneSkyFloaters) return false;

  const x = view.getFloat32(rowOffset + offsets.x, true);
  const y = view.getFloat32(rowOffset + offsets.y, true);
  const z = view.getFloat32(rowOffset + offsets.z, true);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;

  const vx = x - pruneModel.center[0];
  const vy = y - pruneModel.center[1];
  const vz = z - pruneModel.center[2];
  const dist = Math.hypot(vx, vy, vz);
  // Hard Gate 1: strictly beyond foreground radius
  if (dist <= pruneModel.foregroundRadius || dist <= 1e-6) return false;

  const { e1, e2, up } = analysis.basis;
  const h = clamp((vx * up[0] + vy * up[1] + vz * up[2]) / dist, -1, 1);
  const elev = Math.asin(h);
  if (elev <= 0) return false;

  const x1 = vx * e1[0] + vy * e1[1] + vz * e1[2];
  const x2 = vx * e2[0] + vy * e2[1] + vz * e2[2];
  const twoPi = Math.PI * 2;
  const az = Math.atan2(x2, x1);
  const azWrapped = az < 0 ? az + twoPi : az;

  const azBins = FIX_SKY_PRUNE_AZ_BINS;
  const elBins = FIX_SKY_PRUNE_EL_BINS;
  const pAz = Math.min(azBins - 1, Math.floor((azWrapped / twoPi) * azBins));
  const pEl = Math.max(0, Math.min(elBins - 1, Math.floor(((elev + Math.PI / 2) / Math.PI) * elBins)));

  // Hard Gate 2: strictly above protected skyline + guard band
  if (elev <= pruneModel.protectedSkylineRad[pAz]) return false;

  // Hard Gate 3: not inside any depth-connected terrain silhouette cell
  if (pruneModel.protectedCell[pAz * elBins + pEl]) return false;

  // Indicator 1: isolated / low angular neighborhood support
  let neighborhoodSupport = 0;
  for (let da = -1; da <= 1; da += 1) {
    const na = (pAz + da + azBins) % azBins;
    for (let de = -1; de <= 1; de += 1) {
      const ne = pEl + de;
      if (ne < 0 || ne >= elBins) continue;
      neighborhoodSupport += pruneModel.cellCount[na * elBins + ne];
    }
  }
  const maxIsolatedSupport = Math.max(
    3,
    Math.round(pruneModel.minCellSupport * (1.5 + config.pruneSensitivity * 2))
  );
  if (neighborhoodSupport > maxIsolatedSupport) return false;

  // Indicator 2: anomalous scale OR low opacity
  const opacityLogit = view.getFloat32(rowOffset + offsets.opacity, true);
  const alpha = Number.isFinite(opacityLogit) ? sigmoid(opacityLogit) : 1;
  const ls0 = view.getFloat32(rowOffset + offsets.scale0, true);
  const ls1 = view.getFloat32(rowOffset + offsets.scale1, true);
  const ls2 = view.getFloat32(rowOffset + offsets.scale2, true);

  const isLowOpacity = alpha < 0.2 + 0.35 * config.pruneSensitivity;
  let isAnomalousScale = false;
  if (Number.isFinite(ls0) && Number.isFinite(ls1) && Number.isFinite(ls2)) {
    const meanLogScale = (ls0 + ls1 + ls2) / 3;
    const maxLogScale = Math.max(ls0, ls1, ls2);
    const minLogScale = Math.min(ls0, ls1, ls2);
    const maxLinearScale = Math.exp(Math.min(maxLogScale, 20));
    isAnomalousScale =
      meanLogScale > pruneModel.medianLogScale + (1.8 - 0.8 * config.pruneSensitivity) ||
      maxLinearScale > 0.08 * dist ||
      maxLogScale - minLogScale > 3.2;
  }
  if (!isLowOpacity && !isAnomalousScale) return false;

  // Indicator 3: sky-consistent color OR dark sky-void artifact
  const r = clamp01(0.5 + SH_C0 * view.getFloat32(rowOffset + offsets.dc0, true));
  const g = clamp01(0.5 + SH_C0 * view.getFloat32(rowOffset + offsets.dc1, true));
  const b = clamp01(0.5 + SH_C0 * view.getFloat32(rowOffset + offsets.dc2, true));
  const skyRgb = evaluateFixSkyColor(h, azWrapped, analysis.horizonBinColors, analysis.zenithRgb, config);
  const colorDist = Math.hypot(r - skyRgb[0], g - skyRgb[1], b - skyRgb[2]);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const sat = Math.max(r, g, b) - Math.min(r, g, b);

  const isSkyConsistent =
    colorDist <= 0.42 + 0.2 * config.pruneSensitivity ||
    (lum < 0.08 && sat < 0.25) ||
    (b > r + 0.06 && b > 0.35 && lum > 0.3);

  return isSkyConsistent;
}

/**
 * Streams a PLY source in bounded chunks to compute robust scene bounds,
 * horizon-ring atmosphere colors, protected terrain skyline, and exact floater prune count.
 */
export async function analyzeFixSky(
  source: ByteSource,
  partialConfig?: Partial<FixSkyConfigV1>,
  options: { chunkVertices?: number; onProgress?: (fraction: number) => void } = {}
): Promise<FixSkyAnalysisContext> {
  const config = normalizeFixSkyConfig(partialConfig);
  if (config.upVector) Object.freeze(config.upVector);
  Object.freeze(config);
  const header = await readPlyHeader(source);
  const offsets = validateFixSkyPlyHeader(header, source.size);
  const chunkVertices = boundedChunkVertices(header.vertexStride, options.chunkVertices);

  // Full-stream 64-bit digest over every byte of the source PLY, fed incrementally
  // from header + Pass 1 chunks (+ priorShell tail if any) so zero extra parent reads occur.
  const sourceDigest = new StreamingDigest64();
  await hashByteRange(source, 0, header.headerByteLength, sourceDigest);

  // Detect & validate prior baked sky shell from header metadata comment
  const parsedPrior = parsePriorFixSkyShellComment(header);
  const priorShell =
    parsedPrior && (await validatePriorFixSkyShellTail(source, header, offsets, parsedPrior))
      ? parsedPrior
      : null;
  const effectiveParentCount = priorShell ? priorShell.shellStart : header.vertexCount;
  const parentStreamHeader: PlyHeader =
    effectiveParentCount === header.vertexCount
      ? header
      : { ...header, vertexCount: effectiveParentCount };

  // Pass 1: Deterministic strided sampling for robust median center, P99 radius, and scale distribution
  const boundsStep = Math.max(1, Math.ceil(effectiveParentCount / BOUNDS_SAMPLE_LIMIT));
  const nonDiskPts: Vec3[] = [];
  const candidateShellPts: Vec3[] = [];
  const allSamples: Array<{
    pt: Vec3;
    alpha: number;
    ls0: number;
    ls1: number;
    ls2: number;
    meanLogScale: number;
  }> = [];

  for await (const chunk of streamPlyVertexChunks(source, parentStreamHeader, { chunkVertices })) {
    sourceDigest.update(chunk.bytes);
    const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
    for (let i = 0; i < chunk.vertexCount; i += 1) {
      const globalIdx = chunk.startVertex + i;
      if (globalIdx % boundsStep !== 0) continue;

      const row = i * header.vertexStride;
      const x = view.getFloat32(row + offsets.x, true);
      const y = view.getFloat32(row + offsets.y, true);
      const z = view.getFloat32(row + offsets.z, true);
      const opLogit = view.getFloat32(row + offsets.opacity, true);
      const ls0 = view.getFloat32(row + offsets.scale0, true);
      const ls1 = view.getFloat32(row + offsets.scale1, true);
      const ls2 = view.getFloat32(row + offsets.scale2, true);

      if (
        !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) ||
        !Number.isFinite(opLogit) ||
        !Number.isFinite(ls0) || !Number.isFinite(ls1) || !Number.isFinite(ls2)
      ) {
        continue;
      }

      const alpha = sigmoid(opLogit);
      if (alpha < 0.05) continue;

      const pt: Vec3 = [x, y, z];
      const meanLogScale = (ls0 + ls1 + ls2) / 3;
      allSamples.push({ pt, alpha, ls0, ls1, ls2, meanLogScale });
      if (!priorShell) {
        if (isFlatOpaqueDisk(alpha, ls0, ls1, ls2)) {
          candidateShellPts.push(pt);
        } else {
          nonDiskPts.push(pt);
        }
      }
    }
    options.onProgress?.(((chunk.startVertex + chunk.vertexCount) / effectiveParentCount) * 0.35);
  }

  // Hash any stripped prior sky-shell tail so sourceToken covers 100% of source bytes
  const parentEndByte = header.headerByteLength + effectiveParentCount * header.vertexStride;
  if (parentEndByte < source.size) {
    await hashByteRange(source, parentEndByte, source.size, sourceDigest);
  }
  const sourceToken = formatSourceToken(source.size, header, sourceDigest.finalize());

  // Fallback geometric shell detection for comment-stripped PLYs
  const fallbackShell = priorShell ? null : detectFallbackPriorSkyShell(nonDiskPts, candidateShellPts);

  const primaryPts: Vec3[] = [];
  const primaryScales: number[] = [];
  for (const s of allSamples) {
    if (
      fallbackShell &&
      isPointOnFallbackShell(s.pt[0], s.pt[1], s.pt[2], s.alpha, s.ls0, s.ls1, s.ls2, fallbackShell)
    ) {
      continue;
    }
    primaryPts.push(s.pt);
    primaryScales.push(s.meanLogScale);
  }

  const sampledPts = primaryPts.length > 0 ? primaryPts : allSamples.map(s => s.pt);
  const sampledScales = primaryPts.length > 0 ? primaryScales : allSamples.map(s => s.meanLogScale);

  let center: Vec3 = [0, 0, 0];
  let sceneRadiusP99 = 1;
  let foregroundCoreRadiusP75 = 1;
  let medianLogScale = -3;

  if (sampledPts.length > 0) {
    const xs = sampledPts.map(p => p[0]);
    const ys = sampledPts.map(p => p[1]);
    const zs = sampledPts.map(p => p[2]);
    center = [medianOf(xs), medianOf(ys), medianOf(zs)];

    const dists = sampledPts.map(p => Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2]));
    dists.sort((a, b) => a - b);
    sceneRadiusP99 = Math.max(1e-3, quantileSorted(dists, 0.99));
    foregroundCoreRadiusP75 = Math.max(1e-3, quantileSorted(dists, 0.75));
    medianLogScale = medianOf([...sampledScales]);
  }

  const rawRadius = Math.max(config.radiusMultiplier * sceneRadiusP99, config.minRadius ?? 0);
  const shellRadius = Math.min(FIX_SKY_MAX_RADIUS, Math.max(sceneRadiusP99 * 1.5, rawRadius));
  const basis = buildFixSkyBasis(config.upVector, config.horizonPitchDeg);

  const skirtSin = Math.sin((config.skirtElevationDeg * Math.PI) / 180);
  const shellSigma =
    1.4 * shellRadius * Math.sqrt((2 * Math.PI * (1 - skirtSin)) / config.shellSplatCount);

  // Pass 2: Horizon-ring color bins (36) + Azimuth×Elevation occupancy map (72×36)
  const horizonStride = Math.max(1, Math.ceil(effectiveParentCount / HORIZON_SAMPLE_TARGET));
  const binR: number[][] = Array.from({ length: FIX_SKY_AZIMUTH_BINS }, () => []);
  const binG: number[][] = Array.from({ length: FIX_SKY_AZIMUTH_BINS }, () => []);
  const binB: number[][] = Array.from({ length: FIX_SKY_AZIMUTH_BINS }, () => []);
  const cellCount = new Uint32Array(FIX_SKY_PRUNE_AZ_BINS * FIX_SKY_PRUNE_EL_BINS);
  const cellLogDistSum = new Float64Array(FIX_SKY_PRUNE_AZ_BINS * FIX_SKY_PRUNE_EL_BINS);

  const twoPi = Math.PI * 2;
  const minHorizonDist = 0.35 * sceneRadiusP99;
  let fallbackShellCount = 0;

  for await (const chunk of streamPlyVertexChunks(source, parentStreamHeader, { chunkVertices })) {
    const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
    for (let i = 0; i < chunk.vertexCount; i += 1) {
      const globalIdx = chunk.startVertex + i;
      const row = i * header.vertexStride;
      const x = view.getFloat32(row + offsets.x, true);
      const y = view.getFloat32(row + offsets.y, true);
      const z = view.getFloat32(row + offsets.z, true);
      const opLogit = view.getFloat32(row + offsets.opacity, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(opLogit)) {
        continue;
      }
      const alpha = sigmoid(opLogit);
      if (alpha < 0.05) continue;

      if (fallbackShell) {
        const ls0 = view.getFloat32(row + offsets.scale0, true);
        const ls1 = view.getFloat32(row + offsets.scale1, true);
        const ls2 = view.getFloat32(row + offsets.scale2, true);
        if (isPointOnFallbackShell(x, y, z, alpha, ls0, ls1, ls2, fallbackShell)) {
          fallbackShellCount += 1;
          continue;
        }
      }

      const vx = x - center[0];
      const vy = y - center[1];
      const vz = z - center[2];
      const dist = Math.hypot(vx, vy, vz);
      if (dist <= 1e-6) continue;

      const h = clamp((vx * basis.up[0] + vy * basis.up[1] + vz * basis.up[2]) / dist, -1, 1);
      const elev = Math.asin(h);
      const x1 = vx * basis.e1[0] + vy * basis.e1[1] + vz * basis.e1[2];
      const x2 = vx * basis.e2[0] + vy * basis.e2[1] + vz * basis.e2[2];
      const az = Math.atan2(x2, x1);
      const azWrapped = az < 0 ? az + twoPi : az;

      const pAz = Math.min(FIX_SKY_PRUNE_AZ_BINS - 1, Math.floor((azWrapped / twoPi) * FIX_SKY_PRUNE_AZ_BINS));
      const pEl = Math.max(
        0,
        Math.min(FIX_SKY_PRUNE_EL_BINS - 1, Math.floor(((elev + Math.PI / 2) / Math.PI) * FIX_SKY_PRUNE_EL_BINS))
      );
      // Exclude near-center points (< 35% of P75 core radius) from the angular skyline occupancy map
      // so objects sitting directly beside the median center C do not cast high-elevation parallax shadows
      // across distant sky; all points within foregroundRadius remain unconditionally protected by Hard Gate 1.
      if (dist >= 0.35 * foregroundCoreRadiusP75) {
        const cIdx = pAz * FIX_SKY_PRUNE_EL_BINS + pEl;
        cellCount[cIdx] += 1;
        cellLogDistSum[cIdx] += Math.log(Math.max(dist, 1e-4));
      }

      if (
        globalIdx % horizonStride === 0 &&
        alpha >= 0.15 &&
        dist >= minHorizonDist &&
        elev >= HORIZON_MIN_ELEV_RAD &&
        elev <= HORIZON_MAX_ELEV_RAD
      ) {
        const hBin = Math.min(FIX_SKY_AZIMUTH_BINS - 1, Math.floor((azWrapped / twoPi) * FIX_SKY_AZIMUTH_BINS));
        if (binR[hBin].length < HORIZON_BIN_CAP) {
          const dc0 = view.getFloat32(row + offsets.dc0, true);
          const dc1 = view.getFloat32(row + offsets.dc1, true);
          const dc2 = view.getFloat32(row + offsets.dc2, true);
          if (Number.isFinite(dc0) && Number.isFinite(dc1) && Number.isFinite(dc2)) {
            binR[hBin].push(clamp01(0.5 + SH_C0 * dc0));
            binG[hBin].push(clamp01(0.5 + SH_C0 * dc1));
            binB[hBin].push(clamp01(0.5 + SH_C0 * dc2));
          }
        }
      }
    }
    options.onProgress?.(0.35 + ((chunk.startVertex + chunk.vertexCount) / effectiveParentCount) * 0.4);
  }

  let populatedAzimuthBins = 0;
  let totalHorizonSamples = 0;
  const binMedians: Array<[number, number, number] | null> = new Array(FIX_SKY_AZIMUTH_BINS).fill(null);
  for (let b = 0; b < FIX_SKY_AZIMUTH_BINS; b += 1) {
    if (binR[b].length > 0) {
      populatedAzimuthBins += 1;
      totalHorizonSamples += binR[b].length;
      binMedians[b] = [medianOf(binR[b]), medianOf(binG[b]), medianOf(binB[b])];
    }
  }

  const usedFallbackHorizonColor = populatedAzimuthBins < 3 || totalHorizonSamples < 6;
  const rawHorizonBins: Array<[number, number, number]> = new Array(FIX_SKY_AZIMUTH_BINS);
  if (usedFallbackHorizonColor) {
    const fallback = FALLBACK_HORIZON_RGB[config.style];
    for (let b = 0; b < FIX_SKY_AZIMUTH_BINS; b += 1) {
      rawHorizonBins[b] = [...fallback];
    }
  } else {
    for (let b = 0; b < FIX_SKY_AZIMUTH_BINS; b += 1) {
      if (binMedians[b]) {
        rawHorizonBins[b] = [...binMedians[b]!];
        continue;
      }
      // Circular interpolation between nearest populated CCW and CW bins
      let dPrev = 1;
      while (dPrev < FIX_SKY_AZIMUTH_BINS && !binMedians[(b - dPrev + FIX_SKY_AZIMUTH_BINS) % FIX_SKY_AZIMUTH_BINS]) {
        dPrev += 1;
      }
      let dNext = 1;
      while (dNext < FIX_SKY_AZIMUTH_BINS && !binMedians[(b + dNext) % FIX_SKY_AZIMUTH_BINS]) {
        dNext += 1;
      }
      const prevColor = binMedians[(b - dPrev + FIX_SKY_AZIMUTH_BINS) % FIX_SKY_AZIMUTH_BINS]!;
      const nextColor = binMedians[(b + dNext) % FIX_SKY_AZIMUTH_BINS]!;
      rawHorizonBins[b] = lerpRgb(prevColor, nextColor, dPrev / (dPrev + dNext));
    }
  }

  const priorShellVertexCount = priorShell ? priorShell.shellCount : fallbackShellCount;
  const effectiveSceneVertexCount = Math.max(1, effectiveParentCount - fallbackShellCount);
  const { horizonBinColors, meanHorizonRgb, zenithRgb } = styleAtmosphereColors(rawHorizonBins, config);
  const { model: pruneModel, maxProtectedSkylineRad } = buildPruneModel(
    center,
    cellCount,
    cellLogDistSum,
    effectiveSceneVertexCount,
    foregroundCoreRadiusP75,
    medianLogScale,
    config
  );

  const analysis: FixSkyAnalysisSummary = {
    inputVertexCount: header.vertexCount,
    sampledVertexCount: sampledPts.length,
    center,
    sceneRadiusP99,
    foregroundCoreRadiusP75,
    shellRadius,
    basis,
    populatedAzimuthBins,
    horizonBinColors,
    meanHorizonRgb,
    zenithRgb,
    usedFallbackHorizonColor,
    maxProtectedSkylineRad,
    prunedCandidateCount: 0,
    priorShellVertexCount,
    shellSigma
  };

  // Pass 3 (only when pruning is enabled): exact count of pruned vertices (excluding stripped prior shell)
  // and recomputation of final sky-shell bounds (C, r=P99, R, sigma) over retained scene vertices so
  // baking twice with pruneSkyFloaters=true is strictly idempotent.
  if (config.pruneSkyFloaters) {
    const initialRetainedStep = Math.max(1, Math.ceil(effectiveSceneVertexCount / BOUNDS_SAMPLE_LIMIT));
    const sampleRetainedPoints = async (step: number): Promise<{ pts: Vec3[]; prunedCount: number }> => {
      const pts: Vec3[] = [];
      let pruned = 0;
      let retainedIdx = 0;
      for await (const chunk of streamPlyVertexChunks(source, parentStreamHeader, { chunkVertices })) {
        const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
        for (let i = 0; i < chunk.vertexCount; i += 1) {
          const row = i * header.vertexStride;
          if (fallbackShell && isFallbackPriorSkyShellVertex(view, row, offsets, fallbackShell)) {
            continue;
          }
          if (shouldPruneVertex(view, row, offsets, analysis, pruneModel, config)) {
            pruned += 1;
            continue;
          }
          const curRetainedIdx = retainedIdx;
          retainedIdx += 1;
          if (curRetainedIdx % step !== 0) continue;

          const x = view.getFloat32(row + offsets.x, true);
          const y = view.getFloat32(row + offsets.y, true);
          const z = view.getFloat32(row + offsets.z, true);
          const opLogit = view.getFloat32(row + offsets.opacity, true);
          const ls0 = view.getFloat32(row + offsets.scale0, true);
          const ls1 = view.getFloat32(row + offsets.scale1, true);
          const ls2 = view.getFloat32(row + offsets.scale2, true);
          if (
            !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) ||
            !Number.isFinite(opLogit) ||
            !Number.isFinite(ls0) || !Number.isFinite(ls1) || !Number.isFinite(ls2)
          ) {
            continue;
          }
          if (sigmoid(opLogit) < 0.05) continue;
          pts.push([x, y, z]);
        }
        options.onProgress?.(0.75 + ((chunk.startVertex + chunk.vertexCount) / effectiveParentCount) * 0.25);
      }
      return { pts, prunedCount: pruned };
    };

    let { pts: retainedPts, prunedCount } = await sampleRetainedPoints(initialRetainedStep);
    const exactRetainedCount = Math.max(0, effectiveSceneVertexCount - prunedCount);
    const exactRetainedStep = Math.max(1, Math.ceil(exactRetainedCount / BOUNDS_SAMPLE_LIMIT));
    if (prunedCount > 0 && exactRetainedStep !== initialRetainedStep) {
      ({ pts: retainedPts, prunedCount } = await sampleRetainedPoints(exactRetainedStep));
    }
    analysis.prunedCandidateCount = prunedCount;

    if (prunedCount > 0 && retainedPts.length > 0) {
      const rXs = retainedPts.map(p => p[0]);
      const rYs = retainedPts.map(p => p[1]);
      const rZs = retainedPts.map(p => p[2]);
      const retainedCenter: Vec3 = [medianOf(rXs), medianOf(rYs), medianOf(rZs)];
      const rDists = retainedPts.map(p =>
        Math.hypot(p[0] - retainedCenter[0], p[1] - retainedCenter[1], p[2] - retainedCenter[2])
      );
      rDists.sort((a, b) => a - b);
      const retainedP99 = Math.max(1e-3, quantileSorted(rDists, 0.99));
      const retainedP75 = Math.max(1e-3, quantileSorted(rDists, 0.75));
      const retainedRawRadius = Math.max(config.radiusMultiplier * retainedP99, config.minRadius ?? 0);
      const retainedShellRadius = Math.min(
        FIX_SKY_MAX_RADIUS,
        Math.max(retainedP99 * 1.5, retainedRawRadius)
      );
      const retainedShellSigma =
        1.4 * retainedShellRadius * Math.sqrt((2 * Math.PI * (1 - skirtSin)) / config.shellSplatCount);

      analysis.sampledVertexCount = retainedPts.length;
      analysis.center = retainedCenter;
      analysis.sceneRadiusP99 = retainedP99;
      analysis.foregroundCoreRadiusP75 = retainedP75;
      analysis.shellRadius = retainedShellRadius;
      analysis.shellSigma = retainedShellSigma;
    }
  } else {
    options.onProgress?.(1);
  }

  return {
    header,
    config,
    analysis,
    offsets,
    pruneModel,
    sourceByteLength: source.size,
    sourceToken,
    priorShell,
    fallbackShell
  };
}

/**
 * Evaluates a single Fibonacci spherical sky-shell splat at index `i` in [0 .. N-1].
 */
export function evaluateSkyShellSplat(
  index: number,
  analysis: FixSkyAnalysisSummary,
  config: FixSkyConfigV1
): {
  position: Vec3;
  normal: Vec3;
  rotWxyz: [number, number, number, number];
  logScale: Vec3;
  opacityLogit: number;
  rgb: [number, number, number];
} {
  const nTotal = config.shellSplatCount;
  const a = Math.sin((config.skirtElevationDeg * Math.PI) / 180);
  const h = a + ((1 - a) * (index + 0.5)) / nTotal;
  const sinTheta = Math.sqrt(Math.max(0, 1 - h * h));
  const phi = index * FIX_SKY_GOLDEN_ANGLE;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const { e1, e2, up } = analysis.basis;
  const dx = h * up[0] + sinTheta * (cosPhi * e1[0] + sinPhi * e2[0]);
  const dy = h * up[1] + sinTheta * (cosPhi * e1[1] + sinPhi * e2[1]);
  const dz = h * up[2] + sinTheta * (cosPhi * e1[2] + sinPhi * e2[2]);

  const R = analysis.shellRadius;
  const position: Vec3 = [
    analysis.center[0] + R * dx,
    analysis.center[1] + R * dy,
    analysis.center[2] + R * dz
  ];

  const normal: Vec3 = [-dx, -dy, -dz];
  const rotWxyz = quaternionFromPlusZToNormal(normal);

  const sigma = analysis.shellSigma;
  const logSigma = Math.log(Math.max(sigma, 1e-6));
  const logNormal = Math.log(Math.max(0.02 * sigma, 1e-6));
  const rgb = evaluateFixSkyColor(h, phi, analysis.horizonBinColors, analysis.zenithRgb, config);

  return {
    position,
    normal,
    rotWxyz,
    logScale: [logSigma, logSigma, logNormal],
    opacityLogit: FIX_SKY_SHELL_OPACITY_LOGIT,
    rgb
  };
}

/**
 * Generates a contiguous slice of binary float32 sky-shell vertices matching the parent PLY's
 * exact property layout byte-for-byte. All `f_rest_*` coefficients are explicitly zeroed.
 */
export function buildFixSkyShellChunk(
  header: PlyHeader,
  offsets: FixSkyPropOffsets,
  analysis: FixSkyAnalysisSummary,
  config: FixSkyConfigV1,
  startIndex: number,
  count: number
): Uint8Array {
  const stride = header.vertexStride;
  const out = new Uint8Array(count * stride); // zero-initialized => all f_rest_* and extras are 0.0
  const view = new DataView(out.buffer);

  const nTotal = config.shellSplatCount;
  const a = Math.sin((config.skirtElevationDeg * Math.PI) / 180);
  const R = analysis.shellRadius;
  const { e1, e2, up } = analysis.basis;
  const cx = analysis.center[0];
  const cy = analysis.center[1];
  const cz = analysis.center[2];

  const sigma = analysis.shellSigma;
  const logSigma = Math.log(Math.max(sigma, 1e-6));
  const logNormal = Math.log(Math.max(0.02 * sigma, 1e-6));

  for (let local = 0; local < count; local += 1) {
    const i = startIndex + local;
    const row = local * stride;

    const h = a + ((1 - a) * (i + 0.5)) / nTotal;
    const sinTheta = Math.sqrt(Math.max(0, 1 - h * h));
    const phi = i * FIX_SKY_GOLDEN_ANGLE;
    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);

    const dx = h * up[0] + sinTheta * (cosPhi * e1[0] + sinPhi * e2[0]);
    const dy = h * up[1] + sinTheta * (cosPhi * e1[1] + sinPhi * e2[1]);
    const dz = h * up[2] + sinTheta * (cosPhi * e1[2] + sinPhi * e2[2]);

    const nx = -dx;
    const ny = -dy;
    const nz = -dz;
    const q = quaternionFromPlusZToNormal([nx, ny, nz]);
    const rgb = evaluateFixSkyColor(h, phi, analysis.horizonBinColors, analysis.zenithRgb, config);

    view.setFloat32(row + offsets.x, cx + R * dx, true);
    view.setFloat32(row + offsets.y, cy + R * dy, true);
    view.setFloat32(row + offsets.z, cz + R * dz, true);

    if (offsets.nx !== undefined) view.setFloat32(row + offsets.nx, nx, true);
    if (offsets.ny !== undefined) view.setFloat32(row + offsets.ny, ny, true);
    if (offsets.nz !== undefined) view.setFloat32(row + offsets.nz, nz, true);

    view.setFloat32(row + offsets.dc0, (rgb[0] - 0.5) / SH_C0, true);
    view.setFloat32(row + offsets.dc1, (rgb[1] - 0.5) / SH_C0, true);
    view.setFloat32(row + offsets.dc2, (rgb[2] - 0.5) / SH_C0, true);

    view.setFloat32(row + offsets.opacity, FIX_SKY_SHELL_OPACITY_LOGIT, true);
    view.setFloat32(row + offsets.scale0, logSigma, true);
    view.setFloat32(row + offsets.scale1, logSigma, true);
    view.setFloat32(row + offsets.scale2, logNormal, true);

    view.setFloat32(row + offsets.rot0, q[0], true);
    view.setFloat32(row + offsets.rot1, q[1], true);
    view.setFloat32(row + offsets.rot2, q[2], true);
    view.setFloat32(row + offsets.rot3, q[3], true);
  }

  return out;
}

/**
 * Generates lightweight typed-array preview data for interactive 3D dome rendering
 * without encoding or allocating a full PLY buffer.
 */
export function generateSkyShellPreviewSplats(
  analysis: FixSkyAnalysisSummary,
  config: FixSkyConfigV1,
  maxPreviewCount = 6000
): SkyShellPreviewData {
  const nTotal = config.shellSplatCount;
  const step = Math.max(1, Math.ceil(nTotal / Math.max(64, maxPreviewCount)));
  const count = Math.ceil(nTotal / step);
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const rotationsWxyz = new Float32Array(count * 4);

  // Compensate disk sigma slightly when subsampling for preview so dome stays gap-free visually
  const previewSigma = analysis.shellSigma * Math.sqrt(step);

  let outIdx = 0;
  for (let i = 0; i < nTotal && outIdx < count; i += step) {
    const splat = evaluateSkyShellSplat(i, analysis, config);
    const i3 = outIdx * 3;
    const i4 = outIdx * 4;
    positions[i3] = splat.position[0];
    positions[i3 + 1] = splat.position[1];
    positions[i3 + 2] = splat.position[2];
    colors[i3] = splat.rgb[0];
    colors[i3 + 1] = splat.rgb[1];
    colors[i3 + 2] = splat.rgb[2];
    rotationsWxyz[i4] = splat.rotWxyz[0];
    rotationsWxyz[i4 + 1] = splat.rotWxyz[1];
    rotationsWxyz[i4 + 2] = splat.rotWxyz[2];
    rotationsWxyz[i4 + 3] = splat.rotWxyz[3];
    outIdx += 1;
  }

  return {
    count: outIdx,
    positions,
    colors,
    sigma: previewSigma,
    thickness: 0.02 * previewSigma,
    rotationsWxyz
  };
}

/**
 * Encodes the updated PLY header preserving the parent schema's exact property order,
 * scalar types, and comments while updating `element vertex <outputVertexCount>`.
 */
export function encodeFixSkyPlyHeader(
  header: PlyHeader,
  outputVertexCount: number,
  shellMeta?: FixSkyPriorShellMeta
): Uint8Array {
  const preservedComments = header.comments.filter(
    c => !/^splats_fix_sky_v1\b/.test(c.trim()) && !/^splat-tools fix-sky v1\b/.test(c.trim())
  );
  const shellStart = shellMeta?.shellStart ?? outputVertexCount;
  const shellCount = shellMeta?.shellCount ?? 0;
  const lines = [
    'ply',
    'format binary_little_endian 1.0',
    ...preservedComments.map(c => `comment ${c}`),
    `comment splats_fix_sky_v1 shell_start=${shellStart} shell_count=${shellCount}`,
    `element vertex ${outputVertexCount}`,
    ...header.vertexProperties.map(p => `property ${p.type} ${p.name}`),
    'end_header'
  ];
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

/**
 * Streams a Fix Sky output PLY in bounded chunks:
 * 1. Updated PLY header preserving the parent float32 schema byte-for-byte
 * 2. Retained parent vertex rows copied byte-for-byte verbatim (excluding prior sky shell & pruned floaters)
 * 3. Appended Fibonacci spherical sky-shell vertices
 */
export async function* streamFixSkyPlyChunks(
  source: ByteSource,
  partialConfig?: Partial<FixSkyConfigV1>,
  options: FixSkyRunOptions = {}
): AsyncGenerator<Uint8Array> {
  let ctx: FixSkyAnalysisContext;
  if (options.analysisContext) {
    await assertFixSkyAnalysisContextMatches(source, options.analysisContext, partialConfig);
    ctx = options.analysisContext;
  } else {
    ctx = await analyzeFixSky(source, partialConfig, {
      chunkVertices: options.chunkVertices,
      onProgress: f => options.onProgress?.(f * 0.45)
    });
  }

  const { header, config, analysis, offsets, pruneModel, priorShell, fallbackShell } = ctx;
  const chunkVertices = boundedChunkVertices(header.vertexStride, options.chunkVertices);
  const effectiveParentCount = priorShell ? priorShell.shellStart : header.vertexCount;
  const parentStreamHeader: PlyHeader =
    effectiveParentCount === header.vertexCount
      ? header
      : { ...header, vertexCount: effectiveParentCount };
  const priorShellVertexCount = analysis.priorShellVertexCount ?? 0;
  const doPrune = config.pruneSkyFloaters && analysis.prunedCandidateCount > 0;
  const hasFallbackShell = fallbackShell !== null && priorShellVertexCount > 0;
  const expectedRetained =
    effectiveParentCount - (priorShell ? 0 : priorShellVertexCount) - (doPrune ? analysis.prunedCandidateCount : 0);
  const outputVertexCount = expectedRetained + config.shellSplatCount;
  const headerBytes = encodeFixSkyPlyHeader(header, outputVertexCount, {
    shellStart: expectedRetained,
    shellCount: config.shellSplatCount
  });

  yield headerBytes;

  let outputByteLength = headerBytes.byteLength;
  let actualRetained = 0;
  let actualPruned = 0;
  const stride = header.vertexStride;
  const needsRowFilter = doPrune || hasFallbackShell;

  for await (const chunk of streamPlyVertexChunks(source, parentStreamHeader, { chunkVertices })) {
    if (!needsRowFilter) {
      outputByteLength += chunk.bytes.byteLength;
      actualRetained += chunk.vertexCount;
      yield chunk.bytes;
    } else {
      const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
      const keepFlags = new Uint8Array(chunk.vertexCount);
      let keepCount = 0;
      for (let i = 0; i < chunk.vertexCount; i += 1) {
        const row = i * stride;
        if (hasFallbackShell && isFallbackPriorSkyShellVertex(view, row, offsets, fallbackShell)) {
          continue;
        }
        if (doPrune && shouldPruneVertex(view, row, offsets, analysis, pruneModel, config)) {
          actualPruned += 1;
        } else {
          keepFlags[i] = 1;
          keepCount += 1;
        }
      }
      if (keepCount === chunk.vertexCount) {
        outputByteLength += chunk.bytes.byteLength;
        actualRetained += chunk.vertexCount;
        yield chunk.bytes;
      } else if (keepCount > 0) {
        const filtered = new Uint8Array(keepCount * stride);
        let writeRow = 0;
        for (let i = 0; i < chunk.vertexCount; i += 1) {
          if (!keepFlags[i]) continue;
          filtered.set(chunk.bytes.subarray(i * stride, (i + 1) * stride), writeRow * stride);
          writeRow += 1;
        }
        outputByteLength += filtered.byteLength;
        actualRetained += keepCount;
        yield filtered;
      }
    }
    options.onProgress?.(0.45 + ((chunk.startVertex + chunk.vertexCount) / effectiveParentCount) * 0.4);
  }

  if (actualRetained !== expectedRetained) {
    throw new Error(
      `Fix Sky invariant violation: retained vertex count ${actualRetained} does not match header count ${expectedRetained}`
    );
  }

  let shellCursor = 0;
  while (shellCursor < config.shellSplatCount) {
    const batch = Math.min(chunkVertices, config.shellSplatCount - shellCursor);
    const shellChunk = buildFixSkyShellChunk(header, offsets, analysis, config, shellCursor, batch);
    outputByteLength += shellChunk.byteLength;
    yield shellChunk;
    shellCursor += batch;
    options.onProgress?.(0.85 + (shellCursor / config.shellSplatCount) * 0.15);
  }

  const summary: FixSkyResultSummary = {
    config,
    analysis,
    inputVertexCount: header.vertexCount,
    retainedParentVertexCount: actualRetained,
    prunedVertexCount: actualPruned,
    priorShellVertexCount,
    shellVertexCount: config.shellSplatCount,
    outputVertexCount: actualRetained + config.shellSplatCount,
    outputByteLength,
    reusedSourceSlices: false
  };
  options.onSummary?.(summary);
}

/**
 * Streams a Fix Sky output PLY directly into a writable sink (such as a browser
 * `FileSystemWritableFileStream` or bounded chunk flusher) with strictly bounded RAM.
 */
export async function writeFixSkyPlyToSink(
  source: ByteSource,
  sink: FixSkyWritableSink,
  partialConfig?: Partial<FixSkyConfigV1>,
  options: Omit<FixSkyRunOptions, 'onSummary'> = {}
): Promise<FixSkyResultSummary> {
  let summary: FixSkyResultSummary | null = null;
  for await (const chunk of streamFixSkyPlyChunks(source, partialConfig, {
    ...options,
    onSummary: s => {
      summary = s;
    }
  })) {
    await sink.write(chunk);
  }
  if (!summary) {
    throw new Error('Fix Sky stream ended without producing a result summary');
  }
  return summary;
}

/**
 * Produces a ready-to-download or Tray-ready `Blob` for a browser `File`/`Blob`.
 * Uses zero-copy `sourceBlob.slice(...)` runs for surviving parent vertices — both when
 * pruning is disabled AND when pruning/stripping removes scattered vertices — and compacts
 * pathological alternating-vertex overflows through a single reusable bounded working buffer
 * (`<= 4 MiB`) flushed into immutable `Blob` segments so live JS heap stays strictly bounded.
 */
export async function bakeFixSkyBlob(
  sourceBlob: Blob,
  partialConfig?: Partial<FixSkyConfigV1>,
  options: FixSkyBlobOptions = {}
): Promise<{ blob: Blob; summary: FixSkyResultSummary }> {
  const source = byteSourceFromBlob(sourceBlob);
  let ctx: FixSkyAnalysisContext;
  if (options.analysisContext) {
    await assertFixSkyAnalysisContextMatches(source, options.analysisContext, partialConfig);
    ctx = options.analysisContext;
  } else {
    ctx = await analyzeFixSky(source, partialConfig, {
      chunkVertices: options.chunkVertices,
      onProgress: f => options.onProgress?.(f * 0.5)
    });
  }

  const { header, config, analysis, offsets, pruneModel, priorShell, fallbackShell } = ctx;
  const stride = header.vertexStride;
  const chunkVertices = boundedChunkVertices(stride, options.chunkVertices);
  const effectiveParentCount = priorShell ? priorShell.shellStart : header.vertexCount;
  const parentStreamHeader: PlyHeader =
    effectiveParentCount === header.vertexCount
      ? header
      : { ...header, vertexCount: effectiveParentCount };
  const priorShellVertexCount = analysis.priorShellVertexCount ?? 0;
  const doPrune = config.pruneSkyFloaters && analysis.prunedCandidateCount > 0;
  const hasFallbackShell = fallbackShell !== null && priorShellVertexCount > 0;
  const expectedRetained =
    effectiveParentCount - (priorShell ? 0 : priorShellVertexCount) - (doPrune ? analysis.prunedCandidateCount : 0);
  const outputVertexCount = expectedRetained + config.shellSplatCount;
  const headerBytes = encodeFixSkyPlyHeader(header, outputVertexCount, {
    shellStart: expectedRetained,
    shellCount: config.shellSplatCount
  });

  // Store ONLY immutable Blob segments (never raw Uint8Arrays) so live JS typed-array heap
  // remains strictly bounded regardless of file size or fragmentation.
  const parts: Blob[] = [new Blob([headerBytes as BlobPart])];
  let outputByteLength = headerBytes.byteLength;
  let actualRetained = 0;
  let actualPruned = 0;
  let blobSliceCount = 0;

  const compactPartsIfNeeded = () => {
    if (parts.length >= MAX_ACCUMULATED_BLOB_PARTS) {
      const merged = new Blob(parts, { type: 'application/octet-stream' });
      parts.length = 0;
      parts.push(merged);
    }
  };

  if (!doPrune && !hasFallbackShell) {
    if (effectiveParentCount > 0) {
      const parentSlice = sourceBlob.slice(
        header.headerByteLength,
        header.headerByteLength + effectiveParentCount * stride
      );
      parts.push(parentSlice);
      outputByteLength += parentSlice.size;
      blobSliceCount = 1;
    }
    actualRetained = effectiveParentCount;
  } else {
    // Walk keep/drop mask in bounded chunks and coalesce contiguous surviving index runs
    // [runStart, runEnd) across chunk boundaries into zero-copy Blob slices.
    // Once the zero-copy slice cap is hit, compact tiny runs into a single reusable <= 4 MiB
    // working buffer and flush immutable Blob segments so JS heap stays strictly bounded.
    const maxZeroCopySlices = Math.max(
      0,
      Math.floor(options.maxZeroCopySlices ?? MAX_ZERO_COPY_BLOB_SLICES)
    );
    const workBufCapacity = Math.max(
      stride,
      Math.min(
        COALESCE_BUFFER_MAX_BYTES,
        Math.floor(options.coalesceBufferBytes ?? COALESCE_BUFFER_DEFAULT_BYTES)
      )
    );
    let runStart = -1;
    let runEnd = -1;
    let workBuf: Uint8Array | null = null;
    let workOffset = 0;

    const flushWorkBuf = () => {
      if (!workBuf || workOffset === 0) return;
      parts.push(new Blob([workBuf.subarray(0, workOffset) as BlobPart]));
      outputByteLength += workOffset;
      workOffset = 0;
      compactPartsIfNeeded();
    };

    const appendToWorkBuf = (bytes: Uint8Array) => {
      if (!workBuf) {
        workBuf = new Uint8Array(workBufCapacity);
      }
      let srcOff = 0;
      while (srcOff < bytes.byteLength) {
        const space = workBuf.byteLength - workOffset;
        if (space === 0) {
          flushWorkBuf();
          continue;
        }
        const take = Math.min(space, bytes.byteLength - srcOff);
        workBuf.set(bytes.subarray(srcOff, srcOff + take), workOffset);
        workOffset += take;
        srcOff += take;
        if (workOffset >= workBuf.byteLength) {
          flushWorkBuf();
        }
      }
    };

    const emitSurvivingRun = async (
      startVertex: number,
      endVertex: number,
      activeChunk?: { startVertex: number; vertexCount: number; bytes: Uint8Array }
    ): Promise<void> => {
      if (endVertex <= startVertex) return;
      const byteStart = header.headerByteLength + startVertex * stride;
      const byteEnd = header.headerByteLength + endVertex * stride;
      const runBytes = byteEnd - byteStart;

      if (blobSliceCount < maxZeroCopySlices || runBytes >= TINY_RUN_COALESCE_THRESHOLD_BYTES) {
        flushWorkBuf();
        const slice = sourceBlob.slice(byteStart, byteEnd);
        parts.push(slice);
        outputByteLength += slice.size;
        blobSliceCount += 1;
        compactPartsIfNeeded();
      } else if (
        activeChunk &&
        startVertex >= activeChunk.startVertex &&
        endVertex <= activeChunk.startVertex + activeChunk.vertexCount
      ) {
        const relStart = (startVertex - activeChunk.startVertex) * stride;
        const relEnd = (endVertex - activeChunk.startVertex) * stride;
        appendToWorkBuf(activeChunk.bytes.subarray(relStart, relEnd));
      } else {
        const copy = await source.readSlice(byteStart, byteEnd);
        appendToWorkBuf(copy);
      }
    };

    const progressBase = options.analysisContext ? 0 : 0.5;
    const progressSpan = options.analysisContext ? 0.7 : 0.35;

    for await (const chunk of streamPlyVertexChunks(source, parentStreamHeader, { chunkVertices })) {
      const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
      for (let i = 0; i < chunk.vertexCount; i += 1) {
        const globalIdx = chunk.startVertex + i;
        const row = i * stride;
        const dropFallback =
          hasFallbackShell && isFallbackPriorSkyShellVertex(view, row, offsets, fallbackShell);
        const dropFloater =
          !dropFallback && doPrune && shouldPruneVertex(view, row, offsets, analysis, pruneModel, config);

        if (dropFallback || dropFloater) {
          if (dropFloater) actualPruned += 1;
          if (runStart !== -1) {
            await emitSurvivingRun(runStart, runEnd, chunk);
            runStart = -1;
            runEnd = -1;
          }
        } else {
          actualRetained += 1;
          if (runStart === -1) {
            runStart = globalIdx;
            runEnd = globalIdx + 1;
          } else if (runEnd === globalIdx) {
            runEnd = globalIdx + 1;
          } else {
            await emitSurvivingRun(runStart, runEnd, chunk);
            runStart = globalIdx;
            runEnd = globalIdx + 1;
          }
        }
      }
      options.onProgress?.(
        progressBase + ((chunk.startVertex + chunk.vertexCount) / effectiveParentCount) * progressSpan
      );
    }

    if (runStart !== -1) {
      await emitSurvivingRun(runStart, runEnd);
    }
    flushWorkBuf();
    workBuf = null;

    if (actualRetained !== expectedRetained) {
      throw new Error(
        `Fix Sky invariant violation: retained vertex count ${actualRetained} does not match header count ${expectedRetained}`
      );
    }
  }

  const shellProgressBase =
    !doPrune && !hasFallbackShell
      ? options.analysisContext
        ? 0
        : 0.5
      : options.analysisContext
        ? 0.7
        : 0.85;
  const shellProgressSpan = 1 - shellProgressBase;
  let shellCursor = 0;
  while (shellCursor < config.shellSplatCount) {
    const batch = Math.min(chunkVertices, config.shellSplatCount - shellCursor);
    const shellChunk = buildFixSkyShellChunk(header, offsets, analysis, config, shellCursor, batch);
    parts.push(new Blob([shellChunk as BlobPart]));
    outputByteLength += shellChunk.byteLength;
    compactPartsIfNeeded();
    shellCursor += batch;
    options.onProgress?.(shellProgressBase + (shellCursor / config.shellSplatCount) * shellProgressSpan);
  }

  const summary: FixSkyResultSummary = {
    config,
    analysis,
    inputVertexCount: header.vertexCount,
    retainedParentVertexCount: actualRetained,
    prunedVertexCount: actualPruned,
    priorShellVertexCount,
    shellVertexCount: config.shellSplatCount,
    outputVertexCount,
    outputByteLength,
    reusedSourceSlices: blobSliceCount > 0 || actualRetained === 0
  };
  return {
    blob: new Blob(parts, { type: 'application/octet-stream' }),
    summary
  };
}

/**
 * Streams a bounded preview sample of the parent splats along with exact per-sample
 * prune flags so the browser UI can preview large PLYs without loading the full file into RAM.
 */
export async function sampleFixSkyPreviewSplats(
  source: ByteSource,
  ctx: FixSkyAnalysisContext,
  options: { sampleLimit?: number; chunkVertices?: number } = {}
): Promise<{
  count: number;
  positions: Float32Array;
  colors: Float32Array;
  prunedFlags: Uint8Array;
}> {
  await assertFixSkyAnalysisContextMatches(source, ctx);
  const { header, offsets, analysis, pruneModel, config, priorShell, fallbackShell } = ctx;
  const effectiveParentCount = priorShell ? priorShell.shellStart : header.vertexCount;
  const parentStreamHeader: PlyHeader =
    effectiveParentCount === header.vertexCount
      ? header
      : { ...header, vertexCount: effectiveParentCount };
  const sampleLimit = Math.max(100, options.sampleLimit ?? 60_000);
  const step = Math.max(1, Math.ceil(effectiveParentCount / sampleLimit));

  const posList: number[] = [];
  const colList: number[] = [];
  const prunedList: number[] = [];

  for await (const chunk of streamPlyVertexChunks(source, parentStreamHeader, { chunkVertices: options.chunkVertices })) {
    const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
    for (let i = 0; i < chunk.vertexCount; i += 1) {
      const globalIdx = chunk.startVertex + i;
      const row = i * header.vertexStride;
      if (fallbackShell && isFallbackPriorSkyShellVertex(view, row, offsets, fallbackShell)) {
        continue;
      }
      const pruned = config.pruneSkyFloaters
        ? shouldPruneVertex(view, row, offsets, analysis, pruneModel, config)
        : false;

      // Always include pruned candidates (up to 4096) so the user can clearly see them in preview
      if (globalIdx % step !== 0 && !(pruned && prunedList.length < sampleLimit + 4096)) {
        continue;
      }

      const x = view.getFloat32(row + offsets.x, true);
      const y = view.getFloat32(row + offsets.y, true);
      const z = view.getFloat32(row + offsets.z, true);
      const opLogit = view.getFloat32(row + offsets.opacity, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(opLogit)) {
        continue;
      }
      if (!pruned && sigmoid(opLogit) < 0.05) continue;

      posList.push(x, y, z);
      colList.push(
        clamp01(0.5 + SH_C0 * view.getFloat32(row + offsets.dc0, true)),
        clamp01(0.5 + SH_C0 * view.getFloat32(row + offsets.dc1, true)),
        clamp01(0.5 + SH_C0 * view.getFloat32(row + offsets.dc2, true))
      );
      prunedList.push(pruned ? 1 : 0);
    }
  }

  return {
    count: prunedList.length,
    positions: new Float32Array(posList),
    colors: new Float32Array(colList),
    prunedFlags: new Uint8Array(prunedList)
  };
}
