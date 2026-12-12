import {
  isFiniteNumber,
  isSim3Transform,
  isVec3,
  type Bounds3,
  type Sim3Transform,
  type ValidationResult,
  type Vec3
} from './math';

export type AlignmentMode = 'overlap' | 'stitch';
export type LandmarkKind = 'match' | 'join' | 'direction' | 'plane';
export type LandmarkQuality = 'unset' | 'good' | 'outlier';
export type CoordinateFrame = 'ply-native' | 'flight-y-up';

export type SessionTelemetryScope = 'none' | 'aggregate-page-views';

export interface PrivacyGuarantee {
  /** Splat files, landmarks, and alignment transforms stay local in browser memory. */
  localOnly: true;
  /** Telemetry scope: files stay local; site may collect aggregate page-view analytics. */
  telemetry: SessionTelemetryScope;
}

export const PRIVACY_BASELINE: PrivacyGuarantee = {
  localOnly: true,
  telemetry: 'aggregate-page-views'
};

export interface SplatSourceDescriptor {
  format: 'ply' | 'sog' | 'spz' | 'splat' | 'unknown';
  vertexCount?: number;
  shDegree?: 0 | 1 | 2 | 3;
  fileSizeBytes?: number;
  bounds?: Bounds3;
  /** Optional privacy-preserving digest (never required to contain raw file path). */
  fingerprint?: string;
}

export interface AlignmentLandmarkPair {
  id: string;
  label?: string;
  kind: LandmarkKind;
  target?: Vec3;
  source?: Vec3;
  enabled: boolean;
  residual?: number;
  quality: LandmarkQuality;
}

export interface AlignmentMetrics {
  rmse: number;
  coarseRmse?: number;
  icpIterations?: number;
  icpInlierRatio?: number;
  warnings: string[];
}

export interface AlignmentSessionV2 {
  schemaVersion: 2;
  tool: 'splat-tools/merge';
  toolUrl: 'https://tools.monroes.space/merge';
  createdAt: string;
  coordinateFrame: CoordinateFrame;
  mode: AlignmentMode;
  privacy: PrivacyGuarantee;
  target: SplatSourceDescriptor;
  source: SplatSourceDescriptor;
  landmarks: AlignmentLandmarkPair[];
  coarseTransform?: Sim3Transform;
  refinedTransform?: Sim3Transform;
  activeTransform?: 'coarse' | 'refined';
  metrics?: AlignmentMetrics;
  notes?: string;
}

export interface CreateAlignmentSessionInput {
  createdAt?: string;
  coordinateFrame?: CoordinateFrame;
  mode: AlignmentMode;
  target: SplatSourceDescriptor;
  source: SplatSourceDescriptor;
  landmarks: AlignmentLandmarkPair[];
  coarseTransform?: Sim3Transform;
  refinedTransform?: Sim3Transform;
  activeTransform?: 'coarse' | 'refined';
  metrics?: AlignmentMetrics;
  notes?: string;
}

export function createAlignmentSession(input: CreateAlignmentSessionInput): AlignmentSessionV2 {
  return {
    schemaVersion: 2,
    tool: 'splat-tools/merge',
    toolUrl: 'https://tools.monroes.space/merge',
    createdAt: input.createdAt ?? new Date().toISOString(),
    coordinateFrame: input.coordinateFrame ?? 'ply-native',
    mode: input.mode,
    privacy: { ...PRIVACY_BASELINE },
    target: input.target,
    source: input.source,
    landmarks: input.landmarks,
    coarseTransform: input.coarseTransform,
    refinedTransform: input.refinedTransform,
    activeTransform: input.activeTransform,
    metrics: input.metrics,
    notes: input.notes
  };
}

export function serializeAlignmentSession(session: AlignmentSessionV2): string {
  return `${JSON.stringify(session, null, 2)}\n`;
}

const VALID_FORMATS = new Set(['ply', 'sog', 'spz', 'splat', 'unknown']);
const VALID_KINDS = new Set(['match', 'join', 'direction', 'plane']);
const VALID_QUALITY = new Set(['unset', 'good', 'outlier']);
const VALID_MODES = new Set(['overlap', 'stitch']);
const VALID_FRAMES = new Set(['ply-native', 'flight-y-up']);
const VALID_TELEMETRY = new Set<SessionTelemetryScope>(['none', 'aggregate-page-views']);

function validateDescriptor(value: unknown, where: string, errors: string[]): void {
  if (!value || typeof value !== 'object') {
    errors.push(`${where}: expected an object`);
    return;
  }
  const d = value as Record<string, unknown>;
  if (typeof d.format !== 'string' || !VALID_FORMATS.has(d.format)) {
    errors.push(`${where}.format: must be one of ply, sog, spz, splat, unknown`);
  }
  if (d.vertexCount !== undefined && (!Number.isSafeInteger(d.vertexCount) || (d.vertexCount as number) < 0)) {
    errors.push(`${where}.vertexCount: must be a non-negative integer`);
  }
  if (d.shDegree !== undefined && ![0, 1, 2, 3].includes(d.shDegree as number)) {
    errors.push(`${where}.shDegree: must be 0, 1, 2, or 3`);
  }
  if (d.fileSizeBytes !== undefined && (!Number.isSafeInteger(d.fileSizeBytes) || (d.fileSizeBytes as number) < 0)) {
    errors.push(`${where}.fileSizeBytes: must be a non-negative integer`);
  }
  if (d.bounds !== undefined) {
    const b = d.bounds as Record<string, unknown>;
    if (!b || typeof b !== 'object' || !isVec3(b.min) || !isVec3(b.max)) {
      errors.push(`${where}.bounds: must have finite Vec3 min and max`);
    }
  }
}

export function validateAlignmentSession(input: unknown): ValidationResult<AlignmentSessionV2> {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['session: expected a JSON object'] };
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== 2) {
    errors.push(`schemaVersion: expected 2, got ${JSON.stringify(obj.schemaVersion)}`);
  }
  if (obj.tool !== 'splat-tools/merge') {
    errors.push(`tool: expected "splat-tools/merge"`);
  }
  if (typeof obj.createdAt !== 'string' || obj.createdAt.length === 0) {
    errors.push('createdAt: expected non-empty ISO timestamp string');
  }
  if (typeof obj.coordinateFrame !== 'string' || !VALID_FRAMES.has(obj.coordinateFrame)) {
    errors.push('coordinateFrame: expected "ply-native" or "flight-y-up"');
  }
  if (typeof obj.mode !== 'string' || !VALID_MODES.has(obj.mode)) {
    errors.push('mode: expected "overlap" or "stitch"');
  }
  const privacy = obj.privacy as Record<string, unknown> | undefined;
  if (
    !privacy ||
    privacy.localOnly !== true ||
    typeof privacy.telemetry !== 'string' ||
    !VALID_TELEMETRY.has(privacy.telemetry as SessionTelemetryScope)
  ) {
    errors.push('privacy: must declare { localOnly: true, telemetry: "aggregate-page-views" | "none" }');
  }

  validateDescriptor(obj.target, 'target', errors);
  validateDescriptor(obj.source, 'source', errors);

  if (!Array.isArray(obj.landmarks)) {
    errors.push('landmarks: expected an array');
  } else {
    const seenIds = new Set<string>();
    obj.landmarks.forEach((raw, index) => {
      if (!raw || typeof raw !== 'object') {
        errors.push(`landmarks[${index}]: expected an object`);
        return;
      }
      const pair = raw as Record<string, unknown>;
      if (typeof pair.id !== 'string' || pair.id.trim() === '') {
        errors.push(`landmarks[${index}].id: expected non-empty string`);
      } else if (seenIds.has(pair.id)) {
        errors.push(`landmarks[${index}].id: duplicate landmark id "${pair.id}"`);
      } else {
        seenIds.add(pair.id);
      }
      if (typeof pair.kind !== 'string' || !VALID_KINDS.has(pair.kind)) {
        errors.push(`landmarks[${index}].kind: invalid kind`);
      }
      if (typeof pair.enabled !== 'boolean') {
        errors.push(`landmarks[${index}].enabled: expected boolean`);
      }
      if (typeof pair.quality !== 'string' || !VALID_QUALITY.has(pair.quality)) {
        errors.push(`landmarks[${index}].quality: expected unset, good, or outlier`);
      }
      if (pair.target !== undefined && !isVec3(pair.target)) {
        errors.push(`landmarks[${index}].target: expected [x, y, z]`);
      }
      if (pair.source !== undefined && !isVec3(pair.source)) {
        errors.push(`landmarks[${index}].source: expected [x, y, z]`);
      }
      if (pair.residual !== undefined && (!isFiniteNumber(pair.residual) || pair.residual < 0)) {
        errors.push(`landmarks[${index}].residual: expected non-negative finite number`);
      }
    });
  }

  if (obj.coarseTransform !== undefined && !isSim3Transform(obj.coarseTransform)) {
    errors.push('coarseTransform: invalid Sim3Transform');
  }
  if (obj.refinedTransform !== undefined && !isSim3Transform(obj.refinedTransform)) {
    errors.push('refinedTransform: invalid Sim3Transform');
  }
  if (obj.activeTransform !== undefined && obj.activeTransform !== 'coarse' && obj.activeTransform !== 'refined') {
    errors.push('activeTransform: expected "coarse" or "refined"');
  }
  if (obj.activeTransform === 'refined' && !obj.refinedTransform) {
    errors.push('activeTransform: "refined" requires refinedTransform');
  }
  if (obj.metrics !== undefined) {
    const m = obj.metrics as Record<string, unknown>;
    if (!m || typeof m !== 'object' || !isFiniteNumber(m.rmse) || m.rmse < 0 || !Array.isArray(m.warnings)) {
      errors.push('metrics: expected { rmse >= 0, warnings: string[] }');
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: obj as unknown as AlignmentSessionV2, errors: [] };
}

/**
 * Migrates a legacy v1 splat-align-workbench session JSON into AlignmentSessionV2.
 */
export function migrateAlignmentSessionV1(v1Input: unknown): ValidationResult<AlignmentSessionV2> {
  if (!v1Input || typeof v1Input !== 'object') {
    return { ok: false, errors: ['v1 session must be an object'] };
  }
  const v1 = v1Input as Record<string, unknown>;
  if (v1.version !== 1) {
    return { ok: false, errors: ['expected legacy v1 session with version: 1'] };
  }

  const normalizeFormat = (stats: unknown): SplatSourceDescriptor => {
    const rawType = (stats as Record<string, unknown> | undefined)?.fileType;
    const format = typeof rawType === 'string' && VALID_FORMATS.has(rawType.toLowerCase())
      ? (rawType.toLowerCase() as SplatSourceDescriptor['format'])
      : 'ply';
    return { format };
  };

  const landmarks: AlignmentLandmarkPair[] = Array.isArray(v1.landmarks)
    ? v1.landmarks.map((item, idx) => {
        const pair = (item ?? {}) as Record<string, unknown>;
        return {
          id: typeof pair.id === 'string' ? pair.id : `P${idx + 1}`,
          label: typeof pair.label === 'string' ? pair.label : undefined,
          kind: typeof pair.kind === 'string' && VALID_KINDS.has(pair.kind)
            ? (pair.kind as LandmarkKind)
            : 'match',
          target: isVec3(pair.target) ? pair.target : undefined,
          source: isVec3(pair.source) ? pair.source : undefined,
          enabled: typeof pair.enabled === 'boolean' ? pair.enabled : true,
          residual: isFiniteNumber(pair.residual) ? pair.residual : undefined,
          quality: typeof pair.quality === 'string' && VALID_QUALITY.has(pair.quality)
            ? (pair.quality as LandmarkQuality)
            : 'unset'
        };
      })
    : [];

  const coarseTransform = isSim3Transform(v1.transform) ? v1.transform : undefined;
  const session = createAlignmentSession({
    createdAt: typeof v1.createdAt === 'string' ? v1.createdAt : new Date().toISOString(),
    coordinateFrame: 'ply-native',
    mode: v1.mode === 'stitch' ? 'stitch' : 'overlap',
    target: normalizeFormat(v1.target),
    source: normalizeFormat(v1.source),
    landmarks,
    coarseTransform,
    activeTransform: coarseTransform ? 'coarse' : undefined,
    metrics: isFiniteNumber(v1.rmse)
      ? {
          rmse: v1.rmse,
          coarseRmse: v1.rmse,
          warnings: Array.isArray(v1.warnings) ? v1.warnings.filter((w): w is string => typeof w === 'string') : []
        }
      : undefined
  });

  return validateAlignmentSession(session);
}
