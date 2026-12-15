import type { JsonSchemaProperty } from './commands';
import { isFiniteNumber, isVec3, type ValidationResult, type Vec3 } from './math';

export type FixSkyStyle = 'horizon-match' | 'clear-blue' | 'soft-overcast';

export const FIX_SKY_MAX_RADIUS = 4000;

export const FIX_SKY_STYLES: readonly FixSkyStyle[] = [
  'horizon-match',
  'clear-blue',
  'soft-overcast'
] as const;

/**
 * Default up vector in raw 3DGS / COLMAP / OpenCV / PlayCanvas PLY model coordinates.
 * Standard COLMAP/OpenCV cameras have +X right, +Y down, +Z forward, so world zenith is -Y.
 */
export const DEFAULT_FIX_SKY_UP_VECTOR: Vec3 = [0, -1, 0];

export interface FixSkyConfigV1 {
  version: 1;
  style: FixSkyStyle;
  /** Number of spherical sky-shell Gaussians to bake (default 24,000). */
  shellSplatCount: number;
  /** Lower skirt elevation in degrees below horizon (default -12). */
  skirtElevationDeg: number;
  /** Sky dome radius multiplier relative to scene P99 radius (default 6). */
  radiusMultiplier: number;
  /** Horizon pitch tilt in degrees applied to the orthonormal basis (default 0). */
  horizonPitchDeg: number;
  /** Atmospheric haze blend strength [0..1] (default 0.35). */
  hazeStrength: number;
  /** Color temperature warmth shift [-1..1] (default 0). */
  warmth: number;
  /** Upper-dome cloud/atmosphere softness [0..1] (default 0.3). */
  cloudSoftness: number;
  /** Whether to prune isolated sky floaters (default false). */
  pruneSkyFloaters: boolean;
  /** Foreground core radius multiplier beyond which floater pruning may act (default 1.15). */
  pruneDistanceMultiplier: number;
  /** Floater pruning sensitivity [0..1] (default 0.5). */
  pruneSensitivity: number;
  /**
   * Optional unit up vector in parent PLY model coordinates.
   * Defaults to `[0, -1, 0]` (COLMAP / OpenCV / 3DGS / PlayCanvas raw PLY convention).
   */
  upVector?: Vec3;
  /** Optional minimum dome radius floor in scene units (default 0). */
  minRadius?: number;
}

export const DEFAULT_FIX_SKY_CONFIG_V1: Readonly<FixSkyConfigV1> = {
  version: 1,
  style: 'horizon-match',
  shellSplatCount: 24000,
  skirtElevationDeg: -12,
  radiusMultiplier: 6,
  horizonPitchDeg: 0,
  hazeStrength: 0.35,
  warmth: 0,
  cloudSoftness: 0.3,
  pruneSkyFloaters: false,
  pruneDistanceMultiplier: 1.15,
  pruneSensitivity: 0.5,
  upVector: [0, -1, 0],
  minRadius: 0
};

export interface FixSkyBasis {
  e1: Vec3;
  e2: Vec3;
  up: Vec3;
}

export interface FixSkyAnalysisSummary {
  /** Total vertices in input PLY. */
  inputVertexCount: number;
  /** Number of deterministically sampled finite meaningful-opacity (alpha >= 0.05) splats. */
  sampledVertexCount: number;
  /** Coordinate-wise median center C in parent PLY model coordinates. */
  center: Vec3;
  /** P99 distance from C across sampled meaningful-opacity splats. */
  sceneRadiusP99: number;
  /** P75 core distance from C used as foreground anchor for floater pruning. */
  foregroundCoreRadiusP75: number;
  /** Clamped sky dome radius R = clamp(max(radiusMultiplier * r, minRadius), r * 1.5, 4000). */
  shellRadius: number;
  /** Orthonormal basis (e1, e2, up) after applying horizonPitchDeg. */
  basis: FixSkyBasis;
  /** Number of 10° azimuth bins (out of 36) populated from scene horizon splats. */
  populatedAzimuthBins: number;
  /** 36 RGB [0..1] horizon-ring colors (circularly interpolated across empty bins, or fallback). */
  horizonBinColors: Array<[number, number, number]>;
  /** Mean RGB [0..1] across the 36 horizon bins. */
  meanHorizonRgb: [number, number, number];
  /** Computed zenith RGB [0..1] for the active style and atmosphere controls. */
  zenithRgb: [number, number, number];
  /** True when insufficient horizon splats required the style's explicit fallback horizon color. */
  usedFallbackHorizonColor: boolean;
  /** Highest protected terrain skyline elevation (radians) across azimuth bins. */
  maxProtectedSkylineRad: number;
  /** Exact count of parent splats matched by the Table-Rock-safe floater pruner (0 when disabled). */
  prunedCandidateCount: number;
  /** Count of prior baked Fix Sky shell vertices detected and excluded/replaced (0 when none). */
  priorShellVertexCount?: number;
  /** Tangent disk linear scale sigma for baked sky-shell Gaussians. */
  shellSigma: number;
}

export interface FixSkyResultSummary {
  config: FixSkyConfigV1;
  analysis: FixSkyAnalysisSummary;
  inputVertexCount: number;
  retainedParentVertexCount: number;
  prunedVertexCount: number;
  priorShellVertexCount?: number;
  shellVertexCount: number;
  outputVertexCount: number;
  outputByteLength: number;
  reusedSourceSlices: boolean;
}

export const FIX_SKY_CONFIG_V1_SCHEMA: JsonSchemaProperty = {
  type: 'object',
  properties: {
    style: { type: 'string', enum: FIX_SKY_STYLES },
    shellSplatCount: { type: 'integer', minimum: 64, maximum: 120000 },
    skirtElevationDeg: { type: 'number', minimum: -60, maximum: 0 },
    radiusMultiplier: { type: 'number', minimum: 1.5, maximum: 50 },
    horizonPitchDeg: { type: 'number', minimum: -45, maximum: 45 },
    hazeStrength: { type: 'number', minimum: 0, maximum: 1 },
    warmth: { type: 'number', minimum: -1, maximum: 1 },
    cloudSoftness: { type: 'number', minimum: 0, maximum: 1 },
    pruneSkyFloaters: { type: 'boolean' },
    pruneDistanceMultiplier: { type: 'number', minimum: 0.5, maximum: 5 },
    pruneSensitivity: { type: 'number', minimum: 0, maximum: 1 },
    upVector: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
    minRadius: { type: 'number', minimum: 0, maximum: FIX_SKY_MAX_RADIUS }
  }
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function normalizeFixSkyConfig(partial?: Partial<FixSkyConfigV1>): FixSkyConfigV1 {
  const src = partial ?? {};
  const style: FixSkyStyle =
    src.style && FIX_SKY_STYLES.includes(src.style) ? src.style : DEFAULT_FIX_SKY_CONFIG_V1.style;

  const rawUp = src.upVector && isVec3(src.upVector) ? src.upVector : DEFAULT_FIX_SKY_UP_VECTOR;
  const upLen = Math.hypot(rawUp[0], rawUp[1], rawUp[2]);
  const upVector: Vec3 =
    upLen > 1e-8
      ? [rawUp[0] / upLen, rawUp[1] / upLen, rawUp[2] / upLen]
      : [...DEFAULT_FIX_SKY_UP_VECTOR];

  return {
    version: 1,
    style,
    shellSplatCount: isFiniteNumber(src.shellSplatCount)
      ? Math.round(clamp(src.shellSplatCount, 64, 120_000))
      : DEFAULT_FIX_SKY_CONFIG_V1.shellSplatCount,
    skirtElevationDeg: isFiniteNumber(src.skirtElevationDeg)
      ? clamp(src.skirtElevationDeg, -60, 0)
      : DEFAULT_FIX_SKY_CONFIG_V1.skirtElevationDeg,
    radiusMultiplier: isFiniteNumber(src.radiusMultiplier)
      ? clamp(src.radiusMultiplier, 1.5, 50)
      : DEFAULT_FIX_SKY_CONFIG_V1.radiusMultiplier,
    horizonPitchDeg: isFiniteNumber(src.horizonPitchDeg)
      ? clamp(src.horizonPitchDeg, -45, 45)
      : DEFAULT_FIX_SKY_CONFIG_V1.horizonPitchDeg,
    hazeStrength: isFiniteNumber(src.hazeStrength)
      ? clamp(src.hazeStrength, 0, 1)
      : DEFAULT_FIX_SKY_CONFIG_V1.hazeStrength,
    warmth: isFiniteNumber(src.warmth)
      ? clamp(src.warmth, -1, 1)
      : DEFAULT_FIX_SKY_CONFIG_V1.warmth,
    cloudSoftness: isFiniteNumber(src.cloudSoftness)
      ? clamp(src.cloudSoftness, 0, 1)
      : DEFAULT_FIX_SKY_CONFIG_V1.cloudSoftness,
    pruneSkyFloaters:
      typeof src.pruneSkyFloaters === 'boolean'
        ? src.pruneSkyFloaters
        : DEFAULT_FIX_SKY_CONFIG_V1.pruneSkyFloaters,
    pruneDistanceMultiplier: isFiniteNumber(src.pruneDistanceMultiplier)
      ? clamp(src.pruneDistanceMultiplier, 0.5, 5)
      : DEFAULT_FIX_SKY_CONFIG_V1.pruneDistanceMultiplier,
    pruneSensitivity: isFiniteNumber(src.pruneSensitivity)
      ? clamp(src.pruneSensitivity, 0, 1)
      : DEFAULT_FIX_SKY_CONFIG_V1.pruneSensitivity,
    upVector,
    minRadius: isFiniteNumber(src.minRadius) ? clamp(src.minRadius, 0, FIX_SKY_MAX_RADIUS) : 0
  };
}

export function fixSkyConfigsEqual(a: FixSkyConfigV1, b: FixSkyConfigV1): boolean {
  const upA = a.upVector ?? DEFAULT_FIX_SKY_UP_VECTOR;
  const upB = b.upVector ?? DEFAULT_FIX_SKY_UP_VECTOR;
  return (
    a.version === b.version &&
    a.style === b.style &&
    a.shellSplatCount === b.shellSplatCount &&
    a.skirtElevationDeg === b.skirtElevationDeg &&
    a.radiusMultiplier === b.radiusMultiplier &&
    a.horizonPitchDeg === b.horizonPitchDeg &&
    a.hazeStrength === b.hazeStrength &&
    a.warmth === b.warmth &&
    a.cloudSoftness === b.cloudSoftness &&
    a.pruneSkyFloaters === b.pruneSkyFloaters &&
    a.pruneDistanceMultiplier === b.pruneDistanceMultiplier &&
    a.pruneSensitivity === b.pruneSensitivity &&
    (a.minRadius ?? 0) === (b.minRadius ?? 0) &&
    upA[0] === upB[0] &&
    upA[1] === upB[1] &&
    upA[2] === upB[2]
  );
}

export function validateFixSkyConfig(value: unknown): ValidationResult<FixSkyConfigV1> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['FixSkyConfigV1 must be an object'] };
  }
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];

  if (obj.version !== 1) errors.push('version must be 1');
  if (typeof obj.style !== 'string' || !FIX_SKY_STYLES.includes(obj.style as FixSkyStyle)) {
    errors.push(`style must be one of: ${FIX_SKY_STYLES.join(', ')}`);
  }
  if (!isFiniteNumber(obj.shellSplatCount) || !Number.isInteger(obj.shellSplatCount) || obj.shellSplatCount < 64 || obj.shellSplatCount > 120_000) {
    errors.push('shellSplatCount must be an integer in [64, 120000]');
  }
  if (!isFiniteNumber(obj.skirtElevationDeg) || obj.skirtElevationDeg < -60 || obj.skirtElevationDeg > 0) {
    errors.push('skirtElevationDeg must be in [-60, 0]');
  }
  if (!isFiniteNumber(obj.radiusMultiplier) || obj.radiusMultiplier < 1.5 || obj.radiusMultiplier > 50) {
    errors.push('radiusMultiplier must be in [1.5, 50]');
  }
  if (!isFiniteNumber(obj.horizonPitchDeg) || obj.horizonPitchDeg < -45 || obj.horizonPitchDeg > 45) {
    errors.push('horizonPitchDeg must be in [-45, 45]');
  }
  if (!isFiniteNumber(obj.hazeStrength) || obj.hazeStrength < 0 || obj.hazeStrength > 1) {
    errors.push('hazeStrength must be in [0, 1]');
  }
  if (!isFiniteNumber(obj.warmth) || obj.warmth < -1 || obj.warmth > 1) {
    errors.push('warmth must be in [-1, 1]');
  }
  if (!isFiniteNumber(obj.cloudSoftness) || obj.cloudSoftness < 0 || obj.cloudSoftness > 1) {
    errors.push('cloudSoftness must be in [0, 1]');
  }
  if (typeof obj.pruneSkyFloaters !== 'boolean') {
    errors.push('pruneSkyFloaters must be a boolean');
  }
  if (!isFiniteNumber(obj.pruneDistanceMultiplier) || obj.pruneDistanceMultiplier < 0.5 || obj.pruneDistanceMultiplier > 5) {
    errors.push('pruneDistanceMultiplier must be in [0.5, 5]');
  }
  if (!isFiniteNumber(obj.pruneSensitivity) || obj.pruneSensitivity < 0 || obj.pruneSensitivity > 1) {
    errors.push('pruneSensitivity must be in [0, 1]');
  }
  if (obj.upVector !== undefined) {
    if (!isVec3(obj.upVector) || Math.hypot(obj.upVector[0], obj.upVector[1], obj.upVector[2]) <= 1e-8) {
      errors.push('upVector must be a non-zero finite Vec3');
    }
  }
  if (
    obj.minRadius !== undefined &&
    (!isFiniteNumber(obj.minRadius) || obj.minRadius < 0 || obj.minRadius > FIX_SKY_MAX_RADIUS)
  ) {
    errors.push(`minRadius must be in [0, ${FIX_SKY_MAX_RADIUS}]`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: normalizeFixSkyConfig(obj as Partial<FixSkyConfigV1>), errors: [] };
}
