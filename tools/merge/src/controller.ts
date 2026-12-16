import {
  createAlignmentSession,
  migrateAlignmentSessionV1,
  serializeAlignmentSession,
  validateAlignmentSession,
  type AlignmentLandmarkPair,
  type AlignmentMode,
  type AlignmentSessionV2,
  type LandmarkKind,
  type Sim3Transform,
  type Vec3
} from '@splat-tools/contracts';
import {
  applySim3,
  byteSourceFromUint8Array,
  createSyntheticAlignmentPair,
  createSyntheticStitchPair,
  normVec3,
  refineSim3Icp,
  samplePlyCloud,
  solveSim3,
  streamMergedPlyChunks,
  subVec3,
  type ByteSource,
  type IcpRefineOptions,
  type IcpRefineResult,
  type MergePlyOptions,
  type SampledSplatCloud,
  type ShDegree,
  type Sim3Success
} from '@splat-tools/io';

export type MergeSide = 'target' | 'source';
export type MergeViewMode = 'pick' | 'overlay';

export interface LoadedMergeSplat {
  readonly id: string;
  readonly name: string;
  readonly byteSource: ByteSource;
  readonly cloud: SampledSplatCloud;
}

export interface MergeSnapshot {
  viewMode: MergeViewMode;
  alignmentMode: AlignmentMode;
  target: { name: string; vertexCount: number; shDegree: ShDegree; sizeBytes: number } | null;
  source: { name: string; vertexCount: number; shDegree: ShDegree; sizeBytes: number } | null;
  pairs: AlignmentLandmarkPair[];
  activePairId: string;
  activeSide: MergeSide;
  pickArmed: boolean;
  coarse: Sim3Success | null;
  icp: IcpRefineResult | null;
  activeTransformKind: 'coarse' | 'refined' | null;
  activeTransform: Sim3Transform | null;
  status: string;
  canUndo: boolean;
  canRedo: boolean;
  canExport: boolean;
}

interface HistoryEntry {
  alignmentMode: AlignmentMode;
  pairs: AlignmentLandmarkPair[];
  activePairId: string;
  activeSide: MergeSide;
  useRefined: boolean;
}

const clonePairs = (pairs: readonly AlignmentLandmarkPair[]): AlignmentLandmarkPair[] =>
  pairs.map(p => ({
    ...p,
    target: p.target ? ([...p.target] as Vec3) : undefined,
    source: p.source ? ([...p.source] as Vec3) : undefined
  }));

const createInitialPairs = (mode: AlignmentMode): AlignmentLandmarkPair[] => {
  if (mode === 'stitch') {
    return [
      { id: 'A', label: 'Join seam', kind: 'join', enabled: true, quality: 'unset' },
      { id: 'B', label: 'Direction guide', kind: 'direction', enabled: true, quality: 'unset' },
      { id: 'C', label: 'Plane guide 1', kind: 'plane', enabled: true, quality: 'unset' },
      { id: 'D', label: 'Plane guide 2', kind: 'plane', enabled: true, quality: 'unset' }
    ];
  }
  return [
    { id: 'A', label: 'Match point', kind: 'match', enabled: true, quality: 'unset' },
    { id: 'B', label: 'Match point', kind: 'match', enabled: true, quality: 'unset' },
    { id: 'C', label: 'Match point', kind: 'match', enabled: true, quality: 'unset' }
  ];
};

const nextPairId = (pairs: readonly AlignmentLandmarkPair[]): string => {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const letter of letters) {
    if (!pairs.some(p => p.id === letter)) return letter;
  }
  return `P${pairs.length + 1}`;
};

export interface MergeController {
  getSnapshot(): MergeSnapshot;
  getLoadedSplats(): { target: LoadedMergeSplat | null; source: LoadedMergeSplat | null };
  subscribe(listener: (snapshot: MergeSnapshot) => void): () => void;
  setViewMode(mode: MergeViewMode): MergeSnapshot;
  setAlignmentMode(mode: AlignmentMode): MergeSnapshot;
  loadSplat(side: MergeSide, name: string, byteSource: ByteSource): Promise<MergeSnapshot>;
  loadSynthetic(options?: { populateLandmarks?: boolean; shDegree?: ShDegree }): Promise<MergeSnapshot>;
  loadSyntheticStitch(options?: { populateLandmarks?: boolean; shDegree?: ShDegree }): Promise<MergeSnapshot>;
  armPick(pairId: string, side: MergeSide): MergeSnapshot;
  disarmPick(): MergeSnapshot;
  notePickMiss(side: MergeSide): MergeSnapshot;
  setLandmark(pairId: string, side: MergeSide, point: Vec3, autoAdvance?: boolean): MergeSnapshot;
  toggleLandmark(pairId: string, enabled: boolean): MergeSnapshot;
  addPair(kind?: LandmarkKind, label?: string): MergeSnapshot;
  removePair(pairId: string): MergeSnapshot;
  runIcpRefine(options?: IcpRefineOptions): MergeSnapshot;
  setActiveTransformKind(kind: 'coarse' | 'refined'): MergeSnapshot;
  undo(): MergeSnapshot;
  redo(): MergeSnapshot;
  exportSession(): AlignmentSessionV2;
  exportSessionJson(): string;
  importSessionJson(rawJson: string): MergeSnapshot;
  streamMergedPly(options?: MergePlyOptions): AsyncGenerator<Uint8Array>;
}

export function createMergeController(now: () => Date = () => new Date()): MergeController {
  let viewMode: MergeViewMode = 'pick';
  let alignmentMode: AlignmentMode = 'overlap';
  let target: LoadedMergeSplat | null = null;
  let source: LoadedMergeSplat | null = null;
  let loadSeq = 0;
  let pairs: AlignmentLandmarkPair[] = createInitialPairs('overlap');
  let activePairId = 'A';
  let activeSide: MergeSide = 'target';
  let pickArmed = false;
  let coarse: Sim3Success | null = null;
  let icp: IcpRefineResult | null = null;
  let useRefined = false;
  let status = 'Load Target & Source .ply or Synthetic.';

  const undoStack: HistoryEntry[] = [];
  const redoStack: HistoryEntry[] = [];
  const listeners = new Set<(snapshot: MergeSnapshot) => void>();

  const captureHistory = (): HistoryEntry => ({
    alignmentMode,
    pairs: clonePairs(pairs),
    activePairId,
    activeSide,
    useRefined
  });

  const pushUndo = () => {
    undoStack.push(captureHistory());
    if (undoStack.length > 50) undoStack.shift();
    redoStack.length = 0;
  };

  const canSolve = (): boolean => {
    const complete = pairs.filter(p => p.enabled && p.target && p.source);
    if (alignmentMode === 'stitch') {
      const count = (k: LandmarkKind) => complete.filter(p => p.kind === k).length;
      return count('join') >= 1 && count('direction') >= 1 && count('plane') >= 2;
    }
    return complete.length >= 3;
  };

  const recomputeSolve = () => {
    icp = null;
    useRefined = false;
    const complete = pairs.filter(
      (p): p is AlignmentLandmarkPair & { target: Vec3; source: Vec3 } =>
        Boolean(p.enabled && p.target && p.source)
    );

    if (!canSolve()) {
      coarse = null;
      pairs = pairs.map(p => ({ ...p, residual: undefined, quality: 'unset' }));
      const needed = alignmentMode === 'stitch' ? 4 : 3;
      status =
        target && source
          ? `${complete.length}/${needed} pairs complete`
          : 'Load Target & Source .ply or Synthetic.';
      return;
    }

    const result = solveSim3(
      complete.map(p => p.source),
      complete.map(p => p.target)
    );

    if (!result.ok) {
      coarse = null;
      pairs = pairs.map(p => ({ ...p, residual: undefined, quality: 'unset' }));
      status = `Solve failed: ${result.reason}`;
      return;
    }

    coarse = result;
    const residualById = new Map<string, number>();
    complete.forEach((p, idx) => residualById.set(p.id, result.residuals[idx]));
    const outlierThreshold = Math.max(0.05, result.rmse * 2.5);
    pairs = pairs.map(p => {
      const r = residualById.get(p.id);
      if (r === undefined) return { ...p, residual: undefined, quality: 'unset' };
      return { ...p, residual: r, quality: r > outlierThreshold ? 'outlier' : 'good' };
    });

    const warnText = result.warnings.length > 0 ? ` (${result.warnings.join(', ')})` : '';
    status = `Solved Sim3 from ${complete.length} pairs · RMSE ${result.rmse.toFixed(4)} · scale ${result.transform.scale.toFixed(3)}x${warnText}`;
  };

  const activeTransform = (): Sim3Transform | null => {
    if (useRefined && icp) return icp.transform;
    return coarse ? coarse.transform : null;
  };

  const getSnapshot = (): MergeSnapshot => {
    const transform = activeTransform();
    return {
      viewMode,
      alignmentMode,
      target: target
        ? {
            name: target.name,
            vertexCount: target.cloud.header.vertexCount,
            shDegree: target.cloud.header.shDegree,
            sizeBytes: target.byteSource.size
          }
        : null,
      source: source
        ? {
            name: source.name,
            vertexCount: source.cloud.header.vertexCount,
            shDegree: source.cloud.header.shDegree,
            sizeBytes: source.byteSource.size
          }
        : null,
      pairs: clonePairs(pairs),
      activePairId,
      activeSide,
      pickArmed,
      coarse: coarse ? { ...coarse, residuals: [...coarse.residuals], warnings: [...coarse.warnings] } : null,
      icp: icp ? { ...icp } : null,
      activeTransformKind: transform ? (useRefined && icp ? 'refined' : 'coarse') : null,
      activeTransform: transform,
      status,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      canExport: Boolean(transform && target && source)
    };
  };

  const emit = (): MergeSnapshot => {
    const snap = getSnapshot();
    for (const listener of listeners) listener(snap);
    return snap;
  };

  const advanceCursor = (pairId: string, side: MergeSide) => {
    if (side === 'target') {
      activePairId = pairId;
      activeSide = 'source';
      pickArmed = true;
      return;
    }
    const idx = pairs.findIndex(p => p.id === pairId);
    const nextIncomplete =
      pairs.slice(idx + 1).find(p => !p.target || !p.source) ??
      pairs.find(p => !p.target || !p.source);
    if (nextIncomplete) {
      activePairId = nextIncomplete.id;
      activeSide = nextIncomplete.target ? 'source' : 'target';
      pickArmed = true;
    } else {
      pickArmed = false;
    }
  };

  return {
    getSnapshot,
    getLoadedSplats: () => ({ target, source }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    setViewMode(mode) {
      viewMode = mode;
      if (mode === 'overlay') pickArmed = false;
      return emit();
    },

    setAlignmentMode(mode) {
      if (mode === alignmentMode) return getSnapshot();
      pushUndo();
      alignmentMode = mode;
      pairs = createInitialPairs(mode);
      activePairId = pairs[0].id;
      activeSide = 'target';
      pickArmed = false;
      recomputeSolve();
      return emit();
    },

    async loadSplat(side, name, byteSource) {
      const cloud = await samplePlyCloud(byteSource, { sampleLimit: 40_000 });
      const loaded: LoadedMergeSplat = { id: `${side}-${++loadSeq}`, name, byteSource, cloud };
      if (side === 'target') target = loaded;
      else source = loaded;
      recomputeSolve();
      if (target && source && !coarse) {
        status = `Loaded ${target.name} & ${source.name}. Pick A in Target, then Source.`;
        pickArmed = true;
        activePairId = pairs[0]?.id ?? 'A';
        activeSide = 'target';
      }
      return emit();
    },

    async loadSynthetic(options = {}) {
      const shDegree = options.shDegree ?? 1;
      const fixture = createSyntheticAlignmentPair(shDegree);
      const targetBytes = byteSourceFromUint8Array(fixture.targetBytes);
      const sourceBytes = byteSourceFromUint8Array(fixture.sourceBytes);
      target = {
        id: `target-${++loadSeq}`,
        name: `synthetic-target-sh${shDegree}.ply`,
        byteSource: targetBytes,
        cloud: await samplePlyCloud(targetBytes)
      };
      source = {
        id: `source-${++loadSeq}`,
        name: `synthetic-source-sh${shDegree}.ply`,
        byteSource: sourceBytes,
        cloud: await samplePlyCloud(sourceBytes)
      };
      alignmentMode = 'overlap';
      pairs = fixture.landmarks.map(lm => ({
        id: lm.id,
        label: lm.label,
        kind: lm.kind ?? 'match',
        target: options.populateLandmarks ? ([...lm.target] as Vec3) : undefined,
        source: options.populateLandmarks ? ([...lm.source] as Vec3) : undefined,
        enabled: true,
        quality: 'unset' as const
      }));
      activePairId = pairs[0].id;
      activeSide = 'target';
      pickArmed = !options.populateLandmarks;
      undoStack.length = 0;
      redoStack.length = 0;
      recomputeSolve();
      if (!options.populateLandmarks) {
        status = 'Synthetic overlap loaded · pick A–D on Target & Source.';
      }
      return emit();
    },

    async loadSyntheticStitch(options = {}) {
      const shDegree = options.shDegree ?? 1;
      const fixture = createSyntheticStitchPair(shDegree);
      const targetBytes = byteSourceFromUint8Array(fixture.targetBytes);
      const sourceBytes = byteSourceFromUint8Array(fixture.sourceBytes);
      target = {
        id: `target-${++loadSeq}`,
        name: `synthetic-stitch-target-sh${shDegree}.ply`,
        byteSource: targetBytes,
        cloud: await samplePlyCloud(targetBytes)
      };
      source = {
        id: `source-${++loadSeq}`,
        name: `synthetic-stitch-source-sh${shDegree}.ply`,
        byteSource: sourceBytes,
        cloud: await samplePlyCloud(sourceBytes)
      };
      alignmentMode = 'stitch';
      pairs = fixture.landmarks.map(lm => ({
        id: lm.id,
        label: lm.label,
        kind: lm.kind ?? 'plane',
        target: options.populateLandmarks ? ([...lm.target] as Vec3) : undefined,
        source: options.populateLandmarks ? ([...lm.source] as Vec3) : undefined,
        enabled: true,
        quality: 'unset' as const
      }));
      activePairId = pairs[0].id;
      activeSide = 'target';
      pickArmed = !options.populateLandmarks;
      undoStack.length = 0;
      redoStack.length = 0;
      recomputeSolve();
      if (!options.populateLandmarks) {
        status = 'Synthetic stitch loaded · pick seam A, direction B, planes C–D.';
      }
      return emit();
    },

    armPick(pairId, side) {
      activePairId = pairId;
      activeSide = side;
      pickArmed = true;
      viewMode = 'pick';
      status = `Pick ${pairId} on ${side}.`;
      return emit();
    },

    disarmPick() {
      pickArmed = false;
      return emit();
    },

    notePickMiss(side) {
      status = `Missed ${side} splat · click directly on a splat.`;
      return emit();
    },

    setLandmark(pairId, side, point, autoAdvance = true) {
      pushUndo();
      const exists = pairs.some(p => p.id === pairId);
      if (!exists) {
        pairs = [
          ...pairs,
          { id: pairId, label: 'Match point', kind: 'match', enabled: true, quality: 'unset', [side]: [...point] as Vec3 }
        ];
      } else {
        pairs = pairs.map(p => (p.id === pairId ? { ...p, [side]: [...point] as Vec3 } : p));
      }
      recomputeSolve();
      if (autoAdvance) advanceCursor(pairId, side);
      return emit();
    },

    toggleLandmark(pairId, enabled) {
      pushUndo();
      pairs = pairs.map(p => (p.id === pairId ? { ...p, enabled } : p));
      recomputeSolve();
      return emit();
    },

    addPair(kind, label) {
      pushUndo();
      const id = nextPairId(pairs);
      const resolvedKind: LandmarkKind = kind ?? (alignmentMode === 'stitch' ? 'plane' : 'match');
      const resolvedLabel = label ?? (resolvedKind === 'plane' ? `Plane guide` : 'Match point');
      pairs = [...pairs, { id, label: resolvedLabel, kind: resolvedKind, enabled: true, quality: 'unset' }];
      activePairId = id;
      activeSide = 'target';
      pickArmed = true;
      return emit();
    },

    removePair(pairId) {
      if (pairs.length <= 1) return getSnapshot();
      pushUndo();
      pairs = pairs.filter(p => p.id !== pairId);
      if (activePairId === pairId) {
        activePairId = pairs[0].id;
        activeSide = 'target';
      }
      recomputeSolve();
      return emit();
    },

    runIcpRefine(options) {
      if (!coarse || !target || !source) {
        status = 'Complete a coarse Sim3 solve with both splats loaded before ICP refinement.';
        return emit();
      }
      pushUndo();
      icp = refineSim3Icp(source.cloud.points, target.cloud.points, coarse.transform, options);
      useRefined = icp.improved;
      // Update landmark residuals against active transform
      const active = activeTransform()!;
      pairs = pairs.map(p => {
        if (!p.enabled || !p.source || !p.target) return p;
        const r = normVec3(subVec3(applySim3(active, p.source), p.target));
        return { ...p, residual: r };
      });
      status = icp.improved
        ? `ICP refined in ${icp.iterations} iters · trimmed RMSE ${icp.initialRmse.toFixed(4)} → ${icp.finalRmse.toFixed(4)}`
        : `ICP converged with no further reduction (RMSE ${icp.finalRmse.toFixed(4)}); keeping coarse Sim3.`;
      return emit();
    },

    setActiveTransformKind(kind) {
      if (kind === 'refined' && !icp) return getSnapshot();
      pushUndo();
      useRefined = kind === 'refined';
      status = useRefined ? 'Using ICP-refined Sim3 transform.' : 'Reverted to coarse landmark Sim3 transform.';
      return emit();
    },

    undo() {
      const prev = undoStack.pop();
      if (!prev) return getSnapshot();
      redoStack.push(captureHistory());
      alignmentMode = prev.alignmentMode;
      pairs = clonePairs(prev.pairs);
      activePairId = prev.activePairId;
      activeSide = prev.activeSide;
      recomputeSolve();
      useRefined = prev.useRefined && Boolean(icp);
      return emit();
    },

    redo() {
      const next = redoStack.pop();
      if (!next) return getSnapshot();
      undoStack.push(captureHistory());
      alignmentMode = next.alignmentMode;
      pairs = clonePairs(next.pairs);
      activePairId = next.activePairId;
      activeSide = next.activeSide;
      recomputeSolve();
      useRefined = next.useRefined && Boolean(icp);
      return emit();
    },

    exportSession() {
      const active = activeTransform();
      return createAlignmentSession({
        createdAt: now().toISOString(),
        coordinateFrame: 'ply-native',
        mode: alignmentMode,
        target: target
          ? {
              format: 'ply',
              vertexCount: target.cloud.header.vertexCount,
              shDegree: target.cloud.header.shDegree,
              fileSizeBytes: target.byteSource.size,
              bounds: target.cloud.bounds
            }
          : { format: 'unknown' },
        source: source
          ? {
              format: 'ply',
              vertexCount: source.cloud.header.vertexCount,
              shDegree: source.cloud.header.shDegree,
              fileSizeBytes: source.byteSource.size,
              bounds: source.cloud.bounds
            }
          : { format: 'unknown' },
        landmarks: clonePairs(pairs),
        coarseTransform: coarse?.transform,
        refinedTransform: icp?.transform,
        activeTransform: active ? (useRefined && icp ? 'refined' : 'coarse') : undefined,
        metrics: coarse
          ? {
              rmse: useRefined && icp ? icp.finalRmse : coarse.rmse,
              coarseRmse: coarse.rmse,
              icpIterations: icp?.iterations,
              icpInlierRatio: icp?.inlierRatio,
              warnings: [...coarse.warnings]
            }
          : undefined
      });
    },

    exportSessionJson() {
      return serializeAlignmentSession(this.exportSession());
    },

    importSessionJson(rawJson) {
      const parsed: unknown = JSON.parse(rawJson);
      const isV1 = Boolean(parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).version === 1);
      const validated = isV1 ? migrateAlignmentSessionV1(parsed) : validateAlignmentSession(parsed);
      if (!validated.ok) {
        throw new Error(`Invalid alignment session: ${validated.errors.join('; ')}`);
      }
      pushUndo();
      const session = validated.value;
      alignmentMode = session.mode;
      pairs = clonePairs(session.landmarks);
      activePairId = pairs[0]?.id ?? 'A';
      activeSide = 'target';
      pickArmed = false;
      recomputeSolve();
      if (session.refinedTransform) {
        icp = {
          transform: session.refinedTransform,
          initialRmse: session.metrics?.coarseRmse ?? coarse?.rmse ?? 0,
          finalRmse: session.metrics?.rmse ?? 0,
          iterations: session.metrics?.icpIterations ?? 0,
          inlierCount: 0,
          inlierRatio: session.metrics?.icpInlierRatio ?? 0,
          improved: true
        };
        useRefined = session.activeTransform === 'refined';
      }
      status = `Imported alignment-session v2 (${pairs.length} landmarks${isV1 ? ', migrated from v1' : ''}).`;
      return emit();
    },

    streamMergedPly(options) {
      const transform = activeTransform();
      if (!target || !source || !transform) {
        throw new Error('Both splats and a valid solved transform are required before streaming PLY export.');
      }
      return streamMergedPlyChunks(target.byteSource, source.byteSource, transform, options);
    }
  };
}
