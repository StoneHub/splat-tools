import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import { applySim3, solveSim3 } from './sim3';

export interface IcpRefineOptions {
  /** Maximum ICP iterations (default 15). */
  maxIterations?: number;
  /** Fraction of closest pairs kept as inliers each step (default 0.75). */
  trimFraction?: number;
  /** Stop when trimmed RMSE improvement falls below this delta (default 1e-5). */
  tolerance?: number;
  /** Max source samples evaluated per iteration (default 1200). */
  maxSamples?: number;
}

export interface IcpRefineResult {
  transform: Sim3Transform;
  initialRmse: number;
  finalRmse: number;
  iterations: number;
  inlierCount: number;
  inlierRatio: number;
  improved: boolean;
}

function deterministicSubsample(points: readonly Vec3[], limit: number): Vec3[] {
  if (points.length <= limit) return [...points];
  const step = points.length / limit;
  const sampled: Vec3[] = [];
  for (let i = 0; i < limit; i += 1) {
    sampled.push(points[Math.floor(i * step)]);
  }
  return sampled;
}

function sqDist(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

function matchAndTrim(
  source: readonly Vec3[],
  target: readonly Vec3[],
  transform: Sim3Transform,
  trimFraction: number
): { srcInliers: Vec3[]; tgtInliers: Vec3[]; trimmedRmse: number } {
  const pairs: Array<{ src: Vec3; tgt: Vec3; d2: number }> = [];
  for (let i = 0; i < source.length; i += 1) {
    const srcPt = source[i];
    const moved = applySim3(transform, srcPt);
    let bestD2 = Infinity;
    let bestTarget = target[0];
    for (let j = 0; j < target.length; j += 1) {
      const d2 = sqDist(moved, target[j]);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestTarget = target[j];
      }
    }
    pairs.push({ src: srcPt, tgt: bestTarget, d2: bestD2 });
  }

  pairs.sort((a, b) => a.d2 - b.d2);
  const keepCount = Math.max(4, Math.min(pairs.length, Math.floor(pairs.length * trimFraction)));
  const kept = pairs.slice(0, keepCount);
  const meanSq = kept.reduce((acc, item) => acc + item.d2, 0) / kept.length;
  return {
    srcInliers: kept.map(item => item.src),
    tgtInliers: kept.map(item => item.tgt),
    trimmedRmse: Math.sqrt(meanSq)
  };
}

/**
 * Trimmed point-to-point ICP fine alignment seeded by a coarse Sim3 transform.
 * Monotonically guarded: never returns a transform with worse trimmed RMSE than `initial`.
 */
export function refineSim3Icp(
  sourcePoints: readonly Vec3[],
  targetPoints: readonly Vec3[],
  initial: Sim3Transform,
  options: IcpRefineOptions = {}
): IcpRefineResult {
  const maxIterations = options.maxIterations ?? 15;
  const trimFraction = Math.min(1, Math.max(0.25, options.trimFraction ?? 0.75));
  const tolerance = options.tolerance ?? 1e-5;
  const maxSamples = options.maxSamples ?? 1200;

  if (sourcePoints.length < 4 || targetPoints.length < 4) {
    return {
      transform: initial,
      initialRmse: 0,
      finalRmse: 0,
      iterations: 0,
      inlierCount: 0,
      inlierRatio: 0,
      improved: false
    };
  }

  const src = deterministicSubsample(sourcePoints, maxSamples);
  const tgt = deterministicSubsample(targetPoints, maxSamples * 2);

  let current = initial;
  const firstMatch = matchAndTrim(src, tgt, current, trimFraction);
  const initialRmse = firstMatch.trimmedRmse;
  let bestRmse = initialRmse;
  let bestInlierCount = firstMatch.srcInliers.length;
  let iterations = 0;

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const match = iter === 0 ? firstMatch : matchAndTrim(src, tgt, current, trimFraction);
    const solved = solveSim3(match.srcInliers, match.tgtInliers);
    if (!solved.ok) break;

    const candidateMatch = matchAndTrim(src, tgt, solved.transform, trimFraction);
    iterations += 1;

    if (candidateMatch.trimmedRmse >= bestRmse) {
      break;
    }

    const delta = bestRmse - candidateMatch.trimmedRmse;
    current = solved.transform;
    bestRmse = candidateMatch.trimmedRmse;
    bestInlierCount = candidateMatch.srcInliers.length;

    if (delta < tolerance) {
      break;
    }
  }

  return {
    transform: current,
    initialRmse,
    finalRmse: bestRmse,
    iterations,
    inlierCount: bestInlierCount,
    inlierRatio: bestInlierCount / src.length,
    improved: bestRmse < initialRmse - 1e-9
  };
}
