/**
 * Probe an arbitrary Chromium build against this plugin's launch path.
 *
 *   node test/chromium-probe.mjs "D:\path\to\chrome.exe"
 *
 * Tries headed, and both headless flavours, because Chromium 109 predates
 * `--headless=new` (added in 112) and a wrong flag looks exactly like a broken
 * binary: the process starts and never publishes a debugging port.
 */

import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import { BrowserHost } from '../lib/browser.js';
import * as page from '../lib/page.js';

const chromePath = process.argv[2];
if (!chromePath) {
  console.error('usage: node test/chromium-probe.mjs <chrome.exe>');
  process.exit(2);
}

const root = path.join(os.tmpdir(), 'dsh-chromium-probe');
await fsp.rm(root, { recursive: true, force: true }).catch(() => {});

const CASES = [
  { label: 'headed', headless: false, extraArgs: [] },
  { label: 'headless=new', headless: true, extraArgs: [] },
  { label: 'headless (old)', headless: true, extraArgs: ['--headless'] },
];

for (const [index, testCase] of CASES.entries()) {
  const browser = new BrowserHost({
    chromePath,
    profileDir: path.join(root, `profile-${index}`),
    downloadDir: path.join(root, `dl-${index}`),
    headless: testCase.headless,
    extraArgs: testCase.extraArgs,
    log: () => {},
  });
  const started = Date.now();
  try {
    await browser.ensure();
    const probe = await browser.probe();
    const tab = await browser.resolveTab();
    const sum = await page.evaluate(browser, tab, '1 + 1');
    console.log(
      `${testCase.label.padEnd(15)} OK   ${probe.version?.['Browser']}  port=${probe.port}  eval=${sum}  ${Date.now() - started}ms`,
    );
  } catch (error) {
    console.log(`${testCase.label.padEnd(15)} FAIL ${String(error.message).slice(0, 110)}`);
  } finally {
    await browser.stop({ mode: 'force' }).catch(() => {});
  }
}
