import { describe, expect, it } from 'vitest';
import { ANTIALIAS_BELOW_PIXEL_RATIO, selectAntialias } from './antialias';

describe('selectAntialias', () => {
  it('is off on dense displays and on for coarse desktop ones', () => {
    expect(selectAntialias('', 2)).toBe(false);
    expect(selectAntialias('', ANTIALIAS_BELOW_PIXEL_RATIO)).toBe(false);
    expect(selectAntialias('', 1.25)).toBe(true);
    expect(selectAntialias('', 1)).toBe(true);
  });

  it('stays off on mobile GPUs whatever the pixel ratio', () => {
    expect(selectAntialias('', 1, true)).toBe(false);
    expect(selectAntialias('', 1.25, true)).toBe(false);
  });

  it('lets ?aa= force it either way', () => {
    expect(selectAntialias('?aa=1', 2)).toBe(true);
    expect(selectAntialias('?mode=cloth&aa=1', 1, true)).toBe(true);
    expect(selectAntialias('?aa=0', 1)).toBe(false);
    expect(selectAntialias('?aa=yes', 2)).toBe(false);
    expect(selectAntialias('?aa=yes', 1)).toBe(true);
  });
});
