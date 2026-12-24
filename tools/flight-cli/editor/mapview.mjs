// The top map: the scene from above (X right, Z down, as maps/top.png), cut at a ceiling height, with the path
// drawn on it. Two canvases: the points (rasterised here, a depth buffer keeping the highest point under the
// ceiling per pixel) and an overlay for the grid, the tint, the path and its handles.
import { clamp, freehandToTrack, nearestOnPolyline, niceStep, round } from './geom.mjs';
import { clone, hasTrack, heightFn, orbitFlight } from './flightdoc.mjs';

export const STATUS_COLOR = ['#3ddc97', '#ffb020', '#ff5252'], NEUTRAL = '#8fc7ff';
const SOLID_BYTE = 64;        // opacity byte from which a point is solid (as src/preview/points.mjs); fainter ones are see-through

/** Per-point arrays the map draws from, computed once per scene. */
export function prepareMapPoints(scene, groundFilled) {
  const raw = scene.points, n = raw.byteLength >> 4, P = new Float32Array(raw.buffer, raw.byteOffset, n * 4);
  const g = scene.meta.ground, [gx, gz] = g.dims, [y0, y1] = scene.meta.bounds[1], span = (y1 - y0) || 1;
  const COL = new Uint32Array(n), YREL = new Float32Array(n);
  let solid = 0, firstFaint = n;
  for (let i = 0; i < n; i++) {
    const y = P[i * 4 + 1], o = i * 16 + 12;
    // Higher is brighter, so a deck reads apart from the ground under it (the same cue as the packed maps).
    const t = (y - y0) / span, f = 0.6 + 0.4 * (t < 0 ? 0 : t > 1 ? 1 : t);
    COL[i] = 0xff000000 | ((raw[o + 2] * f) << 16) | ((raw[o + 1] * f) << 8) | (raw[o] * f);
    const ix = Math.min(gx - 1, Math.max(0, Math.floor((P[i * 4] - g.lo[0]) / g.cell))), iz = Math.min(gz - 1, Math.max(0, Math.floor((P[i * 4 + 2] - g.lo[1]) / g.cell)));
    YREL[i] = y - groundFilled[iz * gx + ix];
    if (raw[o + 3] >= SOLID_BYTE) solid++; else if (i < firstFaint) firstFaint = i;
  }
  return { raw, P, COL, YREL, n, solid, firstFaint, spacing: 2.6 * scene.scale / Math.sqrt(Math.max(1, solid)), stride: scene.meta.display?.stride ?? 1 };
}

export function createMapView(app, els) {
  const { scene, meta } = app, X = app.pack.map, g = meta.ground;
  const { base, over, wrap } = els, bctx = base.getContext('2d'), ctx = over.getContext('2d');
  const view = { cx: 0, cz: 0, ppu: 40 }, cut = { auto: true, mode: 'ground', value: 1 }, show = { tint: true };
  let W = 0, H = 0, dpr = 1, RW = 0, RH = 0, rs = 1, img = null, px32 = null, depth = null, facc = null, ftr = null;
  let rasterView = null, rasterMs = 0, rasterAt = 0, rasterTimer = 0, rasterWanted = false, drawWanted = false, fitted = false;
  let drag = null, hover = null, mouse = null, spaceDown = false, gesture0 = 0;

  const sx = x => (x - view.cx) * view.ppu + W / 2, sy = z => (z - view.cz) * view.ppu + H / 2;
  const wx = px => (px - W / 2) / view.ppu + view.cx, wz = py => (py - H / 2) / view.ppu + view.cz;
  const [bx, by, bz] = meta.bounds;

  // ---------------------------------------------------------------- the points

  function raster() {
    rasterWanted = false;
    if (!RW || !RH) return;
    const t0 = performance.now(), k = view.ppu * rs, x0 = view.cx - RW / 2 / k, z0 = view.cz - RH / 2 / k;
    const { P, raw, COL, YREL, n } = X, rel = cut.mode === 'ground', lim = cut.value;
    px32.fill(0); depth.fill(-Infinity);
    const dot = clamp(Math.round(X.spacing * k), 1, 18), off = dot >> 1;
    for (let i = 0; i < n; i++) {
      const y = P[i * 4 + 1];
      if ((rel ? YREL[i] : y) > lim || raw[i * 16 + 15] < SOLID_BYTE) continue;
      const fx = (P[i * 4] - x0) * k, fz = (P[i * 4 + 2] - z0) * k;
      if (fx < -off || fz < -off || fx >= RW + off || fz >= RH + off) continue;
      const px = Math.floor(fx) - off, py = Math.floor(fz) - off;
      if (dot === 1) { const q = py * RW + px; if (y > depth[q]) { depth[q] = y; px32[q] = COL[i]; } continue; }
      const xa = px < 0 ? 0 : px, xb = px + dot > RW ? RW : px + dot, yb = py + dot > RH ? RH : py + dot, c = COL[i];
      for (let yy = py < 0 ? 0 : py; yy < yb; yy++) for (let q = yy * RW + xa, e = yy * RW + xb; q < e; q++) if (y > depth[q]) { depth[q] = y; px32[q] = c; }
    }
    if (X.firstFaint < n) rasterFaint(k, x0, z0, dot);
    bctx.putImageData(img, 0, 0);
    rasterView = { ...view };
    base.style.transform = '';
    rasterAt = performance.now(); rasterMs = rasterAt - t0;
  }

  // Faint points (water, mist, thin leaves): each adds its colour, weighted by its opacity, where it lies above the
  // solid surface under the ceiling. Order does not matter, so no sorting.
  function rasterFaint(k, x0, z0, dot) {
    const { P, raw, COL, YREL, n } = X, rel = cut.mode === 'ground', lim = cut.value, N = RW * RH;
    if (!facc || facc.length !== N * 4) { facc = new Float32Array(N * 4); ftr = new Float32Array(N); }
    facc.fill(0); ftr.fill(1);
    const alphaOf = Float32Array.from({ length: 256 }, (_, v) => 1 - (1 - v / 255) ** X.stride);
    const fd = clamp(dot * 2, 2, 28), off = fd >> 1;
    let any = false;
    for (let i = X.firstFaint; i < n; i++) {
      const ab = raw[i * 16 + 15], y = P[i * 4 + 1];
      if (ab >= SOLID_BYTE || !ab || (rel ? YREL[i] : y) > lim) continue;
      const fx = (P[i * 4] - x0) * k, fz = (P[i * 4 + 2] - z0) * k;
      if (fx < -off || fz < -off || fx >= RW + off || fz >= RH + off) continue;
      const px = Math.floor(fx) - off, py = Math.floor(fz) - off, a = alphaOf[ab], c = COL[i], r = (c & 255) * a, gg = ((c >> 8) & 255) * a, b = ((c >> 16) & 255) * a;
      const xa = px < 0 ? 0 : px, xb = px + fd > RW ? RW : px + fd, yb = py + fd > RH ? RH : py + fd;
      for (let yy = py < 0 ? 0 : py; yy < yb; yy++) for (let q = yy * RW + xa, e = yy * RW + xb; q < e; q++) {
        if (y < depth[q]) continue;
        const o = q * 4;
        facc[o] += r; facc[o + 1] += gg; facc[o + 2] += b; facc[o + 3] += a; ftr[q] *= 1 - a;
      }
      any = true;
    }
    if (!any) return;
    for (let q = 0; q < N; q++) {
      const w = facc[q * 4 + 3];
      if (!w) continue;
      const cov = 1 - ftr[q], keep = 1 - cov, s = px32[q], f = cov / w;
      px32[q] = 0xff000000 | (((((s >> 16) & 255) * keep + facc[q * 4 + 2] * f) & 255) << 16) | ((((s >> 8) & 255) * keep + facc[q * 4 + 1] * f) & 255) << 8 | (((s & 255) * keep + facc[q * 4] * f) & 255);
    }
  }

  /** Redraw the points for the current view. Until then the last picture is moved and scaled in place. */
  function wantRaster() {
    if (rasterView && (rasterView.cx !== view.cx || rasterView.cz !== view.cz || rasterView.ppu !== view.ppu)) {
      const k = view.ppu / rasterView.ppu;
      base.style.transform = `translate(${W / 2 - k * W / 2 + (rasterView.cx - view.cx) * view.ppu}px, ${H / 2 - k * H / 2 + (rasterView.cz - view.cz) * view.ppu}px) scale(${k})`;
    }
    if (rasterMs < 26) {                                    // quick enough to redraw on every frame
      if (!rasterWanted) { rasterWanted = true; requestAnimationFrame(raster); }
      return;
    }
    // A slow scene redraws when the hand rests, and at least a couple of times a second while it keeps moving.
    clearTimeout(rasterTimer);
    rasterWanted = true;
    rasterTimer = setTimeout(() => requestAnimationFrame(raster), performance.now() - rasterAt > 450 ? 0 : 90);
  }
  const wantDraw = () => { if (!drawWanted) { drawWanted = true; requestAnimationFrame(draw); } };

  function resize() {
    const r = wrap.getBoundingClientRect(), w = Math.max(50, Math.floor(r.width)), h = Math.max(50, Math.floor(r.height));
    if (w === W && h === H && dpr === (window.devicePixelRatio || 1)) return;
    W = w; H = h; dpr = window.devicePixelRatio || 1; rs = Math.min(dpr, 2);
    RW = Math.round(W * rs); RH = Math.round(H * rs);
    base.width = RW; base.height = RH; over.width = Math.round(W * dpr); over.height = Math.round(H * dpr);
    for (const c of [base, over]) { c.style.width = `${W}px`; c.style.height = `${H}px`; }
    img = bctx.createImageData(RW, RH); px32 = new Uint32Array(img.data.buffer); depth = new Float32Array(RW * RH);
    rasterView = null;
    if (!fitted) { fit(); fitted = true; }
    raster(); draw();
  }

  /** Show the whole scene and the whole path. */
  function fit() {
    let x0 = bx[0], x1 = bx[1], z0 = bz[0], z1 = bz[1];
    const grow = (x, z) => { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); };
    if (app.d) for (const q of app.d.uPts) grow(q.p[0], q.p[2]);
    if (app.doc?.look?.mode === 'subject' && Array.isArray(app.doc.look.target)) grow(app.doc.look.target[0], app.doc.look.target[2]);
    const pad = 1.14;
    view.ppu = Math.min(W / ((x1 - x0) * pad), H / ((z1 - z0) * pad));
    view.cx = (x0 + x1) / 2; view.cz = (z0 + z1) / 2;
  }
  function zoomAt(px, py, factor) {
    const x = wx(px), z = wz(py), lo = 6 / scene.scale, hi = 6000 / scene.scale;
    view.ppu = clamp(view.ppu * factor, lo, hi);
    view.cx = x - (px - W / 2) / view.ppu; view.cz = z - (py - H / 2) / view.ppu;
    wantRaster(); wantDraw();
  }

  // ---------------------------------------------------------------- ceiling cut

  const margin = Math.max(3 * scene.vox, 0.04 * scene.scale);
  const cutRange = () => (cut.mode === 'ground' ? [0, (by[1] - by[0]) * 1.15] : [by[0], by[1] + 0.1 * (by[1] - by[0])]);
  function autoCut() {
    const h = app.doc?.height;
    if (!h) return;
    let top;
    if (h.mode === 'aboveGround') { top = -Infinity; const f = heightFn(app.doc); for (let i = 0; i < 64; i++) top = Math.max(top, f(i / 64)); }
    else if (app.d) { top = -Infinity; for (const q of app.d.sPts) top = Math.max(top, q.p[1]); }
    else top = h.value ?? h.profile?.[0]?.[1] ?? 0;
    return { mode: h.mode === 'aboveGround' ? 'ground' : 'absolute', value: top + margin };
  }
  function syncCut(forceRaster = false) {
    const mode = app.doc?.height?.mode === 'absolute' ? 'absolute' : 'ground';
    if (mode !== cut.mode) { cut.mode = mode; cut.auto = true; }
    let changed = forceRaster;
    if (cut.auto) { const a = autoCut(); if (a && (a.value !== cut.value || a.mode !== cut.mode)) { cut.value = a.value; cut.mode = a.mode; changed = true; } }
    const [lo, hi] = cutRange(), all = cut.value >= hi;
    els.cutSlider.value = String(Math.round(1000 * clamp((cut.value - lo) / (hi - lo), 0, 1)));
    els.cutAuto.checked = cut.auto;
    els.cutLabel.textContent = all ? 'showing everything' : cut.mode === 'ground' ? `hiding what is more than ${cut.value.toFixed(2)} above the ground` : `hiding what is above height ${cut.value.toFixed(2)}`;
    if (changed) wantRaster();
  }
  els.cutSlider.addEventListener('input', () => {
    const [lo, hi] = cutRange(), t = Number(els.cutSlider.value) / 1000;
    cut.auto = false; cut.value = t >= 1 ? Infinity : lo + t * (hi - lo);
    syncCut(true);
  });
  els.cutAuto.addEventListener('change', () => { cut.auto = els.cutAuto.checked; syncCut(true); });
  els.tintToggle.addEventListener('change', () => { show.tint = els.tintToggle.checked; wantDraw(); });

  // ---------------------------------------------------------------- tint layers (one pixel per ground cell)

  const cell = (rgba, test) => {
    const c = document.createElement('canvas'); c.width = g.dims[0]; c.height = g.dims[1];
    const x = c.getContext('2d'), im = x.createImageData(c.width, c.height), d = new Uint32Array(im.data.buffer);
    for (let i = 0; i < d.length; i++) if (test(i)) d[i] = rgba;
    x.putImageData(im, 0, 0);
    return c;
  };
  const noGround = cell(0x2aa08c78, i => Number.isNaN(scene.ground[i]));       // ABGR: a cool grey, mostly see-through
  let blockedCv = null;                                     // a dark red: blocked places recede, free ones keep their colours
  app.on('tint', () => { blockedCv = app.tint ? cell(0x9a14105a, i => app.tint.mask[i] === 1) : null; wantDraw(); });

  // ---------------------------------------------------------------- overlay

  function draw() {
    drawWanted = false;
    if (!W) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.imageSmoothingEnabled = false;
    if (show.tint) {
      const x = sx(g.lo[0]), y = sy(g.lo[1]), w = g.dims[0] * g.cell * view.ppu, h = g.dims[1] * g.cell * view.ppu;
      ctx.drawImage(noGround, x, y, w, h);
      if (blockedCv) ctx.drawImage(blockedCv, x, y, w, h);
    }
    drawGrid();
    if (app.d) { drawPath(); drawLook(); drawHandles(); drawCamera(); }
    else if (app.doc?.look?.mode === 'subject') drawLook();
    drawGesture();
    drawScale();
    updateHint();
  }

  function drawGrid() {
    const { step, decimals } = niceStep(view.ppu, 72), x0 = wx(0), x1 = wx(W), z0 = wz(0), z1 = wz(H);
    ctx.lineWidth = 1; ctx.font = '10px ui-monospace, Menlo, monospace'; ctx.textBaseline = 'middle';
    const line = (v, vertical) => {
      const zero = Math.abs(v) < step / 2, p = Math.round(vertical ? sx(v) : sy(v)) + 0.5;
      ctx.strokeStyle = zero ? 'rgba(255,110,110,0.45)' : 'rgba(255,255,255,0.09)';
      ctx.beginPath(); if (vertical) { ctx.moveTo(p, 0); ctx.lineTo(p, H); } else { ctx.moveTo(0, p); ctx.lineTo(W, p); } ctx.stroke();
      const text = `${vertical ? 'x' : 'z'} ${(zero ? 0 : v).toFixed(decimals)}`, tw = ctx.measureText(text).width + 6;
      const tx = vertical ? p + 3 : 3, ty = vertical ? 9 : p - 8;
      if (vertical ? tx + tw > W : ty < 22) return;
      ctx.fillStyle = 'rgba(12,14,18,0.72)'; ctx.fillRect(tx - 2, ty - 6, tw, 12);
      ctx.fillStyle = zero ? 'rgba(255,150,150,0.95)' : 'rgba(215,222,235,0.8)'; ctx.fillText(text, tx + 1, ty);
    };
    for (let v = Math.ceil(x0 / step) * step; v <= x1; v += step) line(Number(v.toPrecision(12)), true);
    for (let v = Math.ceil(z0 / step) * step; v <= z1; v += step) line(Number(v.toPrecision(12)), false);
    // the edge of what the scene pack knows about
    ctx.strokeStyle = 'rgba(255,255,255,0.22)'; ctx.setLineDash([5, 5]);
    ctx.strokeRect(Math.round(sx(scene.lo[0])) + 0.5, Math.round(sy(scene.lo[2])) + 0.5, (scene.hi[0] - scene.lo[0]) * view.ppu, (scene.hi[2] - scene.lo[2]) * view.ppu);
    ctx.setLineDash([]);
    const ex = sx(scene.lo[0]) + 5, ey = sy(scene.lo[2]) + 10;
    if (ex > -200 && ex < W && ey > 0 && ey < H - 20) { ctx.fillStyle = 'rgba(215,222,235,0.5)'; ctx.fillText('edge of the mapped area', ex, ey); }
  }

  function drawScale() {
    const { step } = niceStep(view.ppu, 80), len = step * view.ppu, x = 14, y = H - 26;
    ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.lineWidth = 4; ctx.beginPath(); ctx.moveTo(x, y - 5); ctx.lineTo(x, y); ctx.lineTo(x + len, y); ctx.lineTo(x + len, y - 5); ctx.stroke();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
    const text = `${step} scene unit${step === 1 ? '' : 's'}`;
    ctx.font = '11px -apple-system, system-ui, sans-serif'; ctx.textBaseline = 'alphabetic';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,0.75)'; ctx.strokeText(text, x + 4, y - 6);
    ctx.fillStyle = '#fff'; ctx.fillText(text, x + 4, y - 6);
  }

  function drawPath() {
    const pts = app.d.uPts, M = pts.length, X2 = new Float32Array(M + 1), Y2 = new Float32Array(M + 1);
    for (let i = 0; i <= M; i++) { const q = pts[i % M].p; X2[i] = sx(q[0]); Y2[i] = sy(q[2]); }
    const stroke = (i0, i1) => { ctx.beginPath(); ctx.moveTo(X2[i0], Y2[i0]); for (let i = i0 + 1; i <= i1; i++) ctx.lineTo(X2[i], Y2[i]); ctx.stroke(); };
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    if (app.issue && app.issue.uFrom !== undefined) {         // the chosen problem, as a glow under the line
      ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.lineWidth = 13;
      const a = Math.floor(app.issue.uFrom * M), n = app.issue.uFrom === 0 && app.issue.uTo === 1 ? M : (Math.ceil(app.issue.uTo * M) - a + M) % M;
      ctx.beginPath(); ctx.moveTo(X2[a % M], Y2[a % M]); for (let k = 1; k <= n; k++) ctx.lineTo(X2[(a + k) % M], Y2[(a + k) % M]); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(0,0,0,0.78)'; ctx.lineWidth = 6.5; stroke(0, M);
    const st = app.statusU, known = !!app.report;
    ctx.lineWidth = 3;
    for (let i = 0; i < M;) {
      let j = i; while (j < M && st[j] === st[i]) j++;
      ctx.strokeStyle = known ? STATUS_COLOR[st[i]] : NEUTRAL; stroke(i, j);
      i = j;
    }
    // direction of travel
    let total = 0; const seg = new Float32Array(M);
    for (let i = 0; i < M; i++) { seg[i] = Math.hypot(X2[i + 1] - X2[i], Y2[i + 1] - Y2[i]); total += seg[i]; }
    const count = clamp(Math.round(total / 120), 3, 60), gap = total / count;
    let next = gap / 2, acc = 0;
    for (let i = 0; i < M; i++) {
      while (acc + seg[i] >= next && seg[i] > 0) {
        const t = (next - acc) / seg[i], x = X2[i] + (X2[i + 1] - X2[i]) * t, y = Y2[i] + (Y2[i + 1] - Y2[i]) * t, a = Math.atan2(Y2[i + 1] - Y2[i], X2[i + 1] - X2[i]);
        ctx.save(); ctx.translate(x, y); ctx.rotate(a);
        ctx.beginPath(); ctx.moveTo(7, 0); ctx.lineTo(-5, -6); ctx.lineTo(-2, 0); ctx.lineTo(-5, 6); ctx.closePath();
        ctx.fillStyle = '#fff'; ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.lineWidth = 1.5; ctx.stroke(); ctx.fill();
        ctx.restore();
        next += gap;
      }
      acc += seg[i];
    }
    // where the loop starts
    ctx.font = '10px -apple-system, system-ui, sans-serif'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.strokeText('start', X2[0] + 9, Y2[0] - 9);
    ctx.fillStyle = '#fff'; ctx.fillText('start', X2[0] + 9, Y2[0] - 9);
  }

  const pose = () => app.compiled.pose(app.u);
  function drawLook() {
    const look = app.doc.look ?? { mode: 'ahead' };
    ctx.lineWidth = 1.5;
    if (app.d) {
      const q = pose();
      ctx.strokeStyle = 'rgba(255,216,77,0.75)'; ctx.setLineDash([6, 5]);
      ctx.beginPath(); ctx.moveTo(sx(q.p[0]), sy(q.p[2])); ctx.lineTo(sx(q.t[0]), sy(q.t[2])); ctx.stroke(); ctx.setLineDash([]);
      if (look.mode !== 'subject') { ctx.fillStyle = '#ffd84d'; ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.beginPath(); ctx.arc(sx(q.t[0]), sy(q.t[2]), 3.5, 0, 7); ctx.fill(); ctx.stroke(); }
    }
    if (look.mode === 'keys') for (const k of look.keys ?? []) {
      const x = sx(k.target[0]), y = sy(k.target[2]);
      ctx.fillStyle = 'rgba(255,216,77,0.85)'; ctx.strokeStyle = 'rgba(0,0,0,0.8)';
      ctx.beginPath(); ctx.moveTo(x, y - 5); ctx.lineTo(x + 5, y); ctx.lineTo(x, y + 5); ctx.lineTo(x - 5, y); ctx.closePath(); ctx.fill(); ctx.stroke();
    }
    if (look.mode === 'subject' && Array.isArray(look.target)) {
      const x = sx(look.target[0]), y = sy(look.target[2]), hot = hover?.kind === 'target' || drag?.kind === 'target';
      ctx.strokeStyle = 'rgba(0,0,0,0.85)'; ctx.lineWidth = 5;
      const mark = () => { ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.moveTo(x - 13, y); ctx.lineTo(x - 3, y); ctx.moveTo(x + 3, y); ctx.lineTo(x + 13, y); ctx.moveTo(x, y - 13); ctx.lineTo(x, y - 3); ctx.moveTo(x, y + 3); ctx.lineTo(x, y + 13); ctx.stroke(); };
      mark(); ctx.strokeStyle = hot ? '#fff3b0' : '#ffd84d'; ctx.lineWidth = 2; mark();
      label('look target', x + 14, y - 12, '#ffd84d');
    }
  }
  function label(text, x, y, color = '#fff') {
    ctx.font = '11px -apple-system, system-ui, sans-serif'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.strokeText(text, x, y);
    ctx.fillStyle = color; ctx.fillText(text, x, y);
  }

  function knob(x, y, { selected = false, hot = false, r = 5 } = {}) {
    ctx.beginPath(); ctx.arc(x, y, selected ? r + 1.5 : hot ? r + 1 : r, 0, 7);
    ctx.fillStyle = selected ? '#6cb6ff' : '#fff'; ctx.strokeStyle = 'rgba(0,0,0,0.9)'; ctx.lineWidth = 2; ctx.fill(); ctx.stroke();
    if (selected) { ctx.beginPath(); ctx.arc(x, y, r + 5, 0, 7); ctx.strokeStyle = 'rgba(108,182,255,0.9)'; ctx.lineWidth = 1.5; ctx.stroke(); }
  }
  function drawHandles() {
    const tr = app.doc.track;
    if (tr.circle) {
      const c = tr.circle, cx = sx(c.center[0]), cy = sy(c.center[1]), q = app.d.sPts[0].p, rx = sx(q[0]), ry = sy(q[2]);
      ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1; ctx.setLineDash([3, 4]); ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(rx, ry); ctx.stroke(); ctx.setLineDash([]);
      knob(cx, cy, { hot: hover?.kind === 'center' || drag?.kind === 'center', r: 5 });
      ctx.strokeStyle = 'rgba(0,0,0,0.9)'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(cx - 3, cy); ctx.lineTo(cx + 3, cy); ctx.moveTo(cx, cy - 3); ctx.lineTo(cx, cy + 3); ctx.stroke();
      knob(rx, ry, { hot: hover?.kind === 'rim' || drag?.kind === 'rim', r: 5.5 });
    } else {
      tr.points.forEach((p, i) => knob(sx(p[0]), sy(p[1]), { selected: app.sel?.kind === 'point' && app.sel.index === i, hot: hover?.kind === 'point' && hover.index === i }));
    }
  }

  function drawCamera() {
    const q = pose(), x = sx(q.p[0]), y = sy(q.p[2]), a = Math.atan2(q.t[2] - q.p[2], q.t[0] - q.p[0]), half = (q.fov ?? 60) * Math.PI / 360;
    const R = clamp(0.16 * scene.scale * view.ppu, 46, 150), grad = ctx.createRadialGradient(x, y, 4, x, y, R);
    grad.addColorStop(0, 'rgba(255,255,255,0.42)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, R, a - half, a + half); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.7)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x + Math.cos(a - half) * R, y + Math.sin(a - half) * R); ctx.lineTo(x, y); ctx.lineTo(x + Math.cos(a + half) * R, y + Math.sin(a + half) * R); ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, hover?.kind === 'camera' || drag?.kind === 'scrub' ? 8 : 6.5, 0, 7);
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#1f6feb'; ctx.lineWidth = 3; ctx.fill(); ctx.stroke();
  }

  function drawGesture() {
    if (drag?.kind === 'draw' && drag.pts.length > 1) {
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      const path = () => { ctx.beginPath(); drag.pts.forEach((p, i) => (i ? ctx.lineTo(sx(p[0]), sy(p[1])) : ctx.moveTo(sx(p[0]), sy(p[1])))); };
      ctx.strokeStyle = 'rgba(0,0,0,0.75)'; ctx.lineWidth = 6; path(); ctx.stroke();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.5; path(); ctx.stroke();
      const a = drag.pts[drag.pts.length - 1], b = drag.pts[0];
      ctx.setLineDash([4, 6]); ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(sx(a[0]), sy(a[1])); ctx.lineTo(sx(b[0]), sy(b[1])); ctx.stroke(); ctx.setLineDash([]);
    }
    if (drag?.kind === 'orbit') {
      const cx = sx(drag.c[0]), cy = sy(drag.c[1]), ex = sx(drag.e[0]), ey = sy(drag.e[1]), r = Math.hypot(ex - cx, ey - cy);
      ctx.strokeStyle = 'rgba(0,0,0,0.75)'; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.stroke();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.stroke();
      ctx.lineWidth = 1.5; ctx.setLineDash([4, 5]); ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(ex, ey); ctx.stroke(); ctx.setLineDash([]);
      knob(cx, cy); knob(ex, ey);
      label(`distance ${(r / view.ppu).toFixed(2)}`, ex + 12, ey - 12);
    }
  }

  // ---------------------------------------------------------------- hints

  function updateHint() {
    const t = app.tool, tr = app.doc?.track;
    let text;
    if (app.blocked) text = 'This file cannot be edited here until its problems are fixed.';
    else if (t === 'draw') text = 'Press and drag a loop where the camera should fly. Release to finish. Esc cancels.';
    else if (t === 'orbit') text = 'Press on the subject, drag out to the distance you want, then release. Esc cancels.';
    else if (t === 'target') text = 'Click the place the camera should look at. Esc cancels.';
    else if (!hasTrack(app.doc)) text = 'Choose Draw loop and drag a loop on the map, or Orbit to circle a subject. Drag to pan, scroll to zoom.';
    else if (tr.circle) text = 'Drag the centre to move the orbit, or the point on the circle to resize it. Drag the white camera to scrub. Drag the map to pan, scroll to zoom.';
    else text = 'Drag a point to move it. Click the line to add a point. Double-click a point, or select it and press Delete, to remove it. Drag the white camera to scrub.';
    if (els.hint.textContent !== text) els.hint.textContent = text;
    els.empty.hidden = hasTrack(app.doc) || t !== 'edit' || !!app.blocked;
    const p = mouse && !drag ? `x ${wx(mouse.x).toFixed(2)}   z ${wz(mouse.y).toFixed(2)}   ground ${scene.groundAt(wx(mouse.x), wz(mouse.y)).toFixed(2)}` : '';
    if (els.readout.textContent !== p) els.readout.textContent = p;
  }

  // ---------------------------------------------------------------- pointer

  const near = (m, x, y, r) => Math.hypot(m.x - sx(x), m.y - sy(y)) <= r;
  function hitTest(m) {
    if (!app.doc || app.blocked) return null;
    const look = app.doc.look, tr = app.doc.track;
    if (look?.mode === 'subject' && Array.isArray(look.target) && near(m, look.target[0], look.target[2], 12)) return { kind: 'target' };
    if (!app.d) return null;
    if (tr.circle) {
      const q = app.d.sPts[0].p;
      if (near(m, q[0], q[2], 10)) return { kind: 'rim' };
      if (near(m, tr.circle.center[0], tr.circle.center[1], 10)) return { kind: 'center' };
    } else {
      let best = -1, bd = 10;
      tr.points.forEach((p, i) => { const d = Math.hypot(m.x - sx(p[0]), m.y - sy(p[1])); if (d <= bd) { bd = d; best = i; } });
      if (best >= 0) return { kind: 'point', index: best };
    }
    const q = pose();
    if (near(m, q.p[0], q.p[2], 11)) return { kind: 'camera' };
    const hit = nearestOnPolyline(app.d.xz, [wx(m.x), wz(m.y)]);
    if (hit.dist * view.ppu <= 8) return { kind: 'path', s: (hit.index + hit.t) / app.d.xz.length, point: hit.point };
    return null;
  }
  const at = e => { const r = over.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const cursorFor = h => (app.tool !== 'edit' ? 'crosshair' : !h ? 'grab' : h.kind === 'path' ? (app.doc.track.circle ? 'pointer' : 'copy') : h.kind === 'camera' ? 'ew-resize' : 'move');

  function scrubTo(m) {
    const pts = app.d.uPts, w = [wx(m.x), wz(m.y)];
    let best = 0, bd = Infinity;
    for (let i = 0; i < pts.length; i++) { const d = (pts[i].p[0] - w[0]) ** 2 + (pts[i].p[2] - w[1]) ** 2; if (d < bd) { bd = d; best = i; } }
    app.setPlaying(false);
    app.setU(best / pts.length);
  }

  over.addEventListener('pointerdown', e => {
    if (app.blocked && e.button === 0 && !spaceDown) { drag = { kind: 'pan', m0: at(e), v0: { ...view }, moved: false }; over.setPointerCapture(e.pointerId); return; }
    const m = at(e), w = [wx(m.x), wz(m.y)];
    over.setPointerCapture(e.pointerId);
    if (e.button !== 0 || spaceDown) { drag = { kind: 'pan', m0: m, v0: { ...view }, moved: false }; e.preventDefault(); return; }
    if (app.tool === 'draw') { drag = { kind: 'draw', pts: [w], last: m }; wantDraw(); return; }
    if (app.tool === 'orbit') { drag = { kind: 'orbit', c: w, e: w, m0: m }; wantDraw(); return; }
    if (app.tool === 'target') {
      app.change(d => { d.look.target = [round(w[0], 3), d.look.target?.[1] ?? round(scene.groundAt(w[0], w[1]), 2), round(w[1], 3)]; });
      app.setTool('edit');
      return;
    }
    const h = hitTest(m), start = clone(app.doc);
    if (!h) { drag = { kind: 'pan', m0: m, v0: { ...view }, moved: false, deselect: true }; over.style.cursor = 'grabbing'; return; }
    if (h.kind === 'camera') { drag = { kind: 'scrub' }; return; }
    if (h.kind === 'path') {
      if (app.doc.track.circle) { scrubTo(m); drag = { kind: 'scrub' }; return; }
      const ps = app.d.pointS;                                // a new point between its neighbours along the path
      let after = ps.length - 1;
      for (let i = 0; i < ps.length; i++) if (ps[i] <= h.s) after = i;
      start.track.points.splice(after + 1, 0, [round(h.point[0], 3), round(h.point[1], 3)]);
      app.setDoc(start, { transient: true });
      app.select({ kind: 'point', index: after + 1 });
      drag = { kind: 'point', index: after + 1, start, m0: m, off: [0, 0], moved: true };
      return;
    }
    if (h.kind === 'point') {
      const p = app.doc.track.points[h.index];
      app.select({ kind: 'point', index: h.index });
      drag = { kind: 'point', index: h.index, start, m0: m, off: [p[0] - w[0], p[1] - w[1]], moved: false };
    } else if (h.kind === 'target') {
      const t = app.doc.look.target;
      drag = { kind: 'target', start, m0: m, off: [t[0] - w[0], t[2] - w[1]], moved: false };
    } else if (h.kind === 'center') {
      const c = app.doc.track.circle.center, t = app.doc.look?.mode === 'subject' ? app.doc.look.target : null;
      // an orbit's look target sits at its centre: they move together until one has been moved on its own
      const linked = !!t && Math.hypot(t[0] - c[0], t[2] - c[1]) < 0.01 * scene.scale;
      drag = { kind: 'center', start, m0: m, off: [c[0] - w[0], c[1] - w[1]], moved: false, linked };
    } else if (h.kind === 'rim') drag = { kind: 'rim', start, m0: m, moved: false };
    over.style.cursor = 'grabbing';
    wantDraw();
  });

  over.addEventListener('pointermove', e => {
    const m = at(e), w = [wx(m.x), wz(m.y)];
    mouse = m;
    if (!drag) {
      const h = app.tool === 'edit' ? hitTest(m) : null;
      if (JSON.stringify(h?.kind === 'path' ? { kind: 'path' } : h) !== JSON.stringify(hover?.kind === 'path' ? { kind: 'path' } : hover)) wantDraw();
      hover = h;
      over.style.cursor = spaceDown ? 'grab' : cursorFor(h);
      updateHint();
      return;
    }
    const far = Math.hypot(m.x - (drag.m0?.x ?? m.x), m.y - (drag.m0?.y ?? m.y)) > 3;
    switch (drag.kind) {
      case 'pan':
        if (far) drag.moved = true;
        view.cx = drag.v0.cx - (m.x - drag.m0.x) / view.ppu; view.cz = drag.v0.cz - (m.y - drag.m0.y) / view.ppu;
        wantRaster(); break;
      case 'draw':
        if (Math.hypot(m.x - drag.last.x, m.y - drag.last.y) >= 2) { drag.pts.push(w); drag.last = m; }
        break;
      case 'orbit': drag.e = w; break;
      case 'scrub': scrubTo(m); break;
      case 'point': {
        if (!far && !drag.moved) break;
        drag.moved = true; app.dragging = true;
        const d = clone(drag.start);
        d.track.points[drag.index] = [round(w[0] + drag.off[0], 3), round(w[1] + drag.off[1], 3)];
        app.setDoc(d, { transient: true });
        break;
      }
      case 'target': {
        if (!far && !drag.moved) break;
        drag.moved = true; app.dragging = true;
        const d = clone(drag.start);
        d.look.target[0] = round(w[0] + drag.off[0], 3); d.look.target[2] = round(w[1] + drag.off[1], 3);
        app.setDoc(d, { transient: true });
        break;
      }
      case 'center': {
        if (!far && !drag.moved) break;
        drag.moved = true; app.dragging = true;
        const d = clone(drag.start), c = [round(w[0] + drag.off[0], 3), round(w[1] + drag.off[1], 3)];
        d.track.circle.center = c;
        if (drag.linked) { d.look.target[0] = c[0]; d.look.target[2] = c[1]; }
        app.setDoc(d, { transient: true });
        break;
      }
      case 'rim': {
        if (!far && !drag.moved) break;
        drag.moved = true; app.dragging = true;
        const d = clone(drag.start), c = d.track.circle, r = Math.hypot(w[0] - c.center[0], w[1] - c.center[1]);
        if (r * view.ppu < 6) break;
        c.radius = round(r, 3); c.startDeg = round(Math.atan2(w[1] - c.center[1], w[0] - c.center[0]) * 180 / Math.PI, 1);
        app.setDoc(d, { transient: true });
        break;
      }
    }
    wantDraw();
  });

  function finish(e, cancelled = false) {
    const d = drag;
    drag = null; app.dragging = false;
    if (!d) return;
    try { over.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    over.style.cursor = cursorFor(hover);
    if (cancelled) { if (d.start) app.setDoc(d.start); wantDraw(); return; }
    if (d.kind === 'pan') { if (!d.moved && d.deselect && app.sel) app.select(null); }
    else if (d.kind === 'draw') {
      const len = d.pts.length, track = len > 4 ? freehandToTrack(d.pts, { tolerance: Math.max(5 / view.ppu, 0.004 * scene.scale) }) : null;
      if (track) { app.change(doc => { doc.track = { points: track, closed: true }; }); app.select(null); app.setTool('edit'); }
      else flash('That stroke is too small to be a loop. Drag a wider one.');
    } else if (d.kind === 'orbit') {
      const r = Math.hypot(d.e[0] - d.c[0], d.e[1] - d.c[1]);
      if (r * view.ppu >= 12) {
        app.change(doc => orbitFlight(doc, { center: d.c, radius: r, startDeg: Math.atan2(d.e[1] - d.c[1], d.e[0] - d.c[0]) * 180 / Math.PI, targetY: subjectHeight(d.c, r) }));
        app.select(null); app.setTool('edit');
      } else flash('Drag further out from the subject to set the distance.');
    } else if (d.moved) app.commit();
    wantDraw();
  }
  over.addEventListener('pointerup', e => finish(e));
  over.addEventListener('pointercancel', e => finish(e, true));
  over.addEventListener('pointerleave', () => { mouse = null; if (!drag && hover) { hover = null; wantDraw(); } updateHint(); });
  over.addEventListener('contextmenu', e => e.preventDefault());
  over.addEventListener('dblclick', e => {
    const h = app.tool === 'edit' ? hitTest(at(e)) : null;
    if (h?.kind === 'point') removePoint(h.index);
  });
  over.addEventListener('wheel', e => {
    e.preventDefault();
    const m = at(e), unit = e.deltaMode === 1 ? 16 : 1;
    zoomAt(m.x, m.y, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.012 : 0.0022)));
  }, { passive: false });
  // Safari reports a trackpad pinch as gesture events instead of a wheel with ctrl held.
  over.addEventListener('gesturestart', e => { e.preventDefault(); gesture0 = view.ppu; });
  over.addEventListener('gesturechange', e => { e.preventDefault(); const m = at(e); zoomAt(m.x, m.y, gesture0 * e.scale / view.ppu); });
  over.addEventListener('gestureend', e => e.preventDefault());

  /** Middle of whatever stands at the orbit's centre: half way between the ground and the highest solid there. */
  function subjectHeight(c, radius) {
    const ground = scene.groundAt(c[0], c[1]), reach = Math.max(2 * scene.vox, 0.12 * radius), cap = by[1];
    let top = ground;
    for (let dz = -reach; dz <= reach; dz += scene.vox) for (let dx = -reach; dx <= reach; dx += scene.vox) {
      for (let y = cap; y > top; y -= scene.vox) if (scene.solidAt(c[0] + dx, y, c[1] + dz)) { top = y; break; }
    }
    return (ground + top) / 2;
  }

  let flashTimer = 0;
  function flash(text) {
    els.flash.textContent = text; els.flash.hidden = false;
    clearTimeout(flashTimer); flashTimer = setTimeout(() => { els.flash.hidden = true; }, 3200);
  }

  function removePoint(index) {
    const pts = app.doc.track?.points;
    if (!Array.isArray(pts)) return;
    if (pts.length <= 3) return flash('A loop needs at least three points.');
    app.change(d => { d.track.points.splice(index, 1); });
    app.select(null);
  }

  window.addEventListener('keydown', e => { if (e.code === 'Space' && !/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(document.activeElement?.tagName ?? '')) spaceDown = true; });
  window.addEventListener('keyup', e => { if (e.code === 'Space') spaceDown = false; });

  app.on('doc', () => { syncCut(); wantDraw(); });
  app.on('u report sel issue tool', wantDraw);
  // Sizing waits for the next frame. Done inside the observer's callback it redraws, the redraw sets the hint text,
  // the hint bar changes height, and the map box changes size again in the same frame: a resize loop, which WebKit
  // reports as a page error.
  new ResizeObserver(() => requestAnimationFrame(resize)).observe(wrap);

  return {
    fit() { fit(); wantRaster(); wantDraw(); },
    toScreen: (x, z) => [sx(x), sy(z)], toWorld: (px, py) => [wx(px), wz(py)], view, cut,
    zoom(f) { zoomAt(W / 2, H / 2, f); },
    removePoint, flash,
    cancel() { if (drag) finish({ pointerId: -1 }, true); },
    get busy() { return !!drag; },
    stats: () => ({ rasterMs, points: X.n, RW, RH }),
  };
}
