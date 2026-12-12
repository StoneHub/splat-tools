# splat-tools Agent Instructions

Canonical repo rules for every interactive harness working in `splat-tools` (`tools.monroes.space`).

## Architecture Invariants

1. **Keep the hub shell thin (`<= 20 KB` raw entry JS+CSS).** Never eagerly import `tools/*` or `playcanvas` in `apps/hub`. Every tool route MUST load via dynamic `import()`.
2. **Keep `packages/contracts` and `packages/io` pure TypeScript with zero DOM or renderer dependencies.** They must run identically in Node tests, Web Workers, browsers, and future CLI/Splats Lab bridges.
3. **Local-only file processing with minimal site analytics.** Splat files and session data remain local in browser memory and are never uploaded. `tools.monroes.space` uses edge-injected Cloudflare Web Analytics for aggregate page views only; keep CSP minimally scoped to it and never add duplicate trackers or send file names, file contents, URL secrets, or personal data.
4. **Every user action in a tool belongs on its typed command bus** (`ToolCommandRegistry`), so humans, Playwright, and WebMCP agents share one deterministic surface.
5. **Stream large PLYs in bounded chunks** and always rotate Spherical Harmonics (`f_rest_*`) via exact Wigner-D matrices when rotating Gaussians.
6. **Verify locally before handoff:** `npm test`, `npm run build`, and `npm run size`.
