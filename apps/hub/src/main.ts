import type { ToolCommandRegistry } from '@splat-tools/contracts';
import { createFileTray } from './fileTray';
import './style.css';

type ToolId = 'inspect' | 'merge' | 'sky' | 'colliders' | 'flight' | 'play';
type RouteId = 'home' | ToolId;

declare global {
  interface Window {
    splatTools?: Record<string, ToolCommandRegistry>;
  }
}

const SITES = ['splatsviewer.com', 'monroes.space', 'monroes.tech', 'monroes.info'] as const;

/** Workflow order: audit → align → clean → collide → fly → play. Drives the switcher and the home grid. */
const TOOLS: readonly (readonly [ToolId, string, string, string, string])[] = [
  [
    'inspect',
    'Inspect',
    'Zero WebGL',
    'Streaming .ply & .sog header, SH & bounds audit.',
    '<g stroke="#38bdf8" stroke-width="1.2" stroke-opacity=".7"><polygon points="84,22 110,34 84,46 58,34"/><path d="M58 34v24l26 12 26-12V34M84 46v24" stroke-opacity=".45"/></g><circle cx="84" cy="46" r="3" fill="#4ade80"/><rect x="132" y="25" width="44" height="5" rx="2.5" fill="#38bdf8" opacity=".85"/><rect x="132" y="36" width="60" height="5" rx="2.5" fill="#38bdf8" opacity=".55"/><rect x="132" y="47" width="32" height="5" rx="2.5" fill="#4ade80" opacity=".8"/><rect x="132" y="58" width="52" height="5" rx="2.5" fill="#38bdf8" opacity=".35"/>'
  ],
  [
    'merge',
    'Merge',
    'Sim3 + ICP',
    'Landmark alignment, trimmed ICP & SH-rotated PLY export.',
    '<circle cx="84" cy="46" r="24" stroke="#38bdf8" stroke-opacity=".35" stroke-dasharray="3 3"/><circle cx="156" cy="42" r="24" stroke="#e879f9" stroke-opacity=".4" stroke-dasharray="3 3"/><path d="M76 34l72-4M94 48l70-4M80 60l72-4" stroke="#94a3b8" stroke-opacity=".55" stroke-dasharray="2 3"/><g fill="#38bdf8"><circle cx="76" cy="34" r="3"/><circle cx="94" cy="48" r="3"/><circle cx="80" cy="60" r="3"/></g><g fill="#e879f9"><circle cx="148" cy="30" r="3"/><circle cx="164" cy="44" r="3"/><circle cx="152" cy="56" r="3"/></g><path d="M114 44h12M120 38v12" stroke="#e2e8f0" stroke-width="1.3" stroke-linecap="round"/>'
  ],
  [
    'sky',
    'Sky',
    'Fix Sky',
    'Spherical sky dome & floater prune.',
    '<path d="M44 62a76 46 0 0 1 152 0" stroke="#38bdf8" stroke-width="1.6" fill="#38bdf8" fill-opacity=".1"/><path d="M44 62h152" stroke="#94a3b8" stroke-opacity=".5" stroke-dasharray="3 3"/><path d="M60 62l26-16 20 8 28-14 26 22" stroke="#4ade80" stroke-width="1.4" stroke-opacity=".8"/>'
  ],
  [
    'colliders',
    'Colliders',
    'colliders.json',
    'Hull · Glass · Clearance',
    '<g stroke="#38bdf8" stroke-width="1.5"><path d="M74 30l46-19 46 19v31l-46 17-46-17zM74 30l46 19 46-19M120 49v29"/><path stroke="#4ade80" stroke-dasharray="4 3" d="M74 61l46-19 46 19M120 11v31"/></g>'
  ],
  [
    'flight',
    'Flight',
    'flight.json v1',
    'Camera path studio & .flight.json contract.',
    '<ellipse cx="120" cy="46" rx="76" ry="24" stroke="#38bdf8" stroke-opacity=".28"/><path d="M48 53c18 14 78 20 124 8 15-4 24-11 24-17" stroke="#38bdf8" stroke-width="1.6" stroke-linecap="round"/><circle cx="120" cy="46" r="6" fill="#38bdf8" fill-opacity=".2" stroke="#38bdf8" stroke-width="1.4"/><circle cx="120" cy="46" r="2" fill="#e2e8f0"/><path d="M120 46l48-15" stroke="#94a3b8" stroke-opacity=".55" stroke-dasharray="2 3"/><polygon points="168,31 180,25 180,37" fill="#38bdf8" fill-opacity=".3" stroke="#38bdf8" stroke-width="1.2"/><circle cx="64" cy="59" r="2.5" fill="#e2e8f0"/><circle cx="118" cy="69" r="2.5" fill="#e2e8f0"/><circle cx="168" cy="31" r="2.8" fill="#38bdf8"/>'
  ],
  [
    'play',
    'Play',
    'WebGPU NeDO',
    'SR-22 splat stage, silk drape, solid shell & WebM.',
    '<path d="M52 58Q96 18 122 44T188 34" stroke="#38bdf8" stroke-width="1.6" fill="none"/><path d="M56 66Q100 30 126 52T186 46" stroke="#e879f9" stroke-width="1.3" stroke-opacity=".65" fill="none"/><circle cx="120" cy="48" r="14" stroke="#4ade80" stroke-dasharray="3 2" stroke-opacity=".7"/>'
  ]
];

const TRAY_GLYPH = '<i class="tray-glyph" aria-hidden="true"></i>';

const tray = createFileTray();
let unmountCurrent: (() => void) | null = null;
let mountEpoch = 0;
let handoff: { tool: string; file: File } | undefined;
let route = 'home';
const analyticsReady = import('./analytics')
  .then(mod => {
    mod.initAnalytics();
    return mod;
  })
  .catch(() => null);

const hostContext = {
  getTrayFiles: () => tray.list(),
  addTrayFile: (f: File) => tray.add(f),
  subscribeTray: (listener: () => void) => tray.subscribe(listener),
  /** The file the user just sent here with the tray's "Open in"; consumed once by the mounting tool. */
  takeHandoff: () => {
    const file = handoff?.tool === route ? handoff.file : undefined;
    handoff = undefined;
    return file;
  },
  registerToolCommands(toolId: string, registry: ToolCommandRegistry): () => void {
    const tools = (window.splatTools ??= {});
    tools[toolId] = registry;
    return () => {
      if (tools[toolId] === registry) delete tools[toolId];
    };
  }
};

type Mount = (stage: HTMLElement, host: typeof hostContext) => () => void;

/** Every tool route loads through a dynamic import; nothing here is in the hub entry. */
const LOADERS: Record<ToolId, () => Promise<Mount>> = {
  inspect: () => import('@splat-tools/inspect').then(m => m.mountInspectTool),
  merge: () => import('@splat-tools/merge').then(m => m.mountMergeTool),
  sky: () => import('../../../tools/sky/src/index').then(m => m.mountSkyTool),
  colliders: () => import('../../../tools/colliders/src/index').then(m => m.mountColliders),
  flight: () => import('@splat-tools/flight').then(m => m.mountFlightTool),
  play: () => import('@splat-tools/play').then(m => m.mountPlayTool)
};

function resolveRoute(pathname: string): RouteId {
  const id = pathname.split('/')[1] as ToolId;
  return Object.hasOwn(LOADERS, id) ? id : 'home';
}

function renderHome(stage: HTMLElement): void {
  const cards = TOOLS.map(
    ([id, , badge, spec, svg]) =>
      `<a class="tool-card" href="/${id}" data-route="${id}"><div class="tool-art"><svg viewBox="0 0 240 88" fill="none" aria-hidden="true">${svg}</svg></div><div class="tool-body"><div class="card-head"><strong>/${id}</strong><span class="badge">${badge}</span></div><p class="tool-spec">${spec}</p></div></a>`
  ).join('');
  const sites = SITES.map(
    host => `<a href="https://${host}" target="_blank" rel="noreferrer">${host}<span aria-hidden="true">↗</span></a>`
  ).join('');

  stage.innerHTML =
    `<section class="hub-home">` +
    `<div class="hero"><h1>Splat Tools</h1><label class="drop" for="tray-input">${TRAY_GLYPH}<strong>Drop files</strong><code>.ply</code><code>.splat</code><code>.sog</code><code>.flight.json</code><code>.colliders.json</code></label></div>` +
    `<div class="tool-cards">${cards}</div>` +
    `<nav class="net-links" aria-label="Monroe network">${sites}</nav>` +
    `</section>`;
}

function boot(): void {
  const root = document.getElementById('app')!;
  const nav = TOOLS.map(([id, label]) => `<a href="/${id}" data-route="${id}">${label}</a>`).join('');

  root.innerHTML =
    `<header class="hub-bar"><a class="brand" href="/" data-route="home" aria-label="Splat Tools home"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="7.5" stroke="#38bdf8" stroke-width="1.6" stroke-opacity=".85"/><circle cx="12" cy="12" r="2.6" fill="#38bdf8"/><path d="M12 2v3.5M12 18.5V22M2 12h3.5M18.5 12H22" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-opacity=".7"/></svg><span>tools.monroes.space</span></a>` +
    `<nav class="hub-nav" aria-label="Splat tools">${nav}</nav>` +
    `<div class="hub-right"><button type="button" class="tray-btn" data-tray-toggle aria-label="File Tray, 0 files" aria-haspopup="dialog" aria-expanded="false">${TRAY_GLYPH}<span>Tray</span><b data-tray-count>0</b></button><input id="tray-input" type="file" multiple hidden accept=".ply,.splat,.sog,.json" data-tray-input/><span class="privacy-pill" title="Files stay in this browser · no uploads"><span class="live-dot" aria-hidden="true"></span>Local</span></div></header>` +
    `<main class="hub-main" data-hub-stage></main>`;

  const stage = root.querySelector<HTMLElement>('[data-hub-stage]')!;
  const trayBtn = root.querySelector<HTMLButtonElement>('[data-tray-toggle]')!;
  const trayCount = root.querySelector<HTMLElement>('[data-tray-count]')!;
  const trayInput = root.querySelector<HTMLInputElement>('[data-tray-input]')!;
  let quiet = false;

  async function mountRoute(next: RouteId): Promise<void> {
    const epoch = ++mountEpoch;
    route = next;
    if (handoff?.tool !== next) handoff = undefined;
    unmountCurrent?.();
    unmountCurrent = null;

    root.querySelectorAll<HTMLAnchorElement>('.hub-nav a').forEach(a => {
      const active = a.dataset.route === next;
      a.classList.toggle('active', active);
      if (active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    stage.dataset.route = next;
    document.title = next === 'home' ? 'Splat Tools' : `/${next} · Splat Tools`;

    if (next === 'home') {
      renderHome(stage);
      return;
    }

    void analyticsReady.then(mod => mod?.trackToolMounted(next));
    stage.innerHTML = `<div class="loading-shell">Loading /${next}…</div>`;
    try {
      const mount = await LOADERS[next]();
      if (epoch === mountEpoch) unmountCurrent = mount(stage, hostContext);
    } catch {
      if (epoch === mountEpoch) stage.innerHTML = `<div class="loading-shell">Could not load /${next}. <a href="/${next}">Retry</a></div>`;
    }
  }

  function navigate(path: string): void {
    if (window.location.pathname !== path) window.history.pushState({}, '', path);
    void mountRoute(resolveRoute(path));
  }

  // File Tray: the count lives in the shell; the panel (list, handoff, commands) is a lazy chunk.
  let panel: Promise<{ toggle(): void; peek(file: File): void }> | undefined;
  const loadPanel = () =>
    (panel ??= import('./trayPanel').then(m =>
      m.mountTrayPanel({
        tray,
        button: trayBtn,
        input: trayInput,
        tools: TOOLS,
        route: () => route,
        openIn(tool, file) {
          quiet = true;
          tray.add(file);
          quiet = false;
          handoff = { tool, file };
          navigate('/' + tool);
        },
        register: hostContext.registerToolCommands
      })
    ));

  tray.subscribe(added => {
    const n = tray.list().length;
    trayCount.textContent = String(n);
    trayBtn.setAttribute('aria-label', `File Tray, ${n} file${n === 1 ? '' : 's'}`);
    trayBtn.classList.toggle('has', n > 0);
    if (added && !quiet) void loadPanel().then(p => p.peek(added));
  });
  trayBtn.addEventListener('click', () => void loadPanel().then(p => p.toggle()));
  trayInput.addEventListener('change', () => {
    Array.from(trayInput.files ?? []).forEach(f => tray.add(f));
    trayInput.value = '';
  });
  setTimeout(loadPanel, 1200);

  let dragTimer = 0;
  window.addEventListener('dragover', e => {
    e.preventDefault();
    if (!e.dataTransfer?.types.includes('Files')) return;
    root.classList.add('dragging');
    clearTimeout(dragTimer);
    dragTimer = window.setTimeout(() => root.classList.remove('dragging'), 500);
  });
  window.addEventListener('drop', e => {
    e.preventDefault();
    root.classList.remove('dragging');
    Array.from(e.dataTransfer?.files ?? []).forEach(f => tray.add(f));
  });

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
