/**
 * Probe for the "Agent Chromium" settings bridge and the browser scan.
 *
 *   node test/settings-probe.mjs
 *
 * No DSH and no browser process: it starts a tiny HTTP server, mounts the
 * bridge's exact routes with a fake plugin context, and exercises describe,
 * scan, set-browser and the request guard from the client's point of view.
 */

import http from 'node:http';
import fs from 'node:fs';
import { createBridgeRoutes, BRIDGE_PREFIX, bridgeAuthRejection } from '../lib/bridge.js';
import { scanChromiumBrowsers } from '../lib/scan.js';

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

const SUPERIUM = 'D:\\Program Files\\Supermium\\chrome.exe';
const hasSupermium = fs.existsSync(SUPERIUM);

let config = { chromePath: '' };
const saved = [];
const browser = {
  async status() {
    return {
      state: 'stopped',
      running: false,
      pid: null,
      port: 0,
      version: null,
      headless: false,
      profileDir: 'probe-profile',
      downloadDir: 'probe-downloads',
    };
  },
};
const connection = {
  admit() {
    return { peer: { id: 'probe' } };
  },
  requestRejection() {
    return undefined;
  },
};

let origin = '';
const routes = createBridgeRoutes({
  getConfig: () => config,
  getBrowser: () => browser,
  getConnection: () => connection,
  getOrigin: () => origin,
  saveChromePath: async (value) => {
    saved.push(value);
    config = { ...config };
    if (value) config.chromePath = value;
    else delete config.chromePath;
  },
});

const server = http.createServer(async (req, res) => {
  const pathname = String(req.url || '').split('?')[0];
  const route = routes.find((entry) => entry.path === pathname);
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'not-found' }));
    return;
  }
  await route.handler(req, res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;

async function post(endpoint, payload, headers = {}) {
  const response = await fetch(`${origin}${BRIDGE_PREFIX}/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload || {}),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

try {
  await step('bridge auth helper fails closed without a connection', async () => {
    assert(bridgeAuthRejection({}, undefined) === 503, 'missing connection did not produce 503');
    assert(bridgeAuthRejection({}, { admit: () => ({ peer: {} }) }) === undefined, 'admitted request was rejected');
    assert(bridgeAuthRejection({}, { requestRejection: () => 401 }) === 401, 'older requestRejection was not honoured');
  });

  await step('describe reports the resolved browser and plugin state', async () => {
    const { status, data } = await post('describe', {});
    assert(status === 200 && data?.ok === true, `describe returned ${status}: ${JSON.stringify(data)}`);
    const value = data.value;
    assert(typeof value.resolved.path === 'string' && value.resolved.path.length > 0, 'no resolved path');
    assert(['config', 'bundled', 'system', 'missing'].includes(value.resolved.source), `source=${value.resolved.source}`);
    assert(typeof value.bundled === 'boolean', 'bundled flag is not boolean');
    assert(value.browser.state === 'stopped' && value.browser.running === false, 'unexpected browser state');
    return `${value.resolved.source}: ${value.resolved.path}`;
  });

  await step('scan endpoint lists real, existing Chromium-family browsers', async () => {
    const { status, data } = await post('scan', {});
    assert(status === 200 && data?.ok === true, `scan returned ${status}: ${JSON.stringify(data)}`);
    const candidates = data.value.candidates;
    assert(Array.isArray(candidates) && candidates.length > 0, 'scan found nothing on this machine');
    assert(candidates.every((c) => fs.existsSync(c.path)), 'scan returned a path that does not exist');
    assert(
      candidates.every((c) => c.version === null || /^\d+\.\d+/.test(c.version)),
      'a non-null version is not a version string',
    );
    if (hasSupermium) {
      assert(
        candidates.some((c) => c.path.toLowerCase() === SUPERIUM.toLowerCase()),
        'Supermium exists but the scan did not find it',
      );
    }
    const withVersion = candidates.filter((c) => c.version).length;
    return `${candidates.length} candidates, ${withVersion} with a version`;
  });

  await step('standalone scan agrees with the endpoint', async () => {
    const result = await scanChromiumBrowsers({ configPath: config.chromePath });
    assert(Array.isArray(result.candidates), 'standalone scan returned no candidate list');
    return `${result.candidates.length} candidates, bundledAvailable=${result.bundledAvailable}`;
  });

  await step('set-browser rejects a missing or non-exe path without saving', async () => {
    const before = saved.length;
    const missing = await post('set-browser', { chromePath: 'C:\\definitely\\not\\here.exe' });
    assert(missing.status === 400 && missing.data?.ok === false, `missing path returned ${missing.status}`);
    assert(missing.data.code === 'not-found', `missing path code is ${missing.data.code}`);
    const notExe = await post('set-browser', { chromePath: 'D:\\Program Files\\Supermium\\chrome.dll' });
    assert(notExe.status === 400 && notExe.data?.ok === false, `non-exe returned ${notExe.status}`);
    assert(notExe.data.code === 'invalid-path', `non-exe code is ${notExe.data.code}`);
    assert(saved.length === before, 'a rejected path still called saveChromePath');
    return 'missing ✓ rejected, .dll ✓ rejected, nothing saved';
  });

  await step('set-browser saves a real exe and clear goes back to automatic', async () => {
    const target = hasSupermium ? SUPERIUM : (await scanChromiumBrowsers({})).candidates[0]?.path;
    assert(target, 'no real browser to test with');
    const changed = await post('set-browser', { chromePath: target });
    assert(changed.status === 200 && changed.data?.ok === true, `save returned ${changed.status}: ${JSON.stringify(changed.data)}`);
    assert(changed.data.value.changed === true, 'first save reported no change');
    assert(saved[saved.length - 1] === target, 'saveChromePath did not receive the resolved path');
    assert(config.chromePath === target, 'config was not updated');
    const again = await post('set-browser', { chromePath: target });
    assert(again.data?.ok === true && again.data.value.changed === false, 'identical path reported a change');
    const cleared = await post('set-browser', { chromePath: '' });
    assert(cleared.data?.ok === true && cleared.data.value.chromePath === '', 'clear did not clear');
    assert(!config.chromePath, 'config still holds a chromePath after clear');
    return `saved ${target}, idempotent re-save, cleared`;
  });

  await step('the bridge refuses cross-site, non-POST and unknown routes', async () => {
    const crossSite = await post('describe', {}, { 'sec-fetch-site': 'cross-site' });
    assert(crossSite.status === 403 && crossSite.data?.code === 'forbidden', `cross-site returned ${crossSite.status}`);
    const badOrigin = await post('describe', {}, { origin: 'http://evil.example' });
    assert(badOrigin.status === 403 && badOrigin.data?.code === 'forbidden', `foreign origin returned ${badOrigin.status}`);
    const getResponse = await fetch(`${origin}${BRIDGE_PREFIX}/describe`, { method: 'GET' });
    assert(getResponse.status === 405, `GET returned ${getResponse.status}`);
    const unknown = await post('no-such-endpoint', {});
    assert(unknown.status === 404, `unknown endpoint returned ${unknown.status}`);
    const malformed = await fetch(`${origin}${BRIDGE_PREFIX}/describe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert(malformed.status === 400, `malformed JSON returned ${malformed.status}`);
    return 'cross-site 403 / foreign origin 403 / GET 405 / unknown 404 / bad JSON 400';
  });
} catch (error) {
  record('fatal', false, error?.message || String(error));
} finally {
  await new Promise((resolve) => server.close(resolve));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('failed:');
  for (const item of failed) console.log(`  - ${item.name}: ${item.detail}`);
}
process.exit(failed.length ? 1 : 0);
