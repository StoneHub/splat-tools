import type { TetProceduralSplatId, TetSplatBounds, TetSplatCloud } from './types';

function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampScale(v: number): number {
  return v < 0.004 ? 0.004 : v > 0.03 ? 0.03 : v;
}

export function computeTetSplatBounds(positions: Float32Array): TetSplatBounds {
  const count = positions.length / 3;
  if (count === 0) {
    return {
      min: [0, 0, 0],
      max: [0, 0, 0],
      center: [0, 0, 0],
      size: [0, 0, 0]
    };
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
    size: [maxX - minX, maxY - minY, maxZ - minZ]
  };
}

export function normalizeTetSplatCloud(
  cloud: Omit<TetSplatCloud, 'bounds'> & { bounds?: TetSplatBounds },
  options?: { targetExtent?: number; baseY?: number; maxSplats?: number; flipY?: boolean }
): TetSplatCloud {
  const targetExtent = options?.targetExtent ?? 0.44;
  const baseY = options?.baseY ?? 0.52;
  const maxSplats = options?.maxSplats ?? 65_536;
  const flipY = options?.flipY ?? false;

  let positions = new Float32Array(cloud.positions);
  let scales = new Float32Array(cloud.scales);
  let rotations = new Float32Array(cloud.rotations);
  let colors = new Float32Array(cloud.colors);
  let opacities = new Float32Array(cloud.opacities);
  let count = cloud.count;

  if (flipY && count > 0) {
    for (let i = 0; i < count; i++) {
      positions[i * 3 + 1] = -positions[i * 3 + 1];
      positions[i * 3 + 2] = -positions[i * 3 + 2];
      const qx = rotations[i * 4];
      const qy = rotations[i * 4 + 1];
      const qz = rotations[i * 4 + 2];
      const qw = rotations[i * 4 + 3];
      rotations[i * 4] = qw;
      rotations[i * 4 + 1] = -qz;
      rotations[i * 4 + 2] = qy;
      rotations[i * 4 + 3] = -qx;
    }
  }

  if (count > maxSplats && count > 0) {
    const ratio = Math.sqrt(count / maxSplats);
    const stride = count / maxSplats;
    const newPos = new Float32Array(maxSplats * 3);
    const newScales = new Float32Array(maxSplats * 3);
    const newRots = new Float32Array(maxSplats * 4);
    const newColors = new Float32Array(maxSplats * 3);
    const newOpac = new Float32Array(maxSplats);

    for (let s = 0; s < maxSplats; s++) {
      const src = Math.min(count - 1, Math.floor(s * stride));
      for (let c = 0; c < 3; c++) {
        newPos[s * 3 + c] = positions[src * 3 + c];
        newScales[s * 3 + c] = scales[src * 3 + c] * ratio;
        newColors[s * 3 + c] = colors[src * 3 + c];
      }
      for (let c = 0; c < 4; c++) {
        newRots[s * 4 + c] = rotations[src * 4 + c];
      }
      newOpac[s] = opacities[src];
    }

    positions = newPos;
    scales = newScales;
    rotations = newRots;
    colors = newColors;
    opacities = newOpac;
    count = maxSplats;
  }

  if (count === 0) {
    return {
      name: cloud.name,
      count: 0,
      positions,
      scales,
      rotations,
      colors,
      opacities,
      bounds: computeTetSplatBounds(positions)
    };
  }

  const raw = computeTetSplatBounds(positions);
  const maxDim = Math.max(raw.size[0], raw.size[1], raw.size[2]);
  const scale = maxDim > 0 ? targetExtent / maxDim : 1;

  for (let i = 0; i < count; i++) {
    positions[i * 3] = (positions[i * 3] - raw.center[0]) * scale;
    positions[i * 3 + 1] = (positions[i * 3 + 1] - raw.min[1]) * scale + baseY;
    positions[i * 3 + 2] = (positions[i * 3 + 2] - raw.center[2]) * scale;
    scales[i * 3] *= scale;
    scales[i * 3 + 1] *= scale;
    scales[i * 3 + 2] *= scale;
  }

  return {
    name: cloud.name,
    count,
    positions,
    scales,
    rotations,
    colors,
    opacities,
    bounds: computeTetSplatBounds(positions)
  };
}

function tangentQuatFromNormal(
  nx: number,
  ny: number,
  nz: number,
  spin: number
): [number, number, number, number] {
  const nLen = Math.hypot(nx, ny, nz);
  let ux = 0, uy = 1, uz = 0;
  if (nLen > 1e-8) {
    ux = nx / nLen;
    uy = ny / nLen;
    uz = nz / nLen;
  }

  let ax = 0, ay = 0, az = 0, aw = 1;
  if (uy > 0.9999) {
    aw = 1;
  } else if (uy < -0.9999) {
    ax = 1; aw = 0;
  } else {
    const cx = uz;
    const cz = -ux;
    const s = Math.sqrt((1 + uy) * 2);
    ax = cx / s;
    az = cz / s;
    aw = 0.5 * s;
  }

  const hs = Math.sin(spin * 0.5);
  const hc = Math.cos(spin * 0.5);
  const qx = ax * hc - az * hs;
  const qy = ay * hc + aw * hs;
  const qz = az * hc + ax * hs;
  const qw = aw * hc - ay * hs;

  const qLen = Math.hypot(qx, qy, qz, qw);
  return qLen > 1e-8 ? [qx / qLen, qy / qLen, qz / qLen, qw / qLen] : [0, 0, 0, 1];
}

function shadeSplatColor(
  r: number,
  g: number,
  b: number,
  nx: number,
  ny: number,
  nz: number,
  gloss = 0.22
): [number, number, number] {
  const ndl = Math.max(0, nx * 0.48 + ny * 0.72 + nz * 0.5);
  const fill = Math.max(0, -nx * 0.4 + ny * 0.65 - nz * 0.25);
  const spec = Math.pow(Math.max(0, nx * 0.35 + ny * 0.7 + nz * 0.62), 10) * gloss;
  const lum = 0.46 + 0.52 * ndl + 0.14 * fill;
  return [
    clamp01(r * lum + spec),
    clamp01(g * lum + spec * 0.96),
    clamp01(b * lum + spec * 1.04)
  ];
}

function hsv2rgb(h: number, s: number, v: number): [number, number, number] {
  const hue = ((h % 1) + 1) % 1;
  const c = v * s;
  const x = c * (1 - Math.abs(((hue * 6) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  const seg = Math.floor(hue * 6);
  if (seg === 0) [r, g, b] = [c, x, 0];
  else if (seg === 1) [r, g, b] = [x, c, 0];
  else if (seg === 2) [r, g, b] = [0, c, x];
  else if (seg === 3) [r, g, b] = [0, x, c];
  else if (seg === 4) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r + m, g + m, b + m];
}

function lerpColor(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number
): [number, number, number] {
  const u = clamp01(t);
  return [
    a[0] + (b[0] - a[0]) * u,
    a[1] + (b[1] - a[1]) * u,
    a[2] + (b[2] - a[2]) * u
  ];
}

function sdEllipsoid(
  px: number, py: number, pz: number,
  cx: number, cy: number, cz: number,
  rx: number, ry: number, rz: number
): number {
  const dx = (px - cx) / rx;
  const dy = (py - cy) / ry;
  const dz = (pz - cz) / rz;
  const k0 = Math.hypot(dx, dy, dz);
  const k1 = Math.hypot(dx / rx, dy / ry, dz / rz);
  if (k1 < 1e-10) return -Math.min(rx, ry, rz);
  return (k0 * (k0 - 1)) / k1;
}

function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

function sdfGradient(
  sdf: (x: number, y: number, z: number) => number,
  x: number, y: number, z: number,
  eps = 5e-4
): [number, number, number] {
  const gx = sdf(x + eps, y, z) - sdf(x - eps, y, z);
  const gy = sdf(x, y + eps, z) - sdf(x, y - eps, z);
  const gz = sdf(x, y, z + eps) - sdf(x, y, z - eps);
  const len = Math.hypot(gx, gy, gz);
  return len > 1e-10 ? [gx / len, gy / len, gz / len] : [0, 1, 0];
}

function randUnitSphere(rng: () => number): [number, number, number] {
  const u = rng() * 2 - 1;
  const phi = rng() * Math.PI * 2;
  const r = Math.sqrt(Math.max(0, 1 - u * u));
  return [r * Math.cos(phi), u, r * Math.sin(phi)];
}

export function createProceduralTetSplat(
  id: TetProceduralSplatId,
  options?: { targetCount?: number; baseY?: number }
): TetSplatCloud {
  const targetCount = options?.targetCount ?? 14_000;
  const baseY = options?.baseY ?? 0.52;

  const positions = new Float32Array(targetCount * 3);
  const scales = new Float32Array(targetCount * 3);
  const rotations = new Float32Array(targetCount * 4);
  const colors = new Float32Array(targetCount * 3);
  const opacities = new Float32Array(targetCount);

  const rng = mulberry32(42 + id.length * 997);

  switch (id) {
    case 'gummy-bear':
      generateGummyBear(positions, scales, rotations, colors, opacities, targetCount, baseY, rng);
      break;
    case 'jelly-torus':
      generateJellyTorus(positions, scales, rotations, colors, opacities, targetCount, baseY, rng);
      break;
    case 'marbled-orb':
      generateMarbledOrb(positions, scales, rotations, colors, opacities, targetCount, baseY, rng);
      break;
    case 'layered-cube':
      generateLayeredCube(positions, scales, rotations, colors, opacities, targetCount, baseY, rng);
      break;
  }

  const rawBounds = computeTetSplatBounds(positions);
  const shiftX = -rawBounds.center[0];
  const shiftY = baseY - rawBounds.min[1];
  const shiftZ = -rawBounds.center[2];
  for (let i = 0; i < targetCount; i++) {
    positions[i * 3 + 0] += shiftX;
    positions[i * 3 + 1] += shiftY;
    positions[i * 3 + 2] += shiftZ;
  }

  return {
    name: id,
    count: targetCount,
    positions,
    scales,
    rotations,
    colors,
    opacities,
    bounds: computeTetSplatBounds(positions)
  };
}

function generateGummyBear(
  positions: Float32Array,
  scales: Float32Array,
  rotations: Float32Array,
  colors: Float32Array,
  opacities: Float32Array,
  count: number,
  baseY: number,
  rng: () => number
): void {
  const parts = [
    { cx: 0, cy: baseY + 0.165, cz: 0, rx: 0.105, ry: 0.12, rz: 0.085, weight: 0.3 },
    { cx: 0, cy: baseY + 0.325, cz: 0.008, rx: 0.092, ry: 0.086, rz: 0.084, weight: 0.25 },
    { cx: -0.068, cy: baseY + 0.398, cz: 0.002, rx: 0.036, ry: 0.036, rz: 0.024, weight: 0.055 },
    { cx: 0.068, cy: baseY + 0.398, cz: 0.002, rx: 0.036, ry: 0.036, rz: 0.024, weight: 0.055 },
    { cx: 0, cy: baseY + 0.304, cz: 0.082, rx: 0.036, ry: 0.028, rz: 0.032, weight: 0.045 },
    { cx: -0.105, cy: baseY + 0.205, cz: 0.026, rx: 0.042, ry: 0.056, rz: 0.038, weight: 0.075 },
    { cx: 0.105, cy: baseY + 0.205, cz: 0.026, rx: 0.042, ry: 0.056, rz: 0.038, weight: 0.075 },
    { cx: -0.056, cy: baseY + 0.055, cz: 0.034, rx: 0.044, ry: 0.052, rz: 0.056, weight: 0.0725 },
    { cx: 0.056, cy: baseY + 0.055, cz: 0.034, rx: 0.044, ry: 0.052, rz: 0.056, weight: 0.0725 }
  ];

  const cdf: number[] = [];
  let sumW = 0;
  for (const p of parts) {
    sumW += p.weight;
    cdf.push(sumW);
  }

  const sdf = (x: number, y: number, z: number): number => {
    let d = sdEllipsoid(x, y, z, parts[0].cx, parts[0].cy, parts[0].cz, parts[0].rx, parts[0].ry, parts[0].rz);
    d = smin(d, sdEllipsoid(x, y, z, parts[1].cx, parts[1].cy, parts[1].cz, parts[1].rx, parts[1].ry, parts[1].rz), 0.032);
    d = smin(d, sdEllipsoid(x, y, z, parts[2].cx, parts[2].cy, parts[2].cz, parts[2].rx, parts[2].ry, parts[2].rz), 0.014);
    d = smin(d, sdEllipsoid(x, y, z, parts[3].cx, parts[3].cy, parts[3].cz, parts[3].rx, parts[3].ry, parts[3].rz), 0.014);
    d = smin(d, sdEllipsoid(x, y, z, parts[4].cx, parts[4].cy, parts[4].cz, parts[4].rx, parts[4].ry, parts[4].rz), 0.014);
    d = smin(d, sdEllipsoid(x, y, z, parts[5].cx, parts[5].cy, parts[5].cz, parts[5].rx, parts[5].ry, parts[5].rz), 0.022);
    d = smin(d, sdEllipsoid(x, y, z, parts[6].cx, parts[6].cy, parts[6].cz, parts[6].rx, parts[6].ry, parts[6].rz), 0.022);
    d = smin(d, sdEllipsoid(x, y, z, parts[7].cx, parts[7].cy, parts[7].cz, parts[7].rx, parts[7].ry, parts[7].rz), 0.022);
    d = smin(d, sdEllipsoid(x, y, z, parts[8].cx, parts[8].cy, parts[8].cz, parts[8].rx, parts[8].ry, parts[8].rz), 0.022);
    return d;
  };

  const cBottom: [number, number, number] = [0.96, 0.24, 0.44];
  const cMid: [number, number, number] = [0.99, 0.46, 0.3];
  const cTop: [number, number, number] = [1.0, 0.74, 0.24];

  const eyeCount = Math.min(260, Math.floor(count * 0.022));
  const bodyCount = count - eyeCount;

  for (let i = 0; i < bodyCount; i++) {
    const rPick = rng() * sumW;
    let pIdx = 0;
    while (pIdx < cdf.length - 1 && rPick > cdf[pIdx]) pIdx++;
    const part = parts[pIdx];

    const [dx, dy, dz] = randUnitSphere(rng);
    const isInterior = rng() < 0.18;
    const radialScale = isInterior ? 0.35 + rng() * 0.52 : 1.0;

    let x = part.cx + dx * part.rx * radialScale;
    let y = part.cy + dy * part.ry * radialScale;
    let z = part.cz + dz * part.rz * radialScale;

    let nx = dx / part.rx;
    let ny = dy / part.ry;
    let nz = dz / part.rz;

    if (!isInterior) {
      for (let step = 0; step < 2; step++) {
        const d = sdf(x, y, z);
        const g = sdfGradient(sdf, x, y, z);
        nx = g[0]; ny = g[1]; nz = g[2];
        x -= d * nx;
        y -= d * ny;
        z -= d * nz;
      }
    } else {
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 1e-8) {
        nx /= nLen; ny /= nLen; nz /= nLen;
      }
    }

    positions[i * 3 + 0] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;

    const baseR = isInterior ? 0.011 + rng() * 0.007 : 0.0075 + rng() * 0.0045;
    scales[i * 3 + 0] = clampScale(baseR * (isInterior ? 1.05 : 1.45));
    scales[i * 3 + 1] = clampScale(baseR * (isInterior ? 0.95 : 0.42));
    scales[i * 3 + 2] = clampScale(baseR * (isInterior ? 1.05 : 1.15));

    const q = tangentQuatFromNormal(nx, ny, nz, rng() * Math.PI * 2);
    rotations[i * 4 + 0] = q[0];
    rotations[i * 4 + 1] = q[1];
    rotations[i * 4 + 2] = q[2];
    rotations[i * 4 + 3] = q[3];

    const hT = clamp01((y - baseY) / 0.43);
    let baseCol = hT < 0.5
      ? lerpColor(cBottom, cMid, hT * 2)
      : lerpColor(cMid, cTop, (hT - 0.5) * 2);

    const bellyDist = Math.hypot(x / 0.055, (y - (baseY + 0.155)) / 0.068, (z - 0.075) / 0.045);
    if (bellyDist < 1.0 && !isInterior) {
      baseCol = lerpColor(baseCol, [1.0, 0.88, 0.72], (1 - bellyDist) * 0.45);
    }

    const shaded = isInterior
      ? [baseCol[0] * 0.85, baseCol[1] * 0.75, baseCol[2] * 0.75]
      : shadeSplatColor(baseCol[0], baseCol[1], baseCol[2], nx, ny, nz, 0.28);

    colors[i * 3 + 0] = shaded[0];
    colors[i * 3 + 1] = shaded[1];
    colors[i * 3 + 2] = shaded[2];
    opacities[i] = isInterior ? 0.38 + rng() * 0.2 : 0.86 + rng() * 0.12;
  }

  const features = [
    { cx: -0.036, cy: baseY + 0.342, cz: 0.082, r: 0.013, col: [0.07, 0.06, 0.09] as const },
    { cx: 0.036, cy: baseY + 0.342, cz: 0.082, r: 0.013, col: [0.07, 0.06, 0.09] as const },
    { cx: 0.0, cy: baseY + 0.312, cz: 0.111, r: 0.014, col: [0.16, 0.06, 0.1] as const }
  ];

  for (let k = 0; k < eyeCount; k++) {
    const i = bodyCount + k;
    const f = features[k % features.length];
    const [dx, dy, dz] = randUnitSphere(rng);
    positions[i * 3 + 0] = f.cx + dx * f.r;
    positions[i * 3 + 1] = f.cy + dy * f.r;
    positions[i * 3 + 2] = f.cz + dz * f.r;

    scales[i * 3 + 0] = 0.0055;
    scales[i * 3 + 1] = 0.004;
    scales[i * 3 + 2] = 0.0055;

    const q = tangentQuatFromNormal(dx, dy, dz, rng() * Math.PI * 2);
    rotations[i * 4 + 0] = q[0];
    rotations[i * 4 + 1] = q[1];
    rotations[i * 4 + 2] = q[2];
    rotations[i * 4 + 3] = q[3];

    const shaded = shadeSplatColor(f.col[0], f.col[1], f.col[2], dx, dy, dz, 0.55);
    colors[i * 3 + 0] = shaded[0];
    colors[i * 3 + 1] = shaded[1];
    colors[i * 3 + 2] = shaded[2];
    opacities[i] = 0.96;
  }
}

function generateJellyTorus(
  positions: Float32Array,
  scales: Float32Array,
  rotations: Float32Array,
  colors: Float32Array,
  opacities: Float32Array,
  count: number,
  baseY: number,
  rng: () => number
): void {
  const R = 0.135;
  const r = 0.072;
  const cy = baseY + r;

  for (let i = 0; i < count; i++) {
    const theta = rng() * Math.PI * 2;
    const phi = rng() * Math.PI * 2;
    const isInterior = rng() < 0.2;
    const rad = isInterior ? Math.sqrt(rng()) * r * 0.85 : r * (0.94 + rng() * 0.06);

    const cosT = Math.cos(theta), sinT = Math.sin(theta);
    const cosP = Math.cos(phi), sinP = Math.sin(phi);

    positions[i * 3 + 0] = (R + rad * cosP) * cosT;
    positions[i * 3 + 1] = cy + rad * sinP;
    positions[i * 3 + 2] = (R + rad * cosP) * sinT;

    const nx = cosP * cosT;
    const ny = sinP;
    const nz = cosP * sinT;

    const baseS = isInterior ? 0.009 + rng() * 0.005 : 0.0075 + rng() * 0.004;
    scales[i * 3 + 0] = clampScale(baseS * (isInterior ? 1.0 : 1.95));
    scales[i * 3 + 1] = clampScale(baseS * (isInterior ? 0.9 : 0.4));
    scales[i * 3 + 2] = clampScale(baseS * (isInterior ? 1.0 : 0.95));

    const q = tangentQuatFromNormal(nx, ny, nz, theta + phi * 0.4);
    rotations[i * 4 + 0] = q[0];
    rotations[i * 4 + 1] = q[1];
    rotations[i * 4 + 2] = q[2];
    rotations[i * 4 + 3] = q[3];

    const stripe = ((theta / (Math.PI * 2)) * 2.0 + phi / (Math.PI * 2)) % 1.0;
    const [hr, hg, hb] = hsv2rgb(stripe, isInterior ? 0.65 : 0.86, isInterior ? 0.78 : 0.96);
    const shaded = isInterior
      ? [hr * 0.8, hg * 0.8, hb * 0.8]
      : shadeSplatColor(hr, hg, hb, nx, ny, nz, 0.3);

    colors[i * 3 + 0] = shaded[0];
    colors[i * 3 + 1] = shaded[1];
    colors[i * 3 + 2] = shaded[2];
    opacities[i] = isInterior ? 0.42 + rng() * 0.2 : 0.86 + rng() * 0.12;
  }
}

function generateMarbledOrb(
  positions: Float32Array,
  scales: Float32Array,
  rotations: Float32Array,
  colors: Float32Array,
  opacities: Float32Array,
  count: number,
  baseY: number,
  rng: () => number
): void {
  const orbR = 0.2;
  const cy = baseY + orbR;
  const palette: readonly (readonly [number, number, number])[] = [
    [0.1, 0.14, 0.44],
    [0.06, 0.7, 0.74],
    [0.98, 0.4, 0.36],
    [0.99, 0.91, 0.78]
  ];

  for (let i = 0; i < count; i++) {
    const [nx, ny, nz] = randUnitSphere(rng);
    const roll = rng();
    const isShell = roll < 0.76;
    const isCore = !isShell && roll > 0.92;
    const rad = isShell
      ? orbR * (0.94 + rng() * 0.06)
      : isCore
        ? orbR * (0.05 + rng() * 0.3)
        : orbR * (0.35 + rng() * 0.55);

    positions[i * 3 + 0] = nx * rad;
    positions[i * 3 + 1] = cy + ny * rad;
    positions[i * 3 + 2] = nz * rad;

    const baseS = isShell ? 0.0085 + rng() * 0.0045 : 0.011 + rng() * 0.006;
    scales[i * 3 + 0] = clampScale(baseS * (isShell ? 1.75 : 1.05));
    scales[i * 3 + 1] = clampScale(baseS * (isShell ? 0.4 : 0.95));
    scales[i * 3 + 2] = clampScale(baseS * (isShell ? 1.15 : 1.05));

    const theta = Math.atan2(nz, nx);
    const phi = Math.acos(Math.max(-1, Math.min(1, ny)));
    const q = tangentQuatFromNormal(nx, ny, nz, theta * 0.5 + phi);
    rotations[i * 4 + 0] = q[0];
    rotations[i * 4 + 1] = q[1];
    rotations[i * 4 + 2] = q[2];
    rotations[i * 4 + 3] = q[3];

    const swirl = Math.sin(phi * 5.0 + Math.sin(theta * 3.0) * 1.4 + theta * 2.0) * 0.5 + 0.5;
    const seg = swirl * (palette.length - 1);
    const idx0 = Math.min(palette.length - 2, Math.floor(seg));
    let col = lerpColor(palette[idx0], palette[idx0 + 1], seg - idx0);
    if (isCore) col = [1.0, 0.85, 0.45];

    const shaded = isShell
      ? shadeSplatColor(col[0], col[1], col[2], nx, ny, nz, 0.3)
      : [col[0] * 0.88, col[1] * 0.88, col[2] * 0.88];

    colors[i * 3 + 0] = shaded[0];
    colors[i * 3 + 1] = shaded[1];
    colors[i * 3 + 2] = shaded[2];
    opacities[i] = isShell ? 0.88 + rng() * 0.1 : isCore ? 0.72 : 0.4 + rng() * 0.2;
  }
}

function generateLayeredCube(
  positions: Float32Array,
  scales: Float32Array,
  rotations: Float32Array,
  colors: Float32Array,
  opacities: Float32Array,
  count: number,
  baseY: number,
  rng: () => number
): void {
  const side = 0.34;
  const half = side * 0.5;
  const bevel = 0.036;
  const inner = half - bevel;
  const cy = baseY + half;

  const layerColors: readonly (readonly [number, number, number])[] = [
    [0.96, 0.22, 0.38],
    [0.99, 0.54, 0.14],
    [0.98, 0.86, 0.22],
    [0.2, 0.84, 0.54],
    [0.24, 0.56, 0.98]
  ];

  for (let i = 0; i < count; i++) {
    const isInterior = rng() < 0.22;
    let x: number, y: number, z: number;
    let nx = 0, ny = 1, nz = 0;

    if (isInterior) {
      x = (rng() * 2 - 1) * inner;
      y = cy + (rng() * 2 - 1) * inner;
      z = (rng() * 2 - 1) * inner;
      [nx, ny, nz] = randUnitSphere(rng);
    } else {
      const face = Math.floor(rng() * 6);
      const u = (rng() * 2 - 1) * half;
      const v = (rng() * 2 - 1) * half;
      let px = 0, py = 0, pz = 0;
      if (face === 0) { px = half; py = u; pz = v; }
      else if (face === 1) { px = -half; py = u; pz = v; }
      else if (face === 2) { px = u; py = half; pz = v; }
      else if (face === 3) { px = u; py = -half; pz = v; }
      else if (face === 4) { px = u; py = v; pz = half; }
      else { px = u; py = v; pz = -half; }

      const cx = Math.max(-inner, Math.min(inner, px));
      const cyLocal = Math.max(-inner, Math.min(inner, py));
      const cz = Math.max(-inner, Math.min(inner, pz));
      const ox = px - cx;
      const oy = py - cyLocal;
      const oz = pz - cz;
      const oLen = Math.hypot(ox, oy, oz);
      if (oLen > 1e-8) {
        nx = ox / oLen; ny = oy / oLen; nz = oz / oLen;
      }
      const rBevel = bevel * (0.94 + rng() * 0.06);
      x = cx + nx * rBevel;
      y = cy + cyLocal + ny * rBevel;
      z = cz + nz * rBevel;
    }

    positions[i * 3 + 0] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;

    const baseS = isInterior ? 0.011 + rng() * 0.005 : 0.0085 + rng() * 0.004;
    scales[i * 3 + 0] = clampScale(baseS * (isInterior ? 1.0 : 1.5));
    scales[i * 3 + 1] = clampScale(baseS * (isInterior ? 1.0 : 0.4));
    scales[i * 3 + 2] = clampScale(baseS * (isInterior ? 1.0 : 1.2));

    const q = tangentQuatFromNormal(nx, ny, nz, rng() * Math.PI * 2);
    rotations[i * 4 + 0] = q[0];
    rotations[i * 4 + 1] = q[1];
    rotations[i * 4 + 2] = q[2];
    rotations[i * 4 + 3] = q[3];

    const normY = clamp01((y - baseY) / side);
    const layerFloat = normY * layerColors.length;
    const layerIdx = Math.min(layerColors.length - 1, Math.floor(layerFloat));
    const frac = layerFloat - layerIdx;
    let col: [number, number, number] = [
      layerColors[layerIdx][0],
      layerColors[layerIdx][1],
      layerColors[layerIdx][2]
    ];
    if (frac > 0.82 && layerIdx < layerColors.length - 1) {
      col = lerpColor(col, layerColors[layerIdx + 1], (frac - 0.82) / 0.18);
    }

    const shaded = isInterior
      ? [col[0] * 0.82, col[1] * 0.82, col[2] * 0.82]
      : shadeSplatColor(col[0], col[1], col[2], nx, ny, nz, 0.28);

    colors[i * 3 + 0] = shaded[0];
    colors[i * 3 + 1] = shaded[1];
    colors[i * 3 + 2] = shaded[2];
    opacities[i] = isInterior ? 0.36 + rng() * 0.2 : 0.86 + rng() * 0.12;
  }
}
