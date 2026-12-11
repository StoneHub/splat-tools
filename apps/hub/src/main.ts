import type { ToolCommandRegistry } from '@splat-tools/contracts';
import { createFileTray } from './fileTray';
import './style.css';

type RouteId = 'home' | 'merge' | 'flight' | 'inspect' | 'play';

declare global {
  interface Window {
    splatTools?: Record<string, ToolCommandRegistry>;
  }
}

const PREVIEWS = [
  ['splats-mac', 800, 500, 'Splats for Mac'],
  ['sr22-orbit', 800, 500, 'SR-22'],
  ['bridge-flythrough', 720, 450, 'Belle View Bridge'],
  ['bennetts-bald', 720, 450, "Bennett's Bald"]
] as const;

const SITES = [
  ['monroes.space', '3D Gallery', '<circle cx="12" cy="12" r="8"/><ellipse cx="12" cy="12" rx="8" ry="3.2" transform="rotate(-24 12 12)"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/>'],
  ['monroes.tech', 'Tech', '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10l3 2.5L8 15M13 15h4"/>'],
  ['monroes.info', 'Info', '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>']
] as const;

const TOOLS = [
  [
    'merge',
    'Sim3 + ICP',
    'Landmark alignment, trimmed ICP & SH-rotated PLY export.',
    '<circle cx="84" cy="46" r="24" stroke="#38bdf8" stroke-opacity=".35" stroke-dasharray="3 3"/><circle cx="156" cy="42" r="24" stroke="#e879f9" stroke-opacity=".4" stroke-dasharray="3 3"/><path d="M76 34l72-4M94 48l70-4M80 60l72-4" stroke="#94a3b8" stroke-opacity=".55" stroke-dasharray="2 3"/><g fill="#38bdf8"><circle cx="76" cy="34" r="3"/><circle cx="94" cy="48" r="3"/><circle cx="80" cy="60" r="3"/></g><g fill="#e879f9"><circle cx="148" cy="30" r="3"/><circle cx="164" cy="44" r="3"/><circle cx="152" cy="56" r="3"/></g><path d="M114 44h12M120 38v12" stroke="#e2e8f0" stroke-width="1.3" stroke-linecap="round"/>'
  ],
  [
    'flight',
    'flight.json v1',
    'Camera path studio & .flight.json contract.',
    '<ellipse cx="120" cy="46" rx="76" ry="24" stroke="#38bdf8" stroke-opacity=".28"/><path d="M48 53c18 14 78 20 124 8 15-4 24-11 24-17" stroke="#38bdf8" stroke-width="1.6" stroke-linecap="round"/><circle cx="120" cy="46" r="6" fill="#38bdf8" fill-opacity=".2" stroke="#38bdf8" stroke-width="1.4"/><circle cx="120" cy="46" r="2" fill="#e2e8f0"/><path d="M120 46l48-15" stroke="#94a3b8" stroke-opacity=".55" stroke-dasharray="2 3"/><polygon points="168,31 180,25 180,37" fill="#38bdf8" fill-opacity=".3" stroke="#38bdf8" stroke-width="1.2"/><circle cx="64" cy="59" r="2.5" fill="#e2e8f0"/><circle cx="118" cy="69" r="2.5" fill="#e2e8f0"/><circle cx="168" cy="31" r="2.8" fill="#38bdf8"/>'
  ],
  [
    'inspect',
    'Zero WebGL',
    'Streaming .ply & .sog header, SH & bounds audit.',
    '<g stroke="#38bdf8" stroke-width="1.2" stroke-opacity=".7"><polygon points="84,22 110,34 84,46 58,34"/><path d="M58 34v24l26 12 26-12V34M84 46v24" stroke-opacity=".45"/></g><circle cx="84" cy="46" r="3" fill="#4ade80"/><rect x="132" y="25" width="44" height="5" rx="2.5" fill="#38bdf8" opacity=".85"/><rect x="132" y="36" width="60" height="5" rx="2.5" fill="#38bdf8" opacity=".55"/><rect x="132" y="47" width="32" height="5" rx="2.5" fill="#4ade80" opacity=".8"/><rect x="132" y="58" width="52" height="5" rx="2.5" fill="#38bdf8" opacity=".35"/>'
  ],
  [
    'play',
    'WebGPU NeDO',
    'SR-22 splat stage, silk drape, solid shell & WebM.',
    '<path d="M52 58Q96 18 122 44T188 34" stroke="#38bdf8" stroke-width="1.6" fill="none"/><path d="M56 66Q100 30 126 52T186 46" stroke="#e879f9" stroke-width="1.3" stroke-opacity=".65" fill="none"/><circle cx="120" cy="48" r="14" stroke="#4ade80" stroke-dasharray="3 2" stroke-opacity=".7"/>'
  ]
] as const;

const tray = createFileTray();
let unmountCurrent: (() => void) | null = null;
let mountEpoch = 0;

function resolveRoute(pathname: string): RouteId {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/merge' || clean.startsWith('/merge/')) return 'merge';
  if (clean === '/flight' || clean.startsWith('/flight/')) return 'flight';
  if (clean === '/inspect' || clean.startsWith('/inspect/')) return 'inspect';
  if (clean === '/play' || clean.startsWith('/play/')) return 'play';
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
  const cards = TOOLS.map(
    ([id, badge, spec, svg]) =>
      `<a class="tool-card" href="/${id}" data-route="${id}"><div class="tool-art"><svg viewBox="0 0 240 88" fill="none" aria-hidden="true">${svg}</svg></div><div class="tool-body"><div class="card-head"><strong>/${id}</strong><span class="badge">${badge}</span></div><p class="tool-spec">${spec}</p></div></a>`
  ).join('');

  const previews = PREVIEWS.map(
    ([slug, w, h, label]) =>
      `<a class="preview-tile" href="https://splatsviewer.com" target="_blank" rel="noreferrer"><img src="/previews/${slug}.webp" width="${w}" height="${h}" alt="${label} Gaussian splat" decoding="async"/><span class="preview-bar"><span>${label}</span><span class="ext-arrow" aria-hidden="true">↗</span></span></a>`
  ).join('');

  const sites = SITES.map(
    ([host, tag, icon]) =>
      `<a class="site-card" href="https://${host}" target="_blank" rel="noreferrer"><span class="site-icon" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icon}</svg></span><span class="site-meta"><strong>${host}</strong><span class="site-tag">${tag}</span></span><span class="ext-arrow" aria-hidden="true">↗</span></a>`
  ).join('');

  stage.innerHTML =
    `<section class="hub-home">` +
    `<div class="hero"><h1>Splat Tools</h1><div class="hero-specs" aria-label="Supported formats"><code>.ply</code><span>·</span><code>.sog</code><span>·</span><code>.flight.json</code></div></div>` +
    `<div class="tool-cards">${cards}</div>` +
    `<section class="splats-showcase" aria-label="Splats for Mac"><div class="section-bar"><h2>Splats for Mac</h2><div class="section-actions"><a class="pill-cta" href="https://splatsviewer.com" target="_blank" rel="noreferrer">splatsviewer.com <span aria-hidden="true">↗</span></a><a class="pill-ghost" href="https://monroes.space" target="_blank" rel="noreferrer">monroes.space <span aria-hidden="true">↗</span></a></div></div><div class="preview-grid">${previews}</div></section>` +
    `<nav class="site-strip" aria-label="Monroe sites">${sites}</nav>` +
    `</section>`;
  return () => {};
}

function boot(): void {
  const root = document.getElementById('app')!;
  const netLinks = SITES.map(
    ([host]) => `<a href="https://${host}" target="_blank" rel="noreferrer">${host}<span aria-hidden="true">↗</span></a>`
  ).join('');

  root.innerHTML =
    `<header class="hub-bar"><div class="hub-left"><a class="brand" href="/" data-route="home"><svg class="brand-mark" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="7.5" stroke="#38bdf8" stroke-width="1.6" stroke-opacity=".85"/><circle cx="12" cy="12" r="2.6" fill="#38bdf8"/><path d="M12 2v3.5M12 18.5V22M2 12h3.5M18.5 12H22" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-opacity=".7"/></svg><span>tools.monroes.space</span></a><nav class="hub-nav" aria-label="Splat tools"><a href="/merge" data-route="merge">Merge</a><a href="/flight" data-route="flight">Flight</a><a href="/inspect" data-route="inspect">Inspect</a><a href="/play" data-route="play">Play</a></nav></div><div class="hub-right"><nav class="net-links" aria-label="Monroe network">${netLinks}</nav><div class="hub-status"><label class="tray-pill" title="Drop local files to share across tools"><span data-tray-label>Tray: 0</span><input type="file" multiple accept=".ply,.splat,.sog,.json" data-tray-input/></label><span class="privacy-pill" title="100% local · zero uploads · zero analytics"><span class="live-dot" aria-hidden="true"></span>Local</span></div></div></header><main class="hub-main" data-hub-stage></main>`;

  const stage = root.querySelector<HTMLElement>('[data-hub-stage]')!;
  const trayLabel = root.querySelector<HTMLElement>('[data-tray-label]')!;
  const trayInput = root.querySelector<HTMLInputElement>('[data-tray-input]')!;

  const updateTray = () => {
    const files = tray.list();
    trayLabel.textContent = files.length === 1 ? `Tray: ${files[0].name}` : `Tray: ${files.length}`;
  };
  tray.subscribe(updateTray);

  trayInput.addEventListener('change', () => {
    Array.from(trayInput.files ?? []).forEach(f => tray.add(f));
    trayInput.value = '';
  });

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
      unmountCurrent = mod.mountFlightTool(stage, hostContext);
    } else if (route === 'inspect') {
      const mod = await import('@splat-tools/inspect');
      if (epoch !== mountEpoch) return;
      unmountCurrent = mod.mountInspectTool(stage, hostContext);
    } else if (route === 'play') {
      const mod = await import('@splat-tools/play');
      if (epoch !== mountEpoch) return;
      unmountCurrent = mod.mountPlayTool(stage, hostContext);
    }
  }

  function navigate(path: string): void {
    if (window.location.pathname !== path) window.history.pushState({}, '', path);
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
