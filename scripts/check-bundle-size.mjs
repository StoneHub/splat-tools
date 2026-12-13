import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const distDir = resolve(process.cwd(), 'apps/hub/dist');
const assetsDir = join(distDir, 'assets');
const files = (await readdir(assetsDir)).sort();

let shellRawBytes = 0;
let shellGzipBytes = 0;
const rows = [];

for (const file of files) {
  const buf = await readFile(join(assetsDir, file));
  const gz = gzipSync(buf, { level: 9 }).byteLength;
  const isHubEntry = file.startsWith('index-') || file.startsWith('preload-');
  if (isHubEntry) {
    shellRawBytes += buf.byteLength;
    shellGzipBytes += gz;
  }
  rows.push({ file, rawKB: (buf.byteLength / 1024).toFixed(2), gzipKB: (gz / 1024).toFixed(2), role: isHubEntry ? 'hub-shell' : 'lazy-chunk' });
}

console.table(rows);
console.log(
  `Hub shell total (entry JS + CSS): ${(shellRawBytes / 1024).toFixed(2)} KB raw / ${(shellGzipBytes / 1024).toFixed(2)} KB gzip`
);

const BUDGET_RAW_KB = 20;
if (shellRawBytes > BUDGET_RAW_KB * 1024) {
  console.error(`FAIL: Hub shell exceeded ${BUDGET_RAW_KB} KB raw budget!`);
  process.exit(1);
}
console.log(`PASS: Hub shell is within the ${BUDGET_RAW_KB} KB raw budget.`);
