import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { viewerDir } from '../src/render/server.mjs';

const [archive, pack = 'out/scenes/belle-view-bridge'] = process.argv.slice(2);
if (!archive) throw new Error('Usage: node web/build.mjs <public Bridge .sog> [scene pack]');
const out = await mkdtemp(join(tmpdir(), 'flight-web-'));
async function copy(from, to = from) {
  const target = join(out, to);
  await mkdir(resolve(target, '..'), { recursive: true });
  await cp(from, target, { recursive: true });
}
await copy('studio/index.html', 'index.html');
const studioFiles = (await readdir('studio')).filter(file => file.endsWith('.mjs'));
for (const file of ['style.css', 'monitor.html', 'standin', ...studioFiles]) await copy('studio/' + file);
for (const file of (await readdir('editor')).filter(file => file.endsWith('.mjs'))) await copy('editor/' + file);
for (const file of ['scene/scene', 'path/compile', 'path/fit', 'path/spline', 'check/check', 'preview/points']) await copy('src/' + file + '.mjs');
for (const file of ['index.js', 'index.css', 'gsaf-decoder.wasm', 'zstd-decoder.wasm']) await copy(join(viewerDir(), file), 'viewer/' + file);
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) await copy(join(viewerDir(), '..', file), 'viewer/' + file);
for (const file of ['browser.mjs', 'video.mjs', 'mobile.css']) await copy('web/' + file);
const meta = JSON.parse(await readFile(join(pack, 'scene.json'), 'utf8'));
if (meta.name !== 'belle-view-bridge') throw new Error('The public Bridge asset must use the matching Bridge scene pack');
for (const kind of ['occ', 'points', 'ground']) await copy(join(pack, meta.files[kind]), 'scene/' + kind + '.bin');
const assetDir = join(out, 'scene', 'bridge');
await mkdir(assetDir);
execFileSync('unzip', ['-q', archive, 'meta.json', 'means_l.webp', 'means_u.webp', 'quats.webp', 'scales.webp', 'sh0.webp', '-d', assetDir]);
delete meta.source;
await writeFile(join(out, 'scene/scene.json'), JSON.stringify(meta));
await writeFile(join(out, 'web/config.json'), JSON.stringify({ scene: { name: 'Belle View Bridge' }, splat: { url: '/scene/bridge/meta.json', flip: meta.transform.flip } }));
const html = await readFile(join(out, 'index.html'), 'utf8');
await writeFile(join(out, 'index.html'), html.replace('</head>', '<link rel="stylesheet" href="/web/mobile.css">\n</head>')
  .replace('src="/studio/main.mjs"', 'src="/web/browser.mjs"'));
console.log(out);
