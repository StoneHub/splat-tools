/// <reference types="vite/client" />
/// <reference types="@webgpu/types" />
import { describe, expect, it, vi } from 'vitest';
import { ClothPresets, createClothGrid, createWorld } from 'nedo-web-sim';
import nedoBundleRaw from '../../../../node_modules/nedo-web-sim/dist/index.js?raw';
import {
  bytesToBase64,
  queryPointClearance,
  validateColliderDocument,
  type ColliderDocumentV1
} from '@splat-tools/contracts';
import { decodeDataUriBytes, loadSameOriginNedoWeights } from './nedoWeights';
import { rewriteAtomicAddCasToExchange } from './safariWebGpuPatch';
import {
  buildOrientedPaneFromPoints,
  createSr22GlassPane,
  MANUAL_PANE_TAG,
  SR22_GLASS_PRESETS
} from './manualPanes';
import { DEFAULT_GAP_FILL_RADIUS_METERS } from '@splat-tools/io';
import { parseDotSplat } from '../splat/loaders';
import sr22SplatDataUri from '../../../../apps/hub/public/demos/sr-22.splat?url&inline';
import { ProxyColliderSystem } from './ProxyColliderSystem';

function meanClothY(positions: Float32Array): number {
  let sum = 0;
  const count = positions.length / 3;
  for (let i = 1; i < positions.length; i += 3) {
    sum += positions[i];
  }
  return sum / Math.max(1, count);
}

function minClothY(positions: Float32Array): number {
  let min = Infinity;
  for (let i = 1; i < positions.length; i += 3) {
    if (positions[i] < min) min = positions[i];
  }
  return min;
}

describe('@splat-tools/play — CSP-safe weights & Safari shim', () => {
  it('decodes embedded data: URIs synchronously without calling fetch()', async () => {
    const payload = new Uint8Array([0x4e, 0x45, 0x44, 0x57, 1, 2, 3, 4]);
    const dataUri = `data:application/octet-stream;base64,${bytesToBase64(payload)}`;

    expect(Array.from(decodeDataUriBytes(dataUri))).toEqual(Array.from(payload));

    const fetchSpy = vi.fn();
    const resolved = await loadSameOriginNedoWeights(undefined, {
      precision: 'fp32',
      fp32Url: dataUri,
      fetchImpl: fetchSpy as unknown as typeof fetch
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(resolved.source).toBe('inline-base64-decode');
    expect(Array.from(resolved.bytes)).toEqual(Array.from(payload));
  });

  it('fetches same-origin binary .nedw assets with credentials=same-origin and selects f16 when supported', async () => {
    const fakeBytes = new Uint8Array([10, 20, 30, 40]);
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => fakeBytes.buffer
    });
    const fakeDevice = {
      features: new Set(['shader-f16'])
    } as unknown as GPUDevice;

    const resolved = await loadSameOriginNedoWeights(fakeDevice, {
      precision: 'auto',
      fp16Url: '/assets/nedo-2026-12-05.fp16.nedw',
      fp32Url: '/assets/nedo-2026-12-05.fp32.nedw',
      fetchImpl: fetchSpy as unknown as typeof fetch
    });

    expect(fetchSpy).toHaveBeenCalledWith('/assets/nedo-2026-12-05.fp16.nedw', {
      credentials: 'same-origin'
    });
    expect(resolved.precision).toBe('f16');
    expect(resolved.source).toBe('same-origin-fetch');
    expect(Array.from(resolved.bytes)).toEqual([10, 20, 30, 40]);
  });

  it('rewrites all 20 atomicCompareExchangeWeak float-add loops in nedo-web-sim@0.5.0 for Safari', () => {
    // Unescape JS string literals so we inspect the exact WGSL text passed to createShaderModule
    const unescaped = nedoBundleRaw.replace(/\\n/g, '\n');
    const before = (unescaped.match(/atomicCompareExchangeWeak/g) || []).length;
    expect(before).toBe(20);

    const rewritten = rewriteAtomicAddCasToExchange(unescaped);
    const after = (rewritten.match(/atomicCompareExchangeWeak/g) || []).length;
    expect(after).toBe(0);
    expect(rewritten).toContain('atomicExchange(&gradU32[slot], 0u)');
  });
});

describe('@splat-tools/play — SR-22 reversible manual glass pane patching & collision proof', () => {
  it('builds a valid oriented glass pane from 3 non-collinear points and rejects degenerate points', () => {
    const pane = buildOrientedPaneFromPoints(
      [0.08, 1.24, 0.45],
      [0.43, 0.89, 0.45],
      [0.08, 1.24, 0.94],
      { id: 'pane-test', label: 'Test Glass Pane' }
    );
    expect(pane.kind).toBe('box');
    expect(pane.rotation).toHaveLength(4);
    expect(pane.receivesShadow).toBe(false);
    expect(pane.occludesFloorShadow).toBe(false);
    expect(pane.tags).toContain(MANUAL_PANE_TAG);

    const doc: ColliderDocumentV1 = { version: 1, name: 'pane-check', colliders: [pane] };
    expect(validateColliderDocument(doc).ok).toBe(true);

    expect(() =>
      buildOrientedPaneFromPoints([0, 0, 0], [0.005, 0, 0], [0, 1, 0], {
        id: 'bad',
        label: 'Bad'
      })
    ).toThrow();
  });

  it('proves cloth collides on patched SR-22 door glass, passes through unpatched window, leaves open doorway passable, and survives colliders.json roundtrip', async () => {
    const runDrop = async (
      setupProxies: (proxies: ProxyColliderSystem) => void,
      dropCenter: [number, number, number],
      substeps = 95
    ): Promise<{ meanY: number; minY: number; exported: ColliderDocumentV1 }> => {
      const world = await createWorld({
        backend: 'cpu-ref',
        fixedDt: 1 / 240,
        solverIterations: 4,
        contact: {
          dat: true,
          selfContact: false,
          analyticSurfaceContact: true
        }
      });
      try {
        const proxies = new ProxyColliderSystem(world);
        proxies.addProxy({
          id: 'floor',
          label: 'Grass Strip (Plane)',
          kind: 'plane',
          position: [0, 0, 0],
          rotationY: 0,
          dimensions: [14, 0, 14],
          friction: 0.82,
          locked: true
        });
        setupProxies(proxies);

        const grid = createClothGrid({
          width: 0.22,
          height: 0.22,
          segmentsX: 4,
          segmentsY: 4,
          center: dropCenter
        });
        const cloth = world.addCloth({
          positions: grid.positions,
          triangles: grid.triangles,
          material: ClothPresets.silk
        });

        world.step(substeps);
        const pos = await cloth.readPositions();
        const exported = proxies.exportColliderDocument('sr22-glass-test', 'sr-22.splat');
        proxies.dispose();
        return { meanY: meanClothY(pos), minY: minClothY(pos), exported };
      } finally {
        world.dispose();
      }
    };

    const rightDoorWindowDrop: [number, number, number] = [0.25, 1.15, 0.70];
    const openRightDoorwayDrop: [number, number, number] = [0.22, 0.74, 0.70];

    // 1. UNPATCHED right gullwing door window: cloth drops straight through aperture
    const unpatched = await runDrop(() => {}, rightDoorWindowDrop);
    expect(unpatched.meanY).toBeLessThan(0.55);

    // 2. PATCHED right gullwing door window: cloth collides and is caught on the tilted glass pane (~y = 1.07)
    const patched = await runDrop((proxies) => {
      proxies.addManualPane(createSr22GlassPane('right-door'));
      proxies.addManualPane(createSr22GlassPane('left-door'));
      proxies.addManualPane(createSr22GlassPane('windscreen'));
    }, rightDoorWindowDrop);
    expect(patched.meanY).toBeGreaterThan(0.95);
    expect(patched.minY).toBeGreaterThan(0.85);
    expect(patched.meanY - unpatched.meanY).toBeGreaterThan(0.4);

    // 3. OPEN DOORWAY BELOW RAISED DOOR: with all 3 glass panes patched, doorway stays completely passable!
    const clearanceDoc = patched.exported;
    expect(validateColliderDocument(clearanceDoc).ok).toBe(true);
    const rightDoorwayClearance = queryPointClearance([0.22, 0.70, 0.70], clearanceDoc);
    const leftDoorwayClearance = queryPointClearance([-0.56, 0.70, 0.70], clearanceDoc);
    expect(rightDoorwayClearance.clearance).toBeGreaterThan(0.1);
    expect(leftDoorwayClearance.clearance).toBeGreaterThan(0.1);

    const openDoorwayDrop = await runDrop((proxies) => {
      proxies.addManualPane(createSr22GlassPane('right-door'));
      proxies.addManualPane(createSr22GlassPane('left-door'));
      proxies.addManualPane(createSr22GlassPane('windscreen'));
    }, openRightDoorwayDrop);
    // Cloth falls freely through the open doorway (below y = 0.25m, unobstructed by the door glass above!)
    expect(openDoorwayDrop.meanY).toBeLessThan(0.25);

    // 4. COLLIDERS.JSON ROUNDTRIP: serialize -> parse JSON -> importColliderDocument -> re-verify collision!
    const serializedJson = JSON.stringify(patched.exported);
    const reparsed = JSON.parse(serializedJson);
    const roundtripped = await runDrop((proxies) => {
      const imported = proxies.importColliderDocument(reparsed, true);
      expect(imported.ok).toBe(true);
      if (imported.ok) {
        expect(imported.manualPaneCount).toBe(3);
      }
    }, rightDoorWindowDrop);
    expect(roundtripped.meanY).toBeGreaterThan(0.95);
    expect(Math.abs(roundtripped.meanY - patched.meanY)).toBeLessThan(0.02);
  });

  it('supports reversible undo/reset and backward-compatible legacy colliders.json v1 import', async () => {
    const world = await createWorld({ backend: 'cpu-ref' });
    try {
      const proxies = new ProxyColliderSystem(world);
      proxies.addProxy({
        id: 'floor',
        label: 'Floor',
        kind: 'plane',
        position: [0, 0, 0],
        rotationY: 0,
        dimensions: [10, 0, 10],
        friction: 0.7,
        locked: true
      });
      expect(proxies.canUndo()).toBe(false);
      expect(proxies.getManualPanes()).toHaveLength(0);

      // Add 2 panes -> undo 1 -> reset -> undo reset
      proxies.addManualPane(createSr22GlassPane('right-door'));
      proxies.addManualPane(createSr22GlassPane('left-door'));
      expect(proxies.getManualPanes()).toHaveLength(2);
      expect(proxies.canUndo()).toBe(true);

      expect(proxies.undoLastEdit()).toBe(true);
      expect(proxies.getManualPanes()).toHaveLength(1);

      expect(proxies.resetManualPanes()).toBe(1);
      expect(proxies.getManualPanes()).toHaveLength(0);

      expect(proxies.undoLastEdit()).toBe(true);
      expect(proxies.getManualPanes()).toHaveLength(1);

      // Backward-compatible legacy colliders.json v1 (no `rotation` quaternion, no `tags`)
      const legacyV1Doc: ColliderDocumentV1 = {
        version: 1,
        name: 'legacy-stage',
        colliders: [
          {
            id: 'floor',
            label: 'Floor',
            kind: 'plane',
            position: [0, 0, 0],
            rotationY: 0,
            dimensions: [8, 0, 8],
            friction: 0.7,
            locked: true
          },
          {
            id: 'legacy-table',
            label: 'Table',
            kind: 'box',
            position: [0, 0.4, 0],
            rotationY: 0.3,
            dimensions: [0.5, 0.4, 0.4],
            friction: 0.6
          }
        ]
      };
      const importRes = proxies.importColliderDocument(legacyV1Doc, true);
      expect(importRes.ok).toBe(true);
      if (importRes.ok) {
        expect(importRes.colliderCount).toBe(2);
        expect(importRes.manualPaneCount).toBe(0);
      }

      // Even importing JSON is reversible via Undo!
      expect(proxies.undoLastEdit()).toBe(true);
      expect(proxies.getManualPanes()).toHaveLength(1);

      proxies.dispose();
    } finally {
      world.dispose();
    }
  });
});

it('preserves authored panes when resealing but isolates scenes and rejects unembedded meshes', async () => {
  const world = await createWorld({backend:'cpu-ref'});
  const proxies = new ProxyColliderSystem(world);
  try {
    const empty = {count:0,positions:new Float32Array(),opacities:new Float32Array(),scales:new Float32Array()} as Parameters<typeof proxies.loadSr22Proxies>[0];
    proxies.loadSr22Proxies(empty);
    proxies.addManualPane(createSr22GlassPane('right-door'));
    proxies.loadSr22Proxies(empty, .1, true);
    expect(proxies.getManualPanes()).toHaveLength(1);
    expect(proxies.canUndo()).toBe(true);
    const result=proxies.importColliderDocument({version:1,colliders:[{
      id:'external',label:'External',kind:'trimesh',position:[0,0,0],dimensions:[1,1,1],mesh:{uri:'other.bin'}
    }]});
    expect(result.ok).toBe(false);
    expect(proxies.getManualPanes()).toHaveLength(1);
    proxies.loadAutoFittedSplatProxies(empty);
    expect(proxies.getManualPanes()).toHaveLength(0);
    expect(proxies.canUndo()).toBe(false);
  } finally {
    proxies.dispose();
    world.dispose();
  }
});

/** Solid ball of splats that yields a real collision hull. */
function makeSplatBall() {
  const pts: number[] = [];
  for (let x = -0.65; x <= 0.65; x += 0.12) {
    for (let y = -0.65; y <= 0.65; y += 0.12) {
      for (let z = -0.65; z <= 0.65; z += 0.12) {
        if (x * x + y * y + z * z <= 0.65 * 0.65) pts.push(x, 1.2 + y, z);
      }
    }
  }
  const count = pts.length / 3;
  return {
    count,
    positions: Float32Array.from(pts),
    scales: new Float32Array(count * 3).fill(0.08),
    opacities: new Float32Array(count).fill(0.9)
  } as Parameters<ProxyColliderSystem['loadSr22Proxies']>[0];
}

/** Triangle-mesh colliders need the WebGPU backend, so shape bookkeeping uses a stub world. */
function makeStubWorld() {
  return {
    addCollider: vi.fn(() => ({ setTransform() {} })),
    removeCollider: vi.fn(),
    wakeAll() {}
  } as unknown as ConstructorParameters<typeof ProxyColliderSystem>[0];
}

it('keeps the resealed hull when an earlier edit is undone', () => {
  const world = makeStubWorld();
  const proxies = new ProxyColliderSystem(world);
  try {
    const ball = makeSplatBall();
    proxies.loadSr22Proxies(ball);
    const openHull = proxies.getProxy('sr22-hull')!.placement.customTrimesh;
    expect(openHull).toBeDefined();
    proxies.addManualPane(createSr22GlassPane('right-door'));
    proxies.addManualPane(createSr22GlassPane('left-door'));

    proxies.loadSr22Proxies(ball, 0.12, true);
    const sealedHull = proxies.getProxy('sr22-hull')!.placement.customTrimesh;
    expect(sealedHull).not.toBe(openHull);
    expect(proxies.getManualPanes()).toHaveLength(2);

    expect(proxies.undoLastEdit()).toBe(true);
    expect(proxies.getManualPanes()).toHaveLength(1);
    expect(proxies.getProxy('sr22-hull')!.placement.customTrimesh).toBe(sealedHull);
  } finally {
    proxies.dispose();
  }
});

it('releases the previous collider when a shape id is reused', () => {
  const world = makeStubWorld();
  const proxies = new ProxyColliderSystem(world);
  try {
    proxies.loadSr22Proxies(makeSplatBall());
    const shapes = proxies.group.children.length;
    const removeCollider = vi.mocked(world.removeCollider);
    removeCollider.mockClear();
    const box = {
      id: 'floor', label: 'Slab', kind: 'box' as const,
      position: [0, 0.1, 0] as [number, number, number], rotationY: 0,
      dimensions: [2, 0.2, 2] as [number, number, number], friction: 0.6
    };
    proxies.addProxy(box);
    expect(removeCollider).toHaveBeenCalledTimes(1);
    expect(proxies.group.children).toHaveLength(shapes);
    expect(proxies.getProxy('floor')!.placement.kind).toBe('box');
  } finally {
    proxies.dispose();
  }
});

it('closes the SR-22 windows by default and leaves the open doorways passable', () => {
  const file = decodeDataUriBytes(sr22SplatDataUri)!;
  const scene = parseDotSplat(
    file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer,
    'sr-22',
    { normalize: false }
  );
  type V = [number, number, number];
  const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a: V, b: V): V => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
  const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const at = (pos: Float32Array, i: number): V => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
  const rayHits = (o: V, d: V, tMax: number, pos: Float32Array, idx: Uint32Array) => {
    for (let i = 0; i < idx.length; i += 3) {
      const a = at(pos, idx[i]);
      const e1 = sub(at(pos, idx[i + 1]), a);
      const e2 = sub(at(pos, idx[i + 2]), a);
      const p = cross(d, e2);
      const det = dot(e1, p);
      if (Math.abs(det) < 1e-9) continue;
      const s = sub(o, a);
      const u = dot(s, p) / det;
      if (u < 0 || u > 1) continue;
      const q = cross(s, e1);
      const v = dot(d, q) / det;
      if (v < 0 || u + v > 1) continue;
      const t = dot(e2, q) / det;
      if (t >= 0 && t <= tMax) return true;
    }
    return false;
  };
  /** Share of each glass area the shell covers, sampled along the pane normal. */
  const glassCoverage = (pos: Float32Array, idx: Uint32Array) =>
    Object.values(SR22_GLASS_PRESETS).map((cfg) => {
      const e1 = sub(cfg.p1 as V, cfg.p0 as V);
      const e2 = sub(cfg.p2 as V, cfg.p0 as V);
      const c = cross(e1, e2);
      const len = Math.hypot(...c);
      const n: V = [c[0] / len, c[1] / len, c[2] / len];
      let hit = 0;
      for (let i = 0; i < 8; i++) {
        for (let j = 0; j < 8; j++) {
          const u = 0.1 + (0.8 * i) / 7;
          const v = 0.1 + (0.8 * j) / 7;
          const o: V = [0, 1, 2].map((k) => cfg.p0[k] + e1[k] * u + e2[k] * v + n[k] * 0.3) as V;
          if (rayHits(o, [-n[0], -n[1], -n[2]], 0.6, pos, idx)) hit++;
        }
      }
      return hit / 64;
    });

  const proxies = new ProxyColliderSystem(makeStubWorld());
  try {
    proxies.loadSr22Proxies(scene, 0);
    const open = proxies.getProxy('sr22-hull')!.placement.customTrimesh!;
    expect(Math.min(...glassCoverage(open.positions, open.indices))).toBeLessThan(0.5);

    proxies.loadSr22Proxies(scene, DEFAULT_GAP_FILL_RADIUS_METERS);
    const filled = proxies.getProxy('sr22-hull')!.placement.customTrimesh!;
    for (const share of glassCoverage(filled.positions, filled.indices)) {
      expect(share).toBeGreaterThan(0.85);
    }
    // Under each raised gullwing door, a sideways ray at seat height still reaches the cabin.
    expect(rayHits([1.3, 0.7, 0.7], [-1, 0, 0], 1.08, filled.positions, filled.indices)).toBe(false);
    expect(rayHits([-1.7, 0.7, 0.7], [1, 0, 0], 1.14, filled.positions, filled.indices)).toBe(false);
  } finally {
    proxies.dispose();
  }
});

it('falls back from trimesh BVH to analytic SR-22 wing+fuselage colliders on NeDO cpu-ref so Drop Linen lands on the right wing', async () => {
  const world = await createWorld({
    backend: 'cpu-ref',
    fixedDt: 1 / 60,
    maxSubsteps: 1,
    solverIterations: 2,
    gravity: [0, -9.81, 0],
    contact: { dat: true, datGamma: 0.85, selfContact: false, analyticSurfaceContact: true }
  });
  const proxies = new ProxyColliderSystem(world);
  try {
    expect(() => proxies.loadSr22Proxies(makeSplatBall())).not.toThrow();
    const hull = proxies.getProxy('sr22-hull')!;
    expect(hull).toBeDefined();
    expect(hull.collider.type).toBe('capsule');
    expect(hull.extraColliders).toHaveLength(3);

    // Drop a linen sheet directly above the right wing ([1.15, 0.88, 0.46]) and step 60 frames (1.0 s)
    const linenGrid = createClothGrid({
      width: 1.28,
      height: 0.96,
      segmentsX: 8,
      segmentsY: 6,
      center: [1.15, 0.88, 0.46],
      orientation: 'xz'
    });
    const linen = world.addCloth({
      positions: linenGrid.positions,
      triangles: linenGrid.triangles,
      material: ClothPresets.cotton,
      label: 'Right Wing Linen'
    });
    world.step(60);
    const [tel] = await world.readTelemetry();
    // Right wing sits at y ≈ 0.44..0.50 m; linen must stay supported on the wing (not fall to floor y ≈ 0).
    expect(tel.centerOfMass[1]).toBeGreaterThan(0.35);
    expect(tel.aabbMax[1]).toBeGreaterThan(0.42);
    world.removeBody(linen);

    expect(() => proxies.loadAtelierDefaultProxies()).not.toThrow();
    expect(proxies.getProxy('pedestal')).toBeDefined();
    expect(proxies.getProxy('pedestal')!.collider.type).toBe('box');
  } finally {
    proxies.dispose();
    world.dispose();
  }
});
