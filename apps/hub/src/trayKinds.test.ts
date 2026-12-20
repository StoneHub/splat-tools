import { describe, expect, it } from 'vitest';
import { trayKind, TRAY_TARGETS, type TrayKind } from './trayKinds';

describe('trayKind', () => {
  it.each<[string, TrayKind]>([
    ['Garden-Scan.PLY', 'ply'],
    ['sr-22.splat', 'splat'],
    ['scene.sog', 'sog'],
    ['sr-22.colliders.json', 'colliders'],
    ['sr22-orbit.flight.json', 'flight'],
    ['alignment-session.v2.json', 'session'],
    ['meta.json', 'json'],
    ['notes.txt', 'file']
  ])('%s → %s', (name, kind) => {
    expect(trayKind(name)).toBe(kind);
  });
});

describe('TRAY_TARGETS', () => {
  const routes = ['inspect', 'merge', 'sky', 'colliders', 'flight', 'play'];

  it('only hands files to real tool routes', () => {
    for (const targets of Object.values(TRAY_TARGETS)) {
      for (const tool of targets) expect(routes).toContain(tool);
    }
  });

  it('routes a saved collider set to the tools that consume it', () => {
    expect(TRAY_TARGETS.colliders).toEqual(['play', 'flight']);
    expect(TRAY_TARGETS.flight).toContain('colliders');
    expect(TRAY_TARGETS.session).toEqual(['merge']);
  });

  it('never offers a tool a file it cannot parse', () => {
    // /merge, /sky and /inspect read .ply only; .splat goes to the three.js tools.
    expect(TRAY_TARGETS.splat).toEqual(['colliders', 'flight', 'play']);
    expect(TRAY_TARGETS.file).toEqual([]);
  });
});
