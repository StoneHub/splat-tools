/**
 * Track 2 WGSL compute pass: PhysGaussian volumetric tetrahedral deformation + EWA 3D->2D projection.
 *
 * Uses 6 storage buffers (<= 8 universal WebGPU limit) with 64-byte cache-line-aligned
 * `TetRest` and `SplatRest` structs. Evaluates `mu' = sum(w_i * p_i)`, `F = Ds * Dm_inv`,
 * `Sigma' = F * Sigma0 * F^T`, projects into 2D screen-space NDC ellipse axes, and emits
 * back-to-front sortable 32-bit depth keys.
 */
export const TET_SPLAT_DEFORM_WGSL = /* wgsl */ `
struct DeformUniforms {
  viewMat: mat4x4<f32>,
  projMat: mat4x4<f32>,
  viewport: vec4<f32>,   // (width, height, near, far)
  counts: vec4<u32>,     // (splatCount, paddedCount, vertOffset, flags)
  params: vec4<f32>,     // (splatScale, strainMix, pad0, pad1)
};

struct TetRest {
  indices: vec4<u32>,
  dmInv0: vec4<f32>,
  dmInv1: vec4<f32>,
  dmInv2: vec4<f32>,
};

struct SplatRest {
  bary: vec4<f32>,       // (w0, w1, w2, w3)
  covA: vec4<f32>,       // (c00, c01, c02, c11)
  covB: vec4<f32>,       // (c12, c22, bitcast<f32>(tetIdx), 0.0)
  colorOp: vec4<f32>,    // sRGB (r, g, b, opacity)
};

struct ProjectedSplat {
  ndc: vec4<f32>,        // (ndcX, ndcY, ndcZ, visibleFlag)
  basis: vec4<f32>,      // (axis1.x, axis1.y, axis2.x, axis2.y) in NDC
  color: vec4<f32>,      // linear (r, g, b, opacity)
};

@group(0) @binding(0) var<uniform> u: DeformUniforms;
@group(0) @binding(1) var<storage, read> packedPos: array<f32>;
@group(0) @binding(2) var<storage, read> tets: array<TetRest>;
@group(0) @binding(3) var<storage, read> splats: array<SplatRest>;
@group(0) @binding(4) var<storage, read_write> projectedSplats: array<ProjectedSplat>;
@group(0) @binding(5) var<storage, read_write> sortKeys: array<u32>;
@group(0) @binding(6) var<storage, read_write> sortVals: array<u32>;

fn readVert(vid: u32) -> vec3<f32> {
  let base = (u.counts.z + vid) * 3u;
  return vec3<f32>(packedPos[base], packedPos[base + 1u], packedPos[base + 2u]);
}

fn srgbToLinear(c: vec3<f32>) -> vec3<f32> {
  return pow(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(2.2));
}

fn strainHeatmapColor(strain: f32) -> vec3<f32> {
  let t = clamp(strain * 1.15, 0.0, 1.0);
  let c0 = vec3<f32>(0.08, 0.22, 0.65);
  let c1 = vec3<f32>(0.05, 0.78, 0.85);
  let c2 = vec3<f32>(0.98, 0.72, 0.12);
  let c3 = vec3<f32>(0.98, 0.15, 0.48);
  if (t < 0.35) {
    return mix(c0, c1, t / 0.35);
  } else if (t < 0.7) {
    return mix(c1, c2, (t - 0.35) / 0.35);
  }
  return mix(c2, c3, (t - 0.7) / 0.3);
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

  let sp = splats[i];
  let tIdx = bitcast<u32>(sp.covB.z);
  let w = sp.bary;
  let tet = tets[tIdx];

  let p0 = readVert(tet.indices.x);
  let p1 = readVert(tet.indices.y);
  let p2 = readVert(tet.indices.z);
  let p3 = readVert(tet.indices.w);

  // 1. Deformed splat center via 4D barycentric coordinates
  let mu = w.x * p0 + w.y * p1 + w.z * p2 + w.w * p3;

  // 2. Deformation gradient F = Ds * Dm_inv
  let Ds = mat3x3<f32>(p1 - p0, p2 - p0, p3 - p0);
  let DmInv = mat3x3<f32>(tet.dmInv0.xyz, tet.dmInv1.xyz, tet.dmInv2.xyz);
  var F = Ds * DmInv;

  // Guard extreme stretch / numerical blowup so covariance stays well-conditioned
  let frobSq = dot(F[0], F[0]) + dot(F[1], F[1]) + dot(F[2], F[2]);
  if (!(frobSq > 0.0) || frobSq > 100.0) {
    F = mat3x3<f32>(
      vec3<f32>(1.0, 0.0, 0.0),
      vec3<f32>(0.0, 1.0, 0.0),
      vec3<f32>(0.0, 0.0, 1.0),
    );
  } else if (frobSq > 27.0) {
    let s = sqrt(27.0 / frobSq);
    F = mat3x3<f32>(F[0] * s, F[1] * s, F[2] * s);
  }

  // 3. View & clip projection + frustum cull
  let viewPos4 = u.viewMat * vec4<f32>(mu, 1.0);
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

  // 4. Rest 3D covariance Sigma0 and PhysGaussian transform Sigma' = F * Sigma0 * F^T
  let scaleSq = u.params.x * u.params.x;
  let c00 = sp.covA.x * scaleSq;
  let c01 = sp.covA.y * scaleSq;
  let c02 = sp.covA.z * scaleSq;
  let c11 = sp.covA.w * scaleSq;
  let c12 = sp.covB.x * scaleSq;
  let c22 = sp.covB.y * scaleSq;

  let Sigma0 = mat3x3<f32>(
    vec3<f32>(c00, c01, c02),
    vec3<f32>(c01, c11, c12),
    vec3<f32>(c02, c12, c22),
  );

  let useCovDeform = (u.counts.w & 1u) != 0u;
  var SigmaWorld = Sigma0;
  if (useCovDeform) {
    SigmaWorld = F * Sigma0 * transpose(F);
  }

  // 5. EWA 3D -> 2D covariance projection in pixel space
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

  // 6. 2D symmetric eigendecomposition -> principal NDC ellipse axes (3-sigma quad)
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

  let maxRadPx = min(u.viewport.x, u.viewport.y) * 0.45;
  let r1 = min(3.0 * sqrt(lambda1), maxRadPx);
  let r2 = min(3.0 * sqrt(lambda2), maxRadPx);

  let pxToNdc = vec2<f32>(2.0 / u.viewport.x, 2.0 / u.viewport.y);
  let axis1 = e1 * r1 * pxToNdc;
  let axis2 = e2 * r2 * pxToNdc;

  // 7. Color + optional elastic strain heatmap overlay (rotation-invariant ||F^T F - I||_F)
  var rgb = sp.colorOp.rgb;
  let strainMix = u.params.y;
  if (strainMix > 0.001) {
    let C = transpose(F) * F;
    let d0 = C[0] - vec3<f32>(1.0, 0.0, 0.0);
    let d1 = C[1] - vec3<f32>(0.0, 1.0, 0.0);
    let d2 = C[2] - vec3<f32>(0.0, 0.0, 1.0);
    let strain = sqrt(dot(d0, d0) + dot(d1, d1) + dot(d2, d2));
    rgb = mix(rgb, strainHeatmapColor(strain), strainMix);
  }

  let linearRgb = srgbToLinear(rgb);

  projectedSplats[i] = ProjectedSplat(
    vec4<f32>(ndc.x, ndc.y, ndc.z, 1.0),
    vec4<f32>(axis1.x, axis1.y, axis2.x, axis2.y),
    vec4<f32>(linearRgb.r, linearRgb.g, linearRgb.b, sp.colorOp.a),
  );

  sortKeys[i] = 0x7FFFFFFFu - bitcast<u32>(depth);
  sortVals[i] = i;
}
`;
