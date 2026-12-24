// Labelled maps of a packed scene: top-down and two side views, drawn from points.bin with sharp and an SVG
// overlay (no browser). These are what a person or an agent reads coordinates from, so every grid line is
// labelled with its axis and value, and the grid spacing follows the scene's size.
import sharp from 'sharp';
import { FONT } from '../util/sheet.mjs';
import { tidy } from './build.mjs';

export const VIEWS = [   // h/v: world axes across and up the image; d: the axis looked along; sign: +1 keeps the largest d in front
  { name: 'top', h: 0, v: 2, vflip: false, d: 1, sign: 1, title: 'TOP, looking down. X right, Z down' },
  { name: 'side-xy', h: 0, v: 1, vflip: true, d: 2, sign: 1, title: 'SIDE from +Z, looking -Z. X right, Y up' },
  { name: 'side-zy', h: 2, v: 1, vflip: true, d: 0, sign: -1, title: 'SIDE from -X, looking +X. Z right, Y up' },
];
const AX = 'xyz', ML = 64, MR = 64, MT = 58, MB = 34;
const SOLID_BYTE = 64;      // as in src/preview/points.mjs: opacity 0.25 and up is drawn solid
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/** Labelled grid step: the smallest of 1, 2, 5 x 10^k that is at least minPx apart on screen. Heavy lines every `major`. */
export function gridStep(pxPerUnit, minPx = 44) {
  for (let e = -6; e <= 9; e++) for (const m of [1, 2, 5]) {
    const step = Number((m * 10 ** e).toPrecision(3));
    if (step * pxPerUnit >= minPx) return { step, major: Number((m === 5 ? step * 10 : step * 5).toPrecision(3)), decimals: Math.max(0, -e) };
  }
  return { step: 1e9, major: 1e10, decimals: 0 };
}

/** The solid voxels as a fake point list (same 16-byte layout as points.bin), coloured by height. */
export function solidPoints(scene) {
  const { occ, lo, vox, dims: [nx, ny, nz] } = scene, thr = scene.meta.occThreshold;
  let n = 0;
  for (let i = 0; i < occ.length; i++) if (occ[i] >= thr) n++;
  const out = new Uint8Array(n * 16), P = new Float32Array(out.buffer), [y0, y1] = scene.meta.bounds[1];
  let q = 0;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (!(occ[(k * ny + j) * nx + i] >= thr)) continue;
    P[q * 4] = lo[0] + (i + 0.5) * vox; P[q * 4 + 1] = lo[1] + (j + 0.5) * vox; P[q * 4 + 2] = lo[2] + (k + 0.5) * vox;
    const t = Math.max(0, Math.min(1, (P[q * 4 + 1] - y0) / ((y1 - y0) || 1))), o = q * 16 + 12;
    out[o] = Math.round(255 * Math.min(1, 2 * t)); out[o + 1] = Math.round(255 * (1 - Math.abs(2 * t - 1) * 0.6)); out[o + 2] = Math.round(255 * Math.min(1, 2 - 2 * t)); out[o + 3] = 255;
    q++;
  }
  return out;
}

function floatView(points) {
  const aligned = points.byteOffset % 4 === 0 ? points : points.slice();
  return { raw: aligned, P: new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 2) };
}

/**
 * Draw the three maps.
 * @param {object} scene   from loadScene / sceneFromBuffers (needs scene.points; meta.display.stride weights the faint points)
 * @param {{ slab?: { x?: number[], y?: number[], z?: number[] }, paths?: { name: string, pose: (u: number) => object }[],
 *           px?: number, solid?: boolean, views?: string[] }} [o]
 * @returns {Promise<{ view: string, png: Buffer, width: number, height: number, extent: object, grid: number }[]>}
 */
export async function drawMaps(scene, { slab = {}, paths = [], px = 1400, solid = false, views = null } = {}) {
  const { meta } = scene, { bounds, scale } = meta;
  const { raw, P } = floatView(solid ? solidPoints(scene) : scene.points), n = P.length >> 2;
  // Faint display-only points (opacity byte under SOLID_BYTE) are blended in front of the solid ones; each stands for `stride` splats.
  let nSolid = 0;
  for (let o = 15; o < raw.length; o += 16) if (raw[o] >= SOLID_BYTE) nSolid++;
  const stride = meta.display?.stride ?? 1, tauOf = Float32Array.from({ length: 256 }, (_, v) => -stride * Math.log(1 - Math.min(v, 254) / 255));
  const ranges = [slab.x ?? null, slab.y ?? null, slab.z ?? null];
  const lookLen = tidy(0.1 * scale);
  const sampled = paths.map(pa => ({ name: pa.name, poses: Array.from({ length: 241 }, (_, i) => pa.pose((i % 240) / 240)) }));

  // What each axis shows: the slab if given, else the robust bounds plus a little, grown to hold any path.
  const pad = 0.1 * scale, lim = bounds.map((b, k) => ranges[k] ? [...ranges[k]] : [b[0] - pad, b[1] + pad]);
  for (const s of sampled) for (const q of s.poses) for (let k = 0; k < 3; k++) {
    if (ranges[k]) continue;
    lim[k][0] = Math.min(lim[k][0], q.p[k] - pad); lim[k][1] = Math.max(lim[k][1], q.p[k] + pad);
  }
  const slabText = ranges.some(Boolean) ? '   slab ' + ranges.map((r, k) => r ? `${AX[k]} ${r[0]}:${r[1]}` : '').filter(Boolean).join(' ') : '';
  const out = [];

  for (const V of VIEWS) {
    if (views && !views.includes(V.name)) continue;
    const hl = lim[V.h], vl = lim[V.v];
    const res = Math.max(hl[1] - hl[0], (vl[1] - vl[0]) * 1.0) / px;
    const w = Math.max(1, Math.ceil((hl[1] - hl[0]) / res)), h = Math.max(1, Math.ceil((vl[1] - vl[0]) / res));
    const rgba = new Uint8Array(w * h * 4), depth = new Float32Array(w * h).fill(-Infinity);
    const under = new Uint8Array(w * h * 4), underDepth = new Float32Array(w * h).fill(-Infinity);
    const [xr, yr, zr] = ranges;
    // Square dots sized in world units from the scene's point density, so surfaces close up at any zoom. A second
    // layer of larger dots sits underneath: smooth surfaces are a few large splats, and without it a wing or a
    // deck is a scatter of dots. From above the large dot also wins when it is clearly in front, so the ground
    // does not show through such a surface; from the side it only fills gaps, which keeps foliage crisp.
    const dot = solid ? Math.ceil(scene.vox / res) + 1 : Math.max(2, Math.min(9, Math.round(2.6 * scale / Math.sqrt(Math.max(1, nSolid)) / res)));
    const big = solid ? 0 : dot * (V.name === 'top' ? 3 : 2), d0 = -(dot >> 1), b0 = -(big >> 1);
    let shown = 0;
    for (let i = 0; i < n; i++) {
      if (raw[i * 16 + 15] < SOLID_BYTE) continue;
      const x = P[i * 4], y = P[i * 4 + 1], z = P[i * 4 + 2];
      if ((xr && (x < xr[0] || x > xr[1])) || (yr && (y < yr[0] || y > yr[1])) || (zr && (z < zr[0] || z > zr[1]))) continue;
      shown++;
      const ch = V.h === 0 ? x : V.h === 1 ? y : z, cv = V.v === 0 ? x : V.v === 1 ? y : z, cd = (V.d === 0 ? x : V.d === 1 ? y : z) * V.sign;
      const px0 = Math.floor((ch - hl[0]) / res), py0 = V.vflip ? h - 1 - Math.floor((cv - vl[0]) / res) : Math.floor((cv - vl[0]) / res);
      if (px0 + big < 0 || py0 + big < 0 || px0 - big >= w || py0 - big >= h) continue;
      const r = raw[i * 16 + 12], g = raw[i * 16 + 13], b = raw[i * 16 + 14];
      for (let yy = Math.max(0, py0 + d0), y1 = Math.min(h, py0 + d0 + dot); yy < y1; yy++) for (let xx = Math.max(0, px0 + d0), x1 = Math.min(w, px0 + d0 + dot); xx < x1; xx++) {
        const k = yy * w + xx;
        if (cd > depth[k]) { depth[k] = cd; rgba[k * 4] = r; rgba[k * 4 + 1] = g; rgba[k * 4 + 2] = b; rgba[k * 4 + 3] = 255; }
      }
      for (let yy = Math.max(0, py0 + b0), y1 = Math.min(h, py0 + b0 + big); yy < y1; yy++) for (let xx = Math.max(0, px0 + b0), x1 = Math.min(w, px0 + b0 + big); xx < x1; xx++) {
        const k = yy * w + xx;
        if (cd > underDepth[k]) { underDepth[k] = cd; under[k * 4] = r; under[k * 4 + 1] = g; under[k * 4 + 2] = b; under[k * 4 + 3] = 255; }
      }
    }
    const front = V.name === 'top' ? 0.02 * scale : Infinity;
    if (big) for (let k = 0; k < w * h; k++) {
      if (under[k * 4 + 3] && (!rgba[k * 4 + 3] || underDepth[k] > depth[k] + front)) { depth[k] = underDepth[k]; rgba[k * 4] = under[k * 4]; rgba[k * 4 + 1] = under[k * 4 + 1]; rgba[k * 4 + 2] = under[k * 4 + 2]; rgba[k * 4 + 3] = 255; }
    }
    // Depth cue: what is nearer the viewer is brighter, so a deck reads apart from the ground under it.
    const db = bounds[V.d], dn = V.sign > 0 ? db[0] : -db[1], dspan = (db[1] - db[0]) || 1;
    for (let k = 0; k < w * h; k++) {
      if (!rgba[k * 4 + 3]) continue;
      const t = Math.max(0, Math.min(1, (depth[k] - dn) / dspan)), f = 0.62 + 0.38 * t;
      rgba[k * 4] *= f; rgba[k * 4 + 1] *= f; rgba[k * 4 + 2] *= f;
    }
    // Close pinholes: an empty pixel with filled pixels on two or more sides takes a neighbour's colour.
    const fill = [];
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const k = y * w + x; if (rgba[k * 4 + 3]) continue;
      let m = 0, from = -1;
      for (const q of [k - 1, k + 1, k - w, k + w]) if (rgba[q * 4 + 3]) { m++; from = q; }
      if (m >= 2) fill.push(k, from);
    }
    for (let q = 0; q < fill.length; q += 2) { const k = fill[q], f = fill[q + 1]; rgba[k * 4] = rgba[f * 4]; rgba[k * 4 + 1] = rgba[f * 4 + 1]; rgba[k * 4 + 2] = rgba[f * 4 + 2]; rgba[k * 4 + 3] = 255; }

    // Faint points: water, mist, thin foliage. Each adds its colour, weighted by its optical depth -ln(1 - opacity),
    // to the pixels it covers in front of the solid surface; the layer is their mean colour at the combined coverage
    // 1 - prod(1 - opacity).
    if (nSolid < n) {
      const acc = new Float32Array(w * h * 4), fd = dot * 2, f0 = -(fd >> 1);
      for (let i = 0; i < n; i++) {
        const ab = raw[i * 16 + 15];
        if (ab >= SOLID_BYTE || !ab) continue;
        const x = P[i * 4], y = P[i * 4 + 1], z = P[i * 4 + 2];
        if ((xr && (x < xr[0] || x > xr[1])) || (yr && (y < yr[0] || y > yr[1])) || (zr && (z < zr[0] || z > zr[1]))) continue;
        const ch = V.h === 0 ? x : V.h === 1 ? y : z, cv = V.v === 0 ? x : V.v === 1 ? y : z, cd = (V.d === 0 ? x : V.d === 1 ? y : z) * V.sign;
        const px0 = Math.floor((ch - hl[0]) / res), py0 = V.vflip ? h - 1 - Math.floor((cv - vl[0]) / res) : Math.floor((cv - vl[0]) / res);
        if (px0 + fd < 0 || py0 + fd < 0 || px0 - fd >= w || py0 - fd >= h) continue;
        shown++;
        const a = tauOf[ab], t = Math.max(0, Math.min(1, (cd - dn) / dspan)), af = a * (0.62 + 0.38 * t);
        const r = af * raw[i * 16 + 12], g = af * raw[i * 16 + 13], b = af * raw[i * 16 + 14];
        for (let yy = Math.max(0, py0 + f0), y1 = Math.min(h, py0 + f0 + fd); yy < y1; yy++) for (let xx = Math.max(0, px0 + f0), x1 = Math.min(w, px0 + f0 + fd); xx < x1; xx++) {
          const k = yy * w + xx;
          if (cd > depth[k]) { acc[k * 4] += r; acc[k * 4 + 1] += g; acc[k * 4 + 2] += b; acc[k * 4 + 3] += a; }
        }
      }
      for (let k = 0; k < w * h; k++) {
        const wsum = acc[k * 4 + 3];
        if (!wsum) continue;
        const t = Math.exp(-wsum), o = k * 4;
        if (rgba[o + 3]) { const c = (1 - t) / wsum; rgba[o] = rgba[o] * t + acc[o] * c; rgba[o + 1] = rgba[o + 1] * t + acc[o + 1] * c; rgba[o + 2] = rgba[o + 2] * t + acc[o + 2] * c; }
        else { rgba[o] = acc[o] / wsum; rgba[o + 1] = acc[o + 1] / wsum; rgba[o + 2] = acc[o + 2] / wsum; rgba[o + 3] = Math.round(255 * (1 - t)); }   // over the map background
      }
    }

    // ---- overlay ----
    const W = w + ML + MR, H = h + MT + MB + 18 * sampled.length;
    const X = v => ML + (v - hl[0]) / res, Y = v => MT + (V.vflip ? (vl[1] - v) : (v - vl[0])) / res;
    const proj = p => [X(p[V.h]), Y(p[V.v])];
    const g = gridStep(1 / res), fmt = v => String(Number(v.toFixed(g.decimals)) || 0);
    const isMajor = v => Math.abs(v / g.major - Math.round(v / g.major)) < 1e-6;
    const svg = [];
    svg.push(`<text x="8" y="21" font-size="14" fill="#fff">${esc(`${meta.name}  ${V.title}${solid ? '   SOLID VOXELS, coloured by height' : ''}${slabText}   grid ${g.step}, heavy every ${g.major}, red = 0`)}</text>`);
    const line = (x1, y1, x2, y2, v) => {
      const zero = Math.abs(v) < 1e-9, major = isMajor(v);
      svg.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${zero ? 'rgba(255,70,70,.9)' : major ? 'rgba(255,255,255,.5)' : 'rgba(255,255,255,.2)'}" stroke-width="${zero || major ? 1.5 : 1}"/>`);
    };
    for (let q = Math.ceil(hl[0] / g.step - 1e-9); q * g.step <= hl[1] + 1e-9; q++) {
      const v = q * g.step, x = X(v), label = AX[V.h] + fmt(v);
      line(x, MT, x, MT + h, v);
      svg.push(`<text x="${x.toFixed(1)}" y="${MT - 7}" text-anchor="middle">${label}</text><text x="${x.toFixed(1)}" y="${MT + h + 17}" text-anchor="middle">${label}</text>`);
    }
    for (let q = Math.ceil(vl[0] / g.step - 1e-9); q * g.step <= vl[1] + 1e-9; q++) {
      const v = q * g.step, y = Y(v), label = AX[V.v] + fmt(v);
      line(ML, y, ML + w, y, v);
      svg.push(`<text x="${ML - 6}" y="${(y + 4.5).toFixed(1)}" text-anchor="end">${label}</text><text x="${ML + w + 6}" y="${(y + 4.5).toFixed(1)}">${label}</text>`);
    }
    svg.push(`<rect x="${ML}" y="${MT}" width="${w}" height="${h}" fill="none" stroke="rgba(255,255,255,.35)"/>`);
    for (const lm of meta.landmarks ?? []) {
      if (!Array.isArray(lm.p)) continue;
      const [x, y] = proj(lm.p);
      if (x < ML || y < MT || x > ML + w || y > MT + h) continue;
      svg.push(`<path d="M${x.toFixed(1)} ${(y - 6).toFixed(1)}l6 6l-6 6l-6-6z" fill="#ffd23f" stroke="#000"/><text x="${(x + 9).toFixed(1)}" y="${(y + 4).toFixed(1)}" fill="#ffd23f" stroke="#000" stroke-width="3" paint-order="stroke">${esc(lm.name)}</text>`);
    }
    const hue = (i, m) => `hsl(${Math.round(300 * i / m)},100%,60%)`;
    sampled.forEach((s, j) => {
      const pts = s.poses.map(q => proj(q.p));
      for (let i = 1; i < pts.length; i++) svg.push(`<line x1="${pts[i - 1][0].toFixed(1)}" y1="${pts[i - 1][1].toFixed(1)}" x2="${pts[i][0].toFixed(1)}" y2="${pts[i][1].toFixed(1)}" stroke="${hue(i, pts.length)}" stroke-width="2.5" stroke-linecap="round"/>`);
      for (let m = 0; m < 16; m++) {
        const q = s.poses[m * 15], a = pts[m * 15], dv = q.t.map((t, k) => t - q.p[k]), dl = Math.hypot(...dv) || 1;
        const b = proj(q.p.map((p, k) => p + dv[k] / dl * lookLen));
        svg.push(`<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}" stroke="#fff" stroke-width="1.5"/>`);
        svg.push(`<circle cx="${a[0].toFixed(1)}" cy="${a[1].toFixed(1)}" r="${m === 0 ? 7 : 4}" fill="${hue(m * 15, 240)}" stroke="#000" stroke-width="1"/>`);
        svg.push(`<text x="${(a[0] + 7).toFixed(1)}" y="${(a[1] - 7).toFixed(1)}" fill="#fff" stroke="#000" stroke-width="3" paint-order="stroke">${(m / 16).toFixed(2).slice(1)}</text>`);
      }
      svg.push(`<text x="8" y="${H - 8 - 18 * (sampled.length - 1 - j)}" fill="#fff">${esc(`path ${s.name}: dots are labelled with u (0 is the large dot); white ticks show the look direction, ${lookLen} long`)}</text>`);
    });
    const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="${FONT}" font-size="13" fill="#ddd">${svg.join('')}</svg>`);
    const png = await sharp({ create: { width: W, height: H, channels: 3, background: '#111' } })
      .composite([{ input: Buffer.from(rgba.buffer), raw: { width: w, height: h, channels: 4 }, left: ML, top: MT }, { input: overlay, left: 0, top: 0 }])
      .png({ compressionLevel: 8 }).toBuffer();
    out.push({ view: V.name, png, width: W, height: H, extent: { [AX[V.h]]: hl, [AX[V.v]]: vl }, grid: g.step, points: shown });
  }
  return out;
}
