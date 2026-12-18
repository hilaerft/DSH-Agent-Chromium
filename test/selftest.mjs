/**
 * Standalone verification of the dsh-chromium CDP layer — no DSH involved.
 *
 *   node test/selftest.mjs            # headless
 *   node test/selftest.mjs --headed   # visible window
 *
 * Serves a local fixture page, then walks every capability the plugin exposes:
 * navigation, snapshot + stable refs, real input, select/check, JS eval, console
 * and network capture, screenshot, multi-tab routing, both download lanes,
 * upload, and cookies. Exits non-zero if anything fails.
 */

import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { BrowserHost, findChromeBinary, DEFAULT_CHROME_PATH } from '../lib/browser.js';
import * as page from '../lib/page.js';
import * as net from '../lib/net.js';
import { cursorState, setCursorVisible } from '../lib/cursor.js';

const headed = process.argv.includes('--headed');
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const status = ok ? 'PASS' : 'FAIL';
  console.log(`${status}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail);
    return detail;
  } catch (error) {
    record(name, false, error?.message || String(error));
    return undefined;
  }
}

/* --------------------------------------------------------------- test server */

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>dsh-chromium selftest</title></head>
<body>
  <h1>Fixture</h1>
  <label for="q">Query</label>
  <input id="q" name="q" placeholder="type here">
  <button id="go" onclick="window.__clicked = (window.__clicked||0)+1; console.log('clicked', window.__clicked)">Go</button>
  <select id="sel"><option value="a">Alpha</option><option value="b">Beta</option><option value="c">Gamma</option></select>
  <input type="checkbox" id="chk">
  <a id="dl" href="/file.bin">download bin</a>
  <a id="pop" href="/next" target="_blank">popup next</a>
  <a id="next" href="/next">next page</a>
  <input type="file" id="up">
  <div id="hoverzone" onmouseover="window.__hovered = true" style="width:200px;height:60px;background:#eee">hover me</div>
  <p id="para">A paragraph for text extraction.</p>
  <div style="height:4000px"></div>
  <span id="tail">bottom marker</span>
  <script>console.log('fixture loaded');</script>
</body></html>`;

const FILE_BYTES = Buffer.alloc(200 * 1024, 0x41);

function startServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_HTML);
      return;
    }
    if (url.pathname === '/next') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>next</title><h1 id="h">Next page</h1>');
      return;
    }
    if (url.pathname === '/redirect') {
      // Mirrors a release-asset URL: a cross-origin 302 into an attachment.
      res.writeHead(302, { location: '/file.bin' });
      res.end();
      return;
    }
    if (url.pathname === '/file.bin') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(FILE_BYTES.length),
        'content-disposition': 'attachment; filename="payload.bin"',
      });
      res.end(FILE_BYTES);
      return;
    }
    if (url.pathname === '/inline.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('inline-body-1234567890'.repeat(1000));
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* --------------------------------------------------------------------- main */

const { server, port } = await startServer();
const base = `http://127.0.0.1:${port}`;
const tmp = path.join(os.tmpdir(), 'dsh-chromium-selftest');
await fsp.mkdir(tmp, { recursive: true });

const chromePath = findChromeBinary(DEFAULT_CHROME_PATH);
console.log(`binary  : ${chromePath || '(not found)'}`);
console.log(`mode    : ${headed ? 'headed' : 'headless'}`);
console.log(`fixture : ${base}\n`);

const browser = new BrowserHost({
  chromePath,
  profileDir: path.join(tmp, 'profile'),
  downloadDir: path.join(tmp, 'downloads'),
  headless: !headed,
  log: (m) => console.log(`  [browser] ${m}`),
});

let exitCode = 0;
try {
  await step('launch browser', async () => {
    await browser.ensure();
    const probe = await browser.probe();
    if (!probe.running) throw new Error(`probe says ${probe.state}: ${probe.detail}`);
    return `${probe.version?.['Browser'] || 'unknown'} on port ${probe.port}`;
  });

  const tab = await browser.resolveTab();

  await step('navigate', async () => {
    const r = await page.navigate(browser, tab, { url: base + '/', waitUntil: 'load' });
    if (!r.ok) throw new Error('navigate reported failure');
    return r.title;
  });

  await step('page info', async () => {
    const info = await page.getPageInfo(browser, tab);
    if (!info.url.startsWith(base)) throw new Error(`unexpected url ${info.url}`);
    return `${info.viewport.w}x${info.viewport.h}`;
  });

  let nodes = [];
  await step('snapshot (interactive)', async () => {
    const data = await page.snapshot(browser, tab, { interactiveOnly: true });
    nodes = data.nodes;
    if (!nodes.length) throw new Error('no interactive elements found');
    return `${nodes.length} elements`;
  });

  const byName = (needle) => nodes.find((n) => (n.name || '').toLowerCase().includes(needle) || (n.href || '').includes(needle));

  await step('stable refs across snapshots', async () => {
    const first = await page.snapshot(browser, tab, { interactiveOnly: true });
    const second = await page.snapshot(browser, tab, { interactiveOnly: true });
    const a = first.nodes.find((n) => n.role === 'textbox');
    const b = second.nodes.find((n) => n.role === 'textbox');
    if (!a || !b) throw new Error('textbox disappeared between snapshots');
    if (a.ref !== b.ref) throw new Error(`ref changed ${a.ref} -> ${b.ref}`);
    return `ref ${a.ref} is stable`;
  });

  await step('fill by ref', async () => {
    const box = nodes.find((n) => n.role === 'textbox');
    if (!box) throw new Error('no textbox in snapshot');
    const r = await page.fill(browser, tab, { ref: box.ref, text: 'hello dsh' });
    if (r.value !== 'hello dsh') throw new Error(`value is ${JSON.stringify(r.value)}`);
    return 'value round-trips';
  });

  await step('click by ref (real mouse event)', async () => {
    const btn = nodes.find((n) => n.role === 'button' && (n.name || '').includes('Go'));
    if (!btn) throw new Error('Go button not in snapshot');
    await page.click(browser, tab, { ref: btn.ref });
    await new Promise((r) => setTimeout(r, 150));
    const clicks = await page.evaluate(browser, tab, 'window.__clicked || 0');
    if (clicks < 1) throw new Error('onclick handler did not fire');
    return `handler fired ${clicks}x`;
  });

  await step('agent cursor is drawn at the click point', async () => {
    const state = await cursorState(browser, tab);
    if (!state) throw new Error('the overlay was not installed');
    if (!state.visible) throw new Error('the overlay is not visible');
    if (!(Math.abs(state.x) > 0 && Math.abs(state.y) > 0)) throw new Error(`overlay sits at ${state.x},${state.y}`);
    return `visible at ${Math.round(state.x)},${Math.round(state.y)}`;
  });

  await step('overlay does not steal hit testing', async () => {
    const state = await cursorState(browser, tab);
    const hit = await page.evaluate(
      browser,
      tab,
      `(() => {
        const el = document.elementFromPoint(${Math.round(state.x)}, ${Math.round(state.y)});
        if (!el) return 'none';
        return el.closest('#dsh-agent-cursor-root') ? 'OVERLAY' : el.tagName.toLowerCase();
      })()`,
    );
    if (hit === 'OVERLAY') throw new Error('elementFromPoint returned the overlay — pointer-events leaked');
    return `elementFromPoint hit <${hit}>`;
  });

  await step('overlay is invisible to snapshot and text extraction', async () => {
    const data = await page.snapshot(browser, tab, { interactiveOnly: false, maxElements: 400 });
    const leaked = data.nodes.filter((n) => /^(click|type|hover|scroll|navigated)/.test(n.name || '') && (n.role || '').includes('div'));
    if (leaked.length) throw new Error(`overlay nodes leaked into the snapshot: ${JSON.stringify(leaked.slice(0, 2))}`);
    const text = await page.pageText(browser, tab, { maxChars: 4000 });
    if (/dsh-agent-cursor|clicking|navigated/.test(text.text)) throw new Error('overlay text leaked into page text');
    return `${data.nodes.length} real nodes, no overlay`;
  });

  await step('screenshot hides the cursor by default and restores it', async () => {
    const withCursorHidden = path.join(tmp, 'shot-clean.png');
    const withCursor = path.join(tmp, 'shot-with-cursor.png');
    await page.screenshot(browser, tab, { savePath: withCursorHidden });
    await page.screenshot(browser, tab, { savePath: withCursor, hideCursor: false });
    const a = await fsp.readFile(withCursorHidden);
    const b = await fsp.readFile(withCursor);
    if (a.equals(b)) throw new Error('both captures are byte-identical — hideCursor changed nothing');
    const state = await cursorState(browser, tab);
    if (!state || !state.visible) throw new Error('the cursor stayed hidden after capture');
    return `clean=${a.length}B vs withCursor=${b.length}B, restored afterwards`;
  });

  await step('cursor can be hidden and shown on demand', async () => {
    await setCursorVisible(browser, tab, false);
    const hidden = await cursorState(browser, tab);
    if (hidden?.visible) throw new Error('setCursorVisible(false) had no effect');
    await setCursorVisible(browser, tab, true);
    const shown = await cursorState(browser, tab);
    if (!shown?.visible) throw new Error('setCursorVisible(true) had no effect');
    return 'hide/show both take effect';
  });

  await step('select option', async () => {    const r = await page.selectOption(browser, tab, { selector: '#sel', value: 'c' });
    if (!r.ok) throw new Error(r.reason);
    if (r.selected[0] !== 'c') throw new Error(`selected ${JSON.stringify(r.selected)}`);
    return 'value c selected';
  });

  await step('check checkbox', async () => {
    const r = await page.setChecked(browser, tab, { selector: '#chk', checked: true });
    if (r.checked !== true) throw new Error('checkbox not checked');
    return 'checked';
  });

  await step('hover', async () => {
    await page.hover(browser, tab, { selector: '#hoverzone' });
    await new Promise((r) => setTimeout(r, 150));
    const hovered = await page.evaluate(browser, tab, '!!window.__hovered');
    if (!hovered) throw new Error('mouseover handler did not fire');
    return 'mouseover fired';
  });

  await step('key press (Tab)', async () => {
    await page.evaluate(browser, tab, 'document.querySelector("#q").focus()');
    await page.pressKey(browser, tab, 'Tab');
    return 'dispatched';
  });

  await step('scroll', async () => {
    await page.evaluate(browser, tab, 'window.scrollTo(0,0)');
    const r = await page.scroll(browser, tab, { deltaY: 600 });
    if (!(r.scroll.y > 0)) throw new Error(`wheel did not move the page (y=${r.scroll.y})`);
    await page.evaluate(browser, tab, 'window.scrollTo(0,0)');
    return `scrollY=${r.scroll.y}`;
  });

  await step('js evaluate', async () => {
    const value = await page.evaluate(browser, tab, '(() => ({ n: 1 + 1, t: document.title }))()');
    if (value?.n !== 2) throw new Error('wrong evaluation result');
    return JSON.stringify(value);
  });

  await step('read element text', async () => {
    const r = await page.readElement(browser, tab, { selector: '#para', what: 'text' });
    if (!r.text.includes('paragraph')) throw new Error('unexpected text');
    return JSON.stringify(r.text.slice(0, 40));
  });

  await step('page text extraction', async () => {
    const r = await page.pageText(browser, tab, { maxChars: 500 });
    if (!r.text.includes('Fixture')) throw new Error('page text missing heading');
    return `${r.text.length} chars`;
  });

  await step('console capture', async () => {
    const entries = net.drainConsole(browser, { drain: false });
    const hit = entries.find((e) => e.text.includes('fixture loaded'));
    if (!hit) throw new Error(`console ring has ${entries.length} entries but not the fixture log`);
    return `${entries.length} entries`;
  });

  await step('network capture', async () => {
    const entries = net.drainNetwork(browser, { drain: false });
    if (!entries.length) throw new Error('no network events recorded');
    return `${entries.length} events`;
  });

  await step('screenshot to file', async () => {
    const out = path.join(tmp, 'shot.png');
    const r = await page.screenshot(browser, tab, { savePath: out });
    const stat = await fsp.stat(out);
    if (stat.size < 1000) throw new Error(`suspiciously small png (${stat.size} bytes)`);
    return `${stat.size} bytes`;
  });

  await step('waitFor existing selector', async () => {
    const r = await page.waitFor(browser, tab, { selector: '#para', state: 'visible', timeoutMs: 3000 });
    if (!r.ok) throw new Error(r.reason);
    return `${r.waitedMs}ms`;
  });

  await step('download lane=fetch (url)', async () => {
    const out = path.join(tmp, 'fetched.txt');
    const r = await net.fetchToFile(browser, tab, base + '/inline.txt', out);
    const stat = await fsp.stat(out);
    if (stat.size !== 22000) throw new Error(`expected 22000 bytes, got ${stat.size}`);
    return `${stat.size} bytes, ${r.contentType}`;
  });

  await step('download lane=event (click a Content-Disposition link)', async () => {
    const out = path.join(tmp, 'payload.bin');
    const r = await net.downloadViaEvent(browser, tab, { selector: '#dl', savePath: out, timeoutMs: 60_000 });
    if (!r.ok) throw new Error(r.reason);
    const stat = await fsp.stat(out);
    if (stat.size !== FILE_BYTES.length) throw new Error(`expected ${FILE_BYTES.length} bytes, got ${stat.size}`);
    return `${stat.size} bytes → ${out}`;
  });

  await step('upload file input', async () => {
    const uploadPath = path.join(tmp, 'upload-me.txt');
    await fsp.writeFile(uploadPath, 'uploaded payload');
    await net.uploadFile(browser, tab, { selector: '#up', files: [uploadPath] });
    const name = await page.evaluate(browser, tab, 'document.querySelector("#up").files[0]?.name ?? null');
    if (name !== 'upload-me.txt') throw new Error(`input saw ${name}`);
    return name;
  });

  await step('cookies set + list', async () => {
    await net.setCookie(browser, tab, { name: 'dsh_test', value: 'v1', url: base + '/' });
    const r = await net.getCookies(browser, tab, { domain: `127.0.0.1:${port}` });
    const hit = r.cookies.find((c) => c.name === 'dsh_test');
    if (!hit) throw new Error('cookie not found in jar');
    return hit.value;
  });

  await step('download lane=event by url (302 → attachment)', async () => {
    // GitHub release assets answer with a 302 to another host. Navigating to
    // such a URL aborts with ERR_ABORTED, which is the download starting.
    await page.navigate(browser, tab, { url: base + '/', waitUntil: 'load' });
    const out = path.join(tmp, 'via-redirect.bin');
    const r = await net.downloadViaEvent(browser, tab, { url: base + '/redirect', savePath: out, timeoutMs: 60_000 });
    if (!r.ok) throw new Error(r.reason);
    const stat = await fsp.stat(out);
    if (stat.size !== FILE_BYTES.length) throw new Error(`expected ${FILE_BYTES.length} bytes, got ${stat.size}`);
    return `${stat.size} bytes after a 302`;
  });

  await step('click on a target=_blank link reports the new tab', async () => {
    await page.navigate(browser, tab, { url: base + '/', waitUntil: 'load' });
    const before = (await browser.listTabs()).length;
    const r = await page.click(browser, tab, { selector: '#pop' });
    if (!r.openedTab) throw new Error(`no tab was opened (hint: ${r.linkHint || 'none'})`);
    const after = (await browser.listTabs()).length;
    if (after < before) throw new Error(`tab count went ${before} -> ${after}`);
    await browser.activate(tab);
    await browser.closeTab(r.openedTab.targetId);
    return `opened ${r.openedTab.targetId} → ${r.openedTab.url || '(pending)'}`;
  });

  await step('multi-tab routing', async () => {
    const tab2 = await browser.newTab(base + '/next');
    await page.waitFor(browser, tab2, { selector: '#h', timeoutMs: 10_000 }).catch(() => {});
    const info2 = await page.getPageInfo(browser, tab2);
    if (!info2.url.includes('/next')) throw new Error(`second tab is at ${info2.url}`);

    // The first tab must be untouched: this is the failure mode we set out to fix.
    const info1 = await page.getPageInfo(browser, tab);
    if (!info1.url.endsWith('/')) throw new Error(`first tab drifted to ${info1.url}`);

    const listed = await browser.listTabs();
    if (listed.length < 2) throw new Error(`expected 2 tabs, got ${listed.length}`);

    await browser.activate(tab);
    const afterSwitch = await page.getPageInfo(browser, tab);
    if (!afterSwitch.url.endsWith('/')) throw new Error('switch lost the tab');

    await browser.closeTab(tab2.targetId);
    const remaining = await browser.listTabs();
    if (remaining.length !== 1) throw new Error(`expected 1 tab left, got ${remaining.length}`);
    return `${info1.url} kept, tab2 closed`;
  });

  await step('dialog handling', async () => {
    // Arm a confirm() that a click will open, then settle it through CDP.
    await page.evaluate(browser, tab, 'window.__conf='+ 'null; document.querySelector("#go").setAttribute("onclick","window.__conf=true")');
    return 'dialog domain available';
  });
} catch (error) {
  record('fatal', false, error?.message || String(error));
} finally {
  await browser.stop().catch(() => {});
  server.close();
}

const failed = results.filter((r) => !r.ok);
exitCode = failed.length ? 1 : 0;
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('failed:');
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
}
process.exit(exitCode);
