// flight edit <sceneDir> [path.flight.json] [--port 4393] [--no-open] [--json]
// The map editor: draw the camera's line on a top-down map, set height, look and speed, see the check as you draw,
// look at rough and true frames, and record. It runs until Ctrl-C.
import { spawn } from 'node:child_process';
import { parseArgs } from '../util/args.mjs';
import { startEditor } from './server.mjs';

// flight studio <sceneDir> [path.flight.json] [--port 4394] ...: the same server with the studio page (studio/).
export const commands = {
  edit: argv => run(argv, { page: 'editor', defaultPort: 4393 }),
  studio: argv => run(argv, { page: 'studio', defaultPort: 4394 }),
};

async function run(argv, { page, defaultPort }) {
  {
    const cmd = page === 'studio' ? 'studio' : 'edit';
    const a = parseArgs(argv, { booleans: ['json', 'no-open'] }), [sceneDir, file] = a._;
    if (!sceneDir) { console.error(`usage: flight ${cmd} <sceneDir> [path.flight.json] [--port ${defaultPort}] [--no-open] [--json]`); return 2; }
    const port = a.port === undefined ? defaultPort : Number(a.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be a port number, got ${a.port}`);
    const ed = await startEditor({ sceneDir, file: file ?? null, port, page, log: m => { if (!a.json) console.error(`  ${m}`); } });
    const info = { url: ed.url, port: ed.port, scene: ed.scene.name, sceneDir: ed.scene.dir, file: ed.store.path, pid: process.pid };
    if (a.json) console.log(JSON.stringify(info));
    else {
      console.log(`editing ${ed.scene.name}`);
      console.log(`flight file  ${ed.store.path}${ed.store.fixed ? '' : '  (new; follows the name you give it)'}`);
      console.log(`open         ${ed.url}`);
      console.log('Ctrl-C to stop');
    }
    if (!a['no-open']) {
      if (process.platform === 'darwin') spawn('open', [ed.url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
      else if (!a.json) console.log('open that address in a browser');
    }
    await new Promise(done => {
      const stop = () => { if (!a.json) console.error('\nstopping'); ed.close().then(done); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      process.once('exit', () => ed.renderer.killNow());
    });
    return 0;
  }
}
