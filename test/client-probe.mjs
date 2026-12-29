/**
 * Probe for the browser half of the "Agent Chromium" settings page.
 *
 *   node test/client-probe.mjs
 *
 * Loads lib/client.js the way the DSH Web module loader does, then runs its
 * factory and apply against a tiny fake Client context. It checks the bundle
 * identity, the required services, and that the settings section and its nav
 * icon are registered under the expected id and order. Rendering is exercised
 * in the real DSH page, not here.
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

const React = {
  Fragment: Symbol('Fragment'),
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: () => [undefined, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value }),
};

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

assert.equal(dictionaries.length, 1, 'locale dictionaries were not registered');
assert.equal(dictionaries[0].namespace, 'dsh-agent-chromium', 'unexpected locale namespace');
assert.ok(dictionaries[0].dicts.zh && dictionaries[0].dicts.en, 'zh and en dictionaries are both required');

const section = registrations.find((entry) => entry.options.name === 'settings.section');
assert.ok(section, 'settings.section was not registered');
assert.equal(section.options.id, 'dsh-agent-chromium', 'wrong section id');
assert.equal(section.options.order, 30, 'wrong section order');
assert.equal(section.options.locale, 'dsh-agent-chromium', 'section does not bind its locale namespace');
assert.equal(section.options.label(), 'key:nav', 'nav label is not localized through the bound translator');
assert.equal(typeof section.component, 'function', 'section has no component');

const icon = registrations.find((entry) => entry.options.name === 'settings.section.icon');
assert.ok(icon, 'settings.section.icon was not registered');
assert.equal(icon.options.id, section.options.id, 'icon id does not match the section id');
assert.equal(typeof icon.component, 'function', 'icon has no component');

console.log(`PASS  client module identity: ${loaded.id}`);
console.log(`PASS  required services: ${plugin.inject.join(', ')}`);
console.log('PASS  settings.section registered (id=dsh-agent-chromium, order=30, locale-bound label)');
console.log('PASS  settings.section.icon registered with the same id');
console.log('\n4/4 checks passed');
