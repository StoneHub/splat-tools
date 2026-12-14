import * as THREE from 'three';
import { MeshBasicNodeMaterial, ShadowNodeMaterial } from 'three/webgpu';
import {
  Fn,
  clamp,
  float,
  length,
  max,
  positionWorld,
  smoothstep,
  uniform,
  vec3,
} from 'three/tsl';
import type { Collider, ColliderDescriptor, World } from 'nedo-web-sim';
import {
  decodeTrimeshBuffers,
  encodeTrimeshBuffers,
  resolveColliderQuaternion,
  validateColliderDocument,
  type ColliderDocumentV1,
  type ColliderEntryV1,
  type Quat4
} from '@splat-tools/contracts';
import { extractSplatCollisionHull } from '@splat-tools/io';
import type { AtelierStageLayout, GaussianSplatScene } from '../splat/types';
import { DEFAULT_ATELIER_LAYOUT } from '../splat/types';
import { computePedestalRadius } from '../splat/proceduralStage';
import { isManualPaneEntry } from './manualPanes';

export type ProxyKind = 'plane' | 'box' | 'cylinder' | 'sphere' | 'capsule' | 'trimesh';

export type ProxyDebugMode = 'hidden' | 'wireframe' | 'solid';

export interface ProxyPlacement {
  id: string;
  label: string;
  kind: ProxyKind;
  position: [number, number, number];
  /** Euler Y rotation in radians (for box / cylinder / trimesh / capsule). Ignored if `rotation` is provided. */
  rotationY: number;
  /** Optional full 3D unit quaternion [qx, qy, qz, qw] (used by oriented manual glass panes). */
  rotation?: Quat4;
  /**
   * Shape dimensions (meters):
   * - plane: [width, 0, depth] (visual shadow-catcher extents; physics plane is infinite)
   * - box: [halfX, halfY, halfZ]
   * - cylinder: [radius, halfHeight, 0]
   * - sphere: [radius, 0, 0]
   * - capsule: [radius, halfLength, 0] (horizontal along local X axis)
   * - trimesh: [scaleX, scaleY, scaleZ] (fluted pedestal mesh scaled in local space)
   */
  dimensions: [number, number, number];
  friction: number;
  /** Whether this proxy is locked against user deletion (e.g. ground plane). */
  locked?: boolean;
  /** Whether this proxy participates in the shadow-catcher & contact-AO overlay. */
  receivesShadow?: boolean;
  /** Whether this proxy writes to the proxy depth occluder mask (prevents floor shadows bleeding onto foreground props). */
  occludesFloorShadow?: boolean;
  /** Optional semantic tags persisted in `colliders.json` (e.g. `['manual-pane', 'glass']`). */
  tags?: string[];
  /** Optional custom watertight outward-CCW trimesh data (e.g., extracted directly from a Gaussian Splat scan!). */
  customTrimesh?: {
    positions: Float32Array;
    indices: Uint32Array;
  };
}

export interface ManagedProxy {
  readonly placement: ProxyPlacement;
  collider: Collider;
  extraColliders?: Collider[];
  readonly root: THREE.Group;
  readonly depthMaskMesh: THREE.Mesh | null;
  readonly shadowMesh: THREE.Mesh;
  readonly contactAoMesh: THREE.Mesh;
  readonly debugMesh: THREE.Mesh;
  readonly debugWire: THREE.LineSegments;
  /** Stored trimesh local rest geometry data (when kind === 'trimesh'). */
  readonly trimeshData?: {
    positions: Float32Array;
    indices: Uint32Array;
  };
}

/**
 * Contact-AO anchor slot passed as uniform to the TSL contact-AO overlay on every proxy surface.
 * Encodes (x, y, z, radius) of an active NeDO cloth/paper contact region.
 */
export const MAX_CONTACT_AO_ANCHORS = 8;

/**
 * Builds a closed, watertight, outward-CCW sculpted fluted pedestal mesh
 * matching `computePedestalRadius(yNorm, layout)` so the NeDO GPU Flat-BVH `trimesh`
 * collider matches the Gaussian Splat pedestal millimeter-for-millimeter.
 */
export function buildSculptedPedestalTrimesh(
  layout: AtelierStageLayout = DEFAULT_ATELIER_LAYOUT,
  radialSegments = 28,
  heightSegments = 14,
): { positions: Float32Array; indices: Uint32Array; geometry: THREE.BufferGeometry } {
  const { height } = layout.pedestal;
  const ringVerts = radialSegments;
  const rings = heightSegments + 1;

  // Bottom center + (rings * ringVerts) + top center
  const bottomCenterIdx = 0;
  const firstRingIdx = 1;
  const topCenterIdx = 1 + rings * ringVerts;
  const totalVerts = topCenterIdx + 1;

  const positions = new Float32Array(totalVerts * 3);

  // Bottom center at y = 0
  positions[0] = 0;
  positions[1] = 0;
  positions[2] = 0;

  // Rings from y = 0 to y = height
  for (let r = 0; r < rings; r++) {
    const yNorm = r / heightSegments;
    const y = yNorm * height;
    const radius = computePedestalRadius(yNorm, layout);

    for (let s = 0; s < ringVerts; s++) {
      const theta = (s / ringVerts) * Math.PI * 2;
      // Subtle 14-flute modulation in the shaft region (matches visual splats)
      const fluteMask = Math.sin(Math.PI * clampJs((yNorm - 0.14) / 0.72, 0, 1));
      const flute = 1.0 - 0.022 * fluteMask * (0.5 - 0.5 * Math.cos(theta * 14));
      const rad = radius * flute;

      const vIdx = firstRingIdx + r * ringVerts + s;
      positions[vIdx * 3] = Math.cos(theta) * rad;
      positions[vIdx * 3 + 1] = y;
      positions[vIdx * 3 + 2] = Math.sin(theta) * rad;
    }
  }

  // Top center at y = height
  positions[topCenterIdx * 3] = 0;
  positions[topCenterIdx * 3 + 1] = height;
  positions[topCenterIdx * 3 + 2] = 0;

  const triList: number[] = [];

  // Bottom cap (outward normal = -Y -> clockwise when viewed from +Y)
  for (let s = 0; s < ringVerts; s++) {
    const next = (s + 1) % ringVerts;
    triList.push(bottomCenterIdx, firstRingIdx + s, firstRingIdx + next);
  }

  // Side quads (outward normal = radial +R -> CCW when viewed from outside)
  // Note: theta increases from +X toward +Z (clockwise from +Y), so outward normal is (next - cur) x (up - cur).
  for (let r = 0; r < heightSegments; r++) {
    const row0 = firstRingIdx + r * ringVerts;
    const row1 = firstRingIdx + (r + 1) * ringVerts;
    for (let s = 0; s < ringVerts; s++) {
      const next = (s + 1) % ringVerts;
      const a = row0 + s;
      const b = row0 + next;
      const c = row1 + next;
      const d = row1 + s;
      // Verify outward normal: (d - a) = +Y, (b - a) = (-sin, 0, +cos) -> (b-a) x (d-a) = (+cos, 0, +sin) = +R!
      // Wait: (+Z) x (+Y) = (-X), whereas (+Y) x (+Z) = (+X)!
      // At theta = 0: a=(R,0,0), b=(R,0,+dZ), d=(R,+dY,0).
      // (d - a) = (0, dY, 0), (b - a) = (0, 0, dZ).
      // (d - a) x (b - a) = (+dY*dZ, 0, 0) = +X = OUTWARD!
      // Therefore CCW outward triangle is (a, d, b) and (b, d, c)!
      triList.push(a, d, b);
      triList.push(b, d, c);
    }
  }

  // Top cap (outward normal = +Y): at theta=0, a=(R,H,0), b=(R,H,+dZ), center=(0,H,0)
  // (a - center) = (+R,0,0), (b - center) = (+R,0,+dZ)
  // (b - center) x (a - center) = (0, +R*dZ, 0) = +Y = OUTWARD!
  // Therefore CCW outward triangle is (topCenter, b, a)!
  const topRingStart = firstRingIdx + heightSegments * ringVerts;
  for (let s = 0; s < ringVerts; s++) {
    const next = (s + 1) % ringVerts;
    triList.push(topCenterIdx, topRingStart + next, topRingStart + s);
  }

  const indices = new Uint32Array(triList);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions.slice(), 3));
  geometry.setIndex(new THREE.BufferAttribute(indices.slice(), 1));
  geometry.computeVertexNormals();

  return { positions, indices, geometry };
}

/**
 * Manages the unified Track 3 collision + depth-compositing + shadow-catcher proxy layer:
 *
 * Render-order stack inside `WebGPURenderer`:
 * - `10`: Dynamic NeDO cloth, curtains, and paper (`depthWrite: true`, casts directional shadows)
 * - `20`: Static 3D Gaussian Splat scene (`depthTest: true, depthWrite: false`, back-to-front sorted)
 * - `22`: Proxy Depth Occluder Mask (`colorWrite: false, depthWrite: true`, pushed slightly back via polygonOffset)
 *         — prevents floor shadow-catcher from bleeding onto foreground proxy props like the marble pillar/pedestal!
 * - `25`: Shadow-Catcher (`ShadowNodeMaterial`, `depthTest: true, depthWrite: false`)
 *         — composites crisp directional shadows cast by cloth/paper onto the splat surfaces beneath them!
 * - `26`: Contact-AO Overlay (`MeshBasicNodeMaterial` TSL proximity AO, `depthTest: true, depthWrite: false`)
 *         — adds velvety ambient occlusion where live cloth/paper rests on the splat floor, pedestal, or table!
 * - `32`: Optional interactive proxy wireframe/solid debug overlay for aligning proxies to dropped `.ply`/`.splat` scans.
 */
export class ProxyColliderSystem {
  public readonly group = new THREE.Group();
  private readonly world: World;
  private readonly proxies = new Map<string, ManagedProxy>();
  private nextId = 1;
  private debugMode: ProxyDebugMode = 'hidden';
  private selectedId: string | null = null;
  private readonly undoStack: ProxyPlacement[][] = [];
  private readonly maxUndoDepth = 32;

  // Shared materials for depth compositing & shadow-catching
  private readonly depthMaskMaterial: THREE.MeshBasicMaterial;
  private readonly shadowCatcherMaterial: ShadowNodeMaterial;
  private readonly contactAoMaterial: MeshBasicNodeMaterial;
  private readonly debugSolidMaterial: THREE.MeshBasicMaterial;
  private readonly debugWireMaterial: THREE.LineBasicMaterial;
  private readonly debugWireSelectedMaterial: THREE.LineBasicMaterial;
  private readonly glassSolidMaterial: THREE.MeshBasicMaterial;
  private readonly glassWireMaterial: THREE.LineBasicMaterial;

  // Contact-AO uniforms (up to 8 dynamic contact blobs: xyz = center, radius = float)
  private readonly uAoCenters = Array.from({ length: MAX_CONTACT_AO_ANCHORS }, () =>
    uniform(new THREE.Vector3(0, -100, 0)),
  );
  private readonly uAoRadii = Array.from({ length: MAX_CONTACT_AO_ANCHORS }, () =>
    uniform(0.0),
  );
  private readonly uAoStrength = uniform(0.36);

  private shadowStrength = 0.42;
  private readonly shadowsEnabled: boolean;
  private readonly contactAoEnabled: boolean;

  constructor(
    world: World,
    options?: {
      shadowsEnabled?: boolean;
      contactAoEnabled?: boolean;
    },
  ) {
    this.world = world;
    this.shadowsEnabled = options?.shadowsEnabled ?? true;
    this.contactAoEnabled = options?.contactAoEnabled ?? true;
    this.group.name = 'ProxyColliderSystem';

    // 1. Depth Mask material (renderOrder = 22): MUST set `transparent: true` so Three.js
    //    schedules it in the transparent queue strictly AFTER the Gaussian Splats (renderOrder = 20)
    //    and BEFORE the Shadow-Catcher / Contact-AO overlays (renderOrder = 25/26).
    this.depthMaskMaterial = new THREE.MeshBasicMaterial({
      transparent: true,
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: 2.0,
      polygonOffsetUnits: 2.0,
    });

    // 2. Shadow-Catcher material (renderOrder = 25)
    this.shadowCatcherMaterial = new ShadowNodeMaterial({
      color: new THREE.Color(0x0c0e14),
      opacity: this.shadowStrength,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1.0,
      polygonOffsetUnits: -1.0,
    });

    // 3. Contact-AO TSL overlay material (renderOrder = 26)
    this.contactAoMaterial = this.createContactAoMaterial();

    // 4. Debug overlay materials
    this.debugSolidMaterial = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.14,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.debugWireMaterial = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.65,
      depthTest: true,
      depthWrite: false,
    });
    this.debugWireSelectedMaterial = new THREE.LineBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.98,
      depthTest: false,
      depthWrite: false,
    });
    this.glassSolidMaterial = new THREE.MeshBasicMaterial({
      color: 0x22d3ee,
      transparent: true,
      opacity: 0.24,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.glassWireMaterial = new THREE.LineBasicMaterial({
      color: 0x67e8f9,
      transparent: true,
      opacity: 0.92,
      depthTest: true,
      depthWrite: false,
    });
  }

  private createContactAoMaterial(): MeshBasicNodeMaterial {
    const mat = new MeshBasicNodeMaterial();
    mat.transparent = true;
    mat.depthTest = true;
    mat.depthWrite = false;
    mat.blending = THREE.NormalBlending;
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -1.5;
    mat.polygonOffsetUnits = -1.5;

    const uCenters = this.uAoCenters;
    const uRadii = this.uAoRadii;
    const uStrength = this.uAoStrength;

    mat.colorNode = vec3(0.04, 0.045, 0.065);
    mat.opacityNode = Fn(() => {
      const occ = float(0.0).toVar();
      for (let i = 0; i < MAX_CONTACT_AO_ANCHORS; i++) {
        const radius = uRadii[i];
        const diff = positionWorld.sub(uCenters[i]);
        // Weight vertical distance slightly tighter so shadows hug contact surfaces closely
        const scaled = vec3(diff.x, diff.y.mul(1.75), diff.z);
        const dist = length(scaled);
        const falloff = float(1.0).sub(smoothstep(radius.mul(0.18), max(float(0.001), radius), dist));
        const active = smoothstep(float(0.001), float(0.02), radius);
        occ.assign(max(occ, falloff.mul(active)));
      }
      return clamp(occ.mul(uStrength), 0.0, 0.62);
    })();

    return mat;
  }

  /**
   * Loads the default Atelier Pedestal Room proxy set matching `DEFAULT_ATELIER_LAYOUT`:
   * - Analytic `plane` floor
   * - GPU Flat-BVH `trimesh` sculpted fluted pedestal
   * - Analytic `sphere` basalt orb
   * - Analytic `box` oak studio table
   * - Analytic `cylinder` foreground travertine pillar
   * - Analytic `capsule` brass curtain rail
   */
  public loadAtelierDefaultProxies(layout: AtelierStageLayout = DEFAULT_ATELIER_LAYOUT): void {
    this.clearAll();

    // 1. Floor plane (locked)
    this.addProxy({
      id: 'floor',
      label: 'Gallery Floor (Plane)',
      kind: 'plane',
      position: [0, layout.floorY, 0],
      rotationY: 0,
      dimensions: [layout.roomHalfWidth * 2, 0, layout.roomHalfDepth * 2],
      friction: 0.72,
      locked: true,
      receivesShadow: true,
      occludesFloorShadow: false,
    });

    // 2. Sculpted fluted pedestal (GPU Flat-BVH trimesh!)
    this.addProxy({
      id: 'pedestal',
      label: 'Fluted Pedestal (Trimesh BVH)',
      kind: 'trimesh',
      position: [...layout.pedestal.center],
      rotationY: 0,
      dimensions: [1, 1, 1],
      friction: 0.58,
      receivesShadow: true,
      occludesFloorShadow: true,
    });

    // 3. Sculptural basalt orb (analytic sphere)
    this.addProxy({
      id: 'orb',
      label: 'Basalt Orb (Sphere)',
      kind: 'sphere',
      position: [...layout.orb.center],
      rotationY: 0,
      dimensions: [layout.orb.radius, 0, 0],
      friction: 0.45,
      receivesShadow: true,
      occludesFloorShadow: true,
    });

    // 4. Oak studio table (analytic box)
    this.addProxy({
      id: 'table',
      label: 'Oak Studio Table (Box)',
      kind: 'box',
      position: [...layout.table.center],
      rotationY: 0,
      dimensions: [...layout.table.halfExtents],
      friction: 0.65,
      receivesShadow: true,
      occludesFloorShadow: true,
    });

    // 5. Foreground travertine column (analytic cylinder)
    this.addProxy({
      id: 'pillar',
      label: 'Travertine Pillar (Cylinder)',
      kind: 'cylinder',
      position: [...layout.pillar.center],
      rotationY: 0,
      dimensions: [layout.pillar.radius, layout.pillar.halfHeight, 0],
      friction: 0.6,
      receivesShadow: true,
      occludesFloorShadow: true,
    });

    // 6. Brushed brass curtain rail (analytic capsule)
    const railMidX = 0.5 * (layout.curtainRail.a[0] + layout.curtainRail.b[0]);
    const railMidY = 0.5 * (layout.curtainRail.a[1] + layout.curtainRail.b[1]);
    const railMidZ = 0.5 * (layout.curtainRail.a[2] + layout.curtainRail.b[2]);
    const railHalfLen = 0.5 * Math.hypot(
      layout.curtainRail.b[0] - layout.curtainRail.a[0],
      layout.curtainRail.b[1] - layout.curtainRail.a[1],
      layout.curtainRail.b[2] - layout.curtainRail.a[2],
    );
    this.addProxy({
      id: 'curtain-rail',
      label: 'Brass Curtain Rail (Capsule)',
      kind: 'capsule',
      position: [railMidX, railMidY, railMidZ],
      rotationY: 0,
      dimensions: [layout.curtainRail.radius, railHalfLen, 0],
      friction: 0.35,
      receivesShadow: false,
      occludesFloorShadow: false,
    });
  }

  /**
   * Proxy set for Monroe's scanned Cirrus SR-22 (`N211CM`) on the Flying Changes Farm strip:
   * - Infinite flat grass/asphalt ground plane at y = 0
   * - Full watertight outward-CCW GPU Flat-BVH `trimesh` hull reconstructed directly from
   *   the SR-22 Gaussian Splat occupancy field via Surface Nets (~35ms, hugs the tapered
   *   dihedral wings, sloped nose cowling, propeller hub, open gullwing doors, fuselage, and tail!).
   */
  public loadSr22Proxies(splatScene: GaussianSplatScene, closingRadiusMeters = 0, reseal = false): void {
    // A reseal replaces only the generated hull, not hand-authored shapes.
    const preservedPanes = reseal ? this.captureSnapshot().filter(p => p.kind !== 'plane' && p.kind !== 'trimesh') : [];
    this.clearAll(!reseal);
    this.addProxy({
      id: 'floor',
      label: 'Grass Strip (Plane)',
      kind: 'plane',
      position: [0, 0, 0],
      rotationY: 0,
      dimensions: [14, 0, 14],
      friction: 0.82,
      locked: true,
      receivesShadow: true,
      occludesFloorShadow: false,
    });

    const hull = extractSplatCollisionHull(splatScene, {
      voxelSize: 0.058,
      minY: 0.08,
      minOpacity: 0.20,
      densityGain: 2.5,
      isoLevel: 0.31,
      blurPasses: 1,
      closingRadiusMeters,
      smoothIterations: 3,
      minComponentVertices: 18,
    });

    if (hull.triangleCount > 0) {
      this.addProxy({
        id: 'sr22-hull',
        label: `SR-22 Hull (${(hull.triangleCount / 1000).toFixed(1)}k tris BVH)`,
        kind: 'trimesh',
        position: [0, 0, 0],
        rotationY: 0,
        dimensions: [1, 1, 1],
        friction: 0.56,
        receivesShadow: true,
        occludesFloorShadow: true,
        customTrimesh: {
          positions: hull.positions,
          indices: hull.indices,
        },
      });
    }

    for (const pane of preservedPanes) {
      this.addProxy(pane);
    }
    if (reseal) this.syncHullInHistory('sr22-hull');
  }

  /**
   * Reconstructs a watertight GPU Flat-BVH `trimesh` collision proxy directly from ANY
   * loaded `.ply` / `.splat` scene and replaces the starter proxies with ground plane + hull.
   */
  public loadAutoFittedSplatProxies(splatScene: GaussianSplatScene, closingRadiusMeters = 0, reseal = false): boolean {
    // A reseal replaces only the generated hull, not hand-authored shapes.
    const preservedPanes = reseal ? this.captureSnapshot().filter(p => p.kind !== 'plane' && p.kind !== 'trimesh') : [];
    this.clearAll(!reseal);
    this.addProxy({
      id: 'floor',
      label: 'Stage Floor (Plane)',
      kind: 'plane',
      position: [0, 0, 0],
      rotationY: 0,
      dimensions: [14, 0, 14],
      friction: 0.78,
      locked: true,
      receivesShadow: true,
      occludesFloorShadow: false,
    });

    const hull = extractSplatCollisionHull(splatScene, {
      voxelSize: 0.065,
      minY: 0.09,
      minOpacity: 0.22,
      densityGain: 2.2,
      isoLevel: 0.34,
      blurPasses: 1,
      closingRadiusMeters,
      smoothIterations: 3,
      minComponentVertices: 20,
    });

    if (hull.triangleCount === 0) {
      if (!reseal) this.loadCustomSceneStarterProxies();
      for (const pane of preservedPanes) this.addProxy(pane);
      if (reseal) this.syncHullInHistory('splat-auto-hull');
      return false;
    }

    this.addProxy({
      id: 'splat-auto-hull',
      label: `Auto Splat Hull (${(hull.triangleCount / 1000).toFixed(1)}k tris BVH)`,
      kind: 'trimesh',
      position: [0, 0, 0],
      rotationY: 0,
      dimensions: [1, 1, 1],
      friction: 0.6,
      receivesShadow: true,
      occludesFloorShadow: true,
      customTrimesh: {
        positions: hull.positions,
        indices: hull.indices,
      },
    });
    for (const pane of preservedPanes) {
      this.addProxy(pane);
    }
    if (reseal) this.syncHullInHistory('splat-auto-hull');
    return true;
  }

  /**
   * Minimal starter proxies when a user drops an arbitrary custom `.ply`/`.splat` scene:
   * keeps the ground plane at y = 0 plus a movable central box plinth they can adjust.
   */
  public loadCustomSceneStarterProxies(): void {
    this.clearAll();
    this.addProxy({
      id: 'floor',
      label: 'Stage Floor (Plane)',
      kind: 'plane',
      position: [0, 0, 0],
      rotationY: 0,
      dimensions: [10, 0, 10],
      friction: 0.72,
      locked: true,
      receivesShadow: true,
      occludesFloorShadow: false,
    });
    this.addProxy({
      id: 'custom-box-1',
      label: 'Proxy Surface (Box)',
      kind: 'box',
      position: [0, 0.35, 0],
      rotationY: 0,
      dimensions: [0.55, 0.35, 0.45],
      friction: 0.62,
      receivesShadow: true,
      occludesFloorShadow: true,
    });
  }

  public addProxy(input: Omit<ProxyPlacement, 'id'> & { id?: string }): ManagedProxy {
    const id = input.id ?? `proxy-${this.nextId++}`;
    const placement: ProxyPlacement = {
      id,
      label: input.label,
      kind: input.kind,
      position: [...input.position] as [number, number, number],
      rotationY: input.rotationY,
      rotation: input.rotation ? ([...input.rotation] as Quat4) : undefined,
      dimensions: [...input.dimensions] as [number, number, number],
      friction: input.friction,
      locked: input.locked ?? false,
      receivesShadow: input.receivesShadow ?? true,
      occludesFloorShadow: input.occludesFloorShadow ?? (input.kind !== 'plane'),
      tags: input.tags ? [...input.tags] : undefined,
      customTrimesh: input.customTrimesh,
    };

    const { geometry, trimeshData } = this.buildProxyGeometry(placement);
    const colliderDesc = this.buildColliderDescriptor(placement, trimeshData);
    const collider = this.world.addCollider(colliderDesc);
    const extraDescriptors = this.buildExtraCpuRefColliders(placement);
    const extraColliders = extraDescriptors.length > 0
      ? extraDescriptors.map((d) => this.world.addCollider(d))
      : undefined;

    const root = new THREE.Group();
    root.name = `Proxy(${placement.id})`;
    root.userData.proxyId = placement.id;
    this.applyRootTransform(root, placement);

    // Layer A: Depth Mask (renderOrder = 22) — only needed when shadows or contact-AO render
    let depthMaskMesh: THREE.Mesh | null = null;
    if (placement.occludesFloorShadow && (this.shadowsEnabled || this.contactAoEnabled)) {
      depthMaskMesh = new THREE.Mesh(geometry, this.depthMaskMaterial);
      depthMaskMesh.renderOrder = 22;
      depthMaskMesh.castShadow = false;
      depthMaskMesh.receiveShadow = false;
      root.add(depthMaskMesh);
    }

    // Layer B: Directional Shadow-Catcher (renderOrder = 25)
    const shadowMesh = new THREE.Mesh(geometry, this.shadowCatcherMaterial);
    shadowMesh.renderOrder = 25;
    shadowMesh.castShadow = false;
    shadowMesh.receiveShadow = this.shadowsEnabled && Boolean(placement.receivesShadow);
    shadowMesh.visible = this.shadowsEnabled && Boolean(placement.receivesShadow);
    root.add(shadowMesh);

    // Layer C: Proximity Contact-AO Overlay (renderOrder = 26)
    const contactAoMesh = new THREE.Mesh(geometry, this.contactAoMaterial);
    contactAoMesh.renderOrder = 26;
    contactAoMesh.castShadow = false;
    contactAoMesh.receiveShadow = false;
    contactAoMesh.visible = this.contactAoEnabled && Boolean(placement.receivesShadow);
    root.add(contactAoMesh);

    // Layer D: Debug Solid + Wireframe Overlay (renderOrder = 32)
    const isManualPane = isManualPaneEntry(placement);
    const debugMesh = new THREE.Mesh(
      geometry,
      isManualPane ? this.glassSolidMaterial : this.debugSolidMaterial,
    );
    debugMesh.renderOrder = 31;
    debugMesh.userData.proxyId = placement.id;
    root.add(debugMesh);

    const edgesGeom = new THREE.EdgesGeometry(geometry, 20);
    const debugWire = new THREE.LineSegments(
      edgesGeom,
      isManualPane ? this.glassWireMaterial : this.debugWireMaterial,
    );
    debugWire.renderOrder = 32;
    root.add(debugWire);

    const managed: ManagedProxy = {
      placement,
      collider,
      extraColliders,
      root,
      depthMaskMesh,
      shadowMesh,
      contactAoMesh,
      debugMesh,
      debugWire,
      trimeshData,
    };

    // Reusing an id replaces that shape; release the old collider and scene nodes first.
    const replaced = this.proxies.get(id);
    if (replaced) this.releaseProxy(replaced);
    this.proxies.set(id, managed);
    this.group.add(root);
    this.syncProxyDebugVisibility(managed);
    return managed;
  }

  /**
   * Updates position / rotationY / dimensions / friction of an existing proxy.
   * For rigid pose changes (`position` / `rotationY`), updates the NeDO collider in-place
   * via `collider.setTransform()` (zero rebuild!). For dimension edits, swaps the collider
   * cleanly and rebuilds the proxy geometry.
   */
  public updateProxy(
    id: string,
    patch: Partial<Pick<ProxyPlacement, 'position' | 'rotationY' | 'dimensions' | 'friction'>>,
  ): void {
    const managed = this.proxies.get(id);
    if (!managed) return;

    const p = managed.placement;
    const dimsChanged =
      patch.dimensions !== undefined &&
      (patch.dimensions[0] !== p.dimensions[0] ||
        patch.dimensions[1] !== p.dimensions[1] ||
        patch.dimensions[2] !== p.dimensions[2]);

    if (patch.position) {
      p.position[0] = patch.position[0];
      p.position[1] = patch.position[1];
      p.position[2] = patch.position[2];
    }
    if (patch.rotationY !== undefined) {
      p.rotationY = patch.rotationY;
    }
    if (patch.dimensions) {
      p.dimensions[0] = Math.max(0.02, patch.dimensions[0]);
      p.dimensions[1] = p.kind === 'plane' ? 0 : Math.max(0.02, patch.dimensions[1]);
      p.dimensions[2] = Math.max(0.02, patch.dimensions[2]);
    }
    if (patch.friction !== undefined) {
      p.friction = Math.max(0, patch.friction);
      managed.collider.setFriction(p.friction);
    }

    this.applyRootTransform(managed.root, p);

    if (dimsChanged || p.kind === 'plane' || p.kind === 'capsule') {
      // Rebuild geometry & collider cleanly
      const oldGeom = managed.shadowMesh.geometry;
      const oldWireGeom = managed.debugWire.geometry;
      const { geometry, trimeshData } = this.buildProxyGeometry(p);

      managed.shadowMesh.geometry = geometry;
      managed.contactAoMesh.geometry = geometry;
      managed.debugMesh.geometry = geometry;
      if (managed.depthMaskMesh) {
        managed.depthMaskMesh.geometry = geometry;
      }
      managed.debugWire.geometry = new THREE.EdgesGeometry(geometry, 20);
      oldGeom.dispose();
      oldWireGeom.dispose();

      this.world.removeCollider(managed.collider);
      if (managed.extraColliders) {
        for (const extra of managed.extraColliders) this.world.removeCollider(extra);
      }
      managed.collider = this.world.addCollider(this.buildColliderDescriptor(p, trimeshData));
      const extraDescs = this.buildExtraCpuRefColliders(p);
      managed.extraColliders = extraDescs.length > 0
        ? extraDescs.map((d) => this.world.addCollider(d))
        : undefined;
      this.world.wakeAll();
    } else {
      // Fast live kinematic transform update (zero collider recreation!)
      const quat = resolveColliderQuaternion({ rotation: p.rotation, rotationY: p.rotationY });
      managed.collider.setTransform(p.position, quat);
      this.world.wakeAll();
    }
  }

  private releaseProxy(managed: ManagedProxy): void {
    this.world.removeCollider(managed.collider);
    if (managed.extraColliders) {
      for (const extra of managed.extraColliders) this.world.removeCollider(extra);
    }
    this.group.remove(managed.root);
    managed.shadowMesh.geometry.dispose();
    managed.debugWire.geometry.dispose();
  }

  /**
   * After a reseal, point every undo snapshot at the regenerated hull so Undo reverts
   * authored edits only and never brings back a hull built for an older seal radius.
   */
  private syncHullInHistory(hullId: string): void {
    const current = this.captureSnapshot().find((p) => p.id === hullId);
    for (const snapshot of this.undoStack) {
      const at = snapshot.findIndex((p) => p.id === hullId && p.kind === 'trimesh');
      if (at < 0) continue;
      if (current) snapshot[at] = { ...current };
      else snapshot.splice(at, 1);
    }
  }

  public removeProxy(id: string): boolean {
    const managed = this.proxies.get(id);
    if (!managed || managed.placement.locked) return false;

    this.releaseProxy(managed);
    this.proxies.delete(id);
    if (this.selectedId === id) {
      this.selectedId = null;
    }
    this.world.wakeAll();
    return true;
  }

  public clearAll(clearHistory = true): void {
    for (const managed of this.proxies.values()) {
      this.releaseProxy(managed);
    }
    this.proxies.clear();
    this.selectedId = null;
    if (clearHistory) {
      this.undoStack.length = 0;
    }
  }

  private captureSnapshot(): ProxyPlacement[] {
    return Array.from(this.proxies.values()).map((m) => ({
      ...m.placement,
      position: [...m.placement.position] as [number, number, number],
      rotation: m.placement.rotation ? ([...m.placement.rotation] as Quat4) : undefined,
      dimensions: [...m.placement.dimensions] as [number, number, number],
      tags: m.placement.tags ? [...m.placement.tags] : undefined,
      // Share immutable typed-array buffers across snapshots so undo stays fast & low-memory
      customTrimesh: m.placement.customTrimesh,
    }));
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push(this.captureSnapshot());
    if (this.undoStack.length > this.maxUndoDepth) {
      this.undoStack.shift();
    }
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public getManualPanes(): ManagedProxy[] {
    return Array.from(this.proxies.values()).filter((m) => isManualPaneEntry(m.placement));
  }

  /**
   * Adds or replaces a reversible manual glass/pane collider from a `ColliderEntryV1`,
   * pushing a snapshot to the undo stack first.
   */
  public addManualPane(entry: ColliderEntryV1, recordUndo = true): ManagedProxy {
    if (recordUndo) this.pushUndoSnapshot();
    if (this.proxies.has(entry.id)) {
      this.removeProxy(entry.id);
    }
    const managed = this.addProxy({
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
      position: [...entry.position] as [number, number, number],
      rotationY: entry.rotationY ?? 0,
      rotation: entry.rotation ? ([...entry.rotation] as Quat4) : undefined,
      dimensions: [...entry.dimensions] as [number, number, number],
      friction: entry.friction ?? 0.35,
      locked: entry.locked ?? false,
      receivesShadow: entry.receivesShadow ?? false,
      occludesFloorShadow: entry.occludesFloorShadow ?? false,
      tags: entry.tags ? [...entry.tags] : ['manual-pane', 'glass'],
    });
    this.world.wakeAll();
    return managed;
  }

  /**
   * Removes a proxy collider by id while recording an undo snapshot.
   */
  public removeProxyWithUndo(id: string): boolean {
    const existing = this.proxies.get(id);
    if (!existing || existing.placement.locked) return false;
    this.pushUndoSnapshot();
    return this.removeProxy(id);
  }

  /**
   * Removes all manual glass pane patches (`tags` includes `'manual-pane'`) while leaving
   * the base hull and ground plane intact. Reversible via `undoLastEdit()`.
   */
  public resetManualPanes(presetOnly = false): number {
    const panes = this.getManualPanes().filter(
      (m) => !m.placement.locked && (!presetOnly || m.placement.id.startsWith('pane-sr22-'))
    );
    if (panes.length === 0) return 0;
    this.pushUndoSnapshot();
    let removed = 0;
    for (const pane of panes) {
      if (this.removeProxy(pane.placement.id)) removed++;
    }
    this.world.wakeAll();
    return removed;
  }

  /**
   * Reverts the last manual collider edit (add pane, remove pane, reset panes, or import JSON).
   */
  public undoLastEdit(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.clearAll(false);
    for (const placement of prev) {
      this.addProxy(placement);
    }
    this.world.wakeAll();
    return true;
  }

  /**
   * Raycasts against active proxy debug geometry (e.g. SR-22 BVH hull) to pick exact 3D
   * window-frame anchor points during interactive 3-click glass pane patching.
   */
  public raycastProxySurface(raycaster: THREE.Raycaster): { point: THREE.Vector3; proxyId: string } | null {
    const targets: THREE.Object3D[] = [];
    for (const managed of this.proxies.values()) {
      // Skip infinite ground plane when looking for elevated frame surfaces first, keep solids
      if (managed.placement.kind !== 'plane') {
        targets.push(managed.debugMesh);
      }
    }
    const hits = raycaster.intersectObjects(targets, false);
    if (hits.length > 0) {
      const hit = hits[0];
      return {
        point: hit.point.clone(),
        proxyId: String(hit.object.userData.proxyId ?? ''),
      };
    }
    return null;
  }

  /**
   * Imports a `colliders.json` v1 document (backward-compatible with legacy v1 entries that omit
   * `rotation` or `tags`), replacing active proxies while keeping the edit reversible via Undo.
   */
  public importColliderDocument(
    doc: unknown,
    recordUndo = true,
  ): { ok: true; colliderCount: number; manualPaneCount: number } | { ok: false; errors: string[] } {
    const check = validateColliderDocument(doc);
    if (!check.ok || !check.value) {
      return { ok: false, errors: check.errors };
    }

    const decodedMeshes = new Map<string, { positions: Float32Array; indices: Uint32Array }>();
    for (const entry of check.value.colliders) {
      if (entry.kind !== 'trimesh') continue;
      const decoded = entry.mesh ? decodeTrimeshBuffers(entry.mesh) : null;
      if (!decoded) {
        return { ok: false, errors: ['Expected embedded triangle buffers for ' + entry.id] };
      }
      decodedMeshes.set(entry.id, decoded);
    }
    if (recordUndo && this.proxies.size > 0) {
      this.pushUndoSnapshot();
    }
    this.clearAll(false);

    for (const entry of check.value.colliders) {
      const customTrimesh = entry.kind === 'trimesh' ? decodedMeshes.get(entry.id) : undefined;

      this.addProxy({
        id: entry.id,
        label: entry.label,
        kind: entry.kind,
        position: [...entry.position] as [number, number, number],
        rotationY: entry.rotationY ?? 0,
        rotation: entry.rotation ? ([...entry.rotation] as Quat4) : undefined,
        dimensions: [...entry.dimensions] as [number, number, number],
        friction: entry.friction ?? 0.6,
        locked: entry.locked ?? false,
        receivesShadow: entry.receivesShadow ?? (entry.kind !== 'capsule' && !isManualPaneEntry(entry)),
        occludesFloorShadow:
          entry.occludesFloorShadow ?? (entry.kind !== 'plane' && !isManualPaneEntry(entry)),
        tags: entry.tags ? [...entry.tags] : undefined,
        customTrimesh,
      });
    }

    this.world.wakeAll();
    return {
      ok: true,
      colliderCount: this.proxies.size,
      manualPaneCount: this.getManualPanes().length,
    };
  }

  public setDebugMode(mode: ProxyDebugMode): void {
    this.debugMode = mode;
    for (const managed of this.proxies.values()) {
      this.syncProxyDebugVisibility(managed);
    }
  }

  public getDebugMode(): ProxyDebugMode {
    return this.debugMode;
  }

  public setSelectedProxy(id: string | null): void {
    this.selectedId = id;
    for (const managed of this.proxies.values()) {
      this.syncProxyDebugVisibility(managed);
    }
  }

  public getSelectedProxy(): ManagedProxy | null {
    return this.selectedId ? (this.proxies.get(this.selectedId) ?? null) : null;
  }

  public getProxies(): ManagedProxy[] {
    return Array.from(this.proxies.values());
  }

  public getProxy(id: string): ManagedProxy | undefined {
    return this.proxies.get(id);
  }

  public getTrimeshCount(): number {
    let n = 0;
    for (const p of this.proxies.values()) {
      if (p.placement.kind === 'trimesh') n++;
    }
    return n;
  }

  /**
   * Adjusts both directional shadow-catcher opacity and proximity contact-AO strength.
   * Pass `0` to turn shadows/AO off completely; default `1.0`.
   */
  public setShadowIntensity(intensity: number): void {
    const v = clampJs(intensity, 0, 2);
    this.shadowStrength = 0.42 * v;
    this.shadowCatcherMaterial.opacity = this.shadowStrength;
    this.uAoStrength.value = 0.36 * v;
  }

  /**
   * Updates the TSL Contact-AO anchor uniforms from active dynamic body bounding spheres/COMs.
   * Each anchor `(x, y, z, radius)` casts a soft proximity occlusion onto nearby proxy surfaces.
   */
  public updateContactAoAnchors(
    anchors: readonly { x: number; y: number; z: number; radius: number }[],
  ): void {
    for (let i = 0; i < MAX_CONTACT_AO_ANCHORS; i++) {
      const a = anchors[i];
      if (a && a.radius > 0.001) {
        this.uAoCenters[i].value.set(a.x, a.y, a.z);
        this.uAoRadii[i].value = a.radius;
      } else {
        this.uAoCenters[i].value.set(0, -100, 0);
        this.uAoRadii[i].value = 0;
      }
    }
  }

  private syncProxyDebugVisibility(managed: ManagedProxy): void {
    const isSel = managed.placement.id === this.selectedId;
    const isPane = isManualPaneEntry(managed.placement);
    managed.debugWire.material = isSel
      ? this.debugWireSelectedMaterial
      : isPane
        ? this.glassWireMaterial
        : this.debugWireMaterial;
    managed.debugMesh.material = isPane ? this.glassSolidMaterial : this.debugSolidMaterial;
    managed.debugWire.visible = this.debugMode !== 'hidden' || isSel;
    managed.debugMesh.visible =
      this.debugMode === 'solid' ||
      (isPane && this.debugMode === 'wireframe') ||
      (isSel && this.debugMode !== 'hidden');
  }

  private applyRootTransform(root: THREE.Group, p: ProxyPlacement): void {
    root.position.set(p.position[0], p.position[1], p.position[2]);
    const q = resolveColliderQuaternion({ rotation: p.rotation, rotationY: p.rotationY });
    root.quaternion.set(q[0], q[1], q[2], q[3]);
  }

  private buildProxyGeometry(p: ProxyPlacement): {
    geometry: THREE.BufferGeometry;
    trimeshData?: { positions: Float32Array; indices: Uint32Array };
  } {
    switch (p.kind) {
      case 'plane': {
        const g = new THREE.PlaneGeometry(p.dimensions[0], p.dimensions[2], 1, 1);
        g.rotateX(-Math.PI / 2);
        return { geometry: g };
      }
      case 'box': {
        return {
          geometry: new THREE.BoxGeometry(
            p.dimensions[0] * 2,
            p.dimensions[1] * 2,
            p.dimensions[2] * 2,
          ),
        };
      }
      case 'cylinder': {
        return {
          geometry: new THREE.CylinderGeometry(p.dimensions[0], p.dimensions[0], p.dimensions[1] * 2, 28),
        };
      }
      case 'sphere': {
        return { geometry: new THREE.SphereGeometry(p.dimensions[0], 24, 18) };
      }
      case 'capsule': {
        // Horizontal capsule along local X axis (rotates default Y-axis CapsuleGeometry by 90 deg around Z)
        const g = new THREE.CapsuleGeometry(p.dimensions[0], p.dimensions[1] * 2, 8, 16);
        g.rotateZ(Math.PI / 2);
        return { geometry: g };
      }
      case 'trimesh': {
        const sx = p.dimensions[0];
        const sy = p.dimensions[1];
        const sz = p.dimensions[2];
        if (p.customTrimesh) {
          const scaledPos = new Float32Array(p.customTrimesh.positions);
          if (sx !== 1 || sy !== 1 || sz !== 1) {
            for (let i = 0; i < scaledPos.length; i += 3) {
              scaledPos[i] *= sx;
              scaledPos[i + 1] *= sy;
              scaledPos[i + 2] *= sz;
            }
          }
          const geom = new THREE.BufferGeometry();
          geom.setAttribute('position', new THREE.BufferAttribute(scaledPos.slice(), 3));
          geom.setIndex(new THREE.BufferAttribute(p.customTrimesh.indices.slice(), 1));
          geom.computeVertexNormals();
          return {
            geometry: geom,
            trimeshData: { positions: scaledPos, indices: p.customTrimesh.indices },
          };
        }

        const built = buildSculptedPedestalTrimesh(DEFAULT_ATELIER_LAYOUT);
        if (sx !== 1 || sy !== 1 || sz !== 1) {
          for (let i = 0; i < built.positions.length; i += 3) {
            built.positions[i] *= sx;
            built.positions[i + 1] *= sy;
            built.positions[i + 2] *= sz;
          }
          built.geometry.scale(sx, sy, sz);
        }
        return {
          geometry: built.geometry,
          trimeshData: { positions: built.positions, indices: built.indices },
        };
      }
    }
  }

  /**
   * Analytic companion colliders for multi-part trimeshes (e.g. SR-22 wings + tailplane)
   * when NeDO runs on the `cpu-ref` backend where GPU Flat-BVH trimesh is unavailable.
   */
  private buildExtraCpuRefColliders(p: ProxyPlacement): ColliderDescriptor[] {
    if (this.world.backend !== 'cpu-ref' || p.kind !== 'trimesh' || p.id !== 'sr22-hull') {
      return [];
    }
    // Measured directly against sr-22.splat:
    // - Right wing (+X): x in [0.25..2.85], z in [0.20..0.88], dihedral +0.072 rad around Z
    // - Left wing (-X):  x in [-2.70..-0.34], z in [0.26..0.94], dihedral -0.062 rad around Z
    // - Tailboom + horizontal stabilizer: centered around x=-0.17, z=-1.30
    const rightWingHalfRoll = 0.072 * 0.5;
    const leftWingHalfRoll = -0.062 * 0.5;
    return [
      {
        type: 'box',
        center: [1.55, 0.44, 0.54],
        halfExtents: [1.30, 0.06, 0.34],
        rotation: [0, 0, Math.sin(rightWingHalfRoll), Math.cos(rightWingHalfRoll)],
        friction: p.friction,
        label: 'SR-22 Right Wing (Analytic)',
      },
      {
        type: 'box',
        center: [-1.52, 0.45, 0.60],
        halfExtents: [1.18, 0.06, 0.34],
        rotation: [0, 0, Math.sin(leftWingHalfRoll), Math.cos(leftWingHalfRoll)],
        friction: p.friction,
        label: 'SR-22 Left Wing (Analytic)',
      },
      {
        type: 'box',
        center: [-0.17, 0.58, -1.30],
        halfExtents: [0.95, 0.14, 0.45],
        rotation: [0, 0, 0, 1],
        friction: p.friction,
        label: 'SR-22 Empennage (Analytic)',
      },
    ];
  }

  private buildColliderDescriptor(
    p: ProxyPlacement,
    trimeshData?: { positions: Float32Array; indices: Uint32Array },
  ): ColliderDescriptor {
    const quat = resolveColliderQuaternion({ rotation: p.rotation, rotationY: p.rotationY });
    switch (p.kind) {
      case 'plane':
        return {
          type: 'plane',
          normal: [0, 1, 0],
          offset: p.position[1],
          friction: p.friction,
          label: p.label,
        };
      case 'box':
        return {
          type: 'box',
          center: [...p.position],
          halfExtents: [p.dimensions[0], p.dimensions[1], p.dimensions[2]],
          rotation: quat,
          friction: p.friction,
          label: p.label,
        };
      case 'cylinder':
        return {
          type: 'cylinder',
          center: [...p.position],
          radius: p.dimensions[0],
          halfHeight: p.dimensions[1],
          rotation: quat,
          friction: p.friction,
          label: p.label,
        };
      case 'sphere':
        return {
          type: 'sphere',
          center: [...p.position],
          radius: p.dimensions[0],
          friction: p.friction,
          label: p.label,
        };
      case 'capsule': {
        const halfLen = p.dimensions[1];
        const axis = new THREE.Vector3(halfLen, 0, 0).applyQuaternion(
          new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]),
        );
        return {
          type: 'capsule',
          a: [p.position[0] - axis.x, p.position[1] - axis.y, p.position[2] - axis.z],
          b: [p.position[0] + axis.x, p.position[1] + axis.y, p.position[2] + axis.z],
          radius: p.dimensions[0],
          friction: p.friction,
          label: p.label,
        };
      }
      case 'trimesh': {
        if (this.world.backend === 'cpu-ref') {
          if (p.id === 'sr22-hull') {
            return {
              type: 'capsule',
              a: [-0.16, 0.68, -0.35],
              b: [-0.16, 0.68, 1.35],
              radius: 0.36,
              friction: p.friction,
              label: p.label,
            };
          }
          const pts = trimeshData?.positions;
          let minX = Infinity;
          let minY = Infinity;
          let minZ = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          let maxZ = -Infinity;
          if (pts && pts.length >= 3) {
            for (let i = 0; i < pts.length; i += 3) {
              const x = pts[i];
              const y = pts[i + 1];
              const z = pts[i + 2];
              if (x < minX) minX = x;
              if (y < minY) minY = y;
              if (z < minZ) minZ = z;
              if (x > maxX) maxX = x;
              if (y > maxY) maxY = y;
              if (z > maxZ) maxZ = z;
            }
          }
          const hasBounds = Number.isFinite(minX) && Number.isFinite(maxX);
          const localCenter = hasBounds
            ? new THREE.Vector3(
                0.5 * (minX + maxX),
                0.5 * (minY + maxY),
                0.5 * (minZ + maxZ),
              )
            : new THREE.Vector3(0, 0.5, 0);
          localCenter.applyQuaternion(new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]));
          const halfExtents: [number, number, number] = hasBounds
            ? [
                Math.max(0.05, 0.5 * (maxX - minX)),
                Math.max(0.05, 0.5 * (maxY - minY)),
                Math.max(0.05, 0.5 * (maxZ - minZ)),
              ]
            : [0.5, 0.5, 0.5];
          return {
            type: 'box',
            center: [
              p.position[0] + localCenter.x,
              p.position[1] + localCenter.y,
              p.position[2] + localCenter.z,
            ],
            halfExtents,
            rotation: quat,
            friction: p.friction,
            label: p.label,
          };
        }
        return {
          type: 'trimesh',
          positions: trimeshData!.positions,
          indices: trimeshData!.indices,
          position: [...p.position],
          rotation: quat,
          friction: p.friction,
          maxQueryDist: 0.14,
          label: p.label,
        };
      }
    }
  }

  public exportColliderDocument(name: string, sceneFile?: string): ColliderDocumentV1 {
    const colliders: ColliderEntryV1[] = [];
    for (const managed of this.proxies.values()) {
      const p = managed.placement;
      const entry: ColliderEntryV1 = {
        id: p.id,
        label: p.label,
        kind: p.kind,
        position: [...p.position] as [number, number, number],
        ...(p.rotation ? { rotation: [...p.rotation] as Quat4 } : { rotationY: p.rotationY }),
        dimensions: [...p.dimensions] as [number, number, number],
        friction: p.friction,
        ...(p.locked ? { locked: true } : {}),
        ...(p.receivesShadow !== undefined ? { receivesShadow: p.receivesShadow } : {}),
        ...(p.occludesFloorShadow !== undefined ? { occludesFloorShadow: p.occludesFloorShadow } : {}),
        ...(p.tags && p.tags.length > 0 ? { tags: [...p.tags] } : {}),
      };
      if (p.kind === 'trimesh' && managed.trimeshData) {
        entry.maxQueryDist = 0.14;
        entry.mesh = encodeTrimeshBuffers(managed.trimeshData.positions, managed.trimeshData.indices);
      }
      colliders.push(entry);
    }
    return {
      version: 1,
      name,
      scene: {
        ...(sceneFile ? { file: sceneFile } : {}),
        upAxis: 'Y',
        units: 'meters',
      },
      colliders,
    };
  }

  public dispose(): void {
    this.clearAll();
    this.depthMaskMaterial.dispose();
    this.shadowCatcherMaterial.dispose();
    this.contactAoMaterial.dispose();
    this.debugSolidMaterial.dispose();
    this.debugWireMaterial.dispose();
    this.debugWireSelectedMaterial.dispose();
    this.glassSolidMaterial.dispose();
    this.glassWireMaterial.dispose();
  }
}

function clampJs(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
