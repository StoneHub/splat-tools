// Read a packed scene directory into the scene query object (see docs/contracts.md).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sceneFromBuffers } from '../scene/scene.mjs';

const f32 = b => new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);

/** @param {string} sceneDir  @param {{points?: boolean}} [o]  points: false skips the (large) point cache */
export function loadScene(sceneDir, { points = true } = {}) {
  const dir = path.resolve(sceneDir);
  let meta;
  try { meta = JSON.parse(readFileSync(path.join(dir, 'scene.json'), 'utf8')); }
  catch (e) { throw new Error(`${sceneDir} is not a scene pack (no readable scene.json). Run: flight pack <splat.ply>`); }
  const read = k => readFileSync(path.join(dir, meta.files[k]));
  const scene = sceneFromBuffers(meta, { occ: f32(read('occ')), ground: f32(read('ground')), points: points ? new Uint8Array(read('points')) : null });
  scene.dir = dir;
  return scene;
}
