/// <reference types="@webgpu/types" />
import { base64ToBytes } from '@splat-tools/contracts';
import defaultWeightsFp16Url from 'nedo-web-sim/assets/weights/nedo-2026-12-05.fp16.nedw?url';
import defaultWeightsFp32Url from 'nedo-web-sim/assets/weights/nedo-2026-12-05.fp32.nedw?url';

export interface ResolvedWeightsAsset {
  readonly precision: 'f16' | 'fp32';
  readonly url: string;
  readonly bytes: Uint8Array;
  readonly source: 'same-origin-fetch' | 'inline-base64-decode';
}

/**
 * Decodes a base64 `data:` URI synchronously without calling `fetch()`, so strict
 * production CSP (`connect-src 'self' blob: https://cloudflareinsights.com`) is never violated.
 */
export function decodeDataUriBytes(dataUri: string): Uint8Array {
  const commaIdx = dataUri.indexOf(',');
  if (!dataUri.startsWith('data:') || commaIdx === -1) {
    throw new Error('Expected a valid base64 data: URI');
  }
  const meta = dataUri.slice(5, commaIdx);
  if (!meta.includes(';base64')) {
    throw new Error('Only base64-encoded data: URIs are supported for binary weights');
  }
  return base64ToBytes(dataUri.slice(commaIdx + 1));
}

export function getSameOriginWeightUrls(): { fp16Url: string; fp32Url: string } {
  return {
    fp16Url: defaultWeightsFp16Url,
    fp32Url: defaultWeightsFp32Url
  };
}

/**
 * Loads the default NeDO deformable `.nedw` checkpoint without ever invoking `fetch("data:...")`.
 *
 * In Vite production builds, `?url` imports emit same-origin binary `.nedw` assets under `/assets/*`
 * (compatible with `connect-src 'self'` and `COEP: require-corp`). If a bundler or test runner
 * ever supplies a `data:` URI, it is decoded directly in memory without `fetch()`.
 */
export async function loadSameOriginNedoWeights(
  device: GPUDevice | undefined,
  options?: {
    precision?: 'auto' | 'f16' | 'fp32';
    fp16Url?: string;
    fp32Url?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<ResolvedWeightsAsset> {
  const requested = options?.precision ?? 'auto';
  const useF16 =
    requested === 'f16' ||
    (requested === 'auto' && Boolean(device?.features?.has('shader-f16')));
  const precision: 'f16' | 'fp32' = useF16 ? 'f16' : 'fp32';
  const url = useF16
    ? (options?.fp16Url ?? defaultWeightsFp16Url)
    : (options?.fp32Url ?? defaultWeightsFp32Url);

  if (url.startsWith('data:')) {
    return {
      precision,
      url,
      bytes: decodeDataUriBytes(url),
      source: 'inline-base64-decode'
    };
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  const response = await fetchFn(url, { credentials: 'same-origin' });
  if (!response.ok) {
    throw new Error(`Failed to load NeDO ${precision} weights from ${url} (${response.status})`);
  }
  const buffer = await response.arrayBuffer();
  return {
    precision,
    url,
    bytes: new Uint8Array(buffer),
    source: 'same-origin-fetch'
  };
}
