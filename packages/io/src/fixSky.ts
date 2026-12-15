import {
  DEFAULT_FIX_SKY_UP_VECTOR,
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

export const FIX_SKY_AZIMUTH_BINS = 36;
export const FIX_SKY_PRUNE_AZ_BINS = 72;
export const FIX_SKY_PRUNE_EL_BINS = 36;
export const FIX_SKY_MAX_RADIUS = 4000;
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
  foregroundRadius: number;
  medianLogScale: number;
  minCellSupport: number;
  cellCount: Uint32Array;
  protectedCell: Uint8Array;
  protectedSkylineRad: Float64Array;
}

export interface FixSkyAnalysisContext {
  readonly header: PlyHeader;
  readonly config: FixSkyConfigV1;
  readonly analysis: FixSkyAnalysisSummary;
  readonly offsets: FixSkyPropOffsets;
  readonly pruneModel: FixSkyPruneModel;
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

function isLikelyPriorSkyShell(alpha: number, logS0: number, logS1: number, logS2: number): boolean {
  if (alpha < 0.99) return false;
  if (logS0 > 20 || logS1 > 20 || logS2 > 20) return true;
  const s0 = Math.exp(logS0);
  const s1 = Math.exp(logS1);
  const s2 = Math.exp(logS2);
  const maxT = Math.max(s0, s1);
  const minT = Math.min(s0, s1);
  return minT >= 2.0 && Math.abs(s0 - s1) <= 0.05 * maxT && s2 <= 0.04 * minT;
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

  const vx = x - analysis.center[0];
  const vy = y - analysis.center[1];
  const vz = z - analysis.center[2];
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
  const header = await readPlyHeader(source);
  const offsets = validateFixSkyPlyHeader(header, source.size);
  const chunkVertices = Math.max(1, options.chunkVertices ?? 65_536);

  // Pass 1: Deterministic strided sampling for robust median center, P99 radius, and scale distribution
  const boundsStep = Math.max(1, Math.ceil(header.vertexCount / BOUNDS_SAMPLE_LIMIT));
  const primaryPts: Vec3[] = [];
  const primaryScales: number[] = [];
  const allPts: Vec3[] = [];
  const allScales: number[] = [];

  for await (const chunk of streamPlyVertexChunks(source, header, { chunkVertices })) {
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

      const meanLogScale = (ls0 + ls1 + ls2) / 3;
      allPts.push([x, y, z]);
      allScales.push(meanLogScale);
      if (!isLikelyPriorSkyShell(alpha, ls0, ls1, ls2)) {
        primaryPts.push([x, y, z]);
        primaryScales.push(meanLogScale);
      }
    }
    options.onProgress?.((chunk.startVertex + chunk.vertexCount) / header.vertexCount * 0.35);
  }

  const sampledPts = primaryPts.length > 0 ? primaryPts : allPts;
  const sampledScales = primaryPts.length > 0 ? primaryScales : allScales;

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
  const horizonStride = Math.max(1, Math.ceil(header.vertexCount / HORIZON_SAMPLE_TARGET));
  const binR: number[][] = Array.from({ length: FIX_SKY_AZIMUTH_BINS }, () => []);
  const binG: number[][] = Array.from({ length: FIX_SKY_AZIMUTH_BINS }, () => []);
  const binB: number[][] = Array.from({ length: FIX_SKY_AZIMUTH_BINS }, () => []);
  const cellCount = new Uint32Array(FIX_SKY_PRUNE_AZ_BINS * FIX_SKY_PRUNE_EL_BINS);
  const cellLogDistSum = new Float64Array(FIX_SKY_PRUNE_AZ_BINS * FIX_SKY_PRUNE_EL_BINS);

  const twoPi = Math.PI * 2;
  const minHorizonDist = 0.35 * sceneRadiusP99;

  for await (const chunk of streamPlyVertexChunks(source, header, { chunkVertices })) {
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

      const ls0 = view.getFloat32(row + offsets.scale0, true);
      const ls1 = view.getFloat32(row + offsets.scale1, true);
      const ls2 = view.getFloat32(row + offsets.scale2, true);
      if (Number.isFinite(ls0) && Number.isFinite(ls1) && Number.isFinite(ls2)) {
        if (isLikelyPriorSkyShell(alpha, ls0, ls1, ls2)) continue;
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
    options.onProgress?.(0.35 + ((chunk.startVertex + chunk.vertexCount) / header.vertexCount) * 0.4);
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

  const { horizonBinColors, meanHorizonRgb, zenithRgb } = styleAtmosphereColors(rawHorizonBins, config);
  const { model: pruneModel, maxProtectedSkylineRad } = buildPruneModel(
    cellCount,
    cellLogDistSum,
    header.vertexCount,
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
    shellSigma
  };

  // Pass 3 (only when pruning is enabled): exact count of pruned vertices
  if (config.pruneSkyFloaters) {
    let prunedCount = 0;
    for await (const chunk of streamPlyVertexChunks(source, header, { chunkVertices })) {
      const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
      for (let i = 0; i < chunk.vertexCount; i += 1) {
        if (shouldPruneVertex(view, i * header.vertexStride, offsets, analysis, pruneModel, config)) {
          prunedCount += 1;
        }
      }
      options.onProgress?.(0.75 + ((chunk.startVertex + chunk.vertexCount) / header.vertexCount) * 0.25);
    }
    analysis.prunedCandidateCount = prunedCount;
  } else {
    options.onProgress?.(1);
  }

  return { header, config, analysis, offsets, pruneModel };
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
export function encodeFixSkyPlyHeader(header: PlyHeader, outputVertexCount: number): Uint8Array {
  const lines = [
    'ply',
    'format binary_little_endian 1.0',
    ...header.comments.map(c => `comment ${c}`),
    `comment splat-tools fix-sky v1 vertices=${outputVertexCount}`,
    `element vertex ${outputVertexCount}`,
    ...header.vertexProperties.map(p => `property ${p.type} ${p.name}`),
    'end_header'
  ];
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

/**
 * Streams a Fix Sky output PLY in bounded chunks:
 * 1. Updated PLY header preserving the parent float32 schema byte-for-byte
 * 2. Retained parent vertex rows copied byte-for-byte verbatim
 * 3. Appended Fibonacci spherical sky-shell vertices
 */
export async function* streamFixSkyPlyChunks(
  source: ByteSource,
  partialConfig?: Partial<FixSkyConfigV1>,
  options: FixSkyRunOptions = {}
): AsyncGenerator<Uint8Array> {
  const chunkVertices = Math.max(1, options.chunkVertices ?? 65_536);
  const ctx =
    options.analysisContext ??
    (await analyzeFixSky(source, partialConfig, {
      chunkVertices,
      onProgress: f => options.onProgress?.(f * 0.45)
    }));

  const { header, config, analysis, offsets, pruneModel } = ctx;
  const retainedParentVertexCount = header.vertexCount - analysis.prunedCandidateCount;
  const outputVertexCount = retainedParentVertexCount + config.shellSplatCount;
  const headerBytes = encodeFixSkyPlyHeader(header, outputVertexCount);

  yield headerBytes;

  let outputByteLength = headerBytes.byteLength;
  let actualRetained = 0;
  let actualPruned = 0;
  const stride = header.vertexStride;
  const doPrune = config.pruneSkyFloaters && analysis.prunedCandidateCount > 0;

  for await (const chunk of streamPlyVertexChunks(source, header, { chunkVertices })) {
    if (!doPrune) {
      outputByteLength += chunk.bytes.byteLength;
      actualRetained += chunk.vertexCount;
      yield chunk.bytes;
    } else {
      const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
      const keepFlags = new Uint8Array(chunk.vertexCount);
      let keepCount = 0;
      for (let i = 0; i < chunk.vertexCount; i += 1) {
        if (shouldPruneVertex(view, i * stride, offsets, analysis, pruneModel, config)) {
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
    options.onProgress?.(0.45 + ((chunk.startVertex + chunk.vertexCount) / header.vertexCount) * 0.4);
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
    shellVertexCount: config.shellSplatCount,
    outputVertexCount: actualRetained + config.shellSplatCount,
    outputByteLength,
    reusedSourceSlices: false
  };
  options.onSummary?.(summary);
}

/**
 * Produces a ready-to-download or Tray-ready `Blob` for a browser `File`/`Blob`.
 * When pruning is disabled (or deletes 0 splats), reuses the original parent `Blob` slice
 * directly with zero copy of the parent vertex payload.
 */
export async function bakeFixSkyBlob(
  sourceBlob: Blob,
  partialConfig?: Partial<FixSkyConfigV1>,
  options: Omit<FixSkyRunOptions, 'onSummary'> = {}
): Promise<{ blob: Blob; summary: FixSkyResultSummary }> {
  const source = byteSourceFromBlob(sourceBlob);
  const chunkVertices = Math.max(1, options.chunkVertices ?? 65_536);
  const ctx =
    options.analysisContext ??
    (await analyzeFixSky(source, partialConfig, {
      chunkVertices,
      onProgress: f => options.onProgress?.(f * 0.5)
    }));

  const { header, config, analysis, offsets } = ctx;
  const doPrune = config.pruneSkyFloaters && analysis.prunedCandidateCount > 0;

  if (!doPrune) {
    const outputVertexCount = header.vertexCount + config.shellSplatCount;
    const headerBytes = encodeFixSkyPlyHeader(header, outputVertexCount);
    const parentVertexBytes = header.vertexCount * header.vertexStride;
    const parentSlice = sourceBlob.slice(
      header.headerByteLength,
      header.headerByteLength + parentVertexBytes
    );
    const parts: BlobPart[] = [headerBytes as BlobPart, parentSlice];
    let outputByteLength = headerBytes.byteLength + parentSlice.size;

    let shellCursor = 0;
    while (shellCursor < config.shellSplatCount) {
      const batch = Math.min(chunkVertices, config.shellSplatCount - shellCursor);
      const shellChunk = buildFixSkyShellChunk(header, offsets, analysis, config, shellCursor, batch);
      parts.push(shellChunk as BlobPart);
      outputByteLength += shellChunk.byteLength;
      shellCursor += batch;
      options.onProgress?.(0.5 + (shellCursor / config.shellSplatCount) * 0.5);
    }

    const summary: FixSkyResultSummary = {
      config,
      analysis,
      inputVertexCount: header.vertexCount,
      retainedParentVertexCount: header.vertexCount,
      prunedVertexCount: 0,
      shellVertexCount: config.shellSplatCount,
      outputVertexCount,
      outputByteLength,
      reusedSourceSlices: true
    };
    return {
      blob: new Blob(parts, { type: 'application/octet-stream' }),
      summary
    };
  }

  const parts: BlobPart[] = [];
  let capturedSummary: FixSkyResultSummary | null = null;
  for await (const chunk of streamFixSkyPlyChunks(source, config, {
    chunkVertices,
    analysisContext: ctx,
    onProgress: options.onProgress,
    onSummary: s => {
      capturedSummary = s;
    }
  })) {
    parts.push(chunk as BlobPart);
  }
  return {
    blob: new Blob(parts, { type: 'application/octet-stream' }),
    summary: capturedSummary!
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
  const { header, offsets, analysis, pruneModel, config } = ctx;
  const sampleLimit = Math.max(100, options.sampleLimit ?? 60_000);
  const step = Math.max(1, Math.ceil(header.vertexCount / sampleLimit));

  const posList: number[] = [];
  const colList: number[] = [];
  const prunedList: number[] = [];

  for await (const chunk of streamPlyVertexChunks(source, header, { chunkVertices: options.chunkVertices })) {
    const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
    for (let i = 0; i < chunk.vertexCount; i += 1) {
      const globalIdx = chunk.startVertex + i;
      const row = i * header.vertexStride;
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
