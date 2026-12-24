// STAND-IN for studio/fly.mjs (docs/contracts.md, "Flying"), used only until the real one is there or when the page
// is opened with ?standin=fly. The same interface, a minimal keyboard mover: W A S D, Q and E, arrow keys or a mouse
// drag to look, Shift faster. No gamepad, no momentum.
const RAD = Math.PI / 180;
export const dirOf = s => { const cp = Math.cos(s.pitch * RAD); return [Math.sin(s.yaw * RAD) * cp, Math.sin(s.pitch * RAD), -Math.cos(s.yaw * RAD) * cp]; };
export const poseOf = (s, fov) => { const d = dirOf(s); return { p: [...s.p], t: [s.p[0] + d[0], s.p[1] + d[1], s.p[2] + d[2]], fov }; };
export function stateFromPose(pose) {
  const d = [pose.t[0] - pose.p[0], pose.t[1] - pose.p[1], pose.t[2] - pose.p[2]], l = Math.hypot(...d) || 1;
  return { p: [...pose.p], yaw: Math.atan2(d[0], -d[2]) / RAD, pitch: Math.asin(Math.max(-1, Math.min(1, d[1] / l))) / RAD, v: [0, 0, 0] };
}

export function createFly({ monitor, scene, input, fov = () => 60 }) {
  const listeners = new Map(), keys = new Set();
  const emit = (evt, v) => { for (const fn of listeners.get(evt) ?? []) fn(v); };
  let state = { p: [0, 0, 0], yaw: 0, pitch: 0, v: [0, 0, 0] }, active = false, raf = 0, last = 0, drag = null;
  let samples = null, t0 = 0, closedSaid = false, far = false;
  const fly = {
    standin: true,
    speed: 0.08 * scene.scale, collide: true,
    get active() { return active; },
    get state() { return state; },
    setSpeed(v) { if (v > 0) fly.speed = v; },
    on(evt, fn) { for (const e of evt.split(' ')) { if (!listeners.has(e)) listeners.set(e, []); listeners.get(e).push(fn); } return fly; },
    start(pose) {
      const from = pose ?? monitor.pose;
      if (from) state = stateFromPose(from);
      if (active) return;
      active = true; last = performance.now();
      raf = requestAnimationFrame(tick);
      monitor.setPose(poseOf(state, fov()));
    },
    stop() { active = false; cancelAnimationFrame(raf); keys.clear(); drag = null; },
    record: {
      get active() { return !!samples; },
      start() { samples = []; t0 = performance.now(); closedSaid = false; far = false; push(); },
      stop() { const out = samples ?? []; samples = null; return out; },
    },
    dispose() { fly.stop(); for (const [t, e, f] of bound) t.removeEventListener(e, f); },
  };
  const push = () => samples.push({ t: (performance.now() - t0) / 1000, p: [...state.p], d: dirOf(state) });
  function tick(now) {
    if (!active) return;
    raf = requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const k = c => (keys.has(c) ? 1 : 0);
    const mv = [k('KeyD') - k('KeyA'), k('KeyE') + k('Space') - k('KeyQ') - k('KeyC'), k('KeyW') - k('KeyS')];
    const lk = [k('ArrowRight') - k('ArrowLeft'), k('ArrowUp') - k('ArrowDown')];
    let moved = false;
    if (lk[0] || lk[1]) { state.yaw += lk[0] * 70 * dt; state.pitch = Math.max(-85, Math.min(85, state.pitch + lk[1] * 50 * dt)); moved = true; }
    if (mv[0] || mv[1] || mv[2]) {
      const y = state.yaw * RAD, f = [Math.sin(y), 0, -Math.cos(y)], r = [Math.cos(y), 0, Math.sin(y)];
      const step = fly.speed * (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1) * dt;
      const next = [state.p[0] + (r[0] * mv[0] + f[0] * mv[2]) * step, state.p[1] + mv[1] * step, state.p[2] + (r[2] * mv[0] + f[2] * mv[2]) * step];
      const margin = 0.012 * scene.scale;
      if (!fly.collide || scene.clearance(next) >= margin || scene.clearance(next) > scene.clearance(state.p)) { state.p = next; moved = true; }
    }
    if (moved || drag?.moved) {
      if (drag) drag.moved = false;
      monitor.setPose(poseOf(state, fov()));
      emit('state', state); emit('pose', monitor.pose);
    }
    if (samples) {
      push();
      const a = samples[0].p, d = Math.hypot(state.p[0] - a[0], state.p[1] - a[1], state.p[2] - a[2]);
      if (d > 0.08 * scene.scale) far = true;
      if (far && !closedSaid && d < 0.025 * scene.scale) { closedSaid = true; emit('closed', { gap: d }); }
    }
  }
  const typing = e => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName ?? '');
  const MOVE = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyC', 'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'ShiftLeft', 'ShiftRight']);
  const bound = [
    [window, 'keydown', e => { if (active && !typing(e) && !e.metaKey && !e.ctrlKey && MOVE.has(e.code)) { keys.add(e.code); e.preventDefault(); } }],
    [window, 'keyup', e => keys.delete(e.code)],
    [window, 'blur', () => keys.clear()],
    [input, 'pointerdown', e => { if (!active || e.button !== 0) return; drag = { x: e.clientX, y: e.clientY, moved: false }; input.setPointerCapture?.(e.pointerId); }],
    [input, 'pointermove', e => {
      if (!drag) return;
      state.yaw += (e.clientX - drag.x) * 0.18; state.pitch = Math.max(-85, Math.min(85, state.pitch - (e.clientY - drag.y) * 0.18));
      drag.x = e.clientX; drag.y = e.clientY; drag.moved = true;
    }],
    [input, 'pointerup', () => { drag = null; }],
    [input, 'pointercancel', () => { drag = null; }],
  ];
  for (const [t, e, f] of bound) t.addEventListener(e, f);
  return fly;
}
