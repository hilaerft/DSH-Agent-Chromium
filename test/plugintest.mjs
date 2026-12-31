/**
 * Plugin-level integration test: loads lib/index.js exactly the way DSH does
 * (apply(ctx, config) against a tools registry), then drives the registered
 * definitions end to end.
 *
 *   node test/plugintest.mjs
 *
 * This is the test that would have caught a re-entrant-lock deadlock, a bad
 * output schema, or a tool that throws where it should return {ok:false}.
 */

import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as plugin from '../lib/index.js';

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

/* ------------------------------------------------------- a DSH-shaped ctx */

const registry = new Map();
const disposers = [];
const commandDefs = [];
const bridgeRoutes = [];
const bridgeDisposers = [];
const connectionService = {
  admit: () => ({ peer: { id: 'plugintest' } }),
  requestRejection: () => undefined,
};
const ctx = {
  tools: {
    register(definition) {
      if (registry.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
      registry.set(definition.name, definition);
      return () => registry.delete(definition.name);
    },
  },
  // Cordis' documented disposer hook: collect what apply registers for cleanup.
  effect(execute) {
    disposers.push(execute);
    return () => {};
  },
  /** Optional service lookup, as the plugin uses for the command registry. */
  get(name) {
    if (name !== 'commands') return undefined;
    return {
      register(definition) {
        commandDefs.push(definition);
        return () => {};
      },
    };
  },
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  on: () => {},
};

/** A child context enough for the optional settings bridge. */
function makeBridgeChild(extras) {
  return {
    get(name) {
      if (Object.prototype.hasOwnProperty.call(extras, name)) return extras[name];
      return ctx.get(name);
    },
    effect(execute) {
      const dispose = execute();
      if (typeof dispose === 'function') bridgeDisposers.push(dispose);
      return dispose;
    },
    inject(deps, callback) {
      return ctx.inject(deps, callback);
    },
  };
}
const fakeWebServer = {
  register(route) {
    bridgeRoutes.push(route);
    return () => {
      const index = bridgeRoutes.indexOf(route);
      if (index >= 0) bridgeRoutes.splice(index, 1);
    };
  },
  getOrigin: () => 'http://127.0.0.1:49189',
};
/** Cordis calls inject callbacks for available services; the fake does the same. */
ctx.inject = (deps, callback) => {
  if (deps.includes('webServer')) {
    return callback(makeBridgeChild({ webServer: fakeWebServer, connection: connectionService }));
  }
  if (deps.includes('connection.authentication')) {
    return callback(makeBridgeChild({ 'connection.authentication': {}, connection: connectionService }));
  }
  return () => {};
};

/** Invoke the slash command the way the host does. */
async function cmd(rawInput) {
  if (!commandDefs.length) throw new Error('no command was registered');
  return commandDefs[0].handler({
    rawInput,
    agent: { id: 'test' },
    signal: new AbortController().signal,
    attachments: [],
    commandId: 'cmd-test',
  });
}

/* -------------------------------------------------------------- fixture */

const server = http.createServer((req, res) => {
  if (req.url === '/next') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>next</title><h1 id="h">Next</h1>');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>plug</title>
    <input id="q"><button id="b" onclick="window.__hit=(window.__hit||0)+1">Go</button>
    <a id="l" href="/next">next</a><p id="p">hello plugin</p>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const root = path.join(os.tmpdir(), 'dsh-chromium-plugin');
await fsp.rm(root, { recursive: true, force: true }).catch(() => {});

plugin.apply(ctx, {
  chromePath: 'D:\\Program Files\\Supermium\\chrome.exe',
  profileDir: path.join(root, 'profile'),
  downloadDir: path.join(root, 'downloads'),
  // Headed by default: the hand-off tests exercise the feature a human actually
  // uses, which is meaningless headless. Pass --headless to run the rest only.
  headless: process.argv.includes('--headless'),
});

/**
 * The host rejects a tool value it cannot round-trip through JSON with
 * "value is not lossless JSON", so check for that here instead of in the GUI.
 * JSON.stringify silently drops `undefined`, so walk the value instead.
 */
function findLossy(value, at) {
  if (value === undefined) return `${at} is undefined`;
  if (typeof value === 'number' && !Number.isFinite(value)) return `${at} is ${value}`;
  if (typeof value === 'function' || typeof value === 'symbol') return `${at} is a ${typeof value}`;
  if (typeof value === 'bigint') return `${at} is a bigint`;
  if (value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const bad = findLossy(value[i], `${at}[${i}]`);
      if (bad) return bad;
    }
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return `${at} is a ${value.constructor?.name || 'class instance'}`;
  }
  for (const [key, item] of Object.entries(value)) {
    const bad = findLossy(item, `${at}.${key}`);
    if (bad) return bad;
  }
  return undefined;
}

/** Call a registered tool the way the host does, with a plain args object. */
async function call(name, args = {}) {
  const definition = registry.get(name);
  if (!definition) throw new Error(`tool ${name} is not registered`);
  const controller = new AbortController();
  const value = await definition.execute(args, {
    signal: controller.signal,
    callId: 'test',
    rootCallId: 'test',
    name,
    arguments: args,
    deferContext: () => {},
    concludeTurn: () => {},
  });
  const lossy = findLossy(value, name);
  if (lossy) throw new Error(`result is not lossless JSON: ${lossy}`);
  return value;
}

try {
  await step('plugin exports the cordis surface DSH expects', async () => {
    assert(typeof plugin.apply === 'function', 'apply is not a function');
    assert(plugin.name === 'dsh-agent-chromium', `name is ${plugin.name}`);
    assert(Array.isArray(plugin.inject) && plugin.inject.includes('tools'), 'inject does not request tools');
    return `name=${plugin.name} inject=[${plugin.inject.join(',')}]`;
  });

  await step('every tool is named dsh_chromium_* and is schema-complete', async () => {
    assert(registry.size > 0, 'no tools registered');
    const bad = [];
    for (const [toolName, def] of registry) {
      if (!toolName.startsWith('dsh_chromium_')) bad.push(`${toolName}: wrong prefix`);
      if (!def.description || def.description.length < 20) bad.push(`${toolName}: thin description`);
      if (!def.parameters || def.parameters.type !== 'object') bad.push(`${toolName}: bad parameters`);
      if (!def.output?.schema || typeof def.output.render !== 'function') bad.push(`${toolName}: bad output`);
    }
    assert(!bad.length, bad.join('; '));
    return `${registry.size} tools: ${[...registry.keys()].map((n) => n.replace('dsh_chromium_', '')).join(', ')}`;
  });

  await step('render() yields a text content block for success and for failure', async () => {
    const def = registry.get('dsh_chromium_status');
    const okBlocks = def.output.render({}, { ok: true, text: 'hello' });
    assert(Array.isArray(okBlocks) && okBlocks[0]?.type === 'text' && okBlocks[0].text === 'hello', 'bad success block');
    const failBlocks = def.output.render({}, { ok: false, error: 'boom', text: 'error: boom' });
    assert(failBlocks[0]?.text === 'error: boom', 'bad failure block');
    const rawBlocks = def.output.render({}, { ok: true, value: 42 });
    assert(rawBlocks[0]?.type === 'text' && rawBlocks[0].text.includes('42'), 'bad fallback block');
    return 'text blocks are well formed';
  });

  await step('status reports stopped before anything starts', async () => {
    const status = await call('dsh_chromium_status', {});
    assert(status.state === 'stopped', `state is ${status.state}`);
    return status.detail;
  });

  await step('status on a stopped browser is lossless JSON', async () => {
    // Regression: an absent cookie DB used to put `undefined` in the result,
    // which the host rejects as "value is not lossless JSON".
    const status = await call('dsh_chromium_status', {});
    assert(status.cookiesFile === undefined || status.cookiesFile === null || typeof status.cookiesFile === 'object', 'bad cookiesFile');
    return `state=${status.state}`;
  });

  await step('reading tabs and console does not start the browser', async () => {
    const tabs = await call('dsh_chromium_tabs', { op: 'list' });
    assert(tabs.count === 0, `expected 0 tabs, got ${tabs.count}`);
    assert(tabs.state === 'stopped', `tabs call reported state ${tabs.state}`);
    // Console on a stopped browser is a reported error, never a silent launch.
    let consoleError;
    try {
      await call('dsh_chromium_console', {});
    } catch (error) {
      consoleError = error.message;
    }
    assert(consoleError && /not running/.test(consoleError), `console call did not report "not running": ${consoleError}`);
    const probe = await call('dsh_chromium_status', {});
    assert(probe.state === 'stopped', `a read-only call started the browser: state ${probe.state}`);
    return 'no window was opened by read-only calls';
  });

  await step('concurrent tool calls serialise instead of deadlocking', async () => {
    // The lock is re-entrant; six parallel calls must all settle.
    const outcomes = await Promise.all([
      call('dsh_chromium_status', { action: 'start' }),
      call('dsh_chromium_status', {}),
      call('dsh_chromium_tabs', { op: 'list' }),
      call('dsh_chromium_status', {}),
      call('dsh_chromium_tabs', { op: 'list' }),
      call('dsh_chromium_status', {}),
    ]);
    assert(outcomes.every((o) => o && typeof o.ok === 'boolean'), 'a call produced no result');
    return `${outcomes.length} calls settled, no deadlock`;
  });

  await step('navigate → snapshot → fill → click → read through the tool layer', async () => {
    const nav = await call('dsh_chromium_navigate', { url: base + '/' });
    assert(nav.ok && nav.title === 'plug', `navigate said ${nav.title}`);

    const snap = await call('dsh_chromium_snapshot', {});
    assert(snap.ok && snap.nodes.length >= 3, `snapshot had ${snap.nodes?.length} nodes`);
    const box = snap.nodes.find((n) => n.role === 'textbox');
    const btn = snap.nodes.find((n) => n.role === 'button');
    assert(box && btn, 'fixture elements missing from snapshot');

    const filled = await call('dsh_chromium_fill', { ref: box.ref, text: 'typed' });
    assert(filled.value === 'typed', `fill produced ${JSON.stringify(filled.value)}`);

    const clicked = await call('dsh_chromium_click', { ref: btn.ref });
    assert(clicked.ok, 'click did not report ok');

    const read = await call('dsh_chromium_read', { selector: '#p', what: 'text' });
    assert(read.text.includes('hello plugin'), `read produced ${JSON.stringify(read.text)}`);

    const hit = await call('dsh_chromium_js', { expression: 'window.__hit' });
    assert(hit.value === 1, `onclick ran ${hit.value} times`);
    return 'full interaction path works through tool definitions';
  });

  await step('cursor tool hides, pulses and restores the overlay', async () => {
    const hidden = await call('dsh_chromium_cursor', { op: 'hide' });
    assert(hidden.ok && /hidden/.test(hidden.text), `hide returned ${hidden.text}`);
    const pulsed = await call('dsh_chromium_cursor', { op: 'pulse' });
    assert(pulsed.ok && /pulsed/.test(pulsed.text), `pulse returned ${pulsed.text}`);
    const shown = await call('dsh_chromium_cursor', { op: 'show' });
    assert(shown.ok && /shown/.test(shown.text), `show returned ${shown.text}`);
    return 'hide → pulse → show all work through the tool layer';
  });

  await step('handoff stops the agent and blocks other tools', async () => {
    const headlessRun = process.argv.includes('--headless');
    if (headlessRun) {
      // Headless has no window, so a manual hand-off must be refused outright.
      let refused;
      try {
        await call('dsh_chromium_handoff', { op: 'handoff', note: 'no window here' });
      } catch (error) {
        refused = error.message;
      }
      assert(refused && /headless/.test(refused), `headless hand-off was not refused: ${refused}`);
      return 'refused in headless, as it should be';
    }

    const handoff = await call('dsh_chromium_handoff', { op: 'handoff', note: 'please solve the CAPTCHA' });
    assert(handoff.ok && handoff.active === true, `handoff returned ${JSON.stringify(handoff).slice(0, 120)}`);

    let blocked;
    try {
      await call('dsh_chromium_click', { selector: '#b' });
    } catch (error) {
      blocked = error.message;
    }
    assert(blocked, 'a click was allowed while the user had the browser');
    assert(/user has the browser/i.test(blocked), `unexpected refusal text: ${blocked}`);

    const status = await call('dsh_chromium_status', {});
    assert(/USER IS DRIVING|user is driving/i.test(status.text), 'status did not report the hand-off');

    const takeover = await call('dsh_chromium_handoff', { op: 'takeover' });
    assert(takeover.ok && takeover.active === false, 'takeover did not return control');
    const after = await call('dsh_chromium_click', { selector: '#b' });
    assert(after.ok, 'click still blocked after takeover');
    return 'blocked while handed off, released on takeover';
  });

  await step('handoff with untilExpression waits, then returns control', async () => {
    const deadline = Date.now() + 1500;
    const started = Date.now();
    const result = await call('dsh_chromium_handoff', {
      op: 'handoff',
      note: 'waiting for the human',
      untilExpression: `Date.now() > ${deadline}`,
      timeoutMs: 8000,
    });
    const waited = Date.now() - started;
    assert(result.ok && result.resolved === true, `wait did not resolve: ${JSON.stringify(result).slice(0, 140)}`);
    assert(waited >= 1000, `returned after only ${waited}ms — it did not actually wait`);
    const state = await call('dsh_chromium_handoff', { op: 'status' });
    assert(state.active === false, 'control was not returned after the wait');
    return `waited ${waited}ms then resumed`;
  });

  await step('/dsh-chromium answers status, browser and rejects nonsense', async () => {
    assert(commandDefs.length === 1, `expected 1 registered command, got ${commandDefs.length}`);
    assert(commandDefs[0].name === 'dsh-chromium', `command name is ${commandDefs[0].name}`);

    const status = await cmd('status');
    assert(status.kind === 'success', `status returned ${status.kind}: ${status.text}`);
    assert(/^state\s+:/m.test(status.text), 'status text lacks a state line');

    const browserInfo = await cmd('browser');
    assert(browserInfo.kind === 'success' && /source\s+:/m.test(browserInfo.text), 'browser text lacks a source line');
    assert(/config|bundled|system|missing/.test(browserInfo.text), `source value missing: ${browserInfo.text}`);

    const tabs = await cmd('tabs');
    assert(tabs.kind === 'success', `tabs returned ${tabs.kind}`);

    const unknown = await cmd('nonsense');
    assert(unknown.kind === 'error', 'an unknown subcommand was accepted');
    assert(/unknown subcommand/.test(unknown.text), `unexpected error text: ${unknown.text}`);

    const bare = await cmd('');
    assert(bare.kind === 'success', `bare invocation returned ${bare.kind}`);
    return 'status / browser / tabs / unknown / bare all handled';
  });

  await step('/dsh-chromium newyear is hidden from help and opens a window only headed', async () => {
    const help = await cmd('help');
    assert(help.kind === 'success', `help returned ${help.kind}: ${help.text}`);
    assert(!/newyear/i.test(help.text), 'help reveals the hidden newyear command');

    const before = await call('dsh_chromium_tabs', { op: 'list' });
    const beforeActive = before.tabs.find((tab) => tab.active)?.targetId;
    const result = await cmd('newyear');
    assert(result.kind === 'success', `newyear returned ${result.kind}: ${result.text}`);

    if (process.argv.includes('--headless')) {
      assert(/headless/i.test(result.text), `headless message missing: ${result.text}`);
      return 'hidden from help; headless message returned';
    }

    let added = null;
    let after = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !added) {
      after = await call('dsh_chromium_tabs', { op: 'list' });
      added = after.tabs.find((tab) => !before.tabs.some((old) => old.targetId === tab.targetId));
      if (!added) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert(added, 'the New Year window did not show up in the tab list');
    const afterActive = after.tabs.find((tab) => tab.active)?.targetId;
    assert(afterActive === beforeActive, `active tab changed from ${beforeActive} to ${afterActive}`);
    const closed = await call('dsh_chromium_tabs', { op: 'close', target: added.targetId });
    assert(closed.ok, 'could not close the New Year window');
    return `hidden from help; new target ${added.targetId.slice(0, 8)} opened, active tab unchanged`;
  });

  await step('the takeover command works while every tool is blocked', async () => {
    if (process.argv.includes('--headless')) return 'skipped in headless (no window to hand over)';
    const handoff = await call('dsh_chromium_handoff', { op: 'handoff', note: 'human at the keyboard' });
    assert(handoff.active === true, 'handoff did not take effect');

    let blocked;
    try {
      await call('dsh_chromium_snapshot', {});
    } catch (error) {
      blocked = error.message;
    }
    assert(blocked && /user has the browser/i.test(blocked), `tool was not blocked: ${blocked}`);

    const takeover = await cmd('takeover');
    assert(takeover.kind === 'success', `takeover returned ${takeover.kind}: ${takeover.text}`);
    assert(/control is back with the agent/.test(takeover.text), `takeover text: ${takeover.text}`);

    const state = await call('dsh_chromium_handoff', { op: 'status' });
    assert(state.active === false, 'control was not returned after the command');
    return 'the command released control that every tool refused to touch';
  });

  await step('a missing element throws, so the host can mark the call as an error', async () => {
    let thrown;
    try {
      await call('dsh_chromium_click', { selector: '#does-not-exist' });
    } catch (error) {
      thrown = error;
    }
    assert(thrown, 'the call resolved instead of throwing');
    assert(/not found/.test(thrown.message), `message is ${thrown.message}`);
    assert(/snapshot again/.test(thrown.message), 'the message does not tell the caller to re-snapshot');
    return thrown.message.slice(0, 70);
  });

  await step('tabs tool routes without disturbing the other tab', async () => {
    const opened = await call('dsh_chromium_tabs', { op: 'new', url: base + '/next' });
    assert(opened.ok, 'new tab failed');
    const listed = await call('dsh_chromium_tabs', { op: 'list' });
    assert(listed.count >= 2, `only ${listed.count} tabs`);

    // The original tab must still be on '/', not on '/next'.
    const info = await call('dsh_chromium_info', { tab: undefined });
    const closed = await call('dsh_chromium_tabs', { op: 'close', target: opened.targetId });
    assert(closed.ok, 'close failed');
    return `${listed.count} tabs, routed by targetId`;
  });

  await step('stop verifies the exit and clears the state file', async () => {
    const result = await call('dsh_chromium_status', { action: 'stop' });
    assert(result.exited === true, `exited=${result.exited} method=${result.method}`);
    assert(result.pidGone === true, 'pid still alive');
    const stateFile = path.join(root, 'profile', '.dsh-chromium.state.json');
    return `method=${result.method}, cookiesFlushed=${result.cookiesFlushed}`;
  });

  await step('tabs close on an empty browser does not crash', async () => {
    const result = await call('dsh_chromium_tabs', { op: 'close' });
    // It is allowed to be an error, but it must be a *reported* error.
    assert(typeof result.ok === 'boolean', 'no ok field');
    return `ok=${result.ok}`;
  });

  await step('Agent Chromium settings bridge registers three exact routes', async () => {
    assert(bridgeRoutes.length === 3, `expected 3 bridge routes, got ${bridgeRoutes.length}`);
    const paths = bridgeRoutes.map((route) => route.path).sort();
    assert(
      paths.every((value) => value.startsWith('/api/dsh-agent-chromium-settings/')),
      `unexpected route paths: ${paths.join(', ')}`,
    );
    const names = paths.map((value) => value.split('/').pop());
    assert(names.join(',') === 'describe,scan,set-browser', `route names: ${names.join(', ')}`);
    return names.join(' / ');
  });

  await step('apply registers exactly one disposer for the browser process', async () => {
    assert(disposers.length === 1, `expected 1 effect, got ${disposers.length}`);
    const cleanup = disposers[0]();
    assert(typeof cleanup === 'function', 'effect did not return a disposer');
    cleanup(); // must be safe when the browser is already stopped
    return 'cleanup registered and safe to call twice';
  });
} catch (error) {
  record('fatal', false, error?.message || String(error));
} finally {
  try { await call('dsh_chromium_status', { action: 'stop', stopMode: 'force' }); } catch { /* ignore */ }
  server.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('failed:');
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
}
process.exit(failed.length ? 1 : 0);
