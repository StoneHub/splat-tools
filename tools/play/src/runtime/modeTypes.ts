import type { PlayRuntime } from './playRuntime';

export type PlayModeId = 'stage' | 'cloth' | 'tet';

export interface PlayModeDescriptor {
  readonly id: PlayModeId;
  readonly label: string;
}

export const PLAY_MODES: readonly PlayModeDescriptor[] = [
  { id: 'stage', label: 'Stage' },
  { id: 'cloth', label: 'Cloth' },
  { id: 'tet', label: 'Squish' }
] as const;

export function normalizePlayModeId(raw: string | null | undefined): PlayModeId | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (key === 'stage') return 'stage';
  if (key === 'cloth') return 'cloth';
  if (key === 'tet' || key === 'squish') return 'tet';
  return null;
}

export interface PlayModeHost {
  readonly runtime: PlayRuntime;
  readonly hudContainer: HTMLElement;
  /** Returns true once this mode mount has been superseded by a newer switch or teardown. */
  isCancelled(): boolean;
  setStatus(text: string): void;
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
  refreshTrayButton(): void;
}

/**
 * Narrow lifecycle contract implemented by every lazy-loaded `/play` physics mode
 * (`stage`, `cloth`, `tet`). All modes share one `PlayRuntime` (`WebGPURenderer`,
 * `GPUDevice`, `OrbitControls`, CSP-safe `.nedw` weights, and Safari atomic-CAS shim).
 */
export interface PlayModeController {
  readonly modeId: PlayModeId;
  readonly label: string;
  /** Advance mode physics and encode GPU compute passes before `renderer.render()`. */
  stepFrame(dt: number, viewportWidth: number, viewportHeight: number): void;
  /** Import a local `.ply` or `.splat` file into the active mode. */
  loadSplatFile(file: File): Promise<void>;
  /** Status bar metadata segments (joined with ` · ` alongside live FPS). */
  getStatusParts(): string[];
  /** Mode-specific state snapshot merged into `window.splatTools.play.getState()`. */
  getState(): Record<string, unknown>;
  /** Slug used when naming exported artifacts such as WebM recordings. */
  getSceneSlug(): string;
  /** Toggle simulation pause state. */
  setPaused(paused: boolean): boolean;
  /** Read non-blocking GPU-reduced NeDO telemetry and solver diagnostics. */
  readTelemetry(): Promise<{ bodies: unknown[]; diagnostics: unknown | null }>;
  /** Dispatch a mode-specific command from `window.splatTools.play`. */
  runCommand?(name: string, args?: Record<string, unknown>): unknown | Promise<unknown>;
  /** Optional viewport resize callback. */
  onResize?(width: number, height: number): void;
  /** Optional notification when the shared File Tray changes. */
  onTrayUpdated?(): void;
  /** Deterministic teardown: detach scene nodes, listeners, GPU buffers, and NeDO world. */
  dispose(): void;
}

export type PlayModeLoader = (host: PlayModeHost) => Promise<PlayModeController>;

export function createCancelledController(modeId: PlayModeId, label: string): PlayModeController {
  return {
    modeId,
    label,
    stepFrame() {},
    async loadSplatFile() {},
    getStatusParts: () => [label],
    getState: () => ({ cancelled: true }),
    getSceneSlug: () => modeId,
    setPaused: () => false,
    async readTelemetry() {
      return { bodies: [], diagnostics: null };
    },
    dispose() {}
  };
}
