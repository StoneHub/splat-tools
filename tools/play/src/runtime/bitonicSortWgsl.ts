/**
 * Workgroup-accelerated GPU Bitonic Sort for zero-readback back-to-front splat sorting.
 * Shared by Track 1 (Cloth) and Track 2 (Tet-Cage Soft Bodies).
 *
 * Uses 2 storage buffers (`keys`, `vals`) and 1 dynamic uniform buffer.
 */
export const BITONIC_SORT_WGSL = /* wgsl */ `
struct SortUniforms {
  k: u32,
  j: u32,
  count: u32,
  pad: u32,
};

@group(0) @binding(0) var<uniform> u: SortUniforms;
@group(0) @binding(1) var<storage, read_write> keys: array<u32>;
@group(0) @binding(2) var<storage, read_write> vals: array<u32>;

const WG_SIZE: u32 = 256u;
const BLOCK_SIZE: u32 = 512u;

var<workgroup> sKeys: array<u32, 512>;
var<workgroup> sVals: array<u32, 512>;

@compute @workgroup_size(256)
fn local_sort(
  @builtin(local_invocation_id) lidVec: vec3<u32>,
  @builtin(workgroup_id) widVec: vec3<u32>,
) {
  let lid = lidVec.x;
  let base = widVec.x * BLOCK_SIZE;

  sKeys[lid] = keys[base + lid];
  sVals[lid] = vals[base + lid];
  sKeys[lid + WG_SIZE] = keys[base + lid + WG_SIZE];
  sVals[lid + WG_SIZE] = vals[base + lid + WG_SIZE];
  workgroupBarrier();

  for (var k: u32 = 2u; k <= BLOCK_SIZE; k = k << 1u) {
    for (var j: u32 = k >> 1u; j > 0u; j = j >> 1u) {
      let lowMask = j - 1u;
      let pos = ((lid & (~lowMask)) << 1u) | (lid & lowMask);
      let partner = pos | j;
      let ascending = (((base + pos) & k) == 0u);

      let ka = sKeys[pos];
      let kb = sKeys[partner];
      let swapNeeded = select((ka < kb), (ka > kb), ascending);
      if (swapNeeded) {
        sKeys[pos] = kb;
        sKeys[partner] = ka;
        let va = sVals[pos];
        sVals[pos] = sVals[partner];
        sVals[partner] = va;
      }
      workgroupBarrier();
    }
  }

  keys[base + lid] = sKeys[lid];
  vals[base + lid] = sVals[lid];
  keys[base + lid + WG_SIZE] = sKeys[lid + WG_SIZE];
  vals[base + lid + WG_SIZE] = sVals[lid + WG_SIZE];
}

@compute @workgroup_size(256)
fn global_step(@builtin(global_invocation_id) gid: vec3<u32>) {
  let tid = gid.x;
  let halfCount = u.count >> 1u;
  if (tid >= halfCount) {
    return;
  }

  let j = u.j;
  let k = u.k;
  let lowMask = j - 1u;
  let pos = ((tid & (~lowMask)) << 1u) | (tid & lowMask);
  let partner = pos | j;
  let ascending = ((pos & k) == 0u);

  let ka = keys[pos];
  let kb = keys[partner];
  let swapNeeded = select((ka < kb), (ka > kb), ascending);
  if (swapNeeded) {
    keys[pos] = kb;
    keys[partner] = ka;
    let va = vals[pos];
    vals[pos] = vals[partner];
    vals[partner] = va;
  }
}

@compute @workgroup_size(256)
fn local_merge(
  @builtin(local_invocation_id) lidVec: vec3<u32>,
  @builtin(workgroup_id) widVec: vec3<u32>,
) {
  let lid = lidVec.x;
  let base = widVec.x * BLOCK_SIZE;
  let ascending = ((base & u.k) == 0u);

  sKeys[lid] = keys[base + lid];
  sVals[lid] = vals[base + lid];
  sKeys[lid + WG_SIZE] = keys[base + lid + WG_SIZE];
  sVals[lid + WG_SIZE] = vals[base + lid + WG_SIZE];
  workgroupBarrier();

  for (var j: u32 = WG_SIZE; j > 0u; j = j >> 1u) {
    let lowMask = j - 1u;
    let pos = ((lid & (~lowMask)) << 1u) | (lid & lowMask);
    let partner = pos | j;

    let ka = sKeys[pos];
    let kb = sKeys[partner];
    let swapNeeded = select((ka < kb), (ka > kb), ascending);
    if (swapNeeded) {
      sKeys[pos] = kb;
      sKeys[partner] = ka;
      let va = sVals[pos];
      sVals[pos] = sVals[partner];
      sVals[partner] = va;
    }
    workgroupBarrier();
  }

  keys[base + lid] = sKeys[lid];
  vals[base + lid] = sVals[lid];
  keys[base + lid + WG_SIZE] = sKeys[lid + WG_SIZE];
  vals[base + lid + WG_SIZE] = sVals[lid + WG_SIZE];
}
`;
