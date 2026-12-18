/**
 * End-to-end check that the plugin can drive a BUNDLED Chromium instead of the
 * machine's Supermium.
 *
 *   node test/bundled-probe.mjs "D:\path\to\ungoogled-chromium-dir"
 *
 * Resolves the binary the way the plugin does (explicit config → bundled scan →
 * system scan), then launches, navigates and downloads with it, so "bundled"
 * means the same thing here as it does at runtime.
 */

import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import http from 'node:http';
import { BrowserHost, resolveChrome } from '../lib/browser.js';
import * as page from '../lib/page.js';
import * as net from '../lib/net.js';

const chromiumDir = process.argv[2];
if (!chromiumDir) {
  console.error('usage: node test/bundled-probe.mjs <chromium-directory>');
  process.exit(2);
}

const resolved = resolveChrome(undefined, chromiumDir);
console.log(`resolved: ${resolved.path}`);
console.log(`source  : ${resolved.source}`);
if (resolved.source !== 'bundled' && resolved.source !== 'config') {
  console.error(`FAILED: expected a bundled build, got "${resolved.source}"`);
  process.exit(1);
}

/* a tiny fixture with a real download, so "works" covers the CDP lanes too */
const body = Buffer.alloc(64 * 1024, 0x42);
const server = http.createServer((req, res) => {
  if (req.url === '/file.bin') {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(body.length),
      'content-disposition': 'attachment; filename="probe.bin"',
    });
    res.end(body);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>bundled</title><h1 id="h">bundled ok</h1><a id="d" href="/file.bin">dl</a>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const root = path.join(os.tmpdir(), 'dsh-chromium-bundled');
await fsp.rm(root, { recursive: true, force: true }).catch(() => {});

const browser = new BrowserHost({
  chromePath: resolved.path,
  profileDir: path.join(root, 'profile'),
  downloadDir: path.join(root, 'downloads'),
  headless: true,
  log: () => {},
});
browser.chromeSource = resolved.source;

let failures = 0;
try {
  await browser.ensure();
  const probe = await browser.probe();
  console.log(`launched: ${probe.version?.['Browser']}  port=${probe.port}`);

  const tab = await browser.resolveTab();
  const nav = await page.navigate(browser, tab, { url: base + '/', waitUntil: 'load', timeoutMs: 20_000 });
  console.log(`navigate: ${nav.title}`);

  const snap = await page.snapshot(browser, tab, { interactiveOnly: true });
  console.log(`snapshot: ${snap.nodes.length} nodes`);

  const out = path.join(root, 'probe.bin');
  const download = await net.downloadViaEvent(browser, tab, { selector: '#d', savePath: out, timeoutMs: 30_000 });
  const size = download.ok ? (await fsp.stat(out)).size : 0;
  console.log(`download: ${download.ok ? `OK ${size} bytes` : `FAILED ${download.reason}`}`);
  if (!download.ok) failures += 1;

  const shot = await page.screenshot(browser, tab, { savePath: path.join(root, 'shot.png') });
  console.log(`screenshot: ${shot.bytes} bytes`);
} catch (error) {
  failures += 1;
  console.log(`FAILED: ${error?.message || error}`);
} finally {
  await browser.stop({ mode: 'graceful' }).catch(() => {});
  server.close();
}

console.log(failures ? '\nBUNDLED PROBE FAILED' : '\nBUNDLED PROBE OK');
process.exit(failures ? 1 : 0);
