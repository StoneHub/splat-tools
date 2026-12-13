export interface SharedFileTray {
  list(): readonly File[];
  add(file: File): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

/**
 * In-memory File handle tray shared across hub routes so users can drop local
 * `.ply`/`.sog`/`.json` files once and move between `/inspect`, `/merge`, and `/flight`.
 */
export function createFileTray(): SharedFileTray {
  const files: File[] = [];
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(fn => fn());

  return {
    list: () => [...files],
    add(file) {
      const idx = files.findIndex(f => f.name === file.name && f.size === file.size);
      if (idx >= 0) files.splice(idx, 1);
      files.unshift(file);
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
