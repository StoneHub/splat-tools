#!/usr/bin/env node
// flight: draw a camera path through a Gaussian splat, check it from numbers, record a seamless loop.
// Each command lives in src/<area>/cli.mjs, which exports `commands = { name: async (argv) => exitCode }`.
const AREAS = {
  pack: 'pack', map: 'pack', probe: 'pack',
  compile: 'path', fit: 'path',
  check: 'check',
  preview: 'preview', look: 'preview',
  session: 'render', info: 'render', shot: 'render', shots: 'render', record: 'render',
  encode: 'encode',
  edit: 'editor', studio: 'editor',
};
const HELP = `flight <command> [...]

Scene (once per splat)
  pack <splat.ply> [--name n] [--out dir]      maps, occupancy, ground height and scene.md
  map <sceneDir> [--path f.flight.json] [--x lo:hi --y lo:hi --z lo:hi] [--tag t]
  probe <sceneDir> --at x,z [--y y]            ground, ceiling and clearance at a point
  look <sceneDir> --at x,z [--y y] [--n 8]     rough look-around from one point, to find the subject

Path (no rendering)
  check <sceneDir> <path.flight.json> [--json] collisions, void in frame, jerky motion, seam
  compile <sceneDir> <path.flight.json>        the per-frame pose list
  preview <sceneDir> <path.flight.json> [--n 12] [--tag t]   rough point-cloud frames as a contact sheet
  fit <sceneDir> <samples.json> [--out f.flight.json]   turn a hand-flown camera recording into a smooth loop

Render
  session start <sceneDir|splat> | stop | status   long-lived viewer session (a Chrome window opens)
  info                                         viewer bounding box, and whether it agrees with the scene pack
  shot '<pose json>' [--out file.png]          one true frame
  shots <path.flight.json> [--n 6]             true frames plus the seam frames, as a contact sheet
  record <path.flight.json> [--out dir]        every frame, then a master video
  encode <master.mp4> [--out dir] [--name n]   MP4 + WebM + JPEG poster under the size budget

Editor
  studio <sceneDir> [path.flight.json]         fly the path in the live splat, then tune it on a timeline (in the browser)
  edit <sceneDir> [path.flight.json]           the first editor: draw the path on a top-down map

Add --json to any command for machine-readable output. See docs/contracts.md and skill/SKILL.md.`;

const [cmd, ...argv] = process.argv.slice(2);
if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); process.exit(cmd ? 0 : 2); }
if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); process.exit(0); }
const area = AREAS[cmd];
if (!area) { console.error(`flight: unknown command "${cmd}"\n\n${HELP}`); process.exit(2); }
let mod;
try { mod = await import(new URL(`../src/${area}/cli.mjs`, import.meta.url)); }
catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes(`/src/${area}/cli.mjs`)) { console.error(`flight ${cmd}: not built yet`); process.exit(2); } throw e; }
try { process.exitCode = (await mod.commands[cmd](argv)) ?? 0; }
catch (e) { console.error(`flight ${cmd}: ${e.message}`); if (process.env.FLIGHT_DEBUG) console.error(e.stack); process.exitCode = 1; }
