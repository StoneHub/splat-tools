import * as THREE from 'three';
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu';
import {
  ClothPresets,
  createClothGrid,
  createWorld,
  type BodyTelemetry,
  type ClothBody,
  type ClothMaterial,
  type GrabHandle,
  type World,
} from 'nedo-web-sim';
import {
  createGeometryFromCloth,
  createThreeBinding,
  createThreeSyncGroup,
  getWebGPUDevice,
  type ThreeBinding,
  type ThreeRendererLike,
  type ThreeSyncGroup,
} from 'nedo-web-sim/three';
import { DEFAULT_ATELIER_LAYOUT, type AtelierStageLayout } from '../splat/types';
import { ProxyColliderSystem } from './ProxyColliderSystem';
import { loadSameOriginNedoWeights, type ResolvedWeightsAsset } from './nedoWeights';
import { patchSafariAtomicCasIfNeeded } from './safariWebGpuPatch';
import {
  createCurtainTexture,
  createLinenTexture,
  createPaperTexture,
  createSilkTexture,
} from './fabricTextures';

export type DynamicElementKind = 'silk' | 'linen' | 'curtain' | 'paper';

export interface DynamicElement {
  readonly id: string;
  readonly kind: DynamicElementKind;
  readonly label: string;
  readonly body: ClothBody;
  readonly mesh: THREE.Mesh;
  readonly binding: ThreeBinding;
  readonly restPositions: Float32Array;
  readonly forceBuffer: Float32Array;
  readonly massKg: number;
  readonly windSensitivity: number;
  readonly flutterPhase: number;
  /** Latest non-blocking telemetry snapshot (if available). */
  telemetry?: BodyTelemetry;
}

export interface StageStats {
  readonly backend: 'webgpu' | 'cpu-ref';
  readonly precision: 'fp32' | 'f16';
  readonly bodyCount: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly colliderCount: number;
  readonly trimeshCount: number;
  readonly manualPaneCount: number;
  readonly lastEncodeMs: number;
  readonly simTime: number;
}

const PAPER_MATERIAL: ClothMaterial = {
  density: 0.088, // ~88 gsm bond/drafting paper
  triKe: 52,
  triKa: 90,
  edgeKe: 0.0065, // Crisp sheet bending stiffness without locking
  friction: 0.52,
  clothFriction: 0.45,
  dampingRate: 0.45, // Air drag
  strainDamping: 0.0035,
  contactRadius: 0.003,
};

const SILK_MATERIAL: ClothMaterial = {
  ...ClothPresets.silk,
  density: 0.13,
  edgeKe: 0.00012,
  friction: 0.42,
  clothFriction: 0.35,
  dampingRate: 0.25,
  strainDamping: 0.0014,
  contactRadius: 0.003,
};

const LINEN_MATERIAL: ClothMaterial = {
  ...ClothPresets.cotton,
  density: 0.28,
  triKe: 16,
  triKa: 32,
  edgeKe: 0.00065,
  friction: 0.72,
  clothFriction: 0.68,
  dampingRate: 0.3,
  strainDamping: 0.0022,
  contactRadius: 0.0035,
};

const CURTAIN_MATERIAL: ClothMaterial = {
  ...ClothPresets.cotton,
  density: 0.18,
  triKe: 12,
  triKa: 24,
  edgeKe: 0.00025,
  friction: 0.45,
  clothFriction: 0.4,
  dampingRate: 0.28,
  strainDamping: 0.0015,
  contactRadius: 0.003,
};

/**
 * Manages the shared NeDO `World`, GPU Flat-BVH + analytic proxy colliders,
 * live deformable cloth/curtain/paper elements, breeze/flutter aerodynamics,
 * interactive 3D grabbing, and Contact-AO telemetry feedback.
 */
export class NedoDynamicStage {
  public readonly world: World;
  public readonly proxies: ProxyColliderSystem;
  public readonly dynamicsGroup = new THREE.Group();
  public readonly safariShimActive: boolean;
  public readonly weightsSource: string;

  private readonly renderer: ThreeRendererLike;
  private readonly syncGroup: ThreeSyncGroup;
  private readonly elements: DynamicElement[] = [];
  private readonly layout: AtelierStageLayout;
  private readonly gpuProfile: 'desktop' | 'mobile';

  private nextElemId = 1;
  private silkPaletteIdx = 0;
  private paperVariantIdx = 0;

  // Environmental controls
  private windStrength = 0.35; // [0..1]
  private windPhase = 0;
  private gravityEnabled = true;
  private paused = false;

  // Interactive pointer grab state
  private activeGrab: {
    handle: GrabHandle;
    element: DynamicElement;
    dragPlane: THREE.Plane;
  } | null = null;

  // Non-blocking telemetry polling for Contact-AO anchor updates
  private telemetryInFlight = false;
  private telemetryFrameCounter = 0;

  // Shared procedural textures (disposed on cleanup)
  private readonly textures: THREE.Texture[] = [];

  private constructor(
    renderer: ThreeRendererLike,
    world: World,
    layout: AtelierStageLayout,
    safariShimActive: boolean,
    weightsSource: string,
    gpuProfile: 'desktop' | 'mobile',
  ) {
    this.renderer = renderer;
    this.world = world;
    this.layout = layout;
    this.safariShimActive = safariShimActive;
    this.weightsSource = weightsSource;
    this.gpuProfile = gpuProfile;
    this.dynamicsGroup.name = 'NedoDynamicElements';

    this.proxies = new ProxyColliderSystem(world, {
      shadowsEnabled: world.backend === 'webgpu' && gpuProfile === 'desktop',
      contactAoEnabled: world.backend === 'webgpu',
    });
    this.syncGroup = createThreeSyncGroup({
      renderer,
      world,
      bindings: [],
      autoUpdateBounds: true,
      boundsUpdateInterval: 2,
      boundsPadding: 0.08,
    });
  }

  public static async create(
    renderer: ThreeRendererLike,
    layout: AtelierStageLayout = DEFAULT_ATELIER_LAYOUT,
    shared?: {
      safariShimActive?: boolean;
      weightsAsset?: ResolvedWeightsAsset;
      gpuProfile?: 'desktop' | 'mobile';
    },
  ): Promise<NedoDynamicStage> {
    const device = getWebGPUDevice(renderer);
    const gpuProfile = shared?.gpuProfile ?? 'desktop';
    const isMobile = gpuProfile === 'mobile';
    const useWebGpu = Boolean(device);

    let safariShimActive = false;
    if (shared?.safariShimActive !== undefined) {
      safariShimActive = shared.safariShimActive;
    } else if (device) {
      const forceShim =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('safariAtomicShim') === '1';
      safariShimActive = await patchSafariAtomicCasIfNeeded(device, forceShim);
    }

    const weightsAsset =
      shared?.weightsAsset ??
      (await loadSameOriginNedoWeights(device, {
        precision: useWebGpu && !isMobile ? 'auto' : 'fp32',
      }));

    const world = await createWorld({
      device: useWebGpu ? device : undefined,
      backend: useWebGpu ? 'webgpu' : 'cpu-ref',
      weights: weightsAsset.bytes,
      fixedDt: useWebGpu ? 1 / 240 : 1 / 60,
      maxSubsteps: !useWebGpu ? 1 : isMobile ? 4 : 5,
      solverIterations: !useWebGpu ? 2 : isMobile ? 4 : 5,
      precision: useWebGpu ? weightsAsset.precision : 'fp32',
      gravity: [0, -9.81, 0],
      contact: {
        dat: true,
        datGamma: 0.85,
        selfContact: useWebGpu,
        refreshMode: 'substep',
        analyticSurfaceContact: true,
        queryRadius: 0.018,
        clothContactRadius: 0.003,
        bodyContactRadius: 0.008,
      },
      sleeping: {
        enabled: true,
        speedThreshold: 0.012,
        quietTime: 1.4,
      },
      // On mobile Android Vulkan, avoid launching 52 compute pipeline compilations concurrently.
      preloadPipelines: !useWebGpu
        ? []
        : isMobile
          ? []
          : ['cloth', 'selfContact', 'trimesh', 'analyticSurface', 'telemetry'],
    });

    if (useWebGpu && isMobile) {
      for (const group of [
        'cloth',
        'trimesh',
        'analyticSurface',
        'telemetry',
        'selfContact',
      ] as const) {
        await world.warmPipelines([group]);
      }
    }

    const stage = new NedoDynamicStage(
      renderer,
      world,
      layout,
      safariShimActive,
      weightsAsset.source,
      gpuProfile,
    );
    stage.proxies.loadAtelierDefaultProxies(layout);
    return stage;
  }

  private getClothSegments(kind: 'silk' | 'linen' | 'curtain'): [number, number] {
    if (this.world.backend === 'cpu-ref') {
      if (kind === 'linen') return [8, 6];
      return [8, 8];
    }
    if (this.gpuProfile === 'mobile') {
      if (kind === 'linen') return [16, 14];
      if (kind === 'curtain') return [16, 16];
      return [16, 16];
    }
    if (kind === 'linen') return [24, 20];
    if (kind === 'curtain') return [24, 22];
    return [24, 24];
  }

  /**
   * Populates the Cirrus SR-22 real-splat showcase:
   * - Flowing cobalt silk cover draping smoothly across the SR-22 canopy & windscreen
   * - Warm oatmeal-terracotta linen tarp draping over the right wing
   * - Archival & blueprint paper sheets fluttering onto the wing and tarmac
   */
  public populateSr22Showcase(): void {
    // 1. Cobalt silk canopy cover dropping onto the SR-22 cockpit & gullwing doors
    this.dropSilkSheet([-0.15, 1.38, 0.56], 1.32, 1.32);
    if (this.world.backend === 'cpu-ref') {
      // Keep CPU fallback interactive by pairing 1 silk canopy drape with 1 paper sheet
      this.tossPaperSheet([-1.15, 1.24, 0.35], [0.22, -0.06, 0.16]);
      return;
    }
    // 2. Linen cover draping over the right wing
    this.dropLinenDrape([1.15, 0.88, 0.46]);
    // 3. Flight-plan & blueprint paper sheets gliding onto the left wing & cowling
    this.tossPaperSheet([-1.15, 1.24, 0.35], [0.22, -0.06, 0.16]);
    this.tossPaperSheet([0.25, 1.48, 1.15], [-0.28, -0.08, 0.25]);
  }

  /**
   * Populates the initial curated Atelier scene so the user immediately sees
   * depth compositing, trimesh BVH draping, curtain breeze, and paper landing on load!
   */
  public populateInitialShowcase(): void {
    // 1. Hang the gallery curtain along the brass rail in the back
    this.spawnCurtain();
    // 2. Drop a luminous indigo-cobalt silk sheet directly over the fluted pedestal & basalt orb
    this.dropSilkSheet([
      this.layout.pedestal.center[0],
      this.layout.orb.center[1] + this.layout.orb.radius + 0.34,
      this.layout.pedestal.center[2] + 0.03,
    ]);
    // 3. Toss one crisp drafting paper sheet gliding gently onto the oak studio table
    this.tossPaperSheet(
      [
        this.layout.table.center[0] - 0.25,
        this.layout.table.center[1] + this.layout.table.halfExtents[1] + 0.42,
        this.layout.table.center[2] - 0.14,
      ],
      [0.42, -0.1, 0.22],
    );
  }

  /**
   * Drops a flowing silk sheet above the sculpted pedestal (or custom target).
   */
  public dropSilkSheet(
    center?: [number, number, number],
    width = 1.05,
    height = 1.05,
  ): DynamicElement {
    const c: [number, number, number] = center ?? [
      this.layout.pedestal.center[0] + (Math.random() - 0.5) * 0.18,
      this.layout.orb.center[1] + this.layout.orb.radius + 0.42,
      this.layout.pedestal.center[2] + (Math.random() - 0.5) * 0.14,
    ];

    const palettes: [string, string][] = [
      ['#26538d', '#4c82b8'], // Cobalt atelier silk
      ['#9f3448', '#d46a74'], // Crimson mulberry silk
      ['#2d6f67', '#5aa498'], // Celadon jade silk
      ['#b57e2c', '#e2b65a'], // Raw gold silk
    ];
    const [baseHex, accentHex] = palettes[this.silkPaletteIdx++ % palettes.length];
    const tex = createSilkTexture(baseHex, accentHex);
    this.textures.push(tex);

    const [segmentsX, segmentsY] = this.getClothSegments('silk');
    const grid = createClothGrid({
      width,
      height,
      segmentsX,
      segmentsY,
      center: c,
      orientation: 'xz',
      rotationY: (Math.random() - 0.5) * 0.4,
    });

    const material = new MeshPhysicalNodeMaterial({
      map: tex,
      roughness: 0.36,
      metalness: 0.04,
      sheen: 0.85,
      sheenRoughness: 0.42,
      sheenColor: new THREE.Color(accentHex),
      side: THREE.DoubleSide,
    });

    return this.addClothElement({
      kind: 'silk',
      label: `Silk Sheet #${this.nextElemId}`,
      grid,
      clothMaterial: SILK_MATERIAL,
      threeMaterial: material,
      windSensitivity: 0.45,
    });
  }

  /**
   * Drops a heavier oatmeal-terracotta linen drape onto the oak studio table.
   */
  public dropLinenDrape(center?: [number, number, number]): DynamicElement {
    const c: [number, number, number] = center ?? [
      this.layout.table.center[0] + (Math.random() - 0.5) * 0.12,
      this.layout.table.center[1] + this.layout.table.halfExtents[1] + 0.38,
      this.layout.table.center[2] + (Math.random() - 0.5) * 0.1,
    ];

    const tex = createLinenTexture();
    this.textures.push(tex);

    const [segmentsX, segmentsY] = this.getClothSegments('linen');
    const grid = createClothGrid({
      width: 1.28,
      height: 0.96,
      segmentsX,
      segmentsY,
      center: c,
      orientation: 'xz',
      rotationY: (Math.random() - 0.5) * 0.16,
    });

    const material = new MeshStandardNodeMaterial({
      map: tex,
      roughness: 0.86,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });

    return this.addClothElement({
      kind: 'linen',
      label: `Linen Drape #${this.nextElemId}`,
      grid,
      clothMaterial: LINEN_MATERIAL,
      threeMaterial: material,
      windSensitivity: 0.25,
    });
  }

  /**
   * Hangs a pleated vertical gallery curtain pinned along the brass curtain rail.
   * Replaces any existing curtain so the user can re-hang cleanly.
   */
  public spawnCurtain(): DynamicElement {
    // Remove previous curtain if present
    const existingIdx = this.elements.findIndex((e) => e.kind === 'curtain');
    if (existingIdx !== -1) {
      this.removeElementAt(existingIdx);
    }

    const railA = this.layout.curtainRail.a;
    const railB = this.layout.curtainRail.b;
    const railWidth = Math.hypot(railB[0] - railA[0], railB[2] - railA[2]) * 0.94;
    const curtainHeight = Math.max(1.2, railA[1] - 0.06);
    const [segX, segY] = this.getClothSegments('curtain');

    const midX = 0.5 * (railA[0] + railB[0]);
    const midY = railA[1] - curtainHeight * 0.5;
    const midZ = 0.5 * (railA[2] + railB[2]) + 0.03;

    const grid = createClothGrid({
      width: railWidth,
      height: curtainHeight,
      segmentsX: segX,
      segmentsY: segY,
      center: [midX, midY, midZ],
      orientation: 'xy',
    });

    // Add gentle initial sinusoidal pleat depth along Z so the curtain hangs with sculptural folds
    const initPos = new Float32Array(grid.positions);
    const cols = segX + 1;
    const pinnedVertices: number[] = [];

    // Find top row vertices (highest Y) and pin pleated rings along the rail
    let maxY = -Infinity;
    for (let i = 0; i < grid.vertexCount; i++) {
      if (initPos[i * 3 + 1] > maxY) maxY = initPos[i * 3 + 1];
    }

    for (let i = 0; i < grid.vertexCount; i++) {
      const ix = i % cols;
      const u = ix / segX;
      const pleatZ = 0.045 * Math.sin(u * Math.PI * 10);
      initPos[i * 3 + 2] += pleatZ;
      // Gently gather width by 8% for lush curtain pleats
      initPos[i * 3] = midX + (initPos[i * 3] - midX) * 0.92;

      if (Math.abs(grid.positions[i * 3 + 1] - maxY) < 1e-4) {
        // Pin every 2nd vertex along the top hem like curtain rings
        if (ix % 2 === 0 || ix === segX) {
          pinnedVertices.push(i);
        }
      }
    }

    const tex = createCurtainTexture();
    this.textures.push(tex);

    const material = new MeshPhysicalNodeMaterial({
      map: tex,
      roughness: 0.72,
      metalness: 0.0,
      sheen: 0.45,
      sheenRoughness: 0.7,
      sheenColor: new THREE.Color(0xfff6e5),
      side: THREE.DoubleSide,
    });

    return this.addClothElement({
      kind: 'curtain',
      label: 'Gallery Curtain',
      grid,
      initialPositions: initPos,
      pinnedVertices,
      clothMaterial: CURTAIN_MATERIAL,
      threeMaterial: material,
      windSensitivity: 1.0,
    });
  }

  /**
   * Tosses a crisp deformable NeDO paper sheet with slight bank/tilt and forward glide velocity.
   */
  public tossPaperSheet(
    origin?: [number, number, number],
    velocity?: [number, number, number],
  ): DynamicElement {
    const start: [number, number, number] = origin ?? [
      -0.35 + (Math.random() - 0.5) * 0.7,
      1.68 + Math.random() * 0.35,
      0.55 + (Math.random() - 0.5) * 0.5,
    ];
    const vel: [number, number, number] = velocity ?? [
      0.75 + (Math.random() - 0.5) * 0.6,
      -0.25 + (Math.random() - 0.5) * 0.25,
      -0.45 + (Math.random() - 0.5) * 0.5,
    ];

    const variants: ('cream' | 'blueprint' | 'terracotta')[] = [
      'cream',
      'blueprint',
      'terracotta',
    ];
    const variant = variants[this.paperVariantIdx++ % variants.length];
    const tex = createPaperTexture(variant);
    this.textures.push(tex);

    const segX = this.world.backend === 'cpu-ref' ? 4 : 8;
    const segY = this.world.backend === 'cpu-ref' ? 5 : 10;
    const grid = createClothGrid({
      width: 0.28,
      height: 0.36,
      segmentsX: segX,
      segmentsY: segY,
      center: [0, 0, 0],
      orientation: 'xz',
    });

    // Apply slight pitch, bank, and subtle natural camber to initial positions
    const pitch = (Math.random() - 0.5) * 0.38;
    const roll = (Math.random() - 0.5) * 0.35;
    const yaw = (Math.random() - 0.5) * Math.PI;
    const euler = new THREE.Euler(pitch, yaw, roll);
    const quat = new THREE.Quaternion().setFromEuler(euler);
    const tmpV = new THREE.Vector3();

    const initPos = new Float32Array(grid.vertexCount * 3);
    const initVel = new Float32Array(grid.vertexCount * 3);

    for (let i = 0; i < grid.vertexCount; i++) {
      const x = grid.positions[i * 3];
      const y = grid.positions[i * 3 + 1];
      const z = grid.positions[i * 3 + 2];
      // Subtle paper arch (camber) so it catches air naturally
      const camber = -0.012 * (x * x * 18 + z * z * 8);
      tmpV.set(x, y + camber, z).applyQuaternion(quat);
      initPos[i * 3] = tmpV.x + start[0];
      initPos[i * 3 + 1] = tmpV.y + start[1];
      initPos[i * 3 + 2] = tmpV.z + start[2];

      initVel[i * 3] = vel[0];
      initVel[i * 3 + 1] = vel[1];
      initVel[i * 3 + 2] = vel[2];
    }

    const material = new MeshStandardNodeMaterial({
      map: tex,
      roughness: 0.82,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });

    return this.addClothElement({
      kind: 'paper',
      label: `Paper Sheet #${this.nextElemId}`,
      grid,
      initialPositions: initPos,
      initialVelocities: initVel,
      clothMaterial: PAPER_MATERIAL,
      threeMaterial: material,
      windSensitivity: 0.85,
    });
  }

  /**
   * Launches a playful flurry of 3 paper sheets arcing across the splat gallery.
   */
  public tossPaperFlurry(): void {
    const origins: [number, number, number][] = [
      [-0.75, 1.85, 0.72],
      [-0.3, 2.02, 0.45],
      [0.15, 1.78, 0.68],
    ];
    const velocities: [number, number, number][] = [
      [1.05, -0.15, -0.55],
      [0.65, -0.22, -0.35],
      [0.85, -0.18, -0.45],
    ];
    for (let i = 0; i < origins.length; i++) {
      this.tossPaperSheet(origins[i], velocities[i]);
    }
  }

  private addClothElement(params: {
    kind: DynamicElementKind;
    label: string;
    grid: ReturnType<typeof createClothGrid>;
    initialPositions?: Float32Array;
    initialVelocities?: Float32Array;
    pinnedVertices?: number[];
    clothMaterial: ClothMaterial;
    threeMaterial: THREE.Material;
    windSensitivity: number;
  }): DynamicElement {
    // Enforce reasonable max active bodies to keep frame rate responsive
    const maxBodies = this.world.backend === 'cpu-ref' ? 4 : this.gpuProfile === 'mobile' ? 8 : 14;
    if (this.elements.length >= maxBodies) {
      const oldestNonCurtain = this.elements.findIndex((e) => e.kind !== 'curtain');
      if (oldestNonCurtain !== -1) {
        this.removeElementAt(oldestNonCurtain);
      }
    }

    const id = `elem-${this.nextElemId++}`;
    const body = this.world.addCloth({
      positions: params.grid.positions,
      triangles: params.grid.triangles,
      initialPositions: params.initialPositions,
      initialVelocities: params.initialVelocities,
      pinnedVertices: params.pinnedVertices,
      material: params.clothMaterial,
      label: params.label,
    });

    const geom = createGeometryFromCloth(
      params.initialPositions ?? params.grid.positions,
      params.grid.triangles,
      params.grid.uvs,
    );

    const mesh = new THREE.Mesh(geom, params.threeMaterial);
    mesh.name = `NedoMesh(${id})`;
    mesh.userData.elementId = id;
    // CRITICAL Track 3 depth-compositing order:
    // Dynamic NeDO meshes render FIRST (renderOrder = 10, depthWrite = true) so
    // static Gaussian Splats (renderOrder = 20, depthTest = true, depthWrite = false)
    // depth-test against live cloth/paper!
    mesh.renderOrder = 10;
    const enableShadows = this.world.backend === 'webgpu' && this.gpuProfile === 'desktop';
    mesh.castShadow = enableShadows;
    mesh.receiveShadow = enableShadows;
    this.dynamicsGroup.add(mesh);

    const binding = createThreeBinding({
      renderer: this.renderer,
      world: this.world,
      body,
      mesh,
      syncNormals: true,
      disableFrustumCulling: false,
    });
    this.syncGroup.add(binding);

    const element: DynamicElement = {
      id,
      kind: params.kind,
      label: params.label,
      body,
      mesh,
      binding,
      restPositions: new Float32Array(params.initialPositions ?? params.grid.positions),
      forceBuffer: new Float32Array(params.grid.vertexCount * 3),
      massKg: computeMeshArea(params.grid.positions, params.grid.triangles) * params.clothMaterial.density,
      windSensitivity: params.windSensitivity,
      flutterPhase: Math.random() * Math.PI * 2,
    };

    this.elements.push(element);
    this.world.wakeAll();
    // Immediate sync so newly spawned geometry is ready on frame 0
    this.syncGroup.sync();
    return element;
  }

  public clearDynamics(): void {
    this.releaseGrab();
    while (this.elements.length > 0) {
      this.removeElementAt(this.elements.length - 1);
    }
    this.proxies.updateContactAoAnchors([]);
  }

  private removeElementAt(index: number): void {
    const elem = this.elements[index];
    if (!elem) return;
    if (this.activeGrab && this.activeGrab.element.id === elem.id) {
      this.releaseGrab();
    }
    this.syncGroup.remove(elem.binding);
    elem.binding.dispose();
    this.world.removeBody(elem.body);
    this.dynamicsGroup.remove(elem.mesh);
    elem.mesh.geometry.dispose();
    if (Array.isArray(elem.mesh.material)) {
      elem.mesh.material.forEach((m) => m.dispose());
    } else {
      elem.mesh.material.dispose();
    }
    this.elements.splice(index, 1);
  }

  /**
   * Steps the NeDO WebGPU simulation, updates breeze/aerodynamic flutter forces,
   * syncs Three.js vertex/normal GPUBuffers in 1 command buffer, and refreshes
   * Contact-AO anchors asynchronously (zero CPU stalls).
   */
  public stepFrame(frameDt: number): void {
    if (this.paused) return;

    const dt = Math.min(0.033, Math.max(0.001, frameDt));
    this.windPhase += dt;

    this.applyAerodynamicAndBreezeForces();

    const substeps = this.syncGroup.advanceAndSync(dt);
    if (substeps > 0 && this.world.backend === 'webgpu') {
      this.telemetryFrameCounter++;
      if (this.telemetryFrameCounter % 3 === 0 && !this.telemetryInFlight && this.elements.length > 0) {
        this.pollTelemetryForContactAo();
      }
    }
  }

  private applyAerodynamicAndBreezeForces(): void {
    const w = this.windStrength;
    const t = this.windPhase;

    for (const elem of this.elements) {
      const n = elem.body.vertexCount;
      const buf = elem.forceBuffer;

      if (w <= 0.005 && elem.kind !== 'paper') {
        buf.fill(0);
        elem.body.setExternalForces(buf);
        continue;
      }

      // Smooth multi-harmonic studio breeze blowing mostly along +Z / +X across the gallery
      const gust =
        0.55 +
        0.3 * Math.sin(t * 1.45 + elem.flutterPhase) +
        0.15 * Math.sin(t * 3.1 + elem.flutterPhase * 1.7);

      // Physically mass-scaled studio breeze (m/s^2 acceleration * massKg = Newtons!)
      // Prevents ultra-lightweight 8g paper sheets from blasting off-stage while letting heavy curtains billow!
      const accelScale = elem.kind === 'curtain' ? 3.2 : elem.kind === 'paper' ? 1.15 : 1.4;
      const totalWindForce = w * elem.windSensitivity * gust * elem.massKg * accelScale;
      const perVertScale = totalWindForce / Math.max(1, n);

      const isPaper = elem.kind === 'paper';
      const flutterAmp = isPaper ? (elem.massKg * 1.65 * (0.45 + 0.55 * w)) / Math.max(1, n) : 0;

      for (let i = 0; i < n; i++) {
        const i3 = i * 3;
        const ripple = Math.sin(t * 2.6 + i * 0.23 + elem.flutterPhase);
        const fx = perVertScale * (0.45 + 0.25 * ripple);
        let fy = perVertScale * 0.14 * Math.cos(t * 2.1 + i * 0.19);
        const fz = perVertScale * (0.85 + 0.3 * Math.cos(t * 1.9 + i * 0.17));

        if (isPaper) {
          // Subtle aerodynamic lift + vortex flutter on airborne/falling paper sheets
          const speed = elem.telemetry?.maxSpeed ?? 0.5;
          const airborne = Math.min(1, speed * 1.4);
          fy += flutterAmp * airborne * (1.2 + 0.7 * Math.sin(t * 5.2 + i * 0.4 + elem.flutterPhase));
        }

        buf[i3] = fx;
        buf[i3 + 1] = fy;
        buf[i3 + 2] = fz;
      }

      elem.body.setExternalForces(buf);
    }

    if (w > 0.06 && this.elements.length > 0) {
      // Keep breeze-driven curtains gently awake
      for (const elem of this.elements) {
        if (elem.kind === 'curtain' && elem.body.isSleeping) {
          elem.body.wake();
        }
      }
    }
  }

  private pollTelemetryForContactAo(): void {
    this.telemetryInFlight = true;
    this.world
      .readTelemetry()
      .then((list) => {
        const byId = new Map<number, BodyTelemetry>();
        for (const item of list) {
          byId.set(item.bodyId, item);
        }

        const anchors: { x: number; y: number; z: number; radius: number }[] = [];
        for (const elem of this.elements) {
          const tel = byId.get(elem.body.id);
          if (!tel) continue;
          elem.telemetry = tel;

          // Build a contact-AO anchor near the underside of the cloth/paper body
          const spanX = Math.max(0.08, tel.aabbMax[0] - tel.aabbMin[0]);
          const spanZ = Math.max(0.08, tel.aabbMax[2] - tel.aabbMin[2]);
          const radius = Math.min(0.95, Math.max(0.22, 0.52 * Math.hypot(spanX, spanZ)));

          // Anchor hugs the lowest third of the body's AABB where it meets pedestals/tables/floor
          const anchorY = tel.aabbMin[1] + 0.18 * (tel.aabbMax[1] - tel.aabbMin[1]);
          anchors.push({
            x: tel.centerOfMass[0],
            y: anchorY,
            z: tel.centerOfMass[2],
            radius,
          });
        }

        this.proxies.updateContactAoAnchors(anchors);
      })
      .catch(() => {
        // Ignore transient readback cancellations on dispose
      })
      .finally(() => {
        this.telemetryInFlight = false;
      });
  }

  /**
   * Attempts to grab a live NeDO cloth/curtain/paper mesh under the pointer ray.
   * Returns `true` if a deformable mesh was grabbed (caller should pause OrbitControls).
   */
  public tryStartGrab(
    raycaster: THREE.Raycaster,
    camera: THREE.Camera,
  ): boolean {
    if (this.elements.length === 0) return false;

    const meshes = this.elements.map((e) => e.mesh);
    const hits = raycaster.intersectObjects(meshes, false);
    if (hits.length === 0) return false;

    const hit = hits[0];
    const elemId = hit.object.userData.elementId as string | undefined;
    const elem = this.elements.find((e) => e.id === elemId);
    if (!elem || !hit.face) return false;

    // Pick closest triangle vertex on the hit face as the patch-grab anchor
    const posAttr = elem.mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const triVerts = [hit.face.a, hit.face.b, hit.face.c];
    let bestVert = triVerts[0];
    let bestDistSq = Infinity;
    const v = new THREE.Vector3();
    for (const idx of triVerts) {
      v.fromBufferAttribute(posAttr, idx);
      const d2 = v.distanceToSquared(hit.point);
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestVert = idx;
      }
    }

    const camDir = new THREE.Vector3();
    camera.getWorldDirection(camDir);
    const dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir.negate(), hit.point);

    elem.body.wake();
    const handle = elem.body.grab(
      bestVert,
      [hit.point.x, hit.point.y, hit.point.z],
      {
        stiffness: elem.kind === 'paper' ? 220 : 340,
        radius: elem.kind === 'paper' ? 0.08 : 0.14,
        maxForce: elem.kind === 'paper' ? 18 : 42,
        damping: 4.5,
      },
    );

    this.activeGrab = { handle, element: elem, dragPlane };
    return true;
  }

  public updateGrab(raycaster: THREE.Raycaster): void {
    if (!this.activeGrab) return;
    const target = new THREE.Vector3();
    if (raycaster.ray.intersectPlane(this.activeGrab.dragPlane, target)) {
      // Keep grab target slightly above floor plane
      target.y = Math.max(0.03, target.y);
      this.activeGrab.handle.setTarget([target.x, target.y, target.z]);
      this.activeGrab.element.body.wake();
    }
  }

  public releaseGrab(): void {
    if (!this.activeGrab) return;
    this.activeGrab.handle.release();
    this.activeGrab = null;
  }

  public isGrabbing(): boolean {
    return this.activeGrab !== null;
  }

  public setWindStrength(strength: number): void {
    this.windStrength = Math.max(0, Math.min(1, strength));
    if (this.windStrength > 0.05) {
      this.world.wakeAll();
    }
  }

  public getWindStrength(): number {
    return this.windStrength;
  }

  public setGravityEnabled(enabled: boolean): void {
    this.gravityEnabled = enabled;
    this.world.setGravity(enabled ? [0, -9.81, 0] : [0, 0, 0]);
    this.world.wakeAll();
  }

  public isGravityEnabled(): boolean {
    return this.gravityEnabled;
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public getElements(): readonly DynamicElement[] {
    return this.elements;
  }

  public getStats(): StageStats {
    const s = this.world.getStats();
    return {
      backend: s.backend,
      precision: s.precision,
      bodyCount: s.bodyCount,
      vertexCount: s.vertexCount,
      triangleCount: s.triangleCount,
      colliderCount: s.colliderCount,
      trimeshCount: this.proxies.getTrimeshCount(),
      manualPaneCount: this.proxies.getManualPanes().length,
      lastEncodeMs: s.lastEncodeMs,
      simTime: s.simTime,
    };
  }

  public dispose(): void {
    this.clearDynamics();
    this.proxies.dispose();
    this.syncGroup.dispose();
    this.world.dispose();
    for (const tex of this.textures) {
      tex.dispose();
    }
    this.textures.length = 0;
  }
}

function computeMeshArea(positions: Float32Array, triangles: Uint32Array | Uint16Array): number {
  let area = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const ia = triangles[i] * 3;
    const ib = triangles[i + 1] * 3;
    const ic = triangles[i + 2] * 3;
    const abx = positions[ib] - positions[ia];
    const aby = positions[ib + 1] - positions[ia + 1];
    const abz = positions[ib + 2] - positions[ia + 2];
    const acx = positions[ic] - positions[ia];
    const acy = positions[ic + 1] - positions[ia + 1];
    const acz = positions[ic + 2] - positions[ia + 2];
    const cx = aby * acz - abz * acy;
    const cy = abz * acx - abx * acz;
    const cz = abx * acy - aby * acx;
    area += 0.5 * Math.hypot(cx, cy, cz);
  }
  return Math.max(0.01, area);
}
