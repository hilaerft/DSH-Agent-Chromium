/**
 * Real-network download check (not part of `npm test`: it needs GitHub).
 *
 *   node test/real-download.mjs [url]
 *
 * Proves the event lane survives the pattern that broke the old tool set:
 * a GitHub URL that answers 302 into another host and then an attachment.
 * It also shows what the fetch lane does with the same URL, so the limitation
 * is documented rather than guessed.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { BrowserHost, findChromeBinary, DEFAULT_CHROME_PATH } from '../lib/browser.js';
import * as net from '../lib/net.js';
import * as page from '../lib/page.js';

const url = process.argv[2] || 'https://github.com/drscrewdriver/dsh-browser-cdp/archive/refs/heads/main.tar.gz';
const dir = path.join(os.tmpdir(), 'dsh-chromium-realdl');
await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});

const browser = new BrowserHost({
  chromePath: findChromeBinary(DEFAULT_CHROME_PATH),
  profileDir: path.join(dir, 'profile'),
  downloadDir: path.join(dir, 'downloads'),
  headless: true,
  log: (m) => console.log(`  [browser] ${m}`),
});

let code = 0;
try {
  await browser.ensure();
  const tab = await browser.resolveTab();
  // A same-origin page first, so the browser has a normal session context.
  await page.navigate(browser, tab, { url: 'https://github.com/', waitUntil: 'load', timeoutMs: 45_000 });

  const eventOut = path.join(dir, 'event-lane.bin');
  console.log(`\n[1] event lane (navigate → 302 → attachment)`);
  console.log(`    url: ${url}`);
  const eventResult = await net.downloadViaEvent(browser, tab, { url, savePath: eventOut, timeoutMs: 120_000 });
  if (eventResult.ok) {
    const stat = await fsp.stat(eventOut);
    const head = await fsp.readFile(eventOut).then((b) => b.subarray(0, 2).toString('hex'));
    console.log(`    OK: ${stat.size} bytes → ${eventOut}  magic=${head}${head === '1f8b' ? ' (gzip)' : ''}`);
    if (stat.size < 1000) throw new Error(`suspiciously small file: ${stat.size} bytes`);
  } else {
    console.log(`    FAILED: ${eventResult.reason}`);
    code = 1;
  }

  console.log(`\n[2] fetch lane (same url, in-page fetch)`);
  const fetchOut = path.join(dir, 'fetch-lane.bin');
  try {
    const fetchResult = await net.fetchToFile(browser, tab, url, fetchOut);
    console.log(`    OK: ${fetchResult.bytes} bytes (unexpected for a cross-origin redirect)`);
  } catch (error) {
    console.log(`    failed as expected: ${error.message}`);
  }

  console.log(`\n[3] event lane by clicking the page's own download control`);
  console.log('    (skipped here; covered by test/selftest.mjs against a local fixture)');
} catch (error) {
  console.log(`FATAL: ${error?.message || error}`);
  code = 1;
} finally {
  await browser.stop().catch(() => {});
}
process.exit(code);
