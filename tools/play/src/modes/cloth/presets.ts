import { ClothPresets, createClothGrid, type ClothMaterial } from 'nedo-web-sim';
import type {
  ClothMaterialId,
  ClothMeshData,
  ClothScenePresetId,
  ClothStageObstacle,
  ClothVec3
} from './types';

export interface ClothScenePresetConfig {
  readonly id: ClothScenePresetId;
  readonly label: string;
  readonly defaultMaterial: ClothMaterialId;
  readonly defaultWindSpeed: number;
  readonly defaultWindAngleDeg: number;
  readonly defaultObstacle: ClothStageObstacle;
  readonly cameraPos: ClothVec3;
  readonly cameraTarget: ClothVec3;
  readonly targetSplats: number;
  buildMesh(): ClothMeshData;
}

export function getClothMaterial(id: ClothMaterialId): ClothMaterial {
  const base = ClothPresets[id];
  return {
    ...base,
    strainDamping: id === 'silk' ? 0.0008 : id === 'cotton' ? 0.0014 : 0.0022
  };
}

export const CLOTH_SCENE_PRESETS: Record<ClothScenePresetId, ClothScenePresetConfig> = {
  flag: {
    id: 'flag',
    label: 'Woven Flag',
    defaultMaterial: 'cotton',
    defaultWindSpeed: 6.0,
    defaultWindAngleDeg: 14,
    defaultObstacle: { enabled: false, center: [0.05, 1.15, 0.18], radius: 0.21 },
    cameraPos: [0.46, 1.44, 2.75],
    cameraTarget: [0.18, 1.24, 0.0],
    targetSplats: 36000,
    buildMesh(): ClothMeshData {
      const segmentsX = 32;
      const segmentsY = 20;
      const grid = createClothGrid({
        width: 1.5,
        height: 0.96,
        segmentsX,
        segmentsY,
        center: [-0.03, 1.38, 0],
        orientation: 'xy'
      });
      const cols = segmentsX + 1;
      const pinnedVertices: number[] = [];
      for (let r = 0; r <= segmentsY; r++) {
        pinnedVertices.push(r * cols);
      }
      return {
        positions: grid.positions,
        triangles: grid.triangles,
        uvs: grid.uvs,
        vertexCount: grid.vertexCount,
        triangleCount: grid.triangleCount,
        pinnedVertices
      };
    }
  },

  curtain: {
    id: 'curtain',
    label: 'Silk Curtain',
    defaultMaterial: 'silk',
    defaultWindSpeed: 1.8,
    defaultWindAngleDeg: 82,
    defaultObstacle: { enabled: false, center: [0.0, 0.92, -0.18], radius: 0.22 },
    cameraPos: [0.42, 1.18, 2.85],
    cameraTarget: [0.22, 0.96, 0.0],
    targetSplats: 40000,
    buildMesh(): ClothMeshData {
      const segmentsX = 30;
      const segmentsY = 24;
      const grid = createClothGrid({
        width: 1.62,
        height: 1.36,
        segmentsX,
        segmentsY,
        center: [0, 0.98, 0],
        orientation: 'xy'
      });
      const pinnedVertices: number[] = [];
      for (let c = 0; c <= segmentsX; c++) {
        if (c === 0 || c === segmentsX || c % 5 === 0) {
          pinnedVertices.push(c);
        }
      }
      return {
        positions: grid.positions,
        triangles: grid.triangles,
        uvs: grid.uvs,
        vertexCount: grid.vertexCount,
        triangleCount: grid.triangleCount,
        pinnedVertices
      };
    }
  },

  drape: {
    id: 'drape',
    label: 'Orb Drape',
    defaultMaterial: 'cotton',
    defaultWindSpeed: 0.0,
    defaultWindAngleDeg: 20,
    defaultObstacle: { enabled: true, center: [0.0, 0.68, 0.0], radius: 0.24 },
    cameraPos: [1.45, 1.38, 1.85],
    cameraTarget: [0.22, 0.58, 0.0],
    targetSplats: 36000,
    buildMesh(): ClothMeshData {
      const segmentsX = 28;
      const segmentsY = 28;
      const grid = createClothGrid({
        width: 1.16,
        height: 1.16,
        segmentsX,
        segmentsY,
        center: [0, 1.06, 0],
        orientation: 'xz'
      });
      return {
        positions: grid.positions,
        triangles: grid.triangles,
        uvs: grid.uvs,
        vertexCount: grid.vertexCount,
        triangleCount: grid.triangleCount,
        pinnedVertices: []
      };
    }
  }
};
