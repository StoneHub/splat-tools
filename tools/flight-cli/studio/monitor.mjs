// The studio's live monitor: the real splat, drawn in the page by the viewer the recorder uses. See docs/contracts.md,
// "Live monitor". The viewer runs in a same-origin iframe (studio/monitor.html) and is driven directly, not by messages.
//
//   const monitor = createMonitor({ el, splat: { url, flip }, aspect: 1.6 });
//   await monitor.ready;                      // { loadMs, splats, renderer, defaultPose, bbox }
//   monitor.setPose({ p, t, fov });           // draws on the next frame; nothing is drawn while nothing changes
//   const jpeg = await monitor.capture({ width: 480 });
//
// Beyond the contract: monitor.el (the element that holds the picture; the iframe takes no pointer events, so mouse
// and keys stay with the parent page), monitor.defaultPose (the viewer's own opening view, once ready),
// monitor.error (the message while status is 'error'), monitor.reload(), and options
//   pixelRatio: { moving, still, movingPixels }   canvas pixels per CSS pixel while the camera moves and at rest (never
//                                   above the display's own ratio), and the most pixels the canvas may hold while it
//                                   moves. Defaults 1.5, 2 and 1.75 million: see RATIO in monitor.html for the numbers.
//   renderer:   'webgl' (default, what the recorder uses) or 'webgpu'
// and monitor.createInset({ width }): a second, small view of the same splat from another pose (the flight's camera
// while the main view looks from outside). It is a canvas the page places where it likes:
//   const inset = monitor.createInset({ width: 480 });   page.append(inset.el);   inset.setPose({ p, t, fov });
// One copy of the splat serves both views; see INSET in monitor.html for what the second view costs.

const PAGE = new URL('./monitor.html', import.meta.url).href;

export function createMonitor({ el, splat, aspect = 1.6, renderer = 'webgl', pixelRatio = null } = {}) {
  if (!el) throw new Error('createMonitor needs el, the element to fill');
  const listeners = { progress: new Set(), ready: new Set(), error: new Set(), frame: new Set() };
  const fire = (name, data) => { for (const fn of [...listeners[name]]) { try { fn(data); } catch (e) { console.error(`monitor ${name} listener:`, e); } } };

  // ---- the element: a black box holding the iframe and a small overlay for progress and errors
  const root = document.createElement('div');
  root.className = 'flight-monitor';
  root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;background:#000;';
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;' +
    'padding:16px;box-sizing:border-box;color:#e8e8e8;font:13px/1.4 system-ui,-apple-system,sans-serif;text-align:center;pointer-events:none;';
  const text = document.createElement('div');
  text.style.cssText = 'max-width:44ch;';
  text.setAttribute('role', 'status');
  const bar = document.createElement('div');
  bar.style.cssText = 'width:min(220px,60%);height:3px;border-radius:2px;background:rgba(255,255,255,.18);overflow:hidden;';
  const fill = document.createElement('div');
  fill.style.cssText = 'height:100%;width:0;background:#e8e8e8;transition:width .2s linear;';
  bar.append(fill);
  const again = document.createElement('button');
  again.type = 'button';
  again.textContent = 'Try again';
  again.style.cssText = 'pointer-events:auto;font:inherit;color:#111;background:#e8e8e8;border:0;border-radius:6px;padding:6px 14px;cursor:pointer;';
  again.addEventListener('click', () => api.reload());
  overlay.append(text, bar, again);
  root.append(overlay);
  el.append(root);

  let status = 'loading', error = null, pose = null, info = null, frame = null, startedAt = 0, disposed = false, lastAuto = -Infinity, generation = 0;
  let inset = null;                            // { canvas, width, pose, problem }: the second view, when the page asked for one
  const applyInset = () => {
    const m = inner();
    if (!inset || status !== 'ready' || !m) return;
    try {
      if (!m.setInset) throw new Error('the live view page is too old for a second view');
      m.setInset({ canvas: inset.canvas, width: inset.width, pose: inset.pose ?? pose ?? undefined, skipMain: inset.skipMain });
      inset.problem = null;
    } catch (e) { inset.problem = String(e?.message ?? e); }
  };
  let settle, ready = new Promise((ok, no) => { settle = { ok, no }; });
  ready.catch(() => {});                       // a host that only listens for 'error' must not see an unhandled rejection
  const inner = () => { try { return frame?.contentWindow?.__monitor ?? null; } catch { return null; } };

  const show = () => {
    overlay.style.display = status === 'ready' ? 'none' : 'flex';
    overlay.style.background = status === 'error' ? 'rgba(0,0,0,.72)' : 'transparent';
    bar.style.display = status === 'loading' ? '' : 'none';
    again.style.display = status === 'error' && splat?.url ? '' : 'none';
    if (status === 'error') text.textContent = error;
  };
  const setProgress = (p) => {
    const pct = Math.max(0, Math.min(100, Number(p) || 0));
    text.textContent = pct >= 100 ? 'Preparing the splat…' : pct > 0 ? `Loading the splat… ${Math.round(pct)}%` : 'Loading the splat…';
    fill.style.width = `${pct}%`;
  };
  const failWith = (message) => {
    const wasReady = status === 'ready';
    status = 'error'; error = String(message);
    show();
    settle.no(new Error(error));
    fire('error', error);
    // A lost graphics context usually comes back: load the view again, once, on our own.
    if (wasReady && /context was lost/.test(error) && performance.now() - lastAuto > 30000 && !disposed) {
      lastAuto = performance.now();
      setTimeout(() => { if (status === 'error' && !disposed) api.reload(); }, 800);
    }
  };

  function load() {
    const mine = ++generation;
    frame?.remove();
    frame = null; info = null;
    status = 'loading'; error = null;
    setProgress(0); show();
    if (!splat?.url) {
      failWith(`The live view has no splat to show: ${splat?.problem ?? 'the scene pack does not name its source file.'}`);
      return;
    }
    startedAt = performance.now();
    const f = document.createElement('iframe');
    f.title = 'Live view of the splat';
    f.tabIndex = -1;
    f.setAttribute('aria-hidden', 'true');
    f.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0;display:block;pointer-events:none;background:#000;';
    f.__monitorHost = {
      options: { content: splat.url, flip: splat.flip ?? null, renderer, aspect, ratio: pixelRatio?.moving, still: pixelRatio?.still,
        pixels: pixelRatio?.movingPixels > 0 ? pixelRatio.movingPixels / 1e6 : undefined },
      emit(name, data) {
        if (mine !== generation || disposed) return;
        if (name === 'progress') { setProgress(data); fire('progress', data); }
        else if (name === 'frame') fire('frame', data);
        else if (name === 'error') failWith(data);
        else if (name === 'ready') {
          const m = inner();
          m?.setAspect(aspect);
          if (pose) m?.setPose(pose);
          info = { loadMs: Math.round(performance.now() - startedAt), splats: data.splats, renderer: data.renderer, defaultPose: data.defaultPose, bbox: data.bbox };
          status = 'ready'; error = null;
          show();
          applyInset();
          settle.ok(info);
          fire('ready', info);
        }
      },
    };
    f.addEventListener('error', () => { if (mine === generation) failWith('The live view page could not be loaded.'); });
    f.addEventListener('load', () => {            // the page sets __monitor before anything else; without it, this is not our page
      if (mine === generation && status === 'loading' && !inner()) failWith('The live view page could not be loaded (studio/monitor.html is missing from the server).');
    });
    f.src = PAGE;
    root.insertBefore(f, overlay);
    frame = f;
  }

  const api = {
    el: root,
    get ready() { return ready; },
    get status() { return status; },
    get error() { return error; },
    get info() { return info; },
    get pose() { return pose; },
    get defaultPose() { return info?.defaultPose ?? null; },
    get aspect() { return aspect; },
    on(name, fn) {
      if (!listeners[name]) throw new Error(`monitor has no "${name}" event (progress, ready, error, frame)`);
      listeners[name].add(fn);
      return () => listeners[name].delete(fn);
    },
    off(name, fn) { listeners[name]?.delete(fn); },
    /** Flight world, fov horizontal degrees. Cheap: the same pose twice draws nothing. */
    setPose(next) {
      const fov = Number(next?.fov);
      if (!next || !Array.isArray(next.p) || !Array.isArray(next.t) || !(fov > 0 && fov < 180)) throw new Error('setPose needs { p: [x, y, z], t: [x, y, z], fov } with fov in (0, 180)');
      pose = { p: [next.p[0], next.p[1], next.p[2]], t: [next.t[0], next.t[1], next.t[2]], fov };
      inner()?.setPose?.(pose);
    },
    setAspect(a) {
      if (!(a > 0) || !Number.isFinite(a)) return;
      aspect = a;
      inner()?.setAspect?.(a);
    },
    /** { moving, still, movingPixels }: canvas pixels per CSS pixel while the camera moves and at rest, and the pixel budget while it moves. */
    setPixelRatio(r) { pixelRatio = { ...pixelRatio, ...r }; inner()?.setRatio?.(r); },
    stats() {
      const s = status === 'ready' ? inner()?.stats?.() : null;
      return s ?? { fps: 0, pixelRatio: 0, canvas: [0, 0], frames: 0, drawing: false, moving: false, insetFrames: 0, inset: null };
    },
    /** A JPEG of the current pose at the flight's aspect. Rendered off screen, so the picture on screen is not disturbed. */
    async capture({ width = 480, quality = 0.85 } = {}) {
      if (status === 'loading') await ready;
      if (status !== 'ready') throw new Error(error ?? 'the live view is not running');
      return inner().capture({ width, quality });
    },
    /**
     * A second view of the same splat from its own pose. -> { el (a canvas, at the flight's aspect), setPose(pose),
     * setWidth(pixels), problem (why it shows nothing, or null), frames, dispose() }. There is one at a time: asking again
     * replaces it. It is drawn only when its pose changes, and costs nothing while it is still.
     */
    createInset({ width = 480, skipMain = true } = {}) {
      if (inset) api.inset.dispose();
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = Math.round(width / aspect);
      canvas.style.cssText = 'display:block;width:100%;height:100%;background:#000;';
      const mine = inset = { canvas, width, pose: null, problem: status === 'ready' ? null : 'the live view is still loading', skipMain };
      const handle = {
        el: canvas,
        get problem() { return mine.problem; },
        get frames() { return inset === mine && status === 'ready' ? inner()?.insetFrames ?? 0 : 0; },
        setPose(next) {
          const fov = Number(next?.fov);
          if (!next || !Array.isArray(next.p) || !Array.isArray(next.t) || !(fov > 0 && fov < 180)) throw new Error('setPose needs { p: [x, y, z], t: [x, y, z], fov } with fov in (0, 180)');
          mine.pose = { p: [next.p[0], next.p[1], next.p[2]], t: [next.t[0], next.t[1], next.t[2]], fov };
          if (inset === mine && status === 'ready' && !mine.problem) inner()?.setInsetPose?.(mine.pose);
        },
        setWidth(px) { if (px > 0 && Math.round(px) !== mine.width) { mine.width = Math.round(px); if (inset === mine) applyInset(); } },
        dispose() {
          if (inset !== mine) return;
          inset = null; api.inset = null;
          try { inner()?.setInset?.(null); } catch { /* the view is gone */ }
          canvas.remove();
        },
      };
      api.inset = handle;
      applyInset();
      return handle;
    },
    inset: null,
    /** Load the view again from nothing (after an error, or to free GPU memory). The pose and aspect are kept. */
    reload() {
      if (disposed) return ready;
      if (status !== 'loading' || !frame) {
        try { inner()?.destroy?.(); } catch { /* it is going away */ }
        if (status !== 'loading') { ready = new Promise((ok, no) => { settle = { ok, no }; }); ready.catch(() => {}); }
        load();
      }
      return ready;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try { inner()?.destroy?.(); } catch { /* it is going away */ }
      settle.no(new Error('the live view was closed'));
      frame?.remove(); root.remove();
      frame = null;
      for (const set of Object.values(listeners)) set.clear();
      status = 'error'; error = 'the live view was closed';
    },
  };
  load();
  return api;
}
