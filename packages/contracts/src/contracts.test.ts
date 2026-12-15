import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FIX_SKY_CONFIG_V1,
  FIX_SKY_CONFIG_V1_SCHEMA,
  FIX_SKY_MAX_RADIUS,
  createAlignmentSession,
  createCommandRegistry,
  fixSkyConfigsEqual,
  migrateAlignmentSessionV1,
  normalizeFixSkyConfig,
  serializeAlignmentSession,
  validateAlignmentSession,
  validateFixSkyConfig,
  validateFlightDocument
} from './index';

describe('@splat-tools/contracts — alignment-session.json v2', () => {
  it('creates and validates a compliant local-only v2 session', () => {
    const session = createAlignmentSession({
      createdAt: '2026-12-10T16:00:00.000Z',
      mode: 'overlap',
      target: { format: 'ply', vertexCount: 120000, shDegree: 3, fileSizeBytes: 28_000_000 },
      source: { format: 'ply', vertexCount: 80000, shDegree: 1, fileSizeBytes: 9_000_000 },
      landmarks: [
        { id: 'A', kind: 'match', target: [0, 0, 0], source: [1, 0, 0], enabled: true, residual: 0.002, quality: 'good' },
        { id: 'B', kind: 'match', target: [1, 0, 0], source: [2, 0, 0], enabled: true, residual: 0.001, quality: 'good' },
        { id: 'C', kind: 'match', target: [0, 1, 0], source: [1, 1, 0], enabled: true, residual: 0.003, quality: 'good' }
      ],
      coarseTransform: {
        scale: 1,
        rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        translation: [-1, 0, 0]
      },
      activeTransform: 'coarse',
      metrics: { rmse: 0.002, coarseRmse: 0.002, warnings: [] }
    });

    const parsed = JSON.parse(serializeAlignmentSession(session));
    const result = validateAlignmentSession(parsed);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.privacy).toEqual({ localOnly: true, telemetry: 'aggregate-page-views' });
      expect(result.value.schemaVersion).toBe(2);
    }

    // Legacy / offline CLI v2 sessions declaring telemetry: 'none' remain valid.
    const offlineSession = { ...parsed, privacy: { localOnly: true, telemetry: 'none' } };
    expect(validateAlignmentSession(offlineSession).ok).toBe(true);
  });

  it('rejects duplicate landmark IDs, missing refinedTransform, and broken privacy baseline', () => {
    const bad = {
      schemaVersion: 2,
      tool: 'splat-tools/merge',
      toolUrl: 'https://tools.monroes.space/merge',
      createdAt: '2026-12-10T16:00:00.000Z',
      coordinateFrame: 'ply-native',
      mode: 'overlap',
      privacy: { localOnly: true, telemetry: 'always-on' },
      target: { format: 'ply' },
      source: { format: 'ply' },
      landmarks: [
        { id: 'A', kind: 'match', enabled: true, quality: 'unset' },
        { id: 'A', kind: 'match', enabled: true, quality: 'unset' }
      ],
      activeTransform: 'refined'
    };

    const result = validateAlignmentSession(bad);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some(e => e.includes('privacy'))).toBe(true);
      expect(result.errors.some(e => e.includes('duplicate landmark id'))).toBe(true);
      expect(result.errors.some(e => e.includes('refinedTransform'))).toBe(true);
    }
  });

  it('migrates legacy splat-align-workbench v1 sessions cleanly', () => {
    const legacyV1 = {
      appName: 'Splat Align Workbench',
      appUrl: 'https://merge.monroes.space',
      author: 'Monroe Stone',
      site: 'https://monroes.space',
      version: 1,
      createdAt: '2026-11-01T12:00:00.000Z',
      mode: 'overlap',
      target: { fileType: 'ply', sizeBucket: '10-50MB' },
      source: { fileType: 'ply', sizeBucket: '10-50MB' },
      landmarks: [
        { id: 'A', target: [0, 0, 0], source: [0, 0, 0], enabled: true, quality: 'good', residual: 0 }
      ],
      transform: {
        scale: 1.5,
        rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        translation: [1, 2, 3]
      },
      rmse: 0.01,
      warnings: []
    };

    const migrated = migrateAlignmentSessionV1(legacyV1);
    expect(migrated.ok).toBe(true);
    if (migrated.ok) {
      expect(migrated.value.schemaVersion).toBe(2);
      expect(migrated.value.coarseTransform?.scale).toBe(1.5);
      expect(migrated.value.activeTransform).toBe('coarse');
    }
  });
});

describe('@splat-tools/contracts — flight.json v1', () => {
  it('accepts valid points and circle tracks plus _note fields', () => {
    const validPoints = {
      version: 1,
      name: 'falls-circuit',
      duration: 12,
      fps: 30,
      size: [1600, 1000],
      fov: 60,
      track: { points: [[-3.8, -2.8], [-3.1, -1.7], [-2.3, -0.9]], closed: true },
      height: { mode: 'aboveGround', value: 1.2, profile: [[0, 1.2], [0.5, 2.0]], smooth: 0.03 },
      look: { mode: 'ahead', lead: 0.12, pitch: -8, pan: [[0, 0], [0.5, 45]] },
      speed: { mode: 'constant', slow: [{ from: 0.3, to: 0.45, factor: 0.5 }] },
      _note: 'authored for Belle View Falls'
    };

    expect(validateFlightDocument(validPoints).ok).toBe(true);

    const validCircle = {
      version: 1,
      duration: 10,
      track: { circle: { center: [0, 0], radius: 7.2, clockwise: false } },
      height: { mode: 'absolute', value: 2.5 },
      look: { mode: 'subject', target: [0, 0.25, 0] },
      emptyBackground: true
    };
    expect(validateFlightDocument(validCircle).ok).toBe(true);
  });

  it('rejects unknown fields and open tracks', () => {
    const bad = {
      version: 1,
      duration: 12,
      rogueField: 42,
      track: { points: [[0, 0], [1, 0], [1, 1]], closed: false },
      height: { mode: 'absolute', value: 1 }
    };
    const res = validateFlightDocument(bad);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some(e => e.includes('rogueField'))).toBe(true);
      expect(res.errors.some(e => e.includes('closed'))).toBe(true);
    }
  });
});

describe('@splat-tools/contracts — ToolCommandRegistry', () => {
  it('lists metadata and executes registered commands', async () => {
    const reg = createCommandRegistry('demo', [
      {
        name: 'ping',
        title: 'Ping',
        description: 'Return pong',
        readOnly: true,
        agent: true,
        inputSchema: { type: 'object', properties: {} },
        run: args => ({ pong: true, echo: args?.msg ?? null })
      }
    ]);

    expect(reg.list().map(c => c.name)).toEqual(['ping']);
    await expect(reg.run('ping', { msg: 'hi' })).resolves.toEqual({ pong: true, echo: 'hi' });
    await expect(reg.run('missing')).rejects.toThrow(/Unknown command/);
  });
});

describe('@splat-tools/contracts — FixSkyConfigV1', () => {
  it('exposes explicit spec defaults and validates compliant configs', () => {
    expect(DEFAULT_FIX_SKY_CONFIG_V1).toMatchObject({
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
      pruneSensitivity: 0.5
    });

    const valid = validateFixSkyConfig(DEFAULT_FIX_SKY_CONFIG_V1);
    expect(valid.ok).toBe(true);

    const normalized = normalizeFixSkyConfig({ style: 'clear-blue', upVector: [0, 2, 0], minRadius: 250 });
    expect(normalized.style).toBe('clear-blue');
    expect(normalized.upVector).toEqual([0, 1, 0]);
    expect(normalized.pruneSkyFloaters).toBe(false);
    expect(normalized.minRadius).toBe(250);
    expect(normalizeFixSkyConfig({ minRadius: -50 }).minRadius).toBe(0);
    expect(normalizeFixSkyConfig({ minRadius: 99999 }).minRadius).toBe(FIX_SKY_MAX_RADIUS);
    expect(FIX_SKY_CONFIG_V1_SCHEMA.properties?.minRadius).toEqual({
      type: 'number',
      minimum: 0,
      maximum: FIX_SKY_MAX_RADIUS
    });
    expect(fixSkyConfigsEqual(normalized, normalizeFixSkyConfig({ style: 'clear-blue', upVector: [0, 1, 0], minRadius: 250 }))).toBe(true);
    expect(fixSkyConfigsEqual(normalized, normalizeFixSkyConfig({ style: 'clear-blue', upVector: [0, 1, 0], minRadius: 300 }))).toBe(false);
  });

  it('rejects out-of-range FixSkyConfigV1 fields', () => {
    const bad = validateFixSkyConfig({
      ...DEFAULT_FIX_SKY_CONFIG_V1,
      style: 'neon',
      shellSplatCount: 10,
      pruneSensitivity: 2.5,
      upVector: [0, 0, 0],
      minRadius: -10
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors.some(e => e.includes('style'))).toBe(true);
      expect(bad.errors.some(e => e.includes('shellSplatCount'))).toBe(true);
      expect(bad.errors.some(e => e.includes('pruneSensitivity'))).toBe(true);
      expect(bad.errors.some(e => e.includes('upVector'))).toBe(true);
      expect(bad.errors.some(e => e.includes('minRadius'))).toBe(true);
    }

    const tooLargeMinRadius = validateFixSkyConfig({
      ...DEFAULT_FIX_SKY_CONFIG_V1,
      minRadius: FIX_SKY_MAX_RADIUS + 1
    });
    expect(tooLargeMinRadius.ok).toBe(false);
  });
});
