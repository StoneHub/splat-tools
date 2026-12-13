import { computeSignedVolume } from '@splat-tools/io';
/**
 * Bounded undo/redo history for immutable state snapshots.
 *
 * `History` stores references to the values it is given and never mutates
 * them; callers must treat `T` as immutable (no in-place edits) so that
 * restored states are exact. Undo depth is capped at {@link MAX_UNDO}
 * entries; the oldest entry is dropped when the cap is exceeded.
 */
export class History<T> {
  static readonly MAX_UNDO = 40;

  private readonly initial: T;
  private present: T;
  private past: T[] = [];
  private future: T[] = [];

  constructor(initial: T) {
    this.initial = initial;
    this.present = initial;
  }

  /** The current state. Identical reference to the last pushed value. */
  get current(): T {
    return this.present;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /**
   * Record a new state, making it current. Clears the redo stack and keeps
   * at most {@link History.MAX_UNDO} undo entries (oldest dropped first).
   */
  push(next: T): void {
    this.past.push(this.present);
    if (this.past.length > History.MAX_UNDO) {
      this.past.shift();
    }
    this.present = next;
    this.future = [];
  }

  /** Step back one entry. No-op when nothing to undo. */
  undo(): void {
    if (!this.canUndo) return;
    const previous = this.past.pop()!;
    this.future.push(this.present);
    this.present = previous;
  }

  /** Step forward one entry. No-op when nothing to redo. */
  redo(): void {
    if (!this.canRedo) return;
    const next = this.future.pop()!;
    this.past.push(this.present);
    this.present = next;
  }

  /**
   * Return to the initial state as one undoable step. Clears the redo
   * stack; `undo()` afterwards restores the state from before the reset.
   */
  reset(): void {
    this.push(this.initial);
  }
}

/**
 * Absolute volume enclosed by a closed triangle mesh, computed as the
 * absolute signed tetrahedron-sum volume:
 *
 *   V = |1/6 * Σ (v0 · (v1 × v2))|
 *
 * over every triangle (i0, i1, i2) referenced by `indices`. Use consistent
 * winding; reversing the whole mesh does not change the result. Inputs are only
 * read, never mutated.
 *
 * @param positions Flat vertex positions `[x0,y0,z0, x1,y1,z1, ...]`.
 * @param indices Triangle indices, length must be a multiple of 3.
 * @returns Enclosed volume in cubic units of the position space.
 */
export function meshVolume(positions: Float32Array, indices: Uint32Array): number {
  if (positions.length < 9) {
    throw new RangeError('meshVolume: positions must hold at least 3 vertices');
  }
  if (indices.length % 3 !== 0) {
    throw new RangeError('meshVolume: indices length must be a multiple of 3');
  }

  if (indices.some((i) => i >= positions.length / 3)) throw new RangeError('Invalid triangle index');
  return Math.abs(computeSignedVolume(positions, indices));
}
