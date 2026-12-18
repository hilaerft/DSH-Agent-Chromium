/**
 * Capture the hand-off banner for review (not part of `npm test`).
 *
 *   node test/handoff-shot.mjs
 *
 * Starts a hand-off with a note, screenshots the result, then takes control back.
 */

import path from 'node:path';
import os from 'node:os';
import { BrowserHost, resolveChrome } from '../lib/browser.js';
import * as page from '../lib/page.js';
import * as cursor from '../lib/cursor.js';

const dir = path.join(os.tmpdir(), 'dsh-chromium-handoff');
const resolved = resolveChrome();

const browser = new BrowserHost({
  chromePath: resolved.path,
  profileDir: path.join(dir, 'profile'),
  downloadDir: path.join(dir, 'downloads'),
  headless: false,
  log: () => {},
});
browser.cursorEnabled = true;

try {
  await browser.ensure();
  const tab = await browser.resolveTab();
  await page.navigate(browser, tab, { url: 'https://cn.bing.com/', waitUntil: 'load', timeoutMs: 45_000 });

  await cursor.setCursorVisible(browser, tab, false);
  await cursor.setBanner(
    browser,
    tab,
    'Agent 已交还控制权 — 请你在此窗口完成登录 / 验证码，完成后 agent 会自动继续',
  );

  const shot = path.join(dir, 'handoff-banner.png');
  await page.screenshot(browser, tab, { savePath: shot, hideCursor: false });
  console.log(`banner: ${JSON.stringify(await cursor.bannerText(browser, tab))}`);
  console.log(`saved: ${shot}`);

  await cursor.setBanner(browser, tab, '');
  console.log('banner cleared');
} catch (error) {
  console.error(`FAILED: ${error?.message || error}`);
  process.exitCode = 1;
} finally {
  await browser.stop({ mode: 'graceful' }).catch(() => {});
}
