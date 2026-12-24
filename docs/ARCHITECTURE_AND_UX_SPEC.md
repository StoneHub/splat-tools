# `tools.monroes.space` (`splat-tools`) — Architecture & UX Spec

> **Status:** Approved Option 3 baseline (Monroe, 2026-12-10)
> **Scope:** Thin ~20 KB hub shell + route-level lazy-loaded standalone tools (`/merge` v2, `/flight`, `/inspect`) + shared headless pure-TS packages.
> **Non-goals:** Do not duplicate `monroes.space` (3D gallery), `splatsviewer.com` (native Apple apps), or PlayCanvas SuperSplat Editor.

---

## 1. Product Boundaries & Site Map

| Property | Owner / Repo | Role |
| --- | --- | --- |
| **`monroes.space`** | `StoneHub/monroe.space` | Pure, fast 3D Gaussian splat gallery (zero workbench UI). Links to Tools & Native App. |
| **`tools.monroes.space`** | `StoneHub/splat-tools` *(this repo)* | Local-first browser utilities: `/merge` (Align & Merge v2), `/flight` (Flight Studio), `/inspect` (Inspector & Converter). |
| **`splatsviewer.com`** | `benwilliams0540/Splats` | Native Apple apps (**Splats Viewer** + **Splats Lab**) for 10M+ splats, COLMAP, Brush training, Metal rendering. |
| **`merge.monroes.space`** | Redirect → `tools.monroes.space/merge` | Legacy v1 URL preserved via HTTP 301 redirect once v2 launches. `splat-align-workbench` remains frozen as v1 archive. |

### Privacy & Analytics Baseline
- **Local-only file processing.** Splat files stay in browser memory / `File` handles / OPFS; never uploaded to a server.
- **Minimal cookie-free site analytics.** `tools.monroes.space` uses Cloudflare Web Analytics (edge-injected; do not add a duplicate client-side tracker) for aggregate page views only — never file names, file contents, URL secrets, or personal data.
- **Minimally scoped CSP** (`script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com`; `connect-src 'self' blob: https://cloudflareinsights.com`; `img-src 'self' blob: data:`) permits only same-origin assets and the Cloudflare Web Analytics beacon.

---

## 2. Repository & Workspace Layout

`splat-tools` uses standard workspaces (`npm` workspaces today, `pnpm`-compatible layout) with strict unidirectional dependencies: `apps/hub` → `tools/*` (lazy-loaded) → `packages/*` (pure TypeScript, zero UI framework lock-in).

```text
splat-tools/
├── package.json                  # npm/pnpm workspace root (zero global deps)
├── tsconfig.base.json            # strict ESM TypeScript config + path aliases
├── wrangler.jsonc                # Cloudflare Workers Static Assets deploy config
├── docs/
│   └── ARCHITECTURE_AND_UX_SPEC.md
├── infra/
│   └── redirect-worker.ts        # 301 redirector for merge./flight.monroes.space
├── packages/
│   ├── contracts/                # @splat-tools/contracts (pure TS, zero deps)
│   │   ├── alignment-session.ts  # alignment-session.json v2 schema + v1 migration + validator
│   │   ├── flight.ts             # flight.json v1 schema + validator (matches splat-flight)
│   │   └── commands.ts           # uniform Agent / WebMCP command bus contract
│   ├── io/                       # @splat-tools/io (pure TS, Web + Node, zero DOM)
│   │   ├── sim3.ts               # Umeyama/Kabsch Sim3 solver + mat3/quat math
│   │   ├── icp.ts                # Trimmed point-to-point ICP fine alignment
│   │   ├── sh.ts                 # Wigner-D SH rotation (bands l=1, 2, 3) for f_rest_0..44
│   │   ├── plyStream.ts          # Chunked PLY header/vertex reader + streaming SH-rotated merger
│   │   ├── sog.ts                # SOG container/meta.json header inspector
│   │   └── synthetic.ts          # Deterministic 3DGS PLY fixture generator (with SH)
│   ├── viewer/                   # @splat-tools/viewer (camera, picking, minimap, adapter)
│   │   ├── adapter.ts            # SplatViewerAdapter contract (single, inset, overlay, pick)
│   │   ├── inMemory.ts           # Deterministic headless viewer for replay tests
│   │   ├── minimap.ts            # 2D top-down XZ projection + hit testing
│   │   └── playcanvas.ts         # Lazy PlayCanvas adapter factory (never in hub bundle)
│   └── ui/                       # @splat-tools/ui — shared tool chrome (lazy `ui-chrome` chunk)
│       ├── chrome.css            # Stage, HUD, rail, readout, button and File Tray marker styles
│       └── index.ts              # railInset(): centre a view in the area the rail leaves visible
├── tools/
│   ├── merge/                    # @splat-tools/merge — /merge v2 (lazy chunk)
│   │   ├── controller.ts         # Replayable MergeController (Undo/Redo, Sim3, ICP, chunked export)
│   │   ├── commands.ts           # Agent/WebMCP commands (window.splatTools.merge)
│   │   └── ui.ts                 # Dual-view / Overlay + XZ minimap + landmark panel
│   ├── flight/                   # @splat-tools/flight — /flight adapter (lazy chunk)
│   │   └── ui.ts                 # .flight.json validator + Flight Studio host bridge
│   ├── flight-cli/               # @splat-tools/flight-cli — Node recorder + local editors (formerly splat-flight)
│   ├── inspect/                  # @splat-tools/inspect — /inspect (zero-WebGL lazy chunk)
│   │   └── ui.ts                 # Instant PLY/SOG header, SH degree, bounds & opacity audit
│   ├── sky/                      # /sky — Fix Sky dome + floater prune (lazy chunk)
│   ├── colliders/                # /colliders — collision shell editor (lazy chunk)
│   └── play/                     # /play — WebGPU Stage, Cloth and Squish (lazy chunk)
└── apps/
    └── hub/                      # tools.monroes.space thin shell (~20 KB raw / <8 KB gz)
        ├── index.html
        ├── vite.config.ts        # Route-level manualChunks isolation
        └── src/
            ├── main.ts           # History router + dynamic import() loader + bar + Tray button
            ├── fileTray.ts       # Shared in-memory File handle store across tools
            ├── trayKinds.ts      # File kind by name + which tools can open each kind
            ├── trayPanel.ts      # Lazy `tray-panel` chunk: popover, "Open in", hub command bus
            └── style.css         # Design tokens, bar and home page only
```

### Dependency Rules
1. `packages/contracts` and `packages/io` have **zero DOM and zero PlayCanvas imports** — they run identically in the browser, Web Workers, Node CLIs, and future Splats Lab bridge scripts.
2. `apps/hub` imports **only** lightweight types and lazy `() => import(...)` loaders for `tools/*`. Visiting `/` or `/inspect` must never download `/merge` or PlayCanvas.
3. No tool may import another tool directly; tools pass files via the Hub's `FileTray` and state via `@splat-tools/contracts` JSON documents.
4. Tool chrome comes from `@splat-tools/ui`. Tools and the lazy tray panel import it; the hub entry never does, so it stays out of the shell budget.

### Shell, Chrome & File Tray

Every tool route fills the viewport under a 44 px bar. Tools appear in workflow order: Inspect, Merge, Sky, Colliders, Flight, Play.

**Chrome classes (`packages/ui/src/chrome.css`).** A tool root is `.ui.ui-stage`. Inside it:

| Class | Role |
| --- | --- |
| `.ui-view` | The 3D canvas, full-bleed |
| `.ui-hud` + `.ui-group.glass` | Floating button capsules, top left |
| `.ui-rail.glass` | Floating panel, right. Add `.has-rail` to the stage; add `.rail-docked` when the view must not run under it (`/merge`) |
| `.ui-readout.glass` | One-line status, bottom left |
| `.ui-label`, `.ui-row`, `.ui-slider` | Rail section heading, button row, labelled range input |
| `.tray-io` | Amber tray glyph on any control that reads from or writes to the File Tray |

Below 760 px the view stacks above the rail and the HUD becomes one swipeable row. Labels name the function only; tools carry no explanatory copy.

**File Tray.** The bar's Tray button shows the file count and opens a popover listing each file with its kind, size, a remove button and "Open in" links for the tools that accept that kind (`TRAY_TARGETS` in `trayKinds.ts`). Adding a file from any tool or by dropping it anywhere on the page opens the popover briefly with only the new file, so a save in `/colliders` offers Play and Flight in place. Files are identified by name and size, newest first, and live only in page memory.

**Handoff.** "Open in" moves the file to the front of the tray, navigates, and passes it to the target tool through `host.takeHandoff()`. The tool loads it on mount; the handoff is consumed once and dropped if the user navigates elsewhere.

**Hub commands.** `window.splatTools.hub` exposes `list_tray`, `open_in { name, tool }`, `remove_file { name }` and `clear_tray`. `open_in` rejects a tool that cannot open that kind.

### Splat Rendering & Timings

`/play` and `/flight` draw splats with three.js `WebGPURenderer` through two pipelines in `tools/play/src`.

| Splats | Used by | Data | Sort |
| --- | --- | --- | --- |
| Static (`splat/WebGPUSplatMesh.ts`) | Stage, `/flight` | One float texture written once per scene (`splatDataTexture.ts`), three texels per splat | CPU counting sort in a Web Worker (`SplatDepthSorter.ts`); a re-sort uploads one `uint32` per splat |
| Deforming (`runtime/gpuSplatPipeline.ts`) | Cloth, Squish | GPU buffers a simulation writes every frame | GPU bitonic sort and gather, every frame |

The static pipeline also runs on the WebGL2 fallback. Its draw order follows the camera a frame or two behind, because the worker answers asynchronously. The first sort of a scene, forced sorts, and browsers without workers sort on the main thread.

**Antialiasing.** The WebGPU renderer uses 4x MSAA only when it draws below 1.5 device pixels per CSS pixel on a desktop GPU (`runtime/antialias.ts`). On denser displays it is off: multisampling every overlapping splat roughly halved the frame rate, and splats have no hard edges to smooth. Mesh edges and one-pixel lines (poles, grids, collider wireframes) are slightly stepped without it. `?aa=1` and `?aa=0` force it on or off, and `getPerf` reports the choice as `msaaSamples`. The WebGL2 fallback never antialiases.

**Timings.** Both tools collect frame, CPU, sort and GPU pass times (`runtime/framePerf.ts`).

- `?perf=1` shows them in the status line and turns on GPU timestamp queries.
- Commands: `getPerf`, `resetPerf`, `setPerfReadout { enabled }`, and in `/play` `setAutoOrbit { enabled, speed }`.
- `node scripts/perf-baseline.mjs <origin> [--scan <file>]` runs Stage, Cloth, Squish and `/flight` with a moving camera and prints a table; `--aa 0|1` and `--dpr <n>` set antialiasing and pixel density. It needs Playwright, which this repo does not depend on. Run it on both revisions when changing a renderer.

GPU draw time from timestamp queries overstates the cost when frames queue up. The frame interval with the frame-rate cap off is the number to compare.

---

## 3. `/merge` v2 UX & Architecture Fixes over v1

### Why v1 (`splat-align-workbench`) Felt Clunky

| Pain Point in v1 | Impact on Humans | Impact on Agents |
| --- | --- | --- |
| **3 simultaneous WebGL canvases** (`target`, `source`, `overlay`) | Heavy VRAM/GPU load; frame drops on 2–5M splat scenes; cramped screen layout. | Slow/flaky Playwright renders; hard to capture clean visual checks. |
| **Manual sidebar pick-arming loop** | Click sidebar "Pick Target A" → click canvas → click source → return to sidebar for B; no undo/redo or shortcuts. | Brittle DOM selectors; no programmatic command API. |
| **Zero spatial overview** | Easy to lose orientation when orbiting inside two unaligned splats with arbitrary Y-up/Y-down flips. | No compact geometric summary of where landmarks sit relative to scene bounds. |
| **Sim3-only (no ICP refinement)** | Fuzzy splat edge clicks leave 2–10 cm drift; users endlessly re-pick points. | No automated fine-convergence pass after rough landmark correspondence. |
| **Whole-file `ArrayBuffer` export & no SH rotation (`#7`)** | 3× RAM peak (OOMs on >300 MB PLYs); crashes on mismatched SH schemas; view-dependent colors break after rotation. | Unusable on real multi-million splat Drone+Phone captures. |
| **Write-only `session.json` & baked-in analytics (`#8`)** | Cannot save work-in-progress and resume later; unnecessary tracking code in core controller. | Cannot pass a session JSON to/from CLI, Splats Lab, or replay an alignment deterministically. |

### Exact `/merge` v2 Fixes

1. **Max 2 Active Viewports (Never 3):**
   - **Pick Mode (default):** Split Target | Source dual-view with linked/independent camera toggle and synchronized FOV.
   - **Preview Mode:** Single full-bleed Overlay viewport (Target + transformed Source with opacity slider, split-wipe/tint toggle, and 3D residual vectors). Switching modes reuses the viewer context instead of spawning a third WebGL context.
2. **Always-On 2D Top-Down XZ Minimap:**
   - Renders opacity-filtered subsampled centroids (~25k–50k points) in XZ (Y-up flight world) with zero WebGL overhead.
   - Shows live landmark pins (`A, B, C...`), post-solve source footprint overlay, and residual error whiskers so users immediately see scale/heading flips before exporting.
3. **Frictionless Landmark Picking + Undo/Redo:**
   - Auto-advance cursor: picking Target `A` automatically arms Source `A`, then advances to Target `B` (press `Esc` to disarm, `⌘Z`/`⇧⌘Z` to undo/redo, `1–9` to jump to pair).
   - Automatic outlier highlighting (`residual > max(0.05, 2.5 * rmse)`) with one-click toggle-off to test impact on RMSE.
4. **One-Click Trimmed ICP Refinement:**
   - Runs pure-TS point-to-point trimmed ICP (`@splat-tools/io/icp`) seeded by the Sim3 solve over dense/opaque splat samples (e.g., top 75% inlier trim fraction, max 20 iterations).
   - Displays exact before/after RMSE delta and supports instant revert to pure landmark Sim3.
5. **Streaming/Chunked PLY Export + Full Wigner-D SH Rotation (Closes `#7`):**
   - Header parsed from a 64 KB slice (`File.slice(0, 65536)`).
   - Vertices transformed and streamed in bounded chunks (`65,536` vertices/chunk ≈ 16 MB peak) into `Blob` parts or `FileSystemWritableFileStream` (when supported).
   - Rotates positions `(x, y, z)`, normals `(nx, ny, nz)` if present, log-scales `scale_0..2` (`+ ln(s)`), quaternions `rot_0..3`, **and Spherical Harmonics `f_rest_0..44` via exact Wigner-D matrices for bands $l=1, 2, 3$**.
   - **Schema Normalization:** When Target and Source have different SH degrees (e.g., Target SH3 + Source SH0), merges into the requested target SH degree (zero-padding missing bands or truncating higher bands) instead of throwing.
   - **`.sog` Roadmap:** `@splat-tools/io/sog` inspects `.sog` / `meta.json` headers now; Phase 2 adds Worker-based `.sog` decode/re-encode so users can align `.sog` files directly.
6. **First-Class Agent & Splats Lab Contract:**
   - **Bidirectional `alignment-session.json` v2:** Export AND import/replay sessions across browser `/merge`, Node CLI, and Splats Lab. Includes source/target fingerprints (vertex count, SH degree, bounds, optional SHA-256 of header+sample), coordinate convention, landmarks, coarse Sim3, optional ICP-refined Sim3, per-pair residuals, and provenance.
   - **Unified Command Bus (`window.splatTools.merge.run(name, args)` + WebMCP):** Mirrors `splat-flight/studio/commands.mjs`. Every UI button, keyboard shortcut, and agent tool call executes the exact same validated command (`get_state`, `load_synthetic`, `set_landmark`, `toggle_landmark`, `solve`, `refine_icp`, `import_session`, `export_session`, `undo`, `redo`, `set_view_mode`).

---

## 4. Plugging `splat-flight` into `/flight` Without Duplicating PlayCanvas

`splat-flight` already has a remarkably clean split between pure math (`src/scene/scene.mjs`, `src/path/compile.mjs`, `src/path/fit.mjs`, `src/check/check.mjs`), a command layer (`studio/commands.mjs` + `studio/webmcp.mjs`), and a live PlayCanvas monitor (`studio/monitor.mjs`).

### Integration Architecture
1. **Single Contract (`@splat-tools/contracts/flight`):**
   - Formalizes `flight.json` v1 (exact parity with `splat-flight/docs/contracts.md`: `version: 1`, `duration`, `fps`, `size`, `fov`, `track.points | track.circle`, `height`, `look` (`ahead | subject | keys`), `speed.slow`, `emptyBackground`, `limits`, and `_`-prefixed note keys).
   - Both `/flight` in the browser, `splat-flight` CLI, and native **Splats Lab** (`Splats#192`) validate against this exact contract.
2. **Single Viewer Layer (`@splat-tools/viewer`):**
   - Extracts the common PlayCanvas / SuperSplat viewer lifecycle from `splat-align-workbench`'s `PlayCanvasSplatViewer` and `splat-flight`'s `studio/monitor.mjs`:
     - Canonical **Y-up flight world** (`flip: [-1, -1, 1]` default for standard Y-down 3DGS PLYs).
     - **Idle-no-draw** loop (zero GPU burn when camera is stationary).
     - **Retina pixel-ratio capping** during camera motion (`moving: 1.5, still: 2.0, movingPixels: 1.75M`).
     - **Single-copy multi-view / inset support** (`createInset` for Flight Studio's 3D overview + camera PiP, and `/merge`'s overlay/split modes).
     - **Unified camera controls** (`WASD + QE`, mouse orbit/pan, scroll zoom, Shift boost, gamepad).
3. **Zero-Reupload Handoff via Hub File Tray:**
   - Drop a local `.ply` or `.sog` into `tools.monroes.space` once → inspect in `/inspect` → align & export in `/merge` → open directly in `/flight` to author a `.flight.json` loop → hand `.flight.json` to `splat-flight record` or Splats Lab for high-res video encoding.
4. **Graduated Migration Path for `splat-flight`:**
   - Phase A *(now)*: `/flight` route validates/previews `.flight.json` files and links to the live Bridge beta.
   - Done 2026-12-23: the whole `splat-flight` repo now lives in `tools/flight-cli`; `splat-flight` paths in this document mean that folder.
   - Phase B *(next milestone)*: Move `splat-flight`'s pure `src/path/*`, `src/check/*`, `src/scene/*` and `studio/*` UI into `tools/flight` powered by `@splat-tools/viewer`, while `splat-flight`'s Node CLI imports the same pure modules (zero fork drift).

---

## 5. Cloudflare Hosting, Redirects & Headers Plan

### Hosting: Cloudflare Workers Static Assets (`tools.monroes.space`)
Using the same zero-maintenance static-assets model already proven in `splat-flight/wrangler.jsonc`:

- **Worker / Project name:** `splat-tools`
- **Custom Domain:** `tools.monroes.space` (Cloudflare DNS CNAME/Worker route)
- **Assets directory:** `./apps/hub/dist`
- **SPA fallback:** `not_found_handling: "single-page-application"` so `/merge`, `/flight`, and `/inspect` deep links serve `index.html` cleanly with HTTP 200.
- **Caching:**
  - `/assets/*` (content-hashed Vite chunks): `Cache-Control: public, max-age=31536000, immutable`
  - `/index.html`: `Cache-Control: public, max-age=0, must-revalidate`
- **Security & WASM Threading Headers (`apps/hub/public/_headers`):**
  - `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' blob: https://cloudflareinsights.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'`
  - `Cross-Origin-Opener-Policy: same-origin`
  - `Cross-Origin-Embedder-Policy: require-corp` *(enables `SharedArrayBuffer` for future multi-threaded WASM `.sog`/`.spz` codecs)*
  - `Referrer-Policy: no-referrer`

### Domain Redirects (Zero Broken Links)
Implemented either as Cloudflare Bulk/Single Redirect Rules on the `monroes.space` zone (preferred — zero Worker invocations) or via `infra/redirect-worker.ts`:

| Incoming Pattern | Status | Destination |
| --- | --- | --- |
| `https://merge.monroes.space/*` | `301` | `https://tools.monroes.space/merge/$1` *(preserving query string)* |
| `https://flight.monroes.space/*` | `301` | `https://tools.monroes.space/flight/$1` |
| `https://monroes.space/merge` | `301` | `https://tools.monroes.space/merge` |
| `https://monroes.space/tools` | `301` | `https://tools.monroes.space/` |

### Cutover Sequence (When Monroe Approves)
1. Deploy `splat-tools` to `tools.monroes.space` first; verify `/`, `/merge`, `/flight`, `/inspect` and bundle budgets in a real browser.
2. Add the Cloudflare Redirect Rule for `merge.monroes.space/*` → `tools.monroes.space/merge`.
3. Add a subtle `Tools` nav link on `monroes.space` pointing to `https://tools.monroes.space`.
4. Archive `StoneHub/splat-align-workbench` with a README pointer to `tools.monroes.space/merge`.
