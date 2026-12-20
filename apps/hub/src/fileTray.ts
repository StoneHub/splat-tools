export type TrayListener = (added?: File) => void;

export interface SharedFileTray {
  list(): readonly File[];
  /** Newest first. Re-adding a file (same name and size) moves it to the front. */
  add(file: File): void;
  remove(file: File): void;
  clear(): void;
  /** `added` is set only when a file enters the tray, so the shell can surface the handoff. */
  subscribe(listener: TrayListener): () => void;
}

/**
 * In-memory File handle tray shared across hub routes so users can drop local
 * `.ply`/`.sog`/`.json` files once and move between tools. Nothing is uploaded or persisted.
 */
export function createFileTray(): SharedFileTray {
  const files: File[] = [];
  const listeners = new Set<TrayListener>();
  const notify = (added?: File) => listeners.forEach(fn => fn(added));

  return {
    list: () => [...files],
    add(file) {
      const idx = files.findIndex(f => f.name === file.name && f.size === file.size);
      if (idx >= 0) files.splice(idx, 1);
      files.unshift(file);
      notify(file);
    },
    remove(file) {
      const idx = files.indexOf(file);
      if (idx < 0) return;
      files.splice(idx, 1);
      notify();
    },
    clear() {
      files.length = 0;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}
