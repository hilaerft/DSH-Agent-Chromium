/**
 * Page-level operations expressed as CDP calls.
 *
 * Element handles: a snapshot stamps each element it reports with a
 * monotonically increasing `data-dsh-ref` attribute, and the model talks about
 * elements by that number. Because the number is assigned in the page and never
 * reused, a ref stays attached to the same element across calls (and across
 * snapshots) instead of expiring the moment a new snapshot is taken.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { CdpError, pollUntil, sleep } from './cdp.js';
import { cursorAt, cursorPulse, setCursorVisible, installCursor } from './cursor.js';

const REF_ATTR = 'data-dsh-ref';

/** Turn `ref=12` / `12` / a raw CSS selector into one CSS selector string. */
export function toSelector(target) {
  if (target === undefined || target === null || target === '') {
    throw new CdpError('tell me which element: pass `ref` (a number from the snapshot) or `selector` (CSS)');
  }
  const raw = String(target).trim();
  const refMatch = /^(?:ref=)?#?(\d+)$/.exec(raw);
  if (refMatch) return `[${REF_ATTR}="${refMatch[1]}"]`;
  return raw;
}

export async function evaluate(browser, tab, expression, { awaitPromise = true, timeoutMs = 30_000 } = {}) {
  const result = await browser.send(
    'Runtime.evaluate',
    {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
      allowUnsafeEvalBlockedByCSP: true,
    },
    tab,
    { timeoutMs },
  );
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails;
    const message =
      detail.exception?.description || detail.text || 'evaluation threw';
    throw new CdpError(`page evaluation failed: ${message}`);
  }
  return result.result?.value;
}

export async function getPageInfo(browser, tab) {
  const info = await evaluate(
    browser,
    tab,
    `(() => ({
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      doc: {
        scrollHeight: document.documentElement.scrollHeight,
        scrollWidth: document.documentElement.scrollWidth,
      },
    }))()`,
  );
  return { ...info, targetId: tab.targetId, sessionId: tab.sessionId };
}

/* ------------------------------------------------------------------ snapshot */

const SNAPSHOT_FN = String.raw`
(opts) => {
  const MAX = opts.maxElements || 200;
  const INTERACTIVE_ONLY = !!opts.interactiveOnly;
  const ATTR = 'data-dsh-ref';

  const INTERACTIVE_TAGS = new Set(['A','BUTTON','INPUT','SELECT','TEXTAREA','SUMMARY','OPTION']);
  const INTERACTIVE_ROLES = new Set(['button','link','textbox','checkbox','radio','combobox','listbox','menuitem','menuitemcheckbox','menuitemradio','option','searchbox','slider','spinbutton','switch','tab','treeitem']);
  const TEXT_TAGS = new Set(['H1','H2','H3','H4','H5','H6','P','LI','TD','TH','PRE','BLOCKQUOTE','FIGCAPTION','DT','DD','CAPTION']);

  const rect = (el) => el.getBoundingClientRect();

  const visible = (el) => {
    if (!(el instanceof Element)) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity && Number(style.opacity) === 0) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const r = rect(el);
    if (r.width <= 0 && r.height <= 0) return false;
    return true;
  };

  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : 'anchor';
    if (tag === 'BUTTON') return 'button';
    if (tag === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
      if (type === 'search') return 'searchbox';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      return 'textbox';
    }
    if (tag === 'SUMMARY') return 'button';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    return tag.toLowerCase();
  };

  const isInteractive = (el) => {
    const tag = el.tagName;
    if (INTERACTIVE_TAGS.has(tag)) return true;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick') || el.hasAttribute('tabindex')) return true;
    if (el.getAttribute('contenteditable') === 'true') return true;
    return false;
  };

  const nameOf = (el) => {
    const bits = [];
    const aria = el.getAttribute('aria-label');
    if (aria) bits.push(aria);
    if (!aria) {
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (text) bits.push(text.slice(0, 120));
    }
    if (!bits.length) {
      const ph = el.getAttribute('placeholder');
      if (ph) bits.push(ph);
    }
    if (!bits.length) {
      const title = el.getAttribute('title');
      if (title) bits.push(title);
    }
    if (!bits.length) {
      const alt = el.getAttribute('alt');
      if (alt) bits.push(alt);
    }
    if (!bits.length) {
      const val = el.value;
      if (typeof val === 'string' && val) bits.push(val.slice(0, 120));
    }
    if (!bits.length) {
      const nm = el.getAttribute('name');
      if (nm) bits.push(nm);
    }
    return bits.join(' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  };

  const refFor = (el) => {
    const existing = el.getAttribute(ATTR);
    if (existing) return Number(existing);
    const seq = (window.__dshRefSeq = (window.__dshRefSeq || 0) + 1);
    el.setAttribute(ATTR, String(seq));
    return seq;
  };

  const nodes = [];
  let scanned = 0;
  let matched = 0;
  const OFFSET = Math.max(0, opts.offset || 0);

  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT, {
    acceptNode(el) {
      if (!visible(el)) return NodeFilter.FILTER_REJECT;
      scanned += 1;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let el = walker.currentNode;
  while (el) {
    const interactive = isInteractive(el);
    const tag = el.tagName;
    const wanted = interactive || (!INTERACTIVE_ONLY && TEXT_TAGS.has(tag) && (el.innerText || '').trim().length > 0);
    if (wanted) {
      matched += 1;
      if (matched > OFFSET && nodes.length < MAX) {
        const node = { ref: refFor(el), role: roleOf(el), name: nameOf(el) };
        const href = el.getAttribute('href');
        if (href && tag === 'A') node.href = href.slice(0, 200);
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
          const type = (el.getAttribute('type') || '').toLowerCase();
          if (type) node.type = type;
          if (tag === 'SELECT') {
            node.value = el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].text : '';
          } else if (type === 'checkbox' || type === 'radio') {
            node.checked = !!el.checked;
          } else if (el.value) {
            node.value = String(el.value).slice(0, 80);
          }
          if (el.disabled) node.disabled = true;
          if (el.readOnly) node.readonly = true;
        } else {
          if (el.disabled) node.disabled = true;
          if (el.getAttribute('aria-expanded')) node.expanded = el.getAttribute('aria-expanded');
        }
        if (!node.name) delete node.name;
        nodes.push(node);
      }
    }
    el = walker.nextNode();
  }

  return {
    url: location.href,
    title: document.title,
    nodes,
    matched,
    scanned,
    offset: OFFSET,
    truncated: matched > OFFSET + nodes.length,
  };
}
`;

export async function snapshot(browser, tab, { maxElements = 200, interactiveOnly = true, offset = 0 } = {}) {
  const payload = JSON.stringify({ maxElements, interactiveOnly, offset });
  const data = await evaluate(browser, tab, `(${SNAPSHOT_FN})(${payload})`, { timeoutMs: 45_000 });
  return data;
}

export function formatSnapshot(data) {
  const lines = [];
  lines.push(`url   : ${data.url}`);
  lines.push(`title : ${data.title}`);
  lines.push('');
  if (!data.nodes.length) {
    lines.push('(no matching elements)');
  }
  for (const node of data.nodes) {
    const parts = [`[${node.ref}]`, node.role.padEnd(10).slice(0, 10)];
    if (node.name) parts.push(`"${node.name}"`);
    if (node.value !== undefined) parts.push(`= "${node.value}"`);
    if (node.href) parts.push(`-> ${node.href}`);
    if (node.checked === true) parts.push('(checked)');
    if (node.checked === false) parts.push('(unchecked)');
    if (node.disabled) parts.push('(disabled)');
    if (node.readonly) parts.push('(readonly)');
    if (node.expanded) parts.push(`(expanded=${node.expanded})`);
    lines.push(parts.join(' '));
  }
  if (data.truncated) {
    lines.push('');
    const shown = data.nodes.length;
    const from = (data.offset || 0) + 1;
    const to = (data.offset || 0) + shown;
    lines.push(
      `… truncated: matches ${from}-${to} of ${data.matched}. Call again with offset=${to} to continue, or raise maxElements.`,
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ elements */

/** Scroll the element into view and return its viewport-centre box. */
async function boxOf(browser, tab, selector) {
  const data = await evaluate(
    browser,
    tab,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const anchor = el.closest ? el.closest('a') : null;
      return {
        found: true,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        w: r.width,
        h: r.height,
        tag: el.tagName.toLowerCase(),
        disabled: !!el.disabled,
        pointerEvents: style.pointerEvents,
        visible: r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden',
        anchorTarget: anchor ? anchor.getAttribute('target') : null,
        anchorHref: anchor ? anchor.href : null,
      };
    })()`,
  );
  if (!data?.found) {
    throw new CdpError(
      `element not found: ${selector} — if the page navigated or re-rendered since the last snapshot, run dsh_chromium_snapshot again for fresh refs`,
    );
  }
  if (!data.visible) throw new CdpError(`element is not visible (zero size or hidden): ${selector}`);
  return data;
}

const MOUSE_BUTTONS = ['left', 'middle', 'right', 'back', 'forward'];

export async function click(
  browser,
  tab,
  { ref, selector, x, y, button = 'left', clickCount = 1 } = {},
) {
  await browser.send('Page.bringToFront', {}, tab, { timeoutMs: 5000 }).catch(() => {});

  let px = Number(x);
  let py = Number(y);
  let box;
  if (ref !== undefined || selector !== undefined) {
    box = await boxOf(browser, tab, toSelector(ref ?? selector));
    if (box.disabled) throw new CdpError(`element is disabled: ${ref ?? selector}`);
    px = box.x;
    py = box.y;
  }
  if (!Number.isFinite(px) || !Number.isFinite(py)) {
    throw new CdpError('click needs a target: ref, selector, or x+y viewport coordinates');
  }

  const buttonName = MOUSE_BUTTONS.includes(button) ? button : 'left';
  const beforeUrl = await evaluate(browser, tab, 'location.href').catch(() => undefined);
  const beforeTargets = await browser.pageTargetIds().catch(() => new Set());
  const base = { x: px, y: py, button: buttonName, clickCount, pointerType: 'mouse' };
  // Show the pointer travelling to the target before the press lands.
  await cursorAt(browser, tab, px, py);
  // Let the glide land before the press, so the human sees arrow-then-press.
  await sleep(170);
  await browser.send('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', button: 'none' }, tab);
  await browser.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' }, tab);
  await sleep(30);
  await browser.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' }, tab);
  await cursorAt(browser, tab, px, py, { pulse: true });
  await sleep(250);

  const dialog = browser.lastDialog && !browser.lastDialog.handled ? browser.lastDialog : undefined;
  const afterUrl = await evaluate(browser, tab, 'location.href').catch(() => undefined);
  const navigated = afterUrl && beforeUrl && afterUrl !== beforeUrl ? afterUrl : undefined;

  // A target=_blank link opens a NEW tab, so nothing changes in this one. Look
  // for the new target and attach it; otherwise the caller sees a no-op click.
  let openedTab;
  if (!navigated) {
    const wantsNewTab = box?.anchorTarget === '_blank';
    const deadline = Date.now() + (wantsNewTab ? 1800 : 400);
    for (;;) {
      const current = await browser.pageTargetIds().catch(() => new Set());
      const fresh = [...current].filter((id) => !beforeTargets.has(id));
      if (fresh.length) {
        const attached = await browser.attachTarget(fresh[0]).catch(() => null);
        if (attached) openedTab = { targetId: attached.targetId, url: attached.url };
        break;
      }
      if (Date.now() >= deadline) break;
      await sleep(150);
    }
  }

  return {
    ok: true,
    x: Math.round(px),
    y: Math.round(py),
    button: buttonName,
    clickCount,
    dialog,
    navigated,
    openedTab,
    // Only when the element really was a new-tab link and nothing appeared.
    linkHint:
      !navigated && !openedTab && box?.anchorTarget === '_blank'
        ? `this link opens in a new tab (target="_blank") and none appeared; its href is ${box.anchorHref} — call dsh_chromium_navigate with that url, or dsh_chromium_tabs op=new`
        : undefined,
  };
}

export async function fill(browser, tab, { ref, selector, text = '', append = false, submit = false } = {}) {
  const target = toSelector(ref ?? selector);
  const focused = await evaluate(
    browser,
    tab,
    `(() => {
      const el = document.querySelector(${JSON.stringify(target)});
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      el.focus();
      const tag = el.tagName;
      const editable = el.isContentEditable;
      const r0 = el.getBoundingClientRect();
      if (${append ? 'true' : 'false'} === false && typeof el.select === 'function') { try { el.select(); } catch {} }
      return {
        found: true,
        focused: document.activeElement === el,
        tag,
        editable,
        cx: r0.left + r0.width / 2,
        cy: r0.top + r0.height / 2,
        value: typeof el.value === 'string' ? el.value : (el.innerText || '').slice(0, 200),
      };
    })()`,
  );
  if (!focused?.found) {
    throw new CdpError(
      `element not found: ${target} — if the page navigated or re-rendered since the last snapshot, run dsh_chromium_snapshot again for fresh refs`,
    );
  }
  if (!focused.focused) throw new CdpError(`element could not take focus: ${target}`);
  await cursorAt(browser, tab, focused.cx, focused.cy, { pulse: true });
  if (text === '') {
    // "Clear the field": a real Backspace on a selection clears an input, but a
    // contenteditable has no select(), so it needs its own reset.
    const clearedByDom = await evaluate(
      browser,
      tab,
      `(() => {
        const el = document.querySelector(${JSON.stringify(target)});
        if (!el || !el.isContentEditable) return false;
        el.innerText = '';
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        return true;
      })()`,
    );
    if (!clearedByDom) {
      await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, tab);
      await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, tab);
    }
  } else {
    await browser.send('Input.insertText', { text }, tab);
  }
  const after = await evaluate(
    browser,
    tab,
    `(() => {
      const el = document.querySelector(${JSON.stringify(target)});
      if (!el) return null;
      return typeof el.value === 'string' ? el.value.slice(0, 200) : (el.innerText || '').slice(0, 200);
    })()`,
  );
  if (submit) {
    await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, tab);
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, tab);
  }
  return { ok: true, value: after, submitted: submit === true, cleared: text === '' ? after === '' : undefined };
}

const KEY_TABLE = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9 },
  Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
  Space: { code: 'Space', vk: 32, text: ' ' },
};

const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

export async function pressKey(browser, tab, key) {
  const combo = String(key || '').trim();
  if (!combo) throw new CdpError('key is required, e.g. "Enter", "Control+a", "Escape"');
  const parts = combo.split('+').filter(Boolean);
  const main = parts.pop();
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part] ?? MODIFIERS[part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()];
    if (!bit) throw new CdpError(`unknown modifier "${part}" in "${combo}" (Alt, Control, Meta, Shift)`);
    modifiers |= bit;
  }

  const named = KEY_TABLE[main];
  if (!named && [...main].length !== 1) {
    throw new CdpError(
      `unknown key "${main}" (known names: ${Object.keys(KEY_TABLE).join(', ')}; otherwise pass a single character)`,
    );
  }
  const keyName = main;
  const code = named ? named.code : `Key${main.toUpperCase()}`;
  const vk = named ? named.vk : main.toUpperCase().charCodeAt(0);

  const down = {
    type: named ? 'rawKeyDown' : 'keyDown',
    key: keyName,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  };
  if (named?.text && modifiers === 0) down.text = named.text;
  if (!named && modifiers === 0) down.text = main;

  await cursorPulse(browser, tab);
  await browser.send('Input.dispatchKeyEvent', down, tab);
  await browser.send('Input.dispatchKeyEvent', { ...down, type: 'keyUp', text: undefined }, tab);
  const dialog = browser.lastDialog && !browser.lastDialog.handled ? browser.lastDialog : undefined;
  return { ok: true, key: combo, modifiers, dialog };
}

export async function scroll(browser, tab, { ref, selector, deltaY = 0, deltaX = 0 } = {}) {
  let px = 720;
  let py = 450;
  if (ref !== undefined || selector !== undefined) {
    const box = await boxOf(browser, tab, toSelector(ref ?? selector));
    px = box.x;
    py = box.y;
  } else {
    const view = await evaluate(browser, tab, '({w: innerWidth, h: innerHeight})');
    px = Math.round(view.w / 2);
    py = Math.round(view.h / 2);
  }
  await cursorAt(browser, tab, px, py);
  await browser.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseWheel', x: px, y: py, deltaX: Number(deltaX) || 0, deltaY: Number(deltaY) || 0, pointerType: 'mouse' },
    tab,
  );
  await sleep(150);
  const pos = await evaluate(browser, tab, '({ x: Math.round(scrollX), y: Math.round(scrollY) })');
  return { ok: true, scroll: pos };
}

export async function hover(browser, tab, { ref, selector, x, y } = {}) {
  let px = Number(x);
  let py = Number(y);
  if (ref !== undefined || selector !== undefined) {
    const box = await boxOf(browser, tab, toSelector(ref ?? selector));
    px = box.x;
    py = box.y;
  }
  if (!Number.isFinite(px) || !Number.isFinite(py)) throw new CdpError('hover needs ref, selector, or x+y');
  await cursorAt(browser, tab, px, py, { pulse: true });
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none', pointerType: 'mouse' }, tab);
  return { ok: true, x: Math.round(px), y: Math.round(py) };
}

export async function selectOption(browser, tab, { ref, selector, value, label, index } = {}) {
  const target = toSelector(ref ?? selector);
  const data = await evaluate(
    browser,
    tab,
    `(() => {
      const el = document.querySelector(${JSON.stringify(target)});
      if (!el || el.tagName !== 'SELECT') return { ok: false, reason: 'not a <select> element' };
      const options = [...el.options].map((o, i) => ({ index: i, value: o.value, label: o.text, disabled: o.disabled }));
      return { ok: true, options, multiple: el.multiple, current: [...el.selectedOptions].map((o) => o.value) };
    })()`,
  );
  if (!data?.ok) throw new CdpError(`select failed: ${data?.reason || 'element not found'} on ${target}`);

  const wanted = [];
  if (value !== undefined) {
    const hit = data.options.find((o) => o.value === String(value));
    if (!hit) return { ok: false, reason: `no option with value "${value}"`, options: data.options };
    wanted.push(hit);
  } else if (label !== undefined) {
    const hit = data.options.find((o) => o.label.trim() === String(label).trim());
    if (!hit) return { ok: false, reason: `no option labelled "${label}"`, options: data.options };
    wanted.push(hit);
  } else if (index !== undefined) {
    const hit = data.options[Number(index)];
    if (!hit) return { ok: false, reason: `no option at index ${index}`, options: data.options };
    wanted.push(hit);
  } else {
    return { ok: false, reason: 'pass value, label, or index', options: data.options };
  }

  const indexes = wanted.map((o) => o.index);
  await evaluate(
    browser,
    tab,
    `(() => {
      const el = document.querySelector(${JSON.stringify(target)});
      const idx = ${JSON.stringify(indexes)};
      for (const o of el.options) o.selected = idx.includes(o.index);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  const now = await evaluate(
    browser,
    tab,
    `(() => {
      const el = document.querySelector(${JSON.stringify(target)});
      return [...el.selectedOptions].map((o) => o.value);
    })()`,
  );
  return { ok: true, selected: now, options: data.options };
}

export async function setChecked(browser, tab, { ref, selector, checked = true } = {}) {
  const target = toSelector(ref ?? selector);
  const state = await evaluate(
    browser,
    tab,
    `(() => {
      const el = document.querySelector(${JSON.stringify(target)});
      if (!el) return { found: false };
      return { found: true, checked: !!el.checked, disabled: !!el.disabled, type: el.type };
    })()`,
  );
  if (!state?.found) throw new CdpError(`element not found: ${target}`);
  if (state.disabled) throw new CdpError(`element is disabled: ${target}`);
  if (state.checked === Boolean(checked)) return { ok: true, changed: false, checked: state.checked };
  await click(browser, tab, { ref, selector });
  const after = await evaluate(browser, tab, `(() => document.querySelector(${JSON.stringify(target)})?.checked ?? null)()`);
  return { ok: true, changed: true, checked: after };
}

export async function readElement(browser, tab, { ref, selector, what = 'text', attribute } = {}) {
  const target = toSelector(ref ?? selector);
  const expression = `(() => {
    const el = document.querySelector(${JSON.stringify(target)});
    if (!el) return { found: false };
    const clip = (s) => (typeof s === 'string' ? s.slice(0, 20000) : s);
    return {
      found: true,
      url: location.href,
      text: clip(el.innerText ?? el.textContent ?? ''),
      html: clip(el.outerHTML ?? ''),
      value: el.value ?? null,
      attr: ${JSON.stringify(attribute ?? null)} ? el.getAttribute(${JSON.stringify(attribute ?? '')}) : null,
      visible: (() => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; })(),
      enabled: !el.disabled,
      tag: el.tagName.toLowerCase(),
      count: document.querySelectorAll(${JSON.stringify(target)}).length,
    };
  })()`;
  const data = await evaluate(browser, tab, expression);
  if (!data?.found) {
    throw new CdpError(
      `element not found: ${target} — if the page navigated or re-rendered since the last snapshot, run dsh_chromium_snapshot again for fresh refs`,
    );
  }
  const url = data.url;
  switch (what) {
    case 'html':
      return { ok: true, url, html: data.html };
    case 'value':
      return { ok: true, url, value: data.value };
    case 'attribute':
      return { ok: true, url, attribute: attribute, value: data.attr };
    case 'visible':
      return { ok: true, url, visible: data.visible };
    case 'enabled':
      return { ok: true, url, enabled: data.enabled };
    case 'count':
      return { ok: true, url, count: data.count };
    case 'text':
    default:
      return { ok: true, url, text: data.text, tag: data.tag, visible: data.visible };
  }
}

export async function pageText(browser, tab, { maxChars = 20000 } = {}) {
  const limit = Number(maxChars) || 20000;
  const data = await evaluate(
    browser,
    tab,
    `(() => {
      const clone = document.body ? document.body.cloneNode(true) : null;
      if (!clone) return { url: location.href, text: '', total: 0 };
      clone.querySelectorAll('script,style,noscript,svg').forEach((n) => n.remove());
      const full = (clone.innerText || clone.textContent || '').replace(/\\n{3,}/g, '\\n\\n').trim();
      return { url: location.href, text: full.slice(0, ${limit}), total: full.length };
    })()`,
  );
  return {
    ok: true,
    url: data?.url,
    text: data?.text ?? '',
    total: data?.total ?? 0,
    truncated: (data?.total ?? 0) > (data?.text ?? '').length,
  };
}

/* -------------------------------------------------------------------- capture */

export async function screenshot(browser, tab, { ref, selector, savePath, fullPage = false, hideCursor = true } = {}) {
  let clip;
  if (ref !== undefined || selector !== undefined) {
    const box = await boxOf(browser, tab, toSelector(ref ?? selector));
    const bounds = await evaluate(
      browser,
      tab,
      `(() => {
        const el = document.querySelector(${JSON.stringify(toSelector(ref ?? selector))});
        const r = el.getBoundingClientRect();
        return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
      })()`,
    );
    clip = { ...bounds, scale: 1 };
  } else if (fullPage) {
    const metrics = await browser.send('Page.getLayoutMetrics', {}, tab);
    const size = metrics.cssContentSize || metrics.contentSize;
    clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
  }

  const params = { format: 'png', captureBeyondViewport: Boolean(fullPage || clip) };
  if (clip) params.clip = clip;
  // The overlay is for a human watching live; a screenshot is evidence, so it
  // is hidden by default unless the caller asks for it.
  if (hideCursor) await setCursorVisible(browser, tab, false).catch(() => {});
  let data;
  try {
    ({ data } = await browser.send('Page.captureScreenshot', params, tab, { timeoutMs: 60_000 }));
  } finally {
    if (hideCursor) await setCursorVisible(browser, tab, true).catch(() => {});
  }
  const buffer = Buffer.from(data, 'base64');
  if (!savePath) return { ok: true, bytes: buffer.length, base64: buffer.toString('base64') };
  const absolute = path.resolve(savePath);
  await fsp.mkdir(path.dirname(absolute), { recursive: true });
  await fsp.writeFile(absolute, buffer);
  return { ok: true, path: absolute, bytes: buffer.length };
}

/* ------------------------------------------------------------------- navigation */

/** Errors that mean "the network hiccuped", not "this page does not exist". */
const TRANSIENT_NAV = /ERR_(CONNECTION_RESET|CONNECTION_CLOSED|TIMED_OUT|EMPTY_RESPONSE|NETWORK_CHANGED|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED)/i;

export async function navigate(browser, tab, { url, waitUntil = 'load', timeoutMs = 30_000, attempts = 3 } = {}) {
  if (!url) throw new CdpError('navigate needs a url');
  const absolute = normaliseUrl(url);

  let result;
  let lastError = '';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const loadFired = new Promise((resolve) => {
      let off = () => {};
      const timer = setTimeout(() => { off(); resolve(false); }, timeoutMs);
      off = browser.conn.on(
        'Page.loadEventFired',
        () => { clearTimeout(timer); off(); resolve(true); },
        { sessionId: tab.sessionId },
      );
    });

    try {
      result = await browser.send('Page.navigate', { url: absolute }, tab, { timeoutMs: 20_000 });
    } catch (error) {
      // A first-navigate timeout is a real, recurring failure mode on this host.
      lastError = error?.message || String(error);
      if (attempt < attempts - 1) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      throw new CdpError(`navigation failed: ${lastError} (${absolute})`);
    }

    if (result.errorText && TRANSIENT_NAV.test(result.errorText) && attempt < attempts - 1) {
      lastError = result.errorText;
      await sleep(400 * (attempt + 1));
      continue;
    }
    if (result.errorText) {
      throw new CdpError(`navigation failed: ${result.errorText} (${absolute})`);
    }

    if (waitUntil !== 'none') {
      await loadFired;
      if (waitUntil === 'networkidle') await sleep(500);
    }
    break;
  }

  try {
    await pollUntil(async () => (await evaluate(browser, tab, 'document.readyState')) === 'complete', {
      timeoutMs: Math.min(timeoutMs, 15_000),
      intervalMs: 150,
    });
  } catch { /* readyState polling is best effort */ }

  const info = await getPageInfo(browser, tab);
  // A new document needs its overlay; the pre-load registration covers later ones.
  await installCursor(browser, tab).catch(() => {});
  return { ok: true, navigated: absolute, frameId: result?.frameId, ...info };
}

export function normaliseUrl(raw) {
  const value = String(raw).trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(value)) return `https://${value}`;
  return value;
}

export async function waitFor(browser, tab, { selector, expression, timeoutMs = 15_000, state = 'visible' } = {}) {
  if (!selector && !expression) throw new CdpError('waitFor needs a selector or an expression');

  let predicate;
  if (!selector) {
    predicate = `Boolean(${expression})`;
  } else {
    const quoted = JSON.stringify(selector);
    // `detached` means the node left the DOM; `hidden` means it is still there
    // but not rendered. Conflating them makes a loading-node wait succeed early.
    switch (state) {
      case 'detached':
        predicate = `document.querySelector(${quoted}) === null`;
        break;
      case 'attached':
        predicate = `document.querySelector(${quoted}) !== null`;
        break;
      case 'hidden':
        predicate = `(() => {
          const el = document.querySelector(${quoted});
          if (!el) return true;
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return !(r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden');
        })()`;
        break;
      default:
        predicate = `(() => {
          const el = document.querySelector(${quoted});
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
        })()`;
    }
  }

  const started = Date.now();
  try {
    await pollUntil(async () => Boolean(await evaluate(browser, tab, predicate)), {
      timeoutMs,
      intervalMs: 150,
    });
    return { ok: true, waitedMs: Date.now() - started };
  } catch {
    return {
      ok: false,
      reason: `timed out after ${timeoutMs}ms waiting for ${selector ? `${selector} to be ${state}` : expression}`,
      waitedMs: Date.now() - started,
    };
  }
}

/* ------------------------------------------------------------------- clipboard */

export async function setClipboard(browser, tab, text) {
  await evaluate(browser, tab, `navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true).catch(() => false)`);
  return { ok: true };
}
