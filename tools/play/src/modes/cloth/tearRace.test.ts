import { expect, it, vi } from 'vitest';
import { ClothSimulation } from './ClothSimulation';

it.each([false,true])('discards a retired cloth readback (reject=%s)', async reject => {
  const sim = new ClothSimulation({} as GPUDevice, {bytes:new Uint8Array(),precision:'f16',url:'local',source:'same-origin-fetch'});
  const world = {removeBody:vi.fn(),dispose:vi.fn(),addCloth:vi.fn()};
  const cloth = {
    readPositions: async () => { if(reject) throw Error('buffer retired'); return new Float32Array(9); },
    readVelocities: async () => new Float32Array(9)
  };
  Object.assign(sim,{world,cloth,triangles:new Uint32Array([0,1,2])});
  const pending = sim.tearAlongSegment([0,0,0],[1,1,0],[0,0,1]);
  sim.dispose();
  expect((await pending).didTear).toBe(false);
  expect(world.addCloth).not.toHaveBeenCalled();
});
