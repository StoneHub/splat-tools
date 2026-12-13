import type { ClothMeshData, ClothScenePresetId, ClothSplatCloud, ClothVec3 } from './types';

class Mulberry32 {
  private state: number;

  constructor(seed = 12345) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }
}

function vec3Sub(a: ClothVec3, b: ClothVec3): ClothVec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vec3Cross(a: ClothVec3, b: ClothVec3): ClothVec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

function vec3Normalize(v: ClothVec3): ClothVec3 {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (len < 1e-8) return [1, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function frameToQuaternion(
  T: ClothVec3,
  B: ClothVec3,
  N: ClothVec3
): [number, number, number, number] {
  const m00 = T[0], m01 = B[0], m02 = N[0];
  const m10 = T[1], m11 = B[1], m12 = N[1];
  const m20 = T[2], m21 = B[2], m22 = N[2];

  const trace = m00 + m11 + m22;
  let qw: number, qx: number, qy: number, qz: number;

  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (m21 - m12) * s;
    qy = (m02 - m20) * s;
    qz = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }

  const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
  return [qx / len, qy / len, qz / len, qw / len];
}

function stratifiedBarycentric(u: number, v: number): [number, number, number] {
  const sqrtU = Math.sqrt(u);
  return [1 - sqrtU, sqrtU * (1 - v), sqrtU * v];
}

function triangleArea(p0: ClothVec3, p1: ClothVec3, p2: ClothVec3): number {
  const e1 = vec3Sub(p1, p0);
  const e2 = vec3Sub(p2, p0);
  const cross = vec3Cross(e1, e2);
  return 0.5 * Math.sqrt(cross[0] * cross[0] + cross[1] * cross[1] + cross[2] * cross[2]);
}

function computeTangentFrame(
  p0: ClothVec3,
  p1: ClothVec3,
  p2: ClothVec3,
  uv0: [number, number],
  uv1: [number, number],
  uv2: [number, number]
): { T: ClothVec3; B: ClothVec3; N: ClothVec3 } {
  const e1 = vec3Sub(p1, p0);
  const e2 = vec3Sub(p2, p0);
  const du1 = uv1[0] - uv0[0];
  const dv1 = uv1[1] - uv0[1];
  const du2 = uv2[0] - uv0[0];
  const dv2 = uv2[1] - uv0[1];

  const det = du1 * dv2 - du2 * dv1;
  if (Math.abs(det) < 1e-8) {
    const N = vec3Normalize(vec3Cross(e1, e2));
    const T = vec3Normalize(e1);
    const B = vec3Normalize(vec3Cross(N, T));
    return { T, B, N };
  }

  const invDet = 1.0 / det;
  const T: ClothVec3 = [
    (dv2 * e1[0] - dv1 * e2[0]) * invDet,
    (dv2 * e1[1] - dv1 * e2[1]) * invDet,
    (dv2 * e1[2] - dv1 * e2[2]) * invDet
  ];
  const B: ClothVec3 = [
    (du1 * e2[0] - du2 * e1[0]) * invDet,
    (du1 * e2[1] - du2 * e1[1]) * invDet,
    (du1 * e2[2] - du2 * e1[2]) * invDet
  ];

  const N = vec3Normalize(vec3Cross(T, B));
  const Tnorm = vec3Normalize(T);
  const Bnorm = vec3Normalize(vec3Cross(N, Tnorm));
  return { T: Tnorm, B: Bnorm, N };
}

function generateFlagColor(u: number, v: number, prng: Mulberry32): [number, number, number] {
  let r = 0.08, g = 0.12, b = 0.28;
  const stripePos = v * 8;
  const stripePhase = stripePos - Math.floor(stripePos);
  if (stripePhase < 0.15 || (stripePhase > 0.4 && stripePhase < 0.55)) {
    r = 0.65; g = 0.18; b = 0.22;
  }
  if ((stripePhase > 0.2 && stripePhase < 0.3) || (stripePhase > 0.65 && stripePhase < 0.8)) {
    r = 0.92; g = 0.88; b = 0.78;
  }
  if (u < 0.3 && v > 0.3 && v < 0.7) {
    const diamond = Math.abs((u - 0.15) * 3.3) + Math.abs(v - 0.5);
    if (diamond < 0.12) {
      r = 0.85; g = 0.65; b = 0.15;
    } else if (diamond < 0.18) {
      r = 0.75; g = 0.55; b = 0.12;
    }
  }
  if (u < 0.045) {
    r *= 0.7; g *= 0.7; b *= 0.7;
  }
  const noise = prng.range(-0.03, 0.03);
  return [
    Math.max(0, Math.min(1, r + noise)),
    Math.max(0, Math.min(1, g + noise * 0.8)),
    Math.max(0, Math.min(1, b + noise * 0.6))
  ];
}

function generateCurtainColor(u: number, v: number, prng: Mulberry32): [number, number, number] {
  let r = 0.08, g = 0.32, b = 0.28;
  const patternScale = 6;
  const pu = (u * patternScale) % 1;
  const pv = (v * patternScale) % 1;
  const diamond = Math.abs(pu - 0.5) + Math.abs(pv - 0.5);
  if (diamond < 0.35) {
    r = 0.72; g = 0.58; b = 0.18;
  } else if (diamond < 0.45) {
    r = 0.48; g = 0.38; b = 0.15;
  }
  const pleat = Math.sin(u * 12 * Math.PI * 2) * 0.08;
  r += pleat * 0.5; g += pleat; b += pleat * 0.8;
  if (v < 0.06) {
    r = 0.68; g = 0.52; b = 0.16;
    const braid = Math.sin(u * 40) * 0.1;
    r += braid; g += braid * 0.7; b += braid * 0.3;
  }
  const noise = prng.range(-0.025, 0.025);
  return [
    Math.max(0, Math.min(1, r + noise)),
    Math.max(0, Math.min(1, g + noise)),
    Math.max(0, Math.min(1, b + noise))
  ];
}

function generateDrapeColor(u: number, v: number, prng: Mulberry32): [number, number, number] {
  let r = 0.68, g = 0.32, b = 0.22;
  const warpStripe = Math.floor(u * 12) % 4;
  if (warpStripe === 1) {
    r = 0.18; g = 0.22; b = 0.38;
  } else if (warpStripe === 2) {
    r = 0.78; g = 0.58; b = 0.22;
  } else if (warpStripe === 3) {
    r = 0.88; g = 0.82; b = 0.72;
  }
  const weftStripe = Math.floor(v * 10) % 4;
  if (weftStripe === 1) {
    r = r * 0.3 + 0.18 * 0.7;
    g = g * 0.3 + 0.22 * 0.7;
    b = b * 0.3 + 0.38 * 0.7;
  } else if (weftStripe === 2) {
    r = r * 0.3 + 0.78 * 0.7;
    g = g * 0.3 + 0.58 * 0.7;
    b = b * 0.3 + 0.22 * 0.7;
  }
  const twill = (u + v) * 20;
  const shading = Math.sin((twill - Math.floor(twill)) * Math.PI) * 0.06;
  r += shading; g += shading * 0.8; b += shading * 0.6;
  if (u < 0.08 || u > 0.92 || v < 0.08 || v > 0.92) {
    r *= 0.85; g *= 0.85; b *= 0.85;
  }
  const noise = prng.range(-0.035, 0.035);
  return [
    Math.max(0, Math.min(1, r + noise)),
    Math.max(0, Math.min(1, g + noise)),
    Math.max(0, Math.min(1, b + noise))
  ];
}

export function generateProceduralClothSplats(
  mesh: ClothMeshData,
  preset: ClothScenePresetId,
  options?: { targetCount?: number; seed?: number }
): ClothSplatCloud {
  const targetCount =
    options?.targetCount ?? (preset === 'curtain' ? 40000 : 36000);
  const prng = new Mulberry32(options?.seed ?? 54321);
  const { positions: meshPositions, triangles, uvs, triangleCount } = mesh;

  const cumulativeAreas = new Float64Array(triangleCount);
  let cumArea = 0;
  for (let tri = 0; tri < triangleCount; tri++) {
    const i0 = triangles[tri * 3];
    const i1 = triangles[tri * 3 + 1];
    const i2 = triangles[tri * 3 + 2];
    const p0: ClothVec3 = [meshPositions[i0 * 3], meshPositions[i0 * 3 + 1], meshPositions[i0 * 3 + 2]];
    const p1: ClothVec3 = [meshPositions[i1 * 3], meshPositions[i1 * 3 + 1], meshPositions[i1 * 3 + 2]];
    const p2: ClothVec3 = [meshPositions[i2 * 3], meshPositions[i2 * 3 + 1], meshPositions[i2 * 3 + 2]];
    cumArea += triangleArea(p0, p1, p2);
    cumulativeAreas[tri] = cumArea;
  }

  const spacing = Math.sqrt(cumArea / targetCount);
  const majorAxis = 1.65 * spacing;
  const minorAxis = 0.95 * spacing;
  const thickness = 0.28 * spacing;

  const count = targetCount;
  const outPositions = new Float32Array(count * 3);
  const outScales = new Float32Array(count * 3);
  const outRotations = new Float32Array(count * 4);
  const outColors = new Float32Array(count * 3);
  const outOpacities = new Float32Array(count);
  const outTriangleIndices = new Uint32Array(count);
  const outBarycentrics = new Float32Array(count * 3);
  const outNormalOffsets = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const targetArea = ((i + prng.next()) / count) * cumArea;
    let lo = 0;
    let hi = triangleCount - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cumulativeAreas[mid] < targetArea) lo = mid + 1;
      else hi = mid;
    }
    const triIdx = lo;

    const i0 = triangles[triIdx * 3];
    const i1 = triangles[triIdx * 3 + 1];
    const i2 = triangles[triIdx * 3 + 2];

    const p0: ClothVec3 = [meshPositions[i0 * 3], meshPositions[i0 * 3 + 1], meshPositions[i0 * 3 + 2]];
    const p1: ClothVec3 = [meshPositions[i1 * 3], meshPositions[i1 * 3 + 1], meshPositions[i1 * 3 + 2]];
    const p2: ClothVec3 = [meshPositions[i2 * 3], meshPositions[i2 * 3 + 1], meshPositions[i2 * 3 + 2]];

    const uv0: [number, number] = [uvs[i0 * 2], uvs[i0 * 2 + 1]];
    const uv1: [number, number] = [uvs[i1 * 2], uvs[i1 * 2 + 1]];
    const uv2: [number, number] = [uvs[i2 * 2], uvs[i2 * 2 + 1]];

    const [b0, b1, b2] = stratifiedBarycentric(prng.next(), prng.next());
    const pos: ClothVec3 = [
      b0 * p0[0] + b1 * p1[0] + b2 * p2[0],
      b0 * p0[1] + b1 * p1[1] + b2 * p2[1],
      b0 * p0[2] + b1 * p1[2] + b2 * p2[2]
    ];

    const u = b0 * uv0[0] + b1 * uv1[0] + b2 * uv2[0];
    const v = b0 * uv0[1] + b1 * uv1[1] + b2 * uv2[1];

    const { T, B, N } = computeTangentFrame(p0, p1, p2, uv0, uv1, uv2);
    const rot = frameToQuaternion(T, B, N);
    outRotations[i * 4] = rot[0];
    outRotations[i * 4 + 1] = rot[1];
    outRotations[i * 4 + 2] = rot[2];
    outRotations[i * 4 + 3] = rot[3];

    const threadType = prng.next();
    let scale: ClothVec3;
    let normalOffset = 0;
    let opacity = 0.85;

    if (threadType < 0.45) {
      scale = [majorAxis, minorAxis, thickness];
    } else if (threadType < 0.9) {
      scale = [minorAxis, majorAxis, thickness];
    } else {
      scale = [minorAxis * 0.7, minorAxis * 0.7, thickness * 0.5];
      normalOffset = prng.range(0.0012, 0.0028) * (prng.next() > 0.5 ? 1 : -1);
      opacity = prng.range(0.45, 0.65);
    }

    const color =
      preset === 'flag'
        ? generateFlagColor(u, v, prng)
        : preset === 'curtain'
          ? generateCurtainColor(u, v, prng)
          : generateDrapeColor(u, v, prng);

    outPositions[i * 3] = pos[0] + normalOffset * N[0];
    outPositions[i * 3 + 1] = pos[1] + normalOffset * N[1];
    outPositions[i * 3 + 2] = pos[2] + normalOffset * N[2];

    outScales[i * 3] = scale[0];
    outScales[i * 3 + 1] = scale[1];
    outScales[i * 3 + 2] = scale[2];

    outColors[i * 3] = color[0];
    outColors[i * 3 + 1] = color[1];
    outColors[i * 3 + 2] = color[2];

    outOpacities[i] = opacity;
    outTriangleIndices[i] = triIdx;
    outBarycentrics[i * 3] = b0;
    outBarycentrics[i * 3 + 1] = b1;
    outBarycentrics[i * 3 + 2] = b2;
    outNormalOffsets[i] = normalOffset;
  }

  const label =
    preset === 'flag'
      ? 'Woven Flag'
      : preset === 'curtain'
        ? 'Silk Curtain'
        : 'Orb Drape';

  return {
    count,
    positions: outPositions,
    scales: outScales,
    rotations: outRotations,
    colors: outColors,
    opacities: outOpacities,
    triangleIndices: outTriangleIndices,
    barycentrics: outBarycentrics,
    normalOffsets: outNormalOffsets,
    label
  };
}
