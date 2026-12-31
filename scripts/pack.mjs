/**
 * Build an npm-style .tgz for this bundle without a package manager.
 *
 * Two reasons this exists:
 *  - The profile reaches this checkout through a cross-drive junction, which
 *    makes pnpm's relative `file:` symlink unresolvable. A tarball installs as a
 *    real directory instead.
 *  - The bundle can carry a whole Chromium (250 MB), so entries are streamed
 *    into gzip rather than concatenated in memory.
 *
 *   node scripts/pack.mjs            # full package (carries chromium/)
 *   node scripts/pack.mjs --slim     # no bundled browser (~44 KB of code)
 */

import zlib from 'node:zlib';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'));

/** Runtime files are listed explicitly: a missing one is a broken package. */
const RUNTIME = [
  'package.json',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'LICENSE',
  'lib/cdp.js',
  'lib/browser.js',
  'lib/cursor.js',
  'lib/page.js',
  'lib/net.js',
  'lib/scan.js',
  'lib/bridge.js',
  'lib/newyear.js',
  'lib/client.js',
  'lib/index.js',
  'locale/en.json',
  'locale/zh.json',
];

/** Optional sidecar trees that ship as-is when present. */
const SLIM = process.argv.includes('--slim');
const OPTIONAL_DIRS = SLIM ? [] : ['chromium'];

async function walk(dir, prefix = '') {
  const out = [];
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(path.join(dir, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// --- guard: a lib/locale file that is not listed would ship a broken package ---
const shipped = new Set(RUNTIME);
const missing = (await walk(path.join(root, 'lib')))
  .map((rel) => `lib/${rel}`)
  .filter((rel) => !shipped.has(rel));
if (missing.length) throw new Error(`pack list is missing lib file(s): ${missing.join(', ')} — add them to RUNTIME`);
const missingLocale = (await walk(path.join(root, 'locale')))
  .map((rel) => `locale/${rel}`)
  .filter((rel) => !shipped.has(rel));
if (missingLocale.length) {
  throw new Error(`pack list is missing locale file(s): ${missingLocale.join(', ')} — add them to RUNTIME`);
}

const files = [...RUNTIME];
for (const dir of OPTIONAL_DIRS) {
  for (const rel of await walk(path.join(root, dir))) files.push(`${dir}/${rel}`);
}

// --- ustar writing -----------------------------------------------------------
function tarHeader({ name, size, mode = 0o644, mtime = Math.floor(Date.now() / 1000) }) {
  const header = Buffer.alloc(512, 0);
  const write = (value, offset, length) => {
    Buffer.from(value, 'utf8').copy(header, offset, 0, Math.min(Buffer.byteLength(value), length));
  };
  write(name, 0, 100);
  write(`${mode.toString(8)}`.padEnd(7, ' ') + '\0', 100, 8);
  write('0000000\0', 108, 8);
  write('0000000\0', 116, 8);
  write(`${size.toString(8)}`.padStart(11, '0') + '\0', 124, 12);
  write(`${mtime.toString(8)}`.padStart(11, '0') + '\0', 136, 12);
  write('        ', 148, 8);
  write('0', 156, 1);
  write('ustar\0', 257, 6);
  write('00', 263, 2);
  write('root', 265, 32);
  write('root', 297, 32);
  let sum = 0;
  for (const byte of header) sum += byte;
  write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

async function writeChunk(gzip, buffer) {
  if (gzip.write(buffer)) return;
  await new Promise((resolve) => gzip.once('drain', resolve));
}

const out = path.join(root, `${pkg.name}-${pkg.version}${SLIM ? '-slim' : ''}.tgz`);
const gzip = zlib.createGzip({ level: 9 });
const sink = fs.createWriteStream(out);
const finished = new Promise((resolve, reject) => {
  gzip.on('error', reject);
  sink.on('error', reject);
  sink.on('finish', resolve);
});
gzip.pipe(sink);

let bytes = 0;
for (const rel of files) {
  const absolute = path.join(root, rel);
  const stat = await fsp.stat(absolute);
  const entryName = `package/${rel.replace(/\\/g, '/')}`;
  if (Buffer.byteLength(entryName) > 100) throw new Error(`path too long for ustar: ${entryName}`);
  await writeChunk(gzip, tarHeader({ name: entryName, size: stat.size, mode: stat.mode & 0o777 }));
  bytes += stat.size;

  const handle = await fsp.open(absolute, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      await writeChunk(gzip, buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const padding = (512 - (stat.size % 512)) % 512;
  if (padding) await writeChunk(gzip, Buffer.alloc(padding, 0));
}

await writeChunk(gzip, Buffer.alloc(1024, 0));
gzip.end();
await finished;

const size = (await fsp.stat(out)).size;
const mb = (value) => `${(value / 1024 / 1024).toFixed(1)} MB`;
console.log(`packed ${files.length} files (${mb(bytes)} raw) → ${out} (${mb(size)} gzipped)`);
