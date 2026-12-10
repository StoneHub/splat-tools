import { validateFlightDocument, type FlightDocumentV1 } from '@splat-tools/contracts';

const SAMPLE_FLIGHT: FlightDocumentV1 = {
  version: 1,
  name: 'demo-orbit',
  duration: 12,
  fps: 30,
  size: [1600, 1000],
  fov: 60,
  track: {
    circle: { center: [0, 0], radius: 6.5, startDeg: 0, clockwise: false }
  },
  height: { mode: 'aboveGround', value: 1.5, smooth: 0.03 },
  look: { mode: 'subject', target: [0, 0.5, 0] },
  speed: { mode: 'constant' }
};

export function mountFlightTool(container: HTMLElement): () => void {
  container.innerHTML = `
    <div class="tool-panel">
      <div class="card">
        <div class="card-head">
          <h2>Flight Studio Contract Validator</h2>
          <span class="badge">flight.json v1 · Splats Lab #192 compatible</span>
        </div>
        <p class="muted">
          Validates <code>.flight.json</code> camera paths against <code>@splat-tools/contracts</code> (shared with
          <code>splat-flight</code> CLI and Splats Lab). Next milestone mounts Flight Studio's live path editor directly
          on top of <code>@splat-tools/viewer</code>.
        </p>
        <textarea class="code-editor" data-flight-json rows="14">${JSON.stringify(SAMPLE_FLIGHT, null, 2)}</textarea>
        <div class="btn-group" style="margin-top:10px">
          <button type="button" class="primary" data-validate>Validate .flight.json</button>
          <a class="btn-link" href="https://splat-flight.monroesawesome.workers.dev/" target="_blank" rel="noreferrer">Open Hosted Bridge Beta ↗</a>
        </div>
        <pre class="status-banner" data-result style="margin-top:10px">Click Validate to check schema parity.</pre>
      </div>
    </div>
  `;

  const textarea = container.querySelector<HTMLTextAreaElement>('[data-flight-json]')!;
  const resultEl = container.querySelector<HTMLElement>('[data-result]')!;
  const validateBtn = container.querySelector<HTMLButtonElement>('[data-validate]')!;

  const runValidation = () => {
    try {
      const parsed: unknown = JSON.parse(textarea.value);
      const res = validateFlightDocument(parsed);
      if (res.ok) {
        const frames = Math.round(res.value.duration * (res.value.fps ?? 30));
        resultEl.textContent = `VALID flight.json v1 · ${res.value.name ?? 'unnamed'} · ${res.value.duration}s (${frames} frames @ ${res.value.fps ?? 30} fps)`;
      } else {
        resultEl.textContent = `INVALID:\n- ${res.errors.join('\n- ')}`;
      }
    } catch (err) {
      resultEl.textContent = `JSON parse error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  validateBtn.addEventListener('click', runValidation);
  runValidation();

  return () => {
    validateBtn.removeEventListener('click', runValidation);
  };
}
