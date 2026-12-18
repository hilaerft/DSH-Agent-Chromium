/**
 * Isolate why the headed agent browser cannot reach GitHub while node can.
 *
 *   node test/net-probe.mjs
 *
 * Runs the same download through four launch-argument combinations against the
 * SAME profile the plugin uses, and reports what actually happens. Chrome may
 * attempt QUIC (UDP/443) where node only speaks TCP/TLS; a network that resets
 * UDP shows up exactly as ERR_CONNECTION_RESET in the browser and nowhere else.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { BrowserHost, findChromeBinary, DEFAULT_CHROME_PATH, defaultProfileDir } from '../lib/browser.js';
import * as net from '../lib/net.js';
import * as page from '../lib/page.js';

const url = 'https://github.com/drscrewdriver/dsh-browser-cdp/archive/refs/heads/main.tar.gz';
const outDir = path.join(os.tmpdir(), 'dsh-chromium-netprobe');
await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});

const COMBOS = [
  { label: 'baseline (as shipped)', args: [] },
  { label: '+ --disable-quic', args: ['--disable-quic'] },
  { label: '+ --no-proxy-server', args: ['--no-proxy-server'] },
  { label: '+ both', args: ['--disable-quic', '--no-proxy-server'] },
];

let failures = 0;
for (const combo of COMBOS) {
  const browser = new BrowserHost({
    chromePath: findChromeBinary(DEFAULT_CHROME_PATH),
    profileDir: defaultProfileDir(),
    downloadDir: path.join(outDir, 'downloads'),
    headless: false,
    extraArgs: combo.args,
    log: () => {},
  });
  const label = combo.label.padEnd(22);
  try {
    await browser.ensure();
    const tab = await browser.resolveTab();
    const out = path.join(outDir, `out-${combo.args.length}-${combo.args.join('').length}.bin`);

    // First: can the browser even load the page?
    let navOk = 'n/a';
    try {
      await page.navigate(browser, tab, { url: 'https://github.com/', waitUntil: 'load', timeoutMs: 20_000, attempts: 1 });
      navOk = 'ok';
    } catch (error) {
      navOk = String(error.message).replace(/^navigation failed:\s*/, '').slice(0, 46);
    }

    const result = await net.downloadViaEvent(browser, tab, { url, savePath: out, timeoutMs: 45_000 });
    let size = 0;
    try {
      size = (await fsp.stat(out)).size;
    } catch { /* nothing landed */ }

    if (!result.ok || size < 1000) {
      failures += 1;
      console.log(`${label} github=${navOk.padEnd(46)} download=FAILED  ${result.reason ? result.reason.split('.')[0] : `bytes=${size}`}`);
    } else {
      console.log(`${label} github=${navOk.padEnd(46)} download=OK      ${size} bytes`);
    }
  } catch (error) {
    failures += 1;
    console.log(`${label} launch/other failure: ${error?.message || error}`);
  } finally {
    await browser.stop({ mode: 'graceful' }).catch(() => {});
  }
}

console.log(`\n${COMBOS.length - failures}/${COMBOS.length} combinations downloaded successfully`);
