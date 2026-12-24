# splat-tools (`tools.monroes.space`)

Local-first browser tools for 3D Gaussian splats: thin ~20 KB hub shell + route-level lazy-loaded standalone tools (`/inspect`, `/merge`, `/sky`, `/colliders`, `/flight`, `/play`) backed by shared pure-TypeScript packages.

See [docs/ARCHITECTURE_AND_UX_SPEC.md](docs/ARCHITECTURE_AND_UX_SPEC.md) for the full architecture, UX fixes over `splat-align-workbench` v1, `splat-flight` integration, and Cloudflare deploy/redirect plan.

## Workspace Layout

- `packages/contracts` (`@splat-tools/contracts`): Typed schemas & validators for `alignment-session.json` v2, `flight.json` v1, and the Agent/WebMCP command contract. Zero DOM deps.
- `packages/io` (`@splat-tools/io`): Streaming/chunked PLY reader/writer, Wigner-D SH rotation (`l=1..3`), Umeyama/Kabsch Sim3 solver, trimmed ICP refine, and SOG header inspector. Zero DOM deps.
- `packages/viewer` (`@splat-tools/viewer`): Consistent PlayCanvas/headless viewer adapter contract + 2D XZ minimap projection.
- `tools/merge` (`@splat-tools/merge`): `/merge` v2 — Align & Merge workbench (lazy-loaded).
- `tools/flight` (`@splat-tools/flight`): `/flight` — Flight Studio `.flight.json` validator & host bridge (lazy-loaded).
- `tools/flight-cli` (`@splat-tools/flight-cli`): Node CLI and local editors that check a flight and record it frame by frame to MP4/WebM. Not part of the website bundle. See its [README](tools/flight-cli/README.md).
- `tools/inspect` (`@splat-tools/inspect`): `/inspect` — Zero-WebGL PLY/SOG header & SH inspector (lazy-loaded).
- `tools/play`: WebGPU Stage, Cloth and Squish with a shared NeDO runtime. Add `?perf=1` to `/play` or `/flight` for frame and sort timings, or `?aa=1` to force antialiasing on a high-density display.
- `tools/colliders`: Edit a collision shell, patch glass or place shapes. Save to Tray, then pick Play or Flight under "Open in" in the Tray popover. Download the JSON to retain it after closing the page.
- `packages/ui` (`@splat-tools/ui`): Shared tool chrome (stage, HUD, rail, readout, File Tray marker). Loaded lazily; never imported by the hub entry.
- `apps/hub` (`@splat-tools/hub`): Thin hub shell + shared in-memory File Tray + SPA router.

## Commands

```sh
npm install
npm test
npm run build
npm run size
npm run dev
```

## Privacy & Analytics

- Splat files and tool workflows stay 100% local in browser memory and are never uploaded.
- Aggregate page-view analytics on `tools.monroes.space` use edge-injected Cloudflare Web Analytics under a minimally scoped CSP; no file names, file contents, URL secrets, or personal data are collected.
