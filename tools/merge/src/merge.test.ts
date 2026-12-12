import { describe, expect, it } from 'vitest';
import { parsePlyHeaderFromBytes, createSyntheticAlignmentPair } from '@splat-tools/io';
import { createMergeCommandRegistry, createMergeController } from './index';

describe('@splat-tools/merge — v2 controller & command bus', () => {
  it('replays a full synthetic alignment, Undo/Redo, ICP refine, session round-trip, and chunked PLY export', async () => {
    const controller = createMergeController(() => new Date('2026-12-10T16:30:00.000Z'));
    const fixture = createSyntheticAlignmentPair(1);

    await controller.loadSynthetic({ populateLandmarks: false, shDegree: 1 });
    expect(controller.getSnapshot().canExport).toBe(false);
    expect(controller.getSnapshot().pickArmed).toBe(true);

    // Pick A..D with auto-advance
    for (const lm of fixture.landmarks) {
      controller.setLandmark(lm.id, 'target', lm.target, true);
      expect(controller.getSnapshot().activeSide).toBe('source');
      controller.setLandmark(lm.id, 'source', lm.source, true);
    }

    const solvedSnap = controller.getSnapshot();
    expect(solvedSnap.canExport).toBe(true);
    expect(solvedSnap.coarse?.rmse).toBeLessThan(1e-5);
    expect(solvedSnap.pickArmed).toBe(false);

    // Undo / Redo works deterministically
    controller.undo();
    expect(controller.getSnapshot().canRedo).toBe(true);
    controller.redo();
    expect(controller.getSnapshot().coarse?.rmse).toBeLessThan(1e-5);

    // Perturb D slightly and confirm ICP refines back toward ground truth
    const d = fixture.landmarks[3];
    controller.setLandmark('D', 'target', [d.target[0] + 0.15, d.target[1], d.target[2] - 0.12], false);
    const beforeIcp = controller.getSnapshot();
    expect(beforeIcp.coarse!.rmse).toBeGreaterThan(0.01);

    const afterIcp = controller.runIcpRefine({ maxIterations: 15, trimFraction: 0.75 });
    expect(afterIcp.icp).not.toBeNull();
    expect(afterIcp.icp!.finalRmse).toBeLessThan(afterIcp.icp!.initialRmse);

    // Session v2 JSON round-trip
    const json = controller.exportSessionJson();
    const replayed = createMergeController();
    await replayed.loadSynthetic({ populateLandmarks: false, shDegree: 1 });
    const importedSnap = replayed.importSessionJson(json);
    expect(importedSnap.pairs.length).toBe(4);
    expect(importedSnap.canExport).toBe(true);

    // Stream chunked merged PLY and verify vertex count & SH degree
    const chunks: Uint8Array[] = [];
    for await (const chunk of controller.streamMergedPly({ chunkVertices: 32 })) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(2);
    const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      combined.set(c, offset);
      offset += c.byteLength;
    }
    const mergedHeader = parsePlyHeaderFromBytes(combined);
    expect(mergedHeader.vertexCount).toBe(
      solvedSnap.target!.vertexCount + solvedSnap.source!.vertexCount
    );
    expect(mergedHeader.shDegree).toBe(1);
  });

  it('exposes uniform agent/WebMCP commands via createMergeCommandRegistry', async () => {
    const controller = createMergeController();
    const reg = createMergeCommandRegistry(controller);

    expect(reg.list().length).toBeGreaterThanOrEqual(10);
    await reg.run('load_synthetic', { populateLandmarks: true, shDegree: 1 });
    const state = await reg.run<ReturnType<typeof controller.getSnapshot>>('get_state');
    expect(state.canExport).toBe(true);
    expect(state.coarse?.rmse).toBeLessThan(1e-5);

    const session = await reg.run<{ schemaVersion: number; privacy: { localOnly: boolean; telemetry: string } }>('export_session');
    expect(session.schemaVersion).toBe(2);
    expect(session.privacy).toEqual({ localOnly: true, telemetry: 'aggregate-page-views' });
  });
});
