// Periodic curves for closed camera paths. Pure ES module (no Node imports).
//
//   periodicSpline(times, vals)   C2 periodic cubic through (times[i], vals[i]), period 1 -> { at(u), d1(u) }
//   periodic(times, vals)         the same, value only (the v1 function)
//   loop(keys)                    v1 keyframe loop: [{ u, p, t, fov }] -> pose(u)
//   uniformPeriodic(samples)      C1 periodic curve through evenly spaced samples (for dense tables)
//   monotoneInverse(y, slope)     inverse of an increasing table on a uniform grid, C1

/**
 * Scalar periodic cubic spline with period 1. C2 everywhere, including across the wrap, so a closed path
 * built from it has no velocity or acceleration jump at the loop seam.
 * `times` must be strictly increasing and span less than 1.
 */
export function periodicSpline(times, vals) {
  const n = times.length;
  if (n === 1) return { at: () => vals[0], d1: () => 0 };
  const h = times.map((t, i) => ((i + 1 < n ? times[i + 1] : times[0] + 1) - t));
  // Solve for second derivatives M (cyclic system); dense elimination is fine for a few hundred keys.
  const A = Array.from({ length: n }, () => new Float64Array(n)), b = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const hp = h[(i - 1 + n) % n], hn = h[i], yp = vals[(i - 1 + n) % n], y = vals[i], yn = vals[(i + 1) % n];
    A[i][(i - 1 + n) % n] += hp / 6; A[i][i] += (hp + hn) / 3; A[i][(i + 1) % n] += hn / 6;
    b[i] = (yn - y) / hn - (y - yp) / hp;
  }
  for (let c = 0; c < n; c++) {
    let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]]; [b[c], b[piv]] = [b[piv], b[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < n; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; }
  }
  const M = Array.from(b, (v, i) => v / A[i][i]);
  const seg = u => {
    u = ((u - times[0]) % 1 + 1) % 1 + times[0];
    let lo = 0, hi = n - 1;                       // last i with times[i] <= u
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (times[mid] <= u) lo = mid; else hi = mid - 1; }
    const i = lo, H = h[i];
    return [i, (i + 1) % n, H, (times[i] + H - u) / H, (u - times[i]) / H];
  };
  return {
    at(u) { const [i, j, H, a, c] = seg(u); return a * vals[i] + c * vals[j] + ((a ** 3 - a) * M[i] + (c ** 3 - c) * M[j]) * H * H / 6; },
    d1(u) { const [i, j, H, a, c] = seg(u); return (vals[j] - vals[i]) / H + ((1 - 3 * a * a) * M[i] + (3 * c * c - 1) * M[j]) * H / 6; },
  };
}

/** v1: f(u) for a scalar periodic cubic spline with period 1. */
export function periodic(times, vals) { return periodicSpline(times, vals).at; }

/** v1: a closed camera loop through keyframes [{ u, p: [x,y,z], t: [x,y,z], fov }]. Key times control speed. */
export function loop(keys) {
  keys = [...keys].sort((a, b) => a.u - b.u);
  const ts = keys.map(k => k.u);
  const P = [0, 1, 2].map(c => periodic(ts, keys.map(k => k.p[c])));
  const T = [0, 1, 2].map(c => periodic(ts, keys.map(k => k.t[c])));
  const F = periodic(ts, keys.map(k => k.fov ?? 60));
  return u => ({ p: P.map(f => f(u)), t: T.map(f => f(u)), fov: F(u) });
}

/** C1 periodic curve (period 1) through n evenly spaced samples, sample i at i / n. Catmull-Rom. */
export function uniformPeriodic(samples) {
  const n = samples.length;
  return s => {
    const x = (s - Math.floor(s)) * n, i = Math.min(n - 1, Math.floor(x)), t = x - i;
    const a = samples[(i - 1 + n) % n], b = samples[i], c = samples[(i + 1) % n], d = samples[(i + 2) % n];
    return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
  };
}

/**
 * Inverse of an increasing function tabulated on a uniform grid over [0, 1].
 * y[i] is the value at x = i / n (y[0] = 0, y.length = n + 1) and slope[i] = dy/dx there (> 0).
 * Returns x(v) for v in [0, y[n]], cubic Hermite in each interval with the exact end slopes, so it is C1.
 */
export function monotoneInverse(y, slope) {
  const n = y.length - 1;
  return v => {
    if (v <= 0) return 0;
    if (v >= y[n]) return 1;
    let lo = 0, hi = n - 1;                       // last i with y[i] <= v
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (y[mid] <= v) lo = mid; else hi = mid - 1; }
    const i = lo, dy = y[i + 1] - y[i], t = (v - y[i]) / dy, x0 = i / n, x1 = (i + 1) / n;
    const m0 = dy / slope[i], m1 = dy / slope[i + 1];           // dx/dt at the two ends
    const t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * x0 + (t3 - 2 * t2 + t) * m0 + (3 * t2 - 2 * t3) * x1 + (t3 - t2) * m1;
  };
}
