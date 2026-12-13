import {
  computePositionsBounds,
  encodeTrimeshBuffers,
  type Bounds3,
  type ColliderDocumentV1
} from '@splat-tools/contracts';

export interface SplatCloudForCollision {
  readonly count: number;
  /** Flat XYZ splat centers (length >= count * 3). */
  readonly positions: Float32Array;
  /** Flat XYZ linear (not log) splat scales (length >= count * 3). */
  readonly scales: Float32Array;
  /** Linear [0, 1] splat opacities (length >= count). */
  readonly opacities: Float32Array;
}

export interface SplatCollisionHullOptions {
  /** Voxel size in meters (default 0.065 m). Smaller = finer detail, more triangles. */
  voxelSize?: number;
  /** Minimum world Y (meters) to include in mesh extraction (excludes ground plane; default 0.09 m). */
  minY?: number;
  /** Minimum splat opacity to contribute to occupancy density (default 0.22). */
  minOpacity?: number;
  /** Nonlinear saturation gain before blur (default 1.35). */
  densityGain?: number;
  /** Isosurface threshold in (0, 1) (default 0.42). */
  isoLevel?: number;
  /** Separable 3D binomial blur passes (default 2). */
  blurPasses?: number;
  /**
   * Optional 3D morphological closing radius in meters (dilate -> erode on the voxel occupancy grid
   * before Surface Nets) to bridge bounded low-opacity openings like glass windows (default 0 = off).
   */
  closingRadiusMeters?: number;
  /** Volume-preserving Taubin smoothing iterations (default 3). */
  smoothIterations?: number;
  /** Minimum vertices per connected component to prune floating noise blobs (default 24). */
  minComponentVertices?: number;
  /** Optional XZ radial cap around origin (meters) to ignore distant clutter. */
  maxRadiusXZ?: number;
  /** Maximum total voxels before coarsening voxelSize (default 450_000). */
  maxVoxels?: number;
}

/**
 * Default gap fill for scanned shells. Glass captures as near-empty space, so an unfilled hull
 * has holes where windows are. On the SR-22 sample, 0.18 m closes 94% of each door window and
 * all of the windscreen while the open doorways stay passable; 0.24 m starts to block a doorway.
 */
export const DEFAULT_GAP_FILL_RADIUS_METERS = 0.18;

export interface ExtractedCollisionHull {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly bounds: Bounds3;
  readonly signedVolume: number;
  readonly extractMs: number;
}

/**
 * Pure-TypeScript (zero Three.js / DOM dependencies) Surface Nets Gaussian-Splat-to-trimesh
 * collision hull extractor. Converts a 3DGS cloud into a watertight, outward-CCW triangle mesh
 * ready for `colliders.json` v1, NeDO GPU Flat-BVH, `/flight` camera clearance, and Splats Lab.
 */
export function extractSplatCollisionHull(
  cloud: SplatCloudForCollision,
  options: SplatCollisionHullOptions = {}
): ExtractedCollisionHull {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const voxelSize = Math.max(0.02, options.voxelSize ?? 0.065);
  const minY = options.minY ?? 0.09;
  const minOpacity = options.minOpacity ?? 0.22;
  const densityGain = options.densityGain ?? 1.35;
  const isoLevel = options.isoLevel ?? 0.42;
  const blurPasses = options.blurPasses ?? 2;
  const closingRadiusMeters = Math.max(0, options.closingRadiusMeters ?? 0);
  const smoothIterations = options.smoothIterations ?? 3;
  const minComponentVertices = options.minComponentVertices ?? 24;
  const maxRadiusSq = options.maxRadiusXZ !== undefined ? options.maxRadiusXZ ** 2 : Infinity;
  const maxVoxels = Math.max(8_000, options.maxVoxels ?? 450_000);

  const { count, positions: sPos, scales: sScales, opacities: sOp } = cloud;

  let minX = Infinity;
  let maxX = -Infinity;
  let minYBound = Infinity;
  let maxYBound = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let kept = 0;

  for (let i = 0; i < count; i++) {
    const op = sOp[i];
    if (op < minOpacity) continue;
    const i3 = i * 3;
    const x = sPos[i3];
    const y = sPos[i3 + 1];
    const z = sPos[i3 + 2];
    if (y < minY) continue;
    if (x * x + z * z > maxRadiusSq) continue;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

    kept++;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minYBound) minYBound = y;
    if (y > maxYBound) maxYBound = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  if (kept < 10) {
    return emptyHull(t0);
  }

  // Reserve enough empty cells for dilation before eroding back to the original outline.
  const pad = voxelSize * (3 + Math.min(8, Math.ceil(closingRadiusMeters / voxelSize)));
  minX -= pad;
  minYBound -= pad;
  minZ -= pad;
  maxX += pad;
  maxYBound += pad;
  maxZ += pad;

  let h = voxelSize;
  let nx = Math.ceil((maxX - minX) / h) + 1;
  let ny = Math.ceil((maxYBound - minYBound) / h) + 1;
  let nz = Math.ceil((maxZ - minZ) / h) + 1;
  if (nx * ny * nz > maxVoxels) {
    const scaleFactor = Math.cbrt((nx * ny * nz) / maxVoxels);
    h *= scaleFactor;
    nx = Math.ceil((maxX - minX) / h) + 1;
    ny = Math.ceil((maxYBound - minYBound) / h) + 1;
    nz = Math.ceil((maxZ - minZ) / h) + 1;
  }

  const totalVoxels = nx * ny * nz;
  const invH = 1 / h;
  const strideY = nx;
  const strideZ = nx * ny;

  let field = new Float32Array(totalVoxels);

  for (let i = 0; i < count; i++) {
    const op = sOp[i];
    if (op < minOpacity) continue;
    const i3 = i * 3;
    const x = sPos[i3];
    const y = sPos[i3 + 1];
    const z = sPos[i3 + 2];
    if (y < minY || x * x + z * z > maxRadiusSq) continue;

    const gx = (x - minX) * invH;
    const gy = (y - minYBound) * invH;
    const gz = (z - minZ) * invH;

    const meanScale = (sScales[i3] + sScales[i3 + 1] + sScales[i3 + 2]) / 3;
    const radVox = Math.min(2.0, Math.max(0.55, meanScale * 1.4 * invH));
    const radInt = Math.ceil(radVox);
    const invTwoSigma2 = 1 / (2 * Math.max(0.25, radVox * 0.55) ** 2);

    const cx = Math.round(gx);
    const cy = Math.round(gy);
    const cz = Math.round(gz);

    const x0 = Math.max(1, cx - radInt);
    const x1 = Math.min(nx - 2, cx + radInt);
    const y0 = Math.max(1, cy - radInt);
    const y1 = Math.min(ny - 2, cy + radInt);
    const z0 = Math.max(1, cz - radInt);
    const z1 = Math.min(nz - 2, cz + radInt);

    for (let kz = z0; kz <= z1; kz++) {
      const dz = kz - gz;
      const dz2 = dz * dz;
      const zOff = kz * strideZ;
      for (let ky = y0; ky <= y1; ky++) {
        const dy = ky - gy;
        const dyz2 = dz2 + dy * dy;
        const yzOff = zOff + ky * strideY;
        for (let kx = x0; kx <= x1; kx++) {
          const dx = kx - gx;
          const d2 = dyz2 + dx * dx;
          if (d2 > radVox * radVox * 1.35) continue;
          field[yzOff + kx] += op * Math.exp(-d2 * invTwoSigma2);
        }
      }
    }
  }

  for (let i = 0; i < totalVoxels; i++) {
    const v = field[i];
    if (v > 0) {
      field[i] = 1 - Math.exp(-v * densityGain);
    }
  }
  clearBoundary(field, nx, ny, nz);

  let temp = new Float32Array(totalVoxels);

  // Optional 3D separable morphological closing (dilate -> erode) to bridge bounded transparent glass panes
  const closingSteps =
    closingRadiusMeters > 0 ? Math.min(8, Math.max(1, Math.round(closingRadiusMeters / h))) : 0;
  if (closingSteps > 0) {
    const tmp1 = new Float32Array(field.length);
    const tmp2 = new Float32Array(field.length);
    for (let step = 0; step < closingSteps; step++) {
      morphPass(field, temp, tmp1, tmp2, nx, ny, nz, true);
      const swap = field;
      field = temp;
      temp = swap;
    }
    clearBoundary(field, nx, ny, nz);
    for (let step = 0; step < closingSteps; step++) {
      morphPass(field, temp, tmp1, tmp2, nx, ny, nz, false);
      const swap = field;
      field = temp;
      temp = swap;
    }
    clearBoundary(field, nx, ny, nz);
  }

  for (let pass = 0; pass < blurPasses; pass++) {
    temp.fill(0);
    for (let z = 1; z < nz - 1; z++) {
      const zOff = z * strideZ;
      for (let y = 1; y < ny - 1; y++) {
        const yzOff = zOff + y * strideY;
        for (let x = 1; x < nx - 1; x++) {
          const idx = yzOff + x;
          temp[idx] = 0.25 * field[idx - 1] + 0.5 * field[idx] + 0.25 * field[idx + 1];
        }
      }
    }
    field.fill(0);
    for (let z = 1; z < nz - 1; z++) {
      const zOff = z * strideZ;
      for (let y = 1; y < ny - 1; y++) {
        const yzOff = zOff + y * strideY;
        for (let x = 1; x < nx - 1; x++) {
          const idx = yzOff + x;
          field[idx] = 0.25 * temp[idx - strideY] + 0.5 * temp[idx] + 0.25 * temp[idx + strideY];
        }
      }
    }
    temp.fill(0);
    for (let z = 1; z < nz - 1; z++) {
      const zOff = z * strideZ;
      for (let y = 1; y < ny - 1; y++) {
        const yzOff = zOff + y * strideY;
        for (let x = 1; x < nx - 1; x++) {
          const idx = yzOff + x;
          temp[idx] = 0.25 * field[idx - strideZ] + 0.5 * field[idx] + 0.25 * field[idx + strideZ];
        }
      }
    }
    const swap = field;
    field = temp;
    temp = swap;
  }
  clearBoundary(field, nx, ny, nz);

  const cellVertIndex = new Int32Array(totalVoxels).fill(-1);
  const rawVerts: number[] = [];

  const CORNERS: readonly [number, number, number][] = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
    [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]
  ];
  const EDGES: readonly [number, number][] = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7]
  ];
  const cVals = new Float32Array(8);

  for (let z = 0; z < nz - 1; z++) {
    const z0 = z * strideZ;
    const z1 = (z + 1) * strideZ;
    for (let y = 0; y < ny - 1; y++) {
      const y0 = y * strideY;
      const y1 = (y + 1) * strideY;
      for (let x = 0; x < nx - 1; x++) {
        cVals[0] = field[z0 + y0 + x];
        cVals[1] = field[z0 + y0 + x + 1];
        cVals[2] = field[z0 + y1 + x];
        cVals[3] = field[z0 + y1 + x + 1];
        cVals[4] = field[z1 + y0 + x];
        cVals[5] = field[z1 + y0 + x + 1];
        cVals[6] = field[z1 + y1 + x];
        cVals[7] = field[z1 + y1 + x + 1];

        let mask = 0;
        for (let c = 0; c < 8; c++) {
          if (cVals[c] >= isoLevel) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;

        let sumX = 0;
        let sumY = 0;
        let sumZ = 0;
        let crossings = 0;

        for (let e = 0; e < 12; e++) {
          const [a, b] = EDGES[e];
          const inA = (mask & (1 << a)) !== 0;
          const inB = (mask & (1 << b)) !== 0;
          if (inA === inB) continue;

          const va = cVals[a];
          const vb = cVals[b];
          const denom = vb - va;
          const t = Math.abs(denom) > 1e-7 ? Math.max(0, Math.min(1, (isoLevel - va) / denom)) : 0.5;
          const ca = CORNERS[a];
          const cb = CORNERS[b];
          sumX += ca[0] + (cb[0] - ca[0]) * t;
          sumY += ca[1] + (cb[1] - ca[1]) * t;
          sumZ += ca[2] + (cb[2] - ca[2]) * t;
          crossings++;
        }

        if (crossings === 0) continue;
        const invC = 1 / crossings;
        const vIdx = rawVerts.length / 3;
        cellVertIndex[z0 + y0 + x] = vIdx;
        rawVerts.push(
          minX + (x + sumX * invC) * h,
          minYBound + (y + sumY * invC) * h,
          minZ + (z + sumZ * invC) * h
        );
      }
    }
  }

  const rawIndices: number[] = [];
  const pushQuad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) {
      rawIndices.push(a, d, c, a, c, b);
    } else {
      rawIndices.push(a, b, c, a, c, d);
    }
  };

  for (let z = 1; z < nz - 1; z++) {
    const zOff = z * strideZ;
    for (let y = 1; y < ny - 1; y++) {
      const yzOff = zOff + y * strideY;
      for (let x = 1; x < nx - 1; x++) {
        const idx = yzOff + x;
        const v0 = field[idx] >= isoLevel;

        const vx = field[idx + 1] >= isoLevel;
        if (v0 !== vx) {
          pushQuad(
            cellVertIndex[(z - 1) * strideZ + (y - 1) * strideY + x],
            cellVertIndex[(z - 1) * strideZ + y * strideY + x],
            cellVertIndex[z * strideZ + y * strideY + x],
            cellVertIndex[z * strideZ + (y - 1) * strideY + x],
            !v0
          );
        }

        const vy = field[idx + strideY] >= isoLevel;
        if (v0 !== vy) {
          pushQuad(
            cellVertIndex[(z - 1) * strideZ + y * strideY + (x - 1)],
            cellVertIndex[z * strideZ + y * strideY + (x - 1)],
            cellVertIndex[z * strideZ + y * strideY + x],
            cellVertIndex[(z - 1) * strideZ + y * strideY + x],
            !v0
          );
        }

        const vz = field[idx + strideZ] >= isoLevel;
        if (v0 !== vz) {
          pushQuad(
            cellVertIndex[z * strideZ + (y - 1) * strideY + (x - 1)],
            cellVertIndex[z * strideZ + (y - 1) * strideY + x],
            cellVertIndex[z * strideZ + y * strideY + x],
            cellVertIndex[z * strideZ + y * strideY + (x - 1)],
            !v0
          );
        }
      }
    }
  }

  if (rawVerts.length === 0 || rawIndices.length === 0) {
    return emptyHull(t0);
  }

  const pruned = pruneSmallComponents(
    new Float32Array(rawVerts),
    new Uint32Array(rawIndices),
    minComponentVertices
  );

  if (smoothIterations > 0 && pruned.positions.length > 0) {
    taubinSmooth(pruned.positions, pruned.indices, smoothIterations, 0.45, -0.47);
  }

  let vol = computeSignedVolume(pruned.positions, pruned.indices);
  if (vol < 0) {
    for (let i = 0; i < pruned.indices.length; i += 3) {
      const tmp = pruned.indices[i + 1];
      pruned.indices[i + 1] = pruned.indices[i + 2];
      pruned.indices[i + 2] = tmp;
    }
    vol = -vol;
  }

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    positions: pruned.positions,
    indices: pruned.indices,
    vertexCount: pruned.positions.length / 3,
    triangleCount: pruned.indices.length / 3,
    bounds: computePositionsBounds(pruned.positions),
    signedVolume: vol,
    extractMs: t1 - t0
  };
}

/**
 * Convenience builder that extracts a watertight splat collision hull and emits a validated
 * `colliders.json` v1 document with a ground plane + encoded trimesh collider.
 */
export function buildColliderDocumentFromSplat(
  cloud: SplatCloudForCollision,
  options: SplatCollisionHullOptions & {
    name?: string;
    sceneFile?: string;
    groundY?: number;
    groundExtent?: number;
    hullId?: string;
    hullLabel?: string;
  } = {}
): { document: ColliderDocumentV1; hull: ExtractedCollisionHull } {
  const hull = extractSplatCollisionHull(cloud, options);
  const groundY = options.groundY ?? 0;
  const groundExtent = options.groundExtent ?? 20;

  const colliders: ColliderDocumentV1['colliders'] = [
    {
      id: 'ground',
      label: 'Ground Plane',
      kind: 'plane',
      position: [0, groundY, 0],
      dimensions: [groundExtent, 0, groundExtent],
      friction: 0.65,
      locked: true,
      receivesShadow: true,
      tags: ['ground']
    }
  ];

  if (hull.triangleCount > 0) {
    colliders.push({
      id: options.hullId ?? 'splat-hull',
      label: options.hullLabel ?? 'Extracted Splat Hull',
      kind: 'trimesh',
      position: [0, 0, 0],
      rotationY: 0,
      dimensions: [1, 1, 1],
      friction: 0.45,
      receivesShadow: true,
      occludesFloorShadow: true,
      maxQueryDist: 0.14,
      tags: ['splat-hull'],
      mesh: encodeTrimeshBuffers(hull.positions, hull.indices)
    });
  }

  const document: ColliderDocumentV1 = {
    version: 1,
    name: options.name ?? 'extracted-splat-colliders',
    scene: {
      ...(options.sceneFile ? { file: options.sceneFile } : {}),
      upAxis: 'Y',
      units: 'meters',
      bounds: hull.bounds
    },
    colliders
  };

  return { document, hull };
}

export function computeSignedVolume(positions: Float32Array, indices: Uint32Array): number {
  let vol6 = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const ax = positions[ia];
    const ay = positions[ia + 1];
    const az = positions[ia + 2];
    const bx = positions[ib];
    const by = positions[ib + 1];
    const bz = positions[ib + 2];
    const cx = positions[ic];
    const cy = positions[ic + 1];
    const cz = positions[ic + 2];
    vol6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);
  }
  return vol6 / 6;
}

function morphPass(
  src: Float32Array,
  dst: Float32Array,
  tmp1: Float32Array,
  tmp2: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  dilate: boolean
): void {
  const strideY = nx;
  const strideZ = nx * ny;


  // X pass
  for (let z = 1; z < nz - 1; z++) {
    const zOff = z * strideZ;
    for (let y = 1; y < ny - 1; y++) {
      const yzOff = zOff + y * strideY;
      for (let x = 1; x < nx - 1; x++) {
        const idx = yzOff + x;
        const a = src[idx - 1];
        const b = src[idx];
        const c = src[idx + 1];
        tmp1[idx] = dilate ? Math.max(a, b, c) : Math.min(a, b, c);
      }
    }
  }
  // Y pass
  for (let z = 1; z < nz - 1; z++) {
    const zOff = z * strideZ;
    for (let y = 1; y < ny - 1; y++) {
      const yzOff = zOff + y * strideY;
      for (let x = 1; x < nx - 1; x++) {
        const idx = yzOff + x;
        const a = tmp1[idx - strideY];
        const b = tmp1[idx];
        const c = tmp1[idx + strideY];
        tmp2[idx] = dilate ? Math.max(a, b, c) : Math.min(a, b, c);
      }
    }
  }
  // Z pass
  dst.fill(0);
  for (let z = 1; z < nz - 1; z++) {
    const zOff = z * strideZ;
    for (let y = 1; y < ny - 1; y++) {
      const yzOff = zOff + y * strideY;
      for (let x = 1; x < nx - 1; x++) {
        const idx = yzOff + x;
        const a = tmp2[idx - strideZ];
        const b = tmp2[idx];
        const c = tmp2[idx + strideZ];
        dst[idx] = dilate ? Math.max(a, b, c) : Math.min(a, b, c);
      }
    }
  }
}

function clearBoundary(field: Float32Array, nx: number, ny: number, nz: number): void {
  const strideY = nx;
  const strideZ = nx * ny;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      field[z * strideZ + y * strideY] = 0;
      field[z * strideZ + y * strideY + (nx - 1)] = 0;
    }
  }
  for (let z = 0; z < nz; z++) {
    for (let x = 0; x < nx; x++) {
      field[z * strideZ + x] = 0;
      field[z * strideZ + (ny - 1) * strideY + x] = 0;
    }
  }
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      field[y * strideY + x] = 0;
      field[(nz - 1) * strideZ + y * strideY + x] = 0;
    }
  }
}

function pruneSmallComponents(
  positions: Float32Array,
  indices: Uint32Array,
  minVerts: number
): { positions: Float32Array; indices: Uint32Array } {
  const numVerts = positions.length / 3;
  const parent = new Int32Array(numVerts);
  const size = new Int32Array(numVerts);
  for (let i = 0; i < numVerts; i++) {
    parent[i] = i;
    size[i] = 1;
  }

  const find = (a: number): number => {
    let r = a;
    while (parent[r] !== r) r = parent[r];
    let curr = a;
    while (curr !== r) {
      const next = parent[curr];
      parent[curr] = r;
      curr = next;
    }
    return r;
  };

  const union = (a: number, b: number): void => {
    let ra = find(a);
    let rb = find(b);
    if (ra === rb) return;
    if (size[ra] < size[rb]) {
      const t = ra;
      ra = rb;
      rb = t;
    }
    parent[rb] = ra;
    size[ra] += size[rb];
  };

  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    union(a, b);
    union(b, c);
  }

  const remap = new Int32Array(numVerts).fill(-1);
  let newVertCount = 0;
  for (let i = 0; i < numVerts; i++) {
    if (size[find(i)] >= minVerts) {
      remap[i] = newVertCount++;
    }
  }

  const newPos = new Float32Array(newVertCount * 3);
  for (let i = 0; i < numVerts; i++) {
    const ni = remap[i];
    if (ni < 0) continue;
    newPos[ni * 3] = positions[i * 3];
    newPos[ni * 3 + 1] = positions[i * 3 + 1];
    newPos[ni * 3 + 2] = positions[i * 3 + 2];
  }

  const keptTris: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = remap[indices[i]];
    const b = remap[indices[i + 1]];
    const c = remap[indices[i + 2]];
    if (a >= 0 && b >= 0 && c >= 0) {
      keptTris.push(a, b, c);
    }
  }

  return { positions: newPos, indices: new Uint32Array(keptTris) };
}

function taubinSmooth(
  positions: Float32Array,
  indices: Uint32Array,
  iterations: number,
  lambda: number,
  mu: number
): void {
  const numVerts = positions.length / 3;
  const sum = new Float32Array(numVerts * 3);
  const degree = new Uint32Array(numVerts);

  const addNeighbor = (v: number, n: number) => {
    const v3 = v * 3;
    const n3 = n * 3;
    sum[v3] += positions[n3];
    sum[v3 + 1] += positions[n3 + 1];
    sum[v3 + 2] += positions[n3 + 2];
    degree[v]++;
  };

  const step = (weight: number) => {
    sum.fill(0);
    degree.fill(0);
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i];
      const b = indices[i + 1];
      const c = indices[i + 2];
      addNeighbor(a, b);
      addNeighbor(b, a);
      addNeighbor(b, c);
      addNeighbor(c, b);
      addNeighbor(c, a);
      addNeighbor(a, c);
    }
    for (let i = 0; i < numVerts; i++) {
      const deg = degree[i];
      if (deg === 0) continue;
      const i3 = i * 3;
      const invD = 1 / deg;
      positions[i3] += weight * (sum[i3] * invD - positions[i3]);
      positions[i3 + 1] += weight * (sum[i3 + 1] * invD - positions[i3 + 1]);
      positions[i3 + 2] += weight * (sum[i3 + 2] * invD - positions[i3 + 2]);
    }
  };

  for (let it = 0; it < iterations; it++) {
    step(lambda);
    step(mu);
  }
}

function emptyHull(t0: number): ExtractedCollisionHull {
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    positions: new Float32Array(0),
    indices: new Uint32Array(0),
    vertexCount: 0,
    triangleCount: 0,
    bounds: { min: [0, 0, 0], max: [0, 0, 0] },
    signedVolume: 0,
    extractMs: t1 - t0
  };
}
