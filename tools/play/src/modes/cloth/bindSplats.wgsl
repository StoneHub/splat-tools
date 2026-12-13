// Track 1: GPU Cloth-to-Splat Barycentric & Tangent-Frame Binding Compute Pass
// Reads NeDO's live packed float32x3 vertex positions & smooth normals directly (zero CPU readback),
// reconstructs each triangle's exact 3x3 deformation gradient F = Ds * Dm_inv,
// transforms splat center μ' and 3D covariance Σ' = F Σ0 Fᵀ,
// and applies two-sided normal-delta relighting modulation for realistic fold shadows.
//
// Uses 6 storage buffers (<= 8 universal WebGPU baseline limit).

struct BindUniforms {
  splatCount: u32,
  posFloatOffset: u32,
  normFloatOffset: u32,
  _pad0: u32,

  relightStrength: f32,
  scaleBoost: f32,
  _pad1: f32,
  _pad2: f32,

  keyLightDir: vec4<f32>,
  fillLightDir: vec4<f32>,
};

struct SplatBindRecord {
  triIndex: u32,
  b0: f32,
  b1: f32,
  b2: f32,

  normalOffset: f32,
  c00: f32,
  c01: f32,
  c02: f32,

  c11: f32,
  c12: f32,
  c22: f32,
  opacity: f32,

  colorR: f32,
  colorG: f32,
  colorB: f32,
  restNx: f32,

  restNy: f32,
  restNz: f32,
  pad0: f32,
  pad1: f32,
};

struct DeformedSplat {
  posOpacity: vec4<f32>,
  covA: vec4<f32>,
  covB: vec4<f32>,
  colorNormal: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: BindUniforms;
@group(0) @binding(1) var<storage, read> nedoPositions: array<f32>;
@group(0) @binding(2) var<storage, read> nedoNormals: array<f32>;
@group(0) @binding(3) var<storage, read> triIndices: array<u32>;
@group(0) @binding(4) var<storage, read> triRestInv: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> splatBindings: array<SplatBindRecord>;
@group(0) @binding(6) var<storage, read_write> deformedSplats: array<DeformedSplat>;

fn loadPos(vIdx: u32) -> vec3<f32> {
  let o = u.posFloatOffset + vIdx * 3u;
  return vec3<f32>(nedoPositions[o], nedoPositions[o + 1u], nedoPositions[o + 2u]);
}

fn loadNorm(vIdx: u32) -> vec3<f32> {
  let o = u.normFloatOffset + vIdx * 3u;
  return vec3<f32>(nedoNormals[o], nedoNormals[o + 1u], nedoNormals[o + 2u]);
}

fn clothShade(n: vec3<f32>, keyDir: vec3<f32>, fillDir: vec3<f32>) -> f32 {
  let ndl = dot(n, keyDir);
  let frontKey = max(0.0, (ndl + 0.25) / 1.25);
  let backKey = max(0.0, (-ndl + 0.15) / 1.15) * 0.52;
  let keyTerm = max(frontKey, backKey);
  let fillTerm = abs(dot(n, fillDir)) * 0.28;
  let hemi = 0.24 + 0.14 * (0.5 + 0.5 * n.y);
  return hemi + 0.72 * keyTerm + fillTerm;
}

@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u.splatCount) {
    return;
  }

  let rec = splatBindings[idx];
  let tri = rec.triIndex;
  let tBase = tri * 3u;

  let i0 = triIndices[tBase];
  let i1 = triIndices[tBase + 1u];
  let i2 = triIndices[tBase + 2u];

  let p0 = loadPos(i0);
  let p1 = loadPos(i1);
  let p2 = loadPos(i2);

  let e0 = p1 - p0;
  let e1 = p2 - p0;

  let vn0 = loadNorm(i0);
  let vn1 = loadNorm(i1);
  let vn2 = loadNorm(i2);
  let rawSmoothN = rec.b0 * vn0 + rec.b1 * vn1 + rec.b2 * vn2;
  let smoothLen = length(rawSmoothN);

  let faceCross = cross(e0, e1);
  let faceLen = length(faceCross);
  var faceN: vec3<f32>;
  if (faceLen > 1e-9) {
    faceN = faceCross / faceLen;
  } else if (smoothLen > 1e-6) {
    faceN = rawSmoothN / smoothLen;
  } else {
    faceN = vec3<f32>(0.0, 1.0, 0.0);
  }

  var smoothN: vec3<f32>;
  if (smoothLen > 1e-6) {
    smoothN = rawSmoothN / smoothLen;
  } else {
    smoothN = faceN;
  }

  // Deformed splat center μ'
  let center = rec.b0 * p0 + rec.b1 * p1 + rec.b2 * p2 + rec.normalOffset * smoothN;

  // Reconstruct deformation gradient F = Ds * Dm_inv
  let invC0 = triRestInv[tBase].xyz;
  let invC1 = triRestInv[tBase + 1u].xyz;
  let invC2 = triRestInv[tBase + 2u].xyz;

  let Ds = mat3x3<f32>(e0, e1, faceN);
  let DmInv = mat3x3<f32>(invC0, invC1, invC2);
  var F = Ds * DmInv;

  // Guard against extreme singular stretch (> 4x) to prevent covariance blowup
  let c0Len = length(F[0]);
  let c1Len = length(F[1]);
  let c2Len = length(F[2]);
  if (c0Len > 4.0) { F[0] = F[0] * (4.0 / c0Len); }
  if (c1Len > 4.0) { F[1] = F[1] * (4.0 / c1Len); }
  if (c2Len > 4.0) { F[2] = F[2] * (4.0 / c2Len); }

  // Symmetric rest 3D covariance Σ0
  let Sigma0 = mat3x3<f32>(
    vec3<f32>(rec.c00, rec.c01, rec.c02),
    vec3<f32>(rec.c01, rec.c11, rec.c12),
    vec3<f32>(rec.c02, rec.c12, rec.c22),
  );

  // Deformed covariance Σ' = (scaleBoost^2) * F * Σ0 * Fᵀ
  let s2 = u.scaleBoost * u.scaleBoost;
  let SigmaPrime = (F * Sigma0 * transpose(F)) * s2;

  // Normal-delta relighting modulation for realistic fold shadows & sheen
  let restN = vec3<f32>(rec.restNx, rec.restNy, rec.restNz);
  let keyDir = u.keyLightDir.xyz;
  let fillDir = u.fillLightDir.xyz;
  let restShade = clothShade(restN, keyDir, fillDir);
  let defShade = clothShade(smoothN, keyDir, fillDir);
  let ratio = clamp(defShade / max(restShade, 0.15), 0.42, 1.55);
  let gain = mix(1.0, ratio, u.relightStrength);

  let modColor = clamp(vec3<f32>(rec.colorR, rec.colorG, rec.colorB) * gain, vec3<f32>(0.0), vec3<f32>(1.5));

  var out: DeformedSplat;
  out.posOpacity = vec4<f32>(center, rec.opacity);
  out.covA = vec4<f32>(SigmaPrime[0][0], SigmaPrime[0][1], SigmaPrime[0][2], SigmaPrime[1][1]);
  out.covB = vec4<f32>(SigmaPrime[1][2], SigmaPrime[2][2], modColor.r, modColor.g);
  out.colorNormal = vec4<f32>(modColor.b, smoothN.x, smoothN.y, smoothN.z);
  deformedSplats[idx] = out;
}
