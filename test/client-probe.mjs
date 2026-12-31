/**
 * Probe for the browser half of the "Agent Chromium" settings page.
 *
 *   node test/client-probe.mjs
 *
 * Loads lib/client.js the way the DSH Web module loader does, obtains the
 * factory with a minimal React harness, then checks the bundle identity, the
 * settings slot registrations, the 2027 hero at both sides of midnight, and
 * that the 2027 input is an off-bridge Easter egg.
 */

import assert from 'node:assert/strict';

let loaded = null;
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaded = spec;
    },
  },
};
await import('../lib/client.js');

assert.ok(loaded, 'client.js did not call window.__ModuleLoader__.load');
assert.equal(loaded.id, 'dsh-agent-chromium', 'client module id must equal the package name');

/* ------------------------------------------------------- minimal React harness */
let hookSlots = [];
let hookCursor = 0;
let mountedComponent = null;
let mountedProps = null;

function flat(value) {
  if (Array.isArray(value)) return value.flatMap(flat);
  if (value === null || value === undefined || typeof value === 'boolean') return [];
  return [value];
}

const React = {
  Fragment: Symbol('Fragment'),
  createElement: (type, props, ...children) => ({
    type,
    props: props || {},
    children: flat(children),
  }),
  useState(initial) {
    const index = hookCursor++;
    if (!(index in hookSlots)) {
      hookSlots[index] = { value: typeof initial === 'function' ? initial() : initial };
    }
    const setValue = (next) => {
      hookSlots[index].value = typeof next === 'function' ? next(hookSlots[index].value) : next;
    };
    return [hookSlots[index].value, setValue];
  },
  useEffect() {
    hookCursor += 1;
  },
  useCallback(fn) {
    hookCursor += 1;
    return fn;
  },
  useRef(initial) {
    const index = hookCursor++;
    if (!(index in hookSlots)) hookSlots[index] = { current: initial };
    return hookSlots[index];
  },
};

function mount(component, props) {
  hookSlots = [];
  hookCursor = 0;
  mountedComponent = component;
  mountedProps = props;
  return renderMounted();
}

function renderMounted() {
  hookCursor = 0;
  return mountedComponent(mountedProps);
}

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node !== 'object') return;
  visit(node);
  if (node.children) walk(node.children, visit);
}

function nodes(tree) {
  const out = [];
  walk(tree, (node) => out.push(node));
  return out;
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return '';
}

function byClass(tree, className) {
  return nodes(tree).find(
    (node) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(className),
  );
}

function byButton(tree, label) {
  return nodes(tree).find(
    (node) =>
      node.type === 'button' &&
      typeof node.props?.className === 'string' &&
      node.props.className.includes('ach-btn') &&
      textOf(node).trim() === label,
  );
}

/* --------------------------------------------------------------- plugin applies */
const plugin = loaded.factory((name) => {
  if (name === 'react') return React;
  throw new Error(`unexpected require(${name})`);
});
assert.equal(typeof plugin.apply, 'function', 'factory did not return an apply function');
assert.ok(Array.isArray(plugin.inject), 'factory did not return an inject list');
assert.ok(plugin.inject.includes('slots'), 'apply does not inject slots');
assert.ok(plugin.inject.includes('locale'), 'apply does not inject locale');

const registrations = [];
const dictionaries = [];
const locale = {
  bind: () => (key) => `key:${key}`,
  register(namespace, dicts) {
    dictionaries.push({ namespace, dicts });
    return () => {};
  },
};
const slots = {
  inject(key, callback) {
    const disposer = callback();
    assert.equal(typeof disposer, 'function', `slot inject ${key} did not return a disposer`);
    return disposer;
  },
  register(options, component) {
    registrations.push({ options, component });
    return () => {};
  },
};
const ctx = {
  locale,
  slots,
  effect(execute) {
    const dispose = execute();
    assert.equal(typeof dispose, 'function', 'locale registration effect did not return a disposer');
  },
};

plugin.apply(ctx);

const section = registrations.find((entry) => entry.options.name === 'settings.section');
const icon = registrations.find((entry) => entry.options.name === 'settings.section.icon');
const dict = dictionaries[0]?.dicts.zh;
const translate = (key, params) => {
  const template = dict?.[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
};

const checks = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } catch (error) {
    checks.push({ name, ok: false, detail: error?.message || String(error) });
    console.log(`FAIL  ${name}  — ${error?.message || error}`);
  }
}

await check('client module identity and required services', () => {
  assert.equal(loaded.id, 'dsh-agent-chromium', 'wrong module id');
  assert.deepEqual(plugin.inject, ['slots', 'locale'], 'unexpected service list');
  return `${loaded.id}; inject=[${plugin.inject.join(', ')}]`;
});

await check('settings section is registered with a locale-bound label and icon', () => {
  assert.ok(section, 'settings.section was not registered');
  assert.ok(icon, 'settings.section.icon was not registered');
  assert.equal(section.options.id, 'dsh-agent-chromium', 'wrong section id');
  assert.equal(section.options.order, 30, 'wrong section order');
  assert.equal(section.options.locale, 'dsh-agent-chromium', 'section does not bind the locale namespace');
  assert.equal(section.options.label(), 'key:nav', 'label is not localized through the bound translator');
  assert.equal(icon.options.id, section.options.id, 'icon id does not match the section id');
  assert.equal(typeof section.component, 'function', 'section has no component');
  assert.equal(typeof icon.component, 'function', 'icon has no component');
  return 'id=dsh-agent-chromium, order=30';
});

await check('zh and en dictionaries carry the 2027 theme keys', () => {
  assert.equal(dictionaries[0]?.namespace, 'dsh-agent-chromium', 'unexpected locale namespace');
  assert.ok(dictionaries[0]?.dicts.zh && dictionaries[0]?.dicts.en, 'zh and en are both required');
  for (const phrase of ['2027 · 跨年特别版', '把 2026 留在上一页。', '2027 已到 · 新年快乐', '/dsh-chromium newyear']) {
    assert.ok(
      Object.values(dictionaries[0].dicts.zh).some((text) => text.includes(phrase)),
      `zh is missing ${phrase}`,
    );
  }
  assert.ok(Object.values(dictionaries[0].dicts.en).some((text) => /2027/.test(text)), 'en has no 2027 copy');
  return 'edition / tagline / arrived / egg hint';
});

const realNow = Date.now;
try {
  await check('hero shows the countdown before 2027', () => {
    Date.now = () => new Date(2026, 11, 31, 23, 59, 50).getTime();
    const tree = mount(section.component, { t: translate });
    const hero = byClass(tree, 'ach-hero');
    assert.ok(hero, 'hero was not rendered');
    assert.ok(textOf(hero).includes('2027 · 跨年特别版'), 'hero edition is missing');
    assert.ok(textOf(hero).includes('距 2027 还有'), 'countdown lead is missing');
    const count = byClass(tree, 'ach-count');
    assert.ok(count, 'countdown is missing');
    assert.match(textOf(count), /^00:00:10$/, `countdown text is ${textOf(count)}`);
    return '00:00:10 at 2026-12-31 23:59:50';
  });

  await check('hero switches to the arrived copy after midnight', () => {
    Date.now = () => new Date(2027, 0, 1, 0, 0, 1).getTime();
    const tree = mount(section.component, { t: translate });
    const hero = byClass(tree, 'ach-hero');
    assert.ok(hero, 'hero was not rendered');
    assert.ok(!byClass(tree, 'ach-count'), 'countdown still rendered after 2027');
    const arrived = byClass(tree, 'ach-arrived');
    assert.ok(arrived, 'arrival copy is missing');
    assert.ok(textOf(arrived).includes('2027 已到'), `arrival text is ${textOf(arrived)}`);
    return '2027 已到 · 新年快乐, no timer';
  });

  await check('input 2027 triggers the page egg without touching the bridge', async () => {
    Date.now = () => new Date(2026, 11, 31, 23, 59, 50).getTime();
    const realFetch = globalThis.fetch;
    const realSetTimeout = globalThis.setTimeout;
    let fetchCalls = 0;
    globalThis.fetch = () => {
      fetchCalls += 1;
      return new Promise(() => {});
    };
    globalThis.setTimeout = () => 0;
    try {
      let tree = mount(section.component, { t: translate });
      const input = byClass(tree, 'ach-input');
      assert.ok(input, 'path input is missing');
      input.props.onChange({ target: { value: '2027' } });
      tree = renderMounted();
      const save = byButton(tree, dict.save);
      assert.ok(save, 'save button is missing');
      await save.props.onClick();
      tree = renderMounted();
      assert.equal(fetchCalls, 0, 'the 2027 input called the bridge');
      assert.ok(byClass(tree, 'ach-fireworks'), 'fireworks were not rendered');
      const egg = byClass(tree, 'ach-egg');
      assert.ok(egg, 'egg message is missing');
      assert.ok(textOf(egg).includes('彩蛋 1/2'), 'egg copy is missing');
      assert.ok(textOf(egg).includes('/dsh-chromium newyear'), 'second-egg hint is missing');
      return 'egg rendered, bridge not called';
    } finally {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await check('a normal path still calls the set-browser bridge', () => {
    Date.now = () => new Date(2026, 11, 31, 23, 59, 50).getTime();
    const realFetch = globalThis.fetch;
    const realSetTimeout = globalThis.setTimeout;
    let fetchCalls = 0;
    globalThis.fetch = () => {
      fetchCalls += 1;
      return new Promise(() => {});
    };
    globalThis.setTimeout = () => 0;
    try {
      let tree = mount(section.component, { t: translate });
      const input = byClass(tree, 'ach-input');
      input.props.onChange({ target: { value: 'C:\\Program Files\\Supermium\\chrome.exe' } });
      tree = renderMounted();
      const save = byButton(tree, dict.save);
      assert.ok(save, 'save button is missing');
      void save.props.onClick();
      assert.equal(fetchCalls, 1, `expected 1 bridge call, got ${fetchCalls}`);
      return 'bridge called once';
    } finally {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realSetTimeout;
    }
  });
} finally {
  Date.now = realNow;
}

const failed = checks.filter((item) => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  for (const item of failed) console.log(`  - ${item.name}: ${item.detail}`);
  process.exit(1);
}
