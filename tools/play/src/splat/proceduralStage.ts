import type { AtelierStageLayout, GaussianSplatScene } from './types';
import { DEFAULT_ATELIER_LAYOUT } from './types';
import { computeSplatBounds } from './loaders';

/** Deterministic Mulberry32 PRNG. */
class SeededRNG {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  public next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  public range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }
}

/**
 * Returns the profile radius of the sculpted marble pedestal at normalized height
 * `yNorm` in [0, 1]. Shared between procedural splats and the GPU Flat-BVH trimesh collider.
 */
export function computePedestalRadius(yNorm: number, layout: AtelierStageLayout): number {
  const clamped = Math.max(0, Math.min(1, yNorm));
  const { baseRadius, waistRadius, topRadius } = layout.pedestal;

  if (clamped < 0.48) {
    const t = clamped / 0.48;
    const ease = 0.5 - 0.5 * Math.cos(Math.PI * t);
    return baseRadius + (waistRadius - baseRadius) * ease;
  }
  const t = (clamped - 0.48) / 0.52;
  const ease = 0.5 - 0.5 * Math.cos(Math.PI * t);
  return waistRadius + (topRadius - waistRadius) * ease;
}

/**
 * Shortest-arc unit quaternion rotating local +Y (the thin disk axis `sy`) to unit normal `(nx, ny, nz)`.
 * Ensures every flat Gaussian surfel lies strictly tangent to its geometric surface!
 */
function quatAlignYToNormal(nx: number, ny: number, nz: number): [number, number, number, number] {
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-8) return [0, 0, 0, 1];
  const ux = nx / len;
  const uy = ny / len;
  const uz = nz / len;

  // Dot((0,1,0), u) = uy; Cross((0,1,0), u) = (uz, 0, -ux)
  if (uy < -0.9999) {
    // 180 deg flip around X
    return [1, 0, 0, 0];
  }
  const qx = uz;
  const qy = 0;
  const qz = -ux;
  const qw = 1 + uy;
  const qLen = Math.hypot(qx, qy, qz, qw);
  return [qx / qLen, qy / qLen, qz / qLen, qw / qLen];
}

/**
 * Generates a photorealistic, lush, surface-aligned procedural "Atelier Pedestal Room"
 * Gaussian Splat stage (~28k surfels) deterministically with zero `Math.random()`.
 */
export function generateAtelierSplatStage(
  layout: AtelierStageLayout = DEFAULT_ATELIER_LAYOUT,
  targetCount = 28000,
): GaussianSplatScene {
  const rng = new SeededRNG(0xa7e11e);
  const positions: number[] = [];
  const scales: number[] = [];
  const rotations: number[] = [];
  const colors: number[] = [];
  const opacities: number[] = [];

  const { floorY, roomHalfWidth, roomHalfDepth, roomHeight } = layout;

  // Key light direction (upper-right-front studio window) for realistic baked radiance
  const lx = 0.52;
  const ly = 0.72;
  const lz = 0.46;

  const pushSurfel = (
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
    radU: number,
    radV: number,
    thickness: number,
    r: number,
    g: number,
    b: number,
    opacity: number,
  ) => {
    const [qx, qy, qz, qw] = quatAlignYToNormal(nx, ny, nz);
    positions.push(
      Number.isFinite(px) ? px : 0,
      Number.isFinite(py) ? py : 0,
      Number.isFinite(pz) ? pz : 0,
    );
    scales.push(Math.max(1e-4, radU), Math.max(1e-4, thickness), Math.max(1e-4, radV));
    rotations.push(qx, qy, qz, qw);
    colors.push(
      Math.max(0, Math.min(1, r)),
      Math.max(0, Math.min(1, g)),
      Math.max(0, Math.min(1, b)),
    );
    opacities.push(Math.max(0.45, Math.min(0.979, opacity)));
  };

  // 1. Warm Limestone / Travertine Gallery Floor (30%)
  const floorCount = Math.floor(targetCount * 0.30);
  for (let i = 0; i < floorCount; i++) {
    const x = rng.range(-roomHalfWidth, roomHalfWidth);
    const z = rng.range(-roomHalfDepth, roomHalfDepth);
    // Slightly below floorY so shadows & cloth sit cleanly above floor splats
    const y = floorY - 0.005 + rng.range(-0.002, 0.002);

    const dist = Math.hypot(x * 0.85, z) / Math.max(roomHalfWidth, roomHalfDepth);
    const vignette = Math.max(0.42, 1.0 - Math.pow(dist, 1.9) * 0.48);

    // Subtle limestone tile joints & warm travertine mineral mottling
    const tileX = Math.abs(((x + 4) % 0.8) - 0.4) < 0.014 ? 0.86 : 1.0;
    const tileZ = Math.abs(((z + 4) % 0.8) - 0.4) < 0.014 ? 0.86 : 1.0;
    const grain = 0.92 + 0.08 * Math.sin(x * 9.5 + Math.cos(z * 6.2)) + rng.range(-0.03, 0.03);
    const shade = vignette * grain * Math.min(tileX, tileZ);

    const r = 0.78 * shade;
    const g = 0.73 * shade;
    const b = 0.66 * shade;

    const rad = rng.range(0.055, 0.088);
    pushSurfel(x, y, z, 0, 1, 0, rad, rad * rng.range(0.85, 1.15), 0.004, r, g, b, rng.range(0.90, 0.97));
  }

  // 2. Warm Lime-Wash Plaster Gallery Walls (back, left, right) (26%)
  const wallCount = Math.floor(targetCount * 0.26);
  for (let i = 0; i < wallCount; i++) {
    const uPick = rng.next();
    let x = 0;
    let y = 0;
    let z = 0;
    let nx = 0;
    let ny = 0;
    let nz = 1;
    let r = 0.86;
    let g = 0.81;
    let b = 0.74;

    if (uPick < 0.50) {
      // Back gallery wall (-Z) with soft sunlit diagonal window falloff
      x = rng.range(-roomHalfWidth, roomHalfWidth);
      y = rng.range(floorY, floorY + roomHeight);
      z = -roomHalfDepth;
      nx = 0;
      ny = 0;
      nz = 1;
      const sunBand = Math.exp(-Math.pow((x - 0.7 - (y - 1.5) * 0.35) * 0.65, 2));
      const baseGrad = 0.62 + 0.24 * (y / roomHeight) + 0.16 * sunBand;
      const plaster = 0.96 + 0.04 * Math.sin(x * 4.2 + y * 5.7) + rng.range(-0.025, 0.025);
      // Warm wainscot / baseboard band near floor
      const baseboard = y < 0.16 ? 0.78 : 1.0;
      const s = baseGrad * plaster * baseboard;
      r = 0.88 * s;
      g = 0.83 * s;
      b = 0.76 * s;
    } else if (uPick < 0.75) {
      // Left alcove wall (-X) — cooler ambient shadow
      x = -roomHalfWidth;
      y = rng.range(floorY, floorY + roomHeight);
      z = rng.range(-roomHalfDepth, roomHalfDepth);
      nx = 1;
      ny = 0;
      nz = 0;
      const s = (0.52 + 0.22 * (y / roomHeight)) * (y < 0.16 ? 0.78 : 1.0) + rng.range(-0.02, 0.02);
      r = 0.79 * s;
      g = 0.77 * s;
      b = 0.74 * s;
    } else {
      // Right alcove wall (+X) — sunlit warm bounce
      x = roomHalfWidth;
      y = rng.range(floorY, floorY + roomHeight);
      z = rng.range(-roomHalfDepth, roomHalfDepth);
      nx = -1;
      ny = 0;
      nz = 0;
      const s = (0.64 + 0.24 * (y / roomHeight)) * (y < 0.16 ? 0.78 : 1.0) + rng.range(-0.02, 0.02);
      r = 0.89 * s;
      g = 0.83 * s;
      b = 0.75 * s;
    }

    const rad = rng.range(0.085, 0.135);
    pushSurfel(x, y, z, nx, ny, nz, rad, rad * rng.range(0.85, 1.15), 0.005, r, g, b, rng.range(0.90, 0.97));
  }

  // 3. Sculpted Fluted Marble Pedestal (side shaft + flat top cap) (16%)
  const pedCount = Math.floor(targetCount * 0.16);
  const ped = layout.pedestal;
  for (let i = 0; i < pedCount; i++) {
    const isTop = rng.next() < 0.14;
    if (isTop) {
      const rDisk = Math.sqrt(rng.next()) * (ped.topRadius - 0.006);
      const theta = rng.range(0, Math.PI * 2);
      const x = ped.center[0] + Math.cos(theta) * rDisk;
      const y = ped.center[1] + ped.height - 0.005;
      const z = ped.center[2] + Math.sin(theta) * rDisk;
      const vein = 0.92 + 0.08 * Math.sin(x * 24 + z * 18);
      pushSurfel(
        x, y, z,
        0, 1, 0,
        rng.range(0.022, 0.036), rng.range(0.022, 0.036), 0.003,
        0.92 * vein, 0.89 * vein, 0.84 * vein,
        rng.range(0.92, 0.97),
      );
      continue;
    }

    const yNorm = rng.range(0.01, 0.99);
    const y = ped.center[1] + yNorm * ped.height;
    const baseR = computePedestalRadius(yNorm, layout);
    const theta = rng.range(0, Math.PI * 2);
    const fluteMask = Math.sin(Math.PI * Math.max(0, Math.min(1, (yNorm - 0.14) / 0.72)));
    const fluteWave = 0.5 - 0.5 * Math.cos(theta * 14);
    const radius = baseR * (1.0 - 0.022 * fluteMask * fluteWave) - 0.004;

    const nx = Math.cos(theta);
    const nz = Math.sin(theta);
    const ny = 0;

    const x = ped.center[0] + nx * radius;
    const z = ped.center[2] + nz * radius;

    const ndotl = Math.max(0, nx * lx + ny * ly + nz * lz);
    const fluteAO = 1.0 - 0.14 * fluteMask * fluteWave;
    const vein = 0.93 + 0.07 * Math.sin(yNorm * 32 + theta * 3.5);
    const lit = (0.48 + 0.52 * ndotl) * fluteAO * vein;

    pushSurfel(
      x, y, z,
      nx, ny, nz,
      rng.range(0.022, 0.034), rng.range(0.022, 0.034), 0.0035,
      0.94 * lit, 0.91 * lit, 0.86 * lit,
      rng.range(0.92, 0.97),
    );
  }

  // 4. Sculptural Volcanic Basalt Orb (7%)
  const orbCount = Math.floor(targetCount * 0.07);
  const orb = layout.orb;
  for (let i = 0; i < orbCount; i++) {
    const u = rng.range(-1, 1);
    const phi = rng.range(0, Math.PI * 2);
    const sq = Math.sqrt(Math.max(0, 1 - u * u));
    const nx = sq * Math.cos(phi);
    const ny = u;
    const nz = sq * Math.sin(phi);

    // Inset 4mm so draped silk sits crisply over the orb surface
    const radPos = orb.radius - 0.004;
    const x = orb.center[0] + nx * radPos;
    const y = orb.center[1] + ny * radPos;
    const z = orb.center[2] + nz * radPos;

    const ndotl = Math.max(0, nx * lx + ny * ly + nz * lz);
    const spec = Math.pow(ndotl, 14) * 0.65;
    const stone = 0.14 + 0.24 * ndotl + rng.range(-0.015, 0.015);
    const r = Math.min(1, stone * 1.02 + spec);
    const g = Math.min(1, stone * 0.98 + spec * 0.95);
    const b = Math.min(1, stone * 0.95 + spec * 0.88);

    const s = rng.range(0.014, 0.022);
    pushSurfel(x, y, z, nx, ny, nz, s, s, 0.0025, r, g, b, rng.range(0.92, 0.975));
  }

  // 5. Solid Architectural Oiled-Oak Studio Workbench / Plinth Table (all 5 visible faces!) (13%)
  const tableCount = Math.floor(targetCount * 0.13);
  const tb = layout.table;
  const [hx, hy, hz] = tb.halfExtents;
  const topArea = 4 * hx * hz;
  const frontArea = 4 * hx * hy;
  const sideArea = 4 * hz * hy;
  const totalArea = topArea + 2 * frontArea + 2 * sideArea;

  for (let i = 0; i < tableCount; i++) {
    const pick = rng.next() * totalArea;
    let x = tb.center[0];
    let y = tb.center[1];
    let z = tb.center[2];
    let nx = 0;
    let ny = 1;
    let nz = 0;

    if (pick < topArea) {
      x += rng.range(-hx, hx);
      y += hy - 0.005;
      z += rng.range(-hz, hz);
      nx = 0; ny = 1; nz = 0;
    } else if (pick < topArea + frontArea) {
      // Front face (+Z)
      x += rng.range(-hx, hx);
      y += rng.range(-hy, hy);
      z += hz - 0.004;
      nx = 0; ny = 0; nz = 1;
    } else if (pick < topArea + 2 * frontArea) {
      // Back face (-Z)
      x += rng.range(-hx, hx);
      y += rng.range(-hy, hy);
      z -= hz - 0.004;
      nx = 0; ny = 0; nz = -1;
    } else if (pick < topArea + 2 * frontArea + sideArea) {
      // Left face (-X)
      x -= hx - 0.004;
      y += rng.range(-hy, hy);
      z += rng.range(-hz, hz);
      nx = -1; ny = 0; nz = 0;
    } else {
      // Right face (+X)
      x += hx - 0.004;
      y += rng.range(-hy, hy);
      z += rng.range(-hz, hz);
      nx = 1; ny = 0; nz = 0;
    }

    const ndotl = Math.max(0, nx * lx + ny * ly + nz * lz);
    const grain = 0.88 + 0.12 * Math.sin((z * 58 + y * 36) + Math.sin(x * 11) * 2.2) + rng.range(-0.03, 0.03);
    // Subtle recessed cabinet shadow line near bottom plinth
    const toeKick = y < floorY + 0.07 ? 0.62 : 1.0;
    const lit = (0.42 + 0.58 * ndotl) * grain * toeKick;

    const r = 0.64 * lit;
    const g = 0.44 * lit;
    const b = 0.26 * lit;

    const rad = rng.range(0.026, 0.042);
    pushSurfel(x, y, z, nx, ny, nz, rad, rad * 0.9, 0.003, r, g, b, rng.range(0.92, 0.975));
  }

  // 6. Foreground Travertine Gallery Pillar (5%)
  const pilCount = Math.floor(targetCount * 0.05);
  const pil = layout.pillar;
  for (let i = 0; i < pilCount; i++) {
    const y = pil.center[1] + rng.range(-pil.halfHeight, pil.halfHeight);
    const theta = rng.range(0, Math.PI * 2);
    const nx = Math.cos(theta);
    const nz = Math.sin(theta);
    const x = pil.center[0] + nx * (pil.radius - 0.004);
    const z = pil.center[2] + nz * (pil.radius - 0.004);

    const ndotl = Math.max(0, nx * lx + nz * lz);
    const band = 0.90 + 0.10 * Math.sin(y * 16 + Math.cos(theta * 3) * 1.5);
    const lit = (0.44 + 0.56 * ndotl) * band;

    const rad = rng.range(0.026, 0.042);
    pushSurfel(x, y, z, nx, 0, nz, rad, rad, 0.0035, 0.88 * lit, 0.83 * lit, 0.75 * lit, rng.range(0.92, 0.975));
  }

  // 7. Brushed Brass Curtain Rail & End Finials (remaining ~3%)
  const railCount = Math.max(0, targetCount - positions.length / 3);
  const rail = layout.curtainRail;
  for (let i = 0; i < railCount; i++) {
    const t = rng.range(0, 1);
    const cx = rail.a[0] + (rail.b[0] - rail.a[0]) * t;
    const cy = rail.a[1] + (rail.b[1] - rail.a[1]) * t;
    const cz = rail.a[2] + (rail.b[2] - rail.a[2]) * t;

    const theta = rng.range(0, Math.PI * 2);
    const ny = Math.sin(theta);
    const nz = Math.cos(theta);
    const x = cx;
    const y = cy + ny * rail.radius;
    const z = cz + nz * rail.radius;

    const ndotl = Math.max(0, ny * ly + nz * lz);
    const glint = Math.pow(ndotl, 6) * 0.42;
    const r = Math.min(1, 0.58 + 0.24 * ndotl + glint);
    const g = Math.min(1, 0.44 + 0.20 * ndotl + glint * 0.9);
    const b = Math.min(1, 0.18 + 0.10 * ndotl + glint * 0.5);

    pushSurfel(x, y, z, 0, ny, nz, 0.016, 0.014, 0.003, r, g, b, 0.96);
  }

  const finalCount = positions.length / 3;
  const posArray = new Float32Array(positions);
  return {
    name: 'Atelier Pedestal Room',
    sourceFormat: 'procedural',
    count: finalCount,
    positions: posArray,
    scales: new Float32Array(scales),
    rotations: new Float32Array(rotations),
    colors: new Float32Array(colors),
    opacities: new Float32Array(opacities),
    bounds: computeSplatBounds(posArray),
  };
}
