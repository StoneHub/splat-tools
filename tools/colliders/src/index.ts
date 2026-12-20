import * as T from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { buildColliderDocumentFromSplat, DEFAULT_GAP_FILL_RADIUS_METERS } from '@splat-tools/io';
import {
  createCommandRegistry,
  evaluateFlightClearance,
  validateFlightDocument,
  validateColliderDocument,
  type ToolCommandRegistry,
  type Vec3,
  type ColliderEntryV1 as Entry,
  type FlightDocumentV1,
} from '@splat-tools/contracts';
import { parseSplatFile } from '../../play/src/splat/loaders';
import { buildOrientedPaneFromPoints } from '../../play/src/stage/manualPanes';
import { History, meshVolume } from './history';
import { railInset } from '@splat-tools/ui';
import './editor.css';

type Host = {
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
  registerToolCommands(id: string, r: ToolCommandRegistry): () => void;
  takeHandoff?(): File | undefined;
};
const defaults = { voxelSize: 0.065, minY: 0.09, closingRadiusMeters: DEFAULT_GAP_FILL_RADIUS_METERS };
const ranges = [
  ['voxelSize', 'Voxel', 0.025, 0.25, 0.001],
  ['minY', 'Ground cut', -1, 2, 0.01],
  ['closingRadiusMeters', 'Fill gaps', 0, 0.2, 0.01],
] as const;
type State = { settings: typeof defaults; entries: Entry[] };
const shapes = ['box', 'sphere', 'cylinder', 'capsule'] as const;
function geometry(e: Entry) {
  const [x, y, z] = e.dimensions;
  switch (e.kind) {
    case 'sphere':
      return new T.SphereGeometry(x);
    case 'cylinder':
      return new T.CylinderGeometry(x, x, 2 * y, 32);
    case 'capsule':
      return new T.CapsuleGeometry(x, 2 * y, 8, 24).rotateZ(Math.PI / 2);
    default:
      return new T.BoxGeometry(2 * x, 2 * y, 2 * z);
  }
}
function clear(group: T.Group) {
  for (const o of [...group.children]) {
    if (o instanceof T.Mesh || o instanceof T.Points) {
      o.geometry.dispose();
      o.material.dispose();
    }
    group.remove(o);
  }
}
export function mountColliders(root: HTMLElement, host: Host) {
  const buttons = (names: string[]) =>
    names
      .map((n) => `<button type="button"${n.startsWith('Tray') ? ' class="tray-io"' : ''} data-action="${n}">${n}</button>`)
      .join('');
  const row = (names: string[]) => `<div class="ui-row fill">${buttons(names)}</div>`;
  root.innerHTML = `<div class="ui ui-stage has-rail co-studio"><div class="ui-view co-view"><canvas></canvas></div>
  <output class="ui-readout glass" data-status>Loading SR-22…</output>
  <aside class="ui-rail glass co-panel"><h2 class="ui-label">Scene</h2>
  <div class="ui-row fill">${buttons(['SR-22', 'Tray splat'])}<label class="btn">Open<input type="file" hidden accept=".splat,.ply,.json"></label></div>
  <small class="ui-note" data-name></small><hr><h2 class="ui-label">Shell</h2>
  ${ranges.map(([key, label, min, max, step]) => `<label class="ui-slider">${label}<output></output><input data-key="${key}" type="range" min="${min}" max="${max}" step="${step}"></label>`).join('')}
  ${row(['Wire', 'Solid', 'Off'])}<hr><h2 class="ui-label">Shapes</h2>
  ${row(['Patch 3-Pt', 'Box', 'Sphere', 'Cylinder', 'Capsule'])}
  <select aria-label="Shape"></select>
  ${row(['Move', 'Rotate', 'Scale', 'Delete'])}
  ${row(['Undo', 'Redo', 'Reset'])}<hr><h2 class="ui-label">Flight clearance</h2>
  ${row(['Tray flight', 'Clear flight'])}<small class="ui-note" data-flight></small>
  <small class="ui-note" role="alert"></small>
  <div class="ui-row fill co-actions"><button type="button" class="primary tray-io" data-action="Save to Tray">Save to Tray</button>${buttons(['Download'])}</div>
  </aside></div>`;
  const get = <E extends HTMLElement = HTMLElement>(s: string) => root.querySelector<E>(s)!;
  const canvas = get<HTMLCanvasElement>('canvas'),
    view = get('.co-view'),
    studio = get('.co-studio'),
    status = get('[data-status]'),
    error = get('[role=alert]'),
    select = get<HTMLSelectElement>('select');
  const renderer = new T.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(45, 1, 0.01, 2000);
  scene.background = new T.Color(0x09111e);
  const orbit = new OrbitControls(camera, canvas),
    gizmo = new TransformControls(camera, canvas);
  const model = new T.Group(),
    shell = new T.Group(),
    edits = new T.Group(),
    markers = new T.Group(),
    picks = new T.Group();
  const grid = new T.GridHelper(24, 48, 0x436687, 0x192c40);
  scene.add(model, shell, edits, markers, picks, grid, gizmo.getHelper());
  let demo = true,
    disposed = false,
    revision = 0,
    serial = 0,
    selected = '',
    surface = 'Wire',
    patch: Vec3[] | null = null;
  let flight: FlightDocumentV1 | undefined,
    source = 'sr-22.splat',
    cloud: ReturnType<typeof parseSplatFile>;
  let history = new History<State>({ settings: defaults, entries: [] });
  let extracted: ReturnType<typeof buildColliderDocumentFromSplat> | undefined,
    previous: State['settings'] | undefined;
  const draw = () => {
    if (!disposed) renderer.render(scene, camera);
  };
  orbit.addEventListener('change', draw);
  gizmo.addEventListener('change', draw);
  gizmo.addEventListener('dragging-changed', (e) => {
    orbit.enabled = !e.value;
  });
  const resize = new ResizeObserver(() => {
    const w = view.clientWidth,
      h = view.clientHeight;
    if (!w || !h) return;
    camera.aspect = w / h;
    // Full-bleed view: shift the principal point so the scene centres in the area the rail leaves visible.
    const inset = railInset(studio);
    if (inset) camera.setViewOffset(w, h, inset / 2, 0, w, h);
    else camera.clearViewOffset();
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    draw();
  });
  resize.observe(view);
  function doc() {
    if (!extracted) throw Error('Scene not ready');
    return {
      ...extracted.document,
      colliders: [...extracted.document.colliders, ...history.current.entries],
    };
  }
  function refresh() {
    gizmo.detach();
    clear(edits);
    clear(markers);
    clear(picks);
    const { entries, settings } = history.current;
    select.replaceChildren(new Option('Select shape', ''), ...entries.map((e) => new Option(e.label, e.id)));
    if (!entries.some((e) => e.id === selected)) selected = '';
    select.value = selected;
    for (const [key] of ranges) {
      const i = get<HTMLInputElement>('[data-key="' + key + '"]');
      i.value = String(settings[key]);
      i.previousElementSibling!.textContent = +(settings[key] * 100).toFixed(1) + ' cm';
    }
    for (const b of root.querySelectorAll<HTMLButtonElement>('[data-action]')) {
      const n = b.dataset.action!;
      b.disabled =
        n === 'Undo'
          ? !history.canUndo
          : n === 'Redo'
            ? !history.canRedo
            : n === 'Delete'
              ? !selected
              : false;
      b.setAttribute(
        'aria-pressed',
        String(
          n === surface ||
            (n === 'Patch 3-Pt' && !!patch) ||
            { translate: 'Move', rotate: 'Rotate', scale: 'Scale' }[gizmo.mode] === n,
        ),
      );
    }
    if (!cloud) return;
    if (!extracted || previous !== settings) {
      extracted = buildColliderDocumentFromSplat(cloud, {
        ...settings,
        sceneFile: source,
        minOpacity: demo ? 0.2 : 0.22,
        densityGain: demo ? 2.5 : 2.2,
        isoLevel: demo ? 0.31 : 0.34,
        blurPasses: 1,
        smoothIterations: 3,
        minComponentVertices: demo ? 18 : 20,
      });
      previous = settings;
      clear(shell);
      const { positions, indices } = extracted.hull;
      if (indices.length) {
        const g = new T.BufferGeometry()
          .setAttribute('position', new T.BufferAttribute(positions, 3))
          .setIndex(new T.BufferAttribute(indices, 1));
        shell.add(
          new T.Mesh(
            g,
            new T.MeshBasicMaterial({
              color: 0x38bdf8,
              transparent: true,
              side: T.DoubleSide,
              depthWrite: false,
            }),
          ),
        );
      }
    }
    shell.visible = surface !== 'Off';
    for (const o of shell.children as T.Mesh<T.BufferGeometry, T.MeshBasicMaterial>[]) {
      o.material.wireframe = surface === 'Wire';
      o.material.opacity = surface === 'Wire' ? 0.36 : 0.45;
    }
    for (const e of entries) {
      const m = new T.Mesh(
        geometry(e),
        new T.MeshBasicMaterial({
          color: e.id === selected ? 0xffb64b : 0x45e8bc,
          transparent: true,
          opacity: 0.54,
        }),
      );
      m.position.fromArray(e.position);
      if (e.rotation) m.quaternion.fromArray(e.rotation);
      m.name = e.id;
      edits.add(m);
      if (e.id === selected && !patch) gizmo.attach(m);
    }
    for (const v of patch ?? []) {
      const p = new T.Mesh(
        new T.SphereGeometry(0.045),
        new T.MeshBasicMaterial({ color: 0xffb64b, depthTest: false }),
      );
      p.position.fromArray(v);
      picks.add(p);
    }
    const { triangleCount, positions, indices } = extracted.hull;
    status.textContent = patch
      ? 'Glass · Point ' + (patch.length + 1) + ' / 3'
      : triangleCount.toLocaleString() +
        ' triangles · ' +
        (triangleCount ? meshVolume(positions, indices) : 0).toFixed(2) +
        ' m³';
    get('[data-flight]').textContent = '';
    if (flight) {
      const report = evaluateFlightClearance(flight, doc());
      get('[data-flight]').textContent =
        report.violations.length + ' violations · ' + report.minClearanceFound.toFixed(2) + ' m minimum';
      const g = new T.BufferGeometry().setFromPoints(
        report.violations.map((v) => new T.Vector3(...v.position)),
      );
      markers.add(
        new T.Points(
          g,
          new T.PointsMaterial({
            size: 9,
            sizeAttenuation: false,
            color: 0xff3855,
            depthTest: false,
            transparent: true,
          }),
        ),
      );
      markers.children[0].renderOrder = 10;
    }
    draw();
  }
  async function load(file?: File) {
    const ticket = ++revision;
    const response = file ?? (await fetch('/demos/sr-22.splat'));
    if (response instanceof Response && !response.ok) throw Error('Cannot load SR-22');
    const data = await response.arrayBuffer();
    if (disposed || ticket !== revision) return;
    const next = parseSplatFile(
      data,
      file?.name ?? 'sr-22.splat',
      file ? { normalize: true, flipY: true } : { normalize: false },
    );
    source = file?.name ?? 'sr-22.splat';
    demo = !file;
    cloud = next;
    get('[data-name]').textContent = source;
    clear(model);
    previous = undefined;
    selected = '';
    patch = null;
    flight = undefined;
    history = new History<State>({
      settings: file ? defaults : { ...defaults, voxelSize: 0.058, minY: 0.08 },
      entries: [],
    });
    const g = new T.BufferGeometry()
      .setAttribute('position', new T.BufferAttribute(cloud.positions, 3))
      .setAttribute('color', new T.BufferAttribute(cloud.colors, 3));
    model.add(new T.Points(g, new T.PointsMaterial({ size: file ? 0.015 : 0.047, vertexColors: true })));
    orbit.target.fromArray(file ? cloud.bounds.center : [0, 1.1, 0]);
    camera.position
      .set(7, 4, 8)
      .normalize()
      .multiplyScalar(file ? Math.max(0.5, cloud.bounds.radius * 2.8) : 8.5)
      .add(orbit.target);
    orbit.update();
    refresh();
  }
  function save(entries: Entry[], settings = history.current.settings) {
    if (!cloud) throw Error('Scene not ready');
    const check = validateColliderDocument({ version: 1, colliders: entries });
    if (!check.ok) throw Error(check.errors[0]);
    history.push({ entries: structuredClone(entries), settings });
    patch = null;
    refresh();
  }
  function add(e: Entry) {
    selected = e.id;
    save([...history.current.entries, e]);
  }
  function plane(points: Vec3[]) {
    if (
      points.length !== 3 ||
      !points.every((p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite))
    )
      throw Error('Expected three points');
    add(
      buildOrientedPaneFromPoints(points[0], points[1], points[2], {
        id: 'pane-' + ++serial,
        label: 'Glass ' + serial,
      }),
    );
  }
  const commands: Record<string, (a: Record<string, unknown>) => unknown> = {
    getState: () =>
      structuredClone({
        document: doc(),
        settings: history.current.settings,
        selected,
        canUndo: history.canUndo,
        canRedo: history.canRedo,
      }),
    setHull: (a) => {
      const settings = { ...history.current.settings };
      for (const [key, , min, max] of ranges)
        if (key in a) {
          const v = Number(a[key]);
          if (!Number.isFinite(v) || v < min || v > max) throw Error('Invalid ' + key);
          settings[key] = v;
        }
      save(history.current.entries, settings);
    },
    addPrimitive: (a) => {
      const kind = shapes.find((k) => k === a.kind);
      if (!kind) throw Error('Unknown shape');
      add({
        kind,
        id: kind + '-' + ++serial,
        label: kind + ' ' + serial,
        position: orbit.target.toArray(),
        dimensions: kind === 'box' ? [0.45, 0.45, 0.45] : kind === 'sphere' ? [0.4, 0, 0] : [0.25, 0.5, 0],
      });
    },
    addPane: (a) => plane(a.points as Vec3[]),
    select: (a) => {
      selected = String(a.id);
      patch = null;
      refresh();
    },
    transform: (a) => {
      const id = a.id ?? selected;
      if (!history.current.entries.some((e) => e.id === id)) throw Error('Select a shape');
      save(
        history.current.entries.map((e) =>
          e.id !== id
            ? e
            : {
                ...e,
                position: (a.position ?? e.position) as Vec3,
                rotation: (a.rotation ?? e.rotation) as Entry['rotation'],
                dimensions: (a.dimensions ?? e.dimensions) as Vec3,
              },
        ),
      );
    },
    remove: () => {
      if (selected) save(history.current.entries.filter((e) => e.id !== selected));
    },
    undo: () => {
      patch = null;
      history.undo();
      refresh();
    },
    redo: () => {
      patch = null;
      history.redo();
      refresh();
    },
    reset: () => {
      patch = null;
      history.reset();
      refresh();
    },
    loadDemo: () => load(),
    loadTray: () => {
      const f = host.getTrayFiles().find((f) => /\.(ply|splat)$/i.test(f.name));
      if (!f) throw Error('No Tray splat');
      return load(f);
    },
    loadFlight: async (a) => {
      const ticket = revision;
      const file = host.getTrayFiles().find((f) => /flight.*\.json$/i.test(f.name));
      if (!file && !a.document) throw Error('No Tray flight');
      const parsed = validateFlightDocument(a.document ?? JSON.parse(await file!.text()));
      if (!parsed.ok) throw Error(parsed.errors[0]);
      if (!disposed && ticket === revision) {
        flight = parsed.value;
        refresh();
      }
    },
    clearFlight: () => {
      flight = undefined;
      refresh();
    },
    exportColliders: (a) => {
      const result = doc(),
        f = new File([JSON.stringify(result)], source.replace(/\.[^.]+$/, '') + '.colliders.json', {
          type: 'application/json',
        });
      host.addTrayFile(f);
      if (a.download) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(f);
        link.download = f.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      }
      status.textContent = f.name + ' → Tray';
      return structuredClone(result);
    },
  };
  const vector = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } as const;
  const schemas: Record<string, import('@splat-tools/contracts').JsonSchemaProperty> = {
    setHull: {
      type: 'object',
      properties: Object.fromEntries(
        ranges.map(([k, , minimum, maximum]) => [k, { type: 'number', minimum, maximum }]),
      ),
    },
    addPrimitive: {
      type: 'object',
      properties: { kind: { type: 'string', enum: shapes } },
      required: ['kind'],
    },
    addPane: {
      type: 'object',
      properties: { points: { type: 'array', items: vector, minItems: 3, maxItems: 3 } },
      required: ['points'],
    },
    transform: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        position: vector,
        rotation: { ...vector, minItems: 4, maxItems: 4 },
        dimensions: vector,
      },
    },
    select: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    loadFlight: { type: 'object', properties: { document: { type: 'object' } } },
    exportColliders: { type: 'object', properties: { download: { type: 'boolean' } } },
  };
  const registry = createCommandRegistry(
    'colliders',
    Object.entries(commands).map(([name, fn]) => ({
      name,
      title: name,
      description: name,
      readOnly: name === 'getState',
      inputSchema: schemas[name] ?? { type: 'object' },
      run: (a) => fn(a ?? {}),
    })),
  );
  const unregister = host.registerToolCommands('colliders', registry);
  function fail(e: unknown) {
    if (!disposed) error.textContent = e instanceof Error ? e.message : String(e);
  }
  function run(n: string, args: Record<string, unknown> = {}) {
    error.textContent = '';
    void registry.run(n, args).catch(fail);
  }
  const actions: Record<string, string> = {
    'SR-22': 'loadDemo',
    'Tray splat': 'loadTray',
    'Tray flight': 'loadFlight',
    'Clear flight': 'clearFlight',
    'Save to Tray': 'exportColliders',
    Download: 'exportColliders',
    Undo: 'undo',
    Redo: 'redo',
    Reset: 'reset',
    Delete: 'remove',
  };
  get('.co-panel').onclick = (e) => {
    const n = (e.target as HTMLElement).dataset.action;
    if (!n) return;
    if (actions[n]) return run(actions[n], { download: n === 'Download' });
    if (['Wire', 'Solid', 'Off'].includes(n)) surface = n;
    else if (n === 'Patch 3-Pt') patch = patch ? null : [];
    else if (['Move', 'Rotate', 'Scale'].includes(n))
      gizmo.setMode(n === 'Move' ? 'translate' : n === 'Rotate' ? 'rotate' : 'scale');
    else return run('addPrimitive', { kind: n.toLowerCase() });
    refresh();
  };
  select.onchange = () => run('select', { id: select.value });
  for (const i of root.querySelectorAll<HTMLInputElement>('[data-key]')) {
    i.oninput = () => {
      i.previousElementSibling!.textContent = +(i.valueAsNumber * 100).toFixed(1) + ' cm';
    };
    i.onchange = () => run('setHull', { [i.dataset.key!]: i.valueAsNumber });
  }
  const input = get<HTMLInputElement>('input[type=file]');
  input.onchange = () => {
    const f = input.files?.[0];
    if (!f) return;
    input.value = '';
    host.addTrayFile(f);
    if (/\.json$/i.test(f.name))
      void f
        .text()
        .then((t) => run('loadFlight', { document: JSON.parse(t) }))
        .catch(fail);
    else run('loadTray');
  };
  gizmo.addEventListener('mouseUp', () => {
    const m = gizmo.object,
      e = history.current.entries.find((e) => e.id === selected);
    if (!m || !e) return;
    const [x, y, z] = m.scale.toArray().map((v) => Math.max(0.01, Math.abs(v)));
    const scale =
      e.kind === 'box'
        ? [x, y, z]
        : e.kind === 'sphere'
          ? [Math.max(x, y, z), 1, 1]
          : e.kind === 'capsule'
            ? [Math.max(y, z), x, 1]
            : [Math.max(x, z), y, 1];
    run('transform', {
      position: m.position.toArray(),
      rotation: m.quaternion.toArray(),
      dimensions: e.dimensions.map((v, i) => v * scale[i]),
    });
  });
  const start = new T.Vector2(),
    ray = new T.Raycaster();
  let dragging = false;
  canvas.onpointerdown = (e) => {
    start.set(e.clientX, e.clientY);
    dragging = !!gizmo.axis;
  };
  canvas.onpointerup = (e) => {
    if (dragging || start.distanceTo(new T.Vector2(e.clientX, e.clientY)) > 4) return;
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(
      new T.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2),
      camera,
    );
    if (patch) {
      ray.params.Points.threshold = 0.05;
      const hit = ray.intersectObjects(shell.children)[0] ?? ray.intersectObjects(model.children)[0];
      if (!hit) {
        fail('Select a surface');
        return;
      }
      patch.push(hit.point.toArray());
      if (patch.length === 3) {
        const points = patch;
        patch = null;
        refresh();
        run('addPane', { points });
      } else refresh();
    } else run('select', { id: ray.intersectObjects(edits.children)[0]?.object.name ?? '' });
  };
  // File Tray "Open in Colliders": the handed-off file is already at the front of the tray.
  const handoff = host.takeHandoff?.();
  if (handoff && /\.(ply|splat)$/i.test(handoff.name)) run('loadTray');
  else if (handoff && /flight.*\.json$/i.test(handoff.name))
    void registry
      .run('loadDemo')
      .then(() => registry.run('loadFlight'))
      .catch(fail);
  else run('loadDemo');
  return () => {
    disposed = true;
    unregister();
    resize.disconnect();
    orbit.dispose();
    gizmo.dispose();
    grid.dispose();
    [model, shell, edits, markers, picks].forEach(clear);
    renderer.dispose();
    root.replaceChildren();
  };
}
