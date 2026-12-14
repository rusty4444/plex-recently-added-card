// Behaviour tests for the card, run in Node with small stand-ins for the
// browser objects it uses. No Home Assistant or Plex server is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../dist/plex-recently-added-card.js', import.meta.url), 'utf8');

function makeElement() {
  return {
    style: { setProperty() {} },
    classList: { add() {}, remove() {} },
    textContent: '',
    innerHTML: '',
    src: '',
    onload: null,
    onerror: null,
    addEventListener() {},
    querySelector: () => makeElement(),
    querySelectorAll: () => [],
    appendChild() {},
    remove() {},
  };
}

function loadCard({ fetchImpl } = {}) {
  const timers = new Map();
  let nextTimer = 1;
  const context = {
    console: { ...console, warn() {} },
    Promise,
    URL,
    Math,
    Date,
    setTimeout: (fn) => { const id = nextTimer++; timers.set(id, { fn, repeat: false }); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms, repeat: true }); return id; },
    clearInterval: (id) => timers.delete(id),
    fetch: fetchImpl || (async () => { throw new Error('no network in tests'); }),
    document: { createElement: () => makeElement(), body: makeElement(), head: makeElement(), querySelector: () => null },
    customElements: { define(name, cls) { context.__card = cls; } },
  };
  context.window = context;
  context.HTMLElement = class {
    constructor() {
      this.classList = { add() {}, remove() {} };
      this.style = { setProperty() {} };
      this.isConnected = true;
    }
    attachShadow() {
      const root = makeElement();
      let html = '';
      Object.defineProperty(root, 'innerHTML', { get: () => html, set: (v) => { html = v; } });
      this.shadowRoot = root;
      return root;
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return { Card: context.__card, timers };
}

const baseConfig = { plex_url: 'http://plex.local:32400', plex_token: 'tok' };

test('restarts cycling and refreshing when Home Assistant re-attaches the card', () => {
  const { Card, timers } = loadCard();
  const card = new Card();
  card.setConfig(baseConfig);
  card._items = [{ title: 'A' }, { title: 'B' }];
  card._startCycle();
  assert.ok(card._cycleTimer, 'cycle timer running');
  card.disconnectedCallback();
  assert.equal(card._cycleTimer, null);
  assert.equal(card._refreshTimer, null);
  card.connectedCallback();
  assert.ok(card._cycleTimer && timers.has(card._cycleTimer), 'cycle timer restarted');
  assert.ok(card._refreshTimer && timers.has(card._refreshTimer), 'refresh timer restarted');
});

test('re-fetches the library on refresh_interval, and 0 turns it off', () => {
  const { Card, timers } = loadCard();
  const card = new Card();
  card.setConfig({ ...baseConfig, refresh_interval: 5 });
  const timer = timers.get(card._refreshTimer);
  assert.ok(timer, 'refresh timer set');
  assert.equal(timer.ms, 5 * 60000);
  let calls = 0;
  card._fetchData = () => { calls++; };
  timer.fn();
  assert.equal(calls, 1);

  const off = new Card();
  off.setConfig({ ...baseConfig, refresh_interval: 0 });
  assert.equal(off._refreshTimer, null);

  const dflt = new Card();
  dflt.setConfig(baseConfig);
  assert.equal(timers.get(dflt._refreshTimer).ms, 30 * 60000);
});

test('escapes the card title in its HTML', () => {
  const { Card } = loadCard();
  const card = new Card();
  card.setConfig({ ...baseConfig, title: '<img src=x onerror=alert(1)>' });
  assert.ok(!card.shadowRoot.innerHTML.includes('<img src=x'), 'raw tag not in HTML');
  assert.ok(card.shadowRoot.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('an older fetch that finishes late does not overwrite newer results', async () => {
  const resolvers = [];
  const fetchImpl = () => new Promise((resolve) => resolvers.push(resolve));
  const { Card } = loadCard({ fetchImpl });
  const card = new Card();
  card._updateDisplay = () => {};
  card.setConfig(baseConfig); // first fetch, sections request pending
  card.setConfig(baseConfig); // second fetch supersedes it
  const sections = (title) => ({
    ok: true,
    json: async () => ({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title }] } }),
  });
  const items = (title) => ({
    ok: true,
    json: async () => ({ MediaContainer: { Metadata: [{ title, addedAt: 1 }] } }),
  });
  const settle = () => new Promise((r) => setImmediate(r));
  // Answer the newer fetch first, then the stale one.
  resolvers[1](sections('new')); await settle();
  while (resolvers.length < 3) await settle();
  resolvers[2](items('New film')); await settle(); await settle();
  assert.equal(card._items[0]?.title, 'New film');
  resolvers[0](sections('old')); await settle();
  while (resolvers.length < 4) await settle();
  resolvers[3](items('Stale film')); await settle(); await settle();
  assert.equal(card._items[0]?.title, 'New film', 'stale result discarded');
});
