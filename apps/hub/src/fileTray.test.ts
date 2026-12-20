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

it('tells subscribers which file arrived, and nothing on removal or clear', () => {
  const tray = createFileTray();
  const seen: (string | undefined)[] = [];
  const unsubscribe = tray.subscribe(added => seen.push(added?.name));
  const scan = new File(['ply'], 'garden.ply');
  const colliders = new File(['{}'], 'garden.colliders.json');
  tray.add(scan);
  tray.add(colliders);
  tray.remove(scan);
  tray.remove(scan);
  expect(tray.list()).toEqual([colliders]);
  tray.clear();
  unsubscribe();
  tray.add(scan);
  expect(seen).toEqual(['garden.ply', 'garden.colliders.json', undefined, undefined]);
});

it('moves a re-added file to the front so "Open in" hands the right one to a tool', () => {
  const tray = createFileTray();
  const a = new File(['aa'], 'a.ply');
  const b = new File(['b'], 'b.ply');
  tray.add(a);
  tray.add(b);
  tray.add(a);
  expect(tray.list()).toEqual([a, b]);
});
