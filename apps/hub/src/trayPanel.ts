import { createCommandRegistry, type ToolCommandRegistry } from '@splat-tools/contracts';
import '@splat-tools/ui';
import type { SharedFileTray } from './fileTray';
import { trayKind, TRAY_TARGETS } from './trayKinds';
import './trayPanel.css';

export interface TrayPanelOptions {
  tray: SharedFileTray;
  button: HTMLButtonElement;
  input: HTMLInputElement;
  /** `[routeId, label, …]` tuples in switcher order. */
  tools: readonly (readonly [string, string, ...string[]])[];
  route(): string;
  /** Moves the file to the front of the tray and navigates to the tool, which loads it on mount. */
  openIn(tool: string, file: File): void;
  register(toolId: string, registry: ToolCommandRegistry): () => void;
}

const PEEK_MS = 4200;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

/**
 * The File Tray popover: every file in memory, what it is, and which tools can open it.
 * Lazy chunk — the hub entry only owns the count button and the hidden file input.
 */
export function mountTrayPanel(opts: TrayPanelOptions): { toggle(): void; peek(file: File): void } {
  const { tray, button, input } = opts;
  const labels = new Map(opts.tools.map(([id, label]) => [id, label]));
  const el = document.createElement('section');
  el.className = 'ui tray-pop glass';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'File Tray');
  el.hidden = true;
  document.body.appendChild(el);

  let peekTimer = 0;
  /** Files that arrived during the current peek; a peek lists only these. */
  const fresh = new Set<File>();

  const render = () => {
    const files = tray.list();
    const here = opts.route();
    const peeking = el.classList.contains('peek');
    const rows = files
      .map((f, i) => {
        if (peeking && !fresh.has(f)) return '';
        const kind = trayKind(f.name);
        const targets = TRAY_TARGETS[kind]
          .map(
            id =>
              `<a class="btn${id === here ? ' active' : ''}" href="/${id}" data-open="${id}" data-file="${i}">${labels.get(id) ?? id}</a>`
          )
          .join('');
        return (
          `<li data-kind="${kind}"><div class="tray-file"><span class="tray-kind">${kind}</span><span class="tray-name" title="${esc(f.name)}">${esc(f.name)}</span><span class="tray-size">${formatSize(f.size)}</span><button type="button" class="tray-x" data-remove="${i}" aria-label="Remove ${esc(f.name)}">×</button></div>` +
          (targets ? `<div class="tray-open"><span>Open in</span>${targets}</div>` : '') +
          `</li>`
        );
      })
      .join('');
    el.innerHTML =
      `<header><h2 class="ui-label">${peeking ? 'Added to File Tray' : `File Tray · ${files.length}`}</h2><div class="ui-row"><button type="button" data-tray-add>Add</button><button type="button" data-tray-clear${files.length ? '' : ' disabled'}>Clear</button></div></header>` +
      (rows ? `<ul>${rows}</ul>` : `<button type="button" class="tray-empty" data-tray-add>Drop or add .ply · .splat · .sog · .json</button>`);
  };

  const setOpen = (open: boolean, peek = false) => {
    clearTimeout(peekTimer);
    el.classList.toggle('peek', open && peek);
    if (!(open && peek)) fresh.clear();
    if (open) render();
    el.hidden = !open;
    button.setAttribute('aria-expanded', String(open && !peek));
    if (open && peek) peekTimer = window.setTimeout(() => setOpen(false), PEEK_MS);
  };
  const isOpen = () => !el.hidden && !el.classList.contains('peek');

  el.addEventListener('click', e => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-tray-add]')) return input.click();
    if (target.closest('[data-tray-clear]')) return tray.clear();
    const files = tray.list();
    const remove = target.closest<HTMLElement>('[data-remove]');
    if (remove) return tray.remove(files[Number(remove.dataset.remove)]);
    const open = target.closest<HTMLAnchorElement>('[data-open]');
    if (!open || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    const file = files[Number(open.dataset.file)];
    setOpen(false);
    if (file) opts.openIn(open.dataset.open!, file);
  });
  // A peek under the pointer stays put (no re-render, no timeout) so "Open in" is a stable target.
  el.addEventListener('pointerenter', () => clearTimeout(peekTimer));
  el.addEventListener('pointerleave', () => {
    if (el.classList.contains('peek')) peekTimer = window.setTimeout(() => setOpen(false), 1500);
  });
  document.addEventListener('pointerdown', e => {
    const target = e.target as Node;
    if (!el.hidden && !el.contains(target) && !button.contains(target)) setOpen(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !el.hidden) setOpen(false);
  });
  tray.subscribe(added => {
    // An open panel tracks the tray; a peek only re-renders through peek() when a file arrives.
    if (!el.hidden && !(added && el.classList.contains('peek'))) render();
  });

  const describe = () =>
    tray.list().map(f => {
      const kind = trayKind(f.name);
      return { name: f.name, sizeBytes: f.size, kind, opensIn: TRAY_TARGETS[kind] };
    });
  const find = (name: unknown): File => {
    const file = tray.list().find(f => f.name === name);
    if (!file) throw new Error(`No "${String(name)}" in the File Tray`);
    return file;
  };
  const nameArg = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } as const;
  opts.register(
    'hub',
    createCommandRegistry('hub', [
      {
        name: 'list_tray',
        title: 'List File Tray',
        description: 'Files in the shared in-memory tray, newest first, with the tools that can open each.',
        readOnly: true,
        agent: true,
        inputSchema: { type: 'object', properties: {} },
        run: describe
      },
      {
        name: 'open_in',
        title: 'Open tray file in a tool',
        description: 'Hand a tray file to a tool route (inspect, merge, sky, colliders, flight, play); the tool loads it on mount.',
        agent: true,
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' }, tool: { type: 'string', enum: opts.tools.map(t => t[0]) } },
          required: ['name', 'tool']
        },
        run: (args = {}) => {
          const file = find(args.name);
          const tool = String(args.tool);
          if (!TRAY_TARGETS[trayKind(file.name)].includes(tool)) throw new Error(`/${tool} cannot open ${file.name}`);
          opts.openIn(tool, file);
          return { tool, name: file.name };
        }
      },
      {
        name: 'remove_file',
        title: 'Remove tray file',
        description: 'Drop one file from the tray by name.',
        agent: true,
        inputSchema: nameArg,
        run: (args = {}) => {
          tray.remove(find(args.name));
          return describe();
        }
      },
      {
        name: 'clear_tray',
        title: 'Clear File Tray',
        description: 'Remove every file from the tray.',
        agent: true,
        inputSchema: { type: 'object', properties: {} },
        run: () => {
          tray.clear();
          return [];
        }
      }
    ])
  );

  return {
    toggle: () => setOpen(!isOpen()),
    peek(file) {
      if (isOpen()) return;
      fresh.add(file);
      setOpen(true, true);
    }
  };
}
