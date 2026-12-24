// The timeline: a ruler in seconds and five tracks that share one time axis and one playhead.
//   Height   the camera's height over time, against the ground and anything solid above and below it (the first
//            editor's height strip, laid out by time instead of distance). Handles edit it.
//   Tilt, Pan  where the camera looks. Editable curves when the look is "ahead"; otherwise what the look works out to.
//   Speed    slow zones as blocks to drag and resize, and the speed that results.
//   Check    where the check fails (red) or warns (amber). Click one to go there.
// Each track is a canvas that redraws only when the flight or the check changes. The playhead and the dots on the
// curves are separate elements moved with a transform, so playing costs no layout and no canvas work.
import { clamp, frac, niceStep, round } from '../editor/geom.mjs';
import { clone, heightFn } from '../editor/flightdoc.mjs';
import { CURVES, addKey, addSlow, curveFn, curveKeys, moveKey, removeKey, setSlow, shiftCurve } from './curves.mjs';
import { lookCurves, panSupported } from './look.mjs';
import { C, FONT, FONT_UI, STATUS } from './theme.mjs';

const PADL = 38, PADR = 14, TP = 8, BP = 8, N = 720;

export function createTimeline(st, root) {
  const app = st.app, { scene, meta } = app, M = app.M, K = app.K;
  const $ = id => root.querySelector(`#${id}`);
  const playhead = $('playhead'), veil = $('tlVeil'), veilText = $('tlVeilText');
  let W = 0, dpr = 1, T = null, X = null, xKey = '', section = null, sectionKey = '', drag = null;
  const R = { height: { lo: 0, hi: 1 }, tilt: { lo: -30, hi: 30 }, pan: { lo: -45, hi: 45 } };

  const xOfU = u => PADL + u * (W - PADL - PADR);
  const uOfX = x => clamp((x - PADL) / (W - PADL - PADR), 0, 0.99999);
  const xOfS = s => xOfU(app.d.uOfS(s));
  const sOfX = x => clamp(app.d.sAt(uOfX(x)), 0, 0.9999);
  const cyc = (arr, x) => { const n = arr.length, f = frac(x) * n, i = Math.min(n - 1, Math.floor(f)), t = f - i; return arr[i] + (arr[(i + 1) % n] - arr[i]) * t; };
  const editable = track => !app.blocked && !!app.d && CURVES[track].editable(app.doc) && (track !== 'pan' || panSupported());

  // ---------------------------------------------------------------- what the tracks draw from

  function derive() {
    const d = app.d;
    if (!d) { T = null; X = null; xKey = ''; return; }
    const doc = app.doc, sU = Float64Array.from({ length: M }, (_, i) => d.sAt(i / M));
    const hf = heightFn(doc), rel = doc.height.mode === 'aboveGround';
    const G = Float64Array.from({ length: K }, (_, i) => d.sPts[i].p[1] - (rel ? hf(i / K) : 0));     // the smoothed ground the compiler puts under the camera
    const fn = { height: curveFn(doc, 'height'), tilt: curveFn(doc, 'tilt'), pan: curveFn(doc, 'pan') };
    const speed = Float64Array.from({ length: M }, (_, i) => frac(sU[(i + 1) % M] - sU[i] + 1) * M);
    T = { sU, rel, fn, speed, camY: Float64Array.from(d.uPts, q => q.p[1]), look: lookCurves(d.uPts), groundUnder: s => cyc(G, s),
      set: { tilt: Float64Array.from(sU, s => fn.tilt(s)), pan: Float64Array.from(sU, s => fn.pan(s)) } };
    // Where the camera is on the map at each moment only changes with the track and the speed, not with height or look.
    const key = JSON.stringify([doc.track, doc.speed ?? null]);
    if (key !== xKey) {
      xKey = key;
      const xz = Array.from({ length: N }, (_, i) => { const p = app.compiled.pose(i / N).p; return [p[0], p[2]]; });
      X = { xz, ground: Float64Array.from(xz, q => scene.groundAt(q[0], q[1])) };
      sectionKey = '';
    }
  }

  function fitRanges() {
    const sc = scene.scale;
    if (!T) { const [a, b] = meta.bounds[1]; R.height = { lo: a - 0.05 * sc, hi: b + 0.05 * sc }; return; }
    let lo = Infinity, hi = -Infinity, top = -Infinity;
    for (const g of X.ground) { lo = Math.min(lo, g); hi = Math.max(hi, g); }
    for (const y of T.camY) { lo = Math.min(lo, y); hi = Math.max(hi, y); }
    for (let i = 0; i < N; i += 6) {                       // something solid just overhead belongs in the picture
      const y = cyc(T.camY, i / N), c = scene.ceilingAbove(X.xz[i][0], y + scene.vox, X.xz[i][1]);
      if (c - y <= 0.3 * sc) top = Math.max(top, c + 3 * scene.vox);
    }
    hi = Math.max(hi, top); lo -= 0.05 * sc; hi += 0.07 * sc;
    if (hi - lo < 0.2 * sc) { const m = (hi + lo) / 2; lo = m - 0.1 * sc; hi = m + 0.1 * sc; }
    R.height = { lo, hi };
    for (const [track, span, edge] of [['tilt', 40, 92], ['pan', 60, 372]]) {
      const data = editable(track) ? T.set[track] : T.look[track];
      let a = Math.min(0, ...data), b = Math.max(0, ...data);
      const pad = Math.max(5, 0.18 * (b - a));
      a -= pad; b += pad;
      if (b - a < span) { const m = (a + b) / 2; a = m - span / 2; b = m + span / 2; }
      R[track] = { lo: Math.max(-edge, a), hi: Math.min(edge, b) };
    }
  }

  /** The vertical cut under the camera's path over time: one column per moment, one row per voxel. */
  function buildSection() {
    const r = R.height, key = T ? `${xKey}|${r.lo}|${r.hi}` : '';
    if (key === sectionKey) return;
    sectionKey = key; section = null;
    if (!T) return;
    const vox = scene.vox, rows = Math.max(1, Math.ceil((r.hi - r.lo) / vox)), thr = meta.occThreshold;
    const cv = document.createElement('canvas'); cv.width = N; cv.height = rows;
    const x = cv.getContext('2d'), im = x.createImageData(N, rows), px = new Uint32Array(im.data.buffer);
    for (let i = 0; i < N; i++) {
      const [qx, qz] = X.xz[i];
      for (let row = 0; row < rows; row++) {
        const o = scene.occAt(qx, r.hi - (row + 0.5) * vox, qz);
        if (o >= thr) { const v = Math.round(74 + 56 * Math.min(1, o / (thr * 8))); px[row * N + i] = 0xff000000 | (Math.min(255, v + 14) << 16) | ((v + 4) << 8) | v; }
      }
    }
    x.putImageData(im, 0, 0);
    section = { canvas: cv, rows, top: r.hi };
  }

  // ---------------------------------------------------------------- lanes

  const lanes = {};
  function lane(name, draw) {
    const wrap = root.querySelector(`[data-lane="${name}"]`), cv = wrap.querySelector('canvas'), ctx = cv.getContext('2d');
    const L = { name, wrap, cv, ctx, H: 0, wanted: false, dot: wrap.querySelector('.dot'),
      yOf: v => { const r = R[name]; return TP + (r.hi - v) / (r.hi - r.lo) * (L.H - TP - BP); },
      vOf: y => { const r = R[name]; return r.hi - (y - TP) / (L.H - TP - BP) * (r.hi - r.lo); },
      paint() { L.wanted = false; if (!W || !L.H) return; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, L.H); draw(L, ctx); },
      want() { if (!L.wanted) { L.wanted = true; requestAnimationFrame(L.paint); } },
      resize() {
        const w = wrap.clientWidth, h = wrap.clientHeight, p = window.devicePixelRatio || 1;
        if (!w || !h || (w === W && h === L.H && p === dpr && cv.width === Math.round(w * p))) return;
        W = w; L.H = h; dpr = p;
        cv.width = Math.round(w * p); cv.height = Math.round(h * p); cv.style.width = `${w}px`; cv.style.height = `${h}px`;
        L.paint(); place();
      } };
    new ResizeObserver(() => requestAnimationFrame(L.resize)).observe(wrap);
    lanes[name] = L;
    return L;
  }
  const wantAll = () => { for (const L of Object.values(lanes)) L.want(); };

  function grid(L, c, unit, minPx = 22) {
    const r = R[L.name], ph = L.H - TP - BP, { step, decimals } = niceStep(ph / (r.hi - r.lo), minPx);
    c.font = FONT; c.textBaseline = 'middle'; c.textAlign = 'right'; c.lineWidth = 1;
    for (let v = Math.ceil(r.lo / step) * step; v <= r.hi + 1e-9; v += step) {
      const y = Math.round(L.yOf(v)) + 0.5, zero = Math.abs(v) < step / 2;
      c.strokeStyle = zero && unit ? C.gridStrong : C.grid;
      c.beginPath(); c.moveTo(PADL, y); c.lineTo(W - PADR, y); c.stroke();
      c.fillStyle = C.textDim;
      if (y > 6 && y < L.H - 5) c.fillText(`${(zero ? 0 : v).toFixed(decimals)}${unit}`, PADL - 6, y);
    }
    c.textAlign = 'left';
  }
  const said = (L, c, text, color = C.textDim, x = PADL + 8) => { c.font = FONT_UI; c.textBaseline = 'middle'; c.textAlign = 'left'; c.fillStyle = color; c.fillText(text, x, L.H / 2); };
  const square = (c, x, y, sel, hot) => {
    const h = sel ? 5.5 : 4.5;
    c.beginPath(); c.rect(Math.round(x - h) + 0.5, Math.round(y - h) + 0.5, 2 * h - 1, 2 * h - 1);
    c.fillStyle = sel ? C.accent : hot ? '#fff' : '#dfe6ee'; c.strokeStyle = 'rgba(0,0,0,0.9)'; c.lineWidth = 1.5; c.fill(); c.stroke();
  };
  const isSel = (track, i) => app.sel?.kind === 'key' && app.sel.track === track && app.sel.index === i;
  const isHot = (L, i) => L.hover?.kind === 'handle' && L.hover.index === i;
  const keyY = (L, track, s, v) => L.yOf(track === 'height' && T.rel ? T.groundUnder(s) + v : v);

  const ruler = lane('ruler', (L, c) => {
    const dur = app.doc?.duration ?? 0;
    if (!(dur > 0)) return;
    const pps = (W - PADL - PADR) / dur, step = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120].find(s => s * pps >= 54) ?? 300, minor = step / (step === 0.25 || step === 2.5 ? 1 : step <= 1 ? 2 : step === 2 ? 2 : 5);
    c.font = FONT; c.textBaseline = 'middle'; c.textAlign = 'left';
    // Labels sit low, under the playhead's cap, and none runs into the end label.
    const LY = L.H - 8, xe = Math.round(xOfU(1)) + 0.5, end = `${round(dur, 2)} s = 0`, endLeft = xe - 5 - c.measureText(end).width - 8;
    for (let t = 0; t <= dur + 1e-9; t += minor) {
      const x = Math.round(xOfU(t / dur)) + 0.5, major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      c.strokeStyle = major ? 'rgba(214,219,228,0.45)' : 'rgba(214,219,228,0.18)';
      c.beginPath(); c.moveTo(x, major ? L.H - 14 : L.H - 5); c.lineTo(x, L.H); c.stroke();
      const label = String(round(t, 2));
      if (major && x + 4 + c.measureText(label).width < endLeft) { c.fillStyle = C.text; c.fillText(label, x + 4, LY); }
    }
    c.strokeStyle = 'rgba(214,219,228,0.45)'; c.beginPath(); c.moveTo(xe, 4); c.lineTo(xe, L.H); c.stroke();
    c.textAlign = 'right'; c.fillStyle = C.textDim; c.fillText(end, xe - 5, LY);
  });

  const height = lane('height', (L, c) => {
    grid(L, c, '');
    if (!T) return said(L, c, 'The camera’s height along the path shows here once there is a path.');
    const r = R.height, x0 = xOfU(0), x1 = xOfU(1), ph = L.H - TP - BP;
    c.save(); c.beginPath(); c.rect(x0, 0, x1 - x0, L.H); c.clip();
    const groundPath = () => { c.beginPath(); c.moveTo(x0, L.yOf(X.ground[0])); for (let i = 1; i <= N; i++) c.lineTo(xOfU(i / N), L.yOf(X.ground[i % N])); };
    groundPath(); c.lineTo(x1, L.H); c.lineTo(x0, L.H); c.closePath(); c.fillStyle = C.earth; c.fill();
    if (section) { c.imageSmoothingEnabled = false; c.drawImage(section.canvas, x0, L.yOf(section.top), x1 - x0, section.rows * scene.vox / (r.hi - r.lo) * ph); }
    groundPath(); c.strokeStyle = C.ground; c.lineWidth = 1.25; c.lineJoin = 'round'; c.stroke();
    c.lineJoin = 'round'; c.lineCap = 'round';
    const line = (a, b) => { c.beginPath(); c.moveTo(xOfU(a / M), L.yOf(T.camY[a % M])); for (let i = a + 1; i <= b; i++) c.lineTo(xOfU(i / M), L.yOf(T.camY[i % M])); c.stroke(); };
    c.strokeStyle = 'rgba(0,0,0,0.75)'; c.lineWidth = 5; line(0, M);
    c.lineWidth = 2.25;
    for (let i = 0; i < M;) { let j = i; while (j < M && app.statusU[j] === app.statusU[i]) j++; c.strokeStyle = app.report ? STATUS[app.statusU[i]] : C.camera; line(i, j); i = j; }
    c.restore();
    curveKeys(app.doc, 'height')?.forEach(([s, v], i) => square(c, xOfS(s), keyY(L, 'height', s, v), isSel('height', i), isHot(L, i)));
  });

  const angleLane = track => lane(track, (L, c) => {
    grid(L, c, '°', 18);
    if (!T) return;
    const edit = editable(track), data = edit ? T.set[track] : T.look[track];
    c.beginPath();
    for (let i = 0; i <= M; i++) { const x = xOfU(i / M), y = clamp(L.yOf(data[i % M]), -4, L.H + 4); if (i) c.lineTo(x, y); else c.moveTo(x, y); }
    c.lineJoin = 'round'; c.strokeStyle = edit ? C.accent : C.readonly; c.lineWidth = edit ? 2 : 1.5; c.stroke();
    if (edit) curveKeys(app.doc, track)?.forEach(([s, v], i) => square(c, xOfS(s), L.yOf(v), isSel(track, i), isHot(L, i)));
  });
  const tilt = angleLane('tilt'), pan = angleLane('pan');

  const zoneParts = z => (z.to > z.from ? [[z.from, z.to]] : [[z.from, 0.99999], [0, z.to]]);
  const speed = lane('speed', (L, c) => {
    if (!T) return;
    const zones = app.doc.speed?.slow ?? [], top = Math.max(2, ...T.speed) * 1.08, yOf = m => L.H - 4 - m / top * (L.H - 8);
    c.strokeStyle = C.grid; c.lineWidth = 1; c.beginPath(); c.moveTo(PADL, Math.round(yOf(1)) + 0.5); c.lineTo(W - PADR, Math.round(yOf(1)) + 0.5); c.stroke();
    c.font = FONT; c.textBaseline = 'middle'; c.textAlign = 'right'; c.fillStyle = C.textDim; c.fillText('×1', PADL - 6, yOf(1));
    zones.forEach((z, i) => {
      const sel = app.sel?.kind === 'slow' && app.sel.index === i, hot = L.hover?.index === i;
      zoneParts(z).forEach(([a, b], part) => {
        const xa = xOfS(a), xb = Math.max(xa + 3, xOfS(b));
        c.fillStyle = sel ? 'rgba(108,182,255,0.30)' : hot ? 'rgba(108,182,255,0.22)' : C.accentSoft; c.fillRect(xa, 3, xb - xa, L.H - 6);
        c.strokeStyle = sel ? C.accent : C.accentLine; c.lineWidth = 1; c.strokeRect(Math.round(xa) + 0.5, 3.5, Math.round(xb - xa) - 1, L.H - 7);
        c.fillStyle = sel ? C.accent : C.accentLine; c.fillRect(xa, 3, 3, L.H - 6); c.fillRect(xb - 3, 3, 3, L.H - 6);
        if (part === 0 && xb - xa > 46) { c.font = FONT; c.textAlign = 'left'; c.fillStyle = C.textStrong; c.fillText(`×${z.factor}`, xa + 8, 10); }
      });
    });
    c.beginPath();
    for (let i = 0; i <= M; i++) { const x = xOfU((i + 0.5) / M), y = yOf(T.speed[i % M]); if (i) c.lineTo(Math.min(x, xOfU(1)), y); else c.moveTo(xOfU(0), y); }
    c.strokeStyle = 'rgba(233,238,246,0.55)'; c.lineWidth = 1.25; c.stroke();
    if (!zones.length) { c.font = FONT_UI; c.textBaseline = 'middle'; c.textAlign = 'left'; c.fillStyle = C.textDim; c.fillText('One steady speed. Double-click here to add a slow stretch.', PADL + 10, 9); }
  });

  const issuesOf = () => { const r = app.report; return r && app.compiled ? [...r.failures.map(f => [f, true]), ...r.warnings.map(f => [f, false])] : []; };
  const spanParts = f => (f.uFrom === undefined ? [] : f.uFrom === 0 && f.uTo === 1 ? [[0, 1]] : f.uTo >= f.uFrom ? [[f.uFrom, f.uTo]] : [[f.uFrom, 1], [0, f.uTo]]);
  const check = lane('check', (L, c) => {
    if (app.blocked) return said(L, c, 'This flight file has problems.', C.fail);
    if (!app.compiled) return app.errors.length ? said(L, c, `Not valid: ${app.errors[0]}`, C.fail) : undefined;
    if (app.checkError) return said(L, c, `The check could not run: ${app.checkError}`, C.fail);
    const r = app.report;
    if (!r) return said(L, c, 'Checking…');
    const half = (L.H - 6) / 2;
    for (const [f, failing] of issuesOf()) {
      const on = f === app.issue, y = failing ? 3 : 3 + half + 1, h = half - 1;
      for (const [a, b] of spanParts(f)) {
        const xa = xOfU(a), w = Math.max(4, xOfU(b) - xa);
        c.globalAlpha = on ? 1 : 0.8; c.fillStyle = failing ? C.fail : C.warn; c.fillRect(xa, y, w, h);
        c.globalAlpha = 1;
        if (on) { c.strokeStyle = '#fff'; c.lineWidth = 1.5; c.strokeRect(xa - 0.5, y - 0.5, w + 1, h + 1); }
      }
    }
    if (r.ok && !r.warnings.length) said(L, c, 'Passes the check', C.ok);
  });

  // ---------------------------------------------------------------- the playhead and the dots

  function place() {
    if (!W) return;
    const u = app.u, x = xOfU(u);
    playhead.style.transform = `translate3d(${x}px,0,0)`;
    const dots = { height: T ? cyc(T.camY, u) : null, tilt: T ? cyc(editable('tilt') ? T.set.tilt : T.look.tilt, u) : null, pan: T ? cyc(editable('pan') ? T.set.pan : T.look.pan, u) : null };
    for (const [name, v] of Object.entries(dots)) {
      const L = lanes[name];
      if (v === null || !L.H || st.mode !== 'path') { L.dot.style.visibility = 'hidden'; continue; }
      L.dot.style.visibility = 'visible';
      L.dot.style.transform = `translate3d(${x}px,${clamp(L.yOf(v), 0, L.H)}px,0)`;
    }
    const s = T ? app.d.sAt(u) : 0, deg = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}°`;
    $('valHeight').textContent = T ? `${T.fn.height(s).toFixed(2)}` : '';
    $('valTilt').textContent = T ? deg(dots.tilt) : '';
    $('valPan').textContent = T ? deg(dots.pan) : '';
  }
  function labels() {
    const doc = app.doc, mode = doc?.look?.mode ?? 'ahead';
    $('subHeight').textContent = !T ? '' : T.rel ? 'above the ground' : 'fixed level';
    const why = mode === 'subject' ? 'from the subject' : mode === 'keys' ? 'from the keys' : '';
    for (const id of ['editTilt', 'editPan']) $(id).style.visibility = T && !editable('tilt') && panSupported() ? 'visible' : 'hidden';
    $('subTilt').textContent = !T ? '' : editable('tilt') ? 'drag to shape' : why || 'read only';
    $('subPan').textContent = !T ? '' : editable('pan') ? 'drag to shape' : why || (panSupported() ? 'read only' : 'not in this build');
    const r = app.report, nf = r?.failures.length ?? 0, nw = r?.warnings.length ?? 0;
    $('valCheck').textContent = !app.compiled ? '' : !r ? '…' : nf ? `${nf} problem${nf === 1 ? '' : 's'}` : nw ? `${nw} warning${nw === 1 ? '' : 's'}` : 'passes';
    $('valCheck').style.color = !r || !app.compiled ? '' : nf ? C.fail : nw ? C.warn : C.ok;
    $('addSlow').disabled = !T || !!app.blocked;
    const veilOn = st.mode === 'fly' || !T;
    veil.hidden = !veilOn;
    veilText.textContent = st.mode === 'fly' ? (T ? 'Flying. The path stays as it is until you add a view, orbit something, or record.' : 'Flying. The timeline fills in when there is a path.') : 'No path yet.';
  }

  // ---------------------------------------------------------------- pointer

  const at = (L, e) => { const r = L.cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const scrub = m => st.seek(uOfX(m.x));
  /**
   * Wire one lane. `hit(m)` says what is under the pointer; `begin(h, m)` returns the drag (or null to scrub);
   * a drag has move(m), and end(moved, cancelled).
   */
  function bind(L, { hit, begin, dbl, cursor }) {
    const cv = L.cv;
    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !app.compiled || st.mode !== 'path') return;
      const m = at(L, e), h = hit ? hit(m) : null;
      cv.setPointerCapture(e.pointerId);
      const d = (h && begin ? begin(h, m) : null) ?? { scrub: true, move: scrub, end() {} };
      drag = { ...d, L, m0: m, moved: false, id: e.pointerId };
      if (drag.scrub) scrub(m);
      L.want();
    });
    cv.addEventListener('pointermove', e => {
      const m = at(L, e);
      if (!drag || drag.L !== L) {
        const h = app.compiled && st.mode === 'path' && hit ? hit(m) : null;
        if (h?.kind !== L.hover?.kind || h?.index !== L.hover?.index) L.want();
        L.hover = h;
        cv.style.cursor = (h && cursor?.(h)) || 'default';
        return;
      }
      if (!drag.scrub && !drag.moved && Math.hypot(m.x - drag.m0.x, m.y - drag.m0.y) <= 3) return;
      drag.moved = true;
      if (!drag.scrub) app.dragging = true;
      drag.move(m);
      L.want();
    });
    const finish = (e, cancelled) => {
      const d = drag;
      if (!d || d.L !== L) return;
      drag = null; app.dragging = false;
      try { cv.releasePointerCapture(d.id); } catch { /* already released */ }
      d.end(d.moved, cancelled);
      if (!d.scrub && d.moved) { fitRanges(); buildSection(); wantAll(); place(); }
    };
    cv.addEventListener('pointerup', e => finish(e, false));
    cv.addEventListener('pointercancel', e => finish(e, true));
    cv.addEventListener('pointerleave', () => { if (!drag && L.hover) { L.hover = null; L.want(); } });
    if (dbl) cv.addEventListener('dblclick', e => { if (app.compiled && st.mode === 'path') dbl(hit ? hit(at(L, e)) : null, at(L, e)); });
    L.cancel = () => finish({}, true);
  }

  /** Dragging on a curve: a handle moves in time and value, the line moves the whole curve, a click on the line adds a handle. */
  function bindCurve(L, track) {
    bind(L, {
      hit(m) {
        if (!editable(track) || m.x < PADL - 8 || m.x > W - PADR + 8) return null;
        const keys = curveKeys(app.doc, track);
        if (keys) {
          let best = -1, bd = 9;
          keys.forEach(([s, v], i) => { const d = Math.hypot(m.x - xOfS(s), m.y - keyY(L, track, s, v)); if (d <= bd) { bd = d; best = i; } });
          if (best >= 0) return { kind: 'handle', index: best };
        }
        const u = uOfX(m.x), lineY = track === 'height' ? L.yOf(cyc(T.camY, u)) : L.yOf(cyc(T.set[track], u));
        return Math.abs(m.y - lineY) <= 6 ? { kind: 'line', s: sOfX(m.x) } : null;
      },
      cursor: h => (h.kind === 'handle' ? 'move' : 'ns-resize'),
      begin(h, m) {
        const start = clone(app.doc), ground = T.groundUnder, rel = track === 'height' && T.rel;
        if (h.kind === 'handle') {
          app.select({ kind: 'key', track, index: h.index });
          return {
            move(p) { const s = sOfX(p.x), r = moveKey(start, track, h.index, s, L.vOf(p.y) - (rel ? ground(s) : 0)); if (r) app.setDoc(r.doc, { transient: true }); },
            end(moved, cancelled) { if (cancelled) app.setDoc(start); else if (moved) app.commit(); },
          };
        }
        return {
          move(p) { app.setDoc(shiftCurve(start, track, L.vOf(p.y) - L.vOf(m.y)), { transient: true }); },
          end(moved, cancelled) {
            if (cancelled) return void app.setDoc(start);
            if (moved) return void app.commit();
            const r = addKey(app.doc, track, h.s);
            if (r) { app.change(() => r.doc); app.select({ kind: 'key', track, index: r.index }); }
          },
        };
      },
      dbl(h) { if (h?.kind === 'handle') { app.change(d => removeKey(d, track, h.index)); app.select(null); } },
    });
  }
  bind(ruler, {});
  bindCurve(height, 'height'); bindCurve(tilt, 'tilt'); bindCurve(pan, 'pan');

  bind(speed, {
    hit(m) {
      if (app.blocked) return null;
      const zones = app.doc.speed?.slow ?? [];
      for (let i = zones.length - 1; i >= 0; i--) for (const [a, b] of zoneParts(zones[i])) {
        const xa = xOfS(a), xb = Math.max(xa + 3, xOfS(b));
        if (m.x < xa - 5 || m.x > xb + 5) continue;
        const nearA = Math.abs(m.x - xa) <= 5 && a === zones[i].from, nearB = Math.abs(m.x - xb) <= 5 && b === zones[i].to;
        return { kind: nearA ? 'from' : nearB ? 'to' : 'body', index: i, grab: m.x - xa, wrapped: a !== zones[i].from };
      }
      return null;
    },
    cursor: h => (h.kind === 'body' ? 'grab' : 'ew-resize'),
    begin(h, m) {
      const start = clone(app.doc), z0 = start.speed.slow[h.index], len = frac(z0.to - z0.from + 1) || 1;
      app.select({ kind: 'slow', index: h.index });
      let axis = h.kind === 'body' ? null : 'x';
      return {
        move(p) {
          axis ??= Math.abs(p.y - m.y) > Math.abs(p.x - m.x) * 1.5 ? 'y' : 'x';
          let next = null;
          if (h.kind === 'from') next = setSlow(start, h.index, { from: sOfX(p.x) });
          else if (h.kind === 'to') next = setSlow(start, h.index, { to: sOfX(p.x) });
          else if (axis === 'y') next = setSlow(start, h.index, { factor: z0.factor * 2 ** ((m.y - p.y) / 40) });
          else if (!h.wrapped) { const from = sOfX(p.x - h.grab); next = setSlow(start, h.index, { from, to: frac(from + len) }); }
          if (next) app.setDoc(next, { transient: true });
        },
        end(moved, cancelled) { if (cancelled) app.setDoc(start); else if (moved) app.commit(); },
      };
    },
    dbl(h, m) { if (!h && !app.blocked) { const r = addSlow(app.doc, sOfX(m.x)); app.change(() => r.doc); app.select({ kind: 'slow', index: r.index }); } },
  });

  bind(check, {
    hit(m) {
      const half = (check.H - 6) / 2;
      for (const [f, failing] of issuesOf()) {
        if ((m.y < 3 + half) !== failing) continue;
        for (const [a, b] of spanParts(f)) { const xa = xOfU(a); if (m.x >= xa - 2 && m.x <= Math.max(xa + 4, xOfU(b)) + 2) return { kind: 'issue', issue: f }; }
      }
      return null;
    },
    cursor: () => 'pointer',
    begin(h) { st.showIssue(h.issue); return { scrub: true, move() {}, end() {} }; },
  });

  // ---------------------------------------------------------------- keeping up

  app.on('doc', () => {
    derive();
    if (!(drag && !drag.scrub)) fitRanges();
    buildSection(); labels(); wantAll(); place();
  });
  app.on('report issue sel', () => { labels(); wantAll(); });
  app.on('mode', () => { labels(); place(); });
  app.on('u', place);

  return {
    cancel() { if (drag) drag.L.cancel(); },
    get dragging() { return !!drag && !drag.scrub; },
    /** Where a time (fraction of the loop) and a value are drawn in a lane, in page pixels. For automated checks of the page. */
    toPage(laneName, u, v) { const L = lanes[laneName], r = L.cv.getBoundingClientRect(); return [r.left + xOfU(u), r.top + (v === undefined ? L.H / 2 : L.yOf(v))]; },
    keyPage(track, index) { const L = lanes[track], r = L.cv.getBoundingClientRect(), [s, v] = curveKeys(app.doc, track)[index]; return [r.left + xOfS(s), r.top + keyY(L, track, s, v)]; },
    linePage(track, u) { const L = lanes[track], r = L.cv.getBoundingClientRect(), v = track === 'height' ? cyc(T.camY, u) : cyc(T.set[track], u); return [r.left + xOfU(u), r.top + L.yOf(v)]; },
    zonePage(index) { const z = app.doc.speed.slow[index], r = speed.cv.getBoundingClientRect(); return { from: [r.left + xOfS(z.from), r.top + speed.H / 2], to: [r.left + xOfS(z.to), r.top + speed.H / 2], y: r.top + speed.H / 2 }; },
    ranges: R,
  };
}
