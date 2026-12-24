// STAND-IN for flightFromShots in src/path/fit.mjs (see studio/parts.mjs): a loop through the views in order.
// The track goes through each view's place on the map, the height through each view's height, and the camera looks
// along each view's direction (look keys). No smoothing beyond what the track's own spline gives, and no advice.
const r4 = v => Math.round(v * 1e4) / 1e4;

/**
 * @param {{ p: number[], d: number[] }[]} shots   three or more, in order
 * @param {object} scene
 * @param {{ name?: string, fov?: number, fps?: number, size?: number[], duration?: number, base?: object }} [o]
 * @returns {{ flight: object, stats: { views: number, length: number, notes: string[] } }}
 */
export function flightFromShots(shots, scene, o = {}) {
  if (!Array.isArray(shots) || shots.length < 3) throw new Error(`A loop needs at least three views; there ${shots?.length === 1 ? 'is 1' : `are ${shots?.length ?? 0}`}.`);
  const n = shots.length, sc = scene?.scale || 1, base = o.base ?? {};
  const seg = shots.map((a, i) => { const b = shots[(i + 1) % n]; return Math.hypot(b.p[0] - a.p[0], b.p[2] - a.p[2]); });
  const length = seg.reduce((a, b) => a + b, 0);
  if (!(length > 1e-6 * sc) || seg.some(v => v < 1e-4 * sc)) throw new Error('Two views are in the same place. Move the camera between views.');
  let run = 0;
  const s = shots.map((_, i) => { const v = run / length; run += seg[i]; return Math.min(0.9999, r4(v)); });
  const reach = q => { const hit = scene?.raycast ? scene.raycast(q.p, q.d, 3 * sc) : NaN; return Number.isFinite(hit) && hit > 0.02 * sc && hit < 2.99 * sc ? hit : 0.4 * sc; };
  const flight = {
    version: 1, name: o.name ?? base.name ?? 'flight', duration: o.duration ?? base.duration ?? 12, fov: o.fov ?? (typeof base.fov === 'number' ? base.fov : 60),
    track: { points: shots.map(q => [r4(q.p[0]), r4(q.p[2])]), closed: true },
    height: { mode: 'absolute', value: r4(shots[0].p[1]), profile: shots.map((q, i) => [s[i], r4(q.p[1])]) },
    look: { mode: 'keys', keys: shots.map((q, i) => { const L = reach(q); return { s: s[i], target: [r4(q.p[0] + q.d[0] * L), r4(q.p[1] + q.d[1] * L), r4(q.p[2] + q.d[2] * L)] }; }) },
    speed: base.speed?.mode ? { mode: base.speed.mode } : { mode: 'constant' },
  };
  for (const k of ['fps', 'size']) if (o[k] !== undefined || base[k] !== undefined) flight[k] = o[k] ?? base[k];
  if (base.emptyBackground !== undefined) flight.emptyBackground = base.emptyBackground;
  return { flight, stats: { views: n, length: r4(length), notes: [] } };
}
