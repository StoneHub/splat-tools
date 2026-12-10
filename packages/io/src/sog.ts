import type { Bounds3 } from '@splat-tools/contracts';
import type { ShDegree } from './sh';

export interface SogMetaSummary {
  version: number;
  vertexCount: number;
  shDegree: ShDegree;
  bounds?: Bounds3;
  textures: string[];
  antialias?: boolean;
}

/** Checks whether a byte prefix starts with a ZIP local-file header (`PK\x03\x04`), as used by `.sog` archives. */
export function isSogArchivePrefix(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/**
 * Parses a PlayCanvas/SuperSplat SOG `meta.json` descriptor without requiring WebGL or image decoders.
 */
export function parseSogMetaJson(input: unknown): SogMetaSummary {
  if (!input || typeof input !== 'object') {
    throw new Error('SOG meta.json must be a JSON object');
  }
  const meta = input as Record<string, unknown>;
  const version = typeof meta.version === 'number' ? meta.version : 2;
  const count =
    typeof meta.count === 'number'
      ? meta.count
      : typeof (meta.means as Record<string, unknown> | undefined)?.count === 'number'
        ? ((meta.means as Record<string, unknown>).count as number)
        : -1;

  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('SOG meta.json missing valid vertex count');
  }

  const textures: string[] = [];
  for (const key of ['means', 'scales', 'quats', 'sh0', 'shN']) {
    const entry = meta[key] as Record<string, unknown> | undefined;
    if (entry && Array.isArray(entry.files)) {
      for (const f of entry.files) {
        if (typeof f === 'string') textures.push(f);
      }
    }
  }

  const shN = meta.shN as Record<string, unknown> | undefined;
  let shDegree: ShDegree = 0;
  if (shN && typeof shN.bands === 'number') {
    shDegree = Math.max(0, Math.min(3, Math.trunc(shN.bands))) as ShDegree;
  } else if (shN && Array.isArray(shN.files) && shN.files.length > 0) {
    shDegree = 3;
  }

  let bounds: Bounds3 | undefined;
  const means = meta.means as Record<string, unknown> | undefined;
  if (
    means &&
    Array.isArray(means.mins) &&
    Array.isArray(means.maxs) &&
    means.mins.length === 3 &&
    means.maxs.length === 3
  ) {
    bounds = {
      min: [Number(means.mins[0]), Number(means.mins[1]), Number(means.mins[2])],
      max: [Number(means.maxs[0]), Number(means.maxs[1]), Number(means.maxs[2])]
    };
  }

  return {
    version,
    vertexCount: count,
    shDegree,
    bounds,
    textures,
    antialias: typeof meta.antialias === 'boolean' ? meta.antialias : undefined
  };
}
