// The rough monitor: the same interface as studio/monitor.mjs (docs/contracts.md, "Live monitor"), drawn from the
// scene pack's point cache by src/preview/points.mjs. It is the stand-in while the real monitor is missing, and the
// fallback when a scene has no splat file to show or the splat cannot be drawn in this browser.
import { renderPoints } from '../../src/preview/points.mjs';

export function createMonitor({ el, scene, aspect = 1.6, width = 560 }) {
  const listeners = new Map(), cv = document.createElement('canvas'), ctx = cv.getContext('2d');
  cv.style.cssText = 'position:absolute;display:block;background:#000;image-rendering:auto';
  el.append(cv);
  let pose = null, dirty = false, raf = 0, disposed = false, ratio = aspect, times = [];
  const emit = (evt, v) => { for (const fn of listeners.get(evt) ?? []) fn(v); };
  function layout() {
    const W = el.clientWidth, H = el.clientHeight;
    if (!W || !H) return;
    const w = Math.min(W, H * ratio), h = w / ratio;
    cv.style.left = `${(W - w) / 2}px`; cv.style.top = `${(H - h) / 2}px`; cv.style.width = `${w}px`; cv.style.height = `${h}px`;
    const ph = Math.max(2, Math.round(width / ratio / 2) * 2);
    if (cv.width !== width || cv.height !== ph) { cv.width = width; cv.height = ph; want(); }
  }
  function draw() {
    raf = 0;
    if (disposed || !dirty || !pose) return;
    dirty = false;
    const out = renderPoints(scene, pose, { width: cv.width, height: cv.height });
    ctx.putImageData(new ImageData(out.rgba, cv.width, cv.height), 0, 0);
    const now = performance.now();
    times.push(now); while (times.length && now - times[0] > 1000) times.shift();
    emit('frame', { pose });
  }
  const want = () => { dirty = true; if (!raf && !disposed) raf = requestAnimationFrame(draw); };
  const ro = new ResizeObserver(layout);
  ro.observe(el);
  layout();
  const info = { loadMs: 0, splats: scene.points ? scene.points.byteLength >> 4 : 0, renderer: 'points' };
  const monitor = {
    rough: true,
    ready: Promise.resolve(info),
    status: 'ready',
    on(evt, fn) { for (const e of evt.split(' ')) { if (!listeners.has(e)) listeners.set(e, []); listeners.get(e).push(fn); } return monitor; },
    setPose(p) { pose = { p: [...p.p], t: [...p.t], fov: p.fov ?? 60 }; want(); },
    get pose() { return pose; },
    setAspect(a) { if (a > 0 && a !== ratio) { ratio = a; layout(); want(); } },
    stats: () => ({ fps: times.length, pixelRatio: 1, canvas: [cv.width, cv.height] }),
    capture({ width: w = 480 } = {}) {
      return new Promise((ok, no) => {
        if (!pose) return no(new Error('there is no picture yet'));
        if (dirty) { cancelAnimationFrame(raf); raf = 0; draw(); }
        const c = document.createElement('canvas');
        c.width = Math.round(w); c.height = Math.max(2, Math.round(w / ratio));
        c.getContext('2d').drawImage(cv, 0, 0, c.width, c.height);
        c.toBlob(b => (b ? ok(b) : no(new Error('the picture could not be encoded'))), 'image/jpeg', 0.85);
      });
    },
    dispose() { disposed = true; cancelAnimationFrame(raf); ro.disconnect(); cv.remove(); },
  };
  queueMicrotask(() => { emit('progress', 100); emit('ready', info); });
  return monitor;
}
