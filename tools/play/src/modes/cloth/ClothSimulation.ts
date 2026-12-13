/// <reference types="@webgpu/types" />
import type * as THREE from 'three';
import {
  createWorld,
  type BodyReadbackStream,
  type ClothBody,
  type Collider,
  type GPUBufferViewSlice,
  type GrabHandle,
  type World
} from 'nedo-web-sim';
import type { ResolvedWeightsAsset } from '../../runtime/playRuntime';
import type {
  ClothMaterialId,
  ClothMeshData,
  ClothSimulationParams,
  ClothStageObstacle,
  ClothVec3
} from './types';
import { applyClothTearStroke } from './tearing';
import { getClothMaterial } from './presets';

export interface ClothPickHit {
  triangleIndex: number;
  vertexIndex: number;
  barycentrics: [number, number, number];
  point: ClothVec3;
  distance: number;
}

export class ClothSimulation {
  private readonly device: GPUDevice;
  private readonly weightsAsset: ResolvedWeightsAsset;
  private readonly gpuProfile: 'desktop' | 'mobile';
  private world!: World;
  private cloth: ClothBody | null = null;
  private readbackStream: BodyReadbackStream | null = null;
  private floorCollider: Collider | null = null;
  private obstacleCollider: Collider | null = null;
  private activeGrab: GrabHandle | null = null;
  private grabVertexIndex = -1;
  private grabTarget: ClothVec3 = [0, 0, 0];

  private mesh!: ClothMeshData;
  private restPositions!: Float32Array;
  private triangles!: Uint32Array;
  private uvs!: Float32Array;
  private pinnedVertices: number[] = [];
  private isPinned = true;

  private cpuPositions = new Float32Array(0);
  private cpuNormals = new Float32Array(0);
  private windForces = new Float32Array(0);

  private accumulator = 0;
  private readonly fixedDt = 1 / 240;
  private readonly maxSubsteps = 5;
  private _lastSubsteps = 0;
  private gustBurstBoost = 0;
  private currentMaterial: ClothMaterialId = 'cotton';
  private obstacle: ClothStageObstacle = { enabled: false, center: [0, 0.68, 0], radius: 0.24 };

  constructor(
    device: GPUDevice,
    weightsAsset: ResolvedWeightsAsset,
    gpuProfile: 'desktop' | 'mobile' = 'desktop'
  ) {
    this.device = device;
    this.weightsAsset = weightsAsset;
    this.gpuProfile = gpuProfile;
  }

  async init(): Promise<{ precision: 'fp32' | 'f16' }> {
    const isMobile = this.gpuProfile === 'mobile';
    this.world = await createWorld({
      device: this.device,
      weights: this.weightsAsset.bytes,
      fixedDt: this.fixedDt,
      maxSubsteps: isMobile ? 4 : this.maxSubsteps,
      solverIterations: isMobile ? 4 : 5,
      precision: this.weightsAsset.precision,
      contact: {
        dat: true,
        selfContact: true,
        refreshMode: 'substep',
        analyticSurfaceContact: true,
        queryRadius: 0.016,
        clothContactRadius: 0.0025,
        bodyContactRadius: 0.004
      },
      preloadPipelines: isMobile ? [] : ['cloth', 'selfContact', 'analyticSurface']
    });

    if (isMobile) {
      for (const group of ['cloth', 'analyticSurface', 'selfContact'] as const) {
        await this.world.warmPipelines([group]);
      }
    }

    this.floorCollider = this.world.addCollider({
      type: 'plane',
      normal: [0, 1, 0],
      offset: 0.002,
      friction: 0.65,
      label: 'studio-floor'
    });

    return { precision: this.world.precision };
  }

  get nedoWorld(): World {
    return this.world;
  }

  get clothBody(): ClothBody | null {
    return this.cloth;
  }

  get precision(): 'fp32' | 'f16' {
    return this.world.precision;
  }

  get lastSubsteps(): number {
    return this._lastSubsteps;
  }

  get vertexCount(): number {
    return this.cloth?.vertexCount ?? 0;
  }

  get triangleCount(): number {
    return Math.floor(this.triangles.length / 3);
  }

  get currentTriangles(): Uint32Array {
    return this.triangles;
  }

  get currentRestPositions(): Float32Array {
    return this.restPositions;
  }

  get currentUvs(): Float32Array {
    return this.uvs;
  }

  get pinned(): boolean {
    return this.isPinned;
  }

  getPositionBufferView(): GPUBufferViewSlice | null {
    return this.cloth ? this.cloth.getPositionBufferView() : null;
  }

  getNormalBufferView(): GPUBufferViewSlice | null {
    return this.cloth ? this.cloth.getNormalBufferView() : null;
  }

  loadCloth(mesh: ClothMeshData, materialId: ClothMaterialId, obstacle: ClothStageObstacle): void {
    this.releaseGrab();
    this.disposeClothBody();

    this.mesh = mesh;
    this.restPositions = new Float32Array(mesh.positions);
    this.triangles = new Uint32Array(mesh.triangles);
    this.uvs = new Float32Array(mesh.uvs);
    this.pinnedVertices = [...mesh.pinnedVertices];
    this.isPinned = this.pinnedVertices.length > 0;
    this.currentMaterial = materialId;

    this.setObstacle(obstacle);
    this.spawnClothBody(this.restPositions, undefined);
    this.accumulator = 0;
    this.gustBurstBoost = 0;
  }

  private spawnClothBody(initialPositions: Float32Array, initialVelocities?: Float32Array): void {
    this.disposeClothBody();

    const mat = getClothMaterial(this.currentMaterial);
    this.cloth = this.world.addCloth({
      positions: this.restPositions,
      initialPositions,
      initialVelocities,
      triangles: this.triangles,
      material: mat,
      pinnedVertices: this.isPinned ? this.pinnedVertices : [],
      selfContact: true,
      label: 'splat-cloth'
    });

    this.cpuPositions = new Float32Array(initialPositions);
    this.cpuNormals = new Float32Array(initialPositions.length);
    this.windForces = new Float32Array(initialPositions.length);
    this.readbackStream = this.cloth.createReadbackStream({ includeNormals: true, ringSize: 3 });

    this.world.step(1);
  }

  private disposeClothBody(): void {
    this.readbackStream?.dispose();
    this.readbackStream = null;
    if (this.cloth) {
      this.world.removeBody(this.cloth);
      this.cloth = null;
    }
  }

  setMaterial(materialId: ClothMaterialId): void {
    this.currentMaterial = materialId;
    if (this.cloth) {
      this.cloth.setMaterial(getClothMaterial(materialId));
    }
  }

  setObstacle(obstacle: ClothStageObstacle): void {
    this.obstacle = {
      enabled: obstacle.enabled,
      center: [...obstacle.center] as ClothVec3,
      radius: obstacle.radius
    };
    if (this.obstacleCollider) {
      this.world.removeCollider(this.obstacleCollider);
      this.obstacleCollider = null;
    }
    if (this.obstacle.enabled) {
      this.obstacleCollider = this.world.addCollider({
        type: 'sphere',
        center: this.obstacle.center,
        radius: this.obstacle.radius,
        friction: 0.65,
        label: 'stage-orb'
      });
    }
  }

  togglePins(): boolean {
    if (!this.cloth || this.pinnedVertices.length === 0) return false;
    this.isPinned = !this.isPinned;
    if (this.isPinned) {
      for (const idx of this.pinnedVertices) {
        const o = idx * 3;
        this.cloth.pinVertex(idx, [
          this.restPositions[o],
          this.restPositions[o + 1],
          this.restPositions[o + 2]
        ]);
      }
    } else {
      for (const idx of this.pinnedVertices) {
        this.cloth.unpinVertex(idx);
      }
    }
    return this.isPinned;
  }

  triggerWindBurst(): void {
    this.gustBurstBoost = Math.min(14, this.gustBurstBoost + 9.5);
  }

  reset(): void {
    this.loadCloth(this.mesh, this.currentMaterial, this.obstacle);
  }

  private applyWindField(params: ClothSimulationParams, simTime: number, frameDt: number): void {
    if (!this.cloth) return;

    this.gustBurstBoost = Math.max(0, this.gustBurstBoost - frameDt * 4.5);
    const baseSpeed = params.windSpeed + this.gustBurstBoost;

    if (baseSpeed < 0.02) {
      this.cloth.clearForces();
      return;
    }

    const rad = (params.windAngleDeg * Math.PI) / 180;
    const wx = Math.cos(rad);
    const wz = Math.sin(rad);
    const lx = -wz;
    const lz = wx;

    const vCount = this.cloth.vertexCount;
    const pos = this.cpuPositions;
    const norm = this.cpuNormals;
    const out = this.windForces;

    const aeroCoeff = (1.5 / Math.max(100, vCount)) * 0.62;
    const gustAmp = params.gustsEnabled ? 0.34 : 0.06;
    const globalGust =
      1.0 + gustAmp * (0.65 * Math.sin(simTime * 2.1) + 0.35 * Math.sin(simTime * 5.3 + 1.2));

    for (let v = 0; v < vCount; v++) {
      const o = v * 3;
      const px = pos[o];
      const py = pos[o + 1];
      const pz = pos[o + 2];

      const along = px * wx + pz * wz;
      const phase1 = along * 4.8 - simTime * (4.2 + baseSpeed * 0.55) + py * 1.4;
      const phase2 = along * 9.5 - simTime * (7.8 + baseSpeed * 0.85) - py * 2.3;

      const localSpeed = baseSpeed * globalGust * (1.0 + 0.22 * Math.sin(phase1));
      const dynamicP = aeroCoeff * localSpeed * Math.abs(localSpeed);

      let nx = norm[o];
      let ny = norm[o + 1];
      let nz = norm[o + 2];
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 0.2) {
        nx /= nLen; ny /= nLen; nz /= nLen;
      } else {
        nx = 0; ny = 0; nz = 1;
      }

      const ndw = nx * wx + nz * wz;
      const normalPush = ndw * dynamicP * 1.15;
      const skinPull = dynamicP * 0.36;
      const vortexLateral = dynamicP * (0.28 * Math.sin(phase1) + 0.16 * Math.cos(phase2));
      const liftY = dynamicP * (0.06 * Math.sin(phase2 * 0.7));

      out[o] = wx * skinPull + nx * normalPush + lx * vortexLateral;
      out[o + 1] = liftY + ny * normalPush;
      out[o + 2] = wz * skinPull + nz * normalPush + lz * vortexLateral;
    }

    this.cloth.setExternalForces(out);
  }

  encodeAdvance(
    encoder: GPUCommandEncoder,
    frameDt: number,
    params: ClothSimulationParams,
    paused = false
  ): number {
    if (!this.cloth || paused) {
      this._lastSubsteps = 0;
      return 0;
    }

    this.readbackStream?.consumeLatest(this.cpuPositions, undefined, this.cpuNormals);

    const clampedDt = Math.min(0.05, Math.max(0, frameDt));
    this.accumulator += clampedDt;
    let substeps = Math.floor(this.accumulator / this.fixedDt);
    if (substeps > this.maxSubsteps) {
      substeps = this.maxSubsteps;
      this.accumulator = 0;
    } else {
      this.accumulator -= substeps * this.fixedDt;
    }

    if (substeps > 0) {
      this.applyWindField(params, this.world.simTime, clampedDt);
      this.world.encodeStep(encoder, substeps, { exportRender: true });
    }

    this._lastSubsteps = substeps;
    return substeps;
  }

  schedulePickingSnapshot(): void {
    if (this._lastSubsteps > 0) {
      this.readbackStream?.scheduleReadback();
    }
  }

  pickRay(ray: THREE.Ray): ClothPickHit | null {
    if (!this.cloth || this.cpuPositions.length === 0) return null;

    const pos = this.cpuPositions;
    const tris = this.triangles;
    const triCount = Math.floor(tris.length / 3);

    const ox = ray.origin.x, oy = ray.origin.y, oz = ray.origin.z;
    const dx = ray.direction.x, dy = ray.direction.y, dz = ray.direction.z;

    let bestDist = Infinity;
    let bestTri = -1;
    let bestU = 0;
    let bestV = 0;

    for (let t = 0; t < triCount; t++) {
      const i0 = tris[t * 3] * 3;
      const i1 = tris[t * 3 + 1] * 3;
      const i2 = tris[t * 3 + 2] * 3;

      const v0x = pos[i0], v0y = pos[i0 + 1], v0z = pos[i0 + 2];
      const e1x = pos[i1] - v0x, e1y = pos[i1 + 1] - v0y, e1z = pos[i1 + 2] - v0z;
      const e2x = pos[i2] - v0x, e2y = pos[i2 + 1] - v0y, e2z = pos[i2 + 2] - v0z;

      const hx = dy * e2z - dz * e2y;
      const hy = dz * e2x - dx * e2z;
      const hz = dx * e2y - dy * e2x;

      const a = e1x * hx + e1y * hy + e1z * hz;
      if (Math.abs(a) < 1e-8) continue;

      const f = 1.0 / a;
      const sx = ox - v0x, sy = oy - v0y, sz = oz - v0z;
      const u = f * (sx * hx + sy * hy + sz * hz);
      if (u < -0.02 || u > 1.02) continue;

      const qx = sy * e1z - sz * e1y;
      const qy = sz * e1x - sx * e1z;
      const qz = sx * e1y - sy * e1x;

      const v = f * (dx * qx + dy * qy + dz * qz);
      if (v < -0.02 || u + v > 1.04) continue;

      const dist = f * (e2x * qx + e2y * qy + e2z * qz);
      if (dist > 0.05 && dist < bestDist) {
        bestDist = dist;
        bestTri = t;
        bestU = Math.max(0, Math.min(1, u));
        bestV = Math.max(0, Math.min(1 - bestU, v));
      }
    }

    if (bestTri < 0) return null;

    const b1 = bestU;
    const b2 = bestV;
    const b0 = Math.max(0, 1 - b1 - b2);

    const aIdx = tris[bestTri * 3];
    const bIdx = tris[bestTri * 3 + 1];
    const cIdx = tris[bestTri * 3 + 2];
    const vertexIndex = b0 >= b1 && b0 >= b2 ? aIdx : b1 >= b2 ? bIdx : cIdx;

    return {
      triangleIndex: bestTri,
      vertexIndex,
      barycentrics: [b0, b1, b2],
      point: [ox + dx * bestDist, oy + dy * bestDist, oz + dz * bestDist],
      distance: bestDist
    };
  }

  startGrab(hit: ClothPickHit): void {
    this.releaseGrab();
    if (!this.cloth) return;
    this.grabVertexIndex = hit.vertexIndex;
    this.grabTarget = [...hit.point] as ClothVec3;
    this.activeGrab = this.cloth.grab(hit.vertexIndex, hit.point, {
      stiffness: 180,
      radius: 0.14,
      maxForce: 32,
      damping: 1.8
    });
  }

  moveGrab(target: ClothVec3): void {
    if (!this.activeGrab) return;
    this.grabTarget = [target[0], target[1], target[2]];
    this.activeGrab.setTarget(this.grabTarget);
  }

  releaseGrab(): void {
    if (this.activeGrab) {
      this.activeGrab.release();
      this.activeGrab = null;
    }
    this.grabVertexIndex = -1;
  }

  getGrabLine(): { anchor: ClothVec3; target: ClothVec3 } | null {
    if (!this.activeGrab || this.grabVertexIndex < 0) return null;
    const o = this.grabVertexIndex * 3;
    if (o + 2 >= this.cpuPositions.length) return null;
    return {
      anchor: [this.cpuPositions[o], this.cpuPositions[o + 1], this.cpuPositions[o + 2]],
      target: this.grabTarget
    };
  }

  async tearAlongSegment(
    cutA: ClothVec3,
    cutB: ClothVec3,
    planeNormal: ClothVec3,
    bladeRadius = 0.068
  ): Promise<{ didTear: boolean; duplicatedVertices: number; triangles: Uint32Array }> {
    if (!this.cloth) {
      return { didTear: false, duplicatedVertices: 0, triangles: this.triangles };
    }

    // A preset change, another tear or a mode switch can retire this body during readback.
    const body = this.cloth;
    const stale = () => ({ didTear: false, duplicatedVertices: 0, triangles: this.triangles });
    let curPos: Float32Array, curVel: Float32Array;
    try {
      [curPos, curVel] = await Promise.all([body.readPositions(), body.readVelocities()]);
    } catch (error) {
      if (body !== this.cloth) return stale();
      throw error;
    }
    if (body !== this.cloth) return stale();

    const result = applyClothTearStroke(
      {
        restPositions: this.restPositions,
        currentPositions: curPos,
        currentVelocities: curVel,
        triangles: this.triangles,
        uvs: this.uvs,
        pinnedVertices: this.pinnedVertices
      },
      cutA,
      cutB,
      planeNormal,
      bladeRadius
    );

    if (!result.didTear) {
      return { didTear: false, duplicatedVertices: 0, triangles: this.triangles };
    }

    this.releaseGrab();
    this.restPositions = result.state.restPositions;
    this.triangles = result.state.triangles;
    this.uvs = result.state.uvs;
    this.pinnedVertices = result.state.pinnedVertices;

    this.spawnClothBody(result.state.currentPositions, result.state.currentVelocities);

    return {
      didTear: true,
      duplicatedVertices: result.duplicatedVertices,
      triangles: this.triangles
    };
  }

  dispose(): void {
    this.releaseGrab();
    this.disposeClothBody();
    if (this.floorCollider) {
      this.world.removeCollider(this.floorCollider);
      this.floorCollider = null;
    }
    if (this.obstacleCollider) {
      this.world.removeCollider(this.obstacleCollider);
      this.obstacleCollider = null;
    }
    this.world.dispose();
  }
}
