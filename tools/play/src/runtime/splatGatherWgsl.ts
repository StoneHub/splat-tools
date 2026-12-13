/**
 * WGSL compute pass: gathers back-to-front sorted projected splats directly into
 * Three.js's `StorageInstancedBufferAttribute` GPUBuffers (`aSplatNdc`, `aSplatBasis`, `aSplatColor`).
 * Shared by Track 1 (Cloth) and Track 2 (Tet-Cage Soft Bodies).
 */
export const SPLAT_GATHER_WGSL = /* wgsl */ `
struct GatherUniforms {
  splatCount: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
};

struct ProjectedSplat {
  ndc: vec4<f32>,
  basis: vec4<f32>,
  color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: GatherUniforms;
@group(0) @binding(1) var<storage, read> sortVals: array<u32>;
@group(0) @binding(2) var<storage, read> projectedSplats: array<ProjectedSplat>;
@group(0) @binding(3) var<storage, read_write> outNdc: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> outBasis: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> outColor: array<vec4<f32>>;

@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let rank = gid.x;
  if (rank >= u.splatCount) {
    return;
  }

  let idx = sortVals[rank];
  if (idx >= u.splatCount) {
    outNdc[rank] = vec4<f32>(0.0, 0.0, 2.0, 0.0);
    outBasis[rank] = vec4<f32>(0.0);
    outColor[rank] = vec4<f32>(0.0);
    return;
  }

  let sp = projectedSplats[idx];
  outNdc[rank] = sp.ndc;
  outBasis[rank] = sp.basis;
  outColor[rank] = sp.color;
}
`;
