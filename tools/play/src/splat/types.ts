export type Vec3 = readonly [number, number, number];

export interface SplatBounds {
  readonly min: [number, number, number];
  readonly max: [number, number, number];
  readonly center: [number, number, number];
  readonly radius: number;
}

/**
 * Packed Structure-of-Arrays (SoA) representation of a static 3D Gaussian Splat scene
 * in Three.js right-handed Y-up world coordinates (meters).
 */
export interface GaussianSplatScene {
  readonly name: string;
  readonly sourceFormat: 'procedural' | 'ply' | 'splat';
  readonly count: number;
  /** Center positions [x0, y0, z0, ...] in meters (length = count * 3). */
  readonly positions: Float32Array;
  /** Positive linear Gaussian scales [sx0, sy0, sz0, ...] in meters (length = count * 3). */
  readonly scales: Float32Array;
  /** Unit quaternions [qx0, qy0, qz0, qw0, ...] (length = count * 4). */
  readonly rotations: Float32Array;
  /** Linear-ready or sRGB [0..1] RGB colors [r0, g0, b0, ...] (length = count * 3). */
  readonly colors: Float32Array;
  /** Opacities in [0..1] (length = count). */
  readonly opacities: Float32Array;
  readonly bounds: SplatBounds;
}

/**
 * Geometric specification for the default procedural "Atelier Pedestal Room" splat scene.
 * Shared verbatim between the procedural Gaussian splat generator and the default NeDO
 * collision proxies so splats and physics colliders align millimeter-for-millimeter.
 */
export interface AtelierStageLayout {
  readonly floorY: number;
  readonly roomHalfWidth: number;
  readonly roomHalfDepth: number;
  readonly roomHeight: number;
  /** Sculpted fluted pedestal (registered as a GPU Flat-BVH `trimesh` collider). */
  readonly pedestal: {
    readonly center: [number, number, number];
    readonly baseRadius: number;
    readonly waistRadius: number;
    readonly topRadius: number;
    readonly height: number;
  };
  /** Sculptural basalt orb resting on the pedestal (analytic `sphere` collider). */
  readonly orb: {
    readonly center: [number, number, number];
    readonly radius: number;
  };
  /** Oak studio table to the right (analytic `box` collider). */
  readonly table: {
    readonly center: [number, number, number];
    readonly halfExtents: [number, number, number];
  };
  /** Travertine architectural column to the left-front (analytic `cylinder` collider — great for foreground splat occlusion!). */
  readonly pillar: {
    readonly center: [number, number, number];
    readonly radius: number;
    readonly halfHeight: number;
  };
  /** Brushed brass curtain rail (analytic `capsule` collider). */
  readonly curtainRail: {
    readonly a: [number, number, number];
    readonly b: [number, number, number];
    readonly radius: number;
  };
}

export const DEFAULT_ATELIER_LAYOUT: AtelierStageLayout = {
  floorY: 0,
  roomHalfWidth: 3.4,
  roomHalfDepth: 3.0,
  roomHeight: 3.2,
  pedestal: {
    center: [-0.25, 0, 0.0],
    baseRadius: 0.44,
    waistRadius: 0.30,
    topRadius: 0.42,
    height: 0.92,
  },
  orb: {
    center: [-0.25, 0.92 + 0.20, 0.0],
    radius: 0.20,
  },
  table: {
    center: [1.05, 0.38, 0.15],
    halfExtents: [0.58, 0.38, 0.42],
  },
  pillar: {
    center: [-1.35, 1.25, 0.85],
    radius: 0.21,
    halfHeight: 1.25,
  },
  curtainRail: {
    a: [-1.15, 2.15, -0.82],
    b: [0.95, 2.15, -0.82],
    radius: 0.022,
  },
};
