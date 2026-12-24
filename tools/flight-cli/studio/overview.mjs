// The studio's 3D overview: the live splat seen from outside with an orbit camera, the flight drawn over it, and the
// flight shaped by dragging what is drawn. See docs/contracts.md, "Studio".
//
//   const overview = createOverview({ monitor, app, el });   // el: an element the page puts exactly over the monitor's picture
//   overview.start(); overview.stop(); overview.active
//   overview.on('state', fn)                 // fn({ active, hover, dragging, selected, hint, note })
//   overview.frame('scene' | 'path')         // put the whole scene, or the path, in view (clear of the inset);
//                                            // frame('path', { subject: true }) takes in what the camera looks at too
//   overview.camera                          // { target: [x, y, z], yaw, pitch, distance }, settable
//   overview.inset                           // { el, mode, visible, setRect({ left, top, width } | null) }: the flight camera's own view
//
// While it is active it gives the monitor the orbit camera's pose and draws on a canvas in `el` with that same pose,
// so the drawing sits on the splat. Poses that anything else gives the monitor meanwhile are held and applied on stop().
//
// What the pointer does (nothing needs a modifier key):
//   empty space   drag: orbit.  wheel, two-finger scroll or pinch: zoom toward the pointer.  right-drag (or Shift-drag,
//                 or two fingers on a touch screen): pan.  double-click: centre on what is under the pointer.
//   a point       drag: move it level, at its own height.  the diamond above it, or its stem: drag its height.
//                 click: select; then Delete, or the small x beside it, removes it.
//   the path      click: add a point there.  press and drag along it: move the playhead.
//   the camera    (the small pyramid at the playhead) drag: move the playhead.
//   look target   drag: move it level.  its diamond or stem: its height.
//   circle track  the square at the centre moves the circle; the handle where the loop starts sets the radius.
// Every drag changes the flight as it goes (app.setDoc(doc, { transient: true })) and is one undo step (app.commit()).
//
// Also here, beyond the contract: overview.dragMode ('orbit' | 'pan': what a plain drag on empty space does, for a
// page that wants a visible pan button), overview.removeSelected(), overview.pose, and for automated checks
// overview.items() and overview.project(point).
import { clone, heightFn } from '../editor/flightdoc.mjs';
import { clamp, frac, round } from '../editor/geom.mjs';
import {
  orbitPose, orbitBy, zoomAbout, panBy, fitDistance, tidyOrbit, viewOf, pictureRect, project, screenRay, rayPlaneY, rayToVertical,
  clipSegment, frustumCorners, pick, nearestOnLoop, pointFractionsOf, heightAnchors, ensureHandles, setHeightAt, movePoint, insertPoint, removePoint,
  moveCircle, setCircleRadius,
} from './overviewmath.mjs';

const STATUS = ['#3ddc84', '#ffb020', '#ff4d4f'];      // the check: fine, warning, failure
const LOOK = '#5ad1ff', ACCENT = '#4da3ff', N = 256;   // N: samples of the path that are drawn
const HINTS = {
  none: 'Drag to orbit · scroll to zoom · right-drag to pan · double-click to centre',
  pan: 'Drag to pan · scroll to zoom · double-click to centre',
  point: 'Drag to move this point · drag the diamond for its height · Delete removes it',
  grip: 'Drag up or down to set the height here',
  stem: 'Drag up or down to set the height here',
  path: 'Click to add a point · drag along the path to move the playhead',
  pathCircle: 'Click or drag to move the playhead',
  frustum: 'The camera at the playhead · drag it along the path',
  target: 'What the camera looks at · drag to move it · drag the diamond for its height',
  targetGrip: 'Drag up or down to set the height of what the camera looks at',
  targetStem: 'Drag up or down to set the height of what the camera looks at',
  targetAway: 'What the camera looks at is out of the picture · click to bring it into view',
  centre: 'Drag to move the circle',
  radius: 'Drag to make the circle wider or tighter',
  del: 'Remove this point',
  blocked: 'This flight file has problems, so it cannot be changed here. Drag to orbit · scroll to zoom',
  empty: 'There is no path yet. Drag to orbit · scroll to zoom · right-drag to pan',
};

export function createOverview({ monitor, app, el, fov = 50, inset: wantInset = true, hints = true, occlusion = true } = {}) {
  if (!monitor || !app || !el) throw new Error('createOverview needs { monitor, app, el }');
  const scene = app.scene, scale = scene.scale ?? 1;
  const LIMITS = { minDistance: 0.01 * scale, maxDistance: 30 * scale };
  const listeners = { state: new Set() };
  const canvas = document.createElement('canvas');
  canvas.className = 'flight-overview';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:none;touch-action:none;outline:none;user-select:none;-webkit-user-select:none;';
  canvas.setAttribute('aria-label', 'The flight path over the scene. Drag to orbit; drag a point to move it.');
  el.append(canvas);
  const ctx = canvas.getContext('2d');

  let active = false, cam = null, raf = 0, anim = null, dragMode = 'orbit';
  let view = null, rect = { x: 0, y: 0, w: 1, h: 1 }, geo = null, items = [], pathPx = [];
  let hover = null, drag = null, note = null, noteTimer = 0, lastState = '';
  const real = () => monitor.current ?? monitor;
  const aspect = () => { const a = monitor.aspect ?? real()?.aspect; return a > 0 ? a : 1.6; };
  const canEdit = () => !app.blocked && !!app.compiled;
  const isPoints = () => Array.isArray(app.doc?.track?.points);

  // ---------------------------------------------------------------- the monitor is ours while we are active
  let theirSetPose = null, held = null;
  const hold = () => {
    if (theirSetPose) return;
    held = null;
    try { theirSetPose = monitor.setPose; monitor.setPose = p => { held = p; }; } catch { theirSetPose = null; }
  };
  const release = () => { if (theirSetPose) { try { monitor.setPose = theirSetPose; } catch { /* a frozen object: nothing was replaced */ } theirSetPose = null; } };
  const send = pose => { try { (theirSetPose ?? monitor.setPose).call(monitor, pose); } catch (e) { console.error('overview:', e); } };

  // ---------------------------------------------------------------- what is drawn, in the flight's world
  const groundAt = (x, z) => { const g = scene.groundAt(x, z); return Number.isFinite(g) ? g : scene.lo[1]; };
  function rebuild() {
    const d = app.d, c = app.compiled, doc = app.doc;
    if (!d || !c) { geo = null; return; }
    const K = d.sPts.length, at = s => c.poseAtS(frac(s)).p;
    const pts = isPoints() ? doc.track.points : null, pointS = pts ? pointFractionsOf(pts) : null, anchors = heightAnchors(doc, pointS);
    const P = Array.from({ length: N }, (_, i) => d.sPts[Math.floor(i * K / N)]);
    let meanY = 0;
    for (const q of P) meanY += q.p[1] / N;
    geo = {
      P: P.map(q => q.p), G: P.map((q, i) => [q.p[0], d.groundRaw[Math.floor(i * K / N)], q.p[2]]), look: P.map(q => q.t),
      pointS, anchors, meanY,
      points: pts ? pts.map((p, i) => [p[0], at(pointS[i])[1], p[1]]) : null,
      anchorW: pts ? null : anchors.map(at),
      circle: doc.track.circle ? { centre: [doc.track.circle.center[0], meanY, doc.track.circle.center[1]], start: at(0) } : null,
      target: doc.look?.mode === 'subject' ? [...doc.look.target] : null,
    };
    for (const g of geo.G) if (!Number.isFinite(g[1])) g[1] = scene.lo[1];
  }
  /** Is a place hidden behind something solid, seen from the orbit camera? (The scene's coarse solid map, not the splat.) */
  const hiddenAt = P => {
    if (!occlusion) return false;
    const d = [P[0] - view.p[0], P[1] - view.p[1], P[2] - view.p[2]], dist = Math.hypot(d[0], d[1], d[2]) - 2.5 * scene.vox;
    return dist > 0 && Number.isFinite(scene.raycast(view.p, d, dist));
  };

  // ---------------------------------------------------------------- drawing
  function size() {
    const w = el.clientWidth, h = el.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.max(1, Math.round(w * dpr)), ch = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    rect = pictureRect(Math.max(1, w), Math.max(1, h), aspect());
    return dpr;
  }
  const near = z => clamp(cam.distance / z, 0.55, 1.9);      // nearer things are drawn larger
  const line = (a, b, style, width, dash = null) => {
    if (!a || !b) return;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = style; ctx.lineWidth = width; ctx.setLineDash(dash ?? []); ctx.stroke(); ctx.setLineDash([]);
  };
  const seg = (A, B, style, width, dash) => { const c = clipSegment(view, A, B); if (c) line(c[0], c[1], style, width, dash); return c; };
  const disc = (x, y, r, fill, stroke = null, width = 1.5) => {
    ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
  };
  const diamond = (x, y, r, fill, stroke) => {
    ctx.beginPath(); ctx.moveTo(x, y - r); ctx.lineTo(x + r * 0.8, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r * 0.8, y); ctx.closePath();
    ctx.fillStyle = fill; ctx.fill(); ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.stroke();
  };
  const is = (h, kind, index) => !!h && h.kind === kind && (index === undefined || h.index === index);
  const hot = (kind, index) => is(drag?.hit, kind, index) || (!drag && is(hover, kind, index));

  function drawShadow() {
    const g = geo.G.map(q => project(view, q));
    for (const [style, width, dash] of [['rgba(0,0,0,0.45)', 3, null], ['rgba(255,255,255,0.3)', 1, [3, 5]]]) {
      ctx.beginPath();
      for (let i = 0; i < N; i++) { const a = g[i], b = g[(i + 1) % N]; if (a && b) { ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); } }
      ctx.strokeStyle = style; ctx.lineWidth = width; ctx.setLineDash(dash ?? []); ctx.stroke(); ctx.setLineDash([]);
    }
    for (let i = 0; i < N; i += N / 32) seg(geo.P[i], geo.G[i], 'rgba(255,255,255,0.2)', 1);      // drop lines, so height reads
  }

  function drawRibbon() {
    const sp = pathPx = geo.P.map(q => project(view, q)), hid = geo.P.map(hiddenAt), K = app.statusS.length, order = [];
    for (let i = 0; i < N; i++) { const a = sp[i], b = sp[(i + 1) % N]; if (a && b) order.push(i); }
    order.sort((i, j) => sp[j].z - sp[i].z);                  // far first, so near parts lie over far ones
    ctx.lineCap = 'round';
    for (const i of order) {
      const a = sp[i], b = sp[(i + 1) % N], k = near((a.z + b.z) / 2), hidden = hid[i] && hid[(i + 1) % N];
      const st = Math.max(app.statusS[Math.floor(i * K / N)] ?? 0, app.statusS[Math.floor(((i + 0.5) % N) * K / N)] ?? 0);
      const w = clamp(3.4 * k, 2.2, 6.5), alpha = hidden ? 0.3 : clamp(0.5 + 0.45 * k, 0.7, 1);
      ctx.globalAlpha = alpha;
      line(a, b, 'rgba(0,0,0,0.6)', w + 2.6);
      line(a, b, STATUS[st] ?? STATUS[0], hidden ? w * 0.7 : w);
    }
    ctx.globalAlpha = 1;
    for (let j = 0; j < 8; j++) {                             // which way the camera travels
      const i = Math.floor((j + 0.5) * N / 8), a = sp[i], b = sp[(i + 2) % N];
      if (!a || !b || hid[i]) continue;
      const ang = Math.atan2(b.y - a.y, b.x - a.x), r = clamp(6 * near(a.z), 4.5, 10);
      if (Math.hypot(b.x - a.x, b.y - a.y) < 0.4) continue;
      ctx.beginPath();
      ctx.moveTo(a.x + Math.cos(ang) * r, a.y + Math.sin(ang) * r);
      ctx.lineTo(a.x + Math.cos(ang + 2.5) * r, a.y + Math.sin(ang + 2.5) * r);
      ctx.lineTo(a.x + Math.cos(ang - 2.5) * r, a.y + Math.sin(ang - 2.5) * r);
      ctx.closePath(); ctx.fillStyle = '#fff'; ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.lineWidth = 1; ctx.fill(); ctx.stroke();
    }
    ctx.lineCap = 'butt';
  }

  /** A handle on a stem: the stem and its foot on the ground, then the thing itself and the diamond that sets its height. */
  function post(W, kind, gripKind, stemKind, index, fill, drawHead) {
    const s = project(view, W);
    if (!s) return null;
    const G = [W[0], groundAt(W[0], W[2]), W[2]], k = near(s.z), r = clamp(6.5 * k, 5, 10), live = hot(kind, index) || hot(gripKind, index) || hot(stemKind, index);
    const c = seg(W, G, live ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.6)', hot(stemKind, index) ? 3 : 1.5);
    const g = project(view, G);
    if (g) { ctx.save(); ctx.translate(g.x, g.y); ctx.scale(1, 0.45); disc(0, 0, clamp(5 * near(g.z), 3, 8), 'rgba(0,0,0,0.55)', 'rgba(255,255,255,0.7)', 1.2); ctx.restore(); }
    drawHead(s, r, live);
    if (canEdit()) {
      const gy = s.y - r - 14, on = hot(gripKind, index);
      line({ x: s.x, y: s.y - r }, { x: s.x, y: gy + 6 }, 'rgba(255,255,255,0.75)', 1.2);
      diamond(s.x, gy, on ? 8.5 : 7, on ? '#fff' : 'rgba(20,24,30,0.9)', on ? '#111' : fill);
      items.push({ kind, index, x: s.x, y: s.y, r: r + 3, z: s.z, priority: 2, world: W, hx: s.x, hy: s.y });
      items.push({ kind: gripKind, index, x: s.x, y: gy, r: 9, z: s.z, priority: 3, world: W, hx: s.x, hy: s.y });
      if (c && Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y) > r + 6) items.push({ kind: stemKind, index, ax: c[0].x, ay: c[0].y, bx: c[1].x, by: c[1].y, r: 4, z: s.z, priority: 1, world: W, hx: s.x, hy: s.y });
    }
    return { s, r };
  }

  /** What the camera looks at, when it is outside the picture: a marker on the edge nearest it. Clicking it brings it into view. */
  function awayMark(T) {
    const q = project(view, T), m = 22;
    if (q && q.x > rect.x + 8 && q.x < rect.x + rect.w - 8 && q.y > rect.y + 8 && q.y < rect.y + rect.h - 8) return;
    const d = [T[0] - view.p[0], T[1] - view.p[1], T[2] - view.p[2]];
    let dx = d[0] * view.r[0] + d[1] * view.r[1] + d[2] * view.r[2], dy = -(d[0] * view.u[0] + d[1] * view.u[1] + d[2] * view.u[2]);
    const l = Math.hypot(dx, dy);
    if (l < 1e-12) { dx = 0; dy = 1; } else { dx /= l; dy /= l; }      // straight behind: the bottom edge
    const k = Math.min(dx ? (rect.w / 2 - m) / Math.abs(dx) : Infinity, dy ? (rect.h / 2 - m) / Math.abs(dy) : Infinity);
    const x = view.cx + dx * k, y = view.cy + dy * k, on = hot('targetAway', 0), ang = Math.atan2(dy, dx);
    disc(x, y, on ? 13 : 12, 'rgba(10,20,28,0.85)', LOOK, on ? 3 : 2);
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(ang) * 7, y + Math.sin(ang) * 7);
    ctx.lineTo(x + Math.cos(ang + 2.4) * 6, y + Math.sin(ang + 2.4) * 6);
    ctx.lineTo(x + Math.cos(ang - 2.4) * 6, y + Math.sin(ang - 2.4) * 6);
    ctx.closePath(); ctx.fillStyle = LOOK; ctx.fill();
    items.push({ kind: 'targetAway', index: 0, x, y, r: 15, z: 0, priority: 2, world: T });
    if (on) label('Look target', x + (dx > 0.3 ? -20 : 20), y, dx > 0.3);
  }

  function drawLook() {
    const c = app.compiled;
    if (geo.target) {
      const T = geo.target, cur = c.pose(app.u).p;
      seg(cur, T, 'rgba(90,209,255,0.55)', 1.2, [5, 5]);
      awayMark(T);
      post(T, 'target', 'targetGrip', 'targetStem', 0, LOOK, (s, r, live) => {
        disc(s.x, s.y, r + 2, 'rgba(10,20,28,0.75)', LOOK, live ? 3 : 2);
        line({ x: s.x - r - 5, y: s.y }, { x: s.x + r + 5, y: s.y }, LOOK, 1.5);
        line({ x: s.x, y: s.y - r - 5 }, { x: s.x, y: s.y + r + 5 }, LOOK, 1.5);
        disc(s.x, s.y, 2.2, '#fff');
      });
      return;
    }
    const len = 0.07 * scale;                                // other ways of looking: short rays along the path
    for (let i = 0; i < N; i += N / 32) {
      const p = geo.P[i], t = geo.look[i], d = [t[0] - p[0], t[1] - p[1], t[2] - p[2]], l = Math.hypot(d[0], d[1], d[2]) || 1;
      const e = [p[0] + d[0] / l * len, p[1] + d[1] / l * len, p[2] + d[2] / l * len], cs = seg(p, e, 'rgba(90,209,255,0.8)', 1.4);
      if (cs) disc(cs[1].x, cs[1].y, 1.8, LOOK);
    }
  }

  function drawHandles() {
    const sel = app.sel?.kind === 'point' ? app.sel.index : -1;
    if (geo.points) {
      const order = geo.points.map((W, i) => ({ W, i, z: project(view, W)?.z ?? -1 })).filter(q => q.z > 0).sort((a, b) => b.z - a.z);
      for (const { W, i } of order) {
        const chosen = i === sel;
        const h = post(W, 'point', 'grip', 'stem', i, '#fff', (s, r, live) => {
          if (chosen || live) disc(s.x, s.y, r + 4, null, chosen ? ACCENT : 'rgba(255,255,255,0.9)', 2);
          disc(s.x, s.y, r, chosen ? ACCENT : '#fff', '#111', 1.8);
          if (i === 0) disc(s.x, s.y, r * 0.38, '#111');       // where the loop starts
        });
        if (h && chosen && canEdit() && geo.points.length > 3) {
          const x = h.s.x + h.r + 16, y = h.s.y, on = hot('del', i);
          disc(x, y, 8.5, on ? '#ff4d4f' : 'rgba(20,24,30,0.9)', '#fff', 1.2);
          line({ x: x - 3.2, y: y - 3.2 }, { x: x + 3.2, y: y + 3.2 }, '#fff', 1.6); line({ x: x - 3.2, y: y + 3.2 }, { x: x + 3.2, y: y - 3.2 }, '#fff', 1.6);
          items.push({ kind: 'del', index: i, x, y, r: 10, z: h.s.z, priority: 4 });
        }
      }
      return;
    }
    // a circle: its centre, the handle that sets the radius (where the loop starts), and a height grip at each handle of the profile
    const { centre, start } = geo.circle, cs = project(view, centre), ss = project(view, start), edit = canEdit();
    seg(centre, start, 'rgba(255,255,255,0.5)', 1.2, [4, 4]);
    seg(centre, [centre[0], groundAt(centre[0], centre[2]), centre[2]], 'rgba(255,255,255,0.45)', 1.2);
    if (cs) {
      const r = clamp(6 * near(cs.z), 5, 9), live = hot('centre');
      ctx.fillStyle = '#fff'; ctx.strokeStyle = '#111'; ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.rect(cs.x - r, cs.y - r, 2 * r, 2 * r); ctx.fill(); ctx.stroke();
      if (live) { ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 2; ctx.strokeRect(cs.x - r - 4, cs.y - r - 4, 2 * r + 8, 2 * r + 8); }
      if (edit) items.push({ kind: 'centre', index: 0, x: cs.x, y: cs.y, r: r + 4, z: cs.z, priority: 2, world: centre, hx: cs.x, hy: cs.y });
    }
    geo.anchorW.forEach((W, k) => {
      const s = project(view, W);
      if (!s) return;
      const on = hot('grip', k) || hot('stem', k);
      const c = seg(W, [W[0], groundAt(W[0], W[2]), W[2]], on ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.6)', hot('stem', k) ? 3 : 1.5);
      diamond(s.x, s.y, on ? 8.5 : 7, on ? '#fff' : 'rgba(20,24,30,0.9)', on ? '#111' : '#fff');
      if (!edit) return;
      items.push({ kind: 'grip', index: k, x: s.x, y: s.y, r: 10, z: s.z, priority: 3, world: W, hx: s.x, hy: s.y });
      if (c && Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y) > 14) items.push({ kind: 'stem', index: k, ax: c[0].x, ay: c[0].y, bx: c[1].x, by: c[1].y, r: 4, z: s.z, priority: 1, world: W, hx: s.x, hy: s.y });
    });
    if (ss) {
      const r = clamp(6.5 * near(ss.z), 5, 10), live = hot('radius');
      if (live) disc(ss.x, ss.y, r + 4, null, 'rgba(255,255,255,0.9)', 2);
      disc(ss.x, ss.y, r, '#fff', '#111', 1.8); disc(ss.x, ss.y, r * 0.38, '#111');
      if (edit) items.push({ kind: 'radius', index: 0, x: ss.x, y: ss.y, r: r + 3, z: ss.z, priority: 4, world: start, hx: ss.x, hy: ss.y });
    }
  }

  function drawFrustum() {
    const pose = app.compiled.pose(app.u), len = clamp(0.075 * cam.distance, 0.02 * scale, 0.5 * scale), fr = frustumCorners(pose, aspect(), len);
    const a = project(view, fr.apex), c = fr.corners.map(q => project(view, q)), live = hot('frustum');
    if (c.every(Boolean)) {
      ctx.beginPath(); c.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y))); ctx.closePath();
      ctx.fillStyle = live ? 'rgba(90,209,255,0.3)' : 'rgba(90,209,255,0.16)'; ctx.fill();
      const up = project(view, fr.up);
      if (up) { ctx.beginPath(); ctx.moveTo(c[0].x + (c[1].x - c[0].x) * 0.38, c[0].y + (c[1].y - c[0].y) * 0.38); ctx.lineTo(up.x, up.y); ctx.lineTo(c[0].x + (c[1].x - c[0].x) * 0.62, c[0].y + (c[1].y - c[0].y) * 0.62); ctx.closePath(); ctx.fillStyle = LOOK; ctx.fill(); }
    }
    for (let i = 0; i < 4; i++) {
      for (const w of [[3.4, 'rgba(0,0,0,0.6)'], [1.6, LOOK]]) { seg(fr.apex, fr.corners[i], w[1], w[0]); seg(fr.corners[i], fr.corners[(i + 1) % 4], w[1], w[0]); }
    }
    if (!a) return;
    const r = clamp(5.5 * near(a.z), 4.5, 8);
    disc(a.x, a.y, r + (live ? 2 : 0), LOOK, '#062230', 1.8);
    items.push({ kind: 'frustum', index: 0, x: a.x, y: a.y, r: r + 5, z: a.z, priority: 1.5, world: fr.apex, hx: a.x, hy: a.y });
    if (c.every(Boolean)) {                                   // the body of the pyramid too: at the start of the loop its tip sits on a point
      const mx = (c[0].x + c[1].x + c[2].x + c[3].x) / 4, my = (c[0].y + c[1].y + c[2].y + c[3].y) / 4;
      items.push({ kind: 'frustum', index: 0, x: (mx * 2 + a.x) / 3, y: (my * 2 + a.y) / 3, r: clamp(Math.hypot(mx - a.x, my - a.y) * 0.45, 7, 26), z: a.z, priority: 1.5, world: fr.apex, hx: a.x, hy: a.y });
    }
  }

  const label = (text, x, y, alignRight = false) => {
    ctx.font = '12px system-ui, -apple-system, sans-serif'; ctx.textBaseline = 'middle';
    const w = ctx.measureText(text).width + 14, left = clamp(alignRight ? x - w : x, rect.x + 4, Math.max(rect.x + 4, rect.x + rect.w - w - 4)), top = clamp(y - 11, rect.y + 4, rect.y + rect.h - 26);
    ctx.fillStyle = 'rgba(12,15,20,0.82)'; ctx.beginPath(); ctx.roundRect?.(left, top, w, 22, 5); if (!ctx.roundRect) ctx.rect(left, top, w, 22); ctx.fill();
    ctx.fillStyle = '#f2f4f7'; ctx.fillText(text, left + 7, top + 11.5);
  };
  const fmt = v => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
  function readout() {
    if (!drag?.moved || !geo) return null;
    const h = app.doc.height, k = drag.hit?.index;
    if (drag.kind === 'point' && geo.points?.[k]) return `x ${fmt(geo.points[k][0])}  z ${fmt(geo.points[k][2])}`;
    if (drag.kind === 'height') {
      const W = geo.points ? geo.points[k] : geo.anchorW[k];
      if (!W) return null;
      const above = W[1] - groundAt(W[0], W[2]);
      return h.mode === 'aboveGround' ? `${fmt(above)} above the ground` : `height ${fmt(W[1])} · ${fmt(above)} above the ground`;
    }
    if (drag.kind === 'target' && geo.target) return `x ${fmt(geo.target[0])}  z ${fmt(geo.target[2])}`;
    if (drag.kind === 'targetHeight' && geo.target) return `height ${fmt(geo.target[1])}`;
    if (drag.kind === 'radius') return `radius ${fmt(app.doc.track.circle.radius)}`;
    if (drag.kind === 'centre') return `centre ${fmt(app.doc.track.circle.center[0])}, ${fmt(app.doc.track.circle.center[1])}`;
    return null;
  }

  function hintText() {
    if (note) return note;
    if (!app.compiled) return HINTS.empty;
    const k = drag ? (drag.kind === 'orbit' || drag.kind === 'pan' || drag.kind === 'gesture' ? null : drag.hit?.kind ?? drag.kind) : hover?.kind;
    if (app.blocked) return HINTS.blocked;
    if (k === 'path') return isPoints() ? HINTS.path : HINTS.pathCircle;
    if (k === 'scrub') return HINTS.frustum;
    return HINTS[k] ?? (dragMode === 'pan' ? HINTS.pan : HINTS.none);
  }

  function draw() {
    const dpr = size();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, el.clientWidth, el.clientHeight);
    items = []; pathPx = [];
    if (!active || !cam) return;
    view = viewOf(orbitPose(cam, fov), rect);
    ctx.save();
    ctx.beginPath(); ctx.rect(rect.x, rect.y, rect.w, rect.h); ctx.clip();
    ctx.lineJoin = 'round';
    if (geo) {
      drawShadow();
      drawRibbon();
      drawLook();
      drawFrustum();
      drawHandles();
      if (!drag && hover?.kind === 'path' && isPoints() && canEdit()) {
        disc(hover.x, hover.y, 7, 'rgba(20,24,30,0.9)', '#fff', 1.5);
        line({ x: hover.x - 3.5, y: hover.y }, { x: hover.x + 3.5, y: hover.y }, '#fff', 1.6); line({ x: hover.x, y: hover.y - 3.5 }, { x: hover.x, y: hover.y + 3.5 }, '#fff', 1.6);
      }
      const text = readout();
      if (text) label(text, drag.x + 16, drag.y - 18);
    }
    ctx.restore();
    if (hints) label(hintText(), rect.x + 10, rect.y + rect.h - 20);
    tell();
  }

  // ---------------------------------------------------------------- state for the page
  const stateNow = () => ({
    active, hover: hover ? { kind: hover.kind, index: hover.index ?? null } : null, dragging: drag ? drag.kind : null,
    selected: app.sel?.kind === 'point' ? app.sel.index : null, hint: active ? hintText() : '', note, dragMode, inset: inset.mode,
  });
  function tell() {
    const s = stateNow(), j = JSON.stringify(s);
    if (j === lastState) return;
    lastState = j;
    for (const fn of [...listeners.state]) { try { fn(s); } catch (e) { console.error('overview state listener:', e); } }
  }
  const say = (text, ms = 4000) => { clearTimeout(noteTimer); note = text; if (text) noteTimer = setTimeout(() => { note = null; schedule(); }, ms); schedule(); };

  // ---------------------------------------------------------------- the frame loop: only while something changed
  const schedule = () => { if (active && !raf) raf = requestAnimationFrame(tick); };
  const ease = t => t * t * (3 - 2 * t);
  function tick(now) {
    raf = 0;
    if (!active) return;
    if (anim) {
      const t = clamp((now - anim.t0) / anim.ms, 0, 1), k = ease(t), a = anim.from, b = anim.to;
      let dy = b.yaw - a.yaw; if (dy > 180) dy -= 360; else if (dy < -180) dy += 360;
      cam = { target: a.target.map((v, i) => v + (b.target[i] - v) * k), yaw: (a.yaw + dy * k + 360) % 360, pitch: a.pitch + (b.pitch - a.pitch) * k, distance: a.distance * (b.distance / a.distance) ** k };
      if (t >= 1) { cam = b; anim = null; }
    }
    send(orbitPose(cam, fov));
    draw();
    if (anim) schedule();
  }
  const setCam = (next, animate = false) => {
    const to = tidyOrbit(next, LIMITS);
    if (animate && active && cam) anim = { from: cam, to, t0: performance.now(), ms: 260 };
    else { anim = null; cam = to; }
    schedule();
  };

  /**
   * Put the whole scene, or the path, in view. What the camera looks at is taken in too when that does not make the
   * path small (no more than twice as far back). The direction of view is kept; the first
   * time, the side is chosen from which the least of the path is hidden behind something.
   */
  function frame(what = 'path', { animate = true, subject = false } = {}) {
    const path = what === 'path' && !!geo;
    size();
    /** For a set of points: the middle of their box, and the nearest a camera looking there can be with all of them in the picture. */
    const plan = (pts, tight) => {
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const p of pts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
      const centre = lo.map((v, i) => (v + hi[i]) / 2);
      let radius = 0;
      for (const p of pts) radius = Math.max(radius, Math.hypot(p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]));
      if (!tight) radius *= 0.72;                             // the corners of a box are farther out than anything in it
      const far = fitDistance(Math.max(radius, 0.02 * scale) * 1.12, fov, aspect());
      const at = (yaw, pitch, distance) => viewOf(orbitPose({ target: centre, yaw, pitch, distance }, fov), rect);
      const fit = (yaw, pitch, clear = null) => {                // clear: a box of the picture to keep them out of (the inset)
        if (!tight) return far;
        const mx = rect.w * 0.09, my = rect.h * 0.11;
        const inside = dist => { const v = at(yaw, pitch, dist); return pts.every(p => { const q = project(v, p); return q && q.x > rect.x + mx && q.x < rect.x + rect.w - mx && q.y > rect.y + my && q.y < rect.y + rect.h - my && !(clear && q.x > clear.x && q.x < clear.x + clear.w && q.y > clear.y && q.y < clear.y + clear.h); }); };
        let a = far * 0.12, b = far;
        for (let i = 0; i < 16; i++) { const m = (a + b) / 2; if (inside(m)) b = m; else a = m; }
        return b;
      };
      return { centre, at, fit };
    };
    let yaw = cam?.yaw, pitch = cam?.pitch ?? -32;
    if (!path) {
      const b = scene.meta.bounds, pts = [];
      for (const x of b[0]) for (const y of b[1]) for (const z of b[2]) pts.push([x, y, z]);
      const pl = plan(pts, false);
      setCam({ target: pl.centre, yaw: yaw ?? 35, pitch, distance: pl.fit(yaw ?? 35, pitch) }, animate);
      return;
    }
    const own = [];
    for (let i = 0; i < N; i += 4) own.push(geo.P[i]);
    const alone = plan(own, true), both = geo.target ? plan([...own, geo.target], true) : null;
    if (yaw === undefined) {
      yaw = 35;
      let best = Infinity;
      for (let k = 0; k < 12; k++) {
        const y = (35 + k * 30) % 360, v = alone.at(y, pitch, alone.fit(y, pitch) * 1.3);
        let hid = scene.inGrid(v.p[0], v.p[1], v.p[2]) && scene.clearance(v.p) < 2 * scene.vox ? 8 : 0;
        for (let i = 0; i < N; i += 8) { const p = geo.P[i], d = [p[0] - v.p[0], p[1] - v.p[1], p[2] - v.p[2]], l = Math.hypot(d[0], d[1], d[2]) - 2.5 * scene.vox; if (l > 0 && Number.isFinite(scene.raycast(v.p, d, l))) hid++; }
        if (hid < best) { best = hid; yaw = y; }
      }
    }
    const dA = alone.fit(yaw, pitch), dB = both ? both.fit(yaw, pitch) : Infinity, box = insetBox();
    // a little room round the path, for the ground under it; and no part of the path under the inset
    if (subject && both || dB <= 2 * dA) setCam({ target: both.centre, yaw, pitch, distance: Math.max(dB * (dB > 2 * dA ? 1.08 : 1), dA * 1.3, box ? both.fit(yaw, pitch, box) : 0) }, animate);
    else setCam({ target: alone.centre, yaw, pitch, distance: Math.max(dA * 1.3, box ? alone.fit(yaw, pitch, box) : 0) }, animate);
  }

  // ---------------------------------------------------------------- the pointer
  const local = e => { const b = canvas.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  function under(x, y) {
    const it = pick(items, x, y, 1);
    if (it) return it;
    if (!geo) return null;
    const n = nearestOnLoop(pathPx, x, y);
    return n && n.d <= 7 ? { kind: 'path', s: n.s, x: n.x, y: n.y, z: n.z } : null;
  }
  const surfaceUnder = (x, y) => {
    const ray = screenRay(view, x, y), t = scene.raycast(ray.o, ray.d, 6 * scale + 3 * cam.distance);
    return Number.isFinite(t) ? [ray.o[0] + ray.d[0] * t, ray.o[1] + ray.d[1] * t, ray.o[2] + ray.d[2] * t] : null;
  };
  const pivotUnder = (x, y) => surfaceUnder(x, y) ?? rayPlaneY(screenRay(view, x, y), cam.target[1], 4 * cam.distance) ?? cam.target;
  const reach = () => 8 * scale + 4 * cam.distance;         // a level plane seen nearly edge on: no farther than this
  const inScene = xz => [clamp(xz[0], scene.lo[0] - scale, scene.hi[0] + scale), clamp(xz[1], scene.lo[2] - scale, scene.hi[2] + scale)];
  const apply = doc => app.setDoc(doc, { transient: true });
  /**
   * In this view every track point has a height of its own. A flight whose height varies along the path keeps it as a
   * profile over the path's length, so before the points are moved, added or removed each one is given a handle at
   * the height it has now; the handles then travel with their points and no point changes height when another moves.
   */
  const pinned = doc => (Array.isArray(doc.height?.profile) && geo?.pointS ? ensureHandles(doc, geo.pointS).doc : doc);
  const CURSOR = { point: 'move', target: 'move', centre: 'move', radius: 'move', grip: 'ns-resize', stem: 'ns-resize', targetGrip: 'ns-resize', targetStem: 'ns-resize', del: 'pointer', targetAway: 'pointer', frustum: 'grab', path: 'copy' };

  function scrubTo(x, y) {
    if (!app.d) return;
    const cur = app.d.sAt(app.u);
    let n = nearestOnLoop(pathPx, x, y, { s: cur, window: 0.2 });
    if (!n || n.d > 36) n = nearestOnLoop(pathPx, x, y) ?? n;
    if (n) app.setU(app.d.uOfS(n.s));
  }

  function editMove(x, y) {
    const hit = drag.hit, ray = screenRay(view, x + drag.off[0], y + drag.off[1]), start = drag.start;
    if (drag.kind === 'point') {
      const W = geo.points[hit.index], at = W && rayPlaneY(ray, W[1], reach());
      if (at) apply(movePoint(start, hit.index, inScene([at[0], at[2]]), drag.startS));
    } else if (drag.kind === 'height') {
      const W = hit.world, yw = rayToVertical(ray, W[0], W[2]);
      if (yw === null) return;
      const y1 = clamp(yw, scene.lo[1] - scale, scene.hi[1] + scale);
      apply(setHeightAt(start, drag.anchors, hit.index, start.height.mode === 'aboveGround' ? y1 - drag.ground : y1).doc);
    } else if (drag.kind === 'target') {
      const T = start.look.target, at = rayPlaneY(ray, T[1], reach());
      if (!at) return;
      const xz = inScene([at[0], at[2]]), d = clone(start);
      d.look.target = [round(xz[0], 3), T[1], round(xz[1], 3)];
      apply(d);
    } else if (drag.kind === 'targetHeight') {
      const T = start.look.target, yw = rayToVertical(ray, T[0], T[2]);
      if (yw === null) return;
      const d = clone(start);
      d.look.target = [T[0], round(clamp(yw, scene.lo[1] - scale, scene.hi[1] + scale), 3), T[2]];
      apply(d);
    } else if (drag.kind === 'centre') {
      const at = rayPlaneY(ray, hit.world[1], reach());
      if (at) apply(moveCircle(start, inScene([at[0], at[2]])));
    } else if (drag.kind === 'radius') {
      const at = rayPlaneY(ray, hit.world[1], reach());
      if (at) apply(setCircleRadius(start, [at[0], at[2]], 0.02 * scale));
    }
  }
  const EDIT = { point: 'point', grip: 'height', stem: 'height', target: 'target', targetGrip: 'targetHeight', targetStem: 'targetHeight', centre: 'centre', radius: 'radius' };
  const isEdit = k => k === 'point' || k === 'height' || k === 'target' || k === 'targetHeight' || k === 'centre' || k === 'radius';

  const pointers = new Map();
  function endDrag(cancelled) {
    const d = drag;
    drag = null;
    if (!d) return;
    canvas.style.cursor = '';
    if (isEdit(d.kind)) {
      app.dragging = false;
      if (cancelled) { if (d.moved) app.setDoc(d.orig); }
      else if (d.moved) {
        if (!app.compiled) app.setDoc(d.orig); else app.commit();       // never leave a flight that does not compile
      }
    } else if (!cancelled && !d.moved) {
      if (d.kind === 'path') {
        if (isPoints() && canEdit()) addPointAt(d.hit.s);
        else if (app.d) app.setU(app.d.uOfS(d.hit.s));
      } else if (d.kind === 'orbit' && app.sel) app.select(null);
    }
    schedule();
  }
  function addPointAt(s) {
    const p = app.compiled.poseAtS(frac(s)).p, r = insertPoint(pinned(app.doc), s, [p[0], p[2]], geo.pointS);
    if (!r || !apply(r.doc)) { say('A point cannot be added there: it would sit on its neighbour.'); return null; }
    app.commit();
    app.select({ kind: 'point', index: r.index });
    return r.index;
  }
  /** Remove the selected track point (one undo step). -> true when a point was removed. */
  function removeSelected() {
    const s = app.sel;
    if (!active || !canEdit() || s?.kind !== 'point' || !isPoints()) return false;
    const r = removePoint(pinned(app.doc), s.index, geo?.pointS);
    if (!r) { say('A closed path needs at least three points.'); return false; }
    if (!apply(r)) { say('That point cannot be removed: the path would not hold together without it.'); return false; }
    app.commit();
    app.select(null);
    return true;
  }

  canvas.addEventListener('pointerdown', e => {
    if (!active || !view) return;
    const { x, y } = local(e);
    anim = null;
    pointers.set(e.pointerId, { x, y });
    try { canvas.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer */ }
    if (pointers.size === 2) {                                // two fingers: pan and pinch
      endDrag(true);
      const [a, b] = [...pointers.values()];
      drag = { kind: 'gesture', cam0: cam, view0: view, c0: [(a.x + b.x) / 2, (a.y + b.y) / 2], d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, moved: true, x, y };
      return;
    }
    if (pointers.size > 2 || drag) return;
    const pan = e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey) || (e.button === 0 && dragMode === 'pan' && !under(x, y));
    if (e.button !== 0 && !pan) return;
    const hit = pan ? null : under(x, y);
    const base = { id: e.pointerId, x0: x, y0: y, x, y, moved: false, cam0: cam, view0: view, hit, off: hit?.hx !== undefined ? [hit.hx - x, hit.hy - y] : [0, 0] };
    if (pan) drag = { ...base, kind: 'pan' };
    else if (!hit) drag = { ...base, kind: 'orbit' };
    else if (hit.kind === 'del') { app.select({ kind: 'point', index: hit.index }); removeSelected(); pointers.delete(e.pointerId); return; }
    else if (hit.kind === 'targetAway') { frame('path', { subject: true }); pointers.delete(e.pointerId); return; }
    else if (hit.kind === 'frustum') { app.setPlaying?.(false); drag = { ...base, kind: 'scrub' }; }
    else if (hit.kind === 'path') drag = { ...base, kind: 'path' };
    else if (EDIT[hit.kind] && canEdit()) {
      const kind = EDIT[hit.kind], orig = clone(app.doc), start = kind === 'point' ? pinned(orig) : orig;
      drag = { ...base, kind, orig, start, startS: geo.pointS, anchors: geo.anchors };
      if (kind === 'height') drag.ground = hit.world[1] - heightFn(start)(geo.anchors[hit.index]);
      if (geo.points && (kind === 'point' || kind === 'height')) app.select({ kind: 'point', index: hit.index });
    } else drag = { ...base, kind: 'orbit' };
    canvas.style.cursor = drag.kind === 'orbit' || drag.kind === 'pan' ? 'grabbing' : CURSOR[hit?.kind] ?? '';
    e.preventDefault();
    schedule();
  });
  canvas.addEventListener('pointermove', e => {
    if (!active || !view) return;
    const { x, y } = local(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x, y });
    if (!drag) {
      const h = under(x, y), was = hover;
      hover = h;
      canvas.style.cursor = h ? (h.kind === 'path' && !(isPoints() && canEdit()) ? 'pointer' : CURSOR[h.kind] ?? '') : '';
      if (h?.kind !== was?.kind || h?.index !== was?.index || h?.kind === 'path') schedule();
      return;
    }
    if (drag.kind === 'gesture') {
      if (pointers.size < 2) return;
      const [a, b] = [...pointers.values()], c = [(a.x + b.x) / 2, (a.y + b.y) / 2], d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const panned = panBy(drag.cam0, drag.view0, c[0] - drag.c0[0], c[1] - drag.c0[1]);
      const v = viewOf(orbitPose(panned, fov), rect), ray = screenRay(v, c[0], c[1]);
      cam = tidyOrbit(zoomAbout(panned, [0, 1, 2].map(i => ray.o[i] + ray.d[i] * panned.distance), drag.d0 / d, LIMITS), LIMITS);
      schedule();
      return;
    }
    if (drag.id !== e.pointerId) return;
    drag.x = x; drag.y = y;
    if (!drag.moved && Math.hypot(x - drag.x0, y - drag.y0) <= 3) return;
    if (!drag.moved) {
      drag.moved = true;
      if (isEdit(drag.kind)) app.dragging = true;
      if (drag.kind === 'path') { drag.kind = 'scrub'; app.setPlaying?.(false); canvas.style.cursor = 'grabbing'; }
    }
    if (drag.kind === 'orbit') cam = orbitBy(drag.cam0, x - drag.x0, y - drag.y0);
    else if (drag.kind === 'pan') cam = panBy(drag.cam0, drag.view0, x - drag.x0, y - drag.y0);
    else if (drag.kind === 'scrub') scrubTo(x + drag.off[0], y + drag.off[1]);
    else editMove(x, y);
    schedule();
  });
  const up = (e, cancelled) => {
    pointers.delete(e.pointerId);
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    if (!drag) return;
    if (drag.kind === 'gesture') { if (pointers.size < 2) { drag = null; schedule(); } return; }
    if (drag.id === e.pointerId) endDrag(cancelled);
  };
  canvas.addEventListener('pointerup', e => up(e, false));
  canvas.addEventListener('pointercancel', e => up(e, true));
  canvas.addEventListener('pointerleave', () => { if (!drag && hover) { hover = null; schedule(); } });
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  canvas.addEventListener('wheel', e => {
    if (!active || !view) return;
    e.preventDefault();
    anim = null;
    const { x, y } = local(e), unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 240 : 1;
    const factor = Math.exp(clamp(e.deltaY * unit, -240, 240) * (e.ctrlKey ? 0.01 : 0.0018));      // ctrl: a trackpad pinch
    cam = tidyOrbit(zoomAbout(cam, pivotUnder(x, y), factor, LIMITS), LIMITS);
    schedule();
  }, { passive: false });
  canvas.addEventListener('dblclick', e => {
    if (!active || !view) return;
    const { x, y } = local(e), h = under(x, y);
    const at = h?.world ?? (h?.kind === 'path' ? app.compiled.poseAtS(h.s).p : null) ?? surfaceUnder(x, y);
    if (at) setCam({ ...cam, target: [...at] }, true);
  });
  // Delete while a point is selected is ours while we are active: taken before the page's own key handler sees it,
  // because removing a point here also keeps the heights with the points that are left.
  const onKey = e => {
    if (!active) return;
    const t = e.target, typing = /^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName ?? '') && !/^(range|checkbox)$/.test(t.type ?? '') || t?.isContentEditable;
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && app.sel?.kind === 'point' && isPoints()) { e.preventDefault(); e.stopImmediatePropagation(); removeSelected(); }
    else if (e.key === 'Escape' && drag && isEdit(drag.kind)) { e.preventDefault(); e.stopImmediatePropagation(); endDrag(true); }
  };

  // ---------------------------------------------------------------- the flight camera's own view, in a corner
  const box = document.createElement('div');
  box.className = 'flight-overview-inset';
  box.style.cssText = 'position:absolute;display:none;box-sizing:border-box;overflow:hidden;border:1px solid rgba(255,255,255,0.7);border-radius:5px;background:#000;box-shadow:0 4px 18px rgba(0,0,0,0.55);pointer-events:none;';
  const tag = document.createElement('div');
  tag.textContent = 'Camera';
  tag.style.cssText = 'position:absolute;left:6px;top:5px;padding:1px 6px;border-radius:3px;background:rgba(12,15,20,0.7);color:#f2f4f7;font:11px/1.5 system-ui,-apple-system,sans-serif;';
  box.append(tag);
  el.append(box);
  let insetRect = null, insetOn = wantInset !== false, live = null, rough = null, insetRaf = 0;
  const inset = {
    el: box,
    mode: 'off',                 // 'camera' (the real splat, from the monitor), 'points' (the rough point cloud) or 'off'
    get visible() { return insetOn; },
    set visible(v) { insetOn = !!v; if (active) { if (insetOn) openInset(); else closeInset(); } },
    /** Where the inset sits in `el`, in CSS pixels: { left, top, width } (its height follows the flight's aspect). null: bottom right. */
    setRect(r) { insetRect = r && r.width > 0 ? { left: Number(r.left) || 0, top: Number(r.top) || 0, width: Number(r.width) } : null; placeInset(); },
  };
  /** Where the inset covers the picture, with a little room round it; null when it is not shown, or covers the middle. */
  function insetBox() {
    if (!insetOn) return null;
    const a = aspect(), w = insetRect?.width ?? clamp(rect.w * 0.3, 150, 420), h = w / a, m = 14;
    const left = insetRect ? insetRect.left : rect.x + rect.w - w - 12, top = insetRect ? insetRect.top : rect.y + rect.h - h - 12;
    const b = { x: left - m, y: top - m, w: w + 2 * m, h: h + 2 * m }, cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
    return cx > b.x && cx < b.x + b.w && cy > b.y && cy < b.y + b.h ? null : b;
  }
  function placeInset() {
    if (inset.mode === 'off') { box.style.display = 'none'; return; }
    const a = aspect(), w = insetRect?.width ?? clamp(rect.w * 0.3, 150, 420), h = w / a;
    const left = insetRect ? insetRect.left : rect.x + rect.w - w - 12, top = insetRect ? insetRect.top : rect.y + rect.h - h - 12;
    Object.assign(box.style, { display: 'block', left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` });
    live?.setWidth(clamp(Math.round(w * Math.min(window.devicePixelRatio || 1, 2)), 160, 960));
    if (rough) { const cw = Math.round(clamp(w, 160, 360)), ch = Math.round(cw / a); if (rough.canvas.width !== cw || rough.canvas.height !== ch) { rough.canvas.width = cw; rough.canvas.height = ch; poseInset(); } }
  }
  function poseInset() {
    if (inset.mode === 'off' || !app.compiled) return;
    const pose = app.compiled.pose(app.u);
    if (live) { try { live.setPose(pose); } catch (e) { console.error('overview inset:', e); } return; }
    if (!rough || insetRaf) return;
    insetRaf = requestAnimationFrame(() => {
      insetRaf = 0;
      if (!rough || !app.compiled) return;
      try {
        const c = rough.canvas, r = rough.render(rough.scene, app.compiled.pose(app.u), { width: c.width, height: c.height });
        c.getContext('2d').putImageData(new ImageData(r.rgba, r.width, r.height), 0, 0);
      } catch (e) { console.error('overview inset:', e); }
    });
  }
  async function useRough(why) {
    if (live) { try { live.dispose(); } catch { /* gone */ } live = null; }
    const points = scene.points ?? app.pack?.points;
    if (!points) { inset.mode = 'off'; placeInset(); return; }
    try {
      const { renderPoints } = await import('../src/preview/points.mjs');
      if (!active || !insetOn || live) return;
      const c = document.createElement('canvas');
      c.style.cssText = 'display:block;width:100%;height:100%;';
      box.insertBefore(c, tag);
      rough = { canvas: c, render: renderPoints, scene: scene.points ? scene : { ...scene, points } };
      inset.mode = 'points'; tag.textContent = 'Camera (rough)'; tag.title = why ?? '';
      placeInset(); poseInset(); tell();
    } catch (e) { console.error('overview inset:', e); inset.mode = 'off'; placeInset(); }
  }
  function openInset() {
    if (inset.mode !== 'off' || !active) return;
    const m = real();
    if (typeof m?.createInset !== 'function') { useRough('this monitor has no second view'); return; }
    try { live = m.createInset({ width: 480 }); } catch (e) { live = null; useRough(String(e?.message ?? e)); return; }
    box.insertBefore(live.el, tag);
    inset.mode = 'camera'; tag.textContent = 'Camera'; tag.title = '';
    placeInset(); poseInset();
    const mine = live;
    Promise.resolve(m.ready).catch(() => {}).then(() => {     // once the splat is up: did the second view start?
      if (live !== mine || !active) return;
      if (mine.problem) { mine.el.remove(); inset.mode = 'off'; useRough(mine.problem); } else poseInset();
    });
  }
  function closeInset() {
    if (live) { try { live.dispose(); } catch { /* gone */ } live = null; }
    if (rough) { rough.canvas.remove(); rough = null; }
    inset.mode = 'off';
    placeInset();
  }

  // ---------------------------------------------------------------- the app
  app.on('doc', () => { if (!active) return; rebuild(); poseInset(); schedule(); });
  app.on('u', () => { if (!active) return; poseInset(); schedule(); });
  app.on('report sel', () => { if (active) schedule(); });
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (active) { size(); placeInset(); schedule(); } }) : null;

  const api = {
    el: canvas,
    inset,
    get active() { return active; },
    get state() { return stateNow(); },
    /** The pose the monitor is showing: the orbit camera's. */
    get pose() { return cam ? orbitPose(cam, fov) : null; },
    get camera() { return cam ? { target: [...cam.target], yaw: cam.yaw, pitch: cam.pitch, distance: cam.distance } : null; },
    set camera(v) { setCam({ ...(cam ?? { target: [0, 0, 0], yaw: 35, pitch: -32, distance: scale }), ...v }); },
    get dragMode() { return dragMode; },
    set dragMode(v) { dragMode = v === 'pan' ? 'pan' : 'orbit'; schedule(); },
    on(name, fn) { if (!listeners[name]) throw new Error(`overview has no "${name}" event (state)`); listeners[name].add(fn); return () => listeners[name].delete(fn); },
    off(name, fn) { listeners[name]?.delete(fn); },
    start() {
      if (active) return;
      active = true;
      canvas.style.display = 'block';
      hold();
      rebuild(); size();
      if (!cam) frame(geo ? 'path' : 'scene', { animate: false });
      window.addEventListener('keydown', onKey, true);
      ro?.observe(el);
      if (insetOn) openInset();
      lastState = '';
      schedule();
      send(orbitPose(cam, fov));
      draw();
    },
    stop() {
      if (!active) return;
      endDrag(true);
      active = false; hover = null; anim = null; pointers.clear();
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      window.removeEventListener('keydown', onKey, true);
      ro?.disconnect();
      closeInset();
      canvas.style.display = 'none';
      const back = held ?? (app.compiled ? app.compiled.pose(app.u) : null);
      release();
      if (back) { try { monitor.setPose(back); } catch (e) { console.error('overview:', e); } }
      tell();
    },
    frame,
    removeSelected,
    /** A world point -> where it is drawn, in the page's client pixels (and its depth). null when it is behind the camera. */
    project(P) {
      if (!view) return null;
      const s = project(view, P), b = canvas.getBoundingClientRect();
      return s ? { x: s.x + b.left, y: s.y + b.top, z: s.z } : null;
    },
    /** What can be pointed at just now, in client pixels: [{ kind, index, x, y, r, world }]. For automated checks. */
    items() {
      const b = canvas.getBoundingClientRect();
      return items.map(it => ({ kind: it.kind, index: it.index ?? null, x: (it.x ?? (it.ax + it.bx) / 2) + b.left, y: (it.y ?? (it.ay + it.by) / 2) + b.top, r: it.r, world: it.world ?? null }));
    },
    dispose() { api.stop(); canvas.remove(); box.remove(); listeners.state.clear(); },
  };
  return api;
}
