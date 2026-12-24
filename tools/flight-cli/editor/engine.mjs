// Loading the scene pack into the page, and the check worker.
import { sceneFromBuffers } from '../src/scene/scene.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchBytes(url, onProgress) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !total || !onProgress) return new Uint8Array(await res.arrayBuffer());
  const out = new Uint8Array(total), reader = res.body.getReader();
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > total) throw new Error(`${url} grew while it was being read`);
    out.set(value, got); got += value.length;
    onProgress(got / total);
  }
  if (got !== total) throw new Error(`${url} was cut short`);
  return out;
}

/**
 * Read scene.json, the occupancy grid, the ground map and the point cache. A pack that is being rewritten (sizes
 * that do not fit scene.json) is read again a few times before giving up.
 * @returns {Promise<{ meta, scene, occ: Float32Array, ground: Float32Array, points: Uint8Array }>}
 */
export async function loadScenePack(onProgress = () => {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) { onProgress({ text: 'The scene pack is being rewritten; reading it again', share: 0 }); await sleep(900); }
    try {
      const meta = await (await fetch('/scene/scene.json', { cache: 'no-store' })).json();
      const [nx, ny, nz] = meta.grid.dims, [gx, gz] = meta.ground.dims;
      const part = { occ: 0, ground: 0, points: 0 }, weight = { occ: 0.25, ground: 0.02, points: 0.73 };
      const tick = k => f => { part[k] = f; onProgress({ text: `Loading ${meta.name}`, share: part.occ * weight.occ + part.ground * weight.ground + part.points * weight.points }); };
      const [occB, groundB, points] = await Promise.all([fetchBytes('/scene/occ.bin', tick('occ')), fetchBytes('/scene/ground.bin', tick('ground')), fetchBytes('/scene/points.bin', tick('points'))]);
      if (occB.byteLength !== nx * ny * nz * 4) throw new Error('occ.bin does not fit scene.json');
      if (groundB.byteLength !== gx * gz * 4) throw new Error('ground.bin does not fit scene.json');
      if (points.byteLength % 16 || points.byteLength < 16 * 16) throw new Error('points.bin is incomplete');
      const again = await (await fetch('/scene/scene.json', { cache: 'no-store' })).text();
      if (again !== JSON.stringify(meta) && JSON.stringify(JSON.parse(again)) !== JSON.stringify(meta)) throw new Error('scene.json changed while loading');
      const occ = new Float32Array(occB.buffer), ground = new Float32Array(groundB.buffer);
      return { meta, occ, ground, points, scene: sceneFromBuffers(meta, { occ, ground, points }) };
    } catch (e) { lastError = e; }
  }
  throw new Error(`could not read the scene pack: ${lastError.message}`);
}

/** The ground map with its holes filled from the nearest known cell, so every point has a ground under it. */
export function fillGround(ground, [gx, gz], fallback) {
  const out = Float32Array.from(ground), queue = new Int32Array(gx * gz);
  let head = 0, tail = 0;
  for (let i = 0; i < out.length; i++) if (!Number.isNaN(out[i])) queue[tail++] = i;
  if (!tail) return out.fill(fallback);
  while (head < tail) {
    const i = queue[head++], x = i % gx, z = (i - x) / gx;
    if (x > 0 && Number.isNaN(out[i - 1])) { out[i - 1] = out[i]; queue[tail++] = i - 1; }
    if (x < gx - 1 && Number.isNaN(out[i + 1])) { out[i + 1] = out[i]; queue[tail++] = i + 1; }
    if (z > 0 && Number.isNaN(out[i - gx])) { out[i - gx] = out[i]; queue[tail++] = i - gx; }
    if (z < gz - 1 && Number.isNaN(out[i + gx])) { out[i + gx] = out[i]; queue[tail++] = i + gx; }
  }
  return out;
}

/**
 * The check, in a worker. Only the newest request of each kind is ever waiting, so a fast drag does not queue up.
 *   const checker = createChecker(meta, occ, ground);
 *   checker.check(flight, { light }, cb)     cb({ report | error, light, ms })
 *   checker.tint({ mode, height, limits }, cb)
 */
export function createChecker(meta, occ, ground) {
  let worker = null, local = null, busy = true, seq = 0, post = () => {};
  const waiting = { check: null, tint: null }, callbacks = new Map();
  const ready = new Promise(resolve => {
    const init = { type: 'scene', meta, occ: occ.slice().buffer, ground: ground.slice().buffer };
    const onMessage = m => {
      if (m.type === 'ready') { busy = false; resolve(m.ms); pump(); return; }
      const cb = callbacks.get(m.id);
      callbacks.delete(m.id);
      busy = false;
      pump();
      cb?.(m);
    };
    const useLocal = async () => {                          // no module workers: run in the page, between frames
      worker = null;
      local = await import('./worker.mjs');
      post = m => setTimeout(() => onMessage(local.handle(m)), 0);
      post(init);
    };
    try {
      worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
      worker.onmessage = e => onMessage(e.data);
      worker.onerror = () => { if (busy && !callbacks.size) useLocal(); };
      post = m => worker.postMessage(m);
      post(init);
    } catch { useLocal(); }
  });
  function pump() {
    if (busy) return;
    for (const kind of ['check', 'tint']) {
      const w = waiting[kind];
      if (!w) continue;
      waiting[kind] = null;
      busy = true;
      callbacks.set(w.msg.id, w.cb);
      post(w.msg);
      return;
    }
  }
  return {
    ready,
    check(flight, { light = false } = {}, cb) { waiting.check = { msg: { type: 'check', id: ++seq, flight, light }, cb }; pump(); },
    tint(params, cb) { waiting.tint = { msg: { type: 'tint', id: ++seq, ...params }, cb }; pump(); },
  };
}
