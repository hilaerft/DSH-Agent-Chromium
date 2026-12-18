/**
 * Lifecycle conformance tests — one block per failure the old tool set had.
 *
 *   node test/lifecycle.mjs
 *
 * 1. one source of truth for "is it running"
 * 2. a CDP ACK is not a shutdown (pid + endpoint + cookies are the evidence)
 * 3. the debug port can be pinned, or discovered — never assumed
 * 4. shutdown only touches our own pid, and flushes cookies on the way out
 * 5. a restarted host adopts the browser it started instead of leaking an orphan
 */

import http from 'node:http';
import net from 'node:net';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { BrowserHost, findChromeBinary, pidAlive, DEFAULT_CHROME_PATH } from '../lib/browser.js';
import { pollUntil } from '../lib/cdp.js';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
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
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const chromePath = findChromeBinary(DEFAULT_CHROME_PATH);
const root = path.join(os.tmpdir(), 'dsh-chromium-lifecycle');
await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
const profileDir = path.join(root, 'profile');

const make = (overrides = {}) =>
  new BrowserHost({
    chromePath,
    profileDir,
    downloadDir: path.join(root, 'downloads'),
    headless: true,
    log: (m) => console.log(`  [browser] ${m}`),
    ...overrides,
  });

/* 0 — a cookie written before shutdown is the proof that flush happened */
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>life</title><h1>ok</h1>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const hostA = make();
let adoptedHost = null;

try {
  await step('1a. probe before start says stopped, and agrees with itself', async () => {
    const a = await hostA.probe();
    const b = await hostA.probe();
    assert(a.state === 'stopped', `state is ${a.state}`);
    assert(a.running === b.running && a.pidAlive === b.pidAlive, 'two probes disagreed');
    return a.detail;
  });

  let pid = null;
  await step('1b. after start, pid-alive and endpoint-alive agree', async () => {
    await hostA.ensure();
    const probe = await hostA.probe();
    pid = probe.pid;
    assert(probe.running === true, `running=${probe.running}`);
    assert(probe.pidAlive === true, 'pid not alive');
    assert(probe.endpointAlive === true, 'endpoint not answering');
    assert(pidAlive(pid), 'os-level liveness disagrees with probe');
    return `pid ${pid} on port ${probe.port}`;
  });

  await step('3a. auto port is discovered, not assumed', async () => {
    const probe = await hostA.probe();
    assert(probe.port > 0, 'no port discovered');
    const marker = await fsp.readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
    const declared = Number.parseInt(marker.split(/\r?\n/)[0], 10);
    assert(Number(declared) === Number(probe.port), `marker says ${declared}, probe says ${probe.port}`);
    return `port ${probe.port} matches DevToolsActivePort`;
  });

  await step('5a. a second host adopts the running browser instead of spawning one', async () => {
    const hostB = make();
    await hostB.ensure();
    const probe = await hostB.probe();
    assert(probe.running, `adopted host reports ${probe.state}`);
    assert(probe.pid === pid, `adopted pid ${probe.pid} != original ${pid}`);
    assert(probe.adopted === true, 'adopted flag not set');
    // Leave hostB in place to run the shutdown test.
    adoptedHost = hostB;
    return `both hosts agree on pid ${pid}`;
  });

  await step('2a. Browser.close ACK is verified against the real process', async () => {
    await adoptedHost.stop({ mode: 'graceful' });
    // Independent check that does not trust the plugin's own report.
    const alive = pidAlive(pid);
    assert(!alive, `pid ${pid} is still alive after a graceful stop`);
    return `pid ${pid} confirmed gone by the OS`;
  });

  await step('4a. state file is cleared, so no orphan is adopted later', async () => {
    const stateFile = path.join(profileDir, '.dsh-chromium-state.json');
    const exists = await fsp.stat(stateFile).then(() => true).catch(() => false);
    assert(!exists, 'state file survived the shutdown');
    const markerExists = await fsp
      .stat(path.join(profileDir, 'DevToolsActivePort'))
      .then(() => true)
      .catch(() => false);
    assert(!markerExists, 'DevToolsActivePort survived the shutdown');
    return 'state file and port marker removed';
  });

  await step('3b. a pinned debug port is honoured exactly', async () => {
    const wanted = await freePort();
    const pinned = make({ port: wanted });
    await pinned.ensure();
    const probe = await pinned.probe();
    assert(probe.running, `pinned host is ${probe.state}`);
    assert(probe.port === wanted, `expected port ${wanted}, got ${probe.port}`);
    await pinned.stop({ mode: 'graceful' });
    return `pinned port ${wanted} used and released`;
  });

  await step('4b. graceful shutdown actually flushes cookies to disk', async () => {
    const host = make();
    await host.ensure();
    const tab = await host.resolveTab();
    const { evaluate } = await import('../lib/page.js');
    const netMod = await import('../lib/net.js');
    await evaluate(host, tab, 'location.href').catch(() => {});
    await netMod.setCookie(host, tab, {
      name: 'dsh_flush_probe',
      value: 'persisted',
      domain: 'example.com',
      path: '/',
      expires: Math.floor(Date.now() / 1000) + 86_400,
    });
    const result = await host.stop({ mode: 'graceful' });
    assert(result.exited, 'process did not exit');
    assert(result.cookiesFlushed, `no cookie write detected (before=${JSON.stringify(result.cookiesBefore)}, after=${JSON.stringify(result.cookiesAfter)})`);

    // Re-open the same profile and read the cookie back: flush is not a claim, it is data.
    const host2 = make();
    await host2.ensure();
    const tab2 = await host2.resolveTab();
    const jar = await netMod.getCookies(host2, tab2, {});
    const hit = jar.cookies.find((c) => c.name === 'dsh_flush_probe');
    await host2.stop({ mode: 'graceful' });
    assert(hit, 'cookie did not survive the restart — the graceful close did not flush');
    return `cookie survived (${hit.value}), ${result.cookiesAfter.path}`;
  });

  await step('4c. force stop only kills our own pid tree', async () => {
    const host = make();
    await host.ensure();
    const probe = await host.probe();
    const target = probe.pid;
    // A second browser we do not own must be untouched.
    const bystander = make({ profileDir: path.join(root, 'bystander'), downloadDir: path.join(root, 'bystander-dl') });
    await bystander.ensure();
    const bystanderPid = (await bystander.probe()).pid;

    const result = await host.stop({ mode: 'force' });
    assert(result.exited, 'force stop did not exit');
    assert(!pidAlive(target), `pid ${target} still alive`);
    assert(pidAlive(bystanderPid), `bystander pid ${bystanderPid} was killed too — scope leak`);

    await bystander.stop({ mode: 'graceful' });
    return `killed ${target}, spared ${bystanderPid}`;
  });
} catch (error) {
  record('fatal', false, error?.message || String(error));
} finally {
  await hostA.stop({ mode: 'force' }).catch(() => {});
  server.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('failed:');
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
}
process.exit(failed.length ? 1 : 0);

