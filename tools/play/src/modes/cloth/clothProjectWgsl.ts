/**
 * WGSL compute pass: projects deformed cloth splats (`DeformedSplat`) via EWA 3D->2D covariance
 * into `ProjectedSplat` + 32-bit back-to-front depth keys for the shared `GpuSplatSortGather` pipeline.
 *
 * Uses 4 storage buffers (strictly below the 8-buffer universal WebGPU limit).
 */
export const CLOTH_PROJECT_WGSL = /* wgsl */ `
struct ProjectUniforms {
  viewMat: mat4x4<f32>,
  projMat: mat4x4<f32>,  // WebGPU [0, 1] NDC depth projection
  viewport: vec4<f32>,   // (width, height, near, far)
  counts: vec4<u32>,     // (splatCount, paddedCount, 0, 0)
};

struct DeformedSplat {
  posOpacity: vec4<f32>,
  covA: vec4<f32>,
  covB: vec4<f32>,
  colorNormal: vec4<f32>,
};

struct ProjectedSplat {
  ndc: vec4<f32>,        // (ndcX, ndcY, ndcZ, visibleFlag)
  basis: vec4<f32>,      // (axis1.x, axis1.y, axis2.x, axis2.y) in NDC
  color: vec4<f32>,      // linear (r, g, b, opacity)
};

@group(0) @binding(0) var<uniform> u: ProjectUniforms;
@group(0) @binding(1) var<storage, read> deformedSplats: array<DeformedSplat>;
@group(0) @binding(2) var<storage, read_write> projectedSplats: array<ProjectedSplat>;
@group(0) @binding(3) var<storage, read_write> sortKeys: array<u32>;
@group(0) @binding(4) var<storage, read_write> sortVals: array<u32>;

fn srgbToLinear(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.15));
}

@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  let splatCount = u.counts.x;
  let paddedCount = u.counts.y;
  if (i >= paddedCount) {
    return;
  }

  if (i >= splatCount) {
    sortKeys[i] = 0xFFFFFFFFu;
    sortVals[i] = 0xFFFFFFFFu;
    return;
  }

  let s = deformedSplats[i];
  let opacity = s.posOpacity.w;
  if (opacity < 0.01) {
    projectedSplats[i] = ProjectedSplat(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0));
    sortKeys[i] = 0xFFFFFFFFu;
    sortVals[i] = i;
    return;
  }

  let viewPos4 = u.viewMat * vec4<f32>(s.posOpacity.xyz, 1.0);
  let t = viewPos4.xyz;
  let depth = -t.z;

  let clipPos = u.projMat * viewPos4;
  let invW = 1.0 / max(clipPos.w, 1e-6);
  let ndc = clipPos.xyz * invW;

  if (
    depth <= u.viewport.z ||
    depth >= u.viewport.w ||
    abs(ndc.x) > 1.35 ||
    abs(ndc.y) > 1.35 ||
    ndc.z < 0.0 ||
    ndc.z > 1.0
  ) {
    projectedSplats[i] = ProjectedSplat(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0));
    sortKeys[i] = 0xFFFFFFFFu;
    sortVals[i] = i;
    return;
  }

  let SigmaWorld = mat3x3<f32>(
    vec3<f32>(s.covA.x, s.covA.y, s.covA.z),
    vec3<f32>(s.covA.y, s.covA.w, s.covB.x),
    vec3<f32>(s.covA.z, s.covB.x, s.covB.y),
  );

  let W = mat3x3<f32>(u.viewMat[0].xyz, u.viewMat[1].xyz, u.viewMat[2].xyz);
  let SigmaView = W * SigmaWorld * transpose(W);

  let fx = 0.5 * u.viewport.x * u.projMat[0][0];
  let fy = 0.5 * u.viewport.y * u.projMat[1][1];
  let tanFovX = 1.0 / max(abs(u.projMat[0][0]), 1e-4);
  let tanFovY = 1.0 / max(abs(u.projMat[1][1]), 1e-4);
  let limX = 1.3 * tanFovX;
  let limY = 1.3 * tanFovY;

  let invZ = 1.0 / depth;
  let tx = clamp(t.x * invZ, -limX, limX) * depth;
  let ty = clamp(t.y * invZ, -limY, limY) * depth;

  let j0 = vec3<f32>(fx * invZ, 0.0, fx * tx * invZ * invZ);
  let j1 = vec3<f32>(0.0, fy * invZ, fy * ty * invZ * invZ);

  let sv_j0 = SigmaView * j0;
  let sv_j1 = SigmaView * j1;
  let a = dot(j0, sv_j0) + 0.3;
  let b = dot(j0, sv_j1);
  let c = dot(j1, sv_j1) + 0.3;

  let mid = 0.5 * (a + c);
  let halfDiff = 0.5 * (a - c);
  let disc = sqrt(max(0.0, halfDiff * halfDiff + b * b));
  let lambda1 = max(0.1, mid + disc);
  let lambda2 = max(0.1, mid - disc);

  var e1 = vec2<f32>(1.0, 0.0);
  if (disc > 1e-6) {
    if (a >= c) {
      e1 = normalize(vec2<f32>(halfDiff + disc, b));
    } else {
      e1 = normalize(vec2<f32>(b, -halfDiff + disc));
    }
  }
  let e2 = vec2<f32>(-e1.y, e1.x);

  let maxRadPx = min(u.viewport.x, u.viewport.y) * 0.4;
  let r1 = min(3.0 * sqrt(lambda1), maxRadPx);
  let r2 = min(3.0 * sqrt(lambda2), maxRadPx);

  let pxToNdc = vec2<f32>(2.0 / u.viewport.x, 2.0 / u.viewport.y);
  let axis1 = e1 * r1 * pxToNdc;
  let axis2 = e2 * r2 * pxToNdc;

  let linearRgb = srgbToLinear(vec3<f32>(s.covB.z, s.covB.w, s.colorNormal.x));

  projectedSplats[i] = ProjectedSplat(
    vec4<f32>(ndc.x, ndc.y, ndc.z, 1.0),
    vec4<f32>(axis1.x, axis1.y, axis2.x, axis2.y),
    vec4<f32>(linearRgb.r, linearRgb.g, linearRgb.b, opacity),
  );

  sortKeys[i] = 0x7FFFFFFFu - bitcast<u32>(depth);
  sortVals[i] = i;
}
`;
