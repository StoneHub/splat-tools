import {
  byteSourceFromBlob,
  isSogArchivePrefix,
  parseSogMetaJson,
  readPlyHeader,
  samplePlyCloud
} from '@splat-tools/io';

export interface InspectHostContext {
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
}

export function mountInspectTool(container: HTMLElement, host: InspectHostContext): () => void {
  container.innerHTML = `
    <div class="tool-panel">
      <div class="card">
        <div class="card-head">
          <h2>Splat Inspector</h2>
          <span class="badge">Zero WebGL · Streaming Header Audit</span>
        </div>
        <p class="muted">
          Inspects <code>.ply</code>, <code>.sog</code>, or SOG <code>meta.json</code> headers locally in bounded chunks
          without loading the full file into memory.
        </p>
        <div class="btn-group">
          <label class="btn-file primary">Inspect local file<input type="file" accept=".ply,.sog,.json" data-inspect-input /></label>
        </div>
        <pre class="status-banner" data-inspect-out style="margin-top:12px">Drop a .ply, .sog, or meta.json in the hub File Tray or select one above.</pre>
      </div>
    </div>
  `;

  const input = container.querySelector<HTMLInputElement>('[data-inspect-input]')!;
  const out = container.querySelector<HTMLElement>('[data-inspect-out]')!;

  const inspectFile = async (file: File) => {
    out.textContent = `Inspecting ${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)...`;
    try {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.json')) {
        const meta = parseSogMetaJson(JSON.parse(await file.text()));
        out.textContent = JSON.stringify({ file: file.name, format: 'sog-meta', ...meta }, null, 2);
        return;
      }
      const source = byteSourceFromBlob(file);
      const prefix = await source.readSlice(0, 16);
      if (isSogArchivePrefix(prefix)) {
        out.textContent = JSON.stringify(
          {
            file: file.name,
            format: 'sog-archive (ZIP)',
            sizeBytes: file.size,
            note: 'SOG archive verified via PK\\x03\\x04 header. Full WASM/Worker texture unpack planned for Inspector Phase 2.'
          },
          null,
          2
        );
        return;
      }
      const header = await readPlyHeader(source);
      const summary: Record<string, unknown> = {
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
      out.textContent = JSON.stringify(summary, null, 2);
    } catch (err) {
      out.textContent = `Inspect error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const onChange = () => {
    const file = input.files?.[0];
    if (!file) return;
    host.addTrayFile(file);
    void inspectFile(file);
  };

  input.addEventListener('change', onChange);
  const existing = host.getTrayFiles()[0];
  if (existing) void inspectFile(existing);

  return () => {
    input.removeEventListener('change', onChange);
  };
}
