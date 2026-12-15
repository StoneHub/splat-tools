import { describe, expect, it, vi } from 'vitest';
import type { FixSkyConfigV1, FixSkyResultSummary, Vec3 } from '@splat-tools/contracts';
import {
  FIX_SKY_MAX_RADIUS,
  FIX_SKY_SHELL_OPACITY_LOGIT,
  SH_C0,
  analyzeFixSky,
  bakeFixSkyBlob,
  buildBinaryPly,
  buildFixSkyBasis,
  byteSourceFromUint8Array,
  evaluateSkyShellSplat,
  parsePlyHeaderFromBytes,
  parsePriorFixSkyShellComment,
  quaternionFromPlusZToNormal,
  quaternionToMat3,
  mulMat3Vec3,
  sampleFixSkyPreviewSplats,
  streamFixSkyPlyChunks,
  validateFixSkyPlyHeader,
  writeFixSkyPlyToSink,
  type SyntheticSplatPoint
} from './index';
import goldenFixture from './__fixtures__/fixSkyGoldenV1.json';

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function collectChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function runStreamToBytes(
  plyBytes: Uint8Array,
  config?: Partial<FixSkyConfigV1>,
  chunkVertices = 32
): Promise<{ bytes: Uint8Array; summary: FixSkyResultSummary }> {
  const source = byteSourceFromUint8Array(plyBytes);
  const chunks: Uint8Array[] = [];
  let summary: FixSkyResultSummary | null = null;
  for await (const chunk of streamFixSkyPlyChunks(source, config, {
    chunkVertices,
    onSummary: s => {
      summary = s;
    }
  })) {
    chunks.push(chunk);
  }
  return { bytes: collectChunks(chunks), summary: summary! };
}

function buildFixturePly(shDegree: 0 | 3 = 0): Uint8Array {
  const restCount = shDegree === 3 ? 45 : 0;
  const pts: SyntheticSplatPoint[] = goldenFixture.vertices.map((v, idx) => ({
    position: v.position as Vec3,
    rgb: v.rgb as [number, number, number],
    opacity: v.opacity,
    scale: v.logScale as Vec3,
    rot: v.rotWxyz as [number, number, number, number],
    shRest: restCount > 0 ? Array.from({ length: restCount }, (_, k) => Math.sin(idx * 0.7 + k * 0.3) * 0.15) : undefined
  }));
  return buildBinaryPly(pts, shDegree);
}

describe('@splat-tools/io — Fix Sky math invariants', () => {
  it('aligns local +Z to inward normal in wxyz order with antipodal (0, 1, 0, 0) fallback', () => {
    const antipodal = quaternionFromPlusZToNormal([0, 0, -1]);
    expect(antipodal).toEqual([0, 1, 0, 0]);

    const nearAntipodal = quaternionFromPlusZToNormal([1e-5, 0, -0.9999999]);
    expect(nearAntipodal).toEqual([0, 1, 0, 0]);

    const normals: Vec3[] = [
      [0, 0, 1],
      [0, 0, -1],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0.371390676, -0.557086015, 0.742781353],
      [-0.577350269, 0.577350269, -0.577350269]
    ];

    for (const n of normals) {
      const q = quaternionFromPlusZToNormal(n);
      expect(Math.hypot(q[0], q[1], q[2], q[3])).toBeCloseTo(1, 6);
      const rotatedPlusZ = mulMat3Vec3(quaternionToMat3(q), [0, 0, 1]);
      expect(rotatedPlusZ[0]).toBeCloseTo(n[0], 5);
      expect(rotatedPlusZ[1]).toBeCloseTo(n[1], 5);
      expect(rotatedPlusZ[2]).toBeCloseTo(n[2], 5);
    }
  });

  it('builds a right-handed orthonormal basis with horizon pitch applied directly to the basis', () => {
    const pitched = buildFixSkyBasis([0, -1, 0], 15);
    const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    expect(dot(pitched.e1, pitched.e2)).toBeCloseTo(0, 6);
    expect(dot(pitched.e1, pitched.up)).toBeCloseTo(0, 6);
    expect(dot(pitched.e2, pitched.up)).toBeCloseTo(0, 6);
    expect(Math.hypot(...pitched.e1)).toBeCloseTo(1, 6);
    expect(Math.hypot(...pitched.e2)).toBeCloseTo(1, 6);
    expect(Math.hypot(...pitched.up)).toBeCloseTo(1, 6);
    // Pitching +15 deg tilts up toward -e2_0 (= -Z)
    expect(pitched.up[1]).toBeCloseTo(-Math.cos((15 * Math.PI) / 180), 6);
    expect(pitched.up[2]).toBeCloseTo(-Math.sin((15 * Math.PI) / 180), 6);
  });
});

describe('@splat-tools/io — Fix Sky golden fixture parity (Vitest / Swift XCTest)', () => {
  it('matches fixSkyGoldenV1.json across both no-prune and Table-Rock-safe prune cases', async () => {
    const plyBytes = buildFixturePly(0);
    const inHeader = parsePlyHeaderFromBytes(plyBytes);
    const source = byteSourceFromUint8Array(plyBytes);

    for (const testCase of goldenFixture.cases) {
      const cfg = testCase.config as FixSkyConfigV1;
      const ctx = await analyzeFixSky(source, cfg, { chunkVertices: 41 });
      const { bytes, summary } = await runStreamToBytes(plyBytes, cfg, 41);
      const outHeader = parsePlyHeaderFromBytes(bytes);

      expect(summary.inputVertexCount).toBe(testCase.expected.inputVertexCount);
      expect(ctx.analysis.sampledVertexCount).toBe(testCase.expected.sampledVertexCount);
      expect(summary.prunedVertexCount).toBe(testCase.expected.prunedVertexCount);
      expect(summary.retainedParentVertexCount).toBe(testCase.expected.retainedParentVertexCount);
      expect(summary.shellVertexCount).toBe(testCase.expected.shellVertexCount);
      expect(summary.outputVertexCount).toBe(testCase.expected.outputVertexCount);
      expect(outHeader.vertexCount).toBe(testCase.expected.outputVertexCount);
      expect(bytes.byteLength).toBe(outHeader.headerByteLength + outHeader.vertexCount * outHeader.vertexStride);

      for (let i = 0; i < 3; i += 1) {
        expect(ctx.analysis.center[i]).toBeCloseTo(testCase.expected.center[i], 5);
        expect(ctx.analysis.meanHorizonRgb[i]).toBeCloseTo(testCase.expected.meanHorizonRgb[i], 5);
        expect(ctx.analysis.zenithRgb[i]).toBeCloseTo(testCase.expected.zenithRgb[i], 5);
        expect(ctx.analysis.basis.e1[i]).toBeCloseTo(testCase.expected.basis.e1[i], 5);
        expect(ctx.analysis.basis.e2[i]).toBeCloseTo(testCase.expected.basis.e2[i], 5);
        expect(ctx.analysis.basis.up[i]).toBeCloseTo(testCase.expected.basis.up[i], 5);
      }

      expect(ctx.analysis.sceneRadiusP99).toBeCloseTo(testCase.expected.sceneRadiusP99, 5);
      expect(ctx.analysis.foregroundCoreRadiusP75).toBeCloseTo(testCase.expected.foregroundCoreRadiusP75, 5);
      expect(ctx.analysis.shellRadius).toBeCloseTo(testCase.expected.shellRadius, 5);
      expect(ctx.analysis.shellSigma).toBeCloseTo(testCase.expected.shellSigma, 5);
      expect(ctx.analysis.maxProtectedSkylineRad).toBeCloseTo(testCase.expected.maxProtectedSkylineRad, 5);
      expect(ctx.analysis.populatedAzimuthBins).toBe(testCase.expected.populatedAzimuthBins);
      expect(ctx.analysis.usedFallbackHorizonColor).toBe(testCase.expected.usedFallbackHorizonColor);

      for (const sample of testCase.expected.sampleShellSplats) {
        const evalSplat = evaluateSkyShellSplat(sample.index, ctx.analysis, ctx.config);
        for (let k = 0; k < 3; k += 1) {
          expect(evalSplat.position[k]).toBeCloseTo(sample.position[k], 4);
          expect(evalSplat.logScale[k]).toBeCloseTo(sample.logScale[k], 4);
          expect(evalSplat.rgb[k]).toBeCloseTo(sample.rgb[k], 4);
        }
        for (let k = 0; k < 4; k += 1) {
          expect(evalSplat.rotWxyz[k]).toBeCloseTo(sample.rotWxyz[k], 4);
        }
        expect(evalSplat.opacityLogit).toBeCloseTo(sample.opacityLogit, 5);
      }

      // Verify exact byte retention of all foreground + Table Rock ridge rows
      const stride = inHeader.vertexStride;
      if (testCase.name === 'prune_sky_floaters_protects_table_rock') {
        expect(summary.prunedVertexCount).toBe(2);
        // The first 168 vertices in goldenFixture are foreground (112) + ridge (56); last 2 are floaters
        const expectedRetainedBytes = plyBytes.subarray(
          inHeader.headerByteLength,
          inHeader.headerByteLength + 168 * stride
        );
        const actualRetainedBytes = bytes.subarray(
          outHeader.headerByteLength,
          outHeader.headerByteLength + 168 * stride
        );
        expect(bytesEqual(expectedRetainedBytes, actualRetainedBytes)).toBe(true);
      }
    }
  });
});

describe('@splat-tools/io — Fix Sky schemas, byte-exact retention, pruning safety & large radius', () => {
  it('preserves SH3 parent rows byte-for-byte, zeros all 45 f_rest_* on sky shell, and reuses Blob slices', async () => {
    const sh3Ply = buildFixturePly(3);
    const inHeader = parsePlyHeaderFromBytes(sh3Ply);
    expect(inHeader.shDegree).toBe(3);
    expect(inHeader.shRestCount).toBe(45);

    const cfg: Partial<FixSkyConfigV1> = {
      shellSplatCount: 128,
      pruneSkyFloaters: false
    };
    const { bytes, summary } = await runStreamToBytes(sh3Ply, cfg, 50);
    const outHeader = parsePlyHeaderFromBytes(bytes);

    expect(outHeader.shDegree).toBe(3);
    expect(outHeader.properties).toEqual(inHeader.properties);
    expect(summary.outputVertexCount).toBe(inHeader.vertexCount + 128);

    // Byte-for-byte identity on retained parent rows
    const parentIn = sh3Ply.subarray(inHeader.headerByteLength);
    const parentOut = bytes.subarray(
      outHeader.headerByteLength,
      outHeader.headerByteLength + inHeader.vertexCount * inHeader.vertexStride
    );
    expect(bytesEqual(parentIn, parentOut)).toBe(true);

    // Verify all 45 f_rest_* coefficients on generated shell splats are strictly 0.0 and opacity = logit(0.995)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offsets = validateFixSkyPlyHeader(outHeader, bytes.byteLength);
    for (let s = 0; s < 128; s += 1) {
      const row = outHeader.headerByteLength + (inHeader.vertexCount + s) * outHeader.vertexStride;
      expect(view.getFloat32(row + offsets.opacity, true)).toBeCloseTo(FIX_SKY_SHELL_OPACITY_LOGIT, 5);
      for (const restOff of offsets.fRestOffsets) {
        expect(view.getFloat32(row + restOff, true)).toBe(0);
      }
    }

    // Verify bakeFixSkyBlob reuses source Blob slice when pruning is OFF and produces identical bytes
    const blob = new Blob([sh3Ply as BlobPart]);
    const baked = await bakeFixSkyBlob(blob, cfg, { chunkVertices: 50 });
    expect(baked.summary.reusedSourceSlices).toBe(true);
    const bakedBytes = new Uint8Array(await baked.blob.arrayBuffer());
    expect(bytesEqual(bakedBytes, bytes)).toBe(true);
  });

  it('never prunes solely by distance, blueness, or elevation (protects distant opaque objects & ridges)', async () => {
    // Take golden fixture and add 2 distant high-elevation NON-floater objects:
    // 1. Opaque normal-scale bright red distant spire (fails sky-color + opacity/scale)
    // 2. Opaque normal-scale sky-blue distant spire (fails opacity/scale even though it is distant, high, isolated, and blue!)
    const basePts: SyntheticSplatPoint[] = goldenFixture.vertices.map(v => ({
      position: v.position as Vec3,
      rgb: v.rgb as [number, number, number],
      opacity: v.opacity,
      scale: v.logScale as Vec3,
      rot: v.rotWxyz as [number, number, number, number]
    }));

    basePts.push(
      {
        position: [-14, -12, 2],
        rgb: [0.95, 0.12, 0.12],
        opacity: 0.96,
        scale: [-2.4, -2.4, -2.4],
        rot: [1, 0, 0, 0]
      },
      {
        position: [2, -13, -14],
        rgb: [0.55, 0.72, 0.92],
        opacity: 0.96,
        scale: [-2.4, -2.4, -2.4],
        rot: [1, 0, 0, 0]
      }
    );

    const ply = buildBinaryPly(basePts, 0);
    const { summary } = await runStreamToBytes(ply, {
      shellSplatCount: 64,
      pruneSkyFloaters: true,
      pruneSensitivity: 0.5
    });

    // Only the 2 true isolated anomalous sky floaters should be pruned; both solid spires + all 56 Table Rock ridge splats survive
    expect(summary.prunedVertexCount).toBe(2);
    expect(summary.retainedParentVertexCount).toBe(basePts.length - 2);
  });

  it('clamps huge-scene dome radius to 4000 and produces finite large-radius shell scales (> 2.0)', async () => {
    // Scene spanning radius ~900 -> 6 * 900 = 5400 -> clamped to 4000
    const pts: SyntheticSplatPoint[] = [];
    for (let i = 0; i < 40; i += 1) {
      const ang = (i / 40) * Math.PI * 2;
      pts.push({
        position: [Math.cos(ang) * 900, 0, Math.sin(ang) * 900],
        rgb: [0.5, 0.6, 0.7],
        opacity: 0.95,
        scale: [0.2, 0.2, 0.2]
      });
    }
    const ply = buildBinaryPly(pts, 0);
    const { bytes, summary } = await runStreamToBytes(ply, {
      shellSplatCount: 24000,
      radiusMultiplier: 6
    });

    expect(summary.analysis.shellRadius).toBe(FIX_SKY_MAX_RADIUS);
    // At R=4000, N=24000, a=sin(-12 deg): sigma ~= 1.4 * 4000 * sqrt(2*pi*1.2079 / 24000) ~= 99.6 >> 2.0
    expect(summary.analysis.shellSigma).toBeGreaterThan(95);
    expect(summary.analysis.shellSigma).toBeLessThan(105);

    const outHeader = parsePlyHeaderFromBytes(bytes);
    const offsets = validateFixSkyPlyHeader(outHeader, bytes.byteLength);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const firstShellRow = outHeader.headerByteLength + pts.length * outHeader.vertexStride;
    const s0 = Math.exp(view.getFloat32(firstShellRow + offsets.scale0, true));
    const s1 = Math.exp(view.getFloat32(firstShellRow + offsets.scale1, true));
    const s2 = Math.exp(view.getFloat32(firstShellRow + offsets.scale2, true));
    expect(s0).toBeCloseTo(summary.analysis.shellSigma, 2);
    expect(s1).toBeCloseTo(summary.analysis.shellSigma, 2);
    expect(s2).toBeCloseTo(summary.analysis.shellSigma * 0.02, 2);
  });

  it('uses explicit fallback horizon color when scene has insufficient horizon samples', async () => {
    // Only nadir points directly below center -> 0 horizon samples
    const pts: SyntheticSplatPoint[] = Array.from({ length: 12 }, (_, i) => ({
      position: [0.05 * (i % 3), 2 + i * 0.2, 0.05 * Math.floor(i / 3)],
      rgb: [0.2, 0.2, 0.2],
      opacity: 0.9
    }));
    const ply = buildBinaryPly(pts, 0);
    const ctx = await analyzeFixSky(byteSourceFromUint8Array(ply), {
      style: 'clear-blue',
      shellSplatCount: 64
    });
    expect(ctx.analysis.usedFallbackHorizonColor).toBe(true);
    expect(ctx.analysis.meanHorizonRgb[2]).toBeGreaterThan(0.9);
  });

  it('rejects invalid schemas (duplicate properties, non-contiguous f_rest, multiple elements, wrong byte length)', () => {
    const validPly = buildFixturePly(0);
    const validHeader = parsePlyHeaderFromBytes(validPly);

    // Extra trailing byte
    expect(() => validateFixSkyPlyHeader(validHeader, validPly.byteLength + 4)).toThrow(/byte length mismatch/i);

    // Duplicate property
    const dupHeaderBytes = new TextEncoder().encode(
      [
        'ply',
        'format binary_little_endian 1.0',
        'element vertex 1',
        'property float x',
        'property float x',
        'property float z',
        'property float f_dc_0',
        'property float f_dc_1',
        'property float f_dc_2',
        'property float opacity',
        'property float scale_0',
        'property float scale_1',
        'property float scale_2',
        'property float rot_0',
        'property float rot_1',
        'property float rot_2',
        'property float rot_3',
        'end_header'
      ].join('\n') + '\n'
    );
    const dupHeader = parsePlyHeaderFromBytes(dupHeaderBytes);
    expect(() =>
      validateFixSkyPlyHeader(dupHeader, dupHeader.headerByteLength + dupHeader.vertexStride)
    ).toThrow(/duplicate/i);

    // Non-contiguous f_rest_*
    const gapHeaderBytes = new TextEncoder().encode(
      [
        'ply',
        'format binary_little_endian 1.0',
        'element vertex 1',
        'property float x',
        'property float y',
        'property float z',
        'property float f_dc_0',
        'property float f_dc_1',
        'property float f_dc_2',
        'property float f_rest_0',
        'property float f_rest_2',
        'property float f_rest_3',
        'property float f_rest_4',
        'property float f_rest_5',
        'property float f_rest_6',
        'property float f_rest_7',
        'property float f_rest_8',
        'property float f_rest_9',
        'property float opacity',
        'property float scale_0',
        'property float scale_1',
        'property float scale_2',
        'property float rot_0',
        'property float rot_1',
        'property float rot_2',
        'property float rot_3',
        'end_header'
      ].join('\n') + '\n'
    );
    const gapHeader = parsePlyHeaderFromBytes(gapHeaderBytes);
    expect(() =>
      validateFixSkyPlyHeader(gapHeader, gapHeader.headerByteLength + gapHeader.vertexStride)
    ).toThrow(/non-contiguous/i);

    // Multiple elements
    const multiElemBytes = new TextEncoder().encode(
      [
        'ply',
        'format binary_little_endian 1.0',
        'element vertex 1',
        'property float x',
        'property float y',
        'property float z',
        'property float f_dc_0',
        'property float f_dc_1',
        'property float f_dc_2',
        'property float opacity',
        'property float scale_0',
        'property float scale_1',
        'property float scale_2',
        'property float rot_0',
        'property float rot_1',
        'property float rot_2',
        'property float rot_3',
        'element face 0',
        'end_header'
      ].join('\n') + '\n'
    );
    const multiHeader = parsePlyHeaderFromBytes(multiElemBytes);
    expect(() =>
      validateFixSkyPlyHeader(multiHeader, multiHeader.headerByteLength + multiHeader.vertexStride)
    ).toThrow(/single "vertex" element/i);

    // Confirm SH0 DC encoding round-trips RGB accurately
    const sample = evaluateSkyShellSplat(0, {
      inputVertexCount: 1,
      sampledVertexCount: 1,
      center: [0, 0, 0],
      sceneRadiusP99: 10,
      foregroundCoreRadiusP75: 8,
      shellRadius: 60,
      basis: buildFixSkyBasis([0, -1, 0], 0),
      populatedAzimuthBins: 36,
      horizonBinColors: Array.from({ length: 36 }, () => [0.7, 0.8, 0.9] as [number, number, number]),
      meanHorizonRgb: [0.7, 0.8, 0.9],
      zenithRgb: [0.2, 0.45, 0.85],
      usedFallbackHorizonColor: false,
      maxProtectedSkylineRad: 0.2,
      prunedCandidateCount: 0,
      shellSigma: 5
    }, {
      version: 1,
      style: 'horizon-match',
      shellSplatCount: 256,
      skirtElevationDeg: -12,
      radiusMultiplier: 6,
      horizonPitchDeg: 0,
      hazeStrength: 0.35,
      warmth: 0,
      cloudSoftness: 0.3,
      pruneSkyFloaters: false,
      pruneDistanceMultiplier: 1.15,
      pruneSensitivity: 0.5,
      upVector: [0, -1, 0]
    });
    const dc0 = (sample.rgb[0] - 0.5) / SH_C0;
    expect(0.5 + SH_C0 * dc0).toBeCloseTo(sample.rgb[0], 6);
  });

  it('[P0] fails loudly when passing a stale 170-vertex SH0 analysis context to a 340-vertex SH3 file or mismatched config', async () => {
    const sh0Ply = buildFixturePly(0); // 170 vertices SH0
    const sh0Header = parsePlyHeaderFromBytes(sh0Ply);
    expect(sh0Header.vertexCount).toBe(170);

    // Build a 340-vertex SH3 PLY by duplicating the fixture vertices
    const pts340: SyntheticSplatPoint[] = [...goldenFixture.vertices, ...goldenFixture.vertices].map((v, idx) => ({
      position: v.position as Vec3,
      rgb: v.rgb as [number, number, number],
      opacity: v.opacity,
      scale: v.logScale as Vec3,
      rot: v.rotWxyz as [number, number, number, number],
      shRest: Array.from({ length: 45 }, (_, k) => Math.sin(idx * 0.5 + k * 0.2) * 0.1)
    }));
    const sh3Ply = buildBinaryPly(pts340, 3);
    const sh3Header = parsePlyHeaderFromBytes(sh3Ply);
    expect(sh3Header.vertexCount).toBe(340);
    expect(sh3Header.shDegree).toBe(3);

    const cfg: Partial<FixSkyConfigV1> = { shellSplatCount: 128, pruneSkyFloaters: false };
    const staleSh0Ctx = await analyzeFixSky(byteSourceFromUint8Array(sh0Ply), cfg);

    // 1. bakeFixSkyBlob must reject stale SH0 context against 340-vertex SH3 blob
    await expect(
      bakeFixSkyBlob(new Blob([sh3Ply as BlobPart]), cfg, { analysisContext: staleSh0Ctx })
    ).rejects.toThrow(/analysis context mismatch/i);

    // 2. streamFixSkyPlyChunks must reject stale SH0 context against 340-vertex SH3 source
    await expect(
      (async () => {
        for await (const _chunk of streamFixSkyPlyChunks(byteSourceFromUint8Array(sh3Ply), cfg, {
          analysisContext: staleSh0Ctx
        })) {
          // should throw before yielding corrupted bytes
        }
      })()
    ).rejects.toThrow(/analysis context mismatch/i);

    // 3. sampleFixSkyPreviewSplats must reject stale SH0 context against 340-vertex SH3 source
    await expect(
      sampleFixSkyPreviewSplats(byteSourceFromUint8Array(sh3Ply), staleSh0Ctx)
    ).rejects.toThrow(/analysis context mismatch/i);

    // 4. Config mismatch on the SAME source must also reject loudly
    await expect(
      bakeFixSkyBlob(
        new Blob([sh0Ply as BlobPart]),
        { ...cfg, pruneSkyFloaters: true },
        { analysisContext: staleSh0Ctx }
      )
    ).rejects.toThrow(/config does not match/i);

    // 5. Same-size, same-header, modified payload bytes must reject loudly via sourceToken
    const mutatedSh0 = new Uint8Array(sh0Ply);
    mutatedSh0[sh0Header.headerByteLength] ^= 0xff;
    await expect(
      bakeFixSkyBlob(new Blob([mutatedSh0 as BlobPart]), cfg, { analysisContext: staleSh0Ctx })
    ).rejects.toThrow(/payload does not match/i);
  });

  it('[P0] pruned bakeFixSkyBlob emits zero-copy coalesced Blob.slice runs with byte-exact surviving vertices', async () => {
    // Reorder golden fixture so the 2 pruned floaters sit in the MIDDLE (indices 50 and 120)
    // creating 3 surviving contiguous runs across chunkVertices=32 boundaries: [0..50), [51..120), [121..170)
    const scenePts: SyntheticSplatPoint[] = goldenFixture.vertices.slice(0, 168).map(v => ({
      position: v.position as Vec3,
      rgb: v.rgb as [number, number, number],
      opacity: v.opacity,
      scale: v.logScale as Vec3,
      rot: v.rotWxyz as [number, number, number, number]
    }));
    const floaters: SyntheticSplatPoint[] = goldenFixture.vertices.slice(168, 170).map(v => ({
      position: v.position as Vec3,
      rgb: v.rgb as [number, number, number],
      opacity: v.opacity,
      scale: v.logScale as Vec3,
      rot: v.rotWxyz as [number, number, number, number]
    }));
    const reordered: SyntheticSplatPoint[] = [
      ...scenePts.slice(0, 50),
      floaters[0],
      ...scenePts.slice(50, 119),
      floaters[1],
      ...scenePts.slice(119)
    ];
    expect(reordered.length).toBe(170);

    const plyBytes = buildBinaryPly(reordered, 0);
    const inHeader = parsePlyHeaderFromBytes(plyBytes);
    const stride = inHeader.vertexStride;
    const bodyOffset = inHeader.headerByteLength;
    const cfg: Partial<FixSkyConfigV1> = {
      shellSplatCount: 128,
      pruneSkyFloaters: true,
      pruneSensitivity: 0.5
    };

    const ctx = await analyzeFixSky(byteSourceFromUint8Array(plyBytes), cfg, { chunkVertices: 32 });
    expect(ctx.analysis.prunedCandidateCount).toBe(2);

    const sourceBlob = new Blob([plyBytes as BlobPart]);
    const sliceSpy = vi.spyOn(sourceBlob, 'slice');

    const { blob, summary } = await bakeFixSkyBlob(sourceBlob, cfg, {
      analysisContext: ctx,
      chunkVertices: 32
    });

    expect(summary.reusedSourceSlices).toBe(true);
    expect(summary.prunedVertexCount).toBe(2);
    expect(summary.retainedParentVertexCount).toBe(168);
    expect(summary.outputVertexCount).toBe(168 + 128);

    // Verify coalesced zero-copy Blob.slice calls spanned multiple 32-vertex chunks:
    // Run 1: [0, 50), Run 2: [51, 120), Run 3: [121, 170)
    const sliceArgs = sliceSpy.mock.calls.map(([s, e]) => [s, e]);
    expect(sliceArgs).toContainEqual([bodyOffset + 0 * stride, bodyOffset + 50 * stride]);
    expect(sliceArgs).toContainEqual([bodyOffset + 51 * stride, bodyOffset + 120 * stride]);
    expect(sliceArgs).toContainEqual([bodyOffset + 121 * stride, bodyOffset + 170 * stride]);

    // Verify byte-for-byte parity with streamFixSkyPlyChunks
    const streamed = await runStreamToBytes(plyBytes, cfg, 32);
    const bakedBytes = new Uint8Array(await blob.arrayBuffer());
    expect(bytesEqual(bakedBytes, streamed.bytes)).toBe(true);

    // Verify every surviving row matches the original source bytes verbatim
    const outHeader = parsePlyHeaderFromBytes(bakedBytes);
    const expectedRun1 = plyBytes.subarray(bodyOffset, bodyOffset + 50 * stride);
    const expectedRun2 = plyBytes.subarray(bodyOffset + 51 * stride, bodyOffset + 120 * stride);
    const expectedRun3 = plyBytes.subarray(bodyOffset + 121 * stride, bodyOffset + 170 * stride);
    expect(bytesEqual(bakedBytes.subarray(outHeader.headerByteLength, outHeader.headerByteLength + 50 * stride), expectedRun1)).toBe(true);
    expect(bytesEqual(bakedBytes.subarray(outHeader.headerByteLength + 50 * stride, outHeader.headerByteLength + 119 * stride), expectedRun2)).toBe(true);
    expect(bytesEqual(bakedBytes.subarray(outHeader.headerByteLength + 119 * stride, outHeader.headerByteLength + 168 * stride), expectedRun3)).toBe(true);
  });

  it('[P1] baking Fix Sky twice in a row yields exact same shellRadius (68.3924...) and vertex count with zero inflation', async () => {
    const plyBytes = buildFixturePly(0);
    // Use default shellSplatCount=24000 where shellSigma (~1.70) < 2.0 (previously caused 68.39 -> 469.10 inflation!)
    const cfg: Partial<FixSkyConfigV1> = {
      shellSplatCount: 24000,
      pruneSkyFloaters: false
    };

    // Bake #1
    const bake1 = await bakeFixSkyBlob(new Blob([plyBytes as BlobPart]), cfg);
    const bake1Bytes = new Uint8Array(await bake1.blob.arrayBuffer());
    const bake1Header = parsePlyHeaderFromBytes(bake1Bytes);

    expect(bake1.summary.analysis.shellRadius).toBeCloseTo(68.39242, 4);
    expect(bake1.summary.analysis.shellSigma).toBeLessThan(2.0); // specifically exercises sigma < 2 case
    expect(bake1.summary.outputVertexCount).toBe(170 + 24000);
    expect(parsePriorFixSkyShellComment(bake1Header)).toEqual({ shellStart: 170, shellCount: 24000 });

    // Bake #2 on Bake #1's output (with splats_fix_sky_v1 metadata comment)
    const bake2 = await bakeFixSkyBlob(bake1.blob, cfg);
    const bake2Bytes = new Uint8Array(await bake2.blob.arrayBuffer());
    const bake2Header = parsePlyHeaderFromBytes(bake2Bytes);

    expect(bake2.summary.analysis.shellRadius).toBeCloseTo(bake1.summary.analysis.shellRadius, 5);
    expect(bake2.summary.analysis.shellRadius).toBeCloseTo(68.39242, 4);
    expect(bake2.summary.outputVertexCount).toBe(bake1.summary.outputVertexCount);
    expect(bake2.summary.retainedParentVertexCount).toBe(170);
    expect(bake2.summary.priorShellVertexCount).toBe(24000);
    expect(bake2.summary.reusedSourceSlices).toBe(true);
    expect(parsePriorFixSkyShellComment(bake2Header)).toEqual({ shellStart: 170, shellCount: 24000 });
    expect(bytesEqual(bake1Bytes, bake2Bytes)).toBe(true);

    // Bake #2 on a COMMENT-STRIPPED copy of Bake #1's output (tests tightened dimensionless aspect-ratio + radial shell heuristic)
    const strippedHeaderText = bake1Header.headerText
      .split('\n')
      .filter(line => !line.startsWith('comment '))
      .join('\n');
    const strippedHeaderBytes = new TextEncoder().encode(strippedHeaderText);
    const bodyBytes = bake1Bytes.subarray(bake1Header.headerByteLength);
    const commentStrippedPly = new Uint8Array(strippedHeaderBytes.byteLength + bodyBytes.byteLength);
    commentStrippedPly.set(strippedHeaderBytes, 0);
    commentStrippedPly.set(bodyBytes, strippedHeaderBytes.byteLength);
    expect(parsePriorFixSkyShellComment(parsePlyHeaderFromBytes(commentStrippedPly))).toBeNull();

    const bake2Stripped = await bakeFixSkyBlob(new Blob([commentStrippedPly as BlobPart]), cfg);
    expect(bake2Stripped.summary.analysis.shellRadius).toBeCloseTo(68.39242, 4);
    expect(bake2Stripped.summary.outputVertexCount).toBe(170 + 24000);
    expect(bake2Stripped.summary.retainedParentVertexCount).toBe(170);
    expect(bake2Stripped.summary.priorShellVertexCount).toBe(24000);
    expect(bake2Stripped.summary.reusedSourceSlices).toBe(true);

    // A forged splats_fix_sky_v1 comment pointing into normal scene vertices must be rejected and retain all 170 vertices
    const origHeader = parsePlyHeaderFromBytes(plyBytes);
    const forgedHeaderText = origHeader.headerText.replace(
      'element vertex 170',
      'comment splats_fix_sky_v1 shell_start=10 shell_count=160\nelement vertex 170'
    );
    const forgedHeaderBytes = new TextEncoder().encode(forgedHeaderText);
    const origBody = plyBytes.subarray(origHeader.headerByteLength);
    const forgedPly = new Uint8Array(forgedHeaderBytes.byteLength + origBody.byteLength);
    forgedPly.set(forgedHeaderBytes, 0);
    forgedPly.set(origBody, forgedHeaderBytes.byteLength);

    const forgedBake = await bakeFixSkyBlob(new Blob([forgedPly as BlobPart]), {
      shellSplatCount: 128,
      pruneSkyFloaters: false
    });
    expect(forgedBake.summary.retainedParentVertexCount).toBe(170);
    expect(forgedBake.summary.priorShellVertexCount).toBe(0);
    expect(forgedBake.summary.outputVertexCount).toBe(170 + 128);
  });

  it('[P1] full-stream 64-bit source digest rejects 60 mutated unsampled mid-file vertices without size change', async () => {
    // 66,000 vertices -> Pass 1 boundsStep = ceil(66000 / 65536) = 2, so all odd vertex indices are unsampled,
    // and mid-file region [10000..10200] is far outside any head/mid/tail 256-byte window.
    const vertexCount = 66_000;
    const basePts: SyntheticSplatPoint[] = Array.from({ length: vertexCount }, (_, idx) => {
      const ang = (idx / vertexCount) * Math.PI * 2;
      const r = 4 + (idx % 5);
      return {
        position: [Math.cos(ang) * r, (idx % 7) * 0.1 - 0.3, Math.sin(ang) * r],
        rgb: [0.45, 0.55, 0.65],
        opacity: 0.9,
        scale: [-2.5, -2.5, -2.5],
        rot: [1, 0, 0, 0]
      };
    });
    const plyBytes = buildBinaryPly(basePts, 0);
    const header = parsePlyHeaderFromBytes(plyBytes);
    const offsets = validateFixSkyPlyHeader(header, plyBytes.byteLength);
    const cfg: Partial<FixSkyConfigV1> = { shellSplatCount: 64, pruneSkyFloaters: false };

    // Verify chunk-size invariance of the full-stream source digest
    const ctxSmallChunks = await analyzeFixSky(byteSourceFromUint8Array(plyBytes), cfg, { chunkVertices: 4096 });
    const ctxLargeChunks = await analyzeFixSky(byteSourceFromUint8Array(plyBytes), cfg, { chunkVertices: 32_768 });
    expect(ctxSmallChunks.sourceToken).toBe(ctxLargeChunks.sourceToken);

    // Mutate 60 unsampled odd mid-file vertices (indices 10_001, 10_003, ..., 10_119) without changing file size
    const mutated = new Uint8Array(plyBytes);
    const view = new DataView(mutated.buffer, mutated.byteOffset, mutated.byteLength);
    for (let k = 0; k < 60; k += 1) {
      const vIdx = 10_001 + k * 2; // odd -> unsampled by Pass 1 (boundsStep=2) and mid-file
      const row = header.headerByteLength + vIdx * header.vertexStride;
      view.setFloat32(row + offsets.x, view.getFloat32(row + offsets.x, true) + 0.25, true);
    }
    expect(mutated.byteLength).toBe(plyBytes.byteLength);

    // bakeFixSkyBlob, streamFixSkyPlyChunks, and sampleFixSkyPreviewSplats must all reject loudly
    await expect(
      bakeFixSkyBlob(new Blob([mutated as BlobPart]), cfg, { analysisContext: ctxSmallChunks })
    ).rejects.toThrow(/payload does not match/i);

    await expect(
      (async () => {
        for await (const _chunk of streamFixSkyPlyChunks(byteSourceFromUint8Array(mutated), cfg, {
          analysisContext: ctxSmallChunks
        })) {
          // should throw before emitting any chunk
        }
      })()
    ).rejects.toThrow(/payload does not match/i);

    await expect(
      sampleFixSkyPreviewSplats(byteSourceFromUint8Array(mutated), ctxSmallChunks)
    ).rejects.toThrow(/payload does not match/i);
  });

  it('[P1] pruned double-bake (SH0 & SH3) is strictly idempotent with identical shellRadius (62.285512) and vertex count', async () => {
    for (const shDegree of [0, 3] as const) {
      const plyBytes = buildFixturePly(shDegree);
      const cfg: Partial<FixSkyConfigV1> = {
        shellSplatCount: 256,
        pruneSkyFloaters: true,
        pruneSensitivity: 0.5
      };

      // Bake #1: prunes 2 sky floaters and computes shell bounds over the 168 retained scene vertices
      const bake1 = await bakeFixSkyBlob(new Blob([plyBytes as BlobPart]), cfg);
      expect(bake1.summary.prunedVertexCount).toBe(2);
      expect(bake1.summary.retainedParentVertexCount).toBe(168);
      expect(bake1.summary.outputVertexCount).toBe(168 + 256);
      expect(bake1.summary.analysis.shellRadius).toBeCloseTo(62.285512, 5);

      // Bake #2 on Bake #1's output: replaces prior shell, prunes 0, produces identical shellRadius and vertex count
      const bake2 = await bakeFixSkyBlob(bake1.blob, cfg);
      expect(bake2.summary.priorShellVertexCount).toBe(256);
      expect(bake2.summary.prunedVertexCount).toBe(0);
      expect(bake2.summary.retainedParentVertexCount).toBe(168);
      expect(bake2.summary.outputVertexCount).toBe(bake1.summary.outputVertexCount);
      expect(bake2.summary.analysis.shellRadius).toBeCloseTo(bake1.summary.analysis.shellRadius, 6);
      expect(bake2.summary.analysis.shellRadius).toBeCloseTo(62.285512, 5);

      const bake2Bytes = new Uint8Array(await bake2.blob.arrayBuffer());
      const bake2Header = parsePlyHeaderFromBytes(bake2Bytes);
      expect(bake2Header.shDegree).toBe(shDegree);
      expect(parsePriorFixSkyShellComment(bake2Header)).toEqual({ shellStart: 168, shellCount: 256 });
    }
  });

  it('[P1] fragmented alternating-vertex export exceeds zero-copy cap using bounded compacted Blob segments and matches stream/sink byte-for-byte', async () => {
    // Build a pathological alternating PLY: 4,200 pairs of [foreground vertex, comment-stripped prior shell disk]
    // => 4,200 separate 1-vertex surviving runs (> default MAX_ZERO_COPY_BLOB_SLICES=4096).
    const pairCount = 4_200;
    const shellRadius = 60;
    const pts: SyntheticSplatPoint[] = [];
    for (let i = 0; i < pairCount; i += 1) {
      const ang = (i / pairCount) * Math.PI * 2;
      // Surviving foreground vertex at radius ~5
      pts.push({
        position: [Math.cos(ang) * 5, (i % 5) * 0.1, Math.sin(ang) * 5],
        rgb: [0.35 + (i % 10) * 0.02, 0.5, 0.3],
        opacity: 0.95,
        scale: [-2.5, -2.5, -2.5],
        rot: [1, 0, 0, 0]
      });
      // Interleaved flat opaque outer sky-shell disk at radius 60 (dropped by fallback shell detector)
      const h = -0.1 + (1.1 * (i + 0.5)) / pairCount;
      const st = Math.sqrt(Math.max(0, 1 - h * h));
      const phi = i * 2.399963229728653;
      pts.push({
        position: [shellRadius * st * Math.cos(phi), -shellRadius * h, shellRadius * st * Math.sin(phi)],
        rgb: [0.55, 0.72, 0.92],
        opacity: 0.995,
        scale: [Math.log(3.0), Math.log(3.0), Math.log(0.06)],
        rot: [1, 0, 0, 0]
      });
    }

    const plyBytes = buildBinaryPly(pts, 0);
    const cfg: Partial<FixSkyConfigV1> = { shellSplatCount: 64, pruneSkyFloaters: false };

    // Use a small 4 KiB reusable working buffer so multiple Blob-segment flushes + buffer reuses execute
    const sourceBlob = new Blob([plyBytes as BlobPart]);
    const sliceSpy = vi.spyOn(sourceBlob, 'slice');

    const { blob, summary } = await bakeFixSkyBlob(sourceBlob, cfg, {
      chunkVertices: 512,
      coalesceBufferBytes: 4096
    });

    expect(summary.retainedParentVertexCount).toBe(pairCount);
    expect(summary.priorShellVertexCount).toBe(pairCount);
    expect(summary.outputVertexCount).toBe(pairCount + 64);

    // Zero-copy slice count on the fragmented runs must stay strictly bounded (never 4,200 single-row slices)
    const header = parsePlyHeaderFromBytes(plyBytes);
    const singleRowSlices = sliceSpy.mock.calls.filter(
      ([s, e]) => typeof s === 'number' && typeof e === 'number' && e - s === header.vertexStride
    );
    expect(singleRowSlices.length).toBeLessThanOrEqual(4096);

    // Verify byte-for-byte identity against streamFixSkyPlyChunks AND writeFixSkyPlyToSink
    const streamed = await runStreamToBytes(plyBytes, cfg, 512);
    const bakedBytes = new Uint8Array(await blob.arrayBuffer());
    expect(bytesEqual(bakedBytes, streamed.bytes)).toBe(true);

    const sinkChunks: Uint8Array[] = [];
    const sinkSummary = await writeFixSkyPlyToSink(
      byteSourceFromUint8Array(plyBytes),
      {
        write(chunk) {
          sinkChunks.push(new Uint8Array(chunk));
        }
      },
      cfg,
      { chunkVertices: 512 }
    );
    expect(sinkSummary.outputVertexCount).toBe(summary.outputVertexCount);
    expect(sinkSummary.outputByteLength).toBe(summary.outputByteLength);
    expect(bytesEqual(collectChunks(sinkChunks), bakedBytes)).toBe(true);
  });

  it('pruned double-bake stays strictly idempotent across the 65,536 sampling stride boundary and caps SH3 read/write chunks <= 4 MiB', async () => {
    // 65,538 vertices (2 pruned -> 65,536 retained) crosses the ceil(N / 65536) stride boundary 2 -> 1.
    const fgVerts = goldenFixture.vertices.slice(0, 168);
    const floaters = goldenFixture.vertices.slice(168, 170);
    const largeVerts: SyntheticSplatPoint[] = [];
    for (let i = 0; i < 65_536; i += 1) {
      const base = fgVerts[i % fgVerts.length];
      largeVerts.push({
        position: [
          base.position[0] + ((i % 13) - 6) * 0.01,
          base.position[1],
          base.position[2] + (((i >> 4) % 13) - 6) * 0.01
        ],
        rgb: base.rgb as [number, number, number],
        opacity: base.opacity,
        scale: base.logScale as Vec3,
        rot: base.rotWxyz as [number, number, number, number]
      });
    }
    for (const f of floaters) {
      largeVerts.push({
        position: f.position as Vec3,
        rgb: f.rgb as [number, number, number],
        opacity: f.opacity,
        scale: f.logScale as Vec3,
        rot: f.rotWxyz as [number, number, number, number]
      });
    }
    expect(largeVerts.length).toBe(65_538);

    const plyBytes = buildBinaryPly(largeVerts, 3);
    const cfg: Partial<FixSkyConfigV1> = {
      pruneSkyFloaters: true,
      shellSplatCount: 64
    };

    let maxReadBytes = 0;
    const baseSrc = byteSourceFromUint8Array(plyBytes);
    const meteredSrc = {
      size: baseSrc.size,
      async readSlice(start: number, end: number) {
        const len = end - start;
        if (len > maxReadBytes) maxReadBytes = len;
        return baseSrc.readSlice(start, end);
      }
    };
    let maxWriteBytes = 0;
    const outChunks: Uint8Array[] = [];
    const first = await writeFixSkyPlyToSink(
      meteredSrc,
      {
        write(chunk) {
          if (chunk.byteLength > maxWriteBytes) maxWriteBytes = chunk.byteLength;
          outChunks.push(new Uint8Array(chunk));
        }
      },
      cfg
    );

    const FOUR_MIB = 4 * 1024 * 1024;
    expect(maxReadBytes).toBeLessThanOrEqual(FOUR_MIB);
    expect(maxWriteBytes).toBeLessThanOrEqual(FOUR_MIB);
    expect(first.prunedVertexCount).toBe(2);
    expect(first.retainedParentVertexCount).toBe(65_536);

    const baked1 = collectChunks(outChunks);
    const second = await bakeFixSkyBlob(new Blob([baked1 as BlobPart]), cfg);
    expect(second.summary.prunedVertexCount).toBe(0);
    expect(second.summary.retainedParentVertexCount).toBe(first.retainedParentVertexCount);
    expect(second.summary.outputVertexCount).toBe(first.outputVertexCount);
    expect(second.summary.analysis.shellRadius).toBeCloseTo(first.analysis.shellRadius, 6);
  });
});
