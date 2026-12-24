// The small top-down map: where the path is and where the camera is now. X right, Z down, as on the packed maps.
// Orientation first: it fits itself to the path (or to the whole scene while flying), and shows only what is at or
// below the camera's level, so a bridge deck or a canopy overhead does not hide the ground the path runs on.
// Track points can still be dragged here; clicking the path moves the playhead there.
import { clamp, round } from '../editor/geom.mjs';
import { clone } from '../editor/flightdoc.mjs';
import { movePointTo } from './pathedit.mjs';
import { C, STATUS } from './theme.mjs';

const SOLID_BYTE = 64;

export function createMiniMap(st, els) {
  const app = st.app, { scene, meta } = app, { wrap, base, over, note } = els;
  const bctx = base.getContext('2d'), octx = over.getContext('2d');
  const raw = scene.points, n = raw ? raw.byteLength >> 4 : 0, P = raw ? new Float32Array(raw.buffer, raw.byteOffset, n * 4) : null;
  let solid = 0;
  for (let i = 0; i < n; i++) if (raw[i * 16 + 15] >= SOLID_BYTE) solid++;
  let W = 0, H = 0, dpr = 1, view = { cx: 0, cz: 0, ppu: 1 }, ceiling = Infinity, rasterKey = '', wanted = false, drag = null, hover = -1, viewKey = '';

  const sx = x => W / 2 + (x - view.cx) * view.ppu, sz = z => H / 2 + (z - view.cz) * view.ppu;
  const wx = px => view.cx + (px - W / 2) / view.ppu, wz = py => view.cz + (py - H / 2) / view.ppu;
  const flyP = () => (st.mode === 'fly' ? st.fly?.state?.p ?? st.monitor.pose?.p ?? null : null);

  /** What the map should show: the path with room round it, or the whole scene while flying or when there is no path. */
  let flyBox = null;
  function fit() {
    const b = meta.bounds, d = app.d, sc = scene.scale;
    let x0 = b[0][0], x1 = b[0][1], z0 = b[2][0], z1 = b[2][1];
    if (st.mode !== 'fly' && d) {
      let a0 = Infinity, a1 = -Infinity, c0 = Infinity, c1 = -Infinity;
      for (const q of d.uPts) { a0 = Math.min(a0, q.p[0]); a1 = Math.max(a1, q.p[0]); c0 = Math.min(c0, q.p[2]); c1 = Math.max(c1, q.p[2]); }
      const span = Math.max(a1 - a0, c1 - c0, 0.22 * sc) * 1.9, mx = (a0 + a1) / 2, mz = (c0 + c1) / 2;
      if (span < Math.max(x1 - x0, z1 - z0)) { x0 = mx - span / 2; x1 = mx + span / 2; z0 = mz - span / 2; z1 = mz + span / 2; }
      else { x0 = Math.min(x0, a0); x1 = Math.max(x1, a1); z0 = Math.min(z0, c0); z1 = Math.max(z1, c1); }
    }
    // While flying the map shows the scene and the path that is kept, and grows in steps to keep the camera well
    // inside it: it never follows the camera, so the map does not swim while you fly.
    const f = flyP();
    if (f) {
      if (!flyBox) {
        if (d) for (const q of d.uPts) { x0 = Math.min(x0, q.p[0]); x1 = Math.max(x1, q.p[0]); z0 = Math.min(z0, q.p[2]); z1 = Math.max(z1, q.p[2]); }
        flyBox = [x0, x1, z0, z1];
      }
      const m = 0.08 * sc, grow = 0.3 * Math.max(flyBox[1] - flyBox[0], flyBox[3] - flyBox[2]);
      if (f[0] - m < flyBox[0]) flyBox[0] = f[0] - m - grow;
      if (f[0] + m > flyBox[1]) flyBox[1] = f[0] + m + grow;
      if (f[2] - m < flyBox[2]) flyBox[2] = f[2] - m - grow;
      if (f[2] + m > flyBox[3]) flyBox[3] = f[2] + m + grow;
      [x0, x1, z0, z1] = flyBox;
    } else flyBox = null;
    const pad = 1.1, key = [x0, x1, z0, z1].map(v => round(v, 2)).join();
    if (key === viewKey) return;
    viewKey = key;
    view = { cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, ppu: Math.min(W / ((x1 - x0) * pad), H / ((z1 - z0) * pad)) };
  }
  /** Only what is at or below the camera's level (and a little above) is drawn. */
  function fitCeiling() {
    const sc = scene.scale, f = flyP();
    let top = Infinity;
    if (f) top = f[1];
    else if (app.d) { top = -Infinity; for (const q of app.d.uPts) top = Math.max(top, q.p[1]); }
    const next = Number.isFinite(top) ? Math.ceil((top + 0.1 * sc) / (0.05 * sc)) * 0.05 * sc : Infinity;
    if (next !== ceiling) ceiling = next;
  }

  function raster() {
    const rs = Math.min(dpr, 2), RW = Math.round(W * rs), RH = Math.round(H * rs), key = [RW, RH, view.cx, view.cz, view.ppu, ceiling].join();
    if (key === rasterKey || !RW || !RH) return;
    rasterKey = key;
    if (base.width !== RW || base.height !== RH) { base.width = RW; base.height = RH; }
    const img = bctx.createImageData(RW, RH), px = new Uint32Array(img.data.buffer), depth = new Float32Array(RW * RH).fill(-Infinity);
    px.fill(0xff120e0c);
    if (P) {
      const k = view.ppu * rs, x0 = view.cx - RW / 2 / k, z0 = view.cz - RH / 2 / k, [y0, y1] = meta.bounds[1], span = (y1 - y0) || 1;
      const dot = clamp(Math.ceil(2.6 * scene.scale / Math.sqrt(Math.max(1, solid)) * k), 1, 5), off = dot >> 1;
      for (let i = 0; i < n; i++) {
        const o = i * 16;
        if (raw[o + 15] < SOLID_BYTE) continue;
        const y = P[i * 4 + 1];
        if (y > ceiling) continue;
        const fx = Math.floor((P[i * 4] - x0) * k) - off, fz = Math.floor((P[i * 4 + 2] - z0) * k) - off;
        if (fx <= -dot || fz <= -dot || fx >= RW || fz >= RH) continue;
        const t = (y - y0) / span, f = 0.5 + 0.4 * (t < 0 ? 0 : t > 1 ? 1 : t);            // higher is brighter; the whole map is kept dim
        const col = 0xff000000 | ((raw[o + 14] * f) << 16) | ((raw[o + 13] * f) << 8) | (raw[o + 12] * f);
        const xa = fx < 0 ? 0 : fx, xb = fx + dot > RW ? RW : fx + dot, zb = fz + dot > RH ? RH : fz + dot;
        for (let yy = fz < 0 ? 0 : fz; yy < zb; yy++) for (let q = yy * RW + xa, e = yy * RW + xb; q < e; q++) if (y > depth[q]) { depth[q] = y; px[q] = col; }
      }
    }
    bctx.putImageData(img, 0, 0);
  }

  function draw() {
    wanted = false;
    if (!W) return;
    const c = octx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
    const d = app.d, M = app.M;
    c.lineJoin = 'round'; c.lineCap = 'round';
    if (d) {
      const line = (a, b) => { c.beginPath(); c.moveTo(sx(d.uPts[a % M].p[0]), sz(d.uPts[a % M].p[2])); for (let i = a + 1; i <= b; i++) c.lineTo(sx(d.uPts[i % M].p[0]), sz(d.uPts[i % M].p[2])); c.stroke(); };
      const dim = st.mode === 'fly';
      c.globalAlpha = dim ? 0.45 : 1;
      c.strokeStyle = 'rgba(0,0,0,0.8)'; c.lineWidth = 4.5; line(0, M);
      c.lineWidth = 2;
      for (let i = 0; i < M;) { let j = i; while (j < M && app.statusU[j] === app.statusU[i]) j++; c.strokeStyle = app.report ? STATUS[app.statusU[i]] : C.camera; line(i, j); i = j; }
      // direction of travel: a small arrow at the start
      const a = d.uPts[0].p, b = d.uPts[3].p, ang = Math.atan2(b[2] - a[2], b[0] - a[0]);
      c.save(); c.translate(sx(a[0]), sz(a[2])); c.rotate(ang); c.fillStyle = '#fff'; c.strokeStyle = 'rgba(0,0,0,0.8)'; c.lineWidth = 1;
      c.beginPath(); c.moveTo(7, 0); c.lineTo(-4, -4.5); c.lineTo(-4, 4.5); c.closePath(); c.fill(); c.stroke(); c.restore();
      const pts = Array.isArray(app.doc.track.points) && !dim && !app.blocked ? app.doc.track.points : null;
      pts?.forEach((p, i) => {
        const sel = app.sel?.kind === 'point' && app.sel.index === i, r = sel || hover === i ? 4 : 2.5;
        c.beginPath(); c.arc(sx(p[0]), sz(p[1]), r, 0, 7); c.fillStyle = sel ? C.accent : '#fff'; c.strokeStyle = 'rgba(0,0,0,0.85)'; c.lineWidth = 1; c.fill(); c.stroke();
      });
      const look = app.doc.look;
      if (look?.mode === 'subject' && Array.isArray(look.target)) {
        const x = sx(look.target[0]), z = sz(look.target[2]);
        c.strokeStyle = '#ffd84d'; c.lineWidth = 1.5; c.beginPath(); c.moveTo(x - 5, z); c.lineTo(x + 5, z); c.moveTo(x, z - 5); c.lineTo(x, z + 5); c.stroke();
      }
      c.globalAlpha = 1;
    }
    // a recording in progress
    const trail = st.rec.trail;
    if (st.mode === 'fly' && trail.length > 1) {
      c.strokeStyle = '#ff4d4f'; c.lineWidth = 2; c.beginPath();
      trail.forEach((q, i) => { if (i) c.lineTo(sx(q[0]), sz(q[1])); else c.moveTo(sx(q[0]), sz(q[1])); });
      c.stroke();
      c.beginPath(); c.arc(sx(trail[0][0]), sz(trail[0][1]), 4, 0, 7); c.strokeStyle = '#fff'; c.lineWidth = 1.5; c.stroke();
    }
    // the views the loop was made from, numbered in order, each with the way it looks
    const views = st.views();
    if (views.length) {
      c.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace'; c.textAlign = 'center'; c.textBaseline = 'middle';
      views.forEach((v, i) => {
        const x = sx(v.p[0]), y = sz(v.p[2]), n = Math.hypot(v.d[0], v.d[2]) || 1;
        c.strokeStyle = 'rgba(255,255,255,0.8)'; c.lineWidth = 1.25;
        c.beginPath(); c.moveTo(x, y); c.lineTo(x + v.d[0] / n * 13, y + v.d[2] / n * 13); c.stroke();
        c.fillStyle = '#0b0d10'; c.beginPath(); c.arc(x, y, 6.5, 0, 7); c.fill(); c.stroke();
        c.fillStyle = '#fff'; c.fillText(String(i + 1), x, y + 0.5);
      });
    }
    // the camera: a dot and the wedge it sees
    const pose = st.mode === 'fly' ? st.monitor.pose : st.pathPose();
    if (pose) {
      const x = sx(pose.p[0]), z = sz(pose.p[2]), dir = Math.atan2(pose.t[2] - pose.p[2], pose.t[0] - pose.p[0]), half = (pose.fov ?? 60) * Math.PI / 360, len = 26;
      c.beginPath(); c.moveTo(x, z); c.arc(x, z, len, dir - half, dir + half); c.closePath();
      c.fillStyle = 'rgba(108,182,255,0.22)'; c.strokeStyle = 'rgba(108,182,255,0.7)'; c.lineWidth = 1; c.fill(); c.stroke();
      c.beginPath(); c.arc(x, z, 4.5, 0, 7); c.fillStyle = '#fff'; c.strokeStyle = '#1f6feb'; c.lineWidth = 2; c.fill(); c.stroke();
    }
  }
  const want = () => { if (!wanted) { wanted = true; requestAnimationFrame(draw); } };
  function refresh() { if (!W) return; fit(); fitCeiling(); raster(); want(); }

  function resize() {
    const w = wrap.clientWidth, h = wrap.clientHeight, p = window.devicePixelRatio || 1;
    if (!w || !h || (w === W && h === H && p === dpr)) return;
    W = w; H = h; dpr = p; viewKey = '';
    over.width = Math.round(W * dpr); over.height = Math.round(H * dpr);
    refresh();
  }
  new ResizeObserver(() => requestAnimationFrame(resize)).observe(wrap);

  // ---------------------------------------------------------------- pointer
  const at = e => { const r = over.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const pointAt = m => {
    const pts = app.doc?.track?.points;
    if (!Array.isArray(pts) || app.blocked || st.mode !== 'path') return -1;
    let best = -1, bd = 8;
    pts.forEach((p, i) => { const d = Math.hypot(m.x - sx(p[0]), m.y - sz(p[1])); if (d <= bd) { bd = d; best = i; } });
    return best;
  };
  const seekNear = m => {
    const d = app.d;
    if (!d) return;
    let best = 0, bd = Infinity;
    d.uPts.forEach((q, i) => { const dd = Math.hypot(m.x - sx(q.p[0]), m.y - sz(q.p[2])); if (dd < bd) { bd = dd; best = i; } });
    if (bd <= 18) st.seek(best / app.M);
  };
  over.addEventListener('pointerdown', e => {
    if (e.button !== 0 || st.mode !== 'path' || !app.d) return;
    const m = at(e), i = pointAt(m);
    over.setPointerCapture(e.pointerId);
    if (i >= 0) { app.select({ kind: 'point', index: i }); drag = { index: i, start: clone(app.doc), m0: m, moved: false, id: e.pointerId }; }
    else { drag = { seek: true, id: e.pointerId }; seekNear(m); }
    want();
  });
  over.addEventListener('pointermove', e => {
    const m = at(e);
    if (!drag) { const i = pointAt(m); if (i !== hover) { hover = i; want(); } over.style.cursor = i >= 0 ? 'move' : app.d && st.mode === 'path' ? 'crosshair' : 'default'; return; }
    if (drag.seek) return seekNear(m);
    if (!drag.moved && Math.hypot(m.x - drag.m0.x, m.y - drag.m0.y) <= 3) return;
    drag.moved = true; app.dragging = true;
    app.setDoc(movePointTo(drag.start, drag.index, [wx(m.x), wz(m.y)]), { transient: true });      // as a drag in the overview: heights stay with their points
  });
  const finish = cancelled => {
    const d = drag;
    drag = null; app.dragging = false;
    if (!d || d.seek) return;
    try { over.releasePointerCapture(d.id); } catch { /* already released */ }
    if (cancelled) app.setDoc(d.start); else if (d.moved) { app.commit(); refresh(); }
  };
  over.addEventListener('pointerup', () => finish(false));
  over.addEventListener('pointercancel', () => finish(true));
  over.addEventListener('pointerleave', () => { if (!drag && hover >= 0) { hover = -1; want(); } });

  app.on('doc', () => { if (drag && !drag.seek) want(); else refresh(); note.textContent = app.d ? `path ${app.d.length.toFixed(1)} long` : ''; });
  app.on('mode', () => { viewKey = ''; refresh(); });
  app.on('u report sel rec', want);
  app.on('flycam', () => { fit(); fitCeiling(); raster(); want(); });

  return { cancel() { if (drag) finish(true); }, toPage: (x, z) => { const r = over.getBoundingClientRect(); return [r.left + sx(x), r.top + sz(z)]; }, get view() { return view; } };
}
