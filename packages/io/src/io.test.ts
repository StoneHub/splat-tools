import { describe, expect, it } from 'vitest';
import {
  applySim3,
  buildBinaryPly,
  buildShRotationMatrices,
  byteSourceFromUint8Array,
  collectMergedPlyBytes,
  composeSim3,
  createSyntheticAlignmentPair,
  createSyntheticStitchPair,
  DEFAULT_PLY_CHUNK_VERTICES,
  DEFAULT_PLY_MAX_CHUNK_BYTES,
  evalShBand1,
  evalShBand2,
  evalShBand3,
  invertSim3,
  isSogArchivePrefix,
  mulMat3,
  mulMat3Vec3,
  normVec3,
  parsePlyHeaderFromBytes,
  parseSogMetaJson,
  quaternionToMat3,
  readPlyHeader,
  refineSim3Icp,
  resolvePlyChunkVertices,
  rotateShRestInPlace,
  samplePlyCloud,
  solveSim3,
  streamMergedPlyChunks,
  streamPlyVertexChunks,
  subVec3,
  type Mat3,
  type Vec3
} from './index';

function dotN(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

describe('@splat-tools/io — Sim3 & ICP', () => {
  it('recovers known Sim3 transform with RMSE < 1e-10 and round-trips inverse', () => {
    const fixture = createSyntheticAlignmentPair(1);
    const solved = solveSim3(
      fixture.landmarks.map(l => l.source),
      fixture.landmarks.map(l => l.target)
    );
    expect(solved.ok).toBe(true);
    if (!solved.ok) return;
    expect(solved.rmse).toBeLessThan(1e-10);
    expect(solved.transform.scale).toBeCloseTo(fixture.knownSourceToTarget.scale, 8);

    const id = composeSim3(solved.transform, invertSim3(solved.transform));
    const p: Vec3 = [1.5, -2.3, 4.1];
    expect(normVec3(subVec3(applySim3(id, p), p))).toBeLessThan(1e-10);
  });

  it('recovers known Sim3 transform on non-overlapping synthetic stitch pair with RMSE < 1e-6', () => {
    const stitch = createSyntheticStitchPair(1);
    expect(stitch.landmarks.map(l => l.kind)).toEqual(['join', 'direction', 'plane', 'plane']);
    expect(parsePlyHeaderFromBytes(stitch.targetBytes).vertexCount).toBeGreaterThan(80);
    expect(parsePlyHeaderFromBytes(stitch.sourceBytes).vertexCount).toBeGreaterThan(80);

    const solved = solveSim3(
      stitch.landmarks.map(l => l.source),
      stitch.landmarks.map(l => l.target)
    );
    expect(solved.ok).toBe(true);
    if (!solved.ok) return;
    expect(solved.rmse).toBeLessThan(1e-6);
    expect(solved.transform.scale).toBeCloseTo(stitch.knownSourceToTarget.scale, 6);
    for (const lm of stitch.landmarks) {
      expect(normVec3(subVec3(applySim3(solved.transform, lm.source), lm.target))).toBeLessThan(1e-6);
    }
  });

  it('rejects collinear landmarks and detects mirrored configurations', () => {
    const collinear = solveSim3(
      [[0, 0, 0], [1, 0, 0], [2, 0, 0]],
      [[0, 0, 0], [2, 0, 0], [4, 0, 0]]
    );
    expect(collinear.ok).toBe(false);

    const mirrored = solveSim3(
      [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]],
      [[0, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1]]
    );
    expect(mirrored.ok).toBe(false);
  });

  it('refines a noisy coarse Sim3 transform using trimmed ICP', async () => {
    const fixture = createSyntheticAlignmentPair(0);
    const targetCloud = await samplePlyCloud(byteSourceFromUint8Array(fixture.targetBytes));
    const sourceCloud = await samplePlyCloud(byteSourceFromUint8Array(fixture.sourceBytes));

    // Perturb known transform with realistic human click drift (~4 deg + small translation + scale drift)
    const smallRot = quaternionToMat3([Math.cos(0.035), 0, Math.sin(0.035), 0]);
    const noisy = {
      scale: fixture.knownSourceToTarget.scale * 1.03,
      rotation: mulMat3(smallRot, fixture.knownSourceToTarget.rotation),
      translation: [
        fixture.knownSourceToTarget.translation[0] + 0.08,
        fixture.knownSourceToTarget.translation[1] - 0.05,
        fixture.knownSourceToTarget.translation[2] + 0.06
      ] as Vec3
    };

    const refined = refineSim3Icp(sourceCloud.points, targetCloud.points, noisy, {
      maxIterations: 20,
      trimFraction: 0.7
    });

    expect(refined.improved).toBe(true);
    expect(refined.finalRmse).toBeLessThan(refined.initialRmse * 0.25);
  });
});

describe('@splat-tools/io — Exact Wigner-D SH Rotation (bands l=1, 2, 3)', () => {
  const rotA: Mat3 = quaternionToMat3([0.75, 0.32, -0.48, 0.32]);
  const rotB: Mat3 = quaternionToMat3([0.52, -0.61, 0.25, 0.54]);
  const rotAB: Mat3 = mulMat3(rotA, rotB);

  it('preserves exact directional evaluation Y_l(R * d) . (D_l(R) * c) === Y_l(d) . c for all bands 1..3', () => {
    const mats = buildShRotationMatrices(rotA);
    const originalRest = new Float32Array(45);
    for (let i = 0; i < 45; i += 1) originalRest[i] = Math.sin(i * 1.37 + 0.4) * 0.5;
    const rotatedRest = new Float32Array(originalRest);
    rotateShRestInPlace(rotatedRest, 3, mats);

    const testDirections: Vec3[] = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [0.5773502691896258, -0.5773502691896258, 0.5773502691896258],
      [-0.2672612419124244, 0.5345224838248488, -0.8017837257372732]
    ];

    for (const d of testDirections) {
      const rd = mulMat3Vec3(rotA, d);
      const y1 = evalShBand1(d);
      const y1r = evalShBand1(rd);
      const y2 = evalShBand2(d);
      const y2r = evalShBand2(rd);
      const y3 = evalShBand3(d);
      const y3r = evalShBand3(rd);

      for (let ch = 0; ch < 3; ch += 1) {
        const base = ch * 15;
        const orig1 = dotN(y1, Array.from(originalRest.subarray(base, base + 3)));
        const rot1 = dotN(y1r, Array.from(rotatedRest.subarray(base, base + 3)));
        expect(rot1).toBeCloseTo(orig1, 5);

        const orig2 = dotN(y2, Array.from(originalRest.subarray(base + 3, base + 8)));
        const rot2 = dotN(y2r, Array.from(rotatedRest.subarray(base + 3, base + 8)));
        expect(rot2).toBeCloseTo(orig2, 5);

        const orig3 = dotN(y3, Array.from(originalRest.subarray(base + 8, base + 15)));
        const rot3 = dotN(y3r, Array.from(rotatedRest.subarray(base + 8, base + 15)));
        expect(rot3).toBeCloseTo(orig3, 5);
      }
    }
  });

  it('satisfies group composition D(R_a * R_b) === D(R_a) * D(R_b) and orthogonality', () => {
    const mA = buildShRotationMatrices(rotA);
    const mB = buildShRotationMatrices(rotB);
    const mAB = buildShRotationMatrices(rotAB);

    const checkGroup = (a: Float64Array, b: Float64Array, ab: Float64Array, n: number) => {
      for (let r = 0; r < n; r += 1) {
        for (let c = 0; c < n; c += 1) {
          let prod = 0;
          let ortho = 0;
          for (let k = 0; k < n; k += 1) {
            prod += a[r * n + k] * b[k * n + c];
            ortho += a[k * n + r] * a[k * n + c];
          }
          expect(prod).toBeCloseTo(ab[r * n + c], 10);
          expect(ortho).toBeCloseTo(r === c ? 1 : 0, 10);
        }
      }
    };

    checkGroup(mA.band1, mB.band1, mAB.band1, 3);
    checkGroup(mA.band2, mB.band2, mAB.band2, 5);
    checkGroup(mA.band3, mB.band3, mAB.band3, 7);
  });
});

describe('@splat-tools/io — Streaming PLY & SOG', () => {
  it('streams chunks with small chunk sizes and merges mismatched SH degrees cleanly', async () => {
    const targetBytes = buildBinaryPly(
      [
        { position: [1, 2, 3], rgb: [0.8, 0.2, 0.2], shRest: Array.from({ length: 45 }, (_, i) => i * 0.01) },
        { position: [4, 5, 6], rgb: [0.2, 0.8, 0.2], shRest: Array.from({ length: 45 }, (_, i) => -i * 0.01) }
      ],
      3
    );
    const sourceBytes = buildBinaryPly(
      [
        { position: [0, 0, 0], rgb: [0.2, 0.2, 0.9] },
        { position: [1, 0, 0], rgb: [0.9, 0.9, 0.2] },
        { position: [0, 1, 0], rgb: [0.9, 0.2, 0.9] }
      ],
      0
    );

    const targetSrc = byteSourceFromUint8Array(targetBytes);
    const sourceSrc = byteSourceFromUint8Array(sourceBytes);
    const header = await readPlyHeader(targetSrc);
    expect(header.shDegree).toBe(3);

    const chunksSeen: number[] = [];
    for await (const c of streamPlyVertexChunks(sourceSrc, await readPlyHeader(sourceSrc), { chunkVertices: 2 })) {
      chunksSeen.push(c.vertexCount);
    }
    expect(chunksSeen).toEqual([2, 1]);

    const tx = {
      scale: 2,
      rotation: quaternionToMat3([Math.cos(Math.PI / 4), 0, Math.sin(Math.PI / 4), 0]),
      translation: [10, 0, 0] as Vec3
    };
    const progress: number[] = [];
    const merged = await collectMergedPlyBytes(targetSrc, sourceSrc, tx, {
      chunkVertices: 2,
      onProgress: f => progress.push(f)
    });

    const mergedHeader = parsePlyHeaderFromBytes(merged);
    expect(mergedHeader.vertexCount).toBe(5);
    expect(mergedHeader.shDegree).toBe(3);
    expect(progress[progress.length - 1]).toBe(1);

    // Check first transformed source vertex (index 2): [0, 0, 0] -> [10, 0, 0]
    const view = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
    const row2 = mergedHeader.headerByteLength + 2 * mergedHeader.vertexStride;
    expect(view.getFloat32(row2, true)).toBeCloseTo(10, 5);
    expect(view.getFloat32(row2 + 4, true)).toBeCloseTo(0, 5);
    expect(view.getFloat32(row2 + 8, true)).toBeCloseTo(0, 5);
  });

  it('caps default PLY streaming chunks at <= 16 MiB and rotates SH3 f_rest_* via Wigner-D on exported bytes', async () => {
    // 65,536 * 248 bytes (SH3 + normals) = 15.50 MiB <= 16 MiB; wider strides clamp below 16 MiB
    expect(resolvePlyChunkVertices(56) * 56).toBeLessThanOrEqual(DEFAULT_PLY_MAX_CHUNK_BYTES);
    expect(resolvePlyChunkVertices(248)).toBe(DEFAULT_PLY_CHUNK_VERTICES);
    expect(resolvePlyChunkVertices(248) * 248).toBeLessThanOrEqual(DEFAULT_PLY_MAX_CHUNK_BYTES);
    expect(resolvePlyChunkVertices(512) * 512).toBeLessThanOrEqual(DEFAULT_PLY_MAX_CHUNK_BYTES);

    const fixture = createSyntheticAlignmentPair(3);
    const targetSrc = byteSourceFromUint8Array(fixture.targetBytes);
    const sourceSrc = byteSourceFromUint8Array(fixture.sourceBytes);

    const chunks: Uint8Array[] = [];
    for await (const chunk of streamMergedPlyChunks(targetSrc, sourceSrc, fixture.knownSourceToTarget, {
      chunkVertices: 64
    })) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(4);

    const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }

    const header = parsePlyHeaderFromBytes(merged);
    const targetHeader = parsePlyHeaderFromBytes(fixture.targetBytes);
    const sourceHeader = parsePlyHeaderFromBytes(fixture.sourceBytes);
    expect(header.shDegree).toBe(3);
    expect(header.vertexCount).toBe(targetHeader.vertexCount + sourceHeader.vertexCount);

    // Compare original source vertex 0 SH3 evaluation against rotated output SH3 evaluation
    const srcView = new DataView(fixture.sourceBytes.buffer, fixture.sourceBytes.byteOffset, fixture.sourceBytes.byteLength);
    const outView = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
    const srcRest0 = sourceHeader.vertexProperties.find(p => p.name === 'f_rest_0')!.byteOffset;
    const outRest0 = header.vertexProperties.find(p => p.name === 'f_rest_0')!.byteOffset;
    const outScale0 = header.vertexProperties.find(p => p.name === 'scale_0')!.byteOffset;
    const srcScale0 = sourceHeader.vertexProperties.find(p => p.name === 'scale_0')!.byteOffset;

    const srcRow = sourceHeader.headerByteLength;
    const outRow = header.headerByteLength + targetHeader.vertexCount * header.vertexStride;

    expect(outView.getFloat32(outRow + outScale0, true)).toBeCloseTo(
      srcView.getFloat32(srcRow + srcScale0, true) + Math.log(fixture.knownSourceToTarget.scale),
      5
    );

    const origRest = Array.from({ length: 45 }, (_, i) => srcView.getFloat32(srcRow + srcRest0 + i * 4, true));
    const rotRest = Array.from({ length: 45 }, (_, i) => outView.getFloat32(outRow + outRest0 + i * 4, true));
    const dir: Vec3 = [0.5773502691896258, -0.5773502691896258, 0.5773502691896258];
    const rDir = mulMat3Vec3(fixture.knownSourceToTarget.rotation, dir);

    for (let ch = 0; ch < 3; ch += 1) {
      const base = ch * 15;
      expect(dotN(evalShBand1(rDir), rotRest.slice(base, base + 3))).toBeCloseTo(
        dotN(evalShBand1(dir), origRest.slice(base, base + 3)),
        4
      );
      expect(dotN(evalShBand2(rDir), rotRest.slice(base + 3, base + 8))).toBeCloseTo(
        dotN(evalShBand2(dir), origRest.slice(base + 3, base + 8)),
        4
      );
      expect(dotN(evalShBand3(rDir), rotRest.slice(base + 8, base + 15))).toBeCloseTo(
        dotN(evalShBand3(dir), origRest.slice(base + 8, base + 15)),
        4
      );
    }
  });

  it('detects SOG archive headers and parses meta.json', () => {
    expect(isSogArchivePrefix(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14]))).toBe(true);
    expect(isSogArchivePrefix(new Uint8Array([0x70, 0x6c, 0x79, 0x0a]))).toBe(false);

    const meta = parseSogMetaJson({
      version: 2,
      count: 450_000,
      antialias: true,
      means: { mins: [-5, -2, -5], maxs: [5, 3, 5], files: ['means_l.webp', 'means_u.webp'] },
      shN: { bands: 2, files: ['shN_centroids.webp', 'shN_labels.webp'] }
    });
    expect(meta.vertexCount).toBe(450_000);
    expect(meta.shDegree).toBe(2);
    expect(meta.textures).toContain('means_l.webp');
    expect(meta.bounds?.max).toEqual([5, 3, 5]);
  });
});
