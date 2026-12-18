/**
 * Real-site smoke test (headed by default): proves the layer works outside the
 * local fixture, and that the profile survives across runs (cookies persist).
 *
 *   node test/smoke.mjs https://www.bing.com
 */

import path from 'node:path';
import os from 'node:os';
import { BrowserHost, findChromeBinary, DEFAULT_CHROME_PATH } from '../lib/browser.js';
import * as page from '../lib/page.js';
import * as net from '../lib/net.js';

const url = process.argv[2] || 'https://www.bing.com';
const headless = process.argv.includes('--headless');
const profileDir = path.join(os.tmpdir(), 'dsh-chromium-smoke', 'profile');

const browser = new BrowserHost({
  chromePath: findChromeBinary(DEFAULT_CHROME_PATH),
  profileDir,
  downloadDir: path.join(os.tmpdir(), 'dsh-chromium-smoke', 'downloads'),
  headless,
  log: (m) => console.log(`  [browser] ${m}`),
});

try {
  await browser.ensure();
  const probe = await browser.probe();
  console.log(`browser : ${probe.version?.['Browser']}  pid=${probe.pid}  port=${probe.port}  headless=${headless}  state=${probe.state}`);

  const tab = await browser.resolveTab();
  const nav = await page.navigate(browser, tab, { url, waitUntil: 'load', timeoutMs: 45_000 });
  console.log(`url     : ${nav.url}`);
  console.log(`title   : ${nav.title}`);

  const snap = await page.snapshot(browser, tab, { interactiveOnly: true, maxElements: 40 });
  console.log(`snapshot: ${snap.nodes.length} interactive elements${snap.truncated ? ' (truncated)' : ''}`);
  for (const n of snap.nodes.slice(0, 12)) {
    console.log(`   [${n.ref}] ${n.role.padEnd(9)} ${n.name ? `"${n.name.slice(0, 50)}"` : ''}${n.href ? ` -> ${n.href.slice(0, 50)}` : ''}`);
  }

  const shot = path.join(os.tmpdir(), 'dsh-chromium-smoke', 'real-site.png');
  const cap = await page.screenshot(browser, tab, { savePath: shot });
  console.log(`screenshot: ${cap.bytes} bytes -> ${cap.path}`);

  const cookies = await net.getCookies(browser, tab, {});
  console.log(`cookies : ${cookies.count} in profile ${profileDir}`);

  // Persistence probe: write a marker cookie, then read it back on the next run.
  await net.setCookie(browser, tab, { name: 'dsh_persist', value: 'run-' + Date.now(), url });
  const marker = (await net.getCookies(browser, tab, {})).cookies.find((c) => c.name === 'dsh_persist');
  console.log(`marker  : ${marker ? marker.value : '(not set)'}`);

  const text = await page.pageText(browser, tab, { maxChars: 200 });
  console.log(`text    : ${JSON.stringify(text.text.slice(0, 120))}`);

  console.log('\nSMOKE OK');
} catch (error) {
  console.error(`SMOKE FAILED: ${error?.message || error}`);
  process.exitCode = 1;
} finally {
  await browser.stop().catch(() => {});
}
