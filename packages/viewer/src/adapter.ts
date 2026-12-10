import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import type { SampledSplatCloud } from '@splat-tools/io';

export interface CameraPose {
  /** Camera position in scene / flight world coordinates. */
  p: Vec3;
  /** Target point the camera looks at. */
  t: Vec3;
  /** Horizontal field of view in degrees. */
  fov: number;
}

export interface ViewerLayer {
  readonly id: string;
  readonly cloud: SampledSplatCloud;
  readonly transform?: Sim3Transform;
  readonly tint?: [number, number, number];
  readonly opacity?: number;
}

export interface ViewerPin {
  readonly id: string;
  readonly position: Vec3;
  readonly color: string;
  readonly selected?: boolean;
  readonly outlier?: boolean;
  readonly disabled?: boolean;
}

export type PickResult =
  | { readonly hit: true; readonly position: Vec3; readonly index: number }
  | { readonly hit: false };

export interface SplatViewerAdapter {
  readonly backend: 'in-memory' | 'canvas-2d' | 'playcanvas';
  setLayers(layers: readonly ViewerLayer[]): void;
  setPins(pins: readonly ViewerPin[]): void;
  setPose(pose: CameraPose): void;
  getPose(): CameraPose;
  frameScene(): void;
  setPickMode(enabled: boolean): void;
  onPick(handler: (result: PickResult) => void): () => void;
  resize(): void;
  dispose(): void;
}
