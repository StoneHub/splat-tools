import { describe, expect, it } from 'vitest';
import { createSyntheticAlignmentPair } from '@splat-tools/io';
import { inspectSplatFile, isInspectable } from './ui';

describe('isInspectable', () => {
  it('accepts splat containers and SOG meta.json', () => {
    expect(isInspectable('scan.PLY')).toBe(true);
    expect(isInspectable('scene.sog')).toBe(true);
    expect(isInspectable('meta.json')).toBe(true);
  });

  it('skips tray JSON that belongs to other tools', () => {
    // Regression: the newest tray file used to be inspected whatever it was, so saving
    // colliders and opening /inspect showed "SOG meta.json missing valid vertex count".
    expect(isInspectable('sr-22.colliders.json')).toBe(false);
    expect(isInspectable('sr22-orbit.flight.json')).toBe(false);
    expect(isInspectable('alignment-session.v2.json')).toBe(false);
    expect(isInspectable('sr-22.splat')).toBe(false);
  });
});

describe('inspectSplatFile', () => {
  it('summarises a binary PLY from its header and a bounded sample', async () => {
    const { targetBytes } = createSyntheticAlignmentPair(1);
    const file = new File([targetBytes as BlobPart], 'target.ply');
    const summary = await inspectSplatFile(file);
    expect(summary).toMatchObject({
      file: 'target.ply',
      format: 'binary_little_endian',
      shDegree: 1,
      sizeBytes: targetBytes.byteLength
    });
    expect(summary.vertexCount).toBeGreaterThan(0);
    expect(summary.sampledBounds).toBeDefined();
  });

  it('recognises a SOG archive by its ZIP prefix without unpacking it', async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const summary = await inspectSplatFile(new File([zip], 'scene.sog'));
    expect(summary).toEqual({ file: 'scene.sog', format: 'sog-archive (ZIP)', sizeBytes: 16 });
  });
});
