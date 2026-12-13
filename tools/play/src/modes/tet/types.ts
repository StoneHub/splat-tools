import type { SoftBodyMaterial } from 'nedo-web-sim';

export interface TetSplatBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly center: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

export interface TetSplatCloud {
  readonly name: string;
  readonly count: number;
  readonly positions: Float32Array;
  readonly scales: Float32Array;
  readonly rotations: Float32Array;
  readonly colors: Float32Array;
  readonly opacities: Float32Array;
  readonly bounds: TetSplatBounds;
}

export interface TetCageData {
  readonly positions: Float32Array;
  readonly tetrahedra: Uint32Array;
  readonly vertexCount: number;
  readonly tetCount: number;
  readonly dmInv: Float32Array;
  readonly restVolumes: Float32Array;
}

export interface SplatTetBinding {
  readonly splatCount: number;
  readonly tetIndices: Uint32Array;
  readonly baryWeights: Float32Array;
  readonly outsideCount: number;
  readonly maxOutsideDistance: number;
}

export type TetMaterialPresetId = 'jelly' | 'rubber' | 'plush' | 'foam';

export interface TetMaterialPresetSpec {
  readonly id: TetMaterialPresetId;
  readonly label: string;
  readonly accent: string;
  readonly material: SoftBodyMaterial;
}

export type TetProceduralSplatId = 'gummy-bear' | 'jelly-torus' | 'marbled-orb' | 'layered-cube';
