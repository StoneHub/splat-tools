# splat-tools (`tools.monroes.space`)

Local-first browser tools for 3D Gaussian splats: thin ~20 KB hub shell + route-level lazy-loaded standalone tools (`/merge`, `/flight`, `/inspect`) backed by shared pure-TypeScript packages.

See [docs/ARCHITECTURE_AND_UX_SPEC.md](docs/ARCHITECTURE_AND_UX_SPEC.md) for the full architecture, UX fixes over `splat-align-workbench` v1, `splat-flight` integration, and Cloudflare deploy/redirect plan.

## Workspace Layout

- `packages/contracts` (`@splat-tools/contracts`): Typed schemas & validators for `alignment-session.json` v2, `flight.json` v1, and the Agent/WebMCP command contract. Zero DOM deps.
- `packages/io` (`@splat-tools/io`): Streaming/chunked PLY reader/writer, Wigner-D SH rotation (`l=1..3`), Umeyama/Kabsch Sim3 solver, trimmed ICP refine, and SOG header inspector. Zero DOM deps.
- `packages/viewer` (`@splat-tools/viewer`): Consistent PlayCanvas/headless viewer adapter contract + 2D XZ minimap projection.
- `tools/merge` (`@splat-tools/merge`): `/merge` v2 — Align & Merge workbench (lazy-loaded).
- `tools/flight` (`@splat-tools/flight`): `/flight` — Flight Studio `.flight.json` validator & host bridge (lazy-loaded).
- `tools/inspect` (`@splat-tools/inspect`): `/inspect` — Zero-WebGL PLY/SOG header & SH inspector (lazy-loaded).
- `apps/hub` (`@splat-tools/hub`): Thin hub shell + shared in-memory File Tray + SPA router.

## Commands

```sh
npm install
npm test
npm run build
npm run size
npm run dev
```

## Privacy Baseline

- 100% local processing in browser memory.
- Zero always-on analytics, telemetry, or third-party scripts.
