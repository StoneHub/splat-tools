import {
  evaluateFlightClearance,
  validateColliderDocument,
  validateFlightDocument,
  type ColliderDocumentV1,
  type FlightDocumentV1
} from '@splat-tools/contracts';

const SAMPLE_FLIGHT: FlightDocumentV1 = {
  version: 1,
  name: 'sr22-orbit',
  duration: 12,
  fps: 30,
  size: [1600, 1000],
  fov: 60,
  track: {
    circle: { center: [0, 0], radius: 6.5, startDeg: 0, clockwise: false }
  },
  height: { mode: 'aboveGround', value: 1.5, smooth: 0.03 },
  look: { mode: 'subject', target: [0, 0.85, 0] },
  speed: { mode: 'constant' }
};

const SAMPLE_COLLIDERS: ColliderDocumentV1 = {
  version: 1,
  name: 'cirrus-sr22-n211cm',
  scene: { file: 'sr-22.splat', upAxis: 'Y', units: 'meters' },
  colliders: [
    {
      id: 'ground',
      label: 'Grass Strip Floor',
      kind: 'plane',
      position: [0, 0, 0],
      dimensions: [20, 0, 20],
      friction: 0.7,
      locked: true,
      receivesShadow: true,
      tags: ['ground']
    },
    {
      id: 'sr22-wings',
      label: 'SR-22 Main Wing Span',
      kind: 'box',
      position: [0, 0.85, 0.15],
      rotationY: 0,
      dimensions: [4.2, 0.22, 0.65],
      friction: 0.45,
      tags: ['aircraft', 'wing']
    },
    {
      id: 'sr22-fuselage',
      label: 'SR-22 Fuselage',
      kind: 'box',
      position: [0, 1.0, 0],
      rotationY: 0,
      dimensions: [0.65, 0.6, 2.5],
      friction: 0.45,
      tags: ['aircraft', 'fuselage']
    }
  ]
};

export interface FlightHostContext {
  getTrayFiles: () => readonly File[];
}

export function mountFlightTool(container: HTMLElement, host?: FlightHostContext): () => void {
  const trayColliderFile = host?.getTrayFiles().find((f) => /colliders.*\.json$/i.test(f.name) || f.name.endsWith('.colliders.json'));
  container.innerHTML = `
    <div class="tool-panel">
      <div class="card">
        <div class="card-head">
          <h2>Flight &amp; Collider Check</h2>
          <span class="badge">flight.json v1 · colliders.json v1</span>
        </div>
        <label class="muted" style="display:block;margin-bottom:4px"><code>flight.json</code></label>
        <textarea class="code-editor" data-flight-json rows="12">${JSON.stringify(SAMPLE_FLIGHT, null, 2)}</textarea>
        <div class="card-head" style="margin-top:12px">
          <label class="muted"><code>colliders.json</code> (optional)</label>
          <div class="btn-group">
            ${trayColliderFile ? `<button type="button" class="btn-link" data-use-tray>Use Tray: ${trayColliderFile.name}</button>` : ''}
            <input type="file" accept=".json" data-collider-file />
          </div>
        </div>
        <textarea class="code-editor" data-collider-json rows="10">${JSON.stringify(SAMPLE_COLLIDERS, null, 2)}</textarea>
        <div class="btn-group" style="margin-top:10px">
          <button type="button" class="primary" data-validate>Validate &amp; Check Clearance</button>
          <a class="btn-link" href="https://splat-flight.monroesawesome.workers.dev/" target="_blank" rel="noreferrer">Open Hosted Bridge ↗</a>
        </div>
        <pre class="status-banner" data-result style="margin-top:10px">Ready.</pre>
      </div>
    </div>
  `;

  const flightTextarea = container.querySelector<HTMLTextAreaElement>('[data-flight-json]')!;
  const colliderTextarea = container.querySelector<HTMLTextAreaElement>('[data-collider-json]')!;
  const colliderFileInput = container.querySelector<HTMLInputElement>('[data-collider-file]')!;
  const useTrayBtn = container.querySelector<HTMLButtonElement>('[data-use-tray]');
  const resultEl = container.querySelector<HTMLElement>('[data-result]')!;
  const validateBtn = container.querySelector<HTMLButtonElement>('[data-validate]')!;

  const runValidation = () => {
    const lines: string[] = [];
    let validFlight: FlightDocumentV1 | null = null;

    try {
      const parsed: unknown = JSON.parse(flightTextarea.value);
      const res = validateFlightDocument(parsed);
      if (res.ok) {
        validFlight = res.value;
        const frames = Math.round(res.value.duration * (res.value.fps ?? 30));
        lines.push(
          `flight.json v1: VALID · ${res.value.name ?? 'unnamed'} · ${res.value.duration}s (${frames} frames @ ${res.value.fps ?? 30} fps)`
        );
      } else {
        lines.push(`flight.json INVALID:\n- ${res.errors.join('\n- ')}`);
      }
    } catch (err) {
      lines.push(`flight.json parse error: ${err instanceof Error ? err.message : String(err)}`);
    }

    const rawColliders = colliderTextarea.value.trim();
    if (rawColliders.length > 0) {
      try {
        const parsedCol: unknown = JSON.parse(rawColliders);
        const colRes = validateColliderDocument(parsedCol);
        if (!colRes.ok) {
          lines.push(`colliders.json INVALID:\n- ${colRes.errors.join('\n- ')}`);
        } else {
          lines.push(
            `colliders.json v1: VALID · ${colRes.value.name ?? 'unnamed'} · ${colRes.value.colliders.length} colliders`
          );
          if (validFlight) {
            const report = evaluateFlightClearance(validFlight, colRes.value);
            if (report.ok) {
              lines.push(
                `Clearance: PASS · min ${report.minClearanceFound.toFixed(2)}m across ${report.sampleCount} samples (>= ${report.minClearanceRequired}m)`
              );
            } else {
              const first = report.violations[0];
              lines.push(
                `Clearance: CLIP (${report.violations.length}/${report.sampleCount} samples) · min ${report.minClearanceFound.toFixed(2)}m · first hit "${first.colliderLabel}" at s=${first.s} · suggested lift +${report.suggestedHeightDelta}m`
              );
            }
          }
        }
      } catch (err) {
        lines.push(`colliders.json parse error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    resultEl.textContent = lines.join('\n');
  };

  const onFileChange = async () => {
    const file = colliderFileInput.files?.[0];
    if (!file) return;
    colliderTextarea.value = await file.text();
    runValidation();
  };

  const onUseTray = async () => {
    const f = host?.getTrayFiles().find((x) => /colliders.*\.json$/i.test(x.name) || x.name.endsWith('.colliders.json'));
    if (!f) return;
    colliderTextarea.value = await f.text();
    runValidation();
  };

  validateBtn.addEventListener('click', runValidation);
  colliderFileInput.addEventListener('change', onFileChange);
  useTrayBtn?.addEventListener('click', onUseTray);
  runValidation();

  return () => {
    validateBtn.removeEventListener('click', runValidation);
    colliderFileInput.removeEventListener('change', onFileChange);
    useTrayBtn?.removeEventListener('click', onUseTray);
  };
}
