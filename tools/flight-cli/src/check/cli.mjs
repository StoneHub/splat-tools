// flight check <sceneDir> <path.flight.json> [--json] [--samples n] [--rows n]
// Collisions, void in frame, blocked views, jerky motion and the loop seam, from numbers alone.
// Exit code 0 when the flight passes, 1 when it fails (or the flight file is invalid), 2 for a usage error.
import { parseArgs, emit } from '../util/args.mjs';
import { loadScene } from '../pack/load.mjs';
import { loadFlight } from '../path/load.mjs';
import { compileFlight } from '../path/compile.mjs';
import { checkFlight, formatReport } from './check.mjs';

export const commands = {
  async check(argv) {
    const args = parseArgs(argv, { booleans: ['json'] }), [sceneDir, file] = args._;
    if (!sceneDir || !file) { console.error('usage: flight check <sceneDir> <path.flight.json> [--json] [--samples n] [--rows n]'); return 2; }
    const limits = {};
    if (args.samples !== undefined) {
      const n = Number(args.samples);
      if (!(Number.isInteger(n) && n > 0)) { console.error(`flight check: --samples must be a whole number of view samples, got ${args.samples}`); return 2; }
      limits.viewSamples = n;
    }
    const scene = loadScene(sceneDir, { points: false });
    let flight;
    try { flight = loadFlight(file); }
    catch (e) {
      if (!args.json) throw e;
      console.log(JSON.stringify({ ok: false, scene: scene.meta.name, flight: file, error: e.message, errors: e.errors ?? [e.message] }, null, 1));
      return 1;
    }
    const report = checkFlight(compileFlight(flight, scene), scene, limits);
    emit(args, report, r => formatReport(r, { rows: Number(args.rows) > 0 ? Number(args.rows) : 24 }));
    return report.ok ? 0 : 1;
  },
};
