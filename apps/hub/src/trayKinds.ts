export type TrayKind = 'ply' | 'splat' | 'sog' | 'colliders' | 'flight' | 'session' | 'json' | 'file';

/** Classifies a tray file by name only — contents are never read by the shell. */
export function trayKind(name: string): TrayKind {
  const n = name.toLowerCase();
  if (n.endsWith('.ply')) return 'ply';
  if (n.endsWith('.splat')) return 'splat';
  if (n.endsWith('.sog')) return 'sog';
  if (!n.endsWith('.json')) return 'file';
  if (n.includes('colliders')) return 'colliders';
  if (n.includes('flight')) return 'flight';
  if (n.includes('session')) return 'session';
  return 'json';
}

/** Tool routes that can open each kind, in workflow order. Drives the tray's "Open in" handoff. */
export const TRAY_TARGETS: Record<TrayKind, readonly string[]> = {
  ply: ['inspect', 'merge', 'sky', 'colliders', 'flight', 'play'],
  splat: ['colliders', 'flight', 'play'],
  sog: ['inspect'],
  colliders: ['play', 'flight'],
  flight: ['flight', 'colliders'],
  session: ['merge'],
  json: ['inspect'],
  file: []
};
