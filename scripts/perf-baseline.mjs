#!/usr/bin/env node
// Records frame, sort and GPU pass timings for the splat renderers in /play and /flight.
//
//   node scripts/perf-baseline.mjs <origin> [--scan <file.ply>] [--seconds 10] [--out <file.json>]
//                                  [--headed] [--capped] [--only <case,case>] [--aa <0|1>]
//                                  [--dpr <n>]
//
// <origin> is a served build (see "Safari replay" in AGENTS.md), e.g. http://127.0.0.1:8787.
// --scan adds a large-scan run of Stage and /flight. The file is read locally by the page
// and never leaves this machine; its name is not written to the output.
// --aa forces antialiasing off or on (the page's ?aa= switch); without it each page decides.
// --dpr sets device pixels per CSS pixel (default 2).
// Needs Playwright, which is not a dependency of this repo: install it anywhere and point
// PLAYWRIGHT_MODULE at its entry file, or run with it resolvable as "playwright".
//
// Every case opens the page with ?perf=1 and reads the tool's getPerf command.
// The camera moves in every case so static splats re-sort every frame: Stage, Cloth and Squish
// auto-orbit at 0.6° per frame, /flight flies its default path in ride-camera view.

import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const origin = args[0];
if (!origin || origin.startsWith('--')) {
  console.error('usage: node scripts/perf-baseline.mjs <origin> [--scan file] [--seconds n] [--out file] [--headed] [--capped] [--only a,b] [--aa 0|1] [--dpr n]');
  process.exit(2);
}
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const seconds = Number(opt('seconds', '10'));
const scanPath = opt('scan', null);
const outPath = opt('out', null);
const only = opt('only', null)?.split(',');
const capped = flag('capped');
const aa = opt('aa', null);
const dpr = Number(opt('dpr', '2'));

const playwrightEntry = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(playwrightEntry ? pathToFileURL(playwrightEntry).href : 'playwright');

const browser = await chromium.launch({
  headless: !flag('headed'),
  executablePath: process.env.CHROME_PATH || undefined,
  args: [
    '--enable-unsafe-webgpu',
    '--use-angle=metal',
    '--ignore-gpu-blocklist',
    // Full-precision timestamp queries (the default rounds to 0.1 ms).
    '--enable-webgpu-developer-features',
    // Without a frame-rate cap, the frame interval is the real cost of a frame.
    ...(capped ? [] : ['--disable-frame-rate-limit', '--disable-gpu-vsync'])
  ]
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: dpr
});
// Keep the measurement off the analytics endpoints.
await context.route(/cloudflareinsights|posthog/, (route) => route.abort());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(page, tool, command, commandArgs) {
  return page.evaluate(
    ([t, c, a]) => window.splatTools[t].run(c, a),
    [tool, command, commandArgs ?? {}]
  );
}

// Polls from Node: the commands are async, and page.waitForFunction does not await a predicate's promise.
async function waitFor(page, tool, predicate, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const perf = await page
      .evaluate((t) => window.splatTools?.[t]?.run('getPerf') ?? null, tool)
      .catch(() => null);
    if (perf && predicate(perf)) return perf;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeout / 1000} s waiting on ${tool}`);
    await sleep(250);
  }
}

const waitForFrames = (page, tool, minFrames = 30, timeout = 120_000) =>
  waitFor(page, tool, (perf) => perf.frames >= minFrames, timeout);

async function loadScan(page, tool) {
  const before = (await run(page, tool, 'getPerf')).splatCount;
  await page.locator('[data-open-splat]').setInputFiles(scanPath);
  await waitFor(page, tool, (perf) => typeof perf.splatCount === 'number' && perf.splatCount !== before, 600_000);
}

const cases = [
  { id: 'stage-sr22', label: 'Stage · SR-22', tool: 'play', path: '/play?mode=stage&perf=1', orbit: true },
  { id: 'stage-scan', label: 'Stage · large scan', tool: 'play', path: '/play?mode=stage&perf=1', orbit: true, scan: true },
  { id: 'cloth', label: 'Cloth · default', tool: 'play', path: '/play?mode=cloth&perf=1', orbit: true },
  { id: 'squish', label: 'Squish · default', tool: 'play', path: '/play?mode=tet&perf=1', orbit: true },
  { id: 'flight-sr22', label: 'Flight · SR-22', tool: 'flight', path: '/flight?perf=1' },
  { id: 'flight-scan', label: 'Flight · large scan', tool: 'flight', path: '/flight?perf=1', scan: true }
].filter((c) => (!c.scan || scanPath) && (!only || only.includes(c.id)));

const results = [];
for (const c of cases) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(origin + c.path + (aa === null ? '' : `&aa=${aa}`));
    await waitForFrames(page, c.tool);
    if (c.scan) {
      await loadScan(page, c.tool);
      await waitForFrames(page, c.tool, 5, 300_000);
    }
    if (c.orbit) await run(page, 'play', 'setAutoOrbit', { enabled: true, speed: 6 });
    await sleep(3000);
    await run(page, c.tool, 'resetPerf');
    await sleep(seconds * 1000);
    const perf = await run(page, c.tool, 'getPerf');
    delete perf.scene;
    results.push({ id: c.id, label: c.label, errors, ...perf });
    console.error(`${c.id}: ${perf.frames} frames in ${(perf.elapsedMs / 1000).toFixed(1)} s`);
  } catch (err) {
    results.push({ id: c.id, label: c.label, errors, failed: err instanceof Error ? err.message : String(err) });
    console.error(`${c.id}: FAILED ${err instanceof Error ? err.message : err}`);
  } finally {
    await page.close();
  }
}

const version = browser.version();
await browser.close();

const ms = (r, name, field = 'avg') => {
  const v = r.ms?.[name]?.[field];
  if (typeof v !== 'number') return '–';
  return v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
};
const rows = results.map((r) => {
  if (r.failed) return `| ${r.label} | failed: ${r.failed.split('\n')[0]} |`;
  const upload = r.perSecond?.sortUploadBytes;
  return [
    '',
    r.label,
    r.splatCount == null ? '–' : r.splatCount >= 1e6 ? `${(r.splatCount / 1e6).toFixed(2)}M` : `${Math.round(r.splatCount / 1000)}k`,
    r.fps.toFixed(0),
    ms(r, 'frame'),
    ms(r, 'frame', 'p95'),
    ms(r, 'step'),
    ms(r, 'render'),
    ms(r, 'sort'),
    ms(r, 'sortWorker'),
    r.perSecond?.sorts ? r.perSecond.sorts.toFixed(0) : '–',
    upload ? (upload / 1048576).toFixed(0) : '–',
    ms(r, 'gpuProject'),
    ms(r, 'gpuSort'),
    ms(r, 'gpuGather'),
    ms(r, 'gpuDraw'),
    r.msaaSamples ? `${r.msaaSamples}x` : 'off',
    ''
  ].join(' | ').trim();
});

const table = [
  `Chromium ${version}, 1440×900 at ${dpr}x, ${capped ? 'vsync on' : 'frame-rate cap off'}, ${seconds} s per case. Times in ms.`,
  '',
  '| Case | Splats | fps | Frame | Frame p95 | Step | Render call | Sort on main thread | Sort in worker | Sorts/s | Upload MB/s | GPU project | GPU sort | GPU gather | GPU draw | MSAA |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows
].join('\n');
console.log(table);

if (outPath) {
  await writeFile(outPath, JSON.stringify({ chromium: version, capped, seconds, dpr, aa, results }, null, 2));
}
if (results.some((r) => r.failed)) process.exitCode = 1;
