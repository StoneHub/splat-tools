// Flying the monitor's camera by hand: keyboard, mouse and gamepad into studio/flycore.mjs, and a recorder whose
// samples are what fitFlight reads. See docs/contracts.md, "Flying".
//
//   const fly = createFly({ monitor, scene, input: el, fov: () => 60 });
//   fly.start();   fly.record.start();   ...   const samples = fly.record.stop();   fly.stop();
//
// Keys:    W A S D move, E and Q (or Space and C) up and down, arrow keys look, Shift faster.
// Mouse:   drag on `input` to look, wheel changes the speed.
// Gamepad: left stick moves, right stick looks, right and left triggers go up and down, right bumper faster,
//          A starts and stops recording.
//
// The keyboard acts only while flying is on and the monitor has the user's attention: flying was just started, or
// `input` was the last thing clicked. A click anywhere else, or typing in a field, gives the keys back to the page.
//
// Beyond the contract: fly.margin, fly.attention, fly.gamepad (the pad's name or null), fly.record.samples (the last
// recording), fly.options (feel: look rates, easing) and the 'record' event ({ active, samples }), fired on every
// start and stop, including from the gamepad. 'state' carries the flycore state plus
// { active, recording, samples, speed, collide, attention, blocked, gamepad } and fires whenever any of it changes;
// 'pose' fires with (pose, state) each time the camera moves; 'closed' with { t, distance, samples }.
import { flyStep, poseOf, stateOf, dirOf, approach, shapeAxis, createRecorder, flyDefaults, homePose } from './flycore.mjs';

const MOVE_KEYS = { KeyW: [2, 1], KeyS: [2, -1], KeyD: [0, 1], KeyA: [0, -1], KeyE: [1, 1], Space: [1, 1], KeyQ: [1, -1], KeyC: [1, -1] };
const LOOK_KEYS = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [1, 1], ArrowDown: [1, -1] };
const BOOST_KEYS = new Set(['ShiftLeft', 'ShiftRight']);
const typing = t => !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName ?? ''));

export function createFly({ monitor, scene = null, input = null, fov = () => 60 } = {}) {
  if (!monitor) throw new Error('createFly needs the monitor');
  const el = input ?? monitor.el;
  const defaults = flyDefaults(scene), scale = scene?.scale || 1;
  const options = {
    accel: 5,                    // how fast the speed closes on what is asked, per second
    boost: 3,                    // Shift, or the right bumper
    keyLook: [80, 55],           // degrees a second with the arrow keys: yaw, pitch
    stickLook: [130, 80],        // degrees a second with the right stick pushed home
    lookEase: 9,                 // how fast a key or stick look rate builds and dies, per second
    dragLook: 0.2,               // degrees per pixel of mouse drag at a 60 degree field of view (narrower = finer)
    dragEase: 28,                // a drag is followed this fast, per second: enough to take the steps out of a mouse
    deadzone: 0.12,
    pushThrough: 1.25,           // seconds of leaning on a surface before the camera goes through it
  };
  const listeners = { state: new Set(), pose: new Set(), closed: new Set(), record: new Set() };
  const fire = (name, ...a) => { for (const fn of [...listeners[name]]) { try { fn(...a); } catch (e) { console.error(`fly ${name} listener:`, e); } } };

  let active = false, attention = false, collide = true, speed = defaults.speed, margin = defaults.margin;
  let state = { p: [0, 0, 0], yaw: 0, pitch: 0, v: [0, 0, 0] };
  let raf = 0, lastT = 0, lookRate = [0, 0], drag = null, dragDeg = [0, 0], padA = false, padName = null, lastPose = null, lastSnap = '';
  const keys = new Set();
  let recorder = null, lastSamples = [], recT0 = 0, touchWas = '';

  const snapshot = () => ({ ...state, p: [...state.p], v: [...state.v], active, recording: !!recorder, samples: recorder ? recorder.samples.length : lastSamples.length,
    speed, collide, attention, blocked: !!state.hit, gamepad: padName });
  const announce = (force = false) => {
    const s = snapshot(), key = JSON.stringify(s);
    if (!force && key === lastSnap) return;
    lastSnap = key;
    fire('state', s);
  };
  const show = () => {
    const pose = poseOf(state, Number(fov()) || 60);
    if (lastPose && pose.fov === lastPose.fov && pose.p.every((v, i) => v === lastPose.p[i]) && pose.t.every((v, i) => v === lastPose.t[i])) return;
    lastPose = pose;
    monitor.setPose(pose);
    fire('pose', pose, state);
  };

  // ---- input
  const releaseAll = () => { keys.clear(); if (drag) { try { el.releasePointerCapture(drag.id); } catch { /* gone */ } drag = null; } };
  const onKey = (e) => {
    const down = e.type === 'keydown';
    if (!down) { if (keys.delete(e.code) && !BOOST_KEYS.has(e.code)) e.preventDefault(); return; }      // Space must not press a focused button
    if (!active || !attention || typing(e.target)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) { keys.clear(); return; }      // a shortcut, not flying (and its keyup may never come)
    if (!(e.code in MOVE_KEYS) && !(e.code in LOOK_KEYS) && !BOOST_KEYS.has(e.code)) return;
    if (!BOOST_KEYS.has(e.code)) e.preventDefault();                         // Space and the arrows must not scroll the page
    keys.add(e.code);
  };
  const onDocDown = (e) => {
    const inside = el.contains(e.target);
    if (inside !== attention) { attention = inside; if (!inside) keys.clear(); announce(); }
  };
  const onDown = (e) => {
    if (!active || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (typing(document.activeElement)) document.activeElement.blur();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    try { el.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    e.preventDefault();                                                      // no text selection while dragging
  };
  const onMove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const k = options.dragLook * (Number(fov()) || 60) / 60;
    dragDeg[0] += (e.clientX - drag.x) * k; dragDeg[1] -= (e.clientY - drag.y) * k;
    drag.x = e.clientX; drag.y = e.clientY;
  };
  const onUp = (e) => { if (drag && e.pointerId === drag.id) { try { el.releasePointerCapture(drag.id); } catch { /* gone */ } drag = null; } };
  const onWheel = (e) => {
    if (!active) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    api.setSpeed(speed * Math.exp(-Math.max(-200, Math.min(200, dy)) * 0.002));
  };
  const onBlur = () => releaseAll();
  const onVisibility = () => { if (document.hidden) releaseAll(); };

  const readPad = () => {
    let pad = null;
    try { for (const g of navigator.getGamepads?.() ?? []) if (g && g.connected && g.mapping === 'standard') { pad = g; break; } } catch { /* not allowed here */ }
    if (!pad) { if (padName !== null) { padName = null; padA = false; } return null; }
    padName = pad.id;
    const ax = i => pad.axes[i] ?? 0, btn = i => pad.buttons[i]?.value ?? 0, dz = options.deadzone;
    const a = btn(0) > 0.5;
    if (a && !padA) { if (recorder) api.record.stop(); else api.record.start(); }
    padA = a;
    return {
      move: [shapeAxis(ax(0), dz, 1.5), shapeAxis(btn(7), 0.05, 1) - shapeAxis(btn(6), 0.05, 1), -shapeAxis(ax(1), dz, 1.5)],
      look: [shapeAxis(ax(2), dz, 2) * options.stickLook[0], -shapeAxis(ax(3), dz, 2) * options.stickLook[1]],
      boost: btn(5),
    };
  };

  // ---- the loop: one step of flycore per animation frame
  const frame = (now) => {
    if (!active) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, Math.max(0, (now - lastT) / 1000));
    lastT = now;
    if (dt <= 0) return;
    const move = [0, 0, 0], want = [0, 0];
    let boost = 0;
    if (attention) {
      for (const code of keys) {
        if (code in MOVE_KEYS) move[MOVE_KEYS[code][0]] += MOVE_KEYS[code][1];
        else if (code in LOOK_KEYS) want[LOOK_KEYS[code][0]] += LOOK_KEYS[code][1] * options.keyLook[LOOK_KEYS[code][0]];
        else if (BOOST_KEYS.has(code)) boost = 1;
      }
    }
    const pad = readPad();
    if (pad) { for (let i = 0; i < 3; i++) move[i] += pad.move[i]; want[0] += pad.look[0]; want[1] += pad.look[1]; boost = Math.max(boost, pad.boost); }
    // keys and stick: the turn rate builds and dies smoothly. A drag is followed closely, a little behind the hand.
    const look = [0, 0], share = 1 - Math.exp(-options.dragEase * dt);
    for (let i = 0; i < 2; i++) {
      lookRate[i] = approach(lookRate[i], want[i], dt, options.lookEase);
      if (want[i] === 0 && Math.abs(lookRate[i]) < 0.02) lookRate[i] = 0;
      let turn = dragDeg[i] * share;
      if (!drag && Math.abs(dragDeg[i]) < 0.005) turn = dragDeg[i];
      dragDeg[i] -= turn;
      look[i] = lookRate[i] + turn / dt;
    }
    state = flyStep(state, { move, look, boost }, dt, collide ? scene : null, { speed, margin: collide ? margin : 0, accel: options.accel, boost: options.boost, pushThrough: options.pushThrough });
    show();
    if (recorder) {
      const closed = recorder.push((now - recT0) / 1000, state);
      if (closed) fire('closed', closed);
      if (recorder.full) api.record.stop();
    }
    announce();
  };

  const record = {
    get active() { return !!recorder; },
    /** The last finished recording (or the one in progress): [{ t, p, d }, ...]. */
    get samples() { return recorder ? recorder.samples : lastSamples; },
    start() {
      if (!active) api.start();
      attention = true;
      recorder = createRecorder({ hz: 30, scale, near: defaults.near, far: defaults.far });
      recT0 = lastT;                                // the frame time this state belongs to
      recorder.push(0, state);
      fire('record', { active: true, samples: recorder.samples });
      announce();
    },
    /** @returns {{ t: number, p: number[], d: number[] }[]} the samples, ready for fitFlight */
    stop() {
      if (!recorder) return lastSamples;
      lastSamples = recorder.samples;
      recorder = null;
      fire('record', { active: false, samples: lastSamples });
      announce();
      return lastSamples;
    },
  };

  const api = {
    record, options,
    get active() { return active; },
    get attention() { return attention; },
    set attention(v) { attention = !!v && active; if (!attention) keys.clear(); announce(); },
    get state() { return state; },
    get gamepad() { return padName; },
    get speed() { return speed; },
    set speed(v) { api.setSpeed(v); },
    setSpeed(v) {
      if (!(v > 0) || !Number.isFinite(v)) return speed;
      speed = Math.max(0.004 * scale, Math.min(1.5 * scale, v));
      announce();
      return speed;
    },
    get collide() { return collide; },
    set collide(v) { collide = !!v; announce(); },
    get margin() { return margin; },
    set margin(v) { if (v >= 0 && Number.isFinite(v)) margin = v; },
    /** A good place to start in this scene (flycore's homePose), or the viewer's own opening view without a scene. */
    home() { return scene?.meta?.bounds ? homePose(scene, Number(fov()) || 60) : monitor.defaultPose; },
    /** Take the monitor's camera, from `pose` (default: where the monitor is now; before it has been anywhere, home()). */
    start(pose = null) {
      const from = pose ?? monitor.pose ?? api.home();
      if (from) state = stateOf(from);
      attention = true;
      lookRate = [0, 0]; dragDeg = [0, 0]; lastPose = null;
      if (!active) {
        active = true;
        window.addEventListener('keydown', onKey); window.addEventListener('keyup', onKey);
        window.addEventListener('blur', onBlur); document.addEventListener('visibilitychange', onVisibility);
        document.addEventListener('pointerdown', onDocDown, true);
        el.addEventListener('pointerdown', onDown); el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp); el.addEventListener('pointercancel', onUp);
        el.addEventListener('wheel', onWheel, { passive: false });
        touchWas = el.style.touchAction; el.style.touchAction = 'none';
        scene?.distanceField?.();                    // built once, here, rather than as a hitch on the first move
        lastT = performance.now();
        raf = requestAnimationFrame(frame);
      }
      show();
      announce(true);
    },
    stop() {
      if (!active) return;
      if (recorder) record.stop();
      active = false; attention = false;
      cancelAnimationFrame(raf);
      releaseAll();
      state = { ...state, v: [0, 0, 0], hit: false, push: 0 };
      window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur); document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('pointerdown', onDocDown, true);
      el.removeEventListener('pointerdown', onDown); el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp); el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('wheel', onWheel);
      el.style.touchAction = touchWas;
      announce(true);
    },
    on(name, fn) {
      if (!listeners[name]) throw new Error(`fly has no "${name}" event (state, pose, closed, record)`);
      listeners[name].add(fn);
      return () => listeners[name].delete(fn);
    },
    off(name, fn) { listeners[name]?.delete(fn); },
    /** The look direction now. */
    get dir() { return dirOf(state); },
  };
  return api;
}
