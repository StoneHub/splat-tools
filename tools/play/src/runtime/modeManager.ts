import type { PlayModeController, PlayModeHost, PlayModeId, PlayModeLoader } from './modeTypes';

export interface PlayModeManagerOptions {
  loaders: Record<PlayModeId, PlayModeLoader>;
  createHost: (modeId: PlayModeId, isCancelled: () => boolean) => PlayModeHost;
  onModeChanged?: (modeId: PlayModeId, controller: PlayModeController | null) => void;
  onLoadingState?: (modeId: PlayModeId, loading: boolean) => void;
  onError?: (modeId: PlayModeId, err: unknown) => void;
}

/**
 * Coordinates lazy dynamic loading and deterministic, race-safe teardown of `/play` modes.
 *
 * Guarantees:
 * 1. Previous mode `dispose()` always runs before the next mode mounts its GPU/scene resources.
 * 2. Overlapping rapid `switchTo()` calls cancel stale async loads via a monotonic epoch counter;
 *    any controller resolved for a superseded epoch is immediately disposed and never attached.
 * 3. `dispose()` cleanly tears down the active mode and invalidates any in-flight mode load.
 */
export class PlayModeManager {
  private readonly loaders: Record<PlayModeId, PlayModeLoader>;
  private readonly createHost: (modeId: PlayModeId, isCancelled: () => boolean) => PlayModeHost;
  private readonly onModeChanged?: (modeId: PlayModeId, controller: PlayModeController | null) => void;
  private readonly onLoadingState?: (modeId: PlayModeId, loading: boolean) => void;
  private readonly onError?: (modeId: PlayModeId, err: unknown) => void;

  private activeController: PlayModeController | null = null;
  private activeModeId: PlayModeId | null = null;
  private pendingModeId: PlayModeId | null = null;
  private switchEpoch = 0;
  private disposed = false;

  constructor(options: PlayModeManagerOptions) {
    this.loaders = options.loaders;
    this.createHost = options.createHost;
    this.onModeChanged = options.onModeChanged;
    this.onLoadingState = options.onLoadingState;
    this.onError = options.onError;
  }

  get active(): PlayModeController | null {
    return this.activeController;
  }

  get modeId(): PlayModeId | null {
    return this.activeModeId;
  }

  get isSwitching(): boolean {
    return this.pendingModeId !== null;
  }

  async switchTo(modeId: PlayModeId): Promise<PlayModeController | null> {
    if (this.disposed) return null;
    if (this.activeModeId === modeId && this.activeController && this.pendingModeId === null) {
      return this.activeController;
    }

    const epoch = ++this.switchEpoch;
    this.pendingModeId = modeId;
    this.onLoadingState?.(modeId, true);

    // Tear down active mode BEFORE initializing the next mode's NeDO World & GPU buffers
    this.teardownActive();

    const loader = this.loaders[modeId];
    const isCancelled = () => this.disposed || epoch !== this.switchEpoch;
    const host = this.createHost(modeId, isCancelled);

    try {
      const controller = await loader(host);
      if (this.disposed || epoch !== this.switchEpoch) {
        // Superseded by a newer switch or manager teardown: immediately dispose
        try {
          controller.dispose();
        } catch {
          // Best-effort cleanup of cancelled mode
        }
        return null;
      }

      this.activeController = controller;
      this.activeModeId = modeId;
      this.pendingModeId = null;
      this.onLoadingState?.(modeId, false);
      this.onModeChanged?.(modeId, controller);
      return controller;
    } catch (err) {
      if (!this.disposed && epoch === this.switchEpoch) {
        this.pendingModeId = null;
        this.onLoadingState?.(modeId, false);
        this.onError?.(modeId, err);
      }
      throw err;
    }
  }

  private teardownActive(): void {
    const prev = this.activeController;
    const prevId = this.activeModeId;
    this.activeController = null;
    this.activeModeId = null;
    if (prev) {
      try {
        prev.dispose();
      } finally {
        if (prevId) {
          this.onModeChanged?.(prevId, null);
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.switchEpoch++;
    this.pendingModeId = null;
    this.teardownActive();
  }
}
