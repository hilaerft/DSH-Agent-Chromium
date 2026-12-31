/**
 * dsh-agent-chromium — browser-automation tools for DSH that speak CDP directly to a
 * Chromium-family binary (Supermium by default) instead of shelling out to a
 * packaged runtime.
 *
 * Two conventions this file holds to:
 *  - A tool FAILS by throwing. Returning `{ok:false}` would render as a normal
 *    success card, so every hard failure throws and lets the host mark the call
 *    as an error.
 *  - Read-only tools never start the browser. Asking "what tabs are open" must
 *    not pop a window on the user's desktop.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { BrowserHost, findChromeBinary, resolveChrome, DEFAULT_CHROME_PATH, defaultProfileDir, defaultDownloadDir } from './browser.js';
import { CdpError } from './cdp.js';
import * as page from './page.js';
import * as net from './net.js';
import { cursorPulse, setCursorVisible, setBanner } from './cursor.js';
import { createBridgeRoutes } from './bridge.js';
import { showNewYear } from './newyear.js';

export const name = 'dsh-agent-chromium';
export const inject = ['tools'];

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    text: { type: 'string' },
    targetId: { type: 'string' },
    url: { type: 'string' },
    title: { type: 'string' },
    path: { type: 'string' },
    bytes: { type: 'integer' },
    count: { type: 'integer' },
  },
};

function render(_args, value) {
  const v = value;
  if (v && typeof v === 'object' && typeof v.text === 'string') return [{ type: 'text', text: v.text }];
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

/** Shared parameter shapes, so every tool describes its handles the same way. */
const TAB_PARAM = {
  type: 'string',
  description: 'targetId, a URL substring, or a title substring; omit for the active tab (see dsh_chromium_tabs op=list)',
};
const REF_PARAM = {
  oneOf: [{ type: 'integer' }, { type: 'string' }],
  description: 'the number dsh_chromium_snapshot printed, e.g. 12 — square brackets optional',
};
const SELECTOR_PARAM = { type: 'string', description: 'CSS selector, if you have no ref' };

/**
 * Tool results must survive a JSON round trip: the host rejects a value that
 * loses anything (undefined properties, NaN, class instances) with
 * "value is not lossless JSON". Optional fields are normalised here once,
 * instead of at each of the 23 call sites.
 */
function toLossless(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'number') return Number.isFinite(value) ? value : null;
  if (kind === 'bigint') return value.toString();
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'function' || kind === 'symbol') return null;
  if (Array.isArray(value)) return value.map(toLossless);
  if (kind === 'object') {
    const plain = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      plain[key] = toLossless(item);
    }
    return plain;
  }
  return null;
}

let sharedHost = null;

class ToolError extends Error {}

function fail(message) {
  throw new ToolError(message);
}

function createHost(config) {
  const port = Number(config.port);
  const resolved = resolveChrome(config.chromePath, config.chromiumDir);
  const host = new BrowserHost({
    chromePath: resolved.path,
    profileDir: config.profileDir || defaultProfileDir(),
    downloadDir: config.downloadDir || defaultDownloadDir(),
    headless: config.headless === true,
    windowSize: config.windowSize || '1440,900',
    port: Number.isFinite(port) && port > 0 ? port : 0,
    extraArgs: Array.isArray(config.extraArgs) ? config.extraArgs : [],
    log: () => {},
  });
  // The cursor overlay is a human affordance, so it is a config choice.
  host.cursorEnabled = config.showCursor !== false;
  /** config | bundled | system | missing — printed by dsh_chromium_status. */
  host.chromeSource = resolved.source;
  return host;
}

export function apply(ctx, config = {}) {
  sharedHost = createHost(config);
  const browser = sharedHost;
  const toolNames = [];

  const register = (definition) => {
    const dispose = ctx.tools.register({ ...definition, output: { schema: OUTPUT_SCHEMA, render } });
    toolNames.push(definition.name);
    return dispose;
  };

  /** Act tools: start the browser if it is not running, then pick the tab. */
  const requireTab = (args) => browser.resolveTab(args?.tab);

  /**
   * Read tools: never start anything. Returns null when nothing is running so
   * the caller can answer from the probe instead of launching a browser.
   */
  const optionalTab = async (args) => {
    const probe = await browser.probe();
    if (!probe.running) return null;
    return browser.resolveTab(args?.tab);
  };

  const tool = (definition) => {
    const inner = definition.execute;
    register({
      ...definition,
      execute: async (args, exec) => {
        if (exec?.signal?.aborted) throw new Error('cancelled before the call started');
        // While a human has the window, only the tool that hands it back and the
        // status probe are allowed. Everything else would fight the person.
        const ownsControl = definition.name === 'dsh_chromium_handoff' || definition.name === 'dsh_chromium_status';
        if (browser.handoff.active && !ownsControl) {
          const since = new Date(browser.handoff.since).toISOString();
          throw new Error(
            `the user has the browser (handed off since ${since}${browser.handoff.note ? `: ${browser.handoff.note}` : ''}). ` +
              'Wait for them, then call dsh_chromium_handoff op=takeover.',
          );
        }
        try {
          return toLossless(await browser.run(() => inner(args || {}, exec)));
        } catch (error) {
          if (error instanceof ToolError || error instanceof CdpError) throw new Error(error.message);
          throw new Error(`unexpected failure: ${error?.message || error}`);
        }
      },
    });
  };

  const notRunning = (what) =>
    `browser is not running, so there ${what === 'one' ? 'is' : 'are'} no ${what} to show. ` +
    'Call dsh_chromium_status with action=start to launch it.';

  /* --------------------------------------------------------------- status/ctl */

  tool({
    name: 'dsh_chromium_status',
    description:
      'The single source of truth for the browser: probes our own pid and the debug endpoint and reports both, so "not running" ' +
      'and "pid alive" can never disagree. state is one of stopped / running / wedged / orphan-endpoint / exited. ' +
      'action=start launches or adopts the browser and silently replaces a wedged process (recent events say when that happened). ' +
      'action=stop shuts down and verifies the exit; stopMode=graceful (default) flushes cookies so logins survive, ' +
      'stopMode=force only when graceful failed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'stop'], description: 'default status' },
        stopMode: { type: 'string', enum: ['graceful', 'force'], description: 'default graceful' },
      },
    },
    execute: async (args) => {
      const action = args.action || 'status';

      if (action === 'start') {
        await browser.ensure();
        const status = await browser.status();
        return {
          ok: status.running,
          ...status,
          text: [
            `state    : ${status.state}  (${status.detail})`,
            `binary   : ${status.chromePath}   [${status.chromeSource}]`,
            `version  : ${status.version?.['Browser'] || 'unknown'}`,
            `pid      : ${status.pid ?? '—'}   port: ${status.port || '—'}${status.adopted ? '   (adopted from a previous host run)' : ''}`,
            `port conf: ${status.fixedPort ? `pinned to ${status.fixedPort}` : 'auto-discovered'}`,
            `profile  : ${status.profileDir}`,
            `downloads: ${status.downloadDir}`,
            ...eventLines(status.events),
          ].join('\n'),
        };
      }

      if (action === 'stop') {
        const result = await browser.stop({ mode: args.stopMode || 'graceful' });
        const endpointText =
          result.endpoint === 'none' ? 'n/a (no process was running)' : result.endpointClosed ? 'closed' : 'still answering';
        const lines = [
          `shutdown : ${result.method}${result.exited ? '' : '  ** DID NOT EXIT **'}`,
          `pid gone : ${result.pidGone}`,
          `endpoint : ${endpointText}`,
          `cookies  : ${result.cookiesFlushed ? 'written (session cookies flushed → logins survive)' : 'no write detected (nothing to flush, or a forced kill)'}`,
        ];
        if (result.cookiesAfter?.path) {
          lines.push(`cookies  : ${result.cookiesAfter.path} @ ${new Date(result.cookiesAfter.mtimeMs).toISOString()}`);
        }
        lines.push('', result.graceNote);
        return { ok: result.ok, ...result, text: lines.join('\n') };
      }

      const status = await browser.status();
      const lines = [
        `state    : ${status.state}`,
        `detail   : ${status.detail}`,
        `pid      : ${status.pid ?? '—'}  alive=${status.pidAlive}${status.adopted ? '  (adopted)' : ''}`,
        `endpoint : port ${status.port || '—'}  answering=${status.endpointAlive}`,
        `port conf: ${status.fixedPort ? `pinned to ${status.fixedPort}` : 'auto-discovered (set config.port to pin it)'}`,
        `version  : ${status.version?.['Browser'] || '—'}`,
        `binary   : ${status.chromePath}   [${status.chromeSource}]`,
        `profile  : ${status.profileDir}`,
        `download : ${status.downloadDir}`,
        `headless : ${status.headless}`,
      ];
      if (browser.handoff.active) {
        lines.push(
          `handoff  : THE USER IS DRIVING since ${new Date(browser.handoff.since).toISOString()}` +
            `${browser.handoff.note ? ` — ${browser.handoff.note}` : ''} (op=takeover to resume)`,
        );
      }
      if (status.cookiesFile) {
        lines.push(
          `cookies  : ${status.cookiesFile.path} (${status.cookiesFile.bytes} bytes, ${new Date(status.cookiesFile.mtimeMs).toISOString()})`,
        );
      }
      if (status.lastExit) {
        lines.push(`lastExit : code=${status.lastExit.code} signal=${status.lastExit.signal} at ${new Date(status.lastExit.at).toISOString()}`);
      }
      lines.push(...eventLines(status.events));
      lines.push('');
      lines.push(status.tabs.length ? 'tabs:' : 'tabs: (none — action=start to launch)');
      for (const tab of status.tabs) {
        lines.push(`  ${tab.active ? '*' : ' '} ${tab.targetId}  ${tab.url}${tab.title ? `  "${tab.title.slice(0, 60)}"` : ''}`);
      }
      return { ok: true, ...status, text: lines.join('\n') };
    },
  });

  function eventLines(events) {
    if (!events?.length) return [];
    const recent = events.slice(-5);
    return ['', 'recent events:', ...recent.map((e) => `  ${new Date(e.at).toISOString().slice(11, 19)}  ${e.kind}: ${e.message}`)];
  }

  /* -------------------------------------------------------------- navigation */

  tool({
    name: 'dsh_chromium_navigate',
    description:
      'Open a URL in the active (or named) tab and wait for it to load. Accepts bare hosts ("example.com") as well as full URLs. ' +
      'Retries once automatically because the first navigation on this host can stall. ' +
      'Refs from an earlier dsh_chromium_snapshot become invalid after this call.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'absolute URL, or a bare host like example.com' },
        waitUntil: { type: 'string', enum: ['load', 'networkidle', 'none'], description: 'default load' },
        timeoutMs: { type: 'integer', description: 'default 30000' },
        tab: TAB_PARAM,
      },
      required: ['url'],
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.navigate(browser, tab, args);
      return {
        ok: true,
        ...result,
        text: [
          `navigated: ${result.url}`,
          `title    : ${result.title}`,
          `ready    : ${result.readyState}  viewport ${result.viewport.w}x${result.viewport.h}`,
          `tab      : ${result.targetId}`,
          '',
          'Element refs from before this call are stale; take a fresh snapshot.',
        ].join('\n'),
      };
    },
  });

  tool({
    name: 'dsh_chromium_info',
    description: 'Current page state: url, title, readyState, viewport size and scroll position.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { tab: TAB_PARAM },
    },
    execute: async (args) => {
      const tab = await optionalTab(args);
      if (!tab) fail(notRunning('page'));
      const info = await page.getPageInfo(browser, tab);
      return {
        ok: true,
        ...info,
        text: [
          `url      : ${info.url}`,
          `title    : ${info.title}`,
          `ready    : ${info.readyState}`,
          `viewport : ${info.viewport.w}x${info.viewport.h}   scroll ${info.scroll.x},${info.scroll.y}`,
          `document : ${info.doc.scrollWidth}x${info.doc.scrollHeight}`,
          `tab      : ${info.targetId}`,
        ].join('\n'),
      };
    },
  });

  /* ------------------------------------------------------------------ reading */

  tool({
    name: 'dsh_chromium_snapshot',
    description:
      'Read the page as a compact list of actionable elements, each with a [ref] number you pass to click/fill/read. ' +
      'Refs stay valid for the same element across repeated snapshots of one document; they expire when the page navigates. ' +
      'A truncated result reports the offset to continue from.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxElements: { type: 'integer', description: 'default 200' },
        offset: { type: 'integer', description: 'skip this many matches, to page through a long result (default 0)' },
        interactiveOnly: { type: 'boolean', description: 'default true; false also lists headings and paragraphs' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const data = await page.snapshot(browser, tab, {
        maxElements: args.maxElements ?? 200,
        interactiveOnly: args.interactiveOnly !== false,
        offset: args.offset ?? 0,
      });
      return {
        ok: true,
        url: data.url,
        title: data.title,
        count: data.nodes.length,
        truncated: data.truncated,
        offset: data.offset,
        matched: data.matched,
        nodes: data.nodes,
        text: page.formatSnapshot(data),
      };
    },
  });

  tool({
    name: 'dsh_chromium_read',
    description:
      'Read one element by ref or CSS selector: what="text" (default), "html", "value", "attribute" (needs attribute), ' +
      '"visible", "enabled" or "count".',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        what: { type: 'string', enum: ['text', 'html', 'value', 'attribute', 'visible', 'enabled', 'count'], description: 'default text' },
        attribute: { type: 'string', description: 'required when what=attribute' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await optionalTab(args);
      if (!tab) fail(notRunning('page'));
      const result = await page.readElement(browser, tab, args);
      let text;
      switch (args.what) {
        case 'html':
          text = result.html;
          break;
        case 'value':
          text = `value: ${JSON.stringify(result.value)}`;
          break;
        case 'attribute':
          text = `${result.attribute} = ${JSON.stringify(result.value)}`;
          break;
        case 'visible':
          text = `visible: ${result.visible}`;
          break;
        case 'enabled':
          text = `enabled: ${result.enabled}`;
          break;
        case 'count':
          text = `count: ${result.count}`;
          break;
        default:
          text = result.text;
      }
      return { ok: true, ...result, text: result.url ? `url: ${result.url}\n${text}` : text };
    },
  });

  tool({
    name: 'dsh_chromium_text',
    description:
      'Extract the visible text of the page (scripts and styles stripped), truncated to maxChars with the total reported.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxChars: { type: 'integer', description: 'default 20000' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await optionalTab(args);
      if (!tab) fail(notRunning('page'));
      const result = await page.pageText(browser, tab, args);
      const header = `url : ${result.url}`;
      const footer = result.truncated
        ? `\n… truncated at ${result.text.length} of ${result.total} chars (raise maxChars for more)`
        : '';
      return { ok: true, ...result, text: `${header}\n\n${result.text}${footer}` };
    },
  });

  /* -------------------------------------------------------------- interaction */

  tool({
    name: 'dsh_chromium_click',
    description:
      'Click an element by ref or CSS selector (real mouse events at its centre), or by viewport x+y. ' +
      'Reports a navigation the click caused, and any JavaScript dialog it opened (settle it with dsh_chromium_dialog).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        x: { type: 'number', description: 'viewport x, only together with y' },
        y: { type: 'number', description: 'viewport y, only together with x' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'default left' },
        clickCount: { type: 'integer', description: '2 = double click; default 1' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.click(browser, tab, args);
      const where = args.ref !== undefined ? `ref ${args.ref}` : args.selector || `${result.x},${result.y}`;
      const lines = [
        `clicked ${where} (${result.button}${result.clickCount > 1 ? ` x${result.clickCount}` : ''}) at ${result.x},${result.y}`,
      ];
      if (result.navigated) lines.push(`navigated: ${result.navigated}  — refs are stale; take a new snapshot`);
      if (result.openedTab) lines.push(`opened tab: ${result.openedTab.targetId} → ${result.openedTab.url}`);
      if (result.dialog) lines.push(`dialog   : ${result.dialog.type} — "${result.dialog.message}" (call dsh_chromium_dialog)`);
      if (result.linkHint) lines.push(`hint     : ${result.linkHint}`);
      return { ok: true, ...result, text: lines.join('\n') };
    },
  });

  tool({
    name: 'dsh_chromium_fill',
    description:
      'Type text into an input, textarea or contenteditable by ref/selector. Replaces the current value unless append:true. ' +
      'Empty text clears the field (and reports whether it is empty afterwards). submit:true presses Enter.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        text: { type: 'string', description: 'empty string clears the field' },
        append: { type: 'boolean', description: 'append instead of replacing; default false' },
        submit: { type: 'boolean', description: 'press Enter after typing; default false' },
        tab: TAB_PARAM,
      },
      required: ['text'],
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.fill(browser, tab, args);
      const lines = [`typed ${JSON.stringify(args.text)} → field now ${JSON.stringify(result.value ?? '')}`];
      if (args.text === '' && result.cleared === false) {
        lines.push(`warning  : the field is not empty — ${JSON.stringify(result.value)}; it may not support clearing this way`);
      }
      if (result.submitted) lines.push('submitted with Enter');
      return { ok: true, ...result, text: lines.join('\n') };
    },
  });

  tool({
    name: 'dsh_chromium_key',
    description:
      `Press a key or combination in the focused element: "Enter", "Tab", "Escape", "Control+a", "ArrowDown", or any single character. ` +
      'An unknown key name is an error rather than a silent wrong key.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string', description: 'e.g. Enter, Tab, Escape, Control+a, ArrowDown, or one character' },
        tab: TAB_PARAM,
      },
      required: ['key'],
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.pressKey(browser, tab, args.key);
      const focused = await page.evaluate(browser, tab, 'document.activeElement ? document.activeElement.tagName.toLowerCase() : null').catch(() => null);
      const lines = [`pressed ${result.key}${focused ? `  (focus was on <${focused}>)` : ''}`];
      if (result.dialog) lines.push(`dialog   : ${result.dialog.type} — "${result.dialog.message}" (call dsh_chromium_dialog)`);
      return { ok: true, ...result, text: lines.join('\n') };
    },
  });

  tool({
    name: 'dsh_chromium_scroll',
    description: 'Scroll the page (or an element into view) with mouse-wheel events. deltaY is pixels; negative = up.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: { type: 'string', description: 'scroll this element into view first' },
        deltaY: { type: 'integer', description: 'default 0' },
        deltaX: { type: 'integer', description: 'default 0' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.scroll(browser, tab, args);
      return { ok: true, ...result, text: `scrolled to ${result.scroll.x},${result.scroll.y}` };
    },
  });

  tool({
    name: 'dsh_chromium_hover',
    description: 'Move the pointer over an element (or viewport x+y) to trigger hover menus and tooltips.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        x: { type: 'number', description: 'viewport x, only together with y' },
        y: { type: 'number', description: 'viewport y, only together with x' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.hover(browser, tab, args);
      return { ok: true, ...result, text: `hovering ${result.x},${result.y}` };
    },
  });

  tool({
    name: 'dsh_chromium_select',
    description:
      'Choose an option in a <select> by value, label or index. On a miss it reports every available option so you can retry once.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        value: { type: 'string', description: 'option value' },
        label: { type: 'string', description: 'visible option text' },
        index: { type: 'integer', description: 'zero-based option index' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.selectOption(browser, tab, args);
      if (!result.ok) {
        const options = (result.options || []).map((o) => `${o.index}:${o.label}${o.disabled ? ' (disabled)' : ''}`).join(' | ');
        fail(`${result.reason}. Available options: ${options || '(none)'}`);
      }
      return {
        ok: true,
        ...result,
        text: `selected ${JSON.stringify(result.selected)}\noptions: ${result.options
          .map((o) => `${o.index}:${o.label}`)
          .join(' | ')}`,
      };
    },
  });

  tool({
    name: 'dsh_chromium_check',
    description: 'Tick or untick a checkbox/radio by ref/selector. No-op when it is already in the requested state.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        checked: { type: 'boolean', description: 'default true' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.setChecked(browser, tab, args);
      return {
        ok: true,
        ...result,
        text: result.changed ? `now ${result.checked ? 'checked' : 'unchecked'}` : `already ${result.checked ? 'checked' : 'unchecked'}`,
      };
    },
  });

  /* ----------------------------------------------------------- script/debug */

  tool({
    name: 'dsh_chromium_js',
    description:
      'Evaluate a JavaScript expression in the page and return its value; promises are awaited. ' +
      'This is the escape hatch for anything the other tools do not cover. Large results are truncated at maxChars.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        expression: { type: 'string', description: 'one expression, e.g. "document.title" or "(async()=>{...})()"' },
        awaitPromise: { type: 'boolean', description: 'default true' },
        maxChars: { type: 'integer', description: 'truncate the serialised result; default 20000' },
        tab: TAB_PARAM,
      },
      required: ['expression'],
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const value = await page.evaluate(browser, tab, args.expression, { awaitPromise: args.awaitPromise !== false });
      const limit = Number(args.maxChars) || 20000;
      let text = JSON.stringify(value, null, 2) ?? 'undefined';
      if (text.length > limit) text = `${text.slice(0, limit)}\n… truncated at ${limit} chars (raise maxChars for more)`;
      const url = await page.evaluate(browser, tab, 'location.href').catch(() => undefined);
      return { ok: true, value, text: url ? `url : ${url}\n${text}` : text };
    },
  });

  tool({
    name: 'dsh_chromium_console',
    description:
      'Browser console output and uncaught exceptions. op=drain (default) reads and clears, op=peek does not clear. ' +
      'Without a tab it returns entries from every tab merged; with a tab it returns only that tab.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['drain', 'peek'], description: 'default drain' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await optionalTab(args);
      if (!tab && (await browser.probe()).state === 'stopped') fail(notRunning('console entries'));
      const entries = net.drainConsole(browser, { tab, drain: args.op !== 'peek' });
      return {
        ok: true,
        count: entries.length,
        entries,
        text: entries.length
          ? entries.map((e) => `${net.formatConsoleEntry(e)}${e.targetId ? `  [${e.targetId.slice(0, 6)}]` : ''}`).join('\n')
          : '(console is empty)',
      };
    },
  });

  tool({
    name: 'dsh_chromium_network',
    description:
      'Recent network requests and responses. op=drain (default) or op=peek. ' +
      'Without a tab it returns every tab merged; with a tab it returns only that tab.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['drain', 'peek'], description: 'default drain' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await optionalTab(args);
      if (!tab && (await browser.probe()).state === 'stopped') fail(notRunning('network entries'));
      const entries = net.drainNetwork(browser, { tab, drain: args.op !== 'peek' });
      return {
        ok: true,
        count: entries.length,
        entries,
        text: entries.length ? entries.map(net.formatNetworkEntry).join('\n') : '(no network activity recorded)',
      };
    },
  });

  tool({
    name: 'dsh_chromium_screenshot',
    description:
      'Capture a PNG of the viewport, an element (by ref/selector), or the full page. Always writes a file: ' +
      'to savePath when given, otherwise to the download directory; the absolute path is reported. ' +
      'The agent cursor overlay is hidden while capturing unless hideCursor:false.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        savePath: { type: 'string', description: 'absolute path for the PNG; default a timestamped file in the download directory' },
        fullPage: { type: 'boolean', description: 'capture the whole scrollable page; default false' },
        hideCursor: { type: 'boolean', description: 'hide the agent cursor overlay while capturing; default true' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const savePath =
        args.savePath ||
        path.join(browser.downloadDir, `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
      const result = await page.screenshot(browser, tab, { ...args, savePath });
      return {
        ok: true,
        ...result,
        text: `captured ${result.bytes} bytes → ${result.path}${args.hideCursor === false ? ' (cursor left visible)' : ''}`,
      };
    },
  });

  tool({
    name: 'dsh_chromium_cursor',
    description:
      'Control the agent cursor overlay: a translucent pointer drawn in the page, so a human watching the headed browser can ' +
      'see where the agent is about to act. It glides and presses automatically on click, fill, hover and scroll; use this ' +
      'tool to hide it, bring it back, or flash a pulse at the current position for an action that has no target.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['show', 'hide', 'pulse'], description: 'default show' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const op = args.op || 'show';
      if (op === 'hide') {
        await setCursorVisible(browser, tab, false);
        return { ok: true, text: 'cursor hidden' };
      }
      if (op === 'pulse') {
        await cursorPulse(browser, tab);
        return { ok: true, text: 'cursor pulsed' };
      }
      await setCursorVisible(browser, tab, true);
      return { ok: true, text: 'cursor shown' };
    },
  });

  tool({
    name: 'dsh_chromium_wait',
    description:
      'Wait for a selector to reach a state or for an expression to become truthy. ' +
      'detached = the node left the DOM; hidden = still in the DOM but not rendered; attached = present; visible = rendered.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        selector: { type: 'string' },
        state: { type: 'string', enum: ['visible', 'attached', 'hidden', 'detached'], description: 'default visible' },
        expression: { type: 'string', description: 'alternative to selector' },
        timeoutMs: { type: 'integer', description: 'default 15000' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await page.waitFor(browser, tab, args);
      if (!result.ok) fail(result.reason);
      return { ok: true, ...result, text: `satisfied after ${result.waitedMs}ms` };
    },
  });

  tool({
    name: 'dsh_chromium_dialog',
    description:
      'Accept or dismiss the JavaScript dialog (alert/confirm/prompt) currently blocking a page. ' +
      'When no dialog is open it says so instead of failing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accept: { type: 'boolean', description: 'default true' },
        promptText: { type: 'string', description: 'text for a prompt()' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await net.handleDialog(browser, tab, args);
      if (result.settled === false) return { ok: true, ...result, text: result.text };
      return {
        ok: true,
        ...result,
        text: `${args.accept === false ? 'dismissed' : 'accepted'} the dialog${result.dialog ? ` (${result.dialog.type}: "${result.dialog.message}")` : ''}`,
      };
    },
  });

  tool({
    name: 'dsh_chromium_handoff',
    description:
      'Hand the visible window to the human, then take it back. op=handoff stops the agent from acting and shows a banner in the page; ' +
      'with `until` (a CSS selector) or `untilExpression` (JS) it also waits for the person to finish — use that for logins, CAPTCHA ' +
      'and anything only a human can do. op=takeover resumes agent control; op=status reports who is driving. ' +
      'While handed off, every tool except this one refuses.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['handoff', 'takeover', 'status'], description: 'default status' },
        note: { type: 'string', description: 'what the person should do; shown in the page banner' },
        until: { type: 'string', description: 'CSS selector that appears when the person is done' },
        untilExpression: { type: 'string', description: 'JS expression that becomes truthy when the person is done' },
        timeoutMs: { type: 'integer', description: 'how long to wait for `until`, default 120000' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const op = args.op || 'status';

      if (op === 'status') {
        const h = browser.handoff;
        return {
          ok: true,
          active: h.active,
          since: h.active ? h.since : null,
          note: h.note || '',
          text: h.active
            ? `the user is driving (since ${new Date(h.since).toISOString()}${h.note ? `: ${h.note}` : ''})`
            : 'the agent is driving',
        };
      }

      if (op === 'takeover') {
        const wasActive = browser.handoff.active;
        browser.handoff = { active: false, since: 0, note: '', until: '' };
        await setBanner(browser, tab, '').catch(() => {});
        await setCursorVisible(browser, tab, true).catch(() => {});
        return { ok: true, active: false, text: wasActive ? 'control is back with the agent' : 'the agent already had control' };
      }

      // op=handoff
      if (!args.until && !args.untilExpression) {
        // A manual hand-off with no release condition depends on someone at the
        // window, and in headless mode there is none — that would deadlock every
        // other tool until an explicit takeover the person cannot trigger.
        if (browser.headless) {
          fail(
            'the browser is headless, so there is no window for a person to act in — ' +
              'restart it with headless:false, or pass `until`/`untilExpression` to wait for a condition instead',
          );
        }
        browser.handoff = { active: true, since: Date.now(), note: args.note || '', until: '' };
        await setCursorVisible(browser, tab, false).catch(() => {});
        await setBanner(browser, tab, args.note || 'Agent 已交还控制权给你，完成后调用 takeover 继续').catch(() => {});
        return {
          ok: true,
          active: true,
          text: 'handed off — the user now has the window; call op=takeover when they are done',
        };
      }

      browser.handoff = { active: true, since: Date.now(), note: args.note || '', until: args.until || args.untilExpression || '' };
      await setCursorVisible(browser, tab, false).catch(() => {});
      if (!browser.headless) {
        await setBanner(browser, tab, args.note || 'Agent 已交还控制权给你，完成后会自动继续').catch(() => {});
      }

      const timeoutMs = Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : 120_000;
      const selector = args.until || '';
      const expression = selector
        ? `!!document.querySelector(${JSON.stringify(selector)})`
        : `Boolean(${args.untilExpression})`;
      const started = Date.now();
      let resolved = false;
      while (Date.now() - started < timeoutMs) {
        if (await page.evaluate(browser, tab, expression).catch(() => false)) {
          resolved = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 400));
      }

      // Always release: a stuck hand-off would block every other tool.
      browser.handoff = { active: false, since: 0, note: '', until: '' };
      await setBanner(browser, tab, '').catch(() => {});
      await setCursorVisible(browser, tab, true).catch(() => {});

      const waitedMs = Date.now() - started;
      if (!resolved) {
        return {
          ok: false,
          resolved: false,
          waitedMs,
          text:
            `the user did not reach ${selector || args.untilExpression} within ${timeoutMs}ms; ` +
            'control is back with the agent — ask them, or hand off again with a longer timeout',
        };
      }
      return {
        ok: true,
        resolved: true,
        waitedMs,
        text:
          `the user finished after ${Math.round(waitedMs / 1000)}s; control is back with the agent` +
          (browser.headless ? '\nnote: the browser is headless — there was no window for a person to act in' : ''),
      };
    },
  });

  /* --------------------------------------------------------------------- tabs */

  tool({
    name: 'dsh_chromium_tabs',
    description:
      'Manage tabs. op=list (default) reports open tabs without starting a browser; op=new opens one (optional url); ' +
      'op=switch activates a tab (target = targetId, URL or title substring, also accepted as tab); ' +
      'op=close closes one (default: the active tab).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['list', 'new', 'switch', 'close'], description: 'default list' },
        target: { type: 'string', description: 'targetId, URL or title substring for switch/close' },
        tab: { type: 'string', description: 'alias for target on switch/close' },
        url: { type: 'string', description: 'for op=new' },
      },
    },
    execute: async (args) => {
      const op = args.op || 'list';
      const target = args.target || args.tab;

      if (op === 'new') {
        const tab = await browser.newTab(args.url || 'about:blank');
        if (args.url) {
          await page.navigate(browser, tab, { url: args.url, waitUntil: 'load', timeoutMs: 30_000 }).catch(() => {});
        }
        const info = await page.getPageInfo(browser, tab).catch(() => null);
        return {
          ok: true,
          targetId: tab.targetId,
          url: info?.url || args.url || 'about:blank',
          text: `opened tab ${tab.targetId} → ${info?.url || args.url || 'about:blank'}`,
        };
      }
      if (op === 'switch') {
        if (!target) fail('op=switch needs a target (targetId, or a URL/title substring)');
        const tab = await browser.resolveTab(target);
        await browser.activate(tab);
        const info = await page.getPageInfo(browser, tab).catch(() => null);
        return { ok: true, targetId: tab.targetId, url: info?.url, text: `active tab is now ${tab.targetId} → ${info?.url || tab.url}` };
      }
      if (op === 'close') {
        const tab = await browser.resolveTab(target);
        await browser.closeTab(tab.targetId);
        const remaining = (await browser.status()).tabs;
        return {
          ok: true,
          targetId: tab.targetId,
          count: remaining.length,
          text: `closed ${tab.targetId}; ${remaining.length} tab(s) left${remaining.length ? '' : ' — the next call reopens about:blank'}`,
        };
      }

      const probe = await browser.probe();
      if (!probe.running) {
        return { ok: true, count: 0, tabs: [], state: probe.state, text: `(no tabs — ${probe.detail}; action=start to launch)` };
      }
      const tabs = await browser.listTabs();
      const lines = tabs.length
        ? tabs.map(
            (t) =>
              `${t.targetId === browser.activeTargetId ? '*' : ' '} ${t.targetId}  ${t.url}${t.title ? `  "${t.title.slice(0, 60)}"` : ''}`,
          )
        : ['(no tabs)'];
      return { ok: true, count: tabs.length, tabs: (await browser.status()).tabs, text: lines.join('\n') };
    },
  });

  /* ------------------------------------------------------ download / upload */

  tool({
    name: 'dsh_chromium_download',
    description:
      'Save a file to disk through one of two CDP lanes. Give a ref/selector to click a download control (event lane), ' +
      'or a url for a resource the page can fetch with its own cookies (fetch lane — the one that works for inline PDF/JSON). ' +
      'If you give both, the click wins because it expresses what the page should do. Without savePath the file lands in the download directory.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'resource to fetch (fetch lane)' },
        ref: REF_PARAM,
        selector: { type: 'string', description: 'element whose click starts the download (event lane)' },
        savePath: { type: 'string', description: 'absolute destination path; default in the download directory' },
        lane: { type: 'string', enum: ['auto', 'fetch', 'event'], description: 'default auto: ref/selector → event, url only → fetch' },
        timeoutMs: { type: 'integer', description: 'default 120000' },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const hasClickTarget = args.ref !== undefined || args.selector !== undefined;
      const hasUrl = typeof args.url === 'string' && args.url !== '';
      if (!hasUrl && !hasClickTarget) fail('download needs a url, a ref, or a selector');

      const defaultName = (() => {
        if (!hasUrl) return 'download.bin';
        try {
          const parsed = new URL(page.normaliseUrl(args.url));
          return path.basename(parsed.pathname) || 'download.bin';
        } catch {
          return 'download.bin';
        }
      })();
      const savePath = args.savePath || path.join(browser.downloadDir, defaultName);

      const lane = args.lane || 'auto';
      if (lane === 'fetch' && !hasUrl) fail('lane=fetch needs a url');

      const runFetch = () => net.fetchToFile(browser, tab, args.url, savePath);
      const runEvent = () =>
        net.downloadViaEvent(browser, tab, {
          url: hasClickTarget ? undefined : args.url,
          ref: args.ref,
          selector: args.selector,
          savePath,
          timeoutMs: args.timeoutMs,
        });

      let result;
      let note = '';
      if (lane === 'fetch') {
        result = await runFetch();
      } else if (lane === 'event') {
        result = await runEvent();
      } else if (hasClickTarget) {
        result = await runEvent();
        if (!result.ok && hasUrl) {
          result = await runFetch();
          note = 'the click raised no download event, so the url was fetched instead';
        }
      } else {
        result = await runFetch();
      }

      if (!result.ok) fail(result.reason || 'download failed');
      return {
        ok: true,
        ...result,
        text: `saved ${result.bytes} bytes → ${result.path} (lane: ${result.lane}${result.contentType ? `, ${result.contentType}` : ''})${note ? `\nnote: ${note}` : ''}`,
      };
    },
  });

  tool({
    name: 'dsh_chromium_upload',
    description:
      'Attach local file(s) to a file <input> identified by ref or selector. Fails loudly when the target is not a file input.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: REF_PARAM,
        selector: SELECTOR_PARAM,
        files: { type: 'array', items: { type: 'string' }, description: 'absolute paths on this host' },
        tab: TAB_PARAM,
      },
      required: ['files'],
    },
    execute: async (args) => {
      const tab = await requireTab(args);
      const result = await net.uploadFile(browser, tab, args);
      return {
        ok: true,
        ...result,
        text: `attached ${result.files.length} file(s) to <${result.nodeName.toLowerCase()} type="${result.inputType}">:\n${result.files.join('\n')}`,
      };
    },
  });

  /* ------------------------------------------------------------------ cookies */

  tool({
    name: 'dsh_chromium_cookies',
    description:
      "Cookie jar of the agent's own browser profile (separate from the user's normal browser). " +
      'op=list (default; filter with domain or urls), op=set (name+value, plus url or domain), ' +
      'op=delete (name, plus optional domain), op=clear (wipe everything). Requires a running browser.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['list', 'set', 'delete', 'clear'], description: 'default list' },
        name: { type: 'string', description: 'required for set/delete' },
        value: { type: 'string', description: 'required for set' },
        domain: { type: 'string', description: 'filter for list; also accepted for set/delete' },
        url: { type: 'string', description: 'for set: the cookie url (alternative to domain)' },
        urls: { type: 'array', items: { type: 'string' }, description: 'filter the listing by url' },
        path: { type: 'string', description: 'for set; default the browser decides' },
        secure: { type: 'boolean' },
        httpOnly: { type: 'boolean' },
        sameSite: { type: 'string', enum: ['Strict', 'Lax', 'None'] },
        tab: TAB_PARAM,
      },
    },
    execute: async (args) => {
      const tab = await optionalTab(args);
      if (!tab) fail(notRunning('cookies'));
      const op = args.op || 'list';

      if (op === 'set') {
        if (!args.name) fail('op=set needs a name');
        const result = await net.setCookie(browser, tab, args);
        if (!result.ok) {
          fail(`the browser refused cookie "${args.name}"; check that url or domain matches the site and that sameSite/expiry are valid`);
        }
        return { ok: true, text: `cookie ${args.name} set` };
      }
      if (op === 'delete') {
        const result = await net.deleteCookies(browser, tab, args);
        return { ok: true, ...result, text: `deleted ${result.deleted}` };
      }
      if (op === 'clear') {
        await net.deleteCookies(browser, tab, { clearAll: true });
        return { ok: true, text: 'cleared every cookie in the agent profile' };
      }
      const result = await net.getCookies(browser, tab, { urls: args.urls, domain: args.domain });
      const lines = result.cookies
        .sort((a, b) => (a.domain + a.name).localeCompare(b.domain + b.name))
        .map(
          (c) =>
            `${c.domain.padEnd(28).slice(0, 28)} ${String(c.name).padEnd(24).slice(0, 24)} ${c.httpOnly ? 'H' : ' '}${c.secure ? 'S' : ' '}${c.session ? 's' : ' '} ${c.value.length > 40 ? `${c.value.slice(0, 40)}…` : c.value}`,
        );
      return {
        ok: true,
        count: result.count,
        cookies: result.cookies,
        text: result.count ? lines.join('\n') : '(no cookies)',
      };
    },
  });

  ctx.logger?.info?.(`dsh-agent-chromium: registered ${toolNames.length} tools (${toolNames.join(', ')})`);

  /* ------------------------------------------------------------- /dsh-chromium */

  // A human-command, deliberately NOT a tool: it must keep working while a
  // hand-off blocks every tool, because that is how the person at the keyboard
  // takes control back.
  const now = () => new Date().toISOString();

  const commandStatus = async () => {
    const status = await browser.status();
    const lines = [
      `state    : ${status.state}  (${status.detail})`,
      `binary   : ${status.chromePath}   [${status.chromeSource || 'unknown'}]`,
      `browser  : ${status.version?.['Browser'] || '—'}   pid ${status.pid ?? '—'}   port ${status.port || '—'}`,
      `profile  : ${status.profileDir}`,
      `headless : ${status.headless}`,
    ];
    if (browser.handoff.active) {
      lines.push(`handoff  : THE USER IS DRIVING since ${new Date(browser.handoff.since).toISOString()}`);
    }
    if (status.tabs.length) {
      lines.push('', 'tabs:');
      for (const tab of status.tabs) {
        lines.push(`  ${tab.active ? '*' : ' '} ${tab.targetId.slice(0, 8)}  ${tab.url.slice(0, 90)}`);
      }
    } else {
      lines.push('', 'tabs: (none)');
    }
    return lines.join('\n');
  };

  const releaseHandoff = async (why) => {
    const wasActive = browser.handoff.active;
    browser.handoff = { active: false, since: 0, note: '', until: '' };
    if ((await browser.probe()).running) {
      const tab = await browser.resolveTab().catch(() => null);
      if (tab) {
        await setBanner(browser, tab, '').catch(() => {});
        await setCursorVisible(browser, tab, true).catch(() => {});
      }
    }
    return `${why}: ${wasActive ? 'control is back with the agent' : 'the agent already had control'}`;
  };

  const COMMANDS = {
    status: commandStatus,
    browser: async () => {
      const status = await browser.status();
      return [
        `path   : ${status.chromePath}`,
        `source : ${status.chromeSource || 'unknown'}  (config | bundled | system | missing)`,
        `exists : ${await fsp.access(status.chromePath).then(() => true).catch(() => false)}`,
        `version: ${status.version?.['Browser'] || 'not running'}`,
      ].join('\n');
    },
    start: async () => {
      await browser.ensure();
      const status = await browser.status();
      return `started: ${status.version?.['Browser'] || 'unknown'} on port ${status.port} [${status.chromeSource || 'unknown'}]`;
    },
    stop: async () => {
      const result = await browser.stop({ mode: 'graceful' });
      return `shutdown ${result.method}: pidGone=${result.pidGone} endpointClosed=${result.endpointClosed}`;
    },
    takeover: async () => releaseHandoff('takeover'),
    tabs: async () => {
      const probe = await browser.probe();
      if (!probe.running) return `no tabs — ${probe.detail}`;
      const tabs = await browser.listTabs();
      return tabs.length
        ? tabs
            .map((t) => `${t.targetId === browser.activeTargetId ? '*' : ' '} ${t.targetId.slice(0, 8)}  ${t.url.slice(0, 100)}`)
            .join('\n')
        : 'no tabs';
    },
    help: async () =>
      [
        'usage: /dsh-chromium [status|start|stop|takeover|tabs|browser]',
        '',
        '  status    who is driving, which binary, which tabs (default)',
        '  start     launch the browser',
        '  stop      verified graceful shutdown (flushes logins)',
        '  takeover  take the browser back from the agent (works while handed off)',
        '  tabs      list open tabs',
        '  browser   which Chromium binary is used and where it came from',
      ].join('\n'),
    // Deliberately absent from `help`: this one is a hidden New Year egg.
    newyear: async () => {
      const result = await showNewYear(browser);
      if (!result.shown) return result.message;
      return `${result.message}（${String(result.targetId || '').slice(0, 8)}）`;
    },
  };

  const commands = (typeof ctx.get === 'function' ? ctx.get('commands') : undefined) ?? ctx.commands;
  if (commands && typeof commands.register === 'function') {
    commands.register({
      name: 'dsh-chromium',
      description: 'Agent browser: status, start, stop, takeover, tabs, browser',
      input: { hint: 'status | start | stop | takeover | tabs | browser' },
      handler: async ({ rawInput }) => {
        const sub = String(rawInput || '').trim().split(/\s+/)[0].toLowerCase() || 'status';
        const run = COMMANDS[sub];
        if (!run) {
          return { kind: 'error', text: `unknown subcommand "${sub}"\n\n${await COMMANDS.help()}` };
        }
        try {
          const text = await browser.run(() => run());
          return { kind: 'success', text: `${text}\n\n(${now()})` };
        } catch (error) {
          return { kind: 'error', text: `${error?.message || error}` };
        }
      },
    });
  }

  /* ------------------------------------------------------------ settings UI */
  // The browser half of the "Agent Chromium" settings page talks to these
  // exact routes. `ctx.inject` is optional so the standalone test harness (a
  // plain object ctx) can still load the plugin.
  if (typeof ctx.inject === 'function' && typeof ctx.effect === 'function') {
    ctx.inject(['webServer'], (sctx) => {
      let connectionContext = sctx;
      const auth = ctx.inject(['connection.authentication'], (actx) => {
        connectionContext = actx;
        actx.effect(() => () => {
          if (connectionContext === actx) connectionContext = sctx;
        }, 'dsh-agent-chromium: bridge auth context');
      });
      sctx.effect(() => {
        const webServer = sctx.get('webServer');
        if (!webServer || typeof webServer.register !== 'function') return () => {};
        const saveChromePath = async (nextPath) => {
          const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
          const entry = ctx.fiber?.entry;
          if (!editor || typeof editor.edit !== 'function' || !entry) {
            throw new Error('当前 profile 不允许保存插件配置 (configEditor unavailable)');
          }
          await editor.edit(entry, (current) => {
            const next = { ...(current || {}) };
            if (nextPath) next.chromePath = nextPath;
            else delete next.chromePath;
            return next;
          });
        };
        const routes = createBridgeRoutes({
          getConfig: () => config,
          getBrowser: () => browser,
          getConnection: () => {
            try {
              return connectionContext.get('connection');
            } catch {
              return undefined;
            }
          },
          getOrigin: () => {
            try {
              return webServer.getOrigin?.();
            } catch {
              return undefined;
            }
          },
          saveChromePath,
        });
        const disposers = routes.map((route) => webServer.register(route));
        return () => {
          for (const dispose of disposers) {
            try {
              dispose();
            } catch {
              /* already unregistered */
            }
          }
          if (typeof auth === 'function') {
            try {
              auth();
            } catch {
              /* already disposed */
            }
          }
        };
      }, 'dsh-agent-chromium: settings bridge');
    });
  }

  // The browser is a real child process, so unloading the plugin must release
  // it — and the release must be awaited, or a graceful close (the one that
  // flushes session cookies) never finishes.
  const releaseBrowser = () => sharedHost?.stop({ mode: 'graceful' });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => releaseBrowser);
  } else {
    ctx.on?.('dispose', () => {
      releaseBrowser()?.catch?.(() => {});
    });
  }
}
