import { expect, it } from 'vitest';
import { createFileTray } from './fileTray';

it('presents the newest collider export to consumers even after a size change or undo', () => {
  const tray = createFileTray();
  const file = (data: string) => new File([data], 'sr-22.colliders.json');
  const base = file('a'),
    edited = file('ab'),
    restored = file('c');
  tray.add(base);
  tray.add(edited);
  expect(tray.list()[0]).toBe(edited);
  tray.add(restored);
  expect(tray.list()).toEqual([restored, edited]);
  expect(tray.list()[0]).toBe(restored);
});
