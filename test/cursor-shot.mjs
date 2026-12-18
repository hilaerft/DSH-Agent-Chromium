/**
 * Visual check for the agent cursor (not part of `npm test`).
 *
 *   node test/cursor-shot.mjs [outDir]
 *
 * Draws the overlay on four different backgrounds (white, light slate, near
 * black, colour gradient) plus a mid-ripple frame, so the look can be judged by
 * eye instead of by description. Writes:
 *   cursor-preview.png  — 2x2 grid of the resting pointer
 *   cursor-click.png    — the press + ripple caught early in its animation
 */

import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BrowserHost, findChromeBinary, DEFAULT_CHROME_PATH } from '../lib/browser.js';
import * as cursor from '../lib/cursor.js';

const runpy = promisify(execFile);
const outDir = process.argv[2] || process.cwd();
const tmp = path.join(os.tmpdir(), 'dsh-chromium-cursor');
const PYTHON = path.join(
  os.homedir(),
  '.dsh',
  'dsh-runtimes',
  'dsh-primary-runtime',
  'dependencies',
  'python',
  'python.exe',
);

const W = 960;
const H = 560;

const PAGE = `<!doctype html><meta charset="utf-8"><title>cursor preview</title>
<style>
  html,body{margin:0;height:100%;font:600 13px/1.4 ui-monospace,Consolas,monospace}
  .grid{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;height:100vh}
  .c{position:relative;padding:10px 12px;box-sizing:border-box}
  .a{background:#ffffff;color:#94a3b8}
  .b{background:#e2e8f0;color:#64748b}
  .c3{background:#0b1220;color:#475569}
  .d{background:linear-gradient(135deg,#2563eb 0%,#7c3aed 55%,#db2777 100%);color:#e9d5ff}
  .t{position:absolute;left:12px;bottom:10px;letter-spacing:.06em;text-transform:uppercase;opacity:.75}
</style>
<div class="grid">
  <div class="c a"><div class="t">white</div></div>
  <div class="c b"><div class="t">slate</div></div>
  <div class="c c3"><div class="t">near black</div></div>
  <div class="c d"><div class="t">gradient</div></div>
</div>`;

const POINTS = [
  { x: 150, y: 120, name: 'white' },
  { x: 630, y: 120, name: 'slate' },
  { x: 150, y: 400, name: 'near-black' },
  { x: 630, y: 400, name: 'gradient' },
];

const browser = new BrowserHost({
  chromePath: findChromeBinary(DEFAULT_CHROME_PATH),
  profileDir: path.join(tmp, 'profile'),
  downloadDir: path.join(tmp, 'downloads'),
  headless: false,
  log: () => {},
});
browser.cursorEnabled = true;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  await browser.ensure();
  const tab = await browser.resolveTab();
  await browser.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: false }, tab);
  await browser.send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(PAGE) }, tab);
  await sleep(600);
  await cursor.installCursor(browser, tab);

  const fsp = await import('node:fs/promises');
  const shots = [];
  for (const pt of POINTS) {
    await cursor.cursorAt(browser, tab, pt.x, pt.y);
    await sleep(340);
    const file = path.join(tmp, `shot-${pt.name}.png`);
    const cap = await browser.send('Page.captureScreenshot', { format: 'png' }, tab);
    await fsp.writeFile(file, Buffer.from(cap.data, 'base64'));
    shots.push(file);
  }

  // The press: capture while the ripple is still expanding.
  await cursor.cursorAt(browser, tab, POINTS[0].x, POINTS[0].y, { pulse: true });
  await sleep(110);
  const clickShot = path.join(tmp, 'shot-click.png');
  const res = await browser.send('Page.captureScreenshot', { format: 'png' }, tab);
  await fsp.writeFile(clickShot, Buffer.from(res.data, 'base64'));

  // A 6x close-up of the pointer, so the shape can be judged as art rather than
  // as a speck in the corner of a full page.
  const zoomShot = path.join(tmp, 'shot-zoom.png');
  const zoom = await browser.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: POINTS[0].x - 8, y: POINTS[0].y - 8, width: 64, height: 64, scale: 6 },
  }, tab);
  await fsp.writeFile(zoomShot, Buffer.from(zoom.data, 'base64'));

  const zoomOut = path.join(outDir, 'cursor-zoom.png');

  const preview = path.join(outDir, 'cursor-preview.png');
  const click = path.join(outDir, 'cursor-click.png');
  const py = [
    'import sys',
    'from PIL import Image',
    'shots = sys.argv[1:5]',
    'preview, click, click_src = sys.argv[5], sys.argv[6], sys.argv[7]',
    'ims = [Image.open(s).convert("RGB") for s in shots]',
    'w, h = ims[0].size',
    'cw, ch = w // 2, h // 2',
    // Each source is one screenshot of the whole 2x2 page; keep only the cell
    // the pointer was moved into, so the composite reads as one page holding
    // four pointers instead of four copies of the page.
    'cells = [im.crop(((i % 2) * cw, (i // 2) * ch, (i % 2) * cw + cw, (i // 2) * ch + ch)) for i, im in enumerate(ims)]',
    'grid = Image.new("RGB", (cw * 2, ch * 2))',
    'for i, c in enumerate(cells):',
    '    grid.paste(c, ((i % 2) * cw, (i // 2) * ch))',
    'grid.resize((1600, int(grid.height * 1600 / grid.width)), Image.LANCZOS).save(preview)',
    'one = Image.open(click_src).convert("RGB")',
    'one.crop((0, 0, cw, ch)).resize((800, int(ch * 800 / cw)), Image.LANCZOS).save(click)',
    'Image.open(sys.argv[8]).convert("RGB").save(sys.argv[9])',
  ].join('\n');
  await runpy(PYTHON, ['-c', py, ...shots, preview, click, clickShot, zoomShot, zoomOut], { maxBuffer: 1 << 28 });

  const state = await cursor.cursorState(browser, tab);
  console.log(`overlay state: ${JSON.stringify(state)}`);
  console.log(`preview: ${preview}`);
  console.log(`click:   ${click}`);
  console.log(`zoom:    ${zoomOut}`);
} catch (error) {
  console.error(`FAILED: ${error?.message || error}`);
  process.exitCode = 1;
} finally {
  await browser.stop({ mode: 'graceful' }).catch(() => {});
}
