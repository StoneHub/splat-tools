/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import {
  applySim3,
  createSyntheticAlignmentPair,
  createSyntheticStitchPair,
  normVec3,
  parsePlyHeaderFromBytes,
  subVec3
} from '@splat-tools/io';
import { createMergeCommandRegistry, createMergeController } from './index';
import controllerSource from './controller.ts?raw';
import uiSource from './ui.ts?raw';
import playcanvasViewerSource from '../../../packages/viewer/src/playcanvasViewer.ts?raw';

describe('@splat-tools/merge — v2 controller, stitch, SH export & command bus', () => {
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
    expect(solvedSnap.coarse?.rmse).toBeLessThan(1e-6);
    expect(solvedSnap.pickArmed).toBe(false);

    // Undo / Redo works deterministically
    controller.undo();
    expect(controller.getSnapshot().canRedo).toBe(true);
    controller.redo();
    expect(controller.getSnapshot().coarse?.rmse).toBeLessThan(1e-6);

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
    for await (const chunk of controller.streamMergedPly({ chunkVertices: 64 })) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(4);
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

  it('solves synthetic adjacent-road stitch pair with RMSE < 1e-6 and streams merged PLY', async () => {
    const controller = createMergeController();
    const fixture = createSyntheticStitchPair(2);

    await controller.loadSyntheticStitch({ populateLandmarks: false, shDegree: 2 });
    expect(controller.getSnapshot().alignmentMode).toBe('stitch');
    expect(controller.getSnapshot().pairs.map(p => p.kind)).toEqual(['join', 'direction', 'plane', 'plane']);
    expect(controller.getSnapshot().canExport).toBe(false);

    for (const lm of fixture.landmarks) {
      controller.setLandmark(lm.id, 'target', lm.target, true);
      controller.setLandmark(lm.id, 'source', lm.source, true);
    }

    const snap = controller.getSnapshot();
    expect(snap.canExport).toBe(true);
    expect(snap.coarse?.rmse).toBeLessThan(1e-6);
    for (const lm of fixture.landmarks) {
      expect(normVec3(subVec3(applySim3(snap.activeTransform!, lm.source), lm.target))).toBeLessThan(1e-6);
    }

    const chunks: Uint8Array[] = [];
    for await (const chunk of controller.streamMergedPly({ chunkVertices: 48 })) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(4);
    const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    const header = parsePlyHeaderFromBytes(merged);
    expect(header.vertexCount).toBe(snap.target!.vertexCount + snap.source!.vertexCount);
    expect(header.shDegree).toBe(2);
  });

  it('exposes uniform agent/WebMCP commands via createMergeCommandRegistry', async () => {
    const controller = createMergeController();
    let tint = true;
    let sourceOpacity = 0.88;
    const reg = createMergeCommandRegistry(controller, {
      getViewerInfo: () => ({
        primaryBackend: 'playcanvas',
        sourceBackend: 'playcanvas',
        activeWebGLContexts: 2,
        overlayTint: tint,
        sourceOpacity,
        upSign: 1
      }),
      setOverlayStyle: s => {
        if (s.tint !== undefined) tint = s.tint;
        if (s.sourceOpacity !== undefined) sourceOpacity = s.sourceOpacity;
        return {
          primaryBackend: 'playcanvas',
          sourceBackend: 'playcanvas',
          activeWebGLContexts: 2,
          overlayTint: tint,
          sourceOpacity,
          upSign: 1
        };
      }
    });

    expect(reg.list().length).toBeGreaterThanOrEqual(14);
    await reg.run('load_synthetic', { populateLandmarks: true, shDegree: 1 });
    const state = await reg.run<ReturnType<typeof controller.getSnapshot>>('get_state');
    expect(state.canExport).toBe(true);
    expect(state.coarse?.rmse).toBeLessThan(1e-6);

    const stitch = await reg.run<ReturnType<typeof controller.getSnapshot>>('load_synthetic_stitch', {
      populateLandmarks: true,
      shDegree: 1
    });
    expect(stitch.alignmentMode).toBe('stitch');
    expect(stitch.coarse?.rmse).toBeLessThan(1e-6);

    const styled = await reg.run<{ overlayTint: boolean; sourceOpacity: number; activeWebGLContexts: number }>(
      'set_overlay_style',
      { tint: false, sourceOpacity: 0.65 }
    );
    expect(styled.overlayTint).toBe(false);
    expect(styled.sourceOpacity).toBe(0.65);
    expect(styled.activeWebGLContexts).toBe(2);

    const session = await reg.run<{ schemaVersion: number; privacy: { localOnly: boolean; telemetry: string } }>(
      'export_session'
    );
    expect(session.schemaVersion).toBe(2);
    expect(session.privacy).toEqual({ localOnly: true, telemetry: 'aggregate-page-views' });
  });

  it('keeps /merge and PlayCanvas viewer strictly browser-local with zero upload network calls', () => {
    for (const src of [controllerSource, uiSource, playcanvasViewerSource]) {
      expect(src).not.toMatch(/\bfetch\s*\(/);
      expect(src).not.toMatch(/\bXMLHttpRequest\b/);
      expect(src).not.toMatch(/\bsendBeacon\b/);
      expect(src).not.toMatch(/https?:\/\//);
    }
  });
});
