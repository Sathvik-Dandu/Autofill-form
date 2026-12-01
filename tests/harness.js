// Shared test harness: fake chrome.* APIs + jsdom pages with the real extension scripts loaded.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const PAGES = path.join(__dirname, 'pages');
const CONTENT_FILES = ['storage.js', 'fieldMatcher.js', 'fieldDetector.js', 'formFiller.js', 'content.js'];
const SRC = {};
['storage.js', 'fieldMatcher.js', 'fieldDetector.js', 'formFiller.js', 'content.js', 'tabManager.js', 'background.js', 'popup.js', 'popup.html', 'diagnostics.js']
  .forEach((f) => { SRC[f] = fs.readFileSync(path.join(ROOT, f), 'utf8'); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
async function waitFor(fn, timeout = 3000, step = 20) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await fn()) return true; } catch (e) { /* retry */ } await sleep(step); }
  return false;
}

/** A shared "browser profile" storage area (what chrome.storage.local would be). */
function makeStore(initial) { return { data: clone(initial || {}), listeners: new Set() }; }

function chromeFor(store, extra) {
  const local = {
    async get(keys) {
      const out = {};
      const ks = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(store.data);
      ks.forEach((k) => { if (k in store.data) out[k] = clone(store.data[k]); });
      return out;
    },
    async set(obj) {
      const changes = {};
      for (const k of Object.keys(obj)) { changes[k] = { oldValue: clone(store.data[k]), newValue: clone(obj[k]) }; store.data[k] = clone(obj[k]); }
      store.listeners.forEach((l) => { try { l(changes, 'local'); } catch (e) { /* ignore */ } });
    },
  };
  return Object.assign({
    runtime: { id: 'test-ext', onMessage: { addListener() {} }, sendMessage: async () => undefined, getURL: (p) => 'chrome-extension://test-ext/' + p },
    storage: { local, onChanged: { addListener(fn) { store.listeners.add(fn); }, removeListener(fn) { store.listeners.delete(fn); } } },
  }, extra || {});
}

function loadExt(w, store, testConfig) {
  w.chrome = chromeFor(store);
  w.__DFA_TEST_CONFIG__ = Object.assign({ debounceMs: 40, ruleChangeDelayMs: 40 }, testConfig || {});
  for (const f of CONTENT_FILES) w.eval(SRC[f]);
}

async function openPage(name, opts = {}) {
  const html = fs.readFileSync(path.join(PAGES, name), 'utf8');
  return openHtml(html, Object.assign({ url: 'http://localhost:8765/pages/' + name }, opts));
}
async function openHtml(html, opts = {}) {
  const dom = new JSDOM(html, { url: opts.url || 'http://localhost:8765/x.html', runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window;
  const store = opts.store || makeStore({ dfa_settings: { autoFill: false } });
  if (opts.ext !== false) loadExt(w, store, opts.testConfig);
  return { dom, w, d: w.document, store, close: () => w.close() };
}

let idc = 0;
function R(nameText, value, scope, domain, updatedAt) {
  const S = require('../storage.js');
  return { id: 'rule' + (++idc), nameText, terms: S.parseTerms(nameText), value, scope: scope || 'global', domain: domain || '', createdAt: 1, updatedAt: updatedAt || Date.now() };
}

/** Count input/change events by target id (capturing, so nothing can hide them). */
function trackEvents(w) {
  const c = { input: {}, change: {} };
  ['input', 'change'].forEach((t) => w.document.addEventListener(t, (e) => { const id = e.target.id || '?'; c[t][id] = (c[t][id] || 0) + 1; }, true));
  return c;
}

/* ---------- fake multi-tab browser for tabManager / background tests ---------- */
function makeBrowser() {
  const tabs = new Map();
  let nextId = 1;
  const store = makeStore({ dfa_settings: { autoFill: false } });
  const stats = { concurrent: 0, max: 0, calls: 0 };
  const pub = (t) => ({ id: t.id, url: t.url, title: t.title, status: t.status, discarded: !!t.discarded });

  const chromeObj = chromeFor(store, {
    tabs: {
      async query() { return [...tabs.values()].filter((t) => !t.closed).map(pub); },
      async get(id) {
        const t = tabs.get(id);
        if (!t || t.closed) throw new Error('No tab with id: ' + id);
        if (t.status === 'loading' && --t.loadPolls <= 0) t.status = 'complete';
        return pub(t);
      },
    },
    scripting: {
      async executeScript(inj) {
        stats.calls++;
        stats.concurrent++; stats.max = Math.max(stats.max, stats.concurrent);
        try {
          const t = tabs.get(inj.target.tabId);
          await sleep(t && t.delay || 8);
          if (!t || t.closed) throw new Error('No tab with id: ' + inj.target.tabId);
          if (t.blocked) throw new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
          if (t.closeOnExecute) { t.closed = true; throw new Error('No tab with id: ' + t.id); }
          if (t.navigateOnce) { t.navigateOnce = false; throw new Error('Frame with ID 0 was removed.'); }
          const w = t.dom.window;
          if (inj.files) {
            w.chrome = chromeFor(store);
            w.__DFA_TEST_CONFIG__ = { debounceMs: 40, ruleChangeDelayMs: 40 };
            inj.files.forEach((f) => w.eval(SRC[f]));
            return [{ frameId: 0, result: undefined }];
          }
          const fn = w.eval('(' + inj.func.toString() + ')');
          const res = fn.apply(null, clone(inj.args || []));
          return [{ frameId: 0, result: clone(res) }];
        } finally { stats.concurrent--; }
      },
    },
  });

  /** Add a tab. page: test page file; host: fake domain. */
  async function addTab(page, host, o = {}) {
    const id = nextId++;
    const url = o.url || 'https://' + host + '/submit';
    let dom = null;
    if (page) {
      const html = fs.readFileSync(path.join(PAGES, page), 'utf8');
      dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
      if (o.extension !== false) loadExt(dom.window, store);
    }
    const t = Object.assign({ id, url, title: page || 'tab', status: 'complete', loadPolls: 0, dom }, o);
    tabs.set(id, t);
    return t;
  }
  const closeAll = () => tabs.forEach((t) => t.dom && t.dom.window.close());
  return { tabs, store, chrome: chromeObj, stats, addTab, closeAll };
}

/** Load background.js into an isolated vm context with a given chrome mock. */
function loadBackground(chromeMock) {
  const listeners = {};
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, URL });
  ctx.chrome = Object.assign({}, chromeMock, {
    runtime: { id: 'x', sendMessage: async () => {}, onMessage: { addListener: (fn) => { listeners.msg = fn; } }, onInstalled: { addListener: (fn) => { listeners.installed = fn; } }, onStartup: { addListener() {} } },
    commands: { onCommand: { addListener: (fn) => { listeners.cmd = fn; } } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setPopup: async () => {}, onClicked: { addListener() {} } },
    windows: { onRemoved: { addListener() {} } },
  });
  const st = ctx.chrome.storage || {};
  ctx.chrome.storage = Object.assign({}, st, { onChanged: st.onChanged || { addListener() {} } });
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(SRC[f], ctx, { filename: f }));
  vm.runInContext(SRC['background.js'], ctx, { filename: 'background.js' });
  const send = (msg) => new Promise((resolve) => { const keep = listeners.msg(msg, {}, resolve); if (keep !== true) resolve(undefined); });
  return { listeners, send, ctx };
}

module.exports = { ROOT, PAGES, SRC, CONTENT_FILES, sleep, waitFor, clone, makeStore, chromeFor, loadExt, openPage, openHtml, R, trackEvents, makeBrowser, loadBackground, JSDOM };
