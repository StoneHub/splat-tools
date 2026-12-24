import { validateFlight } from '../src/path/compile.mjs';
import { createBrowserExporter } from './video.mjs';

const response = await fetch('/web/config.json');
if (!response.ok) throw new Error('Could not load the Flight configuration.');
const config = await response.json();
const name = 'belle-view-bridge-loop';
const key = 'flight:' + name;
let current = null;
try {
  const saved = JSON.parse(localStorage.getItem(key));
  if (validateFlight(saved).ok) current = saved;
} catch { /* local storage may be unavailable */ }
const file = () => ({ path: (current?.name ?? name) + '.flight.json', name: current?.name ?? name, exists: !!current, flight: current });
const api = {
  state: async () => ({ ...config, file: file() }),
  loadFlight: async () => file(),
  async saveFlight(flight) {
    localStorage.setItem(key, JSON.stringify(flight));
    current = flight;
    return file();
  },
};

export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function setup(st) {
  const app = st.app;
  const gallery = document.createElement('a');
  gallery.href = 'https://monroes.space/s/belle-view-bridge';
  gallery.textContent = 'Bridge in gallery';
  document.querySelector('#top').append(gallery);
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';
  input.hidden = true;
  document.body.append(input);
  const open = document.createElement('button');
  open.textContent = 'Open path';
  open.onclick = () => input.click();
  document.querySelector('#top').append(open);
  input.onchange = async () => {
    const selected = input.files[0];
    input.value = '';
    if (!selected) return;
    try {
      const flight = JSON.parse(await selected.text());
      const validation = validateFlight(flight);
      if (!validation.ok) throw new Error(validation.errors[0]);
      app.open(flight);
      st.firstLoop();
      await app.saveNow();
    } catch (error) {
      st.say(error.message, 'error', 7000);
    }
  };
  const save = document.createElement('button');
  save.textContent = 'Download path';
  save.onclick = () => download(new Blob([JSON.stringify(app.doc, null, 2)], { type: 'application/json' }), (app.doc.name ?? name) + '.flight.json');
  document.querySelector('#top').append(save);
  const update = () => { save.disabled = !app.compiled; };
  app.on('doc', update);
  update();
}

const { boot, showBootError } = await import('../studio/main.mjs');
await boot({ api, exporter: createBrowserExporter, setup }).catch(showBootError);
