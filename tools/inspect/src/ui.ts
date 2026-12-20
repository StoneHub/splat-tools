import { createCommandRegistry, type ToolCommandRegistry } from '@splat-tools/contracts';
import {
  byteSourceFromBlob,
  isSogArchivePrefix,
  parseSogMetaJson,
  readPlyHeader,
  samplePlyCloud
} from '@splat-tools/io';
import '@splat-tools/ui';

export interface InspectHostContext {
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
  subscribeTray?(listener: () => void): () => void;
  takeHandoff?(): File | undefined;
  registerToolCommands?(toolId: string, registry: ToolCommandRegistry): () => void;
}

export type InspectSummary = Record<string, unknown>;

const INSPECT_STYLES = `
.insp{height:100%;overflow:auto;padding:24px 16px;background:#05080e}
.insp-panel{max-width:720px;margin:0 auto;display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:14px}
.insp-grid{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:1px;margin:0;border-radius:9px;overflow:hidden;border:1px solid var(--b);background:var(--b);font:12px/1.45 var(--mo)}
.insp-grid>*{margin:0;padding:7px 11px;background:#070b13}
.insp-grid dt{color:var(--mu)}
.insp-grid dd{color:var(--tx);overflow-wrap:anywhere}
.insp-grid:empty{display:none}
@media (max-width:760px){.insp{padding:10px 8px}}
`;

/** Files the inspector understands: splat containers and SOG `meta.json` (not flight/collider/session JSON). */
export function isInspectable(name: string): boolean {
  const n = name.toLowerCase();
  if (n.endsWith('.ply') || n.endsWith('.sog')) return true;
  return n.endsWith('.json') && !/colliders|flight|session/.test(n);
}

/** Streams the header (and a bounded sample) of a local splat file. Never loads the whole file. */
export async function inspectSplatFile(file: File): Promise<InspectSummary> {
  if (file.name.toLowerCase().endsWith('.json')) {
    return { file: file.name, format: 'sog-meta', ...parseSogMetaJson(JSON.parse(await file.text())) };
  }
  const source = byteSourceFromBlob(file);
  if (isSogArchivePrefix(await source.readSlice(0, 16))) {
    return { file: file.name, format: 'sog-archive (ZIP)', sizeBytes: file.size };
  }
  const header = await readPlyHeader(source);
  const summary: InspectSummary = {
    file: file.name,
    format: header.format,
    vertexCount: header.vertexCount,
    vertexStrideBytes: header.vertexStride,
    shDegree: header.shDegree,
    shRestProperties: header.shRestCount,
    propertyCount: header.properties.length,
    sizeBytes: file.size
  };
  if (header.format === 'binary_little_endian') {
    const sample = await samplePlyCloud(source, { sampleLimit: 10_000 });
    summary.sampledBounds = sample.bounds;
    summary.solidOpacityFraction = Number(sample.solidFraction.toFixed(3));
  }
  return summary;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

function formatValue(value: unknown): string {
  if (typeof value === 'number') return Number.isInteger(value) ? value.toLocaleString('en-US') : String(value);
  if (value && typeof value === 'object') {
    return JSON.stringify(value, (_k, v) => (typeof v === 'number' ? Number(v.toFixed(3)) : v)).replace(/,/g, ', ');
  }
  return String(value);
}

export function mountInspectTool(container: HTMLElement, host: InspectHostContext): () => void {
  container.innerHTML = `
    <style>${INSPECT_STYLES}</style>
    <div class="ui insp">
      <div class="insp-panel glass">
        <div class="ui-row between">
          <h2 class="ui-label">Inspect · header audit</h2>
          <label class="btn primary">Open .ply / .sog<input type="file" accept=".ply,.sog,.json" data-inspect-input /></label>
        </div>
        <div class="ui-row" data-inspect-files></div>
        <dl class="insp-grid" data-inspect-out></dl>
        <div class="ui-note" data-inspect-status></div>
      </div>
    </div>
  `;

  const input = container.querySelector<HTMLInputElement>('[data-inspect-input]')!;
  const filesEl = container.querySelector<HTMLElement>('[data-inspect-files]')!;
  const out = container.querySelector<HTMLElement>('[data-inspect-out]')!;
  const status = container.querySelector<HTMLElement>('[data-inspect-status]')!;
  let current: File | undefined;
  let summary: InspectSummary | null = null;
  let disposed = false;
  let ticket = 0;

  const candidates = () => host.getTrayFiles().filter(f => isInspectable(f.name));

  const renderFiles = () => {
    filesEl.innerHTML = candidates()
      .map(
        (f, i) =>
          `<button type="button" class="tray-io${f === current ? ' active' : ''}" data-file="${i}">${escapeHtml(f.name)}</button>`
      )
      .join('');
  };

  const inspectFile = async (file: File): Promise<InspectSummary> => {
    const mine = ++ticket;
    current = file;
    renderFiles();
    status.removeAttribute('role');
    status.textContent = `Reading ${file.name}…`;
    try {
      const result = await inspectSplatFile(file);
      if (!disposed && mine === ticket) {
        summary = result;
        out.innerHTML = Object.entries(result)
          .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(formatValue(v))}</dd>`)
          .join('');
        status.textContent = '';
      }
      return result;
    } catch (err) {
      if (!disposed && mine === ticket) {
        summary = null;
        out.innerHTML = '';
        status.setAttribute('role', 'alert');
        status.textContent = `${file.name}: ${err instanceof Error ? err.message : String(err)}`;
      }
      throw err;
    }
  };

  const registry = createCommandRegistry('inspect', [
    {
      name: 'get_state',
      title: 'Read inspector state',
      description: 'Current file, its header summary, and the inspectable File Tray files.',
      readOnly: true,
      agent: true,
      inputSchema: { type: 'object', properties: {} },
      run: () => ({ file: current?.name ?? null, summary, trayFiles: candidates().map(f => f.name) })
    },
    {
      name: 'inspect_file',
      title: 'Inspect a File Tray file',
      description: 'Stream the header of a .ply, .sog, or SOG meta.json from the File Tray (first inspectable file when no name is given).',
      agent: true,
      inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      run: (args = {}) => {
        const file = candidates().find(f => !args.name || f.name === args.name);
        if (!file) throw new Error(args.name ? `No inspectable "${String(args.name)}" in the File Tray` : 'No inspectable file in the File Tray');
        return inspectFile(file);
      }
    }
  ]);
  const unregister = host.registerToolCommands?.('inspect', registry);
  const run = (name?: string) => void registry.run('inspect_file', name ? { name } : {}).catch(() => {});

  const onChange = () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    host.addTrayFile(file);
    void inspectFile(file).catch(() => {});
  };
  const onPick = (e: Event) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-file]');
    const file = btn && candidates()[Number(btn.dataset.file)];
    if (file) void inspectFile(file).catch(() => {});
  };
  input.addEventListener('change', onChange);
  filesEl.addEventListener('click', onPick);
  const unsubscribe = host.subscribeTray?.(() => {
    if (disposed) return;
    renderFiles();
    if (!current) run();
  });

  const handoff = host.takeHandoff?.();
  if (handoff && isInspectable(handoff.name)) void inspectFile(handoff).catch(() => {});
  else if (candidates().length) run();
  else status.textContent = 'No file';
  renderFiles();

  return () => {
    disposed = true;
    input.removeEventListener('change', onChange);
    filesEl.removeEventListener('click', onPick);
    unsubscribe?.();
    unregister?.();
    container.innerHTML = '';
  };
}
