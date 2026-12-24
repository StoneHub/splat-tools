// STAND-IN for src/path/fit.mjs (see docs/contracts.md, "Hand-flown recording to flight"), used only until the
// real fitFlight is there or when the page is opened with ?standin=fit. Same signature, a naive fit: the recorded
// positions resampled evenly into track points, their heights as a profile, one mean tilt. Pure.
import { round } from '../../editor/geom.mjs';

export function fitFlight(samples, scene, options = {}) {
  const { name = 'flight', fov = 60, fps, size, duration, maxPoints = 24, base = null } = options;
  const S = (Array.isArray(samples) ? samples : []).filter(q => q && Number.isFinite(q.t) && Array.isArray(q.p) && q.p.length === 3 && q.p.every(Number.isFinite));
  if (S.length < 8) throw new Error('The recording is too short to make a loop. Fly a little longer.');
  const scale = scene?.scale ?? 1, n = S.length;
  const seg = S.map((q, i) => { const r = S[(i + 1) % n]; return Math.hypot(r.p[0] - q.p[0], r.p[2] - q.p[2]); });
  const total = seg.reduce((a, b) => a + b, 0), closeGap = Math.hypot(S[0].p[0] - S[n - 1].p[0], S[0].p[1] - S[n - 1].p[1], S[0].p[2] - S[n - 1].p[2]);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const q of S) { x0 = Math.min(x0, q.p[0]); x1 = Math.max(x1, q.p[0]); z0 = Math.min(z0, q.p[2]); z1 = Math.max(z1, q.p[2]); }
  if (!(total > 0.03 * scale) || Math.max(x1 - x0, z1 - z0) < 0.01 * scale) throw new Error('The recording never left one spot, so there is no loop to make.');
  const N = Math.max(6, Math.min(maxPoints, Math.round(total / (0.05 * scale))));
  const points = [], heights = [];
  let k = 0, before = 0;
  for (let i = 0; i < N; i++) {
    const want = i * total / N;
    while (k < n - 1 && before + seg[k] < want) { before += seg[k]; k++; }
    const a = S[k].p, b = S[(k + 1) % n].p, t = seg[k] > 0 ? Math.min(1, Math.max(0, (want - before) / seg[k])) : 0;
    points.push([round(a[0] + (b[0] - a[0]) * t, 3), round(a[2] + (b[2] - a[2]) * t, 3)]);
    heights.push([round(i / N, 4), round(a[1] + (b[1] - a[1]) * t, 3)]);
  }
  for (let i = 0; i < points.length; i++) { const q = points[(i + 1) % points.length]; if (points[i][0] === q[0] && points[i][1] === q[1]) throw new Error('The recording is too small to make a loop.'); }
  let pitch = 0, m = 0;
  for (const q of S) if (Array.isArray(q.d)) { const h = Math.hypot(q.d[0], q.d[2]); if (h > 0 || q.d[1]) { pitch += Math.atan2(q.d[1], h) * 180 / Math.PI; m++; } }
  const flown = S[n - 1].t - S[0].t, meanY = heights.reduce((a, e) => a + e[1], 0) / N;
  const keep = {};
  for (const [key, v] of Object.entries(base ?? {})) if (key.startsWith('_') || key === 'limits' || key === 'emptyBackground') keep[key] = v;
  const flight = {
    version: 1, name, ...keep,
    duration: duration ?? Math.min(120, Math.max(4, Math.round(flown * 2) / 2)),
    ...(fps ? { fps } : {}), ...(size ? { size } : {}), fov,
    track: { points, closed: true },
    height: { mode: 'absolute', value: round(meanY, 2), profile: heights },
    look: { mode: 'ahead', lead: 0.1, pitch: round(Math.max(-89, Math.min(89, m ? pitch / m : 0)), 1) },
    speed: { mode: 'constant' },
  };
  const notes = ['Made by the stand-in fit: the look direction and the timing of the recording are not kept.'];
  if (closeGap > 0.02 * scale) notes.push(`The recording stopped ${closeGap.toFixed(2)} from where it began; the gap was closed with a straight stretch.`);
  return { flight, stats: { samples: samples.length, used: n, flownSeconds: round(flown, 2), length: round(total, 3), closeGap: round(closeGap, 3), points: N, maxTrackError: 0, rmsTrackError: 0, maxLookError: 0, notes } };
}
