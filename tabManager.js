/**
 * tabManager.js — runs the fill engine in every open, accessible http(s) tab (all frames).
 *
 * Used by background.js (service worker). Never opens, reloads, activates or navigates a tab.
 * Each tab is processed independently: a failure in one tab is recorded and the rest continue.
 *
 * Requires DFA.storage (storage.js) to be loaded first.
 */
(function (root) {
  'use strict';

  const CONTENT_FILES = ['storage.js', 'fieldMatcher.js', 'fieldDetector.js', 'formFiller.js', 'content.js'];
  const DEFAULTS = { concurrency: 4, loadTimeoutMs: 4000, retryDelayMs: 700 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Injected into pages: calls the content script's entry point (shared isolated world). */
  function pageRunner(opts) {
    return typeof globalThis.__DFA_RUN__ === 'function' ? globalThis.__DFA_RUN__(opts) : { missing: true };
  }
  function pageDiag(opts) {
    return typeof globalThis.__DFA_DIAG__ === 'function' ? globalThis.__DFA_DIAG__(opts) : { missing: true };
  }
  function pageFocus(opts) {
    return typeof globalThis.__DFA_FOCUS__ === 'function' ? globalThis.__DFA_FOCUS__(opts) : { missing: true };
  }
  function pageButton(opts) {
    return typeof globalThis.__DFA_BTN__ === 'function' ? globalThis.__DFA_BTN__(opts) : { missing: true };
  }
  function pageIsLoaded() { const l = globalThis.__DFA_LOADED__; return !!l && (typeof l !== 'object' || l.alive()); }

  const isHttp = (url) => /^https?:\/\//i.test(url || '');
  function hostOf(url) { try { return new URL(url).hostname; } catch (e) { return ''; } }
  function isProtectedUrl(url) {
    try {
      const u = new URL(url);
      return u.hostname === 'chromewebstore.google.com' || (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore'));
    } catch (e) { return false; }
  }

  function emptyTotals() {
    return { matched: 0, filled: 0, replaced: 0, unchanged: 0, skipped: 0, unmatched: 0, failed: 0, ambiguous: 0, smart: 0 };
  }

  /** 'closed' | 'inaccessible' | 'retry' | 'failed' */
  function classifyError(err) {
    const m = String(err && err.message ? err.message : err || '');
    if (/No tab with id|tab was closed|The tab was closed|Tabs cannot be edited/i.test(m)) return 'closed';
    if (/Frame with ID .* was removed|frame was removed|navigat|context was destroyed|moved to back\/forward cache/i.test(m)) return 'retry';
    if (/Cannot access|cannot be scripted|extensions gallery|error page|chrome-error|Missing host permission/i.test(m)) return 'inaccessible';
    return 'failed';
  }

  function friendlyError(kind, err) {
    const m = String(err && err.message ? err.message : err || '');
    if (kind === 'closed') return 'Tab was closed while processing.';
    if (kind === 'inaccessible') return 'Chrome does not allow extensions on this page (' + m.replace(/\s+/g, ' ').slice(0, 120) + ').';
    if (kind === 'retry') return 'The page was navigating while processing. Run again once it has finished loading.';
    return m.slice(0, 160) || 'Unknown error';
  }

  async function waitForComplete(tabId, timeoutMs) {
    const chromeApi = root.chrome;
    const end = Date.now() + timeoutMs;
    let tab = await chromeApi.tabs.get(tabId);
    while (tab.status === 'loading' && Date.now() < end) {
      await sleep(250);
      tab = await chromeApi.tabs.get(tabId);
    }
    return tab;
  }

  /** Run the fill pass in all frames of one tab. Injects the content scripts first if they are missing. */
  async function runInTab(tabId, opts) {
    const scripting = root.chrome.scripting;
    let results = await scripting.executeScript({ target: { tabId, allFrames: true }, func: pageRunner, args: [opts] });
    const missing = (results || []).filter((r) => r.result && r.result.missing).map((r) => r.frameId);
    if (missing.length) {
      try { await scripting.executeScript({ target: { tabId, frameIds: missing }, files: CONTENT_FILES }); } catch (e) { /* e.g. sandboxed frame */ }
      let again = [];
      try { again = await scripting.executeScript({ target: { tabId, frameIds: missing }, func: pageRunner, args: [opts] }); } catch (e) { /* ignore */ }
      results = (results || []).filter((r) => !(r.result && r.result.missing)).concat(again || []);
    }
    return results || [];
  }

  function mergeFrameResults(out, results) {
    for (const r of results) {
      const s = r && r.result;
      if (!s || s.missing) continue;
      out.frames++;
      for (const k of Object.keys(out.stats)) out.stats[k] += s[k] || 0;
      (s.notes || []).forEach((n) => { if (out.notes.length < 6) out.notes.push(n); });
    }
  }

  async function processTab(tabInfo, rules, mode, opts) {
    const out = { tabId: tabInfo.id, title: tabInfo.title || '', url: tabInfo.url || '', host: hostOf(tabInfo.url), status: 'ok', error: '', frames: 0, stats: emptyTotals(), notes: [] };
    const fail = (status, msg) => { out.status = status; out.error = msg; return out; };
    let lastErr = null;
    try {
      let tab = await root.chrome.tabs.get(tabInfo.id);
      if (tab.discarded) return fail('discarded', 'Tab is sleeping (discarded by Chrome to save memory). Click it once to wake it, then run again. Not reloaded, to avoid disturbing your work.');
      if (tab.status === 'loading') tab = await waitForComplete(tabInfo.id, opts.loadTimeoutMs);
      out.url = tab.url || out.url; out.title = tab.title || out.title; out.host = hostOf(out.url);
      if (!isHttp(out.url)) return fail('inaccessible', 'Tab is no longer an http(s) page.');
      if (isProtectedUrl(out.url)) return fail('inaccessible', 'Chrome blocks extensions on the Chrome Web Store.');

      const tabRules = root.DFA.storage.rulesForHosts(rules, out.host);
      if (!tabRules.length) { out.note = 'No rules apply to this website.'; return out; }

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const results = await runInTab(tab.id, { mode, rules: tabRules, topHost: out.host, fieldmap: root.DFA.storage.mapForHosts(opts.fieldmap, [out.host]) });
          mergeFrameResults(out, results);
          if (!out.frames) return fail('failed', 'The page did not respond (no frame could run the form scanner).');
          return out;
        } catch (e) {
          lastErr = e;
          if (classifyError(e) !== 'retry') break;
          await sleep(opts.retryDelayMs);
          tab = await waitForComplete(tabInfo.id, opts.loadTimeoutMs); // throws if the tab is gone
        }
      }
    } catch (e) {
      lastErr = e;
    }
    const kind = classifyError(lastErr);
    return fail(kind === 'retry' ? 'failed' : kind, friendlyError(kind, lastErr));
  }

  /**
   * Process every eligible open tab with a bounded worker pool.
   * @param {{rules:Array, mode?:string, concurrency?:number, onProgress?:Function}} o
   * @returns {Promise<object>} report
   */
  async function fillAllTabs(o) {
    const opts = Object.assign({}, DEFAULTS, o || {});
    const mode = opts.mode || 'replace';
    const started = Date.now();
    const all = await root.chrome.tabs.query({});
    const web = all.filter((t) => t && t.id != null && isHttp(t.url));

    const report = {
      mode, discovered: web.length, ignored: all.length - web.length,
      finishedTabs: 0, ok: 0, inaccessible: 0, failed: 0, closed: 0, discarded: 0,
      totals: emptyTotals(), tabs: [], finished: false, durationMs: 0,
    };
    const emit = () => { if (typeof opts.onProgress === 'function') { try { opts.onProgress(JSON.parse(JSON.stringify(report))); } catch (e) { /* ignore */ } } };
    emit();

    let next = 0;
    async function worker() {
      while (next < web.length) {
        const tab = web[next++];
        let res;
        try { res = await processTab(tab, opts.rules, mode, opts); }
        catch (e) { res = { tabId: tab.id, title: tab.title || '', url: tab.url || '', host: hostOf(tab.url), status: 'failed', error: String(e && e.message || e), stats: emptyTotals(), notes: [], frames: 0 }; }
        report.tabs.push(res);
        report.finishedTabs++;
        report[res.status]++;
        for (const k of Object.keys(report.totals)) report.totals[k] += res.stats[k] || 0;
        emit();
      }
    }
    const n = Math.max(1, Math.min(opts.concurrency, web.length || 1));
    await Promise.all(Array.from({ length: n }, worker));
    report.finished = true;
    report.durationMs = Date.now() - started;
    emit();
    return report;
  }

  const CLICK_REASONS = {
    'not-found': 'none of your buttons is on this page',
    ambiguous: 'several buttons look the same, so none was clicked',
    disabled: 'the button stayed disabled (the site did not accept the filled values)',
    'already-clicked': 'it was already clicked on this page',
    'several-frames': 'the button appears in more than one part of the page',
    'not-filled': 'not every field was filled',
    'nothing-new': 'nothing new was filled (the form already had these values)',
    'no-response': 'the page did not respond',
  };

  /** Find the remembered button in one tab (all frames) and click it in the one frame that has it. */
  async function clickInTab(tabId, sigs, waitMs) {
    const scripting = root.chrome.scripting;
    const probe = await scripting.executeScript({ target: { tabId, allFrames: true }, func: pageButton, args: [{ action: 'probe', sigs }] });
    let hits = (probe || []).filter((r) => r.result && r.result.found);
    if (hits.length > 1) { const own = hits.filter((r) => r.result.filledHere); if (own.length) hits = own; }   // the frame that holds the form
    if (hits.length !== 1) {
      const why = hits.length ? 'several-frames' : ((probe || []).map((r) => r.result && r.result.reason).find((x) => x && x !== 'not-found') || 'not-found');
      return { clicked: false, reason: why };
    }
    const out = await scripting.executeScript({ target: { tabId, frameIds: [hits[0].frameId] }, func: pageButton, args: [{ action: 'click', sigs, waitMs }] });
    return (out && out[0] && out[0].result) || { clicked: false, reason: 'no-response' };
  }

  /**
   * After a bulk fill: click the remembered button on every tab whose fields were all filled, one tab at a time,
   * with a pause between tabs. Adds report.clicks and a note on each tab that was skipped.
   */
  async function clickAfterFill(report, o) {
    const opts = Object.assign({ waitMs: 4000, delayMs: 3000 }, o || {});
    const buttons = opts.buttons || {};
    const names = opts.names || [];        // typed by the user: tried on every site, after the site's own remembered button
    if (!Object.keys(buttons).length && !names.length) return report;
    const todo = [];
    let skipped = 0;
    for (const t of report.tabs) {
      if (t.status !== 'ok') continue;
      const b = root.DFA.storage.buttonForHosts(buttons, [t.host]);
      const sigs = (b && b.sig ? [b.sig] : []).concat(names);
      if (!sigs.length) continue;
      const st = t.stats;
      if (!(b && b.sig) && !st.matched) continue;   // unrelated tab: nothing to fill, nothing to report
      let why = '';
      if (st.failed || st.ambiguous) why = 'not-filled';
      else if (!(st.filled + st.replaced)) why = 'nothing-new';
      if (why) { skipped++; t.click = { clicked: false, reason: why }; t.notes.push('Button not clicked: ' + CLICK_REASONS[why] + '.'); continue; }
      todo.push({ t, sigs });
    }
    report.clicks = { planned: todo.length, done: 0, clicked: 0, skipped, delaySec: Math.round(opts.delayMs / 1000) };
    if (!todo.length) return report;
    report.clicking = true;
    const emit = () => { if (typeof opts.onProgress === 'function') { try { opts.onProgress(JSON.parse(JSON.stringify(report))); } catch (e) { /* ignore */ } } };
    emit();
    for (let i = 0; i < todo.length; i++) {
      const { t, sigs } = todo[i];
      if (i > 0 && opts.delayMs > 0) await sleep(opts.delayMs);
      let r;
      try { r = await clickInTab(t.tabId, sigs, opts.waitMs); } catch (e) { r = { clicked: false, reason: 'no-response' }; }
      t.click = r;
      if (r.clicked) report.clicks.clicked++;
      else { report.clicks.skipped++; t.notes.push('Button not clicked: ' + (CLICK_REASONS[r.reason] || r.reason || 'unknown reason') + '.'); }
      report.clicks.done++;
      emit();
    }
    report.clicking = false;
    emit();
    return report;
  }

  /** Read-only report of every field in every frame of one tab and how the saved rules match it. */
  async function diagnoseTab(tabId, rules, fieldmap) {
    const scripting = root.chrome.scripting;
    const tab = await root.chrome.tabs.get(tabId);
    if (!isHttp(tab.url) || isProtectedUrl(tab.url)) throw new Error('This tab is not an http(s) page that Chrome lets extensions read.');
    const host = hostOf(tab.url);
    const opts = { rules: root.DFA.storage.rulesForHosts(rules, host), topHost: host, fieldmap: root.DFA.storage.mapForHosts(fieldmap, [host]) };
    let results = await scripting.executeScript({ target: { tabId, allFrames: true }, func: pageDiag, args: [opts] });
    const missing = (results || []).filter((r) => r.result && r.result.missing).map((r) => r.frameId);
    if (missing.length) {
      try { await scripting.executeScript({ target: { tabId, frameIds: missing }, files: CONTENT_FILES }); } catch (e) { /* ignore */ }
      try { const again = await scripting.executeScript({ target: { tabId, frameIds: missing }, func: pageDiag, args: [opts] }); results = results.filter((r) => !(r.result && r.result.missing)).concat(again); } catch (e) { /* ignore */ }
    }
    return { host, frames: (results || []).map((r) => r.result).filter((x) => x && !x.missing) };
  }

  /** Which frame of the tab holds the cursor? Returns { pick, blocked, host } (pick is null when nothing is focused). */
  async function findFocusedFrame(tabId) {
    const scripting = root.chrome.scripting;
    const tab = await root.chrome.tabs.get(tabId);
    if (!isHttp(tab.url) || isProtectedUrl(tab.url)) throw new Error('This tab is not an http(s) page that Chrome lets extensions use.');
    const host = hostOf(tab.url);
    const probe = { action: 'probe' };
    let results = await scripting.executeScript({ target: { tabId, allFrames: true }, func: pageFocus, args: [probe] });
    const missing = (results || []).filter((r) => r.result && r.result.missing).map((r) => r.frameId);
    if (missing.length) {
      try { await scripting.executeScript({ target: { tabId, frameIds: missing }, files: CONTENT_FILES }); } catch (e) { /* ignore */ }
      try { const again = await scripting.executeScript({ target: { tabId, frameIds: missing }, func: pageFocus, args: [probe] }); results = results.filter((r) => !(r.result && r.result.missing)).concat(again); } catch (e) { /* ignore */ }
    }
    const frames = (results || []).filter((r) => r.result && !r.result.missing).map((r) => Object.assign({ frameId: r.frameId }, r.result));
    const top = frames.find((f) => f.frameId === 0);
    const cands = frames.filter((f) => f.editable);
    let pick = null;
    if (top && top.delegated) pick = cands.find((f) => f.frameId !== 0) || null;   // the cursor is inside a child frame
    else if (top && top.editable) pick = top;
    else pick = cands[0] || null;
    const blocked = pick ? '' : (frames.map((f) => f.blocked).find(Boolean)) || '';
    return { pick, blocked, host };
  }

  /**
   * Fill the field the user's cursor is in (any frame of the tab) with one rule's value.
   * Used for fields the extension cannot recognise by name. Returns a plain result object; never throws for
   * "nothing focused" situations.
   */
  async function fillFocused(tabId, rule) {
    const scripting = root.chrome.scripting;
    const { pick, blocked, host } = await findFocusedFrame(tabId);
    if (!pick) return { ok: false, code: blocked ? 'blocked' : 'no-focus', blocked, host };
    const out = await scripting.executeScript({ target: { tabId, frameIds: [pick.frameId] }, func: pageFocus, args: [{ action: 'fill', value: rule.value }] });
    const r = out && out[0] && out[0].result;
    if (!r || r.missing || !r.editable) return { ok: false, code: 'no-response', host };
    const ok = r.status === 'filled' || r.status === 'replaced' || r.status === 'unchanged';
    return { ok, code: ok ? 'filled' : 'failed', status: r.status, reason: r.reason, label: r.label, key: r.key, loose: r.loose, host };
  }

  /** Best effort: load the content scripts into tabs that were open before install/update (enables auto-fill there). */
  async function injectIntoOpenTabs() {
    const tabs = (await root.chrome.tabs.query({})).filter((t) => t.id != null && isHttp(t.url) && !t.discarded && !isProtectedUrl(t.url));
    let injected = 0;
    for (const t of tabs) {
      try {
        const r = await root.chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, func: pageIsLoaded });
        const missing = r.filter((x) => !x.result).map((x) => x.frameId);
        if (missing.length) {
          await root.chrome.scripting.executeScript({ target: { tabId: t.id, frameIds: missing }, files: CONTENT_FILES });
          injected++;
        }
      } catch (e) { /* inaccessible tab: ignore */ }
    }
    return injected;
  }

  const api = { clickAfterFill, clickInTab, diagnoseTab, fillFocused, findFocusedFrame, fillAllTabs, processTab, runInTab, classifyError, injectIntoOpenTabs, isHttp, isProtectedUrl, CONTENT_FILES };
  root.DFA = root.DFA || {};
  root.DFA.tabs = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
