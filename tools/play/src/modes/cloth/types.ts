export type ClothVec3 = [number, number, number];

export type ClothScenePresetId = 'flag' | 'curtain' | 'drape';
export type ClothMaterialId = 'silk' | 'cotton' | 'denim' | 'canvas';
export type ClothInteractionTool = 'grab' | 'tear' | 'orbit';

export interface ClothSplatCloud {
  readonly count: number;
  readonly positions: Float32Array;
  readonly scales: Float32Array;
  readonly rotations: Float32Array;
  readonly colors: Float32Array;
  readonly opacities: Float32Array;
  readonly triangleIndices?: Uint32Array;
  readonly barycentrics?: Float32Array;
  readonly normalOffsets?: Float32Array;
  readonly label?: string;
}

export interface ClothMeshData {
  readonly positions: Float32Array;
  readonly triangles: Uint32Array;
  readonly uvs: Float32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly pinnedVertices: number[];
}

export interface ClothSplatBindingBuffers {
  readonly splatCount: number;
  readonly triangleCount: number;
  readonly triRestInv: Float32Array;
  readonly splatRecords: ArrayBuffer;
}

export interface ClothSimulationParams {
  windSpeed: number;
  windAngleDeg: number;
  gustsEnabled: boolean;
  relightStrength: number;
  splatScale: number;
  showWireframe: boolean;
  obstacleEnabled: boolean;
  material: ClothMaterialId;
}

export interface ClothStageObstacle {
  enabled: boolean;
  center: ClothVec3;
  radius: number;
}
