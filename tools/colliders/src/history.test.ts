import { describe, expect, it } from 'vitest';
import { History, meshVolume } from './history.js';

describe('History', () => {
  it('starts at the initial state with nothing to undo or redo', () => {
    const initial = { step: 0 };
    const h = new History(initial);
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(false);
    expect(h.canRedo).toBe(false);
  });

  it('push makes the new value current and enables undo', () => {
    const h = new History({ step: 0 });
    const a = { step: 1 };
    h.push(a);
    expect(h.current).toBe(a);
    expect(h.canUndo).toBe(true);
    expect(h.canRedo).toBe(false);
  });

  it('restores exact references through undo and redo', () => {
    const s0 = 'zero';
    const s1 = 'one';
    const s2 = 'two';
    const h = new History(s0);
    h.push(s1);
    h.push(s2);

    h.undo();
    expect(h.current).toBe(s1);
    expect(h.canRedo).toBe(true);

    h.undo();
    expect(h.current).toBe(s0);
    expect(h.canUndo).toBe(false);

    h.redo();
    expect(h.current).toBe(s1);
    h.redo();
    expect(h.current).toBe(s2);
    expect(h.canRedo).toBe(false);
  });

  it('undo and redo are no-ops at the ends', () => {
    const h = new History(1);
    h.undo();
    expect(h.current).toBe(1);
    h.redo();
    expect(h.current).toBe(1);
  });

  it('a new push clears the redo stack', () => {
    const h = new History('a');
    h.push('b');
    h.push('c');
    h.undo();
    expect(h.canRedo).toBe(true);
    h.push('d');
    expect(h.current).toBe('d');
    expect(h.canRedo).toBe(false);
    h.undo();
    expect(h.current).toBe('b');
  });

  it('bounds undo depth at 40 entries, dropping the oldest', () => {
    const h = new History('init');
    for (let i = 0; i < 50; i++) {
      h.push(`s${i}`);
    }
    expect(h.current).toBe('s49');

    let undos = 0;
    while (h.canUndo) {
      h.undo();
      undos++;
    }
    expect(undos).toBe(40);
    // 40 undos from s49 land on s9 (s49 - 40); states s0..s8 were dropped.
    expect(h.current).toBe('s9');
    h.undo(); // no-op beyond the cap
    expect(h.current).toBe('s9');

    let redos = 0;
    while (h.canRedo) {
      h.redo();
      redos++;
    }
    expect(redos).toBe(40);
    expect(h.current).toBe('s49');
  });

  it('reset returns to the initial state as one undoable step', () => {
    const initial = { n: 0 };
    const h = new History(initial);
    const a = { n: 1 };
    const b = { n: 2 };
    h.push(a);
    h.push(b);

    h.reset();
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(true);
    expect(h.canRedo).toBe(false);

    h.undo();
    expect(h.current).toBe(b);
    h.redo();
    expect(h.current).toBe(initial);
  });

  it('reset on a fresh history is a no-op state-wise', () => {
    const initial = 42;
    const h = new History(initial);
    h.reset();
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(true);
    h.undo();
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(false);
  });

  it('does not copy or mutate stored values', () => {
    const v = new Float32Array([1, 2, 3]);
    const h = new History(v);
    h.push(new Float32Array([4, 5, 6]));
    h.undo();
    expect(h.current).toBe(v);
    expect(Array.from(h.current)).toEqual([1, 2, 3]);
  });
});

describe('meshVolume', () => {
  // Regular tetrahedron with vertices at the origin and the unit axes.
  // Enclosed volume is 1/6. Indices wound inward on purpose: the result
  // must still be positive because meshVolume is absolute.
  const tetPositions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const tetIndices = new Uint32Array([
    0,
    2,
    1, // z face (inward)
    0,
    1,
    3, // y face (inward)
    0,
    3,
    2, // x face (inward)
    1,
    2,
    3, // slanted face
  ]);

  it('computes the volume of a tetrahedron', () => {
    expect(meshVolume(tetPositions, tetIndices)).toBeCloseTo(1 / 6, 12);
  });

  it('is invariant to triangle winding', () => {
    const flipped = new Uint32Array(tetIndices.length);
    for (let t = 0; t < tetIndices.length; t += 3) {
      flipped[t] = tetIndices[t + 2];
      flipped[t + 1] = tetIndices[t + 1];
      flipped[t + 2] = tetIndices[t];
    }
    expect(meshVolume(tetPositions, flipped)).toBeCloseTo(meshVolume(tetPositions, tetIndices), 12);
  });

  it('scales with the cube of a uniform scale factor', () => {
    const scaled = new Float32Array(tetPositions.length);
    for (let i = 0; i < tetPositions.length; i++) {
      scaled[i] = tetPositions[i] * 2;
    }
    expect(meshVolume(scaled, tetIndices)).toBeCloseTo((1 / 6) * 8, 10);
  });

  it('computes the volume of a triangulated unit cube', () => {
    // 8 corners of the unit cube.
    const positions = new Float32Array([
      0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1,
    ]);
    // Each quad as two CCW-outward triangles; consistent winding gives a
    // positive signed sum, but absolute value makes the check robust.
    const indices = new Uint32Array([
      0,
      2,
      1,
      0,
      3,
      2, // bottom z=0
      4,
      5,
      6,
      4,
      6,
      7, // top z=1
      0,
      1,
      5,
      0,
      5,
      4, // front y=0
      2,
      3,
      7,
      2,
      7,
      6, // back y=1
      1,
      2,
      6,
      1,
      6,
      5, // right x=1
      3,
      0,
      4,
      3,
      4,
      7, // left x=0
    ]);
    expect(meshVolume(positions, indices)).toBeCloseTo(1, 12);
  });

  it('does not mutate its inputs', () => {
    const positions = new Float32Array(tetPositions);
    const indices = new Uint32Array(tetIndices);
    meshVolume(positions, indices);
    expect(Array.from(positions)).toEqual(Array.from(tetPositions));
    expect(Array.from(indices)).toEqual(Array.from(tetIndices));
  });

  it('rejects malformed inputs', () => {
    expect(() => meshVolume(new Float32Array(6), new Uint32Array([0, 1, 2]))).toThrow(RangeError);
    expect(() => meshVolume(tetPositions, new Uint32Array([0, 1, 2, 3]))).toThrow(RangeError);
  });
});
