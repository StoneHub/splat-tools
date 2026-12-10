import type { ToolCommandRegistry } from '@splat-tools/contracts';
import { createFileTray } from './fileTray';
import './style.css';

type RouteId = 'home' | 'merge' | 'flight' | 'inspect';

declare global {
  interface Window {
    splatTools?: Record<string, ToolCommandRegistry>;
  }
}

const tray = createFileTray();
let unmountCurrent: (() => void) | null = null;
let mountEpoch = 0;

function resolveRoute(pathname: string): RouteId {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/merge' || clean.startsWith('/merge/')) return 'merge';
  if (clean === '/flight' || clean.startsWith('/flight/')) return 'flight';
  if (clean === '/inspect' || clean.startsWith('/inspect/')) return 'inspect';
  return 'home';
}

function registerToolCommands(toolId: string, registry: ToolCommandRegistry): () => void {
  window.splatTools = window.splatTools ?? {};
  window.splatTools[toolId] = registry;
  return () => {
    if (window.splatTools?.[toolId] === registry) delete window.splatTools[toolId];
  };
}

function renderHome(stage: HTMLElement): () => void {
  stage.innerHTML = `
    <section class="hub-home">
      <div class="hero">
        <h1>Splat Tools</h1>
        <p class="muted">
          Local-first browser utilities for 3D Gaussian splats. Zero uploads, zero analytics —
          each tool lazy-loads only what it needs.
        </p>
      </div>
      <div class="tool-cards">
        <a class="tool-card" href="/merge" data-route="merge">
          <div class="card-head"><strong>/merge</strong><span class="badge">v2 Prototype</span></div>
          <p>Dual-view + XZ minimap landmark alignment, trimmed ICP refine, and chunked SH-rotated PLY export.</p>
        </a>
        <a class="tool-card" href="/flight" data-route="flight">
          <div class="card-head"><strong>/flight</strong><span class="badge">flight.json v1</span></div>
          <p>Camera path studio &amp; <code>.flight.json</code> contract shared with <code>splat-flight</code> CLI and Splats Lab.</p>
        </a>
        <a class="tool-card" href="/inspect" data-route="inspect">
          <div class="card-head"><strong>/inspect</strong><span class="badge">Zero WebGL</span></div>
          <p>Instant streaming header, SH degree, opacity, and bounds audit for local <code>.ply</code> and <code>.sog</code> files.</p>
        </a>
      </div>
      <footer class="hub-footer">
        <a href="https://monroes.space" target="_blank" rel="noreferrer">monroes.space 3D Gallery ↗</a>
        <span>·</span>
        <a href="https://splatsviewer.com" target="_blank" rel="noreferrer">Need 10M+ splats or Metal speed? Get Splats on Mac/iOS ↗</a>
      </footer>
    </section>
  `;
  return () => {};
}

function boot(): void {
  const root = document.getElementById('app')!;
  root.innerHTML = `
    <header class="hub-bar">
      <a class="brand" href="/" data-route="home">tools.monroes.space</a>
      <nav class="hub-nav" aria-label="Splat tools">
        <a href="/merge" data-route="merge">Merge</a>
        <a href="/flight" data-route="flight">Flight</a>
        <a href="/inspect" data-route="inspect">Inspect</a>
      </nav>
      <div class="hub-right">
        <label class="tray-pill" title="Drop local files to share across tools">
          <span data-tray-label>Tray: 0 files</span>
          <input type="file" multiple accept=".ply,.sog,.json" data-tray-input />
        </label>
        <span class="privacy-pill">100% Local · No Analytics</span>
      </div>
    </header>
    <main class="hub-main" data-hub-stage></main>
  `;

  const stage = root.querySelector<HTMLElement>('[data-hub-stage]')!;
  const trayLabel = root.querySelector<HTMLElement>('[data-tray-label]')!;
  const trayInput = root.querySelector<HTMLInputElement>('[data-tray-input]')!;

  const updateTray = () => {
    const count = tray.list().length;
    trayLabel.textContent = count === 1 ? `Tray: ${tray.list()[0].name}` : `Tray: ${count} files`;
  };
  tray.subscribe(updateTray);

  trayInput.addEventListener('change', () => {
    Array.from(trayInput.files ?? []).forEach(f => tray.add(f));
    trayInput.value = '';
  });

  // Drag-and-drop onto shell fills the shared File Tray
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => {
    e.preventDefault();
    Array.from(e.dataTransfer?.files ?? []).forEach(f => tray.add(f));
  });

  const hostContext = {
    getTrayFiles: () => tray.list(),
    addTrayFile: (f: File) => tray.add(f),
    registerToolCommands
  };

  async function mountRoute(route: RouteId): Promise<void> {
    const epoch = ++mountEpoch;
    unmountCurrent?.();
    unmountCurrent = null;

    root.querySelectorAll<HTMLAnchorElement>('.hub-nav a').forEach(a => {
      a.classList.toggle('active', a.dataset.route === route);
    });

    if (route === 'home') {
      unmountCurrent = renderHome(stage);
      return;
    }

    stage.innerHTML = `<div class="loading-shell">Loading /${route}…</div>`;

    if (route === 'merge') {
      const mod = await import('@splat-tools/merge');
      if (epoch !== mountEpoch) return;
      unmountCurrent = mod.mountMergeTool(stage, hostContext);
    } else if (route === 'flight') {
      const mod = await import('@splat-tools/flight');
      if (epoch !== mountEpoch) return;
      unmountCurrent = mod.mountFlightTool(stage);
    } else if (route === 'inspect') {
      const mod = await import('@splat-tools/inspect');
      if (epoch !== mountEpoch) return;
      unmountCurrent = mod.mountInspectTool(stage, hostContext);
    }
  }

  function navigate(path: string): void {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
    void mountRoute(resolveRoute(path));
  }

  root.addEventListener('click', e => {
    const link = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-route]');
    if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(link.getAttribute('href') || '/');
  });

  window.addEventListener('popstate', () => {
    void mountRoute(resolveRoute(window.location.pathname));
  });

  void mountRoute(resolveRoute(window.location.pathname));
}

boot();
