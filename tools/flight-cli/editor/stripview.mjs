// The height strip: the path unrolled into a straight line, like a road's elevation profile. Across is distance
// along the path, up is height. It shows a vertical cut of the scene along the path (what is solid above and below
// the camera), the ground, the camera's height and where the look target sits. The camera height is edited here.
import { compileFlight } from '../src/path/compile.mjs';
import { clamp, niceStep, round } from './geom.mjs';
import { clone, convertHeightMode, heightFn, shiftHeight } from './flightdoc.mjs';
import { STATUS_COLOR, NEUTRAL } from './mapview.mjs';

export function createStripView(app, els) {
  const { scene, meta } = app, cv = els.canvas, ctx = cv.getContext('2d'), K = app.K;
  const L = 50, R = 14, T = 12, B = 24;
  let W = 0, H = 0, dpr = 1, range = { lo: 0, hi: 1 }, section = null, sectionKey = '', drag = null, hover = null, drawWanted = false;

  const xOf = s => L + s * (W - L - R), sOf = x => clamp((x - L) / (W - L - R), 0, 0.9999);
  const yOf = y => T + (range.hi - y) / (range.hi - range.lo) * (H - T - B), hOf = py => range.hi - (py - T) / (H - T - B) * (range.hi - range.lo);
  const camY = s => { const x = (s - Math.floor(s)) * K, i = Math.min(K - 1, Math.floor(x)), t = x - i, a = app.d.sPts[i].p[1], b = app.d.sPts[(i + 1) % K].p[1]; return a + (b - a) * t; };
  const profile = () => app.doc.height.profile ?? null;
  const above = () => app.doc.height.mode === 'aboveGround';
  /** The smoothed ground the compiler puts under the camera: where the camera is, less its height setting. */
  function groundUnder() {                                  // a snapshot: it stays right while a handle is dragged
    const f = heightFn(app.doc), rel = above(), G = Float64Array.from({ length: K }, (_, i) => app.d.sPts[i].p[1] - (rel ? f(i / K) : 0));
    return s => { const x = (s - Math.floor(s)) * K, i = Math.min(K - 1, Math.floor(x)), t = x - i; return G[i] + (G[(i + 1) % K] - G[i]) * t; };
  }

  function fitRange() {
    const d = app.d, sc = scene.scale;
    if (!d) { const [a, b] = meta.bounds[1]; range = { lo: a - 0.05 * sc, hi: b + 0.05 * sc }; return; }
    let gmin = Infinity, gmax = -Infinity, cmin = Infinity, cmax = -Infinity, top = -Infinity;
    for (let i = 0; i < K; i++) {
      const g = d.groundRaw[i], q = d.sPts[i].p;
      gmin = Math.min(gmin, g); gmax = Math.max(gmax, g); cmin = Math.min(cmin, q[1]); cmax = Math.max(cmax, q[1]);
      if (i % 4 === 0) { const c = scene.ceilingAbove(q[0], q[1] + scene.vox, q[2]); if (c - q[1] <= 0.3 * sc) top = Math.max(top, c + 3 * scene.vox); }
    }
    let lo = Math.min(gmin, cmin), hi = Math.max(cmax, gmax, top);
    const look = app.doc.look;
    if (look?.mode === 'subject' && Array.isArray(look.target)) { const ty = look.target[1]; if (ty > lo - 0.5 * sc && ty < hi + 0.5 * sc) { lo = Math.min(lo, ty); hi = Math.max(hi, ty); } }
    lo -= 0.05 * sc; hi += 0.07 * sc;
    if (hi - lo < 0.2 * sc) { const m = (hi + lo) / 2; lo = m - 0.1 * sc; hi = m + 0.1 * sc; }
    range = { lo, hi };
  }

  /** The vertical cut: one column per path sample, one row per voxel, solid where the occupancy grid is solid. */
  function buildSection() {
    const d = app.d, key = d ? `${JSON.stringify(app.doc.track)}|${range.lo}|${range.hi}` : '';
    if (key === sectionKey) return;
    sectionKey = key; section = null;
    if (!d) return;
    const vox = scene.vox, rows = Math.max(1, Math.ceil((range.hi - range.lo) / vox)), thr = meta.occThreshold;
    const c = document.createElement('canvas'); c.width = K; c.height = rows;
    const x = c.getContext('2d'), im = x.createImageData(K, rows), px = new Uint32Array(im.data.buffer);
    for (let i = 0; i < K; i++) {
      const q = d.sPts[i].p;
      for (let r = 0; r < rows; r++) {
        const o = scene.occAt(q[0], range.hi - (r + 0.5) * vox, q[2]);
        if (o >= thr) { const v = Math.round(104 + 70 * Math.min(1, o / (thr * 8))); px[r * K + i] = 0xff000000 | (Math.min(255, v + 12) << 16) | (v << 8) | v; }
      }
    }
    x.putImageData(im, 0, 0);
    section = { canvas: c, rows };
  }

  const wantDraw = () => { if (!drawWanted) { drawWanted = true; requestAnimationFrame(draw); } };
  function resize() {
    const r = cv.parentElement.getBoundingClientRect(), w = Math.max(80, Math.floor(r.width)), h = Math.max(60, Math.floor(r.height));
    if (w === W && h === H && dpr === (window.devicePixelRatio || 1)) return;
    W = w; H = h; dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.width = `${W}px`; cv.style.height = `${H}px`;
    draw();
  }

  function draw() {
    drawWanted = false;
    if (!W) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const d = app.d, pw = W - L - R, ph = H - T - B;
    ctx.fillStyle = '#0c0e12'; ctx.fillRect(L, T, pw, ph);
    // height grid
    const { step, decimals } = niceStep(ph / (range.hi - range.lo), 26);
    ctx.font = '10px ui-monospace, Menlo, monospace'; ctx.textBaseline = 'middle'; ctx.textAlign = 'right'; ctx.lineWidth = 1;
    for (let v = Math.ceil(range.lo / step) * step; v <= range.hi; v += step) {
      const y = Math.round(yOf(v)) + 0.5;
      ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(W - R, y); ctx.stroke();
      ctx.fillStyle = 'rgba(215,222,235,0.7)'; ctx.fillText((Math.abs(v) < step / 2 ? 0 : v).toFixed(decimals), L - 6, y);
    }
    ctx.textAlign = 'left';
    if (!d) {
      ctx.fillStyle = 'rgba(215,222,235,0.55)'; ctx.font = '12px -apple-system, system-ui, sans-serif';
      ctx.fillText('The height of the camera along the path shows here once there is a path.', L + 14, T + ph / 2);
      return;
    }
    ctx.save(); ctx.beginPath(); ctx.rect(L, T, pw, ph); ctx.clip();
    // below the ground
    ctx.beginPath(); ctx.moveTo(xOf(0), yOf(d.groundRaw[0]));
    for (let i = 1; i <= K; i++) ctx.lineTo(xOf(i / K), yOf(d.groundRaw[i % K]));
    ctx.lineTo(xOf(1), H); ctx.lineTo(xOf(0), H); ctx.closePath(); ctx.fillStyle = 'rgba(96,74,52,0.5)'; ctx.fill();
    // what is solid
    if (section) { ctx.imageSmoothingEnabled = false; ctx.drawImage(section.canvas, L, yOf(range.hi), pw, section.rows * scene.vox / (range.hi - range.lo) * ph); }
    ctx.beginPath(); ctx.moveTo(xOf(0), yOf(d.groundRaw[0]));
    for (let i = 1; i <= K; i++) ctx.lineTo(xOf(i / K), yOf(d.groundRaw[i % K]));
    ctx.strokeStyle = '#c79a5b'; ctx.lineWidth = 1.5; ctx.lineJoin = 'round'; ctx.stroke();
    // slow zones
    for (const z of app.doc.speed?.slow ?? []) {
      const band = (a, b) => { ctx.fillStyle = 'rgba(108,182,255,0.13)'; ctx.fillRect(xOf(a), T, xOf(b) - xOf(a), ph); };
      if (z.to > z.from) band(z.from, z.to); else { band(z.from, 1); band(0, z.to); }
      ctx.fillStyle = 'rgba(160,205,255,0.9)'; ctx.font = '10px -apple-system, system-ui, sans-serif'; ctx.fillText(`slow ×${z.factor}`, xOf(z.from) + 4, T + 9);
    }
    // where the camera looks
    const look = app.doc.look ?? { mode: 'ahead' };
    ctx.strokeStyle = 'rgba(255,216,77,0.85)'; ctx.lineWidth = 1.5; ctx.setLineDash([6, 5]);
    ctx.beginPath();
    for (let i = 0; i <= K; i++) { const y = clamp(yOf(d.sPts[i % K].t[1]), T - 4, T + ph + 4); if (i) ctx.lineTo(xOf(i / K), y); else ctx.moveTo(xOf(0), y); }
    ctx.stroke(); ctx.setLineDash([]);
    // the camera
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    const line = (i0, i1) => { ctx.beginPath(); ctx.moveTo(xOf(i0 / K), yOf(d.sPts[i0 % K].p[1])); for (let i = i0 + 1; i <= i1; i++) ctx.lineTo(xOf(i / K), yOf(d.sPts[i % K].p[1])); ctx.stroke(); };
    ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.lineWidth = 6; line(0, K);
    ctx.lineWidth = 3;
    for (let i = 0; i < K;) { let j = i; while (j < K && app.statusS[j] === app.statusS[i]) j++; ctx.strokeStyle = app.report ? STATUS_COLOR[app.statusS[i]] : NEUTRAL; line(i, j); i = j; }
    // handles
    const pr = profile(), g = groundUnder();
    if (pr) pr.forEach(([s, v], i) => {
      const x = xOf(s), y = yOf(above() ? g(s) + v : v), sel = app.sel?.kind === 'handle' && app.sel.index === i, hot = hover?.kind === 'handle' && hover.index === i;
      ctx.beginPath(); ctx.rect(x - (sel ? 6 : 5), y - (sel ? 6 : 5), sel ? 12 : 10, sel ? 12 : 10);
      ctx.fillStyle = sel ? '#6cb6ff' : hot ? '#e8f2ff' : '#fff'; ctx.strokeStyle = 'rgba(0,0,0,0.9)'; ctx.lineWidth = 2; ctx.fill(); ctx.stroke();
    });
    // playhead
    const s = d.sAt(app.u), px = xOf(s);
    ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(Math.round(px) + 0.5, T); ctx.lineTo(Math.round(px) + 0.5, T + ph); ctx.stroke();
    ctx.beginPath(); ctx.arc(px, yOf(camY(s)), 5.5, 0, 7); ctx.fillStyle = '#fff'; ctx.strokeStyle = '#1f6feb'; ctx.lineWidth = 2.5; ctx.fill(); ctx.stroke();
    ctx.restore();
    // look-target label, at the right edge of its line
    ctx.font = '10px -apple-system, system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
    const ty = yOf(d.sPts[K - 1].t[1]);
    if (ty > T + 6 && ty < T + ph - 6) { ctx.fillStyle = '#ffd84d'; ctx.fillText(look.mode === 'subject' ? 'look target (drag)' : 'where it looks', W - R - 4, ty - 8); }
    // distance along the bottom
    const len = d.length, ds = niceStep(pw / len, 64);
    ctx.textAlign = 'center'; ctx.fillStyle = 'rgba(215,222,235,0.7)'; ctx.font = '10px ui-monospace, Menlo, monospace';
    for (let v = 0; v <= len - ds.step * 0.4; v += ds.step) ctx.fillText(v.toFixed(ds.decimals), xOf(v / len), H - B + 9);
    ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(215,222,235,0.5)'; ctx.font = '10px -apple-system, system-ui, sans-serif';
    ctx.fillText(`distance along the path, back to the start at ${len.toFixed(1)}`, W - R, H - 6);
    ctx.textAlign = 'left';
  }

  // ---------------------------------------------------------------- pointer

  const at = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  function hitTest(m) {
    if (!app.d || app.blocked || m.x < L - 8 || m.x > W - R + 8) return null;
    const pr = profile(), g = groundUnder();
    if (pr) {
      let best = -1, bd = 10;
      pr.forEach(([s, v], i) => { const d = Math.hypot(m.x - xOf(s), m.y - yOf(above() ? g(s) + v : v)); if (d <= bd) { bd = d; best = i; } });
      if (best >= 0) return { kind: 'handle', index: best };
    }
    const s = sOf(m.x);
    if (Math.abs(m.y - yOf(camY(s))) <= 7) return { kind: 'line', s };
    if (app.doc.look?.mode === 'subject' && Math.abs(m.y - yOf(app.doc.look.target[1])) <= 6) return { kind: 'target' };
    return { kind: 'scrub' };
  }
  const scrub = m => { app.setPlaying(false); app.setU(app.d.uOfS(sOf(m.x))); };

  cv.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const m = at(e), h = hitTest(m);
    if (!h) return;
    cv.setPointerCapture(e.pointerId);
    const start = clone(app.doc);
    if (h.kind === 'scrub') { drag = { kind: 'scrub' }; scrub(m); return; }
    if (h.kind === 'handle') { app.select({ kind: 'handle', index: h.index }); drag = { kind: 'handle', index: h.index, start, m0: m, ground: groundUnder(), moved: false }; }
    else if (h.kind === 'line') drag = { kind: 'line', s: h.s, start, m0: m, moved: false };
    else drag = { kind: 'target', start, m0: m, moved: false };
    wantDraw();
  });
  cv.addEventListener('pointermove', e => {
    const m = at(e);
    if (!drag) {
      const h = hitTest(m);
      if (h?.kind !== hover?.kind || h?.index !== hover?.index) wantDraw();
      hover = h;
      cv.style.cursor = !h ? 'default' : h.kind === 'handle' ? 'move' : h.kind === 'scrub' ? 'col-resize' : 'ns-resize';
      return;
    }
    if (drag.kind === 'scrub') return scrub(m);
    if (!drag.moved && Math.hypot(m.x - drag.m0.x, m.y - drag.m0.y) <= 3) return;
    drag.moved = true; app.dragging = true;
    const y = clamp(hOf(m.y), scene.lo[1] - scene.scale, scene.hi[1] + scene.scale);
    if (drag.kind === 'line') app.setDoc(shiftHeight(drag.start, hOf(m.y) - hOf(drag.m0.y)), { transient: true });
    else if (drag.kind === 'target') { const d = clone(drag.start); d.look.target[1] = round(y, 2); app.setDoc(d, { transient: true }); }
    else {
      const d = clone(drag.start), s = round(sOf(m.x), 4), rel = d.height.mode === 'aboveGround';
      const list = d.height.profile.map(([a, b], i) => ({ s: a, v: b, me: i === drag.index }));
      const me = list[drag.index];
      me.s = s; me.v = round(rel ? y - drag.ground(s) : y, 3);
      list.sort((a, b) => a.s - b.s || (a.me ? -1 : 1));
      for (let i = 1; i < list.length; i++) if (list[i].s <= list[i - 1].s) list[i].s = round(list[i - 1].s + 0.0001, 4);
      if (list[list.length - 1].s >= 1) return;
      d.height.profile = list.map(q => [q.s, q.v]);
      if (app.setDoc(d, { transient: true })) app.select({ kind: 'handle', index: list.indexOf(me) });
    }
    wantDraw();
  });
  const finish = (e, cancelled) => {
    const d = drag;
    drag = null; app.dragging = false;
    if (!d) return;
    try { cv.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    if (d.kind === 'scrub') return;
    if (cancelled) { app.setDoc(d.start); return; }
    if (d.moved) { app.commit(); refit(); }
    else if (d.kind === 'line') addHandle(d.s);
  };
  cv.addEventListener('pointerup', e => finish(e, false));
  cv.addEventListener('pointercancel', e => finish(e, true));
  cv.addEventListener('pointerleave', () => { if (!drag && hover) { hover = null; wantDraw(); } });
  cv.addEventListener('dblclick', e => { const h = hitTest(at(e)); if (h?.kind === 'handle') removeHandle(h.index); });

  function addHandle(s) {
    s = round(s, 4);
    const v = round(heightFn(app.doc)(s), 3);
    let index = 0;
    app.change(d => {
      // The first handle comes with a second one on the far side of the loop, so dragging it raises or lowers
      // this part of the path and leaves the far side where it is. (One handle alone is just one level.)
      const first = !d.height.profile?.length, far = round((s + 0.5) % 1, 4);
      const list = [...(d.height.profile ?? []), [s, v], ...(first ? [[far, round(heightFn(app.doc)(far), 3)]] : [])].sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < list.length; i++) if (list[i][0] <= list[i - 1][0]) return false;
      d.height.profile = list;
      if (d.height.value === undefined) d.height.value = v;
      index = list.findIndex(q => q[0] === s);
    });
    app.select({ kind: 'handle', index });
  }
  function removeHandle(index) {
    const pr = profile();
    if (!pr || !pr[index]) return;
    app.change(d => {
      const [gone] = d.height.profile.splice(index, 1);
      if (d.height.profile.length <= 1) { d.height.value = d.height.profile[0]?.[1] ?? gone[1]; delete d.height.profile; }   // one handle is one level
    });
    app.select(null);
  }

  // ---------------------------------------------------------------- the controls above the strip

  function setMode(mode) {
    const h = app.doc.height;
    if (h.mode === mode || app.blocked) return;
    if (!app.compiled) {                                    // no path yet: move the one value by the ground at the scene's middle
      const g0 = scene.groundAt((meta.bounds[0][0] + meta.bounds[0][1]) / 2, (meta.bounds[2][0] + meta.bounds[2][1]) / 2);
      return app.change(d => { d.height = { mode, value: round((h.value ?? 0) + (mode === 'absolute' ? g0 : -g0), 2) }; });
    }
    const c = app.compiled, worldY = s => c.poseAtS(s).p[1];
    let groundY = null;
    if (mode === 'aboveGround') { const flat = compileFlight({ ...clone(app.doc), height: { mode: 'aboveGround', value: 0 } }, scene); groundY = s => flat.poseAtS(s).p[1]; }
    app.change(d => convertHeightMode(d, mode, { worldY, groundY, tolerance: 0.004 * scene.scale }));
    app.select(null);
  }
  els.modeGround.addEventListener('click', () => setMode('aboveGround'));
  els.modeAbsolute.addEventListener('click', () => setMode('absolute'));
  els.value.addEventListener('change', () => {
    const v = Number(els.value.value);
    if (!Number.isFinite(v) || els.value.value === '') return syncControls();
    app.change(d => { d.height.value = round(v, 3); });
  });
  els.level.addEventListener('click', () => {
    const pr = profile();
    if (!pr) return;
    const f = heightFn(app.doc); let sum = 0;
    for (let i = 0; i < 64; i++) sum += f(i / 64);
    app.change(d => { delete d.height.profile; d.height.value = round(sum / 64, 2); });
    app.select(null);
  });
  let smoothStart = null;                                   // the slider moves the flight live and becomes one undo step when released
  els.smooth.addEventListener('input', () => {
    if (app.blocked || app.doc.height.mode !== 'aboveGround') return;
    smoothStart ??= clone(app.doc);
    const d = clone(smoothStart);
    d.height.smooth = Number(els.smooth.value) / 100;
    app.dragging = true;
    app.setDoc(d, { transient: true });
  });
  els.smooth.addEventListener('change', () => { if (smoothStart) { smoothStart = null; app.dragging = false; app.commit(); } });
  function syncControls() {
    const h = app.doc.height, pr = profile();
    els.smoothWrap.hidden = h.mode !== 'aboveGround';
    if (!smoothStart) els.smooth.value = String(Math.round((h.smooth ?? 0.03) * 100));
    els.modeGround.classList.toggle('on', h.mode === 'aboveGround'); els.modeAbsolute.classList.toggle('on', h.mode === 'absolute');
    els.modeGround.setAttribute('aria-pressed', h.mode === 'aboveGround'); els.modeAbsolute.setAttribute('aria-pressed', h.mode === 'absolute');
    els.valueWrap.hidden = !!pr; els.profileWrap.hidden = !pr;
    if (!pr && document.activeElement !== els.value) els.value.value = String(h.value ?? 0);
    els.valueLabel.textContent = h.mode === 'aboveGround' ? 'above the ground' : 'height';
    if (pr) els.profileText.textContent = `${pr.length} handle${pr.length === 1 ? '' : 's'}, ${Math.min(...pr.map(q => q[1])).toFixed(2)} to ${Math.max(...pr.map(q => q[1])).toFixed(2)}${h.mode === 'aboveGround' ? ' above the ground' : ''}`;
    els.hint.textContent = !app.d ? '' : pr
      ? 'Drag a handle to shape the height. Click the line to add one. Double-click a handle, or select it and press Delete, to remove it.'
      : 'Drag the line to raise or lower the whole path. Click the line to add a handle and vary the height along it.';
  }

  function refit() { fitRange(); buildSection(); wantDraw(); }
  app.on('doc', () => { if (!(drag && drag.kind !== 'scrub')) fitRange(); buildSection(); syncControls(); wantDraw(); });
  app.on('u report sel', wantDraw);
  new ResizeObserver(() => requestAnimationFrame(resize)).observe(cv.parentElement);   // a frame later: see the note in mapview.mjs

  return { removeHandle, cancel() { if (drag) finish({ pointerId: -1 }, true); },
    /** Where a place along the path (fraction of its length) and a height are drawn, in canvas pixels. For automated checks. */
    toScreen: (s, y) => [xOf(s), yOf(y)], cameraHeightAt: s => camY(s) };
}
