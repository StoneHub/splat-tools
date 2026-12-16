import type { Vec3 } from '@splat-tools/contracts';
import type { CameraPose, PickResult, ResidualWhisker, SplatViewerAdapter, ViewerLayer, ViewerPin } from './adapter';

/**
 * Deterministic headless viewer adapter for unit and replay tests.
 * Tracks layers, pins, camera pose, and pick mode with zero DOM/WebGL requirements.
 */
export class InMemorySplatViewer implements SplatViewerAdapter {
  readonly backend = 'in-memory' as const;
  layers: ViewerLayer[] = [];
  pins: ViewerPin[] = [];
  whiskers: ResidualWhisker[] = [];
  upSign: 1 | -1 = 1;
  pickMode = false;
  disposed = false;
  private pose: CameraPose = { p: [0, 3, 6], t: [0, 0, 0], fov: 60 };
  private pickHandlers = new Set<(result: PickResult) => void>();

  setLayers(layers: readonly ViewerLayer[]): void {
    this.assertAlive();
    this.layers = [...layers];
  }

  setPins(pins: readonly ViewerPin[]): void {
    this.assertAlive();
    this.pins = [...pins];
  }

  setWhiskers(whiskers: readonly ResidualWhisker[]): void {
    this.assertAlive();
    this.whiskers = [...whiskers];
  }

  setUpSign(upSign: 1 | -1): void {
    this.assertAlive();
    this.upSign = upSign;
  }

  setPose(pose: CameraPose): void {
    this.assertAlive();
    this.pose = { p: [...pose.p], t: [...pose.t], fov: pose.fov };
  }

  getPose(): CameraPose {
    return { p: [...this.pose.p], t: [...this.pose.t], fov: this.pose.fov };
  }

  frameScene(): void {
    this.assertAlive();
    const first = this.layers[0];
    if (!first) return;
    const c = first.cloud.center;
    const d = Math.max(first.cloud.radius * 2.4, 2);
    this.pose = { p: [c[0], c[1] + d * 0.45, c[2] + d], t: [...c], fov: 60 };
  }

  setPickMode(enabled: boolean): void {
    this.assertAlive();
    this.pickMode = enabled;
  }

  onPick(handler: (result: PickResult) => void): () => void {
    this.pickHandlers.add(handler);
    return () => {
      this.pickHandlers.delete(handler);
    };
  }

  /** Test helper: emit a synthetic pick hit or miss. */
  emitPick(position: Vec3 | null, index = 0): void {
    const result: PickResult = position ? { hit: true, position, index } : { hit: false };
    for (const handler of this.pickHandlers) handler(result);
  }

  resize(): void {
    this.assertAlive();
  }

  dispose(): void {
    this.disposed = true;
    this.pickHandlers.clear();
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error('InMemorySplatViewer has been disposed');
  }
}
