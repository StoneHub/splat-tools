// The scrubber shared by every view, the play button, and the rough preview frame drawn from the point cache.
import { renderPoints } from '../src/preview/points.mjs';
import { clamp, frac } from './geom.mjs';
import { STATUS_COLOR } from './mapview.mjs';

export const clock = s => (s < 10 ? s.toFixed(1) : s.toFixed(1));

export function createTimeline(app, els) {
  const cv = els.canvas, ctx = cv.getContext('2d'), PAD = 10;
  let W = 0, H = 0, dpr = 1, wanted = false, dragging = false;
  const xOf = u => PAD + u * (W - 2 * PAD), uOf = x => clamp((x - PAD) / (W - 2 * PAD), 0, 0.99999);
  const want = () => { if (!wanted) { wanted = true; requestAnimationFrame(draw); } };

  function draw() {
    wanted = false;
    if (!W) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const y = Math.round(H / 2), dur = app.doc?.duration ?? 0, r = app.report;
    ctx.fillStyle = '#2a303c'; ctx.fillRect(PAD, y - 3, W - 2 * PAD, 6);
    if (dur > 0) {                                           // a tick each second
      ctx.fillStyle = 'rgba(215,222,235,0.35)';
      const every = dur > 40 ? 5 : 1;
      for (let s = 0; s <= dur; s += every) ctx.fillRect(Math.round(xOf(s / dur)), y + 6, 1, s % 5 === 0 ? 6 : 3);
    }
    const band = (f, color, tall) => {
      if (f.uFrom === undefined) return;
      const h = tall ? 12 : 8, part = (a, b) => ctx.fillRect(xOf(a), y - h / 2, Math.max(3, xOf(b) - xOf(a)), h);
      ctx.fillStyle = color;
      if (f.uFrom === 0 && f.uTo === 1) part(0, 1); else if (f.uTo >= f.uFrom) part(f.uFrom, f.uTo); else { part(f.uFrom, 1); part(0, f.uTo); }
    };
    if (r && app.compiled) {
      for (const f of r.warnings) band(f, STATUS_COLOR[1], f === app.issue);
      for (const f of r.failures) band(f, STATUS_COLOR[2], f === app.issue);
    }
    if (app.compiled) {
      const x = xOf(app.u);
      ctx.fillStyle = '#fff'; ctx.fillRect(Math.round(x) - 1, 3, 2, H - 6);
      ctx.beginPath(); ctx.arc(x, y, 6, 0, 7); ctx.fillStyle = '#fff'; ctx.strokeStyle = '#1f6feb'; ctx.lineWidth = 2.5; ctx.fill(); ctx.stroke();
    }
    els.time.textContent = app.compiled ? `${clock(app.u * dur)} s of ${clock(dur)} s` : '';
  }
  function resize() {
    const r = cv.parentElement.getBoundingClientRect(), w = Math.max(60, Math.floor(r.width)), h = Math.max(20, Math.floor(r.height));
    if (w === W && h === H && dpr === (window.devicePixelRatio || 1)) return;
    W = w; H = h; dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.width = `${W}px`; cv.style.height = `${H}px`;
    draw();
  }
  const scrub = e => { if (!app.compiled) return; const r = cv.getBoundingClientRect(); app.setPlaying(false); app.setU(uOf(e.clientX - r.left)); };
  cv.addEventListener('pointerdown', e => { if (e.button !== 0) return; dragging = true; cv.setPointerCapture(e.pointerId); scrub(e); });
  cv.addEventListener('pointermove', e => { if (dragging) scrub(e); });
  const end = e => { dragging = false; try { cv.releasePointerCapture(e.pointerId); } catch { /* already released */ } };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);

  // play: the loop at the flight's own duration
  let t0 = 0, u0 = 0;
  const tick = now => {
    if (!app.playing) return;
    if (!app.compiled) { app.setPlaying(false); return; }
    app.setU(frac(u0 + (now - t0) / 1000 / app.doc.duration));
    requestAnimationFrame(tick);
  };
  app.on('play', () => {
    els.play.textContent = app.playing ? 'Pause' : 'Play';
    els.play.setAttribute('aria-pressed', String(app.playing));
    if (app.playing) { t0 = performance.now(); u0 = app.u; requestAnimationFrame(tick); }
  });
  els.play.addEventListener('click', () => app.setPlaying(!app.playing && !!app.compiled));
  app.on('doc', () => { els.play.disabled = !app.compiled; if (app.playing) { t0 = performance.now(); u0 = app.u; } want(); });
  app.on('u report issue', want);
  new ResizeObserver(() => requestAnimationFrame(resize)).observe(cv.parentElement);   // a frame later: see the note in mapview.mjs
}

export function createPreview(app, els) {
  const cv = els.canvas, ctx = cv.getContext('2d');
  let wanted = false, lastMs = 0;
  const want = () => { if (!wanted) { wanted = true; requestAnimationFrame(render); } };
  function render() {
    wanted = false;
    const c = app.compiled, w = 480, h = c ? Math.max(120, Math.round(w / c.aspect / 2) * 2) : 300;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    els.wrap.style.aspectRatio = `${w} / ${h}`;
    if (!c) {
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
      els.caption.textContent = 'Rough preview: appears when there is a path';
      return;
    }
    const t0 = performance.now(), out = renderPoints(app.scene, c.pose(app.u), { width: w, height: h });
    ctx.putImageData(new ImageData(out.rgba, w, h), 0, 0);
    lastMs = performance.now() - t0;
    els.caption.textContent = `Rough preview from the point cloud, at ${clock(app.u * c.duration)} s`;
  }
  app.on('doc u', want);
  return { stats: () => ({ previewMs: lastMs }) };
}
