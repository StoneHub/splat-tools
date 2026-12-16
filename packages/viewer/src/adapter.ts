import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import type { ByteSource, SampledSplatCloud } from '@splat-tools/io';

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
  /** Stable asset identity key used to avoid redundant GPU reloads across view switches. */
  readonly key?: string;
  readonly name?: string;
  readonly cloud: SampledSplatCloud;
  /** Original binary PLY/SOG byte source for full-fidelity GPU splat rendering. */
  readonly byteSource?: ByteSource;
  readonly transform?: Sim3Transform;
  readonly tint?: [number, number, number];
  /** Mix factor 0..1 for diagnostic tint (defaults to 0.72 when tint is set). */
  readonly tintStrength?: number;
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

export interface ResidualWhisker {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly outlier?: boolean;
  readonly selected?: boolean;
}

export type PickResult =
  | { readonly hit: true; readonly position: Vec3; readonly index: number }
  | { readonly hit: false };

export interface SplatViewerAdapter {
  readonly backend: 'in-memory' | 'canvas-2d' | 'playcanvas';
  setLayers(layers: readonly ViewerLayer[]): void;
  setPins(pins: readonly ViewerPin[]): void;
  setWhiskers?(whiskers: readonly ResidualWhisker[]): void;
  setUpSign?(upSign: 1 | -1): void;
  setPose(pose: CameraPose): void;
  getPose(): CameraPose;
  onPoseChange?(handler: (pose: CameraPose) => void): () => void;
  frameScene(): void;
  setPickMode(enabled: boolean): void;
  onPick(handler: (result: PickResult) => void): () => void;
  resize(): void;
  dispose(): void;
}
