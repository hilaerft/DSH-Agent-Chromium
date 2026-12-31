/**
 * Probe for the 2027 Easter egg page (not part of `npm test`).
 *
 *   node test/newyear-probe.mjs
 *
 * The static part checks that the page is self-contained. The browser part is
 * headed so it can verify the real New Year window: it must open, contain the
 * 2027 copy, and leave the agent's active tab untouched.
 */

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { BrowserHost, findChromeBinary, DEFAULT_CHROME_PATH } from '../lib/browser.js';
import { buildNewYearPage, showNewYear, NEW_YEAR_PAGE_TITLE } from '../lib/newyear.js';

const results = [];
async function step(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, detail: error?.message || String(error) });
    console.log(`FAIL  ${name}  — ${error?.message || error}`);
  }
}

await step('New Year page is self-contained and carries the 2027 copy', async () => {
  const html = buildNewYearPage();
  assert.ok(html.includes('2027'), 'page does not contain 2027');
  assert.ok(html.includes('新年快乐'), 'page does not contain the Chinese greeting');
  assert.ok(/happy new year/i.test(html), 'page does not contain the English greeting');
  assert.ok(html.includes('Agent Chromium'), 'page does not contain the plugin name');
  assert.ok(html.includes(NEW_YEAR_PAGE_TITLE), 'page title is missing');
  assert.ok(!/<script\b/i.test(html), 'page contains a script element');
  assert.ok(!/<link\b/i.test(html), 'page loads an external stylesheet');
  assert.ok(!/https?:\/\//i.test(html), 'page references an external URL');
  assert.ok(!/url\s*\(/i.test(html), 'page loads an external CSS resource');
  assert.ok(html.includes('prefers-reduced-motion'), 'page has no reduced-motion handling');
  return `${html.length} bytes, no scripts / external URLs`;
});

await step('showNewYear refuses to open an invisible headless window', async () => {
  const result = await showNewYear({ headless: true });
  assert.equal(result.shown, false, 'headless should not claim to show a window');
  assert.equal(result.reason, 'headless', `unexpected reason: ${result.reason}`);
  assert.ok(/headless/i.test(result.message), `unexpected message: ${result.message}`);
  return result.message;
});

const dir = path.join(os.tmpdir(), 'dsh-chromium-newyear-probe');
await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
const browser = new BrowserHost({
  chromePath: findChromeBinary(DEFAULT_CHROME_PATH),
  profileDir: path.join(dir, 'profile'),
  downloadDir: path.join(dir, 'downloads'),
  headless: false,
  log: () => {},
});

try {
  await browser.ensure();
  const beforeActive = browser.activeTargetId || null;
  let show = null;
  await step('hidden show opens a separate target and leaves active routing alone', async () => {
    show = await showNewYear(browser);
    assert.equal(show.shown, true, `show did not open: ${show.message}`);
    assert.ok(show.targetId, 'show returned no targetId');
    assert.ok(['window', 'tab'].includes(show.mode), `unexpected mode ${show.mode}`);
    assert.equal(browser.activeTargetId, beforeActive, 'activeTargetId changed after the show opened');
    return `${show.mode}, target ${show.targetId.slice(0, 8)}, active ${String(beforeActive).slice(0, 8)}`;
  });

  if (show && show.shown) {
    await step('show page has the 2027 title and greeting', async () => {
      const tab = await browser.resolveTab(show.targetId);
      let value = null;
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const result = await browser.send(
          'Runtime.evaluate',
          {
            expression: '({ title: document.title, text: document.body ? document.body.innerText : "" })',
            returnByValue: true,
          },
          tab,
          { timeoutMs: 5000 },
        );
        value = result.result?.value;
        if (value && /2027/.test(value.title || '') && /2027/.test(value.text || '')) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(value, 'could not read the show page');
      assert.ok(/2027/.test(value.title || ''), `unexpected title: ${value.title}`);
      assert.ok(/2027/.test(value.text || ''), 'show page lacks the 2027 greeting');
      assert.ok(/新年快乐/.test(value.text || ''), 'show page lacks the Chinese greeting');
      return `${value.title}; body ${String(value.text || '').replace(/\s+/g, ' ').slice(0, 80)}`;
    });

    await step('show target can be closed and browser stops cleanly', async () => {
      await browser.closeTab(show.targetId);
      assert.equal(browser.tabs.has(show.targetId), false, 'closed show target is still tracked');
      return 'closed';
    });
  }
} catch (error) {
  results.push({ name: 'browser section', ok: false, detail: error?.message || String(error) });
  console.log(`FAIL  browser section  — ${error?.message || error}`);
} finally {
  await browser.stop({ mode: 'graceful' }).catch(() => {});
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  for (const item of failed) console.log(`  - ${item.name}: ${item.detail}`);
  process.exit(1);
}
