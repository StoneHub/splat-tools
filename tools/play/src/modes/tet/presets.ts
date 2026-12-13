import { SoftBodyPresets } from 'nedo-web-sim';
import type { TetMaterialPresetId, TetMaterialPresetSpec } from './types';

export const TET_MATERIAL_PRESETS: Record<TetMaterialPresetId, TetMaterialPresetSpec> = {
  jelly: {
    id: 'jelly',
    label: 'Jelly',
    accent: '#ff5d8f',
    material: {
      ...SoftBodyPresets.jelly,
      youngModulus: 18_000,
      poissonRatio: 0.44,
      dampingRate: 0.35,
      strainDamping: 0.0015,
      friction: 0.45
    }
  },
  rubber: {
    id: 'rubber',
    label: 'Rubber',
    accent: '#38bdf8',
    material: {
      ...SoftBodyPresets.rubber,
      youngModulus: 95_000,
      poissonRatio: 0.41,
      dampingRate: 0.2,
      strainDamping: 0.001,
      friction: 0.65
    }
  },
  plush: {
    id: 'plush',
    label: 'Plush',
    accent: '#f59e0b',
    material: {
      density: 380,
      youngModulus: 24_000,
      poissonRatio: 0.32,
      friction: 0.85,
      clothFriction: 0.85,
      lameShift: true,
      dampingRate: 0.9,
      strainDamping: 0.006
    }
  },
  foam: {
    id: 'foam',
    label: 'Foam',
    accent: '#a78bfa',
    material: {
      ...SoftBodyPresets.foam,
      density: 240,
      youngModulus: 14_000,
      poissonRatio: 0.22,
      dampingRate: 1.6,
      strainDamping: 0.012,
      friction: 0.85
    }
  }
};

export const TET_MATERIAL_PRESET_ORDER: readonly TetMaterialPresetId[] = [
  'jelly',
  'rubber',
  'plush',
  'foam'
];
