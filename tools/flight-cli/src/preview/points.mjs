// A rough picture of what a camera pose sees, from the splat centres in points.bin alone: no viewer, no GPU.
// Pure ES module with no Node imports, so the browser editor can use it too.
//
//   const { rgba, width, height, emptyFraction } = renderPoints(scene, { p, t, fov }, { width: 480, height: 300 });
//
// Two kinds of point, told apart by the opacity byte:
//   solid (opacity >= 0.25)   a square that grows as it gets closer, drawn through a depth buffer
//   faint (below that)        water, mist, thin foliage: many see-through splats that together render bright.
//                             Each adds its colour, weighted by its optical depth -ln(1 - opacity), to the pixels
//                             it covers in front of the solid surface; a pixel's faint layer is the weighted mean
//                             colour at the combined coverage 1 - prod(1 - opacity). No sorting, so the order of
//                             the points does not matter.
//                             The pack thins them (scene.json display.stride); the renderer makes up for it in opacity.
// Pixels nothing lands on stay black, so empty space in the capture shows as black: that is the point of the preview.

export const SOLID_BYTE = 64;           // opacity byte from which a point is drawn solid (0.25)
// Faint splats are a few times larger than solid ones. A faint point is drawn as a dot FAINT_DOT times as wide as a
// solid one and FAINT_WEIGHT times as dense: together the ink of a dot twice as wide, for less than half the pixels.
const FAINT_DOT = 1.5, FAINT_WEIGHT = (2 / FAINT_DOT) ** 2;

const cache = new WeakMap();
function floats(points) {
  let f = cache.get(points);
  if (!f) {
    const a = points.byteOffset % 4 === 0 ? points : points.slice();
    let solid = 0;
    for (let o = 15; o < a.length; o += 16) if (a[o] >= SOLID_BYTE) solid++;
    f = { raw: a, P: new Float32Array(a.buffer, a.byteOffset, a.byteLength >> 2), solid };
    cache.set(points, f);
  }
  return f;
}

/** Camera basis for a pose: forward, right and up unit vectors (Y up; looking straight up or down keeps X as right). */
export function cameraBasis(pose) {
  let fx = pose.t[0] - pose.p[0], fy = pose.t[1] - pose.p[1], fz = pose.t[2] - pose.p[2];
  const fl = Math.hypot(fx, fy, fz);
  if (fl < 1e-12) { fx = 0; fy = 0; fz = -1; } else { fx /= fl; fy /= fl; fz /= fl; }
  let rx = -fz, rz = fx;                                   // forward x up
  const rl = Math.hypot(rx, rz);
  if (rl < 1e-6) { rx = 1; rz = 0; } else { rx /= rl; rz /= rl; }
  return { f: [fx, fy, fz], r: [rx, 0, rz], u: [-rz * fy, rz * fx - rx * fz, rx * fy] };   // up = right x forward
}

/**
 * @param {object} scene   needs scene.points (16 bytes per point: float32 x, y, z, then r, g, b, opacity) and scene.scale;
 *                         scene.meta.display.stride, when present, is how many faint splats each faint point stands for
 * @param {{ p: number[], t: number[], fov: number }} pose   fov is horizontal, in degrees
 * @param {{ width?: number, height?: number, pointSize?: number, faint?: boolean }} [o]
 *        pointSize: side of a solid point in scene units; faint: false leaves the faint points out
 * @returns {{ rgba: Uint8ClampedArray, width: number, height: number, emptyFraction: number }}
 *          emptyFraction: the share of the image nothing was drawn on (a pixel half covered by faint points counts half)
 */
export function renderPoints(scene, pose, { width = 480, height = 300, pointSize = null, faint = true } = {}) {
  if (!scene.points) throw new Error('renderPoints needs scene.points (load the scene with its point cache)');
  const { raw, P, solid } = floats(scene.points), n = P.length >> 2, scale = scene.scale ?? scene.meta?.scale ?? 1;
  const { f, r, u } = cameraBasis(pose), [px, py, pz] = pose.p;
  const focal = (width / 2) / Math.tan((pose.fov ?? 60) * Math.PI / 360);          // pixels per unit at depth 1
  const cx = width / 2, cy = height / 2, near = 0.004 * scale, N = width * height;
  const size = pointSize ?? 2.6 * scale / Math.sqrt(Math.max(1, solid || n));      // the typical gap between solid points
  const maxDot = Math.max(3, Math.round(width / 32)), sizePx = size * focal, faintPx = sizePx * FAINT_DOT;
  const rgba = new Uint8ClampedArray(N * 4), depth = new Float32Array(N).fill(Infinity);
  const fx = f[0], fy = f[1], fz = f[2], rx = r[0], rz = r[2], ux = u[0], uy = u[1], uz = u[2];

  for (let i = 0; i < n; i++) {
    if (raw[i * 16 + 15] < SOLID_BYTE) continue;
    const dx = P[i * 4] - px, dy = P[i * 4 + 1] - py, dz = P[i * 4 + 2] - pz;
    const z = dx * fx + dy * fy + dz * fz;
    if (z < near) continue;
    const k = focal / z, sx = cx + (dx * rx + dz * rz) * k, sy = cy - (dx * ux + dy * uy + dz * uz) * k;
    let d = sizePx / z; d = d < 1 ? 1 : d > maxDot ? maxDot : Math.round(d);
    const x0 = Math.floor(sx - d / 2), y0 = Math.floor(sy - d / 2);
    if (x0 >= width || y0 >= height || x0 + d <= 0 || y0 + d <= 0) continue;
    const cr = raw[i * 16 + 12], cg = raw[i * 16 + 13], cb = raw[i * 16 + 14];
    for (let y = y0 < 0 ? 0 : y0, y1 = y0 + d > height ? height : y0 + d; y < y1; y++) {
      for (let x = x0 < 0 ? 0 : x0, x1 = x0 + d > width ? width : x0 + d, q = y * width + x; x < x1; x++, q++) {
        if (z < depth[q]) { depth[q] = z; rgba[q * 4] = cr; rgba[q * 4 + 1] = cg; rgba[q * 4 + 2] = cb; rgba[q * 4 + 3] = 255; }
      }
    }
  }

  // Light hole filling: an empty pixel mostly surrounded by drawn ones takes their average. Larger gaps stay black.
  const fill = [];
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const q = y * width + x;
    if (rgba[q * 4 + 3]) continue;
    let m = 0, sr = 0, sg = 0, sb = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const o = (q + dy * width + dx) * 4;
      if (rgba[o + 3]) { m++; sr += rgba[o]; sg += rgba[o + 1]; sb += rgba[o + 2]; }
    }
    if (m >= 5) fill.push(q, sr / m, sg / m, sb / m);
  }
  for (let j = 0; j < fill.length; j += 4) { const o = fill[j] * 4; rgba[o] = fill[j + 1]; rgba[o + 1] = fill[j + 2]; rgba[o + 2] = fill[j + 3]; rgba[o + 3] = 255; }

  // Faint points, in front of whatever solid surface the pixel shows.
  let through = null;
  if (faint && solid < n) {
    // points.bin keeps one faint splat in `stride`; the one drawn carries the opacity of the stride it stands for
    const stride = scene.meta?.display?.stride ?? 1, tauOf = Float32Array.from({ length: 256 }, (_, v) => -stride * FAINT_WEIGHT * Math.log(1 - Math.min(v, 254) / 255));
    const acc = new Float32Array(N * 4);                 // per pixel: optical depth times r, g, b, and the optical depth
    for (let i = 0; i < n; i++) {
      const ab = raw[i * 16 + 15];
      if (ab >= SOLID_BYTE || !ab) continue;
      const dx = P[i * 4] - px, dy = P[i * 4 + 1] - py, dz = P[i * 4 + 2] - pz;
      const z = dx * fx + dy * fy + dz * fz;
      if (z < near) continue;
      const k = focal / z, sx = cx + (dx * rx + dz * rz) * k, sy = cy - (dx * ux + dy * uy + dz * uz) * k;
      let d = faintPx / z, a = tauOf[ab];
      if (d < 1) { a *= d * d; d = 1; } else d = d > maxDot ? maxDot : Math.round(d);      // smaller than a pixel: it covers that share of one
      const x0 = Math.floor(sx - d / 2), y0 = Math.floor(sy - d / 2);
      if (x0 >= width || y0 >= height || x0 + d <= 0 || y0 + d <= 0) continue;
      const ar = a * raw[i * 16 + 12], ag = a * raw[i * 16 + 13], ab2 = a * raw[i * 16 + 14];
      for (let y = y0 < 0 ? 0 : y0, y1 = y0 + d > height ? height : y0 + d; y < y1; y++) {
        for (let x = x0 < 0 ? 0 : x0, x1 = x0 + d > width ? width : x0 + d, q = y * width + x; x < x1; x++, q++) {
          if (z < depth[q]) { const o = q * 4; acc[o] += ar; acc[o + 1] += ag; acc[o + 2] += ab2; acc[o + 3] += a; }
        }
      }
    }
    through = new Float32Array(N).fill(1);
    for (let q = 0; q < N; q++) {
      const w = acc[q * 4 + 3];
      if (!w) continue;
      const t = through[q] = Math.exp(-w), c = (1 - t) / w, o = q * 4;
      rgba[o] = rgba[o] * t + acc[o] * c; rgba[o + 1] = rgba[o + 1] * t + acc[o + 1] * c; rgba[o + 2] = rgba[o + 2] * t + acc[o + 2] * c;
    }
  }

  let empty = 0;
  for (let q = 0; q < N; q++) { if (!rgba[q * 4 + 3]) { empty += through ? through[q] : 1; rgba[q * 4 + 3] = 255; } }   // empty stays black, opaque
  return { rgba, width, height, emptyFraction: empty / N };
}
