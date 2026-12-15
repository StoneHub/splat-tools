import { describe, expect, it } from 'vitest';
import { analyzeFixSky, bakeFixSkyBlob, byteSourceFromUint8Array } from '@splat-tools/io';
import { parsePlySplat } from '../../play/src/splat/loaders';
import { buildFixSkyDemoPly } from './demoScene';

describe('tools/sky — demo scene & large-scale PLY preview decoding', () => {
  it('analyzes demo scene with 0 pruned when OFF and exact 2 isolated floaters when ON (protecting ridge)', async () => {
    const demoBytes = buildFixSkyDemoPly();
    const source = byteSourceFromUint8Array(demoBytes);

    const noPrune = await analyzeFixSky(source, {
      pruneSkyFloaters: false,
      shellSplatCount: 256
    });
    expect(noPrune.analysis.prunedCandidateCount).toBe(0);
    expect(noPrune.analysis.usedFallbackHorizonColor).toBe(false);

    const withPrune = await analyzeFixSky(source, {
      pruneSkyFloaters: true,
      shellSplatCount: 256
    });
    expect(withPrune.analysis.prunedCandidateCount).toBe(2);
  });

  it('decodes baked large-radius Fix Sky shell scales (> 2.0) without 2.0 clamp distortion', async () => {
    const demoBytes = buildFixSkyDemoPly();
    const { blob, summary } = await bakeFixSkyBlob(new Blob([demoBytes as BlobPart]), {
      shellSplatCount: 512,
      radiusMultiplier: 8,
      pruneSkyFloaters: false
    });
    expect(summary.analysis.shellSigma).toBeGreaterThan(20);
    expect(summary.reusedSourceSlices).toBe(true);

    const buf = await blob.arrayBuffer();
    const parsed = parsePlySplat(buf, 'table-rock-demo-fix-sky.ply', { normalize: false, flipY: false });
    expect(parsed.count).toBe(summary.outputVertexCount);

    // Check first baked sky-shell splat scale preserves sigma > 20 without clamping to 2.0
    const shellIdx = summary.retainedParentVertexCount * 3;
    expect(parsed.scales[shellIdx]).toBeCloseTo(summary.analysis.shellSigma, 2);
    expect(parsed.scales[shellIdx + 1]).toBeCloseTo(summary.analysis.shellSigma, 2);
    expect(parsed.scales[shellIdx + 2]).toBeCloseTo(summary.analysis.shellSigma * 0.02, 2);
  });
});
